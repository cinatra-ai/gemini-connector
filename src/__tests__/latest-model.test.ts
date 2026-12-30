// The default model is the newest one of its class in Google's own list
// (cinatra-ai/cinatra#6978). The real `@google/genai` client runs against made-up
// lists: `globalThis.fetch` is stubbed, so no request leaves the test.

import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LlmProviderAdapter } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";
import { DECLARED_DEFAULT_GEMINI_MODEL, newestNeonModel } from "../model-rules";
import { withoutKey } from "../without-key";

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

/** What Google lists, or its whole answer. */
let listed: string[] | "unreadable" | (() => Response);
/** A list read waits for this, so a test can act while the read is under way. */
let listGate: Promise<void>;
/** The key of each list read. */
let listReads: Array<string | null>;
let requests: Array<{ path: string; body: Record<string, unknown> }>;
/** How the connection service answers a request for the key. */
let keyLookup: () => Promise<{ apiKey: string } | null>;
/** What the connector has stored. */
let settings: Record<string, unknown>;
/** How Google answers a call to a model. */
let answer: () => Response | Promise<Response>;
let createAdapter: () => Promise<LlmProviderAdapter | null>;
/** Whether a key is saved on the setup page. */
let hasKey: boolean;
/** The key the connection service keeps in its cache. */
let cachedKey: string | null;
let uiAction: (id: string, input?: unknown) => Promise<unknown>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const reply = (text: string | null, finishReason: string | null = "STOP", call = false) => ({
  candidates: [
    {
      content: {
        role: "model",
        parts: [...(text ? [{ text }] : []), ...(call ? [{ functionCall: { name: "look", args: {} } }] : [])],
      },
      finishReason,
    },
  ],
  usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 5 },
});
const sse = (...chunks: unknown[]) =>
  new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });

function listeners() {
  return {
    onStepStart: vi.fn(),
    onStepEnd: vi.fn(),
    onTextDelta: vi.fn(),
    onToolCall: vi.fn(),
    onToolResult: vi.fn(),
    onUsageData: vi.fn(),
    onError: vi.fn(),
  };
}

