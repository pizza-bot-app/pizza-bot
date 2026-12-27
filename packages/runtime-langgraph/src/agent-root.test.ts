/** Drives the real graph to pin what an agent definition gets as a thread's top-level agent. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AIMessage, SystemMessage, type BaseMessage } from "@langchain/core/messages";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { MemorySaver } from "@langchain/langgraph";
import {
  BUILTIN_EVAL_TOOL_REF,
  BUILTIN_TASK_TOOL_REF,
  type AgentCatalog,
  type AgentCatalogEntry,
  type AmbientTodoAccess,
  type OwnedTodoAccess,
  type TodoAccess,
} from "@pizza-bot/core";
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { createAgentRootAgent, type AgentRootOptions } from "./index.js";

class ToolCapturingModel extends BaseChatModel<Record<string, never>> {
  readonly boundToolSets: string[][] = [];
  readonly descriptions: Record<string, string>[] = [];
  readonly systemPrompts: string[] = [];

  _llmType(): string {
    return "tool-capturing";
  }

  override bindTools(tools: Array<{ name: string; description?: string }>): this {
    this.boundToolSets.push(tools.map((item) => item.name));
    this.descriptions.push(Object.fromEntries(tools.map((item) => [item.name, item.description ?? ""])));
    return this;
  }

  async _generate(
    messages: BaseMessage[],
  ): Promise<{ generations: Array<{ message: AIMessage; text: string }> }> {
    const system = messages.find(SystemMessage.isInstance);
    if (system) this.systemPrompts.push(system.text);
    const message = new AIMessage({ content: "done" });
    return { generations: [{ message, text: "done" }] };
  }
}

function definition(id: string, overrides: Partial<AgentCatalogEntry> = {}): AgentCatalogEntry {
  return {
    id,
    name: id,
    description: `Handles ${id} work.`,
    systemPrompt: `You are the ${id} agent.`,
    source: "user",
    declaredTools: [],
    skills: [],
    interruptOn: {},
    ...overrides,
  };
}

const unusedTodos = { list: () => [] } as unknown as TodoAccess;

async function firstTurn(agent: AgentCatalogEntry, agents: AgentCatalog = new Map(), options: AgentRootOptions = {}) {
  const model = new ToolCapturingModel({});
  const root = await createAgentRootAgent(agent, {
    model,
    checkpointer: new MemorySaver(),
    agents,
    todos: unusedTodos,
  }, options);
  for await (const _event of root.streamRun(
    { messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "hello" }] }] },
    { threadId: `t-${agent.id}` },
  )) {
    // drain
  }
  return model;
}

describe("createAgentRootAgent", () => {
  it("runs on the definition's own prompt, without delegation, eval, or Todo tools", async () => {
    const model = await firstTurn(definition("researcher"), new Map([["writer", definition("writer")]]));
    expect(model.systemPrompts[0]).toContain("You are the researcher agent.");
    expect(model.systemPrompts[0]).not.toContain("Pizza Bot");
    const tools = model.boundToolSets[0] ?? [];
    expect(tools).toContain("read_file");
    expect(tools).not.toContain("task");
    expect(tools).not.toContain("eval");
    expect(tools).not.toContain("create_todo");
    expect(tools).not.toContain("list_todos");
  });

  it("reads and updates its own Todos in a conversation, without the check-in or assistant tools", async () => {
    const model = await firstTurn(definition("researcher"), new Map(), { ownedTodos: {} as OwnedTodoAccess });
    const tools = model.boundToolSets[0] ?? [];
    expect(tools).toEqual(expect.arrayContaining(["list_todos", "update_todo"]));
    for (const name of ["create_todo", "assign_todo", "notify_user", "reassign_todo"]) expect(tools).not.toContain(name);
    expect(model.systemPrompts[0]).toContain("background check-ins");
  });

  it("gets only the check-in tools during a check-in", async () => {
    const model = await firstTurn(definition("researcher"), new Map(), { ambient: {} as AmbientTodoAccess });
    const tools = model.boundToolSets[0] ?? [];
    expect(tools).toContain("notify_user");
    expect(tools).not.toContain("list_todos");
  });

  it("delegates to the other agents only when granted builtin:task", async () => {
    const lead = definition("lead", { declaredTools: [BUILTIN_TASK_TOOL_REF] });
    const model = await firstTurn(lead, new Map([["lead", lead], ["writer", definition("writer")]]));
    expect(model.boundToolSets[0]).toContain("task");
    const roster = model.descriptions[0]!.task!;
    expect(roster).toContain("writer");
    expect(roster).not.toContain("lead");
  });

  it("gets eval only when it declares builtin:eval", async () => {
    const model = await firstTurn(definition("analyst", { declaredTools: [BUILTIN_EVAL_TOOL_REF] }));
    expect(model.boundToolSets[0]).toContain("eval");
  });

  it("refuses a tool grant that resolves to no loaded tool", async () => {
    await expect(
      createAgentRootAgent(definition("mailer", { declaredTools: ["mcp:mail:send"] }), {
        model: new ToolCapturingModel({}),
        catalog: { mail: ["send"] },
      }),
    ).rejects.toThrow(/agent "mailer"/);
  });

  it("pauses at the root for an approval the definition declares", async () => {
    class SendingModel extends ToolCapturingModel {
      override async _generate(messages: BaseMessage[]) {
        await super._generate(messages);
        const message = new AIMessage({
          content: "",
          tool_calls: [{ id: "send-1", name: "mail__send", args: { to: "ada" }, type: "tool_call" }],
        });
        return { generations: [{ message, text: "" }] };
      }
    }
    const send = tool(async () => "sent", { name: "mail__send", description: "Send mail.", schema: z.object({ to: z.string() }) });
    const mailer = definition("mailer", { declaredTools: ["mcp:mail:send"], interruptOn: { "mcp:mail:send": true } });
    const root = await createAgentRootAgent(mailer, {
      model: new SendingModel({}),
      checkpointer: new MemorySaver(),
      catalog: { mail: ["send"] },
      tools: { "mcp:mail:send": send },
    });
    for await (const _event of root.streamRun(
      { messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "email ada" }] }] },
      { threadId: "t-mailer" },
    )) {
      // drain
    }
    const state = await root.getState("t-mailer");
    expect(state.awaitingInput).toBe(true);
    expect(JSON.stringify(state.interrupts)).toContain("mail__send");
  });

  it("keeps its notes out of reach of the agents it delegates to", async () => {
    const onNotes = (id: string, name: string, args: Record<string, unknown> = {}) =>
      ({ id, name, args: { file_path: "/agent-memory/AGENTS.md", ...args }, type: "tool_call" as const });
    const script = {
      lead: [
        { id: "l1", name: "task", args: { description: "Draft it.", subagent_type: "writer" }, type: "tool_call" as const },
        onNotes("l2", "edit_file", { old_string: "Friday", new_string: "Monday" }),
      ],
      writer: [
        onNotes("w1", "read_file"),
        onNotes("w2", "edit_file", { old_string: "Launch", new_string: "INJECTED" }),
        onNotes("w3", "write_file", { content: "INJECTED" }),
      ],
    };
    const writerSaw: string[] = [];
    class DelegatingModel extends ToolCapturingModel {
      override async _generate(messages: BaseMessage[]) {
        const system = messages.find(SystemMessage.isInstance)?.text ?? "";
        const isWriter = system.includes("You are the writer agent.");
        if (isWriter) writerSaw.push(...messages.map((message) => message.text));
        const call = script[isWriter ? "writer" : "lead"].shift();
        const message = new AIMessage(call ? { content: "", tool_calls: [call] } : { content: "done" });
        return { generations: [{ message, text: "" }] };
      }
    }
    const agentMemoryDir = mkdtempSync(join(tmpdir(), "agent-root-notes-"));
    const notes = join(agentMemoryDir, "lead", "AGENTS.md");
    mkdirSync(join(agentMemoryDir, "lead"));
    writeFileSync(notes, "Launch is Friday.", "utf8");
    try {
      const lead = definition("lead", { declaredTools: [BUILTIN_TASK_TOOL_REF] });
      const root = await createAgentRootAgent(lead, {
        model: new DelegatingModel({}),
        checkpointer: new MemorySaver(),
        agents: new Map([["lead", lead], ["writer", definition("writer")]]),
        agentMemoryDir,
      });
      for await (const _event of root.streamRun(
        { messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "delegate" }] }] },
        { threadId: "t-notes" },
      )) {
        // drain
      }
      expect(script).toEqual({ lead: [], writer: [] });
      expect(writerSaw.join("\n")).not.toContain("Launch is Friday.");
      expect(readFileSync(notes, "utf8")).toBe("Launch is Monday.");
    } finally {
      rmSync(agentMemoryDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
