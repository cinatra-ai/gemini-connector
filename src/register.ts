// The gemini connector's `register(ctx)` server entry.
//
// Transport-registration cutover: the host no longer statically imports `registerGeminiConnector` — this
// entry binds the connector's host deps AT ACTIVATION by adapting the
// per-concern host services published in the capability registry
// (`@cinatra-ai/host:connector-config`, `@cinatra-ai/host:runtime-mode`)
// plus the connector-authored `nango-system` surface (the legacy
// `@cinatra-ai/host:nango-connection-storage` adapter id is retired —
// cinatra#151 Stage 3). Every adapter field resolves the host service LAZILY
// at call time, so activation order against the host's boot imports never
// matters.
//
// SDK imports here are TYPE-ONLY (host-peer value-import gate): the host
// services arrive as DATA through `ctx.capabilities`.

import type {
  ExtensionHostContext,
  HostConnectorConfigService,
  NangoSystemSurface,
  LlmProviderAdapterSurface,
} from "@cinatra-ai/sdk-extensions";
import {
  registerGeminiConnector,
  getGeminiDeps,
  type GeminiConnectorDeps,
} from "./deps";
import {
  getConfiguredGeminiAPIKey,
  getGeminiLoggingSettings,
  saveGeminiLoggingSettings,
  buildGeminiRequestHeaders,
  writeGeminiLogFile,
  saveGeminiAPISettings,
  clearGeminiAPISettings,
  ConnectionChangeError,
  settingsNotWritten,
  getGeminiAPIStatus,
  getGeminiAPISettings,
  saveDefaultGeminiModel,
} from "./index";
import { GEMINI_LOG_CAPTURE_CHANNEL } from "./log-capture-channel";
import { readGeminiModelPrices } from "./model-prices";
// The relocated Gemini request-translation adapter (llm-providers S4,
// cinatra#1715). The host's packages/llm resolves this connector's
// `createAdapter()` factory through the `llm-provider-adapter` capability
// instead of its in-core `providers/gemini.ts` switch.
import { createGeminiProviderAdapter } from "./adapter/gemini-adapter";
import { latestModel, listModels, type ModelListError } from "./latest-model";
import { withoutKey } from "./without-key";
import { isSelectableModel, LATEST_MODEL_OPTION } from "./model-rules";

/** The host-published action-guard service (value, NOT the SDK
 *  `requireExtensionAction` import — a runtime serverEntry graph rejects SDK
 *  value imports). Mirrors openai-connector / anthropic-connector. */
type HostActionGuard = {
  require: (packageId: string, mode: "read" | "manage") => Promise<void>;
};

/** Local STRUCTURAL shape of the host runtime-mode service (id
 *  `@cinatra-ai/host:runtime-mode`) — mirrors openai-connector. Kept SDK-type-
 *  free so the serverEntry graph carries no host-peer value import. */
type HostRuntimeModeShape = { isDevelopment(): boolean };

const PACKAGE_NAME = "@cinatra-ai/gemini-connector";

/** An outcome in our own words becomes the error notice; another error stays one. */
const told = (error: unknown) => {
  if (!(error instanceof ConnectionChangeError)) throw error;
  return { banner: "error", message: error.message };
};

function hostService<T>(ctx: ExtensionHostContext, capability: string): T {
  const provider = ctx.capabilities.resolveProviders(capability)[0];
  if (!provider) {
    throw new Error(
      `${PACKAGE_NAME}: host service "${capability}" is not registered — ` +
        `the host boot wiring (register-host-connector-services) must run before connector calls.`,
    );
  }
  return provider.impl as T;
}

