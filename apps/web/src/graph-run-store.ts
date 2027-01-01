/**
 * One headless SDK `StreamOrchestrator` per open graph-run thread. Node status
 * folds checkpoint history (which outlives the server's per-run event buffer)
 * with the root `tasks` chunks of the runs it streams.
 */
import { ASSISTANT_ID } from "@pizza-bot/core";
import { Client } from "@langchain/langgraph-sdk";
import { StreamOrchestrator } from "@langchain/langgraph-sdk/ui";
import {
  buildBatchResumeCommand,
  foldGraphRun,
  messagesToUI,
  parseInterruptActions,
  taskFrameFromChunk,
  taskFramesFromHistory,
  type GraphNodeRuns,
  type PendingInterrupt,
  type QuestionAnswer,
  type RawMessage,
  type TaskFrame,
  type UIMessageLike,
} from "@/projection";
import { ApiClient, errorMessage } from "./api-client.js";
import { ownedClient, resolveApiBase, resolveApiHeaders } from "./api-config.js";
import { CUT_OFF_RUN_MESSAGE, isLostRun, isReadingLostRun, readCutOff, type LostRun } from "./lost-run.js";

export type GraphRunStatus = "loading" | "running" | "paused" | "idle" | "error";

export interface GraphRunSnapshot {
  status: GraphRunStatus;
  frames: TaskFrame[];
  runs: GraphNodeRuns;
  interrupts: PendingInterrupt[];
  values: Record<string, unknown>;
  errorText?: string | undefined;
}

export interface AgentTranscriptHandle {
  subscribe: (cb: () => void) => () => void;
  getMessages: () => UIMessageLike[] | null;
  release: () => void;
}

const EMPTY: GraphRunSnapshot = {
  status: "loading",
  frames: [],
  runs: {},
  interrupts: [],
  values: {},
};

// The server caps one history page at 100 checkpoints.
const HISTORY_LIMIT = 100;

interface Entry {
  client: Client;
  orchestrator: StreamOrchestrator<Record<string, unknown>>;
  /** Aborts every request the entry's client made. */
  transport: AbortController;
  liveFrames: TaskFrame[];
  release: () => void;
  // An answer or approval still being sent; closing the transport would abort it.
  respondsInFlight: number;
  unsub: Array<() => void>;
  historyFrames: TaskFrame[];
  historyError?: unknown;
  // Reads overlap when a run settles while the open's read is in flight; only the latest started applies.
  historyReads: number;
  hydrated: boolean;
  lostRun?: LostRun;
  wasLoading: boolean;
}

export class GraphRunStore {
  private readonly entries = new Map<string, Entry>();
  private readonly snapshots = new Map<string, GraphRunSnapshot>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly apiBase = resolveApiBase();
  private readonly apiHeaders = resolveApiHeaders();
  private readonly apiClient = new ApiClient({ baseUrl: this.apiBase, headers: this.apiHeaders });

  getSnapshot(threadId: string): GraphRunSnapshot {
    return this.snapshots.get(threadId) ?? EMPTY;
  }

  subscribe(threadId: string, listener: () => void): () => void {
    let set = this.listeners.get(threadId);
    if (!set) {
      set = new Set();
      this.listeners.set(threadId, set);
    }
    set.add(listener);
    this.attach(threadId);
    return () => {
      set!.delete(listener);
      if (set!.size > 0) return;
      this.listeners.delete(threadId);
      this.dispose(threadId);
    };
  }

  async respond(threadId: string, interruptId: string, response: unknown): Promise<void> {
    const e = this.entries.get(threadId);
    if (!e) return;
    await this.sending(threadId, e, () => e.orchestrator.respond(response, { interruptId }));
  }

  /** Answers an agent node's tool pause; each question in it takes its entry in `answers`. */
  async decide(
    threadId: string,
    interrupt: PendingInterrupt,
    decision: "approve" | "reject" | "respond",
    answers?: ReadonlyArray<QuestionAnswer | undefined>,
  ): Promise<void> {
    const e = this.entries.get(threadId);
    if (!e) return;
    const { actions } = parseInterruptActions(interrupt.value);
    const { decisions } = buildBatchResumeCommand(interrupt.id, decision, actions, undefined, undefined, undefined, answers);
    await this.sending(threadId, e, () => e.orchestrator.respond({ decisions }, { interruptId: interrupt.id }));
  }

  private async sending(threadId: string, e: Entry, send: () => Promise<unknown>): Promise<void> {
    e.respondsInFlight++;
    try {
      await send();
    } finally {
      e.respondsInFlight--;
      // The pane may have closed while the answer was being sent.
      if (!this.listeners.has(threadId) && this.entries.get(threadId) === e) this.dispose(threadId);
    }
  }

  async stop(threadId: string): Promise<void> {
    await this.apiClient.stopRun(threadId);
  }

  /** An agent node's subgraph messages: streamed while its run streams, else read from its checkpoint. */
  openAgentTranscript(threadId: string, namespace: readonly string[]): AgentTranscriptHandle {
    // A child's effect can run before the pane's subscription attaches the thread.
    this.attach(threadId);
    const e = this.entries.get(threadId)!;
    const acquired = e.orchestrator.scopes.acquire([...namespace]);
    let lastRaw: unknown;
    let lastFolded: UIMessageLike[] | null = null;
    let released = false;
    return {
      subscribe: (cb) => acquired.subscribe(cb),
      getMessages: () => {
        const raw = acquired.getSnapshot().messages;
        if (raw !== lastRaw) {
          lastRaw = raw;
          lastFolded = raw.length > 0 ? messagesToUI(raw as unknown as RawMessage[]) : null;
        }
        return lastFolded;
      },
      release: () => {
        if (released) return;
        released = true;
        acquired.release();
      },
    };
  }

