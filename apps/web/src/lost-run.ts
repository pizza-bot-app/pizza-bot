/** Recovery for a run the server no longer holds: it restarted, or dropped the ended run's buffer. */

/** The orchestrator's pending error for a lost run; `cutOff` is unset until the thread is read again. */
export interface LostRun {
  error: unknown;
  cutOff?: boolean;
}

export const CUT_OFF_RUN_MESSAGE = "This run was cut off before it finished. The server may have restarted.";

/** Only a run the server created can be lost; a 404 without one is a failed submit. */
export function isLostRun(error: unknown, run: { run_id?: string } | undefined): boolean {
  return run?.run_id !== undefined && (error as { status?: unknown } | null)?.status === 404;
}

/** The thread is being read again; what it holds, such as a pending approval, isn't known yet. */
export function isReadingLostRun(lost: LostRun | undefined): boolean {
  return lost !== undefined && lost.cutOff === undefined;
}

/** Reads the thread again and reports whether its checkpoint still has work left. */
export async function readCutOff(
  orchestrator: {
    hydrate(threadId: string): Promise<unknown>;
    readonly hydrationPromise: Promise<unknown>;
    readonly historyData: { data?: unknown; error?: unknown };
    readonly interrupts: ReadonlyArray<{ id?: string }>;
  },
  threadId: string,
): Promise<boolean> {
  let load = orchestrator.hydrate(threadId);
  await load;
  // The thread watcher can start another load over this one, and interrupts stay hidden until it settles.
  while (load !== orchestrator.hydrationPromise) {
    load = orchestrator.hydrationPromise;
    await load;
  }
  const { data, error } = orchestrator.historyData;
  if (error !== undefined && error !== null) return true;
  const head = (data as Array<{ next?: unknown[] }> | null | undefined)?.[0];
  // The SDK stands in an interrupt without an id for a graph that merely stopped partway.
  const answerable = orchestrator.interrupts.some((interrupt) => interrupt.id !== undefined);
  return (head?.next?.length ?? 0) > 0 && !answerable;
}
