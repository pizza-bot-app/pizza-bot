/** Drives Todo flows through the real host, storage, and DeepAgents runtime on a scripted model. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AIMessage, SystemMessage, type BaseMessage } from "@langchain/core/messages";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { TodoEvent } from "@pizza-bot/core";
import { AgentHost } from "./agent-host.js";

type Turn = { calls: Array<{ name: string; args: Record<string, unknown> }> } | { text: string } | "hang";

/** One model for every agent; each agent's turns come from its own queue, picked by its instructions. */
class RoutedModel extends BaseChatModel<Record<string, never>> {
  readonly scripts = new Map<string, Turn[]>();
  private turn = 0;

  _llmType(): string {
    return "routed";
  }

  override bindTools(): this {
    return this;
  }

  async _generate(messages: BaseMessage[], options: { signal?: AbortSignal }) {
    const system = messages.find(SystemMessage.isInstance)?.text ?? "";
    const queue = [...this.scripts.entries()].find(([marker]) => system.includes(marker))?.[1];
    const next = queue?.shift() ?? { text: "done for now" };
    if (next === "hang") {
      await new Promise((_, reject) => options.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    }
    this.turn += 1;
    const message =
      next !== "hang" && "calls" in next
        ? new AIMessage({
            content: "",
            tool_calls: next.calls.map((call, i) => ({ id: `call-${this.turn}-${i}`, type: "tool_call" as const, ...call })),
          })
        : new AIMessage({ content: next !== "hang" ? next.text : "" });
    return { generations: [{ message, text: "" }] };
  }
}

const RESEARCHER = "You research options for the team.";
const PLANNER = "You plan team events.";

function agentFile(id: string, name: string, body: string): string {
  return `---\nname: ${id}\ndescription: ${name}\nmetadata:\n  display-name: ${name}\n---\n\n${body}\n`;
}

describe("Todo flows through the host", () => {
  let dataRoot: string;
  let pluginsDir: string;
  let host: AgentHost;
  let model: RoutedModel;

  beforeEach(async () => {
    dataRoot = mkdtempSync(join(tmpdir(), "todo-flows-"));
    mkdirSync(join(dataRoot, "agents"), { recursive: true });
    writeFileSync(join(dataRoot, "agents", "researcher.md"), agentFile("researcher", "Researcher", RESEARCHER));
    writeFileSync(join(dataRoot, "agents", "planner.md"), agentFile("planner", "Event Planner", PLANNER));
    pluginsDir = mkdtempSync(join(tmpdir(), "todo-flows-plugins-"));
    host = await AgentHost.create({ dataRoot, pluginsDir });
    model = new RoutedModel({});
    const graphs = (host as unknown as { graphs: { models: { resolveModel: (id: string) => Promise<BaseChatModel> } } })
      .graphs;
    graphs.models.resolveModel = async () => model;
    await host.agentFor();
    host.settings.patch({ enableAutomations: true });
  });

  afterEach(async () => {
    await host.close();
    for (const dir of [dataRoot, pluginsDir]) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const history = (todoId: string): TodoEvent[] => host.todoService.get(todoId)!.history;
  const kinds = (todoId: string) => history(todoId).map((event) => event.kind);
  const settled = (threadId: string) => vi.waitFor(() => expect(host.protocolRuns.isRunning(threadId)).toBe(false), { timeout: 10_000 });

  async function messagesOf(threadId: string) {
    const graph = await host.threadGraph(threadId);
    return ((await graph.getState(threadId)).values.messages ?? []) as Array<{ type?: string; role?: string }>;
  }

  it("keeps the new owner's first session after a handoff, so its next check-in continues the transcript", async () => {
    model.scripts.set(RESEARCHER, [{ calls: [{ name: "reassign_todo", args: { toAgent: "planner", note: "Book it." } }] }]);
    model.scripts.set(PLANNER, [
      { calls: [{ name: "update_todo", args: { note: "Looking at venues." } }] },
      { text: "Started." },
      { calls: [{ name: "update_todo", args: { note: "Picked the Thai place." } }] },
      { text: "Done for now." },
    ]);
    const todo = host.todoService.create({ title: "Plan the team lunch" });
    await host.todoService.assign(todo.id, { owner: "researcher" });

    await vi.waitFor(() => expect(history(todo.id).some((e) => e.note === "Looking at venues.")).toBe(true), { timeout: 10_000 });
    const plannerThread = host.todoService.get(todo.id)!.backgroundThreadId!;
    await settled(plannerThread);
    host.todoService.comment(todo.id, "Thai, please.");
    await vi.waitFor(() => expect(history(todo.id).some((e) => e.note === "Picked the Thai place.")).toBe(true), { timeout: 10_000 });
    await settled(plannerThread);

    const humans = (await messagesOf(plannerThread)).filter((m) => (m.type ?? m.role) === "human");
    expect(humans).toHaveLength(2);
  });

  it("leaves a Todo its owner finished while a comment waited complete, and runs the owner once the user reopens it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    model.scripts.set(RESEARCHER, [
      { calls: [{ name: "update_todo", args: { note: "Booked.", completed: true } }] },
      { text: "Finished." },
      { calls: [{ name: "notify_user", args: { message: "Added the walking note." } }] },
      { text: "Done." },
    ]);
    const original = model._generate.bind(model);
    let first = true;
    model._generate = async (messages, options) => {
      if (first) {
        first = false;
        await gate;
      }
      return original(messages, options);
    };
    const todo = host.todoService.create({ title: "Send the invite" });
    const assigned = await host.todoService.assign(todo.id, { owner: "researcher" });
    const thread = assigned!.backgroundThreadId!;
    await vi.waitFor(() => expect(host.protocolRuns.isRunning(thread)).toBe(true), { timeout: 10_000 });

    host.todoService.comment(todo.id, "Mention it is walking distance.");
    release();
    await settled(thread);
    expect(host.todoService.get(todo.id)!.completed).toBe(true);
    expect(kinds(todo.id).filter((kind) => kind === "check-in")).toHaveLength(1);

    host.todoService.update(todo.id, { completed: false });
    await vi.waitFor(() => expect(kinds(todo.id)).toContain("notified"), { timeout: 10_000 });
    await settled(thread);
    expect(history(todo.id).filter((e) => e.kind === "check-in").at(-1)?.reason).toBe("reopened");
    expect(host.todoService.get(todo.id)).toMatchObject({ unread: true, attention: { kind: "update", threadId: thread } });
    expect(host.threadStore.get(thread)?.unread).toBe(false);
  });

  it("reads a paused check-in as busy from its end until its pause is recorded, without marking it unread", async () => {
    model.scripts.set(RESEARCHER, [{ calls: [{ name: "ask_user", args: { question: "Window or aisle?" } }] }]);
    const todo = host.todoService.create({ title: "Book the flight" });
    const assigned = await host.todoService.assign(todo.id, { owner: "researcher" });
    const thread = assigned!.backgroundThreadId!;
    await settled(thread);
    expect(host.todoService.get(todo.id)!.work).toBeDefined();
    await vi.waitFor(() => expect(host.todoService.get(todo.id)!.work).toBe("waiting"), { timeout: 10_000 });
    expect(host.threadStore.get(thread)).toMatchObject({ awaitingAction: true, unread: false });
    expect(() => host.todoService.comment(todo.id, "Aisle.")).toThrow(/waiting for your answer/);
  });

  it("records a check-in the app closed on as cut off, and delivers its wake again after a restart", async () => {
    model.scripts.set(RESEARCHER, ["hang"]);
    const todo = host.todoService.create({ title: "Renew the passport" });
    const assigned = await host.todoService.assign(todo.id, { owner: "researcher" });
    const thread = assigned!.backgroundThreadId!;
    await vi.waitFor(() => expect(host.protocolRuns.isRunning(thread)).toBe(true), { timeout: 10_000 });
    await host.close();

    host = await AgentHost.create({ dataRoot, pluginsDir });
    const graphs = (host as unknown as { graphs: { models: { resolveModel: (id: string) => Promise<BaseChatModel> } } }).graphs;
    graphs.models.resolveModel = async () => model;
    await host.agentFor();
    expect(kinds(todo.id)).toContain("interrupted");
    host.todoService.sweepPendingWakes();
    await vi.waitFor(() => expect(kinds(todo.id).filter((kind) => kind === "check-in")).toHaveLength(2), { timeout: 10_000 });
    expect(history(todo.id).filter((e) => e.kind === "check-in").at(-1)?.reason).toBe("assigned");
  });

  it("cancels a running check-in when the user takes the Todo back", async () => {
    model.scripts.set(RESEARCHER, ["hang"]);
    const todo = host.todoService.create({ title: "Compare note apps" });
    const assigned = await host.todoService.assign(todo.id, { owner: "researcher" });
    const thread = assigned!.backgroundThreadId!;
    await vi.waitFor(() => expect(host.protocolRuns.isRunning(thread)).toBe(true), { timeout: 10_000 });

    await host.todoService.assign(todo.id, { owner: null });
    await settled(thread);
    expect(host.todoService.get(todo.id)!.owner).toBeUndefined();
    expect(kinds(todo.id).filter((kind) => kind === "check-in")).toHaveLength(1);
  });

  it("removes a deleted Todo's work thread even while its check-in runs", async () => {
    model.scripts.set(RESEARCHER, ["hang"]);
    const todo = host.todoService.create({ title: "Renew the domain" });
    const assigned = await host.todoService.assign(todo.id, { owner: "researcher" });
    const thread = assigned!.backgroundThreadId!;
    await vi.waitFor(() => expect(host.protocolRuns.isRunning(thread)).toBe(true), { timeout: 10_000 });

    host.todoService.delete(todo.id);
    await settled(thread);
    await vi.waitFor(() => expect(host.threadStore.get(thread)).toBeUndefined(), { timeout: 10_000 });
  });
});
