import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BENCH_MODES, listSuites, loadSuite, parseScorer, parseSuite, parseTask, swarmBenchmarkConfigs } from "./definitions.ts";
import { digest, parseVerdict } from "./judge.ts";

const SHA = "a".repeat(40);
const taskYaml = `repo: /tmp/repo\ncommit: ${SHA}\nprompt: Fix it\nchecks: [npm test]\n`;

test("a task needs an absolute repo, a full SHA, known tools and no unknown fields", () => {
  const task = parseTask("fix-bug.yaml", taskYaml);
  assert.deepEqual(task, { name: "fix-bug", repo: "/tmp/repo", commit: SHA, prompt: "Fix it", setup: [], checks: ["npm test"], tools: ["read", "bash", "edit", "write", "grep", "find", "ls"], network: false });
  assert.throws(() => parseTask("t.yaml", taskYaml.replace(SHA, "HEAD~1")), /40-character/);
  assert.throws(() => parseTask("t.yaml", taskYaml.replace("/tmp/repo", "repo")), /absolute/);
  assert.throws(() => parseTask("t.yaml", taskYaml + "tools: [read, mcp]\n"), /must be one of/);
  assert.equal(parseTask("t.yaml", taskYaml + "network: true\n").network, true);
  assert.throws(() => parseTask("t.yaml", taskYaml + "network: yes please\n"), /network: must be true or false/);
  assert.throws(() => parseTask("t.yaml", taskYaml + "sandbox: false\n"), /unknown field sandbox/);
  assert.throws(() => parseTask("Bad Name.yaml", taskYaml), /lowercase name/);
});

test("a suite needs configs and a budget; trial count and repetitions are bounded", () => {
  const tasks = new Map([["t", parseTask("t.yaml", taskYaml)]]);
  const base = "configs:\n  - { name: a, model: p/m }\nlimits: { maxCostUsd: 2 }\n";
  const suite = parseSuite("s", base, tasks);
  assert.deepEqual(suite.configs, [{ name: "a", model: "p/m", thinking: "medium" }]);
  assert.deepEqual(suite.limits, { maxCostUsd: 2, maxTurns: 40, trialMinutes: 20, checkMinutes: 10, allowUnpriced: false });
  assert.equal(suite.repetitions, 1);
  assert.throws(() => parseSuite("s", "configs:\n  - { name: a, model: p/m }\n", tasks), /limits: must be a mapping/);
  assert.throws(() => parseSuite("s", base.replace("p/m", "pm"), tasks), /provider\/model/);
  assert.throws(() => parseSuite("s", base + "repetitions: 11\n", tasks), /from 1 to 10/);
  assert.throws(() => parseSuite("s", base + "repetitions: 1.5\n", tasks), /whole numbers/);
  assert.throws(() => parseSuite("s", base + "tasks: [missing]\n", tasks), /no tasks\/missing\.yaml/);
  assert.throws(() => parseSuite("s", "configs:\n  - { name: a, model: p/m }\n  - { name: a, model: p/n }\nlimits: { maxCostUsd: 2 }\n", tasks), /unique/);
  const capped = parseSuite("s", "configs:\n  - { name: a, model: p/m, maxCostUsd: 0.5, maxTokens: 12000 }\n  - { name: b, model: p/m }\nlimits: { maxCostUsd: 2 }\n", tasks);
  assert.deepEqual(capped.configs, [{ name: "a", model: "p/m", thinking: "medium", maxCostUsd: 0.5, maxTokens: 12000 }, { name: "b", model: "p/m", thinking: "medium" }]);
  assert.throws(() => parseSuite("s", "configs:\n  - { name: a, model: p/m, maxCostUsd: 0 }\nlimits: { maxCostUsd: 2 }\n", tasks), /from 0.01 to 1000/);
  assert.throws(() => parseSuite("s", "configs:\n  - { name: a, model: p/m, maxTokens: 1.5 }\nlimits: { maxCostUsd: 2 }\n", tasks), /whole number/);
  const many = new Map(Array.from({ length: 30 }, (_, i) => [`t${i}`, { ...parseTask("t.yaml", taskYaml), name: `t${i}` }]));
  assert.throws(() => parseSuite("s", base.replace("configs:", "repetitions: 7\nconfigs:"), many), /more than 200 trials/);
});

test("a scorer is frontmatter and a rubric", () => {
  assert.deepEqual(parseScorer("correctness.md", "---\ndescription: Did it work\njudge: p/j\n---\nScore 10 when it works.\n"), { name: "correctness", description: "Did it work", judge: "p/j", rubric: "Score 10 when it works." });
  assert.deepEqual(parseScorer("bom.md", "\uFEFF---\ndescription: With BOM\n---\nRubric text.\n"), { name: "bom", description: "With BOM", rubric: "Rubric text." });
  assert.throws(() => parseScorer("x.md", "no frontmatter"), /frontmatter/);
  assert.throws(() => parseScorer("x.md", "---\ndescription: d\n---\n"), /rubric/);
});

