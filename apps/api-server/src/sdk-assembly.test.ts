/** Runs streamed over the runs routes assemble in the real SDK `StreamOrchestrator`, as the web binds it. */
import { describe, it, expect } from "vitest";
import { Hono } from "hono";
import { AIMessageChunk } from "@langchain/core/messages";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { ChatGenerationChunk, type ChatResult } from "@langchain/core/outputs";
import {
  BLANK_TURN_CHANNEL,
  CUT_OFF_TOOL_CALLS_CHANNEL,
  PIZZA_BOT_AGENT,
  classifyError,
  type ThreadStateValues,
} from "@pizza-bot/core";
import { createPizzaBotAgent, UnknownInterruptError } from "@pizza-bot/runtime-langgraph";
import { Client, isUnknownInterruptError } from "@langchain/langgraph-sdk";
import { StreamOrchestrator } from "@langchain/langgraph-sdk/ui";
import type { AgentHost } from "./agent-host.js";
import { RunManager, type RunChunk, type StreamRunFn } from "./run-manager.js";
import { runsRoutes } from "./routes-runs.js";

const settle = async (n = 10) => {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => setTimeout(r, 0));
};

interface ScriptedTurn {
  chunks: AIMessageChunk[];
  beforeStream?: () => Promise<void>;
}

/** Streams each turn as a provider's chunks, the last carrying the finish reason, as Bedrock's adapter does. */
class ChunkStreamModel extends BaseChatModel {
  private i = 0;
  constructor(private readonly script: ScriptedTurn[]) {
    super({});
  }
  _llmType(): string {
    return "scripted-chunks";
  }
  override bindTools(): this {
    return this;
  }
  private next(): ScriptedTurn {
    const turn = this.script[Math.min(this.i, this.script.length - 1)]!;
    this.i++;
    return turn;
  }
  async _generate(): Promise<ChatResult> {
    const [first, ...rest] = this.next().chunks;
    const message = rest.reduce((acc, chunk) => acc.concat(chunk), first!);
    return { generations: [{ message, text: "" }] };
  }
  override async *_streamResponseChunks(): AsyncGenerator<ChatGenerationChunk> {
    const turn = this.next();
    await turn.beforeStream?.();
    for (const message of turn.chunks) yield new ChatGenerationChunk({ message, text: "" });
  }
}

const finish = (reason: string) => new AIMessageChunk({ content: [], response_metadata: { finish_reason: reason } });

function reasoningOnlyTruncatedTurn(): ScriptedTurn {
  return { chunks: [new AIMessageChunk({ content: [{ type: "reasoning", reasoning: "thinking" }] }), finish("length")] };
}

function emptyFilteredTurn(): ScriptedTurn {
  return { chunks: [finish("content_filter")] };
}

function plainTextTurn(text: string): ScriptedTurn {
  return { chunks: [new AIMessageChunk({ content: text }), finish("stop")] };
}

function cutOffToolCallTurn(): ScriptedTurn {
  return {
    chunks: [
      new AIMessageChunk({ content: [{ type: "reasoning", reasoning: "Planning the edit" }] }),
      new AIMessageChunk({
        content: [],
        tool_call_chunks: [
          { type: "tool_call_chunk", id: "call-1", name: "edit_file", args: '{"file_path":"/report.md","old_string":"unfinished', index: 0 },
        ],
      }),
      finish("length"),
    ],
  };
}

async function runAgent(model: ChunkStreamModel, threadId: string, onUpdate?: (s: Snapshot) => void) {
  const agent = await createPizzaBotAgent(PIZZA_BOT_AGENT.systemPrompt, { model });
  return runThroughOrchestrator((input, opts) => agent.streamRun(input, opts), threadId, onUpdate);
}

interface Snapshot {
  messages: unknown[];
  values: Record<string, unknown>;
  error: unknown;
  isLoading: boolean;
  subagentStatuses: string[];
  /** What `onError` last received; a refused answer reaches it but not `error`. */
  reportedError: unknown;
}

