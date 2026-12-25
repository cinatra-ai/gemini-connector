// The default model of this connector: the newest model of its class in Google's
// own model list (cinatra-ai/cinatra#6978). The answer stays in the memory of the
// process, one per key; nothing is stored. A list that cannot be read never stops
// a call: the last answer of this process counts, else the declared default.

import { GoogleGenAI } from "@google/genai";
import { DECLARED_DEFAULT_GEMINI_MODEL, newestNeonModel } from "./model-rules";

const READ_INTERVAL_MS = 24 * 60 * 60 * 1000;
const READ_TIMEOUT_MS = 5_000;

type Latest = {
  /** The last answer of the list; until there is one, the declared default. */
  model: string;
  /** When the last read ended, a failed one included, on the process's own clock. */
  readAt: number | null;
  /** The read under way, which calls that arrive meanwhile share. */
  reading: Promise<void> | null;
};

const latestByKey = new Map<string, Latest>();

function latestFor(apiKey: string): Latest {
  let latest = latestByKey.get(apiKey);
  if (!latest) {
    latest = { model: DECLARED_DEFAULT_GEMINI_MODEL, readAt: null, reading: null };
    latestByKey.set(apiKey, latest);
  }
  return latest;
}

export type ListedGeminiModel = { id: string; name: string };

/** The models this key can use for text, as Google lists them. Whoever reads the
 *  list, the latest model of the key comes from it from then on. */
export async function listGeminiModels(apiKey: string): Promise<ListedGeminiModel[]> {
  const pager = await new GoogleGenAI({ apiKey }).models.list({
    config: { pageSize: 1000, abortSignal: AbortSignal.timeout(READ_TIMEOUT_MS) },
  });
  const models: ListedGeminiModel[] = [];
  for await (const { name, displayName, supportedActions } of pager) {
    if (!name || (supportedActions && !supportedActions.includes("generateContent"))) continue;
    const id = name.replace(/^models\//, "");
    models.push({ id, name: displayName || id });
  }
  const latest = latestFor(apiKey);
  const newest = newestNeonModel(models.map(({ id }) => id));
  if (newest) {
    latest.model = newest;
  } else {
    console.warn(
      "[gemini-connector] no model in Google's list belongs to the default class; the last known one stays.",
    );
  }
  latest.readAt = performance.now();
  return models;
}

/** What the log says about a failed read: the HTTP status or the kind of error. Never
 *  its message, which can quote the key. */
function failureClass(error: unknown): string {
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number") return `HTTP ${status}`;
  return error instanceof Error ? error.name : "unknown error";
}

/** The latest model for this key. The first call of the process and then one call
 *  a day read the list. Never throws. */
export async function latestGeminiModel(apiKey: string): Promise<string> {
  const latest = latestFor(apiKey);
  if (!latest.reading && (latest.readAt === null || performance.now() - latest.readAt >= READ_INTERVAL_MS)) {
    latest.reading = listGeminiModels(apiKey)
      .then(
        () => {},
        (error) => {
          latest.readAt = performance.now();
          console.warn(
            "[gemini-connector] Google's model list could not be read; the last known latest model stays:",
            failureClass(error),
          );
        },
      )
      .finally(() => {
        latest.reading = null;
      });
  }
  await latest.reading;
  return latest.model;
}
