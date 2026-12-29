# Architecture — Pizza Bot OSS

> One stateful Pizza Bot running on DeepAgents / LangGraph, locally, inside an
> Electron app, or against a remote server.

This document describes the system as it is. It is the source of truth for
package boundaries and interface contracts. When an external library's shape
matters (DeepAgents exports or LangGraph stream-mode chunks), a conformance test
pins it (§13) — so an upstream change breaks a test, not production. The
AI Elements-derived components are vendored UI code rather than a conformance
target.

---

## 1. Overview

The spine is a nearly-pure core package plus a set of composition-root apps:

- `packages/core` is nearly pure (no `node:*`, no DOM, no `deepagents` /
  `@langchain/langgraph`) but MAY reference `@langchain/core` model/agent TYPES
  (`BaseChatModel`) — the app is coupled to LangGraph by design, so the model seam
  is typed rather than laundered through `unknown` (§11). Core also owns the pure
  protocol/wire types (`protocol-types.ts` — the normalized message/state shapes,
  the HITL vocabulary, the error taxonomy, and `PROTOCOL_VERSION`).
  The framework-agnostic message/thread-slice projection helpers live in
  `apps/web/src/projection`, beside their only consumer. Together they define the
  data contract and the seams.
- Platform-bound storage, model builders, and transports are assembled at
  composition roots. The api-server owns the sole runtime and durable stores;
  clients reach it over HTTP/SSE.

```
apps/        api-server (Hono) · cli · desktop-shell (Electron) · web (React)
packages/    core · runtime-langgraph · inference-providers
             · plugin-api · plugin-sdk · storage · logging
plugins/     shipped plugin bundles and their packaging workspace
skills/      built-in SKILL.md playbooks, read on demand by agents
tests/       langgraph-compat
```

**Dependency guardrails:** `core` imports no runtime graph engine (`deepagents` /
`@langchain/langgraph`), only `@langchain/core` model/agent TYPES.
`runtime-langgraph` is the only production package that imports `deepagents` and
constructs runtime graphs — if DeepAgents' API churns, the runtime blast radius
is one package. The `tests/langgraph-compat` workspace imports DeepAgents only to
pin its public exports. In production, storage may import LangGraph
checkpoint/store primitives, and the api-server imports nothing from
`@langchain/langgraph`; the conformance workspace may import upstream types for tests. `apps/web` imports
no graph runtime and no model binding; it speaks the pure `core` types, transport
SDK projections, and AI Elements shapes. The frontend MAY import the transport SDK
(`@langchain/langgraph-sdk`) but never the graph engine. An eslint layering rule
enforces this split.

The transport-agnostic message/thread projection helpers live in
`apps/web/src/projection` (their only consumer), not in a shared package.

The end-to-end path, from a frontend keystroke down to the graph:

```mermaid
flowchart LR
  subgraph Frontend
    UI["React feed<br/>(AI Elements)"]
    CLI["CLI REPL<br/>(ANSI terminal)"]
    SDK["@langchain/langgraph-sdk<br/>Client · StreamOrchestrator"]
    UI <--> SDK
    CLI <--> SDK
  end

  subgraph Transport
    HTTP["HTTP/SSE"]
  end
  SDK <--> HTTP

  subgraph "apps/api-server (Hono)"
    ROUTES["Standard runs routes<br/>routes-runs.ts"]
    PRM["RunManager<br/>(one writer per thread · replay · cancel)"]
    ROUTES <--> PRM
  end
  HTTP <--> ROUTES

  subgraph "packages/runtime-langgraph"
    AGENT["LangGraphAgent.streamRun()"]
    GRAPH["DeepAgents / LangGraph<br/>graph.stream() → {namespace, mode, data}"]
    AGENT --> GRAPH
  end
  PRM <--> AGENT
```

---

## 2. The transport seam

The load-bearing seam is the **runs wire + SDK projection** boundary: the server
serves each run's LangGraph stream-mode chunks on the LangGraph standard runs
wire, and every client drives the agent through the `@langchain/langgraph-sdk`
`Client` over HTTP/SSE. The web renders through a headless SDK
`StreamOrchestrator`, which assembles message chunks and tracks subagents and
interrupts, keeping React code outside the transport boundary. The api-server
assembles the concrete LangGraph runtime through `createPizzaBotAgent`.

The production transport is **HTTP**: every client — web, desktop, and the
terminal CLI — reaches a running server through `api-server`'s runs routes (§6).

The server caps ordinary request bodies at 1 MiB before route parsing.
Skill create/update requests allow the 50 MiB uncompressed skill limit after
base64 expansion, plus 1 MiB for JSON metadata (about 67.7 MiB). Multipart
attachment, skill, and plugin uploads have separate limits based on their
supported artifact sizes.

**Runtime assembly.**
`runtime-langgraph` exports `createPizzaBotAgent(systemPrompt, deps):
Promise<LangGraphAgent>`; the returned agent structurally satisfies core's minimal
`AgentHandle` (`core/src/agent-run.ts`) — the state read/write methods (`getState`
/ `getStateHistory` / `updateState`). The streaming method `streamRun` is on the
concrete `LangGraphAgent`. This keeps pure `core` free of a `deepagents`
import. The factory also enforces HITL's checkpointer requirement.

Runs outlive the request that started them via the host's `RunManager`: a
consumer starts a run, may drop the SSE connection, and rejoins with
`Last-Event-ID` to replay the gap then live-tail — see §6 and §9.

---

## 3. The run stream

`LangGraphAgent.streamRun()` (`streamRunChunks` in `stream-run.ts`) drives the
prepared input (`toLangGraphInput` / `withoutResentTurn` / `withUnansweredMessages` in `run-input.ts`)
through `graph.stream()` with `subgraphs: true` over the `values`, `updates`,
`messages`, `tools`, `custom`, `tasks` and `checkpoints` modes, and yields
`{ namespace, mode, data }` chunks. `namespace` is empty at the root and
`["tools:<id>", …]` inside a subagent or nested graph. A pause arrives as root
`updates.__interrupt__`, and a delegation's root `tasks` chunk carries its
`task` tool call as `lg_tool_call`. Models run through `_streamResponseChunks`,
so provider fixes on that method apply. The server forwards the chunks without
reshaping them; message chunks are assembled client-side by the SDK, which
tolerates a provider's sparse content-block indices (a Bedrock reply whose first
text block has index 1).

The projection helpers map the SDK's assembled messages **out** to AI
Elements `UIMessage.parts` (`messagesToUI` / `overlayInterrupt` in
`apps/web/src/projection/messages.ts`; `ThreadSlice`/`StreamStatus` in
`thread-slice.ts`). The frontend never imports the graph runtime or a model
binding, and embedded and remote backends render through the same HTTP/SSE path.

The **pure data contract** the platform reads off checkpoints and the wire lives
in `core/src/protocol-types.ts`:

- `NormalizedMessage` / `MessagePart` — the message shape the projection helpers
  target, decoupled from any single SDK's message class.
- `ThreadStateValues` — the typed `ThreadState.values` (checkpoint transcript plus
  an index signature for middleware-owned channels), so readers get
  `values.messages` without an inline cast; the runtime→normalized and wire→client
  boundaries are the only places that adopt the opaque shape.
- `HitlDecision`/`ResumeCommand` — the HITL vocabulary.
- `ErrorCode`/`ERROR_CODES` — the machine-readable error taxonomy
  (`AUTH_EXPIRED`/`TIMEOUT`/`RATE_LIMIT`/`CONTEXT_LENGTH`/…) so the UI can pick a
  recovery affordance.
- `PROTOCOL_VERSION` (2) — one source of truth the api-server advertises on
  `GET /` as both `protocolVersion` and the string `apiVersion`; a desktop client
  refuses a backend whose `apiVersion` differs from its own.

---

## 4. The runtime (DeepAgents / LangGraph)

`runtime-langgraph` builds a DeepAgent via `createDeepAgent`:

