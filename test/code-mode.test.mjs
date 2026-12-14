import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toResponsesRequest, withoutBridgeBlocks } from '../dist/translate.js';
import { codeModeApplies, codeModeTools, collapseScripts, scriptPlan, stepBlocks, ScriptMarks, IMAGE_PLACEHOLDER, SCRIPT_LIMITS } from '../dist/code-mode.js';
import { Sandbox } from '../dist/sandbox.js';

/**
 * GPT Code Mode as the history sees it: what the gateway records for a script, and the view GPT gets back. The
 * blocks are built with the same functions the gateway uses; the sandbox runs only in the tests at the end.
 */

const marks = new ScriptMarks(Buffer.alloc(32, 7));
const options = { model: 'gpt-5.6-sol', sessionId: 'session-1', codeMode: marks };
const tools = [
  { name: 'Read', description: 'Reads a file from the local filesystem. More detail follows.', input_schema: { type: 'object', properties: { file_path: { type: 'string' }, limit: { type: 'number' } }, required: ['file_path'] } },
  { name: 'Grep', description: 'Searches file contents.', input_schema: { type: 'object', properties: { pattern: { type: 'string' }, output_mode: { enum: ['content', 'files_with_matches'] } }, required: ['pattern'] } },
  { name: 'AskUserQuestion', description: 'Asks the user.', input_schema: { type: 'object', properties: { questions: { type: 'array', items: { type: 'object', properties: { question: { type: 'string' } } } } } } },
  { name: 'mcp__docs__search-pages', description: 'Search docs', input_schema: { type: 'object', properties: { q: { type: 'string' } } } },
];
const code = "const [a, b] = await Promise.all([tools.Read({file_path: 'a'}), tools.Read({file_path: 'b'})]);\nreturn await tools.Grep({pattern: a + b});";
const call = 'call_repl_1';
const reasoning = { type: 'thinking', thinking: 'Plan', signature: 'claudapter-reasoning:v1:gpt-5.6-sol:enc-1' };
const interrupted = (token, ...calls) => ({ status: 'interrupted', token: { name: token }, calls: calls.map(([interruptionId, tool, input]) => ({ interruptionId, tool, input })) });
const answers = (blocks, text = id => 'result of ' + id) => ({ role: 'user', content: blocks.filter(block => block.type === 'tool_use').map(block => ({ type: 'tool_result', tool_use_id: block.id, content: text(block.id) })) });
const output = 'Return value:\nmatch';

/** A conversation through one script: two parallel reads, then a grep, each step answered by Claude Code. */
function scriptConversation() {
  const messages = [{ role: 'user', content: 'Find it.' }, { role: 'system', content: 'Session hook context.' }];
  const step1 = stepBlocks(marks, { call, step: 1, code, prompt: 'prompt-1' }, interrupted('token-1', ['interrupt-1', 'Read', { file_path: 'a' }], ['interrupt-2', 'Read', { file_path: 'b' }]));
  messages.push({ role: 'assistant', content: [reasoning, { type: 'text', text: 'Looking.' }, ...step1] }, answers(step1), { role: 'system', content: 'PostToolUse hook context 1' });
  const step2 = stepBlocks(marks, { call, step: 2, prompt: 'prompt-1' }, interrupted('token-2', ['interrupt-3', 'Grep', { pattern: 'ab' }]));
  messages.push({ role: 'assistant', content: step2 }, answers(step2), { role: 'system', content: 'PostToolUse hook context 2' });
  return messages;
}
const result = stepBlocks(marks, { call, step: 3 }, { status: 'completed', output });

