# Extending Pizza Bot

Pizza Bot combines MCP servers, agents, Agent Skills, graphs, and plugins:

- **MCP servers** expose tools.
- **Agents** are specialist subagents Pizza Bot delegates to, each with its own
  instructions, model, tools, skills, and approvals.
- **Skills** are playbooks an agent reads on demand.
- **Graphs** are declarative workflows that you or a routine can run.
- **Plugins** package MCP servers, agents, skills, and graphs for installation
  and distribution.

All of them can be managed from the application UI.

## MCP servers

Create a server from the **MCP Servers** screen or add a Claude Code-compatible
entry to `<PIZZA_DATA_ROOT>/.mcp.json`. The default data root is
`~/.pizza-bot-oss`.

```json
{
  "mcpServers": {
    "example": {
      "command": "node",
      "args": ["/absolute/path/to/server.js"],
      "env": {
        "EXAMPLE_TOKEN": "${EXAMPLE_TOKEN}"
      }
    }
  }
}
```

Keep secrets out of `.mcp.json`. Put them in `<PIZZA_DATA_ROOT>/.env` or
`.env.local` and reference them as `${ENV_VAR}`. The api-server loads these
files without overriding values it already found. Precedence is: exported
process environment, then the data root, current working directory, and
repository root; within each directory `.env.local` overrides `.env`.
Restart Pizza Bot or the standalone api-server after changing an environment
file.

String fields expand environment references when the server connects. Set
`"enabled": false` to retain a server without launching it. Failed servers can
be retried from their detail screen without reconnecting healthy servers.

Startup connects to at most three servers concurrently and gives each attempt
20 seconds by default. Override these limits with
`PIZZA_MCP_STARTUP_CONCURRENCY` and
`PIZZA_MCP_CONNECTION_TIMEOUT_MS`.

## Agents

Pizza Bot is the conversation agent. Each enabled, ready agent becomes a
DeepAgents subagent that Pizza Bot can invoke through the `task` tool, in its own
context, with exactly the tools it declares. An agent is one Markdown file in the
Claude Code subagent layout: frontmatter, then the system prompt.

User agents live at `<PIZZA_DATA_ROOT>/agents/<id>.md`, and a plugin ships them
from the directory its manifest names in `agents`. A user agent overrides a plugin
agent with the same id. A `<id>.md` entry may be a symlink to a file kept
elsewhere; linked agents are read-only in the app (edit them at the source), and
Unlink removes only the link.

```markdown
---
name: release-check
description: Checks release readiness and reports blockers grouped by owner. Decides on its own which checks to run; returns a readiness verdict and the blocker list.
model: anthropic:claude-haiku-4-5
tools:
  - mcp:release-tools:check_release
  - mcp:release-tools:publish_release
skills:
  - release-policy
interruptOn:
  "mcp:release-tools:publish_release":
    allowedDecisions:
      - approve
      - edit
      - reject
---

Run the release check, group blockers by owner, and return a concise readiness
report. Publish only when the user asks.
```

- `model` is a provider-qualified id from the model picker. Omit it, or use
  `inherit`, to run on the conversation's model. A model that cannot be resolved
  makes the agent unavailable rather than silently switching models.
- `tools` lists `mcp:<server>:<tool>` refs (`mcp:<server>:*` and prefix patterns
  match many) and `builtin:eval` for the sandboxed interpreter. It is the agent's
  complete tool surface beyond the filesystem.
- `skills` mounts skills on the agent's own skills middleware.
- `interruptOn` pauses a granted MCP tool for a human decision.
- Every agent can also pause to ask the user a question with `ask_user`. Do not
  list it in `tools`. A subagent started by `task()` inside `eval` does not get it.
- `metadata.display-name` sets the name shown in the UI.

An agent becomes callable only after every declared MCP server and tool is
enabled and connected, every mounted skill is enabled, and its model resolves.
Loading or unavailable agents stay visible but are left out of the `task` roster
until they recover.

### Ground a gated tool's arguments

When a gated tool sends prose built from what the agent looked up, `verifiedArgs`
asks the model to cite where each claim came from:

```yaml
tools:
  - mcp:billing:get_invoice
  - mcp:billing:send_reply
interruptOn:
  "mcp:billing:send_reply":
    allowedDecisions:
      - approve
      - edit
      - reject
    verifiedArgs:
      - body
```

Every other tool the agent calls is recorded as evidence, with its output
numbered line by line. When the agent drafts `send_reply`, it quotes each claim
in `body` and names the evidence lines that support it. The approval card marks
each claim, and clicking one shows the lines it cites. A claim citing lines that
don't exist, or a figure those lines don't state, is marked red. Turn on
Settings → Claim checking to have a model grade the rest, either a chat model or
a decision model. An argument the tool's schema doesn't have is ignored.

### Write the description for two readers

The `description` is the only part of an agent Pizza Bot sees before delegating,
so it does two jobs:

