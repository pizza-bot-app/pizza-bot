# Workflows

## Inbox

Pizza Bot is built for work that may take longer than one chat turn. A run keeps
going when the user switches conversations or disconnects, as long as the
api-server remains running.

- **Waiting** lists the conversations, graph runs, and Todos that need the user:
  an approval, a question, or a human step.
- **All** lists every conversation; unread results are shown in bold.
- Folder filters group conversations without hiding them from Waiting. A waiting
  conversation can be snoozed until later.
- The Activity panel shows delegated work performed by subagents.

## Delegation

Pizza Bot answers directly for ordinary work and delegates specialized tasks to
enabled, ready agents. Each agent runs as a subagent with its own instructions,
model, tools, and skills. An agent that depends on MCP tools becomes ready after
those tools are enabled and connected.

A conversation can also be addressed to one agent instead of Pizza Bot: pick it
in the **To:** field before the first message, or choose **Message** on the
agent's page.

## Todos

The **Todos** screen is the user's to-do list, with Today, Planned, Important,
All, and Completed views. **Make a todo** turns a conversation into a Todo, and
Pizza Bot can create and assign Todos when asked.

A Todo assigned to an agent is that agent's work. The agent checks in in the
background when it is assigned, when the user comments or reopens the Todo, when
a snooze ends, and on an optional check-in schedule. During a check-in it records
progress on the Todo's timeline, can notify the user of news, and can ask the
user a question and wait for the answer. The Todo appears in the Inbox while it
waits on the user or has an update the user has not opened. An agent's page
lists the Todos it owns.

## Approvals

Agents can require human approval before consequential tools run. An approval
can allow approve, edit, or reject decisions according to the agent's policy.
The paused run is checkpointed so the decision can be made later.

## Questions from agents

Pizza Bot and any agent it delegates to can pause to ask the user a question
when only the user can decide. So can an agent in its own conversation, a Todo
check-in, and an agent step in a graph.

- The conversation, graph run, or Todo appears under **Waiting** until the user
  responds, and the question survives a restart or a closed window.
- Type an answer on the question card. The agent continues from where it stopped,
  with the work it had already done.
- **Dismiss** tells the agent to go on without an answer. Conversation and Todo
  question cards have it; graph runs do not.
- Several questions can arrive together, each with its own answer box. If tool
  approvals arrive with them, one Approve or Reject covers those tools.
- The terminal CLI shows that a run is paused but cannot answer; use the desktop
  or web app.

Agents are told not to ask for passwords, keys, or other secrets. Never put one
in an answer: answers are saved in the conversation and sent to the model.

## Routines

Routines are schedules (cron expressions with a time zone) and webhooks that
start work without an open conversation; set them up under **Routines**. Each
one runs either a conversation, with Pizza Bot or a chosen agent, or a graph.
**Run now** fires a routine immediately. There is no global switch: while the
api-server is running, an enabled schedule fires when it comes due and an
enabled webhook fires when it receives a request. Routines suit recurring
summaries, checks, and other background tasks.

## Graphs

A graph is a declarative workflow under **Graphs**: a fixed sequence of steps
instead of an open-ended agent run. **New graph** can draft one from a
description using the connected tools and agents; review the preview and the
JSON spec before saving. Steps can transform state, branch on a condition, call
a tool, call a model, run an agent, ask a decision model, or pause for a human
answer.

Start a graph with **Run** on its page, or from a routine. **Run** shows a form
first when the graph declares input fields. Each run is shown step by step, and
the graph's declared output appears when it finishes.

Graphs can also work through lists and run steps in parallel:

- **For each** runs one step per item in a list and shows progress and results
  per item. It can stop at the first failure or record failures and carry on.
- **Partition** sorts a list into named buckets by condition, without a model.
- **Join** waits for parallel paths to finish, then continues once. Parallel
  paths that meet again need one.
- A human step asks its question after other parallel work has finished.
- A tool step can create, list, or update Todos, but not assign them to agents.

A **Decision** step asks a decision model yes/no, choice, or score questions and
returns typed answers. Decision models come from providers that serve them, such
as OpenAI, OpenRouter, Google Gemini with an AI Studio key, Ollama, llama.cpp,
and llama.app. A decision step names its model; there is no default.

Graphs contributed by a plugin are read-only. **Duplicate** saves an editable
copy as the user's own graph.

## Browser automation

The bundled Browser Automation Plugin can inspect pages, fill forms, capture
screenshots, and interact with sites through Playwright MCP. It uses an
installed Chrome, Edge, or Chromium browser. For consequential actions, keep a
human approval or a clear stop before the final submit, send, purchase, or delete
step.

Browser sessions and site access belong to the browser and MCP process, not
Pizza Bot's credential store. Use only sites and accounts the user is authorized
to automate.

## Memory

When memory is enabled, Pizza Bot keeps concise Markdown notes under the
memories directory and uses them across conversations; the **Memories** screen
shows them. Each agent also keeps its own notes, which the user can read and
edit in the **Notes** section of the agent's page. Memory is for durable
preferences, decisions, and recurring context, not secrets.

Memory is on by default for new installations. A data root first used by Pizza
Bot 1.x keeps its earlier setting, which was off unless the user turned it on.
Turn memory on or off under **Settings > General > Features**; with it off,
neither Pizza Bot nor agents can read or update their notes.

## Attachments

Files and images can be attached to a conversation. Attachment support depends
on the selected model provider and model. Attachments are stored under the Pizza
Bot data root and are sent to the selected model when used in a request.