const defaultModel = async () => (await createAdapter())!.defaultModel;
const useKey = (apiKey: string) => {
  keyLookup = async () => ({ apiKey });
};
/** A promise and the function that fulfils it. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

/** Load the connector as a newly started process does: nothing read yet. */
async function startProcess() {
  vi.resetModules();
  const { register } = await import("../register");
  const actions: Record<string, (input: unknown) => Promise<unknown>> = {};
  const services: Record<string, unknown> = {
    "@cinatra-ai/host:connector-config": {
      read: () => settings,
      update: (_id: string, change: (stored: Record<string, unknown>) => Record<string, unknown>) => {
        settings = JSON.parse(JSON.stringify(change(settings)));
      },
    },
    "@cinatra-ai/host:runtime-mode": { isDevelopment: () => false },
    "@cinatra-ai/host:extension-action-guard": { require: async () => {} },
    "nango-system": {
      isNangoConfigured: () => true,
      getPrimarySavedNangoConnection: () => (hasKey ? { providerConfigKey: "p", connectionId: "c" } : null),
      // Answers from its cache, when that holds a key, unless the caller asks for a fresh read.
      getNangoCredentials: async (_provider: string, _connection: string, opts?: { forceRefresh?: boolean }) =>
        cachedKey && !opts?.forceRefresh ? { apiKey: cachedKey } : keyLookup(),
      providerConfigKeys: { gemini: "p" },
      connectionIds: { gemini: "c" },
      ensureNangoIntegration: async () => {},
      importNangoConnection: async () => {},
      saveNangoConnectionRecord: async () => {
        hasKey = true;
      },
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
        actions[action.id] = action.handler;
      },
    },
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
  } as never);
  uiAction = (id, input = {}) => actions[id](input);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  listed = LISTED;
  listGate = Promise.resolve();
  listReads = [];
  requests = [];
  settings = {};
  hasKey = true;
  cachedKey = null;
  answer = () => json(reply("ok"));
  useKey("made-up-key");
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    if (pathname.endsWith("/models")) {
      const list = listed;
      listReads.push(new Headers(init?.headers).get("x-goog-api-key"));
      await new Promise<void>((resolve, reject) => {
        void listGate.then(resolve);
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      });
      if (typeof list === "function") return list();
      if (list === "unreadable") return json({ error: { code: 503, message: "made-up-key has no list" } }, 503);
      return json({
        models: list.map((id) => ({
          name: `models/${id}`,
          displayName: `Name of ${id}`,
          supportedGenerationMethods: [/embedding|answers/.test(id) ? "embedContent" : "generateContent"],
        })),
      });
    }
    requests.push({ path: pathname, body: typeof init?.body === "string" ? JSON.parse(init.body) : {} });
    return answer();
  });
  await startProcess();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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
  it("is a newer model a day after Google lists it, and the call is sent to it", async () => {
    expect(await defaultModel()).toBe("gemini-4-neon");
    listed = [...LISTED, "gemini-9.1-neon"];
    vi.advanceTimersByTime(DAY_MS);
    const adapter = (await createAdapter())!;
    expect(adapter.defaultModel).toBe("gemini-9.1-neon");
    await adapter.generate({ system: "s", prompt: "u" });
    expect(requests[0].path).toContain("/models/gemini-9.1-neon:generateContent");
  });

  it("comes from one read a day", async () => {
    await defaultModel();
    vi.advanceTimersByTime(DAY_MS - 1);
    await defaultModel();
    expect(listReads).toHaveLength(1);
    vi.advanceTimersByTime(1);
    await defaultModel();
    expect(listReads).toHaveLength(2);
  });

  it("comes from one read for calls that arrive while it is under way", async () => {
    const { opened, open } = gate();
    listGate = opened;
    const calls = [defaultModel(), defaultModel(), defaultModel()];
    await vi.waitFor(() => expect(listReads).toHaveLength(1));
    open();
    expect(await Promise.all(calls)).toEqual(["gemini-4-neon", "gemini-4-neon", "gemini-4-neon"]);
    expect(listReads).toHaveLength(1);
  });

  it.each([
    ["answers", LISTED],
    ["fails", "unreadable" as const],
  ])("comes from one read for two calls of which one waits longer for its key, when the read %s", async (_case, list) => {
    listed = list;
    const [first, second] = [gate(), gate()];
    const waits = [first.opened, second.opened];
    keyLookup = async () => {
      await waits.shift();
      return { apiKey: "made-up-key" };
    };
    const calls = [defaultModel(), defaultModel()];
    first.open();
    await calls[0];
    listed = [...LISTED, "gemini-9.1-neon"];
    second.open();
    expect(await calls[1]).toBe(await calls[0]);
    expect(listReads).toHaveLength(1);
  });

  it.each([
    ["the list cannot be read", "unreadable" as const],
    ["no listed model belongs to the class", ["gemini-ultra", "gemini-9-neon-preview"]],
  ])("is the declared one in a new process when %s, with one read and one log line", async (_case, list) => {
    listed = list;
    expect(await defaultModel()).toBe(DECLARED_DEFAULT_GEMINI_MODEL);
    expect(await defaultModel()).toBe(DECLARED_DEFAULT_GEMINI_MODEL);
    expect(listReads).toHaveLength(1);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the list cannot be read", "unreadable" as const],
    ["no listed model belongs to the class", ["gemini-ultra", "gemini-9-neon-preview"]],
  ])("stays the last answer of the process when %s, with one read and one log line", async (_case, list) => {
    listed = [...LISTED, "gemini-9.1-neon"];
    await defaultModel();
    listed = list;
    vi.advanceTimersByTime(DAY_MS);
    expect(await defaultModel()).toBe("gemini-9.1-neon");
    expect(await defaultModel()).toBe("gemini-9.1-neon");
    expect(listReads).toHaveLength(2);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it("is the declared one after a restart without a readable list, until the next read", async () => {
    listed = [...LISTED, "gemini-9.1-neon"];
    await defaultModel();
    listed = "unreadable";
    await startProcess();
    expect(await defaultModel()).toBe(DECLARED_DEFAULT_GEMINI_MODEL);
    listed = [...LISTED, "gemini-9.1-neon"];
    vi.advanceTimersByTime(DAY_MS);
    expect(await defaultModel()).toBe("gemini-9.1-neon");
  });

  it("does not wait for the list longer than five seconds", async () => {
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
    listGate = new Promise(() => {});
    const model = defaultModel();
    await vi.waitFor(() => expect(listReads).toHaveLength(1));
    limit.abort(new DOMException("too late", "TimeoutError"));
    expect(await model).toBe(DECLARED_DEFAULT_GEMINI_MODEL);
    expect(timeout.mock.calls).toEqual([[5_000]]);
  });

  it("leaves the key out of the log line about a failed read", async () => {
    listed = "unreadable";
    await defaultModel();
    useKey("made-up-key\nsecond line");
    await defaultModel();
    const lines = vi.mocked(console.warn).mock.calls.map((line) => line.join(" "));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("HTTP 503");
    expect(lines.join()).not.toContain("made-up-key");
  });

  it("belongs to the key: another key reads its own list and does not take over the former answer", async () => {
    listed = [...LISTED, "gemini-9.1-neon"];
    await defaultModel();
    listed = "unreadable";
    useKey("other-made-up-key");
    expect(await defaultModel()).toBe(DECLARED_DEFAULT_GEMINI_MODEL);
    expect(listReads).toEqual(["made-up-key", "other-made-up-key"]);
  });

  it("does not change for a new key when a read with the former key ends later", async () => {
    const { opened, open } = gate();
    listGate = opened;
    listed = [...LISTED, "gemini-9.1-neon"];
    const late = defaultModel();
    await vi.waitFor(() => expect(listReads).toHaveLength(1));
    listGate = Promise.resolve();
    listed = [...LISTED, "gemini-5-neon"];
    useKey("other-made-up-key");
    expect(await defaultModel()).toBe("gemini-5-neon");
    open();
    expect(await late).toBe("gemini-9.1-neon");
    expect(await defaultModel()).toBe("gemini-5-neon");
  });

  it("is found by the read of the select too, which is the only one", async () => {
    listed = "unreadable";
    await defaultModel();
    listed = [...LISTED, "gemini-9.1-neon"];
    const { options } = (await uiAction("listModels")) as { options: Array<{ label: string }> };
    expect(options[0].label).toBe("Latest (Name of gemini-9.1-neon)");
    expect(await defaultModel()).toBe("gemini-9.1-neon");
    expect(listReads).toHaveLength(2);
    await startProcess();
    await uiAction("listModels");
    await defaultModel();
    expect(listReads).toHaveLength(3);
  });

  it("comes from one read also when the select and a save need the list meanwhile", async () => {
    const { opened, open } = gate();
    listGate = opened;
    const model = defaultModel();
    await vi.waitFor(() => expect(listReads).toHaveLength(1));
    // Google lists a newer model from now on: a read of its own would find it.
    listed = [...LISTED, "gemini-9.1-neon"];
    const options = uiAction("listModels") as Promise<{ options: Array<{ label: string }> }>;
    const saved = uiAction("saveConnection", { defaultModel: "gemini-9.1-neon" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    open();
    expect(await model).toBe("gemini-4-neon");
    expect((await options).options[0].label).toBe("Latest (Name of gemini-4-neon)");
    expect(await saved).toEqual({ banner: "error", message: expect.stringContaining("does not list") });
    expect(listReads).toHaveLength(1);
    // The next read is a new one, and it counts for the calls too.
    await uiAction("listModels");
    expect(await defaultModel()).toBe("gemini-9.1-neon");
    expect(listReads).toHaveLength(2);
  });

  it("is not read again that day after a failed read of the select", async () => {
    listed = "unreadable";
    await expect(uiAction("listModels")).rejects.toThrow();
    await defaultModel();
    expect(listReads).toHaveLength(1);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it("is not asked for without a key, or when the key lookup fails", async () => {
    keyLookup = async () => null;
    expect(await createAdapter()).toBeNull();
    keyLookup = () => Promise.reject(new Error("no key now"));
    await expect(createAdapter()).rejects.toThrow("no key now");
    expect(listReads).toEqual([]);
    useKey("made-up-key");
    expect(await defaultModel()).toBe("gemini-4-neon");
  });
});

describe("a chosen model", () => {
  it("stays, and the list is not read", async () => {
    settings = { defaultModel: "gemini-3.8-flash" };
    expect(await defaultModel()).toBe("gemini-3.8-flash");
    expect(listReads).toEqual([]);
  });

  it("ends when a person saves Latest, which the select offers with its model", async () => {
    settings = { defaultModel: "gemini-3-flash", loggingEnabled: true };
    expect(await uiAction("currentConfig")).toEqual({ defaultModel: "gemini-3-flash" });
    listed = [...LISTED, "gemini-embedding-2", "gemini-9-answers", "gemini-3-pro-image", "gemini-exp-1206", "gemma-4"];
    const { options } = (await uiAction("listModels")) as { options: Array<{ value: string; label: string }> };
    expect(options).toEqual([
      // The saved choice stays selectable although the key no longer lists it.
      { value: "gemini-3-flash", label: "gemini-3-flash" },
      { value: "latest", label: "Latest (Name of gemini-4-neon)" },
      ...[
        "gemini-3.6-flash",
        "gemini-3.8-flash",
        "gemini-flash-latest",
        "gemini-4-carbon",
        "gemini-4-neon",
        "gemini-4-hydrogen",
        "gemini-helium",
      ].map((value) => ({ value, label: `Name of ${value}` })),
    ]);
    expect(await uiAction("saveConnection", { defaultModel: "latest" })).toEqual({ banner: "saved" });
    expect(settings).toEqual({ loggingEnabled: true });
    expect(await uiAction("currentConfig")).toEqual({ defaultModel: "latest" });
    expect(await defaultModel()).toBe("gemini-4-neon");
  });

  it("or Latest is the value of the form, also without a key, and the list is not read for it", async () => {
    hasKey = false;
    expect(await uiAction("currentConfig")).toEqual({ defaultModel: "latest" });
    // The first save sends that value, and the latest model stays the default.
    expect(await uiAction("saveConnection", { apiKey: "made-up-key", defaultModel: "latest" })).toEqual({ banner: "saved" });
    expect(settings).not.toHaveProperty("defaultModel");
    settings = { defaultModel: "gemini-3.8-flash" };
    expect(await uiAction("currentConfig")).toEqual({ defaultModel: "gemini-3.8-flash" });
    expect(listReads).toEqual([]);
  });

  it("comes first in the select, so a form that could not load the saved values keeps it", async () => {
    settings = { defaultModel: "gemini-3.8-flash" };
    const { options } = (await uiAction("listModels")) as { options: Array<{ value: string; label: string }> };
    expect(options[0]).toEqual({ value: "gemini-3.8-flash", label: "Name of gemini-3.8-flash" });
    expect(options.filter(({ value }) => value === "gemini-3.8-flash")).toHaveLength(1);
    // The form would take a declared default before the first option.
    const { fields } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).cinatra.configSchema;
    const select = fields.find(({ key }: { key?: string }) => key === "defaultModel");
    expect(select).toMatchObject({ optionsAction: "listModels" });
    expect(select).not.toHaveProperty("defaultValue");
  });

  it.each([
    ["no JSON", () => new Response('{"models": [{"name"', { headers: { "content-type": "application/json" } })],
    ["another page", () => new Response("hello")],
    ["no list", () => json({})],
    ["a list without a model", () => json({ models: [] })],
    ["entries without a name", () => json({ models: [{ name: "models/gemini-3.8-flash" }, {}] })],
    ["a blank name alone", () => json({ models: [{ name: " " }] })],
    ["a blank name among others", () => json({ models: [{ name: "models/gemini-3.8-flash" }, { name: "models/ " }] })],
  ])("stays, and nothing is saved, when Google answers with %s", async (_case, list) => {
    settings = { defaultModel: "gemini-3.6-flash" };
    listed = list;
    await expect(uiAction("listModels")).rejects.toThrow(/^Google's model list could not be read/);
    expect(await uiAction("saveConnection", { defaultModel: "gemini-3.8-flash" })).toEqual({
      banner: "error",
      message: expect.stringContaining("could not be read"),
    });
    expect(settings).toEqual({ defaultModel: "gemini-3.6-flash" });
  });

  it("is what a person selects from the key's list, and nothing else", async () => {
    expect(await uiAction("saveConnection", { defaultModel: "gemini-3.8-flash" })).toEqual({ banner: "saved" });
    expect(settings.defaultModel).toBe("gemini-3.8-flash");
    expect(await uiAction("saveConnection", { defaultModel: "gemini-made-up" })).toEqual({
      banner: "error",
      message: expect.stringContaining("does not list"),
    });
    expect(settings.defaultModel).toBe("gemini-3.8-flash");
  });

  it("is kept by a save that does not change it, without a list", async () => {
    settings = { defaultModel: "gemini-3.8-flash" };
    listed = "unreadable";
    expect(await uiAction("saveConnection", { defaultModel: "gemini-3.8-flash" })).toEqual({ banner: "saved" });
    expect(await uiAction("saveConnection", {})).toEqual({ banner: "saved" });
    expect(settings.defaultModel).toBe("gemini-3.8-flash");
    expect(listReads).toEqual([]);
  });

  it("is kept when a new key is saved", async () => {
    settings = { defaultModel: "gemini-3.8-flash" };
    useKey("other-made-up-key");
    expect(await uiAction("saveConnection", { apiKey: "other-made-up-key" })).toEqual({ banner: "saved" });
    expect(settings).toMatchObject({ defaultModel: "gemini-3.8-flash", lastSavedAt: expect.any(String) });
  });

  it("is not changed, and the page says so without Google's text, when the list cannot be read", async () => {
    listed = "unreadable";
    expect(await uiAction("saveConnection", { defaultModel: "gemini-3.8-flash" })).toEqual({
      banner: "error",
      message:
        "The default model was not changed: Google refused to list its models (HTTP 503). Try again later.",
    });
    expect(settings).not.toHaveProperty("defaultModel");
    await expect(uiAction("listModels")).rejects.toThrow(/^Google refused to list its models \(HTTP 503\)/);
  });

  it.each([
    // The body Google documents for a key that is not valid.
    [
      400,
      "Check the API key.",
      {
        message: "API key not valid. Please pass a valid API key.",
        status: "INVALID_ARGUMENT",
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            reason: "API_KEY_INVALID",
            domain: "googleapis.com",
            metadata: { service: "generativelanguage.googleapis.com" },
          },
        ],
      },
    ],
    [400, "Try again later.", { message: 'no "reason":"API_KEY_INVALID"', status: "INVALID_ARGUMENT" }],
    [401, "Check the API key.", {}],
    [403, "Check the API key.", { status: "PERMISSION_DENIED" }],
    [429, "Try again later.", { status: "RESOURCE_EXHAUSTED" }],
  ])("an error of the list with status %s says: %s", async (status, advice, error) => {
    listed = () => json({ error: { code: status, ...error } }, status);
    await expect(uiAction("listModels")).rejects.toThrow(`(HTTP ${status}). ${advice}`);
  });

  it("an error of the service that keeps the key does not show the key", async () => {
    keyLookup = () => Promise.reject(new Error("no made-up-key"));
    await expect(uiAction("listModels")).rejects.toThrow(/^The saved Gemini key could not be read\.$/);
    await expect(uiAction("saveConnection", { defaultModel: "gemini-3.8-flash" })).rejects.toThrow(/^The saved Gemini key/);
    const error = await uiAction("saveConnection", { apiKey: " made-up-key " }).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(inspect(error)).not.toContain("made-up-key");
  });

  it("is offered for and checked with the key another person has just saved, not a cached one", async () => {
    cachedKey = "earlier-made-up-key";
    await uiAction("listModels");
    expect(await uiAction("saveConnection", { defaultModel: "gemini-3.8-flash" })).toEqual({ banner: "saved" });
    expect(listReads).toEqual(["made-up-key", "made-up-key"]);
  });

  it.each([null, "made-up-key"])("is not made when the key is replaced while its list is read (cached: %s)", async (cached) => {
    cachedKey = cached;
    const { opened, open } = gate();
    listGate = opened;
    const saved = uiAction("saveConnection", { defaultModel: "gemini-3.8-flash" });
    await vi.waitFor(() => expect(listReads).toHaveLength(1));
    useKey("other-made-up-key");
    open();
    expect(await saved).toEqual({ banner: "error", message: expect.stringContaining("replaced meanwhile") });
    expect(settings).not.toHaveProperty("defaultModel");
  });

  it("cannot be made without a key", async () => {
    keyLookup = async () => null;
    expect(await uiAction("listModels")).toEqual({ options: [] });
    expect(listReads).toEqual([]);
  });
});

/** The three calls that answer with text, each with the default model. */
const calls: Array<[string, (adapter: LlmProviderAdapter) => Promise<unknown>]> = [
  ["a plain call", (adapter) => adapter.generate({ system: "s", prompt: "u" })],
  [
    "the media call",
    (adapter) => adapter.generateFromMediaFile!({ system: "s", mediaFileUri: "https://f.example/files/f1", mimeType: "audio/wav" }),
  ],
  [
    "a stream",
    async (adapter) => {
      const heard = listeners();
      await adapter.stream({ system: "s", messages: [{ role: "user", content: "u" }], ...heard });
      if (heard.onError.mock.calls.length > 0) throw heard.onError.mock.calls[0][0];
    },
  ],
];

describe.each(calls)("an error of %s", (_name, run) => {
  const failure = async () => {
    const adapter = (await createAdapter())!;
    return run(adapter).then(
      () => null,
      (error: Error & { status?: number }) => error,
    );
  };

  it.each([403, 429])("names the paid tier and the setup page when Google refuses the default model with %s", async (status) => {
    answer = () => json({ error: { code: status, message: "no quota for made-up-key" } }, status);
    const error = (await failure())!;
    expect(error.message).toMatch(/"gemini-4-neon".*paid tier only.*setup page of the Gemini connector/);
    expect(error.message).toContain("no quota for [API key]");
    expect(error.status).toBe(status);
  });

  it("does not name the tier for a default model of the free tier or for another refusal", async () => {
    answer = () => json({ error: { code: 404, message: "gemini-4-neon is gone" } }, 404);
    const gone = (await failure())!;
    expect(gone.message).not.toContain("paid tier");
    expect(gone).toMatchObject({ status: 404, message: expect.stringContaining("gemini-4-neon is gone") });
    answer = () => json({ error: { code: 429, message: "too many" } }, 429);
    // A model the caller names is not cured by another default model.
    const named = (await createAdapter())!.generate({ system: "s", prompt: "u", model: "gemini-4-carbon" });
    await expect(named).rejects.toThrow(/^((?!paid tier)[^])*$/);
    settings = { defaultModel: "gemini-3.8-flash" };
    expect((await failure())!.message).not.toContain("paid tier");
  });

  it("never holds the key, also when the key cannot be sent", async () => {
    settings = { defaultModel: "gemini-3.8-flash" };
    useKey("made-up-key\nsecond line");
    const error = (await failure())!;
    expect(error).toBeInstanceOf(Error);
    expect(`${error.message} ${error.stack} ${String(error.cause)}`).not.toMatch(/made-up-key|second line/);
    expect(requests).toEqual([]);
  });
});

describe("an error of every method of the adapter", () => {
  const file = { content: Buffer.from("x"), filename: "f.txt", mimeType: "text/plain" };
  const exits: Record<string, (adapter: LlmProviderAdapter) => Promise<unknown>> = {
    generate: calls[0][1],
    generateFromMediaFile: calls[1][1],
    stream: calls[2][1],
    generateImage: (a) => a.generateImage!({ prompt: "u" }),
    uploadFile: (a) => a.uploadFile!(file),
    listModels: (a) => a.listModels!(),
  };
  const failure = async (name: string) => exits[name]((await createAdapter())!).then(() => null, (error) => error);
  /** Google answers an upload in two steps, then says the state of the file. */
  const upload = (...states: Array<() => Response>) => {
    const answers = [
      () => new Response(null, { headers: { "x-goog-upload-url": "https://up.example/upload" } }),
      () =>
        new Response(JSON.stringify({ file: { name: "files/f", uri: "https://f.example/files/f", state: "PROCESSING" } }), {
          headers: { "x-goog-upload-status": "final" },
        }),
      ...states,
    ];
    answer = () => answers.shift()!();
  };

  it("has a test for each of them", async () => {
    const methods = Object.entries((await createAdapter())!).filter(([, member]) => typeof member === "function");
    // `deleteFile` tells no error to anybody, and Google is not asked for a batch.
    const named = methods.map(([name]) => name).filter((name) => name !== "deleteFile" && !/batch/i.test(name));
    expect(named.sort()).toEqual(Object.keys(exits).sort());
  });

  it.each(Object.keys(exits))("does not show the key when %s fails", async (name) => {
    listed = answer = () => json({ error: { code: 400, message: "bad key made-up-key" } }, 400);
    const error = await failure(name);
    expect(error).toMatchObject({ status: 400, message: expect.stringContaining("[API key]") });
    expect(inspect(error, { depth: 9, showHidden: true })).not.toContain("made-up-key");
  });

  it.each([
    ["cannot be read", () => json({ error: { code: 400, message: "bad key made-up-key" } }, 400)],
    ["is a failure", () => json({ name: "files/f", state: "FAILED", error: { message: "bad key made-up-key" } })],
  ])("does not show the key when the state of an uploaded file %s", async (_case, state) => {
    upload(state);
    const error = await failure("uploadFile");
    expect(error.message).toContain("bad key [API key]");
    expect(inspect(error, { depth: 9, showHidden: true })).not.toContain("made-up-key");
  });
});

it("an error in the middle of a stream reads the same", async () => {
  answer = () => new Response(JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "for made-up-key" } }));
  const heard = listeners();
  await (await createAdapter())!.stream({ system: "s", messages: [{ role: "user", content: "u" }], ...heard });
  const [error] = heard.onError.mock.calls[0];
  expect(error).toMatchObject({ status: 429, message: expect.stringContaining("paid tier only") });
  expect(error.message).not.toContain("made-up-key");
});

