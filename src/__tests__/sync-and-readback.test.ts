// Verifies the readback and saved-pointer chain in connector-gemini.
//
// syncGeminiAPISettingsToNango uses the readback-safe order
//   (ensure → import WITHOUT connectorKey → getCredentials forceRefresh
//   → extractApiKey → equality compare → saveConnectionRecord
//   separately). Generic error on mismatch; no token in the message.
//
// getConfiguredGeminiAPIKey() REQUIRES a saved local Nango pointer
//   (getPrimarySavedConnection) before reading credentials. A
//   save→import→readback-fail sequence (which correctly skips
//   saveConnectionRecord) MUST leave NO usable Gemini credential
//   reachable to the LLM provider.

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

// The nango capability is host-INJECTED via deps.nango (not imported from the
// nango-connector sibling extension). Each method below is a module-level mock
// fn wired into deps in beforeEach. Mirrors the old mocked names:
//   isNangoConfigured           → isConfigured
//   getPrimarySavedNangoConnection → getPrimarySavedConnection
//   getNangoCredentials         → getCredentials
//   ensureNangoIntegration      → ensureIntegration
//   importNangoConnection       → importConnection
//   saveNangoConnectionRecord   → saveConnectionRecord
//   clearNangoConnectionRecords → clearConnectionRecords
//   deleteNangoConnection       → deleteConnection
// Constants CINATRA_NANGO_{PROVIDER_CONFIG_KEYS,CONNECTION_IDS} →
//   providerConfigKeys / connectionIds bags.
const isConfigured = vi.fn<() => boolean>();
const getPrimarySavedConnection =
  vi.fn<
    (connectorKey: "gemini") =>
      | { providerConfigKey: string; connectionId: string; displayName?: string }
      | null
  >();
const getCredentials = vi.fn(async (..._args: unknown[]): Promise<unknown> => null);
const ensureIntegration = vi.fn(async (..._args: unknown[]): Promise<unknown> => null);
const importConnection = vi.fn(async (..._args: unknown[]): Promise<unknown> => null);
const saveConnectionRecord = vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined);
const deleteConnection = vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined);
const clearConnectionRecords = vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined);

import {
  getConfiguredGeminiAPIKey,
  clearGeminiAPISettings,
  saveGeminiAPISettings,
  syncGeminiAPISettingsToNango,
  registerGeminiConnector,
  _resetGeminiDepsForTests,
} from "../index";

const APIKEY = "AIza_test_apikey_1234567890";

// Host deps are INJECTED (registerGeminiConnector), not imported from `@/lib/*`.
// CONFIG_STORE backs the connector_config read/write; deps registered in beforeEach.
let CONFIG_STORE: Record<string, unknown> = {};

beforeEach(() => {
  // resetAllMocks clears mockResolvedValueOnce queues from prior tests (which
  // would otherwise leak into the next test's getCredentials reads).
  vi.resetAllMocks();
  CONFIG_STORE = {};
  // Wire injected host deps (boot does this in register-transport-connectors).
  registerGeminiConnector({
    readConnectorConfigFromDatabase: <T>(key: string, fallback: T): T =>
      (CONFIG_STORE[key] as T) ?? fallback,
    writeConnectorConfigToDatabase: (key: string, value: unknown) => {
      CONFIG_STORE[key] = value;
    },
    isAppDevelopmentMode: () => false,
    captureLog: async () => {},
    captureLogDirectory: () => "/host-owned/gemini-api",
    nango: {
      isConfigured,
      getPrimarySavedConnection,
      ensureIntegration,
      importConnection,
      getCredentials,
      saveConnectionRecord,
      deleteConnection,
      clearConnectionRecords,
      providerConfigKeys: { gemini: "cinatra-google-gemini" },
      connectionIds: { gemini: "cinatra-google-gemini" },
    },
  });
  isConfigured.mockReturnValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  _resetGeminiDepsForTests();
});

