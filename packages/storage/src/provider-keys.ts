/** API keys pasted into a standalone server. Plaintext, readable only by the server's own user. */
import fs from "node:fs";
import { ensurePrivateFile } from "./private-files.js";

interface StoredKeys {
  version: 1;
  keys: Record<string, string>;
}

export class ProviderKeyStore {
  private keys: Record<string, string>;
  private unreadable = false;

  /** `undefined` keeps keys in memory only. */
  constructor(private readonly file: string | undefined) {
    this.keys = this.load();
  }

  entries(): Record<string, string> {
    return { ...this.keys };
  }

  get(name: string): string | undefined {
    return this.keys[name];
  }

  /** A null value deletes the key. Nothing changes in memory if the write fails. */
  update(changes: Readonly<Record<string, string | null>>): void {
    const next = { ...this.keys };
    for (const [name, value] of Object.entries(changes)) {
      if (value === null) delete next[name];
      else next[name] = value;
    }
    this.persist(next);
    this.keys = next;
  }

  private persist(keys: Record<string, string>): void {
    if (this.file === undefined) return;
    if (this.unreadable) {
      throw new Error(`Saved API keys in ${this.file} could not be read. Repair or remove that file, then restart.`);
    }
    const partial = `${this.file}.partial`;
    fs.rmSync(partial, { force: true });
    const stored: StoredKeys = { version: 1, keys };
    fs.writeFileSync(partial, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    ensurePrivateFile(partial);
    fs.renameSync(partial, this.file);
  }

  private load(): Record<string, string> {
    if (this.file === undefined || !fs.existsSync(this.file)) return {};
    try {
      const stored = JSON.parse(fs.readFileSync(this.file, "utf8")) as Partial<StoredKeys>;
      const entries = Object.entries(stored.keys ?? {});
      if (stored.version !== 1 || entries.some(([, value]) => typeof value !== "string")) {
        throw new Error("unexpected format");
      }
      ensurePrivateFile(this.file);
      return Object.fromEntries(entries);
    } catch {
      // The parser's message can quote the file, so it is not repeated here.
      console.warn(`[providers] could not read saved API keys from ${this.file}`);
      this.unreadable = true;
      return {};
    }
  }
}
