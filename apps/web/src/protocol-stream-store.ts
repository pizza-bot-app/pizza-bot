import {
  ASSISTANT_ID,
  classifyError,
  CUT_OFF_TOOL_CALLS_CHANNEL,
  type HitlDecision,
  type AttachmentMeta,
  type ThreadState,
  type ThreadStateValues,
  BLANK_TURN_CHANNEL,
} from "@pizza-bot/core";
import {
  buildBatchResumeCommand,
  foldDelegationChunk,
  messagesToUI,
  projectDelegations,
  sealOpenToolCalls,
  usageFromMessages,
  overlayInterrupt,
  parseInterruptActions,
  interruptCard,
  type InterruptAction,
  type QuestionAnswer,
  type UIPartLike,
  type ThreadSlice,
  type StreamStatus,
  type RawMessage,
  type SubagentLike,
  type TaskDelegations,
  type UIMessageLike,
} from "@/projection";
import { Client } from "@langchain/langgraph-sdk";
import { StreamOrchestrator } from "@langchain/langgraph-sdk/ui";
import { ApiClient, errorMessage } from "./api-client.js";
import { ownedClient, resolveApiBase, resolveApiHeaders } from "./api-config.js";
import {
  CUT_OFF_RUN_MESSAGE,
  hasWorkLeft,
  isLostRun,
  isReadingLostRun,
  isSameTurn,
  isTurnSaved,
  readCutOff,
  UNSAVED_MESSAGE,
  userMessageIds,
  wasCutOff,
  type LostRun,
} from "./lost-run.js";

// Controllers live outside React so background threads continue while only the
// active pane is mounted.
const EMPTY_SLICE: ThreadSlice = {
  messages: [],
  delegations: {},
  status: "idle",
  errorText: undefined,
  errorCode: undefined,
  attached: false,
  queued: [],
  usage: undefined,
  blankTurn: null,
  retryingCutOff: false,
};

export type HydrationStatus = "unattached" | "loading" | "ready" | "error";

export interface ProtocolThreadSlice extends ThreadSlice {
  hydrationStatus: HydrationStatus;
  hydrationError?: string | undefined;
}

const EMPTY_PROTOCOL_SLICE: ProtocolThreadSlice = {
  ...EMPTY_SLICE,
  hydrationStatus: "unattached",
  hydrationError: undefined,
};

/** The thread fields that change per run phase rather than per streamed token. */
export type ProtocolThreadMeta = Pick<ProtocolThreadSlice, "status" | "delegations" | "usage">;

const EMPTY_PROTOCOL_META: ProtocolThreadMeta = {
  status: EMPTY_PROTOCOL_SLICE.status,
  delegations: EMPTY_PROTOCOL_SLICE.delegations,
  usage: EMPTY_PROTOCOL_SLICE.usage,
};

// Each run streams on one HTTP/1.1 SSE socket, and an observed idle thread holds one for its
// thread watcher; Chromium allows six per host, shared with the change feed and requests.
const MAX_PARALLEL_BROWSER_RUNS = 2;

type Orchestrator = StreamOrchestrator<Record<string, unknown>>;

interface ThreadEntry {
  threadId: string;
  client: Client;
  orchestrator: Orchestrator;
  /** Aborts every request the entry's client made; see `ownedClient`. */
  transport: AbortController;
  release: () => void;
  unsub: Array<() => void>;
  hydrationStatus: HydrationStatus;
  hydrationError?: unknown;
  hydrationPromise?: Promise<void>;
  /** A run this page submitted, from its creation until its stream ends. */
  runId?: string;
  /** The run whose stream is open, submitted here or joined. */
  streamingRunId?: string;
  /** Settles the submit waiting for its run to be created. */
  pendingCreate?: { resolve: () => void; reject: (error: unknown) => void };
  queued: QueuedSteer[];
  /** The stop or steer cancellation in flight; queued and new input waits for it. */
  cancelling?: Promise<void>;
  // An approval or answer still being sent; closing the transport would abort it.
  respondsInFlight: number;
  // HITL resumes require one decision per gated call in the current interrupt.
  pendingInterruptActions?: InterruptAction[];
  tasks: TaskDelegations;
  /** The new message the current run was sent, kept to send again if the run is lost before saving it. */
  sent?: SentTurn;
  lostRun?: LostRun & { sent?: SentTurn };
  /** The thread read a run or interrupt has moved past; its `cutOff` is out of date. */
  supersededRead?: unknown;
  lastAccessed: number;
}

export interface SubagentTranscriptHandle {
  subscribe: (cb: () => void) => () => void;
  getMessages: () => UIMessageLike[];
  release: () => void;
}

interface QueuedSteer {
  text: string;
  model?: string;
  attachments?: AttachmentMeta[];
  /** Re-runs the unanswered turn instead of sending `text`, which only labels the chip. */
  retry?: true;
  /** Its run was lost before saving it. Alone in the queue, a held one waits for the user's Retry. */
  unsaved?: "held" | "retrying";
}

interface SentTurn {
  turn: QueuedSteer;
  /** The thread's user messages when it was sent. */
  seen: ReadonlySet<string>;
}

const QUEUED_RETRY_LABEL = "Retry";

