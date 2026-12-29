import { pathToFileURL } from "node:url";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import path from "node:path";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { PROTOCOL_VERSION } from "@pizza-bot/core";
import { loadDotEnv, resolveDataRoot } from "./load-env.js";
import { AgentHost } from "./agent-host.js";
import { langGraphRoutes } from "./routes-langgraph.js";
import { triggerRoutes } from "./routes-triggers.js";
import { graphRoutes } from "./routes-graphs.js";
import {
  MAX_SKILL_JSON_BODY_BYTES,
  skillRoutes,
} from "./routes-skills.js";
import { mcpRoutes } from "./routes-mcp.js";
import { agentRoutes } from "./routes-agents.js";
import { memoryRoutes } from "./routes-memories.js";
import { settingsRoutes } from "./routes-settings.js";
import { lifecycleRoutes } from "./routes-lifecycle.js";
import { providerRoutes } from "./routes-providers.js";
import { threadRoutes } from "./routes-threads.js";
import { pluginRoutes } from "./routes-plugins.js";
import { statusRoutes } from "./routes-status.js";
import { toolsRoutes } from "./routes-tools.js";
import { runsRoutes } from "./routes-runs.js";
import { attachmentRoutes } from "./routes-attachments.js";
import { evidenceRoutes } from "./routes-evidence.js";
import { folderRoutes } from "./routes-folders.js";
import { todoRoutes } from "./routes-todos.js";
import { logRoutes } from "./routes-logs.js";
import { localFolderRoutes } from "./routes-local-folders.js";
import { mountWebApp } from "./routes-web.js";
import { pushRoutes } from "./routes-push.js";
import { limitRequestBody, MAX_REQUEST_BODY_BYTES } from "./request-limits.js";
import {
  configureLogging,
  getLogger,
  installConsoleCapture,
  installProcessErrorHandlers,
  withLogContext,
} from "@pizza-bot/logging";
import {
  applySidecarSecretUpdate,
  isSidecarSecretUpdate,
  type SidecarSecretUpdateResult,
  type SidecarStartupFailure,
} from "./sidecar-ipc.js";

export const API_VERSION = String(PROTOCOL_VERSION);

const LOCAL_ORIGINS = ["http://localhost:5173", "http://127.0.0.1:5173"];
const MIN_REMOTE_TOKEN_LENGTH = 32;

export interface ApiSecurityOptions {
  allowedOrigins?: string[];
  apiToken?: string;
  allowLocalFolderConfiguration?: boolean;
  localFolderBrowseRoots?: string[];
}

export interface ApiLoggingOptions {
  dataRoot?: string;
}

export interface ApiWebOptions {
  dir?: string;
}

export interface ServerNetworkConfig extends ApiSecurityOptions {
  hostname: string;
}

export function parseLocalFolderBrowseRoots(
  value: string | undefined,
  delimiter = path.delimiter,
): string[] {
  if (!value?.trim()) return [];
  const roots = value
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (roots.length > 32) {
    throw new Error("PIZZA_LOCAL_FOLDER_BROWSE_ROOTS accepts at most 32 paths");
  }
  return [...new Set(roots)];
}

