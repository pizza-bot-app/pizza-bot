import { afterEach, describe, expect, it, vi } from "vitest";
import { openAppDatabase, type AppDatabase } from "@pizza-bot/storage";
import { pushRoutes } from "./routes-push.js";

const endpoint = "https://push.example.test/device-1";
const subscription = { endpoint, keys: { p256dh: "BPkey_-", auth: "authKey" } };

function setup(sendTest = vi.fn(async () => undefined)) {
  const app = openAppDatabase(":memory:");
  const routes = pushRoutes({
    pushNotifications: { publicKey: "public-key", sendTest },
    pushSubscriptions: app.pushSubscriptions,
  });
  const call = (method: string, path: string, body?: unknown) =>
    routes.request(path, {
      method,
      headers: { "content-type": "application/json", origin: "https://pizza.example.test" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { app, call, sendTest, routes };
}

describe("push routes", () => {
  let app: AppDatabase | undefined;
  afterEach(() => app?.close());

  it("publishes the VAPID public key", async () => {
    const ctx = setup();
    app = ctx.app;
    expect(await (await ctx.call("GET", "/push")).json()).toEqual({ publicKey: "public-key" });
  });

  it("registers a device, reads its preferences back, and updates them", async () => {
    const ctx = setup();
    app = ctx.app;
    const created = await ctx.call("PUT", "/push/subscription", { subscription });
    expect(await created.json()).toEqual({ endpoint, notifyOnUnread: true, notifyOnActionRequired: true });
    expect(app.pushSubscriptions.get(endpoint)?.origin).toBe("https://pizza.example.test");

    await ctx.call("PUT", "/push/subscription", { subscription, notifyOnUnread: false });
    const reread = await ctx.call("PUT", "/push/subscription", { subscription });
    expect(await reread.json()).toMatchObject({ notifyOnUnread: false, notifyOnActionRequired: true });
  });

  it("stores the request's own origin when Origin is opaque or not a web URL", async () => {
    const ctx = setup();
    app = ctx.app;
    for (const origin of ["null", "app://pizza-bot"]) {
      await ctx.routes.request("http://pizza.internal:8080/push/subscription", {
        method: "PUT",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({ subscription }),
      });
      expect(app.pushSubscriptions.get(endpoint)?.origin).toBe("http://pizza.internal:8080");
    }
  });

  it("rejects non-https endpoints and malformed keys", async () => {
    const ctx = setup();
    app = ctx.app;
    const insecure = await ctx.call("PUT", "/push/subscription", {
      subscription: { ...subscription, endpoint: "http://push.example.test/x" },
    });
    expect(insecure.status).toBe(400);
    const badKey = await ctx.call("PUT", "/push/subscription", {
      subscription: { endpoint, keys: { p256dh: "not base64!", auth: "a" } },
    });
    expect(badKey.status).toBe(400);
    expect(app.pushSubscriptions.list()).toEqual([]);
  });

  it("removes a device", async () => {
    const ctx = setup();
    app = ctx.app;
    await ctx.call("PUT", "/push/subscription", { subscription });
    expect((await ctx.call("POST", "/push/subscription/remove", { endpoint })).status).toBe(204);
    expect(app.pushSubscriptions.list()).toEqual([]);
  });

  it("sends a test alert and reports a push service refusal", async () => {
    const sendTest = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(Object.assign(new Error("denied"), { statusCode: 403 }));
    const ctx = setup(sendTest);
    app = ctx.app;
    expect((await ctx.call("POST", "/push/subscription/test", { endpoint })).status).toBe(404);
    await ctx.call("PUT", "/push/subscription", { subscription });
    expect((await ctx.call("POST", "/push/subscription/test", { endpoint })).status).toBe(204);
    const refused = await ctx.call("POST", "/push/subscription/test", { endpoint });
    expect(refused.status).toBe(502);
    expect(await refused.json()).toMatchObject({ detail: "The push service answered 403." });
  });
});