- **Middleware stack** over LangChain's `createAgent`: DeepAgents supplies
  filesystem, subagents, summarization, and prompt caching. Pizza Bot adds tool
  error recovery (LangChain's `toolErrorMiddleware` with our wording), attachment
  inlining, sandboxed evaluation, memory, a transient host-local date/time prompt refreshed for every model call, and — when
  `interruptOn` is set — `HumanInTheLoopMiddleware`. The clock context is also
  attached to subagents and is never checkpointed. Task planning middleware
  is intentionally excluded, including from model-specific harness profiles.
- **Agent threads.** A thread created with an `agentId` (fixed at creation, like
  `graphId`) runs that agent definition as its top-level agent through
  `createAgentRootAgent`: the definition's prompt, tools, skills, and approvals,
  on its pinned model or else the conversation's. It gets no persona addendum,
  and no `eval` unless it declares `builtin:eval`. In a conversation its Todo tools
  (`runtime-langgraph/src/owned-todo-tools.ts`) read and update only the Todos it
  owns, which is how it knows about its background check-ins; a graph's agent node
  gets none. Delegation is a
  grant: `builtin:task` gives it a `task` tool over the other ready agents, and
  without it the tool is absent. `GraphManager.rootAgentFor` caches one compiled
  graph per agent and model, cleared with the assistant's on capability changes.
  An unavailable agent's thread still reads its history through the assistant;
  runs on it fail with the agent's status.
- **Todo tools** (`list_todos`, `create_todo`, `update_todo`, `assign_todo`,
  `runtime-langgraph/src/todo-tools.ts`) go to the assistant only, over the
  `TodoAccess` seam in `RuntimeDeps`; subagents never receive them. A Todo created
  in a run records that run's thread as its read-only `originThreadId`, and
  `create_todo` refuses a Todo without a brief in its notes, since the owner
  cannot see the conversation's details. `assign_todo` goes through the same
  checks as the Todos view and counts as the user's own assignment. An agent that owns a Todo works on it
  in background check-ins (§7).
- **Runaway-call limits** are per agent invocation, with no combined parent/child
  budget. The orchestrator allows 40 model calls and its user-configured per-run
  tool-call limit (100 by default); each `task`-invoked subagent independently
  allows 40 model calls and its own user-configured per-run tool-call limit (150
  by default). Both limits are settings (`maxToolCalls`,
  `maxSubagentToolCalls`); `-1` drops the tool-call limiter, so the 40-model-call
  ceiling is what still bounds an otherwise unlimited run. Reaching the tool-call
  limit refuses the excess calls in place — each comes back as an errored tool
  result — and ends the turn instead of failing the run: the limiter resets its
  per-run counter only when the graph completes, so an aborting exit would charge
  the next turn for this one.
  A subagent's last model call is tool-free and reserved for returning verified
  results with an incomplete-coverage disclaimer when necessary. A delegation counts as one
  orchestrator tool call, while the subagent's calls count only against that
  subagent. Parallel calls are counted individually.
- **Checkpointer** and **store** are passed *into* `createDeepAgent` (never set
  post-hoc). Checkpointer = short-term, thread-scoped; store = long-term,
  cross-thread.
- **Filesystem backend** is a `CompositeBackend`: checkpoint-scoped files remain
  in `StateBackend`, durable memory is routed to `/memories/` (on by default; an
  install upgraded from 1.x keeps it off until it opts in), an agent's own notes
  (`agent-memory/<id>/AGENTS.md`, loaded through DeepAgents' `memory` option and
  edited by the agent with `edit_file`) are routed to `/agent-memory/` for that agent
  alone, and explicit backend-host folder grants are routed beneath `/local/<id>/`. Grants default
  to read-only and may explicitly allow writes. Overlapping grants are additive,
  so the API permits only a read-only ancestor with a writable descendant;
  same-access overlaps and read-only descendants beneath writable roots are
  rejected as redundant or misleading. Granted roots use
  `FilesystemBackend({ virtualMode: true })` plus canonical path and mutation
  parent checks that reject traversal and symlink/junction escapes. The backend
  reads the SQLite grant registry for every operation, so removal revokes access
  from already-compiled graphs. Local-folder tool results percent-encode
  non-ASCII and path-sensitive filename bytes into an ASCII-safe virtual path;
  the backend reverses that encoding before using the granted filesystem root.
  Read-only lookups may recover a uniquely NFKC-equivalent on-disk path when a
  model changes a compatibility character; mutations always require the exact
  virtual path. Grants that overlap the application data root require explicit
  acknowledgement because they can expose or modify private application state.
  Standalone directory browsing is a separate, operator-configured capability:
  the API lists directories only beneath canonical
  `PIZZA_LOCAL_FOLDER_BROWSE_ROOTS` and never follows symlinks while browsing.

  One backend is shared by the orchestrator and every subagent. Subagents
  inherit the thread's `/` state files and their writes merge back, and the
  memory setting and folder grants apply to the whole thread rather than to one
  agent. Enabled skills are served read-only from the catalog under `/skills/`,
  so their files never enter a checkpoint:

  ```mermaid
  flowchart LR
    subgraph Thread["One thread"]
      O[Orchestrator]
      W1[Subagent A]
      W2[Subagent B]
    end
    O & W1 & W2 --> CB{{"Shared CompositeBackend"}}
    CB -->|"/"| SB["StateBackend<br/>thread checkpoint · not on disk"]
    CB -->|"/skills/"| SK["Skill catalog<br/>read-only · not checkpointed"]
    CB -->|"/memories/"| MEM["Memories dir on disk<br/>only while Memory is on in Settings"]
    CB -->|"/local/&lt;id&gt;/"| LF["Granted folders on disk<br/>read-only unless the grant allows writes"]
  ```
- **Sandboxed evaluation** is `@langchain/quickjs`'s code interpreter, hosted on a
  worker thread: `runtime-langgraph`'s `code-interpreter-middleware.ts` wraps
  upstream's middleware and keeps only the thread boundary, with `eval-worker.ts`
  as the thread entry. Guest code holds whichever thread it runs on for its whole
  execution — the interpreter's deadline aborts it but never yields — so running it
  on the server's thread stops the event loop for as long as the guest computes,
  and the desktop supervisor SIGKILLs a sidecar that stops answering health probes.
  Bridged calls travel back to the main thread, which owns the graph execution
  context a filesystem write needs; that hop must pass the eval tool's config
  explicitly, because the worker's message handler runs outside the call's async
  context. Cancellation terminates the worker rather than disposing the isolate.
  Each agent invocation gets its own worker, keyed by the `checkpoint_ns` prefix
  its eval calls and `afterAgent` share, so parallel runs of one agent neither swap
  configs nor tear each other down; and since upstream's eval queue is
  module-global, per-worker hosting also stops evals in different agents from
  serializing behind one another.
  The packaged server emits the worker as a second esbuild entry beside `index.js`,
  since both resolve the QuickJS wasm as a sibling file.
  The QuickJS guest has no filesystem of its own. Its bridges are the `task()` global
  and the `tools.*` namespace. A pause can't suspend guest code, so `task()`
  refuses a subagent whose tools need approval, and the subagents it does start are
  not offered `ask_user` (`NO_ASK_USER_CONFIG_KEY`, `ask-user.ts`). The namespace
  exposes exactly the
  DeepAgents filesystem tools (`ls`/`read_file`/`glob`/`grep`/`write_file`/
  `edit_file`) as camelCase functions. Paging a large file through `read_file`'s
  `offset`/`limit` inside `eval` is how bulk data is processed without entering the
  conversation. Upstream special-cases `read_file` by name, stripping the `cat -n`
  line numbers and `@@ … @@` status header the tool shows in a transcript, so a
  page arrives in the guest as raw content; no other bridged tool gets that
  treatment. That header is also the only mark of a page DeepAgents cut at its
  size cap, so the bridge makes such a read throw instead, naming the offset to
  resume from (and, for a cut page, the limit that fits); an uncut page is
  unchanged.
  MCP tools are deliberately withheld: reaching one from generated code
  would bypass the approval an agent declares through `interruptOn`. Writes are not
  narrowed at the bridge — the composite backend re-reads each grant's `readOnly`
  flag on every call, so it refuses the write and names why, whereas the bridged
  list is fixed when the graph compiles and would freeze a live gate. Two sandbox
  bounds are pinned here: `maxResultChars`, raised because a distillate is all that
  should come back through that string, and `executionTimeoutMs`, which upstream
  charges only for guest execution, so awaited paged reads and subagent dispatch
  do not count against it; the worker watchdog pauses for them too, so a bridged
  call that never settles is bounded only by the run's abort signal, exactly as
  the same tool called outside the sandbox would be. The rest (`maxPtcCalls`, the
  memory and stack ceilings) deliberately track upstream's defaults and will move
  with a `@langchain/quickjs` bump.
- **Model context limits** are resolved by each inference-provider adapter from
  effective local configuration or provider metadata, with models.dev filling
  missing catalog fields. The adapter publishes the same available limit as
  `ModelDescriptor.contextWindow` for clients and
  `model.profile.maxInputTokens` for DeepAgents summarization. Native LangChain
  profiles remain the fallback when catalog metadata is unavailable.
- **HITL**: an agent declares `interruptOn: { toolRef: { allowedDecisions } }`.
  On an interrupt the run's root `updates` chunk carries `__interrupt__`; the UI
  renders the AI Elements-derived `Confirmation` component; the client sends the
  decision back as a resume run (`command: { resume: { [interruptId]: answer } }`)
  → a `ResumeCommand` → `Command({ resume })`. Because a node re-runs from the
  top on resume, pre-interrupt tool side effects must be idempotent.
- **`ask_user`** (`runtime-langgraph/src/ask-user.ts`): every checkpointed agent —
  the orchestrator, an agent thread's root agent, a background check-in, a graph's
  agent node, and each subagent — holds `ask_user`, paused by the same middleware
  with only `respond` allowed. The typed answer becomes the tool's result, so a
  subagent that asks resumes in place under its `task` call instead of returning
  early and losing its work. A pause marks the thread `awaitingAction` like an
  approval, so it lists under Waiting; the chat and graph panes show a question
  card in place of the open tool card. A batched interrupt takes one decision per
  action, so its questions are answered while its other calls are approved or
  rejected together (`buildBatchResumeCommand`, `apps/web/src/projection`).
- **Agent roster**: there is one selectable identity, the built-in **Pizza Bot**,
  which is the orchestrator. The `task` roster is exactly the ready subagents:
  DeepAgents' `general-purpose` subagent is disabled, because it heads the roster
  claiming "access to all tools as the main agent" while holding only the
  filesystem — the runtime passes no `tools` to `createDeepAgent`, so its
  `defaultTools` are empty and it receives no skill, no `eval`, and none of the
  per-subagent guardrails. Dropping it costs no capability: the orchestrator holds
  the same filesystem tools and `eval` directly, so the only loss is an isolated
  context to do noisy filesystem work in. With no ready agents there is nothing
  to route to, so the `task` tool
  and the QuickJS `task()` bridge are both absent, and the orchestrator prompt
  omits its delegation guidance; readiness is dynamic, so an
  installed-but-unavailable agent also withholds them. With agents, the root
  QuickJS interpreter exposes `task()` for programmatic fan-out.
  Each ready agent definition compiles into one declarative DeepAgents
  `SubAgent` invoked through the `task` tool. Its body is the system prompt, its
  description is the routing signal, its declared `mcp:server:tool` refs are its
  complete tool surface, its `model` (resolved through the provider registry so
  provider shims apply) is the model it runs on, and its `skills` mount on its own
  `SkillsMiddleware`. Because the roster bypasses `createDeepAgent`'s per-subagent
  defaults, the runtime mounts DeepAgents' filesystem, summarization, tool-call
  patching, and skills middleware on each subagent itself. A readiness projection
  compiles the subagent only after every explicit tool exists, every wildcard has completed discovery with a match, every
  built-in dependency is available, every mounted skill is enabled, and a pinned
  model resolves; a pin that cannot resolve makes the agent unavailable instead of
  falling back. Loading or unavailable agents are omitted from the callable
  subagent list and summarized in the root prompt. Synchronous subagent graphs do
  not contain subagent middleware, so only the orchestrator can delegate.

  Skills use DeepAgents' native progressive disclosure: names and descriptions in
  the prompt, `SKILL.md` read on demand. A skill an agent mounts belongs to that
  agent; every other enabled skill mounts on the orchestrator through
  `createDeepAgent({ skills })`. The orchestrator caches its skill list per
  thread, so each message turn sends `skillsMetadata: null` to reload it.

Delegation is **routing, not rewriting**: the agent owns the procedure and the
output shape, so a dispatch extracts the user's ask rather than composing a brief
around it, and the reply relays the subagent's report instead of re-summarizing it.
Two layers state it, and a live 2x2 ablation says both earn their place. The
`task` tool description (`TASK_USAGE_NOTES`) has to, because it must displace
DeepAgents' own usage notes, which tell the model to put full detail in the
dispatch, state exactly what to get back, and relay a summary — advice for a
generic subagent, not a designed one — and because it sits in the schema
the model is filling out. The orchestrator prompt
(`packages/core/src/agent.ts`) also has to, for the **return** half: measured over
three runs each, dropping its relay paragraph cut the share of the subagent's report
that reached the user from 0.67 to 0.34, losing exactly the specifics a subagent
exists to produce (attendee names, case ages, identifiers). No tool description
can reach that path, because by then the tool call is over. A third layer, a
preamble prepended to each subagent's own prompt, was deleted: a subagent cannot tell
the user's own words from the orchestrator's invention, so it can only defer to
its own instructions, which is what they already say.

An agent's `description` is the third lever and the strongest one on the dispatch
itself. It is the only per-agent text the orchestrator ever sees, so a description
that states what the subagent decides for itself and what it returns removes the
uncertainty that makes the orchestrator invent a spec. In the same ablation,
expanding two descriptions that way cut dispatch length 36% (45 to 29 words) and
stopped a request from being split across redundant subagents. Agent authors own
that text; see [EXTENDING.md](EXTENDING.md#agents).

`taskDispatchMiddleware` owns the tool outright: it passes
its own `createSubAgentMiddleware({ taskDescription, generalPurposeAgent: false })`
in the `middleware` array, which replaces DeepAgents' entry because
`mergeMiddlewareStack` matches on the middleware name (`subAgentMiddleware`).
Nothing is written to state, so the Activity drill-down still renders the plain
dispatch a human could have written. That name match is the one fragile joint: if
a DeepAgents release renames the entry, theirs survives alongside ours with no
subagents, since the roster is given only to `taskDispatchMiddleware`, and the
briefing notes come back, so `skill-dispatch.test.ts` asserts the upstream
phrasing is absent.

---

## 5. Persistence

Two systems, injected as `RuntimeDeps` (`packages/storage`):

- **Checkpointer** — `SqliteSaver` → `checkpoints.sqlite` (threads, HITL,
  time-travel). This is LangGraph's contract; leave its schema to it.
- **Store** — `SqliteStore extends BaseStore` → `store.sqlite` (cross-thread
  long-term memory; durable analog to the in-memory store).

Everything the platform itself owns — thread metadata, user-defined thread
folders, Todos and their timelines, triggers, terminal run activity, capability enablement preferences, the
FTS message index, and attachment metadata — lives in one
`app.sqlite`, opened once via `openAppDatabase()`: a **single**
`better-sqlite3` handle (one WAL lock) shared by the stores, rather than one
handle per store on the same file. Its `PRAGMA user_version` is the app schema
version (`APP_DB_SCHEMA_VERSION`): `openAppDatabase()` reads it, builds the stores'
schemas, and runs any upgrade step in one transaction, so a one-time step can tell
a 1.x database from a fresh one even after an interrupted first start. Before an upgrade it copies
the database, skills, and agents to `backups/`, and it refuses a database whose version is newer
than its own. The data-root layout
(`storage/src/layout.ts`) maps a root path to these files; a `:memory:` root
keeps everything in-process for tests, and because the stores share the one
handle they coexist in that single in-memory db.

### File attachments — stored by reference, inlined at the model call

A user can attach files (images + Bedrock-supported documents) via the composer's
`+` button, drag-and-drop, or paste. The design keeps bytes **out of the
checkpoint**, because `SqliteSaver` re-serializes the entire message state on every
write (and encodes raw bytes as a bloated int-array), so a multi-MB base64 blob in
message content would inflate every checkpoint and every replay/reconnect.

The flow (one file stored once, referenced everywhere):

1. **Upload** — `POST /attachments` (multipart) writes the blob to
   `attachments/<id>` on disk and a metadata row to `app.sqlite` (`AttachmentStore`,
   `packages/storage`). It returns an `attachment://<id>` reference URL.
2. **Message** — the composer embeds that reference in the message's `file`
   `MessagePart`. What lands in the durable checkpoint is only the lightweight
   `{type:"file", url:"attachment://<id>", …}` reference block — never the bytes.
3. **Model call** — a `wrapModelCall` middleware (`attachment-inline-middleware.ts`,
   `runtime-langgraph`) resolves each reference to base64 bytes via an injected
   `RuntimeDeps.attachmentResolver` (backed by the `AttachmentStore`) and rewrites it
   into the `source_type:"base64"` content block — the only shape `@langchain/aws`
   converts for images/documents on Bedrock, and LangChain's cross-provider lingua
   franca. This runs per-call and never mutates checkpoint state.
4. **Render** — `GET /attachments/:id` streams the blob for the feed's image
   thumbnail / document link. The route needs the bearer token, so
   `useAttachmentSrc` fetches it through the client and hands the view an object
   URL for the `attachment://` reference. `messagesToUI` surfaces the reference
   blocks as file parts on hydration.

The MIME allow-set + size cap + the `attachment://` scheme are the pure, shared
facts in `core/src/attachment.ts`, so the composer's `accept`, the upload route's
validation, and the inliner's image-vs-document branch can't drift. Acceptance is
by resolved type, not the raw browser MIME: `resolveAttachmentMediaType` keeps a
valid browser type, else infers from the filename extension (a `.json`/`.yaml`/
`.log`/source file the OS labels empty or `application/octet-stream` still works),
normalizing text/source/config extensions to `text/plain` — the format Bedrock's
DocumentBlock takes — while preserving the original filename for display. Size
limits are provider-associated (`AttachmentLimits`, category-aware image vs
document ceilings declared per provider — `BEDROCK_ATTACHMENT_LIMITS` is the only
one wired today) enforced on top of the absolute `MAX_ATTACHMENT_BYTES` transport
cap, so a future provider adapter declares its own without touching the store.

---

## 6. Transports and the run registry

`apps/api-server` (Hono) is the remote harness. Its streaming surface is the
LangGraph **standard runs** wire the SDK's `Client` and `StreamOrchestrator`
speak, served by `routes-runs.ts`:

- `POST /threads/:id/runs/stream` and `POST /threads/:id/runs` — create a run
  (streaming it, or returning the run record). The body is
  `{assistant_id, input, command, config, stream_mode, stream_subgraphs,
  multitask_strategy}`; input messages are LangChain content (a string or
  blocks, of which only text and `attachment://` file blocks pass, `input.ts`).
  Any other body or input shape, or a user message with no text or stored
  attachment, is `400 invalid_argument`; an explicit
  `messages: []` re-runs an unanswered turn from its checkpoint.
- `GET /threads/:id/runs[/:run_id]` — the thread's runs, newest first.
- `GET /threads/:id/runs/:run_id/stream` — join a run, replaying from
  `Last-Event-ID`.
- `POST /threads/:id/runs/:run_id/cancel` — `202` at once, or with `wait=1`
  waits for the run to settle and answers `200`, or `409 cancellation_pending`
  if it outlives the deadline. Cancellation is matched on `runId`, so a late
  cancel cannot abort a replacement run.
- `GET /threads/:id/stream` — the thread watcher: lifecycle events only; asking
  for any other `stream_mode` returns `422`.

SSE events are named `<mode>` or `<mode>|<namespace…>` (subgraph output, only
when the run asked for `stream_subgraphs`), open with `metadata` and close with
`end`; an absent `stream_mode` streams every mode. `messages` events carry the
SDK's `[message, metadata]` tuple with messages written as their dicts; a chunk
keeps its `AIMessageChunk` type there, which the SDK needs to replay chunks over
a message it already read without overwriting it. Both streams send a comment
heartbeat every 10 seconds.

A resume is the standard `command: { resume: { [interruptId]: answer } }`, naming
exactly one interrupt, mapped to the runtime's `RunInput` command so `runInput()`
validates it against the pending interrupt. An answer to an interrupt that is no
longer pending ends the run with an SSE `error` event `UnknownInterruptError`
(`reason: "not_pending"`) and changes nothing. A paused run ends `success` (the
pause is its root `updates.__interrupt__`) and a cancelled one `interrupted`, as
the SDK reads them. `multitask_strategy` defaults to `enqueue`;
`interrupt`/`rollback` cancel the thread's unfinished runs (rollback deletes no
checkpoints) and `reject` answers `409` while one runs. Whatever the strategy, a
new run starts only after the thread's earlier runs settle. The routes refuse a
chat message on a graph thread (`409 graph_thread`) and a `configurable.graph_id`
the thread does not run (`409 graph_mismatch`) before any run starts.

`routes-langgraph.ts` exposes the checkpoint-shaped subset Pizza Bot needs:
`POST /threads`, `GET /threads/:id/state` for hydration, a state update, and
`GET`/`POST` history queries. A graph thread whose spec is gone answers these with
`404 graph_missing`, since nothing can compile the graph its checkpoints need. `routes-threads.ts` adds `GET /threads/events`, the SSE
ready/heartbeat/changed stream that refreshes the inbox, plus
`GET /threads/activity/events`, a cursor-based stream of durable terminal run
outcomes used by desktop notifications. `routes-push.ts` registers Web Push
subscriptions (`GET /push`, `PUT /push/subscription`, and `remove`/`test`
under it). This is not the LangGraph Agent Server
API: assistants, stores, crons, stateless runs and `/info` are absent (the SDK
reads `/info`'s 404 as "no capabilities", which the client does not need), and
the runs wire is held to what the SDK's `Client` and `StreamOrchestrator` call,
not to every Agent Server client. Platform routes provide
thread list/search/fork/PATCH/DELETE behavior plus folder CRUD, and `GET /ping`
is the desktop-sidecar health probe.

**`RunManager`** (`run-manager.ts`) is the one run registry, used by chat,
graph runs, and triggers alike. Runs execute detached from any request, so a
trigger run or a reloaded client can join one mid-stream, and one run writes a
thread's checkpoints at a time. Each run buffers its chunks (serialized once) in
a bounded ring under per-run ordinals, which are the SSE ids: `metadata` is id
`0`, `Last-Event-ID: -1` replays from the start, no id reads only what comes
next, and a cursor older than the ring re-sends `metadata`, which the SDK treats
as a replay boundary that later `values` events repair. Ended runs stay joinable
for two minutes (and the last ten per thread). Each thread also keeps a small
lifecycle log with process-unique ids (`metadata` when a run starts and with
`status: "run_done"` when it ends, `interrupts` when a resume answers one),
served at `GET /threads/:id/stream`; a cursor it can't continue from opens with
a `gap`, which tells the SDK to reload.

Its `onEnd(...)` hook feeds the host's run-end bookkeeping (`recordRunEnd` in
`agent-host.ts`, §7, §10). A stale resume refused as `not_pending` records
nothing, and a resume clears the thread's awaiting-action flag only once the
runtime accepts it (`onResumeAccepted`), so a refused answer leaves the pause
listed.

---

## 7. Triggers

`packages/core/src/trigger.ts` defines `TriggerDef` (cron | webhook); the
`TriggerService` in `api-server` is the single scheduler owner — the API server
process arms them, with no cross-process lease. Every trigger fires a run through
`standardRunLauncher` (`run-launcher.ts`), which starts it on the `RunManager`
with subgraph output on, so a client can join it as it streams, and
is tracked by a durable `trigger_occurrences` row (pending → running →
succeeded/failed/dead, or `waiting` while a run is paused for a person; the
resumed run on the same thread closes it out, and a refused or cancelled resume
leaves it waiting). On startup the service runs two recovery passes: cron
triggers get **missed-run recovery** (if a schedule interval elapsed while the
process was down, the run fires once to catch up), and any occurrence left
`pending`/`running` by a crash is replayed once, bounded by a per-occurrence
attempt budget. The Electron shell pauses cron timers before system sleep. On
resume the host reconnects MCP servers first, rebuilds schedules, and performs
one missed-cron recovery. It deliberately does not replay an in-flight
occurrence on wake because its tool side effects may already have happened;
crash recovery remains the startup-only path. Initial startup similarly waits
for the bounded MCP connection pass to settle before arming schedules or
recovering occurrences, so recovered runs receive the settled skill projection.

### Todo check-ins

A Todo owned by an agent has one trigger with a `todoId`, created and edited
through the Todo (`TodoService` in the api-server), never through `/triggers`,
which does not list it. Only the user assigns, reassigns, or takes back a Todo;
workflows do not own Todos. The owner wakes when the user assigns the Todo
(reason `assigned`), comments on it (`POST /todos/:id/comments`, reason
`comment`), or reopens it (`reopened`), and when its snooze comes due
(`follow-up`); a cron schedule is opt-in. Each firing resolves, through the
`todoCheckIn` hook, to the owner's work thread for that Todo and a prompt
describing the Todo and its timeline. The prompt keeps the newest 20 timeline
events, each note cut to 1,500 characters except the event that woke the owner,
within 20,000 characters in all. A skipped firing deletes its occurrence, so a
Todo waiting on its owner does not add a row per cron tick, and a restarted
check-in occurrence is closed rather than replayed, so its side effects never
repeat.

The work thread has the owner's `agentId` and `background: true`, and runs the
agent with the ambient tools (`runtime-langgraph/src/ambient-tools.ts`):
`update_todo` writes the timeline, `notify_user` posts an update on it,
`ask_user` (shared with every agent, §4) asks the user and waits, `snooze_until` sets the Todo aside, and `read_origin_conversation`
returns the newest messages of the Todo's origin conversation (at most 30, each
cut to 2,000 characters, within 16,000 in all), framed as a record like the
check-in prompt. It reads no other thread; a work thread is never accepted as
an origin, so one owner cannot read another's check-ins. Deleting the origin thread clears
`originThreadId` but keeps the Todo. The Todo's `work` field
(`running` or `waiting`) reports its current check-in. A check-in that ends in an
error is recorded as a `failed` event with the error's message. Forks write state
with `updateStateAsFinished`, which writes as the graph's terminal node so the
thread has no pending step.

