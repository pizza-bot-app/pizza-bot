/** Streams unencoded LangGraph v3 ProtocolEvents for the SDK transport. */
import { Command, type ProtocolEvent } from "@langchain/langgraph";
import { classifyError, type RunInput, type RunOptions, type ResumeCommand, type MessagePart } from "@pizza-bot/core";

/** Map a message turn or HITL resume to LangGraph input. */
export function toLangGraphInput(input: RunInput): { messages: unknown[] } | Command {
  if ("command" in input) {
    return new Command({ resume: toResumePayload(input.command) });
  }
  return {
    messages: input.messages.map((m) => ({ role: m.role, content: toContent(m.parts) })),
  };
}

/**
 * A failed or stopped turn leaves its user message checkpointed with no reply,
 * so sending that message again re-runs the turn instead of repeating it.
 */
export function withoutResentTurn(
  input: { messages: unknown[] } | Command,
  lastCheckpointed: unknown,
): { messages: unknown[] } | Command {
  if (!("messages" in input) || input.messages.length !== 1) return input;
  const [sent] = input.messages as Array<{ role?: unknown; content?: unknown }>;
  if (sent?.role !== "user" || !isHumanMessage(lastCheckpointed)) return input;
  return JSON.stringify(sent.content) === JSON.stringify(lastCheckpointed.content)
    ? { messages: [] }
    : input;
}

function isHumanMessage(message: unknown): message is { content: unknown } {
  if (!message || typeof message !== "object") return false;
  const getType = (message as { getType?: unknown }).getType;
  return typeof getType === "function" && getType.call(message) === "human";
}

/**
 * Keep attachment references in checkpointed messages. The model-call middleware
 * resolves them to base64 blocks without persisting the bytes.
 */
function toContent(parts: MessagePart[]): string | Array<Record<string, unknown>> {
  if (!parts.some((p) => p.type === "file")) {
    return parts.map((p) => (p.type === "text" || p.type === "reasoning" ? p.text : "")).join("");
  }
  const blocks: Array<Record<string, unknown>> = [];
  for (const p of parts) {
    if ((p.type === "text" || p.type === "reasoning") && p.text.length > 0) {
      blocks.push({ type: "text", text: p.text });
    } else if (p.type === "file") {
      blocks.push({
        type: "file",
        url: p.url,
        mimeType: p.mediaType,
        ...(p.name ? { name: p.name } : {}),
      });
    }
  }
  return blocks;
}

function toResumePayload(cmd: ResumeCommand): { decisions: unknown[] } {
  return {
    decisions: cmd.decisions.map((d) => {
      switch (d.decision) {
        case "edit":
          // HITL requires the edited action to retain the interrupted tool name.
          return { type: "edit", editedAction: { name: d.editedName, args: d.editedArgs } };
        case "reject":
          return { type: "reject", message: d.message };
        case "respond":
          return { type: "respond", message: d.message };
        case "approve":
        default:
          return { type: "approve" };
      }
    }),
  };
}

/** V3 stream shape, including its authoritative HITL state. */
interface GraphRunLike extends AsyncIterable<ProtocolEvent> {
  readonly interrupted: boolean;
  readonly interrupts: ReadonlyArray<{ readonly interruptId: string; readonly payload: unknown }>;
}

export interface ProtocolCapableGraph {
  streamEvents(
    input: unknown,
    options: {
      version: "v3";
      configurable?: Record<string, unknown>;
      signal?: AbortSignal;
      [k: string]: unknown;
    },
  ): Promise<GraphRunLike>;
}

/**
 * Pump native frames and synthesize HITL protocol signals after the stream drains.
 * DeepAgents exposes `__interrupt__` through stream getters but emits neither
 * `input.requested` nor terminal `interrupted`; both are required to preserve the
 * approval card and prevent maintenance from advancing the paused checkpoint.
 */
