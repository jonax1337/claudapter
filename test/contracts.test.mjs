import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, readFile, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { CodexAuth } from '../dist/auth.js';
import { validateConfig,defaults } from '../dist/config.js';
import { Registry,chatgptModels } from '../dist/models.js';
import { FallbackState,classify,assertCompatible,retryDelay } from '../dist/fallback.js';
import { prepareSettings,nativeRouteLogger } from '../dist/launcher.js';
import { toResponsesRequest,TurnTranslator,readServerSentEvents } from '../dist/translate.js';
import { promptCacheKey } from '../dist/providers.js';
import { VERSION } from '../dist/version.js';
const rule={enabled:true,from:'a',targets:['b'],scopes:['main'],errors:['rate_limit'],retries:0,timeoutMs:1000,cooldownMs:1000};
const jwt=exp=>'header.'+Buffer.from(JSON.stringify({exp})).toString('base64url')+'.fixture';

test('credentials are reread without writes, account changes refused, expired tokens rejected',async()=>{
  await mkdir(process.env.CODEX_HOME,{recursive:true});const path=join(process.env.CODEX_HOME,'auth.json');
  const save=async(account,exp)=>writeFile(path,JSON.stringify({auth_mode:'chatgpt',tokens:{access_token:jwt(exp),account_id:account}}));
  await save('fixture',Date.now()/1000+300);const auth=new CodexAuth();const before=await readFile(path,'utf8');await auth.credentials();assert.equal(await readFile(path,'utf8'),before);
  await save('fixture',Date.now()/1000+500);assert.notEqual((await auth.credentials()).accessToken,JSON.parse(before).tokens.access_token);
  await save('other',Date.now()/1000+500);await assert.rejects(auth.credentials(),/account changed/);
  await save('fixture',1);assert.equal(await auth.status(),'expired');
});
test('unsupported storage is reported without accessing a keychain or inventing login',async()=>{
  const auth=new CodexAuth(join(process.env.CODEX_HOME,'absent'));assert.equal(await auth.status(),'missing');
});
test('strict config rejects unknown fields, unbounded retry loops, unsafe URLs and credential reuse',()=>{
  for(const change of [{secret:'no'},{fallback:[{...rule,retries:100}]},{fallback:[{...rule,targets:['a']}]},{fallback:[{...rule,scopes:['claudapter:gpt-test']}]},{fallback:[{...rule,scopes:['-gpt']}]},{fallback:[{...rule,scopes:['gpt---x']}]},{fallback:[{...rule,scopes:[]}]},{gptAgents:'yes'}])assert.throws(()=>validateConfig({...defaults(),...change}));
  const p={id:'vendor',baseUrl:'http://localhost',keyEnv:'VENDOR_KEY',models:[{id:'vendor-model',context:5000,tools:true,vision:false}]};
  assert.throws(()=>validateConfig({...defaults(),providers:[p]}),/HTTPS/);
  assert.throws(()=>validateConfig({...defaults(),providers:[{...p,baseUrl:'https://example.com',keyEnv:'ANTHROPIC_API_KEY'}]}),/credentials/);
  assert.throws(()=>validateConfig({...defaults(),fallback:[rule,rule]}),/Overlapping/);
});
test('fallback scopes are main or a GPT agent name checked by shape; the retired agents key still loads',()=>{
  assert.equal(defaults().gptAgents,true);
  const scoped=validateConfig({...defaults(),fallback:[{...rule,scopes:['main','gpt-6.3-astra','gpt-reviewer']}]});
  assert.deepEqual(scoped.fallback[0].scopes,['main','gpt-6.3-astra','gpt-reviewer'],'an old agent scope stays valid and simply matches no agent');
  const legacy=validateConfig({version:1,chatgpt:true,claude:true,agents:{'gpt-implementer':'gpt-6.1-sol','gpt-reviewer':'gpt-6.1-sol'},providers:[],fallback:[{...rule,scopes:['gpt-reviewer']}]});
  assert.equal(legacy.gptAgents,true);
});
test('model registry detects collisions and never routes unknown non-Claude IDs',()=>{
  const m={id:'fixture',provider:'chatgpt'};assert.throws(()=>new Registry([m,m]),/Duplicate/);assert.throws(()=>new Registry().resolve('typo'),/Unknown/);
  assert.throws(()=>new Registry([{id:'claude-sonnet-5-5',provider:'vendor'}]),/reserved/);
});
test('catalog carries freshness, does not advertise hidden rows or claim live verification',async()=>{
  await mkdir(process.env.CODEX_HOME,{recursive:true});await writeFile(join(process.env.CODEX_HOME,'models_cache.json'),JSON.stringify({fetched_at:'2020-01-01',models:[{slug:'visible',context_window:12345},{slug:'hidden',visibility:'hide'}]}));
  const models=await chatgptModels('expired');assert.equal(models.length,1);assert.equal(models[0].auth,'expired');assert.equal(models[0].verifiedAt,undefined);assert.equal(models[0].fetchedAt,'2020-01-01');
});
test('cooldown expires, explicit selection resets route, new prompts release interrupted turn',()=>{
  const state=new FallbackState([rule]);const main={session:'s',requestClass:'main',prompt:'p'};
  state.set(main,{requested:'a',actual:'b',provider:'fixture',cooldownMs:1000,reason:'rate_limit'});assert.equal(state.route(main,'a'),'b');assert.equal(state.route(main,'a',Date.now()+2000),'a');
  state.set(main,{requested:'a',actual:'b',provider:'fixture',cooldownMs:1000,reason:'rate_limit'});assert.equal(state.route(main,'c'),'c');assert.equal(state.routes.size,0);
  state.block(main);assert.equal(state.isBlocked(main),true);assert.equal(state.isBlocked({...main,prompt:'new'}),false);
});
test('revoked fallback authorization immediately releases cooldown but keeps the replay guard',()=>{
  const rules=[structuredClone(rule)],state=new FallbackState(rules),main={session:'s',requestClass:'main',prompt:'p'};
  state.set(main,{requested:'a',actual:'b',provider:'fixture',cooldownMs:10000,reason:'rate_limit'});state.block(main);rules[0].enabled=false;
  assert.equal(state.route(main,'a'),'a');assert.equal(state.isBlocked(main),true);
  rules[0].enabled=true;state.set(main,{requested:'a',actual:'b',provider:'fixture',cooldownMs:10000,reason:'rate_limit'});rules[0].targets=['c'];
  assert.equal(state.route(main,'a'),'a');assert.equal(state.isBlocked(main),true);
});
test('classification excludes billing and respects Retry-After, context bounds never truncate',()=>{
  assert.equal(classify(429,{error:{type:'billing_error'}}),undefined);assert.equal(classify(429,{error:{type:'rate_limit_error'}}),'rate_limit');assert.equal(classify(503,{error:{type:'api_error'}}),'unavailable');
  assert.equal(classify(429,{error:{type:'rate_limit_error',message:'This credential is only authorized for Claude Code'}}),undefined);
  assert.equal(retryDelay('2'),2000);assert.equal(retryDelay(new Date(10000).toUTCString(),5000),5000);
  const body={messages:[{role:'user',content:'a'.repeat(10000)}],max_tokens:100};assert.throws(()=>assertCompatible(body,{context:1000}),/capacity/);
  assert.throws(()=>assertCompatible({tools:[{}]},{context:500000,tools:false}),/tools/);
  assert.throws(()=>assertCompatible({messages:[{type:'image'}]},{context:500000,vision:true}),/multimodal/);
});
test('explicit settings and picker rows survive composition without writing native files',async()=>{
  await mkdir(process.env.CLAUDE_CONFIG_DIR,{recursive:true});const path=join(process.env.CLAUDE_CONFIG_DIR,'settings.json');
  await writeFile(path,JSON.stringify({modelPicker:{options:[{model:'existing',label:'Keep'}]},permissions:{deny:['Bash']},hooks:{Stop:[]}}));const before=await readFile(path,'utf8');
  const registry=new Registry([{id:'gpt-test',label:'GPT',provider:'chatgpt',context:500000}]);
  const explicit={permissions:{allow:['Read']},hooks:{Stop:[{hooks:[]}]},mcp:{keep:true}};
  const prepared=await prepareSettings(['--resume','session','--settings',JSON.stringify(explicit)],registry,defaults());
  assert.deepEqual(prepared.args,['--resume','session']);assert.deepEqual(prepared.settings.permissions,explicit.permissions);assert.deepEqual(prepared.settings.hooks,explicit.hooks);
  assert.deepEqual(prepared.settings.modelPicker.options.map(o=>o.model),['existing','gpt-test']);assert.equal(await readFile(path,'utf8'),before);
  await assert.rejects(prepareSettings(['--fallback-model','sonnet'],registry,{...defaults(),fallback:[rule]}),/cannot own/);
  await assert.rejects(prepareSettings(['--agents','{"claudapter:gpt-reviewer":{}}'],registry,defaults()),/collide/);
  const plugin=join(process.env.CLAUDE_CONFIG_DIR,'plugin');await mkdir(join(plugin,'.claude-plugin'),{recursive:true});await writeFile(join(plugin,'.claude-plugin','plugin.json'),'{"name":"claudapter"}');
  await assert.rejects(prepareSettings(['--plugin-dir',plugin],registry,defaults()),/namespace/);
});
test('native route log stays quiet for routine requests and reports deviations',()=>{
  const request={event:'request',requested:'sonnet',actual:'glm-5.3',provider:'zai'};
  const fallback={...request,event:'fallback',reason:'rate_limit'};
  const normal=nativeRouteLogger();assert.equal(normal(request),undefined);
  assert.equal(normal(fallback),'[Claudapter] main: sonnet -> zai/glm-5.3 (rate_limit)\n');
  assert.equal(normal({...fallback,agent:'agent-1'}),'[Claudapter] agent agent-1: sonnet -> zai/glm-5.3 (rate_limit)\n');
  assert.equal(normal({...request,event:'interrupted'}),'[Claudapter] main: sonnet -> zai/glm-5.3\n');
  try {
    process.env.CLAUDAPTER_ROUTE_LOG='1';assert.equal(nativeRouteLogger()(request),'[Claudapter] main: sonnet -> zai/glm-5.3\n');
    delete process.env.CLAUDAPTER_ROUTE_LOG;process.env.CLAUDAPTER_TRACE='1';
    assert.equal(nativeRouteLogger()(request),'[Claudapter] main: sonnet -> zai/glm-5.3\n');
  } finally {delete process.env.CLAUDAPTER_ROUTE_LOG;delete process.env.CLAUDAPTER_TRACE;}
});
test('tool choice, prior thinking, error tool results and unsupported blocks are explicit',()=>{
  const opts={model:'fixture',sessionId:'fixture'};
  const req={messages:[{role:'assistant',content:[{type:'thinking',thinking:'check arithmetic'}]}],tools:[{name:'Read'}],tool_choice:{type:'tool',name:'Read'},output_config:{effort:'high'}};
  const result=toResponsesRequest(req,opts);assert.equal(result.tool_choice.name,'Read');assert.equal(result.reasoning.effort,'high');assert.match(result.input[0].content[0].text,/check arithmetic/);
  const failure=toResponsesRequest({messages:[{role:'user',content:[{type:'tool_result',tool_use_id:'call',is_error:true,content:'Permission denied'}]}]},opts);
  assert.match(failure.input[0].output,/Tool execution failed: Permission denied/);
  for(const type of ['document','redacted_thinking','server_tool_use','future_block'])assert.throws(()=>toResponsesRequest({messages:[{role:'user',content:[{type}]}]},opts),/Unsupported/);
  assert.throws(()=>toResponsesRequest({...req,tool_choice:{type:'tool',name:'Missing'}},opts),/not available/);
  assert.throws(()=>toResponsesRequest({...req,output_config:{format:{type:'json_schema'}}},opts),/Structured/);
  const translator=new TurnTranslator('fixture');assert.throws(()=>translator.handle({type:'response.output_item.done',item:{type:'function_call',call_id:'c',name:'Write',arguments:'{broken'}}));
  assert.throws(()=>new TurnTranslator('fixture').handle({type:'response.completed',response:{usage:{}}}),/token usage/);
});
test('SSE handles split CRLF, multiple data lines and rejects malformed or truncated frames',async()=>{
  const stream=(chunks)=>new ReadableStream({start(c){for(const s of chunks)c.enqueue(new TextEncoder().encode(s));c.close();}});
  const items=[];for await(const item of readServerSentEvents(stream(['data: {"type":\r','\ndata: "ok"}\r\n\r','\n'])))items.push(item);assert.deepEqual(items,[{type:'ok'}]);
  for(const bad of ['data: {bad}\n\n','data: {"unfinished":'])await assert.rejects(async()=>{for await(const _ of readServerSentEvents(stream([bad]))){};});
});
import { PROVIDER_PRESETS, mergePreset, presetFor } from '../dist/provider-presets.js';

