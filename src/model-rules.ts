// What this connector knows about Gemini model ids: which ids belong to the
// class its default comes from, and which models take a thinking level. Model
// names change, so each rule stands here once, with the page it follows and the
// day that page was read.

import type { GenerateInput } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";

/** The reasoning efforts a caller can name. */
export type GeminiEffort = NonNullable<GenerateInput["reasoningEffort"]>;

/** The effort of a call whose caller names none. */
export const DEFAULT_GEMINI_EFFORT: GeminiEffort = "medium";

/**
 * The default model of a process that has not read the model list yet or cannot
 * read it. It equals
 * `cinatra.llmProvider.models.default` in package.json; a test keeps the two in
 * step.
 */
export const DECLARED_DEFAULT_GEMINI_MODEL = "gemini-4-neon";

/**
 * The class of the default model: Google's Neon line, its top model for general
 * work, whose id is exactly `gemini-<version>-neon`. Previews, dated snapshots,
 * other variants and moving aliases carry more than that and do not match, and
 * neither do Carbon (for complex software engineering), Helium, Hydrogen and
 * Flash.
 *
 * https://aistudio.google.com/docs/models and
 * https://aistudio.google.com/docs/models/gemini-4-neon, read on 2026-12-25.
 */
const NEON_MODEL_ID = /^gemini-(\d+)(?:\.(\d+))?-neon$/;

/** The newest model of the class in `modelIds`, or null when none belongs to it. */
export function newestNeonModel(modelIds: readonly string[]): string | null {
  let newest: { id: string; major: number; minor: number } | null = null;
  for (const id of modelIds) {
    const match = NEON_MODEL_ID.exec(id);
    if (!match) continue;
    const major = Number(match[1]);
    const minor = Number(match[2] ?? 0);
    if (!newest || major > newest.major || (major === newest.major && minor > newest.minor)) {
      newest = { id, major, minor };
    }
  }
  return newest?.id ?? null;
}

/** Variants that are not text models; their thinking levels differ or are absent. */
const OTHER_VARIANT = /image|tts|live|audio|embedding|robotics|computer-use/;

/**
 * Whether Google documents the thinking level `effort` for `model`.
 *
 * A model before Gemini 3 answers a thinking level with an error, and
 * `gemini-3-pro-preview` takes low and high only. Every other text model from
 * Gemini 3 on takes low, medium and high, `gemini-helium` included, whose id
 * carries no version. Neon thinks at high when no level is sent. An id this rule
 * cannot place gets no level.
 *
 * https://aistudio.google.com/docs/thinking and `ThinkingConfig` on
 * https://aistudio.google.com/api-reference/generate-content, read on
 * 2026-12-25.
 */
export function takesThinkingLevel(model: string, effort: GeminiEffort): boolean {
  const id = model.replace(/^models\//, "");
  if (OTHER_VARIANT.test(id)) return false;
  if (id === "gemini-helium") return true;
  if (id === "gemini-3-pro-preview") return effort !== "medium";
  const version = /^gemini-(\d+)(?:\.\d+)?-/.exec(id);
  return version !== null && Number(version[1]) >= 3;
}
