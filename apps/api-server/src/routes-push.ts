import { Hono, type Context } from "hono";
import type { z } from "zod";
import {
  pushEndpointRequestSchema,
  pushSubscriptionUpsertSchema,
  type PushConfig,
  type PushSubscriptionView,
} from "@pizza-bot/core";
import type { PushSubscriptionRecord, PushSubscriptionStore } from "@pizza-bot/storage";
import type { PushNotifier } from "./push-notifications.js";

export interface PushRouteHost {
  pushNotifications: Pick<PushNotifier, "publicKey" | "sendTest">;
  pushSubscriptions: PushSubscriptionStore;
}

export function pushRoutes(host: PushRouteHost): Hono {
  const app = new Hono();

  app.get("/push", (c) =>
    c.json({ publicKey: host.pushNotifications.publicKey } satisfies PushConfig),
  );

  // Re-sending the browser's current subscription without preferences is also
  // how a device reads them back: the endpoint is the only device identity.
  app.put("/push/subscription", async (c) => {
    const parsed = pushSubscriptionUpsertSchema.safeParse(await readJson(c));
    if (!parsed.success) return c.json({ error: "invalid", detail: describe(parsed.error) }, 400);
    const { subscription, notifyOnUnread, notifyOnActionRequired } = parsed.data;
    const record = host.pushSubscriptions.upsert({
      endpoint: subscription.endpoint,
      p256dh: subscription.keys.p256dh,
      auth: subscription.keys.auth,
      origin: requestOrigin(c),
      ...(notifyOnUnread === undefined ? {} : { notifyOnUnread }),
      ...(notifyOnActionRequired === undefined ? {} : { notifyOnActionRequired }),
    });
    return c.json(toView(record));
  });

  app.post("/push/subscription/remove", async (c) => {
    const parsed = pushEndpointRequestSchema.safeParse(await readJson(c));
    if (!parsed.success) return c.json({ error: "invalid", detail: describe(parsed.error) }, 400);
    host.pushSubscriptions.delete(parsed.data.endpoint);
    return c.body(null, 204);
  });

  app.post("/push/subscription/test", async (c) => {
    const parsed = pushEndpointRequestSchema.safeParse(await readJson(c));
    if (!parsed.success) return c.json({ error: "invalid", detail: describe(parsed.error) }, 400);
    const record = host.pushSubscriptions.get(parsed.data.endpoint);
    if (!record) return c.json({ error: "not_found" }, 404);
    try {
      await host.pushNotifications.sendTest(record);
    } catch (error) {
      const statusCode = (error as { statusCode?: unknown } | null)?.statusCode;
      return c.json(
        {
          error: "push_failed",
          detail:
            typeof statusCode === "number"
              ? `The push service answered ${statusCode}.`
              : error instanceof Error
                ? error.message
                : String(error),
        },
        502,
      );
    }
    return c.body(null, 204);
  });

  return app;
}

function readJson(c: Context): Promise<unknown> {
  return c.req.json().catch(() => undefined);
}

/**
 * Browsers send Origin on every fetch with a body; the request URL is a proxy's view
 * of it. An opaque `null` origin, or one that is not http(s), falls back to that view.
 */
export function requestOrigin(c: Context): string {
  const header = c.req.header("origin");
  if (header) {
    try {
      const url = new URL(header);
      if (url.protocol === "https:" || url.protocol === "http:") return url.origin;
    } catch {
      // Not a URL; use the request's own origin.
    }
  }
  return new URL(c.req.url).origin;
}

function toView(record: PushSubscriptionRecord): PushSubscriptionView {
  return {
    endpoint: record.endpoint,
    notifyOnUnread: record.notifyOnUnread,
    notifyOnActionRequired: record.notifyOnActionRequired,
  };
}

function describe(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "Request body"}: ${issue.message}`)
    .join("; ");
}
