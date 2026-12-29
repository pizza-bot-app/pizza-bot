/** The LangGraph standard runs wire the SDK's `StreamOrchestrator` speaks, over `RunManager`'s detached runs. */
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import type { ThreadState } from "@pizza-bot/core";
import type { AgentHost } from "./agent-host.js";
import { approvalAuditor, dispatchesAction } from "./approval-audit.js";
import { RunBusyError, type RunEvent, type RunRecord } from "./run-manager.js";
import { graphRunRefusal, parseRunRequest, RunRequestError } from "./run-request.js";
import { streamSignal } from "./stream-signal.js";

const STREAM_HEARTBEAT_MS = 10_000;
const RUN_EVENTS = new Set(["metadata", "error", "end"]);

export function runsRoutes(host: AgentHost): Hono {
  const app = new Hono();
  const auditApproval = approvalAuditor({ verdicts: host.approvalVerdicts, judge: host.groundingJudge });

  const createRun = async (c: Context): Promise<Response | { run: RunRecord; cancelOnDisconnect: boolean }> => {
    const threadId = c.req.param("thread_id")!;
    let request;
    try {
      request = parseRunRequest(await c.req.json().catch(() => undefined), threadId);
    } catch (error) {
      if (error instanceof RunRequestError) return c.json({ error: error.code, message: error.message }, error.status);
      throw error;
    }
    const resume = "command" in request.input ? request.input.command : undefined;
    const thread = host.threadStore.get(threadId);
    // A Todo's work thread is the owner's log; the user steers it by commenting on the Todo.
    if (thread?.background && !resume) {
      return c.json({ error: "work_thread", message: "This is an agent's work on a Todo; comment on the Todo to steer it." }, 409);
    }
    // A work thread whose Todo moved on keeps its pause in the checkpoint; answering it would run the old owner.
    if (thread?.background && !host.todoService.holdsWork(threadId)) {
      return c.json({ error: "work_thread", message: "This Todo has moved on; its check-in no longer takes answers." }, 409);
    }
    const refusal = graphRunRefusal(request, thread?.graphId);
    if (refusal) return c.json(refusal, 409);
    // The resume consumes the interrupt, so the drafted args must be read first.
    const audited = dispatchesAction(resume) ? { resume, state: await readPausedState(host, threadId) } : undefined;
    if (request.multitaskStrategy === "reject" && host.isThreadRunning(threadId)) {
      return c.json({ error: "busy", message: `Thread ${threadId} already has a run in progress.` }, 409);
    }
    let run: RunRecord;
    try {
      run = host.runs.start(threadId, request.input, {
        multitaskStrategy: request.multitaskStrategy,
        kwargs: request.kwargs,
        ...(request.configurable ? { configurable: request.configurable } : {}),
        ...(request.assistantId ? { assistantId: request.assistantId } : {}),
        ...(request.metadata ? { metadata: request.metadata } : {}),
        ...(resume
          ? {
              onResumeAccepted: () => {
                if (audited?.state) {
                  void auditApproval({ threadId, runId: run.run_id, resume: audited.resume, state: audited.state });
                }
                return host.clearThreadAwaitingAction(threadId, resume);
              },
            }
          : {}),
      });
    } catch (error) {
      if (error instanceof RunBusyError) return c.json({ error: "busy", message: error.message }, 409);
      return c.json({ error: "thread_unavailable", message: error instanceof Error ? error.message : String(error) }, 409);
    }
    c.header("Content-Location", runPath(threadId, run.run_id));
    return { run, cancelOnDisconnect: request.cancelOnDisconnect };
  };

  app.post("/threads/:thread_id/runs", async (c) => {
    const created = await createRun(c);
    if (created instanceof Response) return created;
    return c.json(created.run);
  });

  app.post("/threads/:thread_id/runs/stream", async (c) => {
    const created = await createRun(c);
    if (created instanceof Response) return created;
    const { run, cancelOnDisconnect } = created;
    c.header("Location", `${runPath(run.thread_id, run.run_id)}/stream`);
    return streamRun(c, host, run, "-1", undefined, cancelOnDisconnect);
  });

  app.get("/threads/:thread_id/runs", (c) => {
    const status = c.req.query("status");
    const offset = nonNegativeInt(c.req.query("offset"), 0);
    const limit = nonNegativeInt(c.req.query("limit"), 10);
    const select = c.req.queries("select");
    const runs = host.runs
      .list(c.req.param("thread_id"))
      .filter((run) => !status || run.status === status)
      .slice(offset, offset + limit);
    return c.json(select?.length ? runs.map((run) => pick(run, select)) : runs);
  });

  app.get("/threads/:thread_id/runs/:run_id", (c) => {
    const run = host.runs.get(c.req.param("thread_id"), c.req.param("run_id"));
    return run ? c.json(run) : c.json({ error: "not_found", message: "Run not found" }, 404);
  });

  app.get("/threads/:thread_id/runs/:run_id/stream", (c) => {
    const threadId = c.req.param("thread_id");
    const run = host.runs.get(threadId, c.req.param("run_id"));
    if (!run) return c.json({ error: "not_found", message: "Run not found" }, 404);
    c.header("Content-Location", runPath(threadId, run.run_id));
    const modes = c.req.queries("stream_mode");
    const cancelOnDisconnect = ["1", "true"].includes(c.req.query("cancel_on_disconnect") ?? "");
    return streamRun(c, host, run, c.req.header("Last-Event-ID") || undefined, modes, cancelOnDisconnect);
  });

  // Matching runId keeps a late cancel from aborting a replacement run.
  app.post("/threads/:thread_id/runs/:run_id/cancel", async (c) => {
    const threadId = c.req.param("thread_id");
    const runId = c.req.param("run_id");
    if (!host.runs.get(threadId, runId)) return c.json({ run_id: runId, status: "no_run" });
    const wait = ["1", "true"].includes(c.req.query("wait") ?? "");
    if (!wait) {
      return c.json({ run_id: runId, status: host.runs.cancel(threadId, runId) ? "cancelling" : "no_run" }, 202);
    }
    const result = await host.runs.cancelAndWait(threadId, runId);
    if (result.accepted && !result.settled) {
      return c.json(
        { run_id: runId, status: "cancellation_pending", error: "run did not stop before the cancellation deadline" },
        409,
      );
    }
    return c.json({ run_id: runId, status: result.accepted ? "cancelled" : "no_run" });
  });

  // Only lifecycle events (`metadata`, `interrupts`, `gap`) travel on the thread stream.
  app.get("/threads/:thread_id/stream", (c) => {
    const threadId = c.req.param("thread_id");
    const modes = [...(c.req.queries("stream_mode") ?? []), ...(c.req.query("stream_modes")?.split(",") ?? [])]
      .filter(Boolean);
    if (modes.some((mode) => mode !== "lifecycle")) {
      return c.json({ error: "unsupported_stream_mode", message: "the thread stream carries only lifecycle events" }, 422);
    }
    const url = new URL(c.req.url);
    c.header("Location", `/threads/${encodeURIComponent(threadId)}/stream${url.search}`);
    c.header("X-Accel-Buffering", "no");
    const lastEventId = c.req.header("Last-Event-ID") || undefined;
    return streamSSE(c, async (stream) => {
      const signal = streamSignal(c.req.raw, stream);
      const heartbeat = startHeartbeat(stream);
      try {
        for await (const event of host.runs.followThread(threadId, { lastEventId, signal })) {
          await stream.writeSSE({ ...(event.id !== undefined ? { id: event.id } : {}), event: event.event, data: event.data });
        }
      } finally {
        clearInterval(heartbeat);
      }
    });
  });

  return app;
}