it("withoutKey cleans an error in place, its stack and its cause included, and copies the rest", () => {
  const cause = new Error("about made-up-key");
  const error = Object.assign(new TypeError("made-up-key"), { status: 401, cause, error: { message: "made-up-key" } });
  // The runtime writes the message into the stack at the first look.
  expect(`${error.stack}${cause.stack}`).toContain("made-up-key");
  expect(withoutKey(error, "made-up-key")).toBe(error);
  expect(error).toMatchObject({ status: 401, message: "[API key]", error: { message: "[API key]" } });
  expect(`${error.stack}${cause.message}${cause.stack}`).not.toContain("made-up-key");
  const body = { a: ["made-up-key", 1, null] };
  expect(withoutKey(body, "made-up-key")).toEqual({ a: ["[API key]", 1, null] });
  expect(body.a[0]).toBe("made-up-key");
  expect(withoutKey("text", undefined)).toBe("text");
  // A key saved with blanks around it is quoted without them, and blanks alone are no key.
  expect(withoutKey("bad key made-up-key.", " made-up-key\n")).toBe("bad key [API key].");
  expect(withoutKey("a text", " ")).toBe("a text");
  // The runtime's own error of an aborted call has a read-only message.
  const aborted = new AbortController();
  aborted.abort();
  expect(withoutKey(aborted.signal.reason, "made-up-key")).toMatchObject({ name: "AbortError" });
  expect(withoutKey(new DOMException("made-up-key"), "made-up-key").message).toBe("[API key]");
});

