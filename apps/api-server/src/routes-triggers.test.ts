import { describe, it, expect, afterEach } from "vitest";
import { Hono } from "hono";
import type { RunHandle } from "@pizza-bot/core";
import { openAppDatabase, type AppDatabase, type TriggerStore } from "@pizza-bot/storage";
import { triggerRoutes } from "./routes-triggers.js";
import type { TriggerService } from "./trigger-service.js";

const apps: AppDatabase[] = [];
function memStore(): TriggerStore {
  const app = openAppDatabase(":memory:");
  apps.push(app);
  return app.triggers;
}
afterEach(() => {
  for (const app of apps.splice(0)) app.close();
});

function fakeService(store: TriggerStore) {
  const invoked: Array<{ id: string; body: unknown }> = [];
  const ran: string[] = [];
  let reloads = 0;
  const service = {
    reload() {
      reloads++;
      return true;
    },
    invokeWebhook(id: string, body: unknown): { handle: RunHandle } | undefined {
      const t = store.get(id);
      if (!t || t.kind !== "webhook" || !t.enabled) return undefined;
      invoked.push({ id, body });
      return { handle: { runId: "run_wh", threadId: "thread_wh", status: "running", startedAt: 0 } };
    },
    runNow(id: string): { handle: RunHandle } | undefined {
      const t = store.get(id);
      if (!t || !t.enabled) return undefined;
      ran.push(id);
      return { handle: { runId: "run_now", threadId: "thread_now", status: "running", startedAt: 0 } };
    },
  } as unknown as TriggerService;
  return { service, invoked, ran, reloads: () => reloads };
}

function appWith(store: TriggerStore, service?: TriggerService): Hono {
  const app = new Hono();
  app.route("/", triggerRoutes(store, service));
  return app;
}

