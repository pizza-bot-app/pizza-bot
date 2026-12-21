/** Copies what a schema upgrade rewrites, so a user can go back to the version they came from. */
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { ensurePrivateDirectory, ensurePrivateFile } from "./private-files.js";

export interface UpgradeBackupOptions {
  backupsDir: string;
  /** Directories the upgrade edits, by the name each gets in the backup. */
  directories?: Record<string, string>;
}

/** Returns the backup's directory. Throws when it cannot be completed. */
export function backupBeforeUpgrade(
  db: Database.Database,
  fromVersion: number,
  { backupsDir, directories = {} }: UpgradeBackupOptions,
): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const target = path.join(backupsDir, `schema-${fromVersion}-${stamp}`);
  const partial = `${target}.partial`;
  try {
    ensurePrivateDirectory(backupsDir);
    ensurePrivateDirectory(partial);
    // Unlike a file copy, this includes pages still in the write-ahead log.
    const dbCopy = path.join(partial, "app.sqlite");
    db.prepare("VACUUM INTO ?").run(dbCopy);
    ensurePrivateFile(dbCopy);
    for (const [name, source] of Object.entries(directories)) {
      if (!fs.existsSync(source)) continue;
      fs.cpSync(source, path.join(partial, name), {
        recursive: true,
        // The upgrade never writes through a link, and creating one needs elevation on
        // Windows. The root itself may be a link and is copied by content.
        filter: (entry) => entry === source || !fs.lstatSync(entry).isSymbolicLink(),
        dereference: true,
      });
    }
    fs.renameSync(partial, target);
    return target;
  } catch (error) {
    try {
      fs.rmSync(partial, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // The reason the backup failed matters more than the leftovers.
    }
    throw new Error(
      `Pizza Bot could not back up its data to ${backupsDir} before upgrading, so nothing was changed. ` +
        `Check free disk space and permissions, then start it again. (${error instanceof Error ? error.message : String(error)})`,
      { cause: error },
    );
  }
}
