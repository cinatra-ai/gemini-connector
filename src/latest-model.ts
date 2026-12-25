// The default model of this connector: the newest model of its class in Google's
// own model list (cinatra-ai/cinatra#6978). The list is read by the first call
// after a key was saved and otherwise at most once a day; the answer is stored,
// so a list that cannot be read never stops a call.
//
// What is stored belongs to one connection. Each save and each clear gives the
// connection a new random id, and the id is part of the name of the rows below.
// A list read that ends after the connection changed therefore writes to rows
// that nobody reads any more; no check before the write is needed.

import { randomUUID } from "node:crypto";
import { GoogleGenAI } from "@google/genai";
import { getGeminiDeps } from "./deps";
import { DECLARED_DEFAULT_GEMINI_MODEL, newestNeonModel } from "./model-rules";

/** The row with the id of the current connection. Only a save and a clear write
 *  it, so it is not part of the settings row, which other actions write too. */
const CONNECTION_ROW = "gemini-model-list-connection";
/** The id of a connection that was saved before this row existed. */
const FIRST_CONNECTION = "first";

/** Two rows, so that writing one never removes the other: the last known latest
 *  model, and the time of the last read of the list, a failed one included. */
const modelRow = (connection: string) => `gemini-latest-model:${connection}`;
const readAtRow = (connection: string) => `gemini-model-list-read-at:${connection}`;

const READ_INTERVAL_MS = 24 * 60 * 60 * 1000;
const READ_TIMEOUT_MS = 5_000;

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function warnUnreadableStore(error: unknown): void {
  console.warn("[gemini-connector] the stored latest model could not be read:", errorText(error));
}

function readText(row: string): string | null {
  const value = getGeminiDeps().readConnectorConfigFromDatabase<unknown>(row, null);
  return typeof value === "string" && value ? value : null;
}

const currentConnection = () => readText(CONNECTION_ROW) ?? FIRST_CONNECTION;

/** Call after a key was saved or cleared. Throws when the store refuses the new
 *  id, so that the person sees that the action did not complete. The rows of the
 *  former connection stay and are never read again. */
export function startNewGeminiConnection(): void {
  getGeminiDeps().writeConnectorConfigToDatabase(CONNECTION_ROW, randomUUID());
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

/** The stored model while the last read is less than a day old, else what a new
 *  read of the list answers, which is stored for this connection. Never throws. */
async function latestModel(connection: string, apiKey: string): Promise<string> {
  let known: string | null;
  try {
    known = readText(modelRow(connection));
    const age = Date.now() - Date.parse(readText(readAtRow(connection)) ?? "");
    if (age >= 0 && age < READ_INTERVAL_MS) return known ?? DECLARED_DEFAULT_GEMINI_MODEL;
  } catch (error) {
    warnUnreadableStore(error);
    return DECLARED_DEFAULT_GEMINI_MODEL;
  }

  let listed: string | null = null;
  try {
    listed = newestNeonModel(await listModelIds(apiKey));
    if (!listed) {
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
  try {
    const { writeConnectorConfigToDatabase: write } = getGeminiDeps();
    // The model first: without it the time must not say that the list was read.
    if (listed) write(modelRow(connection), listed);
    write(readAtRow(connection), new Date().toISOString());
  } catch (error) {
    console.warn("[gemini-connector] the latest model could not be stored:", errorText(error));
  }
  return listed ?? known ?? DECLARED_DEFAULT_GEMINI_MODEL;
}

/** The answers under way, by connection; calls that arrive meanwhile share one. */
const pending = new Map<string, Promise<string>>();

/**
 * The key and the latest model of the current connection, or null without a key.
 *
 * The id is read BEFORE the key: a key is saved before its connection gets a new
 * id, so the rows of an id never hold the answer for an older key. Whether the
 * list is due is decided after both, inside the shared answer, so a call that
 * waited long for its key sees what an earlier one has stored.
 */
export async function resolveLatestGeminiModel(
  readApiKey: () => Promise<string | null>,
): Promise<{ apiKey: string; model: string } | null> {
  let connection: string | null = null;
  try {
    connection = currentConnection();
  } catch (error) {
    warnUnreadableStore(error);
  }
  const apiKey = await readApiKey();
  if (!apiKey) return null;
  // Which connection this is, is not known: write nothing.
  if (!connection) return { apiKey, model: DECLARED_DEFAULT_GEMINI_MODEL };

  const id = connection;
  const answer = pending.get(id) ?? latestModel(id, apiKey).finally(() => pending.delete(id));
  pending.set(id, answer);
  return { apiKey, model: await answer };
}