export interface ThreadSnapshot {
  messages: UIMessageLike[];
  phase: "running" | "waiting" | "idle";
  /** The pending question or approval as the chat's card, when an agent's tool call is paused. */
  pending?: { card: Extract<UIPartLike, { type: `tool-${string}` }>; actions: InterruptAction[] };
}

function agentInterrupt(interrupts: ThreadState["interrupts"]): NonNullable<ThreadState["interrupts"]>[number] | undefined {
  return interrupts?.find((pending) => Array.isArray((pending.value as { actionRequests?: unknown })?.actionRequests));
}

/** A graph's human-node pause has no tool call to show, so only agent interrupts yield a card. */
export function pendingCard(interrupts: ThreadState["interrupts"]): ThreadSnapshot["pending"] {
  const first = agentInterrupt(interrupts);
  if (!first) return undefined;
  const { actions, allowedDecisions } = parseInterruptActions(first.value);
  if (actions.length === 0) return undefined;
  return { card: interruptCard(first.id, actions, allowedDecisions), actions };
}

/** `next` alone misreads a run cut short by a server restart as still running. */
export function snapshotPhase(state: Pick<ThreadState, "next" | "awaitingInput" | "running">): ThreadSnapshot["phase"] {
  if (state.awaitingInput) return "waiting";
  return (state.running ?? state.next.length > 0) ? "running" : "idle";
}

function withPending(pending: ThreadSnapshot["pending"]): Pick<ThreadSnapshot, "pending"> {
  return pending ? { pending } : {};
}

export class ProtocolStreamStore {
  private readonly entries = new Map<string, ThreadEntry>();
  private readonly slices = new Map<string, ProtocolThreadSlice>();
  private readonly metas = new Map<string, ProtocolThreadMeta>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly globalListeners = new Set<() => void>();
  private readonly runCompletionListeners = new Set<(threadId: string) => void>();
  private readonly activeRunThreads = new Set<string>();
  private readonly pendingRunThreads: string[] = [];
  private readonly pendingRunThreadSet = new Set<string>();
  /** A released thread's held input (behind an approval, or unsaved), restored when it reattaches. */
  private readonly parkedQueues = new Map<string, QueuedSteer[]>();
  private knownSnapshot: string[] = [];
  private runningSnapshot: string[] = [];
  private readonly apiBase = resolveApiBase();
  private readonly apiHeaders = resolveApiHeaders();
  private readonly apiClient = new ApiClient({
    baseUrl: this.apiBase,
    headers: this.apiHeaders,
  });

  constructor(
    private readonly maxInactiveControllers = 12,
    private readonly maxParallelRuns = MAX_PARALLEL_BROWSER_RUNS,
  ) {}

  /** A thread's checkpointed messages and run phase, read without attaching a stream. */
  async readSnapshot(threadId: string): Promise<ThreadSnapshot> {
    const state = await this.apiClient.getState(threadId);
    const phase = snapshotPhase(state);
    let messages = messagesToUI((state.values.messages ?? []) as unknown as RawMessage[], threadId);
    const pending = state.awaitingInput ? pendingCard(state.interrupts) : undefined;
    const paused = state.awaitingInput ? agentInterrupt(state.interrupts) : undefined;
    if (paused) {
      const { actions, allowedDecisions } = parseInterruptActions(paused.value);
      messages = overlayInterrupt(messages, paused.id, actions, allowedDecisions);
    }
    // A run that ended leaves no tool call running, whatever its checkpoint holds.
    if (phase === "idle") messages = sealOpenToolCalls(messages);
    return { messages, phase, ...withPending(pending) };
  }

  /** Answers a paused thread read through `readSnapshot`, without attaching a stream. */
  async answerSnapshot(
    threadId: string,
    pending: NonNullable<ThreadSnapshot["pending"]>,
    decision: HitlDecision,
    editedArgs?: unknown,
    editedName?: string,
    message?: string,
    answers?: ReadonlyArray<QuestionAnswer | undefined>,
  ): Promise<void> {
    const command = buildBatchResumeCommand(
      pending.card.toolCallId,
      decision,
      pending.actions,
      editedArgs,
      editedName,
      message,
      answers,
    );
    await this.apiClient.respond(threadId, command);
  }

  getSlice(threadId: string | null): ProtocolThreadSlice {
    return (threadId ? this.slices.get(threadId) : undefined) ?? EMPTY_PROTOCOL_SLICE;
  }

  // useSyncExternalStore requires snapshot identity to remain stable when unchanged.
  getMeta(threadId: string | null): ProtocolThreadMeta {
    const slice = threadId ? this.slices.get(threadId) : undefined;
    if (!threadId || !slice) return EMPTY_PROTOCOL_META;
    const prev = this.metas.get(threadId);
    if (
      prev &&
      prev.status === slice.status &&
      prev.delegations === slice.delegations &&
      prev.usage === slice.usage
    ) {
      return prev;
    }
    const next = { status: slice.status, delegations: slice.delegations, usage: slice.usage };
    this.metas.set(threadId, next);
    return next;
  }