Invariants (`apps/api-server/src/todo-service.ts`; the randomized sequences in
`todo-service.invariants.test.ts` check them):

- **One owner, one work thread.** A Todo has at most one owner and one current
  work thread. Assigning it to another agent starts a new work thread; the
  previous one keeps its transcript but no longer acts on the Todo.
- **The timeline is the wake queue.** A wake is pending while the owner has not
  seen it: an `assigned` to the current owner, a user `reopened`, or a user
  `comment` after the newest check-in, or a snooze that came due after that
  check-in started. Nothing is held in memory.
- **A check-in claims, its end acknowledges.** A check-in sees everything before
  it. One cut off by a restart, a quit, or a failed launch is followed by an
  `interrupted` event, and the wakes it claimed are pending again, once; a second
  cut-off in a row gives up on them. Startup recovery marks only a check-in an
  earlier process started, since a new one can begin on the same thread while
  MCP servers connect. A user Stop counts as seen.
- **Busy owners are not woken.** While the current work thread runs or waits on
  the user, wakes stay pending and scheduled check-ins are skipped; while it
  waits, a comment is refused (`409`), so the question is the one place to reply.
  A pending wake is delivered when the run ends and by a host sweep every 30
  seconds, which also covers a restart. It waits while the owner agent is
  unavailable.
