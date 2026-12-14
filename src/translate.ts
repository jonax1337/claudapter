/**
 * Anthropic Messages <-> OpenAI Responses, both directions.
 *
 * Pure functions on purpose: this is where the whole bridge can go subtly
 * wrong (a tool call that loses its id, a stop reason that makes the harness
 * hang waiting for more), so it is the part that is worth testing properly.
 *
 * Shapes on the Codex side come from openai/codex: request per
 * `codex-rs/codex-api/src/common.rs`, events per
 * `codex-rs/codex-api/src/sse/responses.rs`.
 */

import { codeModeTools, collapseScripts, isScriptSignature, type ScriptMarks } from './code-mode.js';

/* ------------------------------ request side ------------------------------ */

export interface AnthropicBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
  source?: { type?: string; media_type?: string; data?: string; url?: string };
  thinking?: string;
  signature?: string;
  tool_name?: string;
  /** A `tool_addition` block declaring a tool from this point of the conversation on. */
  tool?: { type?: string; definition?: AnthropicTool };
}

export interface AnthropicTool { name: string; description?: string; input_schema?: unknown; type?: string }

export interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: string | AnthropicBlock[];
}

export interface AnthropicRequest {
  model?: string;
  system?: string | AnthropicBlock[];
  messages?: AnthropicMessage[];
  tools?: AnthropicTool[];
  stream?: boolean;
  thinking?: { type?: string; budget_tokens?: number };
  tool_choice?: { type: string; name?: string; disable_parallel_tool_use?: boolean };
  output_config?: { effort?: string; format?: unknown };
}

type ResponsesItem = Record<string, unknown>;

/**
 * GPT reasoning travels through Claude Code as a thinking block whose signature carries the encrypted reasoning,
 * so the next request can hand GPT its own chain of thought back. Only the model that wrote it can decrypt it.
 */
const REASONING_SIGNATURE_PREFIX = 'claudapter-reasoning:v1:';

export function isBridgeReasoningSignature(signature: unknown): boolean {
  return typeof signature === 'string' && signature.startsWith(REASONING_SIGNATURE_PREFIX);
}
function reasoningSignature(model: string, encrypted: string): string {
  return REASONING_SIGNATURE_PREFIX + model + ':' + encrypted;
}
/** The encrypted reasoning if this signature was issued for `model`; reasoning from another model is unreadable. */
function encryptedReasoningFor(model: string, signature: unknown): string | undefined {
  const own = REASONING_SIGNATURE_PREFIX + model + ':';
  return typeof signature === 'string' && signature.startsWith(own) ? signature.slice(own.length) : undefined;
}

function blocksOf(content: string | AnthropicBlock[]): AnthropicBlock[] {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : content;
}

/**
 * Claude Code opens the system prompt with an attribution block (client, version and a conversation fingerprint).
 * The Anthropic API strips it when it is the first system block, so the model never reads it; the bridge does the same.
 */
const ATTRIBUTION_PREFIX = 'x-anthropic-billing-header:';

/** The system prompt as the model sees it: without the attribution block. */
export function withoutAttribution<T>(system: string | AnthropicBlock[] | T): string | AnthropicBlock[] | T {
  if (!Array.isArray(system)) return system;
  const first = system[0] as AnthropicBlock | undefined;
  return first?.type === 'text' && first.text?.startsWith(ATTRIBUTION_PREFIX) ? system.slice(1) : system;
}

function textOf(system: string | AnthropicBlock[] | undefined): string | undefined {
  if (!system) return undefined;
  const prompt = withoutAttribution(system);
  if (typeof prompt === 'string') return prompt;
  const joined = prompt.map((block) => {
    if (block.type !== 'text') throw new Error('Unsupported system block: ' + block.type);
    return block.text ?? '';
  }).filter(Boolean).join('\n\n');
  return joined || undefined;
}

/** Images must reach the vision input, never the text tokenizer. */
function imageContent(block: AnthropicBlock): ResponsesItem {
  const source = block.source;
  let url: string;
  if (source?.type === 'base64' && source.data && /^image\/(png|jpeg|webp|gif)$/.test(source.media_type ?? '')) {
    url = 'data:' + source.media_type + ';base64,' + source.data;
  } else if (source?.type === 'url' && source.url) {
    url = source.url;
  } else {
    throw new Error('Unsupported image source in the ChatGPT bridge.');
  }
  return { type: 'input_image', image_url: url, detail: 'auto' };
}

