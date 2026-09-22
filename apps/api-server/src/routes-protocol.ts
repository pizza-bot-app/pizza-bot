import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { AgentHost } from "./agent-host.js";
import type { ProtocolFilter } from "./protocol-run-manager.js";
import {
  type ProtocolCommand,
  dispatchProtocolCommand,
  graphRefusal,
  ProtocolCommandError,
  toProtocolState,
} from "./protocol-commands.js";
import { readJsonObject } from "./request-body.js";
import { streamSignal } from "./stream-signal.js";
import { approvalAuditor } from "./approval-audit.js";

const STREAM_HEARTBEAT_MS = 10_000;

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

export function protocolRoutes(host: AgentHost): Hono {
  const app = new Hono();
  const auditApproval = host.approvalVerdicts
    ? approvalAuditor({ verdicts: host.approvalVerdicts, evidence: host.evidence })
    : undefined;

  app.post("/threads/:thread_id/commands", async (c) => {
    const runs = host.protocolRuns;
    if (!runs) return c.json({ type: "error", id: null, error: "not_supported", message: "protocol seam disabled" }, 501);

    const threadId = c.req.param("thread_id");
    const body: unknown = await c.req.json().catch(() => undefined);
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      return c.json(
        { type: "error", id: null, error: "invalid_argument", message: "command body must be a JSON object" },
        400,
      );
    }
    const cmd = body as ProtocolCommand;
    // A Todo's work thread is the owner's log; the user steers it by commenting on the Todo.
    const thread = host.threadStore.get(threadId);
    // A work thread whose Todo moved on keeps its pause in the checkpoint; answering it would run the old owner.
    if (cmd.method === "input.respond" && thread?.background && !host.todoService.holdsWork(threadId)) {
      return c.json(
        {
          type: "error",
          id: cmd.id ?? null,
          error: "work_thread",
          message: "This Todo has moved on; its check-in no longer takes answers.",
        },
        409,
      );
    }
    if (cmd.method === "run.start" && thread?.background) {
      return c.json(
        {
          type: "error",
          id: cmd.id ?? null,
          error: "work_thread",
          message: "This is an agent's work on a Todo; comment on the Todo to steer it.",
        },
        409,
      );
    }
    try {
      const refusal = graphRefusal(cmd, thread?.graphId);
      if (refusal) return c.json({ type: "error", id: cmd.id ?? null, ...refusal }, 409);
      const outcome = await dispatchProtocolCommand({
        runs,
        threadId,
        command: cmd,
        stateReader: {
          getState: async (id) => {
            return (await host.threadGraph(id)).getState(id);
          },
        },
        approvalAuditor: auditApproval,
      });
      if (outcome.kind === "success") {
        if (cmd.method === "input.respond") {
          await host.clearThreadAwaitingAction(threadId, cmd.params?.response ?? cmd.params);
        }
        // The SDK waits for this acknowledgement before opening its event stream.
        return c.json({ type: "success", id: outcome.id, result: outcome.result });
      }
      if (outcome.kind === "cancellation_pending") {
        return c.json(
          {
            type: "error",
            id: outcome.id,
            error: "cancellation_pending",
            message: "run did not stop before the cancellation deadline",
          },
          409,
        );
      }
      if (outcome.kind === "unknown_command") {
        // The SDK reads an empty 2xx as "applied", so an unknown method must fail
        // loudly. 422 is on the SDK caller's no-retry list; 418 and 501 are not.
        return c.json(
          {
            type: "error",
            id: cmd.id ?? null,
            error: "unknown_command",
            message: `unknown command method ${JSON.stringify(outcome.method)}`,
          },
          422,
        );
      }
      // run.stop acknowledgement (stopped, or nothing to stop): the SDK treats
      // an empty 204 as applied.
      return c.body(null, 204);
    } catch (error) {
      if (error instanceof ProtocolCommandError) {
        return c.json(
          { type: "error", id: cmd.id ?? null, error: error.code, message: error.message },
          400,
        );
      }
      throw error;
    }
  });

  app.post("/threads/:thread_id/runs/:run_id/cancel", async (c) => {
    // SDK stop() uses this REST route rather than run.stop. Matching runId keeps
    // a delayed cancellation from aborting a replacement run on the same thread.
    const runs = host.protocolRuns;
    if (!runs) return c.json({ error: "protocol seam disabled" }, 501);
    const threadId = c.req.param("thread_id");
    const runId = c.req.param("run_id");
    const result = await runs.cancelAndWait(threadId, runId);
    if (result.accepted && !result.settled) {
      return c.json(
        { run_id: runId, status: "cancellation_pending", error: "run did not stop before the cancellation deadline" },
        409,
      );
    }
    return c.json({ run_id: runId, status: result.accepted ? "cancelled" : "no_run" });
  });

  app.post("/threads/:thread_id/stream/events", async (c) => {
    const runs = host.protocolRuns;
    if (!runs) return c.json({ error: "protocol seam disabled" }, 501);

    const threadId = c.req.param("thread_id");
    const body = await readJsonObject(c);
    const channels = body.channels ?? [];
    const namespaces = body.namespaces ?? [];
    if (!isStringArray(channels) || !Array.isArray(namespaces) || !namespaces.every(isStringArray)) {
      return c.json(
        { error: "invalid_argument", message: "channels must be string[] and namespaces string[][]" },
        400,
      );
    }
    const filter: ProtocolFilter = {
      channels,
      ...(namespaces.length > 0 ? { namespaces } : {}),
      ...(typeof body.depth === "number" ? { depth: body.depth } : {}),
      ...(typeof body.since === "number" ? { since: body.since } : {}),
    };

    c.header("X-Accel-Buffering", "no");
    return streamSSE(c, async (stream) => {
      const signal = streamSignal(c.req.raw, stream);
      const heartbeat = setInterval(() => {
        void stream.write(": heartbeat\n\n");
      }, STREAM_HEARTBEAT_MS);
      heartbeat.unref?.();
      try {
        for await (const ev of runs.observe(threadId, filter, signal)) {
          if (signal.aborted) break;
          // Both cursors carry the manager sequence used for reconnect replay.
          await stream.writeSSE({
            ...(typeof ev.seq === "number" ? { id: String(ev.seq) } : {}),
            data: JSON.stringify(ev),
          });
        }
      } finally {
        clearInterval(heartbeat);
      }
    });
  });

  app.get("/threads/:thread_id/state", async (c) => {
    await host.whenReady();
    const threadId = c.req.param("thread_id");
    const state = await (await host.threadGraph(threadId)).getState(threadId);
    return c.json({ ...toProtocolState(state), running: host.protocolRuns.isRunning(threadId) });
  });

  return app;
}