export async function* streamProtocolEvents(
  graph: ProtocolCapableGraph,
  input: { messages: unknown[]; files?: unknown } | object,
  opts: RunOptions,
): AsyncIterable<ProtocolEvent> {
  const options = {
    version: "v3" as const,
    configurable: { thread_id: opts.threadId, ...opts.configurable },
    ...(opts.signal ? { signal: opts.signal } : {}),
  };
  const stream = await graph.streamEvents(input, options);
  const reindexer = new ContentBlockReindexer();
  // LangGraph yields the root failure just before throwing the original provider error.
  let failure: ProtocolEvent | undefined;
  try {
    for await (const event of stream) {
      if (failure) {
        yield failure;
        failure = undefined;
      }
      if (
        event.method === "lifecycle" &&
        event.params.namespace.length === 0 &&
        (event.params.data as { event?: string })?.event === "failed"
      ) {
        failure = event;
        continue;
      }
      if (isInterruptBubbleUpFrame(event)) continue;
      yield reindexer.process(event);
    }
  } catch (err) {
    if (failure) {
      const data = { ...failure.params.data as object, code: classifyError(err) };
      yield { ...failure, params: { ...failure.params, data } };
    }
    throw err;
  }
  if (failure) yield failure;
  // Cancellation takes precedence over an interrupt observed during teardown.
  if (opts.signal?.aborted) return;
  if (stream.interrupted) {
    // The manager replaces placeholder sequence numbers with its monotonic index.
    for (const it of stream.interrupts) {
      yield inputRequestedFrame(it.interruptId, it.payload);
    }
    yield interruptedLifecycleFrame();
  }
}

/**
 * A subagent's approval pause bubbles a `GraphInterrupt` out through the parent
 * `task` tool, which LangGraph reports as `tool-error` carrying the serialized
 * interrupts as its message. Forwarding that tells every consumer the delegation
 * failed, when the run is only waiting for the user; the terminal
 * `input.requested` + `interrupted` frames carry the pause instead.
 */
function isInterruptBubbleUpFrame(event: ProtocolEvent): boolean {
  if (event.method !== "tools") return false;
  const data = event.params.data as { event?: unknown; message?: unknown } | undefined;
  if (data?.event !== "tool-error" || typeof data.message !== "string") return false;
  return isSerializedInterrupts(data.message);
}

/** `GraphInterrupt`'s message is `JSON.stringify` of its `Interrupt[]`. */
function isSerializedInterrupts(message: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(message);
  } catch {
    return false;
  }
  return (
    Array.isArray(parsed) &&
    parsed.length > 0 &&
    parsed.every(
      (entry) => typeof entry === "object" && entry !== null && !Array.isArray(entry) && "value" in entry,
    )
  );
}

/**
 * Bedrock adaptive thinking can omit a signature-only block at raw index 0, while
 * @langchain/langgraph-sdk expects dense indices (its message assembly dereferences every block) and crashes on the hole.
 * Reindex by `namespace::node` and reset at both message boundaries. Remove only
 * after the SDK accepts sparse block arrays or Bedrock emits the omitted block.
 */
class ContentBlockReindexer {
  private readonly maps = new Map<string, Map<number, number>>();

  process(event: ProtocolEvent): ProtocolEvent {
    if (event.method !== "messages") return event;
    const params = event.params as {
      namespace?: readonly string[];
      node?: string;
      data?: Record<string, unknown>;
    };
    const data = params.data;
    const evt = data?.["event"];
    if (typeof evt !== "string") return event;

    const key = `${(params.namespace ?? []).join("/")}::${params.node ?? ""}`;

    // Reset on open too, in case the previous message ended without a close frame.
    if (evt === "message-start" || evt === "message-finish" || evt === "error") {
      this.maps.delete(key);
      return event;
    }
    if (evt !== "content-block-start" && evt !== "content-block-delta" && evt !== "content-block-finish") {
      return event;
    }
    const rawIndex = data?.["index"];
    if (typeof rawIndex !== "number") return event;

    let map = this.maps.get(key);
    if (!map) {
      map = new Map();
      this.maps.set(key, map);
    }
    let dense = map.get(rawIndex);
    if (dense === undefined) {
      dense = map.size;
      map.set(rawIndex, dense);
    }
    if (dense === rawIndex) return event;

    return {
      ...event,
      params: { ...params, data: { ...data, index: dense } },
    } as ProtocolEvent;
  }
}

function inputRequestedFrame(interruptId: string, payload: unknown): ProtocolEvent {
  return {
    type: "event",
    seq: 0,
    method: "input.requested",
    params: { namespace: [], timestamp: 0, data: { interrupt_id: interruptId, payload } },
  } as ProtocolEvent;
}

function interruptedLifecycleFrame(): ProtocolEvent {
  return {
    type: "event",
    seq: 0,
    method: "lifecycle",
    params: { namespace: [], timestamp: 0, data: { event: "interrupted", graph_name: "root" } },
  } as ProtocolEvent;
}

export type { RunInput, RunOptions };
