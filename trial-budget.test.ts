import assert from "node:assert/strict";
import { test } from "node:test";
import { type AssistantMessage, createAssistantMessageEventStream, fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { budgetedRuntime } from "./trial-budget.ts";

const model = { id: "m", provider: "p", api: "faux", maxTokens: 1000, contextWindow: 100_000, cost: { input: 0, output: 1000, cacheRead: 0, cacheWrite: 0 } } as any;
const context = { messages: [] } as any;

/** A runtime whose requests end when the test says, each costing `cost` dollars, with a budget of `limit`. A whole request may cost $1. */
function setup(limit: number, cost: number) {
  const sent: { cap: number; finish: () => void }[] = [], refused: string[] = [];
  let left = limit, stop: string | undefined;
  const streamSimple = (_model: unknown, _context: unknown, options: any) => {
    const out = createAssistantMessageEventStream(), done = fauxAssistantMessage("ok");
    const message: AssistantMessage = { ...done, usage: { ...done.usage, cost: { ...done.usage.cost, total: cost } } };
    sent.push({ cap: options.maxTokens, finish: () => { out.push({ type: "done", reason: "stop", message }); out.end(message); } });
    return out;
  };
  const runtime = budgetedRuntime({ streamSimple, getModel: () => model } as unknown as ModelRuntime, { remaining: () => left, stopped: () => stop, settled: (_model, message) => { left -= message.usage.cost.total; }, refused: (reason) => refused.push(reason) });
  return { runtime, sent, refused, left: () => left, stop: (reason: string) => { stop = reason; } };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

test("requests side by side never may cost more than the budget together: one that does not fit waits for another to end", async () => {
  const s = setup(2.5, 0.2);
  const all = [1, 2, 3].map(() => s.runtime.completeSimple(model, context));
  await settle();
  assert.deepEqual(s.sent.map((item) => item.cap), [1000, 1000], "$2 of $2.5 set aside, so the third waits instead of being cut or refused");
  s.sent[0]!.finish();
  await settle();
  assert.equal(s.sent.length, 3, "the first cost $0.2, which leaves room for the third");
  s.sent[1]!.finish(); s.sent[2]!.finish();
  assert.deepEqual((await Promise.all(all)).map((message) => message.stopReason), ["stop", "stop", "stop"]);
  assert.equal(Number(s.left().toFixed(2)), 1.9);
  assert.deepEqual(s.refused, []);
});

test("a request alone is cut to what is left, one that cannot fit is refused unsent, and after the stop none is sent", async () => {
  const s = setup(0.5, 0.4);
  const first = s.runtime.completeSimple(model, context);
  await settle();
  assert.equal(s.sent[0]!.cap, 500);
  s.sent[0]!.finish();
  await first;
  const second = await s.runtime.completeSimple(model, context);
  assert.equal(second.stopReason, "error");
  assert.match(second.errorMessage!, /leaves no room for an answer/);
  assert.equal(s.refused.length, 1);
  s.stop("the trial stopped (budget)");
  assert.equal((await s.runtime.completeSimple(model, context)).errorMessage, "the trial stopped (budget)");
  assert.equal(s.sent.length, 1);
  assert.equal(s.refused.length, 1, "the stop is not a refusal of its own");
  assert.equal(s.runtime.getModel("p", "m"), model, "everything else is the runtime's");
});
