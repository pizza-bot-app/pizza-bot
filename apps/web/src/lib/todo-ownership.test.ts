import { describe, expect, it } from "vitest";
import type { Todo, TodoEvent } from "@pizza-bot/core";
import {
  activeSnooze,
  checkInChoice,
  commentsSinceLastCheckIn,
  completedOverUnseenComment,
  inboxTodoItems,
  knownWorkThreads,
  mergedHistory,
  workThreadAgent,
  localDateTimeToIso,
  nextCheckInLabel,
  snoozePresets,
  workThreadOwned,
  todoTimeline,
  whenLabel,
} from "./todo-ownership.js";

const names: Record<string, string> = {
  researcher: "Researcher",
  writer: "Writer",
  booker: "Booker",
};
const nameOf = (id: string) => names[id] ?? id;

function event(fields: Partial<TodoEvent> & Pick<TodoEvent, "kind">): TodoEvent {
  return { id: fields.kind, at: "2026-11-26T09:00:00.000Z", actor: "researcher", ...fields };
}

describe("checkInChoice", () => {
  it("matches presets, tolerating spacing, and flags anything else as custom", () => {
    expect(checkInChoice(undefined)).toBeNull();
    expect(checkInChoice("0 9 * * *")).toBe("0 9 * * *");
    expect(checkInChoice(" 0  9 * * 1-5 ")).toBe("0 9 * * 1-5");
    expect(checkInChoice("30 7 * * *")).toBe("custom");
  });
});

describe("todoTimeline", () => {
  it("writes one sentence per kind, newest first", () => {
    const history: TodoEvent[] = [
      event({ id: "1", kind: "assigned", actor: "user", agentId: "researcher" }),
      event({ id: "2", kind: "check-in", reason: "cron", threadId: "bg" }),
      event({ id: "3", kind: "progress", note: "Found two offices" }),
      event({ id: "4", kind: "asked", threadId: "bg" }),
      event({ id: "5", kind: "notified", threadId: "home" }),
      event({ id: "6", kind: "assigned", actor: "user", agentId: "writer" }),
      event({ id: "7", kind: "completed", actor: "writer" }),
      event({ id: "8", kind: "reopened", actor: "user" }),
      event({ id: "9", kind: "unassigned", actor: "user" }),
    ];
    expect(todoTimeline(history, nameOf).map((entry) => entry.text)).toEqual([
      "You took this back",
      "You reopened this",
      "Writer completed this",
      "You assigned this to Writer",
      "Researcher posted an update",
      "Researcher asked you a question",
      "Researcher noted: Found two offices",
      "Researcher checked in (scheduled)",
      "You assigned this to Researcher",
    ]);
  });

  it("names the tools an approval is for and what the user decided", () => {
    const history: TodoEvent[] = [
      event({ id: "1", kind: "approval", threadId: "bg", note: "mcp-status__get_mcp_status, send_email" }),
      event({ id: "2", kind: "answered", actor: "user", threadId: "bg", note: "approved it" }),
    ];
    expect(todoTimeline(history, nameOf).map((entry) => entry.text)).toEqual([
      "You approved it",
      "Researcher needs your approval to run MCP status get MCP status, Send email",
    ]);
  });

  it("describes a failed check-in and links its work thread", () => {
    const [entry] = todoTimeline(
      [event({ id: "1", kind: "failed", threadId: "bg", note: "The model is unavailable." })],
      nameOf,
    );
    expect(entry).toMatchObject({
      text: "Researcher's check-in failed: The model is unavailable.",
      threadId: "bg",
      workOwner: "researcher",
    });
    expect(todoTimeline([event({ id: "2", kind: "failed" })], nameOf)[0]?.text).toBe("Researcher's check-in failed");
  });

  it("marks only check-in, question, and failure threads as the agent's work thread", () => {
    const entries = todoTimeline(
      [
        event({ id: "1", kind: "check-in", reason: "comment", threadId: "bg" }),
        event({ id: "2", kind: "notified", threadId: "home" }),
      ],
      nameOf,
    );
    expect(entries[1]).toMatchObject({ text: "Researcher checked in (you commented)", workOwner: "researcher" });
    expect(entries[0]).toMatchObject({ threadId: "home" });
    expect(entries[0]!.workOwner).toBeUndefined();
  });
});

