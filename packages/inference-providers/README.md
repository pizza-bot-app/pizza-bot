# @pizza-bot/inference-providers

The built-in `ModelProvider` adapters and `registerBuiltinProviders`, which the
api-server calls at startup. [docs/ARCHITECTURE.md](../../docs/ARCHITECTURE.md#model-provider-adapters)
covers the seam.

## Adding a model provider

An OpenAI-compatible gateway or proxy is an `OpenAiCompatibleSpec` run by the
shared `OpenAiCompatibleProvider`; `OpenAiCompatibleSpec` in
`src/providers/openai-compatible.ts` documents each field. Anything else
implements `ModelProvider` directly.

A provider pull request touches four files:

1. `src/providers/<id>.ts` with the spec or adapter. Its `label` is the name the
   settings page, model picker, and status bar show.
2. `src/providers/<id>.test.ts` covering model listing and anything the provider
   reads differently from the shared defaults.
3. `src/loader.ts`: add it to `FACTORIES`.
4. The root [README](../../README.md#model-providers): add a row to the
   provider table.

For a hosted service, the pull request description also states:

- the legal name of the company that operates it, and whether you work for it;
- a link to its privacy policy;
- whether it stores prompts or responses by default, uses them for training, or
  lets third parties read them, and how a user opts out.

Keep these answers in the pull request, not in this repository, where they would
go stale. A service with no named operator or no privacy policy is not added.
