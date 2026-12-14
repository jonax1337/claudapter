import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { parseOllamaUrl } from './ollama.js';

export interface CompatibleProvider {
  id: string; baseUrl: string; keyEnv: string;
  models: { id: string; upstream?: string; context: number; tools: boolean; vision: boolean }[];
}
/** Ollama local models are auto-detected at launch; absence keeps the default loopback probe. */
export interface OllamaSettings {
  /** false disables auto-detection and Ollama routing entirely. */
  enabled?: boolean;
  /** Absolute Ollama server address; defaults to OLLAMA_HOST or http://127.0.0.1:11434. */
  baseUrl?: string;
}
export interface FallbackRule {
  enabled: boolean; from: string; targets: string[]; scopes: string[];
  errors: ('rate_limit' | 'unavailable')[]; retries: number; timeoutMs: number; cooldownMs: number;
}
/** Profile names become directories and `model@profile` ids; they stay lowercase slugs. */
export const PROFILE_NAME = /^[a-z][a-z0-9-]{0,31}$/;
/** GPT agents are named after their model ID. Claude Code reserves ':' in agent names, skips names starting with '-' and ends the frontmatter at the first '---'. */
export const GPT_AGENT_NAME = /^(?!.*---)[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
/** What the plugin puts in front of an agent's name; hooks and requests carry the agent type with it. */
export const AGENT_PREFIX = 'claudapter:';
export interface Config {
  version: 1; chatgpt: boolean; claude: boolean;
  /** Profile activated when no --profile flag is given; absent keeps the native homes. */
  profile?: string;
  /** Legacy key of the removed TUI: still accepted so existing configs load, otherwise ignored. */
  model?: string;
  /** Legacy key of the removed TUI: still accepted so existing configs load, otherwise ignored. */
  modelEffort?: Record<string, string>;
  ollama?: OllamaSettings;
  /** GPT Code Mode on or off; absent follows CLAUDE_CODE_EXPERIMENTAL_CODE_MODE of the launch. */
  codeMode?: boolean;
  /** One sub-agent per ChatGPT model, written at launch; false turns them off. */
  gptAgents: boolean;
  /** Legacy key of the hand-configured agents: still accepted so existing configs load, otherwise ignored. */
  agents?: Record<string, string>;
  providers: CompatibleProvider[]; fallback: FallbackRule[];
}
export const defaults = (): Config => ({ version:1, chatgpt:true, claude:true, gptAgents:true, providers:[], fallback:[] });
export const configHome = () => {
  const home = process.env.CLAUDAPTER_HOME ?? join(homedir(), '.claudapter');
  if (!isAbsolute(home)) throw new Error('CLAUDAPTER_HOME must be an absolute trusted user directory.');
  return resolve(home);
};
export async function loadConfig(): Promise<Config> {
  try { return validateConfig(JSON.parse(await readFile(join(configHome(), 'config.json'),'utf8'))); }
  catch (e: any) { if (e.code === 'ENOENT') return defaults(); throw e; }
}
export async function saveConfig(config: Config) {
  validateConfig(config); await mkdir(configHome(),{recursive:true,mode:0o700});
  await writeFile(join(configHome(),'config.json'),JSON.stringify(config,null,2)+'\n',{mode:0o600});
}
const id = (x: unknown): x is string => typeof x === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(x);
function keys(value: any, allowed: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k=>!allowed.includes(k))) throw new Error('Invalid or unknown configuration field.');
}
export function validateConfig(value: any): Config {
  keys(value,['version','chatgpt','claude','profile','model','modelEffort','ollama','codeMode','gptAgents','providers','agents','fallback']);
  const c = {...defaults(),...value};
  if (c.version!==1 || typeof c.chatgpt!=='boolean' || typeof c.claude!=='boolean' || !Array.isArray(c.providers) || !Array.isArray(c.fallback)) throw new Error('Invalid Claudapter configuration.');
  if (c.profile!==undefined && !PROFILE_NAME.test(c.profile)) throw new Error('Default profile must be a lowercase slug profile name.');
  if (c.codeMode!==undefined && typeof c.codeMode!=='boolean') throw new Error('codeMode must be true or false.');
  if (typeof c.gptAgents!=='boolean') throw new Error('gptAgents must be true or false.');
  if (c.ollama !== undefined) {
    keys(c.ollama,['enabled','baseUrl']);
    if (c.ollama.enabled !== undefined && typeof c.ollama.enabled !== 'boolean') throw new Error('Ollama enabled must be a boolean.');
    if (c.ollama.baseUrl !== undefined && typeof c.ollama.baseUrl !== 'string') throw new Error('Ollama baseUrl must be a server address.');
    if (c.ollama.baseUrl) parseOllamaUrl(c.ollama.baseUrl,'Ollama baseUrl');
  }
  const seen = new Set<string>(['anthropic','chatgpt','ollama']);
  for (const p of c.providers) {
    keys(p,['id','baseUrl','keyEnv','models']);
    if (!id(p.id) || seen.has(p.id) || !/^[A-Z][A-Z0-9_]+$/.test(p.keyEnv) || /^(ANTHROPIC|CLAUDE|CODEX|CLAUDAPTER|OPENAI)_/.test(p.keyEnv)) throw new Error('Provider ID/keyEnv must be unique and separate from built-in account credentials.');
    seen.add(p.id);
    const url = new URL(p.baseUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('Compatible providers require an explicit HTTPS base URL without credentials or query.');
    if (!Array.isArray(p.models) || !p.models.length) throw new Error('Provider needs explicit models.');
    for (const m of p.models) {
      keys(m,['id','upstream','context','tools','vision']);
      if (!id(m.id) || (m.upstream && !id(m.upstream)) || !Number.isSafeInteger(m.context) || m.context < 1024 || typeof m.tools!=='boolean' || typeof m.vision!=='boolean') throw new Error('Invalid provider model capabilities.');
    }
  }
  for (const r of c.fallback) {
    keys(r,['enabled','from','targets','scopes','errors','retries','timeoutMs','cooldownMs']);
    if (typeof r.enabled!=='boolean' || !id(r.from) || !Array.isArray(r.targets) || !r.targets.length || r.targets.length>3 || !r.targets.every(id) || new Set([r.from,...r.targets]).size!==r.targets.length+1) throw new Error('Fallback requires 1-3 distinct explicit targets.');
    if (!Array.isArray(r.scopes) || !r.scopes.length || !r.scopes.every((s: string)=>s==='main'||GPT_AGENT_NAME.test(s))) throw new Error('Fallback scope must be main or a GPT agent name (a ChatGPT model ID).');
    if (!Array.isArray(r.errors) || !r.errors.length || !r.errors.every((e: string)=>['rate_limit','unavailable'].includes(e))) throw new Error('Fallback supports only explicit rate_limit/unavailable errors.');
    for (const [key,min,max] of [['retries',0,2],['timeoutMs',1000,300000],['cooldownMs',1000,86400000]] as const)
      if (!Number.isSafeInteger(r[key]) || r[key]<min || r[key]>max) throw new Error('Invalid bounded fallback ' + key + '.');
  }
  const scopes = new Set();
  for (const r of c.fallback.filter((r: FallbackRule)=>r.enabled)) for (const scope of r.scopes) {
    const key = r.from + ':' + scope; if (scopes.has(key)) throw new Error('Overlapping fallback policies.'); scopes.add(key);
  }
  return c;
}
