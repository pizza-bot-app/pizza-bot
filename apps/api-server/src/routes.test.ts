import { describe, it, expect, vi } from "vitest";
import { delimiter as pathDelimiter } from "node:path";
import { ToolMessage } from "@langchain/core/messages";
import { Client } from "@langchain/langgraph-sdk";
import { PROTOCOL_VERSION } from "@pizza-bot/core";
import type { StateHistoryOptions } from "@pizza-bot/core";
import {
  buildApp,
  parseLocalFolderBrowseRoots,
  resolveServerNetworkConfig,
} from "./index.js";
import { GraphSpecMissingError, type AgentHost } from "./agent-host.js";

function fakeHost(
  readiness: "warming" | "ready" | "failed" = "ready",
  historyCalls?: StateHistoryOptions[],
  runStarts?: Array<{ threadId: string; configurable?: Record<string, unknown> }>,
  historyTasks?: Array<{
    id: string;
    name: string;
    path?: unknown[];
    result?: unknown;
    interrupts: Array<{ id: string; value: unknown }>;
  }>,
): AgentHost {
  const host = {
    dataRoot: ":memory:",
    modelId: "fake:model",
    readiness,
    whenReady: async () => {},
    threadGraph: async () => host.agent,
    skillsDirectory: async () => null,
    listMcpServers: async () => [],
    listProviders: async () => [
      { id: "bedrock", availableWithoutConfig: false },
      { id: "anthropic", availableWithoutConfig: false },
      { id: "ollama", availableWithoutConfig: true },
    ],
    listModelCatalog: async () => ({
      models: [
        { id: "bedrock:sonnet", displayName: "Sonnet", provider: "bedrock" },
        { id: "ollama:qwen", displayName: "Qwen", provider: "ollama" },
        { id: "ollama:llama", displayName: "Llama", provider: "ollama" },
      ],
      providers: [
        { provider: "bedrock", status: "ready", modelCount: 1, stale: false },
        { provider: "anthropic", status: "error", modelCount: 0, stale: false },
        { provider: "ollama", status: "ready", modelCount: 2, stale: false },
      ],
    }),
    listDecisionModels: async () => [],
    mcpHealthSnapshot: () => ({}),
    providerConfigs: { getConfig: () => undefined },
    contextWindow: async () => undefined,
    agent: {
      async getState(threadId: string) {
        return {
          threadId,
          checkpointId: "chk1",
          values: { messages: [] },
          next: [],
          createdAt: "t0",
          interrupts: [{ id: "approval-1", value: { action: "send" } }],
        };
      },
      async *getStateHistory(threadId: string, options?: StateHistoryOptions) {
        historyCalls?.push(options ?? {});
        const checkpointNs = options?.checkpointNs;
        // Mirrors the checkpointer: paging happens at the source, not in the caller.
        const page = [
          {
            threadId,
            checkpointId: "chk2",
            checkpointNs: checkpointNs ?? "",
            values: {},
            next: [],
            createdAt: "t1",
            tasks: historyTasks,
            interrupts: [{ id: "approval-2", value: { action: "delete" } }],
          },
          { threadId, checkpointId: "chk1", values: {}, next: [], createdAt: "t0" },
        ];
        const cursor = options?.beforeCheckpointId;
        // Compares like the checkpointer's `checkpoint_id < ?` rather than locating
        // the cursor row, so a cursor outside the page behaves as it does in SQL.
        const after = cursor == null ? page : page.filter((s) => s.checkpointId < cursor);
        yield* options?.limit == null ? after : after.slice(0, options.limit);
      },
      async updateState(threadId: string) {
        return { checkpointId: "chk2", threadId };
      },
    },
    threadStore: {
      get: (threadId: string) =>
        threadId === "work-thread"
          ? { threadId, background: true }
          : threadId === "graph-thread"
            ? { threadId, graphId: "digest" }
            : undefined,
      update: (threadId: string) => ({
        threadId,
        title: "t",
        source: "user",
        pinned: false,
        createdAt: "t0",
        lastActivityAt: "t0",
      }),
      delete: () => true,
    },
    search: { deleteThread: () => {} },
    todoService: { holdsWork: () => false },
    triggers: {
      get: () => undefined,
    },
    persistence: {
      checkpointer: {
        deleteThread: async () => {},
      },
    },
    deleteThread: async () => true,
    protocolRuns: {
      start: (
        threadId: string,
        _input: unknown,
        opts?: { configurable?: Record<string, unknown> },
      ) => {
        runStarts?.push({
          threadId,
          ...(opts?.configurable ? { configurable: opts.configurable } : {}),
        });
        return { runId: "run-1", threadId };
      },
      cancel: () => false,
      isRunning: () => false,
      cancelAndWait: async () => ({ accepted: false, settled: false }),
      async *observe() {},
    },
    runs: {
      isRunning: () => false,
      get: () => undefined,
    },
    isThreadRunning: () => false,
  } as unknown as AgentHost;
  return host;
}