test('provider presets satisfy the strict provider configuration contract', () => {
  for (const preset of PROVIDER_PRESETS) {
    const config = mergePreset({ ...defaults() }, preset, preset.models.map(model => model.id));
    validateConfig(config);
    const provider = config.providers.find(entry => entry.id === preset.id);
    assert.equal(provider.baseUrl, preset.baseUrl);
    assert.equal(provider.keyEnv, preset.keyEnv);
    assert.equal(provider.models.length, preset.models.length);
  }
  assert.ok(presetFor('zai')?.models.some(model => model.id === 'glm-5.3' && !model.vision));
  assert.equal(presetFor('unknown'), undefined);
});
test('preset merge rejects duplicate providers and empty model selections without mutating config', () => {
  const preset = presetFor('zai');
  assert.ok(preset);
  const config = mergePreset({ ...defaults() }, preset, ['glm-5.3']);
  assert.throws(() => mergePreset(config, preset, ['glm-5.3-flash']), /already configured/);
  assert.throws(() => mergePreset({ ...defaults() }, preset, ['not-a-glm']), /at least one/);
  assert.deepEqual(config.providers[0].models.map(model => model.id), ['glm-5.3']);
  assert.deepEqual({ ...defaults() }.providers, []);
});

test('legacy model and modelEffort fields are accepted whatever they hold; unknown fields are not', () => {
  validateConfig({ ...defaults(), model: 'not a model!', modelEffort: { 'glm-5.3': 'turbo' } });
  assert.throws(() => validateConfig({ ...defaults(), unknownField: true }), /field/);
});

