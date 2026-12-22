/** AgentHost runs on the standard runs wire: one writer per thread, and stale answers change nothing. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunInput, RunOptions } from "@pizza-bot/core";
import { AgentHost } from "./agent-host.js";
import { buildApp } from "./index.js";

interface Runner {
  entered: number;
  /** The next run ignores its abort signal until released, as a stuck tool call would. */
  hold(): () => void;
}

function scriptRunners(host: AgentHost): Runner {
  let held: Promise<void> | undefined;
  const runner: Runner = {
    entered: 0,
    hold() {
      let release!: () => void;
      held = new Promise<void>((resolve) => (release = resolve));
      return release;
    },
  };
  const graph = {
    async *streamRun(_input: RunInput, opts: RunOptions) {
      // Its first chunk is what marks a resume accepted.
      yield { namespace: [], mode: "values", data: {} };
      runner.entered++;
      const hold = held;
      held = undefined;
      if (hold) await hold;
      else await new Promise<void>((resolve) => opts.signal?.addEventListener("abort", () => resolve(), { once: true }));
    },
  };
  (host as unknown as { runTarget(input: RunInput, opts: RunOptions): Promise<unknown> }).runTarget = async (
    _input,
    opts,
  ) => ({ graph, opts });
  return runner;
}

function refuseResumes(host: AgentHost): void {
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
}

describe("AgentHost runs", () => {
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

  it("starts a superseding run only once a run that ignores cancellation has ended", async () => {
    const runner = scriptRunners(host);
    const release = runner.hold();
    host.runs.start("shared", { messages: [] });
    await vi.waitFor(() => expect(runner.entered).toBe(1));

    const res = await postRun({ multitask_strategy: "interrupt" });
    expect(res.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runner.entered).toBe(1);

    release();
    await vi.waitFor(() => expect(runner.entered).toBe(2));
    await host.runs.cancelAndWait("shared");
  });

  describe("a thread reopened after a restart", () => {
    const cutOff = async () => {
      const state = await buildApp(host).request("/threads/shared/state");
      return ((await state.json()) as { cutOff: boolean }).cutOff;
    };
    const startRun = async () => {
      const runner = scriptRunners(host);
      host.runs.start("shared", { messages: [] });
      await vi.waitFor(() => expect(runner.entered).toBe(1));
    };
    const restart = async () => {
      await host.close();
      host = await AgentHost.create({ dataRoot, pluginsDir: false });
    };

    it("reports the run its server took down, until another run ends", async () => {
      await startRun();
      expect(await cutOff()).toBe(false);
      await restart();
      expect(await cutOff()).toBe(true);

      await startRun();
      expect(await cutOff()).toBe(false);
      await host.runs.cancelAndWait("shared");
      expect(await cutOff()).toBe(false);
    });

    it("still reports the lost run after the runtime refuses a stale answer", async () => {
      await startRun();
      await restart();
      refuseResumes(host);
      await postRun({ input: null, command: { resume: { "int-old": "yes" } } });
      await host.runs.whenIdle();
      expect(await cutOff()).toBe(true);
    });

    it("reports a resumed run its server took down", async () => {
      const runner = scriptRunners(host);
      await postRun({ input: null, command: { resume: { "int-1": "yes" } } });
      await vi.waitFor(() => expect(runner.entered).toBe(1));
      await restart();
      expect(await cutOff()).toBe(true);
    });

    it("doesn't report a run the user stopped", async () => {
      await startRun();
      await host.runs.cancelAndWait("shared");
      await restart();
      expect(await cutOff()).toBe(false);
    });

    it("doesn't report a run the user stopped just before the server shut down", async () => {
      const runner = scriptRunners(host);
      const release = runner.hold();
      host.runs.start("shared", { messages: [] });
      await vi.waitFor(() => expect(runner.entered).toBe(1));
      host.runs.cancel("shared");
      const closed = host.close();
      setTimeout(release, 20);
      await closed;
      host = await AgentHost.create({ dataRoot, pluginsDir: false });
      expect(await cutOff()).toBe(false);
    });

    it.each<[string, RunInput]>([
      ["graph run", { graphInput: {} }],
      ["resumed graph run", { command: { interruptId: "int-1", decisions: [] } }],
    ])("records nothing for a %s", async (_label, input) => {
      if (!("graphInput" in input)) host.threadStore.create({ threadId: "shared", graphId: "g", title: "g" });
      const runner = scriptRunners(host);
      host.runs.start("shared", input);
      await vi.waitFor(() => expect(runner.entered).toBe(1));
      expect(host.threadActivity.hasOpenRun("shared")).toBe(false);
    });
  });

  it("leaves a thread untouched when the runtime refuses a stale answer", async () => {
    refuseResumes(host);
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