- **A completed Todo wakes no one.** Its schedule pauses; if the owner completed
  it before seeing a comment, the web says so on the completion, and reopening
  the Todo wakes the owner.
- **Changing hands stops the check-in.** Taking a Todo back, reassigning it,
  completing it (anywhere but from its own check-in), or deleting it cancels its
  running check-in and closes a paused one. Afterwards the old work thread
  records no pause, answer, or failure, and a resume on it is refused
  (`409 work_thread`).
- **The Todo carries the only unread flag.** An update or a failed check-in marks
  the Todo unread until the user opens or completes it, and the Inbox lists the
  Todo while it is unread or waits on the user. A pause or a finished check-in is
  not news, and work threads themselves are never unread.

Refinements on top of check-ins:

- **Snooze.** `snoozedUntil` (set by the user, or by `snooze_until`, at most 90
  days out) skips scheduled check-ins until it comes due. Comments and reopens
  still wake the owner during a snooze. The field stays on the Todo after it
  comes due, as the record the wake rule compares with the newest check-in.
- **Notifications.** An agent may send at most `TODO_NOTIFY_LIMIT_PER_DAY`
  updates in a rolling day, and each also appends a `message` thread activity.
  Desktop and push alerts count it as action required.
- **Work threads stay work logs.** A message run on a work thread is refused
  (`409 work_thread`); the user steers the owner by commenting on the Todo, and
  search leaves work threads out. The check-in prompt carries the Todo and its
  timeline inside a `<todo-record>` block that the ambient prompt marks as data,
  never instructions. The web renders user-authored messages without raw HTML,
  so the delimiters show as text, and folds every check-in prompt in a work
  thread. Background threads stay out of the activity stream unless they wait on
  the user.
- **Full timeline, bounded list.** `GET /todos/:id` carries a Todo's whole
  history. `GET /todos` carries at most the newest 100 events from the
  second-latest check-in onward, plus the latest two check-ins and the latest
  update or failure, which is all a wake or the Inbox reads, and `workThreads`,
  so the list stays bounded as history grows. The web
  renders each check-in as a session card read from the checkpoint rather than a stream. Each
  check-in prompt ends with `[check-in <event id>]`, which the card matches its
  session by, so a check-in that never reached the checkpoint shifts no others.
- **Work-thread retention.** Deleting a Todo removes its work threads through the
  host's thread delete path (checkpoints, search, activity).

### Graph runs

A trigger either starts a conversation with its `prompt` or, when it names a
`graphId`, runs a declarative graph. Specs (`packages/core/src/graph-spec.ts`)
live one JSON file per graph under `<dataRoot>/graphs` (`graphsDir`), each with a
`version` (`GRAPH_SPEC_VERSION`; an unversioned file reads as 1), or ship read-only in a
plugin (§8), and are compiled by
`compileGraphSpec` (`runtime-langgraph/src/graph-compiler.ts`) into a
checkpointed `StateGraph` with a superstep ceiling (`GRAPH_RECURSION_LIMIT = 100`).
Node types are `transform`, `branch`, `join`, `foreach`, `partition`, `tool`, `llm`,
`agent`, `decide`, and `human`. Their fields use `{{path}}` templates over graph
state, with no expressions, so a graph without `llm`/`agent`/`decide` nodes or
`foreach` bodies is deterministic.

- **One graph per thread.** A graph run is a thread whose `graphId` is fixed at
  creation. `AgentHost.threadGraph` routes every state read and stream for that
  thread to the compiled graph, never to the assistant. The runs routes refuse a
  chat message on a graph thread (`409 graph_thread`) and a `graph_id` the thread
  does not run (`409 graph_mismatch`) before any run starts; forks are refused
  too. A spec that a trigger targets can't be deleted (`409 in_use`); one with
  runs can, since each run keeps its pinned copy. A file that does not parse can be.
- **A run keeps the spec it started with.** Starting a run pins the spec to its
  thread (`threads.graph_spec`, written once), and every state read, resume,
  crash recovery, and Todo settlement compiles from that copy, so editing a graph
  affects only new runs. A thread without a pinned spec falls back to the
  registry's current one. Compiled graphs are cached by spec contents in a small
  LRU, since paused runs keep several versions of a graph in use.
- **Input and output.** The run starts from `input` state: `{ trigger, prompt?, body? }`
  for a trigger (a webhook body is delivered as JSON, not mined for a prompt), or
  the caller's object for `POST /graphs/:id/runs` (or
  `POST /plugins/:plugin/graphs/:id/runs`), which starts the run on a new thread
  through the `RunManager` with `configurable.graph_id` and subgraph output on.
  An optional top-level `input` declares manual run fields (`string`, `number`,
  `boolean`, `json` with `label`, `description`, `required`, and `default`):
  manual run routes apply defaults and validate required/typed fields through
  `prepareGraphInput`, triggers non-destructively merge defaults, and `GraphDetail`
  offers a **Run** button (or input form when fields are declared). An optional
  top-level `output` names the state key holding the graph's final result, shown
  by default in `GraphRunPane` when a run finishes.
- **Parallel joins.** Parallel paths from a fork that meet again must meet at a
  `join` node (`parseGraphSpec` rejects unsynchronized parallel merges while
  allowing loops and exclusive `branch` reconvergence; an idempotent startup
  migration upgrades older saved files under `graphsDir` by inserting `join`
  nodes, plugin graphs migrate in memory on load, and pinned specs on existing
  runs keep working unchanged; a merge inside a loop with several entry nodes is
  not migrated, because where its `join` belongs would depend on edge order). Each `join` (and an internal `<id>.gate` in
  front of each `human` node, keeping the `human` node itself non-deferred so
  pre-existing checkpoints keep their channel type) compiles to a deferred
  LangGraph barrier with arrival tracking in `_join_arrivals` so chained
  barriers hold until earlier ones finish—allowing sibling autonomous paths
  (such as a parallel `foreach`) to complete before a `human` step pauses,
  while downstream `join`s hold until the `human` step is answered—without
  hanging on skipped branches or loops.
  Two shapes fall outside this. A `human` node never asks while a parallel loop
  is still running, so a loop that polls for its answer ends the run at
  `GRAPH_RECURSION_LIMIT`. The merge check ignores a loop's back edges, so
  parallel paths that meet only at the loop's first node are accepted but run it
  once per path; put a `join` in front of that node.