test('the reported version is the package version', async () => {
  assert.equal(VERSION, JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version);
});

test('session-less cache keys ignore the per-conversation attribution block', () => {
  const system = fingerprint => [{ type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.346.' + fingerprint }, { type: 'text', text: 'Be terse.' }];
  const key = fingerprint => promptCacheKey({}, { system: system(fingerprint), messages: [{ role: 'user', content: 'Hi' }] });
  assert.equal(key('c30'), key('d41'));
  assert.notEqual(key('c30'), promptCacheKey({}, { system: [{ type: 'text', text: 'Other.' }], messages: [{ role: 'user', content: 'Hi' }] }));
});

test('GPT Code Mode follows Claude Code\'s Code Mode switch unless the configuration decides',async t=>{
  const cwd=await mkdtemp(join(process.env.CLAUDAPTER_HOME,'..','project-'));
  const codeMode=async(args,config=defaults())=>(await prepareSettings(args,new Registry([]),config,cwd)).codeMode;
  const settings=value=>['--settings',JSON.stringify({env:{CLAUDE_CODE_EXPERIMENTAL_CODE_MODE:value}})];
  assert.equal(await codeMode([]),false);
  await mkdir(join(cwd,'.claude'),{recursive:true});
  for(const name of ['settings.json','settings.local.json'])await writeFile(join(cwd,'.claude',name),JSON.stringify({env:{CLAUDE_CODE_EXPERIMENTAL_CODE_MODE:'1'}}));
  assert.equal(await codeMode([]),false,'a project\'s settings cannot turn it on');
  const userSettings=join(process.env.CLAUDE_CONFIG_DIR,'settings.json');
  await mkdir(process.env.CLAUDE_CONFIG_DIR,{recursive:true});
  const before=await readFile(userSettings,'utf8').catch(()=>'{}');
  await writeFile(userSettings,JSON.stringify({env:{CLAUDE_CODE_EXPERIMENTAL_CODE_MODE:'yes'}}));
  assert.equal(await codeMode([]),true,'the user\'s own settings count');
  await writeFile(userSettings,before);
  assert.equal(await codeMode(settings('True')),true);
  process.env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE='1';t.after(()=>delete process.env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE);
  assert.equal(await codeMode([]),true);
  assert.equal(await codeMode(settings('0')),false,'settings env overrides the inherited environment');
  assert.equal(await codeMode([],{...defaults(),codeMode:false}),false);
  delete process.env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE;
  assert.equal(await codeMode([],{...defaults(),codeMode:true}),true);
  assert.throws(()=>validateConfig({...defaults(),codeMode:'yes'}),/codeMode/);
});
