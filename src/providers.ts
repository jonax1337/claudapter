import type { IncomingMessage } from 'node:http';
import { createHash } from 'node:crypto';
import type { Config } from './config.js';
import { CodexAuth } from './auth.js';
import type { Model } from './models.js';
import { ollamaEndpoint } from './ollama.js';
import { ClaudeAccountAuth, profileClaudeHome } from './profiles.js';
import { toResponsesRequest, withoutAttribution, withoutBridgeBlocks } from './translate.js';
import type { ScriptMarks } from './code-mode.js';

export interface ProviderRequest {
  model: Model; body: any; request: IncomingMessage; path: string; signal: AbortSignal;
  /** Claude Code's session; ChatGPT receives it as `session-id`. */
  session: string;
  /** ChatGPT prompt-cache scope, see `promptCacheKey`. */
  cacheKey: string;
  /** Sees the exact ChatGPT payload before it is sent; used for privacy-safe cache diagnostics. */
  onPayload?: (payload: Record<string, unknown>) => void;
  /** ChatGPT sees Claude Code's tools through the REPL tool, see code-mode.ts; the marks key reads the history's scripts. */
  codeMode?: ScriptMarks;
}
/**
 * One prompt cache per conversation, as Codex keys it per thread: sub-agents and side requests (titles, classifiers)
 * have prompts of their own and would only crowd the main conversation's cache, while compaction shares its prefix.
 * Without a session header the start of the conversation identifies it, so the key holds while the conversation grows.
 */
export function promptCacheKey(identity: {session?: string; agent?: string; requestClass?: string}, body: {system?: unknown; messages?: unknown[]}): string {
  const scope = [identity.agent ? 'agent:' + identity.agent : '', identity.requestClass === 'auxiliary' ? 'auxiliary' : ''].filter(Boolean);
  if (identity.session && !scope.length) return identity.session;
  const origin = identity.session ? [identity.session] : [withoutAttribution(body.system) ?? null, body.messages?.[0] ?? null];
  // Claude Code moves cache_control markers between requests; they mark breakpoints, not conversation content.
  const content = JSON.stringify([...origin, ...scope], (key, value) => key === 'cache_control' ? undefined : value);
  return createHash('sha256').update(content).digest('hex').slice(0, 32);
}

