import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { queryLogFiles } from "./file-store.js";
import { configureLogging, getLogger, installConsoleCapture } from "./logger.js";

const tempRoots: string[] = [];

function tempRoot(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
});

describe("structured logger", () => {
  it("prints an error's context beside it on the console", () => {
    const print = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.resetModules();
    return import("./logger.js").then((logger) => {
      logger.configureLogging({ dataRoot: tempRoot("pizza-logger-context-"), processName: "test", console: true });
      logger.getLogger("worker").error("failed", new Error("boom"), { threadId: "t1" });
      expect(print).toHaveBeenCalledWith(
        expect.stringContaining("failed"),
        expect.objectContaining({ message: "boom" }),
        expect.objectContaining({ threadId: "t1" }),
      );
    }).finally(() => print.mockRestore());
  });

  it("adds child context, serializes errors, and redacts before persistence", () => {
    const root = tempRoot("pizza-logger-");
    configureLogging({
      dataRoot: root,
      processName: "test",
      console: false,
      knownSecrets: ["known-secret"],
    });
    getLogger("worker").error("request Bearer abc failed", new Error("known-secret"), {
      event: "worker.failed",
      requestId: "r1",
      apiKey: "raw-key",
    });
    const [record] = queryLogFiles(path.join(root, "logs")).records;
    expect(record).toMatchObject({
      level: "error",
      process: "test",
      component: "worker",
      event: "worker.failed",
      message: "request Bearer <redacted> failed",
      error: { message: "<redacted>" },
      context: { requestId: "r1", apiKey: "<redacted>" },
    });
  });

  it("keeps an Error passed to a captured non-error console call", () => {
    const root = tempRoot("pizza-logger-console-");
    configureLogging({ dataRoot: root, processName: "test", console: false });
    const restore = installConsoleCapture();
    try {
      console.warn(
        "reload failed:",
        Object.assign(new Error("disk offline"), { request: { body: "private prompt" } }),
      );
    } finally {
      restore();
    }
    const [record] = queryLogFiles(path.join(root, "logs")).records;
    expect(record).toMatchObject({ level: "warn" });
    expect(record?.message).toMatch(/^reload failed: Error: disk offline/);
    expect(JSON.stringify(record)).not.toContain("private prompt");
  });
});
