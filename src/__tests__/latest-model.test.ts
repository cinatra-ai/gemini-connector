// The default model is the newest one of its class in Google's own list
// (cinatra-ai/cinatra#6978). The real `@google/genai` client runs against made-up
// lists: `globalThis.fetch` is stubbed, so no request leaves the test.

import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LlmProviderAdapter } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";
import { _resetGeminiDepsForTests } from "../deps";
import { DECLARED_DEFAULT_GEMINI_MODEL, newestFlashModel } from "../model-rules";
import { register } from "../register";

const DAY_MS = 24 * 60 * 60 * 1000;

/** What Google lists today, as far as it bears on the class. */
const LISTED = [
  "gemini-2.5-flash",
  "gemini-3.6-flash",
  "gemini-3.8-flash",
  "gemini-3.8-flash-tts",
  "gemini-3.5-flash-lite",
  "gemini-3-flash-preview",
  "gemini-3.1-flash-image",
  "gemini-flash-latest",
  "gemini-omni-1.2-flash",
  "gemini-helium",
];

let listed: string[] | "unreadable";
let listReads: number;
let requests: Array<{ path: string; body: Record<string, unknown> }>;
let rows: Map<string, unknown>;
let actions: Map<string, (input: unknown) => Promise<unknown>>;
let createAdapter: () => Promise<LlmProviderAdapter | null>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const defaultModel = async () => (await createAdapter())!.defaultModel;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-25T08:00:00Z") });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  listed = LISTED;
  listReads = 0;
  requests = [];
  rows = new Map();
  actions = new Map();
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    if (pathname.endsWith("/models")) {
      listReads += 1;
      if (listed === "unreadable") return json({ error: { code: 403, message: "no list" } }, 403);
      return json({ models: listed.map((id) => ({ name: `models/${id}` })) });
    }
    requests.push({ path: pathname, body: JSON.parse(String(init?.body)) });
    return json({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }] });
  });

  const services: Record<string, unknown> = {
    "@cinatra-ai/host:connector-config": {
      read: (id: string, fallback: unknown) => (rows.has(id) ? rows.get(id) : fallback),
      write: (id: string, value: unknown) => void rows.set(id, value),
    },
    "@cinatra-ai/host:runtime-mode": { isDevelopment: () => false },
    "@cinatra-ai/host:extension-action-guard": { require: async () => {} },
    "nango-system": {
      isNangoConfigured: () => true,
      getPrimarySavedNangoConnection: () => ({ providerConfigKey: "p", connectionId: "c" }),
      getNangoCredentials: async () => ({ apiKey: "made-up-key" }),
      ensureNangoIntegration: async () => ({}),
      importNangoConnection: async () => ({}),
      saveNangoConnectionRecord: async () => ({}),
      deleteNangoConnection: async () => ({}),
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
  it("takes the newest stable Flash model and no other variant", () => {
    expect(newestFlashModel(LISTED)).toBe("gemini-3.8-flash");
  });

  it("compares versions as numbers", () => {
    expect(newestFlashModel(["gemini-3.9-flash", "gemini-3.10-flash"])).toBe("gemini-3.10-flash");
    expect(newestFlashModel(["gemini-3.10-flash", "gemini-4-flash"])).toBe("gemini-4-flash");
  });

  it.each([
    "gemini-9-flash-preview",
    "gemini-9-flash-preview-09-2027",
    "gemini-9-flash-001",
    "gemini-9-flash-lite",
    "gemini-9-pro",
    "gemini-flash-latest",
  ])("never takes %s", (id) => {
    expect(newestFlashModel([id])).toBeNull();
    expect(newestFlashModel([id, "gemini-3.6-flash"])).toBe("gemini-3.6-flash");
  });
});

describe("the default model of a call that names none", () => {
  it("is a newer model as soon as Google lists it, and the call is sent to it", async () => {
    expect(await defaultModel()).toBe("gemini-3.8-flash");
    listed = [...LISTED, "gemini-9.1-flash"];
    vi.advanceTimersByTime(DAY_MS);
    const adapter = (await createAdapter())!;
    expect(adapter.defaultModel).toBe("gemini-9.1-flash");
    await adapter.generate({ system: "s", prompt: "u" });
    expect(requests[0].path).toContain("/models/gemini-9.1-flash:generateContent");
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

  it("is the declared one on a first start without a readable list, asked for once a day", async () => {
    listed = "unreadable";
    expect(await defaultModel()).toBe(DECLARED_DEFAULT_GEMINI_MODEL);
    expect(await defaultModel()).toBe(DECLARED_DEFAULT_GEMINI_MODEL);
    expect(listReads).toBe(1);
  });

  it.each([
    ["the list cannot be read", "unreadable" as const],
    ["no listed model belongs to the class", ["gemini-neon", "gemini-9-flash-preview"]],
  ])("stays the last known one when %s, with one log line", async (_case, next) => {
    listed = [...LISTED, "gemini-9.1-flash"];
    await defaultModel();
    listed = next;
    vi.advanceTimersByTime(DAY_MS);
    expect(await defaultModel()).toBe("gemini-9.1-flash");
    expect(await defaultModel()).toBe("gemini-9.1-flash");
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it("is read anew when a key is saved, and forgotten when the connection is cleared", async () => {
    await defaultModel();
    listed = [...LISTED, "gemini-9.1-flash"];
    await actions.get("saveConnection")!({ apiKey: "made-up-key" });
    expect(await defaultModel()).toBe("gemini-9.1-flash");
    expect(listReads).toBe(2);

    listed = "unreadable";
    await actions.get("clearConnection")!({});
    expect(await defaultModel()).toBe(DECLARED_DEFAULT_GEMINI_MODEL);
  });

  it("does not touch the settings row", async () => {
    rows.set("gemini", { loggingEnabled: true });
    await defaultModel();
    expect(rows.get("gemini")).toEqual({ loggingEnabled: true });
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