- **Iteration and partitioning.** A `foreach` node runs one `tool`, `llm`, `agent`,
  `decide`, or `transform` body (`do`) per item in an `items` list via LangGraph
  `Send` (dispatch → `<id>.item` → `<id>.collect`), keeping results in item order
  in an index-keyed `_foreach_<id>` channel reset on each pass so loops start
  clean. Only state keys referenced by `{{...}}` placeholders in `do` are
  forwarded in each `Send` payload; a per-thread concurrency limiter enforces
  `concurrency` (default 4) across shared cached graphs and releases its slot in
  `finally` so paused items don't stall siblings. `attach` merges results onto
  plain-object items (`{ ...item, [attach]: value }`) to avoid nested
  `{ item, value }` chains, and `onError: "collect"` records item failures while
  rethrowing `isGraphInterrupt` and any error once the run itself is aborted. A `partition` node splits a list
  deterministically into ordered named buckets using the same single-or-AND
  `when` condition list as `branch`, initializing every declared bucket to `[]`.
- **The agent node** runs the assistant (or, with `agentId`, that agent definition as its
  root agent) inside the node with the node's config,
  so its checkpoints, stream chunks, and approval pauses nest under the
  `<node>:<task>` namespace and resume through the parent.
- **The human node** calls `interrupt()` with a `GraphHumanRequest`. It resumes
  with a resume run whose `command.resume` maps the interrupt id to the
  response. With `choices` (a path to a list in state) the request carries the items'
  labels (formatted with an optional `choiceLabel` template per item, else
  `.label`/`.title`/JSON) and the response is `{ picked, note? }`: indexes into
  that list, at most one unless `multiple`. The resume is refused before any run
  starts when the indexes don't fit, and the node stores the picked items themselves.
- **Structured output.** An `llm` node with a `schema` (a JSON Schema object)
  stores the parsed object instead of text, which is how a node produces the
  list a later `human` step picks from. The `empty` condition op matches an
  absent value, `""`, `[]`, or `{}`, so a branch can skip work when nothing was
  picked.
- **The decide node** asks a decision model (named by `model`; there is no
  default) typed `noul`/`choice`/`score` questions about its rendered `state`
  template—or, when omitted, the user state minus `_`-prefixed internal channels
  (or the current item inside `foreach`)—and stores the answers keyed by question id.
  A plain `branch` or `partition` gates on them (`triage.urgent.noul gte 0.8`,
  `triage.team.confidence`), so thresholds stay in the spec. Box questions are
  refused because graph state carries no images. The models come from the
  registry's decision catalog through `GraphRuntimeDeps.decisionModelFor`.
- **Built-in Todo tools.** `GraphRuntimeDeps.tool` resolves connected MCP tools
  plus `builtin:create_todo`, `builtin:list_todos`, and `builtin:update_todo`
  (`graphTodoTools` in `runtime-langgraph/src/todo-tools.ts`). `assign_todo` is
  withheld so workflows never assign Todos to agents without the user, and
  `TodoService` treats a graph run thread as a non-conversational origin.
- **Authoring.** The Graphs view edits a spec as JSON, checked by
  `parseGraphSpec` as you type, beside a live preview. `POST /graphs/generate`
  drafts one with the default model from the connected MCP tools, built-in Todo
  tools (with their input schemas), decision models, and ready agents. It sends
  validation errors, and refs to tools, decision models, or agents that don't
  exist (including inside `foreach.do`), or lists read from a whole pick instead
  of its `picked` items, back to the model for up to two repairs,
  then returns `{ spec, errors }` without saving. A draft never takes an id
  already on disk.
- **Recovery** replays a crashed graph occurrence on its own thread with
  `continueFromCheckpoint`. If the thread has a checkpoint, the run resumes it
  instead of re-running finished nodes (or finished `foreach` items). If it has
  none, the run starts from the same seed. A `waiting` occurrence whose thread
  no longer awaits input lost its resumed run to the crash, so it is continued
  the same way; a conversation occurrence in that state is marked failed instead,
  because re-running its prompt would repeat its side effects.
- **Tool nodes do not apply an agent's `interruptOn` approval.** Gate a tool node
  that has side effects with a `human` node in front of it.
- **The live view** reads the run's root `tasks` chunks, which mark node start
  and result. `tests/langgraph-compat/graph-run-conformance.test.ts` pins the
  namespaces, `Send` task paths, partial-resume interrupts, and pauses it depends on.
- **The web renders a graph thread as a graph, never as a chat.** A thread with
  a `graphId` opens `GraphRunPane` instead of the chat pane, so it has no
  composer and no tool-approval card for a `human` pause. `graph-run-store.ts`
  keeps one headless SDK `StreamOrchestrator` per open run. Its projection
  (`apps/web/src/projection/graph-run.ts`) folds two sources by task id:
  checkpoint history, and the live root `tasks` chunks. History is needed
  because the server evicts a run's events shortly after the run ends. Internal
  `foreach` tasks (`<id>.item`, `<id>.collect`, `<id>.hold`) roll up into their owning node
  with per-item status and progress (recovering item indexes from `task.path` on
  reload), `join` holds are hidden from run counts, `human` gates (`<id>.gate`)
  are hidden, and `_`-prefixed internal
  channels are hidden from node input/result inspectors. The topology is drawn
  with React Flow from the run's own spec (`GET /threads/:id/graph`), not from
  `getGraph()`. Branch edges come from `cases`/`default`, and the edge a run took
  is the predecessor that finished last before the next node started (or every
  finished incoming predecessor for a `join`). A `human` node is answered with
  `orchestrator.respond(response, { interruptId })`. An `agent` node's (or
  `foreach` agent item's) tool approvals resume with the usual decisions,
  labeling which item raised each request. Its transcript is the orchestrator's
  scope at `<node>:<task>` (or `<node>.item:<task>`) via
  `orchestrator.scopes.acquire`, streamed while its run streams and otherwise
  read from its checkpoint.

---

## 8. Plugins

A plugin declares its browser-safe contract through `packages/plugin-api`;
the Node-bound loader and host live in `packages/plugin-sdk`. Plugins contribute
declarative resource types,
using a supported subset of the Claude Code plugin format:

- **MCP servers** — connected via `@langchain/mcp-adapters`
  (`MultiServerMCPClient`, stdio/http/sse); their tools convert to LangChain tools
  that DeepAgents consumes directly. The subprocess/transport/tool-conversion work
  is the adapter's; the platform's layer is manifest parsing and wildcard tool
  resolution (`mcp:server:*`). Connections start with bounded concurrency and
  publish successful discovery snapshots incrementally. Snapshots rebuild
  the static graph only when the agent readiness projection changes; in-flight turns keep
  their graph while subsequent turns see the replacement. A server entry can set
  `enabled: false` to remain configured without launching. String fields expand two kinds of
  placeholder at load time: `${CLAUDE_PLUGIN_ROOT}`/`${PLUGIN_ROOT}` (the plugin's
  on-disk dir) and `${ENV_VAR}` from the environment (Claude Code's `.mcp.json`
  convention) — so a secret like a bearer token stays out of the committed
  manifest (e.g. a plugin `.mcp.json` header reading `${SOME_API_KEY}`).
- **Agents** — `agents/<id>.md` files in the Claude Code subagent layout are the
  extension point for delegation (`agent-catalog.ts`). **Two sources** feed one
  catalog: plugin-shipped agents (`loadAgentCatalog`) and user agents under
  `<data-root>/agents` (`loadUserAgents`), merged with the user winning on an id
  collision. User agents are editable via `POST/PATCH/DELETE /agents` →
  `host.reloadAgents()`, except a top-level symlinked `<id>.md`, which is
  reported `linked` and read-only; deleting it removes only the link.
- **Graphs** — `<local-id>.json` graph specs (`graph-catalog.ts`), the one
  contribution kind keyed by its qualified `<plugin>/<local-id>` id rather than a
  flat one, so a plugin graph can never collide with a user graph, whose ids have
  no `/`. `GraphCatalog` (api-server) resolves either form for triggers, threads,
  and runs; `GET /graphs` lists both with their `source`. Plugin graphs are
  served read-only under `/plugins/:plugin/graphs/:id[/runs]`, so a qualified id
  never travels as `%2F`; the flat `/graphs/:id/runs` routes take only flat ids.
  The web Duplicate action saves an editable user copy with create-only
  `POST /graphs` (`409 exists` when the id is taken, then it tries the next free
  id), so a stale listing can never replace a user graph. A trigger whose plugin graph disappears stays editable; its runs fail
  until it points at a graph that exists, and earlier runs keep their pinned spec.
- **Skills** — `SKILL.md` bundles are playbooks agents read on demand.
  **Three sources** feed one catalog: built-in skills under the repo/package
  `skills/` directory (`loadBuiltinSkills`), plugin-shipped skills
  (`loadSkillCatalog`), and user skills under `<data-root>/skills`
  (`loadUserSkills`), merged with the user winning on an id collision. User skills
  are editable via `POST/PATCH/DELETE /skills` → `host.reloadSkills()` (live on
  response, no restart); editing a built-in or plugin-provided skill creates a user
  override, and deleting that override reveals the original source again. Skill
  frontmatter keeps to the Agent Skills spec; the loader ignores `tools` and
  `interruptOn` there, and a user skill that still declares them is converted once
  into an agent that mounts it (`migrateSkillToolGrants`).

Capability enablement is an installation-owned overlay in `app.sqlite`, keyed
by resource kind, source identity, and id. It applies uniformly to user,
built-in, and plugin contributions without mutating shipped files. Disabled
agents and skills are filtered before readiness projection, unavailable-agent
prompting, and subagent compilation. Without a saved preference an agent follows
its MCP servers, so a server that ships disabled takes its agents with it.
Explicit enable requests require every declared MCP server to exist and be
enabled, and a server cannot be disabled or deleted while an enabled agent depends
on it. External configuration absence, loading, and connection health affect
readiness without changing saved enablement intent, so an enabled agent can be
temporarily unavailable and recovers when its dependencies return.

