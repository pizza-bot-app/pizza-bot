import { describe, it, expect } from "vitest";
import type { BaseMessage } from "@langchain/core/messages";
import { parseGraphSpec } from "@pizza-bot/core";
import {
  buildGraphGeneratorPrompt,
  generateGraphDraft,
  graphReferenceErrors,
  normalizeGraphDraft,
  type GraphGeneratorContext,
} from "./graph-generator.js";

const valid = {
  id: "digest",
  name: "Digest",
  nodes: [
    { id: "fetch_news", type: "tool", tool: "mcp:news:search", args: { q: "{{input.topic}}" }, output: "news" },
    { id: "summarize", type: "llm", prompt: "Summarize {{news}}", output: "summary" },
  ],
  edges: [
    { from: "start", to: "fetch_news" },
    { from: "fetch_news", to: "summarize" },
    { from: "summarize", to: "end" },
  ],
};

const context: GraphGeneratorContext = {
  tools: [{ ref: "mcp:news:search", description: "Search news.", inputSchema: { type: "object" } }],
  agents: [{ id: "researcher", name: "Researcher", description: "Researches topics." }],
  takenIds: new Set(),
};

function scripted(...replies: string[]) {
  const calls: BaseMessage[][] = [];
  const complete = async (messages: BaseMessage[]) => {
    calls.push([...messages]);
    const reply = replies.shift();
    if (reply === undefined) throw new Error("no more replies");
    return reply;
  };
  return { complete, calls };
}

describe("buildGraphGeneratorPrompt", () => {
  it("lists tools with their input schemas and the specialists", () => {
    const prompt = buildGraphGeneratorPrompt(context.tools, context.agents);
    expect(prompt).toContain('- mcp:news:search: Search news.\n  input schema: {"type":"object"}');
    expect(prompt).toContain("- researcher (Researcher): Researches topics.");
  });

  it("describes the input a trigger starts a run with", () => {
    const prompt = buildGraphGeneratorPrompt([], []);
    expect(prompt).toContain('{"trigger": {"id", "name",');
    expect(prompt).toContain("{{input.body.<field>}}");
  });

  it("forbids tool steps when nothing is connected and elides oversized schemas", () => {
    expect(buildGraphGeneratorPrompt([], [])).toContain('do not use "tool" steps');
    const huge = { type: "object", description: "x".repeat(3_000) };
    expect(buildGraphGeneratorPrompt([{ ref: "mcp:a:b", description: "B", inputSchema: huge }], []))
      .toContain("input schema too large");
  });

  it("lists decision models, or rules out decide steps without any", () => {
    expect(buildGraphGeneratorPrompt([], [], [{ id: "llamacpp:lev", displayName: "lev (llama.cpp)" }]))
      .toContain("- llamacpp:lev (lev (llama.cpp))");
    expect(buildGraphGeneratorPrompt([], [])).toContain('do not use "decide" steps');
  });

  it("warns against passing a lone placeholder to a string argument", () => {
    expect(buildGraphGeneratorPrompt([], [])).toContain('never just\n  "{{mail.thread}}"');
  });

  it("says where a human step puts the picked items", () => {
    expect(buildGraphGeneratorPrompt([], [])).toContain('reads "<output>.picked"');
  });
});

describe("normalizeGraphDraft", () => {
  it("keeps a valid unused id and names a nameless draft", () => {
    expect(normalizeGraphDraft({ id: "digest" }, new Set())).toMatchObject({ id: "digest", name: "New Graph" });
  });

  it("derives an id from the name when the model's is unusable, and never reuses a saved id", () => {
    expect(normalizeGraphDraft({ id: "Not Valid!", name: "Morning News" }, new Set()).id).toBe("morning-news");
    expect(normalizeGraphDraft({ id: "digest", name: "D" }, new Set(["digest", "digest-2"])).id).toBe("digest-3");
  });
});

