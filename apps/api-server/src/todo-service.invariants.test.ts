/**
 * Randomized event sequences against the Todo wake and ownership invariants in
 * docs/ARCHITECTURE.md, checked against an independent model of what each owner still owes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openAppDatabase, type AppDatabase } from "@pizza-bot/storage";
import type { RunHandle, TriggerOccurrence } from "@pizza-bot/core";
import { TodoRefusal, TodoService, type AgentStatus } from "./todo-service.js";

const AGENTS: Record<string, AgentStatus> = {
  researcher: { name: "Researcher", description: "Finds sources.", ready: true },
  booker: { name: "Booker", description: "Books travel.", ready: true },
};
const MINUTE = 60_000;
const START = Date.parse("2026-11-26T12:00:00.000Z");

/** Mulberry32: a small seeded generator, so a failing seed replays exactly. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Something the owner has not yet seen; `retried` once a cut-off check-in claimed it. */
interface Owed {
  kind: "assigned" | "comment" | "reopened" | "follow-up";
  retried: boolean;
}

interface Model {
  owed: Owed[];
  /** Claims of the newest check-in, returned to `owed` once if it is cut off. */
  claimed: Owed[] | undefined;
  cutOff: boolean;
  snoozeDue?: number | undefined;
  /** Whether a cut-off check-in already claimed the current snooze. */
  snoozeRetried: boolean;
}

const open: AppDatabase[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
});

afterEach(() => {
  vi.useRealTimers();
  for (const appDb of open.splice(0)) appDb.close();
});

