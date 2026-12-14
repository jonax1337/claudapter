import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaults } from '../dist/config.js';
import { Registry, buildRegistry } from '../dist/models.js';
import { gptAgentFile, gptAgentModels, unmatchedAgentScopes } from '../dist/agents.js';

const catalog=[
  {slug:'gpt-6.3-astra',display_name:'GPT-6.3-Astra',description:'Our most capable and intuitive model.',priority:1,context_window:272000},
  {slug:'gpt-6.2-sol',display_name:'GPT-6.2-Sol',description:'Fast, go-to model for coding and everyday work.',priority:2,context_window:272000},
  {slug:'gpt-reserve',display_name:'GPT-Reserve',visibility:'hide',priority:3,context_window:272000},
  {slug:'gpt-plain',priority:4,context_window:272000},
  {slug:'odd:id/with-separators',priority:5,context_window:272000},
];
const account=status=>({status:async()=>status,home:process.env.CODEX_HOME});
const offline=async()=>{throw new Error('offline fixture');};
const registryFor=async(config={},status='authenticated')=>{
  await mkdir(process.env.CODEX_HOME,{recursive:true});
  await writeFile(join(process.env.CODEX_HOME,'models_cache.json'),JSON.stringify({fetched_at:'2020-01-01',models:catalog}));
  return buildRegistry({...defaults(),claude:false,ollama:{enabled:false},...config},account(status),offline);
};

test('one agent per model the picker offers: hidden models and names Claude Code cannot load are left out',async()=>{
  const models=gptAgentModels(await registryFor(),defaults());
  assert.deepEqual(models.map(m=>m.id),['gpt-6.3-astra','gpt-6.2-sol','gpt-plain']);
});
test('the agent file names the model, its catalog summary and the quota, and leaves tools and delegation limits out',async()=>{
  const [astra,,plain]=gptAgentModels(await registryFor(),defaults());
  const lines=gptAgentFile(astra).split('\n');
  assert.deepEqual(lines.slice(0,2),['---','name: gpt-6.3-astra']);
  const description=JSON.parse(lines[2].slice('description: '.length));
  assert.equal(description,'Independent GPT sub-agent running GPT-6.3-Astra (gpt-6.3-astra): Our most capable and intuitive model. Use it for implementation, research, review or a second opinion from a different model family, on your own initiative or when the user asks for GPT or this model. Runs on the user\'s ChatGPT subscription quota. It always runs on its own model: do not pass a model parameter when you call it.');
  assert.deepEqual(lines.slice(3,5),['model: gpt-6.3-astra','---']);
  assert.match(lines[5],/^You are a capable general-purpose sub-agent running on GPT-6.3-Astra\./);
  const text=gptAgentFile(astra);
  assert.ok(!/^tools:/m.test(text)&&!/only when|explicitly request|Do not delegate/i.test(text));
  assert.match(gptAgentFile(plain),/running gpt-plain\. Use it for/,'a model without catalog name or summary is described by its ID alone');
});
test('no agents while ChatGPT is off, the account is unusable or gptAgents is false',async()=>{
  assert.equal((await registryFor({chatgpt:false})).list().length,0);
  assert.deepEqual(gptAgentModels(await registryFor({chatgpt:false}),{...defaults(),chatgpt:false}),[]);
  assert.deepEqual(gptAgentModels(await registryFor({},'expired'),defaults()),[]);
  assert.deepEqual(gptAgentModels(await registryFor({},'missing'),defaults()),[]);
  assert.deepEqual(gptAgentModels(await registryFor(),{...defaults(),gptAgents:false}),[]);
});
test('the retired agents key neither creates nor changes agents',async()=>{
  const config={...defaults(),agents:{'gpt-implementer':'gpt-6.1-sol'}};
  assert.deepEqual(gptAgentModels(await registryFor(config),config).map(m=>m.id),['gpt-6.3-astra','gpt-6.2-sol','gpt-plain']);
});
test('catalog text with a horizontal rule cannot end the frontmatter early; an ID with one gets no agent',()=>{
  // Claude Code cuts the frontmatter at the first '---' anywhere, JSON escaping does not help.
  const frontmatter=/^---\s*\n([\s\S]*?)---\s*\n?/;
  const base={provider:'chatgpt',auth:'authenticated',upstream:'x',tools:true,vision:false,efforts:[]};
  for(const hostile of [{label:'Odd --- Label',description:'Fast --- and cheap'},{label:'----',description:'---'},{label:'GPT-X',description:'text\n---\nmore: yaml'}]) {
    const lines=frontmatter.exec(gptAgentFile({...base,id:'gpt-x',...hostile}))[1].split('\n');
    assert.deepEqual([lines[0],lines[1].slice(0,14),lines[2]],['name: gpt-x','description: "','model: gpt-x'],JSON.stringify(hostile));
  }
  const registry=new Registry([{...base,id:'gpt-a---b',label:'a'},{...base,id:'gpt-ok',label:'ok'}]);
  assert.deepEqual(gptAgentModels(registry,defaults()).map(m=>m.id),['gpt-ok']);
});
test('fallback scopes without a GPT agent in this launch are reported once, main and live agents are not',async()=>{
  const rule={enabled:true,from:'a',targets:['b'],scopes:['main','gpt-6.2-sol','gpt-reviewer'],errors:['rate_limit'],retries:0,timeoutMs:1000,cooldownMs:1000};
  const agents=gptAgentModels(await registryFor(),defaults());
  assert.deepEqual(unmatchedAgentScopes([rule,{...rule,from:'c',scopes:['gpt-reviewer']},{...rule,from:'d',enabled:false,scopes:['gone']}],agents),['gpt-reviewer']);
  assert.deepEqual(unmatchedAgentScopes([rule],[]),['gpt-6.2-sol','gpt-reviewer'],'with no agents every agent scope is unmatched');
});