  subscribe(threadId: string, listener: () => void): () => void {
    let set = this.listeners.get(threadId);
    if (!set) {
      set = new Set();
      this.listeners.set(threadId, set);
    }
    set.add(listener);
    const entry = this.entries.get(threadId);
    if (entry) entry.lastAccessed = Date.now();
    return () => {
      set!.delete(listener);
      if (set!.size === 0) this.listeners.delete(threadId);
      this.disposeIdleController(threadId);
      this.evictInactiveControllers();
    };
  }

  subscribeGlobal(listener: () => void): () => void {
    this.globalListeners.add(listener);
    return () => this.globalListeners.delete(listener);
  }

  subscribeRunCompletions(listener: (threadId: string) => void): () => void {
    this.runCompletionListeners.add(listener);
    return () => this.runCompletionListeners.delete(listener);
  }

  knownThreadIds(): string[] {
    const next = [...this.slices.keys()];
    const prev = this.knownSnapshot;
    if (prev.length === next.length && prev.every((v, i) => v === next[i])) return prev;
    this.knownSnapshot = next;
    return next;
  }

  // useSyncExternalStore requires snapshot identity to remain stable when unchanged.
  runningThreadIds(): string[] {
    const next: string[] = [];
    for (const [id, slice] of this.slices) if (slice.status === "streaming") next.push(id);
    const prev = this.runningSnapshot;
    if (prev.length === next.length && prev.every((v, i) => v === next[i])) return prev;
    this.runningSnapshot = next;
    return next;
  }

  private entry(threadId: string): ThreadEntry {
    let e = this.entries.get(threadId);
    if (e) {
      e.lastAccessed = Date.now();
      return e;
    }
    const transport = new AbortController();
    const client = ownedClient(transport.signal, this.apiBase, this.apiHeaders);
    const orchestrator: Orchestrator = new StreamOrchestrator(
      {
        assistantId: ASSISTANT_ID,
        client,
        // The server replaces client message IDs, so optimistic echoes would
        // survive beside the committed message and render the user turn twice.
        optimistic: false,
        // Subagents stream with their run and stay out of the main conversation.
        scopedSubagents: true,
        throttle: true,
        onCreated: ({ run_id }) => {
          const ent = this.entries.get(threadId);
          if (!ent) return;
          ent.runId = run_id;
          ent.pendingCreate?.resolve();
          this.recompute(threadId);
        },
        onMetadataEvent: (data) => {
          const ent = this.entries.get(threadId);
          if (ent && typeof data.run_id === "string") ent.streamingRunId = data.run_id;
        },
        onTaskEvent: (data, { namespace }) => {
          const ent = this.entries.get(threadId);
          if (!ent) return;
          const next = foldDelegationChunk(ent.tasks, namespace ?? [], data, Date.now());
          if (next === ent.tasks) return;
          ent.tasks = next;
          this.recompute(threadId);
        },
        onError: (error, run) => {
          const ent = this.entries.get(threadId);
          if (!ent || !isLostRun(error, run)) return;
          ent.lostRun = { error, ...(ent.sent && run?.run_id === ent.runId ? { sent: ent.sent } : {}) };
        },
        onRunEnd: ({ runId }) => this.runEnded(threadId, runId),
      },
      {
        getClient: () => client,
        getAssistantId: () => ASSISTANT_ID,
        getMessagesKey: () => "messages",
      },
    );
    orchestrator.trackStreamMode("messages-tuple");
    // The store owns orchestrator lifetime independently of the active pane.
    const release = orchestrator.activate();
    e = {
      threadId,
      client,
      orchestrator,
      transport,
      release,
      unsub: [orchestrator.subscribe(() => this.recompute(threadId))],
      hydrationStatus: "unattached",
      queued: this.parkedQueues.get(threadId) ?? [],
      respondsInFlight: 0,
      tasks: new Map(),
      lastAccessed: Date.now(),
    };
    this.parkedQueues.delete(threadId);
    this.entries.set(threadId, e);
    this.evictInactiveControllers(threadId);
    return e;
  }

  private runEnded(threadId: string, runId: string | undefined): void {
    const ent = this.entries.get(threadId);
    if (!ent) return;
    const completedLocalRun = ent.runId !== undefined && (runId === undefined || runId === ent.runId);
    if (completedLocalRun) {
      ent.runId = undefined;
      ent.sent = undefined;
    }
    if (runId === undefined || runId === ent.streamingRunId) ent.streamingRunId = undefined;
    this.activeRunThreads.delete(threadId);
    this.recompute(threadId);
    if (ent.lostRun && isReadingLostRun(ent.lostRun)) void this.reloadLostRun(threadId, ent, ent.lostRun);
    if (completedLocalRun) {
      for (const listener of this.runCompletionListeners) listener(threadId);
    }
    this.drainQueued(threadId);
    this.disposeIdleController(threadId);
    this.evictInactiveControllers();
    this.pumpRunQueue();
  }

  private async reloadLostRun(threadId: string, e: ThreadEntry, lost: NonNullable<ThreadEntry["lostRun"]>): Promise<void> {
    if (lost.reading) return;
    lost.reading = true;
    const cutOff = await readCutOff(e.orchestrator, threadId);
    lost.cutOff = cutOff;
    lost.read = e.orchestrator.historyData.data;
    if (this.entries.get(threadId) !== e) return;
    // A thread that could not be read says nothing about what it saved.
    if (e.orchestrator.historyData.error == null) this.recoverTurn(e, lost);
    e.orchestrator.reconstructSubagentsIfNeeded();
    this.recompute(threadId);
    this.drainQueued(threadId);
    // Its subscriber may have unmounted while the read held the controller.
    this.disposeIdleController(threadId);
  }

