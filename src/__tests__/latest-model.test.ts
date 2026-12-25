// The default model is the newest one of its class in Google's own list
// (cinatra-ai/cinatra#6978). The real `@google/genai` client runs against made-up
// lists: `globalThis.fetch` is stubbed, so no request leaves the test.

import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LlmProviderAdapter } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";
import { _resetGeminiDepsForTests } from "../deps";
import { DECLARED_DEFAULT_GEMINI_MODEL, newestNeonModel } from "../model-rules";
import { register } from "../register";

const DAY_MS = 24 * 60 * 60 * 1000;

/** What Google lists today, as far as it bears on the class. */
const LISTED = [
  "gemini-3.6-flash",
  "gemini-3.8-flash",
  "gemini-3.1-pro-preview",
  "gemini-flash-latest",
  "gemini-4-carbon",
  "gemini-4-neon",
  "gemini-4-hydrogen",
  "gemini-4-live",
  "gemini-helium",
];

let listed: string[] | "unreadable";
/** A list read waits for this, so a test can change the connection meanwhile. */
let listGate: Promise<void>;
let savedKey: string | null;
/** How the connection service answers a request for the key; a test can delay or refuse it. */
let keyLookup: () => Promise<{ apiKey: string } | null>;
/** What the store refuses: the operation and the start of the row's name. */
let refused: Array<["read" | "write", string]>;
let listReads: number;
let requests: Array<{ path: string; body: Record<string, unknown> }>;
let rows: Map<string, unknown>;
let actions: Map<string, (input: unknown) => Promise<unknown>>;
let createAdapter: () => Promise<LlmProviderAdapter | null>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const defaultModel = async () => (await createAdapter())!.defaultModel;
const save = (apiKey: string) => actions.get("saveConnection")!({ apiKey });
/** A promise and the function that fulfils it. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}
const clear = () => actions.get("clearConnection")!({});
/** The stored models of all connections there have been, in the order of their first write. */
const storedModels = () =>
  [...rows].filter(([row]) => row.startsWith("gemini-latest-model:")).map(([, model]) => model);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-25T08:00:00Z") });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  listed = LISTED;
  listGate = Promise.resolve();
  savedKey = "made-up-key";
  keyLookup = async () => (savedKey ? { apiKey: savedKey } : null);
  refused = [];
  listReads = 0;
  requests = [];
  rows = new Map();
  actions = new Map();
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    if (pathname.endsWith("/models")) {
      listReads += 1;
      const answer = listed;
      await listGate;
      if (answer === "unreadable") return json({ error: { code: 403, message: "no list" } }, 403);
      return json({ models: answer.map((id) => ({ name: `models/${id}` })) });
    }
    requests.push({ path: pathname, body: JSON.parse(String(init?.body)) });
    return json({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }] });
  });

  const store = (operation: "read" | "write", id: string) => {
    if (refused.some(([op, row]) => op === operation && id.startsWith(row))) {
      throw new Error(`the store refuses to ${operation}`);
    }
  };
  const services: Record<string, unknown> = {
    "@cinatra-ai/host:connector-config": {
      read: (id: string, fallback: unknown) => {
        store("read", id);
        return rows.has(id) ? rows.get(id) : fallback;
      },
      write: (id: string, value: unknown) => {
        store("write", id);
        rows.set(id, value);
      },
    },
    "@cinatra-ai/host:runtime-mode": { isDevelopment: () => false },
    "@cinatra-ai/host:extension-action-guard": { require: async () => {} },
    "nango-system": {
      isNangoConfigured: () => true,
      getPrimarySavedNangoConnection: () => ({ providerConfigKey: "p", connectionId: "c" }),
      getNangoCredentials: () => keyLookup(),
      ensureNangoIntegration: async () => ({}),
      importNangoConnection: async (input: { credentials: { apiKey: string } }) => {
        savedKey = input.credentials.apiKey;
      },
      saveNangoConnectionRecord: async () => ({}),
      deleteNangoConnection: async () => {
        savedKey = null;
      },
      clearNangoConnectionRecords: async () => ({}),
      providerConfigKeys: { gemini: "p" },
      connectionIds: { gemini: "c" },
    },
  };
  register({
    capabilities: {
      registerProvider: (capability: string, provider: { impl: Record<string, unknown> }) => {
        if (capability === "llm-provider-adapter") {
          createAdapter = provider.impl.createAdapter as typeof createAdapter;
        }
      },
      resolveProviders: (capability: string) =>
        services[capability] ? [{ packageName: "host", impl: services[capability] }] : [],
    },
    ui: {
      registerSetupSurface: () => {},
      registerSettingsSurface: () => {},
      registerAction: (action: { id: string; handler: (input: unknown) => Promise<unknown> }) => {
        actions.set(action.id, action.handler);
      },
    },
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
  } as never);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  _resetGeminiDepsForTests();
});

