<p align="center">
  <img src="assets/icons/illustration.png" alt="Pizza Bot" width="160" />
</p>

<h1 align="center">Pizza Bot</h1>

<p align="center">
  <strong>A local-first inbox for long-running AI work.</strong><br />
  Start or schedule a task, walk away, and come back to finished work in <b>All</b>
  and decisions waiting for you in <b>Waiting</b>.
</p>

<p align="center">
  <a href="https://github.com/pizza-bot-app/pizza-bot/actions/workflows/ci.yml"><img src="https://github.com/pizza-bot-app/pizza-bot/actions/workflows/ci.yml/badge.svg" alt="CI status" /></a>
  <a href="https://github.com/pizza-bot-app/pizza-bot/releases/latest"><img src="https://img.shields.io/github/v/release/pizza-bot-app/pizza-bot" alt="Latest release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/pizza-bot-app/pizza-bot" alt="Apache 2.0 license" /></a>
  <a href="https://github.com/pizza-bot-app/pizza-bot/releases/latest"><img src="https://img.shields.io/badge/platforms-macOS%20%7C%20Windows%20%7C%20Linux-blue" alt="Runs on macOS, Windows, and Linux" /></a>
  <a href="docs/RUNNING.md"><img src="https://img.shields.io/badge/node-%3E%3D%2024-339933?logo=node.js&logoColor=white" alt="Requires Node.js 24 or newer" /></a>
  <a href="https://github.com/pizza-bot-app/pizza-bot/discussions"><img src="https://img.shields.io/badge/GitHub-Discussions-8250df?logo=github" alt="GitHub Discussions" /></a>
</p>

<p align="center">
  <a href="#download">Download</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#why-pizza-bot">Why Pizza Bot</a> ·
  <a href="#extend-it">Extend</a> ·
  <a href="docs/ARCHITECTURE.md">Architecture</a> ·
  <a href="CONTRIBUTING.md">Contributing</a> ·
  <a href="ROADMAP.md">Roadmap</a> ·
  <a href="https://github.com/pizza-bot-app/pizza-bot/discussions">Discussions</a>
</p>

![Pizza Bot web app: the All inbox with an expense approval graph waiting for a decision, an open Lisbon team offsite plan with a venue shortlist table and a day-by-day agenda, and the Activity panel showing work delegated to the Venue scout and Budget planner agents](docs/assets/pizza-bot-inbox.png)

Agents keep working when you navigate away or disconnect; only the api-server
process must remain running. The same experience runs in Electron and the
browser, and the desktop app, web app, and terminal CLI all talk to the
api-server over HTTP/SSE.

Pizza Bot was developed at Amazon and is released under the Apache 2.0 license.

## Why Pizza Bot?

- **Work asynchronously.** Switch conversations without stopping their runs.
- **Return to the right queue.** The Inbox's **Waiting** view lists conversations,
  graph decisions, and Todo questions that need you; **All** lists every
  conversation, with unread results in bold.
- **Organize conversations.** Group threads into folders without hiding matching
  work from the Waiting queue, and snooze a waiting thread until later.
- **Hand off Todos.** Assign a Todo to an agent and it works on it in background
  check-ins, posting updates and asking you questions on the Todo itself.
- **Delegate to specialists.** Agents you design, each with its own model, tools,
  skills, and notes, run as subagents whose progress appears in the Activity
  panel, or take a conversation of their own.
- **Run routines.** Schedules and webhooks under **Routines** start a
  conversation with Pizza Bot or an agent, or run a graph, without an open
  window. Checkpointed runs survive client disconnects.
- **Build graphs.** Describe a workflow and Pizza Bot drafts a graph of tool,
  model, agent, decision, and human steps that you review, edit, and run
  yourself or from a routine. Steps can repeat for each item in a list and run
  in parallel.