describe("syncGeminiAPISettingsToNango — readback-safe", () => {
  it("happy path: ensure → import (no connectorKey) → forceRefresh readback → saveConnectionRecord (in that order)", async () => {
    getCredentials.mockResolvedValueOnce({ apiKey: APIKEY } as never);

    await syncGeminiAPISettingsToNango({ apiKey: APIKEY });

    // import WITHOUT connectorKey for the readback-safe pattern.
    expect(importConnection).toHaveBeenCalledTimes(1);
    const importCall = importConnection.mock.calls[0][0] as Record<string, unknown>;
    expect(importCall).toMatchObject({
      providerConfigKey: "cinatra-google-gemini",
      connectionId: "cinatra-google-gemini",
      credentials: { type: "API_KEY", apiKey: APIKEY },
    });
    expect(importCall.connectorKey).toBeUndefined();

    // forceRefresh readback against the same provider/connection.
    expect(getCredentials).toHaveBeenCalledWith(
      "cinatra-google-gemini",
      "cinatra-google-gemini",
      { forceRefresh: true },
    );

    // saveConnectionRecord called AFTER readback, with multiple:false.
    expect(saveConnectionRecord).toHaveBeenCalledWith(
      "gemini",
      expect.objectContaining({
        connectionId: "cinatra-google-gemini",
        providerConfigKey: "cinatra-google-gemini",
      }),
      { multiple: false },
    );

    // Assert the actual mock invocation ORDER (ensure → import → readback →
    // saveRecord), not just that each was called. invocationCallOrder is a
    // monotonic global sequence number per call; comparing them locks the
    // temporal order.
    const ensureOrder = ensureIntegration.mock.invocationCallOrder[0];
    const importOrder = importConnection.mock.invocationCallOrder[0];
    const readbackOrder = getCredentials.mock.invocationCallOrder[0];
    const saveRecordOrder = saveConnectionRecord.mock.invocationCallOrder[0];
    expect(ensureOrder).toBeLessThan(importOrder);
    expect(importOrder).toBeLessThan(readbackOrder);
    expect(readbackOrder).toBeLessThan(saveRecordOrder);
  });

  it("readback mismatch THROWS generic error (no token in message) and skips saveConnectionRecord", async () => {
    getCredentials.mockResolvedValueOnce({ apiKey: "DIFFERENT_KEY" } as never);

    await expect(syncGeminiAPISettingsToNango({ apiKey: APIKEY })).rejects.toThrow(
      /Nango credential verification failed/,
    );

    expect(saveConnectionRecord).not.toHaveBeenCalled();
    expect(deleteConnection).toHaveBeenCalledOnce();
    expect(clearConnectionRecords).toHaveBeenCalledWith("gemini");

    // The thrown message MUST NOT contain the submitted key, the readback
    // value, or any partial.
    try {
      await syncGeminiAPISettingsToNango({ apiKey: APIKEY });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).not.toContain(APIKEY);
      expect(msg).not.toContain("DIFFERENT_KEY");
      expect(msg).not.toContain(APIKEY.slice(0, 5));
    }
  });

  it("readback null THROWS the same generic error", async () => {
    getCredentials.mockResolvedValueOnce(null);
    await expect(syncGeminiAPISettingsToNango({ apiKey: APIKEY })).rejects.toThrow(
      /Nango credential verification failed/,
    );
    expect(saveConnectionRecord).not.toHaveBeenCalled();
  });

  it("input apiKey is trimmed before compare (whitespace-tolerant)", async () => {
    getCredentials.mockResolvedValueOnce({ apiKey: APIKEY } as never);
    await syncGeminiAPISettingsToNango({ apiKey: `  ${APIKEY}  ` });
    expect(saveConnectionRecord).toHaveBeenCalled();
  });

  it("isConfigured=false returns early (no Nango calls)", async () => {
    isConfigured.mockReturnValue(false);
    await syncGeminiAPISettingsToNango({ apiKey: APIKEY });
    expect(importConnection).not.toHaveBeenCalled();
    expect(saveConnectionRecord).not.toHaveBeenCalled();
  });
});

