// cinatra#6784: a request to Gemini carries only the headers Gemini needs.
//
// The host may offer the instance's own MCP client as a host service whose
// `buildHeaders()` returns the client id and the client SECRET. This suite
// activates the connector through `register(ctx)` with that service present and
// drives every request kind of the adapter through the REAL `@google/genai`
// client, with only `fetch` replaced. It pins the EXACT header names that reach
// `fetch`: the connector's own plus the ones the SDK adds. A header added later
// fails here, whatever its name and wherever it comes from.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LlmProviderAdapter } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";

import { register } from "../register";
import { _resetGeminiDepsForTests } from "../deps";

type Impl = Record<string, unknown>;

/** A key of its own for each activation: the model list is read once a day per key. */
let activations = 0;

function activate(): Record<string, Impl> {
  const apiKey = `gemini-key-${++activations}`;
  const services: Record<string, unknown> = {
    "@cinatra-ai/host:mcp-self-client": {
      buildHeaders: () => ({
        "X-Cinatra-MCP-Client-Id": "self-client-id",
        "X-Cinatra-MCP-Client-Secret": "self-client-secret",
        "X-Cinatra-MCP-Server-Url": "https://instance.example/api/mcp",
        "X-Cinatra-MCP-Client-Scope": "mcp",
      }),
    },
    "@cinatra-ai/host:connector-config": {
      read: (_id: string, fallback: unknown) => fallback,
      write: () => {},
    },
    "@cinatra-ai/host:runtime-mode": { isDevelopment: () => false },
    "nango-system": {
      isNangoConfigured: () => true,
      getPrimarySavedNangoConnection: () => ({ providerConfigKey: "p", connectionId: "c" }),
      getNangoCredentials: async () => ({ apiKey }),
    },
  };
  const registered: Record<string, Impl> = {};
  register({
    capabilities: {
      registerProvider: (capability: string, provider: { impl: Impl }) => {
        registered[capability] = provider.impl;
      },
      resolveProviders: (capability: string) =>
        services[capability] === undefined
          ? []
          : [{ packageName: "@cinatra-ai/host", impl: services[capability] }],
    },
    ui: {
      registerSetupSurface: () => {},
      registerSettingsSurface: () => {},
      registerAction: () => {},
    },
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
  } as never);
  return registered;
}

const FILE_URI = "https://generativelanguage.googleapis.com/v1beta/files/f1";
const UPLOAD_URL = "https://generativelanguage.googleapis.com/upload/session-1";
const ANSWER = {
  candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
};

const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json", ...headers } });

const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const file = (state: string) => ({ name: "files/f1", uri: FILE_URI, state });
  if (url === UPLOAD_URL) return json({ file: file("PROCESSING") }, { "x-goog-upload-status": "final" });
  if (url.includes("/upload/")) return json({}, { "x-goog-upload-url": UPLOAD_URL });
  if (url.includes("/files/f1")) return json(init?.method === "DELETE" ? {} : file("ACTIVE"));
  if (url.includes(":streamGenerateContent")) {
    return new Response(`data: ${JSON.stringify(ANSWER)}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  }
  if (url.includes(":generateContent")) return json(ANSWER);
  return json({ models: [{ name: "models/gemini-4-neon" }] });
});

/** Each request sent: method and path, then its sorted lower-case header names. */
function sentRequests() {
  return fetchMock.mock.calls.map(([input, init]) => [
    `${init?.method} ${new URL(String(input)).pathname}`,
    [...new Headers(init?.headers).keys()].sort(),
  ]);
}

/** What every request carries: the content type, the SDK's two agent headers, the API key. */
const BASE = ["content-type", "user-agent", "x-goog-api-client", "x-goog-api-key"];
/** The SDK's resumable upload adds its protocol headers to the two upload requests. */
const UPLOAD_START = [
  ...BASE,
  "x-goog-upload-command",
  "x-goog-upload-header-content-length",
  "x-goog-upload-header-content-type",
  "x-goog-upload-protocol",
];
const UPLOAD_BYTES = ["content-length", ...BASE, "x-goog-upload-command", "x-goog-upload-offset"];

let registered: Record<string, Impl>;
let adapter: LlmProviderAdapter;

beforeEach(async () => {
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  registered = activate();
  const surface = registered["llm-provider-adapter"] as {
    createAdapter: () => Promise<LlmProviderAdapter | null>;
  };
  adapter = (await surface.createAdapter())!;
  expect(adapter).not.toBeNull();
  // createAdapter() reads the model list; the cases below look at their own requests.
  expect(sentRequests()).toEqual([["GET /v1beta/models", BASE]]);
  fetchMock.mockClear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  _resetGeminiDepsForTests();
});

describe("headers sent to Gemini while the host offers the instance's MCP client", () => {
  const MODEL_PATH = "/v1beta/models/gemini-3.5-flash";

  it("the model list request", async () => {
    await adapter.listModels!();
    expect(sentRequests()).toEqual([["GET /v1beta/models", BASE]]);
  });

  it("the generate request", async () => {
    await adapter.generate({ model: "gemini-3.5-flash", system: "s", prompt: "u" });
    expect(sentRequests()).toEqual([[`POST ${MODEL_PATH}:generateContent`, BASE]]);
  });

  it("the stream request", async () => {
    await adapter.stream({
      model: "gemini-3.5-flash",
      system: "s",
      messages: [{ role: "user", content: "u" }],
      onStepStart: () => {},
      onTextDelta: () => {},
      onToolCall: () => {},
      onToolResult: () => {},
      onStepEnd: () => {},
      onError: (error) => {
        throw error;
      },
    });
    expect(sentRequests()).toEqual([[`POST ${MODEL_PATH}:streamGenerateContent`, BASE]]);
  });

  it("the media file request", async () => {
    await adapter.generateFromMediaFile!({
      model: "gemini-3.5-flash",
      system: "s",
      mediaFileUri: FILE_URI,
      mimeType: "audio/mpeg",
    });
    expect(sentRequests()).toEqual([[`POST ${MODEL_PATH}:generateContent`, BASE]]);
  });

  it("the image request", async () => {
    await adapter.generateImage!({ model: "gemini-3.5-flash", prompt: "p" });
    expect(sentRequests()).toEqual([[`POST ${MODEL_PATH}:generateContent`, BASE]]);
  });

  it("the file upload, file state and file delete requests", async () => {
    const ref = await adapter.uploadFile!({
      content: new Uint8Array([1, 2, 3]),
      filename: "a.txt",
      mimeType: "text/plain",
    });
    await adapter.deleteFile!(ref);
    expect(sentRequests()).toEqual([
      ["POST /upload/v1beta/files", UPLOAD_START],
      ["POST /upload/session-1", UPLOAD_BYTES],
      ["GET /v1beta/files/f1", BASE],
      ["DELETE /v1beta/files/f1", BASE],
    ]);
  });

  it("the header builder the host calls returns only the key, the content type and the caller's own headers", () => {
    const build = registered["llm-provider-surface"].buildRequestHeaders as (
      input: Record<string, unknown>,
    ) => Record<string, string>;
    expect(build({})).toEqual({});
    expect(
      build({ apiKey: "k", contentType: "application/json", extraHeaders: { "X-Goog-Extra": "1" } }),
    ).toEqual({ "Content-Type": "application/json", "x-goog-api-key": "k", "X-Goog-Extra": "1" });
  });
});
