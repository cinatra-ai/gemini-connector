// The key never leaves this connector in a text of Google or of the runtime: a refusal
// can quote it, and so does the runtime's error about a key that cannot be sent as a
// request header (cinatra-ai/cinatra#6978).

import type { LlmProviderAdapter } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";

const MARK = "[API key]";

/**
 * The value with the key replaced in every string of it. An error is changed in place,
 * so it stays the same error with its class, status and code; the rest is copied.
 */
export function withoutKey<T>(value: T, apiKey: string | undefined): T {
  // Google can quote a key without the blanks it was saved with.
  const key = apiKey?.trim();
  if (!key) return value;
  const seen = new Set<unknown>();
  const clean = (part: unknown): unknown => {
    if (typeof part === "string") return part.split(key).join(MARK);
    if (part === null || typeof part !== "object" || seen.has(part)) return part;
    if (part instanceof Error) {
      seen.add(part);
      const error = part as Error & Record<string, unknown>;
      for (const name of ["message", "stack", "cause", "error"]) {
        const cleaned = clean(error[name]);
        // The message of an aborted call is read-only, so it is not assigned.
        if (cleaned !== error[name]) Object.defineProperty(error, name, { value: cleaned, configurable: true });
      }
      return part;
    }
    if (Array.isArray(part)) return part.map(clean);
    if (Object.getPrototypeOf(part) !== Object.prototype) return part;
    return Object.fromEntries(Object.entries(part).map(([name, inner]) => [name, clean(inner)]));
  };
  return clean(value) as T;
}

/**
 * The adapter with the key taken out of everything that leaves it: what a method throws,
 * what it answers and what a stream reports to `onError`. Every method passes here, also
 * one added later.
 */
export function guardExits(adapter: LlmProviderAdapter, apiKey: string | undefined): LlmProviderAdapter {
  const cleaned: LlmProviderAdapter = {
    ...adapter,
    stream: (input) => adapter.stream({ ...input, onError: (error) => input.onError(withoutKey(error, apiKey)) }),
  };
  return Object.fromEntries(
    Object.entries(cleaned).map(([name, member]) => [
      name,
      typeof member !== "function"
        ? member
        : async (...args: unknown[]) => {
            try {
              return withoutKey(await (member as (...args: unknown[]) => unknown)(...args), apiKey);
            } catch (error) {
              throw withoutKey(error, apiKey);
            }
          },
    ]),
  ) as unknown as LlmProviderAdapter;
}