describe("trigger routes: CRUD", () => {
  it("refuses a duplicate trigger id without touching the original", async () => {
    const store = memStore();
    const app = appWith(store, fakeService(store).service);
    const create = (prompt: string) =>
      app.request("/triggers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "daily", kind: "cron", cron: "0 9 * * *", prompt }),
      });
    expect((await create("first")).status).toBe(201);
    expect((await create("second")).status).toBe(409);
    expect(store.get("daily")?.prompt).toBe("first");
  });

  it("creates, lists, gets, patches, and deletes a trigger", async () => {
    const store = memStore();
    const app = appWith(store, fakeService(store).service);

    const created = await app.request("/triggers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "t1", kind: "cron", cron: "0 9 * * *", prompt: "hi" }),
    });
    expect(created.status).toBe(201);
    expect(((await created.json()) as { id: string }).id).toBe("t1");

    const list = (await (await app.request("/triggers")).json()) as Array<{ id: string }>;
    expect(list.map((t) => t.id)).toEqual(["t1"]);

    const got = await app.request("/triggers/t1");
    expect(((await got.json()) as { cron: string }).cron).toBe("0 9 * * *");

    const patched = await app.request("/triggers/t1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    expect(((await patched.json()) as { enabled: boolean }).enabled).toBe(false);

    const del = await app.request("/triggers/t1", { method: "DELETE" });
    expect(((await del.json()) as { deleted: boolean }).deleted).toBe(true);
    expect((await app.request("/triggers/t1")).status).toBe(404);
  });

  it("accepts, renames, and rejects an over-long trigger name", async () => {
    const store = memStore();
    const app = appWith(store, fakeService(store).service);
    const post = (body: object) =>
      app.request("/triggers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    const created = await post({ id: "n1", kind: "cron", cron: "0 9 * * *", prompt: "hi", name: "Digest" });
    expect(((await created.json()) as { name?: string }).name).toBe("Digest");

    const renamed = await app.request("/triggers/n1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Morning digest" }),
    });
    expect(((await renamed.json()) as { name?: string }).name).toBe("Morning digest");

    const tooLong = await post({ kind: "cron", cron: "0 9 * * *", prompt: "hi", name: "x".repeat(81) });
    expect(tooLong.status).toBe(400);
  });

  it("validates cron expressions and timezones before persistence or reload", async () => {
    const store = memStore();
    const fake = fakeService(store);
    const app = appWith(store, fake.service);
    const invalidCron = await app.request("/triggers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "bad", kind: "cron", cron: "not a cron", prompt: "run" }),
    });
    expect(invalidCron.status).toBe(400);
    expect(store.get("bad")).toBeUndefined();
    expect(fake.reloads()).toBe(0);

    const invalidTimezone = await app.request("/triggers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "bad-tz",
        kind: "cron",

        cron: "0 9 * * *",
        prompt: "run",
        timezone: "Mars/Olympus",
      }),
    });
    expect(invalidTimezone.status).toBe(400);
    expect(store.get("bad-tz")).toBeUndefined();
    expect(fake.reloads()).toBe(0);

    const weakWebhookSecret = await app.request("/triggers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "weak-webhook",
        kind: "webhook",

        webhookSecret: "short",
      }),
    });
    expect(weakWebhookSecret.status).toBe(400);
    expect(store.get("weak-webhook")).toBeUndefined();
  });

  it("requires a non-empty seed prompt for cron triggers", async () => {
    const store = memStore();
    const fake = fakeService(store);
    const app = appWith(store, fake.service);

    for (const [id, prompt] of [["missing", undefined], ["blank", "   "]] as const) {
      const response = await app.request("/triggers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, kind: "cron", cron: "0 9 * * *", prompt }),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: "invalid",
        detail: "prompt is required for cron triggers",
      });
      expect(store.get(id)).toBeUndefined();
    }
    expect(fake.reloads()).toBe(0);
  });

  it("rejects clearing the seed prompt from an existing cron trigger", async () => {
    const store = memStore();
    store.create({
      id: "t",
      kind: "cron",
      enabled: true,
      cron: "0 9 * * *",
      prompt: "daily digest",
    });
    const fake = fakeService(store);
    const app = appWith(store, fake.service);

    const response = await app.request("/triggers/t", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: " " }),
    });
    expect(response.status).toBe(400);
    expect(store.get("t")?.prompt).toBe("daily digest");
    expect(fake.reloads()).toBe(0);
  });

  it("rejects an invalid patch without changing the stored schedule", async () => {
    const store = memStore();
    store.create({
      id: "t",
      kind: "cron",

      enabled: true,
      cron: "0 9 * * *",
      timezone: "America/Los_Angeles",
    });
    const fake = fakeService(store);
    const app = appWith(store, fake.service);
    const response = await app.request("/triggers/t", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ timezone: "invalid/timezone" }),
    });
    expect(response.status).toBe(400);
    expect(store.get("t")?.timezone).toBe("America/Los_Angeles");
    expect(fake.reloads()).toBe(0);
  });
});

