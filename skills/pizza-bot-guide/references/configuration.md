# Configuration

## Ways to run Pizza Bot

- **Electron desktop** runs the inbox with an embedded local backend.
- **Browser** connects the web interface to an api-server.
- **Terminal CLI** connects to an api-server from a shell or script.
- **Standalone backend** supports remote Electron clients, static web
  deployments, Docker, and Linux services.

Running from source requires Node.js 24 or newer:

```bash
npm install
npm run build
npm run dev
```

## Model providers

**Settings > Providers** lists every supported provider. Configure one there,
then select a model suited to the task. Google Gemini auto-detects Google AI Studio or Vertex AI Express.
Vertex AI Express serves only `us-central1`; for models served only on global or
multi-region endpoints (such as Gemini 4), Pizza Bot retries on the key's own
project at `global`, or you can set **Vertex AI project ID** and **Vertex AI
location** (default `global`), or `GOOGLE_CLOUD_PROJECT` and
`GOOGLE_CLOUD_LOCATION` for the backend. Under **Auto-detect**, a saved Vertex
AI project ID always selects Vertex AI, so leave it blank when using a Google AI
Studio key. Providers whose settings show an **Advanced request JSON** field
merge it into every request, for provider options without their own
setting, such as `{"service_tier": "flex"}` or `{"min_privacy": 2}`.

Some providers also serve decision models, which graph **Decision** steps use
for typed yes/no, choice, or score answers: OpenAI, OpenRouter, Google Gemini
with an AI Studio key, Ollama with decision-model support, llama.cpp, and
llama.app. Decision models are listed apart from chat models and never answer a
conversation.

Provider configuration can also use environment-variable references. The
standalone backend must have access to the referenced variables.

## Local and remote backends

The desktop app uses its embedded backend by default. It can instead connect to
a remote backend over HTTPS with a shared bearer token. Provider credentials for
a remote backend must be configured on the backend host; desktop provider
settings apply only to the embedded backend.

## Data root

`PIZZA_DATA_ROOT` selects where Pizza Bot stores conversations, checkpoints,
Todos, routines, memory and agent notes, attachments, plugins, custom agents,
skills, and graphs, configuration, and logs. The
default is `~/.pizza-bot-oss`.

More detail:

- Running: https://github.com/pizza-bot-app/pizza-bot/blob/main/docs/RUNNING.md
- Standalone backend:
  https://github.com/pizza-bot-app/pizza-bot/blob/main/docs/STANDALONE_BACKEND.md
