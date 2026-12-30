# pi-evals reference

For people who already use pi-evals and want the details. New here? Start with the [README](../README.md).

## Words used here

- **Scorer**: your checklist for judging a session.
- **Judge**: the model that applies a scorer.
- **Suite**: a benchmark: tasks, model configs and limits.
- **Trial**: one task run once with one config.
- **Agent dir**: Pi's settings folder, normally `~/.pi/agent`.

## Writing a scorer

Save `<agent dir>/evals/scorers/<name>.md`. `judge` is an optional `provider/model`; without it the session's model judges. The scorers view marks a `judge` the session's model registry does not know.

```markdown
---
description: How clearly the agent explained its change
---
Score 0 to 10 how clearly the final answer says what changed and how it was checked.
```

## Writing a benchmark

A suite is `<agent dir>/evals/suites/<suite>/suite.yaml` with one file per task in `tasks/`.

```yaml
# suite.yaml
configs:
  - name: opus
    model: anthropic/claude-opus-5-5
  - name: gpt
    model: openai/gpt-5.5
limits:
  maxCostUsd: 2
```

```yaml
# tasks/fix-search.yaml
repo: /Users/sam/recipe-box
commit: 0123456789abcdef0123456789abcdef01234567
prompt: Search ignores capital letters in tags. Fix it.
checks:
  - npm test
```

`commit` is a full 40-character commit id.

Suite fields: `description`, `tasks` (all task files when omitted), `configs`, `repetitions` (1 to 10), `scorers`, `judge`, `limits`.

Config fields: `name`, `model`, `thinking` (default `medium`), `maxCostUsd`, `maxTokens`, `mode`, `extensions`, `verifierModel`.

Limits: `maxCostUsd` (required), `maxTurns` (40), `trialMinutes` (20), `checkMinutes` (10), `allowUnpriced`. A suite plans at most 200 trials.

Task fields: `repo`, `commit`, `prompt`, `setup`, `checks`, `tools`, `network`.

## Reading a comparison

`pass 67% (2/3)` is passed trials over graded trials. A trial is graded when its task has checks and it ended by itself (it passed when every check exits 0), or its time or turn limit or its config's own `maxCostUsd` or `maxTokens` stopped it (it did not pass, whatever its checks say; its trial status is `timeout`, `turn_limit` or `config_budget`).

Not graded: tasks without checks, and trials that ended in an error or a failed setup. `errors` counts those two and every trial a time limit, turn limit or config cap stopped. Trials stopped by the suite budget (status `budget`) or a cancel are left out of every number. A config cap stops only its trial; the run goes on. A config-capped trial is not judged by scorers.

## Damaged worker files

The statistics also read the database files that teamwork, swarm and similar workers leave beside a session. One that is damaged is left out, so its workers' tool calls are missing from the numbers; everything else is counted. One that cannot be opened, for example for lack of permission, is left out too and tried again each time the statistics are read.

## Model fallbacks

The usage summary (`eval_read` view `summary`, `/evals summary`) counts the hidden `pi-model-fallback` notes pi-utils leaves when a model fails and the work moves to another model of its level: per failed model with where the work continued (or "none left"), per switcher (main session, teamwork, swarm, workflow, orchestrator) and the busiest UTC hours. These notes are not usage and do not change the totals.

## Which sessions are read

The views read the session files under the sessions folder (`PI_CODING_AGENT_SESSION_DIR`, else the `sessionDir` setting, else `sessions` in the agent dir), those in the folder of the current session, which `--session-dir` can put elsewhere, and the current session's own file, which `--session <path>` can open from any folder (no other session file of that folder is read). Other sessions outside these are not seen, and what was indexed from them leaves the index at the next read without them.

## Errors by cause

`eval_read` view `errors` and `/evals errors [period]` show why tool calls failed, at no cost. Each row has the tool, the host (`main`, or the worker store that ran it), the layer (direct, or nested inside a script), the cause, how often, in how many sessions, the first and last time (UTC), and the start of the latest session's id, as view `sessions` prints it. Rows are sorted by count; the last time tells whether a cause is still happening. `eval_read` also takes `project` and `limit`.

Exit codes are listed after the other causes, by exit code and host, with the outcome: `nonzero` when a receipt records the exit, `error` when only the call's message does. Exit 1 is often no failure, as with a `grep` that finds nothing. `limit` (default 20) applies to each of the two parts.

