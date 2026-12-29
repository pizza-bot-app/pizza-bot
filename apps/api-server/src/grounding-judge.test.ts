import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAppDatabase, type AppDatabase } from "@pizza-bot/storage";
import { JUDGE_BATCH, numberEvidenceLines, type ThreadState } from "@pizza-bot/core";
import { GroundingJudge, type DecisionJudge, type JudgeModel } from "./grounding-judge.js";
import { fakeDecisionJudge, fakeJudge, supportAll } from "./grounding-judge.test-support.js";

const THREAD = "t1";
const LEDGER = "Plan: Standard. Renewal: 2027-03-04. Two free swaps per year.";


describe("GroundingJudge", () => {
  let dir: string;
  let app: AppDatabase;
  let evidenceId: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "grounding-judge-"));
    app = openAppDatabase(":memory:", undefined, undefined, dir);
    evidenceId = app.evidence!.record({
      threadId: THREAD,
      runId: "r1",
      toolRef: "mcp:billing:account",
      breadcrumb: "billing account",
      body: numberEvidenceLines(LEDGER),
      bytes: LEDGER.length,
      truncated: false,
    })!.id;
  });

  afterEach(() => {
    app.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const judgeWith = (resolveJudge: () => Promise<JudgeModel | DecisionJudge | undefined>) =>
    new GroundingJudge({ evidence: app.evidence, resolveJudge });

  const args = (...claims: string[]) => ({
    body: claims.join(" "),
    // Every claim cites the whole ledger: [1] plan, [2] renewal, [3] swaps.
    _grounding: claims.map((text) => ({ arg: "body", text, cites: [{ evidenceId, lines: [1, 2, 3] }] })),
  });

  it("asks the judge once per claim, however often the claim is graded", async () => {
    const model = fakeJudge(supportAll);
    const judge = judgeWith(async () => model);
    const first = await judge.audit(THREAD, args("Your plan renews in 2027."));
    const again = await judge.audit(THREAD, { ...args("Your plan renews in 2027."), to: "x@example.test" });

    expect(first).toEqual(again);
    expect(first.judge).toBe("test:judge");
    expect(first.spans[0]?.tier).toBe("verifiable");
    expect(model.calls).toBe(1);
  });

  it("shares one in-flight judgement between a card and an approval that ask together", async () => {
    const model = fakeJudge(supportAll);
    const judge = judgeWith(async () => model);
    await Promise.all([
      judge.audit(THREAD, args("Your plan renews in 2027.")),
      judge.audit(THREAD, args("Your plan renews in 2027.")),
    ]);
    expect(model.calls).toBe(1);
  });

  it("asks again after a failure instead of pinning it", async () => {
    let fail = true;
    const model = fakeJudge((claim, source) => {
      if (fail) throw new Error("timeout");
      return supportAll(claim, source);
    });
    const judge = judgeWith(async () => model);
    const failed = await judge.audit(THREAD, args("Your plan renews in 2027."));
    fail = false;
    const retried = await judge.audit(THREAD, args("Your plan renews in 2027."));

    expect(failed.spans[0]?.gap).toEqual({ reason: "judge-error" });
    expect(retried.spans[0]?.tier).toBe("verifiable");
    expect(model.calls).toBe(2);
  });

  it("splits a large approval across several calls", async () => {
    const model = fakeJudge(supportAll);
    const claims = Array.from({ length: JUDGE_BATCH + 1 }, (_, i) => `Claim ${String.fromCharCode(97 + i)} renews in 2027.`);
    const { spans } = await judgeWith(async () => model).audit(THREAD, args(...claims));
    expect(spans.every((span) => span.tier === "verifiable")).toBe(true);
    expect(model.calls).toBe(2);
  });

  it("reports claims unchecked when no judge is configured", async () => {
    const { judge, spans } = await judgeWith(async () => undefined).audit(THREAD, args("Two free swaps."));
    expect(judge).toBeNull();
    expect(spans[0]).toMatchObject({ tier: "inconclusive", gap: { reason: "unjudged" } });
  });

  it("reports a judge that cannot be built as a failed judgement, not as checking switched off", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { judge, spans } = await judgeWith(async () => {
      throw new Error("no credentials");
    }).audit(THREAD, args("Two free swaps."));
    expect(judge).toBe("unavailable");
    expect(spans[0]).toMatchObject({ tier: "inconclusive", gap: { reason: "judge-error" } });
    error.mockRestore();
  });

  it("grades every action of a pending interrupt in order, and nothing for one it is not holding", async () => {
    const model = fakeJudge(supportAll);
    const judge = judgeWith(async () => model);
    const state: ThreadState = {
      threadId: THREAD,
      checkpointId: "c1",
      values: { messages: [] },
      next: ["tools"],
      createdAt: "t0",
      awaitingInput: true,
      interrupts: [
        {
          id: "approval-1",
          value: {
            actionRequests: [
              { name: "mcp:mail:send", args: args("Two free swaps.") },
              { name: "mcp:mail:send", args: { body: "Nothing cited." } },
            ],
            reviewConfigs: [{ allowedDecisions: ["approve"] }],
          },
        },
      ],
    };

    const audits = await judge.auditInterrupt(THREAD, state, "approval-1");
    expect(audits?.map((audit) => audit.spans.map((s) => s.tier))).toEqual([["verifiable"], []]);
    expect(await judge.auditInterrupt(THREAD, state, "approval-gone")).toBeUndefined();
  });

  describe("with a decision model", () => {
    const noul = (value: number) => ({ type: "noul" as const, noul: value });
    const refusal = { type: "refusal" as const };

    it("scores each claim on its own and grades by margin", async () => {
      const scores: Record<string, number> = { "Renews in 2027.": 0.9, "Plan is Premium.": 0.1, "Two free swaps.": 0.6 };
      const decider = fakeDecisionJudge((claim) => noul(scores[claim]!));
      const { judge, spans } = await judgeWith(async () => decider).audit(THREAD, args(...Object.keys(scores)));

      expect(judge).toBe("test:decider");
      expect(spans.map((span) => [span.tier, span.gap?.reason, span.judge])).toEqual([
        ["verifiable", undefined, "test:decider"],
        ["asserted", "refuted", "test:decider"],
        ["inconclusive", "unclear", "test:decider"],
      ]);
      expect(spans[0]?.support).toHaveLength(3);
      expect(decider.calls).toBe(3);
    });

    it("does not trust a high score when the cited lines miss a number the claim states", async () => {
      const { spans } = await judgeWith(async () => fakeDecisionJudge(() => noul(0.99))).audit(THREAD, args("You have 9 free swaps."));
      expect(spans[0]?.tier).not.toBe("verifiable");
    });

    it("sends only the claims it could not score to the fallback, in one call, and records who graded", async () => {
      const chat = fakeJudge(supportAll, "test:small");
      const resolveFallback = vi.fn(async () => chat);
      const decider = fakeDecisionJudge((claim) => (claim.startsWith("Renews") ? noul(0.9) : refusal), resolveFallback);
      const judge = judgeWith(async () => decider);
      const claims = args("Renews in 2027.", "Two free swaps.", "Plan is Standard.");
      const { spans } = await judge.audit(THREAD, claims);

      expect(spans.map((span) => [span.tier, span.judge])).toEqual([
        ["verifiable", "test:decider"],
        ["verifiable", "test:small"],
        ["verifiable", "test:small"],
      ]);
      expect(chat.calls).toBe(1);
      expect((await judge.audit(THREAD, claims)).spans).toEqual(spans);
      expect([decider.calls, chat.calls]).toEqual([3, 1]);
    });

    it("never asks for the fallback over a claim the model scored, even an unclear one", async () => {
      const resolveFallback = vi.fn(async () => fakeJudge(supportAll));
      await judgeWith(async () => fakeDecisionJudge(() => noul(0.5), resolveFallback)).audit(THREAD, args("Two free swaps."));
      expect(resolveFallback).not.toHaveBeenCalled();
    });

    it("leaves a claim unchecked when neither model can grade it, and asks again next time", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const decider = fakeDecisionJudge(
        () => {
          throw new Error("down");
        },
        async () => undefined,
      );
      const judge = judgeWith(async () => decider);
      expect((await judge.audit(THREAD, args("Two free swaps."))).spans[0]).toMatchObject({
        tier: "inconclusive",
        gap: { reason: "judge-error" },
      });
      await judge.audit(THREAD, args("Two free swaps."));
      expect(decider.calls).toBe(2);
      error.mockRestore();
    });

    it("bounds how many claims are in flight", async () => {
      const decider = fakeDecisionJudge(() => noul(0.9));
      const claims = Array.from({ length: 11 }, (_, i) => `Claim ${String.fromCharCode(97 + i)} renews in 2027.`);
      await judgeWith(async () => decider).audit(THREAD, args(...claims));
      expect(decider.calls).toBe(11);
      expect(decider.peak).toBe(4);
    });
  });
});