/** Keep plain results as strings and multimodal results as typed content. */
function resultOutput(content: unknown): string | ResponsesItem[] {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = content.map((entry): ResponsesItem => {
      const block = entry as AnthropicBlock | null;
      if (block?.type === 'image') return imageContent(block);
      if (block?.type === 'tool_reference') return {type:'input_text',text:'Available tool: ' + block.tool_name};
      if (block?.type !== 'text') throw new Error('Unsupported tool result block: ' + block?.type);
      return { type: 'input_text', text: block.text ?? '' };
    });
    return parts.some((part) => part.type === 'input_image') ? parts : parts.map((part) => part.text).join('\n');
  }
  return content === undefined ? '' : JSON.stringify(content);
}

/** Thinking budgets (tokens) from which a request asks for high, or only low, reasoning effort. */
const HIGH_EFFORT_BUDGET = 16000;
const LOW_EFFORT_BUDGET = 2000;

/**
 * Reasoning effort for the backend. Anthropic expresses "think harder" as a
 * token budget, so it is mapped onto the three levels Codex accepts rather
 * than passed through.
 */
function effortFor(request: AnthropicRequest): string {
  if (request.output_config?.effort) return request.output_config.effort;
  const budget = request.thinking?.budget_tokens;
  if (!budget) return 'medium';
  if (budget >= HIGH_EFFORT_BUDGET) return 'high';
  if (budget <= LOW_EFFORT_BUDGET) return 'low';
  return 'medium';
}

/**
 * The tools Claude Code offers in this request: the request tools, then tools a `tool_addition` in a system turn
 * declares from that point of the conversation on.
 */
export function declaredTools(request: AnthropicRequest): AnthropicTool[] {
  const declared = new Map((request.tools ?? []).map(tool => [tool.name, tool]));
  for (const message of request.messages ?? []) {
    if ((message.role as string) !== 'system') continue;
    for (const block of blocksOf(message.content)) {
      if (block.type !== 'tool_addition') continue;
      const definition = block.tool?.type === 'tool_definition' ? block.tool.definition : undefined;
      if (typeof definition?.name !== 'string' || !definition.name) throw new Error('Unsupported tool addition: ' + block.tool?.type);
      declared.set(definition.name, definition);
    }
  }
  return [...declared.values()];
}

/** The Codex Responses request for an Anthropic request; `codeMode` holds the marks key when GPT Code Mode is on. */
export function toResponsesRequest(
  request: AnthropicRequest,
  options: { model: string; sessionId: string; codeMode?: ScriptMarks },
): Record<string, unknown> {
  if (request.output_config?.format) throw new Error('Structured output formats are not supported by the ChatGPT bridge.');
  const extra = request as unknown as Record<string,unknown>;
  const management=extra.context_management as {edits?: {type:string;keep?:unknown}[]} | undefined;
  if (management && (!Array.isArray(management.edits) || management.edits.some(edit=>edit.type!=='clear_thinking_20251015' || edit.keep!=='all')))
    throw new Error('Unsupported context management edits; only retaining all thinking is supported.');
  for (const field of ['mcp_servers','container','service_tier','stop_sequences','temperature','top_p','top_k'])
    if (extra[field] !== undefined) throw new Error('Unsupported ChatGPT request field: ' + field);
  const input: ResponsesItem[] = [];
  const instructions = textOf(request.system);
  const declared = declaredTools(request);
  const messages = options.codeMode ? collapseScripts(request.messages ?? [], options.codeMode) : request.messages ?? [];

  for (const message of messages) {
    if ((message.role as string) === 'system') input.push(...systemItems(message));
    else input.push(...messageItems(message, options.model));
  }

  // Every declared tool is checked, also those that only scripts can reach in Code Mode.
  let tools = declared.map(functionTool);
  if (options.codeMode) tools = codeModeTools(declared).map(functionTool);
  const choice = request.tool_choice;
  if (choice && !['auto','any','none','tool'].includes(choice.type)) throw new Error('Unsupported tool_choice.');
  if (choice?.type==='tool' && !tools.some(t=>t.name===choice.name)) throw new Error('Named tool_choice is not available.');

  // Codex sends the base instructions as the first input item rather than the `instructions` field (codex-rs
  // core/src/client.rs, BaseInstructionsFragment), so the system prompt sits where it does for the official client.
  if (instructions) input.unshift({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: instructions }] });
  return {
    model: options.model,
    input,
    ...(tools.length ? { tools, tool_choice: choice?.type==='tool' ? {type:'function',name:choice.name} : choice?.type==='any' ? 'required' : choice?.type ?? 'auto',
      // Claude Code asks for independent calls in one turn; refusing them would contradict its own instructions.
      // In Code Mode, independent calls go into one script, so a turn holds one call the gateway can follow.
      parallel_tool_calls: !options.codeMode && choice?.disable_parallel_tool_use !== true } : {}),
    reasoning: { effort: effortFor(request), summary: 'auto' },
    store: false,
    stream: true,
    include: ['reasoning.encrypted_content'],
    prompt_cache_key: options.sessionId,
  };
}