function simulate(seed: number, steps: number): string[] {
  const rand = random(seed);
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
  const log: string[] = [];
  // Recorded rather than thrown at once: the service's wake catches errors from a launch.
  const violations: string[] = [];
  const fail = (message: string) => {
    violations.push(message);
    throw new Error(`seed ${seed}: ${message}\n${log.join("\n")}`);
  };

  const appDb = openAppDatabase(":memory:");
  open.push(appDb);
  const running = new Set<string>();
  const threads = new Set<string>();
  let automations = true;
  let counter = 0;
  const model: Model = { owed: [], claimed: undefined, cutOff: false, snoozeRetried: false };

  const service: TodoService = new TodoService({
    todos: appDb.todos,
    threads: appDb.threadStore,
    triggers: appDb.triggers,
    scheduler: () => ({
      reload: () => true,
      nextRunAt: () => undefined,
      runNow: (id, reason = "manual"): { handle: RunHandle } | undefined => launch(id, reason),
    }),
    isRunning: (threadId) => running.has(threadId),
    cancelRun: (threadId) => {
      running.delete(threadId);
    },
    automationsEnabled: () => automations,
    agentStatus: (id) => AGENTS[id],
    readyAgents: () => Object.entries(AGENTS).map(([id, a]) => ({ id, ...a })),
    announce: () => {},
    readMessages: async () => [],
    deleteThreads: () => {},
    timezone: "UTC",
    newThreadId: () => `th-${counter++}`,
  });
  const todo = service.create({ title: "Compare flights" });

  const current = () => service.get(todo.id)!;
  const waiting = () => {
    const threadId = current().backgroundThreadId;
    return !!threadId && !!appDb.threadStore.get(threadId)?.awaitingAction;
  };
  const busy = () => {
    const threadId = current().backgroundThreadId;
    return !!threadId && (running.has(threadId) || waiting());
  };
  const due = () => (model.snoozeDue !== undefined && model.snoozeDue <= Date.now() ? model.snoozeDue : undefined);

  function launch(triggerId: string, reason: string): { handle: RunHandle } | undefined {
    const before = current();
    const wasBusy = busy();
    const resolved = service.resolveCheckIn(appDb.triggers.get(triggerId)!, { reason } as TriggerOccurrence);
    if ("skip" in resolved) return undefined;
    if (wasBusy) fail(`launched a ${reason} check-in while the owner was busy`);
    if (before.completed) fail(`launched a ${reason} check-in on a completed Todo`);
    if (reason !== "cron" && model.owed.length === 0 && due() === undefined) {
      fail(`launched a ${reason} check-in with nothing owed`);
    }
    log.push(`  -> check-in (${reason}) on ${resolved.threadId}`);
    running.add(resolved.threadId);
    threads.add(resolved.threadId);
    model.claimed = model.owed;
    if (due() !== undefined) model.claimed = [...model.claimed, { kind: "follow-up", retried: model.snoozeRetried }];
    model.owed = [];
    model.snoozeDue = due() === undefined ? model.snoozeDue : undefined;
    model.cutOff = false;
    return { handle: { runId: `run-${counter}`, threadId: resolved.threadId, status: "running", startedAt: 0 } };
  }

  // The model is updated before each service call, which may launch a check-in synchronously.
  const owe = (kind: Owed["kind"]) => model.owed.push({ kind, retried: false });
  const snoozeUntil = (until: number | undefined) => {
    model.snoozeDue = until;
    model.snoozeRetried = false;
  };
  const drop = () => {
    model.owed = [];
    model.claimed = undefined;
  };
  const runningThread = () => {
    const threadId = current().backgroundThreadId;
    return threadId && running.has(threadId) ? threadId : undefined;
  };

  const actions: Record<string, () => void> = {
    comment: () => {
      const refused = waiting();
      if (!refused && current().owner && !current().completed) owe("comment");
      try {
        service.comment(todo.id, "Prefer mornings.");
        if (refused) fail("accepted a comment while the owner waits");
      } catch (error) {
        if (!(error instanceof TodoRefusal) || !refused) throw error;
      }
    },
    complete: () => {
      if (current().completed) return;
      drop();
      service.update(todo.id, { completed: true });
    },
    reopen: () => {
      if (!current().completed) return;
      drop();
      if (current().owner) owe("reopened");
      service.update(todo.id, { completed: false });
    },
    assign: () => {
      const owner = pick(["researcher", "booker", null] as const);
      if (owner === (current().owner ?? null)) return;
      drop();
      snoozeUntil(undefined);
      if (owner && !current().completed) owe("assigned");
      void service.assign(todo.id, { owner });
    },
    snooze: () => {
      if (!current().owner || current().completed) return;
      const until = Date.now() + (1 + Math.floor(rand() * 90)) * MINUTE;
      snoozeUntil(until);
      void service.assign(todo.id, { snoozedUntil: new Date(until).toISOString() });
    },
    finish: () => {
      const threadId = runningThread();
      if (!threadId) return;
      running.delete(threadId);
      model.claimed = undefined;
      service.runEnded(threadId);
    },
    fail: () => {
      const threadId = runningThread();
      if (!threadId) return;
      running.delete(threadId);
      model.claimed = undefined;
      service.recordFailure(threadId, "The model is unavailable.");
      service.runEnded(threadId);
    },
    pause: () => {
      const threadId = runningThread();
      if (!threadId) return;
      running.delete(threadId);
      appDb.threadStore.update(threadId, { awaitingAction: true });
      service.recordPause(threadId, { question: "Window or aisle?" });
    },
    answer: () => {
      const threadId = current().backgroundThreadId;
      if (!threadId || !waiting()) return;
      appDb.threadStore.update(threadId, { awaitingAction: false });
      service.recordAnswer(threadId, { type: "respond", message: "Aisle." });
      running.add(threadId);
    },
    agentCompletes: () => {
      const threadId = runningThread();
      if (!threadId) return;
      drop();
      service.recordProgress(threadId, { note: "Booked.", completed: true });
    },
    agentSnoozes: () => {
      const threadId = runningThread();
      if (!threadId || current().completed) return;
      const until = Date.now() + (1 + Math.floor(rand() * 90)) * MINUTE;
      snoozeUntil(until);
      service.snooze(threadId, new Date(until).toISOString(), "Fares update later.");
    },
    cutOff: () => {
      const threadId = runningThread();
      if (!threadId || model.cutOff) return;
      running.delete(threadId);
      service.recordCutOff(todo.id, threadId, "The app closed before this check-in finished.");
      model.cutOff = true;
      const back = (model.claimed ?? []).filter((owed) => !owed.retried).map((owed) => ({ ...owed, retried: true }));
      for (const owed of back) {
        if (owed.kind !== "follow-up") model.owed.push(owed);
        else if (model.snoozeDue === undefined) {
          model.snoozeDue = Date.now();
          model.snoozeRetried = true;
        }
      }
      model.claimed = undefined;
      service.sweepPendingWakes();
    },
    stop: () => {
      const threadId = runningThread();
      if (!threadId) return;
      running.delete(threadId);
      model.claimed = undefined;
      service.runEnded(threadId);
    },
    cron: () => {
      const trigger = appDb.triggers.forTodo(todo.id);
      if (trigger) launch(trigger.id, "cron");
    },
    time: () => {
      vi.setSystemTime(Date.now() + Math.floor(rand() * 60) * MINUTE);
      service.sweepPendingWakes();
    },
    automations: () => {
      automations = !automations;
      if (automations) service.sweepPendingWakes();
    },
  };
  const names = Object.keys(actions);

  for (let step = 0; step < steps; step++) {
    const name = pick(names);
    log.push(`${step}: ${name}`);
    actions[name]!();
    if (violations.length > 0) throw new Error(`seed ${seed}: ${violations[0]}\n${log.join("\n")}`);
    check();
  }
  return log;

  function check() {
    const now = current();
    const threadId = now.backgroundThreadId;
    for (const other of running) if (other !== threadId) fail(`${other} still runs after the Todo moved on`);
    for (const other of threads) {
      if (other !== threadId && service.holdsWork(other)) fail(`${other} holds the Todo's work after it moved on`);
    }
    if (threadId && running.has(threadId) && waiting()) fail("a work thread both runs and waits");
    const idle = automations && !!now.owner && !now.completed && !busy();
    if (idle && (model.owed.length > 0 || due() !== undefined)) {
      fail(`idle owner still owes ${JSON.stringify(model.owed)}${due() !== undefined ? " and a follow-up" : ""}`);
    }
  }
}

describe("Todo wake and ownership invariants", () => {
  it.each(Array.from({ length: 300 }, (_, seed) => seed))("hold over random sequence %i", (seed) => {
    expect(simulate(seed, 60).length).toBeGreaterThan(0);
  });
});
