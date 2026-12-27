import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../.github/scripts/agent-review-verdict.sh", import.meta.url));
const temps = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })));

const changed = [
  "apps/web/src/styles.css",
  "apps/api-server/src/test-utils/app-1.5.0.sql",
  "docs/ARCHITECTURE.md",
  "apps/web/src/App.test.tsx",
  "plugins/x/src/sign-in.test.mjs",
  "package-lock.json",
  "docs/shot.png",
];
const required = changed.slice(0, 3);
const answer = (files_reviewed, verdict = "ship", summary = "Looks good.") =>
  JSON.stringify({ verdict, blocking_findings: verdict === "block" ? 1 : 0, summary, files_reviewed });

// A stand-in `gh` lists the changed files and saves the comment body it is sent.
function run(commands, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agent-review-"));
  temps.push(dir);
  writeFileSync(join(dir, "changed"), `${changed.join("\n")}\n`);
  writeFileSync(
    join(dir, "gh"),
    `#!/usr/bin/env bash
case "$*" in
  *pulls/7/files*) [ -z "$GH_FAILS" ] || exit 1; cat "$RUNNER_TEMP/changed" ;;
  *"--method POST"*) cp "$RUNNER_TEMP/verdict.md" "$RUNNER_TEMP/posted.md" ;;
esac
`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  const results = commands.map((command) =>
    spawnSync("bash", [script, command], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}${delimiter}${process.env.PATH}`,
        GITHUB_REPOSITORY: "owner/repo",
        GITHUB_STEP_SUMMARY: join(dir, "step-summary"),
        RUNNER_TEMP: dir,
        PR: "7",
        HEAD_SHA: "abc",
        RUN_URL: "https://example.test/run",
        RESULT: "",
        FOLLOW_UP: "",
        ...env,
      },
    }),
  );
  return { results, posted: () => readFileSync(join(dir, "posted.md"), "utf8") };
}

describe("agent-review-verdict.sh", { skip: process.platform === "win32" }, () => {
  it("lists in the prompt exactly the files the gate requires", () => {
    const [prompt] = run(["prompt"]).results;
    assert.equal(prompt.status, 0, prompt.stderr);
    assert.match(prompt.stdout, /required reviewer for owner\/repo\/pull\/7\./);
    const listed = prompt.stdout.split("Files to review:\n\n")[1].trim().split("\n");
    assert.deepEqual(listed, [...required].sort());
    assert.equal(run(["enforce"], { RESULT: answer(listed) }).results[0].status, 0);
  });

  it("asks a follow-up only for the files a ship verdict left out", () => {
    const [followUp] = run(["follow-up"], { RESULT: answer(required.slice(1)) }).results;
    assert.equal(followUp.stdout.split("Files:\n")[1].trim(), required[0]);

    for (const RESULT of [answer(required), answer([], "block"), ""]) {
      const [none] = run(["follow-up"], { RESULT }).results;
      assert.equal(none.status, 0, none.stderr);
      assert.equal(none.stdout, "");
    }
  });

  it("adds the follow-up's files to the first answer", () => {
    const { results, posted } = run(["enforce", "post"], {
      RESULT: answer(required.slice(1)),
      FOLLOW_UP: answer([required[0]], "ship", "Only spacing changed."),
      GATE: "success",
    });
    assert.equal(results[0].status, 0, results[0].stdout);
    assert.match(posted(), /## Agent review: passed\n\nLooks good\.\n\nOnly spacing changed\./);
  });

  it("blocks when the follow-up finds something", () => {
    const { results, posted } = run(["enforce", "post"], {
      RESULT: answer(required.slice(1)),
      FOLLOW_UP: answer([required[0]], "block"),
      GATE: "failure",
    });
    assert.equal(results[0].status, 1);
    assert.match(posted(), /## Agent review: blocked/);
  });

  it("fails as incomplete, not blocked, when a file stays unreviewed", () => {
    const { results, posted } = run(["enforce", "post"], {
      RESULT: answer(required.slice(1)),
      FOLLOW_UP: answer([]),
      GATE: "failure",
    });
    assert.equal(results[0].status, 1);
    assert.match(posted(), /## Agent review: incomplete[\s\S]*Not reviewed:\n- apps\/web\/src\/styles\.css/);
  });

  it("fails every command that needs the file list when GitHub cannot list it", () => {
    const { results } = run(["prompt", "follow-up", "enforce"], { RESULT: answer([]), GH_FAILS: "1" });
    assert.deepEqual(results.map((result) => result.status), [1, 1, 1]);
  });

  it("fails as incomplete without a verdict", () => {
    const { results, posted } = run(["enforce", "post"], { GATE: "failure" });
    assert.equal(results[0].status, 1);
    assert.match(posted(), /## Agent review: incomplete/);
  });
});