function functionTool(tool: AnthropicTool): ResponsesItem {
  if (tool.type && tool.type !== 'custom') throw new Error('Unsupported hosted tool type: ' + tool.type);
  return {
    type: 'function',
    name: tool.name,
    description: tool.description ?? '',
    strict: false,
    parameters: tool.input_schema ?? { type: 'object', properties: {} },
  };
}

/**
 * Claude Code sends reminders, hook context and late tool declarations as `role: "system"` turns in the history.
 * The backend refuses that role outright ("System messages are not allowed"), so the text becomes a developer message
 * at the same position. Folded into the system prompt instead, it would change the front of every later prompt and
 * defeat prompt caching. A late tool joins the declared tools (see `declaredTools`), which have no position on the
 * Responses side.
 */
function systemItems(message: AnthropicMessage): ResponsesItem[] {
  // cache_control only marks a cache breakpoint, like inside blocks.
  const field = Object.keys(message).find(key => key !== 'role' && key !== 'content' && key !== 'cache_control');
  if (field) throw new Error('Unsupported system turn field: ' + field + '. Switch this conversation to a Claude model or start a new one with /clear.');
  const content: ResponsesItem[] = [];
  for (const block of blocksOf(message.content)) {
    if (block.type === 'text') {
      if (block.text) content.push({ type: 'input_text', text: block.text });
    } else if (block.type !== 'tool_addition') throw new Error('Unsupported system turn block: ' + block.type);
  }
  return content.length ? [{ type: 'message', role: 'developer', content }] : [];
}

/**
 * Text and tool traffic are separate item kinds on the Responses side, so
 * one Anthropic message can become several items - and their order has to
 * survive, or a tool result arrives before the call it answers.
 */
function messageItems(message: AnthropicMessage, model: string): ResponsesItem[] {
  const role = message.role === 'assistant' ? 'assistant' : 'user';
  const items: ResponsesItem[] = [];
  let pendingText: string[] = [];
  const flush = (): void => {
    if (!pendingText.length) return;
    items.push({
      type: 'message',
      role,
      content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text: pendingText.join('') }],
    });
    pendingText = [];
  };

  for (const block of blocksOf(message.content)) {
    if (block.type === 'text') {
      pendingText.push(block.text ?? '');
    } else if (block.type === 'thinking' && isScriptSignature(block.signature)) {
      // A Code Mode mark outside Code Mode: the script's tool calls stay in the history as plain calls.
    } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
      const encrypted = encryptedReasoningFor(model, block.signature);
      if (encrypted) { flush(); items.push(reasoningItem(block.thinking, encrypted)); }
      else pendingText.push('[Prior reasoning summary]\n' + block.thinking + '\n[/Prior reasoning summary]');
    } else if (block.type === 'image') {
      flush();
      if (role !== 'user') throw new Error('Images in assistant messages are not supported by the ChatGPT bridge.');
      items.push({ type: 'message', role, content: [imageContent(block)] });
    } else if (block.type === 'tool_use') {
      if (!block.id || !block.name) throw new Error('Tool call needs an ID and name.');
      flush();
      items.push({
        type: 'function_call',
        name: block.name ?? '',
        arguments: JSON.stringify(block.input ?? {}),
        call_id: block.id ?? '',
      });
    } else if (block.type === 'tool_result') {
      if (!block.tool_use_id) throw new Error('Tool result needs a call ID.');
      flush();
      let output=resultOutput(block.content);
      if (block.is_error) output=typeof output==='string'?'Tool execution failed: '+output:[{type:'input_text',text:'Tool execution failed.'},...output];
      items.push({
        type: 'function_call_output',
        call_id: block.tool_use_id ?? '',
        output,
      });
    } else throw new Error('Unsupported conversation block: ' + block.type);
  }
  flush();
  return items;
}

