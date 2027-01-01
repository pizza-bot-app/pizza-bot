import assert from "node:assert/strict";
import test from "node:test";
import { parseDrift } from "./check-vendored-ui.mjs";

const report = (...changes) =>
  [
    "├ src/components/ui/select.tsx (overwrite)",
    "│ ┌────",
    "│ │ --- a/src/components/ui/select.tsx",
    "│ │ +++ b/src/components/ui/select.tsx",
    "│ │ @@ -1,4 +1,3 @@",
    "│ │ -// Vendored unmodified from the shadcn registry (style radix-nova, shadcn 4.24.1).",
    ...changes,
    '│ │  import * as React from "react"',
    "│ └────",
  ].join("\n");

test("ignores the provenance header and use client directive", () => {
  const drift = parseDrift(report('│ │ -"use client"'));
  assert.deepEqual([...drift], [["src/components/ui/select.tsx", []]]);
});

test("reports real changes on either side", () => {
  const drift = parseDrift(report('│ │ -  size = "sm"', '│ │ +  size = "default"'));
  assert.deepEqual(drift.get("src/components/ui/select.tsx"), [
    '-  size = "sm"',
    '+  size = "default"',
  ]);
});

test("normalizes the Windows paths the CLI prints", () => {
  const drift = parseDrift("├ src\\components\\ui\\select.tsx (overwrite)");
  assert.deepEqual([...drift.keys()], ["src/components/ui/select.tsx"]);
});