A Code Mode script that only passes on a failed nested call is not counted, so that failure counts once: its error, after the class name, is the nested call's whole message (Pi keeps 500 characters of a nested error, and a cut one has to match up to the cut). A script's own errors count, also when it caught a nested failure first. So this view shows fewer script failures than view `tools` counts.

The index never holds an error's text. A cause is one of the fixed strings in `causes.ts`, matched per tool against the whole message; the only parts filled in are integers and words from lists there (a validation rule, a parameter name, a sandbox global). A message that is not on the list is shown as `unrecognized #1a2b3c4d`, a keyed fingerprint of its first line without quoted text, paths, file names, addresses, long words and words with digits: its text is not readable from the index. The same error usually keeps the same name; it gets another one when what differs is left in the line, such as part of a path with a space in it. The key lies in the same file, so whoever has that file can test a guess. To see what such a cause is, read the latest session. Output of `bash` gets no fingerprint: what is kept is how the command ended, or why the call never ran. The status at its end is matched first. Only a result without a known status is matched against the rest: the messages for calls that never ran, and the leading status of a worker's timeout cut before its end. So output that Pi cut off and that imitates one of those is counted as it; other output cut that way shows as cut before the exit status. A tool name that is not a plain name (a model can invent one) is shown as `?`.

Unlike the tool report below, this view is not meant for a public issue: it holds session ids, and fingerprints of your errors. Editing `causes.ts`, as an update of pi-evals may, makes the index anew from the session files at the next read; runs, trials and scores are kept, and so is the key. An update from an older index also rewrites the database file, so nothing of the old index stays in it; while another process is using the database, that happens at a later read. Quit or `/reload` every Pi when you update pi-evals: an older one that is indexing at that moment goes on writing its rows, tool names unchecked, into the new index. Those rows have no cause and later reads do not repair them, so this view stays short of them. While two Pi processes with different cause lists use one database, each read makes the index anew for its own list, and a pass the other overtakes stops with an error.

## Running and cancelling

`/evals benchmark` returns once you approve it. The run goes on in the background, its progress in the status line, and you are told when it ends. `/evals cancel` stops it. One benchmark runs at a time.

A `/reload` keeps a running benchmark going: its usage and result go to the reloaded session. If the reload turned pi-evals off, the benchmark is cancelled after about a minute, unless it ends or you turn pi-evals on again with another `/reload` before that. Quitting Pi, or going to another session, cancels it: Pi waits up to 5 seconds for it to stop its virtual machine and remove its temporary files. A run that needs longer may leave files in the system temp folder and is shown as `interrupted` later.

## Sandbox

A trial's commands run in Gondolin microVMs (small virtual machines): setup, the agent's bash and the checks each in a VM of its own that sees only the trial's clone (writable, its git metadata read-only) and a per-trial scratch directory, none of your home, environment or the host's loopback. Setup gets public HTTP(S) to fetch dependencies, the agent never gets network, and checks get public HTTP(S) only when the task sets `network: true`.

The file tools are confined to the clone on the host. Gondolin needs a Mac with Apple silicon, or 64-bit Intel or AMD Linux with KVM. On first use it builds a guest image with git, ripgrep and fd, fetched from the Alpine mirror, into `pi-durable-shared/gondolin` under `XDG_CACHE_HOME` (`~/.cache` when unset).

Before the host runs git on a trial's clone for the diff summary, it removes every `.git` directory or file inside the tree: git would otherwise enter a repository nested there and run what its configuration says. That repository's files then count as ordinary files; a submodule path stays the commit's entry.

In the teamwork and swarm modes the whole session runs in one VM without network: Pi, the mode's extension, its workers, and the git commands and checks they run. That VM also sees, read-only, the packages of pi-evals, Pi and the extension. It works on its own copy of the git metadata. Your keys stay on your computer: the VM asks for each model request, and pi-evals makes it, only for the config's `model` and `verifierModel`, and counts it toward the budget. The VM gets up to 4 GB of memory.

The checks decide whether a trial passed, and they run outside that VM's reach. The turn count, tool counts, worker metrics and the transcript a judge reads come from the session itself, so an extension you do not trust could falsify them, and with them the turn limit; the budget and the time limit hold either way. A session in such a VM that does not end when it is stopped, at the time limit or otherwise, is killed 20 seconds later; no model request is made for it in that time.

Where a VM cannot start, a run is refused before anything runs or is spent.