describe("nextCheckInLabel", () => {
  const now = Date.parse("2026-11-26T08:00:00.000Z");
  it("counts down within a day and is empty when unknown or past", () => {
    expect(nextCheckInLabel(undefined, now)).toBe("");
    expect(nextCheckInLabel("2026-11-26T07:00:00.000Z", now)).toBe("");
    expect(nextCheckInLabel("2026-11-26T08:40:00.000Z", now)).toBe("in 40m");
    expect(nextCheckInLabel("2026-11-26T13:00:00.000Z", now)).toBe("in 5h");
    expect(nextCheckInLabel("2026-11-28T09:00:00.000Z", now)).not.toBe("");
  });
});

describe("refinement timeline sentences", () => {
  it("describes snoozes", () => {
    const until = "2026-12-01T09:00:00.000Z";
    const history: TodoEvent[] = [
      event({ id: "1", kind: "snoozed", note: `until ${until}: Fares update Monday` }),
      event({ id: "2", kind: "snoozed", actor: "user", note: "snooze lifted" }),
      event({ id: "8", kind: "check-in", reason: "follow-up", threadId: "bg" }),
    ];
    const entries = todoTimeline(history, nameOf);
    expect(entries.map((entry) => entry.text)).toEqual([
      "Researcher checked in (snooze ended)",
      "You lifted the snooze",
      `Researcher snoozed this until ${whenLabel(until)} — Fares update Monday`,
    ]);
  });
});

describe("snooze helpers", () => {
  it("offers later today, tomorrow 9 am, and next Monday 9 am in local time", () => {
    const thursday = new Date(2026, 10, 26, 14, 30);
    const [later, tomorrow, monday] = snoozePresets(thursday).map((preset) => new Date(preset.until));
    expect(later!.getTime() - thursday.getTime()).toBe(3 * 60 * 60 * 1000);
    expect([tomorrow!.getDate(), tomorrow!.getHours(), tomorrow!.getMinutes()]).toEqual([27, 9, 0]);
    expect([monday!.getDay(), monday!.getDate(), monday!.getHours()]).toEqual([1, 30, 9]);
  });

  it("moves next Monday a week out when today is Monday", () => {
    const mondayMorning = new Date(2026, 10, 30, 8, 0);
    const monday = new Date(snoozePresets(mondayMorning)[2]!.until);
    expect([monday.getDay(), monday.getDate()]).toEqual([1, 7]);
  });

  it("keeps only a snooze still in effect", () => {
    const now = Date.parse("2026-11-26T12:00:00.000Z");
    expect(activeSnooze("2026-11-27T09:00:00.000Z", now)).toBe("2026-11-27T09:00:00.000Z");
    expect(activeSnooze("2026-11-25T09:00:00.000Z", now)).toBeUndefined();
    expect(activeSnooze(undefined, now)).toBeUndefined();
  });

  it("turns a local date-time into an instant", () => {
    expect(localDateTimeToIso("2026-12-01T09:00")).toBe(new Date(2026, 11, 1, 9, 0).toISOString());
    expect(localDateTimeToIso("")).toBeUndefined();
    expect(localDateTimeToIso("not a date")).toBeUndefined();
  });
});

describe("whenLabel dates", () => {
  it("adds the date when the time is more than six days away", () => {
    const now = Date.parse("2026-11-26T12:00:00.000Z");
    const soon = whenLabel("2026-11-28T09:00:00.000Z", now);
    const far = whenLabel("2026-12-17T09:00:00.000Z", now);
    expect(soon).not.toMatch(/Dec|Nov/);
    expect(far).toMatch(/Dec/);
    expect(far).toMatch(/17/);
  });
});

describe("knownWorkThreads", () => {
  it("collects current and earlier work threads with their agent", () => {
    const base = { notes: "", importance: "normal", steps: [], completed: false, threadIds: [], notify: "immediate", createdAt: "", updatedAt: "" } as const;
    const todos = [
      {
        ...base,
        id: "a",
        title: "Flights",
        owner: "booker",
        backgroundThreadId: "bg-2",
        history: [],
        workThreads: [{ threadId: "bg-1", agentId: "researcher" }],
      },
    ] as unknown as Todo[];
    expect(knownWorkThreads(todos)).toEqual([
      { threadId: "bg-1", agentId: "researcher" },
      { threadId: "bg-2", agentId: "booker" },
    ]);
  });
});

describe("mergedHistory", () => {
  const event = (id: string) => ({ id, at: "", kind: "comment", actor: "user" }) as TodoEvent;
  it("keeps the full history and appends the list's newer events", () => {
    expect(mergedHistory([event("1"), event("2"), event("3")], [event("2"), event("3"), event("4")]).map((e) => e.id)).toEqual([
      "1",
      "2",
      "3",
      "4",
    ]);
  });
  it("shows the list's events until the full history is read", () => {
    expect(mergedHistory(undefined, [event("3")]).map((e) => e.id)).toEqual(["3"]);
  });
});


