import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";

/**
 * Why a tool call failed. A cause is a string written in this file, with only integers and words from the lists here
 * filled in, or for a message not listed a keyed fingerprint of its shape: error text is never kept.
 * The index is made anew when this file changes.
 */
export const CAUSES_HASH = createHash("sha256").update(readFileSync(new URL("./causes.ts", import.meta.url))).digest("hex");

export type Fingerprint = (shape: string) => string;
export const fingerprint = (key: string): Fingerprint => (shape) => createHmac("sha256", key).update(shape).digest("hex").slice(0, 8);

/** A message is matched only against the rules of its tool, and a pattern has to fit the whole message. */
type Rule = [tools: RegExp, pattern: RegExp, cause: string | ((found: RegExpExecArray) => string)];

const ANY = /(?:)/, CODEMODE = /^codemode$/, BASH = /^bash$/, FILES = /^(read|edit|write|grep|find|ls)$/, EDIT = /^edit$/, READ = /^read$/;
const PLANNER = /^orchestrator_/, SWARM = /^swarm$/, TEAM = /^teamwork_/, AGENTS = /^(swarm|swarm_read|teamwork_\w+|orchestrator_\w+|project_delegate|run_workflow)$/;
const BACKGROUND = /^pi[-_]background/;

/** Parameter names a validation message may name; any other field is "a field". */
const FIELDS = new Set(("action code command content evidence edits goal group header id items jobId kind label limit mode name names newText offset oldText" +
  " options owner path paths pattern prompt query questions reason role root sources check status stepId steps summary tail task taskId taskStatus tasks" +
  " text timeout timeoutMs title to url view").split(" "));
const TYPE = "(?:string|number|integer|boolean|object|array|null)";
const REASONS: [RegExp, (found: RegExpExecArray) => string][] = [
  [/^(missing|unknown field)$/, (m) => m[1]!],
  [new RegExp(`^expected (${TYPE}), got (${TYPE})$`), (m) => `expected ${m[1]}, got ${m[2]}`],
  [/^expected (at most|at least) (\d+) (characters|items)$/, (m) => `expected ${m[1]} ${m[2]} ${m[3]}`],
  [/^expected (<=|>=) (-?\d+)$/, (m) => `expected ${m[1]} ${m[2]}`],
  [/^expected (?:one of \[.*\]|".*")$/, () => "expected one of the allowed values"],
];
/** The first complaint of a schema validation: its field and rule. */
function invalid(found: RegExpExecArray) {
  const path = found[1]!.split(".").map((part) => /^\d+$/.test(part) ? "N" : part);
  const field = path.every((part) => part === "N" || part === "root" || FIELDS.has(part)) ? path.join(".") : "a field";
  for (const [pattern, reason] of REASONS) {
    const match = pattern.exec(found[2]!);
    if (match) return `invalid arguments: ${field}: ${reason(match)}`;
  }
  return `invalid arguments: ${field}: another rule`;
}

/** Names a script may miss that say something about the sandbox; any other is "a name". */
const GLOBALS = "require|setTimeout|setInterval|process|Buffer|console|fetch|fs|bash|URL|api|tools|module|exports|__dirname";
const SYNTAX = "unexpected end of string|Unexpected string|Unexpected string template|expecting field name|variable name expected|invalid property name" +
  "|invalid number literal|invalid regular expression flags|unexpected line terminator in regexp|invalid increment/decrement operand|invalid first character of private name" +
  "|Octal escape sequences are not allowed in template strings|unsupported keyword: export|unsupported keyword: import|unexpected character|unexpected data at the end" +
  "|Unexpected end of JSON input";

