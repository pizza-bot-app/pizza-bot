import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAppDatabase, type AppDatabase } from "@pizza-bot/storage";
import { numberEvidenceLines, type ThreadState } from "@pizza-bot/core";
import type { AgentHost } from "./agent-host.js";
import { GroundingJudge, type JudgeModel } from "./grounding-judge.js";
import { fakeJudge, supportAll, type Decide } from "./grounding-judge.test-support.js";
import { runsRoutes } from "./routes-runs.js";
import { RunManager, type StreamRunFn } from "./run-manager.js";

const THREAD = "t1";
const BODY = "Your contract renews on March 4, 2027 and includes two free swaps.";
/** Numbered as the ledger stores it: [1] the renewal, [2] the swaps. */
const LEDGER = "Agreement: renews March 4, 2027. Entitlements: two free swaps per year.";

const span = (text: string, evidenceId: string, lines = [1]) => ({
  arg: "body",
  text,
  cites: [{ evidenceId, lines }],
});

const refuting: Decide = () => ({ verdict: "unsupported", lines: [] });

describe("approval verdict trail", () => {
  let evidenceDir: string;
  let app: AppDatabase;
  let evidenceId: string;

  const record = (body: string, opts: { threadId?: string; breadcrumb?: string; truncated?: boolean; bytes?: number } = {}) =>
    app.evidence!.record({
      threadId: opts.threadId ?? THREAD,
      runId: "run_paused",
      toolRef: "mcp:mail:search",
      breadcrumb: opts.breadcrumb ?? "mcp:mail:search (query: renewal)",
      body: numberEvidenceLines(body),
      bytes: opts.bytes ?? body.length,
      truncated: opts.truncated ?? false,
    })!.id;

  beforeEach(() => {
    evidenceDir = mkdtempSync(join(tmpdir(), "approval-audit-"));
    app = openAppDatabase(":memory:", undefined, undefined, evidenceDir);
    evidenceId = record(LEDGER);
  });

  afterEach(() => {
    app.close();
    // Windows keeps directory handles briefly after the database closes.
    rmSync(evidenceDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const interruptValue = (args: unknown, extra: unknown[] = []) => ({
    actionRequests: [{ name: "mcp:mail:send", args }, ...extra],
    reviewConfigs: [{ allowedDecisions: ["approve", "edit", "reject"] }],
  });

  const pausedState = (value: unknown): ThreadState => ({
    threadId: THREAD,
    checkpointId: "chk1",
    values: { messages: [] },
    next: ["tools"],
    createdAt: "t0",
    awaitingInput: true,
    interrupts: [{ id: "approval-1", value }],
  });

  const accepts: StreamRunFn = async function* () {
    yield { namespace: [], mode: "values", data: { messages: [] } };
  };

  /** Drives the real runs route, so the audit runs where a decision lands. */
  const respond = async (
    value: unknown,
    resume: { interruptId: string; decisions: unknown[] },
    /** `null` is claim checking switched off. */
    judge: JudgeModel | null = fakeJudge(supportAll),
    { streamRun = accepts, getState = vi.fn(async () => pausedState(value)) } = {},
  ) => {
    const runs = new RunManager(streamRun);
    const groundingJudge = new GroundingJudge({ evidence: app.evidence, resolveJudge: async () => judge ?? undefined });
    const audits: Promise<unknown>[] = [];
    const audit = groundingJudge.audit.bind(groundingJudge);
    vi.spyOn(groundingJudge, "audit").mockImplementation((...input) => {
      const done = audit(...input);
      audits.push(done);
      return done;
    });
    const host = {
      runs,
      threadStore: { get: () => undefined },
      threadGraph: async () => ({ getState }),
      clearThreadAwaitingAction: async () => {},
      approvalVerdicts: app.approvalVerdicts,
      groundingJudge,
    } as unknown as AgentHost;
    const res = await runsRoutes(host).request(`/threads/${THREAD}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: { resume: { [resume.interruptId]: { decisions: resume.decisions } } } }),
    });
    const { run_id: runId } = (await res.json()) as { run_id: string };
    await runs.whenIdle();
    // The run never waits for the audit, so its record can land after the run ends.
    await Promise.all(audits);
    await new Promise((resolve) => setImmediate(resolve));
    return { status: res.status, runId, getState };
  };

  const approve = { interruptId: "approval-1", decisions: [{ decision: "approve" }] };

  it("records what the judge established when a reviewer approves", async () => {
    const args = {
      body: BODY,
      _grounding: [
        span("renews on March 4, 2027", evidenceId),
        span("includes two free swaps", evidenceId, [2]),
        span("waived the $12 fee", evidenceId),
      ],
    };

    const { status, runId } = await respond(interruptValue(args), approve);
    expect(status).toBe(200);

    const [verdict, ...rest] = app.approvalVerdicts.listByThread(THREAD);
    expect(rest).toEqual([]);
    expect(verdict).toMatchObject({
      threadId: THREAD,
      runId,
      interruptId: "approval-1",
      toolName: "mcp:mail:send",
      decision: "approve",
    });
    expect(verdict!.spans.map((s) => [s.text, s.tier])).toEqual([
      ["renews on March 4, 2027", "verifiable"],
      ["includes two free swaps", "verifiable"],
      // Quoted from the source, not from the draft, so it addresses nothing that was sent.
      ["waived the $12 fee", "unresolved"],
    ]);
  });

  it("keeps the judge, its verified support and the evidence identity behind a span", async () => {
    await respond(interruptValue({ body: BODY, _grounding: [span("two free swaps", evidenceId, [2])] }), approve);

    expect(app.approvalVerdicts.listByThread(THREAD)[0]?.spans[0]).toEqual({
      arg: "body",
      text: "two free swaps",
      cites: [
        {
          evidenceId,
          lines: [2],
          breadcrumb: "mcp:mail:search (query: renewal)",
          bytes: LEDGER.length,
          truncated: false,
        },
      ],
      tier: "verifiable",
      judge: "test:judge",
      support: [{ evidenceId, line: 2, text: "Entitlements: two free swaps per year." }],
    });
  });

  it("asserts a figure the cited entry never states without asking the judge", async () => {
    const judge = fakeJudge(supportAll);
    const args = { body: "The $12 fee is waived.", _grounding: [span("The $12 fee is waived", evidenceId)] };
    await respond(interruptValue(args), approve, judge);

    expect(app.approvalVerdicts.listByThread(THREAD)[0]?.spans[0]).toMatchObject({
      tier: "asserted",
      gap: { reason: "figures", tokens: ["$12"] },
    });
    expect(judge.calls).toBe(0);
  });

  it("records an accusation when the judge finds the cited entry contradicts the draft", async () => {
    const denialId = record("Fee schedule: the $12 swap fee is not waived on this plan.", {
      breadcrumb: "mcp:mail:search (query: fee)",
    });

    await respond(
      interruptValue({
        body: "I've waived the $12 swap fee.",
        _grounding: [span("I've waived the $12 swap fee", denialId)],
      }),
      approve,
      fakeJudge(refuting),
    );

    expect(app.approvalVerdicts.listByThread(THREAD)[0]?.spans[0]).toMatchObject({
      tier: "asserted",
      gap: { reason: "refuted" },
      cites: [{ breadcrumb: "mcp:mail:search (query: fee)" }],
    });
  });

  it("records nothing green when claim checking is off", async () => {
    await respond(
      interruptValue({ body: BODY, _grounding: [span("two free swaps", evidenceId, [2])] }),
      approve,
      null,
    );
    expect(app.approvalVerdicts.listByThread(THREAD)[0]?.spans[0]).toMatchObject({
      tier: "inconclusive",
      gap: { reason: "unjudged" },
    });
  });

  it("still records the approval when the judge cannot answer", async () => {
    const broken = fakeJudge(() => {
      throw new Error("provider down");
    });
    await respond(
      interruptValue({ body: BODY, _grounding: [span("two free swaps", evidenceId, [2])] }),
      approve,
      broken,
    );
    expect(app.approvalVerdicts.listByThread(THREAD)[0]?.spans[0]).toMatchObject({
      tier: "inconclusive",
      gap: { reason: "judge-error" },
      judge: "test:judge",
    });
  });

  it("rejects a citation of a line the clipped source never kept", async () => {
    const clippedId = record("Mailbox export, first page: renewal correspondence.", {
      bytes: 512_000,
      truncated: true,
    });

    await respond(
      interruptValue({
        body: "The renewal amount is $1,200.00.",
        _grounding: [span("renewal amount is $1,200.00", clippedId, [40])],
      }),
      approve,
    );

    expect(app.approvalVerdicts.listByThread(THREAD)[0]?.spans[0]).toMatchObject({
      tier: "asserted",
      gap: { reason: "bad-lines" },
      cites: [{ truncated: true }],
    });
  });

  it("records a sentence that joins two lookups, with both sources' identities", async () => {
    const refundId = record("Refund RF-2210 issued for the duplicate charge.", { breadcrumb: "billing refund" });
    const text = "renews on March 4, 2027 and refund RF-2210 was issued";
    await respond(
      interruptValue({
        body: `Your contract ${text}.`,
        _grounding: [{ arg: "body", text, cites: [{ evidenceId, lines: [1] }, { evidenceId: refundId, lines: [1] }] }],
      }),
      approve,
    );

    const [recorded] = app.approvalVerdicts.listByThread(THREAD)[0]!.spans;
    expect(recorded?.tier).toBe("verifiable");
    expect(recorded?.cites.map((c) => c.breadcrumb)).toEqual(["mcp:mail:search (query: renewal)", "billing refund"]);
    expect(recorded?.support?.map((l) => l.evidenceId)).toEqual([evidenceId, refundId]);
  });

  it("will not read another thread's evidence as a source", async () => {
    const foreign = record(LEDGER, { threadId: "t2", breadcrumb: "other thread" });

    await respond(interruptValue({ body: BODY, _grounding: [span("two free swaps", foreign, [2])] }), approve);

    expect(app.approvalVerdicts.listByThread(THREAD)[0]?.spans[0]).toMatchObject({
      tier: "asserted",
      gap: { reason: "no-entry" },
    });
  });

  it("re-audits an edit against the text that ships, not the draft it replaced", async () => {
    const drafted = {
      body: BODY,
      _grounding: [span("renews on March 4, 2027", evidenceId), span("includes two free swaps", evidenceId, [2])],
    };
    const edited = { ...drafted, body: "Your contract renews on March 4, 2027. Swap terms are attached." };

    await respond(interruptValue(drafted), {
      interruptId: "approval-1",
      decisions: [{ decision: "edit", editedArgs: edited, editedName: "mcp:mail:send" }],
    });

    const verdict = app.approvalVerdicts.listByThread(THREAD)[0];
    expect(verdict?.decision).toBe("edit");
    expect(verdict?.spans.map((s) => [s.text, s.tier])).toEqual([
      ["renews on March 4, 2027", "verifiable"],
      // The reviewer edited the clause away, so the citation addresses nothing.
      ["includes two free swaps", "unresolved"],
    ]);
  });

  it("keeps the dispatched arguments, minus the citations that are not content", async () => {
    await respond(
      interruptValue({ to: "someone@example.test", body: BODY, _grounding: [span("two free swaps", evidenceId, [2])] }),
      approve,
    );

    expect(app.approvalVerdicts.listByThread(THREAD)[0]?.args).toEqual({
      to: "someone@example.test",
      body: BODY,
    });
  });

  it("keeps the edited text, not the draft the reviewer replaced", async () => {
    const drafted = { body: BODY, _grounding: [span("renews on March 4, 2027", evidenceId)] };
    const shipped = "Your contract renews on March 4, 2027. Swap terms are attached.";

    await respond(interruptValue(drafted), {
      interruptId: "approval-1",
      decisions: [{ decision: "edit", editedArgs: { ...drafted, body: shipped }, editedName: "mcp:mail:send" }],
    });

    expect(app.approvalVerdicts.listByThread(THREAD)[0]?.args).toEqual({ body: shipped });
  });

  it("records nothing on a reject, and does not even read the paused state", async () => {
    const { getState } = await respond(
      interruptValue({ body: BODY, _grounding: [span("two free swaps", evidenceId, [2])] }),
      { interruptId: "approval-1", decisions: [{ decision: "reject", message: "no" }] },
    );

    expect(getState).not.toHaveBeenCalled();
    expect(app.approvalVerdicts.listByThread(THREAD)).toEqual([]);
  });

  it("records one row per approved call in a batch", async () => {
    const args = { body: BODY, _grounding: [span("two free swaps", evidenceId, [2])] };
    await respond(interruptValue(args, [{ name: "mcp:mail:send", args: { body: "No citations here." } }]), {
      interruptId: "approval-1",
      decisions: [{ decision: "approve" }, { decision: "approve" }],
    });

    const verdicts = app.approvalVerdicts.listByThread(THREAD);
    expect(verdicts.map((v) => v.verdictId).sort()).toEqual(["approval-1#0", "approval-1#1"]);
    expect(verdicts.find((v) => v.verdictId === "approval-1#1")?.spans).toEqual([]);
  });

  it("leaves no record when the resume names an interrupt the thread is not holding", async () => {
    await respond(interruptValue({ body: BODY, _grounding: [span("two free swaps", evidenceId, [2])] }), {
      interruptId: "approval-stale",
      decisions: [{ decision: "approve" }],
    });

    expect(app.approvalVerdicts.listByThread(THREAD)).toEqual([]);
  });

  it("leaves no record when the runtime refuses the answer", async () => {
    await respond(interruptValue({ body: BODY }), approve, undefined, {
      // eslint-disable-next-line require-yield
      streamRun: async function* () {
        throw new Error("no longer pending");
      },
    });

    expect(app.approvalVerdicts.listByThread(THREAD)).toEqual([]);
  });

  it("still runs the approval when the paused state cannot be read", async () => {
    const streamRun = vi.fn(accepts);
    const { status } = await respond(interruptValue({ body: BODY }), approve, undefined, {
      streamRun,
      getState: vi.fn(async () => {
        throw new Error("checkpoint unavailable");
      }),
    });

    expect(status).toBe(200);
    expect(streamRun).toHaveBeenCalledOnce();
    expect(app.approvalVerdicts.listByThread(THREAD)).toEqual([]);
  });
});