export function resolveServerNetworkConfig(
  env: NodeJS.ProcessEnv = process.env,
): ServerNetworkConfig {
  const hostname = env.PIZZA_HOST?.trim() || "127.0.0.1";
  const configuredOrigins = parseOrigins(env.PIZZA_ALLOWED_ORIGINS);
  const localFolderBrowseRoots = parseLocalFolderBrowseRoots(
    env.PIZZA_LOCAL_FOLDER_BROWSE_ROOTS,
  );
  const apiToken = env.PIZZA_API_TOKEN?.trim() || undefined;
  if (!isLoopbackHost(hostname)) {
    if (!apiToken) {
      throw new Error("Refusing non-loopback PIZZA_HOST without PIZZA_API_TOKEN");
    }
    if (apiToken.length < MIN_REMOTE_TOKEN_LENGTH) {
      throw new Error(
        `Refusing non-loopback PIZZA_HOST with PIZZA_API_TOKEN shorter than ${MIN_REMOTE_TOKEN_LENGTH} characters`,
      );
    }
    if (configuredOrigins.length === 0) {
      throw new Error("Refusing non-loopback PIZZA_HOST without PIZZA_ALLOWED_ORIGINS");
    }
  }
  return {
    hostname,
    allowedOrigins: configuredOrigins.length > 0 ? configuredOrigins : LOCAL_ORIGINS,
    ...(apiToken ? { apiToken } : {}),
    ...(env.PIZZA_ALLOW_LOCAL_FOLDER_CONFIGURATION === "1"
      ? { allowLocalFolderConfiguration: true }
      : {}),
    ...(localFolderBrowseRoots.length > 0 ? { localFolderBrowseRoots } : {}),
  };
}

export function resolveWebDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.PIZZA_WEB_DIR?.trim() || undefined;
}

export function buildApp(
  host: AgentHost,
  security: ApiSecurityOptions = {},
  logging: ApiLoggingOptions = {},
  web: ApiWebOptions = {},
): Hono {
  const app = new Hono();
  const httpLog = getLogger("http");
  const allowedOrigins = security.allowedOrigins ?? LOCAL_ORIGINS;
  const allowedOriginSet = new Set(allowedOrigins);
  app.use("*", async (c, next) => {
    const origin = c.req.header("origin");
    if (origin !== undefined && !allowedOriginSet.has(origin)) {
      return c.json({ error: "origin_not_allowed" }, 403);
    }
    return next();
  });
  app.use(
    "*",
    cors({
      origin: allowedOrigins,
      // The SDK sends Last-Event-ID to rejoin streams and reads where a created run lives.
      allowHeaders: ["Authorization", "Content-Type", "X-Trigger-Secret", "Last-Event-ID"],
      exposeHeaders: ["Content-Location", "Location"],
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    }),
  );
  app.use(
    "*",
    limitRequestBody((method, path) => {
      // Multipart upload routes enforce their own per-artifact body limits.
      if (
        method === "POST" &&
        (path === "/attachments" || path === "/skills/import" || path === "/plugins/import")
      ) {
        return null;
      }
      const writesSkillBundle =
        (method === "POST" && path === "/skills") ||
        (method === "PATCH" && /^\/skills\/[^/]+$/.test(path));
      return writesSkillBundle ? MAX_SKILL_JSON_BODY_BYTES : MAX_REQUEST_BODY_BYTES;
    }),
  );
  app.use("*", async (c, next) => {
    const requestId = c.req.header("x-request-id")?.slice(0, 128) || randomUUID();
    const startedAt = performance.now();
    c.header("X-Request-Id", requestId);
    try {
      await withLogContext({ requestId }, next);
    } catch (error) {
      httpLog.error("HTTP request failed", error, {
        event: "http.request.failed",
        method: c.req.method,
        path: c.req.path,
        durationMs: Math.round(performance.now() - startedAt),
      });
      throw error;
    }
    const context = {
      event: "http.request",
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      durationMs: Math.round(performance.now() - startedAt),
    };
    if (isQuietRoute(c.req.method, c.req.path)) httpLog.debug("HTTP request", context);
    else if (c.res.status >= 500) httpLog.error("HTTP request", undefined, context);
    else if (c.res.status >= 400) httpLog.warn("HTTP request", context);
    else httpLog.info("HTTP request", context);
  });
  if (web.dir) {
    mountWebApp(app, {
      dir: web.dir,
      ...(security.apiToken ? { apiToken: security.apiToken } : {}),
    });
  }
  if (security.apiToken) {
    const expected = security.apiToken;
    app.use("*", async (c, next) => {
      if (
        c.req.method === "OPTIONS" ||
        c.req.path === "/ping" ||
        isWebhookInvocation(c.req.method, c.req.path)
      ) {
        return next();
      }
      const authorization = c.req.header("authorization");
      const presented = authorization?.startsWith("Bearer ")
        ? authorization.slice("Bearer ".length)
        : undefined;
      if (!presented || !sameSecret(presented, expected)) {
        return c.json({ error: "unauthorized" }, 401);
      }
      return next();
    });
  }
  app.get("/", (c) =>
    c.json({
      service: "pizza-bot",
      protocolVersion: PROTOCOL_VERSION,
      apiVersion: API_VERSION,
    }),
  );
  app.get("/ping", (c) => {
    if (host.readiness === "failed") return c.json({ status: "Unhealthy" }, 503);
    return c.json({ status: host.readiness === "warming" ? "HealthyBusy" : "Healthy" });
  });
  app.route("/", pluginRoutes(host));
  app.route("/", statusRoutes(host));
  app.route("/", toolsRoutes(host));
  // Literal thread and run routes must precede parameterized
  // LangGraph routes that could otherwise capture the same paths.
  app.route("/", threadRoutes(host));
  app.route("/", folderRoutes(host));
  app.route("/", todoRoutes(host));
  app.route("/", runsRoutes(host));
  app.route("/", langGraphRoutes(host));
  app.route("/", graphRoutes(host));
  app.route(
    "/",
    triggerRoutes(
      host.triggers,
      host.triggerService,
      async (id) => (await host.graphCatalog.get(id)) !== undefined,
      async (id) => {
        if (!(await host.agentDefinition(id))) return `agent ${id} does not exist`;
        const entry = (await host.agentCatalog()).find((agent) => agent.id === id);
        return entry?.enabled === false ? `agent ${id} is turned off; turn it on in Agents first` : undefined;
      },
    ),
  );
  app.route("/", skillRoutes(host));
  app.route("/", agentRoutes(host));
  app.route("/", mcpRoutes(host));
  app.route("/", memoryRoutes(host));
  app.route("/", settingsRoutes(host));
  app.route("/", pushRoutes(host));
  app.route(
    "/",
    localFolderRoutes(host, {
      configurable: security.allowLocalFolderConfiguration === true,
      ...(security.localFolderBrowseRoots
        ? { browseRoots: security.localFolderBrowseRoots }
        : {}),
    }),
  );
  app.route("/", lifecycleRoutes(host));
  app.route("/", providerRoutes(host));
  app.route("/", attachmentRoutes(host));
  app.route("/", evidenceRoutes(host));
  if (logging.dataRoot) app.route("/", logRoutes(logging.dataRoot));
  return app;
}

