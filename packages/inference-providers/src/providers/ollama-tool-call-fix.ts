import {
  AIMessage,
  AIMessageChunk,
  HumanMessage,
  ToolMessage,
  type BaseMessage,
} from "@langchain/core/messages";

export type ToolArgNames = ReadonlyMap<string, readonly string[]>;

function coerceArgsObject(
  args: Record<string, unknown>,
  canonicalNames: readonly string[] = [],
): Record<string, unknown> {
  let mutated = false;
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    const canonicalKey = canonicalArgName(key, canonicalNames);
    const nextKey =
      canonicalKey !== undefined && !(canonicalKey in args)
        ? canonicalKey
        : key;
    if (nextKey !== key) mutated = true;
    if (typeof value === "string") {
      const parsed = tryParseJson(value);
      if (parsed !== undefined && (Array.isArray(parsed) || isPlainObject(parsed))) {
        next[nextKey] = parsed;
        mutated = true;
        continue;
      }
    }
    next[nextKey] = value;
  }
  return mutated ? next : args;
}

function canonicalArgName(
  generatedName: string,
  canonicalNames: readonly string[],
): string | undefined {
  if (canonicalNames.includes(generatedName)) return undefined;
  const normalized = normalizeArgName(generatedName);
  const matches = canonicalNames.filter(
    (candidate) => normalizeArgName(candidate) === normalized,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function normalizeArgName(name: string): string {
  return name.replace(/[^a-z0-9]/gi, "").toLowerCase();
}

function tryParseJson(value: string): unknown {
  const trimmed = value.trim();
  if (trimmed === "" || (trimmed[0] !== "{" && trimmed[0] !== "[")) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Extract each bound tool's declared top-level JSON-schema property names. */
export function buildToolArgNames(tools: unknown): ToolArgNames {
  const names = new Map<string, readonly string[]>();
  if (!Array.isArray(tools)) return names;
  for (const tool of tools) {
    if (!isPlainObject(tool)) continue;
    const fn = isPlainObject(tool.function) ? tool.function : tool;
    const name = fn.name;
    const parameters = fn.parameters;
    if (
      typeof name !== "string" ||
      !isPlainObject(parameters) ||
      !isPlainObject(parameters.properties)
    ) continue;
    names.set(name, Object.keys(parameters.properties));
  }
  return names;
}

/**
 * Adapt checkpointed content blocks to ChatOllama's narrower replay format
 * without mutating graph state.
 *
 * ChatOllama only serializes `AIMessage.tool_calls` when assistant content is a
 * string. A checkpoint can hold the same turn as `tool_call` content blocks, so
 * passing it through unchanged silently drops the assistant tool-call turn
 * and leaves the following tool result orphaned. ChatOllama also accepts images
 * only in user messages, so tool-returned images are projected into that role.
 */
export function coerceOllamaMessageContent(
  messages: BaseMessage[],
  supportsVision: boolean,
): BaseMessage[] {
  let rewritten: BaseMessage[] | undefined;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (
      AIMessage.isInstance(message) &&
      Array.isArray(message.content) &&
      (message.tool_calls?.length ?? 0) > 0
    ) {
      rewritten ??= messages.slice(0, index);
      const clone = Object.assign(
        Object.create(Object.getPrototypeOf(message)) as AIMessage,
        message,
      );
      // Gemma 4 reasoning must not be replayed. Preserve only visible text;
      // `tool_calls` remains on the cloned message and is serialized by Ollama.
      clone.content = message.content
        .filter(
          (block): block is Extract<typeof block, { type: "text"; text: string }> =>
            block.type === "text" && typeof block.text === "string",
        )
        .map((block) => block.text)
        .join("");
      rewritten.push(clone);
      continue;
    }
    if (!ToolMessage.isInstance(message) || !Array.isArray(message.content)) {
      rewritten?.push(message);
      continue;
    }
    rewritten ??= messages.slice(0, index);
    const clone = Object.assign(
      Object.create(Object.getPrototypeOf(message)) as ToolMessage,
      message,
    );
    const images = message.content.filter(isImageBlock);
    if (images.length === 0) {
      clone.content = stringifyToolContent(message.content);
      rewritten.push(clone);
      continue;
    }

    clone.content = summarizeImageToolContent(
      message.content,
      images,
      supportsVision,
    );
    rewritten.push(clone);
    if (supportsVision) {
      rewritten.push(new HumanMessage({
        content: images.map((image) => ({
          type: "image_url",
          image_url: {
            url: `data:${image.mimeType};base64,${image.data}`,
          },
        })),
      }));
    }
  }
  return rewritten ?? messages;
}

interface ImageBlock extends Record<string, unknown> {
  type: "image";
  mimeType: string;
  data: string;
}

function isImageBlock(block: unknown): block is ImageBlock {
  return (
    typeof block === "object" &&
    block !== null &&
    (block as { type?: unknown }).type === "image" &&
    typeof (block as { mimeType?: unknown }).mimeType === "string" &&
    typeof (block as { data?: unknown }).data === "string"
  );
}

function summarizeImageToolContent(
  content: Array<Record<string, unknown>>,
  images: ImageBlock[],
  supportsVision: boolean,
): string {
  const text = content
    .filter(
      (block): block is Record<string, unknown> & { type: "text"; text: string } =>
        block.type === "text" && typeof block.text === "string",
    )
    .map((block) => block.text)
    .join("\n");
  const formats = [...new Set(images.map((image) => image.mimeType))].join(", ");
  const imageLabel = images.length === 1 ? "an image" : `${images.length} images`;
  const notice = supportsVision
    ? `The tool returned ${imageLabel} (${formats}); attached in the next user message.`
    : `The tool returned ${imageLabel} (${formats}), but this model does not support image inputs. Select a vision-capable model to inspect it.`;
  return text ? `${text}\n${notice}` : notice;
}

function stringifyToolContent(content: Array<Record<string, unknown>>): string {
  if (
    content.every(
      (block) => block.type === "text" && typeof block.text === "string",
    )
  ) {
    return content.map((block) => block.text as string).join("\n");
  }
  return JSON.stringify(content);
}

/**
 * Some Ollama models double-encode structured arguments or alter declared key
 * casing. Repair only structured strings and uniquely matched schema keys.
 */
export function coerceStringifiedToolArgs<T extends AIMessage | AIMessageChunk>(
  message: T,
  toolArgNames: ToolArgNames = new Map(),
): T {
  const toolCalls = message.tool_calls;
  if (toolCalls?.length) {
    message.tool_calls = toolCalls.map((call) => {
      if (!call.args || typeof call.args !== "object") return call;
      const coerced = coerceArgsObject(
        call.args as Record<string, unknown>,
        toolArgNames.get(call.name),
      );
      return coerced === call.args ? call : { ...call, args: coerced };
    });
  }

  if (message instanceof AIMessageChunk && message.tool_call_chunks?.length) {
    message.tool_call_chunks = message.tool_call_chunks.map((chunk) => {
      if (typeof chunk.args !== "string" || chunk.args === "") return chunk;
      const parsed = tryParseJson(chunk.args);
      if (!isPlainObject(parsed)) return chunk;
      const coerced = coerceArgsObject(
        parsed,
        chunk.name ? toolArgNames.get(chunk.name) : undefined,
      );
      if (coerced === parsed) return chunk;
      return { ...chunk, args: JSON.stringify(coerced) };
    });
  }

  return message;
}