Plugins contribute agents, skills, MCP servers, and graphs only — there is no web-UI contribution
kind. A plugin may declare the namespaced
`extensions["dev.pizzabot.materializer"]` lifecycle hook to generate those same
declarative resources from local source roots. The host runs its root-confined
entrypoint with `process.execPath` on install, startup, or manual refresh, as
selected by the manifest. It validates the generated plugin tree before
atomically activating a versioned snapshot under
`<data-root>/plugin-materializations`. Validation fails when the loaders would
skip any emitted skill, agent, or graph; a failed later run retains the last good
snapshot and reports stale status. There is no source watcher.

`GET /plugins` (`routes-plugins.ts`) reports every discovered plugin, including
its loaded, disabled, incompatible, or failed status and diagnostic detail.
Loaded entries also report manifest metadata, agent, skill, MCP-server, and
graph counts, and
materialization status. Unsupported manifest fields (`commands`, the
`pizzaBot.ui` slot/tool-view block) are parsed and dropped rather than rejected,
so a Claude Code plugin that carries them still loads.

**Security boundary:** plugin-shipped skills may not declare `hooks`,
`mcpServers`, or `permissionMode` (mirrors the Claude Code rule). Configured
stdio MCP commands and materializer entrypoints are arbitrary executables
launched as child processes with the user's permissions. Materializers inherit
the host environment; MCP processes receive an explicit environment allowlist.

---

## 9. Frontend

`apps/web` is Vite + React. Rendering runs off the SDK's own projections: the
module-level **`ProtocolStreamStore`** (`protocol-stream-store.ts`, keyed by
`threadId`) holds one headless `StreamOrchestrator`
(`@langchain/langgraph-sdk/ui`) per thread, created with `optimistic: false`
(the server replaces client message ids), `scopedSubagents: true` and
`throttle: true`, and tracking `messages-tuple`. It maps the orchestrator's
assembled messages into per-thread `ThreadSlice`s via the pure projection helpers
(`messagesToUI`, `thread-slice.ts` in `apps/web/src/projection`). A pause is the
orchestrator's `interrupts` (from `updates.__interrupt__`), and an approval is
answered with `orchestrator.respond({ decisions }, { interruptId })`. The store carries no runtime-graph dependency — only
the transport SDK and the pure `core` types (enforced by the eslint frontend
layering guard). React binds to it from
the OUTSIDE via a thin `useSyncExternalStore` hook (`use-thread-slice.ts`);
`ChatFeed` renders through vendored AI Elements components. HITL and reasoning
map to AI Elements' `Confirmation` and `Reasoning`; source parts render as
linked source annotations. The
Activity panel renders observed subagent delegations and transcript drill-downs,
not model-maintained progress state. `projection/delegations.ts` folds root
`tasks` chunks whose input carries a `task` call as `lg_tool_call` into timed
delegations, with parent and depth from their namespaces, joined with the SDK's
subagent tracking (messages metadata `lc_subagent_tool_call_id`). A subagent's
transcript is the SDK's live subagent messages, or else one checkpoint-history
read at the subagent's namespace.

The inbox opens on **Waiting**, the queue of every thread that needs the user (a chat
approval, a graph human step, an agent's question on a Todo); `All` is the archive,
with unread threads in bold. Each row carries an icon for its kind (chat, workflow
run, a Todo). A thread that starts waiting while the
user is elsewhere raises a toast and the tab title carries the waiting count; Enter on
the list focuses a pending answer box, Enter sends it, and Cmd/Ctrl+J or the "Next
waiting" button opens the next waiting thread. A waiting row can be snoozed (`snoozedUntil` on
the thread record, cleared when it stops waiting) and returns to the queue, with a toast, when
the time passes; a question card's Dismiss replies that the user declined to answer.
A new conversation has a **To:** picker (Pizza Bot or an enabled agent) until
its first message; choosing an agent creates the thread with `metadata.agent_id`.
Agent threads show the agent's name in the Inbox and welcome state; the Agents
view's Message action starts a new conversation with the agent, and an agent's
page lists the Todos it owns.

A Todo's detail assigns it and shows its timeline, newest first, with a comment box
above it. Each check-in is a collapsed work-session card (built on the vendored
shadcn Trace) that lists the session's tool steps and closing summary. Cards read
the thread's checkpoint over REST, the live one every two seconds while it runs,
and never attach a stream: an observed orchestrator holds a thread-watcher socket
and each streaming run another, and a browser allows six per host, so a timeline
of streaming cards stalls every other request. When the live session waits on
the user, its card shows the chat's question or approval card and answers it by
creating a resume run (`POST /threads/:id/runs`), still without a stream; a workflow's human step is answered from its run view. Either way the
answer is recorded on the Todo as an `answered` event.

The Inbox lists a Todo by its own row, never its work threads, while the server's
`attention` on it is set: `waiting` (its current check-in waits on the user),
`update` (an unread `notify_user`), or `failed`, each with the event that brought
it. The row shows the Todo's title and that event, selecting it shows the Todo in
the reading pane, and a session's transcript opens from its card with a way back to
the Todo. A paused workflow with no answer card offers to open its run instead.

**Todos** sit beside the Inbox with their own smart views (Today, Planned,
Important, All, Completed). "Make a todo" in a conversation's header creates a Todo linked to it, and the
Inbox row of a thread linked to an incomplete Todo carries a chip naming it. Todo edits ride the
`/threads/events` change stream, so a Todo the assistant creates mid-run appears
without polling.

User folders are an orthogonal, single-folder organization layer over thread
metadata; deleting a folder moves its threads to `Inbox`. The filter control
shows or hides the folder panel and resets the active view to `All` when hidden,
so a folder scope is never applied without a visible explanation.