  /** Keeps what the user sent when the lost run left no trace of it in the thread. */
  private recoverTurn(e: ThreadEntry, lost: NonNullable<ThreadEntry["lostRun"]>): void {
    const raw = e.orchestrator.messages as unknown as RawMessage[];
    const messages = messagesToUI(raw);
    const { sent } = lost;
    if (sent && !isTurnSaved(sent.turn, sent.seen, messages)) {
      lost.cutOff = false;
      e.queued.unshift({ ...sent.turn, unsaved: "held" });
    } else if (!pendingInterrupt(e.orchestrator.interrupts) && unansweredMessage(raw)) {
      // Lost before its first checkpoint, a retry leaves its message unanswered with no work pending.
      lost.cutOff = true;
    }
  }

  disposeThread(threadId: string): void {
    this.disposeController(threadId);
    this.parkedQueues.delete(threadId);
    this.activeRunThreads.delete(threadId);
    this.pendingRunThreadSet.delete(threadId);
    this.slices.delete(threadId);
    this.metas.delete(threadId);
    this.listeners.delete(threadId);
    this.runningSnapshot = this.runningSnapshot.filter((id) => id !== threadId);
    for (const listener of this.globalListeners) listener();
    this.pumpRunQueue();
  }

  private disposeController(threadId: string): void {
    const entry = this.entries.get(threadId);
    if (!entry) return;
    for (const unsub of entry.unsub) unsub();
    entry.release();
    // Release disposes on the next macrotask; aborting the requests we own frees
    // the thread watcher's and any run's socket now.
    entry.transport.abort();
    if (entry.queued.length > 0) this.parkedQueues.set(threadId, entry.queued);
    this.entries.delete(threadId);
  }

  private disposeIdleController(threadId: string): void {
    const entry = this.entries.get(threadId);
    // A paused thread's orchestrator holds its thread watcher's socket until disposed;
    // its waiting state comes from the server's thread rows, and reopening rehydrates.
    if (entry && this.releasable(threadId, entry)) this.disposeController(threadId);
  }

  // Bound live controllers: evict only unobserved threads with no run in flight
  // (their slice survives for reopen; the SDK rehydrates from the server on demand).
  private evictInactiveControllers(preserveThreadId?: string): void {
    if (this.entries.size <= this.maxInactiveControllers) return;
    const candidates = [...this.entries.entries()]
      .filter(([threadId, entry]) => threadId !== preserveThreadId && this.releasable(threadId, entry))
      .sort(([, left], [, right]) => left.lastAccessed - right.lastAccessed);
    for (const [threadId] of candidates) {
      if (this.entries.size <= this.maxInactiveControllers) break;
      this.disposeController(threadId);
    }
  }

  private releasable(threadId: string, entry: ThreadEntry): boolean {
    const status = this.slices.get(threadId)?.status;
    return (
      !entry.runId &&
      !this.activeRunThreads.has(threadId) &&
      !entry.hydrationPromise &&
      !entry.cancelling &&
      entry.respondsInFlight === 0 &&
      !isReadingLostRun(entry.lostRun) &&
      // Input queued behind an approval cannot drain until the interrupt clears, so it can be parked.
      // An unsaved message waits for Retry, which can come after the thread is reopened.
      (entry.queued.length === 0 || status === "interrupted" || unsavedTurn(entry) !== undefined) &&
      (this.listeners.get(threadId)?.size ?? 0) === 0 &&
      status !== "streaming"
    );
  }

