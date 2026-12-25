// The default model of this connector: the newest model of its class in Google's
// own model list (cinatra-ai/cinatra#6978). The list is read when a key is saved
// and otherwise at most once a day; the answer is stored, so a list that cannot
// be read never stops a call.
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

function readText(row: string): string | null {
  const value = getGeminiDeps().readConnectorConfigFromDatabase<unknown>(row, null);
  return typeof value === "string" && value ? value : null;
}

const currentConnection = () => readText(CONNECTION_ROW) ?? FIRST_CONNECTION;

/** Call after a key was saved or cleared. Throws when the store refuses the new
 *  id, so that the person sees that the action did not complete. */
export function startNewGeminiConnection(): void {
  const { writeConnectorConfigToDatabase, deleteConnectorConfigFromDatabase } = getGeminiDeps();
  const previous = currentConnection();
  writeConnectorConfigToDatabase(CONNECTION_ROW, randomUUID());
  try {
    deleteConnectorConfigFromDatabase(modelRow(previous));
    deleteConnectorConfigFromDatabase(readAtRow(previous));
  } catch (error) {
    // Rows of a former connection are never read; they only take space.
    console.warn("[gemini-connector] the former latest model could not be removed:", errorText(error));
  }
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

/** Read the list and store what it answers for this connection. Never throws. */
async function readList(connection: string, apiKey: string, lastKnown: string | null): Promise<string> {
  let latest: string | null = null;
  try {
    latest = newestNeonModel(await listModelIds(apiKey));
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
  try {
    const { writeConnectorConfigToDatabase: write } = getGeminiDeps();
    // The model first: without it the time must not say that the list was read.
    if (latest) write(modelRow(connection), latest);
    write(readAtRow(connection), new Date().toISOString());
  } catch (error) {
    console.warn("[gemini-connector] the latest model could not be stored:", errorText(error));
  }
  return latest ?? lastKnown ?? DECLARED_DEFAULT_GEMINI_MODEL;
}

/** The list reads under way, by connection. */
const pendingReads = new Map<string, Promise<string>>();

/**
 * The key and the latest model of the current connection, or null without a key.
 * The model is the stored one while the last read is less than a day old, else
 * the answer of a new read, which calls that arrive together share.
 *
 * The id is read BEFORE the key: a key is saved before its connection gets a new
 * id, so the rows of an id never hold the answer for an older key.
 */
export async function resolveLatestGeminiModel(
  readApiKey: () => Promise<string | null>,
): Promise<{ apiKey: string; model: string } | null> {
  let stored: { connection: string; model: string | null; readAt: string | null } | null = null;
  try {
    const connection = currentConnection();
    stored = { connection, model: readText(modelRow(connection)), readAt: readText(readAtRow(connection)) };
  } catch (error) {
    console.warn("[gemini-connector] the stored latest model could not be read:", errorText(error));
  }
  const apiKey = await readApiKey();
  if (!apiKey) return null;
  // Without the store nothing is known about the connection: write nothing.
  if (!stored) return { apiKey, model: DECLARED_DEFAULT_GEMINI_MODEL };

  const { connection, model, readAt } = stored;
  const age = Date.now() - Date.parse(readAt ?? "");
  if (age >= 0 && age < READ_INTERVAL_MS) {
    return { apiKey, model: model ?? DECLARED_DEFAULT_GEMINI_MODEL };
  }
  let read = pendingReads.get(connection);
  if (!read) {
    read = readList(connection, apiKey, model).finally(() => pendingReads.delete(connection));
    pendingReads.set(connection, read);
  }
  return { apiKey, model: await read };
}