async function runThroughOrchestrator(
  streamFn: StreamRunFn,
  threadId: string,
  onUpdate?: (s: Snapshot) => void,
  answer?: { interruptId: string; decisions: unknown[] },
): Promise<Snapshot> {
  const runs = new RunManager(streamFn);
  const host = {
    runs,
    threadStore: { get: () => undefined },
    isThreadRunning: (id: string) => runs.isRunning(id),
    wasRunCutOff: () => false,
    todoService: { holdsWork: () => false },
    clearThreadAwaitingAction: async () => {},
  } as unknown as AgentHost;
  const app = new Hono().route("/", runsRoutes(host));
  const fetch = async (input: string | URL | Request, init?: RequestInit) =>
    app.request(String(input instanceof Request ? input.url : input).replace(/^https?:\/\/[^/]+/, ""), init);
  const client = new Client({ apiUrl: "http://pizza.test", callerOptions: { fetch, maxRetries: 0 } });
  let reportedError: unknown;
  const o = new StreamOrchestrator<Record<string, unknown>>(
    {
      assistantId: "pizza-bot",
      client,
      optimistic: false,
      throttle: false,
      watchThread: false,
      onError: (error) => {
        reportedError = error;
      },
    },
    { getClient: () => client, getAssistantId: () => "pizza-bot", getMessagesKey: () => "messages" },
  );
  o.trackStreamMode("messages-tuple");
  const release = o.activate();
  const snapshot = (): Snapshot => ({
    messages: o.messages,
    values: o.values,
    error: o.streamError,
    isLoading: o.isLoading,
    subagentStatuses: [...o.subagents.values()].map((subagent) => subagent.status),
    reportedError,
  });
  const unsubscribe = o.subscribe(() => onUpdate?.(snapshot()));
  try {
    await o.submit({ messages: [{ role: "user", content: "hi" }] }, { threadId });
    await settle();
    if (answer) {
      const { interruptId, decisions } = answer;
      await o.respond({ decisions }, { interruptId });
      await settle();
    }
    return snapshot();
  } finally {
    unsubscribe();
    release();
    await runs.shutdown();
  }
}

