import assert from "node:assert/strict";
import { test } from "node:test";
import { Sandbox } from "@minhtri2710/pi-durable-shared/sandbox";
import { runGuestSession } from "./guest-session.ts";

test("a guest's value that has no string form is recorded or refused, and does not end the session", async (t) => {
  const odd = { toString: 1, valueOf: 1 };
  const replies: any[] = [], turns: unknown[] = [];
  const lines = [
    { type: "request", id: 1, provider: odd, model: odd, context: { messages: [] }, options: {} },
    { type: "turn", stopReason: odd, error: odd },
    { type: "end", metrics: {}, error: odd },
  ];
  t.mock.method(Sandbox.prototype, "run", async () => ({ code: 0, output: "", timedOut: false }));
  t.mock.method(Sandbox.prototype, "close", async () => {});
  t.mock.method(Sandbox.prototype, "start", async () => ({
    write: async (line: string) => { const message = JSON.parse(line); if (message.type === "reply") replies.push(message); },
    lines: (async function* () { for (const line of lines) yield JSON.stringify(line); })(),
    ended: Promise.resolve({ code: 0, stderr: "" }),
  }));
  const outcome = await runGuestSession({
    workspace: { work: "/unused" } as any, runtime: {} as any, models: [{ provider: "p", id: "m", api: "openai-completions" } as any], extensions: [],
    prompt: "p", instructions: "", tools: [], thinking: "off", onTurn: (...turn) => turns.push(turn), onTool: () => {}, stop: new AbortController().signal,
  });
  const shown = JSON.stringify(odd);
  assert.match(replies[0].message.errorMessage, /is not a model of this config/);
  assert.deepEqual(turns, [[shown, shown]]);
  assert.equal(outcome.error, shown);
});
