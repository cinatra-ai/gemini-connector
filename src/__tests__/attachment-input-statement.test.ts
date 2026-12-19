import { describe, it, expect, vi } from "vitest";
import { validateLlmAttachmentInput } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";

// The adapter states the attachment input Gemini accepts through its
// `attachmentInput` member (cinatra-ai/cinatra#5113), so the host needs no rule
// of its own.

// The adapter's request-header builder and log writer come from the
// connector's own `../index`; mock them so the adapter builds without a host.
vi.mock("../index", () => ({
  buildGeminiRequestHeaders: () => ({}),
  writeGeminiLogFile: async () => {},
}));

import { createGeminiProviderAdapter, GEMINI_ATTACHMENT_INPUT } from "../adapter/gemini-adapter";
import { geminiUserParts } from "../adapter/adapter-floor";

const MB = 1024 * 1024;

// The rule the host applies for Gemini before this change. The adapter must
// state exactly this, so the host reading it changes nothing for a person.
const HOST_RULE_TODAY = {
  modelPrefixes: ["gemini"],
  mimeTypes: [
    "application/pdf",
    "text/plain",
    "text/markdown",
    "text/csv",
    "application/json",
    "image/",
    "audio/",
    "video/",
  ],
  maxBytes: 100 * MB,
  nativeKind: "gemini_file_data",
  cacheTtlMs: 47 * 60 * 60 * 1000,
  providerFileIdIsUrl: true,
};

function statement() {
  const attachmentInput = createGeminiProviderAdapter("k").attachmentInput;
  if (!attachmentInput) throw new Error("the adapter states no attachment input");
  return attachmentInput;
}

describe("the adapter's attachment input statement", () => {
  it("states one rule, the same the host applies today", () => {
    expect(statement()).toBe(GEMINI_ATTACHMENT_INPUT);
    expect(statement().rules).toEqual([HOST_RULE_TODAY]);
  });

  it("passes the SDK check whole, and the host reads the same rule back", () => {
    const checked = validateLlmAttachmentInput(statement());
    expect(checked).toEqual({ ok: true, value: { rules: [HOST_RULE_TODAY] } });
  });

  it("names no media type twice, and a file handed back with the stated label reaches the request", () => {
    const [rule] = statement().rules;
    expect(new Set(rule.mimeTypes).size).toBe(rule.mimeTypes.length);
    const part = { nativeKind: rule.nativeKind, providerFileId: "https://files.example/f1", mime: "image/png" };
    expect(geminiUserParts("look", [part])).toEqual([
      { text: "look" },
      { fileData: { mimeType: "image/png", fileUri: "https://files.example/f1" } },
    ]);
  });
});
