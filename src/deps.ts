// Host dependency injection for the gemini connector.
//
// Keeps the connector decoupled from host-internal modules (`@/lib/database`
// connector-config) AND from sibling extensions. The host binds concrete impls
// at boot via `registerGeminiConnector(deps)`; runtime functions resolve them
// via `getGeminiDeps()`. The Nango connection-storage surface is delivered
// through `deps.nango` (host-sourced from the nango-connector extension) so
// this connector carries NO non-SDK
// `@cinatra-ai/*` code dependency (SDK-only decouple).
//
// The deps slot is anchored on `globalThis` via a namespaced+versioned Symbol so
// the boot-time registration and the runtime callers — which live in
// SEPARATELY-COMPILED Next.js bundles (the /connectors page, the connector setup
// page, server actions) that do NOT import the registrar — resolve the SAME
// slot. A plain module-local binding would leave those bundles' instance
// unregistered → getGeminiDeps() would throw. (Same reason as the SDK
// action-guard + apify deps + email-connector registry.)

/**
 * Structural shape of the Nango connection-storage surface gemini uses. Inlined
 * (NOT imported from `@cinatra-ai/nango-connector`) so the connector carries no
 * non-SDK `@cinatra-ai/*` code dependency — the host binds the concrete impls at
 * boot. Keys are literal-scoped to this connector's slug so an invalid key can't
 * compile here. Returns stay permissive (`unknown`); the connector reads
 * credentials through its own `extractApiKey` shared extractor.
 */
export interface GeminiNangoCapability {
  /** True when the workspace has Nango configured (credentials present). */
  isConfigured(): boolean;
  /** The primary saved cinatra-side connection pointer for this connector, or
   *  null when none is saved. */
  getPrimarySavedConnection(
    connectorKey: "gemini",
  ): { providerConfigKey: string; connectionId: string; displayName?: string } | null;
  /** Ensure the provider-config (integration) row exists. */
  ensureIntegration(input: {
    provider: string;
    providerConfigKey: string;
    displayName?: string;
  }): Promise<unknown>;
  /** Upsert a connection record by (providerConfigKey, connectionId). gemini
   *  omits connectorKey so the cinatra-side pointer is NOT saved before readback. */
  importConnection(input: {
    providerConfigKey: string;
    connectionId: string;
    credentials: { type: string; apiKey: string };
  }): Promise<unknown>;
  /** Read back the stored credentials. forceRefresh bypasses Nango's cache so
   *  write-then-read-back verification reads the just-written credential. */
  getCredentials(
    providerConfigKey: string,
    connectionId: string,
    opts?: { forceRefresh?: boolean },
  ): Promise<unknown>;
  /** Persist the cinatra-side pointer row after a verified readback.
   *  `{ multiple: false }` enforces a single workspace-wide credential. */
  saveConnectionRecord(
    connectorKey: "gemini",
    record: {
      connectionId: string;
      providerConfigKey: string;
      displayName?: string;
      metadata?: Record<string, unknown>;
    },
    opts?: { multiple?: boolean },
  ): Promise<unknown>;
  /** Rejects when deletion of the Nango connection is not confirmed. */
  deleteConnection(providerConfigKey: string, connectionId: string): Promise<unknown>;
  /** Clear the cinatra-side pointer rows for this connector. */
  clearConnectionRecords(connectorKey: "gemini"): Promise<unknown>;
  /** Provider-config-key bag — only this connector's slug is exposed. */
  providerConfigKeys: { gemini: string };
  /** Connection-id bag — only this connector's slug is exposed. */
  connectionIds: { gemini: string };
}

export interface GeminiConnectorDeps {
  /** Read this connector's persisted settings (raw connectorId key). */
  readConnectorConfigFromDatabase: <T>(connectorId: string, fallback: T) => T;
  /** Answers how to change this connector's settings as they are stored at that moment.
   *  A save takes this first, so a host without `update` refuses it at once. `change` may
   *  run more than once, so it only computes the new settings. */
  connectorConfigChanger: () => (
    connectorId: string,
    change: (stored: Record<string, unknown>) => Record<string, unknown>,
  ) => void;
  /** True in the app's development runtime mode (host `@/lib/runtime-mode`).
   *  Gates the dev-only default-on for request/response body logging: unset
   *  logging defaults OFF in production, ON in development. */
  isAppDevelopmentMode: () => boolean;
  /** Nango connection-storage surface (host-bound from the nango-connector extension). */
  nango: GeminiNangoCapability;
  /** Host-owned request/response log capture — `ctx.logger.capture` (cinatra#981).
   *  OPTIONAL at this layer for the same reason it is optional on the host
   *  port: a host below the SDK ABI 2.3.0 floor, or a partial deps wiring,
   *  supplies neither member and logging must degrade to a no-op rather than
   *  throw on the write path.
   *  Storage/rotation is entirely host-side; this connector still owns the
   *  enabled/opt-in gate (`resolveLoggingEnabled`) and the Authorization
   *  redaction, passing only an already-redacted `entry.body`. */
  captureLog?: (channel: string, entry: { label: string; kind: "request" | "response"; body: unknown }) => Promise<void>;
  /** The host-resolved on-disk directory `captureLog` entries land in — a
   *  read-only display value for the telemetry page (cinatra#981). */
  captureLogDirectory?: (channel: string) => string;
}

const GEMINI_DEPS_KEY = Symbol.for("@cinatra-ai/gemini-connector:host-deps/v1");
type DepsHolder = { [k: symbol]: GeminiConnectorDeps | null | undefined };
const _holder = globalThis as unknown as DepsHolder;

/**
 * Wire the host's runtime deps. Called once at boot
 * (src/lib/register-transport-connectors.ts). Re-calling replaces — tests swap stubs.
 */
export function registerGeminiConnector(deps: GeminiConnectorDeps): void {
  _holder[GEMINI_DEPS_KEY] = deps;
}

export function getGeminiDeps(): GeminiConnectorDeps {
  const deps = _holder[GEMINI_DEPS_KEY];
  if (!deps) {
    throw new Error(
      "@cinatra-ai/gemini-connector: host runtime deps not registered. " +
        "Call registerGeminiConnector(deps) at boot.",
    );
  }
  return deps;
}

/** @internal test-only. */
export function _resetGeminiDepsForTests(): void {
  _holder[GEMINI_DEPS_KEY] = null;
}