test("loadSuite reads a suite with its tasks and scorers and refuses a missing scorer", async () => {
  const root = await mkdtemp(join(tmpdir(), "evals-def-"));
  try {
    await mkdir(join(root, "suites", "s1", "tasks"), { recursive: true });
    await mkdir(join(root, "scorers"));
    await writeFile(join(root, "suites", "s1", "suite.yaml"), "configs: [{ name: a, model: p/m }]\nlimits: { maxCostUsd: 1 }\nscorers: [q]\n");
    await writeFile(join(root, "suites", "s1", "tasks", "t.yaml"), taskYaml);
    await assert.rejects(loadSuite(root, "s1"), /scorer q has no scorers\/q\.md/);
    await writeFile(join(root, "scorers", "q.md"), "---\ndescription: d\n---\nrubric\n");
    const { suite, scorers } = await loadSuite(root, "s1");
    assert.deepEqual([suite.tasks.map((t) => t.name), scorers.map((s) => s.name)], [["t"], ["q"]]);
    assert.deepEqual(await listSuites(root), ["s1"]);
    await assert.rejects(loadSuite(root, "../s1"), /lowercase name/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a verdict is the judge's JSON object with a score from 0 to 10", () => {
  assert.deepEqual(parseVerdict('Here: {"score": 7.5, "rationale": "r", "findings": ["a", 3]}'), { score: 7.5, rationale: "r", findings: ["a"] });
  assert.throws(() => parseVerdict('{"score": 11}'), /0 to 10/);
  assert.throws(() => parseVerdict("no json"), /JSON object/);
});

test("the judge's digest keeps text and tool calls, drops system prompts and thinking, and keeps both ends of a long transcript", () => {
  const messages = [
    { role: "system", content: "SYSTEM SECRET" },
    { role: "user", content: "do it" },
    { role: "assistant", content: [{ type: "thinking", thinking: "THOUGHT" }, { type: "text", text: "ok" }, { type: "toolCall", name: "bash", arguments: { command: "ls" } }] },
    { role: "toolResult", toolName: "bash", isError: true, content: [{ type: "text", text: "boom" }] },
  ];
  const text = digest(messages);
  assert.match(text, /USER: do it[\s\S]*ASSISTANT: ok[\s\S]*CALL bash\(\{"command":"ls"\}\)[\s\S]*RESULT bash \[error\]: boom/);
  assert.doesNotMatch(text, /SYSTEM SECRET|THOUGHT/);
  assert.equal(digest([{ role: "compactionSummary", summary: "read a.ts" }, { role: "branchSummary", summary: "tried b" }]), "SUMMARY OF EARLIER MESSAGES: read a.ts\nSUMMARY OF EARLIER MESSAGES: tried b");
  const odd = { toString: 0, valueOf: 0 };
  assert.match(digest([{ role: "assistant", content: [{ type: "text", text: odd }, { type: "toolCall", name: odd }], stopReason: "error", errorMessage: odd }, { role: "toolResult", toolName: odd, content: [] }]), /ASSISTANT STOPPED: error/, "a value that is not text does not throw");
  const long = digest([{ role: "user", content: "FIRST" }, ...Array.from({ length: 200 }, () => ({ role: "user", content: "x".repeat(1000) })), { role: "user", content: "LAST" }]);
  assert.ok(long.length < 81_000);
  assert.match(long, /^USER: FIRST/);
  assert.match(long, /USER: LAST$/);
});

test("parseSuite validates mode, extensions and verifierModel while staying backward-compatible", () => {
  const tasks = new Map([["t", parseTask("t.yaml", taskYaml)]]);
  assert.deepEqual(BENCH_MODES, ["solo", "teamwork", "swarm", "swarm_evidence", "swarm_verified"]);
  const suite = parseSuite("s", `
configs:
  - name: s1
    model: p/m
    mode: swarm_verified
    extensions: [/abs/pi-swarm/index.ts, /abs/pi-swarm/index.ts]
    verifierModel: p/v
limits: { maxCostUsd: 5 }
`, tasks);
  assert.deepEqual(suite.configs, [{ name: "s1", model: "p/m", thinking: "medium", mode: "swarm_verified", extensions: ["/abs/pi-swarm/index.ts"], verifierModel: "p/v" }]);
  assert.throws(() => parseSuite("s", "configs: [{ name: a, model: p/m, mode: bad }]\nlimits: { maxCostUsd: 1 }\n", tasks), /must be one of solo, teamwork, swarm, swarm_evidence, swarm_verified/);
  assert.throws(() => parseSuite("s", "configs: [{ name: a, model: p/m, verifierModel: bad }]\nlimits: { maxCostUsd: 1 }\n", tasks), /provider\/model/);
  assert.throws(() => parseSuite("s", "configs: [{ name: a, model: p/m, extensions: [\"\"] }]\nlimits: { maxCostUsd: 1 }\n", tasks), /non-empty string/);
});

test("swarmBenchmarkConfigs builds canonical A-F configs", () => {
  const configs = swarmBenchmarkConfigs("p/main", "high", {
    matchedMaxTokens: 50_000,
    matchedMaxCostUsd: 1.5,
    teamworkExtension: "/ext/teamwork.ts",
    swarmExtension: "/ext/swarm.ts",
    verifierModel: "p/ver",
  });
  assert.deepEqual(configs.map((c) => [c.name, c.mode]), [
    ["a-solo", "solo"],
    ["b-solo-budget", "solo"],
    ["c-teamwork", "teamwork"],
    ["d-swarm", "swarm"],
    ["e-swarm-evidence", "swarm_evidence"],
    ["f-swarm-verified", "swarm_verified"],
  ]);
  assert.equal(configs[1]!.maxTokens, 50_000);
  assert.equal(configs[1]!.maxCostUsd, 1.5);
  assert.deepEqual(configs[2]!.extensions, ["/ext/teamwork.ts"]);
  assert.deepEqual(configs[3]!.extensions, ["/ext/swarm.ts"]);
  assert.deepEqual(configs[4]!.extensions, ["/ext/swarm.ts"]);
  assert.deepEqual(configs[5]!.extensions, ["/ext/swarm.ts"]);
  assert.equal(configs[5]!.verifierModel, "p/ver");
  assert.equal(configs[0]!.thinking, "high");
  assert.throws(() => swarmBenchmarkConfigs("bad"), /provider\/model/);
  assert.throws(() => swarmBenchmarkConfigs("p/main", "low", { verifierModel: "bad" }), /provider\/model/);
});
