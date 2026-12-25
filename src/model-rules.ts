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
 * The model of a first start whose model list cannot be read. It equals
 * `cinatra.llmProvider.models.default` in package.json; a test keeps the two in
 * step.
 */
export const DECLARED_DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";

/**
 * The class of the default model: a stable Flash model, whose id is exactly
 * `gemini-<version>-flash`. Lite, image, speech and live variants, previews,
 * dated snapshots and the moving `-latest` aliases carry more than that and do
 * not match. The Gemini 4 names (Carbon, Neon, Helium, Hydrogen) are not called
 * Flash by Google, so none of them is taken for one.
 *
 * https://aistudio.google.com/docs/models, read on 2026-12-25.
 */
const FLASH_MODEL_ID = /^gemini-(\d+)(?:\.(\d+))?-flash$/;

/** The newest model of the class in `modelIds`, or null when none belongs to it. */
export function newestFlashModel(modelIds: readonly string[]): string | null {
  let newest: { id: string; major: number; minor: number } | null = null;
  for (const id of modelIds) {
    const match = FLASH_MODEL_ID.exec(id);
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
 * carries no version. An id this rule cannot place gets no level.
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
