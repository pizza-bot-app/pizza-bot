import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

interface FakeOrchestrator {
  options: { scopedSubagents?: boolean };
  releaseCalls: number;
  respondPromise?: Promise<void>;
  responds: Array<{ value: unknown; interruptId?: string }>;
  isLoading: boolean;
  interrupts: unknown[];
  historyData: { data?: unknown };
  loseRun: () => void;
  task: (data: unknown, namespace?: string[]) => void;
  notify: () => void;
}
let controllers: FakeOrchestrator[] = [];
let watches: AbortSignal[] = [];
let history: unknown[] = [];
let heldReads: Array<(answer: unknown[]) => void> | undefined;

vi.mock("@langchain/langgraph-sdk", () => ({
  Client: class {
    constructor(opts: { callerOptions: { fetch: typeof fetch } }) {
      const pending = opts.callerOptions.fetch("http://localhost/api/watch");
      watches.push((pending as Promise<Response> & { signal: AbortSignal }).signal);
      pending.catch(() => {});
    }
    threads = {
      getHistory: async () =>
        heldReads ? new Promise<unknown[]>((resolve) => heldReads!.push(resolve)) : history,
    };
  },
}));

vi.mock("@langchain/langgraph-sdk/ui", () => {
  class StreamOrchestrator {
    private subs = new Set<() => void>();
    releaseCalls = 0;
    respondPromise?: Promise<void>;
    responds: Array<{ value: unknown; interruptId?: string }> = [];
    isLoading = false;
    interrupts = [{ id: "int-1", value: { type: "graph.human" } }];
    values = {};
    streamError: unknown = undefined;
    historyData = {};
    constructor(
      readonly options: {
        scopedSubagents?: boolean;
        onTaskEvent?: (data: unknown, meta: { namespace?: string[] }) => void;
        onError?: (error: unknown, run?: { run_id: string }) => void;
        onRunEnd?: () => void;
      },
    ) {
      controllers.push(this as unknown as FakeOrchestrator);
    }
    trackStreamMode() {}
    subscribe(cb: () => void) {
      this.subs.add(cb);
      return () => this.subs.delete(cb);
    }
    activate() {
      return () => {
        this.releaseCalls++;
      };
    }
    hydrationPromise: Promise<void> = Promise.resolve();
    hydrate() {
      return this.hydrationPromise;
    }
    async respond(value: unknown, opts?: { interruptId?: string }) {
      this.responds.push({ value, interruptId: opts?.interruptId });
      await this.respondPromise;
    }
    loseRun() {
      this.streamError = Object.assign(new Error('HTTP 404: {"error":"not_found"}'), { status: 404 });
      this.options.onError?.(this.streamError, { run_id: "r1" });
      this.options.onRunEnd?.();
      this.notify();
    }
    task(data: unknown, namespace: string[] = []) {
      this.options.onTaskEvent?.(data, { namespace });
    }
    notify() {
      this.subs.forEach((cb) => cb());
    }
  }
  return { StreamOrchestrator };
});