/**
 * Bridge thinking blocks carry GPT reasoning or Code Mode script state that Claude, GLM or Ollama would reject as
 * forged; they are removed before a conversation that switched away from GPT reaches another provider. A script's
 * tool calls stay behind as ordinary tool_use and tool_result blocks.
 */
export function withoutBridgeBlocks<T extends { messages?: unknown }>(body: T): T {
  if (!Array.isArray(body.messages)) return body;
  const bridged = (block: AnthropicBlock) => block.type === 'thinking' && (isBridgeReasoningSignature(block.signature) || isScriptSignature(block.signature));
  const messages = (body.messages as AnthropicMessage[])
    .map(message => typeof message.content === 'string' ? message : { ...message, content: message.content.filter(block => !bridged(block)) })
    .filter(message => typeof message.content === 'string' || message.content.length);
  return { ...body, messages };
}

function reasoningItem(summary: string, encrypted: string): ResponsesItem {
  return { type: 'reasoning', summary: summary ? [{ type: 'summary_text', text: summary }] : [], encrypted_content: encrypted };
}

/* ------------------------------ response side ----------------------------- */

export interface AnthropicEvent {
  event: string;
  data: Record<string, unknown>;
}

/**
 * Accumulates one Anthropic response and emits its event sequence.
 *
 * Anthropic numbers content blocks and demands start/stop around each, so this
 * has to remember which block is open; Codex sends text deltas, reasoning
 * deltas and whole function-call items interleaved. In Code Mode one response can
 * span several backend turns and blocks the gateway adds itself.
 */
export class TurnTranslator {
  #index = -1;
  #open: 'text' | 'thinking' | null = null;
  #started = false;
  #usage: Record<string, number> = {};
  /** The response's blocks in the order they were streamed, as Claude Code will store them. */
  #content: AnthropicBlock[] = [];
  readonly model: string;
  /** The backend model name that encrypted the reasoning; the request side matches signatures against it. */
  readonly reasoningModel: string;

  constructor(model: string, reasoningModel = model) {
    this.model = model;
    this.reasoningModel = reasoningModel;
  }