**Concurrent streams, only while active.** Several threads can stream at once
(`MAX_PARALLEL_BROWSER_RUNS` is 2, under Chromium's six connections per host,
which the change feed and requests share). Each thread's orchestrator lives in
the store (outside React), not in a mounted React component kept alive with
`display:none` — so switching away doesn't drop it and only the active pane
renders. Each entry's `Client` is built by `ownedClient` (`api-config.ts`),
tied to an `AbortController` that is aborted when the entry is released, so
releasing frees its sockets at once. Unobserved idle and paused threads are
released: a paused thread's waiting state comes from the server's thread rows,
and reopening rehydrates it. A run survives a reconnect by rejoining with
`Last-Event-ID` (§6). When the server no longer holds the run (it restarted, or
the ended run's buffer expired), the store reads the thread again and reports an
error if the checkpoint has work left or the last message is unanswered. Every
later read, from a page opened after the restart or one catching up in the
background, reports or clears the same error: `thread_open_runs` in
`app.sqlite` holds each chat run until it ends, so a thread still in it after
its server stopped reads as `cutOff` in `GET /threads/:id/state`. A
message the run never saved stays in the feed, and Retry (or the next message)
sends it again. Stop cancels by run id with `wait=1` (listing the
thread's running runs when the id isn't known yet), then drops the stream. The
"running dot" in the sidebar is local-only: the threads this tab is streaming.

The Electron main process follows the durable thread-activity stream at app
scope, independently of BrowserWindow lifetime. Its initial cursor is a silent
baseline; later successes, errors, timeouts, and interrupted runs map directly
to native notifications, while explicit cancellation stays silent. Preload
exposes device-local preferences and buffers click navigation until React is
ready; browser builds show Web Push controls instead. App-level SSE readers
enforce an idle deadline longer than the server heartbeat cadence so sidebar and
notification subscriptions recover after sleep or a half-open remote connection.

Browsers and installed PWAs get the same outcomes over Web Push. The
api-server's `PushNotifier` subscribes to `ThreadActivityStore` in process and
sends each event to every registered subscription whose device-local preference
matches it. `@pizza-bot/core`'s `threadNotificationForActivity` and
`threadNotificationNeedsAction` drive both this sender and the Electron shell.
A push service's 404 or 410 deletes the subscription. `apps/web/public/sw.js`
has no fetch handler. It shows every push it receives, because Safari revokes
subscriptions whose pushes show nothing. Each conversation keeps a single
replaceable notification, and opening that conversation closes it.

---

## 10. Apps (composition roots)

- **api-server** — the Hono remote harness (§6). `AgentHost` composes durable
  persistence + model + agent def into a `LangGraphAgent` via
  `createPizzaBotAgent`; every graph is checkpointer-backed. It holds no
  business logic: the durable run-end side effects (FTS reindex, sidebar
  refresh, LLM title generation, per-message agent attribution) live in
  `@pizza-bot/storage`'s `RunMaintenance` next to the stores they mutate, behind an
  injected-deps seam (so storage imports no model provider / runtime SDK); the
  host's `recordRunEnd` calls `RunMaintenance.onRunEnd` from the `RunManager.onEnd`
  hook.
  It also owns the trigger scheduler (§7).
- **desktop-shell** — Electron; supervises the api-server as a forked sidecar
  (port negotiation, bounded health checks, backoff, graceful shutdown) and
  renders `apps/web`. It owns native notifications and device-local
  notification preferences, and keeps the notification activity stream alive
  without a renderer window. `powerMonitor` coordinates suspend/resume with
  the embedded host; an unhealthy child is restarted, while a healthy child
  reconnects MCP before recovering schedules. Keychain secret changes reach the
  existing sidecar over private parent/child IPC, so provider edits do not
  restart the host or unrelated MCP servers. The shell also owns the native
  directory picker and exposes it only while the embedded backend is active;
  remote folder paths belong to the backend host. The shared web UI falls back
  to the backend's restricted directory browser when one is configured. The
  shell also picks the Node runtime for stdio MCP servers (system Node, else
  Electron-as-Node) and tells the sidecar which one it chose
  (`PIZZA_MCP_ELECTRON_RUN_AS_NODE`), since the sidecar cannot infer it from
  its own executable: on macOS it runs from the Helper binary.
- **cli** — a thin REPL (`apps/cli/src/protocol-repl.ts`) driving the SDK
  `Client` over HTTP against a running server (`PIZZA_REMOTE_URL`, default
  `http://localhost:8080`; `PIZZA_API_TOKEN` for bearer auth). It boots no runtime
  of its own: `renderProtocolTurn` streams `client.runs.stream` with
  `messages-tuple` and `updates`, prints root text and tool calls, and reports an
  `updates.__interrupt__` pause without answering it.

---

## 11. Design decisions

### Runtime and wire boundary

Every agent is **stateful**: checkpointer-backed, resumable, time-travelable. The
runtime is DeepAgents/LangGraph, assembled by the api-server through the
`createPizzaBotAgent` factory:

- The concrete `LangGraphAgent` structurally satisfies core's minimal
  `AgentHandle` (state read/write). Pure `core` imports no `deepagents` /
  `@langchain/langgraph`; it *may* reference `@langchain/core` model/agent TYPES
  (`BaseChatModel`), so the model seam remains typed.
- `LangGraphAgent.streamRun()` yields `graph.stream()` stream-mode chunks
  unchanged, and the SDK owns message-chunk assembly, subagent tracking, and
  interrupt projection; the server owns run lifecycle and replay.
- The factory validates that skills requiring HITL receive a checkpointer.

The externally shared seam is the **runs wire + SDK projection** boundary:
frontends import neither the runtime graph engine nor model bindings and render
decoded SDK projections rather than raw LangGraph internals.

### Why the server is not the LangGraph Agent Server

The `api-server` serves the Agent Server's thread runs wire, and only as much of
it as the SDK's `Client` and `StreamOrchestrator` call. The full Agent Server
surface includes broader assistant, store, and cron contracts plus deployment
infrastructure that this local-first application does not need. Pizza Bot
instead requires a lightweight Node process that can run inside an Electron
sidecar while preserving background runs and reconnect replay. A separately
deployed service with supporting persistence and pub-sub infrastructure cannot
provide that embedded desktop process model.

The api-server, `RunManager`, and trigger service provide that narrower host.
Pizza Bot reuses LangGraph stream-mode chunks, the standard runs routes, and
checkpoint-shaped state values, but does not claim Agent Server compatibility
beyond what the SDK client uses.

### External plugin contributions are declarative

A plugin contributes four declarative resource kinds — MCP servers, agents,
skills, and graphs —
using a supported subset of the Claude Code plugin format. An optional trusted
materializer can produce those resources before they are loaded, but there is no
executable-web-UI contribution kind; the manifest ignores unsupported fields
rather than failing (§8).

### Model provider adapters

The model seam (`core/model-provider.ts`) is provider-agnostic: `ModelProvider`
(`id`, `label`, `listModels` + `buildModel(modelId) → BaseChatModel`), and a `ModelRegistry` keyed by
the `provider:model` prefix. The composition root registers
providers (`agent-host.ts` registers them through `registerBuiltinProviders`) and
each turn carries its model as `configurable.model`. Every provider is a peer
`ModelProvider` adapter, and `loader.ts` is the one list that registers them.
Adding one changes no runtime, transport, or frontend code; the frontend renders
the `label` each provider reports. Each adapter is a peer submodule under
`packages/inference-providers/src/providers/<id>` (Bedrock keeps its own
subdirectory for the shim's multiple files). Hosted OpenAI-compatible gateways
and self-hosted proxies are not adapters of their own: each is an `OpenAiCompatibleSpec`
(base URL, env prefix, optional featured listing, a reader for its `/models`
entries or its own discovery hook, and whether the key is optional) run by the
shared `OpenAiCompatibleProvider`,
so adding a gateway means writing a spec. A provider may also serve **decision
models** (typed, probabilistic answers to named questions instead of text) through
an optional `decisions` capability (`core/decision-model.ts`) that shares its
credentials and settings entry. The registry lists them in a separate catalog
(`listDecisionCatalog` / `resolveDecisionModel`), so they never reach chat
selection or the automatic default. llama.cpp, llama.app, and Ollama answer the
System One wire shape (`state` + `questions` keyed by id) at `/v1/systemone`,
served by one `SystemOneDecisionModel` built on LangChain's `BaseDecisionModel`.
An OpenAI-compatible spec opts in with `decisionsPath`, and `/models` entries
whose `architecture.output_modalities` include `decisions` move from the chat
listing to the decision listing; Ollama marks them with the `decision`
capability. OpenRouter answers the same shape at `/systemone`. OpenAI's
Decisions API has its own vocabulary, so `OpenAiDecisionModel` maps `noul` to a
`predicate` (folding its criteria into the instructions), rejects `box`, and
checks OpenAI's bounds (2–255 choices, 2–10 levels, 400 questions) before
sending. Google serves `gemini-decision-2` through `@langchain/google`'s
`GoogleClassifier` on AI Studio only: Vertex AI's Decisions API requires OAuth2,
and the provider authenticates with an API key. The OpenAI-compatible family and
OpenRouter also accept an "Advanced request JSON" setting that is merged into
every request body. It is validated when settings are saved and rejects fields
the agent depends on (`model`, `messages`, `tools`, `stream`, …) and the output
cap, which the token budget setting owns. A settings field whose choices
name host resources (Bedrock's AWS profiles) declares `optionsSource:
"dynamic"`: `GET /providers` omits its options and redacts its saved value, and
the form loads both from `GET /providers/:id/fields/:key/options`, so a raw
`/providers` dump is safe to paste into an issue. Provider quirks stay
provider-local: the Bedrock adapter
(`packages/inference-providers/src/providers/bedrock`) owns the `maxTokens`
default
(8192, so Sonnet-5 adaptive thinking can't blank a turn) and a temporary
reasoning-replay shim. It also combines native Bedrock discovery with Mantle's
regional `/v1/models` catalog and records the protocol supplied by each source:
inference profiles and other native models use Converse, raw OpenAI model
families, xAI, and Gemma 4 use Responses, raw Anthropic model families use
Messages, and other Mantle model families use Chat Completions. Mantle catalog
entries retain the protocol family exposed by that catalog. The regional Mantle
host and protocol paths are Bedrock concerns, and its HTTP transport supports
both Bedrock API keys and SigV4 credentials. The Google adapter auto-detects
Google AI Studio versus Vertex AI Express by verifying generation against AI
Studio before falling back to Vertex; a saved Vertex AI project ID skips that
check and selects Vertex. A project, from settings or `GOOGLE_CLOUD_PROJECT`,
routes Vertex through a project-qualified endpoint (location from settings,
`GOOGLE_CLOUD_LOCATION`, or `global`) so global and multi-region models work
with the same API key. The environment only applies once the platform is
Vertex, so an ambient project never moves an AI Studio key. Without one,
Express's us-central1 model-not-found error names the key's project number,
and the adapter retries once there and keeps the provider on it until its
settings change. A run that fails before the model answers leaves its user
message unanswered in the checkpoint; the runtime treats resending that same
message as a re-run of the turn rather than a new message. Every message turn
also repeats the thread's unanswered messages under their own ids: a run killed
as it started leaves its message in input the graph never took in, which the
next input replaces.
The OpenAI adapter
independently selects Automatic, Responses, or Chat Completions for custom
compatible endpoints. The Anthropic adapter likewise owns custom Messages API
endpoints and `x-api-key` versus bearer authentication. OpenAI-compatible
Responses models receive native `input_image` blocks because the upstream
converter otherwise emits Chat Completions image content inside the Responses
payload.
The Ollama adapter reads daemon capabilities per model. For vision models it
projects tool-returned images into Ollama's supported user-image representation;
for other models it replaces the binary payload with a capability notice.

A provider that fans out to several catalog APIs reports a lost source instead of
a quietly shorter list. The Bedrock adapter logs every rejected source, keeps a
per-source last-good list so one flaky API cannot shrink the session's catalog,
and publishes `catalogDegradation(models)` keyed on the listing it describes, so
overlapping listings cannot cross-report each other's gaps; the registry turns
that into `ModelCatalogStatus` `degraded` and — unlike a `ready` listing — never
adopts a partial result as the last-good baseline. Automatic default selection
goes through `automaticModelCatalog`, and an incomplete or empty catalog keeps
the remembered pick (`automatic_model` in `app_defaults`) at the head of the
candidate list rather than re-resolving, so a degraded warm-up cannot re-point
scheduled routines at a different model. Most installations leave providers
unconfigured, so one listing nothing is normal — but the remembered pick's own
provider is stricter: only a ready listing, or an unconfigured one that voids the
pick outright, may resolve a different default, since a failed listing may simply
be hiding the remembered model.

Subagents mark terminal responses whose provider metadata reports an
output-token limit with an `OUTPUT_TRUNCATED` notice. DeepAgents carries that
notice in the task result so Pizza Bot can distinguish incomplete delegated work
from a completed result. The subagent does not retry the model call, and this
behavior is not installed on Pizza Bot itself.

Pizza Bot handles one output-limit case silently: a reply cut off while writing
a tool call leaves an invalid call that never ran (at the output limit, a
streamed call whose raw argument chunks don't parse is marked invalid,
`withCutOffToolCallsInvalid`). The cut-off turn is removed
from state, and the model is asked again in the same run with a transient
system-prompt instruction to use smaller calls. While that retry runs, the
`cutOffToolCalls` state channel is non-empty and the web shows "Retrying with
smaller edits…" in place of the vanished turn; after two retries the turn ends
with the "Response was cut off" banner. A reply the provider's content filter
leaves empty gets a matching notice through the same `blankTurn` channel.

The Bedrock Converse shim subclasses `ChatBedrockConverse` and rewrites outbound
history at its two model-call entry points, `_generate` and
`_streamResponseChunks` (runs stream through the latter). This is intentionally
below DeepAgents: Pizza Bot and all subagents use ordinary initialized LangChain
model instances, with no replacement subgraphs. Its limitations are explicit:

- prior reasoning blocks remain in checkpoints for display but are not sent back
  to Bedrock (`stripUnreplayableBlocksForBedrock`), so the model cannot continue
  hidden reasoning from a prior turn; that stripping is tracked against
  langchainjs#11164/#11246. The same function also drops invalid tool calls,
  which Converse cannot replay, and assistant turns left with no content;
- the adapter overrides protected LangChain methods, so provider upgrades must
  typecheck and exercise both paths.

A provider-configuration UI ships in Settings (`ProvidersSettings.tsx`): a
declarative auth-field schema per provider renders a generic config form, and
secrets pass through the desktop shell's `safeStorage` bridge and are never sent
back to the browser after storage. On Linux, `safeStorage` can fall back to
`basic_text` when no compatible secret store is available; see
[Security](../SECURITY.md). The desktop main process updates the embedded
sidecar's environment over its private child-process IPC channel.

---

## 12. Grounded approval gates

An approval gate that shows a tool name and its arguments asks the reviewer to
certify content they cannot check: in a drafted email reading "your plan includes
two free swaps and I've waived the $12 fee", nothing distinguishes the clause that
came from a contract lookup from the one the model produced unprompted. Grounding
makes the draft carry its sources and checks the ones it claims, so the tiers below
are drawn over the arguments that are about to be dispatched.

The pipeline has five stages. Only the last uses a model, and its answer is
checked against the cited lines before it is believed:

1. **Evidence ledger.** `runtime-langgraph/src/evidence-ledger-middleware.ts` is a
   `wrapToolCall` middleware bound to any subagent whose tools carry the
   citation argument. Each successful non-gated MCP result is split into numbered
   lines (`core/src/evidence-lines.ts`: one line per JSON field, with each nested
   object whose fields are all scalars — a row — kept on one line; one per sentence
   of prose) and handed back as `[evidence ev_…]` followed by `[n] …` lines. That
   numbered text is what the ledger stores, so a cited line number means the same
   bytes to the model, the judge and the reviewer. Gated tools are skipped, because
   the action under review is not its own evidence, and a thrown error passes
   through to `toolErrorRecovery` (which wraps this middleware from outside) so
   failures are never recorded as sources. `instrumentMcpTool` is the right shape
   for this and the wrong layer: it cannot see `thread_id` / `run_id`.
2. **Storage.** `storage/src/evidence.ts` keeps metadata in SQLite and bodies at
   `evidence/<id>`, reaching the runtime as an `EvidenceRecorder` on `RuntimeDeps`.
   `api-server/src/routes-evidence.ts` exposes read-only routes; there is
   deliberately no write route, and deleting a thread drops its bodies with its rows.
3. **Citation contract.** An agent definition declares which arguments of a gated
   tool carry verifiable prose (`verifiedArgs: [body]` beside `allowedDecisions` in
   `interruptOn`, parsed in `core/src/agent-definition.ts`). For a declared tool,
   `plugin-sdk/src/mcp-grounding.ts` injects one optional
   `_grounding?: Array<{arg, text, cites: Array<{evidenceId, lines}>}>` into the
   *adapted* schema bound to the model, and `instrumentMcpTool` strips it at
   `args[0].args` before dispatch, so the MCP server never sees it. `text` quotes the
   draft; `cites` names the evidence lines the claim rests on, across as many entries
   as the sentence joins (up to `MAX_CITED_SOURCES`). `runtime-langgraph/src/agent-grounding.ts`
   appends the contract to the **tool's own description** — a directive injected
   into a tool *result* reads as prompt injection.
4. **Deterministic checks** (`core/src/grounding.ts`, pure). Resolve each quoted span
   to a unique position in the argument, then settle what needs no opinion: any
   missing entry (`no-entry`), cited lines an entry does not have (`bad-lines`), and an
   exact figure — an amount, rate, year or identifier — none of the cited lines, across
   all cited entries, states (`figures`) are `asserted`; a span citing more than
   `MAX_CITED_LINES` lines or `MAX_CITED_SOURCES` entries is `inconclusive`
   (`broad-citation`). These checks only ever find reasons to doubt a
   claim; none of them can mark one green.
5. **Judge** (`api-server/src/grounding-judge.ts`, contract in
   `core/src/grounding-judge.ts`). The claims left open go to the model chosen in
   Settings → Claim checking (`groundingJudge`: `off` by default, `auto`, or a
   qualified model id). The judge sees each claim beside only the lines it cites,
   labelled by source and line (`[A3]`, `[B1]`), and answers through structured
   output with a verdict and, for `supported`, the labels of the lines that establish
   it. A `supported` verdict counts only if those lines are among the cited ones and,
   together, state every number the claim does; otherwise the span
   is `inconclusive` (`unverified-support`). A **decision model** chosen as the judge
   is instead asked one `noul` question per claim, at most four at a time: a
   probability of at least 0.75 reads as supported, at most 0.25 as unsupported, and
   anything between as `unclear`. It names no lines, so its support is every line the
   claim cites, held to the same number check. Claims it errors on or refuses go to
   the small chat model of the same provider, if there is one, and the span records
   the model that graded it. Grading starts when a run pauses on an
   interrupt, the card reads it from
   `GET /threads/:id/interrupts/:interrupt_id/grounding`, and the approval record
   (`approval-audit.ts`) reuses the same cached judgement for the text that ships.

| Tier | Means | Reviewer reads it as |
| :--- | :--- | :--- |
| `verifiable` | The judge found support in cited lines that state the claim's numbers | Checked. Click to open the source at those lines. |
| `inconclusive` | Not settled: checking is off, the judge failed or abstained, its support did not check out, or the citation was too broad to judge | Unchecked. Read the source. |
| `asserted` | The cited entry or lines do not exist, an exact figure is not in the cited lines, or the judge found they do not support the claim | The draft claims a source that does not hold it. |
| `uncited` | The span carries no citation | Unsourced. May be discourse, may be a claim. |
| `unresolved` | The quote addresses no unique position in the text that was sent | Never checked; listed beside the record, not drawn on it. |

No percentage is displayed, because none is calibrated. The decisions behind it:

- **A judge, because matching is not checking.** Requiring a claim's words to
  co-occur in the source passes the cases that matter most: a JSON `"waived": false`
  beside "the fee has been waived", a price bound to the wrong plan, "delivered"
  for a record that says shipped. Measured on pizza-bot-shaped cases, word matching
  marked 12 of 30 unsupported claims green; a small judge model reading the cited
  lines marked none. The judge is still an opinion, so it must point at its
  evidence, and the reviewer is taken to the same lines.
- **Cite lines, not passages.** A judge handed a whole tool output has to find the
  claim in it, and misses what is buried in a long one; a judge asked to quote its
  support paraphrases, and the quote then fails to match. Naming numbered lines
  fixes both: the judge reads exactly what the draft relied on, a line number is
  checked with a lookup, and the reviewer reads a few lines instead of a payload.
  On the evaluation cases a 4B local judge went from 16 to 25 of 26 true claims
  checked with no false greens added.
- **A sentence may join several lookups.** "Your order shipped, and the refund went
  out" draws on two tool results; a citation format with one source per span forces
  the model to cite half of it, and stitching facts across sources is exactly where a
  draft goes wrong. A span cites every entry it uses, the judge sees their lines
  together under per-source labels, and is told not to combine facts that belong to
  different records.
- **A small model, off by default.** The judge reads a few cited lines and answers
  per claim, which a small model does about as well as the orchestrating one.
  `auto` picks the newest small tier from the default model's provider
  (`pickJudgeModel`), skipping nano-class and sub-4B local models, which grade
  false claims with near-certain confidence. It never picks a decision model, because
  how far a score can be trusted varies by model. Nothing is graded green until a user
  turns checking on, since it sends cited sources to the judge's provider.
- **The fallback stays with the provider the user chose.** Choosing a judge is
  choosing where cited sources are sent, so a failed decision model never moves them
  to another provider. An `unclear` score is an answer, not a failure, and stays unsettled.
- **Every failure is unsettled, never green.** No judge configured, a timeout, a
  malformed or missing answer, or a model that cannot be built all yield
  `inconclusive`; a failed judgement is not cached, so the next read asks again.
- **The model quotes its own text; the code computes the offsets.** Models cannot
  address text numerically — Sonnet 5 produced an exactly correct offset pair in 0
  of 32 measured spans and Sonnet 4.5 in 0 of 31, every one of them still *in
  bounds*, which is the dangerous shape. Verbatim quotes resolved
  present-and-unique 115/115 over the same spans, so `indexOf` addresses the
  draft's spans and a quote that is absent or repeated degrades rather than
  guessing. Evidence lines need no counting: the model copies numbers it was shown.
- **Citations ride in the tool call's own arguments,** so they are checkpointed,
  streamed, rendered and edited by machinery that already exists. Evidence *bodies*
  stay out of checkpoints, because raw MCP payloads reach hundreds of KB and every
  checkpoint would rewrite the ledger.
- **The body cap is applied to the tool output, not just to the stored copy.**
  Clipping only the record would let the model cite lines the reviewer's copy
  lacks; clipping once, before numbering, keeps the two identical, with the pre-clip
  size and a `truncated` flag on the entry. A citation can only name lines that
  were kept, so a line beyond the clip is `bad-lines`.
- **One computation, on the server.** The card and the record both read the
  server's judgement, so they cannot report different tiers for the same span,
  and the browser never grades a claim.

Two limits are structural. **Coverage is bounded by MCP** — `qualifyInterruptOn`
accepts only `mcp:` refs, so built-ins (`write_file`, `task`, the eval sandbox)
cannot be gated and therefore cannot be grounded; absence of warnings is not
absence of risk. And **grounding only exists where a gate does**, which is inside
subagents (§4): Pizza Bot itself gets no `interruptOn`, and a subagent's pause
bubbles up so the card renders in the main feed.

The UI vocabulary for all of this is **grounding**; `ProvenanceBadge.tsx` already
means a skill, agent or MCP server's origin (`user | plugin | builtin`).
`ApprovalArguments.tsx` marks spans inside the existing `TextArgumentField`,
`use-grounding-view.ts` fetches the server's grading for a card, and
`ActivityRail.tsx` renders the evidence cards (cited first, collapsed — a run with
forty tool calls must not open forty cards; clicking a span opens every card it cites
with the cited lines picked out) and replays each stored verdict over the arguments that were
sent, through the same renderer as the live card.

---

## 13. Staying current — the conformance suite

`tests/langgraph-compat` pins the **DeepAgents** exports and the LangGraph
stream-mode chunk shapes the product actually consumes. It does not compare
routes with Agent Server because that API is not implemented or claimed.

Its strongest layer is **live stream-run conformance**
(`stream-run-conformance.test.ts`, `graph-run-conformance.test.ts`): it drives
the real production path — `createPizzaBotAgent().streamRun()` and compiled
GraphSpecs, i.e. real `createDeepAgent` → `graph.stream()` — against a scripted,
deterministic chat model, entirely offline. It pins that models are driven
through `_streamResponseChunks`, that an abort stops a run and leaves the thread
runnable, that a subagent's approval pauses without a `task` tool error and
resumes by interrupt id, that a stale interrupt id is refused and leaves the
approval pending, that parallel delegations get their own `tasks` chunks and
namespaces, and that a graph run's agent node nests under its task namespace
and resumes only the pause it names. A DeepAgents or LangGraph bump that
reshapes the stream fails here, not in prod.

`apps/api-server/src/sdk-assembly.test.ts` covers the other side of the wire: it
drives the real SDK `StreamOrchestrator` over the runs routes and pins message
assembly from sparse Bedrock content-block indices and the blank-turn and
cut-off-retry state channels.