  private recompute(threadId: string): void {
    const e = this.entries.get(threadId);
    if (!e) return;
    const o = e.orchestrator;
    const rawMessages = o.messages as unknown as RawMessage[];
    let messages: UIMessageLike[] = messagesToUI(rawMessages, threadId);
    const usage = usageFromMessages(rawMessages);

    const interrupt = pendingInterrupt(o.interrupts);
    if (interrupt) {
      const { actions, allowedDecisions } = parseInterruptActions(interrupt.value);
      messages = overlayInterrupt(messages, interrupt.id, actions, allowedDecisions);
      e.pendingInterruptActions = actions;
      // Behind an approval an unsaved message is ordinary queued input, sent once the approval settles.
      e.queued = e.queued.map(({ unsaved: _unsaved, ...turn }) => turn);
    } else {
      e.pendingInterruptActions = undefined;
    }

    const delegations = projectDelegations({
      subagents: o.subagents.values() as Iterable<SubagentLike>,
      tasks: e.tasks,
      messages: rawMessages,
      interrupted: interrupt !== undefined,
    });

    const isLoading = o.isLoading;
    const read = o.historyData.data;
    if (isLoading || interrupt) e.supersededRead = read;
    const lost = e.lostRun !== undefined && e.lostRun.error === o.streamError ? e.lostRun : undefined;
    const unsaved = e.hydrationStatus === "ready" && !isLoading ? unsavedTurn(e) : undefined;
    const cutOff =
      lost && (isReadingLostRun(lost) || read === lost.read)
        ? lost.cutOff === true
        : e.hydrationStatus === "ready" &&
          read !== e.supersededRead &&
          wasCutOff(o) &&
          (hasWorkLeft(o) || unansweredMessage(rawMessages) !== undefined);
    const streamError =
      (lost ? undefined : o.streamError) ??
      (unsaved ? new Error(UNSAVED_MESSAGE) : cutOff ? new Error(CUT_OFF_RUN_MESSAGE) : undefined);
    const hydrationError = e.hydrationStatus === "error" ? e.hydrationError : undefined;
    const status: StreamStatus =
      hydrationError !== undefined || streamError !== undefined
        ? "error"
        : interrupt
          ? "interrupted"
          : isLoading
            ? "streaming"
            : "idle";

    // The run error wins over the hydration error: it reflects the user's most
    // recent action (a failed send), while hydration failed on thread open.
    const surfacedError = streamError ?? hydrationError;
    const errorText = status === "error" ? surfacedMessage(surfacedError) : undefined;
    const errorCode = errorText !== undefined ? classifyError(surfacedError) : undefined;
    const values = o.values as ThreadStateValues | undefined;
    const blankTurn = values?.[BLANK_TURN_CHANNEL] ?? null;
    // The channel outlives a stopped run until the next run resets it.
    const retryingCutOff = isLoading && (values?.[CUT_OFF_TOOL_CALLS_CHANNEL]?.length ?? 0) > 0;

    if (e.hydrationStatus === "ready" && !isLoading && !interrupt) {
      messages = sealOpenToolCalls(messages);
    }
    if (unsaved) messages = [...messages, unsavedMessage(unsaved)];

    const next: ProtocolThreadSlice = {
      messages,
      delegations,
      status,
      errorText,
      errorCode,
      blankTurn,
      retryingCutOff,
      ...(e.runId ? { runId: e.runId } : { runId: undefined }),
      attached: e.hydrationStatus === "ready",
      hydrationStatus: e.hydrationStatus,
      hydrationError:
        e.hydrationStatus === "error" ? surfacedMessage(e.hydrationError) : undefined,
      queued: unsaved ? [] : e.queued.map((q) => q.text),
      usage,
    };
    this.commit(threadId, next);
  }

  private commit(threadId: string, next: ProtocolThreadSlice): void {
    const prev = this.slices.get(threadId);
    if (prev) {
      // Projection folds allocate fresh objects; reuse unchanged ones so
      // equality and subscribers can compare by identity.
      next.messages = shareArray(prev.messages, next.messages);
      next.queued = shareArray(prev.queued, next.queued);
      if (plainDataEqual(prev.delegations, next.delegations)) next.delegations = prev.delegations;
      if (plainDataEqual(prev.usage, next.usage)) next.usage = prev.usage;
      if (sliceEqual(prev, next)) return;
    }
    this.slices.set(threadId, next);
    const set = this.listeners.get(threadId);
    if (set) for (const l of set) l();
    // A rejoined run can settle without this orchestrator reporting its end.
    if (prev?.status === "streaming" && next.status !== "streaming") {
      queueMicrotask(() => {
        this.disposeIdleController(threadId);
        this.evictInactiveControllers();
      });
    }
    // Global subscribers derive only thread membership and streaming status.
    if (!prev || prev.status !== next.status) {
      for (const l of this.globalListeners) l();
    }
  }

  async attach(threadId: string, hydrate: boolean): Promise<void> {
    const e = this.entry(threadId);
    if (e.hydrationStatus === "ready") return;
    if (e.hydrationPromise) return e.hydrationPromise;
    if (!hydrate) {
      e.hydrationStatus = "ready";
      e.hydrationError = undefined;
      this.recompute(threadId);
      return;
    }

    e.hydrationStatus = "loading";
    e.hydrationError = undefined;
    this.recompute(threadId);

    const promise = (async () => {
      try {
        // Settles without rejecting; a missing thread reads as an empty one.
        await e.orchestrator.hydrate(threadId);
        const error = e.orchestrator.historyData.error;
        if (error !== undefined && error !== null) {
          e.hydrationStatus = "error";
          e.hydrationError = error;
          throw error;
        }
        // A first read of a thread does not rebuild its delegations from the history it read.
        e.orchestrator.reconstructSubagentsIfNeeded();
        e.hydrationStatus = "ready";
        e.hydrationError = undefined;
      } finally {
        e.hydrationPromise = undefined;
        this.recompute(threadId);
        // A queue parked behind an approval that was answered elsewhere can run now.
        this.drainQueued(threadId);
        // Its subscriber may have unmounted while hydration held the controller.
        this.disposeIdleController(threadId);
      }
    })();
    e.hydrationPromise = promise;
    return promise;
  }

