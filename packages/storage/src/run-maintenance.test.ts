import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { openAppDatabase, type AppDatabase } from "./app-db.js";
import { RunMaintenance, previewOf, firstTextByRole, type RunMaintenanceDeps } from "./run-maintenance.js";
import { markdownToPlainText } from "./plain-text.js";
import { DEFAULT_TITLE } from "@pizza-bot/core";
import type { IndexableMessage } from "./search.js";

const ai = (id: string, text: string, extra: Record<string, unknown> = {}): IndexableMessage & {
  getType: () => string;
  additional_kwargs?: Record<string, unknown>;
} => ({ id, getType: () => "ai", content: text, ...extra });
const human = (id: string, text: string): IndexableMessage & { getType: () => string } => ({
  id,
  getType: () => "human",
  content: text,
});

describe("previewOf / firstTextByRole", () => {
  it("previewOf returns the newest visible message, skipping tool/system", () => {
    const msgs: IndexableMessage[] = [
      human("h1", "first question"),
      ai("a1", "the answer"),
      { id: "t1", getType: () => "tool", content: "raw tool json" },
    ];
    expect(previewOf(msgs)).toEqual({ lastMessage: "the answer", lastMessageRole: "ai" });
  });

  it("previewOf truncates a long snippet to one line", () => {
    const long = "x".repeat(300);
    const p = previewOf([human("h1", long)]);
    expect(p.lastMessage!.endsWith("…")).toBe(true);
    expect(p.lastMessage!.length).toBeLessThan(160);
  });

  it("firstTextByRole finds the first text-bearing message of a role", () => {
    const msgs: IndexableMessage[] = [
      { id: "a0", getType: () => "ai", content: "" },
      ai("a1", "real answer"),
    ];
    expect(firstTextByRole(msgs, "ai")).toBe("real answer");
    expect(firstTextByRole(msgs, "human")).toBe("");
  });
});