  private attach(threadId: string): void {
    if (this.entries.has(threadId)) return;
    const transport = new AbortController();
    const client = ownedClient(transport.signal, this.apiBase, this.apiHeaders);
    const orchestrator = new StreamOrchestrator<Record<string, unknown>>(
      {
        assistantId: ASSISTANT_ID,
        client,
        // respond() takes no submit options; only this makes resumes ask for the
        // subgraph events agent-node transcripts stream from.
        scopedSubagents: true,
        throttle: true,
        onTaskEvent: (data, { namespace }) => {
          const frame = taskFrameFromChunk(data, namespace ?? []);
          const ent = this.entries.get(threadId);
          if (!frame || !ent) return;
          ent.liveFrames = [...ent.liveFrames, frame];
          this.recompute(threadId);
        },
        onError: (error, run) => {
          const ent = this.entries.get(threadId);
          if (ent && isLostRun(error, run)) ent.lostRun = { error };
        },
        onRunEnd: () => {
          const ent = this.entries.get(threadId);
          if (ent?.lostRun && isReadingLostRun(ent.lostRun)) void this.reloadLostRun(threadId, ent, ent.lostRun);
        },
      },
      { getClient: () => client, getAssistantId: () => ASSISTANT_ID, getMessagesKey: () => "messages" },
    );
    // Agent nodes' transcripts read their messages from the run's stream.
    orchestrator.trackStreamMode("messages-tuple");
    const release = orchestrator.activate();
    const e: Entry = {
      client,
      orchestrator,
      transport,
      liveFrames: [],
      release,
      respondsInFlight: 0,
      unsub: [orchestrator.subscribe(() => this.recompute(threadId))],
      historyFrames: [],
      historyReads: 0,
      hydrated: false,
      wasLoading: false,
    };
    this.entries.set(threadId, e);
    this.recompute(threadId);
    void orchestrator.hydrate(threadId).then(() => this.loadHistory(threadId, e));
  }

  private async loadHistory(threadId: string, e: Entry): Promise<void> {
    const read = ++e.historyReads;
    const streamed = e.liveFrames.length;
    let outcome: { history: Parameters<typeof taskFramesFromHistory>[0] } | { error: unknown };
    try {
      outcome = { history: await e.client.threads.getHistory(threadId, { limit: HISTORY_LIMIT }) };
    } catch (error) {
      outcome = { error };
    }
    if (read !== e.historyReads) return;
    if ("history" in outcome) {
      e.historyFrames = taskFramesFromHistory(outcome.history);
      // The checkpoints already hold the tasks streamed before the read.
      e.liveFrames = e.liveFrames.slice(streamed);
      e.historyError = undefined;
    } else {
      e.historyError = outcome.error;
    }
    e.hydrated = true;
    if (this.entries.get(threadId) === e) this.recompute(threadId);
  }

  private async reloadLostRun(threadId: string, e: Entry, lost: LostRun): Promise<void> {
    if (lost.reading) return;
    lost.reading = true;
    lost.cutOff = await readCutOff(e.orchestrator, threadId);
    if (this.entries.get(threadId) !== e) return;
    this.recompute(threadId);
    // A run lost as it was joined may never have reported loading, which is what rereads history.
    await this.loadHistory(threadId, e);
  }

  private recompute(threadId: string): void {
    const e = this.entries.get(threadId);
    if (!e) return;
    const o = e.orchestrator;
    const isLoading = o.isLoading;
    // A finished run's checkpoints are the durable record; reread them once it settles.
    if (e.wasLoading && !isLoading) void this.loadHistory(threadId, e);
    e.wasLoading = isLoading;

    const frames = [...e.historyFrames, ...e.liveFrames];
    const interrupts = o.interrupts.flatMap((it) =>
      typeof it.id === "string" ? [{ id: it.id, value: it.value }] : [],
    );
    const lost = e.lostRun !== undefined && e.lostRun.error === o.streamError ? e.lostRun : undefined;
    const streamError = !lost ? o.streamError : lost.cutOff ? new Error(CUT_OFF_RUN_MESSAGE) : undefined;
    const error = streamError ?? o.historyData.error ?? e.historyError;
    const status: GraphRunStatus = !e.hydrated
      ? "loading"
      : error !== undefined && error !== null
        ? "error"
        : isLoading
          ? "running"
          : interrupts.length > 0
            ? "paused"
            : "idle";
    const next: GraphRunSnapshot = {
      status,
      frames,
      runs: foldGraphRun(frames, isLoading),
      interrupts,
      values: o.values,
      errorText: status === "error" ? (errorMessage(error) ?? String(error)) : undefined,
    };
    const prev = this.snapshots.get(threadId);
    if (prev && JSON.stringify(prev) === JSON.stringify(next)) return;
    this.snapshots.set(threadId, next);
    for (const listener of this.listeners.get(threadId) ?? []) listener();
  }

  private dispose(threadId: string): void {
    const e = this.entries.get(threadId);
    if (!e || e.respondsInFlight > 0) return;
    for (const unsub of e.unsub) unsub();
    e.release();
    // Release disposes on the next macrotask; aborting the requests we own frees
    // the thread watcher's and any run's socket now.
    e.transport.abort();
    this.entries.delete(threadId);
    this.snapshots.delete(threadId);
  }
}

export const graphRunStore = new GraphRunStore();
