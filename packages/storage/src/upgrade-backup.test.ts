import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { APP_DB_SCHEMA_VERSION, openAppDatabase } from "./app-db.js";
import { ThreadStore } from "./threads.js";

const roots: string[] = [];
function tmpRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pizza-upgrade-backup-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function seedPre2(root: string): string {
  const dbPath = path.join(root, "app.sqlite");
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  new ThreadStore(db).create({ threadId: "th1", title: "from 1.x" });
  db.close();
  return dbPath;
}

const open = (root: string, directories?: Record<string, string>) =>
  openAppDatabase(path.join(root, "app.sqlite"), undefined, {
    backupsDir: path.join(root, "backups"),
    ...(directories ? { directories } : {}),
  });
const backups = (root: string) =>
  fs.existsSync(path.join(root, "backups")) ? fs.readdirSync(path.join(root, "backups")) : [];

describe("openAppDatabase: backup before an upgrade", () => {
  it("copies the old database and directories once, before changing them", () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const root = tmpRoot();
    seedPre2(root);
    const skills = path.join(root, "skills");
    const outside = path.join(tmpRoot(), "linked");
    for (const dir of [path.join(skills, "mine"), outside]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "SKILL.md"), "original");
    }
    fs.symlinkSync(outside, path.join(skills, "linked"), "junction");

    open(root, { skills, agents: path.join(root, "agents") }).close();

    const [name, ...others] = backups(root);
    expect(others).toEqual([]);
    expect(name).toMatch(/^schema-0-/);
    const backup = path.join(root, "backups", name!);
    expect(fs.readdirSync(backup).sort()).toEqual(["app.sqlite", "skills"]);
    expect(fs.readdirSync(path.join(backup, "skills"))).toEqual(["mine"]);
    expect(fs.readFileSync(path.join(backup, "skills", "mine", "SKILL.md"), "utf8")).toBe("original");
    if (process.platform !== "win32") {
      expect(fs.statSync(backup).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(backup, "app.sqlite")).mode & 0o777).toBe(0o600);
    }
    const copy = new Database(path.join(backup, "app.sqlite"), { readonly: true });
    expect(copy.pragma("user_version", { simple: true })).toBe(0);
    expect(copy.prepare("SELECT title FROM threads").all()).toEqual([{ title: "from 1.x" }]);
    copy.close();

    open(root).close();
    expect(backups(root)).toEqual([name]);
  });

  it("makes no backup for a new install", () => {
    const root = tmpRoot();
    open(root).close();
    expect(backups(root)).toEqual([]);
  });

  it("leaves the database alone when the backup fails", () => {
    const root = tmpRoot();
    const dbPath = seedPre2(root);
    fs.writeFileSync(path.join(root, "backups"), "a file where the directory should go");

    expect(() => open(root)).toThrow(/could not back up its data .* nothing was changed/);

    const db = new Database(dbPath, { readonly: true });
    expect(db.pragma("user_version", { simple: true })).toBe(0);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'app_settings'").all()).toEqual([]);
    db.close();
  });

  it("still explains the failure when the partial backup cannot be removed", () => {
    const root = tmpRoot();
    seedPre2(root);
    fs.writeFileSync(path.join(root, "backups"), "a file where the directory should go");
    vi.spyOn(fs, "rmSync").mockImplementationOnce(() => {
      throw new Error("EACCES");
    });

    expect(() => open(root)).toThrow(/could not back up its data/);
  });
});

describe("openAppDatabase: a database from a newer version", () => {
  it("is refused and left unchanged", () => {
    const root = tmpRoot();
    const dbPath = path.join(root, "app.sqlite");
    open(root).close();
    const newer = APP_DB_SCHEMA_VERSION + 1;
    let db = new Database(dbPath);
    db.pragma(`user_version = ${newer}`);
    db.close();

    expect(() => open(root)).toThrow(/newer version of Pizza Bot/);

    db = new Database(dbPath, { readonly: true });
    expect(db.pragma("user_version", { simple: true })).toBe(newer);
    db.close();
    expect(backups(root)).toEqual([]);
  });
});
