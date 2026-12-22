import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { CUT_OFF_TOOL_CALLS_CHANNEL, BLANK_TURN_CHANNEL } from "@pizza-bot/core";

interface Interrupt {
  id: string;
  value: unknown;
}
interface FakeOrchestrator {
  threadId?: string;
  isLoading: boolean;
  rootMessages: unknown[];
  rootValues: Record<string, unknown>;
  subagents: Map<string, unknown>;
  submits: Array<{ input: unknown; opts: unknown }>;
  submit: (input: unknown, opts: Record<string, unknown>) => Promise<void>;
  submitThreadIds: Array<string | undefined>;
  submitStreamSubgraphs: unknown[];
  submitError?: Error;
  completeDuringStop: boolean;
  respondPromise?: Promise<void>;
  responds: Array<{ value: unknown; interruptId?: string }>;
  interrupt?: Interrupt;
  rootError?: unknown;
  hydrateCalls: number;
  hydrateErrors: unknown[];
  hydratePromise?: Promise<void>;
  namespaces: Map<string, string[]>;
  resolveNamespacePromise?: Promise<void>;
  resolveNamespaceCalls: string[];
  stopCalls: number;
  releaseCalls: number;
  reconstructCalls: number;
  trackedModes: string[];
  client: FakeClient;
  fireCompleted: () => void;
  startRun: (runId: string) => void;
  loseRun: () => void;
  historyData: { data?: unknown; error?: unknown };
  hydrateData?: unknown;
  task: (data: unknown, namespace?: string[]) => void;
  notify: () => void;
}
interface FakeClient {
  watch: AbortSignal;
  historyReads: Array<{ threadId: string; checkpointNs: string }>;
}
let last: FakeOrchestrator;
let cancelCalls: Array<{ threadId: string; runId: string; wait: boolean | undefined }> = [];
let cancelError: Error | undefined;
let cancelPromise: Promise<void> | undefined;
let runningRuns: string[] = [];
let checkpointMessages = new Map<string, unknown[]>();
let nextHydrateErrors: unknown[] = [];
let nextHydratePromise: Promise<void> | undefined;
let controllers: FakeOrchestrator[] = [];

vi.mock("@langchain/langgraph-sdk", () => ({
  Client: class {
    watch: AbortSignal;
    historyReads: Array<{ threadId: string; checkpointNs: string }> = [];
    constructor(opts: { callerOptions: { fetch: typeof fetch } }) {
      // Stands in for the thread watcher's long-lived request on the owned transport.
      const pending = opts.callerOptions.fetch("http://localhost/api/watch");
      this.watch = (pending as Promise<Response> & { signal: AbortSignal }).signal;
      pending.catch(() => {});
    }
    threads = {
      getHistory: async (threadId: string, opts: { checkpoint: { checkpoint_ns: string } }) => {
        this.historyReads.push({ threadId, checkpointNs: opts.checkpoint.checkpoint_ns });
        const messages = checkpointMessages.get(opts.checkpoint.checkpoint_ns);
        return messages ? [{ values: { messages } }] : [];
      },
    };
    runs = {
      cancel: async (threadId: string, runId: string, wait?: boolean) => {
        cancelCalls.push({ threadId, runId, wait });
        await cancelPromise;
        if (cancelError) throw cancelError;
      },
      list: async () => runningRuns.map((run_id) => ({ run_id })),
    };
  },
}));

vi.mock("@langchain/langgraph-sdk/ui", () => {
  interface Options {
    onCreated?: (meta: { run_id: string; thread_id: string }) => void;
    onRunEnd?: (end: { runId?: string; reason: string }) => void;
    onError?: (error: unknown, run?: { run_id: string }) => void;
    onTaskEvent?: (data: unknown, meta: { namespace?: string[] }) => void;
  }
  class StreamOrchestrator {
    private subs = new Set<() => void>();
    private version = 0;
    private runId?: string;
    threadId?: string;
    isLoading = false;
    rootMessages: unknown[] = [];
    rootValues: Record<string, unknown> = {};
    subagents = new Map<string, unknown>();
    submits: Array<{ input: unknown; opts: unknown }> = [];
    submitThreadIds: Array<string | undefined> = [];
    submitStreamSubgraphs: unknown[] = [];
    responds: Array<{ value: unknown; interruptId?: string }> = [];
    namespaces = new Map<string, string[]>();
    resolveNamespacePromise?: Promise<void>;
    resolveNamespaceCalls: string[] = [];
    stopCalls = 0;
    releaseCalls = 0;
    hydrateCalls = 0;
    hydrateErrors = nextHydrateErrors;
    hydratePromise = nextHydratePromise;
    historyData: { data?: unknown; error?: unknown } = {};
    hydrateData?: unknown;
    completeDuringStop = false;
    respondPromise?: Promise<void>;
    submitError?: Error;
    interrupt?: Interrupt;
    rootError?: unknown;
    trackedModes: string[] = [];
    client: FakeClient;
    constructor(
      private options: Options,
      accessors: { getClient: () => FakeClient },
    ) {
      this.client = accessors.getClient();
      last = this as unknown as FakeOrchestrator;
      controllers.push(last);
    }
    get messages() {
      return this.rootMessages;
    }
    get values() {
      return this.rootValues;
    }
    get streamError() {
      return this.rootError;
    }
    get interrupts() {
      return this.interrupt ? [this.interrupt] : [];
    }
    getSubagent(id: string) {
      return this.subagents.get(id);
    }
    getSnapshot() {
      return this.version;
    }
    subscribe(cb: () => void) {
      this.subs.add(cb);
      return () => this.subs.delete(cb);
    }
    trackStreamMode(mode: string) {
      this.trackedModes.push(mode);
    }
    activate() {
      return () => {
        this.releaseCalls++;
      };
    }
    hydrationPromise: Promise<void> = Promise.resolve();
    hydrate(threadId: string) {
      return (this.hydrationPromise = this.load(threadId));
    }
    private async load(threadId: string) {
      this.threadId = threadId;
      this.hydrateCalls++;
      await this.hydratePromise;
      this.historyData = { data: this.hydrateData, error: this.hydrateErrors.shift() };
    }
    async submit(
      input: unknown,
      opts: {
        threadId?: string;
        streamSubgraphs?: unknown;
        onError?: (error: unknown, run?: { run_id: string }) => void;
        [key: string]: unknown;
      },
    ) {
      const { threadId, streamSubgraphs, onError, ...rest } = opts;
      if (threadId !== undefined) this.threadId = threadId;
      this.submits.push({ input, opts: rest });
      this.submitThreadIds.push(threadId);
      this.submitStreamSubgraphs.push(streamSubgraphs);
      if (this.submitError) {
        onError?.(this.submitError, undefined);
        return;
      }
      this.runId = `r${this.submits.length}`;
      this.options.onCreated?.({ run_id: this.runId, thread_id: this.threadId ?? "" });
    }
    async stop(_options?: { cancel?: boolean }) {
      this.stopCalls++;
      if (this.completeDuringStop) this.fireCompleted();
      this.isLoading = false;
    }
    async respond(value: unknown, opts?: { interruptId?: string }) {
      this.responds.push({ value, interruptId: opts?.interruptId });
      await this.respondPromise;
    }
    reconstructCalls = 0;
    reconstructSubagentsIfNeeded() {
      this.reconstructCalls++;
      return null;
    }
    async resolveSubagentNamespace(delegationId: string) {
      this.resolveNamespaceCalls.push(delegationId);
      await this.resolveNamespacePromise;
      return this.namespaces.get(delegationId);
    }
    fireCompleted() {
      this.options.onRunEnd?.({ runId: this.runId, reason: "success" });
    }
    startRun(runId: string) {
      this.runId = runId;
      this.options.onCreated?.({ run_id: runId, thread_id: this.threadId ?? "" });
    }
    loseRun() {
      this.rootError = Object.assign(new Error('HTTP 404: {"error":"not_found"}'), { status: 404 });
      this.isLoading = false;
      this.options.onError?.(this.rootError, { run_id: this.runId! });
      this.options.onRunEnd?.({ runId: this.runId, reason: "error" });
    }
    task(data: unknown, namespace: string[] = []) {
      this.options.onTaskEvent?.(data, { namespace });
    }
    notify() {
      this.version++;
      this.subs.forEach((cb) => cb());
    }
  }
  return { StreamOrchestrator };
});

const { ProtocolStreamStore } = await import("./protocol-stream-store.js");
const { CUT_OFF_RUN_MESSAGE, UNSAVED_MESSAGE } = await import("./lost-run.js");

