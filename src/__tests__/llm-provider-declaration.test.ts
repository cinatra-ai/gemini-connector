// What this connector offers, written out: a change of the manifest changes this file
// too. Core runs this suite when it takes a new version of the connector.

import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("declares the Gemini provider, models and capabilities", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  const { provider, models, capabilities } = manifest.cinatra.llmProvider;
  expect(provider).toBe("gemini");
  expect(models.allowed).toEqual(["gemini-4-neon", "gemini-3.5-flash"]);
  expect(models.default).toBe("gemini-4-neon");
  expect(models.allowed).toContain(models.default);
  expect(capabilities).toEqual({
    function_tools: true,
    media_input: true,
    native_mcp: { status: "unsupported" },
  });
});
