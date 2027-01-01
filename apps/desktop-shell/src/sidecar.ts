/** Supervises the local API sidecar from handshake through shutdown. */
import { fork, execFileSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { StringDecoder } from "node:string_decoder";
import { pathToFileURL } from "node:url";
import {
  isDesktopSecretName,
  isSidecarSecretUpdateResult,
  isSidecarStartupFailure,
  type SidecarSecretUpdate,
} from "@pizza-bot/api-server/sidecar-ipc";
import { findSystemNode } from "@pizza-bot/plugin-sdk/runtime-resolver";
import {
  applyProbe,
  DEFAULT_HEALTH_POLICY,
  initialHealthState,
  type HealthPolicyLimits,
  type HealthState,
  type ProbeOutcome,
} from "./sidecar-health.js";
import { DESKTOP_RENDERER_ORIGIN } from "./renderer-protocol.js";

/**
 * Development native modules target system Node's ABI, not Electron's. Resolve a
 * system Node when this process is Electron; plain Node can use its own executable.
 */
function resolveNodeExecPath(): { execPath?: string } {
  const isElectron = Boolean((process as { versions: { electron?: string } }).versions.electron);
  if (!isElectron) return {};
  const found = findSystemNode();
  return found ? { execPath: found } : {};
}

/**
 * Use the tsx CLI for the cross-package TS graph. Node strip-only mode rejects
 * parameter properties, and loader-only registration breaks vendored CJS interop.
 */
function defaultTsxCli(): string {
  const require = createRequire(import.meta.url);
  try {
    return require.resolve("tsx/cli");
  } catch {
    const pkg = require.resolve("tsx/package.json");
    return pathToFileURL(pkg).href;
  }
}

export interface SidecarHandshake {
  type: "ready";
  port: number;
  pid: number;
  apiVersion: string;
}

export interface SidecarOptions {
  serverModulePath: string;
  tsxCli?: string;
  nodePath?: string;
  /** Prevent native resolution from finding a wrong-ABI module outside the app. */
  nativeModulesPath?: string;
  /** Node binary for independent stdio MCP processes. */
  mcpNodePath?: string;
  mcpNodeIsElectron?: boolean;
  dataRoot: string;
  apiToken?: string;
  /** CORS allowlist for the child; defaults to the desktop app origin plus Vite dev origins. */
  allowedOrigins?: string;
  /**
   * Decrypted secret values keyed by env-ref name. Fixed sidecar variables override
   * this map so secrets cannot shadow process configuration.
   */
  extraEnv?: Record<string, string>;
  /** Live extra-env supplier read on every spawn (initial boot and restarts). */
  getExtraEnv?: () => Record<string, string>;
  /**
   * Packaged contribution roots. Bundle-relative fallbacks resolve outside the
   * application, so packaged children require explicit resource paths.
   */
  pluginsDir?: string;
  builtinSkillsDir?: string;
  /** Unpacked smolvm release; only locates the binary, `PIZZA_SANDBOX` still opts in. */
  smolvmDir?: string;
  expectedApiVersion: string;
  healthIntervalMs?: number;
  healthTimeoutMs?: number;
  /** Patience knobs for the health probe; each falls back to the shared default. */
  healthPolicy?: Partial<HealthPolicyLimits>;
  lifecycleTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  /** Restarts tolerated before the breaker trips, unless the child stabilizes. */
  maxRestarts?: number;
  /**
   * Graceful-stop deadline before group SIGKILL. The default 10s exceeds the
   * stdio MCP close sequence, which may take about 4s.
   */
  stopTimeoutMs?: number;
  fetch?: typeof fetch;
  onFatal?: (err: Error) => void;
  onReady?: (handshake: SidecarHandshake) => void;
  onEndpointChanged?: (baseUrl: string, handshake: SidecarHandshake) => void;
  /** Reports every probe the child did not answer as healthy, kill or not. */
  onHealthProbeFailed?: (report: HealthProbeReport) => void;
  /**
   * Reports every exit other than a `stop()` shutdown, carrying the last text
   * the child printed. `ordered` distinguishes a kill this supervisor itself
   * decided (health policy, a failed resume) from the child dying on its own —
   * but the output still ships either way: a kill is usually a *reaction* to
   * something already wrong (a wedged event loop, thrashing on OOM), and a
   * native crash or OOM kill never reaches a JS exception handler at all, so
   * this captured output is often the only surviving evidence of the cause.
   */
  onChildExit?: (report: SidecarChildExitReport) => void;
}

export interface HealthProbeReport {
  outcome: ProbeOutcome;
  consecutiveFailures: number;
  killing: boolean;
}

export interface SidecarChildExitReport {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** True when this supervisor itself ordered the kill that produced this exit. */
  ordered: boolean;
  /** Last text of the child's stdout/stderr, oldest-first, capped per stream. */
  stdoutTail: string;
  stderrTail: string;
}

export interface Sidecar {
  readonly baseUrl: string;
  readonly handshake: SidecarHandshake;
  updateSecrets(values: Record<string, string | null>): Promise<void>;
  suspend(): Promise<boolean>;
  resume(): Promise<boolean>;
  stop(): Promise<void>;
}

function isHandshake(msg: unknown): msg is SidecarHandshake {
  return (
    typeof msg === "object" &&
    msg !== null &&
    (msg as { type?: unknown }).type === "ready" &&
    typeof (msg as { port?: unknown }).port === "number" &&
    typeof (msg as { pid?: unknown }).pid === "number" &&
    typeof (msg as { apiVersion?: unknown }).apiVersion === "string"
  );
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const isWindows = process.platform === "win32";

export async function fetchWithTimeout(
  doFetch: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      ac.abort();
      reject(new Error(`request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([
      doFetch(url, { ...init, signal: ac.signal }),
      timeout,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Kill the entire sidecar process tree to avoid orphaning stdio MCP servers.
 * POSIX uses the detached process group; Windows uses `taskkill /T`.
 */
function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  if (isWindows) {
    try {
      execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } catch {
      try {
        child.kill(signal);
      } catch {
        // Process already exited.
      }
    }
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Process already exited.
    }
  }
}

/** Characters of trailing output kept per stream; enough for a stack trace, not a memory leak. */
const OUTPUT_TAIL_CHARS = 8_000;

/** Slicing a JS string can strand a lone low surrogate at the cut point. */
function clampTail(text: string): string {
  if (text.length <= OUTPUT_TAIL_CHARS) return text;
  const sliced = text.slice(-OUTPUT_TAIL_CHARS);
  const first = sliced.charCodeAt(0);
  return first >= 0xdc00 && first <= 0xdfff ? sliced.slice(1) : sliced;
}

let stdioErrorGuardInstalled = false;
/**
 * `process.stdout`/`stderr` are this process's own streams, reused across every
 * spawn, so a dead-pipe write on one must not raise an unhandled `'error'` and
 * take Electron's main process down with it — install the no-op listener once.
 */
function installStdioErrorGuard(): void {
  if (stdioErrorGuardInstalled) return;
  stdioErrorGuardInstalled = true;
  process.stdout.on("error", () => {});
  process.stderr.on("error", () => {});
}

export interface OutputCapture {
  getTails(): { stdoutTail: string; stderrTail: string };
}

/**
 * Tees the child's stdout/stderr to this process (dev console visibility) while
 * also keeping a bounded, redacted tail of each, so a death with no JS
 * exception handler — a native crash, an OOM kill — still leaves a trace in
 * `onChildExit`.
 */
export function attachOutputCapture(
  child: ChildProcess,
  knownSecrets: readonly string[] | (() => readonly string[]),
): OutputCapture {
  installStdioErrorGuard();
  const redact = (text: string): string => {
    const secrets = typeof knownSecrets === "function" ? knownSecrets() : knownSecrets;
    let out = text;
    for (const secret of secrets) out = out.split(secret).join("<redacted>");
    return out;
  };
  const tee = (
    source: NodeJS.ReadableStream | null | undefined,
    sink: NodeJS.WritableStream,
  ): (() => string) => {
    let decoder: StringDecoder | undefined;
    let tail = "";
    source?.pipe(sink);
    source?.on("data", (chunk: Buffer) => {
      decoder ??= new StringDecoder("utf8");
      tail = clampTail(tail + decoder.write(chunk));
    });
    return () => redact(tail);
  };
  const readStdout = tee(child.stdout, process.stdout);
  const readStderr = tee(child.stderr, process.stderr);
  return { getTails: () => ({ stdoutTail: readStdout(), stderrTail: readStderr() }) };
}

async function spawnOnce(
  opts: SidecarOptions,
  extraEnv: Record<string, string>,
  getKnownSecrets: () => readonly string[],
): Promise<{ child: ChildProcess; handshake: SidecarHandshake; output: OutputCapture }> {
  const handshakeTimeoutMs = opts.handshakeTimeoutMs ?? 30_000;

  // Packaged natives are rebuilt for Electron's ABI; development natives target
  // system Node. Keep each server entry on the matching executable.
  const isBuiltJs = opts.serverModulePath.endsWith(".js");
  const [forkTarget, forkArgs] = isBuiltJs
    ? [opts.serverModulePath, [] as string[]]
    : [opts.tsxCli ?? defaultTsxCli(), [opts.serverModulePath]];

  const execPathOpt = isBuiltJs
    ? {}
    : opts.nodePath
      ? { execPath: opts.nodePath }
      : resolveNodeExecPath();

  const child = fork(forkTarget, forkArgs, {
    ...execPathOpt,
    env: {
      ...process.env,
      // Fixed variables below override decrypted secrets.
      ...extraEnv,
      ELECTRON_RUN_AS_NODE: "1",
      // Packaged paths with spaces can break the entry's import.meta.url guard.
      PIZZA_SERVE: "1",
      // Constrain native resolution to the unpacked, matching-ABI modules.
      ...(opts.nativeModulesPath ? { NODE_PATH: opts.nativeModulesPath } : {}),
      ...(opts.mcpNodePath ? { PIZZA_MCP_NODE_PATH: opts.mcpNodePath } : {}),
      PIZZA_MCP_ELECTRON_RUN_AS_NODE:
        opts.mcpNodePath && opts.mcpNodeIsElectron ? "1" : "0",
      ...(opts.pluginsDir ? { PIZZA_PLUGINS_DIR: opts.pluginsDir } : {}),
      ...(opts.builtinSkillsDir
        ? { PIZZA_BUILTIN_SKILLS_DIR: opts.builtinSkillsDir }
        : {}),
      ...(opts.smolvmDir ? { PIZZA_SMOLVM_DIR: opts.smolvmDir } : {}),
      // The child reaps MCP servers if this supervisor dies without disconnecting.
      PIZZA_SUPERVISOR_PID: String(process.pid),
      PORT: "0",
      PIZZA_HOST: "127.0.0.1",
      PIZZA_API_TOKEN: opts.apiToken ?? "",
      PIZZA_ALLOWED_ORIGINS:
        opts.allowedOrigins ??
        `${DESKTOP_RENDERER_ORIGIN},http://localhost:5173,http://127.0.0.1:5173`,
      PIZZA_DATA_ROOT: opts.dataRoot,
      PIZZA_ALLOW_LOCAL_FOLDER_CONFIGURATION: "1",
    },
    // Piped (not "inherit") so a native crash's stderr survives the process,
    // not just the terminal it happened to be attached to.
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    // POSIX process groups make MCP grandchildren killable as one tree.
    detached: !isWindows,
  });
  // These values live only in the child's env (above), never in this process's
  // own — its structured logger's env-derived redaction never sees them, so
  // raw captured output needs its own pass to keep them out of the desktop log.
  const output = attachOutputCapture(child, getKnownSecrets);

  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      killTree(child, "SIGKILL");
      reject(new Error(`sidecar handshake timed out after ${handshakeTimeoutMs}ms`));
    }, handshakeTimeoutMs);
    timer.unref?.();

    const onMessage = (msg: unknown): void => {
      if (isSidecarStartupFailure(msg)) {
        cleanup();
        killTree(child, "SIGKILL");
        reject(new Error(msg.message));
        return;
      }
      if (!isHandshake(msg)) return;
      cleanup();
      if (msg.apiVersion !== opts.expectedApiVersion) {
        killTree(child, "SIGKILL");
        reject(
          new Error(
            `sidecar apiVersion mismatch: expected ${opts.expectedApiVersion}, got ${msg.apiVersion}`,
          ),
        );
        return;
      }
      resolve({ child, handshake: msg, output });
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      cleanup();
      const { stderrTail } = output.getTails();
      reject(
        new Error(
          `sidecar exited before handshake (code=${code} signal=${signal})${
            stderrTail ? `; stderr: ${stderrTail}` : ""
          }`,
        ),
      );
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(new Error(`sidecar failed to fork: ${err.message}`));
    };
    function cleanup(): void {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
      child.off("error", onError);
    }

    child.on("message", onMessage);
    child.on("exit", onExit);
    child.on("error", onError);
  });
}