const TID = "t1";

const human = (id: string, content: string) => ({ type: "human", id, content });
const reply = (id: string) => ({ type: "ai", id, content: "done" });

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("ProtocolStreamStore steering-enqueue", () => {
  let store: InstanceType<typeof ProtocolStreamStore>;
  beforeEach(() => {
    cancelCalls = [];
    cancelError = undefined;
    cancelPromise = undefined;
    runningRuns = [];
    checkpointMessages = new Map();
    nextHydrateErrors = [];
    nextHydratePromise = undefined;
    controllers = [];
    vi.stubGlobal("fetch", vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal ?? new AbortController().signal;
      const pending = new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
      });
      return Object.assign(pending, { signal });
    }));
    store = new ProtocolStreamStore();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const aborted = () => controllers.map((c) => c.client.watch.aborted);

  it("binds a fresh thread on its first submit, streaming subgraphs and message tokens", async () => {
    store.subscribe(TID, vi.fn());
    await store.attach(TID, false);
    expect(last.hydrateCalls).toBe(0);
    expect(last.trackedModes).toEqual(["messages-tuple"]);

    await store.send(TID, "hello");
    last.fireCompleted();
    await store.send(TID, "again");

    expect(last.submitThreadIds).toEqual([TID, undefined]);
    expect(last.submitStreamSubgraphs).toEqual([true, true]);
  });

  it("submits immediately when the thread is idle", async () => {
    await store.send(TID, "hello");
    await flush();
    expect(last.submits).toHaveLength(1);
    expect(last.submits[0]!.input).toEqual({ messages: [{ role: "user", content: "hello" }] });
    expect(store.getSlice(TID).queued).toEqual([]);
  });

  it("QUEUES (does not submit) when a run is streaming", async () => {
    await store.send(TID, "first");
    await flush();
    last.isLoading = true;
    last.notify();

    await store.send(TID, "steer me");
    await flush();
    expect(last.submits).toHaveLength(1);
    expect(store.getSlice(TID).queued).toEqual(["steer me"]);
  });

  it("drains queued entries as separate turns with their own config and attachments", async () => {
    const attachment = {
      id: "a1",
      url: "attachment://a1",
      mediaType: "text/plain",
      filename: "one.txt",
      sizeBytes: 3,
    };
    await store.send(TID, "first");
    await flush();
    last.isLoading = true;
    last.notify();
    await store.send(TID, "steer one", "model-1", [attachment]);
    await store.send(TID, "steer two", "model-2");
    await flush();
    expect(store.getSlice(TID).queued).toEqual(["steer one", "steer two"]);

    last.isLoading = false;
    last.fireCompleted();
    await flush();

    expect(last.submits).toHaveLength(2);
    last.fireCompleted();
    await flush();

    expect(last.submits).toHaveLength(3);
    expect(last.submits[1]!.input).toEqual({
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "steer one" },
          {
            type: "file",
            url: "attachment://a1",
            mediaType: "text/plain",
            name: "one.txt",
            sizeBytes: 3,
          },
        ],
      }],
    });
    expect(last.submits[1]!.opts).toEqual({
      config: { configurable: { model: "model-1" } },
    });
    expect(last.submits[2]).toEqual({
      input: { messages: [{ role: "user", content: "steer two" }] },
      opts: { config: { configurable: { model: "model-2" } } },
    });
    expect(store.getSlice(TID).queued).toEqual([]);
  });

  it("restores queued input when the drain submission fails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await store.send(TID, "first");
    last.isLoading = true;
    last.notify();
    await store.send(TID, "do not lose me");
    last.submitError = new Error("offline");

    last.isLoading = false;
    last.fireCompleted();
    await flush();

    expect(store.getSlice(TID).queued).toEqual(["do not lose me"]);
    expect(errorSpy).toHaveBeenCalledOnce();
    errorSpy.mockRestore();
  });

  it("cancelQueued removes a queued steer before it drains", async () => {
    await store.send(TID, "first");
    await flush();
    last.isLoading = true;
    last.notify();
    await store.send(TID, "keep");
    await store.send(TID, "drop");
    expect(store.getSlice(TID).queued).toEqual(["keep", "drop"]);

    store.cancelQueued(TID, 1);
    expect(store.getSlice(TID).queued).toEqual(["keep"]);

    last.isLoading = false;
    last.fireCompleted();
    await flush();
    expect(last.submits[1]!.input).toEqual({ messages: [{ role: "user", content: "keep" }] });
  });

  it("steerNow stops the run then submits the steer", async () => {
    await store.send(TID, "first");
    await flush();
    last.isLoading = true;
    last.notify();

    await store.steerNow(TID, "now!");
    await flush();
    expect(last.stopCalls).toBe(1);
    const lastSubmit = last.submits[last.submits.length - 1]!;
    expect(lastSubmit.input).toEqual({ messages: [{ role: "user", content: "now!" }] });
    expect(store.getSlice(TID).queued).toEqual([]);
  });

  it("does not double-drain when completion races a successful steer stop", async () => {
    await store.send(TID, "first");
    last.isLoading = true;
    last.notify();
    last.completeDuringStop = true;

    await store.steerNow(TID, "now!");
    await flush();

    expect(last.stopCalls).toBe(1);
    expect(cancelCalls).toEqual([
      { threadId: TID, runId: "r1", wait: true },
    ]);
    expect(last.submits).toHaveLength(2);
    expect(last.submits[1]!.input).toEqual({
      messages: [{ role: "user", content: "now!" }],
    });
  });

  it("leaves a steer queued when strict cancellation does not settle", async () => {
    const cancellationError = new Error("cancel deadline exceeded");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await store.send(TID, "first");
    last.isLoading = true;
    last.notify();
    cancelError = cancellationError;

    await expect(store.steerNow(TID, "later")).rejects.toBe(cancellationError);

    expect(last.submits).toHaveLength(1);
    expect(store.getSlice(TID).queued).toEqual(["later"]);

    cancelError = undefined;
    last.isLoading = false;
    last.fireCompleted();
    await flush();

    expect(last.submits).toHaveLength(2);
    expect(store.getSlice(TID).queued).toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("waits for server cancellation before clearing explicit-stop loading", async () => {
    await store.send(TID, "first");
    last.isLoading = true;
    last.notify();

    await expect(store.stop(TID)).resolves.toBeUndefined();

    expect(last.stopCalls).toBe(1);
    expect(store.getSlice(TID).status).toBe("idle");
    expect(cancelCalls).toEqual([
      { threadId: TID, runId: "r1", wait: true },
    ]);
  });

  it("keeps streaming when explicit server cancellation misses its deadline", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await store.send(TID, "first");
    last.isLoading = true;
    last.notify();
    cancelError = new Error("cancel deadline exceeded");

    await store.stop(TID);

    expect(last.stopCalls).toBe(0);
    expect(store.getSlice(TID).status).toBe("streaming");
    expect(errorSpy).toHaveBeenCalledOnce();
    errorSpy.mockRestore();
  });

  it("cancels a rejoined run found by listing when no run ID is known", async () => {
    store.subscribe(TID, vi.fn());
    await store.attach(TID, true);
    last.isLoading = true;
    last.notify();
    runningRuns = ["joined-1"];

    await store.stop(TID);

    expect(cancelCalls).toEqual([{ threadId: TID, runId: "joined-1", wait: true }]);
    expect(last.stopCalls).toBe(1);
    expect(store.getSlice(TID).status).toBe("idle");
  });

  it("steers a rejoined run whose id this page did not create", async () => {
    store.subscribe(TID, vi.fn());
    await store.attach(TID, true);
    last.isLoading = true;
    last.notify();
    runningRuns = ["joined-1"];

    await store.steerNow(TID, "now!");
    await flush();

    expect(cancelCalls).toEqual([{ threadId: TID, runId: "joined-1", wait: true }]);
    expect(last.submits.map((s) => s.input)).toEqual([{ messages: [{ role: "user", content: "now!" }] }]);
    expect(store.getSlice(TID).queued).toEqual([]);
  });

  it("starts a queued follow-up only after a stop whose run ended before its cancel answered", async () => {
    await store.send(TID, "A");
    last.isLoading = true;
    last.notify();
    await store.send(TID, "B");
    let answerCancel!: () => void;
    cancelPromise = new Promise<void>((resolve) => (answerCancel = resolve));

    const stopping = store.stop(TID);
    await flush();
    // A's terminal SSE event arrives before the cancel response.
    last.isLoading = false;
    last.fireCompleted();
    await flush();
    expect(last.submits).toHaveLength(1);

    const stopCallsAtSubmit: number[] = [];
    const submit = last.submit.bind(last);
    last.submit = async (input, opts) => {
      stopCallsAtSubmit.push(last.stopCalls);
      return submit(input, opts);
    };
    answerCancel();
    await stopping;
    await flush();

    expect(last.submits.map((s) => s.input)).toEqual([
      { messages: [{ role: "user", content: "A" }] },
      { messages: [{ role: "user", content: "B" }] },
    ]);
    // B's stream opened after the local stop, so the stop cannot have dropped it.
    expect(stopCallsAtSubmit).toEqual([1]);
    expect(store.getSlice(TID).queued).toEqual([]);
  });

  for (const [label, act] of [
    ["sent", (st: InstanceType<typeof ProtocolStreamStore>) => st.send(TID, "B")],
    ["retried", (st: InstanceType<typeof ProtocolStreamStore>) => st.retry(TID)],
  ] as const) {
    it(`holds a turn ${label} after a stopped run ended but before its cancel answered`, async () => {
      await store.send(TID, "A");
      last.isLoading = true;
      last.notify();
      let answerCancel!: () => void;
      cancelPromise = new Promise<void>((resolve) => (answerCancel = resolve));

      const stopping = store.stop(TID);
      await flush();
      last.isLoading = false;
      last.fireCompleted();
      await flush();
      // The queue is empty, so nothing but the cancellation window holds this turn.
      await act(store);
      await flush();
      expect(last.submits).toHaveLength(1);

      const stopCallsAtSubmit: number[] = [];
      const submit = last.submit.bind(last);
      last.submit = async (input, opts) => {
        stopCallsAtSubmit.push(last.stopCalls);
        return submit(input, opts);
      };
      answerCancel();
      await stopping;
      await flush();

      expect(last.submits).toHaveLength(2);
      expect(stopCallsAtSubmit).toEqual([1]);
      expect(store.getSlice(TID).queued).toEqual([]);
    });
  }

  it("shares one cancellation between overlapping stops, so neither drops the next run", async () => {
    await store.send(TID, "A");
    last.isLoading = true;
    last.notify();
    let answerCancel!: () => void;
    cancelPromise = new Promise<void>((resolve) => (answerCancel = resolve));

    const first = store.stop(TID);
    const second = store.stop(TID);
    await flush();
    last.isLoading = false;
    last.fireCompleted();
    await flush();
    await store.send(TID, "B");
    answerCancel();
    await Promise.all([first, second]);
    await flush();

    expect(cancelCalls).toEqual([{ threadId: TID, runId: "r1", wait: true }]);
    expect(last.submits).toHaveLength(2);
    // One local stop, before B was submitted; a second would have dropped B's stream.
    expect(last.stopCalls).toBe(1);
    expect(store.getSlice(TID).queued).toEqual([]);
  });

  it("steers through a stop already cancelling the run", async () => {
    await store.send(TID, "A");
    last.isLoading = true;
    last.notify();
    let answerCancel!: () => void;
    cancelPromise = new Promise<void>((resolve) => (answerCancel = resolve));

    const stopping = store.stop(TID);
    const steering = store.steerNow(TID, "now!");
    await flush();
    answerCancel();
    await Promise.all([stopping, steering]);
    await flush();

    expect(cancelCalls).toHaveLength(1);
    expect(last.stopCalls).toBe(1);
    expect(last.submits.map((s) => s.input)).toEqual([
      { messages: [{ role: "user", content: "A" }] },
      { messages: [{ role: "user", content: "now!" }] },
    ]);
  });

  it("queues ordinary input while interrupted and drains after HITL resolves", async () => {
    await store.send(TID, "first");
    last.interrupt = { id: "int-1", value: { action_requests: [] } };
    last.notify();
    expect(store.getSlice(TID).status).toBe("interrupted");

    await store.send(TID, "after approval", "model-2");
    await store.steerNow(TID, "also after approval");

    expect(last.submits).toHaveLength(1);
    expect(last.stopCalls).toBe(0);
    expect(store.getSlice(TID).queued).toEqual([
      "after approval",
      "also after approval",
    ]);

    last.interrupt = undefined;
    last.fireCompleted();
    await flush();

    expect(last.submits).toHaveLength(2);
    last.fireCompleted();
    await flush();

    expect(last.submits).toHaveLength(3);
    expect(last.submits[1]!.opts).toEqual({
      config: { configurable: { model: "model-2" } },
    });
    expect(store.getSlice(TID).queued).toEqual([]);
  });

  it("exposes hydration errors and retries a later attach", async () => {
    const offline = new Error("offline");
    nextHydrateErrors = [offline];
    store.subscribe(TID, vi.fn());
    const attach = store.attach(TID, true);

    await expect(attach).rejects.toBe(offline);
    expect(last.hydrateCalls).toBe(1);
    expect(store.getSlice(TID)).toMatchObject({
      attached: false,
      hydrationStatus: "error",
      hydrationError: "offline",
      status: "error",
      errorText: "offline",
      errorCode: "GENERAL",
    });

    await store.attach(TID, true);

    expect(last.hydrateCalls).toBe(2);
    expect(store.getSlice(TID)).toMatchObject({
      attached: true,
      hydrationStatus: "ready",
      hydrationError: undefined,
      status: "idle",
    });
  });

  it("surfaces a failed run's error text and classified code", async () => {
    await store.attach(TID, false);
    await store.send(TID, "what can you do?");
    await flush();

    // The SDK writes the terminal failure to root.error, then notifies.
    last.rootError = new Error("Could not load credentials from any providers");
    last.isLoading = false;
    last.notify();

    expect(store.getSlice(TID)).toMatchObject({
      status: "error",
      errorText: "Could not load credentials from any providers",
      errorCode: "AUTH_EXPIRED",
    });
  });

  it("reports a run the server lost as cut off when its checkpoint has work left", async () => {
    await store.attach(TID, false);
    await store.send(TID, "hi");
    last.rootMessages = [human("m1", "hi")];
    last.hydrateData = [{ next: ["model_request"] }];
    last.loseRun();
    await flush();

    expect(last.hydrateCalls).toBe(1);
    expect(store.getSlice(TID)).toMatchObject({ status: "error", errorText: CUT_OFF_RUN_MESSAGE });
  });

  it("shows no error for a lost run whose reply was saved", async () => {
    await store.attach(TID, false);
    await store.send(TID, "hi");
    last.rootMessages = [human("m1", "hi"), reply("m2")];
    last.hydrateData = [{ next: [] }];
    last.loseRun();
    await flush();

    expect(last.hydrateCalls).toBe(1);
    expect(store.getSlice(TID)).toMatchObject({ status: "idle", errorText: undefined });
  });

  it("holds input for a lost run until its thread is read, then behind the approval it finds", async () => {
    let read!: () => void;
    await store.attach(TID, false);
    await store.send(TID, "first");
    last.isLoading = true;
    last.notify();
    await store.send(TID, "queued");
    last.hydratePromise = new Promise<void>((resolve) => (read = resolve));
    last.rootMessages = [human("m1", "first"), reply("m2")];
    last.hydrateData = [{ next: ["tools"] }];
    last.loseRun();
    await store.send(TID, "sent while reading");
    await store.retry(TID);
    await flush();
    expect(last.submits).toHaveLength(1);

    last.interrupt = { id: "int-1", value: { actionRequests: [{ name: "send", args: {} }] } };
    read();
    await flush();
    expect(last.submits).toHaveLength(1);
    expect(store.getSlice(TID)).toMatchObject({ status: "interrupted", queued: ["queued", "sent while reading", "Retry"] });
  });

  it("sends input queued behind a lost run once its thread is read", async () => {
    await store.attach(TID, false);
    await store.send(TID, "first");
    last.isLoading = true;
    last.notify();
    await store.send(TID, "queued");
    last.rootMessages = [human("m1", "first"), reply("m2")];
    last.hydrateData = [{ next: [] }];
    last.loseRun();
    await flush();

    expect(last.reconstructCalls).toBe(1);
    expect(last.submits.map((submit) => submit.input)).toEqual([
      { messages: [{ role: "user", content: "first" }] },
      { messages: [{ role: "user", content: "queued" }] },
    ]);
  });

  it("shows a lost run's saved approval instead of an error", async () => {
    await store.attach(TID, false);
    await store.send(TID, "hi");
    last.hydrateData = [{ next: ["tools"] }];
    last.interrupt = { id: "int-1", value: { actionRequests: [{ name: "send", args: {} }] } };
    last.loseRun();
    await flush();

    expect(store.getSlice(TID)).toMatchObject({ status: "interrupted", errorText: undefined });
  });

  describe("a message whose run was lost before saving it", () => {
    const attachment = { id: "a1", url: "attachment://a1", mediaType: "text/plain", filename: "one.txt", sizeBytes: 3 };
    const contents = () => last.submits.map((s) => (s.input as { messages: Array<{ content: unknown }> }).messages.map((m) => m.content));

    /** An earlier turn has the same text, so only the ids tell the lost one apart. */
    async function loseMessage() {
      await store.attach(TID, false);
      last.rootMessages = [human("m1", "continue"), reply("m2")];
      last.notify();
      await store.send(TID, "continue", "model-1", [attachment]);
      last.hydrateData = [{ next: [] }];
      last.loseRun();
      await flush();
    }

    it("stays in the feed with an error, and Retry sends it again", async () => {
      store.subscribe(TID, vi.fn());
      await loseMessage();
      const slice = store.getSlice(TID);
      expect(slice).toMatchObject({ status: "error", errorText: UNSAVED_MESSAGE, queued: [] });
      expect(slice.messages.at(-1)).toMatchObject({
        role: "user",
        parts: [{ type: "text", text: "continue" }, { type: "file", url: "attachment://a1", filename: "one.txt" }],
      });
      expect(last.submits).toHaveLength(1);

      await store.retry(TID, "model-2");
      await flush();
      expect(last.submits).toHaveLength(2);
      expect(last.submits[1]!.input).toEqual(last.submits[0]!.input);
      expect(last.submits[1]!.opts).toEqual({ config: { configurable: { model: "model-2" } } });
    });

    it("goes ahead of the next message sent", async () => {
      store.subscribe(TID, vi.fn());
      await loseMessage();
      await store.send(TID, "next");
      await flush();
      expect(contents()).toHaveLength(2);
      last.fireCompleted();
      await flush();
      expect(contents()[1]).toEqual(contents()[0]);
      expect(contents()[2]).toEqual(["next"]);
    });

    it("goes ahead of input queued before the run was lost", async () => {
      await store.attach(TID, false);
      await store.send(TID, "first");
      last.isLoading = true;
      last.notify();
      await store.send(TID, "queued");
      last.hydrateData = [{ next: [] }];
      last.loseRun();
      await flush();
      last.fireCompleted();
      await flush();
      expect(contents()).toEqual([["first"], ["first"], ["queued"]]);
    });

    it("survives closing and reopening the thread", async () => {
      const close = store.subscribe(TID, vi.fn());
      await loseMessage();
      const before = last;
      close();
      expect(before.releaseCalls).toBe(1);

      store.subscribe(TID, vi.fn());
      await store.attach(TID, true);
      expect(last).not.toBe(before);
      expect(store.getSlice(TID)).toMatchObject({ status: "error", errorText: UNSAVED_MESSAGE });
      expect(last.submits).toHaveLength(0);
      await store.retry(TID);
      await flush();
      expect(last.submits).toHaveLength(1);
    });

    it("queues behind an approval the thread is waiting on", async () => {
      await store.attach(TID, false);
      await store.send(TID, "hi");
      last.interrupt = { id: "int-1", value: { actionRequests: [{ name: "send", args: {} }] } };
      last.hydrateData = [{ next: ["tools"] }];
      last.loseRun();
      await flush();
      expect(store.getSlice(TID)).toMatchObject({ status: "interrupted", queued: ["hi"] });
    });

    it("stays with Retry when sending it again fails", async () => {
      store.subscribe(TID, vi.fn());
      await loseMessage();
      last.submitError = new Error("Failed to fetch");
      last.rootError = last.submitError;
      await store.retry(TID);
      await flush();
      expect(store.getSlice(TID)).toMatchObject({ status: "error", errorText: "Failed to fetch", queued: [] });
      expect(store.getSlice(TID).messages.at(-1)).toMatchObject({ role: "user" });

      last.submitError = undefined;
      last.rootError = undefined;
      await store.retry(TID);
      await flush();
      expect(contents()).toHaveLength(3);
      expect(contents()[2]).toEqual(contents()[0]);
    });

    it("sends itself after an approval the thread turns out to be waiting on", async () => {
      store.subscribe(TID, vi.fn());
      await loseMessage();
      last.interrupt = { id: "int-1", value: { actionRequests: [{ name: "send", args: {} }] } };
      last.notify();
      expect(store.getSlice(TID)).toMatchObject({ status: "interrupted", queued: ["continue"] });
      last.interrupt = undefined;
      last.fireCompleted();
      await flush();
      expect(last.submits).toHaveLength(2);
    });

    it("doesn't hide that a reopened thread failed to load", async () => {
      const close = store.subscribe(TID, vi.fn());
      await loseMessage();
      close();
      nextHydrateErrors = [new Error("offline")];
      store.subscribe(TID, vi.fn());
      await expect(store.attach(TID, true)).rejects.toThrow("offline");
      expect(store.getSlice(TID)).toMatchObject({ status: "error", errorText: "offline", queued: ["continue"] });
    });

    it("isn't assumed when the thread can't be read", async () => {
      await store.attach(TID, false);
      await store.send(TID, "hi");
      last.hydrateErrors = [new Error("offline")];
      last.loseRun();
      await flush();
      expect(store.getSlice(TID)).toMatchObject({ status: "error", errorText: CUT_OFF_RUN_MESSAGE, messages: [] });
    });
  });

  // The server adds no second copy of an unanswered message, so the only one has an id already seen.
  it.each([
    ["a reply", [reply("m2")], [], undefined, { status: "idle", queued: [] }],
    ["unfinished work", [reply("m2")], ["tools"], undefined, { status: "error", errorText: CUT_OFF_RUN_MESSAGE, queued: [] }],
    ["an approval", [reply("m2")], ["tools"], { id: "int-1", value: { actionRequests: [{ name: "send", args: {} }] } }, { status: "interrupted", queued: [] }],
    ["nothing", [], [], undefined, { status: "error", errorText: CUT_OFF_RUN_MESSAGE, queued: [] }],
  ])("doesn't repeat an unanswered message sent again when its lost run saved %s", async (_label, saved, next, interrupt, expected) => {
    store.subscribe(TID, vi.fn());
    await store.attach(TID, false);
    last.rootMessages = [human("m1", "go")];
    last.notify();
    await store.send(TID, "go");
    last.rootMessages = [human("m1", "go"), ...saved];
    last.hydrateData = [{ next }];
    if (interrupt) last.interrupt = interrupt;
    last.loseRun();
    await flush();
    expect(store.getSlice(TID)).toMatchObject(expected);
    expect(store.getSlice(TID).messages.filter((m) => m.role === "user")).toHaveLength(1);
    expect(last.submits).toHaveLength(1);
  });

  describe("after a blank reply, which the feed leaves out", () => {
    const blank = { type: "ai", id: "m2", content: "" };

    it("shows the blank-turn notice for a lost run that ended in it", async () => {
      store.subscribe(TID, vi.fn());
      await store.attach(TID, false);
      await store.send(TID, "go");
      last.rootMessages = [human("m1", "go"), blank];
      last.rootValues = { [BLANK_TURN_CHANNEL]: "content_filter" };
      last.hydrateData = [{ next: [] }];
      last.loseRun();
      await flush();
      expect(store.getSlice(TID)).toMatchObject({ status: "idle", errorText: undefined, blankTurn: "content_filter" });
    });

    it("keeps the same message sent again when its run is lost before saving it", async () => {
      store.subscribe(TID, vi.fn());
      await store.attach(TID, false);
      last.rootMessages = [human("m1", "go"), blank];
      last.notify();
      await store.send(TID, "go");
      last.hydrateData = [{ next: [] }];
      last.loseRun();
      await flush();
      expect(store.getSlice(TID)).toMatchObject({ status: "error", errorText: UNSAVED_MESSAGE });
    });
  });

  it("recovers a lost run's message once when its end is reported again during the read", async () => {
    let read!: () => void;
    store.subscribe(TID, vi.fn());
    await store.attach(TID, false);
    await store.send(TID, "go");
    last.hydratePromise = new Promise<void>((resolve) => (read = resolve));
    last.hydrateData = [{ next: [] }];
    last.loseRun();
    last.fireCompleted();
    read();
    await flush();
    expect(last.hydrateCalls).toBe(1);
    expect(store.getSlice(TID)).toMatchObject({ status: "error", errorText: UNSAVED_MESSAGE, queued: [] });
    expect(last.submits).toHaveLength(1);
  });

  it("doesn't take a lost approval run for the message sent before it", async () => {
    store.subscribe(TID, vi.fn());
    await store.attach(TID, false);
    await store.send(TID, "go");
    last.fireCompleted();
    last.rootMessages = [reply("m2")];
    last.hydrateData = [{ next: [] }];
    last.startRun("r-resume");
    last.loseRun();
    await flush();
    expect(store.getSlice(TID)).toMatchObject({ status: "idle", queued: [] });
  });

  it.each([
    ["direct", false, []],
    ["queued", true, ["X"]],
  ])("doesn't take a lost approval run for a %s message that failed to send", async (_label, behindRun, queued) => {
    store.subscribe(TID, vi.fn());
    await store.attach(TID, false);
    if (behindRun) {
      await store.send(TID, "first");
      last.isLoading = true;
      last.notify();
    }
    last.submitError = new Error("Failed to fetch");
    const sending = store.send(TID, "X");
    if (behindRun) {
      last.isLoading = false;
      last.fireCompleted();
      await sending;
    } else {
      await expect(sending).rejects.toThrow("Failed to fetch");
    }
    await flush();

    last.submitError = undefined;
    last.interrupt = { id: "int-1", value: { actionRequests: [{ name: "send", args: {} }] } };
    last.notify();
    await store.decide(TID, "int-1", "approve");
    last.startRun("r-resume");
    // Still waiting on a second approval, so what is queued stays visible.
    last.rootMessages = [reply("m2")];
    last.hydrateData = [{ next: ["tools"] }];
    last.loseRun();
    await flush();
    expect(store.getSlice(TID)).toMatchObject({ status: "interrupted", queued });
  });

  it("offers Retry again when a retry is lost before its first checkpoint", async () => {
    await store.attach(TID, false);
    last.rootMessages = [human("m1", "hi")];
    await store.retry(TID);
    last.hydrateData = [{ next: [] }];
    last.loseRun();
    await flush();
    expect(store.getSlice(TID)).toMatchObject({ status: "error", errorText: CUT_OFF_RUN_MESSAGE });
    expect(store.getSlice(TID).messages).toHaveLength(1);
  });

  it("retries a failed turn from its checkpoint without resending the message", async () => {
    await store.attach(TID, false);
    await store.send(TID, "what can you do?");
    await flush();
    last.rootError = new Error("Publisher model was not found");
    last.isLoading = false;
    last.fireCompleted();
    last.notify();

    await store.retry(TID, "google:gemini-4-hydrogen");

    expect(last.submits.at(-1)).toEqual({
      input: { messages: [] },
      opts: { config: { configurable: { model: "google:gemini-4-hydrogen" } } },
    });
  });

  it("queues a retry while the browser is at its parallel-run limit", async () => {
    store = new ProtocolStreamStore(12, 1);
    await store.send("failed", "what can you do?");
    await flush();
    const failed = last;
    failed.rootError = new Error("Publisher model was not found");
    failed.isLoading = false;
    failed.fireCompleted();
    failed.notify();
    await store.send("busy", "long task");
    await flush();
    const busy = last;
    const retries = () =>
      controllers.flatMap((c) => c.submits).filter((s) => JSON.stringify(s.input) === '{"messages":[]}');

    await store.retry("failed", "google:gemini-4-hydrogen");
    await store.retry("failed", "google:gemini-4-hydrogen");

    expect(retries()).toHaveLength(0);
    expect(store.getSlice("failed").queued).toEqual(["Retry"]);

    busy.fireCompleted();
    await flush();

    expect(retries()).toEqual([
      {
        input: { messages: [] },
        opts: { config: { configurable: { model: "google:gemini-4-hydrogen" } } },
      },
    ]);
    expect(store.getSlice("failed").queued).toEqual([]);
  });

  it("does not retry while a run is streaming", async () => {
    await store.send(TID, "first");
    await flush();
    last.isLoading = true;
    last.notify();

    await store.retry(TID);

    expect(last.submits).toHaveLength(1);
  });

  it("surfaces the blank-turn reason from values, without marking the run an error", async () => {
    await store.attach(TID, false);
    await store.send(TID, "summarize the thread");
    await flush();

    last.rootValues = { [BLANK_TURN_CHANNEL]: "content_filter" };
    last.isLoading = false;
    last.notify();

    expect(store.getSlice(TID)).toMatchObject({
      status: "idle",
      errorText: undefined,
      blankTurn: "content_filter",
    });
  });

  it("clears the blank-turn reason once a later turn publishes null", async () => {
    await store.attach(TID, false);
    await store.send(TID, "summarize the thread");
    await flush();
    last.rootValues = { [BLANK_TURN_CHANNEL]: "content_filter" };
    last.isLoading = false;
    last.notify();
    expect(store.getSlice(TID).blankTurn).toBe("content_filter");

    last.rootValues = { [BLANK_TURN_CHANNEL]: null };
    last.notify();

    expect(store.getSlice(TID).blankTurn).toBeNull();
  });

  it("reports a cut-off retry while the run is still streaming", async () => {
    await store.attach(TID, false);
    await store.send(TID, "rewrite the report");
    await flush();

    last.rootValues = { [CUT_OFF_TOOL_CALLS_CHANNEL]: ["edit_file"] };
    last.isLoading = true;
    last.notify();

    expect(store.getSlice(TID)).toMatchObject({ status: "streaming", retryingCutOff: true });
  });

  it("stops reporting a cut-off retry once the run settles, even if the channel is stale", async () => {
    await store.attach(TID, false);
    await store.send(TID, "rewrite the report");
    await flush();

    last.rootValues = { [CUT_OFF_TOOL_CALLS_CHANNEL]: ["edit_file"] };
    last.isLoading = false;
    last.notify();

    expect(store.getSlice(TID).retryingCutOff).toBe(false);
  });

  it("clears a prior run error once the next run resolves", async () => {
    await store.attach(TID, false);
    last.rootError = new Error("Could not load credentials from any providers");
    last.notify();
    expect(store.getSlice(TID).status).toBe("error");

    // A fresh run clears root.error; the slice must drop the stale banner.
    last.rootError = undefined;
    last.notify();
    expect(store.getSlice(TID)).toMatchObject({
      status: "idle",
      errorText: undefined,
      errorCode: undefined,
    });
  });

  const sdkSubagent = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
    id,
    toolCall: { args: { subagent_type: "mail-assistant", description: "send the note" } },
    status,
    result: null,
    error: null,
    namespace: [],
    parentId: null,
    depth: 1,
    messages: [],
    ...extra,
  });
  const taskStart = (taskId: string, callId: string, subagent = "mail-assistant") => ({
    id: taskId,
    name: "tools",
    input: { lg_tool_call: { id: callId, name: "task", args: { subagent_type: subagent, description: "send the note" } } },
    triggers: [],
  });
  const taskResult = (taskId: string, extra: Record<string, unknown> = {}) => ({
    id: taskId,
    name: "tools",
    result: [],
    error: null,
    interrupts: [],
    ...extra,
  });

  it("projects an errored task result as a failed delegation after the subagent settles", async () => {
    await store.attach(TID, false);
    last.rootMessages = [
      {
        id: "assistant-1",
        tool_calls: [{
          id: "task-1",
          name: "task",
          args: { description: "look up accounts", subagent_type: "sfdc-assistant" },
        }],
      },
      {
        tool_call_id: "task-1",
        status: "error",
        content: 'Error running tool "task": search_accounts rejected its arguments',
      },
    ];
    last.subagents = new Map([["task-1", sdkSubagent("task-1", "complete")]]);

    last.notify();

    expect(store.getSlice(TID).delegations["task-1"]).toMatchObject({
      status: "error",
      errorText: 'Error running tool "task": search_accounts rejected its arguments',
      batchId: "assistant-1",
    });
  });

  it("times a delegation from its tasks chunks and keeps its first completion time", async () => {
    await store.attach(TID, false);
    const now = vi.spyOn(Date, "now");
    now.mockReturnValue(1_000);
    last.task(taskStart("pregel-1", "task-1"));
    expect(store.getSlice(TID).delegations["task-1"]).toMatchObject({
      subagent: "mail-assistant",
      status: "running",
      startedAt: 1_000,
    });

    now.mockReturnValue(4_000);
    last.task(taskResult("pregel-1"));
    now.mockReturnValue(600_000);
    last.task(taskResult("pregel-1"));
    now.mockRestore();

    expect(store.getSlice(TID).delegations["task-1"]).toMatchObject({
      status: "completed",
      startedAt: 1_000,
      completedAt: 4_000,
    });
  });

  it("nests a delegation dispatched inside another delegation's namespace", async () => {
    await store.attach(TID, false);
    last.task(taskStart("pregel-1", "task-1", "researcher"));
    last.task(taskStart("pregel-2", "task-2", "mail-assistant"), ["tools:pregel-1"]);

    expect(store.getSlice(TID).delegations["task-2"]).toMatchObject({
      parentId: "task-1",
      depth: 2,
    });
  });

  it("marks a delegation awaiting input when its subagent pauses, until the resumed task finishes", async () => {
    await store.attach(TID, false);
    last.task(taskStart("pregel-1", "task-1"));
    last.task(taskResult("pregel-1", { interrupts: [{ id: "int-1", value: {} }] }));
    expect(store.getSlice(TID).delegations["task-1"]).toMatchObject({ status: "awaiting-input" });

    last.task(taskStart("pregel-1", "task-1"));
    expect(store.getSlice(TID).delegations["task-1"]).toMatchObject({ status: "running" });
    last.task(taskResult("pregel-1"));
    expect(store.getSlice(TID).delegations["task-1"]).toMatchObject({ status: "completed" });
  });

  it("marks an in-flight delegation as awaiting input while an approval is pending", async () => {
    await store.attach(TID, false);
    last.subagents = new Map([["task-1", sdkSubagent("task-1", "running")]]);
    last.notify();

    expect(store.getSlice(TID).delegations["task-1"]).toMatchObject({ status: "running" });

    last.interrupt = { id: "int-1", value: { action_requests: [] } };
    last.notify();

    expect(store.getSlice(TID).delegations["task-1"]).toMatchObject({ status: "awaiting-input" });
    expect(store.getSlice(TID).delegations["task-1"]!.errorText).toBeUndefined();

    // Approval resolves the pause; the delegation resumes as ordinary work.
    last.interrupt = undefined;
    last.notify();

    expect(store.getSlice(TID).delegations["task-1"]).toMatchObject({ status: "running" });
  });

  it("keeps a settled delegation's own outcome while an approval is pending", async () => {
    await store.attach(TID, false);
    last.subagents = new Map([
      ["task-1", sdkSubagent("task-1", "complete", { result: "sent" })],
      ["task-2", sdkSubagent("task-2", "error", { error: "search_accounts rejected its arguments" })],
    ]);
    last.interrupt = { id: "int-1", value: { action_requests: [] } };
    last.notify();

    const { delegations } = store.getSlice(TID);
    expect(delegations["task-1"]).toMatchObject({ status: "completed", output: "sent" });
    expect(delegations["task-2"]).toMatchObject({
      status: "error",
      errorText: "search_accounts rejected its arguments",
    });
  });

  const transcript = [
    {
      id: "assistant-1",
      content: "",
      tool_calls: [{ id: "search-1", name: "search", args: { q: "pizza" } }],
    },
    { id: "tool-1", tool_call_id: "search-1", content: "found it" },
  ];

  it("shows a streaming subagent's live messages", async () => {
    await store.attach(TID, false);
    last.subagents = new Map([["task-1", sdkSubagent("task-1", "running", { messages: transcript })]]);
    last.notify();

    const handle = store.openSubagentTranscript(TID, "task-1")!;
    await flush();

    expect(last.client.historyReads).toEqual([]);
    expect(handle.getMessages()[0]!.parts[0]).toMatchObject({
      type: "tool-search",
      state: "output-available",
      output: "found it",
    });
    handle.release();
  });

  it("reads a hydrated subagent transcript from its checkpoint once its namespace resolves", async () => {
    store.subscribe(TID, vi.fn());
    await store.attach(TID, true);
    let resolveNamespace!: () => void;
    last.resolveNamespacePromise = new Promise<void>((resolve) => {
      resolveNamespace = resolve;
    });
    last.subagents = new Map([["task-1", sdkSubagent("task-1", "complete")]]);
    last.namespaces.set("task-1", ["tools:worker-1"]);
    checkpointMessages.set("tools:worker-1", transcript);

    const handle = store.openSubagentTranscript(TID, "task-1");
    expect(handle).not.toBeNull();
    const notify = vi.fn();
    const unsubscribe = handle!.subscribe(notify);
    expect(handle!.getMessages()).toEqual([]);

    resolveNamespace();
    await flush();

    expect(last.resolveNamespaceCalls).toEqual(["task-1"]);
    expect(last.client.historyReads).toEqual([{ threadId: TID, checkpointNs: "tools:worker-1" }]);
    expect(notify).toHaveBeenCalled();
    expect(handle!.getMessages()[0]!.parts[0]).toMatchObject({
      type: "tool-search",
      toolCallId: "search-1",
      state: "output-available",
      output: "found it",
    });
    expect(handle!.getMessages()).toBe(handle!.getMessages());

    unsubscribe();
    handle!.release();
  });

  it("switches a checkpoint-read transcript to the subagent's live messages once it streams", async () => {
    store.subscribe(TID, vi.fn());
    await store.attach(TID, true);
    last.subagents = new Map([["task-1", sdkSubagent("task-1", "running")]]);
    last.namespaces.set("task-1", ["tools:worker-1"]);
    checkpointMessages.set("tools:worker-1", [{ id: "assistant-0", type: "ai", content: "old checkpoint text" }]);

    const handle = store.openSubagentTranscript(TID, "task-1")!;
    await flush();
    expect(JSON.stringify(handle.getMessages())).toContain("old checkpoint text");

    last.subagents = new Map([
      ["task-1", sdkSubagent("task-1", "running", { messages: [{ id: "assistant-1", type: "ai", content: "resumed live text" }] })],
    ]);
    last.notify();

    expect(JSON.stringify(handle.getMessages())).toContain("resumed live text");
    expect(handle.getMessages()).toBe(handle.getMessages());
    handle.release();
  });

  it("reads a streamed delegation's checkpoint under its tasks namespace", async () => {
    await store.attach(TID, false);
    last.task(taskStart("pregel-1", "task-1"));
    last.task(taskResult("pregel-1"));
    checkpointMessages.set("tools:pregel-1", transcript);

    const handle = store.openSubagentTranscript(TID, "task-1")!;
    await flush();

    expect(last.resolveNamespaceCalls).toEqual([]);
    expect(handle.getMessages()).toHaveLength(1);
    handle.release();
  });

  it("does not read a subagent checkpoint after the handle is released", async () => {
    store.subscribe(TID, vi.fn());
    await store.attach(TID, true);
    let resolveNamespace!: () => void;
    last.resolveNamespacePromise = new Promise<void>((resolve) => {
      resolveNamespace = resolve;
    });
    last.subagents = new Map([["task-1", sdkSubagent("task-1", "complete")]]);
    last.namespaces.set("task-1", ["tools:worker-1"]);

    const handle = store.openSubagentTranscript(TID, "task-1");
    handle!.release();
    resolveNamespace();
    await flush();

    expect(last.client.historyReads).toEqual([]);
  });

  describe("opening a thread whose run was lost with an earlier server", () => {
    const open = async (head: Record<string, unknown>, messages: unknown[], interrupt?: Interrupt) => {
      nextHydratePromise = Promise.resolve();
      store.subscribe(TID, vi.fn());
      const attached = store.attach(TID, true);
      last.rootMessages = messages;
      last.hydrateData = [head];
      last.interrupt = interrupt;
      await attached;
    };

    it.each([
      ["an unanswered message", { next: [], cutOff: true }, [human("m1", "go")]],
      ["unfinished work", { next: ["tools"], cutOff: true }, [human("m1", "go"), reply("m2")]],
    ])("reports %s, until the next run", async (_label, head, messages) => {
      await open(head, messages);
      expect(store.getSlice(TID)).toMatchObject({ status: "error", errorText: CUT_OFF_RUN_MESSAGE });

      await store.retry(TID);
      last.isLoading = true;
      last.notify();
      expect(store.getSlice(TID)).toMatchObject({ status: "streaming", errorText: undefined });
      last.isLoading = false;
      last.notify();
      expect(store.getSlice(TID).errorText).toBeUndefined();
    });

    const reread = (head: Record<string, unknown>, messages: unknown[]) => {
      last.rootMessages = messages;
      last.historyData = { data: [head] };
      last.notify();
    };
    const question = human("m1", "go");
    const cutOffSlice = { status: "error", errorText: CUT_OFF_RUN_MESSAGE };

    it.each([
      ["answered", { next: [], cutOff: false }, [question, reply("m2")]],
      ["stopped", { next: [], cutOff: false }, [question]],
      ["answered just before another crash", { next: [], cutOff: true }, [question, reply("m2")]],
    ])("clears the report once a background read finds the thread %s elsewhere", async (_label, head, messages) => {
      await open({ next: [], cutOff: true }, [question]);
      expect(store.getSlice(TID)).toMatchObject(cutOffSlice);
      reread(head, messages);
      expect(store.getSlice(TID)).toMatchObject({ status: "idle", errorText: undefined });
    });

    it("reports a run lost elsewhere once a background read finds it", async () => {
      await open({ next: [], cutOff: false }, [question, reply("m2")]);
      expect(store.getSlice(TID).status).toBe("idle");
      reread({ next: [], cutOff: true }, [question, reply("m2"), human("m3", "more")]);
      expect(store.getSlice(TID)).toMatchObject(cutOffSlice);
    });

    it("updates a run lost while this page streamed it from later reads", async () => {
      await open({ next: [], cutOff: false }, []);
      await store.send(TID, "go");
      last.isLoading = true;
      last.notify();
      last.rootMessages = [question];
      last.hydrateData = [{ next: ["model"], cutOff: true }];
      last.loseRun();
      await flush();
      expect(store.getSlice(TID)).toMatchObject(cutOffSlice);
      reread({ next: ["model"], cutOff: true }, [question]);
      expect(store.getSlice(TID)).toMatchObject(cutOffSlice);
      reread({ next: [], cutOff: false }, [question, reply("m2")]);
      expect(store.getSlice(TID)).toMatchObject({ status: "idle", errorText: undefined });
    });

    it.each([
      ["a stopped or failed reply", { next: [], cutOff: false }, [human("m1", "go")], undefined, "idle"],
      ["a reply saved in full", { next: [], cutOff: true }, [human("m1", "go"), reply("m2")], undefined, "idle"],
      [
        "a pending approval",
        { next: ["tools"], cutOff: true },
        [human("m1", "go"), reply("m2")],
        { id: "int-1", value: { actionRequests: [{ name: "send", args: {} }] } },
        "interrupted",
      ],
    ])("doesn't report %s", async (_label, head, messages, interrupt, status) => {
      await open(head, messages, interrupt);
      expect(store.getSlice(TID)).toMatchObject({ status, errorText: undefined });
    });
  });

  it("rebuilds a read thread's delegations from its history", async () => {
    await store.attach(TID, true);
    expect(last.reconstructCalls).toBe(1);
  });

  it("exposes unattached, loading, and ready hydration states", async () => {
    let resolveHydration!: () => void;
    nextHydratePromise = new Promise<void>((resolve) => {
      resolveHydration = resolve;
    });

    expect(store.getSlice(TID).hydrationStatus).toBe("unattached");
    const attach = store.attach(TID, true);
    expect(store.getSlice(TID)).toMatchObject({
      attached: false,
      hydrationStatus: "loading",
    });

    resolveHydration();
    await attach;

    expect(store.getSlice(TID)).toMatchObject({
      attached: true,
      hydrationStatus: "ready",
    });
  });

  it("seals an unmatched tool call once refreshed history is settled", async () => {
    let resolveHydration!: () => void;
    nextHydratePromise = new Promise<void>((resolve) => {
      resolveHydration = resolve;
    });

    const attach = store.attach(TID, true);
    last.rootMessages = [{
      id: ["langchain", "AIMessage"],
      tool_calls: [{ id: "eval-1", name: "eval", args: { code: "1 + 1" } }],
    }];
    last.notify();

    expect(store.getSlice(TID).messages[0]!.parts[0]).toMatchObject({
      toolCallId: "eval-1",
      state: "input-available",
    });

    resolveHydration();
    await attach;

    expect(store.getSlice(TID)).toMatchObject({ status: "idle", hydrationStatus: "ready" });
    expect(store.getSlice(TID).messages[0]!.parts[0]).toMatchObject({
      toolCallId: "eval-1",
      state: "output-error",
      errorText: "Run ended before this tool finished.",
    });
  });

  it("keeps an unmatched tool call running while the root is loading", async () => {
    await store.attach(TID, false);
    last.isLoading = true;
    last.rootMessages = [{
      id: ["langchain", "AIMessage"],
      tool_calls: [{ id: "eval-1", name: "eval", args: { code: "1 + 1" } }],
    }];
    last.notify();

    expect(store.getSlice(TID)).toMatchObject({ status: "streaming" });
    expect(store.getSlice(TID).messages[0]!.parts[0]).toMatchObject({
      toolCallId: "eval-1",
      state: "input-available",
    });
  });

  it("disposes a deleted thread's controller and cached slice", async () => {
    await store.send(TID, "hello");

    store.disposeThread(TID);

    expect(last.releaseCalls).toBe(1);
    expect(aborted()).toEqual([true]);
    expect(store.getSlice(TID).messages).toEqual([]);
  });

  it("keeps multiple local drafts discoverable before server metadata exists", async () => {
    await store.attach("one", false);
    await store.attach("two", false);

    const known = store.knownThreadIds();
    expect(known).toEqual(["one", "two"]);
    expect(store.knownThreadIds()).toBe(known);

    store.disposeThread("one");
    expect(store.knownThreadIds()).toEqual(["two"]);
  });

  it("publishes every parallel local completion exactly once", async () => {
    await store.attach("one", false);
    await store.attach("two", false);
    const completed = vi.fn();
    const unsubscribe = store.subscribeRunCompletions(completed);

    await store.send("one", "first");
    await store.send("two", "second");
    controllers[0]!.fireCompleted();
    controllers[0]!.fireCompleted();
    await flush();
    controllers[1]!.fireCompleted();

    expect(completed.mock.calls).toEqual([["one"], ["two"]]);

    unsubscribe();
  });

  it("starts five rapid conversations without exceeding the browser stream budget", async () => {
    const sends = Array.from({ length: 5 }, (_, index) =>
      store.send(`thread-${index}`, `message-${index}`),
    );
    await flush();

    expect(controllers.map((controller) => controller.submits.length)).toEqual([
      1, 1, 0, 0, 0,
    ]);
    expect(store.getSlice("thread-2").queued).toEqual(["message-2"]);
    expect(store.getSlice("thread-3").queued).toEqual(["message-3"]);
    expect(store.getSlice("thread-4").queued).toEqual(["message-4"]);

    controllers[0]!.fireCompleted();
    await flush();
    expect(controllers[0]!.releaseCalls).toBe(1);
    expect(controllers.map((controller) => controller.submits.length)).toEqual([
      1, 1, 1, 0, 0,
    ]);

    controllers[1]!.fireCompleted();
    await flush();
    expect(controllers[1]!.releaseCalls).toBe(1);
    expect(controllers.map((controller) => controller.submits.length)).toEqual([
      1, 1, 1, 1, 0,
    ]);

    controllers[2]!.fireCompleted();
    await flush();
    expect(controllers[2]!.releaseCalls).toBe(1);
    expect(controllers.map((controller) => controller.submits.length)).toEqual([
      1, 1, 1, 1, 1,
    ]);
    expect(store.getSlice("thread-4").queued).toEqual([]);

    await Promise.all(sends);
  });

  it("keeps a background conversation streaming while another conversation is active", async () => {
    await store.attach("one", false);
    const first = controllers[0]!;
    first.isLoading = true;
    first.rootMessages = [{ id: "a1", content: "first chunk" }];
    first.notify();
    expect(store.getSlice("one").status).toBe("streaming");

    const unsubscribe = store.subscribe("one", vi.fn());
    unsubscribe();
    await store.attach("two", false);
    const second = controllers[1]!;

    first.rootMessages = [{ id: "a1", content: "complete response" }];
    first.notify();

    expect(store.getSlice("one")).toMatchObject({
      status: "streaming",
      messages: [
        expect.objectContaining({
          parts: [expect.objectContaining({ text: "complete response" })],
        }),
      ],
    });
    expect(first.releaseCalls).toBe(0);
    expect(second.releaseCalls).toBe(0);
  });

  it("rehydrates a remounted conversation after releasing its idle controller", async () => {
    await store.attach(TID, true);
    const original = controllers[0]!;

    const unsubscribe = store.subscribe(TID, vi.fn());
    unsubscribe();
    await store.attach(TID, true);

    expect(controllers).toHaveLength(2);
    expect(original.hydrateCalls).toBe(1);
    expect(original.releaseCalls).toBe(1);
    expect(controllers[1]!.hydrateCalls).toBe(1);
  });

  it("releases each paused conversation's streams once nothing observes it", async () => {
    const paused = ["one", "two", "three"];
    for (const threadId of paused) {
      const unsubscribe = store.subscribe(threadId, vi.fn());
      await store.attach(threadId, true);
      last.interrupt = { id: `int-${threadId}`, value: { actionRequests: [{ name: "ask_user", args: {} }] } };
      last.notify();
      expect(store.getSlice(threadId).status).toBe("interrupted");
      unsubscribe();
    }

    expect(controllers.map((c) => c.releaseCalls)).toEqual([1, 1, 1]);
    expect(aborted()).toEqual([true, true, true]);
    expect(store.getSlice("two").status).toBe("interrupted");

    store.subscribe("two", vi.fn());
    await store.attach("two", true);
    expect(controllers).toHaveLength(4);
    expect(controllers[3]!.hydrateCalls).toBe(1);
  });

  it("parks input queued behind a released approval and drains it once the interrupt clears", async () => {
    const pause = { id: "int-1", value: { actionRequests: [{ name: "ask_user", args: {} }] } };
    const unsubscribe = store.subscribe(TID, vi.fn());
    await store.attach(TID, true);
    last.interrupt = pause;
    last.notify();
    await store.send(TID, "after approval");
    unsubscribe();

    expect(controllers[0]!.releaseCalls).toBe(1);
    expect(aborted()).toEqual([true]);

    store.subscribe(TID, vi.fn());
    const reopened = store.attach(TID, true);
    const fresh = last;
    fresh.interrupt = pause;
    await reopened;
    expect(store.getSlice(TID).queued).toEqual(["after approval"]);
    expect(fresh.submits).toHaveLength(0);

    fresh.interrupt = undefined;
    fresh.fireCompleted();
    await flush();
    expect(fresh.submits).toHaveLength(1);
    expect(store.getSlice(TID).queued).toEqual([]);
  });

  it("drains a parked queue on reattach when the approval was answered elsewhere", async () => {
    const unsubscribe = store.subscribe(TID, vi.fn());
    await store.attach(TID, true);
    last.interrupt = { id: "int-1", value: { actionRequests: [{ name: "ask_user", args: {} }] } };
    last.notify();
    await store.send(TID, "after approval");
    unsubscribe();

    store.subscribe(TID, vi.fn());
    await store.attach(TID, true);
    await flush();
    expect(last.submits).toHaveLength(1);
  });

  it("keeps a paused conversation's controller until its answer is sent", async () => {
    let send!: () => void;
    const unsubscribe = store.subscribe(TID, vi.fn());
    await store.attach(TID, true);
    last.interrupt = { id: "int-1", value: { actionRequests: [{ name: "ask_user", args: {} }] } };
    last.notify();
    last.respondPromise = new Promise<void>((resolve) => (send = resolve));

    const answer = store.decide(TID, "int-1", "approve");
    unsubscribe();
    expect(last.releaseCalls).toBe(0);
    expect(aborted()).toEqual([false]);

    send();
    await answer;
    expect(last.responds).toEqual([
      { value: { decisions: [{ decision: "approve" }] }, interruptId: "int-1" },
    ]);
    expect(last.releaseCalls).toBe(1);
    expect(aborted()).toEqual([true]);
  });

  it("releases an unobserved run that stops streaming without a completion callback", async () => {
    const unsubscribe = store.subscribe(TID, vi.fn());
    await store.attach(TID, true);
    last.isLoading = true;
    last.notify();
    unsubscribe();
    expect(last.releaseCalls).toBe(0);

    last.isLoading = false;
    last.interrupt = { id: "int-2", value: { actionRequests: [{ name: "ask_user", args: {} }] } };
    last.notify();
    await flush();
    expect(last.releaseCalls).toBe(1);
    expect(aborted()).toEqual([true]);
  });

  it("releases a background run's controller when the run pauses for input", async () => {
    const unsubscribe = store.subscribe(TID, vi.fn());
    await store.send(TID, "draft a reply");
    unsubscribe();
    expect(last.releaseCalls).toBe(0);

    last.interrupt = { id: "int-1", value: { actionRequests: [{ name: "ask_user", args: {} }] } };
    last.fireCompleted();

    expect(last.releaseCalls).toBe(1);
    expect(store.getSlice(TID).status).toBe("interrupted");
  });

  it("releases a controller whose observer unmounted during hydration", async () => {
    let resolveHydration!: () => void;
    nextHydratePromise = new Promise<void>((resolve) => {
      resolveHydration = resolve;
    });
    const unsubscribe = store.subscribe(TID, vi.fn());
    const attach = store.attach(TID, true);
    unsubscribe();
    expect(last.releaseCalls).toBe(0);

    resolveHydration();
    await attach;

    expect(last.releaseCalls).toBe(1);
    expect(store.getSlice(TID).hydrationStatus).toBe("ready");
  });

  it("notifies global subscribers on status changes, not on streamed tokens", async () => {
    store.subscribe(TID, vi.fn());
    await store.attach(TID, false);
    const global = vi.fn();
    store.subscribeGlobal(global);

    last.isLoading = true;
    last.rootMessages = [{ id: "a1", content: "Hel" }];
    last.notify();
    expect(global).toHaveBeenCalledTimes(1);

    last.rootMessages = [{ id: "a1", content: "Hello" }];
    last.notify();
    expect(global).toHaveBeenCalledTimes(1);

    last.isLoading = false;
    last.notify();
    expect(global).toHaveBeenCalledTimes(2);
  });

  it("keeps thread meta and unchanged messages stable while tokens stream", async () => {
    const listener = vi.fn();
    store.subscribe(TID, listener);
    await store.attach(TID, false);
    last.isLoading = true;
    last.rootMessages = [
      { id: "h1", type: "human", content: "Hi" },
      { id: "a1", content: "Hel" },
    ];
    last.notify();
    const meta = store.getMeta(TID);
    const before = store.getSlice(TID);

    last.rootMessages = [
      { id: "h1", type: "human", content: "Hi" },
      { id: "a1", content: "Hello" },
    ];
    last.notify();
    const after = store.getSlice(TID);

    expect(after).not.toBe(before);
    expect(after.messages[0]).toBe(before.messages[0]);
    expect(after.messages[1]).not.toBe(before.messages[1]);
    expect(store.getMeta(TID)).toBe(meta);

    const calls = listener.mock.calls.length;
    last.notify();
    expect(store.getSlice(TID)).toBe(after);
    expect(listener).toHaveBeenCalledTimes(calls);
  });

  it("releases least-recent idle controllers while retaining their slices", async () => {
    store = new ProtocolStreamStore(2);
    await store.attach("one", false);
    await store.attach("two", false);
    await store.attach("three", false);

    expect(controllers).toHaveLength(3);
    expect(controllers[0]!.releaseCalls).toBe(1);
    expect(controllers[1]!.releaseCalls).toBe(0);
    expect(store.getSlice("one").hydrationStatus).toBe("ready");
  });

  it("creates a new controller and rehydrates when an evicted thread reopens", async () => {
    store = new ProtocolStreamStore(1);
    await store.attach("one", false);
    const evicted = controllers[0]!;
    await store.attach("two", false);

    expect(evicted.releaseCalls).toBe(1);
    await store.attach("one", true);

    expect(controllers).toHaveLength(3);
    expect(controllers[2]!.hydrateCalls).toBe(1);
    expect(store.getSlice("one").hydrationStatus).toBe("ready");
  });

  it("submits one file part for one completed attachment", async () => {
    const attachment = {
      id: "a1",
      url: "attachment://a1",
      mediaType: "text/plain",
      filename: "one.txt",
      sizeBytes: 3,
    };

    await store.send(TID, "with file", undefined, [attachment]);

    expect(last.submits[0]!.input).toEqual({
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "with file" },
          {
            type: "file",
            url: "attachment://a1",
            mediaType: "text/plain",
            name: "one.txt",
            sizeBytes: 3,
          },
        ],
      }],
    });
  });

  it("returns above-limit background controllers to the bound as runs complete", async () => {
    store = new ProtocolStreamStore(1);
    await store.send("one", "first");
    const first = controllers[0]!;
    await store.send("two", "second");
    const second = controllers[1]!;

    first.fireCompleted();
    second.fireCompleted();

    expect(first.releaseCalls + second.releaseCalls).toBe(2);
  });

  it("releases a completed background controller without waiting for other runs", async () => {
    store = new ProtocolStreamStore(1);
    await store.send("one", "first");
    const first = controllers[0]!;
    await store.send("two", "second");

    first.fireCompleted();

    expect(first.releaseCalls).toBe(1);
    expect(controllers[1]!.releaseCalls).toBe(0);
  });
});