describe("previewOf markdown stripping", () => {
  const preview = (text: string) => previewOf([ai("a1", text)]).lastMessage;

  it.each([
    ["headings", "## Lisbon Offsite\n\nMarch 12-13", "Lisbon Offsite March 12-13"],
    ["closed headings", "# Summary ##\nDone", "Summary Done"],
    ["bold", "**Verdict:** Reasonable, __really__", "Verdict: Reasonable, really"],
    ["italic", "An *important* and _subtle_ point", "An important and subtle point"],
    ["nested emphasis", "***Both*** and **bold with *italic***", "Both and bold with italic"],
    ["partly bold words", "**S**pecific goals", "Specific goals"],
    ["emphasis across a soft line break", "**two\nlines** here", "two lines here"],
    ["inline code", "Run `npm test` now", "Run npm test now"],
    ["markers inside inline code", "Use `**kwargs` and `a * b`", "Use **kwargs and a * b"],
    ["inline code holding a backtick", "Type `` a`b `` here", "Type a`b here"],
    ["links", "See [the docs](https://example.com/a_b_c) first", "See the docs first"],
    ["links with a title", 'See [docs](https://example.com "The docs").', "See docs."],
    ["links with parentheses", "[Pizza](https://example.com/Pizza_(food)) is good", "Pizza is good"],
    ["emphasized links", "**[Report](https://example.com)** is ready", "Report is ready"],
    ["images", "![A chart](chart.png) shows growth", "A chart shows growth"],
    ["images without alt text", "![](chart.png) Growth", "Growth"],
    ["linked images", "[![Build](badge.svg)](https://example.com) passing", "Build passing"],
    ["bullet lists", "- one\n* two\n+ three\n  - nested", "one two three nested"],
    ["ordered lists", "1. one\n2) two\n10. ten", "one two ten"],
    ["blockquotes", "> quoted\n> > deeper\n\nreply", "quoted deeper reply"],
    ["quoted lists", "> - **one**\n> - two", "one two"],
    ["thematic breaks", "Before\n\n---\n\n* * *\n\nAfter", "Before After"],
    ["fenced code", "Run:\n\n```bash\nnpm ci\n```\n\nDone", "Run: npm ci Done"],
    ["markers inside fenced code", "```py\n# note\nf(**a, **b)\n```", "# note f(**a, **b)"],
    ["tilde fences around backtick fences", "~~~md\n```\nx\n```\n~~~", "``` x ```"],
    ["quoted fences", "> ```\n> code\n> ```\n> **after**", "code after"],
    ["an unclosed fence", "```js\nconst a_b = 1;", "const a_b = 1;"],
    [
      "tables",
      "| Plan | Price |\n| :--- | ---: |\n| **Basic** | $5 |\n\nPick one | or not",
      "Plan Price Basic $5 Pick one | or not",
    ],
    ["tables without outer pipes", "Plan | Price\n--- | ---\nBasic | $5", "Plan Price Basic $5"],
    ["escaped pipes in tables", "| Op |\n|---|\n| a \\| b |", "Op a | b"],
    ["escaped markers", "\\*not italic\\* and snake\\_case", "*not italic* and snake_case"],
    ["CRLF line endings", "# Title\r\n\r\n- **one**\r\n- two\r\n", "Title one two"],
    ["strikethrough", "~~old~~ new", "old new"],
    ["task lists", "- [x] done\n- [ ] todo", "done todo"],
    ["setext headings", "Title\n=====\n\nSub\n---\nBody", "Title Sub Body"],
    ["indented code", "Run:\n\n    npm ci\n\nDone", "Run: npm ci Done"],
    ["angle-bracket autolinks", "Open <https://example.com/a> now", "Open https://example.com/a now"],
    ["inline html", "Hello <b>there</b> friend", "Hello there friend"],
    ["html blocks", "<div>\nhidden\n</div>\n\nShown", "Shown"],
    ["hard line breaks", "one  \ntwo\\\nthree", "one two three"],
  ])("strips %s", (_name, markdown, expected) => {
    expect(preview(markdown)).toBe(expected);
  });

  it.each([
    "The report is ready.",
    "Rename user_id to account_id",
    "a_b_c and _private_name stay",
    "2 * 3 * 4 = 24",
    "C# and F# are languages",
    "#123 is fixed, see #456",
    "*",
    "Rated 4* overall",
    "Match *.ts and *.js",
    "Pass *args and **kwargs",
    "ls | grep foo",
    "Either this | or that",
    "https://example.com/some_long_path/_next_/a_b?x_y=1",
    "An array[0] and a [note] (not a link)",
    "[draft](needs more work)",
    "-5 degrees, 3.5 stars",
    "An unmatched ` backtick",
    "C:\\temp\\new and a\\b",
    "a < b and c > d",
  ])("keeps plain text unchanged: %s", (text) => {
    expect(preview(text)).toBe(text);
  });

  it.each([
    ["arithmetic read as emphasis", "2*3*4 = 24 and 2**3**2 = 512", "234 = 24 and 232 = 512"],
    ["escaped backslashes", "C:\\temp and \\\\server\\share", "C:\\temp and \\server\\share"],
  ])("follows CommonMark for %s", (_name, markdown, expected) => {
    expect(preview(markdown)).toBe(expected);
  });

  it("parses only the start of a long message", () => {
    const long = `${"word ".repeat(2_000)}**late**`;
    expect(markdownToPlainText(long).length).toBeLessThanOrEqual(4_096);
    expect(preview(`${"x".repeat(5_000)} **y**`)).toBe(`${"x".repeat(140)}…`);
  });

  it("survives deeply nested and unterminated markup", () => {
    expect(preview(`${">".repeat(3_000)} deep`)).toBeTruthy();
    expect(preview(`${"- ".repeat(3_000)}deep`)).toBeTruthy();
    expect(preview(`${"*a ".repeat(3_000)}`)).toBeTruthy();
    expect(preview(`${"[a](".repeat(3_000)}`)).toBeTruthy();
  });

  it("spends the length limit on visible text", () => {
    const link = `[${"a".repeat(100)}](https://example.com/${"b".repeat(200)})`;
    expect(preview(`## **${link}** ${"c".repeat(39)}`)).toBe(`${"a".repeat(100)} ${"c".repeat(39)}`);
    expect(preview(`**${"x".repeat(141)}**`)).toBe(`${"x".repeat(140)}…`);
  });

  it("keeps the raw text when a message has nothing but markers", () => {
    const messages = [human("h1", "older"), ai("a1", "---")];
    expect(previewOf(messages)).toEqual({ lastMessage: "---", lastMessageRole: "ai" });
  });
});

