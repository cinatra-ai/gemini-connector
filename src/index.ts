import type { HostRequiredPackageDefinition } from "@cinatra-ai/sdk-extensions";
import { GEMINI_LOG_CAPTURE_CHANNEL } from "./log-capture-channel";
import { redactAuthorizationDeep } from "./log-redaction";
import { resolveLoggingEnabled } from "./logging-policy";
import { getGeminiDeps } from "./deps";

/**
 * Nango connection-storage surface — host-bound via the connector's `deps`
 * (sourced from the nango-connector extension at boot). Resolved lazily so the
 * separately-compiled setup/page bundles share the same globalThis deps slot.
 */
function geminiNango() {
  return getGeminiDeps().nango;
}

// Shared extractor that accepts both the `{ apiKey: string }` object shape and
// the raw-string fallback shape that `getNangoCredentials` can return. Mirrors
// `extractApiKey` in connector-apify so the readback compare is consistent
// across credential writers.
function extractApiKey(credentials: unknown): string | null {
  if (credentials && typeof credentials === "object" && "apiKey" in credentials) {
    const candidate = (credentials as { apiKey: unknown }).apiKey;
    return typeof candidate === "string" ? candidate : null;
  }
  if (typeof credentials === "string") return credentials;
  return null;
}

export type GeminiAPISettings = {
  apiKey?: string;
  lastSavedAt?: string;
  loggingEnabled?: boolean;
  /** The default model a person chose; none means the latest one. */
  defaultModel?: string;
};

export { GEMINI_LOG_CAPTURE_CHANNEL } from "./log-capture-channel";

export const geminiAPIConnectionPackage: HostRequiredPackageDefinition = {
  packageId: "@cinatra-ai/gemini-connector",
  name: "Gemini API Connection",
  slug: "connector-gemini",
  description: "Optional API connection for Gemini-powered audio transcription and other Google AI workflows.",
  settingsHref: "/configuration/llm?modal=gemini",
};

function readSettings() {
  return getGeminiDeps().readConnectorConfigFromDatabase<GeminiAPISettings>("gemini", {});
}

function writeSettings(value: GeminiAPISettings) {
  getGeminiDeps().writeConnectorConfigToDatabase("gemini", value);
}

// Fail-closed development-mode probe: resolves the host runtime-mode service,
// treating any absence/error as PRODUCTION so body logging defaults OFF when the
// signal is unavailable. Wrapped so the logging gate never throws.
function isGeminiDevelopmentMode(): boolean {
  try {
    return getGeminiDeps().isAppDevelopmentMode();
  } catch {
    return false;
  }
}

function isGeminiLoggingEnabled() {
  // Default OFF in production (dev-only default-on): an explicit stored
  // preference wins; unset follows the runtime mode.
  return resolveLoggingEnabled(readSettings().loggingEnabled, isGeminiDevelopmentMode());
}

// Tolerant JSON extraction for a raw response-body string (mirrors the
// openai-connector helper) so redaction can reach Authorization material nested
// inside a JSON response instead of it surviving as an opaque string.
function parseJsonResponseBody<T>(rawBody: string): T | null {
  const candidates = [
    rawBody.trim(),
    rawBody.includes("\n") ? rawBody.split("\n").map((line) => line.trim()).find(Boolean) : undefined,
    rawBody.includes("{") && rawBody.includes("}")
      ? rawBody.slice(rawBody.indexOf("{"), rawBody.lastIndexOf("}") + 1).trim()
      : undefined,
  ].filter(Boolean) as string[];

  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate) as T;
    } catch {
      continue;
    }
  }

  return null;
}

/**
 * Best-effort request/response capture through the HOST-owned
 * `ctx.logger.capture` port (cinatra#981) — storage, directory placement, and
 * rotation/retention are entirely host-side now (see
 * `@cinatra-ai/sdk-extensions` `HostLoggerPort.capture`). This connector keeps
 * ONLY the domain policy the host cannot own: the enabled/opt-in gate
 * (`isGeminiLoggingEnabled`) and the Authorization-header redaction — the
 * host receives an already-redacted body.
 */
export async function writeGeminiLogFile(input: {
  label: string;
  kind: "request" | "response";
  body: unknown;
}) {
  if (!isGeminiLoggingEnabled()) {
    return;
  }

  const rawContent =
    typeof input.body === "string"
      ? parseJsonResponseBody<unknown>(input.body) ?? { raw: input.body }
      : input.body;
  // Strip Bearer tokens (Authorization / authorization_token) from the logged
  // body before it hits disk — the request body can carry the resolved in-app
  // MCP self-client Authorization header. Ports the openai-connector redaction.
  const content = redactAuthorizationDeep(rawContent);
  // Optional at the deps layer too (see GeminiConnectorDeps.captureLog): a
  // host that wired no capture port degrades to a no-op write.
  await getGeminiDeps().captureLog?.(GEMINI_LOG_CAPTURE_CHANNEL, {
    label: input.label,
    kind: input.kind,
    body: content,
  });
}