describe("an answer that did not end by itself", () => {
  const execute = vi.fn(async () => ({}));
  const tools = [{ name: "look", description: "d", parameters: { type: "object" }, execute }] as never;
  beforeEach(() => execute.mockClear());

  it.each(["MAX_TOKENS", "SAFETY", "A_LATER_REASON"])("is reported by a plain call and by the media call: %s", async (reason) => {
    answer = () => json(reply("half", reason));
    const adapter = (await createAdapter())!;
    for (const [, run] of calls.slice(0, 2)) {
      expect(await run(adapter)).toMatchObject({ text: "half", status: "incomplete", incompleteReason: reason });
    }
  });

  it("is reported when Google blocked the prompt", async () => {
    answer = () => json({ promptFeedback: { blockReason: "PROHIBITED_CONTENT" } });
    expect(await (await createAdapter())!.generate({ system: "s", prompt: "u" })).toMatchObject({
      text: null,
      status: "incomplete",
      incompleteReason: "PROHIBITED_CONTENT",
    });
  });

  it("ends a stream with an error after its text and usage, and runs no tool", async () => {
    answer = () => sse(reply("ha", null), reply("lf", "MAX_TOKENS", true), { usageMetadata: { candidatesTokenCount: 5 } });
    const heard = listeners();
    await (await createAdapter())!.stream({ system: "s", messages: [{ role: "user", content: "u" }], tools, ...heard });
    expect(heard.onTextDelta.mock.calls).toEqual([["ha"], ["lf"]]);
    expect(heard.onError.mock.calls.map(([error]) => error.message)).toEqual([expect.stringContaining("MAX_TOKENS")]);
    expect(heard.onUsageData).toHaveBeenCalledWith(expect.objectContaining({ outputTokens: 5 }));
    expect(execute).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
  });

  it("runs no tool in a plain call", async () => {
    answer = () => json(reply(null, "MALFORMED_FUNCTION_CALL", true));
    const result = await (await createAdapter())!.generate({ system: "s", prompt: "u", tools, maxSteps: 3 });
    expect(result).toMatchObject({ text: null, status: "incomplete" });
    expect(execute).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
  });

  it("is not what a complete answer is taken for", async () => {
    const adapter = (await createAdapter())!;
    expect(await adapter.generate({ system: "s", prompt: "u" })).toMatchObject({
      status: "completed",
      incompleteReason: null,
    });
    answer = () => sse(reply("ok"));
    const heard = listeners();
    await adapter.stream({ system: "s", messages: [{ role: "user", content: "u" }], ...heard });
    expect(heard.onError).not.toHaveBeenCalled();
  });

  it("has no text of an earlier step in a JSON format", async () => {
    answer = () => json(requests.length === 1 ? reply("I look first.", "STOP", true) : reply(null, "SAFETY"));
    const result = await (await createAdapter())!.generate({
      system: "s",
      prompt: "u",
      outputSchema: { type: "object" },
      tools,
      maxSteps: 2,
    });
    expect(result).toMatchObject({ text: null, status: "incomplete", incompleteReason: "SAFETY" });
    expect(requests).toHaveLength(2);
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