export function register(ctx: ExtensionHostContext): void {
  const config = () =>
    hostService<HostConnectorConfigService>(ctx, "@cinatra-ai/host:connector-config");
  const runtimeMode = () =>
    hostService<HostRuntimeModeShape>(ctx, "@cinatra-ai/host:runtime-mode");
  // The connector-authored nango-system surface (registered by the nango
  // gateway's own register(ctx) — a systemExtension, required at boot).
  const nango = (): NangoSystemSurface => {
    const provider = ctx.capabilities.resolveProviders("nango-system")[0];
    const surface = provider?.impl as NangoSystemSurface | undefined;
    if (!surface || typeof surface.isNangoConfigured !== "function") {
      throw new Error(
        `${PACKAGE_NAME}: the "nango-system" capability surface is not registered — ` +
          `resolve at call time (post-activation), never at module eval.`,
      );
    }
    return surface;
  };

  const deps: GeminiConnectorDeps = {
    readConnectorConfigFromDatabase: (connectorId, fallback) =>
      config().read(connectorId, fallback),
    writeConnectorConfigToDatabase: (connectorId, value) =>
      config().write(connectorId, value),
    // Resolved LAZILY at call time (probe-safe): gates the dev-only default-on
    // for request/response body logging.
    isAppDevelopmentMode: () => runtimeMode().isDevelopment(),
    // Host-owned capture (cinatra#981) — `ctx.logger.capture`/`captureDirectory`
    // are ADDITIVE OPTIONAL minimum-minor methods (>=2.3.0); feature-detected so
    // this connector still activates (logging degrades to a no-op) against an
    // older host pinned below the 2.3.0 floor.
    captureLog: async (channel, entry) => {
      await ctx.logger.capture?.(channel, entry);
    },
    captureLogDirectory: (channel) => ctx.logger.captureDirectory?.(channel) ?? "",
    // Members delegate to the nango-system surface at CALL time (key maps are
    // getters for the same reason). Inputs are cast at this boundary where the
    // surface owns the wider shape (required displayName / NangoConnectorKey
    // union) — this connector only ever passes valid values.
    nango: {
      isConfigured: () => nango().isNangoConfigured(),
      getPrimarySavedConnection: (connectorKey) =>
        nango().getPrimarySavedNangoConnection(connectorKey),
      ensureIntegration: (input) =>
        nango().ensureNangoIntegration(input as Parameters<NangoSystemSurface["ensureNangoIntegration"]>[0]),
      importConnection: (input) => nango().importNangoConnection(input),
      getCredentials: (providerConfigKey, connectionId, opts) =>
        nango().getNangoCredentials(providerConfigKey, connectionId, opts),
      saveConnectionRecord: (connectorKey, record, opts) =>
        nango().saveNangoConnectionRecord(connectorKey, record, opts),
      deleteConnection: (providerConfigKey, connectionId) =>
        (nango() as NangoSystemSurface & {
          deleteNangoConnectionStrict(providerConfigKey: string, connectionId: string): Promise<unknown>;
        }).deleteNangoConnectionStrict(providerConfigKey, connectionId),
      clearConnectionRecords: (connectorKey) => nango().clearNangoConnectionRecords(connectorKey),
      // Vendor identity is OPEN at the SDK (#12): the surface's key maps are
      // `Record<string, string>` (no SDK-frozen union), so this connector
      // projects ITS OWN key out of the open map at the boundary.
      get providerConfigKeys() {
        return { gemini: nango().providerConfigKeys.gemini };
      },
      get connectionIds() {
        return { gemini: nango().connectionIds.gemini };
      },
    },
  };

  registerGeminiConnector(deps);

  // Lazy/guarded host-access cutover: the host's settings/status
  // surfaces (campaign actions, telemetry, logging, the MCP llm-access test
  // route, dev auto-connect) resolve this connector's readers/writers through
  // the `llm-provider-surface` capability instead of value-importing the
  // package. Provider absence degrades each host feature per call.
  ctx.capabilities.registerProvider("llm-provider-surface", {
    packageName: PACKAGE_NAME,
    impl: {
      providerId: "gemini",
      // The prices this connector states for its models (cinatra#5066).
      readPricing: () => readGeminiModelPrices(),
      getConfiguredAPIKey: () => getConfiguredGeminiAPIKey(),
      getLoggingSettings: () => getGeminiLoggingSettings(),
      saveLoggingSettings: (enabled: boolean) => saveGeminiLoggingSettings(enabled),
      // Host-resolved (cinatra#981) — was a connector-owned `node:fs` path.
      logDirectory: ctx.logger.captureDirectory?.(GEMINI_LOG_CAPTURE_CHANNEL) ?? "",
      // LLM provider adapter cutover (cinatra#151 Stage 2): the host's
      // packages/llm Gemini adapter resolves these at call time instead of
      // value-importing the package. `buildRequestHeaders` returns only
      // the headers the provider needs plus the caller's own; `writeLogFile`
      // keeps the connector's logging-enabled check + redaction.
      buildRequestHeaders: (input: {
        apiKey?: string;
        contentType?: string;
        extraHeaders?: Record<string, string>;
      }) =>
        buildGeminiRequestHeaders({
          apiKey: input?.apiKey,
          contentType: input?.contentType,
          extraHeaders: input?.extraHeaders,
        }),
      writeLogFile: (input: { label: string; kind: "request" | "response"; body: unknown }) =>
        writeGeminiLogFile({ label: input.label, kind: input.kind, body: input.body }),
    },
  });

  // ---- llm-provider-adapter surface (llm-providers S4, cinatra#1715) ----
  //
  // The full Gemini request-translation adapter now lives IN this connector
  // (relocated from the host's packages/llm `providers/gemini.ts`). The host's
  // packages/llm resolves the adapter through this NEW versioned
  // `llm-provider-adapter` capability instead of its in-core factory switch:
  // once a trusted surface is registered the host calls `createAdapter()` and
  // does NOT fall back to the legacy in-core factory (the host fails CLOSED on
  // an abiVersion it does not recognise). `createAdapter()` resolves the
  // connector-owned API key internally and returns null when the connector is
  // present-but-unconfigured — an AUTHORITATIVE "not configured" (the registry's
  // existing null-adapter semantics; no new error class). Registration does no
  // host I/O (probe-safe). The capability-id is a string literal because it stays
  // host-fenced in the SDK (`./internal`), exactly like the S1 surface above.
  ctx.capabilities.registerProvider("llm-provider-adapter", {
    packageName: PACKAGE_NAME,
    impl: {
      // ABI v1 is inlined as a literal (NOT value-imported from the host-peer
      // SDK — the host-peer-value-import ban keeps @cinatra-ai/sdk-extensions
      // TYPE-only over the serverEntry graph). The `satisfies
      // LlmProviderAdapterSurface` below type-checks this literal against the
      // leaf's `typeof LLM_PROVIDER_ADAPTER_ABI_VERSION`, so an ABI bump breaks
      // the build here rather than drifting silently.
      abiVersion: 1,
      providerId: "gemini",
      createAdapter: async () => {
        const apiKey = await getConfiguredGeminiAPIKey();
        if (!apiKey) return null;
        // The adapter keeps this model. The host asks for a new adapter for every
        // task, so a newer model counts from the next task on.
        const model = getGeminiAPISettings().defaultModel || (await latestModel(apiKey));
        return createGeminiProviderAdapter(apiKey, model);
      },
    } satisfies LlmProviderAdapterSurface,
  });

  // ---- schema-config named actions (cinatra#782) ----
  //
  // The declarative setup surface (cinatra.configSchema) renders WITHOUT
  // shipping React. Its probe + named-action fields reference these
  // host-registered actions BY ID; the host dispatches them through
  // `/api/extensions/{installId}/actions/{actionId}`, authorizing the actor at
  // the "use" tier. Saving/clearing a credential is a MANAGE-tier mutation (the
  // prior saveGeminiConnectionAction gated "manage"), so the WRITE handlers
  // re-assert the manage gate via the host action-guard service. Requires the
  // "ui" host port.

  // Resolve the host action-guard service LAZILY at action-call time as a VALUE
  // through the capability registry (NEVER an SDK value import — a runtime
  // serverEntry graph rejects those). A missing guard FAILS CLOSED.
  const requireManage = async (): Promise<void> => {
    const provider = ctx.capabilities.resolveProviders(
      "@cinatra-ai/host:extension-action-guard",
    )[0];
    const guard = provider?.impl as HostActionGuard | undefined;
    if (!guard || typeof guard.require !== "function") {
      throw new Error(
        `${PACKAGE_NAME}: host action-guard service is not registered — refusing the ungated action.`,
      );
    }
    await guard.require(PACKAGE_NAME, "manage");
  };

  // READ/PROBE: connection (Nango) service readiness — drives the advisory copy.
  ctx.ui.registerAction({
    id: "connectionServiceReady",
    handler: async (): Promise<{ ready: boolean }> => ({
      ready: getGeminiDeps().nango.isConfigured(),
    }),
  });

  // PROBE: connection status. THROWS when not connected so the status-probe pill
  // renders "error"; a connected status returns its detail.
  ctx.ui.registerAction({
    id: "connectionStatus",
    handler: async (): Promise<{ detail: string }> => {
      const status = getGeminiAPIStatus();
      if (status.status !== "connected") {
        throw new Error(status.detail);
      }
      return { detail: status.detail };
    },
  });

  // READ (manage-gated): the saved values the setup form starts with. Never the key.
  ctx.ui.registerAction({
    id: "currentConfig",
    handler: async (): Promise<Record<string, string>> => {
      await requireManage();
      return { defaultModel: getGeminiAPISettings().defaultModel || LATEST_MODEL_OPTION };
    },
  });

  /** The saved key, read past the cache of the connection service, which can hold one
   *  that was replaced. A failure to read it is told in our own words: the text of that
   *  service can quote the key. */
  const savedKey = () =>
    getConfiguredGeminiAPIKey({ forceRefresh: true }).catch(() => {
      throw new Error("The saved Gemini key could not be read.");
    });

  // READ (manage-gated, because it uses the saved key): the options of the default
  // model select: the saved choice if there is one, also when the list no longer names
  // it, then "Latest" with the model it stands for, then the other models the key's own
  // list names, without previews.
  ctx.ui.registerAction({
    id: "listModels",
    handler: async (): Promise<{ options: Array<{ value: string; label: string }> }> => {
      await requireManage();
      const apiKey = await savedKey();
      if (!apiKey) return { options: [] };
      // This read also says which model is the latest.
      const listed = await listModels(apiKey);
      const latest = await latestModel(apiKey);
      const chosen = getGeminiAPISettings().defaultModel;
      const option = (id: string) => ({ value: id, label: listed.find((model) => model.id === id)?.name ?? id });
      // The form selects the first option when it could not load the saved values, so a
      // saved choice comes first: a save of another field then keeps it.
      return {
        options: [
          ...(chosen ? [option(chosen)] : []),
          { value: LATEST_MODEL_OPTION, label: `Latest (${option(latest).label})` },
          ...listed.filter(({ id }) => id !== chosen && isSelectableModel(id)).map(({ id }) => option(id)),
        ],
      };
    },
  });

  /** Write the choice of the default model, or say why the choice stays as it was. */
  const saveModel = async (model: string, keySaved: boolean): Promise<{ banner: string; message?: string }> => {
    // The connection service answers "no key" also when it cannot read the one just saved.
    const readKey = async () => {
      const key = await savedKey();
      if (keySaved && !key) throw new Error("The saved Gemini key could not be read.");
      return key;
    };
    if (model === LATEST_MODEL_OPTION) {
      saveDefaultGeminiModel(undefined);
    } else if (model && model !== getGeminiAPISettings().defaultModel) {
      const refused = (why: string) => ({
        banner: "error",
        message: `The default model was not changed: ${why}`,
      });
      const key = await readKey();
      const listed = key ? await listModels(key).catch((error: ModelListError) => error.message) : [];
      if (typeof listed === "string") return refused(listed);
      if (!listed.some(({ id }) => id === model)) return refused("this API key does not list that model.");
      // Another person can replace the key while its list is read.
      if ((await readKey()) !== key) {
        return refused("the API key was replaced meanwhile. Choose a model again.");
      }
      saveDefaultGeminiModel(model);
    }
    return { banner: "saved" };
  };

  // WRITE (manage-gated): persist the API key (synced to Nango). The
  // schema-config form posts the flat secret input as JSON; a blank apiKey is
  // ABSENT (saveGeminiAPISettings no-ops on a blank re-submit when a saved
  // pointer exists, and throws when none exists — which the form surfaces as the
  // error banner). "Latest" ends a choice of the default model; another model becomes
  // the choice when the key's own list names it. Otherwise the choice stays as it was
  // and the person is told so; a key in the same submission is saved.
  ctx.ui.registerAction({
    id: "saveConnection",
    handler: async (input: unknown): Promise<{ banner: string; message?: string }> => {
      await requireManage();
      const fields =
        input && typeof input === "object" ? (input as Record<string, unknown>) : {};
      const apiKey = typeof fields.apiKey === "string" ? fields.apiKey : "";
      const refusal = await saveGeminiAPISettings({ apiKey }).then(() => null, (error) => {
        if (error instanceof ConnectionChangeError) return told(error);
        // The text of the service that keeps the key can quote it.
        throw withoutKey(error, apiKey);
      });
      if (refusal) return refusal;
      const model = typeof fields.defaultModel === "string" ? fields.defaultModel : "";
      const keySaved = apiKey.trim() !== "";
      return saveModel(model, keySaved).catch((error) => {
        if (keySaved) return told(settingsNotWritten("Gemini"));
        throw error;
      });
    },
  });

  // WRITE (manage-gated): clear the stored connection (scrubs the Nango
  // credential + cinatra-side pointer rows).
  ctx.ui.registerAction({
    id: "clearConnection",
    handler: async (): Promise<{ banner: string; message?: string }> => {
      await requireManage();
      return clearGeminiAPISettings().then(() => ({ banner: "cleared" }), told);
    },
  });
}
