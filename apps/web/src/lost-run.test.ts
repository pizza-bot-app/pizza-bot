import { describe, expect, it } from "vitest";
import type { Client } from "@langchain/langgraph-sdk";
import { StreamOrchestrator } from "@langchain/langgraph-sdk/ui";
import { readCutOff } from "./lost-run.js";

function state(id: string, next: string[], interrupts: unknown[] = []) {
  return {
    values: { messages: [] },
    next,
    checkpoint: { thread_id: "t", checkpoint_ns: "", checkpoint_id: id },
    parent_checkpoint: null,
    metadata: {},
    created_at: "2026-01-01T00:00:00Z",
    tasks: next.map((name) => ({ id: `task-${name}`, name, interrupts })),
  };
}

/** The real orchestrator, since how it overlaps loads is what `readCutOff` has to survive. */
async function openThread() {
  const server = { state: state("c0", []) };
  let held = 0;
  const reads: Array<() => void> = [];
  const client = {
    threads: {
      getState: async () => {
        if (reads.length < held) await new Promise<void>((resolve) => reads.push(resolve));
        return server.state;
      },
    },
    runs: { list: async () => [] },
  } as unknown as Client;
  const orchestrator = new StreamOrchestrator<Record<string, unknown>>(
    { assistantId: "a", client },
    { getClient: () => client, getAssistantId: () => "a", getMessagesKey: () => "messages" },
  );
  await orchestrator.hydrate("t");
  held = 2;
  return { orchestrator, server, reads };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("readCutOff", () => {
  it.each([
    ["finds a pending approval", [{ id: "int-1", value: { actionRequests: [] } }], false],
    ["reports unfinished work without one", [], true],
  ])("%s when the thread watcher starts another load during the read", async (_label, interrupts, expected) => {
    const { orchestrator, server, reads } = await openThread();
    server.state = state("c1", ["tools"], interrupts);

    const cutOff = readCutOff(orchestrator, "t");
    void orchestrator.hydrate("t");
    await flush();
    expect(reads).toHaveLength(2);
    reads[0]!();
    await flush();
    reads[1]!();

    expect(await cutOff).toBe(expected);
  });
});
