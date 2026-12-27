# Troubleshooting

## A run cannot start

- Confirm that a provider and model are configured under
  **Settings > Providers**.
- Confirm that the provider credentials are available to the backend in use.
- Check the Logs screen for the provider or runtime error.
- If a Google Gemini model fails on Vertex AI with
  `Publisher model ... us-central1 ... was not found`, set **Vertex AI project
  ID** (the project ID, or the number shown in `projects/<number>/` in the
  error) and leave **Vertex AI location** at `global` under **Settings >
  Providers > Google** (Vertex AI Express serves only `us-central1`). Under
  **Auto-detect**, a project ID selects Vertex AI, so clear it if the key is a
  Google AI Studio key.
- After fixing the cause of a failed run, choose **Retry** on the error, or send
  the same message again; either re-runs the turn without repeating the message.

## Something changed after upgrading from 1.x

- **Schedules or webhooks started firing.** Routines have no global switch, so
  ones left enabled in 1.x run even if automations were off, which was the 1.x
  default. Disable them individually under **Routines**.
- **A skill lost its tools, or a plugin is incompatible.** See those sections
  below.
- **The desktop app refuses a remote backend, or a web client or CLI gets 404
  errors.** The backend and all its clients must be on the same major version.
- **A script that calls the API fails.** The 1.x run endpoints were replaced.
- **Memory is off.** An upgraded installation keeps its 1.x setting. Turn it on
  under **Settings > General > Features**.

The full list is in the README:
https://github.com/pizza-bot-app/pizza-bot#upgrading-from-1x

## An agent is unavailable

- Open the agent and review the tools, skills, and model it declares.
- Confirm that each MCP server it uses is enabled and connected, and reconnect a
  failed server from its detail screen.
- Confirm that each skill it mounts is enabled.
- Confirm that its model resolves under **Settings > Providers**, or set it to
  inherit the conversation's model.

## A skill lost its tools

Skills carry no tools; agents do. A user skill that listed `tools` (or the older
`mcp`) or `interruptOn` is converted on startup or import into an agent with the
same id. A linked (symlinked) skill is not converted: add its `tools` and
`interruptOn` to an agent that mounts it, then remove them from the skill's
source `SKILL.md`. The skill's page in the Skills library lists the grants it
ignores. Grants in a plugin skill are ignored too; its author must ship an agent
that mounts the skill.

## A plugin is incompatible

The Plugins screen names the reason. A plugin whose `engines.pizzaBot` range
excludes this release, such as a 1.x plugin limited to `<2.0.0`, needs an update
from its author. A plugin that requires a capability this release lacks is also
incompatible.

## A routine does not fire

- Confirm that the routine is enabled under **Routines** and that its cron
  expression and time zone are right.
- The api-server must be running when the routine is due.
- Use **Run now** to test it, then check the Logs screen for errors.
- A routine whose agent or graph was turned off or removed stays editable and
  shows it as unavailable; point it at one that exists.

## Browser Automation cannot open a browser

- Install Chrome, Edge, or Chromium, or run `npm run browser:install` when
  working from source.
- Confirm that the Playwright MCP server is enabled and connected.
- On a headless backend, configure a browser that can run without a desktop
  session.

## Browser requests receive 403 errors

Set `PIZZA_ALLOWED_ORIGINS` to the exact web origin. This commonly occurs when
Vite starts on a non-default port.

## Source commands fail unexpectedly

- Use Node.js 24 or newer.
- Run `npm install` in the current worktree.
- Run `npm run build` before starting an application entrypoint.

## Where to look next

- Running: https://github.com/pizza-bot-app/pizza-bot/blob/main/docs/RUNNING.md
- Logging: https://github.com/pizza-bot-app/pizza-bot/blob/main/docs/LOGGING.md
- Issues: https://github.com/pizza-bot-app/pizza-bot/issues
