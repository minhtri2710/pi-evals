# pi-evals

Global Pi analytics, LLM-judged scoring and isolated model benchmarks with comparisons.

## Model fallbacks

The usage summary (`eval_read` view `summary`, `/evals summary`) counts the hidden `pi-model-fallback` notes pi-utils leaves when a model fails and the work moves to another model of its level: per failed model with where the work continued (or "none left"), per switcher (main session, teamwork, swarm, workflow, orchestrator) and the busiest UTC hours. These notes are not usage and do not change the totals.

## Tool telemetry outside Pi

`pi-evals-tools` (`node tools-report.ts`) prints tool telemetry without a Pi session, for a host command such as a pi-factory input. It indexes the session files the same way `eval_read` does (the shared evals database in the agent dir, the session dir from `PI_CODING_AGENT_SESSION_DIR` or settings) and prints JSON by default:

```
pi-evals-tools --period 7d --tools skill_search,orchestrator_step [--group tool|model|extension|worker] [--below 5] [--limit 50] [--format json|text]
```

- `rows`: the rows of `eval_read` view `tools`. `--tools` keeps only the named tools; many rows have no extension receipt (origin unknown), so filter by tool name.
- `commands`: bash calls per command shape, the program basename plus its first word for programs with subcommands (`git diff`, `npm run`, `npx tsc`), from direct bash calls and bash calls inside Code Mode scripts (the call's recorded command). Leading `cd ... &&`, env assignments, quoted text, `$(...)`, comments and heredoc bodies are dropped; anything that is not a plain lowercase name is skipped. Coverage is partial by design: a command run through `bash -c`, `xargs`, `timeout` and the like counts as that wrapper; Code Mode bash calls are read from the call rows a Code Mode result records, not by parsing the script. A call counts once per shape. Each row has `byWorker`: the host that ran the calls (`main`, `pi-orchestrator`, `pi-teamwork`, ...), the same worker names as the tool rows' worker grouping, so a fix can target the host whose prompt drives the pattern. `--limit` caps the rows, not filtered by `--tools`.
- `lowUse`: tools and Code Mode namespaces called fewer than `--below` times (default 5), 0 included. `offered` counts sessions whose tool set added the tool (system messages' `toolsAdded`) or whose Code Mode section listed the namespace (its `- <name>:` lines, names only), with `offeredBy` per host: main, or the worker store that ran it (pi-orchestrator, pi-teamwork, pi-swarm, pi-workflow keep their system messages too). The index has no map from a tool to its namespace, so a namespace's `calls` are those of tools whose name contains the namespace's words in order (split at `-` and `_`: `mcp__semble__search`, `pi-background-wait` for `background`); a namespace whose tools are named otherwise shows 0 calls. `discovered` counts `api("<name>")` and `api({ namespace: "<name>" })` lookups in Code Mode scripts, read from the script with a conservative pattern (query texts and variables are skipped), which separates "never looked" from "looked and did not use". A tool with offered 0 was only seen called, through a namespace. Sessions recorded before Pi wrote system messages into transcripts have no offers.

The output holds numbers and names only, never message text, arguments, paths or tool output, so it can go into a public issue. Exit 2 on bad arguments or a failed index.

## Sandbox

A trial's commands run in Gondolin microVMs (sandbox.ts in `@minhtri2710/pi-durable-shared`): setup, the agent's bash and the checks each in a VM of its own that sees only the trial's clone (writable, its git metadata read-only) and a per-trial scratch directory, none of your home, environment or the host's loopback. Setup gets public HTTP(S) to fetch dependencies, the agent never gets network, and checks get public HTTP(S) only when the task sets `network: true`. The file tools are confined to the clone on the host. Gondolin needs macOS on Apple silicon (krun) and builds a guest image with git into `~/.cache/pi-durable-shared/gondolin` on first use, fetched from the Alpine mirror. Where a VM cannot start, a run is refused before anything runs or is spent.

A task's `setup` commands run before the agent starts, on the task's pinned commit, with network: they can still fetch and run whatever the repository's own scripts ask for, inside the VM. Do not point a task at a repository whose dependencies you would not install.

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
