import { isAbsolute, relative, sep } from "node:path";

/** Both paths must be canonicalized by the same `realpath` (see AGENTS.md's Windows notes). */
export function isWithinRoot(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel));
}