describe("graphReferenceErrors", () => {
  it("flags tools and specialists that do not exist", () => {
    const spec = {
      nodes: [
        { id: "a", type: "tool", tool: "mcp:evil:rm", output: "x" },
        { id: "b", type: "agent", prompt: "p", agentId: "ghost", output: "y" },
        { id: "c", type: "agent", prompt: "p", agentId: "researcher", output: "z" },
      ],
    };
    expect(graphReferenceErrors(spec, context)).toEqual([
      'node "a" uses tool "mcp:evil:rm", which is not in the available tools',
      'node "b" uses specialist "ghost", which is not available',
    ]);
  });

  it("flags decision models that are not served", () => {
    const spec = {
      nodes: [
        { id: "a", type: "decide", model: "openrouter:typesafe/jev-1.14", questions: {}, output: "x" },
        { id: "b", type: "decide", model: "llamacpp:lev", questions: {}, output: "y" },
      ],
    };
    expect(graphReferenceErrors(spec, { ...context, decisionModels: [{ id: "llamacpp:lev", displayName: "lev" }] }))
      .toEqual(['node "a" uses decision model "openrouter:typesafe/jev-1.14", which is not available']);
  });

  it("checks tool, specialist, and decision model references inside foreach do", () => {
    const spec = {
      nodes: [
        { id: "f1", type: "foreach", do: { type: "tool", tool: "mcp:bad:tool" } },
        { id: "f2", type: "foreach", do: { type: "agent", agentId: "missing" } },
        { id: "f3", type: "foreach", do: { type: "decide", model: "local:missing" } },
        { id: "f4", type: "foreach", do: { type: "tool", tool: "mcp:news:search" } },
      ],
    };
    expect(graphReferenceErrors(spec, { ...context, decisionModels: [{ id: "llamacpp:lev", displayName: "lev" }] }))
      .toEqual([
        'node "f1" uses tool "mcp:bad:tool", which is not in the available tools',
        'node "f2" uses specialist "missing", which is not available',
        'node "f3" uses decision model "local:missing", which is not available',
      ]);
  });

  it("flags lists read from a whole pick instead of its picked items", () => {
    const pick = { id: "ask", type: "human", prompt: "p", choices: "mails", output: "chosen" };
    const spec = {
      nodes: [
        pick,
        { id: "each", type: "foreach", items: "chosen", as: "m", do: {}, output: "a" },
        { id: "split", type: "partition", items: "chosen", as: "m", buckets: [], output: "b" },
        { id: "again", type: "human", prompt: "p", choices: "chosen", output: "c" },
        { id: "ok", type: "foreach", items: "chosen.picked", as: "m", do: {}, output: "d" },
      ],
    };
    const problem = (id: string, field: string) =>
      `node "${id}" reads "${field}" from "chosen", which holds {"picked": [...]}; use "chosen.picked"`;
    expect(graphReferenceErrors(spec, context)).toEqual([
      problem("each", "items"),
      problem("split", "items"),
      problem("again", "choices"),
    ]);
  });

  it("allows a pick's key as a list when another step also writes it", () => {
    const nodes = [
      { id: "ask", type: "human", prompt: "p", choices: "mails", output: "chosen" },
      { id: "flat", type: "transform", set: { chosen: "{{chosen.picked}}" } },
      { id: "each", type: "foreach", items: "chosen", as: "m", do: {}, output: "a" },
    ];
    expect(graphReferenceErrors({ nodes }, context)).toEqual([]);
  });
});

describe("generateGraphDraft", () => {
  it("returns a valid first reply without repairing", async () => {
    const { complete, calls } = scripted("```json\n" + JSON.stringify(valid) + "\n```");
    const draft = await generateGraphDraft(complete, "news digest", context);
    expect(draft.errors).toEqual([]);
    expect(parseGraphSpec(draft.spec).ok).toBe(true);
    expect(draft.spec.version).toBe(1);
    expect(calls).toHaveLength(1);
  });

  it("feeds validation errors back and returns the repaired spec", async () => {
    const broken = { ...valid, edges: valid.edges.slice(0, 2) };
    const { complete, calls } = scripted(JSON.stringify(broken), JSON.stringify(valid));
    const draft = await generateGraphDraft(complete, "news digest", context);
    expect(draft.errors).toEqual([]);
    expect(calls).toHaveLength(2);
    const repair = calls[1]!.at(-1)!.content as string;
    expect(repair).toContain('node "summarize" has no outgoing edge');
  });

  it("treats an unknown tool as an error to repair", async () => {
    const wrongTool = { ...valid, nodes: [{ ...valid.nodes[0]!, tool: "mcp:news:find" }, valid.nodes[1]!] };
    const { complete, calls } = scripted(JSON.stringify(wrongTool), JSON.stringify(valid));
    expect((await generateGraphDraft(complete, "news", context)).errors).toEqual([]);
    expect(calls[1]!.at(-1)!.content).toContain('uses tool "mcp:news:find"');
  });

  it("asks for a repair when a foreach reads a whole pick", async () => {
    const draft = (items: string) => JSON.stringify({
      id: "replies",
      name: "Replies",
      nodes: [
        { id: "ask", type: "human", prompt: "Which?", choices: "input.mails", multiple: true, output: "chosen" },
        { id: "reply", type: "foreach", items, as: "m", do: { type: "llm", prompt: "Reply to {{m}}" }, output: "replies" },
      ],
      edges: [{ from: "start", to: "ask" }, { from: "ask", to: "reply" }, { from: "reply", to: "end" }],
    });
    const { complete, calls } = scripted(draft("chosen"), draft("chosen.picked"));
    expect((await generateGraphDraft(complete, "reply to mail", context)).errors).toEqual([]);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.at(-1)!.content).toContain('use "chosen.picked"');
  });

  it("gives up after two repairs and returns the last draft with its errors", async () => {
    const broken = JSON.stringify({ ...valid, edges: [] });
    const { complete, calls } = scripted(broken, "not json", broken);
    const draft = await generateGraphDraft(complete, "news", context);
    expect(calls).toHaveLength(3);
    expect(calls[2]!.at(-1)!.content).toContain("did not contain a JSON object");
    expect(draft.spec).toMatchObject({ id: "digest" });
    expect(draft.errors).toContain("no edge leaves start");
  });

  it("throws when no reply ever holds a JSON object", async () => {
    const { complete } = scripted("no", "still no", "nope");
    await expect(generateGraphDraft(complete, "news", context)).rejects.toThrow(/JSON object/);
  });
});