1. **Selection**: when should this agent be picked? Name the domain and the
   phrases a user would actually say ("my notes", "my vault").
2. **Expectation**: what does the agent decide for itself, and what does it
   return? Without this, Pizza Bot guesses by writing a spec into the dispatch:
   an output format or a time range the user never asked for.

A live ablation measured 36% shorter dispatches from adding one "decides X
itself, returns Y" sentence, and it stopped one request from being split across
redundant subagents. Describe only what the agent really does.

## Skills

Skills follow the [Agent Skills](https://agentskills.io) format: a
`SKILL.md` with `name` and `description` frontmatter plus optional sibling files.
User skills live under `<PIZZA_DATA_ROOT>/skills/<id>/SKILL.md`. They can
override a Built-in or Plugin skill with the same id without modifying the
original; deleting an override reveals the Built-in or Plugin skill again.
A `<id>` entry may be a symlink to a folder, for example to keep skills in a git
repo; linked skills are read-only in the app (edit them at the source), and
Unlink removes only the link. A skill linked in while Pizza Bot is running
appears after a restart (#217).

A skill carries no tools. Mount it on an agent with `skills:` to pair it with
the tools it needs; a skill no agent mounts is available to Pizza Bot itself.
A user skill whose frontmatter still declares `tools` or `interruptOn` is
converted on startup or import into an agent of the same id that mounts it. A
linked skill is never rewritten through its link: its `tools` and `interruptOn`
are ignored, so move them into an agent that mounts it.

See the [skills guide](../skills/README.md) for catalog precedence, Built-in
skills, Plugin skills, sibling resources, and editing behavior.

## Graphs

A graph is one JSON spec at `<PIZZA_DATA_ROOT>/graphs/<id>.json`, where `<id>`
matches the spec's `id` (lowercase letters, digits, `-`, and `_`). The **Graphs**
screen can generate a draft from a description, edit the spec with a live
preview, and show each run. A spec without a `version` field is read as
`version: 1`.

This example is driven by a webhook routine: it reads the text of the request
the webhook receives, such as `{"text": "Checkout is down"}`.

```json
{
  "version": 1,
  "id": "triage-feedback",
  "name": "Triage feedback",
  "nodes": [
    {
      "id": "classify",
      "type": "decide",
      "model": "openai:gpt-6-luna",
      "state": "{{input.body.text}}",
      "questions": {
        "urgent": { "type": "noul", "instructions": "Does this report an outage or data loss?" }
      },
      "output": "triage"
    },
    {
      "id": "summarize",
      "type": "llm",
      "prompt": "Summarize this report in one line. Urgency check: {{triage.urgent}}\n\n{{input.body.text}}",
      "output": "summary"
    }
  ],
  "edges": [
    { "from": "start", "to": "classify" },
    { "from": "classify", "to": "summarize" },
    { "from": "summarize", "to": "end" }
  ]
}
```

Steps are `transform`, `branch`, `join`, `foreach`, `partition`, `tool`, `llm` (a
model call), `agent`, `decide`, and `human`. A `decide` step asks a decision
model, named by its `provider:model` id, yes/no (`noul`), `choice`, or `score`
questions; there is no default decision model. A `human` step pauses the run
until you answer it from the Inbox's **Waiting** view.

### Lists and parallel paths

This graph scores each email, creates Todos for the urgent ones, and asks about
the borderline ones:

```json
{
  "version": 1,
  "id": "triage-emails",
  "name": "Triage emails",
  "input": {
    "emails": { "type": "json", "label": "Emails", "required": true }
  },
  "output": "summary",
  "nodes": [
    {
      "id": "score_each",
      "type": "foreach",
      "items": "input.emails",
      "as": "email",
      "do": {
        "type": "decide",
        "model": "openai:gpt-6-luna",
        "questions": {
          "urgent": { "type": "noul", "instructions": "Does this email need action today?" }
        }
      },
      "attach": "triage",
      "output": "scored"
    },
    {
      "id": "bucket",
      "type": "partition",
      "items": "scored",
      "as": "email",
      "buckets": [
        { "name": "high", "when": { "path": "email.triage.urgent.noul", "op": "gte", "value": 0.8 } },
        { "name": "borderline", "when": { "path": "email.triage.urgent.noul", "op": "gte", "value": 0.4 } }
      ],
      "output": "buckets"
    },
    {
      "id": "auto_todos",
      "type": "foreach",
      "items": "buckets.high",
      "as": "email",
      "do": {
        "type": "tool",
        "tool": "builtin:create_todo",
        "args": { "title": "{{email.subject}}", "notes": "Follow up on this email: {{email.subject}}" }
      },
      "output": "autoTodos"
    },
    {
      "id": "confirm",
      "type": "human",
      "prompt": "Which of these should also become Todos?",
      "choices": "buckets.borderline",
      "choiceLabel": "{{subject}} ({{triage.urgent.noul}})",
      "multiple": true,
      "output": "confirmed"
    },
    {
      "id": "confirmed_todos",
      "type": "foreach",
      "items": "confirmed.picked",
      "as": "email",
      "do": {
        "type": "tool",
        "tool": "builtin:create_todo",
        "args": { "title": "{{email.subject}}", "notes": "Follow up on this email: {{email.subject}}" }
      },
      "output": "confirmedTodos"
    },
    { "id": "both_done", "type": "join" },
    {
      "id": "summarize",
      "type": "llm",
      "prompt": "List the Todos created. Automatic: {{autoTodos}} Confirmed: {{confirmedTodos}}",
      "output": "summary"
    }
  ],
  "edges": [
    { "from": "start", "to": "score_each" },
    { "from": "score_each", "to": "bucket" },
    { "from": "bucket", "to": "auto_todos" },
    { "from": "bucket", "to": "confirm" },
    { "from": "confirm", "to": "confirmed_todos" },
    { "from": "auto_todos", "to": "both_done" },
    { "from": "confirmed_todos", "to": "both_done" },
    { "from": "both_done", "to": "summarize" },
    { "from": "summarize", "to": "end" }
  ]
}
```

- **`foreach`** runs one `tool`, `llm`, `agent`, `decide`, or `transform` step
  (`do`) for each item and keeps the results in item order. Each result is
  `{ item, value }`; with `attach`, the value is added to the item under that key
  instead, which requires object items. `concurrency` (default 4, at most 50)
  limits how many items run at once. A list longer than `maxItems` (default 50,
  at most 1000) fails the step before any item runs. `onError` is `fail` (the
  default) or `collect`, which records an item's `error` and carries on.
- **`partition`** puts each item in the first bucket whose `when` matches.
  Unmatched items go to the `default` bucket, or are dropped when there is none.
- **`join`** waits for parallel paths and continues once. Parallel paths that meet
  again must meet at a `join`; paths split by a `branch` don't need one, because
  only one of them runs.
- **`when`**, in `branch` and `partition`, is one condition or a list that must
  all match.
- **`human`** steps wait until other parallel work has finished before they ask.
  `choices` offers a list from state, and `choiceLabel` formats each option. The
  answer is `{ picked, note? }`, so later steps read the chosen items from
  `<output>.picked`.
- **Todo tools** `builtin:create_todo`, `builtin:list_todos`, and
  `builtin:update_todo` work in `tool` steps. `create_todo` needs a `title` and
  non-empty `notes`. Graphs can't assign Todos to agents.

Graphs saved before `join` existed are updated at startup: a `join` is added where
parallel paths meet. A graph whose paths meet inside a loop that can be entered at
more than one step is left unchanged and listed as invalid until you add the
`join` yourself.

### Running a graph

Choose **Run** on the graph's page, pick the graph as what a schedule or webhook
runs under **Routines**, or call `POST /graphs/:id/runs` (plugin graphs:
`POST /plugins/:plugin/graphs/:id/runs`) with a body of `{"input": {...}}`.

An optional top-level `input` declares the fields **Run** asks for. Each has a
`type` (`string`, `number`, `boolean`, or `json`) and optional `label`,
`description`, `required`, and `default`. **Run** and the API reject missing
required fields and wrong types; routines only fill in defaults. An optional
top-level `output` names the state key shown as the result when a run finishes.

Steps read the run's `input` with `{{path}}` templates. A routine's run gets:

- `input.prompt`: the routine's **Seed prompt**, when it has one.
- `input.body`: the JSON body of the request, only when a webhook receives one.
  A schedule coming due and **Run now** have no body.
- `input.trigger`: the routine's `id`, `name`, `reason`, and `scheduledAt`.

To run the `triage-feedback` example on a schedule, give the routine a seed prompt holding the
text to judge and use `{{input.prompt}}` in place of `{{input.body.text}}`. A
`decide` step whose `state` template resolves to nothing fails the run; omit `state` to judge
the whole run state instead.

## Plugins

The **Plugins** screen installs ZIP bundles containing
`.claude-plugin/plugin.json`. Plugins may contribute MCP servers, agents, skills,
and read-only graphs (duplicate one in the Graphs view to edit a copy);
their MCP commands and optional materializers execute with the current user's
permissions. A custom agent or skill can replace a plugin-provided one with the
same id; removing the customization restores the plugin version. Plugin MCP server
definitions remain part of the installed bundle. Install only sources you
trust.

The screen retains every discovered bundle and reports whether it loaded, was
disabled by its manifest, is incompatible with this Pizza Bot release, or
failed validation or activation. Disabled plugins are re-enabled by editing
their manifest and setting top-level `enabled` to `true`, then reloading plugins
or restarting Pizza Bot. An installed plugin folder may be a symlink to a folder
kept elsewhere; Remove deletes only the link and leaves the folder in place.

See the [plugins guide](../plugins/README.md) for the supported manifest subset,
resource paths, materializers, and packaging shipped plugin dependencies.