  async send(
    threadId: string,
    text: string,
    model?: string,
    attachments?: AttachmentMeta[],
  ): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed && !attachments?.length) return;
    const e = this.entry(threadId);
    const pending: QueuedSteer = {
      text: trimmed,
      ...(model ? { model } : {}),
      ...(attachments?.length ? { attachments } : {}),
    };
    // Ordinary input cannot resume HITL; retain it until the interrupt settles.
    // Input sent while a stop settles waits too, or the late local stop would drop its stream.
    const status = this.getSlice(threadId).status;
    if (
      status === "streaming" ||
      status === "interrupted" ||
      e.cancelling !== undefined ||
      isReadingLostRun(e.lostRun) ||
      this.activeRunThreads.has(threadId) ||
      this.pendingRunThreadSet.has(threadId) ||
      e.queued.length > 0 ||
      this.activeRunThreads.size >= this.maxParallelRuns
    ) {
      e.queued.push(pending);
      this.recompute(threadId);
      this.drainQueued(threadId);
      return;
    }
    this.activeRunThreads.add(threadId);
    try {
      await this.submitTurn(e, pending);
    } finally {
      if (!e.runId && this.activeRunThreads.delete(threadId)) {
        this.pumpRunQueue();
      }
    }
  }

  private async submitTurn(e: ThreadEntry, turn: QueuedSteer): Promise<void> {
    const raw = e.orchestrator.messages as unknown as RawMessage[];
    // The server doesn't add an unanswered message again, so sending it again is a retry.
    const saved = turn.retry || isSameTurn(turn, unansweredMessage(raw));
    e.sent = saved ? undefined : { turn, seen: userMessageIds(messagesToUI(raw)) };
    if (turn.retry) {
      await this.dispatch(e, { messages: [] }, turn.model);
      return;
    }
    const { text, attachments } = turn;
    const content = attachments?.length
      ? [
          ...(text ? [{ type: "text", text }] : []),
          ...attachments.map((a) => ({
            type: "file" as const,
            url: a.url,
            mediaType: a.mediaType,
            name: a.filename,
            sizeBytes: a.sizeBytes,
          })),
        ]
      : text;
    await this.dispatch(e, { messages: [{ role: "user", content }] }, turn.model);
  }

  /** Resolves once the run exists on the server; the orchestrator streams it on. */
  private dispatch(e: ThreadEntry, values: Record<string, unknown>, model?: string): Promise<void> {
    const o = e.orchestrator;
    return new Promise<void>((resolve, reject) => {
      const pending = { resolve, reject };
      e.pendingCreate = pending;
      const settled = () => {
        if (e.pendingCreate === pending) e.pendingCreate = undefined;
      };
      void o
        .submit(values, {
          ...(model ? { config: { configurable: { model } } } : {}),
          // A draft's first run creates the thread under the id the app gave it.
          ...(o.threadId !== e.threadId ? { threadId: e.threadId } : {}),
          streamSubgraphs: true,
          onError: (error, run) => {
            if (run?.run_id !== undefined) return;
            // No run took the message; whoever sent it keeps it.
            e.sent = undefined;
            reject(error);
          },
        })
        .finally(() => {
          settled();
          resolve();
        });
    });
  }

  private drainQueued(threadId: string): void {
    const e = this.entries.get(threadId);
    if (!e || e.queued.length === 0) return;
    if (e.cancelling !== undefined || isReadingLostRun(e.lostRun) || unsavedTurn(e)) return;
    const status = this.getSlice(threadId).status;
    if (status === "streaming" || status === "interrupted") return;
    if (this.activeRunThreads.has(threadId)) return;
    if (!this.pendingRunThreadSet.has(threadId)) {
      this.pendingRunThreadSet.add(threadId);
      this.pendingRunThreads.push(threadId);
    }
    this.pumpRunQueue();
  }

  private pumpRunQueue(): void {
    while (
      this.activeRunThreads.size < this.maxParallelRuns &&
      this.pendingRunThreads.length > 0
    ) {
      const threadId = this.pendingRunThreads.shift();
      if (!threadId) return;
      this.pendingRunThreadSet.delete(threadId);
      const e = this.entries.get(threadId);
      if (!e || e.queued.length === 0 || this.activeRunThreads.has(threadId)) continue;
      const status = this.getSlice(threadId).status;
      if (
        e.cancelling !== undefined ||
        isReadingLostRun(e.lostRun) ||
        unsavedTurn(e) ||
        status === "streaming" ||
        status === "interrupted"
      ) {
        continue;
      }
      const pending = e.queued.shift();
      if (!pending) continue;
      this.recompute(threadId);
      this.activeRunThreads.add(threadId);
      void this.submitQueuedTurn(threadId, e, pending);
    }
  }

  private async submitQueuedTurn(
    threadId: string,
    e: ThreadEntry,
    pending: QueuedSteer,
  ): Promise<void> {
    let failed = false;
    try {
      await this.submitTurn(e, pending);
    } catch (err) {
      failed = true;
      // Never discard input after a transient submit failure.
      e.queued.unshift(pending.unsaved ? { ...pending, unsaved: "held" } : pending);
      this.recompute(threadId);
      console.error(`[stream] failed to submit queued turn for ${threadId}:`, err);
    } finally {
      if (!e.runId && this.activeRunThreads.delete(threadId)) {
        if (!failed) this.drainQueued(threadId);
        this.pumpRunQueue();
      }
    }
  }

  cancelQueued(threadId: string, index: number): void {
    const e = this.entries.get(threadId);
    if (!e || index < 0 || index >= e.queued.length) return;
    e.queued.splice(index, 1);
    this.recompute(threadId);
  }

  async steerNow(
    threadId: string,
    text: string,
    model?: string,
    attachments?: AttachmentMeta[],
  ): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed && !attachments?.length) return;
    const e = this.entry(threadId);
    const status = this.getSlice(threadId).status;
    if (status === "interrupted") {
      e.queued.push({
        text: trimmed,
        ...(model ? { model } : {}),
        ...(attachments?.length ? { attachments } : {}),
      });
      this.recompute(threadId);
      return;
    }
    if (status !== "streaming") {
      await this.send(threadId, trimmed, model, attachments);
      return;
    }
    e.queued.push({
      text: trimmed,
      ...(model ? { model } : {}),
      ...(attachments?.length ? { attachments } : {}),
    });
    this.recompute(threadId);
    // Keep the steer queued on failure; a later terminal event may drain it safely.
    await this.cancelActiveRun(threadId, e);
  }

  /**
   * Cancels the thread's run and then drops its stream. Queued input waits until
   * both settle: the cancelled run's terminal event can arrive first, and a
   * follow-up started then would be the stream the local stop drops. Overlapping
   * stops and steers share one cancellation, since a second one's late local stop
   * would drop that follow-up too.
   */
  private cancelActiveRun(threadId: string, e: ThreadEntry): Promise<void> {
    e.cancelling ??= this.cancelAndStop(threadId, e);
    return e.cancelling;
  }

  private async cancelAndStop(threadId: string, e: ThreadEntry): Promise<void> {
    try {
      const runId = e.runId ?? e.streamingRunId;
      if (runId) {
        await e.client.runs.cancel(threadId, runId, true);
      } else {
        // A load can find a running run before its join reports the run's id.
        const running = await e.client.runs.list(threadId, { status: "running", select: ["run_id"] });
        await Promise.all(running.map((run) => e.client.runs.cancel(threadId, run.run_id, true)));
      }
      // The orchestrator's stop() cancels without waiting or reporting a missed
      // cancellation deadline, so the server cancel above goes first.
      await e.orchestrator.stop({ cancel: false });
    } catch (err) {
      e.cancelling = undefined;
      this.recompute(threadId);
      // The run's terminal event may have arrived while the cancel was pending.
      this.drainQueued(threadId);
      throw err;
    }
    e.cancelling = undefined;
    this.activeRunThreads.delete(threadId);
    this.recompute(threadId);
    this.drainQueued(threadId);
    this.disposeIdleController(threadId);
    this.pumpRunQueue();
  }

  /** Sends an unsaved message again, or re-runs the thread's unanswered turn without adding a message. */
  async retry(threadId: string, model?: string): Promise<void> {
    const status = this.getSlice(threadId).status;
    if (
      status === "streaming" ||
      status === "interrupted" ||
      this.activeRunThreads.has(threadId) ||
      this.pendingRunThreadSet.has(threadId)
    ) {
      return;
    }
    const e = this.entry(threadId);
    const unsaved = unsavedTurn(e);
    if (unsaved) {
      e.queued = [{ ...unsaved, unsaved: "retrying", ...(model ? { model } : {}) }];
      this.recompute(threadId);
      this.drainQueued(threadId);
      return;
    }
    if (
      e.queued.length > 0 ||
      e.cancelling !== undefined ||
      isReadingLostRun(e.lostRun) ||
      this.activeRunThreads.size >= this.maxParallelRuns
    ) {
      if (!e.queued.some((q) => q.retry)) {
        e.queued.push({ text: QUEUED_RETRY_LABEL, retry: true, ...(model ? { model } : {}) });
        this.recompute(threadId);
      }
      this.drainQueued(threadId);
      return;
    }
    this.activeRunThreads.add(threadId);
    try {
      await this.submitTurn(e, { text: QUEUED_RETRY_LABEL, retry: true, ...(model ? { model } : {}) });
    } finally {
      if (!e.runId && this.activeRunThreads.delete(threadId)) {
        this.pumpRunQueue();
      }
    }
  }

  async stop(threadId: string): Promise<void> {
    const e = this.entries.get(threadId);
    if (!e) return;
    try {
      await this.cancelActiveRun(threadId, e);
    } catch (error) {
      // Keep the loading state truthful when the server misses its cancellation
      // deadline; a later terminal event can still settle the stream.
      console.error(`[stream] failed to stop run for ${threadId}:`, error);
    }
  }

  async decide(
    threadId: string,
    interruptId: string,
    decision: HitlDecision,
    editedArgs?: unknown,
    editedName?: string,
    message?: string,
    answers?: ReadonlyArray<QuestionAnswer | undefined>,
  ): Promise<void> {
    const e = this.entries.get(threadId);
    if (!e) return;
    const { decisions } = buildBatchResumeCommand(
      interruptId,
      decision,
      e.pendingInterruptActions ?? [],
      editedArgs,
      editedName,
      message,
      answers,
    );
    // The answer's run carries no message.
    e.sent = undefined;
    e.respondsInFlight++;
    try {
      await e.orchestrator.respond({ decisions }, { interruptId });
    } finally {
      e.respondsInFlight--;
      // The pane may have closed while the answer was being sent.
      this.disposeIdleController(threadId);
    }
  }

  /**
   * A delegation's messages: as its run streams them, else from its subagent's
   * latest checkpoint, read once.
   */
  openSubagentTranscript(threadId: string, delegationId: string): SubagentTranscriptHandle | null {
    const e = this.entries.get(threadId);
    if (!e) return null;
    const o = e.orchestrator;
    if (!o.getSubagent(delegationId) && !e.tasks.has(delegationId)) return null;
    const listeners = new Set<() => void>();
    const notify = () => {
      for (const listener of listeners) listener();
    };
    let released = false;
    let saved: RawMessage[] | undefined;
    // useSyncExternalStore requires stable snapshots between actual updates.
    let lastVersion: unknown;
    let lastSaved: RawMessage[] | undefined;
    let lastFolded: UIMessageLike[] = [];
    const unsubscribe = o.subscribe(notify);
    void (async () => {
      const namespace = e.tasks.get(delegationId)?.namespace ?? (await o.resolveSubagentNamespace(delegationId).catch(() => undefined));
      if (released || !namespace?.length || (o.getSubagent(delegationId)?.messages.length ?? 0) > 0) return;
      const [state] = await e.client.threads
        .getHistory(threadId, { checkpoint: { checkpoint_ns: namespace.join("|") }, limit: 1 })
        .catch(() => []);
      const messages = (state?.values as { messages?: unknown } | undefined)?.messages;
      if (released || !Array.isArray(messages)) return;
      saved = messages as RawMessage[];
      notify();
    })();
    return {
      subscribe: (cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      getMessages: () => {
        const version = o.getSnapshot();
        if (version !== lastVersion || saved !== lastSaved) {
          lastVersion = version;
          lastSaved = saved;
          const live = o.getSubagent(delegationId)?.messages ?? [];
          lastFolded = messagesToUI((live.length > 0 ? live : (saved ?? [])) as unknown as RawMessage[]);
        }
        return lastFolded;
      },
      release: () => {
        if (released) return;
        released = true;
        unsubscribe();
        listeners.clear();
      },
    };
  }
}