const { GraphRunStore } = await import("./graph-run-store.js");
const { CUT_OFF_RUN_MESSAGE } = await import("./lost-run.js");
const { taskFramesFromHistory } = await import("@/projection");

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("GraphRunStore", () => {
  let store: InstanceType<typeof GraphRunStore>;
  beforeEach(() => {
    controllers = [];
    watches = [];
    history = [];
    heldReads = undefined;
    vi.stubGlobal("fetch", vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal ?? new AbortController().signal;
      const pending = new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
      });
      return Object.assign(pending, { signal });
    }));
    store = new GraphRunStore();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("closes the run's transport when its pane closes", () => {
    const unsubscribe = store.subscribe("run", vi.fn());
    unsubscribe();
    expect(controllers[0]!.releaseCalls).toBe(1);
    expect(watches.map((w) => w.aborted)).toEqual([true]);
  });

  it("asks resumes for the subgraph events agent-node transcripts stream from", () => {
    // The SDK's respond() takes no submit options and requests stream_subgraphs only when scoped.
    store.subscribe("run", vi.fn());
    expect(controllers[0]!.options.scopedSubagents).toBe(true);
  });

  it("keeps the run's streams until an answer sent from the closing pane is delivered", async () => {
    let send!: () => void;
    const unsubscribe = store.subscribe("run", vi.fn());
    controllers[0]!.respondPromise = new Promise<void>((resolve) => (send = resolve));

    const answer = store.respond("run", "int-1", "yes");
    unsubscribe();
    expect(controllers[0]!.releaseCalls).toBe(0);
    expect(watches[0]!.aborted).toBe(false);

    send();
    await answer;
    expect(controllers[0]!.responds).toEqual([{ value: "yes", interruptId: "int-1" }]);
    expect(controllers[0]!.releaseCalls).toBe(1);
    expect(watches[0]!.aborted).toBe(true);
  });

  it("keeps a reopened run's streams when an earlier pane's answer settles", async () => {
    let send!: () => void;
    const first = store.subscribe("run", vi.fn());
    controllers[0]!.respondPromise = new Promise<void>((resolve) => (send = resolve));
    const answer = store.respond("run", "int-1", "yes");
    first();
    store.subscribe("run", vi.fn());

    send();
    await answer;
    expect(watches[0]!.aborted).toBe(false);
  });

  it.each([
    ["cut off when its checkpoint has work left", ["draft"], { status: "error", errorText: CUT_OFF_RUN_MESSAGE }],
    ["finished when its checkpoint has none", [], { status: "idle", errorText: undefined }],
  ])("reports a run the server lost as %s", async (_label, next, expected) => {
    store.subscribe("run", vi.fn());
    await flush();
    const run = controllers[0]!;
    run.interrupts = [];
    run.historyData = { data: [{ next }] };
    heldReads = [];
    run.loseRun();
    await flush();
    expect(heldReads).toHaveLength(1);

    expect(store.getSnapshot("run")).toMatchObject(expected);
  });

  it("folds root tasks chunks into node runs and ignores subgraph tasks", async () => {
    store.subscribe("run", vi.fn());
    await flush();
    const o = controllers[0]!;
    o.isLoading = true;
    o.notify();

    o.task({ id: "t1", name: "draft", input: {}, triggers: [] });
    o.task({ id: "t9", name: "model", input: {}, triggers: [] }, ["draft:t1"]);

    const snapshot = store.getSnapshot("run");
    expect(snapshot.status).toBe("running");
    expect(snapshot.frames.map((f) => f.name)).toEqual(["draft"]);
  });

  it("does not double-count streamed tasks once the settled run's checkpoints are read", async () => {
    store.subscribe("run", vi.fn());
    await flush();
    const o = controllers[0]!;
    o.isLoading = true;
    o.notify();
    o.task({ id: "t1", name: "draft", input: {}, triggers: [] });
    o.task({ id: "t1", name: "draft", result: {}, error: null, interrupts: [] });

    history = [
      {
        checkpoint: { checkpoint_id: "c1" },
        tasks: [{ id: "t1", name: "draft", result: {}, interrupts: [] }],
        created_at: "2026-01-01T00:00:00.000Z",
      },
    ];
    o.isLoading = false;
    o.notify();
    await flush();

    expect(store.getSnapshot("run").frames).toEqual(taskFramesFromHistory(history as never));
  });

  it("keeps the settled run's checkpoints when the open's earlier history read answers last", async () => {
    heldReads = [];
    store.subscribe("run", vi.fn());
    await flush();
    const o = controllers[0]!;
    o.isLoading = true;
    o.notify();
    o.isLoading = false;
    o.notify();
    await flush();
    const [openRead, settledRead] = heldReads;
    const settled = [
      {
        checkpoint: { checkpoint_id: "c2" },
        tasks: [{ id: "t1", name: "draft", result: {}, interrupts: [] }],
        created_at: "2026-01-01T00:00:01.000Z",
      },
    ];

    settledRead!(settled);
    await flush();
    openRead!([]);
    await flush();

    expect(store.getSnapshot("run").frames).toEqual(taskFramesFromHistory(settled as never));
  });
});
