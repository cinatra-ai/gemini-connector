/**
 * cinatra-ai/cinatra#7903: the tool `web_fetch` opens the page at a given address.
 * It goes out as Gemini's `url_context`; a call that Gemini cannot combine it with
 * is refused with a sentence, never sent without it. The real SDK runs and `fetch`
 * is intercepted, so the asserted body is the one on the wire.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LlmTool, StreamInput } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";

vi.mock("../index", () => ({
  buildGeminiRequestHeaders: () => ({}),
  writeGeminiLogFile: vi.fn(async () => {}),
}));

import { createGeminiProviderAdapter } from "../adapter/gemini-adapter";
import { writeGeminiLogFile } from "../index";

const WEB_FETCH = { type: "web_fetch" } as unknown as LlmTool;
const LOOKUP: LlmTool = { name: "lookup", description: "d", parameters: { type: "object", properties: {} }, execute: async () => ({}) };
const READ = { urlMetadata: [{ retrievedUrl: "https://example.test/article", urlRetrievalStatus: "URL_RETRIEVAL_STATUS_SUCCESS" }] };

let bodies: Array<Record<string, unknown>> = [];
// The metadata of each chunk of a streamed answer.
let chunks: unknown[] = [READ];
const realFetch = globalThis.fetch;
beforeEach(() => {
  bodies = [];
  chunks = [READ];
  vi.mocked(writeGeminiLogFile).mockClear();
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const answer = (read: unknown) => ({ candidates: [{ content: { parts: [{ text: "done" }], role: "model" }, urlContextMetadata: read }] });
    return String(input instanceof Request ? input.url : input).includes("streamGenerateContent")
      ? new Response(chunks.map((read) => `data: ${JSON.stringify(answer(read))}\r\n\r\n`).join(""), { headers: { "content-type": "text/event-stream" } })
      : new Response(JSON.stringify(answer(READ)), { headers: { "content-type": "application/json" } });
  }) as unknown as typeof globalThis.fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const adapter = () => createGeminiProviderAdapter("test-api-key");
const generate = (tools: LlmTool[], model?: string) => adapter().generate({ system: "s", prompt: "p", tools, model });
const stream = (tools: LlmTool[], model?: string) =>
  adapter().stream({
    system: "s", messages: [{ role: "user", content: "p" }], tools, model, maxSteps: 1,
    onTextDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onStepStart: () => {}, onStepEnd: () => {},
    onError: (e: Error) => { throw e; },
  } as StreamInput);

describe("the tool web_fetch", () => {
  it("is stated by the adapter", () => {
    expect((adapter() as { webFetch?: true }).webFetch).toBe(true);
  });

  for (const [road, call] of [["generate", generate], ["stream", stream]] as const) {
    it(`${road}: goes out as url_context`, async () => {
      await call([WEB_FETCH]);
      expect(bodies[0]!.tools).toEqual([{ urlContext: {} }]);
    });

    it(`${road}: is refused beside any other tool, and for a model before Gemini 3, before any request`, async () => {
      const mcp = { type: "mcp", serverLabel: "m", serverUrl: "https://mcp.example.test" } as unknown as LlmTool;
      for (const other of [LOOKUP, { type: "web_search" } as LlmTool, mcp]) {
        await expect(call([WEB_FETCH, other])).rejects.toMatchObject({
          code: "web_fetch_unavailable",
          message: "Gemini cannot open a web page in a step that also uses other tools.",
        });
      }
      await expect(call([WEB_FETCH], "gemini-2.5-flash")).rejects.toMatchObject({
        code: "web_fetch_unavailable",
        message: 'The model "gemini-2.5-flash" cannot open a web page. Choose a Gemini 3 model or a newer one.',
      });
      expect(bodies).toHaveLength(0);
    });

    it(`${road}: changes nothing for a call without it`, async () => {
      await call([LOOKUP]);
      expect(bodies[0]!.tools).toEqual([{ functionDeclarations: [expect.objectContaining({ name: "lookup" })] }]);
      bodies = [];
      await call([{ type: "web_search" }]);
      expect(bodies[0]).not.toHaveProperty("tools");
    });
  }

  const loggedAnswer = () =>
    vi.mocked(writeGeminiLogFile).mock.calls.map(([entry]) => entry).find((e) => e.kind === "response")!.body;

  it("generate: logs which address was opened", async () => {
    await generate([WEB_FETCH]);
    expect(loggedAnswer()).toMatchObject({ urlContextMetadata: READ });
  });

  it("stream: logs every address of every chunk with its last state", async () => {
    const page = (retrievedUrl: string, state: string) => ({ retrievedUrl, urlRetrievalStatus: `URL_RETRIEVAL_STATUS_${state}` });
    const [first, a, b] = ["https://example.test/first", "https://example.test/a", "https://example.test/b"];
    chunks = [
      { urlMetadata: [page(first, "SUCCESS"), page(a, "UNSPECIFIED")] },
      undefined,
      { urlMetadata: [page(a, "SUCCESS"), page(b, "ERROR")] },
      undefined,
    ];
    await stream([WEB_FETCH]);
    expect(loggedAnswer()).toMatchObject({
      urlContextMetadata: { urlMetadata: [page(first, "SUCCESS"), page(a, "SUCCESS"), page(b, "ERROR")] },
    });
  });

  it("stream: logs no address when Gemini names none, and says nothing about pages without the tool", async () => {
    chunks = [undefined];
    await stream([WEB_FETCH]);
    expect(loggedAnswer()).toMatchObject({ urlContextMetadata: null });
    vi.mocked(writeGeminiLogFile).mockClear();
    await stream([LOOKUP]);
    expect(loggedAnswer()).not.toHaveProperty("urlContextMetadata");
  });
});