describe("api-server: health probe", () => {
  it("GET /ping returns Healthy", async () => {
    const res = await buildApp(fakeHost()).request("/ping");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "Healthy" });
  });

  it("GET /ping reports warming without failing the supervisor probe", async () => {
    const res = await buildApp(fakeHost("warming")).request("/ping");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "HealthyBusy" });
  });

  it("GET /ping fails after warmup rejects", async () => {
    const res = await buildApp(fakeHost("failed")).request("/ping");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "Unhealthy" });
  });

  it("GET / advertises the wire protocol version", async () => {
    const res = await buildApp(fakeHost()).request("/");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      service: "pizza-bot",
      protocolVersion: PROTOCOL_VERSION,
      apiVersion: String(PROTOCOL_VERSION),
    });
  });

  it("GET /status publishes the server timezone used by default schedules", async () => {
    const res = await buildApp(fakeHost()).request("/status");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      inference: {
        available: true,
        connected: 1,
        total: 3,
        providers: [
          { name: "bedrock", status: "unavailable", modelCount: 1 },
          { name: "anthropic", status: "unavailable", modelCount: 0 },
          { name: "ollama", status: "connected", modelCount: 2 },
        ],
      },
    });
  });

  it("GET /status counts a server serving only decision models as connected, but not as chat", async () => {
    const host = fakeHost();
    Object.assign(host, {
      listProviders: async () => [{ id: "llamacpp", label: "llama.cpp", availableWithoutConfig: true }],
      listModelCatalog: async () => ({
        models: [],
        providers: [{ provider: "llamacpp", status: "ready", modelCount: 0, stale: false }],
      }),
      listDecisionModels: async () => [{ id: "lev", provider: "llamacpp", displayName: "lev (llama.cpp)" }],
    });
    const res = await buildApp(host).request("/status");
    expect(await res.json()).toMatchObject({
      inference: {
        available: false,
        connected: 1,
        providers: [{ name: "llamacpp", status: "connected", modelCount: 0, decisionModelCount: 1 }],
      },
    });
  });
});

describe("api-server: JSON request limits", () => {
  it("accepts skill create/update bundles containing a 900 KiB binary sibling", async () => {
    const png = Buffer.alloc(900 * 1024).toString("base64");
    const payload = JSON.stringify({
      id: "image-skill",
      name: "Image skill",
      description: "Uses a reference image.",
      body: "# Image skill",
      files: [{
        path: "assets/reference.png",
        content: png,
        encoding: "base64",
        mimeType: "image/png",
      }],
    });

    for (const [method, path] of [
      ["POST", "/skills"],
      ["PATCH", "/skills/image-skill"],
    ] as const) {
      const res = await buildApp(fakeHost()).request(path, {
        method,
        headers: { "content-type": "application/json" },
        body: payload,
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: "skills_disabled" });
    }
  });

  it("keeps the ordinary limit on other skill JSON routes", async () => {
    const res = await buildApp(fakeHost()).request("/skills/generate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "x".repeat(1024 * 1024) }),
    });

    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: "request_too_large" });
  });
});

