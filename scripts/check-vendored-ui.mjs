/** Compares vendored shadcn files with the live registry; the CLI writes nothing under --dry-run. */
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const CONCURRENCY = 4;

// The CLI strips "use client" inconsistently, and the header is ours.
const EXPECTED = [/^\/\/ Vendored unmodified from the shadcn registry/, /^["']use client["'];?$/, /^$/];

/** Maps each file in the CLI's `--diff` output to its unexpected changed lines. */
export function parseDrift(output) {
  const drift = new Map();
  let lines;
  for (const raw of output.split(/\r?\n/)) {
    const file = /^├ (\S+) \(/.exec(raw);
    if (file) {
      lines = [];
      // The CLI prints native separators, so Windows paths arrive with backslashes.
      drift.set(file[1].replaceAll("\\", "/"), lines);
      continue;
    }
    const change = /^│ │ ([-+])(?!\1\1 )(.*)$/.exec(raw);
    if (change && lines && !EXPECTED.some((pattern) => pattern.test(change[2].trim()))) {
      lines.push(change[1] + change[2]);
    }
  }
  return drift;
}

async function main() {
  const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../apps/web");
  const manifest = findManifest(webRoot);
  const { bin } = JSON.parse(readFileSync(manifest, "utf8"));
  const cli = path.join(path.dirname(manifest), typeof bin === "string" ? bin : bin.shadcn);
  const targets = readdirSync(path.join(webRoot, "src/components/ui"))
    .filter((file) => file.endsWith(".tsx"))
    .map((file) => ({ item: file.slice(0, -".tsx".length), file: `src/components/ui/${file}` }));
  targets.push(
    { item: "code-block", file: "src/hooks/use-highlighted-code.ts" },
    { item: "code-block", file: "src/lib/highlighter.tsx" },
  );

  // Without a path, `--diff` shows only the first five files.
  const compare = async ({ item, file }) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [cli, "add", item, "--dry-run", "--diff", file],
      { cwd: webRoot, timeout: 60_000 },
    );
    const lines = parseDrift(stdout).get(file);
    if (!lines) throw new Error(`shadcn did not report ${file}:\n${stdout}`);
    return { file, lines };
  };

  const changed = [];
  const queue = [...targets];
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      for (let target = queue.shift(); target; target = queue.shift()) {
        const result = await compare(target);
        if (result.lines.length) changed.push(result);
      }
    }),
  );

  for (const { file, lines } of changed) console.log(`${file}\n  ${lines.join("\n  ")}\n`);
  if (changed.length) {
    console.log(`${changed.length} of ${targets.length} vendored files differ from upstream.`);
    process.exitCode = 1;
  } else {
    console.log(`All ${targets.length} vendored files match upstream.`);
  }
}

/** shadcn's `exports` hides its package.json, so look it up by path. */
function findManifest(webRoot) {
  for (const root of [webRoot, path.resolve(webRoot, "../..")]) {
    const manifest = path.join(root, "node_modules/shadcn/package.json");
    if (existsSync(manifest)) return manifest;
  }
  throw new Error("shadcn is not installed; run npm install");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
