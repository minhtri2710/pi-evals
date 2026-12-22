import assert from "node:assert/strict";
import { test } from "node:test";
import { requestContext, requestOptions, withoutUsage } from "./guest-protocol.ts";

test("a guest's request keeps no address, credential, or body override of its own, and the budget does not believe its usage", () => {
  assert.deepEqual(requestOptions({ maxTokens: -1, temperature: 0, reasoning: "low", samplingParams: { model: "other" }, apiKey: "k", headers: {}, baseUrl: "http://x" }), { temperature: 0, reasoning: "low" });
  const context = requestContext({ systemPrompt: "beside", tools: [], messages: [{ role: "user", content: "hi", timestamp: 1 }, { role: "assistant", content: [], usage: { input: 1, totalTokens: 1 } }] });
  assert.deepEqual(Object.keys(context), ["messages"]);
  const total = (of: typeof context) => (of.messages[1] as { usage: { totalTokens: number } }).usage.totalTokens;
  assert.deepEqual([total(withoutUsage(context)), total(context)], [0, 1], "only the budget's view loses the usage");
  for (const bad of [null, "x", {}, { messages: "x" }]) assert.throws(() => requestContext(bad), /no messages/);
});