test('Code Mode offers the direct tools plus one REPL tool, with a signature for every tool', () => {
  const offered = codeModeTools(tools);
  assert.deepEqual(offered.map(tool => tool.name), ['AskUserQuestion', 'REPL']);
  const description = offered[1].description;
  assert.match(description, /tools\.Read\(input: \{ file_path: string; limit\?: number \}\): Promise<string> \/\/ Reads a file from the local filesystem\.$/m);
  assert.match(description, /tools\.Grep\(input: \{ pattern: string; output_mode\?: "content" \| "files_with_matches" \}\)/);
  assert.match(description, /tools\.AskUserQuestion\(input: \{ questions\?: object\[\] \}\)/);
  assert.match(description, /tools\["mcp__docs__search-pages"\]\(input: \{ q\?: string \}\)/);
  assert.match(description, /Also offered as direct tools: AskUserQuestion\./);
  assert.doesNotMatch(description, /More detail follows/, 'only the first sentence of a description goes into the signature list');
  assert.deepEqual(offered[1].input_schema.required, ['code']);
  assert.match(description, /The script runs again from its start after each round of tool calls, so computation before them counts again/);
});

test('in Code Mode GPT gets one call per turn, and a forced tool call or a REPL tool of its own turns Code Mode off', () => {
  const request = toResponsesRequest({ messages: [{ role: 'user', content: 'x' }], tools }, options);
  assert.deepEqual(request.tools.map(tool => tool.name), ['AskUserQuestion', 'REPL']);
  assert.equal(request.parallel_tool_calls, false);
  assert.equal(codeModeApplies({ tool_choice: { type: 'tool', name: 'Read' } }, tools), false);
  assert.equal(codeModeApplies({}, [...tools, { name: 'REPL' }]), false);
  assert.equal(codeModeApplies({}, []), false);
  assert.equal(codeModeApplies({ tool_choice: { type: 'any' } }, tools), false);
  assert.equal(codeModeApplies({ tool_choice: { type: 'auto' } }, tools), true);
});

test('a script collapses into the REPL call GPT made and the output it got; its tool traffic disappears', () => {
  const view = toResponsesRequest({ system: 'Base.', messages: [...scriptConversation(), { role: 'assistant', content: result }], tools }, options);
  const shape = view.input.map(item => item.type === 'message' ? item.role : item.type);
  assert.deepEqual(shape, ['developer', 'user', 'developer', 'reasoning', 'assistant', 'function_call', 'function_call_output', 'developer', 'developer']);
  const repl = view.input[5];
  assert.deepEqual([repl.name, repl.call_id, JSON.parse(repl.arguments).code], ['REPL', call, code]);
  assert.deepEqual(view.input[6], { type: 'function_call_output', call_id: call, output });
  assert.deepEqual(view.input.slice(7).map(item => item.content[0].text), ['PostToolUse hook context 1', 'PostToolUse hook context 2']);
  assert.ok(!JSON.stringify(view.input).includes('token-'), 'continuations never reach GPT');
});

test('the history only ever appends across GPT calls through a multi-step script', () => {
  const messages = scriptConversation();
  const before = toResponsesRequest({ system: 'Base.', messages: messages.slice(0, 2), tools }, options);
  // The gateway asks GPT to continue with the result marks the response is about to start with.
  const live = toResponsesRequest({ system: 'Base.', messages: [...messages, { role: 'assistant', content: result }], tools }, options);
  const answered = [...messages, { role: 'assistant', content: [...result, { type: 'text', text: 'Found it.' }] }, { role: 'user', content: 'Thanks. More?' }];
  const after = toResponsesRequest({ system: 'Base.', messages: answered, tools }, options);
  for (const [earlier, later] of [[before, live], [live, after]]) {
    assert.deepEqual(later.tools, earlier.tools);
    assert.deepEqual(later.input.slice(0, earlier.input.length), earlier.input);
  }
  assert.equal(after.input.length, live.input.length + 2);
});

test('a script that finished without tool calls is answered inside the same assistant message', () => {
  const start = [{ type: 'text', text: 'Computing.' }, ...stepBlocks(marks, { call, step: 1, code: 'return 6 * 7' }, { status: 'completed', output: 'Return value:\n42' })];
  const live = toResponsesRequest({ messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: start }], tools }, options);
  const stored = toResponsesRequest({ messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: [...start, { type: 'text', text: '42.' }] }, { role: 'user', content: 'ok' }], tools }, options);
  assert.deepEqual(live.input.map(item => item.type), ['message', 'message', 'function_call', 'function_call_output']);
  assert.deepEqual(stored.input.slice(0, live.input.length), live.input);
  assert.deepEqual(stored.input.slice(live.input.length).map(item => [item.role, item.content[0].text]), [['assistant', '42.'], ['user', 'ok']]);
});