/** The pending interrupt the chat answers; a `{ when: "breakpoint" }` sentinel has no id to answer. */
function pendingInterrupt(interrupts: ReadonlyArray<{ id?: string; value?: unknown }>): { id: string; value: unknown } | undefined {
  const first = interrupts.find((it) => typeof it.id === "string");
  return first ? { id: first.id!, value: first.value } : undefined;
}

/** Later input sends an unsaved message ahead of itself, so only one alone in the queue is held. */
function unsavedTurn(e: ThreadEntry): QueuedSteer | undefined {
  const [first, ...rest] = e.queued;
  return first?.unsaved === "held" && rest.length === 0 ? first : undefined;
}

/** The user message a thread ends in. The feed leaves out a blank reply, so its last message can be an answered one. */
function unansweredMessage(raw: RawMessage[]): UIMessageLike | undefined {
  return messagesToUI(raw.slice(-1)).find((message) => message.role === "user");
}

function unsavedMessage(turn: QueuedSteer): UIMessageLike {
  return {
    id: "unsaved",
    role: "user",
    parts: [
      ...(turn.text ? [{ type: "text" as const, text: turn.text }] : []),
      ...(turn.attachments ?? []).map(({ url, mediaType, filename }) => ({ type: "file" as const, url, mediaType, filename })),
    ],
  };
}

