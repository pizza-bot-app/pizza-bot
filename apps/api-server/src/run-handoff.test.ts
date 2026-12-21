/** One run writes a thread at a time across the v3 protocol wire and the standard runs wire. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunInput, RunOptions } from "@pizza-bot/core";
import { AgentHost } from "./agent-host.js";
import { buildApp } from "./index.js";

const SHORT_DEADLINE_MS = 50;

interface Runner {
  entered: string[];
  /** Runs that ignore their abort signal until released, as a stuck tool call would. */
  hold(wire: "protocol" | "standard"): () => void;
}

function scriptRunners(host: AgentHost): Runner {
  const entered: string[] = [];
  const holds = new Map<string, Promise<void>>();
  const step = async (wire: string, opts: RunOptions) => {
    entered.push(wire);
    const held = holds.get(wire);
    if (held) await held;
    else await new Promise<void>((resolve) => opts.signal?.addEventListener("abort", () => resolve(), { once: true }));
  };
  const graph = {
    async *streamProtocol(_input: RunInput, opts: RunOptions) {
      await step("protocol", opts);
      yield* [];
    },
    async *streamRun(_input: RunInput, opts: RunOptions) {
      await step("standard", opts);
      yield* [];
    },
  };
  (host as unknown as { runTarget(input: RunInput, opts: RunOptions): Promise<unknown> }).runTarget = async (
    _input,
    opts,
  ) => ({ graph, opts });
  return {
    entered,
    hold(wire) {
      let release!: () => void;
      holds.set(wire, new Promise<void>((resolve) => (release = resolve)));
      return () => {
        holds.delete(wire);
        release();
      };
    },
  };
}

function shortenDeadline(manager: { cancelAndWait(threadId: string, runId?: string, timeoutMs?: number): Promise<unknown> }) {
  const original = manager.cancelAndWait.bind(manager);
  vi.spyOn(manager, "cancelAndWait").mockImplementation((threadId, runId) =>
    original(threadId, runId, SHORT_DEADLINE_MS) as never,
  );
}

describe("run handoff between the protocol and standard wires", () => {
  let dataRoot: string;
  let host: AgentHost;

  beforeEach(async () => {
    dataRoot = mkdtempSync(join(tmpdir(), "handoff-data-"));
    host = await AgentHost.create({ dataRoot, pluginsDir: false });
  });

  afterEach(async () => {
    await host.close();
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const postRun = (body: Record<string, unknown>) =>
    buildApp(host).request("/threads/shared/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: { messages: [] }, ...body }),
    });

  it("refuses a superseding standard run while the protocol run outlives its cancellation deadline", async () => {
    const runner = scriptRunners(host);
    const release = runner.hold("protocol");
    shortenDeadline(host.protocolRuns);
    host.protocolRuns.start("shared", { messages: [] });
    await vi.waitFor(() => expect(runner.entered).toEqual(["protocol"]));

    const res = await postRun({ multitask_strategy: "interrupt" });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "cancellation_pending" });
    expect(host.runs.isRunning("shared")).toBe(false);
    release();
    await host.protocolRuns.whenIdle();
    expect(runner.entered).toEqual(["protocol"]);
  });

  it("queues an enqueued standard run behind the protocol run instead of cancelling it", async () => {
    const runner = scriptRunners(host);
    const release = runner.hold("protocol");
    host.protocolRuns.start("shared", { messages: [] });
    await vi.waitFor(() => expect(runner.entered).toEqual(["protocol"]));

    const res = await postRun({});
    expect(res.status).toBe(200);
    const run = (await res.json()) as { run_id: string };
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(host.protocolRuns.isRunning("shared")).toBe(true);
    expect(runner.entered).toEqual(["protocol"]);
    expect(host.runs.get("shared", run.run_id)).toMatchObject({ status: "pending" });

    release();
    await vi.waitFor(() => expect(runner.entered).toEqual(["protocol", "standard"]));
    await host.runs.cancelAndWait("shared");
  });

  it("fails a protocol run rather than run beside a standard run that outlives its cancellation deadline", async () => {
    const runner = scriptRunners(host);
    const release = runner.hold("standard");
    shortenDeadline(host.runs);
    const ends: string[] = [];
    host.protocolRuns.onEnd((end) => ends.push(end.status));
    host.runs.start("shared", { messages: [] });
    await vi.waitFor(() => expect(runner.entered).toEqual(["standard"]));

    host.protocolRuns.start("shared", { messages: [] });

    await vi.waitFor(() => expect(ends).toEqual(["error"]));
    expect(runner.entered).toEqual(["standard"]);
    release();
    await host.runs.whenIdle();
  });

  it("makes a standard run created during a protocol takeover wait for the protocol run", async () => {
    const runner = scriptRunners(host);
    host.runs.start("shared", { messages: [] });
    await vi.waitFor(() => expect(runner.entered).toEqual(["standard"]));
    const release = runner.hold("protocol");

    host.protocolRuns.start("shared", { messages: [] });
    await vi.waitFor(() => expect(runner.entered).toEqual(["standard", "protocol"]));
    const queued = host.runs.start("shared", { messages: [] }, { multitaskStrategy: "enqueue" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runner.entered).toEqual(["standard", "protocol"]);

    release();
    await vi.waitFor(() => expect(runner.entered).toEqual(["standard", "protocol", "standard"]));
    expect(host.runs.get("shared", queued.run_id)).toMatchObject({ status: "running" });
    await host.runs.cancelAndWait("shared");
  });

  it("leaves a thread untouched when the runtime refuses a stale answer", async () => {
    (host as unknown as { runTarget(input: RunInput, opts: RunOptions): Promise<unknown> }).runTarget = async (
      _input,
      opts,
    ) => ({
      graph: {
        // eslint-disable-next-line require-yield
        async *streamRun() {
          throw Object.assign(new Error("No pending step has interrupt id int-old."), {
            name: "UnknownInterruptError",
            reason: "not_pending",
          });
        },
      },
      opts,
    });
    host.threadStore.ensure({ threadId: "shared" });
    host.threadStore.update("shared", { awaitingAction: true, unread: false });
    const before = host.threadActivity.latestSeq();

    const res = await postRun({ input: null, command: { resume: { "int-old": "yes" } } });
    expect(res.status).toBe(200);
    await host.runs.whenIdle();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(host.threadStore.get("shared")).toMatchObject({ awaitingAction: true, unread: false });
    expect(host.threadActivity.listAfter(before)).toEqual([]);
  });

  it("refuses to fork a thread while a standard run is active", async () => {
    scriptRunners(host);
    host.runs.start("shared", { messages: [] });
    const res = await buildApp(host).request("/threads/shared/fork", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messageIndex: 0 }),
    });
    expect(res.status).toBe(409);
    await host.runs.cancelAndWait("shared");
  });
});