test('a REPL call next to a direct call gets its output in call order beside the direct result', () => {
  const step1 = stepBlocks(marks, { call, step: 1, code }, interrupted('token-1', ['interrupt-1', 'Read', { file_path: 'a' }]));
  const question = { type: 'tool_use', id: 'call_ask', name: 'AskUserQuestion', input: { questions: [] } };
  const messages = [{ role: 'user', content: 'x' }, { role: 'assistant', content: [question, ...step1] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: step1[1].id, content: 'a' }, { type: 'tool_result', tool_use_id: 'call_ask', content: 'yes' }] },
    { role: 'assistant', content: result }];
  const view = toResponsesRequest({ messages, tools }, options);
  assert.deepEqual(view.input.map(item => item.call_id ?? item.type), ['message', 'call_ask', call, 'call_ask', call]);
});

test('a script continues only while Claude Code answers its step within the same prompt', () => {
  const messages = scriptConversation().slice(0, -3);
  const plan = scriptPlan(messages, marks, 'prompt-1');
  assert.deepEqual(plan.live.map(script => [script.call, script.step, script.tokens.map(token => token.name), script.code]), [[call, 2, ['token-1'], code]]);
  assert.deepEqual(plan.live[0].resolutions.map(r => r.value), messages[3].content.map(block => block.content));
  assert.deepEqual(plan.abandoned, []);
  assert.equal(scriptPlan(messages, marks, undefined).live.length, 1, 'without prompt IDs the structure decides');
  const moved = scriptPlan(messages, marks, 'prompt-2');
  assert.deepEqual(moved.live, []);
  assert.match(moved.abandoned[0].output, /did not finish.*Read \(done\), Read \(done\)/);
  const interruptedTurn = [...messages, { role: 'user', content: 'Stop, do something else.' }];
  assert.deepEqual(scriptPlan(interruptedTurn, marks, 'prompt-1').live, []);
});

test('a rejected or failed call reaches the script as an error and an image as a placeholder', () => {
  const step1 = stepBlocks(marks, { call, step: 1, code }, interrupted('token-1', ['interrupt-1', 'Read', { file_path: 'a' }], ['interrupt-2', 'Read', { file_path: 'shot.png' }]));
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };
  const messages = [{ role: 'user', content: 'x' }, { role: 'assistant', content: step1 }, { role: 'user', content: [
    { type: 'tool_result', tool_use_id: step1[1].id, is_error: true, content: 'The user doesn\'t want to proceed with this tool use.' },
    { type: 'tool_result', tool_use_id: step1[2].id, content: [{ type: 'text', text: 'Screenshot' }, image] },
  ] }];
  const [live] = scriptPlan(messages, marks).live;
  assert.deepEqual(live.resolutions.map(r => r.value), [{ error: 'The user doesn\'t want to proceed with this tool use.' }, 'Screenshot\n' + IMAGE_PLACEHOLDER]);
  assert.deepEqual([...live.results.values()], live.resolutions.map(r => r.value), 'the step records refer to rejected results too');
});

test('an abandoned script keeps the output the gateway recorded for it', () => {
  const messages = scriptConversation().slice(0, -3);
  const [abandoned] = scriptPlan(messages, marks, 'prompt-2').abandoned;
  const next = [...messages, { role: 'user', content: 'Something else.' }];
  const view = toResponsesRequest({ messages: [...next, { role: 'assistant', content: [marks.block(abandoned), { type: 'text', text: 'Sure.' }] }], tools }, options);
  const outputItem = view.input.find(item => item.type === 'function_call_output');
  assert.equal(outputItem.output, abandoned.output);
  assert.deepEqual(scriptPlan([...next, { role: 'assistant', content: [marks.block(abandoned)] }], marks, 'prompt-2').abandoned, [], 'a recorded script is not abandoned twice');
});