- **Bring your model provider.** Amazon Bedrock, Anthropic, Google Gemini,
  OpenAI, Ollama, and OpenAI-compatible gateways are supported, and several also
  serve decision models for graph decision steps; see
  [Model providers](#model-providers).
- **Keep control of consequential actions.** Human-in-the-loop approvals,
  long-term memory, file attachments, and desktop and mobile push notifications
  are built into the workflow.
- **Grant local access explicitly.** Add individual read-only or writable folders
  under **Settings > Files**; Pizza Bot receives no default home-directory access.

## How it works

| Screen | What it holds |
| --- | --- |
| **Inbox** | Conversations, with **Waiting** and **All** views and folder filters. A Todo appears here while its agent waits on you or has an update you haven't opened. |
| **Todos** | Your to-do list (Today, Planned, Important, All, Completed). Assign a Todo to an agent, optionally with a check-in schedule, and follow its timeline. |
| **Routines** | Schedules (cron) and webhooks that run a conversation or a graph. While the api-server is running, an enabled schedule fires when it comes due and an enabled webhook fires when it receives a request. |
| **Graphs** | Declarative workflows, generated with AI or written as JSON, with a live view of each run. Start one with **Run** or from a routine. A **Decision** step asks a decision model a yes/no, choice, or score question. |
| **Memories** | The shared notes Pizza Bot reads and updates across conversations. Turn memory off under **Settings > General**. |
| **Agents** | Specialists Pizza Bot delegates to. Each agent keeps its own **Notes**, which you can read and edit, plus the Todos it owns. **Message** starts a conversation addressed to it. |
| **Skills**, **MCP Servers**, **Plugins** | Playbooks, external tools, and installable bundles; see [Extend it](#extend-it). |

Any agent can pause to ask you a question, including a specialist working under
another conversation. The question waits under **Waiting**, and the agent carries
on from where it stopped once you answer.

Memory is on for new installations. If you are coming from Pizza Bot 1.x, read
[Upgrading from 1.x](#upgrading-from-1x) first.

## Download

Installers are attached to every
[release](https://github.com/pizza-bot-app/pizza-bot/releases/latest), with a
`SHA256SUMS` to check a download against.

| Platform | Packages | Notes |
| --- | --- | --- |
| macOS (Apple silicon, Intel) | `.dmg`, `.zip` | Signed and notarized |
| Windows (x64) | `-setup.exe` | |
| Linux (x64, arm64) | `.deb`, `.rpm` | Not signed; verify against `SHA256SUMS` |

Each release also publishes a multi-architecture backend image,
`ghcr.io/pizza-bot-app/pizza-bot`; see the
[backend guide](docs/STANDALONE_BACKEND.md) for running it.

## Upgrading from 1.x

Pizza Bot 2.0 opens a 1.x data root and upgrades it on first start. Your
conversations, folders, schedules, webhooks, and provider settings carry over.
The upgrade changes the database, rewrites skill files, and adds agent files, and
1.x does not understand the result.

Before changing anything, Pizza Bot copies `app.sqlite` and your `skills` and
`agents` folders to `backups/schema-<version>-<time>` in the data root
(`~/.pizza-bot-oss` by default). If it cannot, it does not start. To return to 1.x:

1. Quit Pizza Bot.
2. Delete `app.sqlite`, `app.sqlite-wal`, `app.sqlite-shm`, and the `agents` folder.
3. Copy the backup's contents into the data root, replacing the skills it contains.

The backup leaves out conversation history (`checkpoints.sqlite`, which can be
large), attachments, and linked skills. Copy the whole data root first if you want
a complete backup. Delete old backups whenever you like.

### Breaking changes in 2.0

- **Routines have no global switch.** Automations are now called Routines.
  They were off by default in 1.x: unless you had turned them on, every schedule
  and webhook that is still enabled starts firing after the upgrade. To keep one
  paused, disable it under **Routines**.
- **Skills no longer grant tools; agents do.** A skill of yours that lists `tools`,
  `mcp`, or `interruptOn` is converted into an agent with the same id, tools, and
  approvals. Two kinds of skill are not converted, and their grants are ignored:
  - Linked (symlinked) skills. Move the grants into an agent that mounts the
    skill; the skill's page lists what to move.
  - Plugin skills. The plugin's author must ship an agent that mounts the skill.
- **Old checkpoints are not kept forever.** A later 2.x release may delete a
  conversation's older checkpoints to save disk space. Its messages stay, but do
  not rely on `/threads/:id/history` returning every past state.
- **Plugins must support 2.x.** A plugin whose `engines.pizzaBot` range excludes
  2.x, such as `>=1.0.0 <2.0.0`, does not load and shows as incompatible until
  its author updates it. See the [plugin guide](plugins/README.md).
- **Upgrade the backend and every client together.** The protocol version is now
  2. The 1.x desktop app refuses a 2.0 backend, and a 1.x web client or CLI gets
  `404` responses when it tries to run anything. From 2.0 on, the web app and the
  CLI also say when the server is a different version, and Pizza Bot refuses to
  open data that a newer version has upgraded. If a remote backend sets
  `PIZZA_ALLOWED_ORIGINS`, replace `null` with `app://pizza-bot` for the packaged
  desktop app.
- **The run API changed.** `POST /threads/:id/commands` and
  `POST /threads/:id/stream/events` are gone, replaced by the LangGraph runs
  routes such as `POST /threads/:id/runs/stream`. Run input takes LangChain
  messages with `content`; the `prompt` shorthand and message `parts` are no
  longer accepted.
- **Favorites replace the "Selected" model filter.** Every model of a connected
  provider is now listed, with your favorites first, and models can no longer be
  hidden. Models you had selected become favorites. If you used **Selected** and
  left the default model on automatic, the model in use becomes your default;
  change it under **Settings > Providers**. `PUT /providers/:id/models` and the
  `include_disabled` option of `GET /models` are gone, and `GET /providers` no
  longer returns `modelPreferences`; use `PUT /settings/favorite-models`.

Memory stays as you had it in 1.x, which is off unless you turned it on. Change
it under **Settings > General > Features**.

## Quick start

Node.js 24 or newer is required.

```bash
npm install
npm run build
npm run dev
```

`npm run dev` starts the Vite frontend and Electron desktop shell. The shell
forks and supervises its own api-server, matching the packaged application's
process model. Configure a model under **Settings > Providers** before starting
a live run.

See [Running from source](docs/RUNNING.md) for isolated data roots, browser and
CLI development, desktop packages, and remote backends.

## Ways to run

| Experience | Best for | Start here |
| --- | --- | --- |
| Electron desktop | Local inbox with an embedded backend | `npm run dev` |
| Browser | Web development or static deployment | [Browser development](docs/RUNNING.md#browser-development) |
| Terminal CLI | Scripts, terminals, and remote backends | [CLI](docs/RUNNING.md#cli) |
| Standalone backend | Remote Electron, browsers, containers, or Linux services | [Backend guide](docs/STANDALONE_BACKEND.md) |

### Model providers

A running api-server needs at least one model provider; HTTP clients do not.
On a new install the web and desktop apps walk you through connecting one and test
it with a short request. You can also
configure providers in **Settings > Providers** and select a model with
`PIZZA_MODEL=<provider>:<id>`, such as `bedrock:global.anthropic.claude-sonnet-5`.
Paste a key there, or enter a reference such as `${MY_API_KEY}`. The desktop app
protects keys with Electron `safeStorage`; a standalone server saves them in a
plaintext file only its own user can read. See [Security](SECURITY.md#credentials-and-secrets).

| Provider | `<provider>` | Setup beyond an API key |
| --- | --- | --- |
| AI API (aiapi.network) | `wagent-aiapi-network` | Key in `AIAPI_NETWORK_API_KEY`. |
| Amazon Bedrock | `bedrock` | AWS profile, AWS access keys, or a Bedrock API key. Region: the override, then `AWS_REGION`, then `us-west-2`. |
| Anthropic | `anthropic` | Optional base URL; `x-api-key` or bearer authentication. |
| Atlara | `atlara` | — |
| bf16.ai | `bf16` | Direct `vendor/model` ids or smart-router aliases such as `bf16:bf16/auto` and `bf16:bf16/auto:coding`. |
| Cheaper Inference | `cheaperinference` | Optional zero data retention: `{"zdr": true}` in **Advanced request JSON**. |
| GMI Cloud | `gmicloud` | — |
| Google Gemini | `google` | Auto-detects AI Studio vs Vertex AI Express from the key. Optional Vertex AI project ID and location (or `GOOGLE_CLOUD_PROJECT` / `GOOGLE_CLOUD_LOCATION`); leave the project blank for an AI Studio key. An AI Studio key also serves decision models (`gemini-decision-2`); Vertex AI's Decisions API takes no API keys. |
| HaryAI | `haryai` | — |
| Hopscotch | `hopscotch` | Model ids are pinned `provider/model`, such as `hopscotch:z-ai/glm-5.3`. |
| Infer | `infer` | Model ids end in a route: `:low-cost`, `:balanced`, `:stable` or `:official`. |
| LiteLLM | `litellm` | Proxy URL (default `http://localhost:4000/v1`); a key only if the proxy has a master key. |
| llama.app | `llama-app` | No key; optional base URL (default `http://127.0.0.1:9931/v1`). Also serves decision models. |
| llama.cpp | `llamacpp` | `llama-server` base URL (default `http://localhost:8080/v1`); a key only if started with `--api-key`. Also serves decision models. |
| LLMTR | `llmtr` | — |
| MartLLM (formerly UberLLM) | `uberllm` | Key in `UBERLLM_API_KEY`; the id is kept from the old name so saved settings keep working. |
| Morse | `morse` | — |
| Nodecode | `nodecode` | — |
| Ollama | `ollama` | No key; optional host. Also serves decision models when the Ollama server supports them. |
| OpenAI | `openai` | Optional base URL; Responses or Chat Completions. Also serves decision models (`gpt-6-luna`). |
| OpenRouter | `openrouter` | Also serves decision models. |
| Opper | `opper` | — |
| Requesty | `requesty` | Optional base URL, such as `https://router.eu.requesty.ai/v1` for the EU. |
| Scrokroad | `scrokroad` | — |
| TrustedRouter | `trustedrouter` | Privacy presets such as `trustedrouter/zdr`, or `{"min_privacy": 2}` in **Advanced request JSON**. |

OpenAI, OpenRouter, and the OpenAI-compatible gateways accept **Advanced request
JSON** merged into every request, such as `{"service_tier": "flex"}`.

## Extend it

Add MCP servers from the UI or `<PIZZA_DATA_ROOT>/.mcp.json`. Design agents under
`<PIZZA_DATA_ROOT>/agents`, Agent Skills under `<PIZZA_DATA_ROOT>/skills`, and
graphs under `<PIZZA_DATA_ROOT>/graphs`, or install plugins that package MCP
servers, agents, skills, and graphs together. Tool grants and approvals belong to
agents; a skill is a playbook an agent mounts. An agent becomes available after
its declared tools are enabled and connected. A custom
agent or skill can replace a Plugin or Built-in one with the same id without
modifying the original; removing the customization reveals the original again. The Built-in **Pizza Bot Guide** can explain
features, suggest workflows, help with setup, and point to project documentation.

Pizza Bot itself holds no MCP tools. It delegates with `task()` to an agent, and
that agent can call only the tools its `tools:` list declares. A connected MCP
server that no agent lists is never called. Its card shows **Create an agent
with these tools** for that case.

```mermaid
flowchart LR
  you([You]) --> pb[Pizza Bot]
  pb -- "task()" --> agent["Agent<br/>tools: mcp:github:*"]
  agent --> mcp[(github MCP server)]
  pb -. no MCP tools .-x mcp
```

See [Extending Pizza Bot](docs/EXTENDING.md) for configuration, environment
references, skill authoring, approval gates, and plugin installation.

## Project layout

```text
apps/        api-server (Hono) | cli | desktop-shell (Electron) | web (React)
packages/    core | runtime-langgraph | inference-providers | plugin-api | plugin-sdk | storage | logging
plugins/     bundled Plugin packages and their packaging workspace
skills/      optional Built-in Agent Skills
tests/       LangGraph compatibility and stream-run conformance
```

The production graph engine is isolated to `packages/runtime-langgraph`;
frontends consume the standard runs wire through SDK projections rather than
importing runtime or model bindings.

## Documentation

- **[Running](docs/RUNNING.md)** - desktop, browser, CLI, and package commands.
- **[Extending](docs/EXTENDING.md)** - MCP servers, agents, skills, graphs, and plugins.
- **[Architecture](docs/ARCHITECTURE.md)** - system boundaries, event model,
  persistence, transports, and design decisions.
- **[Standalone backend](docs/STANDALONE_BACKEND.md)** - authentication, remote
  Electron, static browser deployment, Docker, Compose, and Kubernetes.
- **[Google Workspace](docs/GOOGLE_WORKSPACE.md)** - connect Gmail and Google
  Calendar with the bundled plugin.
- **[Contributing](CONTRIBUTING.md)** - development setup, CI checks, worktrees,
  releases, and layering rules.
- **[Security](SECURITY.md)** - network defaults, credentials, local data, and
  plugin trust.
- **[Logging](docs/LOGGING.md)** - diagnostics, retention, viewing, and redaction.
- **[Roadmap](ROADMAP.md)** - exploratory directions and the principles used to
  evaluate them.
- **[Code of Conduct](CODE_OF_CONDUCT.md)** - community participation
  expectations.

## Security and data

- **Local-first by default.** The api-server binds to `127.0.0.1`; non-loopback
  binding requires authentication and an explicit origin allowlist.
- **Application state stays local.** Threads, checkpoints, memories,
  attachments, and logs live under `<PIZZA_DATA_ROOT>`
  (`~/.pizza-bot-oss` by default). Model and tool requests go to the providers
  and endpoints you configure.
- **Local folders require an explicit grant.** Each folder added under
  **Settings > Files** is read-only unless you allow writes. Remote grants name
  paths on the backend host.
- **MCP servers and plugins are trusted.** Their commands and materializers can
  execute with your user account's permissions. Install only sources you trust.

See [SECURITY.md](SECURITY.md) for the complete security model and vulnerability
reporting process.

## Contributors

Pizza Bot was designed, built, and brought into the open by its Executive Chefs,
Sous Chefs, and Chefs Emeritus:

### Executive Chefs

<a href="https://github.com/JoeDo" title="Joseph Dolivo (@JoeDo)"><img src="https://github.com/JoeDo.png?size=64" width="64" height="64" alt="Joseph Dolivo (@JoeDo)" /></a>
<a href="https://github.com/igorfil" title="Igor Fil (@igorfil)"><img src="https://github.com/igorfil.png?size=64" width="64" height="64" alt="Igor Fil (@igorfil)" /></a>

### Sous Chefs

<a href="https://github.com/jwert-aws" title="Jacob Wert (@jwert-aws)"><img src="https://github.com/jwert-aws.png?size=64" width="64" height="64" alt="Jacob Wert (@jwert-aws)" /></a>
<a href="https://github.com/spideron" title="Itzik Paz (@spideron)"><img src="https://github.com/spideron.png?size=64" width="64" height="64" alt="Itzik Paz (@spideron)" /></a>

### Chefs Emeritus

<a href="https://github.com/flavioschuindt" title="Flávio Schuindt (@flavioschuindt)"><img src="https://github.com/flavioschuindt.png?size=64" width="64" height="64" alt="Flávio Schuindt (@flavioschuindt)" /></a>
<a href="https://github.com/michaelkarachewski" title="Michael Karachewski (@michaelkarachewski)"><img src="https://github.com/michaelkarachewski.png?size=64" width="64" height="64" alt="Michael Karachewski (@michaelkarachewski)" /></a>

Pizza Bot was also shaped by more than 2,000 users across Amazon who tested
earlier versions and shared feedback from real-world use. Their bug reports,
ideas, and candid input helped make Pizza Bot ready for a broader community.
Thank you to everyone who contributed.

## License

[Apache-2.0](LICENSE). See [NOTICE](NOTICE) for attribution notices.