/** Start the sidecar with health checks, restart backoff, and graceful shutdown. */
export async function startSidecar(opts: SidecarOptions): Promise<Sidecar> {
  const doFetch = opts.fetch ?? globalThis.fetch;
  const healthIntervalMs = opts.healthIntervalMs ?? 5_000;
  const healthTimeoutMs = opts.healthTimeoutMs ?? 3_000;
  const lifecycleTimeoutMs = opts.lifecycleTimeoutMs ?? 60_000;
  const maxRestarts = opts.maxRestarts ?? 5;
  const stopTimeoutMs = opts.stopTimeoutMs ?? 10_000;
  const healthPolicy: HealthPolicyLimits = {
    ...DEFAULT_HEALTH_POLICY,
    ...opts.healthPolicy,
  };

  let child: ChildProcess;
  let handshake: SidecarHandshake;
  let output: OutputCapture;
  let baseUrl: string;
  let stopped = false;
  let healthTimer: NodeJS.Timeout | undefined;
  let health: HealthState;
  let restartAttempts = 0;
  let restartInFlight: Promise<void> | undefined;
  let secretRequestId = 0;
  // Tags onChildExit's report as `ordered` when this child is the one the
  // supervisor itself just killed (health policy, a failed resume). Keyed on
  // the child, not a bare flag, so a kill that never lands can't mislabel a
  // later, unrelated exit as ordered.
  let killOrdered: ChildProcess | undefined;

  const currentExtraEnv: Record<string, string> = { ...(opts.extraEnv ?? {}) };
  // Retain every secret ever passed to the child so crash tails still redact
  // values that were later rotated or deleted.
  const seenSecrets = new Set<string>();
  const recordSecrets = (values: Iterable<string | null | undefined>): void => {
    for (const value of values) {
      if (typeof value === "string" && value.length >= 4) seenSecrets.add(value);
    }
  };
  recordSecrets([opts.apiToken, ...Object.values(currentExtraEnv)]);
  const resolveExtraEnv = (): Record<string, string> => {
    const resolved = opts.getExtraEnv ? opts.getExtraEnv() : { ...currentExtraEnv };
    recordSecrets(Object.values(resolved));
    return resolved;
  };
  const getKnownSecrets = (): readonly string[] =>
    [...seenSecrets].sort((a, b) => b.length - a.length);

  const boot = await spawnOnce(opts, resolveExtraEnv(), getKnownSecrets);
  child = boot.child;
  handshake = boot.handshake;
  output = boot.output;
  baseUrl = `http://127.0.0.1:${handshake.port}`;
  health = initialHealthState(Date.now());
  opts.onReady?.(handshake);

  async function probe(): Promise<ProbeOutcome> {
    try {
      const res = await fetchWithTimeout(
        doFetch,
        `${baseUrl}/ping`,
        {},
        healthTimeoutMs,
      );
      if (!res.ok) return "unhealthy";
      const body = (await res.json()) as { status?: string };
      if (body.status === "Healthy") return "healthy";
      if (body.status === "HealthyBusy") return "warming";
      return "unhealthy";
    } catch {
      return "unreachable";
    }
  }

  async function ping(): Promise<boolean> {
    const outcome = await probe();
    return outcome === "healthy" || outcome === "warming";
  }

  async function postLifecycle(
    event: "suspend" | "resume",
    timeoutMs: number,
  ): Promise<boolean> {
    try {
      const res = await fetchWithTimeout(
        doFetch,
        `${baseUrl}/lifecycle/${event}`,
        {
          method: "POST",
          headers: opts.apiToken
            ? { authorization: `Bearer ${opts.apiToken}` }
            : {},
        },
        timeoutMs,
      );
      return res.ok;
    } catch {
      return false;
    }
  }

  async function stopProcess(target: ChildProcess): Promise<void> {
    if (target.exitCode !== null || target.signalCode !== null) return;
    const exited = once(target, "exit");
    target.kill("SIGTERM");
    const hardKill = setTimeout(() => {
      if (target.exitCode === null && target.signalCode === null) {
        killTree(target, "SIGKILL");
      }
    }, stopTimeoutMs);
    hardKill.unref?.();
    await exited;
    clearTimeout(hardKill);
  }

  async function restartLoop(reason: string): Promise<void> {
    let lastReason = reason;
    while (!stopped) {
      restartAttempts += 1;
      if (restartAttempts > maxRestarts) {
        const err = new Error(
          `sidecar circuit breaker tripped after ${maxRestarts} restarts without stabilizing (last reason: ${lastReason})`,
        );
        stopped = true;
        opts.onFatal?.(err);
        return;
      }
      const backoff = Math.min(250 * 2 ** (restartAttempts - 1), 10_000);
      await sleep(backoff);
      if (stopped) return;

      detach();
      const previousBaseUrl = baseUrl;
      try {
        const replacement = await spawnOnce(opts, resolveExtraEnv(), getKnownSecrets);
        if (stopped) {
          await stopProcess(replacement.child);
          return;
        }
        child = replacement.child;
        handshake = replacement.handshake;
        output = replacement.output;
        baseUrl = `http://127.0.0.1:${handshake.port}`;
        health = initialHealthState(Date.now());
        attach();
        opts.onReady?.(handshake);
        if (baseUrl !== previousBaseUrl) {
          opts.onEndpointChanged?.(baseUrl, handshake);
        }
        return;
      } catch (err) {
        lastReason = err instanceof Error ? err.message : String(err);
      }
    }
  }

  function restart(reason: string): Promise<void> {
    if (stopped) return Promise.resolve();
    if (restartInFlight) return restartInFlight;
    const pending = restartLoop(reason).finally(() => {
      if (restartInFlight === pending) restartInFlight = undefined;
    });
    restartInFlight = pending;
    return pending;
  }

  const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (stopped) return;
    const ordered = killOrdered === child;
    killOrdered = undefined;
    opts.onChildExit?.({ code, signal, ordered, ...output.getTails() });
    void restart(`child exited (code=${code} signal=${signal})`);
  };
  function attach(): void {
    child.on("exit", onExit);
  }
  function detach(): void {
    child.off("exit", onExit);
  }
  attach();

  async function updateSecrets(values: Record<string, string | null>): Promise<void> {
    if (!Object.keys(values).every(isDesktopSecretName)) {
      throw new Error("sidecar secret update contains an invalid name");
    }
    recordSecrets(Object.values(values));
    if (stopped || !child.connected) {
      throw new Error("sidecar IPC channel is unavailable");
    }
    const target = child;
    const requestId = ++secretRequestId;
    const message: SidecarSecretUpdate = {
      type: "secrets.update",
      requestId,
      values,
    };

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => finish(new Error("sidecar secret update timed out")),
        healthTimeoutMs,
      );
      timeout.unref?.();

      const onMessage = (response: unknown): void => {
        if (
          !isSidecarSecretUpdateResult(response) ||
          response.requestId !== requestId
        ) {
          return;
        }
        finish(response.ok ? undefined : new Error("sidecar rejected secret update"));
      };
      const onExit = (): void => {
        finish(new Error("sidecar exited during secret update"));
      };
      const finish = (error?: Error): void => {
        clearTimeout(timeout);
        target.off("message", onMessage);
        target.off("exit", onExit);
        if (error) reject(error);
        else resolve();
      };

      target.on("message", onMessage);
      target.once("exit", onExit);
      try {
        target.send(message, (error) => {
          if (error) finish(new Error(`sidecar secret update failed: ${error.message}`));
        });
      } catch (error) {
        finish(
          error instanceof Error
            ? error
            : new Error("sidecar secret update failed"),
        );
      }
    });
    for (const [name, secret] of Object.entries(values)) {
      if (secret === null) delete currentExtraEnv[name];
      else currentExtraEnv[name] = secret;
    }
  }

  // Self-scheduling prevents overlapping health requests.
  const scheduleHealth = (): void => {
    healthTimer = setTimeout(async () => {
      if (stopped) return;
      const outcome = await probe();
      if (stopped) return;
      const decision = applyProbe(health, outcome, Date.now(), healthPolicy);
      health = decision.state;
      if (decision.clearRestartBudget) restartAttempts = 0;
      if (outcome !== "healthy") {
        opts.onHealthProbeFailed?.({
          outcome,
          consecutiveFailures: health.consecutiveFailures,
          killing: decision.kill,
        });
      }
      if (decision.kill) {
        if (child.exitCode === null && child.signalCode === null) {
          killOrdered = child;
          killTree(child, "SIGKILL");
        } else {
          void restart(`health probe ${outcome}`);
        }
      }
      if (!stopped) scheduleHealth();
    }, healthIntervalMs);
    healthTimer.unref?.();
  };
  scheduleHealth();

  async function stop(): Promise<void> {
    if (!stopped) {
      stopped = true;
      if (healthTimer) clearTimeout(healthTimer);
      detach();
      // Signal only the server first so host.close() can stop MCP children cleanly.
      await stopProcess(child);
    }
    await restartInFlight;
  }

  return {
    get baseUrl() {
      return baseUrl;
    },
    get handshake() {
      return handshake;
    },
    updateSecrets,
    suspend: () => postLifecycle("suspend", healthTimeoutMs),
    resume: async () => {
      const healthy = await ping();
      if (!healthy) {
        if (child.exitCode === null && child.signalCode === null) {
          killOrdered = child;
          killTree(child, "SIGKILL");
        }
        return false;
      }
      return postLifecycle("resume", lifecycleTimeoutMs);
    },
    stop,
  };
}