describe("RunMaintenance", () => {
  let app: AppDatabase;
  let titleCalls: Array<[string, string]>;

  function make(
    messages: IndexableMessage[],
    opts: { title?: string | undefined } = {},
  ): { rm: RunMaintenance; deps: RunMaintenanceDeps } {
    const deps: RunMaintenanceDeps = {
      threadStore: app.threadStore,
      search: app.search,
      getMessages: async () => messages,
      generateTitle: async (u, a) => {
        titleCalls.push([u, a]);
        return opts.title;
      },
    };
    return { rm: new RunMaintenance(deps), deps };
  }

  beforeEach(() => {
    app = openAppDatabase(":memory:");
    titleCalls = [];
  });
  afterEach(() => app.close());

  it("reindexThread ensures a row, indexes for FTS, and refreshes the preview", async () => {
    const messages = [human("h1", "anchovy pizza recipe"), ai("a1", "Here is one.")];
    const { rm } = make(messages);
    await rm.reindexThread("t1");

    const row = app.threadStore.get("t1");
    expect(row).toBeDefined();
    expect(row!.lastMessage).toBe("Here is one.");
    expect(row!.lastMessageRole).toBe("ai");
    expect(app.search.search("anchovy").some((h) => h.threadId === "t1")).toBe(true);
  });

  it("stores a markdown reply as a plain-text preview", async () => {
    const { rm } = make([human("h1", "plan?"), ai("a1", "## Plan\n\n**Verdict:** go")]);
    await rm.reindexThread("t1");
    expect(app.threadStore.get("t1")!.lastMessage).toBe("Plan Verdict: go");
  });

  it("generates a title from the first exchange while the title is still default", async () => {
    app.threadStore.create({ threadId: "t1" });
    const { rm } = make([human("h1", "how do I center a div"), ai("a1", "Use flexbox.")], {
      title: "Centering a div",
    });
    await rm.maybeGenerateTitle("t1");
    expect(titleCalls).toEqual([["how do I center a div", "Use flexbox."]]);
    expect(app.threadStore.get("t1")!.title).toBe("Centering a div");
  });

  it("never overwrites a non-default (user-set / already-generated) title", async () => {
    app.threadStore.create({ threadId: "t1", title: "My Custom Title" });
    const { rm } = make([human("h1", "q"), ai("a1", "a")], { title: "Something Else" });
    await rm.maybeGenerateTitle("t1");
    expect(titleCalls).toHaveLength(0);
    expect(app.threadStore.get("t1")!.title).toBe("My Custom Title");
  });

  it("skips title generation until BOTH sides of the exchange have text", async () => {
    app.threadStore.create({ threadId: "t1" });
    const { rm } = make([human("h1", "just a question, no answer yet")], { title: "Nope" });
    await rm.maybeGenerateTitle("t1");
    expect(titleCalls).toHaveLength(0);
    expect(app.threadStore.get("t1")!.title).toBe(DEFAULT_TITLE);
  });

  it("drops an unusable (empty) model title without saving", async () => {
    app.threadStore.create({ threadId: "t1" });
    const { rm } = make([human("h1", "q"), ai("a1", "a")], { title: "   " });
    await rm.maybeGenerateTitle("t1");
    expect(titleCalls).toHaveLength(1);
    expect(app.threadStore.get("t1")!.title).toBe(DEFAULT_TITLE);
  });

  it("never throws out of a best-effort effect when a callback fails", async () => {
    const before = app.threadStore.create({
      threadId: "t1",
      createdAt: "2020-01-01T00:00:00.000Z",
    });
    const rm = new RunMaintenance({
      threadStore: app.threadStore,
      search: app.search,
      getMessages: async () => {
        throw new Error("checkpoint read failed");
      },
      generateTitle: async () => "unused",
    });
    await expect(rm.onRunEnd("t1")).resolves.toBeUndefined();
    expect(app.threadStore.get("t1")?.lastActivityAt).not.toBe(before.lastActivityAt);
  });

  it("reads the checkpoint once when a run ends", async () => {
    app.threadStore.create({ threadId: "t1" });
    let reads = 0;
    const rm = new RunMaintenance({
      threadStore: app.threadStore,
      search: app.search,
      getMessages: async () => {
        reads += 1;
        return [human("h1", "q"), ai("a1", "a")];
      },
      generateTitle: async () => "A title",
    });
    await rm.onRunEnd("t1");
    expect(app.threadStore.get("t1")?.title).toBe("A title");
    expect(reads).toBe(1);
  });

  it("logs the failures it swallows", async () => {
    app.threadStore.create({ threadId: "t1" });
    const log: string[] = [];
    const messages = [human("h1", "q"), ai("a1", "a")];
    const deps = {
      threadStore: app.threadStore,
      search: app.search,
      log: (message: string) => log.push(message),
    };
    await new RunMaintenance({
      ...deps,
      getMessages: async () => {
        throw new Error("checkpoint read failed");
      },
      generateTitle: async () => "unused",
    }).reindexThread("t1");
    await new RunMaintenance({
      ...deps,
      getMessages: async () => messages,
      generateTitle: async () => {
        throw new Error("model offline");
      },
    }).maybeGenerateTitle("t1");

    expect(log).toEqual([
      expect.stringMatching(/t1.*checkpoint read failed/),
      expect.stringMatching(/t1.*model offline/),
    ]);
  });
});
