/** Graph specs stored one JSON file per graph under `<dataRoot>/graphs`. */
import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GRAPH_ID_PATTERN, migrateParallelMerges, parseGraphSpec, type GraphSpec } from "@pizza-bot/core";

export interface GraphListing {
  graphs: GraphSpec[];
  /** Files that exist but do not parse, so the UI can say why a graph is missing. */
  invalid: Array<{ file: string; errors: string[] }>;
}

export class GraphRegistry {
  private readonly pendingWrites = new Map<string, Promise<unknown>>();

  constructor(readonly dir: string) {}

  async list(): Promise<GraphListing> {
    const listing: GraphListing = { graphs: [], invalid: [] };
    for (const file of await this.files()) {
      const loaded = await this.load(file);
      if (loaded.ok && loaded.spec.id === file.slice(0, -".json".length)) listing.graphs.push(loaded.spec);
      else listing.invalid.push({ file, errors: loaded.ok ? ["id does not match file name"] : loaded.errors });
    }
    return listing;
  }

  async get(id: string): Promise<GraphSpec | undefined> {
    if (!GRAPH_ID_PATTERN.test(id)) return undefined;
    const loaded = await this.load(`${id}.json`);
    return loaded.ok && loaded.spec.id === id ? loaded.spec : undefined;
  }

  async put(spec: GraphSpec): Promise<void> {
    // The id doubles as the file name; parseGraphSpec already constrained it.
    if (!GRAPH_ID_PATTERN.test(spec.id)) throw new Error(`invalid graph id ${spec.id}`);
    await mkdir(this.dir, { recursive: true });
    const target = join(this.dir, `${spec.id}.json`);
    const temp = `${target}.${randomUUID()}.tmp`;
    await writeFile(temp, `${JSON.stringify(spec, null, 2)}\n`, "utf8");
    await this.serialized(spec.id, async () => {
      try {
        await renameWithRetry(temp, target);
      } catch (error) {
        await rm(temp, { force: true });
        throw error;
      }
    });
  }

  /** Saves a graph only if no file holds its id; false when one does. */
  async create(spec: GraphSpec): Promise<boolean> {
    if (!GRAPH_ID_PATTERN.test(spec.id)) throw new Error(`invalid graph id ${spec.id}`);
    await mkdir(this.dir, { recursive: true });
    const target = join(this.dir, `${spec.id}.json`);
    const temp = `${target}.${randomUUID()}.tmp`;
    await writeFile(temp, `${JSON.stringify(spec, null, 2)}\n`, "utf8");
    // link() fails with EEXIST instead of replacing, so the check and the write are one step.
    try {
      await this.serialized(spec.id, () => link(temp, target));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    } finally {
      await rm(temp, { force: true });
    }
  }

  /** Deletes any file `list` reports, including one that does not parse. */
  async delete(id: string): Promise<boolean> {
    const file = `${id}.json`;
    // Matching a directory entry also keeps an id with path separators inside `dir`.
    if (!(await this.files()).includes(file)) return false;
    await this.serialized(id, () => rm(join(this.dir, file), { force: true }));
    return true;
  }

  /** Inserts `join` nodes into saved specs whose parallel paths meet without one. */
  async migrateParallelMerges(log: (msg: string) => void = () => {}): Promise<string[]> {
    const migratedIds: string[] = [];
    for (const file of await this.files()) {
      const expectedId = file.slice(0, -".json".length);
      if (!GRAPH_ID_PATTERN.test(expectedId)) continue;
      let text: string;
      try {
        text = (await readFile(join(this.dir, file), "utf8")).replace(/^\uFEFF/, "");
      } catch {
        continue;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        continue;
      }
      if (parseGraphSpec(raw).ok) continue;
      const migrated = migrateParallelMerges(raw);
      if (!migrated || migrated.insertedJoins.length === 0 || migrated.spec.id !== expectedId) continue;
      try {
        await this.put(migrated.spec);
        migratedIds.push(expectedId);
        log(`migrated graph "${expectedId}": inserted ${migrated.insertedJoins.join(", ")}`);
      } catch (err) {
        log(`could not migrate graph "${expectedId}": ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return migratedIds;
  }

  // Two renames onto one file collide with EPERM on Windows far more often than a
  // rename and a read do, so writes to a graph take turns; the retry covers readers.
  private serialized<T>(id: string, write: () => Promise<T>): Promise<T> {
    const turn = (this.pendingWrites.get(id) ?? Promise.resolve()).then(write, write);
    const settled = turn.catch(() => undefined);
    this.pendingWrites.set(id, settled);
    void settled.then(() => {
      if (this.pendingWrites.get(id) === settled) this.pendingWrites.delete(id);
    });
    return turn;
  }

  private async files(): Promise<string[]> {
    try {
      return (await readdir(this.dir)).filter((file) => file.endsWith(".json")).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  private async load(file: string): Promise<{ ok: true; spec: GraphSpec } | { ok: false; errors: string[] }> {
    let text: string;
    try {
      // Windows PowerShell 5.1 writes UTF-8 with a byte-order mark, which JSON.parse rejects.
      text = (await readFile(join(this.dir, file), "utf8")).replace(/^\uFEFF/, "");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: false, errors: ["not found"] };
      throw error;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      return { ok: false, errors: [`invalid JSON: ${(error as Error).message}`] };
    }
    return parseGraphSpec(raw);
  }
}

const RENAME_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const RENAME_ATTEMPTS = 5;

// Windows refuses to rename over a file another handle has open (a concurrent
// read or save); the lock is brief, so a short backoff clears it.
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= RENAME_ATTEMPTS || !code || !RENAME_RETRY_CODES.has(code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10 * 2 ** attempt));
    }
  }
}
