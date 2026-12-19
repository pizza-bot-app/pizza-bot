import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Todo } from "@pizza-bot/core";
import type { AgentCatalogEntryInfo } from "@/api-client";
import { AppToastProvider } from "../AppToast.js";
import { HotkeyProvider } from "../../hotkeys/index.js";
import { TodosModule } from "./TodosModule.js";
import { TodoDetail } from "./TodoDetail.js";
import { InboxTodoPane } from "./InboxTodoPane.js";
import { FlagThreadButton } from "./FlagThreadButton.js";
import { TodoCommentBox } from "./TodoCommentBox.js";

const TODAY = "2026-11-26";

function todo(id: string, fields: Partial<Todo> = {}): Todo {
  return {
    id,
    title: id,
    notes: "",
    importance: "normal",
    steps: [],
    completed: false,
    history: [],
    workThreads: [],
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    ...fields,
  };
}

function wrap(node: React.ReactNode): string {
  return renderToStaticMarkup(
    <HotkeyProvider>
      <AppToastProvider>{node}</AppToastProvider>
    </HotkeyProvider>,
  );
}

const handlers = {
  onCreate: vi.fn(),
  onUpdate: vi.fn(),
  onDelete: vi.fn(),
  onOpenThread: vi.fn(),
};

describe("TodosModule", () => {
  const todos = [
    todo("Send the deck", {
      dueDate: "2026-11-20",
      importance: "high",
      originThreadId: "t1",
      steps: [
        { id: "s1", title: "Draft", completed: true },
        { id: "s2", title: "Review", completed: false },
      ],
    }),
    todo("Book flights", { createdAt: "2026-11-02T00:00:00.000Z" }),
    todo("Filed taxes", { completed: true, completedAt: "2026-11-10T00:00:00.000Z" }),
  ];

  it("lists incomplete todos with their due date, steps, and importance", () => {
    const html = wrap(
      <TodosModule todos={todos} threadTitles={new Map()} today={TODAY} {...handlers} />,
    );
    expect(html).toContain("Book flights");
    expect(html).toContain("Send the deck");
    expect(html).not.toContain("Filed taxes");
    expect(html).toContain(`class="todo-due overdue"`);
    expect(html).toContain("1 of 2");
    expect(html).not.toContain("linked conversation");
    expect(html).toContain('aria-label="Remove importance from “Send the deck”"');
    expect(html).toContain('placeholder="Add a todo"');
  });

  it("counts each smart view except Completed", () => {
    const html = wrap(
      <TodosModule todos={todos} threadTitles={new Map()} today={TODAY} {...handlers} />,
    );
    expect(html).toMatch(/Today<span class="segmented-count">1<\/span>/);
    expect(html).toMatch(/All<span class="segmented-count">2<\/span>/);
    expect(html).toMatch(/>Completed<\/button>/);
  });

  it("switches views with pressed buttons and keeps row controls out of a listbox", () => {
    const html = wrap(
      <TodosModule todos={todos} threadTitles={new Map()} today={TODAY} {...handlers} focusId="Book flights" />,
    );
    expect(html).toContain('role="group" aria-label="Todos views"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).not.toContain('role="tab"');
    expect(html).not.toContain('role="listbox"');
    expect(html).not.toContain('role="option"');
    expect(html).toMatch(
      /<button type="button" class="resource-row-main todo-row-select" aria-current="true"[^>]*>/,
    );
  });

  it("opens on a focused todo", () => {
    const html = wrap(
      <TodosModule
        todos={todos}
        threadTitles={new Map([["t1", "Q4 planning"]])}
        today={TODAY}
        focusId="Send the deck"
        {...handlers}
      />,
    );
    expect(html).toContain('aria-label="Title" maxLength="200" value="Send the deck"');
    expect(html).toContain("Q4 planning");
  });

  it("includes a search field and swipe-to-delete row controls", () => {
    const html = wrap(
      <TodosModule todos={todos} threadTitles={new Map()} today={TODAY} {...handlers} />,
    );
    expect(html).toContain('placeholder="Search todos..."');
    expect(html).toContain('aria-label="Delete Send the deck"');
  });
});

describe("InboxTodoPane", () => {
  it("labels the mobile back button for the inbox rather than todos", () => {
    const html = wrap(
      <InboxTodoPane
        todo={todo("Follow up with vendor")}
        threadTitles={new Map()}
        awaitingThreadIds={new Set()}
        agents={[]}
        automationsEnabled
        onUpdate={vi.fn()}
        onDelete={vi.fn()}
        onComment={vi.fn()}
        onOpenThread={vi.fn()}
        onBack={vi.fn()}
      />,
    );
    expect(html).toContain(">Inbox</span>");
    expect(html).not.toContain(">Todos</span>");
    expect(html).toContain("Follow up with vendor");
  });
});

describe("TodoDetail", () => {
  it("shows steps, the due date, and the origin conversation by title", () => {
    const html = wrap(
      <TodoDetail
        todo={todo("Reply to Dana", {
          dueDate: TODAY,
          notes: "Mention the budget",
          originThreadId: "t1",
          steps: [{ id: "s1", title: "Check numbers", completed: true }],
        })}
        today={TODAY}
        threadTitles={new Map([["t1", "Budget thread"]])}
        agents={[]}
        automationsEnabled
        onUpdate={vi.fn()}
        onDelete={vi.fn()}
        onOpenThread={vi.fn()}
      />,
    );
    expect(html).toContain('value="Check numbers"');
    expect(html).toContain('aria-checked="true" aria-label="Mark step “Check numbers” not done"');
    expect(html).toContain('value="2026-11-26"');
    expect(html).toContain('min="1900-01-01" max="2999-12-31"');
    expect(html).toMatch(/class="todo-due">Today</);
    expect(html).toContain("> From</h3>");
    expect(html).toContain(">Budget thread</button>");
    expect(html).not.toContain("Unlink");
    expect(html).toContain("Mention the budget");
  });
});

describe("agent-owned todos", () => {
  const researcher = {
    id: "researcher",
    name: "Researcher",
    description: "Finds sources.",
    source: "user",
    declaredTools: [],
    skills: [],
    interruptOn: {},
    enabled: true,
    status: "ready",
  } as unknown as AgentCatalogEntryInfo;
  const writer = { ...researcher, id: "writer", name: "Writer" } as AgentCatalogEntryInfo;
  const owned = todo("Renew passport", {
    owner: "researcher",
    checkIn: { cron: "0 9 * * 1-5", timezone: "UTC" },
    backgroundThreadId: "bg-1",
    history: [
      { id: "e1", at: "2026-11-20T09:00:00.000Z", kind: "assigned", actor: "user", agentId: "writer" },
      {
        id: "e2",
        at: "2026-11-21T09:00:00.000Z",
        kind: "assigned",
        actor: "user",
        agentId: "researcher",
      },
      { id: "e3", at: "2026-11-22T09:00:00.000Z", kind: "asked", actor: "researcher", threadId: "bg-1" },
    ],
  });

  function detail(fields: Partial<React.ComponentProps<typeof TodoDetail>> = {}): string {
    return wrap(
      <TodoDetail
        todo={owned}
        today={TODAY}
        threadTitles={new Map()}
        agents={[researcher, writer]}
        automationsEnabled
        onUpdate={vi.fn()}
        onDelete={vi.fn()}
        onOpenThread={vi.fn()}
        {...fields}
      />,
    );
  }

  it("shows the owner, its check-in preset, and the work-thread actions", () => {
    const html = detail();
    expect(html).toMatch(/<option value="researcher" selected="">Researcher<\/option>/);
    expect(html).toMatch(/<option value="0 9 \* \* 1-5" selected="">Weekday mornings<\/option>/);
    expect(html).toContain("Open conversation");
    expect(html).not.toContain("Check-ins are paused");
  });

  it("tells the user check-ins wait for Automations", () => {
    const html = detail({ automationsEnabled: false });
    expect(html).toContain("Check-ins are paused until Automations is turned on in Settings.");
  });

  it("renders the timeline newest first", () => {
    const html = detail();
    const asked = html.indexOf("Researcher asked you a question");
    const reassigned = html.indexOf("You assigned this to Researcher");
    const assigned = html.indexOf("You assigned this to Writer");
    expect(asked).toBeGreaterThan(-1);
    expect(asked).toBeLessThan(reassigned);
    expect(reassigned).toBeLessThan(assigned);
  });

  it("hides scheduling for the user's own todo", () => {
    const html = detail({ todo: todo("Mine") });
    expect(html).toMatch(/<option value="" selected="">Me<\/option>/);
    expect(html).not.toContain('aria-label="Check in"');
    expect(html).not.toContain("Timeline");
  });

  it("marks an owned row with its agent and a waiting todo", () => {
    const html = wrap(
      <TodosModule
        todos={[{ ...owned, work: "waiting" }, todo("Plain")]}
        threadTitles={new Map()}
        today={TODAY}
        agents={[researcher]}
        awaitingThreadIds={new Set(["bg-1"])}
        onCreate={vi.fn()}
        onUpdate={vi.fn()}
        onDelete={vi.fn()}
        onOpenThread={vi.fn()}
      />,
    );
    expect(html).toContain('title="Assigned to Researcher"');
    expect(html.match(/Waiting for you/g)).toHaveLength(1);
  });
});

describe("todo refinements", () => {
  const researcher = {
    id: "researcher",
    name: "Researcher",
    description: "Finds sources.",
    source: "user",
    declaredTools: [],
    skills: [],
    interruptOn: {},
    enabled: true,
    status: "ready",
  } as unknown as AgentCatalogEntryInfo;
  const booker = { ...researcher, id: "booker", name: "Booker" } as AgentCatalogEntryInfo;
  const later = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();

  function detail(subject: Todo): string {
    return wrap(
      <TodoDetail
        todo={subject}
        today={TODAY}
        threadTitles={new Map()}
        agents={[researcher, booker]}
        automationsEnabled
        onUpdate={vi.fn()}
        onDelete={vi.fn()}
        onOpenThread={vi.fn()}
      />,
    );
  }

  it("selects the owning agent and links its work thread", () => {
    const html = detail(todo("Triage inbox", { owner: "booker", backgroundThreadId: "bg-1" }));
    expect(html).toMatch(/<option value="booker" selected="">Booker<\/option>/);
    expect(html).toContain("Open conversation");
  });

  it("shows the snooze for an agent owner", () => {
    const html = detail(todo("Compare flights", { owner: "researcher", snoozedUntil: later }));
    expect(html).toContain("Snoozed until");
    expect(html).toContain("Unsnooze");
  });

  it("offers snooze presets when not snoozed, and nothing for the user's own todo", () => {
    expect(detail(todo("Owned", { owner: "researcher" }))).toContain("Next Monday, 9 am");
    const mine = detail(todo("Mine"));
    expect(mine).not.toContain("Snooze");
  });

  it("marks rows with an owner and a snooze", () => {
    const html = wrap(
      <TodosModule
        todos={[
          todo("Book hotel", { owner: "booker", snoozedUntil: later }),
          todo("Triage inbox", { owner: "researcher" }),
        ]}
        threadTitles={new Map()}
        today={TODAY}
        agents={[researcher, booker]}
        {...handlers}
      />,
    );
    expect(html).toContain('title="Assigned to Researcher"');
    expect(html).toContain('class="todo-snoozed"');
  });
});

describe("FlagThreadButton", () => {
  it("offers to flag an unlinked thread", () => {
    const html = wrap(
      <FlagThreadButton todo={undefined} onFlag={vi.fn()} onOpenTodo={vi.fn()} />,
    );
    expect(html).not.toContain("aria-pressed");
    expect(html).toContain("Make a todo</button>");
  });

  it("points a flagged thread at its todo", () => {
    const html = wrap(
      <FlagThreadButton todo={todo("Reply to Dana")} compact onFlag={vi.fn()} onOpenTodo={vi.fn()} />,
    );
    expect(html).not.toContain("aria-pressed");
    expect(html).toContain('aria-label="Open todo: “Reply to Dana”"');
    expect(html).not.toContain("Open todo</button>");
  });
});

describe("TodoCommentBox", () => {
  it("defers to the owner's question without saying where it renders", () => {
    const html = renderToStaticMarkup(<TodoCommentBox ownerName="Researcher" waiting wakesOwner onComment={vi.fn()} />);
    expect(html).toContain("Answer Researcher&#x27;s question first");
    expect(html).not.toContain("above");
    expect(html).toMatch(/<textarea[^>]*disabled/);
  });

  it("says a comment wakes the owner", () => {
    const html = renderToStaticMarkup(<TodoCommentBox ownerName="Researcher" wakesOwner onComment={vi.fn()} />);
    expect(html).toContain("Comment — Researcher picks it up");
    expect(html).not.toMatch(/<textarea[^>]*disabled/);
  });
});