// The "Leave blank to keep the currently saved key." modal copy must not
// resolve to a thrown "Enter a Gemini API key to continue." error.
describe("saveGeminiAPISettings — blank-submit no-op", () => {
  it("blank input + saved pointer present → no-op (no sync, no throw)", async () => {
    getPrimarySavedConnection.mockReturnValue({
      providerConfigKey: "cinatra-google-gemini",
      connectionId: "cinatra-google-gemini",
    } as never);

    await expect(saveGeminiAPISettings({ apiKey: "" })).resolves.toBeDefined();
    await expect(saveGeminiAPISettings({})).resolves.toBeDefined();
    await expect(saveGeminiAPISettings({ apiKey: "   " })).resolves.toBeDefined();

    expect(importConnection).not.toHaveBeenCalled();
    expect(saveConnectionRecord).not.toHaveBeenCalled();
  });

  it("blank input + NO saved pointer → throws (no silent miss)", async () => {
    getPrimarySavedConnection.mockReturnValue(null);
    await expect(saveGeminiAPISettings({ apiKey: "" })).rejects.toThrow(
      /Enter a Gemini API key to continue/,
    );
  });

  it("non-blank input still triggers the full sync (regression — no-op path doesn't swallow real saves)", async () => {
    getPrimarySavedConnection.mockReturnValue(null);
    getCredentials.mockResolvedValueOnce({ apiKey: APIKEY } as never);

    await saveGeminiAPISettings({ apiKey: APIKEY });

    expect(importConnection).toHaveBeenCalledTimes(1);
    expect(saveConnectionRecord).toHaveBeenCalledTimes(1);
  });
});

describe("getConfiguredGeminiAPIKey — saved-pointer gate", () => {
  it("returns null when no saved local pointer (closes readback-fail bypass)", async () => {
    getPrimarySavedConnection.mockReturnValue(null);
    // Even if the Nango vault has a credential at the deterministic key,
    // the LLM provider must NOT see it without a verified+committed pointer.
    getCredentials.mockResolvedValueOnce({ apiKey: "leaked-key" } as never);

    const key = await getConfiguredGeminiAPIKey();

    expect(key).toBeNull();
    // The deterministic-fallback Nango read must NOT happen at all when no
    // pointer exists.
    expect(getCredentials).not.toHaveBeenCalled();
  });

  it("returns the apiKey when a saved local pointer exists (extractor: {apiKey} shape)", async () => {
    getPrimarySavedConnection.mockReturnValue({
      providerConfigKey: "cinatra-google-gemini",
      connectionId: "cinatra-google-gemini",
    } as never);
    getCredentials.mockResolvedValueOnce({ apiKey: APIKEY } as never);

    const key = await getConfiguredGeminiAPIKey();
    expect(key).toBe(APIKEY);
    expect(getCredentials).toHaveBeenCalledWith(
      "cinatra-google-gemini",
      "cinatra-google-gemini",
      undefined,
    );
  });

  it("returns the apiKey when credentials are a raw string (extractor: string shape)", async () => {
    getPrimarySavedConnection.mockReturnValue({
      providerConfigKey: "cinatra-google-gemini",
      connectionId: "cinatra-google-gemini",
    } as never);
    getCredentials.mockResolvedValueOnce(APIKEY as never);
    expect(await getConfiguredGeminiAPIKey()).toBe(APIKEY);
  });

  it("returns null when Nango is unconfigured (early return; never reads pointer)", async () => {
    isConfigured.mockReturnValue(false);
    expect(await getConfiguredGeminiAPIKey()).toBeNull();
    expect(getPrimarySavedConnection).not.toHaveBeenCalled();
  });

  it("after a save where import succeeds + readback fails, getConfiguredGeminiAPIKey leaks nothing", async () => {
    // Simulate the failure path end-to-end:
    //   1. import succeeds (no throw)
    //   2. readback returns a wrong key (verification throws)
    //   3. saveConnectionRecord is NOT called (verification throws before it)
    //   4. getPrimarySavedConnection therefore returns null (no pointer)
    //   5. getConfiguredGeminiAPIKey() must return null (saved-pointer gate)
    getCredentials.mockResolvedValueOnce({ apiKey: "WRONG" } as never);
    await expect(syncGeminiAPISettingsToNango({ apiKey: APIKEY })).rejects.toThrow();
    expect(saveConnectionRecord).not.toHaveBeenCalled();

    getPrimarySavedConnection.mockReturnValue(null);
    getCredentials.mockClear();
    // Even if the vault still holds the imported-but-unverified credential:
    getCredentials.mockResolvedValueOnce({ apiKey: APIKEY } as never);

    const leaked = await getConfiguredGeminiAPIKey();
    expect(leaked).toBeNull();
    expect(getCredentials).not.toHaveBeenCalled();
  });
});