/** The transport boundary shares model enumeration/readiness through the registry. */
export class Providers {
  constructor(readonly config: Config, readonly auth: CodexAuth, readonly send: typeof fetch = fetch) {}
  async request(input: ProviderRequest): Promise<Response> {
    const {model,body,request,path,session,cacheKey,signal,onPayload,codeMode} = input;
    if (model.provider==='chatgpt') {
      if (!this.config.chatgpt) throw new Error('ChatGPT provider is disabled.');
      const credential = await this.auth.credentials();
      const payload = toResponsesRequest(body,{model:model.upstream,sessionId:cacheKey,codeMode});
      const effort = (payload.reasoning as any).effort;
      if (model.efforts.length && !model.efforts.includes(effort)) throw new Error('Requested reasoning effort is not supported by this model.');
      onPayload?.(payload);
      return this.send('https://chatgpt.com/backend-api/codex/responses', {
        method:'POST',redirect:'error',signal,
        headers:{authorization:'Bearer '+credential.accessToken,'chatgpt-account-id':credential.accountId,
          'content-type':'application/json',accept:'text/event-stream',originator:'codex_cli_rs','session-id':session},
        body:JSON.stringify(payload)
      });
    }
    const headers = new Headers({'content-type':'application/json'});
    let url: string;
    if (model.provider==='anthropic' || model.provider.startsWith('anthropic@')) {
      if (!this.config.claude) throw new Error('Claude provider is disabled.');
      url='https://api.anthropic.com';
      for (const [key,value] of Object.entries(request.headers))
        if (value && (key.startsWith('anthropic-') || key.startsWith('x-claude-code-') || key.startsWith('x-stainless-') || ['authorization','x-api-key','user-agent','x-app'].includes(key)))
          headers.set(key,Array.isArray(value)?value.join(', '):value);
      // A profile account keeps every native Claude header but speaks with its own read-only OAuth token.
      if (model.provider!=='anthropic') {
        const account = new ClaudeAccountAuth(profileClaudeHome(model.provider.slice('anthropic@'.length)));
        headers.set('authorization','Bearer '+await account.accessToken());
      }
      if (headers.get('authorization')==='Bearer claudapter-local-only') throw new Error('No Claude credential is configured.');
    } else if (model.provider === 'ollama') {
      // Ollama speaks the Anthropic Messages protocol natively and needs no credential; keys are ignored there.
      if (this.config.ollama?.enabled === false) throw new Error('Ollama provider is disabled.');
      url = ollamaEndpoint(this.config).baseUrl;
      headers.set('anthropic-version', String(request.headers['anthropic-version'] ?? '2023-06-01'));
    } else {
      const provider = this.config.providers.find(p=>p.id===model.provider);
      if (!provider) throw new Error('Provider not configured.');
      const key = process.env[provider.keyEnv];
      if (!key) throw new Error('Provider credential environment variable is missing: '+provider.keyEnv);
      url=provider.baseUrl;
      headers.set('authorization','Bearer '+key);
      headers.set('anthropic-version',String(request.headers['anthropic-version'] ?? '2023-06-01'));
      const beta=String(request.headers['anthropic-beta'] ?? '').split(',').filter(b=>!b.trim().startsWith('oauth')).join(',');
      if (beta) headers.set('anthropic-beta',beta);
    }
    return this.send(url.replace(/\/$/,'')+path,{method:'POST',headers,body:JSON.stringify({...withoutBridgeBlocks(body),model:model.upstream}),redirect:'error',signal});
  }
}

/** Hashes are cut to this many hex digits: enough to tell payloads apart, too short to carry content. */
const SHAPE_HASH_LENGTH = 12;
/** Cache keys remembered for prefix comparison; the least recently used is forgotten beyond this. */
const SHAPE_KEYS_MAX = 64;

/** Privacy-safe outline of one ChatGPT payload for prompt-cache diagnostics: hashes, counts and names, never content. */
export interface PromptShape {
  cacheKey: string; tools: string; toolNames: string[]; items: number;
  /** The tools differ from the previous payload under the same cache key, which changes the prompt prefix even when the input is append-only. */
  toolsChanged: boolean;
  /** First input item that differs from the previous payload under the same cache key. */
  firstChangedItem: number | 'append-only' | 'new-key';
  changedItemType?: string;
}

/** Remembers each cache key's previous payload as item hashes to locate where a prompt stopped being a prefix. */
export class PromptShapes {
  readonly #items = new Map<string, { items: string[]; tools: string }>();
  observe(payload: Record<string, unknown>): PromptShape {
    const key = String(payload.prompt_cache_key ?? '');
    const input = payload.input as Record<string, unknown>[];
    const tools = (payload.tools ?? []) as { name: string }[];
    const items = input.map(shortHash);
    const toolsHash = shortHash(tools);
    const previous = this.#items.get(key);
    this.#items.delete(key);
    this.#items.set(key, { items, tools: toolsHash });
    if (this.#items.size > SHAPE_KEYS_MAX) this.#items.delete(this.#items.keys().next().value!);
    const changed = previous ? previous.items.findIndex((hash, index) => hash !== items[index]) : -1;
    return {
      cacheKey: shortHash(key), tools: toolsHash, toolsChanged: !!previous && previous.tools !== toolsHash,
      toolNames: tools.map(tool => tool.name), items: items.length,
      firstChangedItem: !previous ? 'new-key' : changed === -1 ? 'append-only' : changed,
      ...(changed >= 0 ? { changedItemType: String(input[changed]?.type ?? 'removed') } : {}),
    };
  }
}

function shortHash(value: unknown): string {
  return createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex').slice(0, SHAPE_HASH_LENGTH);
}
