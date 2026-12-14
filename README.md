# pi-evals

Global Pi analytics, LLM-judged scoring and isolated model benchmarks with comparisons.

## Sandbox

A trial's agent tools (bash and the file tools) and its checks run confined to the trial's clone (sandbox.ts, confine.ts). They use macOS `sandbox-exec`, with no home access, no credential environment variables, and writes limited to the clone (not its `.git`) and a per-trial scratch directory. The agent never gets network. Checks get network only when the task sets `network: true`. On any other platform, or without `/usr/bin/sandbox-exec`, a run is refused before it starts.

A task's `setup` commands run unconfined, as you, before the agent starts, on the task's pinned commit. They trust the task's repository: do not point a task at a repository whose code you would not run yourself.

## Budget

A suite's limits.maxCostUsd, shared by trials and judges, is enforced before each model request, not only after it (budget.ts):

- The request's input is estimated (Pi's estimate: the last reported token count plus 3.5 characters per token for what follows), raised by 25%, and priced at the model's highest catalog input rate (input, cache read or cache write, over every price tier).
- When that leaves less than 256 output tokens in the remaining budget, the request is not sent and the run stops with status `budget`.
- Otherwise the request's output tokens, thinking included, are capped to what the rest of the budget buys at the highest output rate. A thinking budget is shrunk to half the cap, and under a 2048-token cap the request runs without thinking.

Overshoot that remains, and its bound:

- Input counted higher than the estimate plus 25% (dense text, images, a provider tokenizer far from 3.5 characters per token): the excess input tokens times the input rate.
- 1-hour cache writes, billed at twice the input price: at most one extra input price for those tokens.
- A provider-reported billed cost (OpenRouter) above the catalog price: the difference.
- Providers that enforce a minimum output cap (OpenAI Responses: 16 tokens) stay under the 256-token floor.

So one request can overshoot by about its own input share beyond the estimate. For a model without a catalog price (`allowUnpriced`), nothing is capped.

Judge requests are capped the same way, against the same remaining budget.

## Shared code

The command runner, sandbox, confined tools, budget cap and model runtime bridge come from `@minhtri2710/pi-durable-shared` (`command`, `sandbox`, `workspace-tools`, `budget`, `isolated-session`). Pi's local package installer does not install npm dependencies, so run `npm install --legacy-peer-deps` here first.
