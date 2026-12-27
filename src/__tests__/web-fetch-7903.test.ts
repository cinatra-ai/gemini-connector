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
const realFetch = globalThis.fetch;
beforeEach(() => {
  bodies = [];
  vi.mocked(writeGeminiLogFile).mockClear();
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const answer = { candidates: [{ content: { parts: [{ text: "done" }], role: "model" }, urlContextMetadata: READ }] };
    return String(input instanceof Request ? input.url : input).includes("streamGenerateContent")
      ? new Response(`data: ${JSON.stringify(answer)}\r\n\r\n`, { headers: { "content-type": "text/event-stream" } })
      : new Response(JSON.stringify(answer), { headers: { "content-type": "application/json" } });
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

    it(`${road}: is refused beside a function, and for a model before Gemini 3, before any request`, async () => {
      await expect(call([WEB_FETCH, LOOKUP])).rejects.toMatchObject({
        code: "web_fetch_unavailable",
        message: "Gemini cannot open a web page in a step that also uses other tools.",
      });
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

  it("logs which address was opened", async () => {
    await generate([WEB_FETCH]);
    expect(vi.mocked(writeGeminiLogFile).mock.calls.map(([entry]) => entry).find((e) => e.kind === "response")!.body)
      .toMatchObject({ urlContextMetadata: READ });
  });
});
