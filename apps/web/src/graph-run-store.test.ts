import { describe, it, expect, vi, beforeEach } from "vitest";

interface FakeController {
  releaseCalls: number;
  respondPromise?: Promise<void>;
}
let controllers: FakeController[] = [];
let transportCloses: string[] = [];

vi.mock("@langchain/langgraph-sdk", () => ({
  Client: class {
    threads = { getHistory: async () => [] };
  },
  HttpAgentServerAdapter: class {
    constructor(private readonly opts: { threadId: string }) {}
    async close() {
      transportCloses.push(this.opts.threadId);
    }
  },
}));

vi.mock("@langchain/langgraph-sdk/stream", () => {
  const store = <T,>(value: T) => ({ subscribe: () => () => {}, getSnapshot: () => value });
  class StreamController {
    releaseCalls = 0;
    respondPromise?: Promise<void>;
    rootStore = store({ isLoading: false, interrupts: [{ id: "int-1", value: { type: "graph.human" } }], values: {} });
    registry = { acquire: () => ({ store: store([]), release: () => {} }) };
    constructor() {
      controllers.push(this as unknown as FakeController);
    }
    activate() {
      return () => {
        this.releaseCalls++;
      };
    }
    async hydrate() {}
    async respond() {
      await this.respondPromise;
    }
  }
  return {
    StreamController,
    channelProjection: (channels: string[]) => ({ channels }),
    messagesProjection: (namespace: readonly string[]) => ({ namespace }),
  };
});

const { GraphRunStore } = await import("./graph-run-store.js");

describe("GraphRunStore", () => {
  let store: InstanceType<typeof GraphRunStore>;
  beforeEach(() => {
    controllers = [];
    transportCloses = [];
    store = new GraphRunStore();
  });

  it("closes the run's transport when its pane closes", () => {
    const unsubscribe = store.subscribe("run", vi.fn());
    unsubscribe();
    expect(controllers[0]!.releaseCalls).toBe(1);
    expect(transportCloses).toEqual(["run"]);
  });

  it("keeps the run's streams until an answer sent from the closing pane is delivered", async () => {
    let send!: () => void;
    const unsubscribe = store.subscribe("run", vi.fn());
    controllers[0]!.respondPromise = new Promise<void>((resolve) => (send = resolve));

    const answer = store.respond("run", "int-1", "yes");
    unsubscribe();
    expect(controllers[0]!.releaseCalls).toBe(0);
    expect(transportCloses).toEqual([]);

    send();
    await answer;
    expect(controllers[0]!.releaseCalls).toBe(1);
    expect(transportCloses).toEqual(["run"]);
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
    expect(transportCloses).toEqual([]);
  });
});
