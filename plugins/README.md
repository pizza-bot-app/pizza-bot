# Plugins

Pizza Bot scans three plugin locations:

1. This directory for plugins shipped with the OSS application.
2. `<data-root>/plugins` for installation-specific plugins.
3. `~/.pizza-bot/plugins` for independently distributed plugins.

`PIZZA_EXTERNAL_PLUGINS_DIRS` overrides the third location with a
platform-delimited list.

The **Plugins** page installs a plugin from a ZIP containing a directory with
`.claude-plugin/plugin.json` into `<data-root>/plugins` and reloads it live —
no server restart. Only plugins installed there are removable through the UI;
plugins shipped with the app or dropped into an external directory are
read-only. The install and removal reconnect MCP servers and re-scan agents and
skills in place.

Plugins use a supported subset of the Claude Code plugin format. Most are
declarative bundles that contribute four resource kinds:

- **MCP servers** — a `.mcp.json` in Claude Code's `{ mcpServers }` shape. Tools
  convert to LangChain tools the runtime consumes directly. String fields expand
  `${CLAUDE_PLUGIN_ROOT}`/`${PLUGIN_ROOT}` (the plugin's on-disk dir) and
  `${ENV_VAR}` (from the environment) at load time, so secrets stay out of the
  committed manifest. Set `enabled: false` on an entry to ship it disabled;
  agents that depend on it stay off until the user enables the server, unless
  the user has toggled the agent itself.
- **Agents** — one `<id>.md` per subagent under the manifest's `agents`
  directory, in the Claude Code subagent layout plus `interruptOn`. The runtime
  compiles each into a subagent only after all of its declared tools are ready.
  Requires the `agents/v1` capability. See
  [../docs/EXTENDING.md](../docs/EXTENDING.md#agents).
- **Agent Skills** — one `SKILL.md` per playbook under `skills/<id>/`, mounted by
  the agents that list them. A skill grants no tools: `tools` and `interruptOn`
  in a plugin skill's frontmatter are ignored, so declare them on the agent that
  mounts it. See [../skills/README.md](../skills/README.md).
- **Graphs** — one `<local-id>.json` graph spec per file under the manifest's
  `graphs` directory, in the same format as `<data-root>/graphs`. Each is keyed
  `<plugin-name>/<local-id>`, where the local id is the file name and follows
  the user graph id rules. Plugin graphs are read-only: the Graphs view offers
  **Duplicate** to make an editable user copy, and schedules and webhooks can
  run them directly. Requires the `graphs/v1` capability.

A manifest lives at `<plugin>/.claude-plugin/plugin.json`. Unsupported fields
(such as `commands` or a `pizzaBot.ui` block) are parsed and dropped rather than
rejected, so a Claude Code plugin that carries them still loads — but the host
executes no plugin-supplied web components.

### Manifest compatibility

Pizza Bot distinguishes four independent compatibility facts:

- `apiVersion` selects the manifest schema. The current value is
  `pizza-bot/v1`; omitted values are accepted as v1 for Claude Code and older
  Pizza Bot bundles.
- `version` is the plugin's own release version. It does not select a manifest
  schema or guarantee host compatibility.
- `engines.pizzaBot` is a semver range for compatible Pizza Bot host releases.
  Bound it below the next major release you have not tested, such as
  `<3.0.0`; a plugin whose range excludes the running host, such as
  `>=1.0.0 <2.0.0` on Pizza Bot 2, is reported as incompatible.
- `capabilities.required` lists versioned host features needed for activation.
  Unknown required capabilities make the plugin incompatible; unknown entries
  under `capabilities.optional` are ignored.

Set top-level `enabled` to `false` to install a bundle without activating its
contributions. The Plugins page and `GET /plugins` retain disabled,
incompatible, and failed entries with diagnostic status instead of dropping
them.

```json
{
  "apiVersion": "pizza-bot/v1",
  "name": "example-tools",
  "version": "1.2.0",
  "engines": { "pizzaBot": ">=1.5.0 <3.0.0" },
  "capabilities": {
    "required": ["mcp-servers/v1", "agents/v1", "skills/v1", "graphs/v1"],
    "optional": ["mcp-apps/v1"]
  }
}
```

Agent, skill, and MCP server references retain their existing local identifiers for
configuration compatibility. Every registered contribution also has a
`<plugin-name>/<local-id>` identity, which graphs use as their canonical key;
new contribution kinds must do the same. The server serves plugin graphs under
`/plugins/:plugin/graphs/:id[/runs]`, beside the flat user `/graphs/:id[/runs]`.
A schedule whose plugin graph is removed stays editable and shows the graph as
unavailable; its runs fail until it points at a graph that exists.

The complete [MCP status example](../examples/plugins/mcp-status) is a small,
self-contained reference plugin with a manifest, MCP server, and matching
agent. It has no install step or external dependencies, so it can be copied or
zipped as-is when starting a plugin.

## Bundled Plugins

`google-workspace` gives Pizza Bot Gmail and Google Calendar access through a
local stdio MCP server built on the official `@googleapis/gmail` and
`@googleapis/calendar` clients, and a `google-workspace` agent that mounts its
`email` and `calendar` skills. Gmail is
search, read, and draft-only: the server has no send, delete, or modify tools,
though the `gmail.compose` scope Google grants would permit sending. Use
`--read-only` to withhold it.
Calendar can list, find free time, and create events (attendees are not
notified unless `sendUpdates: "all"`).

The plugin ships with its MCP server disabled, so it starts no subprocess and
offers no agent until you enable the `google-workspace` server after setup.
Setup needs a Google Cloud project and a Desktop-app OAuth client.
[Google Workspace plugin setup](../docs/GOOGLE_WORKSPACE.md) walks through it
with screenshots. Save the client JSON in `<data-root>/google-workspace/` and
enable the server. The first tool call without stored credentials opens a
loopback browser consent with PKCE, and the tool reports that it is waiting.
Once the browser returns, the server stores the client and refresh token in the
OS keychain (macOS Keychain, Windows Credential Manager, or libsecret) under the
service `pizza-bot-google-workspace` and deletes the client JSON. A revoked or
expired token reopens the consent with the stored client. While the OAuth app
is in Testing, Google expires the refresh token after 7 days; publishing it to
production avoids that.

To sign in ahead of time or for read-only access, run the consent from a
checkout instead:

```bash
npm run auth -w @pizza-bot/plugin-google-workspace -- --client-file ~/Downloads/client_secret.json
```

`--read-only` requests only the `gmail.readonly` and `calendar.readonly`
scopes, and `--logout` deletes the stored credentials.

A container or headless backend has no keychain, and the loopback redirect
can't reach it. Run the consent with `--print` (plus `--no-browser` on a host
with no browser, to approve on another device and paste the redirect), which prints
`GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, and
`GOOGLE_OAUTH_REFRESH_TOKEN` instead of storing them, and set those on the
backend (a Kubernetes Secret, for example). A set refresh token takes precedence
over the keychain.

The manifest forwards `PIZZA_DATA_ROOT`, the three `GOOGLE_OAUTH_*` variables,
and the D-Bus variables the Linux keychain needs, because MCP servers inherit only a minimal environment.

The keychain is read by the MCP subprocess itself, so this works with the
desktop app and a standalone api-server on a host with a keychain. It does not
use the desktop `safeStorage` secret store and is not configurable from
Settings.

`playwright-mcp` provides browser automation through a locked
`@playwright/mcp` dependency and a matching `browser-automation` agent.
The agent uses accessibility snapshots for interaction and omits Playwright
MCP's RCE-equivalent unsafe-code tool.

The launcher uses an installed Chrome, Edge, or Chromium when it finds one.
When running from source, it falls back to the exact Chrome for Testing revision
downloaded for the locked Playwright dependency:

```bash
npm run browser:install
```

`npm run dev` runs that command automatically before starting the application.
It returns immediately when the exact executable is already cached. On a cold
cache it invokes Playwright's installer, downloads the browser, and requires
network access.

Pizza Bot installers do not include Chrome for Testing or another browser. A
packaged app uses Chrome, Edge, or Chromium already installed on the machine
(or the matching Chrome for Testing revision if it already exists in
Playwright's cache). If none is available, install one of those supported
browsers and reconnect the Playwright MCP server. Set
`PIZZA_PLAYWRIGHT_BROWSER_PATH` when the browser is outside the backend
process's `PATH`; the launcher also checks conventional Linux Chrome, Edge,
Chromium, and Snap locations. It selects headless mode when Linux has no display
server.

The default Linux backend image does not include a browser. Build its
`runtime-with-browser` target when browser automation must be self-contained.
Browsers installed on the container host are not visible inside the container.
When no supported browser is visible, the server reports an actionable
`browser_not_found` status and the rest of the backend remains available.

Playwright's npm packages do not download browsers from an install or
postinstall script. The root `allowScripts` policy and the packager's
`--ignore-scripts` option therefore do not control browser installation;
`npm run browser:install` is the explicit, repository-owned download.

## Materialized plugins

A plugin can generate its declarative contributions from another local source
by declaring the `dev.pizzabot.materializer` extension:

```json
{
  "apiVersion": "pizza-bot/v1",
  "name": "generated-tools",
  "version": "1.0.0",
  "engines": { "pizzaBot": ">=1.5.0 <3.0.0" },
  "capabilities": {
    "required": ["materializer/v1"]
  },
  "extensions": {
    "dev.pizzabot.materializer": {
      "entrypoint": "./dist/materialize.mjs",
      "sourceRoots": ["~/.local/share/generated-tools"],
      "sync": ["install", "startup", "manual"],
      "timeoutMs": 30000
    }
  }
}
```

The host executes the entrypoint with its Node runtime, followed by the expanded
source roots as positional arguments. It sets
`PIZZA_MATERIALIZER_OUTPUT_DIR`, `PIZZA_MATERIALIZER_PLUGIN_NAME`, and
`PIZZA_MATERIALIZER_PLUGIN_ROOT`. The process must write a complete plugin tree,
including `.claude-plugin/plugin.json`, under the output directory. Generated
paths are validated with the normal plugin loader before activation, and the
generated manifest name must match the source plugin.

Validated output is activated as a versioned snapshot under
`<data-root>/plugin-materializations`. A failed refresh keeps the last successful
snapshot active and reports the plugin as stale. The Plugins page can trigger a
manual refresh. There is no filesystem watcher; use startup or manual sync when
the source changes.

Materializer entrypoints are trusted local code with the user's permissions.
ZIP import asks for confirmation before installation.

## Shipped plugin dependencies

Desktop and backend artifacts install shipped plugin dependencies from
`plugins/package-lock.json`. When adding or removing a shipped plugin, update the
workspace list in `plugins/package.json`. After changing that list or a shipped
plugin's dependencies, regenerate the staging lockfile:

```bash
cd plugins
npm install --package-lock-only --ignore-scripts
```

The packaging step validates that the workspace list matches the shipped plugin
directories and runs `npm ci --omit=dev --ignore-scripts` against this lockfile.
CI fails the `code` job when this lockfile drifts from a plugin manifest, which
is what a Dependabot bump to a shared dependency such as `zod` produces; rerun
the command above on that branch.
