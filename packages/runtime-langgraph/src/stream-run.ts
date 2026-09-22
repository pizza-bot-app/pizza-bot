/** Streams a thread run as LangGraph stream-mode chunks, every subgraph included. */
import { AsyncLocalStorageProviderSingleton } from "@langchain/core/singletons";
import type { RunOptions } from "@pizza-bot/core";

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
  opts: RunOptions & { recursionLimit?: number },
): AsyncIterable<StreamRunChunk> {
  yield* detachedFromCaller(chunksInRunContext(graph, input, opts));
}

async function* chunksInRunContext(
  graph: StreamRunCapableGraph,
  input: unknown,
  opts: RunOptions & { recursionLimit?: number },
): AsyncIterable<StreamRunChunk> {
  const stream = await graph.stream(input, {
    // `run_id` is what scopes a run's evidence ledger inside tool middleware.
    configurable: {
      thread_id: opts.threadId,
      ...(opts.runId ? { run_id: opts.runId } : {}),
      ...opts.configurable,
    },
    streamMode: [...STREAM_RUN_MODES],
    subgraphs: true,
    ...(opts.recursionLimit !== undefined ? { recursionLimit: opts.recursionLimit } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  for await (const chunk of stream) {
    const [namespace, mode, data] = chunk as [string[], StreamRunMode, unknown];
    yield { namespace, mode, data };
  }
}

/**
 * A run started from inside another run's tool (the orchestrator assigning a Todo) would otherwise inherit the
 * caller's async-local config and checkpoint under its tool namespace, not its own thread's root.
 */
export async function* detachedFromCaller<T>(source: AsyncIterable<T>): AsyncIterable<T> {
  const events = source[Symbol.asyncIterator]();
  const detached = AsyncLocalStorageProviderSingleton.getInstance();
  try {
    for (;;) {
      const next = await detached.run(undefined, () => events.next());
      if (next.done) return;
      yield next.value;
    }
  } finally {
    await detached.run(undefined, () => events.return?.());
  }
}
