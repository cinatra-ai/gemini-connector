import { GoogleGenAI, FileState, ThinkingLevel } from "@google/genai";
import type { FunctionCall, FunctionDeclaration, GenerateContentResponse, Content, Part, ThinkingConfig, UrlMetadata } from "@google/genai";
// LLM provider adapter relocation (llm-providers S4 — cinatra#1715): the Gemini
// request-translation adapter now lives IN the gemini-connector. Its request-
// header builder and telemetry log writer are the connector's OWN
// `buildGeminiRequestHeaders` / `writeGeminiLogFile` (the host round-trip
// through the `llm-provider-surface` capability is gone — the whole adapter is
// connector-local now). The connector's logging-enabled check + redaction still
// apply unchanged.
import { buildGeminiRequestHeaders, writeGeminiLogFile } from "../index";
import type {
  LlmProviderAdapter,
  LlmTool,
  LlmFunctionTool,
  LlmShellTool,
  LlmSandboxExecutionTool,
  LlmToolCall,
  UploadFileInput,
  LlmFileReference,
  GenerateInput,
  StreamInput,
  LlmResponse,
  LlmUsageData,
  LlmImageResponse,
  LlmAttachmentInputSurface,
} from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";
// Native attachment emission is guarded; legacy behavior remains byte-identical
// when no resolvedAttachments are present. The gemini value slices (the
// provider-parts gemini builder, the sandbox-execute tool name, the
// batch-not-supported error) are inlined connector-side in `./adapter-floor`
// — PR-0 moved the TYPES to the ABI leaf; the connector supplies the VALUES.
import {
  geminiUserParts,
  resolvedAttachmentsPerMessage,
} from "./adapter-floor";
import { BatchNotSupportedError, WebFetchUnavailableError } from "./adapter-floor";
// Exec-plane S2 (cinatra#1707): the contractual sandbox tool name — Gemini
// translation is a named function declaration; dispatch keys on this name.
import { SANDBOX_EXECUTE_TOOL_NAME } from "./adapter-floor";
import {
  DECLARED_DEFAULT_GEMINI_MODEL,
  DEFAULT_GEMINI_EFFORT,
  needsPaidTier,
  outputLimitFor,
  readsWebPages,
  takesThinkingLevel,
  type GeminiEffort,
} from "../model-rules";
import { guardExits } from "../without-key";

/**
 * The image model `generateImage` falls back to when the caller names none.
 *
 * NAMED rather than inlined (cinatra#2641) because it is now reported back to
 * the host on every image response, and the host prices the row off a per-image
 * rate card keyed by exactly this string. Changing it changes which rate the
 * ledger looks up, so it should be visible as a constant and not buried in an
 * expression.
 */
export const DEFAULT_GEMINI_IMAGE_MODEL = "gemini-2.5-flash-image";

/**
 * The audio and video media types the Gemini Files API accepts as a media
 * file (`uploadFile` then `generateFromMediaFile`). Bare `type/subtype`,
 * lowercase, as the Gemini documentation names them.
 */
export const GEMINI_MEDIA_INPUT_MIME_TYPES: readonly string[] = [
  "audio/wav",
  "audio/mp3",
  "audio/mpeg",
  "audio/aiff",
  "audio/aac",
  "audio/ogg",
  "audio/flac",
  "video/mp4",
  "video/mpeg",
  "video/mov",
  "video/avi",
  "video/x-flv",
  "video/mpg",
  "video/webm",
  "video/wmv",
  "video/3gpp",
];

/**
 * The host names whose URLs Gemini reads itself (YouTube videos): such a URL
 * goes to `generate` as is and is never fetched first. Exact host names,
 * lowercase; every spelling is its own entry.
 */
export const GEMINI_MEDIA_INPUT_URL_HOSTS: readonly string[] = [
  "youtube.com",
  "www.youtube.com",
  "youtu.be",
  "m.youtube.com",
  "music.youtube.com",
  "youtube-nocookie.com",
  "www.youtube-nocookie.com",
];

/**
 * The files a chat or agent attachment may hand to Gemini as the provider's own
 * file reference, stated by the adapter so the host needs no rule of its own
 * (cinatra-ai/cinatra#5113). Plain data, checked by the host with
 * `validateLlmAttachmentInput`: model ids that start with `gemini` take PDF,
 * plain text, Markdown, CSV and JSON files and every `image/...`, `audio/...`
 * and `video/...` type, up to 100 MB each. The host hands each such file back
 * labelled `gemini_file_data`, the label this adapter selects resolved
 * attachments by. The host may reuse an uploaded file's reference for 47 hours
 * (the Files API keeps a file about 48 hours). The Files API reference is a URL
 * (`fileUri`), so the host treats a stored reference that is not a URL as stale
 * and uploads the file again.
 */
export const GEMINI_ATTACHMENT_INPUT: LlmAttachmentInputSurface = {
  rules: [
    {
      modelPrefixes: ["gemini"],
      mimeTypes: [
        "application/pdf",
        "text/plain",
        "text/markdown",
        "text/csv",
        "application/json",
        "image/",
        "audio/",
        "video/",
      ],
      maxBytes: 100 * 1024 * 1024,
      nativeKind: "gemini_file_data",
      cacheTtlMs: 47 * 60 * 60 * 1000,
      providerFileIdIsUrl: true,
    },
  ],
};

const MAX_TOOL_RESULT_CHARS = 8000;

// ---------------------------------------------------------------------------
// Connector-local members
// ---------------------------------------------------------------------------
//
// The adapter's request-header builder (`buildGeminiRequestHeaders`) and its
// request/response log writer (`writeGeminiLogFile`) are the connector's OWN
// functions (imported from `../index`) now that the adapter is connector-local
// (llm-providers S4 — cinatra#1715): the logging-enabled check + redaction
// apply unchanged, and a missing `buildRequestHeaders`
// still fails loud connector-side. The host round-trip through the
// `llm-provider-surface` capability is gone. Connection resolution
// (`getConfiguredGeminiAPIKey`) is likewise the connector's OWN function — the
// registry builds the adapter via `createAdapter()` in `../register.ts`, which
// resolves the connector-local API key directly and passes it to the factory
// below.

