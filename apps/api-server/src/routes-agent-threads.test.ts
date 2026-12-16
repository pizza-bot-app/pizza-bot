import { afterEach, describe, expect, it } from "vitest";
import { openAppDatabase, type AppDatabase } from "@pizza-bot/storage";
import type { AgentCatalogEntry } from "@pizza-bot/core";
import type { AgentHost } from "./agent-host.js";
import { langGraphRoutes } from "./routes-langgraph.js";

const open: AppDatabase[] = [];

const researcher: AgentCatalogEntry = {
  id: "researcher",
  name: "Researcher",
  description: "Finds sources.",
  systemPrompt: "Research.",
  source: "user",
  declaredTools: [],
  skills: [],
  interruptOn: {},
};

function testHost() {
  const appDb = openAppDatabase(":memory:");
  open.push(appDb);
  appDb.folders.create({ folderId: "projects", name: "Projects" });
  const host = {
    threadStore: appDb.threadStore,
    folderStore: appDb.folders,
    agentDefinition: async (id: string) => (id === researcher.id || id === "off" ? { ...researcher, id } : undefined),
    agentCatalog: async () => [
      { id: researcher.id, enabled: true },
      { id: "off", enabled: false },
    ],
  } as unknown as AgentHost;
  return { host, appDb };
}

function post(body: unknown): RequestInit {
  return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

afterEach(() => {
  for (const appDb of open.splice(0)) appDb.close();
});

describe("POST /threads with an agent", () => {
  it("records the thread with its agent and folder before any run", async () => {
    const { host, appDb } = testHost();
    const response = await langGraphRoutes(host).request(
      "/threads",
      post({ thread_id: "t1", metadata: { agent_id: "researcher", folder_id: "projects" } }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      thread_id: "t1",
      metadata: { agent_id: "researcher", folder_id: "projects" },
    });
    expect(appDb.threadStore.get("t1")).toMatchObject({ agentId: "researcher", folderId: "projects" });
  });

  it("refuses an unknown agent, a malformed id, and re-pointing an existing thread", async () => {
    const { host, appDb } = testHost();
    const routes = langGraphRoutes(host);
    expect((await routes.request("/threads", post({ thread_id: "t1", metadata: { agent_id: "ghost" } }))).status)
      .toBe(404);
    expect((await routes.request("/threads", post({ thread_id: "t1", metadata: { agent_id: 7 } }))).status)
      .toBe(400);
    expect(appDb.threadStore.get("t1")).toBeUndefined();

    appDb.threadStore.create({ threadId: "t2" });
    expect((await routes.request("/threads", post({ thread_id: "t2", metadata: { agent_id: "researcher" } }))).status)
      .toBe(409);
    expect(appDb.threadStore.get("t2")?.agentId).toBeUndefined();
  });

  it("refuses a turned-off agent", async () => {
    const { host } = testHost();
    expect((await langGraphRoutes(host).request("/threads", post({ thread_id: "t9", metadata: { agent_id: "off" } }))).status)
      .toBe(409);
  });
});