/** Rules for every tool, bash too: the harness, argument validation and the guards' refusals. */
const COMMON: Rule[] = [
  [ANY, /^Validation failed for tool "[^"\n]*":\n  - ([^:\n]+): ([^\n]*)(?:\n  - [^\n]*)*(?:\n\n(?:Received arguments:\n[\s\S]*|[\s\S]*\.\.\.))?$/, invalid],
  [ANY, /^Invalid arguments for tool "[^"\n]*": [\s\S]*$/, "invalid arguments"],
  [ANY, /^Tool [^ \n]+ is not available$/, "tool not available"],
  [ANY, /^Tool "[^"\n]*" is not available: [\s\S]*$/, "tool not available"],
  [ANY, /^Tool [^ \n]+ not found$/, "tool not found"],
  [ANY, /^(?:Tool [^ \n]+ was aborted|Operation aborted|This operation was aborted)$/, "tool call aborted"],
  [ANY, /^Tool [^ \n]+ was interrupted and may have partially run$/, "tool call interrupted"],
  [ANY, /^Signal [^ \n]+ was not built by defineSignal\(\)$/, "signal was not built by defineSignal()"],
  [ANY, /^The user did not allow this command(?: now)? \([^\n]*\)\.(?: It may be allowed later; ask before retrying it\.)?$/, "not allowed by the user"],
  [ANY, /^The user denied this (?:exact )?command for the rest of this session \([^\n]*\)\. Do not retry it; ask the user how to proceed\.$/, "denied by the user for the session"],
  [ANY, /^Nobody answered within \d+ minutes?, so this command \([^\n]{0,500}\) did not run\. [^\n]*$/, "approval not answered in time"],
  [ANY, /^Blocked without a UI to confirm \([^\n]*\)\.$/, "blocked without a UI to confirm"],
  [ANY, /^Tool call blocked: A person denied this command\. Do not run it again unchanged\.$/, "denied by a person"],
  [ANY, /^Orchestrator plan mode is read-only until a plan is recorded with orchestrator_plan\.$/, "plan mode is read-only until a plan is recorded"],
];

/** A harness message naming a tool other than bash: in a bash result, that is command output. */
const ANOTHER_TOOL = /^(?:Validation failed for tool|Invalid arguments for tool|Tool) "(?!bash")/;

const exitCause = (code: number) => Number.isSafeInteger(code) ? "exit code " + code : "exit code too large";

/**
 * bash: how the command ended, the status Pi puts after its output and a blank line. It is matched before every other
 * rule, so output that imitates one earns nothing.
 */
const BASH_ENDINGS: Rule[] = [
  [BASH, /^(?:[\s\S]*\n\n)?Command exited with code (\d+)$/, (m) => exitCause(Number(m[1]))],
  // The second sentence: the shell had ended, what it left in the background wrote on until the timeout.
  [BASH, /^(?:[\s\S]*\n\n)?Command timed out after [\d.]+ seconds(?:\. The shell exited with code \d+ after [\d.]+ seconds, but background processes it started kept writing output until the timeout\.)?$/, "command timed out"],
  [BASH, /^(?:[\s\S]*\n\n)?Command aborted$/, "command aborted"],
  [BASH, /^(?:[\s\S]*\n\n)?Command terminated without an exit code$/, "command ended without an exit code"],
];
/** bash calls that did not get that far. */
const BASH_RULES: Rule[] = [
  [BASH, /^Invalid timeout: [^\n]*$/, "invalid timeout"],
  [BASH, /^Working directory does not exist: [^\n]*\nCannot execute [^\n]*$/, "working directory does not exist"],
  // A worker's script gets the status before the output too, so it outlasts the cut. A whole such text ends with it.
  [BASH, /^(?=[\s\S]{495,}\.\.\.$)Command timed out after [\d.]+ seconds\n/, "command timed out"],
  // Code Mode keeps 500 characters of a nested error: with no receipt, how a long output ended is lost.
  [BASH, /^[\s\S]{495,}\.\.\.$/, "output cut before the exit status"],
];