export async function main(): Promise<void> {
  loadDotEnv();
  const dataRoot = resolveDataRoot();
  const logger = configureLogging({ processName: "api", dataRoot });
  installConsoleCapture(logger.child({ component: "console" }));
  installProcessErrorHandlers(logger.child({ component: "process" }));
  logger.info("API server starting", { event: "api.starting", dataRoot });
  const port = Number(process.env.PORT ?? 8080);
  const network = resolveServerNetworkConfig();

  const webDir = resolveWebDir();
  if (webDir && network.apiToken) {
    logger.warn("Browser app publishes the API token to anyone who can reach this listener", {
      event: "api.web.token_published",
      webDir,
    });
  }
  if (network.allowedOrigins?.includes("null")) {
    logger.warn(
      'PIZZA_ALLOWED_ORIGINS includes "null", which arbitrary web content can send from a sandboxed iframe; allow app://pizza-bot for the packaged desktop app',
      { event: "api.cors.null_origin_allowed" },
    );
  }

  // Listen while initialization continues; interactive runs await the model and
  // automations await the bounded initial MCP connection pass.
  let host: AgentHost;
  try {
    host = AgentHost.createPhased({ dataRoot });
  } catch (error) {
    console.error("[api-server] could not start:", error);
    await reportStartupFailure(error);
    process.exitCode = 1;
    return;
  }
  const app = buildApp(host, network, { dataRoot }, { ...(webDir ? { dir: webDir } : {}) });
  void host
    .startAutomations()
    .catch((err) => console.error("[trigger-service] startup failed:", err));

  const onParentMessage = (message: unknown): void => {
    if (!isSidecarSecretUpdate(message)) return;
    let ok = true;
    try {
      applySidecarSecretUpdate(message);
    } catch {
      ok = false;
    }
    const result: SidecarSecretUpdateResult = {
      type: "secrets.updated",
      requestId: message.requestId,
      ok,
    };
    process.send?.(result);
  };
  process.on("message", onParentMessage);

  const server = serve({ fetch: app.fetch, hostname: network.hostname, port }, (info) => {
    console.log(
      `[api-server] listening on http://${network.hostname}:${info.port} ` +
        `model=${host.modelId} ` +
        `apiVersion=${API_VERSION} dataRoot=${dataRoot} (warming in background)`,
    );
    process.send?.({ type: "ready", port: info.port, pid: process.pid, apiVersion: API_VERSION });
  });

  host
    .whenReady()
    .then(() => console.log(`[api-server] warm: model=${host.modelId} ready`))
    .catch((err) => console.error("[api-server] warmup failed:", err));

  let closing = false;
  const shutdown = async (reason: string, exitAfter = false): Promise<void> => {
    if (closing) return;
    closing = true;
    process.off("message", onParentMessage);
    console.log(`[api-server] ${reason}: shutting down`);
    const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
    await host.close().catch((err) => console.error("[api-server] host close failed:", err));
    const forceClose = (server as { closeAllConnections?: () => void }).closeAllConnections;
    forceClose?.call(server);
    await stopped;
    if (exitAfter) process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
  // A forked sidecar must reap MCP subprocesses when its parent disappears.
  process.once("disconnect", () => void shutdown("parent disconnect", true));
  // Development may insert a wrapper process, so poll the actual supervisor too.
  const supervisorPid = Number(process.env.PIZZA_SUPERVISOR_PID);
  if (Number.isInteger(supervisorPid) && supervisorPid > 0) {
    const watch = setInterval(() => {
      try {
        process.kill(supervisorPid, 0);
      } catch {
        clearInterval(watch);
        void shutdown("supervisor gone", true);
      }
    }, 1_000);
    watch.unref();
  }
}

/** Resolves once the parent has the message, because the process ends right after. */
async function reportStartupFailure(error: unknown): Promise<void> {
  if (!process.send || !process.connected) return;
  const failure: SidecarStartupFailure = {
    type: "startup.failed",
    message: error instanceof Error ? error.message : String(error),
  };
  await new Promise<void>((resolve) => process.send!(failure, () => resolve()));
}

function isQuietRoute(method: string, path: string): boolean {
  return path.startsWith("/logs") || (method === "GET" && (path === "/ping" || path === "/status"));
}

function parseOrigins(value: string | undefined): string[] {
  return [...new Set((value ?? "").split(",").map((origin) => origin.trim()).filter(Boolean))];
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (normalized === "localhost" || normalized === "::1") return true;
  return isIP(normalized) === 4 && normalized.split(".", 1)[0] === "127";
}

function sameSecret(presented: string, expected: string): boolean {
  const left = Buffer.from(presented);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

// This endpoint enforces its own per-trigger secret, so it stays outside bearer auth.
function isWebhookInvocation(method: string, path: string): boolean {
  return method === "POST" && /^\/triggers\/[^/]+\/invoke$/.test(path);
}

// pathToFileURL handles spaces, percent encoding, and Windows drive-letter paths
// so the entry-module guard matches import.meta.url on every platform.
function pathFromArgv(): string {
  const p = process.argv[1];
  if (!p) return "";
  try {
    return pathToFileURL(p).href;
  } catch {
    return `file://${p}`;
  }
}
if (process.env.PIZZA_SERVE === "1" || import.meta.url === pathFromArgv()) {
  void main();
}