// ---------------------------------------------------------------------------
// Client construction
// ---------------------------------------------------------------------------

function createClient(apiKey: string) {
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: buildGeminiRequestHeaders({}),
    },
  });
}

// ---------------------------------------------------------------------------
// Tool helpers
// ---------------------------------------------------------------------------

function isFunctionTool(tool: LlmTool): tool is LlmFunctionTool {
  return !("type" in tool) || tool.type === "function" || tool.type === undefined;
}

function isShellTool(tool: LlmTool): tool is LlmShellTool {
  return "type" in tool && tool.type === "shell";
}

function isSandboxExecutionTool(
  tool: LlmTool,
): tool is LlmSandboxExecutionTool {
  return "type" in tool && tool.type === "sandbox_execution";
}

/**
 * Dispatch a `sandbox_execute` functionCall (exec-plane S2, cinatra#1707):
 * parse `{commands, timeout_ms}`, run on the execution plane via the sandbox
 * tool's broker-bound executor, JSON-encode the per-command outputs.
 */
async function executeSandboxFunctionCall(
  tools: LlmTool[] | undefined,
  args: Record<string, unknown>,
): Promise<string> {
  const sandboxTool = tools?.find(isSandboxExecutionTool);
  if (!sandboxTool) {
    return JSON.stringify({ error: `Unknown tool: ${SANDBOX_EXECUTE_TOOL_NAME}` });
  }
  const commands = Array.isArray(args.commands)
    ? args.commands.filter((c): c is string => typeof c === "string")
    : [];
  if (commands.length === 0) {
    return JSON.stringify({ error: "sandbox_execute requires a non-empty `commands` array." });
  }
  const timeoutMs = typeof args.timeout_ms === "number" ? args.timeout_ms : null;
  const outputs = await sandboxTool.execute({ commands, timeoutMs });
  return JSON.stringify(
    outputs.map((o) => ({
      stdout: o.stdout,
      stderr: o.stderr,
      outcome:
        o.outcome.type === "exit"
          ? { type: "exit", exit_code: o.outcome.exitCode }
          : { type: "timeout" },
    })),
  );
}

// ---------------------------------------------------------------------------
// Tool translation
// ---------------------------------------------------------------------------

/** `web_fetch`: open the page at a given address (cinatra-ai/cinatra#7903). Read by its
 *  kind, so the connector also compiles against a host whose SDK does not know it yet. */
function isWebFetchTool(tool: LlmTool): boolean {
  return "type" in tool && (tool.type as string) === "web_fetch";
}

/**
 * Whether the call opens a web page, or the refusal of one that cannot
 * (cinatra-ai/cinatra#7903). Gemini opens the page at an address of the prompt with its
 * tool `url_context`, from Google's side and for public addresses only. Google combines
 * built-in tools with functions as a preview, from Gemini 3 on; this connector does not
 * use the preview, so a call with any other tool is refused. The caller's own list is
 * read, because `translateTools` leaves out the kinds Gemini does not get.
 *
 * https://aistudio.google.com/docs/url-context and
 * https://aistudio.google.com/docs/tool-combination, read on 2026-12-27.
 */
function opensWebPage(tools: LlmTool[] | undefined, model: string): boolean {
  if (!tools?.some(isWebFetchTool)) return false;
  if (!readsWebPages(model)) {
    throw new WebFetchUnavailableError("gemini", `The model "${model}" cannot open a web page. Choose a Gemini 3 model or a newer one.`);
  }
  if (!tools.every(isWebFetchTool)) {
    throw new WebFetchUnavailableError("gemini", "Gemini cannot open a web page in a step that also uses other tools.");
  }
  return true;
}

/**
 * Translate unified tools to Gemini function declarations.
 * Gemini has no native shell/MCP support, so:
 * - Shell tools are wrapped as a function declaration (the execute
 *   function is called when the model invokes it)
 * - MCP tools are not supported (MCP primitives must be registered
 *   as function tools separately for Gemini)
 */
function translateTools(tools: LlmTool[]): FunctionDeclaration[] {
  const defs: FunctionDeclaration[] = [];

  for (const t of tools) {
    if (isFunctionTool(t)) {
      defs.push({
        name: t.name,
        description: t.description,
        parameters: t.parameters as unknown as FunctionDeclaration["parameters"],
      });
    } else if (isShellTool(t)) {
      // Wrap shell tool as a function declaration for Gemini
      defs.push({
        name: "shell",
        description: "Execute shell commands in a sandboxed environment. " +
          (t.skills.length > 0
            ? `Available skills: ${t.skills.map((s) => `${s.name} (${s.description})`).join(", ")}`
            : ""),
        parameters: {
          type: "object",
          properties: {
            commands: {
              type: "array",
              items: { type: "string" },
              description: "Shell commands to execute",
            },
          },
          required: ["commands"],
        } as unknown as FunctionDeclaration["parameters"],
      });
    } else if (isSandboxExecutionTool(t)) {
      // Exec-plane S2 (cinatra#1707): named function declaration. No carrier
      // exists on the tool (it lives in the execute closure), so nothing
      // session-bound can be mis-emitted.
      defs.push({
        name: SANDBOX_EXECUTE_TOOL_NAME,
        description: t.description,
        parameters: {
          type: "object",
          properties: {
            commands: {
              type: "array",
              items: { type: "string" },
              description: "Shell commands to execute in the sandbox, in order.",
            },
            timeout_ms: {
              type: "number",
              description: "Optional per-batch timeout in milliseconds.",
            },
          },
          required: ["commands"],
        } as unknown as FunctionDeclaration["parameters"],
      });
    }
    // MCP tools: not supported by Gemini — register as function tools instead
  }

  return defs;
}

