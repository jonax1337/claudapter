/**
 * GPT Code Mode: Claude Code's tools behind one REPL tool whose scripts the gateway runs in a sandbox.
 *
 * Claude Code does not offer its own Code Mode through a gateway, so the gateway offers GPT a REPL tool instead and
 * turns every tool call a script makes into an ordinary tool_use for Claude Code, which runs it with its own
 * permissions, hooks and sandbox. Everything in this module is pure: which tools GPT sees, how a script's state
 * travels through Claude Code's history as marks (thinking blocks with a bridge signature), and how GPT's view of that
 * history is rebuilt from them. Running a script is sandbox.ts.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { AnthropicBlock, AnthropicMessage, AnthropicRequest, AnthropicTool } from './translate.js';

export const REPL_TOOL = 'REPL';
/**
 * Interactive, planning and delegation tools GPT also calls directly, as Claude Code's own Code Mode keeps such tools
 * next to its REPL. Scripts can call them too, for example to start several agents at once.
 */
export const DIRECT_TOOLS: ReadonlySet<string> = new Set([
  'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'Agent', 'Task',
  'TodoWrite', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate',
]);
/**
 * Sandbox limits for one script, which the REPL description quotes to GPT. Every continuation replays the script from
 * its start, so the computation before earlier tool calls counts again each time.
 */
export const SCRIPT_LIMITS = { cpuTimeoutMs: 10_000, timeoutMs: 30_000, memoryLimitBytes: 64 * 1024 * 1024, maxBridgeRequests: 256 };
/** Each part of a script's output (console, return value, error) is cut to this many characters, head and tail kept. */
export const OUTPUT_PART_MAX = 30_000;
/** Shown in place of an image a tool returned; a script works with text only. */
export const IMAGE_PLACEHOLDER = '[image omitted: REPL scripts receive tool results as text]';
const MARK_PREFIX = 'claudapter-repl:v1:';
/** Characters of a script's output repeated in the visible text of its result mark. */
const MARK_PREVIEW_MAX = 2_000;
/** Characters of a failed call's result quoted when a script was abandoned. */
const ABANDONED_ERROR_MAX = 300;

/* ---------------------------------- tools --------------------------------- */

/**
 * Code Mode needs tools to wrap, a free REPL name and no forced tool call: Claude Code then expects a tool_use, which a
 * script that finishes on its own does not give it.
 */
export function codeModeApplies(request: AnthropicRequest, declared: AnthropicTool[]): boolean {
  const forced = request.tool_choice?.type === 'tool' || request.tool_choice?.type === 'any';
  return declared.length > 0 && !declared.some(tool => tool.name === REPL_TOOL) && !forced;
}

/** What GPT is offered in Code Mode: the direct tools Claude Code sent, then the REPL tool for all of them. */
export function codeModeTools(declared: AnthropicTool[]): AnthropicTool[] {
  return [...declared.filter(tool => DIRECT_TOOLS.has(tool.name)), {
    name: REPL_TOOL,
    description: replDescription(declared),
    input_schema: {
      type: 'object',
      properties: { code: { type: 'string', description: 'JavaScript: the body of an async function.' } },
      required: ['code'],
      additionalProperties: false,
    },
  }];
}

function replDescription(declared: AnthropicTool[]): string {
  const direct = declared.filter(tool => DIRECT_TOOLS.has(tool.name)).map(tool => tool.name);
  return [
    'Run JavaScript that calls Claude Code tools. The code is the body of an async function: use await at the top level and `return` what you need back.',
    'Call a tool as `await tools.Name(input)` with its input object, or as `tools["name-with-dashes"](input)` when the name is not an identifier. A call runs once it is awaited, resolves to the tool result as text and throws a ToolError with the reason when the tool fails or the user rejects it; a call the script never awaits does not run. Every call is an ordinary Claude Code tool call: the user sees it and is asked for permission where their settings require it.',
    'Run independent calls in parallel with `await Promise.all([...])`; calls awaited one after another run in sequence. Prefer one script with several calls over several REPL calls.',
    'Only the returned value and console output (console.log, info, warn, error, debug) come back to you, each cut to ' + OUTPUT_PART_MAX + ' characters. Tool results you neither return nor log stay out of your context, so filter, slice and summarize them in code.',
    'Each REPL call starts a fresh sandbox: variables do not survive between calls, and there is no file system, network, process, timers, require or import of its own, only the tools below. Images in tool results arrive as a placeholder text. `await describeTool("Name")` returns a tool\'s full description and input schema.',
    'Limits per script: ' + SCRIPT_LIMITS.cpuTimeoutMs / 1000 + ' s of computation, ' + SCRIPT_LIMITS.memoryLimitBytes / 1024 / 1024 + ' MiB of memory and ' + SCRIPT_LIMITS.maxBridgeRequests + ' tool calls. The script runs again from its start after each round of tool calls, so computation before them counts again: keep heavy work to the end.',
    ...(direct.length ? ['Also offered as direct tools: ' + direct.join(', ') + '. Call those directly unless a script needs several at once.'] : []),
    'Tools:\n' + declared.map(signature).join('\n'),
  ].join('\n\n');
}