export function buildGeminiRequestHeaders(input: {
  apiKey?: string;
  contentType?: string;
  extraHeaders?: Record<string, string>;
}) {
  return {
    ...(input.contentType ? { "Content-Type": input.contentType } : {}),
    ...(input.apiKey ? { "x-goog-api-key": input.apiKey } : {}),
    ...(input.extraHeaders ?? {}),
  } satisfies Record<string, string>;
}

export function getGeminiAPISettings() {
  const settings = readSettings();

  return {
    apiKey: settings.apiKey,
    lastSavedAt: settings.lastSavedAt,
    // Raw stored preference (undefined when unset) — persistence paths must
    // preserve "unset" so the runtime-mode default applies. The EFFECTIVE
    // on/off state is exposed by getGeminiLoggingSettings().
    loggingEnabled: settings.loggingEnabled,
    defaultModel: settings.defaultModel,
  } satisfies GeminiAPISettings;
}

/** The key the calls use. `forceRefresh` reads it past the cache of the connection
 *  service, for a comparison with a key that was read before. */
export async function getConfiguredGeminiAPIKey(opts?: { forceRefresh?: boolean }) {
  const nango = geminiNango();
  if (!nango.isConfigured()) {
    return null;
  }

  // Only a saved pointer authorizes a credential read.
  const savedConnection = nango.getPrimarySavedConnection("gemini");
  if (!savedConnection) {
    return null;
  }

  const credentials = await nango.getCredentials(
    savedConnection.providerConfigKey,
    savedConnection.connectionId,
    opts,
  );

  // Shared extractor accepts both `{ apiKey }` object shape and raw-string
  // shape.
  return extractApiKey(credentials);
}

export function getGeminiLoggingSettings() {
  // EFFECTIVE state: explicit stored preference wins; unset defaults OFF in
  // production, ON in development (dev-only default-on).
  return {
    enabled: resolveLoggingEnabled(readSettings().loggingEnabled, isGeminiDevelopmentMode()),
    // Host-resolved (cinatra#981) — this connector no longer owns a raw
    // filesystem path, only the channel name.
    directory: getGeminiDeps().captureLogDirectory?.(GEMINI_LOG_CAPTURE_CHANNEL) ?? "",
  };
}

export function getGeminiAPIStatus() {
  const settings = getGeminiAPISettings();
  const savedConnection = geminiNango().getPrimarySavedConnection("gemini");

  if (savedConnection) {
    return {
      status: "connected" as const,
      detail: savedConnection
        ? `Connected${savedConnection.displayName ? ` as ${savedConnection.displayName}` : ""}.`
        : "Gemini is configured.",
    };
  }

  if (settings.apiKey) {
    return {
      status: "incomplete" as const,
      detail: "Save the Gemini API key to enable transcript generation.",
    };
  }

  return {
    status: "not_connected" as const,
    detail: "Add a Gemini API key to enable transcript generation.",
  };
}

/** An outcome told in our own words: the page can show its text. */
export class ConnectionChangeError extends Error {}

const changeKey = Symbol.for("@cinatra-ai/gemini-connector:connection-changes");
type Changes = {
  end: Promise<void>;
  clearing: Set<Promise<void>>;
  disconnects: number;
  lastRemoved: number;
};
const changes = ((globalThis as typeof globalThis & { [changeKey]?: Changes })[changeKey] ??= {
  end: Promise.resolve(),
  clearing: new Set<Promise<void>>(),
  disconnects: 0,
  lastRemoved: 0,
});

