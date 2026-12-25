// The default model is the newest one of its class in Google's own list
// (cinatra-ai/cinatra#6978). The real `@google/genai` client runs against made-up
// lists: `globalThis.fetch` is stubbed, so no request leaves the test.

import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LlmProviderAdapter } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";
import { DECLARED_DEFAULT_GEMINI_MODEL, newestNeonModel } from "../model-rules";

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
/** A list read waits for this, so a test can act while the read is under way. */
let listGate: Promise<void>;
/** The key of each list read. */
let listReads: Array<string | null>;
let requests: Array<{ path: string; body: Record<string, unknown> }>;
/** How the connection service answers a request for the key. */
let keyLookup: () => Promise<{ apiKey: string } | null>;
let createAdapter: () => Promise<LlmProviderAdapter | null>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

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
  const services: Record<string, unknown> = {
    "@cinatra-ai/host:connector-config": {
      read: (_id: string, fallback: unknown) => fallback,
      write: () => {
        throw new Error("nothing about the model is stored");
      },
    },
    "@cinatra-ai/host:runtime-mode": { isDevelopment: () => false },
    "nango-system": {
      isNangoConfigured: () => true,
      getPrimarySavedNangoConnection: () => ({ providerConfigKey: "p", connectionId: "c" }),
      getNangoCredentials: () => keyLookup(),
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
      registerAction: () => {},
    },
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
  } as never);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  listed = LISTED;
  listGate = Promise.resolve();
  listReads = [];
  requests = [];
  useKey("made-up-key");
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    if (pathname.endsWith("/models")) {
      const answer = listed;
      listReads.push(new Headers(init?.headers).get("x-goog-api-key"));
      await new Promise<void>((resolve, reject) => {
        void listGate.then(resolve);
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      });
      if (answer === "unreadable") return json({ error: { code: 503, message: "made-up-key has no list" } }, 503);
      return json({ models: answer.map((id) => ({ name: `models/${id}` })) });
    }
    requests.push({ path: pathname, body: JSON.parse(String(init?.body)) });
    return json({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }] });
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
