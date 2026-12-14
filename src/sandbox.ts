/**
 * Runs Code Mode scripts in the `run` sandbox (QuickJS in a worker thread): no file system, process, network,
 * timers or modules of its own. The only capability a script gets is asking for a Claude Code tool call, and that
 * call interrupts the run, so the gateway hands it to Claude Code as an ordinary tool_use. The next request resumes
 * the run from the history with the tool results; calls that already returned are replayed, never asked for again.
 */
import nodeModule from 'node:module';
import { createHash, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { link, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createRunner, getHostFunctionContext, RunError, RunProtocolError, type ContinuationCodec, type RunContinuationState, type RunLedgerEntry } from 'run';
import { configHome } from './config.js';
import {
  cutSizes, formatOutput, OUTPUT_PART_MAX, REPL_TOOL, SCRIPT_LIMITS, ScriptMarks, toolDetails, toolUseId,
  type LiveScript, type ReportPart, type ScriptOutcome, type ScriptReport, type StepToken, type ToolResolution,
} from './code-mode.js';
import type { AnthropicTool } from './translate.js';

/** Binds continuations to this use; a record made for another application never resumes here. */
const AUDIENCE = 'claudapter-code-mode-v1';
/** The sandbox's own console writes to the process stdout, which Claude Code's terminal shares; scripts get their own. */
const CONSOLE_BYTES = 1;
/** Console text a script keeps before it stops recording; its output shows the head and tail of what it kept. */
const LOG_CHARS_MAX = 1_000_000;
/** Lines `run` adds in front of the source; guest error stacks count them, errors that escape do not. */
const RUNTIME_PREFIX_LINES = 2;
const KEY_BYTES = 32;
const KEY_FORMAT = new RegExp('^[0-9a-f]{' + KEY_BYTES * 2 + '}$');
const { head: CUT_HEAD, tail: CUT_TAIL } = cutSizes(OUTPUT_PART_MAX);

/**
 * Wraps the script. `tools` turns calls into host requests and failures into ToolErrors; a call starts only once it
 * is awaited, so a call the script forgets never reaches Claude Code and is reported instead. `console` collects
 * lines, and the result carries the console text plus the return value or the uncaught error, each already cut to
 * what GPT gets, so the result stays far below the sandbox's result size limit. Kept on the first line so the script's
 * line numbers are its own.
 */
const PRELUDE = 'class ToolError extends Error{constructor(message){super(message);this.name="ToolError"}}'
  + 'const __unawaited=new Set();'
  + 'const tools=new Proxy({},{get:(_,name)=>typeof name!=="string"||name==="then"?undefined:input=>{const call={name};let running;__unawaited.add(call);'
  + 'const start=()=>running??=(__unawaited.delete(call),__claudapter.call(name,input).then(result=>{if(result!==null&&typeof result==="object")throw new ToolError(name+": "+result.error);return result}));'
  + 'return{then:(done,failed)=>start().then(done,failed),catch:failed=>start().catch(failed),finally:after=>start().finally(after)}}});'
  + 'const describeTool=name=>__claudapter.describe(name);'
  + 'const __logs=[];let __logSize=0;'
  + 'const __report=Object.freeze({'
  + 'text:value=>{if(typeof value==="string")return value;try{const json=JSON.stringify(value,null,2);return json===undefined?String(value):json}catch{return String(value)}},'
  + 'part:text=>text.length<=' + OUTPUT_PART_MAX + '?text:[text.slice(0,' + CUT_HEAD + '),text.length-' + OUTPUT_PART_MAX + ',text.slice(-' + CUT_TAIL + ')],'
  + 'finish:result=>({...result,logs:__logs.length?__report.part(__logs.join("\\n")):undefined,unawaited:__unawaited.size?[...__unawaited].map(call=>call.name):undefined})});'
  + 'const __log=(...values)=>{if(__logSize>' + LOG_CHARS_MAX + ')return;const line=values.map(__report.text).join(" ");__logSize+=line.length;__logs.push(__logSize>' + LOG_CHARS_MAX + '?"[further console output dropped]":line)};'
  + 'const console=Object.freeze({log:__log,info:__log,warn:__log,error:__log,debug:__log});'
  + 'try{const __value=await(async()=>{';
const EPILOGUE = '\n})();return __report.finish({value:__value===undefined?undefined:__report.part(__report.text(__value))})}'
  + 'catch(__error){return __report.finish({error:__report.part(__error instanceof Error?String(__error)+(__error.name==="ToolError"?"":"\\n"+(__error.stack??"")):"Uncaught "+__report.text(__error))})}';

export class Sandbox {
  #key?: Promise<Uint8Array>;
  constructor(readonly keyFile = join(configHome(), 'code-mode.key'), readonly limits = SCRIPT_LIMITS) {}

  /** Signs and reads this installation's marks. A key that fails to load is tried again next time, so no relaunch is needed. */
  async marks(): Promise<ScriptMarks> {
    this.#key ??= loadKey(this.keyFile).catch(error => { this.#key = undefined; throw error; });
    return new ScriptMarks(await this.#key);
  }

  /** Starts a script, or continues a live one with its last step's tool results. */
  async run(script: { call: string; code: string } | LiveScript, tools: AnthropicTool[], abortSignal?: AbortSignal): Promise<ScriptOutcome> {
    const live = 'tokens' in script ? script : undefined;
    const source = PRELUDE + script.code + EPILOGUE;
    const runner = createRunner<StepToken>({ continuationCodec: stepCodec(source, script.call, live), continuationAudience: AUDIENCE,
      limits: { ...this.limits, maxConsoleOutputBytes: CONSOLE_BYTES } });
    quietTypeStripping();
    try {
      const result = await runner.run({
        source, hostFunctions: hostFunctions(tools), continuationContext: { call: script.call }, abortSignal,
        ...(live ? { continuation: live.tokens.at(-1), resolutions: live.resolutions } : {}),
      });
      if (result.status === 'interrupted')
        return { status: 'interrupted', token: result.continuation, calls: result.interruptions.map(({ id, payload }) => ({ interruptionId: id, ...(payload as { tool: string; input: Record<string, unknown> }) })) };
      if (!isReport(result.value)) return { status: 'completed', output: 'The script replaced the wrapper that reports its result, so its output is lost. Do not assign to __report or end the function body early.' };
      const report = result.value;
      return { status: 'completed', output: formatOutput(report.error === undefined ? report : { ...report, error: positions(report.error, RUNTIME_PREFIX_LINES) }) };
    } catch (error) {
      if (!RunError.isInstance(error)) throw error;
      return { status: 'completed', output: failureOutput(error, live?.toolCalls) };
    }
  }
}

async function loadKey(path: string): Promise<Uint8Array> {
  let hex = await readFile(path, 'utf8').catch(error => { if (error.code === 'ENOENT') return undefined; throw error; });
  if (hex === undefined) hex = await createKey(path);
  if (!KEY_FORMAT.test(hex.trim())) throw new Error('GPT Code Mode cannot use its key file ' + path + ' because it is malformed. Delete the file; Claudapter creates a new one.');
  return Buffer.from(hex.trim(), 'hex');
}

/** Writes the key under a temporary name and links it into place, so no process ever reads a half-written key. */
async function createKey(path: string): Promise<string> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const draft = path + '.' + randomBytes(8).toString('hex') + '.tmp';
  await writeFile(draft, randomBytes(KEY_BYTES).toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
  try { await link(draft, path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  finally { await rm(draft, { force: true }); }
  return readFile(path, 'utf8');
}

/** One host function asks for a tool call; it checks the call first, so a bad call fails in the script, not in Claude Code. */
function hostFunctions(tools: AnthropicTool[]) {
  const byName = new Map(tools.filter(tool => tool.name !== REPL_TOOL).map(tool => [tool.name, tool]));
  return {
    __claudapter: {
      call: (name: unknown, input: unknown) => {
        const context = getHostFunctionContext();
        if (context.resume) return context.resume.resolution;
        if (typeof name !== 'string' || !byName.has(name)) return { error: 'no such tool. Call one of the tools listed in the REPL description.' };
        if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'call it with one input object.' };
        let plain: Record<string, unknown>;
        try { plain = JSON.parse(JSON.stringify(input)); } catch { return { error: 'its input must be JSON data.' }; }
        context.interrupt({ tool: name, input: plain });
      },
      describe: (name: unknown) => {
        const tool = byName.get(String(name));
        return tool ? toolDetails(tool) : 'No tool named ' + String(name) + '.';
      },
    },
  };
}

/** The script's own result is guest data; anything but the wrapper's shape means the script overwrote the wrapper. */
function isReport(value: unknown): value is ScriptReport {
  const report = value as Record<string, unknown> | null;
  const part = (field: unknown) => field === undefined || typeof field === 'string'
    || (Array.isArray(field) && field.length === 3 && typeof field[0] === 'string' && Number.isSafeInteger(field[1]) && typeof field[2] === 'string');
  return typeof report === 'object' && report !== null && part(report.logs) && part(report.value) && part(report.error)
    && (report.unawaited === undefined || (Array.isArray(report.unawaited) && report.unawaited.every(name => typeof name === 'string')));
}

/* ------------------------------ step records ------------------------------ */

/**
 * One step's record in Claude Code's history: what changed in `run`'s replay ledger since the step before. An
 * entry's input is left out when an earlier step holds it, a tool result is referred to by its tool_use ID and a
 * digest, and the source by its digest, so a script's history grows with its own tool calls instead of with their
 * square. The record needs no signature of its own: it travels inside a signed mark.
 */
interface StepRecord {
  base: Omit<RunContinuationState, 'source' | 'ledger'>;
  source: string;
  length: number;
  changes: [index: number, entry: StoredEntry][];
}
/**
 * A ledger entry as stored: `inputJson` absent means unchanged, `result` replaces a value Claude Code's history holds,
 * and an interruption's `payloadJson` is left out when it is the call's arguments as {tool, input}, which it nearly
 * always is.
 */
type StoredEntry = Record<string, unknown> & { inputJson?: string; payloadJson?: string; result?: [toolUseId: string, digest: string] };

/** Rebuilds a live script's continuation from all its step records and writes the next step's record. */
function stepCodec(source: string, call: string, live?: LiveScript): ContinuationCodec<StepToken> {
  let resumed: RunContinuationState | undefined;
  return {
    encode: state => encodeStep(state, resumed, call, live?.results) as unknown as StepToken,
    decode: token => {
      if (!live || !isDeepStrictEqual(token, live.tokens.at(-1))) throw new RunProtocolError('The continuation is not this script\'s latest step.');
      try { return resumed = decodeSteps(live.tokens as unknown as StepRecord[], source, live.results); }
      catch (error) { throw RunError.isInstance(error) ? error : new RunProtocolError('A step record of this script is malformed.'); }
    },
  };
}

function encodeStep(state: RunContinuationState, before: RunContinuationState | undefined, call: string, results?: Map<string, ToolResolution>): StepRecord {
  const { source, ledger, ...base } = state;
  const changes = ledger.flatMap((entry, index): [number, StoredEntry][] => {
    const previous = before?.ledger[index];
    return previous && isDeepStrictEqual(previous, entry) ? [] : [[index, storedEntry(entry, previous, call, results)]];
  });
  return { base, source: digest(source), length: ledger.length, changes };
}

function storedEntry(entry: RunLedgerEntry, previous: RunLedgerEntry | undefined, call: string, results?: Map<string, ToolResolution>): StoredEntry {
  const stored: StoredEntry = { ...entry };
  if ('payloadJson' in entry && entry.payloadJson === payloadOf(entry.inputJson)) delete stored.payloadJson;
  if (previous?.inputJson === entry.inputJson) delete stored.inputJson;
  const id = previous?.status === 'interrupted' && 'interruptionId' in previous ? toolUseId(call, previous.interruptionId) : undefined;
  const value = id === undefined ? undefined : results?.get(id);
  if (value !== undefined && 'valueJson' in entry && isDeepStrictEqual(JSON.parse(entry.valueJson), serialized(value))) {
    delete stored.valueJson;
    stored.result = [id!, digest(JSON.stringify(value))];
  }
  return stored;
}

function decodeSteps(records: StepRecord[], source: string, results: Map<string, ToolResolution>): RunContinuationState {
  let state: RunContinuationState | undefined;
  for (const record of records) {
    if (record.source !== digest(source)) throw new RunProtocolError('Claudapter was updated since the script started, and its wrapper changed.');
    if (state && record.base.logicalRunId !== state.logicalRunId) throw new RunProtocolError('Its steps belong to different runs.');
    const ledger = (state?.ledger ?? []).slice(0, record.length);
    for (const [index, stored] of record.changes) ledger[index] = restoredEntry(stored, ledger[index], results);
    if (ledger.length !== record.length || ledger.includes(undefined as never)) throw new RunProtocolError('A step record of this script is incomplete.');
    state = { ...record.base, source, ledger };
  }
  if (!state) throw new RunProtocolError('The script has no step records.');
  return state;
}

function restoredEntry(stored: StoredEntry, previous: RunLedgerEntry | undefined, results: Map<string, ToolResolution>): RunLedgerEntry {
  const { result, ...entry } = stored;
  entry.inputJson ??= previous?.inputJson;
  if (entry.inputJson === undefined) throw new RunProtocolError('A step record of this script is incomplete.');
  if (entry.status === 'interrupted') entry.payloadJson ??= payloadOf(entry.inputJson);
  if (result) {
    const [id, expected] = result;
    const value = results.get(id);
    if (value === undefined) throw new RunProtocolError('A tool result this script received is no longer in the conversation.');
    if (digest(JSON.stringify(value)) !== expected)
      throw new RunProtocolError('A tool result this script received has changed in the conversation, for example because Claude Code cleared old tool results.');
    entry.valueJson = JSON.stringify(serialized(value));
  }
  return entry as RunLedgerEntry;
}

/**
 * The interruption payload {tool, input} of a call with the arguments (name, input), in `run`'s serialization: the
 * same values under a different root, the first element of the serialized array.
 */
function payloadOf(inputJson: string): string | undefined {
  return inputJson.startsWith(ARGUMENTS_ROOT) ? PAYLOAD_ROOT + inputJson.slice(ARGUMENTS_ROOT.length) : undefined;
}
const ARGUMENTS_ROOT = '[[1,2],', PAYLOAD_ROOT = '[{"tool":1,"input":2},';

/** A host function's return value in `run`'s serialization, as JSON data: a string, or {error} with its text. */
function serialized(value: ToolResolution): unknown[] {
  return typeof value === 'string' ? [value] : [{ error: 1 }, value.error];
}

function digest(text: string): string {
  return createHash('sha256').update(text).digest('base64url');
}

/* --------------------------------- failures -------------------------------- */

/**
 * Stack positions inside the script. Errors a script catches itself count `run`'s own prefix lines; errors that
 * escape the script do not. Columns on the first line count the wrapper in front of the script.
 */
function positions(part: ReportPart, prefixLines: number): ReportPart {
  const map = (text: string) => text.replace(/run\.js:(\d+):(\d+)/g, (_, line: string, column: string) => {
    const scriptLine = Number(line) - prefixLines;
    const scriptColumn = scriptLine === 1 ? Number(column) - PRELUDE.length : Number(column);
    return 'run.js:' + Math.max(1, scriptLine) + ':' + Math.max(1, scriptColumn);
  });
  return typeof part === 'string' ? map(part) : [map(part[0]), part[1], map(part[2])];
}

function failureOutput(error: RunError, toolCalls?: string): string {
  const reason = error.code === 'RUN_USER_SOURCE_ERROR' ? 'The script could not run:\n' + positions(error.stack ?? error.message, 0)
    : error.code === 'RUN_DETACHED_BRIDGE_REQUEST' ? 'The script returned before a tool call finished: await every tools.* call.'
    : error.code === 'RUN_PROTOCOL_ERROR' ? 'The script could not be continued: ' + error.message
    : 'The script was stopped: ' + error.message;
  return toolCalls ? reason + '\n\nClaude Code already ran these tool calls of the script: ' + toolCalls + '. Do not repeat them unless they are needed again.' : reason;
}

let typeStrippingQuiet = false;
/**
 * `run` strips TypeScript with Node's experimental stripTypeScriptTypes. Its one-time ExperimentalWarning would print
 * into Claude Code's terminal, so the first use happens here with only that warning held back.
 */
function quietTypeStripping(): void {
  if (typeStrippingQuiet) return;
  typeStrippingQuiet = true;
  const emitWarning = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (!String(warning).includes('stripTypeScriptTypes')) (emitWarning as (...args: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try { nodeModule.stripTypeScriptTypes?.('const quiet = true;'); }
  finally { process.emitWarning = emitWarning; }
}
