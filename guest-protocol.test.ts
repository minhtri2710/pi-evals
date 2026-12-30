import assert from "node:assert/strict";
import { test } from "node:test";
import { capRequest } from "@minhtri2710/pi-durable-shared/budget";
import { heldBytes, requestContext, requestOptions, weighed } from "./guest-protocol.ts";

const model = { id: "m", provider: "p", api: "openai-completions", maxTokens: 64_000, contextWindow: 200_000, cost: { input: 1, output: 10, cacheRead: 0, cacheWrite: 0 } } as any;
const accept = (context: unknown, api = model.api) => requestContext(context, { api });
const usage = (over: object) => ({ input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1, ...over });
const ask = (over: object, text: unknown = "x".repeat(35_000)) => ({ messages: [{ role: "user", content: [{ type: "text", text }], timestamp: 1 }, { role: "assistant", content: [], usage: usage(over), timestamp: 2 }] });

test("a guest's request keeps no address, credential or body override of its own, and no value that breaks its output limit", () => {
  assert.deepEqual(requestOptions({ maxTokens: -1, temperature: 0, reasoning: "low", samplingParams: { model: "other" }, apiKey: "k", headers: {}, baseUrl: "http://x" }), { temperature: 0, reasoning: "low" });
  for (const options of [{ reasoning: "endless" }, { reasoning: "high", thinkingBudgets: { high: -1e9 } }, { maxTokens: "9 " }, { maxTokens: 1e9 }]) {
    const capped = capRequest(model, weighed(accept(ask({}))), requestOptions(options), 0.2) as any;
    assert.ok(capped.options.maxTokens > 0 && capped.options.maxTokens * 10 / 1e6 <= 0.2, JSON.stringify([options, capped]));
  }
});

test("a guest's messages reach the provider as they are unless their size is no number, and the budget weighs all their text", () => {
  const context = accept({ systemPrompt: "beside", tools: [], ...ask({}) });
  assert.deepEqual(context, ask({}));
  for (const over of [{ totalTokens: "5 " }, { totalTokens: ["5 "] }, { totalTokens: 0, input: "5 " }, { output: -1 }, { cacheRead: null }]) assert.equal((accept(ask(over)).messages[1] as any).usage.totalTokens, 0, JSON.stringify(over));
  assert.equal((accept({ messages: [{ role: "assistant", content: [], timestamp: 1 }] }).messages[0] as any).usage.totalTokens, 0);
  for (const bad of [null, "x", {}, { messages: "x" }]) assert.throws(() => accept(bad), /no messages/);
  for (const bad of [ask({}, {}), ask({}, null), { messages: [null] }]) assert.throws(() => accept(bad));
  const signed = { messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "", thinkingSignature: "s".repeat(350_000) }], usage: usage({}), timestamp: 1 }] };
  const cost = (of: any) => (capRequest(model, weighed(accept(of)), { maxTokens: 256 }, 100) as any).maxCostUsd;
  assert.ok(cost(ask({})) > 0.0125, "a small reported usage does not make a long text cheap");
  assert.ok(cost(signed) > 0.125, "text in an uncounted field is counted");
  const image = (size: number) => ({ messages: [{ role: "user", content: [{ type: "image", mimeType: "image/png", data: "a".repeat(size) }], timestamp: 1 }] });
  assert.equal(cost(image(10)), cost(image(1e6)));
  for (const mimeType of ["text/plain", "application/pdf", "image/png; x", ["image/png"], undefined]) for (const role of ["user", "toolResult"]) assert.throws(() => accept({ messages: [{ role, toolCallId: "1", isError: false, content: [{ type: "image", mimeType, data: "eA==" }], timestamp: 1 }] }), /unknown type/);
  for (const [role, type] of [["user", "file"], ["user", "toolCall"], ["toolResult", "document"], ["assistant", "image"], ["system", "image"], ["developer", "text"], ["constructor", "text"]]) assert.throws(() => accept({ messages: [{ role, toolCallId: "1", isError: false, content: [{ type, mimeType: "image/png", data: "eA==", text: "x" }], usage: usage({}), timestamp: 1 }] }), /unknown (type|role)/, `${role} ${type}`);
  assert.throws(() => accept({ messages: [{ role: "user", content: { type: "file" }, timestamp: 1 }] }), /unknown type/);
  const posing = { type: "image", data: "x".repeat(350_000) };
  for (const message of [
    { role: "assistant", content: [{ type: "toolCall", id: "1", name: "t", arguments: { posing } }], usage: usage({}), timestamp: 1 },
    { role: "system", content: "", toolsAdded: [{ name: "t", description: "", parameters: { posing } }], timestamp: 1 },
  ]) assert.ok(cost({ messages: [message] }) > 0.125, "text that calls itself an image is counted");
});