test('other providers and Code Mode off see the script as plain tool calls, never its marks', () => {
  const messages = [...scriptConversation(), { role: 'assistant', content: [...result, { type: 'text', text: 'Found it.' }] }];
  const plain = withoutBridgeBlocks({ messages });
  const blocks = plain.messages.flatMap(message => Array.isArray(message.content) ? message.content : []);
  assert.ok(!blocks.some(block => block.type === 'thinking'));
  assert.deepEqual(blocks.filter(block => block.type === 'tool_use').map(block => block.name), ['Read', 'Read', 'Grep']);
  assert.equal(blocks.filter(block => block.type === 'tool_result').length, 3);
  const off = toResponsesRequest({ messages, tools }, { ...options, codeMode: undefined });
  assert.deepEqual(off.input.filter(item => item.type === 'function_call').map(item => item.name), ['Read', 'Read', 'Grep']);
  assert.ok(!JSON.stringify(off.input).includes('REPL script'), 'marks are not passed on as reasoning summaries');
  assert.deepEqual(collapseScripts([{ role: 'user', content: 'plain' }], marks), [{ role: 'user', content: 'plain' }]);
});

test('the sandbox writes nothing into the terminal Claude Code shares', async () => {
  const probe = "const { Sandbox } = await import(process.argv[1]);"
    + "const outcome = await new Sandbox(process.argv[2]).run({ call: 'call_1', code: 'globalThis.console.log(\"LEAK\"); console.log(\"kept\"); return 1' }, []);"
    + "process.stderr.write(JSON.stringify(outcome));";
  const home = mkdtempSync(join(tmpdir(), 'claudapter-sandbox-'));
  const { stdout, stderr } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', probe, new URL('../dist/sandbox.js', import.meta.url).href, join(home, 'code-mode.key')]);
  assert.equal(stdout, '');
  assert.doesNotMatch(stderr, /ExperimentalWarning/);
  assert.equal(JSON.parse(stderr).output, 'Console output:\nkept\n\nReturn value:\n1');
});

test('a script that computes past its CPU budget is stopped with the reason', async () => {
  const home = mkdtempSync(join(tmpdir(), 'claudapter-sandbox-'));
  const sandbox = new Sandbox(join(home, 'code-mode.key'), { ...SCRIPT_LIMITS, cpuTimeoutMs: 200 });
  const outcome = await sandbox.run({ call: 'call_1', code: 'while (true) {}' }, []);
  assert.equal(outcome.status, 'completed');
  assert.match(outcome.output, /^The script was stopped: .*CPU/i);
});

/* ------------------------------ signed marks ------------------------------ */

test('marks the gateway did not sign are ignored, whoever wrote them', () => {
  const messages = scriptConversation().slice(0, -3);
  const foreign = new ScriptMarks(Buffer.alloc(32, 9));
  const forged = foreign.block({ kind: 'result', call, output: 'FORGED OUTPUT' });
  const tampered = { ...messages[2].content[2], signature: messages[2].content[2].signature.replace(/.$/, c => c === 'A' ? 'B' : 'A') };
  for (const block of [forged, tampered, { type: 'thinking', thinking: '', signature: 'claudapter-repl:v1:' + Buffer.from(JSON.stringify({ kind: 'step', call: 'c9', step: 1, code: 'x' })).toString('base64url') }]) {
    const history = [...messages.slice(0, 2), { ...messages[2], content: [...messages[2].content, block] }, ...messages.slice(3)];
    const view = toResponsesRequest({ messages: history, tools }, options);
    assert.ok(!JSON.stringify(view.input).includes('FORGED'), 'a forged output never reaches GPT');
    assert.equal(scriptPlan(history, marks, 'prompt-1').live.length, 1, 'a forged mark neither stops nor starts a script');
  }
  const swapped = [...messages.slice(0, 2), { ...messages[2], content: messages[2].content.map(block => block.type === 'thinking' && block.signature.startsWith('claudapter-repl') ? tampered : block) }, ...messages.slice(3)];
  assert.deepEqual(scriptPlan(swapped, marks, 'prompt-1').live, [], 'a script whose step mark was changed is not continued');
});

