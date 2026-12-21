# LangGraph dependency conformance

Pizza Bot does not implement the whole LangGraph Agent Server API. It serves
the subset of the standard runs wire the SDK's `StreamOrchestrator` calls,
carrying LangGraph `graph.stream()` stream-mode chunks, and a small
checkpoint-shaped state/history surface.

This suite protects the dependency boundaries Pizza Bot actually uses:

1. **Stream-run conformance** (`stream-run-conformance.test.ts`,
   `graph-run-conformance.test.ts`) drives the production `createDeepAgent` and
   compiled GraphSpec -> `graph.stream()` path against a scripted model. It pins
   stream-mode chunks and namespaces, cancellation, HITL pauses and resumes,
   parallel delegation, and durable state projections.
2. **DeepAgents API pins** (`deepagents-api.test.ts`) assert the backend and
   middleware exports used by the runtime, including FileDataV2-capable
   backends.

This test workspace is the only non-runtime import of `deepagents`; production
packages keep graph construction isolated in `packages/runtime-langgraph`.

There is deliberately no Agent Server OpenAPI route inventory or behavioral
parity suite. Standard Agent Server assistants, runs, stores, and crons are not a
Pizza Bot compatibility target.

## Running

```bash
npm run test:compat           # from repo root
```