const RULES: Rule[] = [
  [FILES, /^ENOENT: no such file or directory, \w+ '[^\n]*'$/, "no such file or directory"],
  [FILES, /^EISDIR: illegal operation on a directory, \w+(?: '[^\n]*')?$/, "path is a directory"],
  [FILES, /^(?:EACCES|EPERM): [^\n]*$/, "permission denied"],
  [FILES, /^ENOTDIR: not a directory, \w+ '[^\n]*'$/, "path goes through a file"],
  [/^(write|edit)$/, /^(?:write|edit) is blocked in the PLAN phase: files stay read-only until a plan runs\. [^\n]*$/, "blocked in the plan phase"],
  [/^(write|edit)$/, /^(?:write|edit) is blocked for the planner in the (PLAN|EXECUTE|REVIEW) phase: the executor changes files\. [^\n]*$/, (m) => `blocked for the planner in the ${m[1]} phase`],
  [READ, /^read cut [^\n]+ at \d+ lines\/\d+ bytes, so its text is not the whole file\. [^\n]*$/, "read returned only part of the file"],
  [READ, /^Offset \d+ is beyond end of file \(\d+ lines total\)$/, "offset is beyond end of file"],
  [EDIT, /^Could not find (?:the exact text|edits\[\d+\]) in [^\n]+\. The (?:old text|oldText) must match exactly including all whitespace and newlines\.$/, "old text not found"],
  [EDIT, /^Found \d+ occurrences of (?:the text|edits\[\d+\]) in [^\n]+\. (?:The text|Each oldText) must be unique\. Please provide more context to make it unique\.$/, "old text is not unique"],
  [EDIT, /^edits\[\d+\] and edits\[\d+\] overlap in [^\n]+\. Merge them into one edit or target disjoint regions\.$/, "edits overlap"],
  [EDIT, /^No changes made to [^\n]+\. The replacements? produced identical content\.(?: This might indicate [^\n]*)?$/, "replacement changes nothing"],
  [EDIT, /^(?:edits\[\d+\]\.)?oldText must not be empty in [^\n]+\.$/, "old text is empty"],
  [EDIT, /^Edit tool input is invalid\. edits must contain at least one replacement\.$/, "no replacement given"],
  [EDIT, /^Could not edit file: [^\n]*$/, "file could not be edited"],
  [/^find$/, /^\[fd error\]: regex parse error:\n[\s\S]*$/, "search pattern is not a valid regular expression"],
  [/^find$/, /^\[fd error\]: The search pattern '[^\n]*' contains a path-separation character[\s\S]*$/, "search pattern contains a path separator"],
  [/^find$/, /^\[fd error\]: Search path "[^\n]*" is not a directory\.(?:\n[\s\S]*)?$/, "search path is not a directory"],
  [/^grep$/, /^rg: regex parse error:\n[\s\S]*$/, "search pattern is not a valid regular expression"],
  [/^grep$/, /^rg: [^\n]*No such file or directory \(os error 2\)$/, "no such file or directory"],
  [/^(grep|find)$/, /^Path not found: [^\n]*$/, "no such file or directory"],

  [/^orchestrator_(step|review)$/, /^Step [^\n]{1,300} is not running(?:; the running step is "[^\n]*")?$/, "step is not running"],
  [PLANNER, /^The plan is already executing$/, "the plan is already executing"],
  [PLANNER, /^No step is running; finish the plan or replan$/, "no step is running"],
  [PLANNER, /^Cannot finish until all plan steps are reviewed$/, "plan steps are not all reviewed"],
  [PLANNER, /^The plan can be finished only from its review, after the last step is done\.[\s\S]*$/, "the plan is not at its final review"],
  [PLANNER, /^Nothing to resume: every step is done\.[\s\S]*$/, "nothing to resume"],
  [PLANNER, /^No executor is running[,;] [^\n]*$/, "no executor is running"],
  [AGENTS, /^Model is unknown or unauthenticated: [^\n]*$/, "model is unknown or unauthenticated"],
  [AGENTS, /^Cannot use a settled overlay$/, "cannot use a settled overlay"],
  [AGENTS, /^(?:Role tools|Tools) must be selected from [^\n]*$/, "a tool that cannot be given to a worker"],
  [/^swarm(_read)?$/, /^Worker clients has no entry \d+$/, "worker clients has no entry"],
  [/^swarm_read$/, /^transcript requires an existing worker name$/, "no such worker"],
  [SWARM, /^post requires non-empty text$/, "post requires non-empty text"],
  [SWARM, /^task requires items$/, "task requires items"],
  [SWARM, /^items\[\d+\]\.(owner|title|group) is required for a new task$/, (m) => `a new task needs its ${m[1]}`],
  [SWARM, /^No task [^\n]{0,300} of yours; yours: [^\n]*$/, "not a task of this worker"],
  [SWARM, /^Task [^\n]{1,300} cannot be done before [^\n]+$/, "task is waiting on another task"],
  [SWARM, /^Task [^\n]{1,300} is in group [^\n]{1,300}, which the overview would drop; move it with task first$/, "task would be dropped from the overview"],
  [SWARM, /^Worker name [^\n]{1,300} collides with worker [^\n]{1,300}: @group names must stay unambiguous$/, "worker name collides"],
  [SWARM, /^A pass needs every check to exit 0: [\s\S]*$/, "verify pass with a failing check"],
  [SWARM, /^could not remove the check checkout [^\n]*: Command failed: [\s\S]*$/, "check checkout could not be removed"],
  [SWARM, /^node_modules link [^\n]{1,2000} leads back into [^\n]+, a cycle$/, "node_modules link cycle"],
  [TEAM, /^post needs to and text$/, "post needs to and text"],
  [TEAM, /^No peer is running: [^\n]*$/, "no peer is running"],
  [TEAM, /^Peer [^\n]+ is done; a message reaches a peer only while it runs$/, "peer is done"],
  [TEAM, /^Unknown role "[^\n]*"; define it with teamwork_define_role first$/, "unknown role"],
  [BACKGROUND, /^Background job [^\n]*: job not found(?: \(lost on restart\))?\. [\s\S]*$/, "background job not found (lost on restart)"],
  [/^skill_search$/, /^Unknown or ambiguous skill$/, "unknown or ambiguous skill"],
  [/^vcc_recall$/, /^Search aborted: query exceeded \d+ms\. [^\n]*$/, "search took too long"],
  [/^mcp__/, /^MCP request timed out after \d+ms$/, "MCP request timed out"],
  [/^generate_image$/, /^pi-image\/[^\n]*: fetch failed$/, "image request failed: fetch failed"],

  [CODEMODE, new RegExp(`^SyntaxError: (${SYNTAX})$`), (m) => `syntax error: ${m[1]!.toLowerCase()}`],
  [CODEMODE, /^SyntaxError: [Uu]nexpected token(?: in expression)?:? '[^\n]*'$/, "syntax error: unexpected token"],
  [CODEMODE, /^SyntaxError: Unexpected identifier '[^\n]*'$/, "syntax error: unexpected identifier"],
  [CODEMODE, /^SyntaxError: expecting '([;:,(){}\[\]])'$/, (m) => `syntax error: expecting '${m[1]}'`],
  [CODEMODE, /^SyntaxError: expected '\}' after template expression$/, "syntax error: unfinished template expression"],
  [CODEMODE, new RegExp(`^ReferenceError: (${GLOBALS}) is not defined$`), (m) => `${m[1]} is not defined`],
  [CODEMODE, /^ReferenceError: [^\n]+ is not defined$/, "a name is not defined"],
  [CODEMODE, /^ReferenceError: [^\n]{1,300} is not initialized(?:: the script declares its own [^\n]*)?$/, "a name is used before it is initialized"],
  [CODEMODE, /^ReferenceError: could not load module '[^\n]*'$/, "a module cannot be imported"],
  [CODEMODE, /^TypeError: cannot read property '[^\n]*' of (undefined|null)$/, (m) => `cannot read a property of ${m[1]}`],
  [CODEMODE, /^TypeError: (?:[^\n]+ is )?not a function$/, "not a function"],
  [CODEMODE, /^TypeError: tools\.[^ \n]+ does not exist\. [\s\S]*$/, "tools has no such member"],
  [CODEMODE, /^TypeError: invalid image output\. [^\n]*$/, "invalid image output"],
  [CODEMODE, /^TypeError: image expects a non-empty image URL string, [^\n]*$/, "image() got no image"],
  [CODEMODE, /^RangeError: store is full: [^\n]*$/, "store() is full"],
  [CODEMODE, /^InternalError: (out of memory|stack overflow)$/, (m) => m[1]!],
  [CODEMODE, /^Script timed out: Execution timed out after \d+ ms(?: while waiting for a free codemode worker)?$/, "script timed out"],
  [CODEMODE, /^Script timed out: its deadline passed while it was not running\.$/, "script timed out"],
  [CODEMODE, /^Script aborted: [^\n]*$/, "script aborted"],
  [CODEMODE, /^Script sandbox failed: Failed to load QuickJS: [\s\S]*$/, "sandbox failed to load"],
  [CODEMODE, /^Script sandbox failed: [\s\S]*$/, "sandbox failed"],
  [CODEMODE, /^No codemode worker became free within [\s\S]*$/, "no free codemode worker"],
  [CODEMODE, /^models\.(?:classify|generateImages)\(\) [\s\S]*$/, "models call rejected"],
];