describe("api-server: network safety", () => {
  it("defaults to loopback with a fixed local origin allowlist", () => {
    expect(resolveServerNetworkConfig({})).toEqual({
      hostname: "127.0.0.1",
      allowedOrigins: ["http://localhost:5173", "http://127.0.0.1:5173"],
    });
  });

  it("refuses remote binding without both authentication and explicit origins", () => {
    expect(() => resolveServerNetworkConfig({ PIZZA_HOST: "0.0.0.0" })).toThrow("PIZZA_API_TOKEN");
    expect(() =>
      resolveServerNetworkConfig({
        PIZZA_HOST: "0.0.0.0",
        PIZZA_API_TOKEN: "a".repeat(32),
      }),
    ).toThrow("PIZZA_ALLOWED_ORIGINS");
    expect(() => resolveServerNetworkConfig({ PIZZA_HOST: "127.example.com" })).toThrow(
      "PIZZA_API_TOKEN",
    );
  });

  it("refuses a short token for non-loopback binding", () => {
    expect(() =>
      resolveServerNetworkConfig({
        PIZZA_HOST: "0.0.0.0",
        PIZZA_API_TOKEN: "secret",
        PIZZA_ALLOWED_ORIGINS: "https://pizza.example",
      }),
    ).toThrow("shorter than 32 characters");
  });

  it("allows an authenticated, origin-restricted remote configuration", () => {
    const apiToken = "a".repeat(32);
    expect(
      resolveServerNetworkConfig({
        PIZZA_HOST: "0.0.0.0",
        PIZZA_API_TOKEN: apiToken,
        PIZZA_ALLOWED_ORIGINS: "https://pizza.example, https://admin.example",
      }),
    ).toEqual({
      hostname: "0.0.0.0",
      apiToken,
      allowedOrigins: ["https://pizza.example", "https://admin.example"],
    });
  });

  it("enables local-folder configuration only when explicitly requested", () => {
    expect(
      resolveServerNetworkConfig({
        PIZZA_ALLOW_LOCAL_FOLDER_CONFIGURATION: "1",
      }),
    ).toMatchObject({ allowLocalFolderConfiguration: true });
    expect(
      resolveServerNetworkConfig({
        PIZZA_ALLOW_LOCAL_FOLDER_CONFIGURATION: "true",
      }),
    ).not.toHaveProperty("allowLocalFolderConfiguration");
  });

  it("parses backend browse roots with the host path delimiter", () => {
    expect(parseLocalFolderBrowseRoots("/srv/projects:/mnt/shared", ":")).toEqual([
      "/srv/projects",
      "/mnt/shared",
    ]);
    expect(
      parseLocalFolderBrowseRoots("C:\\Users\\builder;D:\\Shared", ";"),
    ).toEqual(["C:\\Users\\builder", "D:\\Shared"]);
    expect(
      resolveServerNetworkConfig({
        PIZZA_LOCAL_FOLDER_BROWSE_ROOTS:
          ["/srv/projects", "/mnt/shared"].join(pathDelimiter),
      }),
    ).toMatchObject({
      localFolderBrowseRoots: ["/srv/projects", "/mnt/shared"],
    });
  });

  it("actively rejects arbitrary origins", async () => {
    const app = buildApp(fakeHost(), { allowedOrigins: ["https://pizza.example"] });
    const denied = await app.request("/", { headers: { origin: "https://evil.example" } });
    expect(denied.status).toBe(403);
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();
    const allowed = await app.request("/", { headers: { origin: "https://pizza.example" } });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://pizza.example");
  });

  it("blocks a simple evil-origin POST before it can start a run", async () => {
    const starts: Array<{ threadId: string }> = [];
    const app = buildApp(fakeHost("ready", undefined, starts), {
      allowedOrigins: ["https://pizza.example"],
    });
    const res = await app.request("/threads/victim/commands", {
      method: "POST",
      headers: {
        origin: "https://evil.example",
        "content-type": "text/plain",
      },
      body: JSON.stringify({ id: 1, method: "run.start", params: { input: "attack" } }),
    });

    expect(res.status).toBe(403);
    expect(starts).toEqual([]);
  });

  it("allows missing Origin and explicitly configured Origin: null", async () => {
    const app = buildApp(fakeHost(), { allowedOrigins: ["null"] });
    expect((await app.request("/ping")).status).toBe(200);
    expect((await app.request("/ping", { headers: { origin: "null" } })).status).toBe(200);
    expect(
      (await app.request("/ping", { headers: { origin: "https://evil.example" } })).status,
    ).toBe(403);
  });

  it("permits bearer-authenticated preflights only from allowed origins", async () => {
    const app = buildApp(fakeHost(), {
      apiToken: "secret",
      allowedOrigins: ["https://pizza.example"],
    });
    const res = await app.request("/", {
      method: "OPTIONS",
      headers: {
        origin: "https://pizza.example",
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization,content-type",
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://pizza.example");
    expect(res.headers.get("access-control-allow-headers")?.toLowerCase()).toContain(
      "authorization",
    );
  });

  it("lets an allowed cross-origin client rejoin a stream with Last-Event-ID and read where its run lives", async () => {
    const app = buildApp(fakeHost(), { allowedOrigins: ["https://pizza.example"] });
    const preflight = await app.request("/threads/t1/runs/r1/stream", {
      method: "OPTIONS",
      headers: {
        origin: "https://pizza.example",
        "access-control-request-method": "GET",
        "access-control-request-headers": "last-event-id",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-headers")?.toLowerCase()).toContain("last-event-id");

    const res = await app.request("/threads/t1/runs/r1", { headers: { origin: "https://pizza.example" } });
    const exposed = res.headers.get("access-control-expose-headers")?.toLowerCase() ?? "";
    expect(exposed).toContain("content-location");
    expect(exposed).toContain("location");
  });

  it("requires the configured bearer token except for health checks", async () => {
    const app = buildApp(fakeHost(), { apiToken: "correct horse" });
    expect((await app.request("/ping")).status).toBe(200);
    expect((await app.request("/")).status).toBe(401);
    expect((await app.request("/", { headers: { authorization: "Bearer wrong" } })).status).toBe(
      401,
    );
    expect(
      (await app.request("/", { headers: { authorization: "Bearer correct horse" } })).status,
    ).toBe(200);
  });

  it("leaves per-trigger-authenticated webhook invocation outside global auth", async () => {
    const app = buildApp(fakeHost(), { apiToken: "global-secret" });
    const res = await app.request("/triggers/missing/invoke", { method: "POST" });
    expect(res.status).toBe(404);
  });
});

describe("api-server: checkpoint-shaped state surface", () => {
  it("POST /threads mints a thread id", async () => {
    const res = await buildApp(fakeHost()).request("/threads", { method: "POST", body: "{}" });
    const body = (await res.json()) as { thread_id: string; status: string };
    expect(body.thread_id).toMatch(/^thread_/);
    expect(body.status).toBe("idle");
  });

  it("answers 404 graph_missing, not 500, for a graph thread whose spec is gone", async () => {
    const host = fakeHost();
    Object.assign(host, {
      threadGraph: async () => {
        throw new GraphSpecMissingError("digest");
      },
    });
    const app = buildApp(host);
    for (const [method, path] of [
      ["GET", "/threads/graph-thread/state"],
      ["GET", "/threads/graph-thread/history"],
      ["POST", "/threads/graph-thread/history"],
    ] as const) {
      const res = await app.request(path, { method, ...(method === "POST" ? { body: "{}" } : {}) });
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ error: "graph_missing" });
    }
  });

  it("GET /threads/:id/state returns snake_case state", async () => {
    const res = await buildApp(fakeHost()).request("/threads/t1/state");
    expect(await res.json()).toMatchObject({ thread_id: "t1", checkpoint_id: "chk1", next: [], running: false });
  });

  it("preserves HITL interrupts in live and historical state", async () => {
    const app = buildApp(fakeHost());
    const live = (await (await app.request("/threads/t1/state")).json()) as {
      tasks: Array<{ interrupts: Array<{ id: string }> }>;
    };
    const history = (await (await app.request("/threads/t1/history")).json()) as Array<{
      tasks?: Array<{ interrupts: Array<{ id: string }> }>;
    }>;

    expect(live.tasks[0]?.interrupts[0]?.id).toBe("approval-1");
    expect(history[0]?.tasks?.[0]?.interrupts[0]?.id).toBe("approval-2");
  });

  it("refuses to start a chat run on a Todo work thread", async () => {
    const starts: Array<{ threadId: string; configurable?: Record<string, unknown> }> = [];
    const app = buildApp(fakeHost("ready", undefined, starts));
    const res = await app.request("/threads/work-thread/commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: 1, method: "run.start", params: { input: "hello" } }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "work_thread" });
    expect(starts).toEqual([]);
  });

  it("refuses an answer on a work thread whose Todo moved on", async () => {
    const app = buildApp(fakeHost("ready"));
    const res = await app.request("/threads/work-thread/commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: 1, method: "input.respond", params: { interrupt_id: "i1", response: "Aisle." } }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "work_thread" });
  });

  it("rejects a configurable thread ID that disagrees with the URL", async () => {
    const starts: Array<{ threadId: string; configurable?: Record<string, unknown> }> = [];
    const app = buildApp(fakeHost("ready", undefined, starts));
    const res = await app.request("/threads/url-thread/commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: 1,
        method: "run.start",
        params: {
          input: "hello",
          config: { configurable: { thread_id: "other-thread", model: "test:model" } },
        },
      }),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "thread_id_mismatch" });
    expect(starts).toEqual([]);
  });

  it("uses the URL thread and strips a matching thread ID from run options", async () => {
    const starts: Array<{ threadId: string; configurable?: Record<string, unknown> }> = [];
    const app = buildApp(fakeHost("ready", undefined, starts));
    const res = await app.request("/threads/url-thread/commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: 1,
        method: "run.start",
        params: {
          input: "hello",
          config: { configurable: { thread_id: "url-thread", model: "test:model" } },
        },
      }),
    });

    expect(res.status).toBe(200);
    expect(starts).toEqual([
      { threadId: "url-thread", configurable: { model: "test:model" } },
    ]);
  });

  it("disables reverse-proxy buffering on protocol event streams", async () => {
    const res = await buildApp(fakeHost()).request("/threads/t1/stream/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ channels: ["lifecycle"] }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("x-accel-buffering")).toBe("no");
  });

  it("stops observing when only the event stream's response is cancelled", async () => {
    const host = fakeHost();
    let observed: AbortSignal | undefined;
    host.protocolRuns.observe = async function* (_threadId, _filter, signal) {
      observed = signal;
      yield* [];
      await new Promise<void>((resolve) => {
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
    };
    const res = await buildApp(host).request("/threads/t1/stream/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ channels: ["lifecycle"] }),
    });
    expect(observed?.aborted).toBe(false);

    await res.body!.cancel();

    expect(observed?.aborted).toBe(true);
  });

  it("clears awaiting action after accepting an HITL response", async () => {
    const host = fakeHost();
    const clearThreadAwaitingAction = vi.fn(async () => {});
    host.clearThreadAwaitingAction = clearThreadAwaitingAction;
    const app = buildApp(host);

    const res = await app.request("/threads/t1/commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: 1,
        method: "input.respond",
        params: { response: { interruptId: "approval-1", decisions: [{ decision: "approve" }] } },
      }),
    });

    expect(res.status).toBe(200);
    expect(clearThreadAwaitingAction).toHaveBeenCalledWith("t1", { interruptId: "approval-1", decisions: [{ decision: "approve" }] });
  });

  const human = { interruptId: "i1", response: "yes" };
  it.each([
    ["the answer at the top level", "input.respond", human],
    ["an object answer at the top level", "input.respond", { interruptId: "i1", response: { ok: true } }],
    ["a null answer at the top level", "input.respond", { interruptId: "i1", response: null }],
    ["neither response nor decisions", "input.respond", { response: { interruptId: "i1" } }],
    ["a bare interrupt id", "input.respond", { interruptId: "i1" }],
    ["no interrupt id", "input.respond", { response: { response: "yes" } }],
    ["decisions that are not a list", "input.respond", { response: { interruptId: "i1", decisions: "approve" } }],
    ["a decision that is not an object", "input.respond", { response: { interruptId: "i1", decisions: [null] } }],
    ["an unknown decision", "input.respond", { response: { interruptId: "i1", decisions: [{ decision: "deny" }] } }],
    ["no decisions in the list", "input.respond", { response: { interruptId: "i1", decisions: [] } }],
    [
      "both an answer and decisions",
      "input.respond",
      { response: { interruptId: "i1", response: "yes", decisions: [{ decision: "approve" }] } },
    ],
    ["a decision under the wrong key", "input.respond", { response: { interruptId: "i1", decisions: [{ type: "reject" }] } }],
    ["no params", "input.respond", undefined],
    ["an empty resume in run.start", "run.start", { input: { command: { interruptId: "i1" } } }],
  ])("rejects a resume with %s, naming the expected shape", async (_label, method, params) => {
    const starts: Array<{ threadId: string }> = [];
    const res = await buildApp(fakeHost("ready", undefined, starts)).request("/threads/t1/commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: 4, method, params }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      type: "error",
      id: 4,
      error: "invalid_argument",
      message: expect.stringContaining("{ interruptId, response }"),
    });
    expect(starts).toEqual([]);
  });

  const graphConfig = (graph_id: string) => ({ config: { configurable: { graph_id } } });
  it.each([
    ["a chat message on a graph thread", "graph-thread", "run.start", { input: { messages: [] } }, "graph_thread"],
    [
      "a chat message naming the thread's own graph",
      "graph-thread",
      "run.start",
      { input: { messages: [] }, ...graphConfig("digest") },
      "graph_thread",
    ],
    ["a graph on a chat thread", "chat", "run.start", { input: {}, ...graphConfig("digest") }, "graph_mismatch"],
    ["another graph on a graph thread", "graph-thread", "run.start", { ...graphConfig("other") }, "graph_mismatch"],
    ["a resume naming another graph", "graph-thread", "input.respond", { response: human, ...graphConfig("other") }, "graph_mismatch"],
  ])("refuses %s with 409 before starting a run", async (_label, threadId, method, params, error) => {
    const starts: Array<{ threadId: string }> = [];
    const res = await buildApp(fakeHost("ready", undefined, starts)).request(`/threads/${threadId}/commands`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: 5, method, params }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ type: "error", id: 5, error });
    expect(starts).toEqual([]);
  });

  it("accepts an answer to a graph thread's pause", async () => {
    const starts: Array<{ threadId: string }> = [];
    const host = fakeHost("ready", undefined, starts);
    host.clearThreadAwaitingAction = async () => {};
    const res = await buildApp(host).request("/threads/graph-thread/commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: 6, method: "input.respond", params: { response: human } }),
    });
    expect(res.status).toBe(200);
    expect(starts).toHaveLength(1);
  });

  it("refuses an unrecognized command method with 422 and an unknown_command envelope", async () => {
    const starts: Array<{ threadId: string }> = [];
    const app = buildApp(fakeHost("ready", undefined, starts));
    const res = await app.request("/threads/t1/commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: 7, method: "pizza.order", params: { toppings: ["pineapple"] } }),
    });

    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      type: "error",
      id: 7,
      error: "unknown_command",
      message: 'unknown command method "pizza.order"',
    });
    expect(starts).toEqual([]);
  });

  it("refuses an object body with no method as unknown_command", async () => {
    const res = await buildApp(fakeHost()).request("/threads/t1/commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "hello" }),
    });

    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ type: "error", id: null, error: "unknown_command" });
  });

  it.each([
    ["JSON null", "null"],
    ["a JSON array", "[]"],
    ["a JSON string", '"run.start"'],
    ["unparseable text", "{not json"],
  ])("rejects %s as invalid_argument instead of crashing", async (_label, body) => {
    const res = await buildApp(fakeHost()).request("/threads/t1/commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ type: "error", id: null, error: "invalid_argument" });
  });

  it("keeps the empty 204 for a run.stop with nothing to stop", async () => {
    const res = await buildApp(fakeHost()).request("/threads/t1/commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: 8, method: "run.stop", params: {} }),
    });

    expect(res.status).toBe(204);
  });

  it("fails an unknown command in one attempt through the SDK's default retrying transport", async () => {
    const app = buildApp(fakeHost());
    const fetchSpy = vi.fn(async (input: string | URL, init?: RequestInit) =>
      app.request(String(input).replace(/^https?:\/\/[^/]+/, ""), init),
    );
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const client = new Client({ apiUrl: "http://pizza.test" });
      const thread = client.threads.stream("t1", { assistantId: "pizza-bot" });

      await expect(thread.state.fork({ checkpoint_id: "chk1" })).rejects.toThrow(/422/);
    } finally {
      vi.unstubAllGlobals();
    }

    const commandCalls = fetchSpy.mock.calls.filter(([url]) => String(url).endsWith("/threads/t1/commands"));
    expect(commandCalls).toHaveLength(1);
  });

  it("GET /threads/:id/history returns the checkpoint list (newest-first)", async () => {
    const res = await buildApp(fakeHost()).request("/threads/t1/history");
    const list = (await res.json()) as Array<{ thread_id: string; checkpoint_id: string }>;
    expect(list.map((s) => s.checkpoint_id)).toEqual(["chk2", "chk1"]);
  });

  it("POST /threads/:id/history returns the checkpoint list", async () => {
    const res = await buildApp(fakeHost()).request("/threads/t1/history", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ limit: 10 }),
    });
    expect(res.status).toBe(200);
    const list = (await res.json()) as Array<{ checkpoint_id: string }>;
    expect(list.map((s) => s.checkpoint_id)).toEqual(["chk2", "chk1"]);
  });

  it("POST /threads/:id/history honors `limit`", async () => {
    const res = await buildApp(fakeHost()).request("/threads/t1/history", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ limit: 1 }),
    });
    const list = (await res.json()) as Array<{ checkpoint_id: string }>;
    expect(list.map((s) => s.checkpoint_id)).toEqual(["chk2"]);
  });

  it("POST /threads/:id/history forwards a scoped `checkpoint.checkpoint_ns`", async () => {
    const calls: StateHistoryOptions[] = [];
    const res = await buildApp(fakeHost("ready", calls)).request("/threads/t1/history", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ limit: 1, checkpoint: { checkpoint_ns: "tools:sub-1" } }),
    });
    expect(res.status).toBe(200);
    expect(calls).toEqual([{ limit: 1, checkpointNs: "tools:sub-1" }]);
  });

  it("preserves checkpoint and Pregel task metadata used for subagent hydration", async () => {
    const tasks = [{
      id: "worker-uuid",
      name: "tools",
      path: ["__pregel_push", 0],
      result: {
        messages: [new ToolMessage({
          tool_call_id: "task-call-1",
          content: "finished",
        })],
      },
      interrupts: [],
    }];
    const res = await buildApp(fakeHost("ready", undefined, undefined, tasks)).request(
      "/threads/t1/history",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ limit: 1 }),
      },
    );
    const [state] = (await res.json()) as Array<{
      checkpoint: { checkpoint_id: string; checkpoint_ns: string };
      tasks: typeof tasks;
    }>;

    expect(state?.checkpoint).toEqual({
      thread_id: "t1",
      checkpoint_ns: "",
      checkpoint_id: "chk2",
      checkpoint_map: null,
    });
    expect(state?.tasks).toEqual([{
      id: "worker-uuid",
      name: "tools",
      path: ["__pregel_push", 0],
      result: {
        messages: [{
          content: "finished",
          tool_call_id: "task-call-1",
          additional_kwargs: {},
          response_metadata: {},
          type: "tool",
        }],
      },
      interrupts: [],
      checkpoint: null,
    }]);
  });

  it("POST /threads/:id/history without a checkpoint scopes to the root thread", async () => {
    const calls: StateHistoryOptions[] = [];
    await buildApp(fakeHost("ready", calls)).request("/threads/t1/history", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ limit: 1 }),
    });
    expect(calls).toEqual([{ limit: 1 }]);
  });

  it("POST /threads/:id/history `before` is an exclusive cursor", async () => {
    const res = await buildApp(fakeHost()).request("/threads/t1/history", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ limit: 10, before: { configurable: { checkpoint_id: "chk2" } } }),
    });
    const list = (await res.json()) as Array<{ checkpoint_id: string }>;
    expect(list.map((s) => s.checkpoint_id)).toEqual(["chk1"]);
  });

  // Resolving the cursor in SQL rather than by locating its row is deliberately
  // more useful than the equality scan it replaces, which returned nothing here.
  it("POST /threads/:id/history returns earlier rows for a cursor absent from the page", async () => {
    const res = await buildApp(fakeHost()).request("/threads/t1/history", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ limit: 10, before: { configurable: { checkpoint_id: "chk15" } } }),
    });
    const list = (await res.json()) as Array<{ checkpoint_id: string }>;
    expect(list.map((s) => s.checkpoint_id)).toEqual(["chk1"]);
  });

  it("POST /threads/:id/history returns a full page for a cursor newer than every row", async () => {
    const res = await buildApp(fakeHost()).request("/threads/t1/history", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ limit: 10, before: { configurable: { checkpoint_id: "chk3" } } }),
    });
    const list = (await res.json()) as Array<{ checkpoint_id: string }>;
    expect(list.map((s) => s.checkpoint_id)).toEqual(["chk2", "chk1"]);
  });

  it("POST /threads/:id/history forwards the SDK's second-page cursor with the limit", async () => {
    const calls: StateHistoryOptions[] = [];
    await buildApp(fakeHost("ready", calls)).request("/threads/t1/history", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ limit: 20, before: { configurable: { checkpoint_id: "chk2" } } }),
    });
    expect(calls).toEqual([{ limit: 20, beforeCheckpointId: "chk2" }]);
  });

  it("GET /threads/:id/history requests a bounded page", async () => {
    const calls: StateHistoryOptions[] = [];
    await buildApp(fakeHost("ready", calls)).request("/threads/t1/history");
    expect(calls).toEqual([{ limit: 10 }]);
  });

  // JSON `1e309` parses to Infinity, which the saver would interpolate as `LIMIT NaN`,
  // so these cases are sent as raw bodies rather than through JSON.stringify.
  it.each([
    ["fractional", '{"limit":2.7}', 2],
    ["at the maximum", '{"limit":100}', 100],
    ["just above the maximum", '{"limit":101}', 100],
    ["above the maximum", '{"limit":1000000}', 100],
    ["zero", '{"limit":0}', 10],
    ["negative", '{"limit":-5}', 10],
    ["infinite", '{"limit":1e309}', 10],
    ["non-numeric", '{"limit":"20"}', 10],
    ["absent", "{}", 10],
  ])("POST /threads/:id/history bounds a %s `limit`", async (_label, body, expected) => {
    const calls: StateHistoryOptions[] = [];
    const res = await buildApp(fakeHost("ready", calls)).request("/threads/t1/history", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    expect(res.status).toBe(200);
    expect(calls).toEqual([{ limit: expected }]);
  });

  it("POST /threads/:id/history returns the full page when `limit` equals the available row count", async () => {
    const res = await buildApp(fakeHost()).request("/threads/t1/history", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ limit: 2 }),
    });
    const list = (await res.json()) as Array<{ checkpoint_id: string }>;
    expect(list.map((s) => s.checkpoint_id)).toEqual(["chk2", "chk1"]);
  });

  // `fakeHost`'s source mirrors the checkpointer and honors `limit` itself, so it
  // can't exercise collectHistory's defensive `break` (routes-langgraph.ts). This
  // fake deliberately ignores `limit` and over-yields, the only way to prove the
  // route still truncates if a future source doesn't bound its own reads.
  it("POST /threads/:id/history truncates when the source over-yields past the limit", async () => {
    const host = fakeHost();
    host.agent.getStateHistory = async function* (threadId: string) {
      for (const checkpointId of ["chk5", "chk4", "chk3", "chk2", "chk1"]) {
        yield { threadId, checkpointId, values: {}, next: [], createdAt: "t0" };
      }
    };

    const res = await buildApp(host).request("/threads/t1/history", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ limit: 2 }),
    });
    const list = (await res.json()) as Array<{ checkpoint_id: string }>;
    expect(list.map((s) => s.checkpoint_id)).toEqual(["chk5", "chk4"]);
  });

});
