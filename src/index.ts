import type { HostRequiredPackageDefinition } from "@cinatra-ai/sdk-extensions";
import { GEMINI_LOG_CAPTURE_CHANNEL } from "./log-capture-channel";
import { redactAuthorizationDeep } from "./log-redaction";
import { resolveLoggingEnabled } from "./logging-policy";
import { disconnect, inOrder, saveKey } from "./connection-changes";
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

  // Require a saved local Nango pointer record before reading the credential.
  // Without this gate, a save sequence that imported the credential but failed
  // readback verification, and therefore correctly skipped
  // `saveConnectionRecord`, would still leak an unverified credential to
  // the LLM provider via the deterministic providerConfigKey/connectionId
  // fallback. The local pointer is the "verified + committed" signal; the LLM
  // must respect it.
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

export { ConnectionChangeError } from "./connection-changes";

export function changeGeminiConnection<T>(run: () => T | Promise<T>) {
  return inOrder("@cinatra-ai/gemini-connector:connection-changes", "Gemini", run);
}

function connection() {
  const nango = geminiNango();
  const own = {
    providerConfigKey: nango.providerConfigKeys.gemini,
    connectionId: nango.connectionIds.gemini,
  };
  return {
    own,
    readPointer: () => nango.getPrimarySavedConnection("gemini"),
    setup: () => nango.ensureIntegration({
      provider: "google-gemini",
      providerConfigKey: own.providerConfigKey,
      displayName: "Cinatra Gemini",
    }),
    // Omit connectorKey so the service cannot write the pointer before verification.
    importKey: (apiKey: string) => nango.importConnection({
      ...own, credentials: { type: "API_KEY", apiKey },
    }),
    readKey: async () => extractApiKey(await nango.getCredentials(
      own.providerConfigKey, own.connectionId, { forceRefresh: true },
    )),
    writePointer: () => nango.saveConnectionRecord("gemini", { ...own, metadata: {} }, { multiple: false }),
    clearPointers: () => nango.clearConnectionRecords("gemini"),
    deleteCopy: (copy: typeof own) => nango.deleteConnection(copy.providerConfigKey, copy.connectionId),
    // Leave an unset preference to the runtime mode.
    clearSettings: () => writeSettings({ loggingEnabled: readSettings().loggingEnabled }),
  };
}

function settingsAfterSave() {
  const current = getGeminiAPISettings();
  const settings: GeminiAPISettings = {
    apiKey: undefined,
    lastSavedAt: new Date().toISOString(),
    // Leave an unset preference to the runtime mode.
    loggingEnabled: current.loggingEnabled,
    defaultModel: current.defaultModel,
  };
  writeSettings(settings);
  return settings;
}

export function saveGeminiAPISettings(input: { apiKey?: string }) {
  return changeGeminiConnection(async () => {
    const key = input.apiKey?.trim() ?? "";
    // The form promises "Leave blank to keep the currently saved key."
    if (!key) {
      if (geminiNango().getPrimarySavedConnection("gemini")) return getGeminiAPISettings();
      throw new Error("Enter a Gemini API key to continue.");
    }
    if (!geminiNango().isConfigured()) {
      throw new Error("Configure the connection service first so Gemini API requests can authenticate.");
    }
    return saveKey("Gemini", key, { ...connection(), writeSettings: settingsAfterSave });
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

export function clearGeminiAPISettings() {
  return changeGeminiConnection(() => disconnect("Gemini", connection()));
}

export function syncGeminiAPISettingsToNango(input: { apiKey: string }) {
  return changeGeminiConnection(async () => {
    if (!geminiNango().isConfigured()) return;
    const key = input.apiKey.trim();
    if (!key) throw new Error("Enter a Gemini API key to continue.");
    await saveKey("Gemini", key, { ...connection(), writeSettings: () => {} });
  });
}

// Host DI surface (boot wiring lives in src/lib/register-transport-connectors.ts).
export { registerGeminiConnector, getGeminiDeps, _resetGeminiDepsForTests } from "./deps";
export type { GeminiConnectorDeps } from "./deps";
