// The prices this connector states for its models: `readPricing` on its
// `llm-provider-surface` (cinatra-ai/cinatra#5066). `perImageUsd` is US dollars
// per produced image, `inputPerMillion` US dollars per million prompt tokens,
// both at the standard service tier that `generateImage` calls. A static
// statement: no network call, no credential, no schedule.
//
// The numbers and the date are those of core's own image price table
// (packages/metric-cost-api/src/pricing/index.ts) at core commit 4cab770f4.
//
// The image model's entry states no output rate, so it prices no text call.
// Core's table holds no text or batch price for a Gemini model: core reads its
// price list for those.

// Declared here and not taken from the SDK's surface type: `readPricing` is a
// member of that type since SDK 2.13.0 only, and the declared `sdkAbiRange`
// starts below it.
type StatedImagePrice = { model: string; perImageUsd: number; inputPerMillion: number; asOf: string };

const PRICES: readonly StatedImagePrice[] = [
  { model: "gemini-2.5-flash-image", perImageUsd: 0.039, inputPerMillion: 0.3, asOf: "2026-08-11" },
];

/** A fresh copy on every read, so a reader cannot change what the next one gets. */
export function readGeminiModelPrices(): StatedImagePrice[] {
  return PRICES.map((price) => ({ ...price }));
}