A task's `setup` commands run before the agent starts, on the task's pinned commit, with network: they can still fetch and run whatever the repository's own scripts ask for, inside the VM. Do not point a task at a repository whose dependencies you would not install.

## Budget

A suite's limits.maxCostUsd, shared by trials and judges, is enforced before each model request, not only after it:

- The request's input is estimated (Pi's estimate: the last reported token count plus 3.5 characters per token for what follows), raised by 25%, and priced at the model's highest catalog input rate (input, cache read or cache write, over every price tier).
- When that leaves less than 256 output tokens in the remaining budget, the request is not sent and the run stops with status `budget`.
- Otherwise the request's output tokens, thinking included, are capped to what the rest of the budget buys at the highest output rate. A thinking budget is shrunk to half the cap, and under a 2048-token cap the request runs without thinking.

Overshoot that remains, and its bound:

- Input counted higher than the estimate plus 25% (dense text, images, a provider tokenizer far from 3.5 characters per token): the excess input tokens times the input rate.
- 1-hour cache writes, billed at twice the input price: at most one extra input price for those tokens.
- A provider-reported billed cost (OpenRouter) above the catalog price: the difference.
- Providers that enforce a minimum output cap (OpenAI Responses: 16 tokens) stay under the 256-token floor.

So one request can overshoot by about its own input share beyond the estimate. For a model without a catalog price (`allowUnpriced`), nothing is capped.

Requests of teamwork and swarm workers count too, each before it is sent. While requests run side by side, the most each may cost is set aside, and one that no longer fits waits until another has finished. When a trial ends its workers are stopped.

Judge requests are capped the same way, against the same remaining budget, and count toward it even when the answer is not a usable score.

## Tool report without Pi

`tools-report.ts` prints tool statistics without a Pi session. Run it in the installed copy, `~/.pi/agent/git/github.com/minhtri2710/pi-evals`. It uses the Pi you have installed. It reads the sessions folder from `PI_CODING_AGENT_SESSION_DIR` or your own `settings.json`, never from the current folder's `.pi/settings.json`.

```sh
node tools-report.ts --period 7d --format text
```

Options: `--tools a,b`, `--group tool|model|extension|worker`, `--below 5`, `--limit 50`, `--format json|text`.

- `rows`: the rows of `eval_read` view `tools`. `--tools` keeps only the named tools; many rows have no extension receipt (origin unknown), so filter by tool name.
- `commands`: bash calls per command shape, the program basename plus its first word for programs with subcommands (`git diff`, `npm run`, `npx tsc`), from direct bash calls and bash calls inside Code Mode scripts (the call's recorded command). Leading `cd ... &&`, env assignments, quoted text, `$(...)`, comments and heredoc bodies are dropped; anything that is not a plain lowercase name is skipped. Coverage is partial by design: a command run through `bash -c`, `xargs`, `timeout` and the like counts as that wrapper; Code Mode bash calls are read from the call rows a Code Mode result records, not by parsing the script. A call counts once per shape. Each row has `byWorker`: the host that ran the calls (`main`, `pi-orchestrator`, `pi-teamwork`, ...), the same worker names as the tool rows' worker grouping, so a fix can target the host whose prompt drives the pattern. `--limit` caps the rows, not filtered by `--tools`.
- `lowUse`: tools and Code Mode namespaces called fewer than `--below` times (default 5), 0 included. `offered` counts sessions whose tool set added the tool (system messages' `toolsAdded`) or whose Code Mode section listed the namespace (its namespace list, names only; tool descriptions are excluded), with `offeredBy` per host: main, or the worker store that ran it (pi-orchestrator, pi-teamwork, pi-swarm, pi-workflow keep their system messages too). The index has no map from a tool to its namespace, so a namespace's `calls` are those of tools whose name contains the namespace's words in order (split at `-` and `_`: `mcp__semble__search`, `pi-background-wait` for `background`); a namespace whose tools are named otherwise shows 0 calls. `discovered` counts `api("<name>")` and `api({ namespace: "<name>" })` lookups in Code Mode scripts, read from the script with a conservative pattern (query texts and variables are skipped), which separates "never looked" from "looked and did not use". A tool with offered 0 was only seen called, through a namespace. Sessions recorded before Pi wrote system messages into transcripts have no offers.

The output holds numbers and names only, never message text, arguments, paths or tool output, so it can go into a public issue. Exit 2 on bad arguments or a failed index.

## Working on pi-evals

Run `npm install --legacy-peer-deps`, then `npm run typecheck` and `npm test`.
