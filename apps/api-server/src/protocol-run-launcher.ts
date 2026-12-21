import type { RunHandle, RunInput, RunOptions } from "@pizza-bot/core";
import type { ProtocolRunManager } from "./protocol-run-manager.js";
import type { RunManager } from "./run-manager.js";
import type { RunLauncher, RunScopedEvent } from "./trigger-service.js";
import type { Unsubscribe } from "./emitter.js";

export function protocolRunLauncher(runs: ProtocolRunManager): RunLauncher {
  return {
    start(threadId: string, input: RunInput, opts?: Partial<RunOptions>): RunHandle {
      const { runId } = runs.start(threadId, input, opts);
      return { runId, threadId, status: "running", startedAt: Date.now() };
    },
    isRunning: (threadId: string) => runs.isRunning(threadId),
    subscribe(listener: (evt: RunScopedEvent) => void): Unsubscribe {
      return runs.onEnd(({ runId, threadId, status }) => {
        listener({ runId, threadId, event: { type: "run-end", runId, status } });
      });
    },
  };
}

/** Launches onto the standard runs wire, where a client can join the run as it streams. */
export function standardRunLauncher(runs: RunManager): RunLauncher {
  return {
    start(threadId: string, input: RunInput, opts?: Partial<RunOptions>): RunHandle {
      const { signal: _signal, threadId: _threadId, ...rest } = opts ?? {};
      const { run_id } = runs.start(threadId, input, { ...rest, kwargs: { stream_mode: [], subgraphs: true } });
      return { runId: run_id, threadId, status: "running", startedAt: Date.now() };
    },
    isRunning: (threadId: string) => runs.isRunning(threadId),
    subscribe(listener: (evt: RunScopedEvent) => void): Unsubscribe {
      return runs.onEnd(({ runId, threadId, status }) => {
        listener({ runId, threadId, event: { type: "run-end", runId, status } });
      });
    },
  };
}