const SCRIPT_ERROR = "\nScript error:\n";
const SCRIPT_SUMMARY = ["\n\nTool calls made before the failure (they are not undone): ", "\n\nNo tool calls were made.", "\n\nThe script did not start."];
/** The error a failed Code Mode result ends with, without its stack and the list of calls; undefined when the output was cut before it. */
function scriptError(text: string) {
  const start = text.lastIndexOf(SCRIPT_ERROR);
  if (start < 0) return undefined;
  const rest = text.slice(start + SCRIPT_ERROR.length);
  const end = Math.max(...SCRIPT_SUMMARY.map((summary) => rest.lastIndexOf(summary)));
  const lines = (end < 0 ? rest : rest.slice(0, end)).split("\n");
  // Line by line: a pattern anchored at the end takes quadratic time on many line breaks.
  while (lines.length > 1 && /^\s+at /.test(lines.at(-1)!)) lines.pop();
  return lines.join("\n");
}

/**
 * The error message of a failed call's text: of a Code Mode result its script error, of bash output that ends in a harness
 * block that block's error line, and without the wrapper of a text that is only such a block.
 */
export function errorMessage(tool: string, text: string) {
  const own = tool === "codemode" && text.startsWith("Script failed\n") ? scriptError(text) : text;
  if (own === undefined) return undefined;
  const trimmed = own.trimEnd();
  const status = tool === "bash" ? /(?:^|\n)<harness>\n(?:\[(?:info|warn)\] [^\n]*\n)*\[error\] ([^\n]*)\n(?:\[(?:info|warn)\] [^\n]*\n)*<\/harness>$/.exec(trimmed) : null;
  if (status) return status[1];
  return /^<harness>\n\[error\] ([\s\S]*)\n<\/harness>$/.exec(trimmed)?.[1] ?? trimmed;
}