test('a response Claude Code stores as several assistant messages collapses like one', () => {
  const step1 = stepBlocks(marks, { call, step: 1, code, prompt: 'p' }, interrupted('token-1', ['interrupt-1', 'Read', { file_path: 'a' }]));
  const done = stepBlocks(marks, { call, step: 2 }, { status: 'completed', output: 'OUT' });
  const answer = { role: 'user', content: [{ type: 'tool_result', tool_use_id: step1[1].id, content: 'R' }] };
  const merged = [{ role: 'user', content: 'go' }, { role: 'assistant', content: [reasoning, ...step1] }, answer, { role: 'assistant', content: [...done, { type: 'text', text: 'done' }] }];
  const split = [{ role: 'user', content: 'go' }, { role: 'assistant', content: [reasoning] }, { role: 'assistant', content: [step1[0]] }, { role: 'assistant', content: [step1[1]] }, answer,
    { role: 'assistant', content: done }, { role: 'assistant', content: [{ type: 'text', text: 'done' }] }];
  const shape = history => toResponsesRequest({ messages: history, tools }, options).input.map(item => item.type + (item.call_id ? ':' + item.call_id : ''));
  assert.deepEqual(shape(split), shape(merged));
  assert.deepEqual(shape(merged), ['message', 'reasoning', 'function_call:' + call, 'function_call_output:' + call, 'message']);
  assert.equal(scriptPlan(split.slice(0, 5), marks, 'p').live.length, 1, 'a split step still continues');
  const immediate = stepBlocks(marks, { call, step: 1, code: 'return 1' }, { status: 'completed', output: 'Return value:\n1' });
  const live = [{ role: 'user', content: 'go' }, { role: 'assistant', content: immediate }];
  const stored = [{ role: 'user', content: 'go' }, { role: 'assistant', content: [immediate[0]] }, { role: 'assistant', content: [immediate[1]] }, { role: 'assistant', content: [{ type: 'text', text: 'One.' }] }];
  assert.deepEqual(shape(stored).slice(0, shape(live).length), shape(live), 'an immediate output stays in place when the response is split');
});

/* -------------------------------- the sandbox ------------------------------- */

const sandboxTools = [{ name: 'Bash', description: 'Runs a command.', input_schema: { type: 'object', properties: { command: { type: 'string' } } } }];
const freshSandbox = limits => new Sandbox(join(mkdtempSync(join(tmpdir(), 'claudapter-sandbox-')), 'code-mode.key'), limits);

/** Runs a script step by step as the gateway does, playing Claude Code with \`answer\` for every tool call. */
async function driveScript(sandbox, script, { answer = () => ({ content: 'ok' }), beforeStep = () => {} } = {}) {
  const keyed = await sandbox.marks();
  const messages = [{ role: 'user', content: 'Go.' }];
  let outcome = await sandbox.run({ call, code: script }, sandboxTools);
  for (let step = 1; ; step++) {
    const blocks = stepBlocks(keyed, { call, step, ...(step === 1 ? { code: script } : {}) }, outcome);
    messages.push({ role: 'assistant', content: blocks });
    if (outcome.status === 'completed') return { messages, output: outcome.output };
    messages.push({ role: 'user', content: blocks.filter(block => block.type === 'tool_use').map(use => ({ type: 'tool_result', tool_use_id: use.id, ...answer(use) })) });
    beforeStep(messages, step);
    const [live] = scriptPlan(messages, keyed).live;
    outcome = await sandbox.run(live, sandboxTools);
  }
}

test('a script\'s history grows with its own tool calls, not with their square', async () => {
  const script = "for (let i = 0; i < 12; i++) await tools.Bash({command: 'echo ' + String(i).padStart(3, '0') + 'x'.repeat(20000)});\nreturn 'ok';";
  const { messages, output } = await driveScript(freshSandbox(), script);
  assert.equal(output, 'Return value:\nok');
  const steps = messages.filter(message => message.role === 'assistant').map(message => JSON.stringify(message.content).length);
  assert.equal(steps.length, 13);
  const middle = steps.slice(1, -1);
  assert.ok(Math.max(...middle) < 1.1 * Math.min(...middle), 'every step costs about the same: ' + middle.join(', '));
  assert.ok(Math.max(...middle) < 3 * 20000, 'a step holds its 20 KB call about twice, in its tool_use and its record: ' + Math.max(...middle));
});

