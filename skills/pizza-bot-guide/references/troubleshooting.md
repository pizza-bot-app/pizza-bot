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
ignores.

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