function sliceEqual(a: ProtocolThreadSlice, b: ProtocolThreadSlice): boolean {
  return (
    a.status === b.status &&
    a.errorText === b.errorText &&
    a.errorCode === b.errorCode &&
    a.blankTurn === b.blankTurn &&
    a.retryingCutOff === b.retryingCutOff &&
    a.runId === b.runId &&
    a.attached === b.attached &&
    a.hydrationStatus === b.hydrationStatus &&
    a.hydrationError === b.hydrationError &&
    a.usage === b.usage &&
    a.queued === b.queued &&
    a.messages === b.messages &&
    a.delegations === b.delegations
  );
}

/** `next`, reusing `prev` or its elements wherever their content is unchanged. */
function shareArray<T>(prev: T[], next: T[]): T[] {
  let changed = prev.length !== next.length;
  const shared = next.map((item, i) => {
    if (i < prev.length && plainDataEqual(prev[i], item)) return prev[i]!;
    changed = true;
    return item;
  });
  return changed ? shared : prev;
}

/** Content equality under JSON semantics, without serializing either side. */
function plainDataEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => plainDataEqual(item, b[i]));
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return JSON.stringify(a) === JSON.stringify(b);
  const aKeys = Object.keys(a).filter((key) => a[key] !== undefined);
  const bKeys = Object.keys(b).filter((key) => b[key] !== undefined);
  return aKeys.length === bKeys.length && aKeys.every((key) => Object.hasOwn(b, key) && plainDataEqual(a[key], b[key]));
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function surfacedMessage(error: unknown): string | undefined {
  if (error === undefined) return undefined;
  return errorMessage(error) ?? String(error);
}

export const protocolStreamStore = new ProtocolStreamStore();