/** One line per tool: a TypeScript-style call signature and the first sentence of its description. */
function signature(tool: AnthropicTool): string {
  const access = IDENTIFIER.test(tool.name) ? 'tools.' + tool.name : 'tools[' + JSON.stringify(tool.name) + ']';
  const summary = firstSentence(tool.description ?? '');
  return access + '(input: ' + typeOf(tool.input_schema) + '): Promise<string>' + (summary ? ' // ' + summary : '');
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
/** Object schemas nest this deep in a signature; deeper ones read as `object`, describeTool has the rest. */
const SIGNATURE_DEPTH = 2;
const SUMMARY_MAX = 160;

function typeOf(schema: unknown, depth = 0): string {
  if (!schema || typeof schema !== 'object') return 'unknown';
  const s = schema as Record<string, unknown>;
  if (Array.isArray(s.enum)) return s.enum.map(value => JSON.stringify(value)).join(' | ');
  if ('const' in s) return JSON.stringify(s.const);
  const union = Array.isArray(s.anyOf) ? s.anyOf : Array.isArray(s.oneOf) ? s.oneOf : undefined;
  if (union) return union.map(part => typeOf(part, depth)).join(' | ');
  if (Array.isArray(s.type)) return s.type.map(type => typeOf({ ...s, type }, depth)).join(' | ');
  if (s.type === 'string' || s.type === 'boolean' || s.type === 'null') return s.type;
  if (s.type === 'number' || s.type === 'integer') return 'number';
  if (s.type === 'array') {
    const items = typeOf(s.items, depth + 1);
    return (items.includes(' ') ? '(' + items + ')' : items) + '[]';
  }
  const properties = s.properties as Record<string, unknown> | undefined;
  if (s.type !== 'object' && !properties) return 'unknown';
  if (!properties || !Object.keys(properties).length || depth >= SIGNATURE_DEPTH) return 'object';
  const required = new Set(Array.isArray(s.required) ? s.required : []);
  return '{ ' + Object.entries(properties).map(([key, value]) =>
    (IDENTIFIER.test(key) ? key : JSON.stringify(key)) + (required.has(key) ? '' : '?') + ': ' + typeOf(value, depth + 1)).join('; ') + ' }';
}

function firstSentence(description: string): string {
  const line = description.trim().split('\n')[0] ?? '';
  const end = line.search(/[.!?](\s|$)/);
  const sentence = end === -1 ? line : line.slice(0, end + 1);
  return sentence.length > SUMMARY_MAX ? sentence.slice(0, SUMMARY_MAX - 1) + '…' : sentence;
}

/** The full description and schema `describeTool` gives a script. */
export function toolDetails(tool: AnthropicTool): string {
  return tool.name + '\n\n' + (tool.description ?? '') + '\n\nInput schema: ' + JSON.stringify(tool.input_schema ?? { type: 'object' });
}

/* ---------------------------------- marks --------------------------------- */

/** The sandbox's record of one step (sandbox.ts); this module only carries it. */
export type StepToken = Record<string, unknown>;

/**
 * A script step the gateway answered with tool calls. The first step carries the code under GPT's REPL call id; every
 * step carries the sandbox's record of the step and which tool_use answers which interruption.
 */
export interface ScriptStep {
  kind: 'step'; call: string; step: number;
  calls: [interruptionId: string, toolUseId: string][];
  token?: StepToken; code?: string;
  /** Claude Code's prompt ID when the step was made; a different prompt means the user moved on. */
  prompt?: string;
}
/** The output GPT received for a REPL call, kept so the history rebuilds the same way every time. */
export interface ScriptResult { kind: 'result'; call: string; output: string }
export type ScriptMark = ScriptStep | ScriptResult;

export type ScriptOutcome =
  | { status: 'completed'; output: string }
  | { status: 'interrupted'; token: StepToken; calls: { interruptionId: string; tool: string; input: Record<string, unknown> }[] };

export function isScriptSignature(signature: unknown): boolean {
  return typeof signature === 'string' && signature.startsWith(MARK_PREFIX);
}

/**
 * Writes marks and reads back only the marks it signed. A mark travels as a thinking block whose signature holds the
 * mark and its HMAC: Claude Code keeps it in the history, other providers never see it, and a mark anyone else wrote,
 * a provider's response or an edited transcript, is ignored instead of steering a script or GPT's view.
 */
export class ScriptMarks {
  readonly #key: Uint8Array;
  constructor(key: Uint8Array) { this.#key = key; }

  block(mark: ScriptMark, waitingFor: string[] = []): AnthropicBlock {
    const body = Buffer.from(JSON.stringify(mark)).toString('base64url');
    return { type: 'thinking', thinking: markText(mark, waitingFor), signature: MARK_PREFIX + body + '.' + this.#mac(body) };
  }

  read(block: AnthropicBlock): ScriptMark | undefined {
    if (block.type !== 'thinking' || !isScriptSignature(block.signature)) return undefined;
    const [body, mac, extra] = block.signature!.slice(MARK_PREFIX.length).split('.');
    if (!body || !mac || extra !== undefined || !this.#signed(body, mac)) return undefined;
    try {
      const mark: unknown = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      return isMark(mark) ? mark : undefined;
    } catch { return undefined; }
  }

  #mac(body: string): string {
    return createHmac('sha256', this.#key).update(MARK_PREFIX + body).digest('base64url');
  }

  #signed(body: string, mac: string): boolean {
    const expected = Buffer.from(this.#mac(body)), given = Buffer.from(mac);
    return expected.length === given.length && timingSafeEqual(expected, given);
  }
}

function isMark(value: unknown): value is ScriptMark {
  const mark = value as Record<string, unknown> | null;
  if (typeof mark?.call !== 'string') return false;
  if (mark.kind === 'result') return typeof mark.output === 'string';
  const optional = (field: unknown, type: string) => field === undefined || typeof field === type;
  return mark.kind === 'step' && Number.isSafeInteger(mark.step) && (mark.step as number) > 0
    && Array.isArray(mark.calls) && mark.calls.every(pair => Array.isArray(pair) && pair.length === 2 && pair.every(id => typeof id === 'string'))
    && optional(mark.code, 'string') && optional(mark.prompt, 'string') && optional(mark.token, 'object') && mark.token !== null;
}

function markText(mark: ScriptMark, waitingFor: string[]): string {
  if (mark.kind === 'result') return 'REPL output:\n' + cut(mark.output, MARK_PREVIEW_MAX);
  const waiting = waitingFor.length ? 'Waiting for ' + waitingFor.join(', ') + '.' : '';
  return mark.code === undefined ? 'REPL script continues. ' + waiting : 'REPL script:\n\n```js\n' + mark.code + '\n```' + (waiting ? '\n\n' + waiting : '');
}

/** The code of a REPL call, or nothing when GPT's arguments are not {"code": string}. */
export function replCode(argumentsJson: unknown): string | undefined {
  try {
    const code = JSON.parse(String(argumentsJson))?.code;
    return typeof code === 'string' ? code : undefined;
  } catch { return undefined; }
}

/** Stable per interruption, so a repeated request yields the same tool_use IDs. */
export function toolUseId(call: string, interruptionId: string): string {
  return 'toolu_repl_' + createHash('sha256').update(call + '\0' + interruptionId).digest('hex').slice(0, 24);
}

/** The blocks that record one script step in the response: a step mark with its tool calls, or the script's output. */
export function stepBlocks(marks: ScriptMarks, script: { call: string; step: number; code?: string; prompt?: string }, outcome: ScriptOutcome): AnthropicBlock[] {
  const { call, step, code, prompt } = script;
  if (outcome.status === 'completed') {
    const start = code === undefined ? [] : [marks.block({ kind: 'step', call, step, code, calls: [] })];
    return [...start, marks.block({ kind: 'result', call, output: outcome.output })];
  }
  const calls = outcome.calls.map(({ interruptionId }) => [interruptionId, toolUseId(call, interruptionId)] as [string, string]);
  const mark: ScriptStep = { kind: 'step', call, step, calls, token: outcome.token, ...(code === undefined ? {} : { code }), ...(prompt ? { prompt } : {}) };
  return [
    marks.block(mark, outcome.calls.map(({ tool }) => tool)),
    ...outcome.calls.map(({ interruptionId, tool, input }) => ({ type: 'tool_use', id: toolUseId(call, interruptionId), name: tool, input })),
  ];
}

/* --------------------------------- history -------------------------------- */

interface Script {
  call: string; code: string;
  /** Index of the message whose first step mark holds the code. */
  origin: number;
  steps: ScriptStep[]; lastAt: number;
  toolUses: string[]; output?: string;
}

/** Scripts whose first step is in the history; steps without it stay plain tool calls. */
function indexScripts(messages: AnthropicMessage[], marks: ScriptMarks): Map<string, Script> {
  const scripts = new Map<string, Script>();
  const outputs = new Map<string, string>();
  messages.forEach((message, index) => {
    if (message.role !== 'assistant' || typeof message.content === 'string') return;
    for (const block of message.content) {
      const mark = marks.read(block);
      if (mark?.kind === 'result') outputs.set(mark.call, mark.output);
      if (mark?.kind !== 'step') continue;
      const known = scripts.get(mark.call);
      const toolUses = mark.calls.map(([, id]) => id);
      if (!known && mark.code !== undefined) scripts.set(mark.call, { call: mark.call, code: mark.code, origin: index, steps: [mark], lastAt: index, toolUses });
      else if (known && mark.step === known.steps.at(-1)!.step + 1) {
        known.steps.push(mark); known.lastAt = index; known.toolUses.push(...toolUses);
      }
    }
  });
  for (const [call, output] of outputs) { const script = scripts.get(call); if (script) script.output = output; }
  return scripts;
}

/**
 * GPT's view of the history: each script's tool_use/tool_result traffic collapses into the REPL call GPT made and
 * the output it received. The outputs of a turn's calls go into the user message that answers that turn, in call
 * order; a turn whose scripts finished without tool calls is answered right where its result marks are. Consecutive
 * assistant messages count as one turn, however Claude Code splits a response. Everything else keeps its place, so a
 * later request only ever appends to the view (the prompt-cache invariant).
 */
export function collapseScripts(messages: AnthropicMessage[], marks: ScriptMarks): AnthropicMessage[] {
  const scripts = indexScripts(messages, marks);
  if (!scripts.size) return messages;
  const hidden = new Set([...scripts.values()].flatMap(script => script.toolUses));
  const history = historyIndex(messages);
  const output = (call: string): AnthropicBlock => {
    const script = scripts.get(call)!;
    return { type: 'tool_result', tool_use_id: call, content: script.output ?? abandonedOutput(script, history) };
  };
  const turns: Turns = { marks, scripts, hidden, output, view: [] };
  /** Call IDs of the current assistant turn, waiting for the user message that answers them. */
  let waiting: string[] = [];
  for (const [index, message] of messages.entries()) {
    if (typeof message.content === 'string' || (message.role as string) === 'system') { waiting = []; turns.view.push(message); continue; }
    if (message.role === 'assistant') { waiting = collapseTurns(turns, message.content, index, waiting); continue; }
    let content = message.content.filter(block => !(block.type === 'tool_result' && hidden.has(block.tool_use_id!)));
    if (waiting.length) {
      const answers = new Map(content.filter(block => block.type === 'tool_result').map(block => [block.tool_use_id, block]));
      const ordered = waiting.flatMap(id => scripts.has(id) ? [output(id)] : answers.has(id) ? [answers.get(id)!] : []);
      content = [...ordered, ...content.filter(block => !(block.type === 'tool_result' && waiting.includes(block.tool_use_id!)))];
      waiting = [];
    }
    if (content.length) turns.view.push({ ...message, content });
  }
  if (waiting.some(id => scripts.has(id))) turns.view.push({ role: 'user', content: waiting.filter(id => scripts.has(id)).map(output) });
  return turns.view;
}

interface Turns {
  marks: ScriptMarks; scripts: Map<string, Script>; hidden: Set<string>;
  output: (call: string) => AnthropicBlock; view: AnthropicMessage[];
}

/**
 * Appends one assistant message to the view. `carried` holds the calls of the same turn from the assistant messages
 * right before it; returns the call IDs the turn still waits on.
 */
function collapseTurns(turns: Turns, content: AnthropicBlock[], index: number, carried: string[]): string[] {
  const { marks, scripts, hidden, output, view } = turns;
  let turn: AnthropicBlock[] = [];
  let pending = carried;
  const answered = new Set<string>();
  const calls = () => [...pending, ...turn.filter(block => block.type === 'tool_use').map(block => block.id!)];
  const flush = () => { if (turn.length) view.push({ role: 'assistant', content: turn }); turn = []; };
  for (const block of content) {
    const mark = marks.read(block);
    if (mark?.kind === 'step') {
      const script = scripts.get(mark.call);
      if (script?.origin === index && mark.code !== undefined) turn.push({ type: 'tool_use', id: script.call, name: REPL_TOOL, input: { code: script.code } });
      continue;
    }
    if (mark?.kind === 'result') {
      answered.add(mark.call);
      const open = calls();
      // Scripts that finished without tool calls: GPT got their outputs within this response.
      if (open.length && open.every(id => answered.has(id))) { flush(); pending = []; view.push({ role: 'user', content: open.map(output) }); }
      continue;
    }
    if (isScriptSignature(block.signature) || (block.type === 'tool_use' && hidden.has(block.id!))) continue;
    turn.push(block);
  }
  const waiting = calls();
  flush();
  return waiting;
}

interface HistoryIndex { toolUses: Map<string, AnthropicBlock>; results: Map<string, AnthropicBlock> }

function historyIndex(messages: AnthropicMessage[]): HistoryIndex {
  const toolUses = new Map<string, AnthropicBlock>(), results = new Map<string, AnthropicBlock>();
  for (const message of messages) {
    if (typeof message.content === 'string') continue;
    for (const block of message.content) {
      if (block.type === 'tool_use' && block.id) toolUses.set(block.id, block);
      if (block.type === 'tool_result' && block.tool_use_id) results.set(block.tool_use_id, block);
    }
  }
  return { toolUses, results };
}

/** The tool calls Claude Code ran for a script and how each ended, as GPT is told about them. */
function toolCallSummary(script: Script, history: HistoryIndex): string {
  return script.toolUses.map(id => {
    const name = history.toolUses.get(id)?.name ?? 'tool';
    const result = history.results.get(id);
    if (!result) return name + ' (no result)';
    return result.is_error ? name + ' (failed: ' + cut(resultText(result.content), ABANDONED_ERROR_MAX) + ')' : name + ' (done)';
  }).join(', ');
}

/** What GPT is told about a script that Claude Code did not let finish; built from the history alone. */
function abandonedOutput(script: Script, history: HistoryIndex): string {
  const calls = toolCallSummary(script, history);
  return 'The script did not finish: Claude Code went on before the script could continue, because the user interrupted the turn or sent a new message.'
    + (calls ? ' Its tool calls: ' + calls + '.' : '');
}

/** A tool result as a script receives it: the text, or the error a ToolError carries. */
export type ToolResolution = string | { error: string };

/** A script to continue now: its last step's tool calls are answered by the request's final user message. */
export interface LiveScript {
  call: string; code: string; step: number;
  /** The records of all its steps so far, oldest first; the sandbox rebuilds the continuation from them. */
  tokens: StepToken[];
  resolutions: { interruptionId: string; value: ToolResolution }[];
  /** Results of all the script's tool calls by tool_use ID, so step records can refer to them. */
  results: Map<string, ToolResolution>;
  /** The script's tool calls so far and how they ended, for an output that has to tell GPT what already ran. */
  toolCalls: string;
}

/**
 * Which scripts this request continues and which ones it leaves unfinished. A script continues when its last step is
 * in the trailing assistant turn and the following user message, before only system turns, answers all of the step's
 * tool calls within the same prompt. Any other unfinished script is abandoned; the response records its output.
 */
export function scriptPlan(messages: AnthropicMessage[], marks: ScriptMarks, prompt?: string): { live: LiveScript[]; abandoned: ScriptResult[] } {
  const scripts = [...indexScripts(messages, marks).values()].filter(script => script.output === undefined);
  if (!scripts.length) return { live: [], abandoned: [] };
  const history = historyIndex(messages);
  const last = messages.findLastIndex(message => message.role === 'assistant');
  let turnStart = last;
  while (turnStart > 0 && messages[turnStart - 1]!.role === 'assistant') turnStart--;
  const tail = messages.slice(last + 1).filter(message => (message.role as string) !== 'system');
  const answer = tail.length === 1 && tail[0]!.role === 'user' && typeof tail[0]!.content !== 'string' ? tail[0]!.content : [];
  const answered = new Set(answer.filter(block => block.type === 'tool_result').map(block => block.tool_use_id));
  const candidates = scripts.filter(script => script.lastAt >= turnStart);
  const continues = candidates.length > 0 && candidates.every(script => {
    const step = script.steps.at(-1)!;
    return step.token && step.calls.length && step.calls.every(([, id]) => answered.has(id)) && !(step.prompt && prompt && step.prompt !== prompt);
  });
  const live = continues ? candidates : [];
  return {
    live: live.map(script => {
      const step = script.steps.at(-1)!;
      return {
        call: script.call, code: script.code, step: step.step + 1, tokens: script.steps.map(step => step.token!),
        resolutions: step.calls.map(([interruptionId, id]) => ({ interruptionId, value: resolution(history.results.get(id)!) })),
        results: new Map(script.toolUses.flatMap(id => {
          const result = history.results.get(id);
          return result ? [[id, resolution(result)] as [string, ToolResolution]] : [];
        })),
        toolCalls: toolCallSummary(script, history),
      };
    }),
    abandoned: scripts.filter(script => !live.includes(script)).map(script => ({ kind: 'result', call: script.call, output: abandonedOutput(script, history) })),
  };
}

function resolution(result: AnthropicBlock): ToolResolution {
  const text = resultText(result.content);
  return result.is_error ? { error: text } : text;
}

/** A tool result as a script receives it: text, with images and other media named instead of included. */
export function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content === undefined ? '' : JSON.stringify(content);
  return content.map((block: AnthropicBlock | null) => {
    if (block?.type === 'text') return block.text ?? '';
    if (block?.type === 'image') return IMAGE_PLACEHOLDER;
    if (block?.type === 'tool_reference') return 'Available tool: ' + block.tool_name;
    return '[' + String(block?.type) + ' content omitted]';
  }).join('\n');
}

/* --------------------------------- output --------------------------------- */

/** A text part of a script's output: whole, or cut down to its head, the number of characters cut and its tail. */
export type ReportPart = string | [head: string, removed: number, tail: string];

/** What a finished script hands back: its console lines, its return value or uncaught error, and calls it never awaited. */
export interface ScriptReport { logs?: ReportPart; value?: ReportPart; error?: ReportPart; unawaited?: string[] }

export function formatOutput(report: ScriptReport): string {
  const parts: string[] = [];
  if (report.logs !== undefined) parts.push('Console output:\n' + partText(report.logs));
  if (report.error !== undefined) parts.push('The script threw:\n' + partText(report.error));
  else if (report.value !== undefined) parts.push('Return value:\n' + partText(report.value));
  if (report.unawaited?.length) parts.push('Not run, because the script never awaited them: ' + report.unawaited.join(', ') + '. Await every tools.* call.');
  return parts.join('\n\n') || 'The script finished without a return value or console output.';
}

function partText(part: ReportPart): string {
  return typeof part === 'string' ? cut(part) : part[0] + cutMarker(part[1]) + part[2];
}

/** How many characters a cut keeps from the head and from the tail of a text. */
export function cutSizes(max = OUTPUT_PART_MAX): { head: number; tail: number } {
  const head = Math.ceil(max * 2 / 3);
  return { head, tail: max - head };
}

/** Keeps the head and tail of a long text, like Claude Code's own REPL output. */
export function cut(text: string, max = OUTPUT_PART_MAX): string {
  if (text.length <= max) return text;
  const { head, tail } = cutSizes(max);
  return text.slice(0, head) + cutMarker(text.length - max) + text.slice(text.length - tail);
}

function cutMarker(removed: number): string {
  return '\n[... ' + removed + ' characters cut ...]\n';
}
