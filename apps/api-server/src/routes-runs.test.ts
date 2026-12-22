import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { Client } from "@langchain/langgraph-sdk";
import { AIMessage, AIMessageChunk } from "@langchain/core/messages";
import { MessageTupleManager, StreamManager, toMessageDict } from "@langchain/langgraph-sdk/ui";
import type { RunInput, RunOptions } from "@pizza-bot/core";
import type { AgentHost } from "./agent-host.js";
import { RunManager, type RunChunk, type StreamRunFn } from "./run-manager.js";
import { runsRoutes } from "./routes-runs.js";
import { standardRunLauncher } from "./run-launcher.js";

const HI = { messages: [{ type: "human", content: "hi" }] };

interface Started {
  input: RunInput;
  opts: RunOptions;
}

function harness(
  streamFn: StreamRunFn,
  threads: Record<string, { background?: boolean; graphId?: string }> = {},
  opts: { bufferCap?: number; holdsWork?: boolean } = {},
) {
  const started: Started[] = [];
  const cleared: Array<[string, unknown]> = [];
  const runs = new RunManager(
    (input, runOpts) => {
      started.push({ input, opts: runOpts });
      return streamFn(input, runOpts);
    },
    { bufferCap: opts.bufferCap ?? 4000 },
  );
  const host = {
    runs,
    threadStore: { get: (threadId: string) => threads[threadId] },
    isThreadRunning: (threadId: string) => runs.isRunning(threadId),
    todoService: { holdsWork: () => opts.holdsWork ?? false },
    clearThreadAwaitingAction: async (threadId: string, answer: unknown) => {
      cleared.push([threadId, answer]);
    },
  } as unknown as AgentHost;
  const app = new Hono().route("/", runsRoutes(host));
  const fetch = async (input: string | URL | Request, init?: RequestInit) =>
    app.request(String(input instanceof Request ? input.url : input).replace(/^https?:\/\/[^/]+/, ""), init);
  const client = new Client({ apiUrl: "http://pizza.test", callerOptions: { fetch, maxRetries: 0 } });
  return { app, client, runs, started, cleared };
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

function untilAborted(signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (!signal || signal.aborted) return resolve();
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

function latch() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

const chat = async function* (): AsyncIterable<RunChunk> {
  yield { namespace: [], mode: "values", data: { messages: [] } };
  yield {
    namespace: [],
    mode: "messages",
    data: [new AIMessageChunk({ id: "ai-1", content: "Hello" }), { langgraph_node: "model" }],
  };
  yield { namespace: ["tools:call-1"], mode: "updates", data: { model: { messages: [] } } };
  yield { namespace: [], mode: "updates", data: { model: { messages: [] } } };
};

describe("standard runs routes", () => {
  it("streams a run: metadata first, messages as SDK tuples, subgraph events named by namespace, then end", async () => {
    const { client, started } = harness(chat);
    let created: string | undefined;
    const events = await collect(
      client.runs.stream("thread_a", "pizza-bot", {
        input: { messages: [{ type: "human", content: "hi" }] },
        streamMode: ["values", "messages-tuple", "updates"],
        streamSubgraphs: true,
        onRunCreated: ({ run_id }) => {
          created = run_id;
        },
      }),
    );

    expect(events.map((e) => e.event)).toEqual(["metadata", "values", "messages", "updates|tools:call-1", "updates", "end"]);
    expect(events[0]!.data).toEqual({ run_id: created, attempt: 1 });
    const [message, metadata] = events[2]!.data as [Record<string, unknown>, unknown];
    expect(message).toMatchObject({ id: "ai-1", content: "Hello", type: "AIMessageChunk" });
    expect(metadata).toEqual({ langgraph_node: "model" });
    expect(events.at(-1)!.data).toEqual({ run_id: created, status: "success" });
    expect(started[0]!.input).toEqual({
      messages: [{ id: "m_0", role: "user", parts: [{ type: "text", text: "hi" }] }],
    });
  });

  it("lets the SDK replay message chunks over a message it already read without overwriting it", async () => {
    const reply = async function* (): AsyncIterable<RunChunk> {
      for (const text of ["Hel", "lo ", "world"]) {
        yield { namespace: [], mode: "messages", data: [new AIMessageChunk({ id: "ai-1", content: text }), {}] };
      }
      yield {
        namespace: [],
        mode: "values",
        data: { messages: [new AIMessage({ id: "ai-1", content: "Hello world" })] },
      };
    };
    const { client } = harness(reply);
    const run = await client.runs.create("thread_replay", "pizza-bot", { input: HI, streamMode: ["messages-tuple", "values"] });
    await collect(client.runs.joinStream("thread_replay", run.run_id, { lastEventId: "-1" }));

    const shownDuring = async (initialValues: { messages: unknown[] } | undefined, isReplaying: boolean) => {
      const stream = new StreamManager(new MessageTupleManager(), { throttle: false });
      const shown: string[] = [];
      stream.subscribe(() => {
        const messages = (stream.values as { messages?: Array<{ content: unknown }> } | null)?.messages;
        const text = messages?.[0]?.content;
        if (typeof text === "string") shown.push(text);
      });
      await stream.start(
        async (signal: AbortSignal) => client.runs.joinStream("thread_replay", run.run_id, { lastEventId: "-1", signal }) as never,
        {
          getMessages: (values: { messages?: unknown[] }) => values.messages ?? [],
          setMessages: (values: Record<string, unknown>, messages: unknown[]) => ({ ...values, messages }),
          initialValues,
          callbacks: {},
          isReplaying,
        } as never,
      );
      return shown;
    };

    const read = [toMessageDict(new AIMessage({ id: "ai-1", content: "Hello world" }))];
    expect(new Set(await shownDuring({ messages: read }, true))).toEqual(new Set(["Hello world"]));
    expect((await shownDuring(undefined, false)).at(-1)).toBe("Hello world");
  });

  it("drops subgraph output and unrequested modes unless the run asked for them", async () => {
    const { client } = harness(chat);
    const events = await collect(client.runs.stream("thread_a", "pizza-bot", { input: HI, streamMode: ["updates"] }));
    expect(events.map((e) => e.event)).toEqual(["metadata", "updates", "end"]);
  });

  it("creates a detached run that a later join replays from the start or after Last-Event-ID", async () => {
    const release = latch();
    const { client } = harness(async function* (_input, opts) {
      yield { namespace: [], mode: "values", data: { step: 1 } };
      await Promise.race([release.opened, untilAborted(opts.signal)]);
      yield { namespace: [], mode: "values", data: { step: 2 } };
    });
    const run = await client.runs.create("thread_b", "pizza-bot", { input: HI, streamMode: ["values"] });
    expect(run.kwargs).toMatchObject({ stream_mode: ["values"] });
    expect(run).toMatchObject({ thread_id: "thread_b", status: expect.stringMatching(/pending|running/) });

    const joined = client.runs.joinStream("thread_b", run.run_id, { lastEventId: "-1" });
    const first = joined[Symbol.asyncIterator]();
    expect((await first.next()).value).toMatchObject({ event: "metadata", id: "0" });
    expect((await first.next()).value).toMatchObject({ event: "values", id: "1", data: { step: 1 } });
    release.open();
    const rest = await collect({ [Symbol.asyncIterator]: () => first });
    expect(rest.map((e) => [e.event, e.id])).toEqual([["values", "2"], ["end", "2"]]);

    const resumed = await collect(client.runs.joinStream("thread_b", run.run_id, { lastEventId: "1" }));
    expect(resumed.map((e) => e.event)).toEqual(["values", "end"]);
    expect(resumed[0]!.data).toEqual({ step: 2 });
    expect(await client.runs.get("thread_b", run.run_id)).toMatchObject({ status: "success" });
    expect(await client.runs.list("thread_b")).toEqual([expect.objectContaining({ run_id: run.run_id })]);
  });

  it("re-sends metadata as the replay boundary when the cursor is older than the bounded buffer", async () => {
    const { client } = harness(
      async function* () {
        for (let step = 1; step <= 5; step++) yield { namespace: [], mode: "values", data: { step } };
      },
      {},
      { bufferCap: 2 },
    );
    const run = await client.runs.create("thread_c", "pizza-bot", { input: HI, streamMode: ["values"] });
    await collect(client.runs.joinStream("thread_c", run.run_id, { lastEventId: "-1" }));

    const replay = await collect(client.runs.joinStream("thread_c", run.run_id, { lastEventId: "1" }));
    expect(replay.map((e) => [e.event, e.id])).toEqual([
      ["metadata", "0"],
      ["values", "4"],
      ["values", "5"],
      ["end", "5"],
    ]);
  });

  it("cancels a run mid-stream and reports it interrupted", async () => {
    const entered = latch();
    const { client, runs } = harness(async function* (_input, opts) {
      yield { namespace: [], mode: "values", data: { step: 1 } };
      entered.open();
      await untilAborted(opts.signal);
      yield { namespace: [], mode: "values", data: { step: "after cancel" } };
    });
    const run = await client.runs.create("thread_d", "pizza-bot", { input: HI, streamMode: ["values"] });
    const joined = collect(client.runs.joinStream("thread_d", run.run_id, { lastEventId: "-1" }));
    await entered.opened;

    await client.runs.cancel("thread_d", run.run_id, true);

    const events = await joined;
    expect(events.map((e) => e.event)).toEqual(["metadata", "values", "end"]);
    expect(events.at(-1)!.data).toEqual({ run_id: run.run_id, status: "interrupted" });
    expect(runs.isRunning("thread_d")).toBe(false);
    expect(await client.runs.get("thread_d", run.run_id)).toMatchObject({ status: "interrupted" });
  });

  it("pauses on an interrupt and resumes from the SDK's keyed command", async () => {
    const ends: string[] = [];
    const { client, runs, started, cleared } = harness(async function* (input) {
      if ("command" in input) {
        yield { namespace: [], mode: "updates", data: { tools: { messages: [] } } };
        return;
      }
      yield { namespace: [], mode: "updates", data: { __interrupt__: [{ id: "int-1", value: { action: "send" } }] } };
    });
    runs.onEnd((end) => ends.push(end.status));

    const paused = await collect(client.runs.stream("thread_e", "pizza-bot", { input: HI, streamMode: ["updates"] }));
    expect(paused.map((e) => e.event)).toEqual(["metadata", "updates", "end"]);
    expect(paused.at(-1)!.data).toMatchObject({ status: "success" });

    const watcher = new AbortController();
    const lifecycle = client.threads.joinStream("thread_e", { streamMode: "lifecycle", lastEventId: "-", signal: watcher.signal });
    const resumed = await collect(
      client.runs.stream("thread_e", "pizza-bot", {
        command: { resume: { "int-1": { decisions: [{ decision: "approve" }] } } },
        streamMode: ["updates"],
      }),
    );
    expect(resumed.at(-1)!.data).toMatchObject({ status: "success" });
    const answer = { interruptId: "int-1", decisions: [{ decision: "approve" }] };
    expect(started[1]!.input).toEqual({ command: answer });
    expect(cleared).toEqual([["thread_e", answer]]);
    expect(ends).toEqual(["interrupted", "success"]);

    const thread: Array<{ event: string; data: unknown }> = [];
    for await (const event of lifecycle) {
      thread.push(event);
      if (thread.length === 5) watcher.abort();
    }
    expect(thread.map((e) => e.event)).toEqual(["metadata", "metadata", "metadata", "interrupts", "metadata"]);
    expect(thread[3]!.data).toMatchObject({ answered: ["int-1"] });
    expect(thread[4]!.data).toMatchObject({ status: "run_done" });
  });

  it("refuses a stale answer without recording it as answered or as a failed run", async () => {
    const ends: Array<{ status: string; staleResume?: boolean }> = [];
    const { client, runs, cleared } = harness(async function* (input) {
      if ("command" in input) {
        throw Object.assign(new Error(`No pending step has interrupt id ${input.command.interruptId}.`), {
          name: "UnknownInterruptError",
          reason: "not_pending",
          interruptIds: [input.command.interruptId],
          pendingIds: ["int-2"],
        });
      }
      yield { namespace: [], mode: "updates", data: { __interrupt__: [{ id: "int-2", value: { action: "send" } }] } };
    });
    runs.onEnd((end) => ends.push({ status: end.status, ...(end.staleResume ? { staleResume: true } : {}) }));
    await collect(client.runs.stream("thread_stale", "pizza-bot", { input: HI, streamMode: ["updates"] }));

    const watcher = new AbortController();
    const lifecycle = client.threads.joinStream("thread_stale", { streamMode: "lifecycle", lastEventId: "-", signal: watcher.signal });
    const refused = await collect(
      client.runs.stream("thread_stale", "pizza-bot", {
        command: { resume: { "int-1": { decisions: [{ decision: "approve" }] } } },
        streamMode: ["updates"],
      }),
    );

    expect(refused.find((e) => e.event === "error")!.data).toMatchObject({
      error: "UnknownInterruptError",
      reason: "not_pending",
      interrupt_ids: ["int-1"],
      pending_ids: ["int-2"],
    });
    expect(cleared).toEqual([]);
    expect(ends).toEqual([{ status: "interrupted" }, { status: "error", staleResume: true }]);
    const thread: Array<{ event: string }> = [];
    for await (const event of lifecycle) {
      thread.push(event);
      if (thread.length === 4) watcher.abort();
    }
    expect(thread.map((e) => e.event)).not.toContain("interrupts");
  });

  it("refuses resumes that don't name one interrupt", async () => {
    const { app } = harness(chat);
    const res = await app.request("/threads/thread_f/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: { resume: { a: 1, b: 2 } } }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_argument" });
  });

  it.each([
    ["malformed JSON", "{"],
    ["a non-object body", "[]"],
    ["no input", "{}"],
    ["the prompt shorthand", '{"input":{"prompt":"hi"}}'],
    ["a command that is not a resume", '{"input":{"command":"approve"}}'],
    ["a falsy command beside messages", '{"input":{"command":false,"messages":[]}}'],
    ["content with no usable part", '{"input":{"messages":[{"role":"user","content":[{"type":"image_url"}]}]}}'],
    ["an empty message under LangChain's role name", '{"input":{"messages":[{"role":"human","content":[]}]}}'],
    ["an empty content list", '{"input":{"messages":[{"role":"user","content":[]}]}}'],
    ["blank text", '{"input":{"messages":[{"role":"user","content":" "}]}}'],
    ["a blank message beside a usable one", '{"input":{"messages":[{"role":"user","content":"hi"},{"role":"user","content":[]}]}}'],
    ["message parts without content", '{"input":{"messages":[{"role":"user","parts":[{"type":"text","text":"hi"}]}]}}'],
  ])("refuses %s without starting a run", async (_label, body) => {
    const { app, started } = harness(chat);
    for (const path of ["runs", "runs/stream"]) {
      const res = await app.request(`/threads/thread_v/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      expect(res.status, path).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid_argument" });
    }
    expect(started).toHaveLength(0);
  });

  it("accepts a message that is only an attachment", async () => {
    const { client, started } = harness(chat);
    const file = { type: "file", url: "attachment://a1", mediaType: "text/plain" };
    await collect(client.runs.stream("thread_file", "pizza-bot", { input: { messages: [{ role: "user", content: [file] }] }, streamMode: ["values"] }));
    expect(started).toHaveLength(1);
  });

  it("accepts history with an assistant message that has no text", async () => {
    const { client, started } = harness(chat);
    const messages = [{ role: "assistant", content: "" }, { role: "user", content: "go on" }];
    await collect(client.runs.stream("thread_history", "pizza-bot", { input: { messages }, streamMode: ["values"] }));
    expect(started).toHaveLength(1);
  });

  it("re-runs an unanswered turn from an explicit empty message list", async () => {
    const { client, started } = harness(chat);
    await collect(client.runs.stream("thread_retry", "pizza-bot", { input: { messages: [] }, streamMode: ["values"] }));
    expect(started.map((run) => run.input)).toEqual([{ messages: [] }]);
  });

  it("refuses chat input on a graph thread and a run for another graph, naming both graph run routes", async () => {
    const { app, started } = harness(chat, { graph_thread: { graphId: "digest" } });
    const post = (body: unknown) =>
      app.request("/threads/graph_thread/runs/stream", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    const chatRes = await post({ input: { messages: [{ type: "human", content: "hi" }] } });
    expect(chatRes.status).toBe(409);
    expect(await chatRes.json()).toMatchObject({ error: "graph_thread" });

    const mismatch = await post({ command: { resume: { "int-1": "yes" } }, config: { configurable: { graph_id: "other" } } });
    expect(mismatch.status).toBe(409);
    const body = (await mismatch.json()) as { error: string; message: string };
    expect(body.error).toBe("graph_mismatch");
    expect(body.message).toContain("POST /graphs/:id/runs");
    expect(body.message).toContain("POST /plugins/:plugin/graphs/:id/runs");
    expect(started).toHaveLength(0);
  });

  it("keeps a Todo's work thread to its owner and refuses stale answers", async () => {
    const { app } = harness(chat, { work: { background: true } });
    const post = (body: unknown) =>
      app.request("/threads/work/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await post({ input: { messages: [] } })).status).toBe(409);
    const stale = await post({ command: { resume: { "int-1": "yes" } } });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: "work_thread" });
  });

  it("rejects a run with multitask_strategy reject while one is in progress", async () => {
    const release = latch();
    const { app, client } = harness(async function* () {
      await release.opened;
      yield* [];
    });
    await client.runs.create("thread_r", "pizza-bot", { input: HI });
    const res = await app.request("/threads/thread_r/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: HI, multitask_strategy: "reject" }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "busy" });
    release.open();
  });

  it("answers unsupported stream modes with 422 so the SDK retries without them", async () => {
    const { app } = harness(chat);
    const res = await app.request("/threads/thread_g/runs/stream", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ stream_mode: ["values", "lifecycle"] }),
    });
    expect(res.status).toBe(422);
  });

  it("enqueues a run behind the thread's current one by default", async () => {
    const release = latch();
    const order: string[] = [];
    const { client } = harness(async function* (_input, opts) {
      order.push(`start ${opts.runId}`);
      if (order.length === 1) await release.opened;
      yield { namespace: [], mode: "values", data: {} };
      order.push(`end ${opts.runId}`);
    });
    const first = await client.runs.create("thread_h", "pizza-bot", { input: HI });
    // The SDK reads an empty stream_mode as a run without `values`.
    expect(first.kwargs).not.toHaveProperty("stream_mode");
    const second = await client.runs.create("thread_h", "pizza-bot", { input: HI });
    expect(await client.runs.get("thread_h", second.run_id)).toMatchObject({ status: "pending" });
    release.open();
    await collect(client.runs.joinStream("thread_h", second.run_id, { lastEventId: "-1" }));
    expect(order).toEqual([`start ${first.run_id}`, `end ${first.run_id}`, `start ${second.run_id}`, `end ${second.run_id}`]);
  });

  it("lets a client join a run standardRunLauncher starts from the thread stream", async () => {
    const release = latch();
    const { client, runs } = harness(async function* () {
      yield { namespace: ["tools:t1"], mode: "values", data: { step: 1 } };
      await release.opened;
    });
    const watcher = new AbortController();
    const lifecycle = client.threads.joinStream("thread_t", { streamMode: "lifecycle", signal: watcher.signal })[Symbol.asyncIterator]();
    const firstEvent = lifecycle.next();
    await new Promise((resolve) => setTimeout(resolve, 10));

    const { runId } = standardRunLauncher(runs).start("thread_t", { messages: [] }, { configurable: { source: "trigger" } });

    expect((await firstEvent).value).toMatchObject({ event: "metadata", data: { run_id: runId } });
    const [listed] = await client.runs.list("thread_t", { status: "running" });
    expect(listed).toMatchObject({ run_id: runId });
    expect(listed!.kwargs).not.toHaveProperty("stream_mode");
    const joined = collect(client.runs.joinStream("thread_t", runId, { lastEventId: "-1" }));
    release.open();
    expect((await joined).map((e) => e.event)).toEqual(["metadata", "values|tools:t1", "end"]);
    watcher.abort();
  });

  it("answers a cancel for a run it doesn't know with no_run, with or without waiting", async () => {
    const { app } = harness(chat);
    for (const path of ["/threads/thread_x/runs/run_x/cancel", "/threads/thread_x/runs/run_x/cancel?wait=1"]) {
      const res = await app.request(path, { method: "POST" });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ run_id: "run_x", status: "no_run" });
    }
  });

  it("opens a run cancelled while queued with metadata before its end", async () => {
    const release = latch();
    const { client } = harness(async function* () {
      await release.opened;
      yield { namespace: [], mode: "values", data: {} };
    });
    await client.runs.create("thread_q", "pizza-bot", { input: HI });
    const queued = await client.runs.create("thread_q", "pizza-bot", { input: HI });
    await client.runs.cancel("thread_q", queued.run_id, true);
    const events = await collect(client.runs.joinStream("thread_q", queued.run_id, { lastEventId: "-1" }));
    expect(events.map((e) => e.event)).toEqual(["metadata", "end"]);
    expect(events.at(-1)!.data).toMatchObject({ status: "interrupted" });
    release.open();
  });

  it("answers 404 for a run it doesn't know", async () => {
    const { app } = harness(chat);
    expect((await app.request("/threads/thread_z/runs/nope")).status).toBe(404);
    expect((await app.request("/threads/thread_z/runs/nope/stream")).status).toBe(404);
  });
});
