import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { AgentHost } from "./agent-host.js";
import { agentRoutes } from "./routes-agents.js";
import { folderRoutes } from "./routes-folders.js";
import { graphRoutes } from "./routes-graphs.js";
import { langGraphRoutes } from "./routes-langgraph.js";
import { mcpRoutes } from "./routes-mcp.js";
import { memoryRoutes } from "./routes-memories.js";
import { protocolRoutes } from "./routes-protocol.js";
import { providerRoutes } from "./routes-providers.js";
import { settingsRoutes } from "./routes-settings.js";
import { skillRoutes } from "./routes-skills.js";
import { threadRoutes } from "./routes-threads.js";

const host = {
  whenReady: async () => {},
  agentsDirectory: async () => "/agents",
  skillsDirectory: async () => "/skills",
  memoriesDirectory: async () => "/memories",
  mcpConfigFile: async () => "/mcp.json",
  listProviders: async () => [{ id: "stub" }],
  settings: { get: () => ({}), patch: () => ({}) },
  folderStore: { update: () => undefined },
  threadStore: { update: () => undefined },
  graphRegistry: { get: async () => ({ id: "g" }) },
  threadGraph: async () => ({
    updateState: async (threadId: string) => ({ threadId, checkpointId: "c" }),
    async *getStateHistory() {},
  }),
  protocolRuns: { start: () => ({ runId: "r" }), async *observe() {} },
} as unknown as AgentHost;

function send(method: string, path: string, body: string) {
  const app = new Hono();
  for (const routes of [
    agentRoutes,
    folderRoutes,
    graphRoutes,
    threadRoutes,
    protocolRoutes,
    langGraphRoutes,
    skillRoutes,
    mcpRoutes,
    memoryRoutes,
    settingsRoutes,
    providerRoutes,
  ]) {
    app.route("/", routes(host));
  }
  return app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body,
  });
}

describe("JSON request bodies", () => {
  it.each([
    ["POST", "/folders", 400],
    ["PATCH", "/folders/f", 404],
    ["POST", "/threads", 200],
    ["PATCH", "/threads/t", 404],
    ["POST", "/threads/t/fork", 400],
    ["POST", "/threads/t/state", 200],
    ["POST", "/threads/t/history", 200],
    ["POST", "/threads/t/stream/events", 200],
    ["POST", "/agents/generate", 400],
    ["PUT", "/agents/a/enabled", 400],
    ["POST", "/graphs/generate", 400],
    ["POST", "/graphs/g/runs", 201],
    ["POST", "/skills", 400],
    ["POST", "/skills/generate", 400],
    ["PUT", "/skills/s/enabled", 400],
    ["POST", "/mcp-servers", 400],
    ["PUT", "/mcp-servers/s/enabled", 400],
    ["POST", "/memories", 400],
    ["PUT", "/memories/m", 400],
    ["PUT", "/settings", 200],
    ["PUT", "/providers/default", 400],
    ["PUT", "/providers/stub", 400],
    ["PUT", "/providers/stub/models", 400],
  ])("%s %s treats non-object JSON like an empty object", async (method, path, status) => {
    for (const body of ["null", "5", "[]"]) {
      expect((await send(method, path, body)).status, body).toBe(status);
    }
  });

  it.each([{ channels: "values" }, { channels: [1] }, { namespaces: [null] }, { namespaces: ["a"] }])(
    "refuses a malformed stream filter %j",
    async (filter) => {
      const res = await send("POST", "/threads/t/stream/events", JSON.stringify(filter));
      expect(res.status).toBe(400);
    },
  );
});