describe("Gemini connection changes", () => {
  const id = "cinatra-google-gemini";
  const record = { providerConfigKey: id, connectionId: id };
  const warning = "Gemini is disconnected here. The copy of the key at the connection service may still exist.";
  const removed = "The Gemini connection was removed meanwhile. Nothing was saved.";
  const pair = (provider: unknown, connection: unknown) => JSON.stringify([provider, connection]);
  const current = pair(id, id);
  const keys = new Map<string, string>();
  let pointer: typeof record | null;
  let pause: string;
  let release: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    keys.set(current, "old");
    pointer = record;
    CONFIG_STORE.gemini = { defaultModel: "chosen", loggingEnabled: false };
    pause = "";
    const gate = new Promise<void>((resolve) => { release = resolve; });

    getPrimarySavedConnection.mockImplementation(() => pointer);
    importConnection.mockImplementation(async (input) => {
      if (pause === "import") await gate;
      const { providerConfigKey, connectionId, credentials } = input as typeof record & { credentials: { apiKey: string } };
      keys.set(pair(providerConfigKey, connectionId), credentials.apiKey);
    });
    getCredentials.mockImplementation(async (provider, connectionId) => {
      if (pause === "readback") await gate;
      return { apiKey: keys.get(pair(provider, connectionId)) };
    });
    saveConnectionRecord.mockImplementation(async (_, value) => {
      if (pause === "pointer") await gate;
      pointer = value as typeof record;
    });
    clearConnectionRecords.mockImplementation(async () => {
      if (pause === "clear") await gate;
      pointer = null;
    });
    deleteConnection.mockImplementation(async (provider, connectionId) => {
      if (pause === "delete") await gate;
      keys.delete(pair(provider, connectionId));
    });
  });

  afterEach(async () => {
    release();
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    keys.clear();
  });

  it.each(["late", "reject", "timeout"])("disconnect removes access immediately with a %s deletion", async (mode) => {
    pause = "delete";
    if (mode === "reject") deleteConnection.mockRejectedValueOnce(new Error(APIKEY));
    const result = clearGeminiAPISettings().catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(0);
    expect(await getConfiguredGeminiAPIKey()).toBeNull();
    expect(CONFIG_STORE.gemini).toEqual({ loggingEnabled: false });
    expect(keys.get(current)).toBe("old");
    if (mode === "late") {
      release();
      expect(await result).toBeUndefined();
      expect(keys.has(current)).toBe(false);
    } else {
      await vi.advanceTimersByTimeAsync(mode === "reject" ? 0 : 5_000);
      expect(await result).toBe(warning);
    }
  });

  it("counts time spent clearing the pointer against the deletion deadline", async () => {
    pause = "delete";
    clearConnectionRecords.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      pointer = null;
    });
    let message: string | undefined;
    const result = clearGeminiAPISettings().catch((error: Error) => { message = error.message; });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(await getConfiguredGeminiAPIKey()).toBeNull();
    expect(message).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(message).toBe(warning);
    await result;
  });

  it("keeps a later save behind deletion even after the caller times out", async () => {
    pause = "delete";
    const result = clearGeminiAPISettings().catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await getConfiguredGeminiAPIKey()).toBeNull();
    expect(await result).toBe(warning);
    const save = saveGeminiAPISettings({ apiKey: "new" });
    await vi.advanceTimersByTimeAsync(0);
    expect(ensureIntegration).not.toHaveBeenCalled();
    release();
    await save;
    expect(await getConfiguredGeminiAPIKey()).toBe("new");
  });

  it("keeps local state when the pointer clear rejects", async () => {
    const settings = CONFIG_STORE.gemini;
    clearConnectionRecords.mockRejectedValueOnce(new Error(APIKEY));
    const result = clearGeminiAPISettings().catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(0);
    expect(deleteConnection).not.toHaveBeenCalled();
    expect(await result).toBe("The Gemini connection could not be removed. Try again.");
    expect(CONFIG_STORE.gemini).toBe(settings);
    expect(await getConfiguredGeminiAPIKey()).toBe("old");
  });

  it("keeps a replacement behind a pointer clear longer than five seconds", async () => {
    pause = "clear";
    const settings = CONFIG_STORE.gemini;
    let settled = false;
    const disconnect = clearGeminiAPISettings().catch((error: Error) => error.message)
      .finally(() => { settled = true; });
    const replacement = saveGeminiAPISettings({ apiKey: "new" });
    await vi.advanceTimersByTimeAsync(5_001);
    expect(settled).toBe(false);
    expect(deleteConnection).not.toHaveBeenCalled();
    expect(importConnection).not.toHaveBeenCalled();
    expect(await getConfiguredGeminiAPIKey()).toBe("old");
    expect(CONFIG_STORE.gemini).toBe(settings);
    release();
    expect(await disconnect).toBe(warning);
    await replacement;
    expect(pointer).toMatchObject(record);
    expect(keys.get(current)).toBe("new");
    expect(await getConfiguredGeminiAPIKey()).toBe("new");
  });

  it.each([false, true])("deletes only the saved and current pairs (first deletion fails: %s)", async (fails) => {
    const saved = { providerConfigKey: "former", connectionId: "previous" };
    pause = "import";
    pointer = saved;
    keys.clear();
    keys.set(pair("former", "previous"), "old");
    const unrelated = pair("former", id);
    keys.set(unrelated, "unrelated");
    if (fails) deleteConnection.mockRejectedValueOnce(new Error("failed"));
    const pending = saveGeminiAPISettings({ apiKey: "new" }).catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(0);
    const disconnect = clearGeminiAPISettings().catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(0);
    release();
    expect(await pending).toBe(removed);
    expect(await disconnect).toBe(fails ? warning : undefined);
    expect(pointer).toBeNull();
    expect(await getConfiguredGeminiAPIKey()).toBeNull();
    expect(keys.has(current)).toBe(false);
    expect(keys.get(pair("former", "previous"))).toBe(fails ? "old" : undefined);
    expect(keys.get(unrelated)).toBe("unrelated");
  });

  it.each([false, true])("clears a restored pointer before deletion (second clear fails: %s)", async (fails) => {
    pause = "pointer";
    const pending = saveGeminiAPISettings({ apiKey: "new" }).catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(0);
    const disconnect = clearGeminiAPISettings().catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(0);
    expect(pointer).toBeNull();
    if (fails) clearConnectionRecords.mockRejectedValueOnce(new Error("failed"));
    release();
    expect(await disconnect).toBe(fails ? "The Gemini connection could not be removed. Try again." : undefined);
    expect(await pending).toBe(removed);
    expect(clearConnectionRecords).toHaveBeenCalledTimes(2);
    expect(deleteConnection).toHaveBeenCalledTimes(fails ? 0 : 1);
    if (fails) expect(pointer).toMatchObject(record);
    else expect(pointer).toBeNull();
    expect(keys.get(current)).toBe(fails ? "new" : undefined);
    expect(await getConfiguredGeminiAPIKey()).toBe(fails ? "new" : null);
  });

  it("deletes the copy also when the settings cannot be cleared", async () => {
    Object.freeze(CONFIG_STORE);
    await expect(clearGeminiAPISettings()).rejects.toThrow("The Gemini connection could not be removed. Try again.");
    expect(deleteConnection).toHaveBeenCalledOnce();
    expect(await getConfiguredGeminiAPIKey()).toBeNull();
  });

  it("commits concurrent saves in order", async () => {
    pause = "pointer";
    const first = saveGeminiAPISettings({ apiKey: "first" }).catch((error: Error) => error.message);
    const second = saveGeminiAPISettings({ apiKey: "second" });
    await vi.advanceTimersByTimeAsync(0);
    expect(importConnection).toHaveBeenCalledTimes(1);
    release();
    expect(await first).toBeTypeOf("object");
    const settings = await second;
    expect(CONFIG_STORE.gemini).toBe(settings);
    expect(pointer).toBe(saveConnectionRecord.mock.calls[1][1]);
    expect(await getConfiguredGeminiAPIKey()).toBe("second");
  });

  it("expires a waiting save without releasing a stuck import or blocking local disconnect", async () => {
    pause = "import";
    const first = saveGeminiAPISettings({ apiKey: "first" }).catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(0);
    const second = saveGeminiAPISettings({ apiKey: "second" }).catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(importConnection).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await second).toBe("Another change to the Gemini connection is still running. Nothing was changed. Try again.");
    const result = clearGeminiAPISettings().catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await result).toBe(warning);
    expect(await getConfiguredGeminiAPIKey()).toBeNull();
    expect(deleteConnection).not.toHaveBeenCalled();
    release();
    expect(await first).toBe(removed);
    await vi.advanceTimersByTimeAsync(0);
    expect(importConnection).toHaveBeenCalledTimes(1);
    expect(keys.has(current)).toBe(false);
  });

  it.each(["import", "readback", "pointer"])("disconnect during %s cancels running and waiting saves", async (stage) => {
    pause = stage;
    const save = saveGeminiAPISettings({ apiKey: "new" }).catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(0);
    const waiting = saveGeminiAPISettings({ apiKey: "waiting" }).catch((error: Error) => error.message);
    const disconnect = clearGeminiAPISettings();
    await vi.advanceTimersByTimeAsync(0);
    expect(deleteConnection).not.toHaveBeenCalled();
    expect(await getConfiguredGeminiAPIKey()).toBeNull();
    release();
    await disconnect;
    expect(await save).toBe(removed);
    expect(await waiting).toBe(removed);
    expect(importConnection).toHaveBeenCalledTimes(1);
    expect(saveConnectionRecord).toHaveBeenCalledTimes(stage === "pointer" ? 1 : 0);
    expect(pointer).toBeNull();
    expect(keys.has(current)).toBe(false);
    expect(await getConfiguredGeminiAPIKey()).toBeNull();
    expect(CONFIG_STORE.gemini).toEqual({ loggingEnabled: false });
  });

  it.each(["delete", "clear"])("tries both rollback steps even when %s fails", async (step) => {
    getCredentials.mockRejectedValueOnce(new Error(APIKEY));
    const failing = step === "delete" ? deleteConnection : clearConnectionRecords;
    failing.mockRejectedValueOnce(new Error(APIKEY));
    await expect(saveGeminiAPISettings({ apiKey: APIKEY })).rejects.toThrow(
      "Nango credential verification failed: the readback value did not match the saved credential.",
    );
    expect(deleteConnection).toHaveBeenCalledOnce();
    expect(clearConnectionRecords).toHaveBeenCalledOnce();
    expect(await getConfiguredGeminiAPIKey()).toBeNull();
  });

  it.each(["mismatch", "rejection"])("rolls back a replacement on readback %s", async (mode) => {
    if (mode === "mismatch") getCredentials.mockResolvedValueOnce({ apiKey: "old" });
    else getCredentials.mockRejectedValueOnce(new Error(APIKEY));
    await expect(saveGeminiAPISettings({ apiKey: APIKEY })).rejects.toThrow(
      "Nango credential verification failed: the readback value did not match the saved credential.",
    );
    expect(await getConfiguredGeminiAPIKey()).toBeNull();
    expect(pointer).toBeNull();
    expect(keys.has(current)).toBe(false);
  });
});
