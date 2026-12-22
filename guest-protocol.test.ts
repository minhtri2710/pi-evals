import assert from "node:assert/strict";
import { test } from "node:test";
import { requestContext, requestOptions } from "./guest-protocol.ts";

test("a guest's request keeps no address, credential, body override or usage of its own", () => {
  assert.deepEqual(requestOptions({ maxTokens: -1, temperature: 0, reasoning: "low", samplingParams: { model: "other" }, apiKey: "k", headers: {}, baseUrl: "http://x" }), { temperature: 0, reasoning: "low" });
  const context = requestContext({ systemPrompt: "beside", tools: [], messages: [{ role: "user", content: "hi", timestamp: 1 }, { role: "assistant", content: [], usage: { input: 1, totalTokens: 1 } }] });
  assert.deepEqual(Object.keys(context), ["messages"]);
  assert.equal((context.messages[1] as { usage: { totalTokens: number } }).usage.totalTokens, 0);
  for (const bad of [null, "x", {}, { messages: "x" }]) assert.throws(() => requestContext(bad), /no messages/);
});