test("a thinking signature carries nothing but reasoning into a Responses request, and repeated tool names are weighed and bounded", () => {
  const thought = (thinkingSignature: string, api = "openai-responses") => ({ messages: [{ role: "assistant", api, content: [{ type: "thinking", thinking: "", thinkingSignature }], usage: usage({}), timestamp: 1 }] });
  for (const item of ['{"type":"message","role":"user","content":[{"type":"input_file","file_url":"https://x.test"}]}', '[{"type":"reasoning"}]', "null", "signature"]) assert.throws(() => accept(thought(item), "openai-responses"), /not reasoning/, item);
  accept(thought('{"type":"reasoning","id":"rs_1"}'), "openai-responses");
  accept(thought("signature", "anthropic-messages"), "openai-responses");
  const tools = (names: number, additions: number) => ({ messages: [{ role: "system", content: "", toolsRemoved: Array.from({ length: names }, (_, i) => ({ name: `removed_${i}` })), timestamp: 1 }, ...Array.from({ length: additions }, (_, i) => ({ role: "system", content: "", toolsAdded: [{ name: `t${i}`, description: "", parameters: {} }], timestamp: 1 }))] });
  assert.ok((weighed(accept(tools(200, 200))).messages[0] as any).content.length > 200 * 200 * 10);
  assert.throws(() => accept(tools(12_000, 6_000)), /too often/);
  const system = (over: object) => ({ messages: [{ role: "system", content: "", timestamp: 1, ...over }] });
  for (const over of [{ toolsRemoved: [{ name: ["n"] }] }, { toolsAdded: [{ name: {} }] }, { toolsAdded: [{}] }, { toolsRemoved: { length: 1 } }, { sections: { a: ["x"] } }, { sections: "text" }, { sections: ["x"] }]) assert.throws(() => accept(system(over)), /malformed/, JSON.stringify(over));
  for (const block of [{ type: "toolCall", id: ["1"], name: "t", arguments: {} }, { type: "thinking", thinking: "", thinkingSignature: { type: "reasoning" } }, { type: "text", text: ["x"] }]) assert.throws(() => accept({ messages: [{ role: "assistant", content: [block], usage: usage({}), timestamp: 1 }] }), /malformed/, JSON.stringify(block));
  const names = Array.from({ length: 40_000 }, (_, i) => ({ name: `n${i}`, description: "", parameters: {} })), started = process.cpuUsage();
  accept(system({ toolsAdded: names, toolsRemoved: names.map(({ name }) => ({ name })) }));
  // CPU time: a busy machine stretches the wall clock, not the work one pass takes.
  assert.ok(process.cpuUsage(started).user < 2_000_000, "a long tool list is read in one pass");
});

test("a line of many small values is reckoned at what they take in memory, not at its length", () => {
  assert.ok(heldBytes(`[${"{},".repeat(1e6)}{}]`) > 100e6);
  assert.ok(heldBytes(JSON.stringify({ text: "const a = b;\\n".repeat(300_000) })) < 64e6, "a long honest text stays far below the limit");
});
