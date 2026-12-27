/** Builds a data root shaped like one Pizza Bot 1.5.x leaves behind, for upgrade tests. */
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";

const APP_DB_1_5_SQL = readFileSync(new URL("./app-1.5.0.sql", import.meta.url), "utf8");

export const LEGACY_SKILL_FRONTMATTER = (id: string, server: string) => `---
name: ${id}
description: Check ${id} readiness and report blockers.
tools:
  - mcp:${server}:check
  - mcp:${server}:publish
interruptOn:
  "mcp:${server}:publish":
    allowedDecisions:
      - approve
      - reject
---

1. Run the check.
2. Publish only after approval.
`;

export const UNVERSIONED_GRAPHS = {
  "morning-digest": {
    id: "morning-digest",
    name: "Morning digest",
    nodes: [{ id: "greet", type: "transform", set: { greeting: "Good morning" } }],
    edges: [
      { from: "start", to: "greet" },
      { from: "greet", to: "end" },
    ],
  },
  triage: {
    id: "triage",
    name: "Triage",
    description: "Route urgent mail.",
    nodes: [
      {
        id: "route",
        type: "branch",
        cases: [{ when: { path: "input.urgent", op: "truthy" }, to: "flag" }],
        default: "end",
      },
      { id: "flag", type: "transform", set: { flagged: true } },
    ],
    edges: [
      { from: "start", to: "route" },
      { from: "flag", to: "end" },
    ],
  },
} as const;

/**
 * Seeds `root` with a 1.5 app.sqlite, user skills (one with legacy grants, one
 * linked through a junction to `linkedSkillSource`), a 1.x plugin, a user
 * `.mcp.json`, and unversioned graph specs.
 */
export function seedDataRoot15(root: string, linkedSkillSource: string): void {
  const db = new Database(join(root, "app.sqlite"));
  try {
    db.pragma("journal_mode = WAL");
    db.exec(APP_DB_1_5_SQL);
  } finally {
    db.close();
  }

  const skill = (dir: string, content: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), content);
  };
  skill(join(root, "skills", "release-check"), LEGACY_SKILL_FRONTMATTER("release-check", "release-tools"));
  skill(
    join(root, "skills", "meeting-notes"),
    "---\nname: meeting-notes\ndescription: Summarize meeting notes.\n---\n\nSummarize the notes.\n",
  );
  skill(linkedSkillSource, LEGACY_SKILL_FRONTMATTER("linked-deploy", "deploy-tools"));
  // A junction needs no privilege on Windows; other platforms ignore the type.
  symlinkSync(linkedSkillSource, join(root, "skills", "linked-deploy"), "junction");

  const plugin = join(root, "plugins", "legacy-workspace");
  mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
  writeFileSync(
    join(plugin, ".claude-plugin", "plugin.json"),
    JSON.stringify({
      apiVersion: "pizza-bot/v1",
      name: "legacy-workspace",
      version: "1.0.0",
      engines: { pizzaBot: ">=1.0.0 <2.0.0" },
      capabilities: { required: ["skills/v1"] },
      displayName: "Legacy Workspace",
      skills: "./skills/",
    }),
  );
  skill(
    join(plugin, "skills", "inbox-digest"),
    "---\nname: inbox-digest\ndescription: Digest the inbox.\n---\n\nDigest the inbox.\n",
  );

  writeFileSync(
    join(root, ".mcp.json"),
    JSON.stringify({ mcpServers: { filesystem: { command: "node", args: ["-e", "process.exit(0)"] } } }),
  );

  mkdirSync(join(root, "graphs"), { recursive: true });
  for (const [id, spec] of Object.entries(UNVERSIONED_GRAPHS)) {
    writeFileSync(join(root, "graphs", `${id}.json`), JSON.stringify(spec, null, 2));
  }
}