  /** Translate one backend SSE event. Returns the Anthropic events it produces. */
  handle(event: Record<string, unknown>): AnthropicEvent[] {
    const type = event.type as string | undefined;
    const delta = typeof event.delta === 'string' ? event.delta : undefined;
    if (type === 'response.refusal.delta' && delta !== undefined) return this.#textDelta(delta);

    if (type === 'response.output_text.delta' && delta !== undefined) return this.#textDelta(delta);
    if (
      (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') &&
      delta !== undefined
    ) {
      return this.#thinkingDelta(delta);
    }
    if (type === 'response.reasoning_summary_part.added') return this.#summaryPartAdded();
    if (type === 'response.output_item.done') return this.#itemDone(event.item as Record<string, unknown> | undefined);
    if (type === 'response.completed') return [...this.complete(event.response as Record<string, unknown> | undefined), ...this.finish()];
    if (type === 'response.failed' || type === 'response.incomplete') {
      return this.#failed();
    }
    return [];
  }

  /**
   * Ends one backend turn without ending the response. Output tokens add up over the turns of a response; input and
   * cached tokens are the last turn's, which is the size of the conversation as the model last saw it.
   */
  complete(response: Record<string, unknown> | undefined): AnthropicEvent[] {
    const usage = (response?.usage ?? {}) as Record<string, unknown>;
    const cached = (usage.input_tokens_details as Record<string, unknown> | undefined)?.cached_tokens;
    for(const value of [usage.input_tokens,usage.output_tokens,...(cached===undefined?[]:[cached])])
      if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0)throw new Error('Missing or invalid upstream token usage.');
    if(typeof cached==='number' && cached>Number(usage.input_tokens))throw new Error('Invalid upstream cached token usage.');
    this.#usage = {
      input_tokens: Math.max(0, Number(usage.input_tokens ?? 0) - Number(cached ?? 0)),
      output_tokens: (this.#usage.output_tokens ?? 0) + Number(usage.output_tokens ?? 0),
    };
    if (typeof cached === 'number') this.#usage.cache_read_input_tokens = cached;
    return [...this.#start(), ...this.#closeOpen()];
  }

  /** Blocks the gateway adds on its own (Code Mode marks, script tool calls and notices), emitted whole. */
  blocks(blocks: AnthropicBlock[]): AnthropicEvent[] {
    const events = [...this.#start(), ...this.#closeOpen()];
    for (const block of blocks) {
      this.#index += 1;
      this.#content.push(structuredClone(block));
      if (block.type === 'thinking') {
        events.push(
          blockStart(this.#index, { type: 'thinking', thinking: '', signature: '' }),
          blockDelta(this.#index, { type: 'thinking_delta', thinking: block.thinking ?? '' }),
          blockDelta(this.#index, { type: 'signature_delta', signature: block.signature ?? '' }),
        );
      } else if (block.type === 'tool_use') {
        events.push(
          blockStart(this.#index, { type: 'tool_use', id: block.id, name: block.name, input: {} }),
          blockDelta(this.#index, { type: 'input_json_delta', partial_json: JSON.stringify(block.input ?? {}) }),
        );
      } else if (block.type === 'text') {
        events.push(blockStart(this.#index, { type: 'text', text: '' }), blockDelta(this.#index, { type: 'text_delta', text: block.text ?? '' }));
      } else throw new Error('Unsupported gateway block: ' + block.type);
      events.push(blockStop(this.#index));
    }
    return events;
  }

  /** The closing events. Safe to call once; the stream ends with these. */
  finish(): AnthropicEvent[] {
    return [
      ...this.#start(),
      ...this.#closeOpen(),
      {
        event: 'message_delta',
        data: {
          type: 'message_delta',
          // Without `tool_use` here the harness treats a tool call as the end
          // of the turn and never runs it.
          delta: { stop_reason: this.#stopReason(), stop_sequence: null },
          // A response the gateway answers alone has no upstream usage; it reports none rather than an estimate.
          usage: { input_tokens: 0, output_tokens: 0, ...this.#usage },
        },
      },
      { event: 'message_stop', data: { type: 'message_stop' } },
    ];
  }

  /** The blocks streamed so far. */
  content(): AnthropicBlock[] {
    return structuredClone(this.#content);
  }

  get hasToolUse(): boolean {
    return this.#content.some(block => block.type === 'tool_use');
  }

  /** The same turn as one non-streaming Messages response. */
  toMessage(): Record<string, unknown> {
    return {
      id: newMessageId(),
      type: 'message',
      role: 'assistant',
      model: this.model,
      content: this.content(),
      stop_reason: this.#stopReason(),
      stop_sequence: null,
      usage: { input_tokens: this.#usage.input_tokens ?? 0, output_tokens: this.#usage.output_tokens ?? 0, ...(this.#usage.cache_read_input_tokens!==undefined?{cache_read_input_tokens:this.#usage.cache_read_input_tokens}:{}) },
    };
  }

  #stopReason(): 'tool_use' | 'end_turn' {
    return this.hasToolUse ? 'tool_use' : 'end_turn';
  }

  #textDelta(text: string): AnthropicEvent[] {
    const events = [...this.#start(), ...this.#openBlock('text')];
    this.#current().text += text;
    events.push(blockDelta(this.#index, { type: 'text_delta', text }));
    return events;
  }

  /** GPT reasoning is shown as native Claude Code thinking, not mixed into the answer text. */
  #thinkingDelta(thinking: string): AnthropicEvent[] {
    const events = [...this.#start(), ...this.#openBlock('thinking')];
    this.#current().thinking += thinking;
    events.push(blockDelta(this.#index, { type: 'thinking_delta', thinking }));
    return events;
  }

  /** Summary parts are separate paragraphs; joined directly their bold headings run together. */
  #summaryPartAdded(): AnthropicEvent[] {
    return this.#open === 'thinking' && this.#current().thinking ? this.#thinkingDelta('\n\n') : [];
  }

  #itemDone(item: Record<string, unknown> | undefined): AnthropicEvent[] {
    if (item?.type === 'reasoning') return this.#reasoningDone(item);
    if (item?.type === 'function_call') return this.#functionCallDone(item);
    return [];
  }

  /** Seals the thinking block with the encrypted reasoning so the next request can return it to GPT. */
  #reasoningDone(item: Record<string, unknown>): AnthropicEvent[] {
    if (typeof item.encrypted_content !== 'string') return this.#open === 'thinking' ? this.#closeOpen() : [];
    const events = [...this.#start(), ...this.#openBlock('thinking')];
    return [...events, ...this.#sealThinking(item.encrypted_content), ...this.#closeOpen()];
  }

  // Function calls arrive whole rather than as argument deltas: the CLI
  // ignores `response.function_call_arguments.delta` and reads the finished
  // item, so we do the same and emit one complete tool_use block.
  #functionCallDone(item: Record<string, unknown>): AnthropicEvent[] {
    const id = String(item.call_id ?? item.id ?? '');
    const name = String(item.name ?? '');
    const argumentsJson = typeof item.arguments === 'string' ? item.arguments : '{}';
    if (!id || !name) throw new Error('Malformed upstream tool call.');
    const input = parseToolInput(argumentsJson);
    const events = [...this.#start(), ...this.#closeOpen()];
    this.#index += 1;
    this.#content.push({ type: 'tool_use', id, name, input });
    events.push(
      blockStart(this.#index, { type: 'tool_use', id, name, input: {} }),
      blockDelta(this.#index, { type: 'input_json_delta', partial_json: argumentsJson }),
      blockStop(this.#index),
    );
    return events;
  }

  #failed(): AnthropicEvent[] {
    return [
      ...this.#start(),
      ...this.#closeOpen(),
      {
        event: 'error',
        data: {
          type: 'error',
          error: {
            type: 'api_error',
            message: 'The ChatGPT backend ended the turn early.',
          },
        },
      },
    ];
  }

  #start(): AnthropicEvent[] {
    if (this.#started) return [];
    this.#started = true;
    return [
      {
        event: 'message_start',
        data: {
          type: 'message_start',
          message: {
            id: newMessageId(),
            type: 'message',
            role: 'assistant',
            model: this.model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        },
      },
    ];
  }

  #current(): AnthropicBlock & { text: string; thinking: string } {
    return this.#content.at(-1) as AnthropicBlock & { text: string; thinking: string };
  }

  #closeOpen(): AnthropicEvent[] {
    if (!this.#open) return [];
    // A thinking block always carries a bridge signature, so it can never pass as genuine Claude thinking.
    const events = this.#open === 'thinking' && !this.#current().signature ? this.#sealThinking('') : [];
    this.#open = null;
    return [...events, blockStop(this.#index)];
  }

  #sealThinking(encrypted: string): AnthropicEvent[] {
    const signature = reasoningSignature(this.reasoningModel, encrypted);
    this.#current().signature = signature;
    return [blockDelta(this.#index, { type: 'signature_delta', signature })];
  }

  #openBlock(kind: 'text' | 'thinking'): AnthropicEvent[] {
    if (this.#open === kind) return [];
    const events = this.#closeOpen();
    this.#index += 1;
    this.#open = kind;
    const block = kind === 'text' ? { type: 'text', text: '' } : { type: 'thinking', thinking: '', signature: '' };
    this.#content.push(block);
    events.push(blockStart(this.#index, { ...block }));
    return events;
  }
}

function newMessageId(): string {
  return 'msg_' + Math.random().toString(36).slice(2, 14);
}

function blockStart(index: number, contentBlock: Record<string, unknown>): AnthropicEvent {
  return {
    event: 'content_block_start',
    data: { type: 'content_block_start', index, content_block: contentBlock },
  };
}

function blockDelta(index: number, delta: Record<string, unknown>): AnthropicEvent {
  return { event: 'content_block_delta', data: { type: 'content_block_delta', index, delta } };
}

function blockStop(index: number): AnthropicEvent {
  return { event: 'content_block_stop', data: { type: 'content_block_stop', index } };
}

/** Never execute a malformed call with invented empty arguments. */
function parseToolInput(argumentsJson: string): unknown {
  const value = JSON.parse(argumentsJson);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Malformed tool input.');
  return value;
}

/** Split a `text/event-stream` body into parsed `data:` payloads. */
export async function* readServerSentEvents(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<Record<string, unknown>, void, unknown> {
  const decoder = new TextDecoder('utf-8',{fatal:true});
  let buffer = '';
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    if (buffer.length > 4 * 1024 * 1024) throw new Error('SSE frame exceeds 4 MiB.');
    let boundary = /\r?\n\r?\n/.exec(buffer);
    while (boundary) {
      const frame = buffer.slice(0, boundary.index);
      buffer = buffer.slice(boundary.index + boundary[0].length);
      const data = frame
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .join('\n');
      if (data && data !== '[DONE]') {
        yield JSON.parse(data) as Record<string, unknown>;
      }
      boundary = /\r?\n\r?\n/.exec(buffer);
    }
  }
  if (buffer.trim()) throw new Error('Truncated SSE frame.');
}
