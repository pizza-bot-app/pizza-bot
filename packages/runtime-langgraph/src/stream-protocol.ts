/** Streams unencoded LangGraph v3 ProtocolEvents for the SDK transport. */
import { AsyncLocalStorageProviderSingleton } from "@langchain/core/singletons";
import { Command, type ProtocolEvent } from "@langchain/langgraph";
import type {
  InputResponseCommand,
  RunInput,
  RunOptions,
  ResumeCommand,
  MessagePart,
} from "@pizza-bot/core";

/** Map a message turn, graph input, or resume to LangGraph input. */
export function toLangGraphInput(
  input: RunInput,
  opts: { keyDecisions?: boolean } = {},
): { messages: unknown[] } | { input: Record<string, unknown> } | Command {
  if ("graphInput" in input) return { input: input.graphInput };
  if ("command" in input) {
    const command = input.command;
    // Keyed by interrupt id so one resume cannot also satisfy a different parallel pause.
    if (isInputResponse(command)) {
      return new Command({ resume: { [command.interruptId]: command.response } });
    }
    const decisions = toResumePayload(command);
    return new Command({ resume: opts.keyDecisions ? { [command.interruptId]: decisions } : decisions });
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

function isInputResponse(cmd: ResumeCommand | InputResponseCommand): cmd is InputResponseCommand {
  return "response" in cmd && !("decisions" in cmd);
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
          return { type: "approve" };
        default:
          throw new Error(`Unknown approval decision ${JSON.stringify(d.decision)}.`);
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
  input: { messages: unknown[]; files?: unknown } | object | null,
  opts: RunOptions,
): AsyncIterable<ProtocolEvent> {
  // A run started from inside another run's tool (the orchestrator assigning a Todo) would otherwise inherit the
  // caller's async-local config and checkpoint under its tool namespace, not its own thread's root.
  const events = streamInRunContext(graph, input, opts)[Symbol.asyncIterator]();
  const detached = AsyncLocalStorageProviderSingleton.getInstance();
  try {
    for (;;) {
      const next = await detached.run(undefined, () => events.next());
      if (next.done) return;
      yield next.value;
    }
  } finally {
    await detached.run(undefined, () => events.return?.());
  }
}

async function* streamInRunContext(
  graph: ProtocolCapableGraph,
  input: { messages: unknown[]; files?: unknown } | object | null,
  opts: RunOptions,
): AsyncIterable<ProtocolEvent> {
  const options = {
    version: "v3" as const,
    // `run_id` is what scopes a run's evidence ledger inside tool middleware.
    configurable: {
      thread_id: opts.threadId,
      ...(opts.runId ? { run_id: opts.runId } : {}),
      ...opts.configurable,
    },
    ...(opts.signal ? { signal: opts.signal } : {}),
  };
  const stream = await graph.streamEvents(input, options);
  const reindexer = new ContentBlockReindexer();
  for await (const event of stream) {
    if (isInterruptBubbleUpFrame(event)) continue;
    yield reindexer.process(event);
  }
  // Cancellation takes precedence over an interrupt observed during teardown.
  if (opts.signal?.aborted) return;
  if (stream.interrupted) {
    // The manager replaces placeholder sequence numbers with its monotonic index.
    // A nested pause is reported once per graph level it bubbles through.
    const seen = new Set<string>();
    for (const it of stream.interrupts) {
      if (seen.has(it.interruptId)) continue;
      seen.add(it.interruptId);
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