/**
 * The `tools` block for a request, or nothing at all (cinatra#2776).
 *
 * Gemini is the conversation-only provider: it declares no native MCP, so a
 * chat turn whose only toolbox is the self-MCP catalog reaches this adapter
 * with an EMPTY translated tool list. Emitting the container anyway put
 * `"tools":[{"functionDeclarations":[]}]` on the wire — a tool block that
 * declares nothing, which is neither the conversation-only shape the routing
 * policy promises nor a legitimate tool request. A tool-less request must
 * carry no top-level `tools` key at all, so the block is emitted only when it
 * carries at least one declaration, or the tool that opens a web page.
 */
function geminiToolsConfig(
  toolDefs: FunctionDeclaration[] | undefined,
  openPage: boolean,
): { tools: [{ functionDeclarations: FunctionDeclaration[] }] | [{ urlContext: Record<string, never> }] } | Record<string, never> {
  if (openPage) return { tools: [{ urlContext: {} }] };
  return toolDefs && toolDefs.length > 0
    ? { tools: [{ functionDeclarations: toolDefs }] }
    : {};
}

// `maxOutputTokens` is sent only when the caller names a limit (cinatra#6978, see
// `outputLimitFor`). Without one the model's own limit applies.

const THINKING_LEVELS: Record<GeminiEffort, ThinkingLevel> = {
  low: ThinkingLevel.LOW,
  medium: ThinkingLevel.MEDIUM,
  high: ThinkingLevel.HIGH,
};

/**
 * The thinking config for a request, or nothing at all (cinatra#6978): the
 * effort the caller names, else medium. A model that does not take that level
 * gets no thinking config and thinks at its own default, because Google answers
 * a level a model does not support with an error.
 */
function geminiThinkingConfig(
  model: string,
  effort: GeminiEffort = DEFAULT_GEMINI_EFFORT,
): { thinkingConfig: ThinkingConfig } | Record<string, never> {
  return takesThinkingLevel(model, effort)
    ? { thinkingConfig: { thinkingLevel: THINKING_LEVELS[effort] } }
    : {};
}

/**
 * The model turn a tool loop sends back to Gemini (cinatra#4474).
 *
 * Gemini 3.x attaches an opaque `thoughtSignature` to parts of a model turn
 * and an `id` to each `functionCall`, and it rejects a tool-result round trip
 * (HTTP 400) whose replayed model turn lacks them. So the turn is replayed
 * from the parts the model sent, unchanged and in order. Only when the
 * response carried no parts is the turn rebuilt from the text and the calls;
 * the rebuilt calls keep their `id`.
 */
function modelTurnParts(
  receivedParts: Part[] | undefined,
  text: string | undefined,
  functionCalls: FunctionCall[],
): Part[] {
  if (receivedParts && receivedParts.length > 0) {
    return [...receivedParts];
  }
  const parts: Part[] = [];
  if (text) {
    parts.push({ text });
  }
  for (const fc of functionCalls) {
    parts.push({
      functionCall: {
        ...(fc.id ? { id: fc.id } : {}),
        name: fc.name ?? "",
        args: fc.args ?? {},
      },
    });
  }
  return parts;
}

/**
 * The `functionResponse` part for one call. It echoes the call's `id` when the
 * model sent one (cinatra#4474); a call without an `id` gets a response
 * without one. A host-side synthetic id is never sent to Gemini.
 */
