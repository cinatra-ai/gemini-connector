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
 * Whether `model` is a text model of Gemini 3 or later, all of which think.
 * `gemini-helium` carries no version. A moving alias such as `gemini-flash-latest`
 * "points to the latest release for a specific model variation", and the latest
 * release of each one is of Gemini 3 or later. Google also documents thinking for
 * Gemini 2.5, in another form that this connector does not send.
 *
 * https://aistudio.google.com/docs/models, read on 2026-12-25.
 */
function isThinkingModel(id: string): boolean {
  if (OTHER_VARIANT.test(id)) return false;
  if (id === "gemini-helium" || /^gemini-(pro|flash|flash-lite)-latest$/.test(id)) return true;
  const version = /^gemini-(\d+)(?:\.\d+)?-/.exec(id);
  return version !== null && Number(version[1]) >= 3;
}

/**
 * Whether Google documents the thinking level `effort` for `model`.
 *
 * A model before Gemini 3 answers a thinking level with an error, and
 * `gemini-3-pro-preview` takes low and high only. Every other text model from
 * Gemini 3 on takes low, medium and high. Neon thinks at high when no level is
 * sent. An id this rule cannot place gets no level.
 *
 * https://aistudio.google.com/docs/thinking and `ThinkingConfig` on
 * https://aistudio.google.com/api-reference/generate-content, read on
 * 2026-12-25.
 */
export function takesThinkingLevel(model: string, effort: GeminiEffort): boolean {
  const id = model.replace(/^models\//, "");
  if (id === "gemini-3-pro-preview") return effort !== "medium";
  return isThinkingModel(id);
}

/**
 * Whether the connector opens a web page with `model`: every text model of Gemini 3 or
 * later. Of the older ones Google names `gemini-2.5-flash-lite` only, and it documents a
 * JSON format together with a built-in tool for Gemini 3 and 4 only.
 *
 * https://aistudio.google.com/docs/url-context and
 * https://aistudio.google.com/docs/structured-output, read on 2026-12-27.
 */
export function readsWebPages(model: string): boolean {
  return isThinkingModel(model.replace(/^models\//, ""));
}

/**
 * The longest answer of the models that think, the thinking included. Google calls
 * 8,192 a low cap and names no smaller reserve for the thinking: "Remove hardcoded
 * low caps (such as 8,192) or raise `max_output_tokens` to 65,536."
 *
 * https://aistudio.google.com/docs/whats-new-gemini-4-neon and the pages of
 * gemini-3.5-flash, gemini-3.8-flash, gemini-4-carbon and gemini-helium below
 * https://aistudio.google.com/docs/models, read on 2026-12-25.
 */
export const MAX_OUTPUT_TOKENS = 65_536;

/**
 * The output limit to send for a caller's limit, which means the answer. A model
 * that thinks gets its own maximum, because Google counts the thinking toward the
 * limit. Every other model gets the caller's limit unchanged.
 */
export function outputLimitFor(model: string, answerLimit: number | undefined): number | undefined {
  if (answerLimit === undefined) return undefined;
  return isThinkingModel(model.replace(/^models\//, "")) ? MAX_OUTPUT_TOKENS : answerLimit;
}

/**
 * Whether Google offers `model` on its paid tier only: the Neon and Carbon lines.
 *
 * https://aistudio.google.com/docs/pricing, read on 2026-12-25.
 */
export function needsPaidTier(model: string): boolean {
  return /^gemini-\d+(?:\.\d+)?-(?:neon|carbon)$/.test(model);
}

/** Whether the setup page offers `model` as the default one: a Gemini text model
 *  that is no preview and no experiment. */
export function isSelectableModel(model: string): boolean {
  return /^gemini-/.test(model) && !OTHER_VARIANT.test(model) && !/preview|(?:^|-)exp(?:-|$)/.test(model);
}

/** The value the setup page's select sends for "no model chosen". */
export const LATEST_MODEL_OPTION = "latest";
