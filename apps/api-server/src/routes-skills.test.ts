import { afterEach, describe, expect, it } from "vitest";
import { lstat, mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  ContributionRegistry,
  FsPluginLoader,
  loadSkillCatalog,
  loadUserSkills,
  mergeSkillCatalogs,
  migrateSkillToolGrants,
  parseAgentMd,
} from "@pizza-bot/plugin-sdk";
import type { AgentHost } from "./agent-host.js";
import { skillRoutes } from "./routes-skills.js";
import { storedZip } from "./test-utils/stored-zip.js";
import { MAX_SKILL_UPLOAD_BYTES } from "./skill-import.js";
import { multipartRequestLimit } from "./request-limits.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })),
  );
});

async function fixture(
  skillFor: AgentHost["skillFor"] = async () => undefined,
) {
  const skillsDir = await mkdtemp(join(tmpdir(), "pizza-skill-routes-"));
  roots.push(skillsDir);
  const host = {
    skillsDirectory: async () => skillsDir,
    agentsDirectory: async () => undefined,
    skillFor,
    reloadSkills: async () => {},
    adoptSkillToolGrants: async () => {},
    clearUserSkillPreference: () => {},
  } as unknown as AgentHost;
  return { app: skillRoutes(host), skillsDir, host };
}

async function realPluginFixture() {
  const skillsDir = await mkdtemp(join(tmpdir(), "pizza-skill-routes-"));
  const pluginDir = await mkdtemp(join(tmpdir(), "pizza-skill-plugin-"));
  roots.push(skillsDir, pluginDir);

  await mkdir(join(pluginDir, ".claude-plugin"), { recursive: true });
  await mkdir(join(pluginDir, "skills", "calendar"), { recursive: true });
  await writeFile(
    join(pluginDir, ".claude-plugin", "plugin.json"),
    JSON.stringify({
      apiVersion: "pizza-bot/v1",
      name: "calendar-plugin",
      version: "1.0.0",
      capabilities: { required: ["skills/v1"] },
      skills: "./skills/",
    }),
  );
  await writeFile(
    join(pluginDir, "skills", "calendar", "SKILL.md"),
    "---\nname: calendar\ndescription: Look up the user's calendar schedule.\n---\n\n# Calendar\n",
  );

  const loader = new FsPluginLoader();
  const registry = new ContributionRegistry();
  const manifest = await loader.readManifest(
    join(pluginDir, ".claude-plugin", "plugin.json"),
  );
  await loader.load(manifest, pluginDir, registry);
  const pluginSkills = await loadSkillCatalog(registry);
  let catalog = pluginSkills;

  const host = {
    skillsDirectory: async () => skillsDir,
    agentsDirectory: async () => undefined,
    skillFor: async (id: string) => catalog.get(id),
    reloadSkills: async () => {
      catalog = mergeSkillCatalogs(
        pluginSkills,
        await loadUserSkills(skillsDir),
      );
    },
    adoptSkillToolGrants: async () => {},
    clearUserSkillPreference: () => {},
  } as unknown as AgentHost;
  return { app: skillRoutes(host), skillsDir };
}

const bundle = {
  name: "Review",
  description: "Reviews a change.",
  body: "# Review",
};

