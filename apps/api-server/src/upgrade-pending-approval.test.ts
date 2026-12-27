import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { AIMessage } from "@langchain/core/messages";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { tool } from "@langchain/core/tools";
import { PIZZA_BOT_AGENT, type AgentCatalog } from "@pizza-bot/core";
import { createPizzaBotAgent } from "@pizza-bot/runtime-langgraph";
import { openPersistence, type Persistence } from "@pizza-bot/storage";
import { z } from "zod";

describe("a conversation 1.5 left waiting for approval", () => {
  class ScriptedModel extends BaseChatModel {
    private step = 0;
    constructor(private readonly replies: string[]) {
      super({});
    }
    _llmType(): string {
      return "scripted-upgrade";
    }
    override bindTools(): this {
      return this;
    }
    async _generate() {
      const text = this.replies[Math.min(this.step++, this.replies.length - 1)]!;
      return { generations: [{ message: new AIMessage(text), text }] };
    }
  }

  let root: string;
  let persistence: Persistence | undefined;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "upgrade-1-5-approval-"));
    const db = new Database(join(root, "checkpoints.sqlite"));
    db.exec(readFileSync(new URL("./test-utils/checkpoints-1.5.0.sql", import.meta.url), "utf8"));
    db.close();
    persistence = await openPersistence({ root });
  });

  afterAll(() => {
    persistence?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("runs the approved tool once and finishes the turn", async () => {
    const threadId = "thread-1-5-approval";
    let sends = 0;
    // The 1.5 skill "specialist", as the upgrade converts it.
    const agents: AgentCatalog = new Map([["specialist", {
      id: "specialist",
      name: "specialist",
      description: "Sends.",
      systemPrompt: "Handle every request by following the `specialist` skill.",
      source: "user",
      declaredTools: ["mcp:mailer:send"],
      skills: [],
      interruptOn: { "mcp:mailer:send": { allowedDecisions: ["approve", "reject"] } },
    }]]);
    const agent = await createPizzaBotAgent(PIZZA_BOT_AGENT.systemPrompt, {
      model: new ScriptedModel(["Sent.", "All done."]),
      tools: {
        "mcp:mailer:send": tool(() => { sends++; return "sent"; }, {
          name: "mailer__send",
          description: "send",
          schema: z.object({}),
        }),
      },
      catalog: { mailer: ["send"] },
      agents,
      checkpointer: persistence!.checkpointer,
    });

    const paused = await agent.getState(threadId);
    expect(paused.awaitingInput).toBe(true);
    const interruptId = (paused.tasks ?? []).flatMap((task) => task.interrupts ?? [])[0]!.id!;
    const resume = { command: { interruptId, decisions: [{ decision: "approve" as const }] } };
    for await (const _chunk of agent.streamRun(resume, { threadId })) void _chunk;

    expect(sends).toBe(1);
    const finished = await agent.getState(threadId);
    expect(finished.awaitingInput).toBe(false);
    const { messages } = finished.values as { messages: Array<{ content: unknown }> };
    expect(messages.at(-1)!.content).toBe("All done.");
  });
});