describe("runs assembled by the SDK", () => {
  it("assembles Bedrock text whose first content block has index 1", async () => {
    const streamFn = async function* (): AsyncIterable<RunChunk> {
      for (const text of ["Hello", " world"]) {
        yield {
          namespace: [],
          mode: "messages",
          data: [new AIMessageChunk({ id: "msg_1", content: [{ type: "text", text, index: 1 }] }), { langgraph_node: "model" }],
        };
      }
    };
    const snapshot = await runThroughOrchestrator(streamFn, "t-reindex");
    const assistant = snapshot.messages.find((m) => (m as { type?: string }).type === "ai");
    expect(assistant, "the assistant message is assembled").toBeDefined();
    const content = (assistant as { content: unknown }).content;
    const text = typeof content === "string" ? content : (content as Array<{ text?: string }>).map((b) => b.text ?? "").join("");
    expect(text).toBe("Hello world");
  });

  it("commits the blank-turn reason as length when the turn ends at the token limit with no text", async () => {
    const snapshot = await runAgent(new ChunkStreamModel([reasoningOnlyTruncatedTurn()]), "t-length");
    expect((snapshot.values as ThreadStateValues)[BLANK_TURN_CHANNEL]).toBe("length");
    expect(snapshot.isLoading).toBe(false);
    expect(snapshot.error).toBeUndefined();
  });

  it("commits the blank-turn reason as content_filter when the provider blocks the reply", async () => {
    const snapshot = await runAgent(new ChunkStreamModel([emptyFilteredTurn()]), "t-filtered");
    expect((snapshot.values as ThreadStateValues)[BLANK_TURN_CHANNEL]).toBe("content_filter");
    expect(snapshot.error).toBeUndefined();
  });

  it("commits the blank-turn reason as null for a normal text turn", async () => {
    const snapshot = await runAgent(new ChunkStreamModel([plainTextTurn("All done.")]), "t-normal");
    expect((snapshot.values as ThreadStateValues)[BLANK_TURN_CHANNEL]).toBeNull();
  });

  it("leaves no trace of a cut-off tool call that was silently retried", async () => {
    const snapshot = await runAgent(
      new ChunkStreamModel([cutOffToolCallTurn(), plainTextTurn("Report updated.")]),
      "t-cut-off",
    );

    const rendered = JSON.stringify(snapshot.messages);
    expect(rendered).not.toContain("edit_file");
    expect(rendered).not.toContain("unfinished");
    expect(rendered).toContain("Report updated.");
    expect((snapshot.values as ThreadStateValues)[BLANK_TURN_CHANNEL]).toBeNull();
    expect(snapshot.error).toBeUndefined();
  });

  it("publishes the cut-off retry to the client while the retry runs, then clears it", async () => {
    const retryingDuringRun: unknown[] = [];
    // Hold the retry open so the client settles mid-run, as it does while a real model call streams.
    const retry = { ...plainTextTurn("Report updated."), beforeStream: () => settle() };
    const snapshot = await runAgent(new ChunkStreamModel([cutOffToolCallTurn(), retry]), "t-cut-off-status", (s) => {
      if (s.isLoading) retryingDuringRun.push((s.values as ThreadStateValues)[CUT_OFF_TOOL_CALLS_CHANNEL]);
    });

    expect(retryingDuringRun).toContainEqual(["edit_file"]);
    expect((snapshot.values as ThreadStateValues)[CUT_OFF_TOOL_CALLS_CHANNEL]).toEqual([]);
  });

  describe("a provider's error code", () => {
    const unavailable = () => Object.assign(new Error("opaque failure"), { code: "MODEL_UNAVAILABLE" });
    const codesSeen = () => {
      const codes: string[] = [];
      return { codes, record: ({ error }: Snapshot) => { if (error !== undefined) codes.push(classifyError(error)); } };
    };

    it("reaches the client when a run fails, without another code showing first", async () => {
      const { codes, record } = codesSeen();
      const snapshot = await runThroughOrchestrator(async function* (): AsyncIterable<RunChunk> {
        yield { namespace: [], mode: "values", data: { messages: [] } };
        throw unavailable();
      }, "t-error-code", record);

      expect(classifyError(snapshot.error)).toBe("MODEL_UNAVAILABLE");
      expect((snapshot.error as Error).message).toBe("opaque failure");
      expect(new Set(codes)).toEqual(new Set(["MODEL_UNAVAILABLE"]));
    });

    it("reaches the client when a run resumed after an approval fails", async () => {
      const { codes, record } = codesSeen();
      const snapshot = await runThroughOrchestrator(async function* (input): AsyncIterable<RunChunk> {
        if ("command" in input) throw unavailable();
        yield { namespace: [], mode: "updates", data: { __interrupt__: [{ id: "int-1", value: {} }] } };
      }, "t-error-code-resume", record, { interruptId: "int-1", decisions: [{ decision: "approve" }] });

      expect(classifyError(snapshot.error)).toBe("MODEL_UNAVAILABLE");
      expect(new Set(codes)).toEqual(new Set(["MODEL_UNAVAILABLE"]));
    });

    // An id containing "429" makes the refusal's message classify as a rate limit.
    it.each(["int-1", "a4290b"])("does not hide that answer %s was stale, which would fail open subagents", async (interruptId) => {
      const delegation = new AIMessageChunk({
        id: "ai-1",
        content: "",
        tool_calls: [{ id: "task-1", name: "task", args: { description: "send", subagent_type: "mailer" } }],
      });
      const snapshot = await runThroughOrchestrator(async function* (input): AsyncIterable<RunChunk> {
        if ("command" in input) throw new UnknownInterruptError(interruptId, ["int-2"]);
        yield { namespace: [], mode: "messages", data: [delegation, { langgraph_node: "model" }] };
        yield { namespace: [], mode: "updates", data: { __interrupt__: [{ id: interruptId, value: {} }] } };
      }, `t-stale-${interruptId}`, undefined, { interruptId, decisions: [{ decision: "approve" }] });

      expect(isUnknownInterruptError(snapshot.reportedError)).toBe(true);
      expect(snapshot.error).toBeUndefined();
      expect(snapshot.subagentStatuses).toEqual(["pending"]);
    });
  });
});