function functionResponsePart(
  fc: Pick<FunctionCall, "id" | "name">,
  response: Record<string, unknown>,
): Part {
  return {
    functionResponse: {
      ...(fc.id ? { id: fc.id } : {}),
      name: fc.name ?? "",
      response,
    },
  };
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function truncateResult(result: string): string {
  return result.length > MAX_TOOL_RESULT_CHARS
    ? result.slice(0, MAX_TOOL_RESULT_CHARS) + "\n...[truncated]"
    : result;
}

async function executeTool(tool: LlmFunctionTool, args: Record<string, unknown>): Promise<string> {
  try {
    const result = await tool.execute(args);
    return JSON.stringify(result);
  } catch (error) {
    return JSON.stringify({ error: error instanceof Error ? error.message : "Tool execution failed." });
  }
}

// ---------------------------------------------------------------------------
// Usage extraction
// ---------------------------------------------------------------------------

function extractGeminiUsage(usageMetadata: unknown): LlmUsageData | undefined {
  const meta = usageMetadata as {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    cachedContentTokenCount?: number;
    thoughtsTokenCount?: number;
    totalTokenCount?: number;
  } | null | undefined;
  if (!meta) return undefined;
  return {
    inputTokens: meta.promptTokenCount ?? 0,
    outputTokens: meta.candidatesTokenCount ?? 0,
    cachedInputTokens: meta.cachedContentTokenCount ?? 0,
    reasoningOutputTokens: meta.thoughtsTokenCount ?? 0,
  };
}

// ---------------------------------------------------------------------------
// Provider adapter
// ---------------------------------------------------------------------------

type Ending = { status: LlmResponse["status"]; incompleteReason: string | null };

/**
 * How an answer ended (cinatra#6978). STOP is the one regular end, also before a tool
 * call; every other reason, and a prompt Google blocked, leaves the answer unfinished
 * or without a word. An answer that names no reason says nothing about its end.
 *
 * https://aistudio.google.com/api-reference/generate-content, read on 2026-12-25.
 */
function endingOf(response: GenerateContentResponse | undefined): Ending {
  const reason: string | undefined =
    response?.candidates?.[0]?.finishReason ?? response?.promptFeedback?.blockReason;
  if (!reason) return { status: null, incompleteReason: null };
  return reason === "STOP"
    ? { status: "completed", incompleteReason: null }
    : { status: "incomplete", incompleteReason: reason };
}

/**
 * The error of a call as a person may read it (cinatra#6978). `guardExits` takes the key
 * out of it, as out of every other error. When Google
 * refuses the default model and offers it on its paid tier only, the error says so and
 * where to choose another one. Google does not document which error a key of the free
 * tier gets, so the sentence names the tier as a condition.
 */
function readableError(error: unknown, model: string, defaultModel: string): unknown {
  if (!(error instanceof Error)) return error;
  const { status } = error as { status?: unknown };
  if (model === defaultModel && needsPaidTier(model) && (status === 403 || status === 429)) {
    error.message =
      `Google refused the model "${model}" for this API key (HTTP ${status}) and offers it on its paid tier only: ` +
      `for a key of the free tier, choose another default model on the setup page of the Gemini connector. ${error.message}`;
  }
  return error;
}

/** `defaultModel` serves every call that names no model; `createAdapter()` in
 *  `../register.ts` passes the latest model of the connector's class. */
export function createGeminiProviderAdapter(
  apiKey: string,
  defaultModel: string = DECLARED_DEFAULT_GEMINI_MODEL,
): LlmProviderAdapter {
  const client = createClient(apiKey);
  const refuse = (model: string) => (error: unknown) => {
    throw readableError(error, model, defaultModel);
  };

  const adapter: LlmProviderAdapter = {
    provider: "gemini",
    defaultModel,

    // The media input this provider accepts, stated by the adapter so the host
    // needs no list of its own (cinatra-ai/cinatra#5113). Plain data; a host that
    // does not read this member yet ignores it.
    mediaInput: {
      mimeTypes: GEMINI_MEDIA_INPUT_MIME_TYPES,
      urlHosts: GEMINI_MEDIA_INPUT_URL_HOSTS,
    },

    // The attachment input this provider accepts, stated by the adapter so the
    // host needs no rule of its own (cinatra-ai/cinatra#5113). Plain data; a host
    // below SDK ABI 2.11.0 does not read it and applies its own, equal rules.
    attachmentInput: GEMINI_ATTACHMENT_INPUT,

    // This adapter hands the tool `web_fetch` (open a page at a given address) to
    // its provider (cinatra-ai/cinatra#7903). The host refuses a call that offers
    // the tool to an adapter without this. Spread, so the connector also compiles
    // against a host whose SDK does not know the member yet.
    ...({ webFetch: true } as const),

    // -----------------------------------------------------------------------
    // generate — non-streaming, with optional multi-step tool loop
    // -----------------------------------------------------------------------
    async generate(input: GenerateInput): Promise<LlmResponse> {
      const resolvedModel = input.model ?? defaultModel;
      const maxSteps = input.maxSteps ?? 1;
      const logLabel = input.logLabel ?? "gemini-generate";

      const toolDefs = input.tools ? translateTools(input.tools) : undefined;
      const openPage = opensWebPage(input.tools, resolvedModel);
      // Prepend prior conversation messages before the current prompt for resume support.
      // Map LlmMessage roles to Gemini roles (assistant -> model)
      const contents: Content[] = [];
      if (input.messages && input.messages.length > 0) {
        for (const m of input.messages) {
          contents.push({
            role: m.role === "assistant" ? "model" : "user",
            parts: [{ text: m.content }],
          });
        }
      }
      contents.push({
        role: "user",
        parts: geminiUserParts(input.prompt, input.resolvedAttachments),
      });

      let finalText: string | null = null;
      let response: Awaited<ReturnType<typeof client.models.generateContent>> | undefined;

      for (let step = 0; step < maxSteps; step++) {
        const requestPreview = {
          model: resolvedModel,
          contents,
          config: {
            systemInstruction: input.system,
            maxOutputTokens: outputLimitFor(resolvedModel, input.maxTokens),
            responseMimeType: input.outputSchema ? "application/json" : undefined,
            responseJsonSchema: input.outputSchema,
            ...geminiThinkingConfig(resolvedModel, input.reasoningEffort),
          },
          ...geminiToolsConfig(toolDefs, openPage),
        };

        await writeGeminiLogFile({ label: `${logLabel}-step-${step + 1}`, kind: "request", body: requestPreview });

        response = await client.models.generateContent({
          model: resolvedModel,
          contents,
          config: {
            systemInstruction: input.system,
            maxOutputTokens: outputLimitFor(resolvedModel, input.maxTokens),
            responseMimeType: input.outputSchema ? "application/json" : undefined,
            responseJsonSchema: input.outputSchema,
            abortSignal: input.signal,
            ...geminiToolsConfig(toolDefs, openPage),
            ...geminiThinkingConfig(resolvedModel, input.reasoningEffort),
          },
        }).catch(refuse(resolvedModel));

        await writeGeminiLogFile({
          label: `${logLabel}-step-${step + 1}`,
          kind: "response",
          body: {
            text: response.text ?? null,
            functionCalls: response.functionCalls ?? null,
            // Which address Gemini opened, and whether it could be read.
            ...(openPage ? { urlContextMetadata: response.candidates?.[0]?.urlContextMetadata ?? null } : {}),
          },
        });

        // An answer in a JSON format is never the text of an earlier step.
        if (response.text || input.outputSchema) {
          finalText = response.text || null;
        }

        // Check for function calls. One in an unfinished answer does not run.
        const functionCalls = response.functionCalls;
        if (!functionCalls || functionCalls.length === 0 || endingOf(response).incompleteReason) {
          break;
        }

        // Send the model turn back as Gemini sent it (thoughtSignature and
        // call ids included), rebuilt only when it carried no parts.
        contents.push({
          role: "model",
          parts: modelTurnParts(
            response.candidates?.[0]?.content?.parts,
            response.text,
            functionCalls,
          ),
        });

        // Execute tools and add results
        const resultParts: Part[] = [];
        for (const fc of functionCalls) {
          // Exec-plane S2 (cinatra#1707): sandbox_execute dispatches to the
          // sandbox tool's broker-bound executor (not an LlmFunctionTool, so
          // the generic name lookup below never resolves it).
          if (fc.name === SANDBOX_EXECUTE_TOOL_NAME) {
            const sandboxResult = truncateResult(
              await executeSandboxFunctionCall(
                input.tools,
                (fc.args ?? {}) as Record<string, unknown>,
              ),
            );
            // functionResponse.response must be an OBJECT — wrap the
            // per-command output array (and any non-object parse) in one.
            let parsedResult: Record<string, unknown>;
            try {
              const parsed: unknown = JSON.parse(sandboxResult);
              parsedResult =
                parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
                  ? (parsed as Record<string, unknown>)
                  : { results: parsed };
            } catch {
              parsedResult = { result: sandboxResult };
            }
            resultParts.push(functionResponsePart(fc, parsedResult));
            continue;
          }

          // Handle shell tool calls by finding the LlmShellTool
          if (fc.name === "shell") {
            const shellTool = input.tools?.find(isShellTool);
            const shellArgs = (fc.args ?? {}) as Record<string, unknown>;
            const commands = Array.isArray(shellArgs.commands) ? shellArgs.commands as string[] : [];
            if (shellTool && commands.length > 0) {
              const outputs = await shellTool.execute({ commands, timeoutMs: null, maxOutputLength: null });
              const resultSummary = outputs.map((o) =>
                `${o.stdout}${o.stderr ? `\nstderr: ${o.stderr}` : ""}`
              ).join("\n---\n");

              let parsedResult: Record<string, unknown>;
              try { parsedResult = JSON.parse(truncateResult(resultSummary)); } catch { parsedResult = { result: truncateResult(resultSummary) }; }
              resultParts.push(functionResponsePart(fc, parsedResult));
              continue;
            }
          }

          const tool = input.tools?.filter(isFunctionTool).find((t) => t.name === fc.name);
          const args = (fc.args ?? {}) as Record<string, unknown>;
          const result = tool
            ? await executeTool(tool, args)
            : JSON.stringify({ error: `Unknown tool: ${fc.name}` });

          let parsedResult: Record<string, unknown>;
          try {
            parsedResult = JSON.parse(truncateResult(result));
          } catch {
            parsedResult = { result: truncateResult(result) };
          }

          resultParts.push(functionResponsePart(fc, parsedResult));
        }
        contents.push({ role: "user", parts: resultParts });
      }

      return {
        text: finalText,
        ...endingOf(response),
        rawBody: JSON.stringify({ text: finalText }),
        usage: extractGeminiUsage(response?.usageMetadata),
        model: response?.modelVersion ?? resolvedModel,
      };
    },

    // -----------------------------------------------------------------------
    // stream — streaming with multi-step tool loop
    // -----------------------------------------------------------------------
    async stream(input: StreamInput): Promise<void> {
      const resolvedModel = input.model ?? defaultModel;
      const maxSteps = input.maxSteps ?? 6;
      const logLabel = input.logLabel ?? "gemini-stream";

      const toolDefs = input.tools ? translateTools(input.tools) : undefined;
      const openPage = opensWebPage(input.tools, resolvedModel);
      // Per-message resolved parts come from the single source of truth
      // (own resolvedAttachments; request-level
      // fallback only on the last user turn that carried none).
      // Byte-identical when no parts apply.
      const streamEff = resolvedAttachmentsPerMessage(
        input.messages,
        input.resolvedAttachments,
      );
      const contents: Content[] = input.messages.map((m, i) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts:
          m.role === "user" && streamEff[i]
            ? geminiUserParts(m.content, streamEff[i])
            : [{ text: m.content }],
      }));

      for (let step = 0; step < maxSteps; step++) {
        input.onStepStart(step + 1);

        await writeGeminiLogFile({
          label: `${logLabel}-step-${step + 1}`,
          kind: "request",
          body: { model: resolvedModel, contents, ...geminiToolsConfig(toolDefs, openPage) },
        });

        const response = await client.models.generateContentStream({
          model: resolvedModel,
          contents,
          config: {
            systemInstruction: input.system,
            maxOutputTokens: outputLimitFor(resolvedModel, input.maxTokens),
            abortSignal: input.signal,
            ...geminiToolsConfig(toolDefs, openPage),
            ...geminiThinkingConfig(resolvedModel, input.reasoningEffort),
          },
        }).catch(refuse(resolvedModel));

        let fullText = "";
        let incompleteReason: string | null = null;
        const functionCalls: Array<{ id?: string; name: string; args: Record<string, unknown> }> = [];
        // Every part of every chunk, in arrival order: the model turn is sent
        // back from these (cinatra#4474), so a signature on any chunk — a
        // text-only chunk included — survives the round trip.
        const streamedParts: Part[] = [];
        let lastUsageMetadata: unknown = null;
        // The addresses Gemini read and how each read ended, over all chunks; a later
        // chunk that names an address again carries its newer state.
        const readPages = new Map<string | undefined, UrlMetadata>();

        try {
          for await (const chunk of response) {
            incompleteReason = endingOf(chunk).incompleteReason ?? incompleteReason;
            const text = chunk.text;
            if (text) {
              fullText += text;
              input.onTextDelta(text);
            }

            const chunkParts = chunk.candidates?.[0]?.content?.parts;
            if (chunkParts) {
              streamedParts.push(...chunkParts);
            }

            // Collect function calls from chunks
            if (chunk.functionCalls) {
              for (const fc of chunk.functionCalls) {
                functionCalls.push({
                  ...(fc.id ? { id: fc.id } : {}),
                  name: fc.name ?? "",
                  args: (fc.args ?? {}) as Record<string, unknown>,
                });
              }
            }

            // Track usageMetadata — may be null on some chunks (Gemini 2.5 Pro known issue)
            if (chunk.usageMetadata) {
              lastUsageMetadata = chunk.usageMetadata;
            }

            for (const page of chunk.candidates?.[0]?.urlContextMetadata?.urlMetadata ?? []) {
              readPages.set(page.retrievedUrl, page);
            }
          }
        } catch (error) {
          const readable = readableError(error, resolvedModel, defaultModel);
          input.onError(readable instanceof Error ? readable : new Error("Gemini stream failed"));
          break;
        }

        await writeGeminiLogFile({
          label: `${logLabel}-step-${step + 1}`,
          kind: "response",
          body: {
            text: fullText || null,
            functionCalls: functionCalls.length > 0 ? functionCalls : null,
            ...(openPage ? { urlContextMetadata: readPages.size > 0 ? { urlMetadata: [...readPages.values()] } : null } : {}),
          },
        });

        input.onStepEnd(step + 1);

        if (functionCalls.length === 0 || incompleteReason) {
          if (input.onUsageData) {
            const usage = extractGeminiUsage(lastUsageMetadata);
            // usage may be undefined if usageMetadata was null on all chunks (Gemini 2.5 Pro known issue)
            if (usage) input.onUsageData(usage);
          }
          if (incompleteReason) {
            input.onError(new Error(`Gemini ended the answer before it was complete (${incompleteReason}).`));
          }
          break;
        }

        // Send the model turn back as Gemini streamed it (thoughtSignature
        // and call ids included), rebuilt only when no chunk carried parts.
        contents.push({
          role: "model",
          parts: modelTurnParts(streamedParts, fullText, functionCalls),
        });

        // Execute tools and add results
        const resultParts: Part[] = [];
        for (const fc of functionCalls) {
          // Gemini's own call id when it sent one; the synthetic id is for
          // the host callbacks only and never reaches Gemini.
          const toolCallEvent: LlmToolCall = {
            id: fc.id ?? `${fc.name}-${step}`,
            name: fc.name,
            arguments: fc.args,
          };
          input.onToolCall(toolCallEvent);

          // Exec-plane S2 (cinatra#1707): sandbox_execute dispatches to the
          // sandbox tool's broker-bound executor (mirrors the generate loop).
          if (fc.name === SANDBOX_EXECUTE_TOOL_NAME) {
            const sandboxResult = truncateResult(
              await executeSandboxFunctionCall(
                input.tools,
                (fc.args ?? {}) as Record<string, unknown>,
              ),
            );
            input.onToolResult({
              id: toolCallEvent.id,
              name: fc.name,
              result: sandboxResult,
            });
            let parsedResult: Record<string, unknown>;
            try {
              const parsed: unknown = JSON.parse(sandboxResult);
              parsedResult =
                parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
                  ? (parsed as Record<string, unknown>)
                  : { results: parsed };
            } catch {
              parsedResult = { result: sandboxResult };
            }
            resultParts.push(functionResponsePart(fc, parsedResult));
            continue;
          }

          // Handle shell tool calls by finding the LlmShellTool
          if (fc.name === "shell") {
            const shellTool = input.tools?.find(isShellTool);
            const shellArgs = (fc.args ?? {}) as Record<string, unknown>;
            const commands = Array.isArray(shellArgs.commands) ? shellArgs.commands as string[] : [];
            if (shellTool && commands.length > 0) {
              const outputs = await shellTool.execute({ commands, timeoutMs: null, maxOutputLength: null });
              const resultSummary = outputs.map((o) =>
                `${o.stdout}${o.stderr ? `\nstderr: ${o.stderr}` : ""}`
              ).join("\n---\n");

              let parsedResult: Record<string, unknown>;
              try { parsedResult = JSON.parse(truncateResult(resultSummary)); } catch { parsedResult = { result: truncateResult(resultSummary) }; }
              resultParts.push(functionResponsePart(fc, parsedResult));
              continue;
            }
          }

          const tool = input.tools?.filter(isFunctionTool).find((t) => t.name === fc.name);
          const result = tool
            ? await executeTool(tool, fc.args)
            : JSON.stringify({ error: `Unknown tool: ${fc.name}` });

          const truncated = truncateResult(result);

          input.onToolResult({
            id: toolCallEvent.id,
            name: fc.name,
            result: truncated,
          });

          let parsedResult: Record<string, unknown>;
          try {
            parsedResult = JSON.parse(truncated);
          } catch {
            parsedResult = { result: truncated };
          }

          resultParts.push(functionResponsePart(fc, parsedResult));
        }
        contents.push({ role: "user", parts: resultParts });
      }
    },

    // -----------------------------------------------------------------------
    // uploadFile — upload a file to Gemini Files API
    // -----------------------------------------------------------------------
    async uploadFile(input: UploadFileInput): Promise<LlmFileReference> {
      const uploaded = await client.files.upload({
        file: new Blob([new Uint8Array(input.content)], { type: input.mimeType }),
        config: {
          displayName: input.filename,
          mimeType: input.mimeType,
        },
      });

      // The Gemini Files API returns BOTH a resource `name` (`files/<id>`) and a request
      // `uri` (`https://…/v1beta/files/<id>`). A `fileData.fileUri` part
      // REQUIRES the `uri` — emitting the resource `name` makes Gemini
      // SILENTLY ignore the file (the model never sees the attachment). So
      // `id` carries the `uri`; `deleteFile` normalizes it back to the
      // resource name for the delete round-trip. FAIL CLOSED when `uri` is
      // absent (no `?? name` fallback): a missing uri must degrade the
      // attachment to the not-readable manifest (Decision A) — NEVER emit a
      // known-unusable native part that fails silently.
      const fileUri = uploaded.uri;
      if (!fileUri) {
        throw new Error(
          "Gemini file upload did not return a uri (cannot emit a usable fileData.fileUri).",
        );
      }

      // PROCESSING→ACTIVE poll. The Gemini Files
      // API accepts the upload immediately but transitions the file
      // through PROCESSING before it is usable as a `fileData.fileUri`
      // part. Emitting the URI to `generateContent` while state is
      // PROCESSING produces a 400 (the model cannot read the file
      // yet). Poll until ACTIVE, fail closed on FAILED, fail closed
      // on timeout. Small/text files often skip PROCESSING entirely
      // (uploaded.state === ACTIVE on return) — the fast path is the
      // common case; the poll only runs when needed.
      const initialState = uploaded.state;
      if (initialState !== FileState.ACTIVE) {
        const fileName = uploaded.name;
        if (!fileName) {
          throw new Error(
            "Gemini file upload returned no resource name; cannot poll for ACTIVE state.",
          );
        }
        // Poll budget: ~60s total. Backoff starts at 500ms, doubles
        // up to 5s cap. Typical PDFs / images go ACTIVE in <2s; the
        // upper bound covers larger media (video, multi-page PDFs).
        // Clamp each sleep to the remaining deadline so the wall-clock budget
        // is strict (no overshoot
        // by up to a full backoff interval at the tail).
        const deadline = Date.now() + 60_000;
        let delayMs = 500;
        let lastState: FileState | undefined = initialState;
        let lastError: string | null = null;
        while (Date.now() < deadline) {
          const remaining = deadline - Date.now();
          const sleep = Math.min(delayMs, remaining);
          if (sleep <= 0) break;
          await new Promise((r) => setTimeout(r, sleep));
          delayMs = Math.min(delayMs * 2, 5_000);
          const refreshed = await client.files.get({ name: fileName });
          lastState = refreshed.state;
          if (lastState === FileState.ACTIVE) {
            break;
          }
          if (lastState === FileState.FAILED) {
            // `error` is a FileStatus on the @google/genai File type
            // (output-only). Surface its message + code if present so
            // callers can degrade the attachment to a manifest.
            const err = refreshed.error as
              | { message?: string; code?: number }
              | undefined;
            lastError = err?.message ?? `code=${err?.code ?? "?"}`;
            break;
          }
        }
        if (lastState !== FileState.ACTIVE) {
          throw new Error(
            lastState === FileState.FAILED
              ? `Gemini file upload FAILED (${lastError ?? "no error details"}).`
              : `Gemini file upload did not reach ACTIVE within 60s (last state: ${lastState ?? "unknown"}).`,
          );
        }
      }

      return { id: fileUri, provider: "gemini" };
    },

    // -----------------------------------------------------------------------
    // deleteFile — delete an uploaded file
    // -----------------------------------------------------------------------
    async deleteFile(fileRef: LlmFileReference): Promise<void> {
      try {
        // fileRef.id may be a Gemini request `uri` (new attachment/cache
        // path) or a legacy resource `name`. client.files.delete needs the
        // resource name `files/<id>` — extract it from either form.
        const m = fileRef.id.match(/files\/[^/?#]+/);
        const name = m ? m[0] : fileRef.id;
        await client.files.delete({ name });
      } catch {
        // Silently ignore
      }
    },

    // -----------------------------------------------------------------------
    // generateFromMediaFile — transcription from audio/video
    // -----------------------------------------------------------------------
    async generateFromMediaFile(input: {
      model?: string;
      system: string;
      mediaFileUri: string;
      mimeType: string;
      logLabel?: string;
    }): Promise<LlmResponse> {
      const resolvedModel = input.model ?? defaultModel;
      const logLabel = input.logLabel ?? "gemini-media-generate";

      await writeGeminiLogFile({
        label: logLabel,
        kind: "request",
        body: { model: resolvedModel, system: input.system, mediaFileUri: input.mediaFileUri, mimeType: input.mimeType },
      });

      const response = await client.models.generateContent({
        model: resolvedModel,
        contents: [
          {
            role: "user",
            parts: [
              { text: input.system },
              {
                fileData: {
                  mimeType: input.mimeType,
                  fileUri: input.mediaFileUri,
                },
              },
            ],
          },
        ],
        config: geminiThinkingConfig(resolvedModel),
      }).catch(refuse(resolvedModel));

      // Extract usage metadata so the media
      // branch emits non-zero token counts to cinatra.usage_events.
      // Dropping `response.usageMetadata` makes the metrics-cost table receive
      // { inputTokens: 0, outputTokens: 0 }
      // for every Gemini media call — defeating cost tracking for the
      // entire transcription flow.
      const mediaUsage = extractGeminiUsage(response?.usageMetadata);
      await writeGeminiLogFile({
        label: logLabel,
        kind: "response",
        body: { text: response.text ?? null, usage: mediaUsage ?? null },
      });

      return {
        text: response.text ?? null,
        ...endingOf(response),
        usage: mediaUsage,
        rawBody: JSON.stringify({
          text: response.text ?? null,
          usage: mediaUsage,
        }),
      };
    },

    // -----------------------------------------------------------------------
    // generateImage — image generation via Gemini
    // -----------------------------------------------------------------------
    //
    // REPORTS ITS OWN USAGE (cinatra#2641). Gemini bills image generation PER
    // PRODUCED IMAGE, and the host's metering seam books a `usage_events` row
    // for every call. Until this adapter reported something, that row could only
    // be COUNTED: the answer named no model and stated no quantity, so the
    // ledger showed the call with an "unknown" cost. The ABI's optional
    // `LlmImageResponse.model` + `.usage` close that — the host prices the row
    // off a per-image rate card keyed by the model named here.
    //
    // Both fields are OPTIONAL on the ABI, so this is purely additive: an older
    // host that does not read them is unaffected, and the response the caller
    // destructures (`imageData` / `mimeType`) is byte-identical.
    async generateImage(input: {
      model?: string;
      prompt: string;
      logLabel?: string;
    }): Promise<LlmImageResponse | null> {
      const imageModel = input.model ?? DEFAULT_GEMINI_IMAGE_MODEL;
      const logLabel = input.logLabel ?? "gemini-image-generate";

      await writeGeminiLogFile({
        label: logLabel,
        kind: "request",
        body: { model: imageModel, prompt: input.prompt },
      });

      const response = await client.models.generateContent({
        model: imageModel,
        contents: input.prompt,
        config: {
          responseModalities: ["image"],
          imageConfig: {
            aspectRatio: "16:9",
          } as Record<string, unknown>,
        } as Record<string, unknown>,
      }).catch(refuse(imageModel));

      // Collect every inline IMAGE the response carried, then return the first.
      //
      // COUNTING ALL OF THEM IS THE POINT, even though only one is returned:
      // Gemini bills each image it produced, so reporting `1` when the response
      // held several would under-price the call. This loop is what makes the
      // reported count a MEASUREMENT of the answer rather than an assumption
      // about it. In today's single-candidate configuration it is 1.
      //
      // `image/` ONLY, and that guard is load-bearing now: an `inlineData` part
      // is not necessarily an image, and this count is multiplied by a per-image
      // rate on the host side. Before the count existed, a non-image part could
      // at worst be returned as a broken payload; now it could invent money.
      const images: Array<{ imageData: string; mimeType: string }> = [];
      for (const candidate of response.candidates ?? []) {
        for (const part of candidate.content?.parts ?? []) {
          const inlineData = part.inlineData;
          if (
            inlineData?.data &&
            inlineData.mimeType &&
            inlineData.mimeType.startsWith("image/")
          ) {
            images.push({ imageData: inlineData.data, mimeType: inlineData.mimeType });
          }
        }
      }

      // Gemini bills the PROMPT of an image request as well as the images
      // ($0.30 per 1M input tokens against $0.039 per image, standard tier), so
      // the host cannot state a complete cost from the image count alone. This
      // is the provider's own count, read off the response — never an estimate.
      const promptTokens = response.usageMetadata?.promptTokenCount;

      const first = images[0];
      if (first) {
        await writeGeminiLogFile({
          label: logLabel,
          kind: "response",
          body: {
            mimeType: first.mimeType,
            dataLength: first.imageData.length,
            images: images.length,
          },
        });
        return {
          imageData: first.imageData,
          mimeType: first.mimeType,
          // The model this adapter ADDRESSED — the defaulted image model
          // whenever the caller named none, and exactly the string the host's
          // rate card looks up. Reported explicitly because the host refuses to
          // price a row whose model it had to guess from the request.
          //
          // NOT `response.modelVersion`, which the API also returns: that names
          // a resolved point VERSION, and the rate card is keyed by the model
          // identifier a request is billed against — the one sent here. Feeding
          // it a version string would miss the card and leave the row unpriced.
          model: imageModel,
          usage: {
            images: images.length,
            // Omitted rather than defaulted when the response carried no usage
            // metadata: a `0` would state the prompt was free, and the host
            // would price the images and silently drop the prompt charge. Absent
            // leaves the whole row unpriced, which is the truthful outcome.
            ...(typeof promptTokens === "number" ? { inputTokens: promptTokens } : {}),
          },
        };
      }

      await writeGeminiLogFile({
        label: logLabel,
        kind: "response",
        body: { error: "No image returned" },
      });

      // NO usage is reported here on purpose. The response carried no image
      // part, so the number of images Gemini billed for is not something this
      // adapter can read off it — and a reported `0` would state that the call
      // was free. The host still counts the invocation and leaves its cost
      // unknown, which is the truthful outcome.
      return null;
    },

    // -----------------------------------------------------------------------
    // listModels — list available Gemini models
    // -----------------------------------------------------------------------
    async listModels(): Promise<string[]> {
      const pager = await client.models.list();
      const models: string[] = [];
      for await (const model of pager) {
        if (model.name) {
          // Gemini model names are like "models/gemini-3.5-flash" — strip the prefix
          const name = model.name.replace(/^models\//, "");
          models.push(name);
        }
      }
      return models.sort((a, b) => a.localeCompare(b));
    },

    // -----------------------------------------------------------------------
    // Batch API stubs: Gemini does NOT support OpenAI-style
    // /v1/chat/completions batching). Throw rather than return null so callers
    // see the gap explicitly.
    // -----------------------------------------------------------------------
    async submitBatch() { throw new BatchNotSupportedError("gemini"); },
    async retrieveBatch() { throw new BatchNotSupportedError("gemini"); },
    async downloadBatchResults() { throw new BatchNotSupportedError("gemini"); },
    async cancelBatch() { throw new BatchNotSupportedError("gemini"); },
  };
  // The one place through which an error of Google reaches a caller.
  return guardExits(adapter, apiKey);
}

// ---------------------------------------------------------------------------
// Connection resolution
// ---------------------------------------------------------------------------
//
// `getConfiguredGeminiConnection` / `getConfiguredGeminiAPIKey` are the
// connector's OWN functions (see `../index`) — the registry builds the adapter
// via `createAdapter()` in `../register.ts`, which resolves the connector-local
// API key directly and passes it to `createGeminiProviderAdapter(apiKey)`. The
// host round-trip through the `llm-provider-surface` capability is gone now that
// the adapter is connector-local (llm-providers S4 — cinatra#1715).
