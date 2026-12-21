import { toRunInput } from "./input.js";
import type { RunInput, RunOptions, ThreadState } from "@pizza-bot/core";
import { RunRequestError, resumeCommand } from "./run-request.js";
import { toProtocolState } from "./thread-state-wire.js";

export { toProtocolState };
import type { ProtocolRunManager } from "./protocol-run-manager.js";

export interface ProtocolCommand {
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

interface StateReader {
  getState(threadId: string): Promise<ThreadState>;
}

export type ProtocolCommandOutcome =
  | { kind: "success"; id: number; result: Record<string, unknown> }
  | { kind: "no_content" }
  | { kind: "cancellation_pending"; id: number }
  | { kind: "unknown_command"; method: string };

export { RunRequestError as ProtocolCommandError };

export async function dispatchProtocolCommand(opts: {
  runs: ProtocolRunManager;
  stateReader: StateReader;
  threadId: string;
  command: ProtocolCommand;
}): Promise<ProtocolCommandOutcome> {
  const { runs, stateReader, threadId, command } = opts;
  assertThreadAuthority(command.params, threadId);

  switch (command.method) {
    case "run.start": {
      const handle = runs.start(
        threadId,
        runStartInput(command.params),
        runOptsFromCommand(command.params),
      );
      return { kind: "success", id: command.id, result: { run_id: handle.runId } };
    }
    case "input.respond": {
      const handle = runs.start(
        threadId,
        inputRespondInput(command.params),
        runOptsFromCommand(command.params),
      );
      return { kind: "success", id: command.id, result: { run_id: handle.runId } };
    }
    case "run.stop": {
      const result = await runs.cancelAndWait(threadId);
      return result.accepted && !result.settled
        ? { kind: "cancellation_pending", id: command.id }
        : { kind: "no_content" };
    }
    case "state.get": {
      const state = await stateReader.getState(threadId);
      return {
        kind: "success",
        id: command.id,
        result: toProtocolState(state),
      };
    }
    default:
      return { kind: "unknown_command", method: String(command.method) };
  }
}

export function assertThreadAuthority(
  params: Record<string, unknown> | undefined,
  threadId: string,
): void {
  const cfg = (params?.config as { configurable?: { thread_id?: unknown } } | undefined)?.configurable;
  const configuredThreadId = cfg?.thread_id;
  if (configuredThreadId !== undefined && configuredThreadId !== threadId) {
    throw new RunRequestError(
      "thread_id_mismatch",
      `configurable.thread_id must match URL thread ${threadId}`,
    );
  }
}

export function runOptsFromCommand(params: Record<string, unknown> | undefined): Partial<RunOptions> {
  const configurable = (params?.config as { configurable?: Record<string, unknown> } | undefined)?.configurable;
  if (!configurable) return {};
  const { thread_id: _threadId, ...rest } = configurable;
  return Object.keys(rest).length > 0 ? { configurable: rest } : {};
}

/** Why a command cannot run on this thread, given the graph the thread runs (if any). */
export function graphRefusal(
  command: ProtocolCommand,
  threadGraphId: string | undefined,
): { error: string; message: string } | undefined {
  if (command.method !== "run.start" && command.method !== "input.respond") return undefined;
  const requested = runOptsFromCommand(command.params).configurable?.graph_id;
  if (typeof requested === "string" && requested.length > 0 && requested !== threadGraphId) {
    return {
      error: "graph_mismatch",
      message: `This thread does not run graph ${requested}; start a graph run with POST /graphs/:id/runs or POST /plugins/:plugin/graphs/:id/runs.`,
    };
  }
  if (threadGraphId && command.method === "run.start" && "messages" in runStartInput(command.params)) {
    return {
      error: "graph_thread",
      message: "This thread is a graph run and takes no chat messages; answer its pauses with input.respond.",
    };
  }
  return undefined;
}

export function runStartInput(params: Record<string, unknown> | undefined): RunInput {
  const input = toRunInput({ input: params?.input, ...params });
  return "command" in input ? { command: resumeCommand(input.command, "run.start command") } : input;
}

export function inputRespondInput(params: Record<string, unknown> | undefined): RunInput {
  // SDK respond() places the resume command in response; a bare approval command is also accepted.
  const resume = params?.response === undefined ? params : params.response;
  return { command: resumeCommand(resume, "input.respond params.response") };
}