describe("inboxTodoItems", () => {
  const base = { notes: "", importance: "normal", steps: [], completed: false, threadIds: [], history: [], workThreads: [], createdAt: "", updatedAt: "2026-01-01T00:00:00.000Z" } as const;
  it("lists Todos the server flags for attention, with the event that brought them", () => {
    const asked = { id: "4", at: "2026-01-02T00:00:00.000Z", kind: "asked", actor: "booker", threadId: "bg-2", note: "Which room?" } as const;
    const todos = [
      { ...base, id: "a", title: "Book club", attention: { kind: "waiting", threadId: "bg-2", event: asked, at: asked.at } },
      { ...base, id: "b", title: "Quiet", owner: "booker" },
      { ...base, id: "c", title: "Failed", unread: true, attention: { kind: "failed", at: "2026-01-03T00:00:00.000Z" } },
    ] as unknown as Todo[];
    expect(inboxTodoItems(todos, nameOf)).toEqual([
      { todoId: "a", title: "Book club", unread: false, waiting: true, at: asked.at, need: "Booker asked: Which room?" },
      { todoId: "c", title: "Failed", unread: true, waiting: false, at: "2026-01-03T00:00:00.000Z", need: "A check-in failed" },
    ]);
  });

  it("keeps the open Todo listed after its attention clears", () => {
    const todos = [{ ...base, id: "b", title: "Quiet" }] as unknown as Todo[];
    expect(inboxTodoItems(todos, nameOf, "b")).toEqual([
      { todoId: "b", title: "Quiet", unread: false, waiting: false, at: base.updatedAt },
    ]);
  });
});

describe("commentsSinceLastCheckIn", () => {
  it("holds comments after the newest check-in, reaching past one that was cut off", () => {
    const history = [
      event({ id: "c0", kind: "comment", actor: "user" }),
      event({ id: "k1", kind: "check-in" }),
      event({ id: "c1", kind: "comment", actor: "user" }),
      event({ id: "k2", kind: "check-in" }),
      event({ id: "i2", kind: "interrupted" }),
      event({ id: "c2", kind: "comment", actor: "user" }),
    ];
    expect([...commentsSinceLastCheckIn(history)]).toEqual(["c1", "c2"]);
    expect([...commentsSinceLastCheckIn(history.slice(0, 4))]).toEqual([]);
  });
});

describe("completedOverUnseenComment", () => {
  const finished = [
    event({ id: "k1", kind: "check-in" }),
    event({ id: "c1", kind: "comment", actor: "user" }),
    event({ id: "done", kind: "completed" }),
  ];

  it("flags an owner's completion over a comment it had not seen", () => {
    expect([...completedOverUnseenComment(finished)]).toEqual(["done"]);
  });

  it("stops flagging once the user reopens the Todo", () => {
    expect(completedOverUnseenComment([...finished, event({ id: "r", kind: "reopened", actor: "user" })]).size).toBe(0);
  });

  it("ignores a comment the owner saw at a check-in", () => {
    const seen = [finished[1]!, finished[0]!, finished[2]!];
    expect(completedOverUnseenComment(seen).size).toBe(0);
  });
});

describe("workThreadOwned", () => {
  const open = { owner: "researcher", backgroundThreadId: "t2", completed: false };
  it("is true only for the open Todo's current work thread and owner", () => {
    expect(workThreadOwned(open, "t2", "researcher", false)).toBe(true);
    expect(workThreadOwned(open, "t1", "researcher", false)).toBe(false);
    expect(workThreadOwned(open, "t2", "booker", false)).toBe(false);
    expect(workThreadOwned({ ...open, completed: true }, "t2", "researcher", false)).toBe(false);
  });
  it("reads as current until the Todos load", () => {
    expect(workThreadOwned(undefined, "t2", "researcher", true)).toBe(true);
    expect(workThreadOwned(undefined, "t2", "researcher", false)).toBe(false);
  });
});

describe("workThreadAgent", () => {
  const todo = { owner: "booker", backgroundThreadId: "t2", workThreads: [{ threadId: "t1", agentId: "researcher" }] };
  it("names the agent of a current or earlier work thread, and no one for a conversation", () => {
    expect(workThreadAgent(todo, "t2")).toBe("booker");
    expect(workThreadAgent(todo, "t1")).toBe("researcher");
    expect(workThreadAgent(todo, "chat")).toBeUndefined();
  });
});
