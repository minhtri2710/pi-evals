# pi-evals

pi-evals shows what your Pi sessions cost and how well they went, and lets you compare models on tasks from your own projects.

![The dashboard: sessions, estimated cost and errors, with tokens used by each model (invented data)](docs/images/dashboard.png)

## What you can do with it

- **See your usage.** Estimated cost, tokens and tool errors by model, across all sessions.
- **Find weak spots.** Which tools fail or are slow, why they fail, and which skills get loaded.
- **Get a second opinion.** A model you choose, the *judge*, scores a session against your checklist.
- **Compare models fairly.** A *benchmark* gives each model the same task on a copy of your project, then runs your tests.

## Install

You need Pi 1.11 or newer, Node 22.19 or newer, and a model you are signed in to.

```sh
pi install https://github.com/minhtri2710/pi-evals
```

Then turn on Pi's code mode, which the model uses to reach the pi-evals tools (the `/evals` command works without it). Code mode lets the model call tools from short scripts, and it is off by default. Add this to `~/.pi/agent/settings.json`, or add `"+codemode"` to the list if you already have one:

```json
{ "defaultTools": ["+codemode"] }
```

Restart Pi.

## First look

```text
/evals dashboard 30d
```

Use the left and right arrows to change views and Esc to close. `/evals summary` prints the same kind of totals as text.

## Commands

| Type | What it does |
| --- | --- |
| `/evals summary 7d` | Totals for the last seven days |
| `/evals tools`, `skills`, `sessions` | Details by tool, skill or session |
| `/evals errors 7d` | The most common errors by cause, without their text |
| `/evals score <name>` | Score the current session with your checklist |
| `/evals benchmark <name>` | Run a benchmark |
| `/evals runs`, `/evals compare <run>` | Past runs and their comparison |
| `/evals cancel` | Stop a running benchmark |

A period is written like `24h`, `7d`, `4w` or `all`; without one you get 30 days.

## Good to know

- **Reading is free.** Scores and benchmarks spend model tokens, and Pi asks you first.
- **Costs are estimates.**
- **Scoring sends the session's conversation to the judge model.**
- **Benchmarks run commands in a small virtual machine**, which needs a Mac with Apple silicon, or 64-bit Intel or AMD Linux with KVM. Where it cannot start, the benchmark is refused. Its first start downloads and builds an image.
- **A benchmark stops at the budget you set**, though one request can go slightly over.

How to write a checklist or a benchmark, and how the budget and isolation work, are in the [reference](docs/reference.md).
