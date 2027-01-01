import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderKeyStore } from "./provider-keys.js";

describe("ProviderKeyStore", () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(tmpdir(), "provider-keys-"));
    file = path.join(dir, "provider-keys.json");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("keeps keys across restarts and deletes them on request", () => {
    new ProviderKeyStore(file).update({ A: "synthetic-a", B: "synthetic-b" });
    const reopened = new ProviderKeyStore(file);
    expect(reopened.entries()).toEqual({ A: "synthetic-a", B: "synthetic-b" });
    reopened.update({ A: null });
    expect(new ProviderKeyStore(file).entries()).toEqual({ B: "synthetic-b" });
    expect(fs.readdirSync(dir)).toEqual(["provider-keys.json"]);
  });

  it.skipIf(process.platform === "win32")("is readable only by its owner, even if that was changed", () => {
    new ProviderKeyStore(file).update({ A: "synthetic-a" });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    fs.chmodSync(file, 0o644);
    new ProviderKeyStore(file);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("neither overwrites nor quotes a file it cannot read", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    fs.writeFileSync(file, "synthetic-key-not-json");
    const store = new ProviderKeyStore(file);
    expect(() => store.update({ A: "synthetic-a" })).toThrow(/could not be read/);
    expect(store.entries()).toEqual({});
    expect(fs.readFileSync(file, "utf8")).toBe("synthetic-key-not-json");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("synthetic-key");
  });
});