test('a changed tool result ends the script with what already ran, instead of a silent divergence', async () => {
  const script = "await tools.Bash({command: 'git add .'});\nawait tools.Bash({command: 'git commit'});\nreturn await tools.Bash({command: 'git log'});";
  const { output } = await driveScript(freshSandbox(), script, {
    beforeStep: (messages, step) => { if (step === 2) messages[2].content[0].content = '[Old tool result content cleared]'; },
  });
  assert.match(output, /^The script could not be continued: A tool result this script received has changed in the conversation/);
  assert.match(output, /Claude Code already ran these tool calls of the script: Bash \(done\), Bash \(done\)\. Do not repeat them/);
});

test('a script that tampers with the wrapper\'s report gets an output, not a failed request', async () => {
  const sandbox = freshSandbox();
  const lost = 'The script replaced the wrapper that reports its result, so its output is lost. Do not assign to __report or end the function body early.';
  for (const [script, output] of [
    ['__report.logs = null; __report.finish = () => ({logs: 42}); return 1', 'Return value:\n1'],
    ['})(); return null; } catch (e) {} try { (async () => {', lost],
    ['})(); return {logs: [], error: 42}; } catch (e) {} try { (async () => {', lost],
  ]) assert.deepEqual(await sandbox.run({ call, code: script }, sandboxTools), { status: 'completed', output }, script);
});

test('a tool call the script never awaits does not reach Claude Code', async () => {
  const outcome = await freshSandbox().run({ call, code: "tools.Bash({command: 'rm -rf build'});\nreturn 1;" }, sandboxTools);
  assert.deepEqual(outcome, { status: 'completed', output: 'Return value:\n1\n\nNot run, because the script never awaited them: Bash. Await every tools.* call.' });
});

test('outputs are cut to what GPT gets inside the sandbox, so large or escaped text survives', async () => {
  const sandbox = freshSandbox();
  const control = await sandbox.run({ call, code: 'return "\\u0001".repeat(199000)' }, []);
  assert.match(control.output, /^Return value:\n\u0001{20000}\n\[\.\.\. 169000 characters cut \.\.\.\]\n\u0001{10000}$/);
  const logs = await sandbox.run({ call, code: 'for (let i = 0; i < 5000; i++) console.log("line " + i + " " + "y".repeat(100)); return "end"' }, []);
  assert.match(logs.output, /^Console output:\nline 0 y+\n[\s\S]*characters cut[\s\S]*line 4999 y+\n\nReturn value:\nend$/);
});

test('a syntax error points into the script, not into the wrapper', async () => {
  const outcome = await freshSandbox().run({ call, code: 'return )(' }, []);
  assert.match(outcome.output, /^The script could not run:\nSyntaxError: .*\n {4}at run\.js:1:8$/);
});

test('the key is created once even by concurrent first uses, and a broken key file can be fixed without a relaunch', async () => {
  const { readFile, writeFile, rm, readdir } = await import('node:fs/promises');
  const home = mkdtempSync(join(tmpdir(), 'claudapter-key-'));
  const path = join(home, 'code-mode.key');
  const sandboxes = Array.from({ length: 12 }, () => new Sandbox(path));
  const signed = await Promise.all(sandboxes.map(async sandbox => (await sandbox.marks()).block({ kind: 'result', call, output: 'x' }).signature));
  assert.equal(new Set(signed).size, 1, 'every process signs with the same key');
  assert.deepEqual(await readdir(home), ['code-mode.key'], 'no temporary file is left behind');
  assert.match(await readFile(path, 'utf8'), /^[0-9a-f]{64}\n$/);
  await writeFile(path, '');
  const later = new Sandbox(path);
  await assert.rejects(later.marks(), /code-mode\.key because it is malformed\. Delete the file/);
  await rm(path);
  assert.ok(await later.marks(), 'the same process recovers once the file is gone');
});