describe("skill routes", () => {
  it.each(["succeeds", "fails"])("preserves an existing folder without SKILL.md when reload %s", async (outcome) => {
    const { app, skillsDir, host } = await fixture();
    const dir = join(skillsDir, "notes");
    await mkdir(dir);
    await writeFile(join(dir, "draft.txt"), "draft");
    let reloaded = false;
    host.reloadSkills = async () => {
      reloaded = true;
      if (outcome === "fails") throw new Error("reload failed");
    };

    const response = await app.request("/skills", {
      method: "POST",
      body: JSON.stringify({ id: "notes", ...bundle }),
    });

    expect.soft(response.status).toBe(409);
    expect.soft(await readdir(skillsDir)).toEqual(["notes"]);
    expect(await readdir(dir)).toEqual(["draft.txt"]);
    expect(await readFile(join(dir, "draft.txt"), "utf8")).toBe("draft");
    expect(await response.json()).toMatchObject({ error: "already_exists", detail: expect.stringContaining("notes") });
    expect(reloaded).toBe(false);
  });

  it("preserves an existing folder without SKILL.md when overriding a built-in skill", async () => {
    const { app, skillsDir, host } = await fixture(async (id) => ({
      id,
      ...bundle,
      files: [],
      source: "builtin",
    }));
    const dir = join(skillsDir, "notes");
    await mkdir(dir);
    await writeFile(join(dir, "draft.txt"), "draft");
    let reloaded = false;
    host.reloadSkills = async () => {
      reloaded = true;
    };

    const response = await app.request("/skills/notes", {
      method: "PATCH",
      body: JSON.stringify(bundle),
    });

    expect.soft(response.status).toBe(409);
    expect(await readdir(dir)).toEqual(["draft.txt"]);
    expect(await readFile(join(dir, "draft.txt"), "utf8")).toBe("draft");
    expect(await response.json()).toMatchObject({ error: "already_exists", detail: expect.stringContaining("notes") });
    expect(reloaded).toBe(false);
  });

  it("leaves no files behind when a new skill cannot be written", async () => {
    const { app, skillsDir } = await fixture();
    const create = (files: { path: string; content: string }[]) =>
      app.request("/skills", {
        method: "POST",
        body: JSON.stringify({ id: "notes", ...bundle, files }),
      });

    const failed = await create([
      { path: "a", content: "file" },
      { path: "a/b", content: "nested under a file" },
    ]);

    expect(failed.status).toBe(500);
    expect(await readdir(skillsDir)).toEqual([]);
    expect((await create([])).status).toBe(201);
  });

  it("rejects oversized requests before parsing multipart data", async () => {
    const { app } = await fixture();
    const response = await app.request("/skills/import", {
      method: "POST",
      headers: {
        "content-length": String(multipartRequestLimit(MAX_SKILL_UPLOAD_BYTES) + 1),
        "content-type": "multipart/form-data; boundary=test",
      },
      body: "--test--",
    });

    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: "request_too_large" });
  });

  it("imports a ZIP as a custom skill without rewriting its SKILL.md", async () => {
    const { app, skillsDir } = await fixture();
    const skillMd = [
      "---",
      "name: review-change",
      "description: Review a code change.",
      "license: Apache-2.0",
      "---",
      "",
      "# Review",
      "",
      "Inspect the diff.",
      "",
    ].join("\n");
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const form = new FormData();
    form.set("file", new File([
      storedZip([
        { path: "review-change/SKILL.md", content: skillMd },
        { path: "review-change/assets/icon.png", content: png },
      ]),
    ], "review-change.zip", { type: "application/zip" }));

    const response = await app.request("/skills/import", { method: "POST", body: form });

    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      id: "review-change",
      source: "user",
      files: [{ path: "assets/icon.png", encoding: "base64", mimeType: "image/png" }],
    });
    expect(await readFile(join(skillsDir, "review-change", "SKILL.md"), "utf8")).toBe(skillMd);
    expect(new Uint8Array(await readFile(join(skillsDir, "review-change", "assets", "icon.png"))))
      .toEqual(png);
  });

  it.each(["zip", "md"])("does not overwrite an existing custom skill during %s import", async (extension) => {
    const { app, skillsDir } = await fixture();
    const dir = join(skillsDir, "review-change");
    await mkdir(dir);
    await writeFile(join(dir, "SKILL.md"), "original", "utf8");
    const form = new FormData();
    const content = "---\nname: review-change\ndescription: Review a change.\n---\n\n# Review\n";
    form.set("file", new File([
      extension === "zip" ? storedZip([{ path: "review-change/SKILL.md", content }]) : content,
    ], `review-change.${extension}`));

    const response = await app.request("/skills/import", { method: "POST", body: form });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "already_exists" });
    expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe("original");
  });

  const reviewForm = () => {
    const form = new FormData();
    form.set("file", new File(["---\nname: review-change\ndescription: Reviews a change.\n---\n\n# Review\n"], "SKILL.md"));
    return form;
  };

  it("answers 409 when the same skill lands during an import", async () => {
    let dir = "";
    const { app, skillsDir } = await fixture(async () => {
      await mkdir(dir, { recursive: true });
      return undefined;
    });
    dir = join(skillsDir, "review-change");
    const response = await app.request("/skills/import", { method: "POST", body: reviewForm() });
    expect(response.status).toBe(409);
    expect(await readdir(skillsDir)).toEqual(["review-change"]);
  });

  it("leaves no files behind when an imported skill cannot be loaded", async () => {
    const { app, skillsDir, host } = await fixture();
    host.reloadSkills = async () => {
      throw new Error("rebuild failed");
    };
    const response = await app.request("/skills/import", { method: "POST", body: reviewForm() });
    expect(response.status).toBe(500);
    expect(await readdir(skillsDir)).toEqual([]);
  });

  it.each([
    { filename: "SKILL.md", type: "text/markdown" },
    { filename: "different-name.md", type: "" },
    { filename: "REVIEW.MD", type: "application/octet-stream" },
    { filename: "review.markdown", type: "text/markdown" },
    { filename: "REVIEW.MARKDOWN", type: "" },
  ])("imports $filename and reloads it into the catalog", async ({ filename, type }) => {
    const { app, skillsDir } = await realPluginFixture();
    await rm(skillsDir, { recursive: true });
    const content = "---\nname: imported-review\ndescription: Review a change.\nlicense: MIT\n---\n\n# Review\n";
    const form = new FormData();
    form.set("file", new File([content], filename, { type }));

    const response = await app.request("/skills/import", { method: "POST", body: form });

    expect(response.status).toBe(201);
    const imported = await response.json();
    expect(imported).toMatchObject({
      id: "imported-review",
      name: "imported-review",
      description: "Review a change.",
      body: "# Review\n",
      files: [],
      source: "user",
    });
    expect(await readFile(join(skillsDir, "imported-review", "SKILL.md"), "utf8")).toBe(content);
    const loaded = await app.request("/skills/imported-review");
    expect(loaded.status).toBe(200);
    expect(await loaded.json()).toEqual(imported);
  });

  it.each([
    { extension: "md", newline: "\n" },
    { extension: "md", newline: "\r\n" },
    { extension: "zip", newline: "\n" },
    { extension: "zip", newline: "\r\n" },
  ])("loads a BOM-prefixed skill from $extension with newline $newline", async ({ extension, newline }) => {
    const { app, skillsDir } = await realPluginFixture();
    const body = `# Review${newline}${newline}Inspect the diff.${newline}`;
    const content = "\uFEFF" + [
      "---",
      "name: bom-review",
      "description: Review a change.",
      "license: MIT",
      "tools: [mcp:mcp-status:get_mcp_status]",
      "interruptOn:",
      "  mcp:mcp-status:get_mcp_status: true",
      "---",
      "",
      body,
    ].join(newline);
    const form = new FormData();
    form.set("file", new File([
      extension === "zip" ? storedZip([{ path: "bom-review/SKILL.md", content }]) : content,
    ], `review.${extension}`));

    const response = await app.request("/skills/import", { method: "POST", body: form });

    expect(response.status).toBe(201);
    const imported = await response.json();
    const loaded = await app.request("/skills/bom-review");
    expect(loaded.status).toBe(200);
    expect(await loaded.json()).toEqual(imported);
    expect(imported).toMatchObject({
      id: "bom-review",
      description: "Review a change.",
      body,
    });
    expect(await readFile(join(skillsDir, "bom-review", "SKILL.md"))).toEqual(Buffer.from(content));
  });

  it("moves an imported skill's tool grants into an agent that mounts it", async () => {
    const skillsDir = await mkdtemp(join(tmpdir(), "pizza-skill-routes-"));
    const agentsDir = await mkdtemp(join(tmpdir(), "pizza-agent-routes-"));
    roots.push(skillsDir, agentsDir);
    let catalog = new Map();
    const host = {
      skillsDirectory: async () => skillsDir,
      agentsDirectory: async () => undefined,
      skillFor: async (id: string) => catalog.get(id),
      reloadSkills: async () => {
        catalog = await loadUserSkills(skillsDir);
      },
      adoptSkillToolGrants: async () => {
        await migrateSkillToolGrants(skillsDir, agentsDir);
      },
      clearUserSkillPreference: () => {},
    } as unknown as AgentHost;
    const form = new FormData();
    form.set("file", new File([[
      "---",
      "name: mailer",
      "description: Sends reviewed mail.",
      "tools:",
      "  - mcp:mail:send",
      "interruptOn:",
      "  mcp:mail:send: true",
      "---",
      "# Mailer",
    ].join("\n")], "SKILL.md"));

    const response = await skillRoutes(host).request("/skills/import", { method: "POST", body: form });

    expect(response.status).toBe(201);
    const skillMd = await readFile(join(skillsDir, "mailer", "SKILL.md"), "utf8");
    expect(skillMd).not.toMatch(/^(tools|interruptOn):/m);
    expect(skillMd).toMatch(/^description: Sends reviewed mail\.$/m);
    const agent = parseAgentMd("mailer", await readFile(join(agentsDir, "mailer.md"), "utf8"), {
      source: "user",
    });
    expect(agent).toMatchObject({
      declaredTools: ["mcp:mail:send"],
      skills: ["mailer"],
      interruptOn: { "mcp:mail:send": true },
    });
  });

  it.each([
    { existing: undefined, left: [] },
    { existing: "---\ndescription: Mine.\n---\nKeep me.\n", left: ["mailer.md"] },
  ])("undoes only the agent a failed import created", async ({ existing, left }) => {
    const skillsDir = await mkdtemp(join(tmpdir(), "pizza-skill-routes-"));
    const agentsDir = await mkdtemp(join(tmpdir(), "pizza-agent-routes-"));
    roots.push(skillsDir, agentsDir);
    if (existing) await writeFile(join(agentsDir, "mailer.md"), existing);
    let agentReloads = 0;
    const host = {
      skillsDirectory: async () => skillsDir,
      agentsDirectory: async () => agentsDir,
      skillFor: async () => undefined,
      reloadSkills: async () => {
        throw new Error("rebuild failed");
      },
      reloadAgents: async () => {
        agentReloads += 1;
      },
      adoptSkillToolGrants: async () => {
        await migrateSkillToolGrants(skillsDir, agentsDir);
      },
    } as unknown as AgentHost;
    const form = new FormData();
    form.set("file", new File([
      "---\nname: mailer\ndescription: Sends mail.\ntools:\n  - mcp:mail:send\n---\n# Mailer\n",
    ], "SKILL.md"));

    const response = await skillRoutes(host).request("/skills/import", { method: "POST", body: form });

    expect(response.status).toBe(500);
    expect(await readdir(skillsDir)).toEqual([]);
    expect(await readdir(agentsDir)).toEqual(left);
    expect(agentReloads).toBe(existing ? 0 : 1);
    if (existing) expect(await readFile(join(agentsDir, "mailer.md"), "utf8")).toBe(existing);
  });

  it("returns Markdown validation details", async () => {
    const { app } = await fixture();
    const form = new FormData();
    form.set("file", new File(["# No frontmatter"], "skill.md"));

    const response = await app.request("/skills/import", { method: "POST", body: form });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "invalid_skill_md",
      detail: "SKILL.md frontmatter must include a name.",
    });
  });

  it.each(["md", "zip"])("imports malformed YAML from %s and reloads it without rewriting", async (extension) => {
    const { app, skillsDir } = await realPluginFixture();
    const content = [
      "---",
      "name: imported-review",
      "description: Review changes: report actionable findings.",
      "tools:",
      "  - mcp:mcp-status:get_mcp_status",
      "interruptOn:",
      "  mcp:mcp-status:get_mcp_status: true",
      "---",
      "# Review",
    ].join("\n");
    const form = new FormData();
    form.set("file", new File([
      extension === "zip" ? storedZip([{ path: "8a14e7/SKILL.md", content }]) : content,
    ], `review.${extension}`));

    const response = await app.request("/skills/import", { method: "POST", body: form });

    expect(response.status).toBe(201);
    const imported = await response.json();
    expect(imported).toMatchObject({
      id: "imported-review",
      description: "Review changes: report actionable findings.",
      body: "# Review",
    });
    expect(await readFile(join(skillsDir, "imported-review", "SKILL.md"), "utf8")).toBe(content);
    const loaded = await app.request("/skills/imported-review");
    expect(loaded.status).toBe(200);
    expect(await loaded.json()).toEqual(imported);
  });

  it.each([
    { extension: "md", field: "interruptOn" },
    { extension: "zip", field: "interruptOn" },
    { extension: "md", field: "tools" },
    { extension: "zip", field: "tools" },
  ])("rejects $extension imports with malformed $field YAML before writing files", async ({ extension, field }) => {
    const { app, skillsDir } = await realPluginFixture();
    const content = [
      "---",
      "name: hitl-probe",
      "description: Probe.",
      field === "interruptOn"
        ? "tools: [mcp:mcp-status:get_mcp_status]\ninterruptOn:\n  mcp:mcp-status:get_mcp_status: true\n  note: a: b"
        : "tools: [mcp:mcp-status:get_mcp_status\ninterruptOn:\n  mcp:mcp-status:get_mcp_status: true",
      "---",
      "",
      "# Probe",
    ].join("\n");
    const form = new FormData();
    form.set("file", new File([
      extension === "zip" ? storedZip([{ path: "hitl-probe/SKILL.md", content }]) : content,
    ], `probe.${extension}`));

    const response = await app.request("/skills/import", { method: "POST", body: form });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: "invalid_skill_md",
      detail: expect.stringContaining("frontmatter contains invalid YAML:"),
    });
    expect(await readdir(skillsDir)).toEqual([]);
    expect((await app.request("/skills/hitl-probe")).status).toBe(404);
  });

  it("creates recursive bundle files without flattening their paths", async () => {
    const { app, skillsDir } = await fixture();
    const response = await app.request("/skills", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "review",
        ...bundle,
        files: [
          { path: "scripts/run.ts", content: "run();" },
          { path: "references/api.md", content: "# API" },
        ],
      }),
    });

    expect(response.status).toBe(201);
    expect(await readFile(join(skillsDir, "review", "scripts", "run.ts"), "utf8")).toBe("run();");
    expect(await readFile(join(skillsDir, "review", "references", "api.md"), "utf8")).toBe("# API");
  });

  it("creates a user override when patching a built-in skill", async () => {
    const source = "builtin";
    const { app, skillsDir } = await fixture(async (id) =>
      id === `${source}-reviewer`
        ? {
            id,
            name: "Shipped Reviewer",
            description: "Shipped review.",
            source,
            files: [],
          }
        : undefined,
    );

    const response = await app.request(`/skills/${source}-reviewer`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Shipped Reviewer",
        description: "Customized review.",
        body: "# Review",
      }),
    });

    expect(response.status).toBe(200);
    expect(
      await readFile(
        join(skillsDir, `${source}-reviewer`, "SKILL.md"),
        "utf8",
      ),
    ).toContain('description: "Customized review."');
  });

  it("reloads a patched plugin skill as a user override with plugin provenance", async () => {
    const { app, skillsDir } = await realPluginFixture();

    const response = await app.request("/skills/calendar", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Calendar",
        description: "Customized calendar.",
        body: "# Customized Calendar",
      }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      id: "calendar",
      description: "Customized calendar.",
      source: "user",
      overrides: "plugin",
    });
    expect(
      await readFile(join(skillsDir, "calendar", "SKILL.md"), "utf8"),
    ).toContain('description: "Customized calendar."');

    const reloaded = await app.request("/skills/calendar");
    expect(await reloaded.json()).toMatchObject({
      id: "calendar",
      source: "user",
      overrides: "plugin",
    });
  });

  it("continues to patch an existing standalone custom skill", async () => {
    const { app, skillsDir } = await fixture();
    const dir = join(skillsDir, "custom-reviewer");
    await mkdir(dir);
    await writeFile(
      join(dir, "SKILL.md"),
      "---\nname: custom-reviewer\ndescription: Original review.\n---\n",
      "utf8",
    );

    const response = await app.request("/skills/custom-reviewer", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Custom Reviewer",
        description: "Updated review.",
        body: "# Review",
      }),
    });

    expect(response.status).toBe(200);
    expect(await readFile(join(dir, "SKILL.md"), "utf8")).toContain(
      'description: "Updated review."',
    );
  });

  it.each(["builtin", "plugin"] as const)(
    "exposes the %s source hidden by a user override",
    async (overrides) => {
      const { app } = await fixture(async (id) =>
        id === "customized-reviewer"
          ? {
              id,
              name: "Customized Reviewer",
              description: "Customized review.",
              source: "user",
              overrides,
              files: [],
            }
          : undefined,
      );

      const response = await app.request("/skills/customized-reviewer");

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        id: "customized-reviewer",
        source: "user",
        overrides,
      });
    },
  );

  it("writes a spec name, display metadata, and YAML-safe description", async () => {
    const { app, skillsDir } = await fixture();
    const response = await app.request("/skills", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "web-researcher",
        name: "Web Researcher",
        description: "Use for web: searching and extraction.",
        body: "# Research",
      }),
    });

    expect(response.status).toBe(201);
    const md = await readFile(join(skillsDir, "web-researcher", "SKILL.md"), "utf8");
    expect(md).toContain('name: "web-researcher"');
    expect(md).toContain('description: "Use for web: searching and extraction."');
    expect(md).toContain('metadata:\n  display-name: "Web Researcher"');
  });

  it("round-trips binary bundle files as base64 without changing bytes", async () => {
    const { app, skillsDir } = await fixture();
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const response = await app.request("/skills", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "review",
        ...bundle,
        files: [
          {
            path: "assets/sample.png",
            content: Buffer.from(png).toString("base64"),
            encoding: "base64",
            mimeType: "image/png",
          },
        ],
      }),
    });

    expect(response.status).toBe(201);
    expect(new Uint8Array(await readFile(join(skillsDir, "review", "assets", "sample.png"))))
      .toEqual(png);
    expect(await response.json()).toMatchObject({
      files: [
        {
          path: "assets/sample.png",
          content: Buffer.from(png).toString("base64"),
          encoding: "base64",
          mimeType: "image/png",
        },
      ],
    });
  });

  it("rejects malformed base64 without replacing an existing bundle", async () => {
    const { app, skillsDir } = await fixture();
    const dir = join(skillsDir, "review");
    await mkdir(dir);
    await writeFile(join(dir, "SKILL.md"), "original", "utf8");

    const response = await app.request("/skills/review", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...bundle,
        files: [{ path: "assets/sample.png", content: "not base64!", encoding: "base64" }],
      }),
    });

    expect(response.status).toBe(400);
    expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe("original");
  });

  it.each([
    "../outside.md",
    "scripts/../../outside.md",
    "/tmp/outside.md",
    "C:\\tmp\\outside.md",
    "\\\\server\\share\\outside.md",
  ])("rejects non-portable or escaping bundle path %s", async (path) => {
    const { app } = await fixture();
    const response = await app.request("/skills", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "review",
        ...bundle,
        files: [{ path, content: "no" }],
      }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid" });
  });

  it("validates route IDs before touching the filesystem", async () => {
    const { app } = await fixture();
    const response = await app.request("/skills/bad$id", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(bundle),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_id" });
  });

  it("does not replace an existing bundle when a nested path is invalid", async () => {
    const { app, skillsDir } = await fixture();
    const dir = join(skillsDir, "review");
    await mkdir(dir);
    await writeFile(join(dir, "SKILL.md"), "original", "utf8");

    const response = await app.request("/skills/review", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...bundle,
        files: [{ path: "C:\\tmp\\outside.md", content: "no" }],
      }),
    });

    expect(response.status).toBe(400);
    expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe("original");
  });

  async function linkedSkill(skillsDir: string): Promise<{ link: string; target: string }> {
    const target = await mkdtemp(join(tmpdir(), "pizza-linked-skill-"));
    roots.push(target);
    await mkdir(join(target, ".git"));
    await writeFile(join(target, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
    await writeFile(join(target, "SKILL.md"), "original", "utf8");
    const link = join(skillsDir, "shared");
    // A junction needs no privilege on Windows; other platforms ignore the type.
    await symlink(target, link, "junction");
    return { link, target };
  }

  it("refuses to edit a linked skill and leaves its target untouched", async () => {
    const { app, skillsDir } = await fixture();
    const { link, target } = await linkedSkill(skillsDir);

    const response = await app.request("/skills/shared", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(bundle),
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "linked",
      detail: `This skill is linked from ${await realpath(target)}; edit it at the source.`,
    });
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readFile(join(target, "SKILL.md"), "utf8")).toBe("original");
    expect(await readdir(join(target, ".git"))).toEqual(["HEAD"]);
  });

  it("deletes only the link of a linked skill", async () => {
    const { app, skillsDir } = await fixture();
    const { link, target } = await linkedSkill(skillsDir);

    const response = await app.request("/skills/shared", { method: "DELETE" });

    expect(response.status).toBe(200);
    await expect(lstat(link)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(target, "SKILL.md"), "utf8")).toBe("original");
    expect(await readdir(join(target, ".git"))).toEqual(["HEAD"]);
  });

  it("redacts secrets from /skills/generate 500 diagnostics", async () => {
    const skillsDir = await mkdtemp(join(tmpdir(), "pizza-skill-routes-"));
    roots.push(skillsDir);
    const host = {
      skillsDirectory: async () => skillsDir,
      agentsDirectory: async () => undefined,
      generateSkillDraft: async () => {
        throw new Error("upstream failed with Authorization: Bearer sk-secret-123");
      },
    } as unknown as AgentHost;
    const app = skillRoutes(host);

    const response = await app.request("/skills/generate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "Make a helper skill" }),
    });

    expect(response.status).toBe(500);
    const payload = (await response.json()) as { error: string; detail: string };
    expect(payload.error).toBe("generate_failed");
    expect(payload.detail).not.toContain("sk-secret-123");
    expect(payload.detail).toContain("<redacted>");
  });
});
