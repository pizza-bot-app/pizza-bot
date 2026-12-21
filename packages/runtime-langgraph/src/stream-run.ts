/** Streams a thread run as LangGraph stream-mode chunks, every subgraph included. */
import type { RunOptions } from "@pizza-bot/core";
import { detachedFromCaller } from "./stream-protocol.js";

export const STREAM_RUN_MODES = ["values", "updates", "messages", "tools", "custom", "tasks", "checkpoints"] as const;
export type StreamRunMode = (typeof STREAM_RUN_MODES)[number];

/** `namespace` is empty for the root graph and `["tools:<id>", …]` inside a subagent or nested graph. */
export interface StreamRunChunk {
  namespace: string[];
  mode: StreamRunMode;
  data: unknown;
}

export interface StreamRunCapableGraph {
  stream(input: unknown, config: Record<string, unknown>): Promise<AsyncIterable<unknown>>;
}

export async function* streamRunChunks(
  graph: StreamRunCapableGraph,
  input: unknown,
  opts: RunOptions,
): AsyncIterable<StreamRunChunk> {
  yield* detachedFromCaller(chunksInRunContext(graph, input, opts));
}

async function* chunksInRunContext(
  graph: StreamRunCapableGraph,
  input: unknown,
  opts: RunOptions,
): AsyncIterable<StreamRunChunk> {
  const stream = await graph.stream(input, {
    configurable: { thread_id: opts.threadId, ...opts.configurable },
    streamMode: [...STREAM_RUN_MODES],
    subgraphs: true,
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  for await (const chunk of stream) {
    const [namespace, mode, data] = chunk as [string[], StreamRunMode, unknown];
    yield { namespace, mode, data };
  }
}
