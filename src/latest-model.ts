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
  /** The read under way. Everybody who needs the list meanwhile waits for this one, so
   *  an older read can never end after a newer one. */
  reading: Promise<ListedGeminiModel[]> | null;
};

export type ListedGeminiModel = { id: string; name: string };

const latestByKey = new Map<string, Latest>();

function latestFor(apiKey: string): Latest {
  let latest = latestByKey.get(apiKey);
  if (!latest) {
    latest = { model: DECLARED_DEFAULT_GEMINI_MODEL, readAt: null, reading: null };
    latestByKey.set(apiKey, latest);
  }
  return latest;
}

/** Why there is no list, in this connector's own words: a page and a log can show it.
 *  Google's own text stays out, because it can quote the key. */
export class ModelListError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "ModelListError";
  }
}

/** Asks Google for the list and keeps the models for text. An answer that is no readable
 *  list, or that names no model or holds a blank name, is an error: it says nothing about the
 *  models of the key. */
async function requestList(apiKey: string): Promise<ListedGeminiModel[]> {
  const pager = await new GoogleGenAI({ apiKey }).models.list({
    config: { pageSize: 1000, abortSignal: AbortSignal.timeout(READ_TIMEOUT_MS) },
  });
  const models: ListedGeminiModel[] = [];
  let named = 0;
  for await (const { name, displayName, supportedActions } of pager) {
    const id = name?.replace(/^models\//, "").trim();
    if (!id) throw new SyntaxError("a model without a name");
    named += 1;
    if (supportedActions && !supportedActions.includes("generateContent")) continue;
    models.push({ id, name: displayName || id });
  }
  if (named === 0) throw new SyntaxError("no model list");
  return models;
}

/** Whether Google refused the key itself. A key that is not valid gets HTTP 400 with this
 *  reason in the answer, which the client hands on as the error's message; a blocked one
 *  gets 403. https://aistudio.google.com/docs/api-errors, read on 2026-12-25. */
function refusedKey(status: number, error: unknown): boolean {
  return (
    status === 401 ||
    status === 403 ||
    (error as Error).message.includes('"reason":"API_KEY_INVALID"')
  );
}

async function readOnce(latest: Latest, apiKey: string): Promise<ListedGeminiModel[]> {
  try {
    const models = await requestList(apiKey);
    const newest = newestNeonModel(models.map(({ id }) => id));
    if (newest) {
      latest.model = newest;
    } else {
      console.warn(
        "[gemini-connector] no model in Google's list belongs to the default class; the last known one stays.",
      );
    }
    return models;
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status;
    const refused = typeof status === "number";
    // The HTTP status or the kind of error, never the message.
    console.warn(
      "[gemini-connector] Google's model list could not be read; the last known latest model stays:",
      refused ? `HTTP ${status}` : error instanceof Error ? error.name : "unknown error",
    );
    throw refused
      ? new ModelListError(
          `Google refused to list its models (HTTP ${status}). ` +
            (refusedKey(status, error) ? "Check the API key." : "Try again later."),
          status,
        )
      : new ModelListError("Google's model list could not be read. Try again later.");
  } finally {
    latest.readAt = performance.now();
    latest.reading = null;
  }
}

/** The models this key can use for text, from the read under way or else from a new one.
 *  Every read also says which model is the latest. Throws a `ModelListError`. */
export async function listModels(apiKey: string): Promise<ListedGeminiModel[]> {
  const latest = latestFor(apiKey);
  latest.reading ??= readOnce(latest, apiKey);
  return [...(await latest.reading)];
}

/** The latest model for this key. The first call of the process and then one call a
 *  day read the list. Never throws. */
export async function latestModel(apiKey: string): Promise<string> {
  const latest = latestFor(apiKey);
  if (latest.readAt === null || performance.now() - latest.readAt >= READ_INTERVAL_MS) {
    await listModels(apiKey).catch(() => {});
  }
  return latest.model;
}