/** An unreadable thread loses its audit, never the reviewer's decision. */
async function readPausedState(host: AgentHost, threadId: string): Promise<ThreadState | undefined> {
  try {
    return await (await host.threadGraph(threadId)).getState(threadId);
  } catch (err) {
    console.error("[grounding] could not read the paused thread to audit its approval:", err);
    return undefined;
  }
}

function streamRun(
  c: Context,
  host: AgentHost,
  run: RunRecord,
  lastEventId: string | undefined,
  requestedModes: string[] | undefined,
  cancelOnDisconnect: boolean,
): Response {
  const modes = requestedModes?.length ? requestedModes : streamModesOf(run);
  const subgraphs = run.kwargs.subgraphs === true;
  c.header("X-Accel-Buffering", "no");
  return streamSSE(c, async (stream) => {
    const signal = streamSignal(c.req.raw, stream);
    const heartbeat = startHeartbeat(stream);
    try {
      const events = host.runs.join(run.thread_id, run.run_id, { ...(lastEventId ? { lastEventId } : {}), signal });
      for await (const event of events ?? []) {
        const name = wireEventName(event, modes, subgraphs);
        if (name === undefined) continue;
        await stream.writeSSE({ ...(event.id !== undefined ? { id: event.id } : {}), event: name, data: event.data });
      }
    } finally {
      clearInterval(heartbeat);
      if (cancelOnDisconnect && signal.aborted) host.runs.cancel(run.thread_id, run.run_id);
    }
  });
}

/** The SSE event name a joiner sees, `<mode>|<namespace…>` for subgraph output; undefined to skip. */
export function wireEventName(event: RunEvent, modes: readonly string[], subgraphs: boolean): string | undefined {
  if (RUN_EVENTS.has(event.event)) return event.event;
  if (event.namespace.length > 0 && !subgraphs) return undefined;
  const wanted =
    modes.length === 0 ||
    modes.includes(event.event) ||
    (event.event === "messages" && modes.includes("messages-tuple"));
  if (!wanted) return undefined;
  return event.namespace.length > 0 ? `${event.event}|${event.namespace.join("|")}` : event.event;
}

function streamModesOf(run: RunRecord): string[] {
  const modes = run.kwargs.stream_mode;
  return Array.isArray(modes) ? modes.filter((mode): mode is string => typeof mode === "string") : [];
}

function startHeartbeat(stream: { write(text: string): Promise<unknown> }): ReturnType<typeof setInterval> {
  const heartbeat = setInterval(() => {
    void stream.write(": heartbeat\n\n");
  }, STREAM_HEARTBEAT_MS);
  heartbeat.unref?.();
  return heartbeat;
}

function runPath(threadId: string, runId: string): string {
  return `/threads/${encodeURIComponent(threadId)}/runs/${encodeURIComponent(runId)}`;
}

function nonNegativeInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function pick(run: RunRecord, keys: string[]): Partial<RunRecord> {
  return Object.fromEntries(Object.entries(run).filter(([key]) => keys.includes(key)));
}