/**
 * What is left of a message's first line without quoted text, paths, file names, addresses, and every word that is long or holds a
 * digit (numbers, ids, tokens): the same error with other values has the same shape.
 */
function shapeOf(message: string) {
  const line = message.trimStart().split("\n", 1)[0]!.slice(0, 2000);
  // An apostrophe after a letter (can't) opens no quote.
  return line.replace(/"(?:[^"\\]|\\.)*"|(?<![A-Za-z])'[^']*'|`[^`]*`/g, "Q").split(/\s+/)
    .map((word) => /[/\\@]|\.(?:[cm]?[jt]sx?|json|jsonl|md|txt|log|ya?ml|toml|sqlite|sh|py|rs|go|html|css|env|lock|csv)\W*$/i.test(word) ? "P" : /\d/.test(word) ? "N" : word.length > 24 ? "X" : word)
    .join(" ").trim();
}

/** The cause of a call that ended "error" (message: its error text, or undefined) or "nonzero" (exit: its code). */
export function causeOf(tool: string, outcome: "error" | "nonzero", exit: unknown, message: string | undefined, print: Fingerprint) {
  if (outcome === "nonzero") return exitCause(Number(exit));
  if (message === undefined) return "unrecognized (error cut from the output)";
  const bash = tool === "bash";
  for (const [tools, pattern, cause] of bash ? [...BASH_ENDINGS, ...COMMON, ...BASH_RULES] : [...COMMON, ...RULES]) {
    const found = tools.test(tool) && !(bash && tools === ANY && ANOTHER_TOOL.test(message)) ? pattern.exec(message) : null;
    if (found) return typeof cause === "string" ? cause : cause(found);
  }
  // Command output is not even fingerprinted.
  const shape = bash ? "" : shapeOf(message);
  return shape ? "unrecognized #" + print(shape) : "unrecognized";
}

/**
 * Whether a failed call only passes on a failed call it made: its message, past the error's class name, is that call's
 * whole message. Code Mode keeps 500 characters of a nested error and ends a cut one with "...".
 */
export function relays(message: string | undefined, nested: unknown[]) {
  if (message === undefined) return false;
  const messages = [message, message.replace(/^\w*Error: /, "")];
  return nested.some((error) => {
    if (typeof error !== "string" || !error) return false;
    const whole = error.trimEnd(), cut = whole.length >= 499 && whole.endsWith("...") ? whole.slice(0, -3) : undefined;
    return messages.some((own) => own === whole || (cut !== undefined && own.startsWith(cut)));
  });
}
