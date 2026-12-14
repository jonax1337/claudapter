import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { defaults } from '../dist/config.js';
import { prepareSession } from '../dist/launcher.js';

const catalog=[
  {slug:'gpt-6.3-astra',display_name:'GPT-6.3-Astra',description:'Our most capable and intuitive model.',priority:1,context_window:272000},
  {slug:'gpt-6.2-sol',display_name:'GPT-6.2-Sol',priority:2,context_window:272000},
  {slug:'gpt-reserve',visibility:'hide',priority:3,context_window:272000},
];
const jwt='header.'+Buffer.from(JSON.stringify({exp:Date.now()/1000+3600})).toString('base64url')+'.fixture';
const offline=async()=>{throw new Error('offline fixture');};
const base={...defaults(),claude:false,ollama:{enabled:false}};

/** prepareSession asks the installed claude for its version; a stand-in on PATH answers it without a Claude Code install. */
async function fakeClaude() {
  const bin=join(process.env.CLAUDAPTER_HOME,'bin');await mkdir(bin,{recursive:true});
  if(process.platform==='win32')await copyFile(process.execPath,join(bin,'claude.exe'));
  else {await writeFile(join(bin,'claude'),'#!/bin/sh\necho 2.1.346\n');await chmod(join(bin,'claude'),0o755);}
  process.env.PATH=bin+delimiter+process.env.PATH;
}
test.before(async()=>{
  await fakeClaude();
  await mkdir(process.env.CODEX_HOME,{recursive:true});
  await writeFile(join(process.env.CODEX_HOME,'models_cache.json'),JSON.stringify({fetched_at:'2020-01-01',models:catalog}));
  await writeFile(join(process.env.CODEX_HOME,'auth.json'),JSON.stringify({auth_mode:'chatgpt',tokens:{access_token:jwt,account_id:'fixture'}}));
  await mkdir(process.env.CLAUDE_CONFIG_DIR,{recursive:true});
});
const session=async(t,config=base)=>{const s=await prepareSession([],config,{fetch:offline});t.after(()=>s.close());return s;};
const agentFiles=async s=>(await readdir(join(s.plugin,'agents'))).sort();
const settingsPath=()=>join(process.env.CLAUDE_CONFIG_DIR,'settings.json');

test('a launch writes one agent file per visible ChatGPT model into the session plugin',async t=>{
  const s=await session(t);
  assert.deepEqual(await agentFiles(s),['gpt-6.2-sol.md','gpt-6.3-astra.md']);
  const text=await readFile(join(s.plugin,'agents','gpt-6.3-astra.md'),'utf8');
  assert.match(text,/^---\nname: gpt-6.3-astra\ndescription: ".*Our most capable and intuitive model\..*"\nmodel: gpt-6.3-astra\n---\n/);
  assert.deepEqual(s.gateway.manifest().agents.map(a=>a.name),['claudapter:gpt-6.3-astra','claudapter:gpt-6.2-sol']);
});
test('gptAgents false writes no agent files and lists none',async t=>{
  const s=await session(t,{...base,gptAgents:false});
  assert.deepEqual(await agentFiles(s),[]);assert.deepEqual(s.gateway.manifest().agents,[]);
});
test('a forced subagent model (environment or Claude settings) writes no agents and says why; a plain one is fine',async t=>{
  try {
    process.env.CLAUDE_CODE_SUBAGENT_MODEL='sonnet';
    assert.equal((await agentFiles(await session(t))).length,2,'a plain CLAUDE_CODE_SUBAGENT_MODEL only fills in agents without a model');
    process.env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE='1';
    const fromEnvironment=await session(t);
    assert.deepEqual(await agentFiles(fromEnvironment),[]);assert.deepEqual(fromEnvironment.gateway.manifest().agents,[]);
    assert.ok(fromEnvironment.registry.notices.some(n=>/CLAUDE_CODE_SUBAGENT_MODEL_FORCE/.test(n)));
    delete process.env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE;
    await writeFile(settingsPath(),JSON.stringify({env:{CLAUDE_CODE_SUBAGENT_MODEL:'sonnet',CLAUDE_CODE_SUBAGENT_MODEL_FORCE:'true'}}));
    const fromSettings=await session(t);
    assert.deepEqual(await agentFiles(fromSettings),[]);assert.ok(fromSettings.registry.notices.some(n=>/CLAUDE_CODE_SUBAGENT_MODEL_FORCE/.test(n)));
    await writeFile(settingsPath(),JSON.stringify({env:{CLAUDE_CODE_SUBAGENT_MODEL:'sonnet'}}));
    assert.equal((await agentFiles(await session(t))).length,2,'a plain override in the settings is no conflict either');
  } finally {delete process.env.CLAUDE_CODE_SUBAGENT_MODEL;delete process.env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE;await writeFile(settingsPath(),'{}');}
});
test('a launch names fallback scopes that no GPT agent carries',async t=>{
  const rule={enabled:true,from:'gpt-6.3-astra',targets:['gpt-6.2-sol'],scopes:['main','gpt-6.2-sol','gpt-reviewer'],errors:['rate_limit'],retries:0,timeoutMs:1000,cooldownMs:1000};
  const s=await session(t,{...base,fallback:[rule]});
  assert.deepEqual(s.registry.notices.filter(n=>/Fallback scope/.test(n)),['Fallback scope "gpt-reviewer" matches no GPT agent of this launch; rules scoped to it do not apply.']);
  const none=await session(t,{...base,gptAgents:false,fallback:[rule]});
  assert.equal(none.registry.notices.filter(n=>/Fallback scope/.test(n)).length,2,'with agents off every agent scope is unmatched');
});