async function within(work: Promise<unknown>, ms: number, message: string) {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ConnectionChangeError(message)), ms);
  });
  try {
    await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

function queueChange<T>(run: (previous: Promise<void>) => Promise<T>) {
  const previous = changes.end;
  const result = run(previous);
  // A waiter can time out while its predecessor still owns the connection.
  changes.end = Promise.allSettled([previous, result]).then(() => {});
  return result;
}

function checkDisconnects(start: number) {
  if (changes.lastRemoved > start) {
    throw new ConnectionChangeError("The Gemini connection was removed meanwhile. Nothing was saved.");
  }
}

function queueSave<T>(apiKey: string, commit: () => T) {
  const start = changes.disconnects;
  return queueChange(async (previous) => {
    await within(
      previous,
      30_000,
      "Another change to the Gemini connection is still running. Nothing was changed. Try again.",
    );
    checkDisconnects(start);
    return importKey(apiKey, start, commit);
  });
}

export async function saveGeminiAPISettings(input: {
  apiKey?: string;
}) {
  const trimmedInput = input.apiKey?.trim() ?? "";

  if (!trimmedInput) {
    const savedConnection = geminiNango().getPrimarySavedConnection("gemini");
    if (savedConnection) {
      return getGeminiAPISettings();
    }
    throw new Error("Enter a Gemini API key to continue.");
  }

  if (!geminiNango().isConfigured()) {
    throw new Error("Configure the connection service first so Gemini API requests can authenticate.");
  }

  return queueSave(trimmedInput, () => {
    const current = getGeminiAPISettings();
    const nextSettings: GeminiAPISettings = {
      apiKey: undefined,
      lastSavedAt: new Date().toISOString(),
      loggingEnabled: current.loggingEnabled,
      defaultModel: current.defaultModel,
    };
    writeSettings(nextSettings);
    return nextSettings;
  });
}

export async function saveGeminiLoggingSettings(enabled: boolean) {
  writeSettings({
    ...readSettings(),
    loggingEnabled: enabled,
  });
}

/** Keeps the model a person chose, or ends the choice when none is given. */
export function saveDefaultGeminiModel(defaultModel: string | undefined) {
  writeSettings({ ...readSettings(), defaultModel });
}

export async function clearGeminiAPISettings() {
  const nango = geminiNango();
  const saved = nango.getPrimarySavedConnection("gemini");
  const deadline = Date.now() + 5_000;
  const removalError = "The Gemini connection could not be removed. Try again.";
  const warning = "Gemini is disconnected here. The copy of the key at the connection service may still exist.";

  const attempt = ++changes.disconnects;
  let settingsLeft = false;
  async function disconnectLocally() {
    try {
      await within(nango.clearConnectionRecords("gemini"), 5_000, removalError);
    } catch {
      throw new ConnectionChangeError(removalError);
    }
    changes.lastRemoved = Math.max(changes.lastRemoved, attempt);
    try {
      writeSettings({ loggingEnabled: readSettings().loggingEnabled });
    } catch {
      // The copy is still deleted: a second try no longer knows its id.
      settingsLeft = true;
    }
  }

  const local = disconnectLocally();
  // A failed clear must not cancel a save.
  changes.clearing.add(local);
  const deletion = queueChange(async (previous) => {
    await local;
    await previous;
    const { providerConfigKeys, connectionIds } = nango;
    // The pointer can name another connection than a save that was running.
    for (const id of new Set([saved?.connectionId ?? connectionIds.gemini, connectionIds.gemini])) {
      await nango.deleteConnection(saved?.providerConfigKey ?? providerConfigKeys.gemini, id);
    }
  });
  try {
    await local;
  } finally {
    changes.clearing.delete(local);
  }
  try {
    await within(deletion, deadline - Date.now(), warning);
  } catch {
    throw new ConnectionChangeError(warning);
  }
  if (settingsLeft) throw new ConnectionChangeError(removalError);
}

export async function syncGeminiAPISettingsToNango(input: {
  apiKey: string;
}) {
  if (!geminiNango().isConfigured()) return;
  await queueSave(input.apiKey.trim(), () => {});
}

async function importKey<T>(trimmedInput: string, start: number, commit: () => T) {
  const nango = geminiNango();
  const providerConfigKey = nango.providerConfigKeys.gemini;
  const connectionId = nango.connectionIds.gemini;

  await nango.ensureIntegration({
    provider: "google-gemini",
    providerConfigKey,
    displayName: "Cinatra Gemini",
  });

  await nango.importConnection({
    providerConfigKey,
    connectionId,
    credentials: { type: "API_KEY", apiKey: trimmedInput },
  });

  let verified = false;
  try {
    const readback = await nango.getCredentials(providerConfigKey, connectionId, { forceRefresh: true });
    verified = extractApiKey(readback) === trimmedInput;
  } catch {
    // Service errors can quote the key.
  }
  if (!verified) {
    await Promise.allSettled([
      Promise.resolve().then(() => nango.deleteConnection(providerConfigKey, connectionId)),
      Promise.resolve().then(() => nango.clearConnectionRecords("gemini")),
    ]);
    throw new Error(
      "Nango credential verification failed: the readback value did not match the saved credential.",
    );
  }

  while (changes.clearing.size) await Promise.allSettled(changes.clearing);
  checkDisconnects(start);
  await nango.saveConnectionRecord(
    "gemini",
    {
      connectionId,
      providerConfigKey,
      metadata: {},
    },
    { multiple: false },
  );
  while (changes.clearing.size) await Promise.allSettled(changes.clearing);
  if (changes.lastRemoved > start) {
    await nango.clearConnectionRecords("gemini").catch(() => {});
  }
  checkDisconnects(start);
  return commit();
}

// Host DI surface (boot wiring lives in src/lib/register-transport-connectors.ts).
export { registerGeminiConnector, getGeminiDeps, _resetGeminiDepsForTests } from "./deps";
export type { GeminiConnectorDeps } from "./deps";
