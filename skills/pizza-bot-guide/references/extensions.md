# Extensions

## Agents

Agents are specialists Pizza Bot delegates to. Each has its own instructions,
an optional model, the tools it may use, the skills it reads, and which tools
ask for approval first. Tool grants and approvals belong to agents, never to
skills. Create and edit agents from the Agents screen or as Markdown files under
`<PIZZA_DATA_ROOT>/agents`; an agent becomes callable once its MCP tools are
enabled and connected, its skills are enabled, and its model resolves. Pizza Bot
itself holds no MCP tools: an MCP server that no agent lists is never called,
and its card offers **Create an agent with these tools**.

An agent file can be a symlink to a file kept elsewhere. Linked agents are
read-only in the app; edit them at the source. **Unlink** removes only the link.

## Skills

Skills are playbooks an agent reads when a task calls for one. A skill an
agent lists belongs to that agent; other skills are available to Pizza Bot
itself. The Skills library shows where each skill came from:

- **Built-in** skills are part of Pizza Bot and work without an installed
  plugin.
- **Plugin** skills are contributed by a plugin.
- **Custom** skills are created by the user.
- **Customized** skills are user overrides of a Built-in or Plugin skill.

Editing a Built-in or Plugin skill creates a custom override without changing
the original. Deleting the override reveals the original version again.

A skill carries no tools. A user skill whose frontmatter still lists `tools`
(or the older `mcp`) or `interruptOn` is converted on startup or import into an
agent with the same id that mounts the skill. A linked (symlinked) skill is never rewritten, so its `tools` and
`interruptOn` are ignored until the user moves them into an agent that mounts
it.

## MCP servers

MCP servers provide external tools. Add them from the MCP Servers screen or from
`<PIZZA_DATA_ROOT>/.mcp.json`. Keep secrets in environment variables and
reference them from configuration rather than writing literal credentials into
the file.

## Plugins

Plugins package MCP servers, agents, skills, and graphs together. Install ZIP
bundles from the Plugins screen. Plugin commands run with the user's
operating-system permissions, so install only sources you trust.

The Plugins screen keeps every discovered plugin and shows whether it loaded,
was disabled, failed, or is incompatible with this Pizza Bot release. A plugin
whose `engines.pizzaBot` range excludes the running release, such as a 1.x
plugin limited to `<2.0.0`, is incompatible until its author widens the range.

Plugin graphs are read-only and are named `<plugin>/<id>`. Routines can run them
directly, and **Duplicate** in the Graphs screen saves an editable copy.

Pizza Bot bundles two plugins, both labeled **Plugin** in the library:

- **Playwright Browser Automation** provides browser inspection and interaction
  through Playwright MCP.
- **Google Workspace** gives a `google-workspace` agent Gmail search, read, and
  draft access and Google Calendar access. It ships with its MCP server disabled
  until the user completes the Google Cloud OAuth setup in
  https://github.com/pizza-bot-app/pizza-bot/blob/main/docs/GOOGLE_WORKSPACE.md.

More detail:

- Extending Pizza Bot:
  https://github.com/pizza-bot-app/pizza-bot/blob/main/docs/EXTENDING.md
- Plugin format:
  https://github.com/pizza-bot-app/pizza-bot/blob/main/plugins/README.md
- Built-in skills:
  https://github.com/pizza-bot-app/pizza-bot/blob/main/skills/README.md
