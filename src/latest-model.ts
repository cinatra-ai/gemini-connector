// The default model of this connector: the newest model of its class in Google's
// own model list (cinatra-ai/cinatra#6978). The list is read when a key is saved
// and otherwise at most once a day; the answer is stored, so a list that cannot
// be read never stops a call.

import { GoogleGenAI } from "@google/genai";
import { getGeminiDeps } from "./deps";
import { DECLARED_DEFAULT_GEMINI_MODEL, newestFlashModel } from "./model-rules";

/** The connector-config row of the stored answer, apart from the settings row so
 *  that a daily read never writes over a setting a person saves meanwhile. */
const LATEST_MODEL_ROW = "gemini-latest-model";

const READ_INTERVAL_MS = 24 * 60 * 60 * 1000;
const READ_TIMEOUT_MS = 5_000;

/** `model`: the last known latest model. `attemptedAt`: the last read of the
 *  list, a failed one included, so a failing list is not read on every call. */
type StoredLatestModel = { model?: string; attemptedAt?: string };

function readStored(): StoredLatestModel {
  try {
    const stored = getGeminiDeps().readConnectorConfigFromDatabase<unknown>(LATEST_MODEL_ROW, null);
    if (typeof stored !== "object" || stored === null) return {};
    const { model, attemptedAt } = stored as Record<string, unknown>;
    return {
      ...(typeof model === "string" && model ? { model } : {}),
      ...(typeof attemptedAt === "string" ? { attemptedAt } : {}),
    };
  } catch {
    return {};
  }
}

function writeStored(value: StoredLatestModel): void {
  try {
    getGeminiDeps().writeConnectorConfigToDatabase(LATEST_MODEL_ROW, value);
  } catch (error) {
    console.warn("[gemini-connector] the latest model could not be stored:", errorText(error));
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function listModelIds(apiKey: string): Promise<string[]> {
  const client = new GoogleGenAI({ apiKey });
  const pager = await client.models.list({
    config: { pageSize: 1000, abortSignal: AbortSignal.timeout(READ_TIMEOUT_MS) },
  });
  const ids: string[] = [];
  for await (const model of pager) {
    if (model.name) ids.push(model.name.replace(/^models\//, ""));
  }
  return ids;
}

/** Read the list now and store what it answers. Never throws. */
export async function refreshLatestGeminiModel(apiKey: string): Promise<string> {
  let latest: string | null = null;
  try {
    latest = newestFlashModel(await listModelIds(apiKey));
    if (!latest) {
      console.warn(
        "[gemini-connector] no model in Google's list belongs to the default class; the last known one stays.",
      );
    }
  } catch (error) {
    console.warn(
      "[gemini-connector] Google's model list could not be read; the last known latest model stays:",
      errorText(error),
    );
  }
  const model = latest ?? readStored().model;
  writeStored({ ...(model ? { model } : {}), attemptedAt: new Date().toISOString() });
  return model ?? DECLARED_DEFAULT_GEMINI_MODEL;
}

let pendingRead: Promise<string> | null = null;

/** The latest model: the stored answer while it is less than a day old, else a
 *  new read, which calls that arrive together share. */
export async function resolveLatestGeminiModel(apiKey: string): Promise<string> {
  const stored = readStored();
  const age = Date.now() - Date.parse(stored.attemptedAt ?? "");
  if (age >= 0 && age < READ_INTERVAL_MS) {
    return stored.model ?? DECLARED_DEFAULT_GEMINI_MODEL;
  }
  pendingRead ??= refreshLatestGeminiModel(apiKey).finally(() => {
    pendingRead = null;
  });
  return pendingRead;
}

/** Forget the stored answer; it belongs to the connection that is cleared. */
export function forgetLatestGeminiModel(): void {
  writeStored({});
}