describe("trigger routes: webhook invoke", () => {
  function seedWebhook(store: TriggerStore) {
    store.create({ id: "wh", kind: "webhook", enabled: true, webhookSecret: "topsecret" });
  }

  it("rejects a missing secret with 401 and does not start a run", async () => {
    const store = memStore();
    seedWebhook(store);
    const { service, invoked } = fakeService(store);
    const app = appWith(store, service);

    const res = await app.request("/triggers/wh/invoke", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "go" }),
    });
    expect(res.status).toBe(401);
    expect(invoked).toHaveLength(0);
  });

  it("rejects a wrong secret with 401", async () => {
    const store = memStore();
    seedWebhook(store);
    const { service, invoked } = fakeService(store);
    const app = appWith(store, service);

    const res = await app.request("/triggers/wh/invoke", {
      method: "POST",
      headers: { authorization: "Bearer nope" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(401);
    expect(invoked).toHaveLength(0);
  });

  it("starts a run on the correct Bearer secret", async () => {
    const store = memStore();
    seedWebhook(store);
    const { service, invoked } = fakeService(store);
    const app = appWith(store, service);

    const res = await app.request("/triggers/wh/invoke", {
      method: "POST",
      headers: { authorization: "Bearer topsecret", "content-type": "application/json" },
      body: JSON.stringify({ prompt: "go now" }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { run_id: string };
    expect(json.run_id).toBe("run_wh");
    expect(invoked).toHaveLength(1);
    expect(invoked[0]!.body).toEqual({ prompt: "go now" });
  });

  it("never returns a webhook secret from CRUD responses", async () => {
    const store = memStore();
    const app = appWith(store, fakeService(store).service);
    const created = await app.request("/triggers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "redacted",
        kind: "webhook",

        webhookSecret: "topsecret-123456",
      }),
    });
    expect(created.status).toBe(201);
    const body = (await created.json()) as Record<string, unknown>;
    expect(body.webhookSecret).toBeUndefined();
    expect(body.hasWebhookSecret).toBe(true);

    const fetched = (await (await app.request("/triggers/redacted")).json()) as Record<
      string,
      unknown
    >;
    expect(fetched.webhookSecret).toBeUndefined();
    expect(fetched.hasWebhookSecret).toBe(true);
  });

  it("also accepts the X-Trigger-Secret header", async () => {
    const store = memStore();
    seedWebhook(store);
    const { service, invoked } = fakeService(store);
    const app = appWith(store, service);

    const res = await app.request("/triggers/wh/invoke", {
      method: "POST",
      headers: { "x-trigger-secret": "topsecret", "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    expect(invoked).toHaveLength(1);
  });

  it("404s invoking a non-webhook trigger", async () => {
    const store = memStore();
    store.create({ id: "c", kind: "cron", enabled: true, cron: "0 * * * *" });
    const { service } = fakeService(store);
    const app = appWith(store, service);
    const res = await app.request("/triggers/c/invoke", { method: "POST", body: "{}" });
    expect(res.status).toBe(404);
  });
});

describe("trigger routes: run now (manual)", () => {
  it("runs an enabled cron trigger without a secret and returns the run ids", async () => {
    const store = memStore();
    store.create({ id: "c", kind: "cron", enabled: true, cron: "0 9 * * *" });
    const { service, ran } = fakeService(store);
    const app = appWith(store, service);

    const res = await app.request("/triggers/c/run", { method: "POST" });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { run_id: string; thread_id: string };
    expect(json.run_id).toBe("run_now");
    expect(json.thread_id).toBe("thread_now");
    expect(ran).toEqual(["c"]);
  });

  it("404s an unknown trigger", async () => {
    const store = memStore();
    const { service } = fakeService(store);
    const app = appWith(store, service);
    const res = await app.request("/triggers/nope/run", { method: "POST" });
    expect(res.status).toBe(404);
  });

  it("409s a disabled trigger and does not run it", async () => {
    const store = memStore();
    store.create({ id: "c", kind: "cron", enabled: false, cron: "0 9 * * *" });
    const { service, ran } = fakeService(store);
    const app = appWith(store, service);
    const res = await app.request("/triggers/c/run", { method: "POST" });
    expect(res.status).toBe(409);
    expect(ran).toHaveLength(0);
  });
});

describe("trigger routes: graph targets", () => {
  const json = (body: unknown) => ({
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  it("creates a promptless cron trigger for a known graph and rejects an unknown one", async () => {
    const store = memStore();
    const app = new Hono();
    app.route("/", triggerRoutes(store, fakeService(store).service, async (id) => id === "digest"));

    const created = await app.request("/triggers", {
      method: "POST",
      ...json({ id: "g1", kind: "cron", cron: "0 9 * * *", graphId: "digest" }),
    });
    expect(created.status).toBe(201);
    expect(store.get("g1")?.graphId).toBe("digest");

    const unknown = await app.request("/triggers", {
      method: "POST",
      ...json({ kind: "cron", cron: "0 9 * * *", graphId: "nope" }),
    });
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({ detail: "graph nope does not exist" });
  });

  it("clearing the graph target requires the prompt back", async () => {
    const store = memStore();
    const app = new Hono();
    app.route("/", triggerRoutes(store, fakeService(store).service, async () => true));
    store.create({ id: "g1", kind: "cron", cron: "0 9 * * *", graphId: "digest", enabled: true });

    const cleared = await app.request("/triggers/g1", { method: "PATCH", ...json({ graphId: "" }) });
    expect(cleared.status).toBe(400);
    const restored = await app.request("/triggers/g1", {
      method: "PATCH",
      ...json({ graphId: "", prompt: "summarize" }),
    });
    expect(restored.status).toBe(200);
    expect(store.get("g1")?.graphId).toBeUndefined();
  });

  it("clears a graph trigger's seed prompt and timezone with empty strings", async () => {
    const store = memStore();
    const app = new Hono();
    app.route("/", triggerRoutes(store, fakeService(store).service, async () => true));
    store.create({
      id: "g1",
      kind: "cron",
      cron: "0 9 * * *",
      graphId: "digest",
      prompt: "context",
      timezone: "Europe/Berlin",
      enabled: true,
    });

    const cleared = await app.request("/triggers/g1", { method: "PATCH", ...json({ prompt: "", timezone: "" }) });
    expect(cleared.status).toBe(200);
    expect(store.get("g1")?.prompt).toBeUndefined();
    expect(store.get("g1")?.timezone).toBeUndefined();

    const created = await app.request("/triggers", {
      method: "POST",
      ...json({ id: "g2", kind: "cron", cron: "0 9 * * *", graphId: "digest", timezone: "" }),
    });
    expect(created.status).toBe(201);
    expect(store.get("g2")?.timezone).toBeUndefined();
  });
});

describe("trigger routes: plugin graph targets", () => {
  const json = (body: unknown) => ({
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  it("targets a plugin graph by its qualified id and refuses ids that are neither form", async () => {
    const store = memStore();
    const app = new Hono();
    app.route("/", triggerRoutes(store, fakeService(store).service, async (id) => id === "mail-tools/triage"));

    const created = await app.request("/triggers", {
      method: "POST",
      ...json({ id: "p1", kind: "cron", cron: "0 9 * * *", graphId: "mail-tools/triage" }),
    });
    expect(created.status).toBe(201);
    expect(store.get("p1")?.graphId).toBe("mail-tools/triage");

    for (const graphId of ["mail-tools/../x", "a/b/c", "Mail/triage"]) {
      const bad = await app.request("/triggers", { method: "POST", ...json({ kind: "cron", cron: "0 9 * * *", graphId }) });
      expect(bad.status, graphId).toBe(400);
    }
  });

  it("keeps a trigger editable after its plugin graph is uninstalled", async () => {
    const store = memStore();
    const app = new Hono();
    app.route("/", triggerRoutes(store, fakeService(store).service, async (id) => id === "digest"));
    store.create({ id: "p1", kind: "cron", cron: "0 9 * * *", graphId: "gone/triage", enabled: true });

    const renamed = await app.request("/triggers/p1", {
      method: "PATCH",
      ...json({ name: "Morning triage", graphId: "gone/triage", enabled: false }),
    });
    expect(renamed.status).toBe(200);
    expect(store.get("p1")).toMatchObject({ name: "Morning triage", graphId: "gone/triage", enabled: false });

    const repointed = await app.request("/triggers/p1", { method: "PATCH", ...json({ graphId: "other/missing" }) });
    expect(repointed.status).toBe(400);
    const fixed = await app.request("/triggers/p1", { method: "PATCH", ...json({ graphId: "digest" }) });
    expect(fixed.status).toBe(200);
    expect(store.get("p1")?.graphId).toBe("digest");
  });
});

describe("trigger routes: Todo check-in schedules", () => {
  it("leaves a Todo's schedule to the Todo", async () => {
    const store = memStore();
    store.create({ id: "todo_t1", kind: "cron", cron: "0 9 * * *", todoId: "t1", enabled: true });
    store.create({ id: "daily", kind: "cron", cron: "0 8 * * *", prompt: "Brief me", enabled: true });
    const app = appWith(store, fakeService(store) as unknown as TriggerService);

    const listed = (await (await app.request("/triggers")).json()) as Array<{ id: string }>;
    expect(listed.map((trigger) => trigger.id)).toEqual(["daily"]);
    expect((await app.request("/triggers/todo_t1")).status).toBe(404);
    expect((await app.request("/triggers/todo_t1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    })).status).toBe(404);
    expect((await app.request("/triggers/todo_t1", { method: "DELETE" })).status).toBe(404);
    expect((await app.request("/triggers/todo_t1/run", { method: "POST" })).status).toBe(404);
    expect(store.get("todo_t1")?.enabled).toBe(true);
  });
});

describe("trigger routes: agent targets", () => {
  const json = (body: unknown) => ({
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const appFor = (store: TriggerStore) => {
    const app = new Hono();
    app.route(
      "/",
      triggerRoutes(store, fakeService(store).service, async () => true, async (id) =>
        id === "researcher" ? undefined : id === "off" ? "agent off is turned off" : `agent ${id} does not exist`,
      ),
    );
    return app;
  };

  it("creates a trigger for an available agent and rejects a missing or disabled one", async () => {
    const store = memStore();
    const app = appFor(store);

    const created = await app.request("/triggers", {
      method: "POST",
      ...json({ id: "a1", kind: "cron", cron: "0 9 * * *", prompt: "go", agentId: "researcher" }),
    });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ agentId: "researcher" });

    for (const [agentId, detail] of [["nope", "agent nope does not exist"], ["off", "agent off is turned off"]]) {
      const refused = await app.request("/triggers", {
        method: "POST",
        ...json({ kind: "cron", cron: "0 9 * * *", prompt: "go", agentId }),
      });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ detail });
    }
  });

  it("returns a conversation to Pizza Bot with an empty agent id", async () => {
    const store = memStore();
    const app = appFor(store);
    store.create({ id: "a1", kind: "webhook", agentId: "researcher", enabled: true, webhookSecret: "k".repeat(16) });

    const cleared = await app.request("/triggers/a1", { method: "PATCH", ...json({ agentId: "" }) });
    expect(cleared.status).toBe(200);
    expect(store.get("a1")?.agentId).toBeUndefined();
  });

  it("still saves other edits when the saved agent is gone or turned off", async () => {
    const store = memStore();
    const app = appFor(store);
    store.create({ id: "a1", kind: "cron", cron: "0 9 * * *", prompt: "go", agentId: "off", enabled: true });

    const renamed = await app.request("/triggers/a1", {
      method: "PATCH",
      ...json({ name: "Digest", prompt: "go", agentId: "off" }),
    });
    expect(renamed.status).toBe(200);
    expect(store.get("a1")).toMatchObject({ name: "Digest", agentId: "off" });

    const repointed = await app.request("/triggers/a1", { method: "PATCH", ...json({ agentId: "nope" }) });
    expect(repointed.status).toBe(400);
    expect(store.get("a1")?.agentId).toBe("off");
  });

  it("refuses a trigger that targets both a graph and an agent", async () => {
    const store = memStore();
    const app = appFor(store);
    store.create({ id: "g1", kind: "cron", cron: "0 9 * * *", graphId: "digest", enabled: true });

    const both = await app.request("/triggers/g1", { method: "PATCH", ...json({ agentId: "researcher" }) });
    expect(both.status).toBe(400);
    expect(store.get("g1")?.agentId).toBeUndefined();
  });
});