describe("the class rule", () => {
  it("takes the newest Neon model and no other line", () => {
    expect(newestNeonModel(LISTED)).toBe("gemini-4-neon");
  });

  it("compares versions as numbers", () => {
    expect(newestNeonModel(["gemini-4.9-neon", "gemini-4.10-neon"])).toBe("gemini-4.10-neon");
    expect(newestNeonModel(["gemini-4.10-neon", "gemini-5-neon"])).toBe("gemini-5-neon");
  });

  it.each([
    "gemini-9-neon-preview",
    "gemini-9-neon-preview-09-2027",
    "gemini-9-neon-001",
    "gemini-9-neon-lite",
    "gemini-9-carbon",
    "gemini-9-flash",
    "gemini-neon-latest",
  ])("never takes %s", (id) => {
    expect(newestNeonModel([id])).toBeNull();
    expect(newestNeonModel([id, "gemini-4-neon"])).toBe("gemini-4-neon");
  });
});

describe("the default model of a call that names none", () => {
  it("is a newer model as soon as Google lists it, and the call is sent to it", async () => {
    expect(await defaultModel()).toBe("gemini-4-neon");
    listed = [...LISTED, "gemini-9.1-neon"];
    vi.advanceTimersByTime(DAY_MS);
    const adapter = (await createAdapter())!;
    expect(adapter.defaultModel).toBe("gemini-9.1-neon");
    await adapter.generate({ system: "s", prompt: "u" });
    expect(requests[0].path).toContain("/models/gemini-9.1-neon:generateContent");
  });

  it("reads the list at most once a day, also for calls that arrive together", async () => {
    await Promise.all([defaultModel(), defaultModel(), defaultModel()]);
    vi.advanceTimersByTime(DAY_MS - 1);
    await defaultModel();
    expect(listReads).toBe(1);
    vi.advanceTimersByTime(1);
    await defaultModel();
    expect(listReads).toBe(2);
  });

  it("reads the list once for two calls of which one waits longer for its key", async () => {
    const [first, second] = [gate(), gate()];
    const waits = [first.opened, second.opened];
    keyLookup = async () => {
      await waits.shift();
      return { apiKey: "made-up-key" };
    };
    const calls = [defaultModel(), defaultModel()];
    first.open();
    expect(await calls[0]).toBe("gemini-4-neon");
    second.open();
    expect(await calls[1]).toBe("gemini-4-neon");
    expect(listReads).toBe(1);
  });

  it("is the declared one on a first start without a readable list, asked for once a day", async () => {
    listed = "unreadable";
    expect(await defaultModel()).toBe(DECLARED_DEFAULT_GEMINI_MODEL);
    expect(await defaultModel()).toBe(DECLARED_DEFAULT_GEMINI_MODEL);
    expect(listReads).toBe(1);
  });

  it.each([
    ["the list cannot be read", "unreadable" as const],
    ["no listed model belongs to the class", ["gemini-ultra", "gemini-9-neon-preview"]],
  ])("stays the last known one when %s, with one log line", async (_case, next) => {
    listed = [...LISTED, "gemini-9.1-neon"];
    await defaultModel();
    listed = next;
    vi.advanceTimersByTime(DAY_MS);
    expect(await defaultModel()).toBe("gemini-9.1-neon");
    expect(await defaultModel()).toBe("gemini-9.1-neon");
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it("is read anew by the first call after a key was saved, not by the save", async () => {
    await defaultModel();
    listed = [...LISTED, "gemini-9.1-neon"];
    await save("made-up-key");
    expect(listReads).toBe(1);
    expect(await defaultModel()).toBe("gemini-9.1-neon");
    expect(listReads).toBe(2);
  });

  it("does not come from the former connection after a save, also when the list cannot be read", async () => {
    listed = [...LISTED, "gemini-9.1-neon"];
    await defaultModel();
    listed = "unreadable";
    await save("other-made-up-key");
    expect(await defaultModel()).toBe(DECLARED_DEFAULT_GEMINI_MODEL);
  });

  it("does not come from the former connection after a clear", async () => {
    listed = [...LISTED, "gemini-9.1-neon"];
    await defaultModel();
    await clear();
    expect(listReads).toBe(1);
    expect(await createAdapter()).toBeNull();
    // The key is back without a save, so only the clear can have ended the connection.
    savedKey = "made-up-key";
    listed = "unreadable";
    expect(await defaultModel()).toBe(DECLARED_DEFAULT_GEMINI_MODEL);
  });

  it("does not touch the settings row", async () => {
    rows.set("gemini", { loggingEnabled: true });
    await defaultModel();
    expect(rows.get("gemini")).toEqual({ loggingEnabled: true });
  });
});

describe("the stored answer belongs to one connection", () => {
  /** Hold the list reads until the returned function is called. */
  function holdLists() {
    const { opened, open } = gate();
    listGate = opened;
    return open;
  }

  it("a read that ends after another key was saved does not change the new connection", async () => {
    listed = [...LISTED, "gemini-9.1-neon"];
    const release = holdLists();
    const late = defaultModel();
    await vi.waitFor(() => expect(listReads).toBe(1));
    listGate = Promise.resolve();
    listed = [...LISTED, "gemini-5-neon"];
    await save("other-made-up-key");
    release();
    expect(await late).toBe("gemini-9.1-neon");
    expect(await defaultModel()).toBe("gemini-5-neon");
    expect(listReads).toBe(2);
  });

  it("a call that got the former key stores nothing for the new connection", async () => {
    const answer = keyLookup;
    const wait = gate();
    keyLookup = async () => {
      await wait.opened;
      return { apiKey: "made-up-key" };
    };
    listed = [...LISTED, "gemini-9.1-neon"];
    const late = defaultModel();
    keyLookup = answer;
    await save("other-made-up-key");
    wait.open();
    await late;
    listed = [...LISTED, "gemini-5-neon"];
    expect(await defaultModel()).toBe("gemini-5-neon");
  });

  it("a read that ends after the connection was cleared leaves nothing for the next one", async () => {
    listed = [...LISTED, "gemini-9.1-neon"];
    const release = holdLists();
    const late = defaultModel();
    await vi.waitFor(() => expect(listReads).toBe(1));
    await clear();
    release();
    await late;
    listed = "unreadable";
    await save("other-made-up-key");
    expect(await defaultModel()).toBe(DECLARED_DEFAULT_GEMINI_MODEL);
  });

  it("a second process that reads the list at the same time leaves the same model", async () => {
    // Another instance of the module has its own reads under way, as another process does.
    vi.resetModules();
    const other = await import("../latest-model");
    listed = [...LISTED, "gemini-9.1-neon"];
    const release = holdLists();
    const both = [defaultModel(), other.resolveLatestGeminiModel(async () => savedKey).then((c) => c!.model)];
    await vi.waitFor(() => expect(listReads).toBe(2));
    release();
    expect(await Promise.all(both)).toEqual(["gemini-9.1-neon", "gemini-9.1-neon"]);
    expect(storedModels()).toEqual(["gemini-9.1-neon"]);
  });

  it("a second process whose read fails does not remove the model the first one stored", async () => {
    vi.resetModules();
    const other = await import("../latest-model");
    listed = "unreadable";
    const release = holdLists();
    const failing = other.resolveLatestGeminiModel(async () => savedKey);
    await vi.waitFor(() => expect(listReads).toBe(1));
    listGate = Promise.resolve();
    listed = [...LISTED, "gemini-9.1-neon"];
    await defaultModel();
    release();
    await failing;
    expect(await defaultModel()).toBe("gemini-9.1-neon");
  });
});

describe("a store that refuses", () => {
  beforeEach(async () => {
    listed = [...LISTED, "gemini-9.1-neon"];
    await defaultModel();
    vi.advanceTimersByTime(DAY_MS);
  });

  it.each(["gemini-model-list-connection", "gemini-latest-model", "gemini-model-list-read-at"])(
    "to read %s: the declared model serves the call, nothing is read from Google or written",
    async (row) => {
      const before = new Map(rows);
      listed = "unreadable";
      refused = [["read", row]];
      expect(await defaultModel()).toBe(DECLARED_DEFAULT_GEMINI_MODEL);
      expect(listReads).toBe(1);
      expect(rows).toEqual(before);
      refused = [];
      expect(await defaultModel()).toBe("gemini-9.1-neon");
    },
  );

  it.each(["gemini-latest-model", "gemini-model-list-read-at"])(
    "to write %s: the call uses the list's answer and the next call reads the list again",
    async (row) => {
      listed = [...LISTED, "gemini-9.2-neon"];
      refused = [["write", row]];
      expect(await defaultModel()).toBe("gemini-9.2-neon");
      expect(await defaultModel()).toBe("gemini-9.2-neon");
      expect(listReads).toBe(3);
      refused = [];
      expect(await defaultModel()).toBe("gemini-9.2-neon");
      expect(storedModels()).toEqual(["gemini-9.2-neon"]);
    },
  );

  it("to write while the list fails: the last known model stays stored", async () => {
    listed = "unreadable";
    refused = [["write", "gemini-"]];
    expect(await defaultModel()).toBe("gemini-9.1-neon");
    expect(storedModels()).toEqual(["gemini-9.1-neon"]);
  });

  it("to write the connection's id: a save and a clear say so", async () => {
    refused = [["write", "gemini-model-list-connection"]];
    await expect(save("other-made-up-key")).rejects.toThrow("the store refuses");
    await expect(clear()).rejects.toThrow("the store refuses");
  });
});

describe("a key lookup that fails", () => {
  it("does not make a completed save fail", async () => {
    let lookups = 0;
    const answer = keyLookup;
    // The first lookup is the save's own check that the key was stored.
    keyLookup = () => (++lookups === 1 ? answer() : Promise.reject(new Error("no key now")));
    await expect(save("other-made-up-key")).resolves.toEqual({ banner: "saved" });
    expect(lookups).toBe(1);
  });

  it("ends only its own call: nothing is read or stored, and the next call works", async () => {
    const answer = keyLookup;
    keyLookup = () => Promise.reject(new Error("no key now"));
    await expect(createAdapter()).rejects.toThrow("no key now");
    expect(listReads).toBe(0);
    expect(rows.size).toBe(0);
    keyLookup = answer;
    expect(await defaultModel()).toBe("gemini-4-neon");
  });
});

describe("the media call", () => {
  it("sends medium and no temperature", async () => {
    await (await createAdapter())!.generateFromMediaFile!({
      system: "Transcribe.",
      mediaFileUri: "https://generativelanguage.googleapis.com/v1beta/files/f1",
      mimeType: "audio/wav",
    });
    expect(requests[0].body.generationConfig).toEqual({ thinkingConfig: { thinkingLevel: "MEDIUM" } });
  });
});

it("the declared default equals the manifest's", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  expect(manifest.cinatra.llmProvider.models.default).toBe(DECLARED_DEFAULT_GEMINI_MODEL);
});
