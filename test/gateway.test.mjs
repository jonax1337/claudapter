import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { startGateway,TOKEN_HEADER,SCRIPT_TURNS_MAX,SCRIPT_TURNS_NOTICE } from '../dist/gateway.js';
import { configHome } from '../dist/config.js';
import { Registry } from '../dist/models.js';
import { defaults } from '../dist/config.js';
const model={id:'gpt-test',upstream:'gpt-test',provider:'chatgpt',label:'fixture',context:500000,tools:true,vision:true,efforts:['medium'],source:'fixture',auth:'authenticated'};
const rule={enabled:true,from:'claude-sonnet-test',targets:['gpt-test'],scopes:['main','gpt-reviewer'],errors:['rate_limit','unavailable'],retries:0,timeoutMs:3000,cooldownMs:60000};
const auth={credentials:async()=>({accessToken:'fixture-codex-secret',accountId:'fixture-account'}),status:async()=>'authenticated'};
const frame=(value)=>'data: '+JSON.stringify(value)+'\n\n';
const completion=()=>frame({type:'response.output_text.delta',delta:'OK'})+frame({type:'response.completed',response:{model:'gpt-test',usage:{input_tokens:12,output_tokens:2,input_tokens_details:{cached_tokens:5}}}});
async function fixture(t,{fallback=[],handler,models=[{...model}],config={},options={}}={}) {
  const requests=[];
  const upstream=createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;
    if(req.url.includes('/usage')){res.writeHead(200,{'content-type':'application/json'});return res.end('{}');}
    requests.push({headers:req.headers,body:JSON.parse(raw),url:req.url});
    if(handler)return handler(req,res,requests);
    res.writeHead(200,{'content-type':'text/event-stream'});res.end(completion());});
  upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
  const registry=new Registry(models);
  const gateway=await startGateway({registry,auth,config:{...defaults(),fallback,...config},fetch:(url,init)=>fetch('http://127.0.0.1:'+upstream.address().port+new URL(url).pathname,init),...options});
  t.after(async()=>{await gateway.close();upstream.closeAllConnections();await new Promise(r=>upstream.close(r));});
  const send=(body={},headers={})=>fetch(gateway.baseUrl+'/v1/messages',{method:'POST',headers:{[TOKEN_HEADER]:gateway.token,'x-claude-code-session-id':'session-a','x-claude-code-request-class':'main','x-claude-code-prompt-id':'prompt-a',authorization:'Bearer fixture-claude-secret',...headers},body:JSON.stringify({model:'gpt-test',messages:[{role:'user',content:'test'}],max_tokens:128,...body})});
  return {gateway,requests,send,registry};
}
const fail=(res,status=429,type='rate_limit_error')=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify({error:{type,message:'fixture rejection'}}));};

test('local authentication happens before parsing or spending credentials',async t=>{
  const f=await fixture(t);const r=await f.send({}, {[TOKEN_HEADER]:'wrong'});assert.equal(r.status,401);assert.equal(f.requests.length,0);
});
test('unknown models, invalid JSON and unsupported routes fail locally',async t=>{
  const f=await fixture(t);assert.equal((await f.send({model:'foreign-unknown'})).status,400);
  const r=await fetch(f.gateway.baseUrl+'/v1/messages',{method:'POST',headers:{[TOKEN_HEADER]:f.gateway.token},body:'{'});assert.equal(r.status,400);
  assert.equal((await fetch(f.gateway.baseUrl+'/admin',{headers:{[TOKEN_HEADER]:f.gateway.token}})).status,404);assert.equal(f.requests.length,0);
});
test('GPT uses only its credential; usage is non-cached input plus cached input',async t=>{
  const f=await fixture(t);const response=await (await f.send()).json();assert.equal(response.content[0].text,'OK');
  assert.deepEqual(response.usage,{input_tokens:7,output_tokens:2,cache_read_input_tokens:5});
  const h=f.requests[0].headers;assert.equal(h.authorization,'Bearer fixture-codex-secret');assert.equal(h[TOKEN_HEADER],undefined);assert.equal(h['x-api-key'],undefined);
  assert.ok(!JSON.stringify(f.gateway.manifest()).includes('fixture-codex-secret'));
});
test('Claude passthrough preserves body and OAuth beta while dropping local/foreign headers',async t=>{
  const f=await fixture(t,{handler:(req,res)=>{res.writeHead(200,{'content-type':'application/json'});res.end('{"content":[]}');}});
  const body={model:'claude-sonnet-test',system:[{type:'text',text:'attribution'}],thinking:{type:'adaptive'},extra_field:{keep:true}};
  await (await f.send(body,{'anthropic-beta':'oauth-beta,unknown-beta','x-foreign-secret':'never','x-app':'cli'})).text();
  assert.equal(f.requests[0].headers.authorization,'Bearer fixture-claude-secret');assert.equal(f.requests[0].headers['anthropic-beta'],'oauth-beta,unknown-beta');assert.equal(f.requests[0].headers['x-foreign-secret'],undefined);
  for(const [key,value]of Object.entries(body))assert.deepEqual(f.requests[0].body[key],value);
  assert.equal(f.requests[0].headers['x-app'],'cli');
});
test('fallback disabled returns the original rejection without switching',async t=>{
  const f=await fixture(t,{handler:(_,res)=>fail(res)});const r=await f.send({model:'claude-sonnet-test'});assert.equal(r.status,429);assert.equal(r.headers.get('x-should-retry'),'false');assert.equal(f.requests.length,1);
});
test('eligible rejection switches, holds cooldown, isolates agents and supports scoped reset',async t=>{
  const f=await fixture(t,{fallback:[rule],handler:(_,res,requests)=>requests.at(-1).body.model.startsWith('claude')?fail(res):res.end(completion())});
  assert.equal((await f.send({model:'claude-sonnet-test'})).status,200);
  const initialCooldown={...f.gateway.state.routes.get('session-a/main')};
  await (await f.send({model:'claude-sonnet-test'})).text();assert.equal(f.requests.filter(r=>r.body.model.startsWith('claude')).length,1);
  assert.deepEqual(f.gateway.state.routes.get('session-a/main'),initialCooldown,'successful cooldown requests must not postpone recovery or erase the reason');
  assert.equal((await f.send({model:'claude-sonnet-test'},{'x-claude-code-agent-id':'other','x-claude-code-request-class':'subagent'})).status,429);
  f.gateway.state.register('session-a','reviewer','claudapter:gpt-reviewer');
  assert.equal((await f.send({model:'claude-sonnet-test'},{'x-claude-code-agent-id':'reviewer','x-claude-code-request-class':'subagent'})).status,200);
  assert.equal(f.gateway.state.routes.size,2);f.gateway.state.reset('session-a','reviewer');assert.equal(f.gateway.state.routes.size,1);
  assert.ok(f.gateway.events.some(e=>e.event==='fallback'&&e.reason==='rate_limit'&&e.actual==='gpt-test'));
});
test('no attribution and auxiliary requests never inherit main fallback',async t=>{
  const f=await fixture(t,{fallback:[rule],handler:(_,res)=>fail(res)});
  for(const headers of [{'x-claude-code-session-id':''},{'x-claude-code-request-class':'auxiliary'}])assert.equal((await f.send({model:'claude-sonnet-test'},headers)).status,429);
  assert.equal(f.requests.length,2);
});
test('auth, billing, policy and invalid request failures never fall back',async t=>{
  for(const [status,type] of [[401,'authentication_error'],[403,'permission_error'],[429,'billing_error'],[400,'invalid_request_error'],[503,'policy_denial']]) {
    const f=await fixture(t,{fallback:[rule],handler:(_,res)=>fail(res,status,type)});assert.equal((await f.send({model:'claude-sonnet-test'})).status,status);assert.equal(f.requests.length,1);
  }
});
test('exhausted chain is bounded and incompatible target never receives history',async t=>{
  const f=await fixture(t,{fallback:[rule],handler:(_,res)=>fail(res)});assert.equal((await f.send({model:'claude-sonnet-test'})).status,429);assert.equal(f.requests.length,2);
  const g=await fixture(t,{fallback:[rule],models:[{...model,context:100}],handler:(_,res)=>fail(res)});assert.equal((await g.send({model:'claude-sonnet-test'})).status,400);assert.equal(g.requests.length,1);
});
test('partial text cannot trigger fallback or replay under another model in the same prompt',async t=>{
  const f=await fixture(t,{fallback:[{...rule,from:'gpt-test',targets:['claude-sonnet-test']}],handler:(_,res)=>res.end(frame({type:'response.output_text.delta',delta:'partial'}))});
  const first=await(await f.send({stream:true})).text();assert.match(first,/Interrupted upstream/);
  assert.equal((await f.send({model:'claude-sonnet-test',stream:true})).status,400);assert.equal(f.requests.length,1);
  assert.ok(f.gateway.events.some(e=>e.event==='interrupted'));
});
test('tool call followed by a truncated stream is never replayed',async t=>{
  const f=await fixture(t,{handler:(_,res)=>res.end(frame({type:'response.output_item.done',item:{type:'function_call',call_id:'call1',name:'Write',arguments:'{"path":"test"}'}}))});
  const first=await(await f.send({stream:true})).text();assert.match(first,/tool_use/);assert.match(first,/Interrupted/);
  assert.equal((await f.send({stream:true})).status,400);assert.equal(f.requests.length,1);
});
test('malformed stream before output fails without invented success',async t=>{
  const f=await fixture(t,{handler:(_,res)=>res.end('data: {broken}\n\n')});const r=await f.send();assert.equal(r.status,400);assert.equal(f.requests.length,1);
});
test('compatible provider replaces credentials and cannot receive OAuth/local headers',async t=>{
  process.env.FIXTURE_PROVIDER_KEY='fixture-compatible-secret';t.after(()=>delete process.env.FIXTURE_PROVIDER_KEY);
  const f=await fixture(t,{models:[{...model,id:'other-model',upstream:'vendor-model',provider:'vendor'}],config:{providers:[{id:'vendor',baseUrl:'https://vendor.invalid/anthropic',keyEnv:'FIXTURE_PROVIDER_KEY',models:[]}]},handler:(_,res)=>res.end('{"content":[]}')});
  await(await f.send({model:'other-model'},{'anthropic-beta':'oauth-2025,tools-beta','x-api-key':'claude-key'})).text();
  assert.equal(f.requests[0].body.model,'vendor-model');assert.equal(f.requests[0].headers.authorization,'Bearer fixture-compatible-secret');assert.equal(f.requests[0].headers['x-api-key'],undefined);assert.equal(f.requests[0].headers['anthropic-beta'],'tools-beta');
});
test('two simultaneous gateways cannot cross route state or local authorization',async t=>{
  const a=await fixture(t),b=await fixture(t);
  const responses=await Promise.all([a.send(),b.send()]);assert.ok(responses.every(r=>r.status===200));
  assert.notEqual(a.gateway.token,b.gateway.token);assert.equal((await a.send({}, {[TOKEN_HEADER]:b.gateway.token})).status,401);
});
test('oversized input is rejected before an upstream request',async t=>{
  const f=await fixture(t);const r=await f.send({messages:[{role:'user',content:'x'.repeat(17*1024*1024)}]});assert.equal(r.status,413);assert.equal(f.requests.length,0);
});
test('a silent upstream is stopped after the idle timeout without fallback',async t=>{
  const f=await fixture(t,{options:{idleTimeoutMs:50},handler:()=>{}});const r=await f.send();assert.equal(r.status,400);assert.equal(f.requests.length,1);
  assert.match((await r.json()).error.message,/Upstream sent nothing/);
});
test('a stream that keeps sending outlives the idle timeout',async t=>{
  const pause=()=>new Promise(r=>setTimeout(r,40));
  const f=await fixture(t,{options:{idleTimeoutMs:100},handler:async(_,res)=>{
    res.writeHead(200,{'content-type':'text/event-stream'});
    for(let i=0;i<8;i++){res.write(frame({type:'response.output_text.delta',delta:'.'}));await pause();}
    res.end(completion());}});
  const r=await f.send();assert.equal(r.status,200);assert.equal((await r.json()).content[0].text,'........OK');
});
test('client cancellation aborts upstream work and gateway shutdown releases its port',async t=>{
  let aborted=false;
  const f=await fixture(t,{options:{fetch:async(url,init)=>new Promise((_,reject)=>init.signal.addEventListener('abort',()=>{aborted=true;reject(new Error('Aborted'));},{once:true}))}});
  const controller=new AbortController();const pending=fetch(f.gateway.baseUrl+'/v1/messages',{method:'POST',headers:{[TOKEN_HEADER]:f.gateway.token},body:JSON.stringify({model:'gpt-test',messages:[]}),signal:controller.signal}).catch(()=>{});
  await new Promise(r=>setTimeout(r,30));controller.abort();await pending;await new Promise(r=>setTimeout(r,30));assert.equal(aborted,true);
});
test('failed auth invalidates availability and registered agents cannot silently use another model',async t=>{
  const f=await fixture(t,{options:{auth:{status:async()=>'expired'}}});assert.equal((await f.send()).status,401);assert.equal(f.registry.resolve('gpt-test').availability,'auth_failed');assert.equal(f.requests.length,0);
  f.gateway.state.register('session-a','reviewer','claudapter:gpt-test');assert.equal((await f.send({model:'claude-sonnet-test'},{'x-claude-code-agent-id':'reviewer','x-claude-code-request-class':'subagent'})).status,409);
});
test('the manifest and hook context list one agent per usable ChatGPT model; gptAgents false lists none and refuses nothing',async t=>{
  const f=await fixture(t,{models:[{...model,label:'GPT Test',description:'Fixture summary.'},{...model,id:'gpt-expired',auth:'expired'}]});
  const [agent,...rest]=JSON.parse(delivered(await hook(f,'SessionStart'))).agents;
  assert.deepEqual([agent.name,agent.model,agent.purpose,rest.length],['claudapter:gpt-test','gpt-test','Fixture summary.',0]);
  const off=await fixture(t,{config:{gptAgents:false}});
  assert.deepEqual(off.gateway.manifest().agents,[]);
  off.gateway.state.register('session-a','reviewer','claudapter:gpt-test');
  assert.equal((await off.send({model:'gpt-test'},{'x-claude-code-agent-id':'reviewer','x-claude-code-request-class':'subagent'})).status,200);
});
test('a fallback rule scoped to a GPT agent name applies to that agent when it starts as claudapter:<name>',async t=>{
  const scoped={...rule,from:'gpt-test',targets:['gpt-other'],scopes:['gpt-test']};
  const f=await fixture(t,{fallback:[scoped],models:[{...model},{...model,id:'gpt-other',upstream:'gpt-other'}],
    handler:(_,res,requests)=>requests.at(-1).body.model==='gpt-test'?fail(res):res.end(completion().replace('"model":"gpt-test"','"model":"gpt-other"'))});
  const asAgent={'x-claude-code-agent-id':'worker','x-claude-code-request-class':'subagent'};
  assert.equal((await f.send({model:'gpt-test'})).status,429,'the main conversation is not in scope');
  await hook(f,'SubagentStart','session-a',{agent_id:'worker',agent_type:'claudapter:gpt-test'});
  assert.equal((await f.send({model:'gpt-test'},asAgent)).status,200);
  assert.deepEqual([f.gateway.state.routes.get('session-a/worker').actual,f.gateway.events.find(e=>e.event==='agent_registered').requested],['gpt-other','gpt-test']);
});
test('a project agent that merely shares a model ID gets no scope, no model refusal and no GPT agent registration',async t=>{
  const scoped={...rule,from:'gpt-test',targets:['gpt-other'],scopes:['gpt-test']};
  const f=await fixture(t,{fallback:[scoped],models:[{...model},{...model,id:'gpt-other',upstream:'gpt-other'}],handler:(_,res)=>fail(res)});
  await hook(f,'SubagentStart','session-a',{agent_id:'project',agent_type:'gpt-test'});
  assert.equal(f.gateway.state.agents.size,0);
  assert.equal(f.gateway.events.find(e=>e.event==='agent_registered').requested,'');
  const asProject={'x-claude-code-agent-id':'project','x-claude-code-request-class':'subagent'};
  assert.equal((await f.send({model:'claude-sonnet-test'},asProject)).status,429,'no 409: the project agent is free to use any model');
  assert.equal((await f.send({model:'gpt-test'},asProject)).status,429,'no scope rule applies to it');
  assert.equal(f.gateway.events.filter(e=>e.event==='fallback').length,0);
});
test('the refusal names the agent model and tells Claude to retry without a model parameter',async t=>{
  const f=await fixture(t);await hook(f,'SubagentStart','session-a',{agent_id:'worker',agent_type:'claudapter:gpt-test'});
  const response=await f.send({model:'claude-sonnet-test'},{'x-claude-code-agent-id':'worker','x-claude-code-request-class':'subagent'});
  assert.equal(response.status,409);assert.match((await response.json()).error.message,/runs only on gpt-test.*requested claude-sonnet-test.*without a model parameter/);
});
test('read-only discovery refresh exposes state without credential material',async t=>{
  let refreshed=false;const f=await fixture(t,{options:{refresh:async()=>{refreshed=true;}}});
  const r=await fetch(f.gateway.baseUrl+'/refresh',{method:'POST',headers:{[TOKEN_HEADER]:f.gateway.token}});const body=await r.text();assert.equal(refreshed,true);assert.ok(!body.includes('fixture-codex-secret'));assert.match(body,/delegate to one when a second model family helps/);
});
test('bounded retries cannot multiply and long Retry-After skips the exhausted primary',async t=>{
  const f=await fixture(t,{fallback:[{...rule,retries:2}],handler:(_,res)=>fail(res)});
  assert.equal((await f.send({model:'claude-sonnet-test'})).status,429);assert.equal(f.requests.length,6);
  assert.equal((await f.send({model:'claude-sonnet-test'})).status,400);assert.equal(f.requests.length,6,'native retries must not multiply the exhausted gateway chain');
  const g=await fixture(t,{fallback:[{...rule,retries:2}],handler:(_,res,requests)=>{
    if(requests.at(-1).body.model.startsWith('claude')){res.setHeader('retry-after','3600');fail(res);}else res.end(completion());
  }});
  assert.equal((await g.send({model:'claude-sonnet-test'})).status,200);assert.equal(g.requests.length,2);
  assert.ok(g.gateway.state.routes.get('session-a/main').until>Date.now()+3500000);
});
test('content refusal remains a response, not an availability fallback trigger',async t=>{
  const f=await fixture(t,{fallback:[{...rule,from:'gpt-test',targets:['claude-sonnet-test']}],handler:(_,res)=>res.end(frame({type:'response.refusal.delta',delta:'Cannot assist with that request.'})+frame({type:'response.completed',response:{model:'gpt-test',usage:{input_tokens:1,output_tokens:1}}}))});
  const result=await(await f.send()).json();assert.equal(result.content[0].text,'Cannot assist with that request.');assert.equal(f.requests.length,1);assert.equal(f.gateway.events.filter(e=>e.event==='fallback').length,0);
});

test('usage endpoint accounts fallback under actual provider/model and isolates agent totals',async t=>{
  const f=await fixture(t,{fallback:[rule],handler:(_,res,requests)=>requests.at(-1).body.model.startsWith('claude')?fail(res):res.end(completion())});
  await(await f.send({model:'claude-sonnet-test'})).text();
  f.gateway.state.register('session-a','reviewer','claudapter:gpt-reviewer');
  await(await f.send({model:'claude-sonnet-test'},{'x-claude-code-agent-id':'reviewer','x-claude-code-request-class':'subagent'})).text();
  const r=await fetch(f.gateway.baseUrl+'/usage',{headers:{[TOKEN_HEADER]:f.gateway.token}});const snapshot=await r.json();
  assert.equal(snapshot.attempts.length,4);assert.equal(new Set(snapshot.attempts.map(a=>a.id)).size,4);
  assert.equal(snapshot.totals.length,4);
  for(const total of snapshot.totals.filter(t=>t.provider==='chatgpt')) {assert.equal(total.tokens.input,12);assert.equal(total.tokens.cacheRead,5);assert.equal(total.tokens.output,2);}
  for(const total of snapshot.totals.filter(t=>t.provider==='anthropic')) {assert.equal(total.tokens,null);assert.equal(total.unknown,1);}
  assert.ok(f.gateway.events.filter(e=>e.event==='response').every(e=>e.attemptId));
  assert.equal((await fetch(f.gateway.baseUrl+'/usage')).status,401);
  assert.equal((await fetch(f.gateway.baseUrl+'/usage/refresh',{method:'POST'})).status,401);
});

test('Claude cumulative stream usage is counted once, including cache writes; count_tokens is excluded',async t=>{
  const f=await fixture(t,{handler:(req,res)=>{
    if(req.url.includes('count_tokens'))return res.end('{"input_tokens":999}');
    res.end(frame({type:'message_start',message:{model:'claude-sonnet-test',usage:{input_tokens:10,output_tokens:0,cache_read_input_tokens:80,cache_creation_input_tokens:5}}})+
      frame({type:'message_delta',usage:{output_tokens:2}})+frame({type:'message_delta',usage:{output_tokens:7}})+frame({type:'message_stop'}));
  }});
  await(await f.send({model:'claude-sonnet-test',stream:true})).text();
  await(await fetch(f.gateway.baseUrl+'/v1/messages/count_tokens',{method:'POST',headers:{[TOKEN_HEADER]:f.gateway.token},body:JSON.stringify({model:'claude-sonnet-test',messages:[]})})).text();
  const snapshot=f.gateway.manifest().usage;assert.equal(snapshot.attempts.length,1);
  assert.deepEqual(snapshot.totals[0].tokens,{input:95,output:7,cacheRead:80,cacheCreate:5,reasoning:null});
});

test('nonstream Anthropic-compatible usage retains attribution and incomplete streams remain unknown',async t=>{
  const f=await fixture(t,{handler:(_,res)=>res.end(JSON.stringify({model:'claude-sonnet-test',usage:{input_tokens:3,output_tokens:4,cache_read_input_tokens:6}}))});
  await(await f.send({model:'claude-sonnet-test'})).text();assert.equal(f.gateway.manifest().usage.totals[0].tokens.input,9);
  const g=await fixture(t,{handler:(_,res)=>res.end(frame({type:'message_start',message:{usage:{input_tokens:3,output_tokens:0}}}))});
  await(await g.send({model:'claude-sonnet-test',stream:true})).text();
  const attempt=g.gateway.manifest().usage.attempts[0];assert.equal(attempt.outcome,'interrupted');assert.equal(attempt.tokens,null);
  const h=await fixture(t,{handler:(_,res)=>res.end(frame({type:'response.output_text.delta',delta:'partial'}))});
  await(await h.send({stream:true})).text();assert.equal(h.gateway.manifest().usage.totals[0].unknown,1);
});

test('quota endpoint refreshes both observed accounts without exposing incoming credentials',async t=>{
  const calls=[];const f=await fixture(t,{options:{fetch:async(url,init)=>{
    calls.push({url,init});
    if(init.method==='GET') return Response.json(url.includes('chatgpt')?{rate_limit:{primary_window:{used_percent:10,reset_at:1800000000,limit_window_seconds:18000}}}:{five_hour:{utilization:20,resets_at:null}});
    return Response.json({model:'claude-sonnet-test',usage:{input_tokens:1,output_tokens:1}});
  }}});
  await(await f.send({model:'claude-sonnet-test'})).text();
  const response=await fetch(f.gateway.baseUrl+'/usage/refresh',{method:'POST',headers:{[TOKEN_HEADER]:f.gateway.token}});
  const snapshot=await response.json();assert.ok(snapshot.providers.every(p=>p.state==='available'));
  assert.equal(calls.filter(c=>c.init.method==='GET').length,2);assert.ok(!JSON.stringify(snapshot).includes('fixture-claude-secret'));
  assert.equal(snapshot.attempts.length,1,'quota reads are not inference attempts');
});
const seedQuota=(gateway,utilization,resetsAt)=>{
  const {quotas}=gateway;
  quotas.values.set('anthropic',{...quotas.values.get('anthropic'),state:'available',stale:false,updatedAt:new Date().toISOString(),reason:undefined,
    windows:[{id:'five_hour',usedPercent:utilization,resetsAt,windowSeconds:300}]});
  quotas.nextRefresh.set('anthropic',Date.now()+60_000);
};

test('quota telemetry alone never refuses: an exhausted final target is still attempted',async t=>{
  const f=await fixture(t,{fallback:[{...rule,targets:['claude-opus-test']}],models:[{...model},
    {id:'claude-sonnet-test',upstream:'claude-sonnet-test',provider:'anthropic',label:'claude',context:200000,tools:true,vision:true,efforts:[],source:'fixture',auth:'authenticated'},
    {id:'claude-opus-test',upstream:'claude-opus-test',provider:'anthropic',label:'claude',context:200000,tools:true,vision:true,efforts:[],source:'fixture',auth:'authenticated'}]});
  seedQuota(f.gateway,97,new Date(Date.now()+3600_000).toISOString());
  const response=await f.send({model:'claude-sonnet-test'});
  assert.equal(response.status,200);
  assert.equal(f.requests.length,1,'the preempted primary is never contacted and the last target always runs');
  assert.equal(f.requests[0].body.model,'claude-opus-test');
});
test('a fresh near-limit window routes straight to the fallback target before any primary request',async t=>{
  const f=await fixture(t,{fallback:[rule]});
  seedQuota(f.gateway,97,new Date(Date.now()+3600_000).toISOString());
  const seen=f.gateway.events;
  assert.equal((await f.send({model:'claude-sonnet-test'})).status,200);
  assert.equal(f.requests.filter(r=>r.body.model.startsWith('claude-sonnet')).length,0);
  const fallback=seen.find(e=>e.event==='fallback');
  assert.equal(fallback.reason,'quota_near_limit');assert.equal(fallback.actual,'gpt-test');
  assert.equal(f.gateway.state.routes.get('session-a/main').reason,'quota_near_limit');
});
test('unknown, moderate or reset quota windows keep the primary route',async t=>{
  const f=await fixture(t,{fallback:[rule]});
  for(const [utilization,resetsAt] of [[94,new Date(Date.now()+3600_000).toISOString()],[97,new Date(Date.now()-3600_000).toISOString()]]) {
    seedQuota(f.gateway,utilization,resetsAt);
    assert.equal((await f.send({model:'claude-sonnet-test'},{'x-claude-code-prompt-id':'p-'+utilization+resetsAt})).status,200);
  }
  assert.ok(f.requests.some(r=>r.body.model.startsWith('claude-sonnet')),'without exhaustion the primary still serves');
  const reader=f.gateway.quotas;
  seedQuota(f.gateway,97,new Date(Date.now()+3600_000).toISOString());
  assert.equal(reader.preempt('anthropic',95,Date.now()+61_000),false,'stale telemetry never preempts');
  assert.equal(reader.preempt('anthropic',95),true);
});

const secretPrompt='fixture-private-prompt-body';
test('a rate limit switch records scope, reason, provider and cooldown, and exposes no secrets or bodies',async t=>{
  const f=await fixture(t,{fallback:[rule],handler:(_,res,requests)=>{
    if(requests.at(-1).body.model.startsWith('claude')){res.setHeader('retry-after','90');fail(res);}else res.end(completion());}});
  const before=Date.now();
  await(await f.send({model:'claude-sonnet-test',messages:[{role:'user',content:secretPrompt}]})).text();
  f.gateway.state.register('session-a','reviewer','claudapter:gpt-reviewer');
  await(await f.send({model:'claude-sonnet-test'},{'x-claude-code-agent-id':'reviewer','x-claude-code-request-class':'subagent'})).text();
  const main=f.gateway.state.routes.get('session-a/main'),agent=f.gateway.state.routes.get('session-a/reviewer');
  assert.deepEqual([main.reason,main.actual,main.provider],['rate_limit','gpt-test','chatgpt']);
  assert.ok(main.until>=before+60000);
  assert.ok(agent,'sub-agents get a route of their own');
  const serialized=JSON.stringify(f.gateway.manifest());
  for(const secret of ['fixture-claude-secret','fixture-codex-secret',secretPrompt,'fixture rejection'])assert.ok(!serialized.includes(secret));
});
test('quota pre-emption switches before any primary request',async t=>{
  const f=await fixture(t,{fallback:[rule]});
  seedQuota(f.gateway,97,new Date(Date.now()+3600_000).toISOString());
  await(await f.send({model:'claude-sonnet-test'})).text();
  assert.equal(f.gateway.state.routes.get('session-a/main').reason,'quota_near_limit');
  assert.equal(f.requests.filter(r=>r.body.model.startsWith('claude')).length,0);
});
test('output then failure is interrupted, never replayed, and blocks native retries',async t=>{
  const f=await fixture(t,{fallback:[{...rule,from:'gpt-test',targets:['claude-sonnet-test']}],handler:(_,res)=>res.end(frame({type:'response.output_text.delta',delta:'partial'}))});
  assert.match(await(await f.send({stream:true})).text(),/Interrupted upstream/);
  assert.equal((await f.send({stream:true})).status,400,'the same prompt cannot be retried automatically');
  assert.equal(f.requests.length,1,'exactly one upstream request: no replay on the fallback target');
  assert.ok(f.gateway.events.some(e=>e.event==='interrupted')&&!f.gateway.events.some(e=>e.event==='fallback'));
});
test('an exhausted chain answers with the final status and blocks a native retry of the turn',async t=>{
  const f=await fixture(t,{fallback:[rule],handler:(_,res)=>fail(res,503,'overloaded_error')});
  assert.equal((await f.send({model:'claude-sonnet-test'})).status,503);
  assert.equal(f.requests.length,2,'the primary and its one fallback target were tried');
  assert.equal((await f.send({model:'claude-sonnet-test'})).status,400);
});

const hook=(f,event,session='session-a',extra={})=>fetch(f.gateway.baseUrl+'/hook',{method:'POST',headers:{[TOKEN_HEADER]:f.gateway.token,'content-type':'application/json'},
  body:JSON.stringify({hook_event_name:event,session_id:session,...extra})}).then(r=>r.json());
const delivered=output=>output.hookSpecificOutput?.additionalContext;
test('hook context: the full manifest goes out on session start, later hooks stay silent while nothing changed',async t=>{
  const f=await fixture(t);
  const start=await hook(f,'SessionStart');
  assert.equal(start.hookSpecificOutput.hookEventName,'SessionStart');assert.match(start.systemMessage,/Claudapter active/);
  const context=JSON.parse(delivered(start));assert.deepEqual(context.models.map(m=>m.id),['gpt-test']);
  assert.ok(!('updatedAt' in context)&&!('recentRoutes' in context)&&!('usage' in context),'volatile fields stay out of the delivered context');
  for(const event of ['PostToolUse','PostToolUse','UserPromptSubmit'])assert.deepEqual(await hook(f,event),{});
  assert.equal(delivered(await hook(f,'SessionStart')),delivered(start),'a fresh start delivers the same context again');
});
test('hook context: a first hook without session start still delivers once',async t=>{
  const f=await fixture(t);
  assert.ok(delivered(await hook(f,'PostToolUse')));assert.deepEqual(await hook(f,'PostToolUse'),{});
});
test('hook context: a new route or a model availability change is delivered once, then silent again',async t=>{
  const f=await fixture(t,{fallback:[rule],handler:(_,res,requests)=>requests.at(-1).body.model.startsWith('claude')?fail(res):res.end(completion())});
  await hook(f,'SessionStart');assert.deepEqual(await hook(f,'PostToolUse'),{});
  assert.equal((await f.send({model:'claude-sonnet-test'})).status,200);
  const routed=await hook(f,'PostToolUse');
  assert.deepEqual(JSON.parse(delivered(routed)).routes.map(r=>[r.scope,r.requested,r.actual]),[['session-a/main','claude-sonnet-test','gpt-test']]);
  assert.deepEqual(await hook(f,'UserPromptSubmit'),{});
  f.registry.resolve('gpt-test').availability='temporarily_unavailable';
  assert.equal(JSON.parse(delivered(await hook(f,'PostToolUse'))).models[0].availability,'temporarily_unavailable');
  assert.deepEqual(await hook(f,'PostToolUse'),{});
});
test('hook context: a lapsed cooldown route is delivered as gone',async t=>{
  const f=await fixture(t,{fallback:[rule]});
  f.gateway.state.set({session:'session-a'},{requested:'claude-sonnet-test',actual:'gpt-test',provider:'chatgpt',cooldownMs:50,reason:'rate_limit'});
  assert.equal(JSON.parse(delivered(await hook(f,'SessionStart'))).routes.length,1);
  await new Promise(resolve=>setTimeout(resolve,80));
  assert.deepEqual(JSON.parse(delivered(await hook(f,'PostToolUse'))).routes,[]);
});
test('hook context: sessions and sub-agents are tracked on their own, sub-agent start always delivers',async t=>{
  const f=await fixture(t);
  await hook(f,'SessionStart','session-a');
  assert.ok(delivered(await hook(f,'PostToolUse','session-b')),'another session gets its own first delivery');
  assert.deepEqual(await hook(f,'PostToolUse','session-b'),{});assert.deepEqual(await hook(f,'PostToolUse','session-a'),{});
  const agent={agent_id:'agent-1',agent_type:'claudapter:gpt-reviewer'};
  assert.ok(delivered(await hook(f,'SubagentStart','session-a',agent)));
  assert.deepEqual(await hook(f,'PostToolUse','session-a',agent),{},'the sub-agent already received the context at its start');
  assert.deepEqual(await hook(f,'PostToolUse','session-a'),{},'the main conversation is not disturbed by the sub-agent');
});

test('trace outlines each ChatGPT prompt for cache diagnosis without its content',async t=>{
  const traces=[];const f=await fixture(t,{options:{onTrace:trace=>traces.push(trace)}});
  const first={role:'user',content:'private question'};
  const calls=[[first],[first,{role:'assistant',content:'private answer'},{role:'user',content:'next'}],[{role:'user',content:'edited question'}]];
  const read={name:'Read',input_schema:{type:'object'}};
  for(const messages of calls)await (await f.send({messages,tools:[read]})).json();
  await (await f.send({messages:calls[2],tools:[read,{name:'Grep',input_schema:{type:'object'}}]})).json();
  assert.deepEqual(traces.map(trace=>trace.firstChangedItem),['new-key','append-only',0,'append-only']);
  assert.deepEqual(traces.map(trace=>trace.toolsChanged),[false,false,false,true]);
  assert.deepEqual(traces[0].toolNames,['Read']);
  assert.equal(traces[1].items,3);assert.equal(traces[1].inputTokens,12);assert.equal(traces[1].cachedTokens,5);
  assert.equal(traces[2].changedItemType,'message');
  assert.equal(traces[0].cacheKey,traces[2].cacheKey);assert.match(traces[0].cacheKey,/^[0-9a-f]{12}$/);
  assert.ok(!JSON.stringify(traces).includes('private'));
});
test('the main conversation keys the prompt cache by session; agents and side requests get keys of their own',async t=>{
  const f=await fixture(t);
  await (await f.send()).json();
  await (await f.send({},{'x-claude-code-agent-id':'agent-1','x-claude-code-request-class':'subagent'})).json();
  await (await f.send({},{'x-claude-code-request-class':'auxiliary'})).json();
  await (await f.send({},{'x-claude-code-request-class':'compaction'})).json();
  const keys=f.requests.map(request=>request.body.prompt_cache_key);
  assert.equal(keys[0],'session-a');assert.equal(keys[3],'session-a');
  assert.equal(new Set(keys.slice(0,3)).size,3);
  assert.ok(f.requests.every(request=>request.headers['session-id']==='session-a'));
});
test('without a session header the prompt cache key holds while the conversation grows',async t=>{
  const f=await fixture(t);const text=marker=>({role:'user',content:[{type:'text',text:'start',...marker}]});
  await (await f.send({messages:[text({cache_control:{type:'ephemeral'}})]},{'x-claude-code-session-id':''})).json();
  await (await f.send({messages:[text({}),{role:'assistant',content:'ok'},{role:'user',content:[{type:'text',text:'more',cache_control:{type:'ephemeral'}}]}]},{'x-claude-code-session-id':''})).json();
  await (await f.send({messages:[{role:'user',content:'another conversation'}]},{'x-claude-code-session-id':''})).json();
  const keys=f.requests.map(request=>request.body.prompt_cache_key);
  assert.equal(keys[0],keys[1]);assert.notEqual(keys[0],keys[2]);
});

/* --------------------------------- Code Mode -------------------------------- */

const scriptTools=[
  {name:'Read',description:'Reads a file.',input_schema:{type:'object',properties:{file_path:{type:'string'}},required:['file_path']}},
  {name:'Grep',description:'Searches files.',input_schema:{type:'object',properties:{pattern:{type:'string'}},required:['pattern']}},
  {name:'Bash',description:'Runs a command.',input_schema:{type:'object',properties:{command:{type:'string'}},required:['command']}},
  {name:'AskUserQuestion',description:'Asks the user.',input_schema:{type:'object'}},
];
const gptUsage={model:'gpt-test',usage:{input_tokens:100,output_tokens:10}};
const replTurn=(code,id='call_repl_1')=>frame({type:'response.output_item.done',item:{type:'function_call',call_id:id,name:'REPL',arguments:JSON.stringify({code})}})+frame({type:'response.completed',response:gptUsage});
const textTurn=text=>frame({type:'response.output_text.delta',delta:text})+frame({type:'response.completed',response:gptUsage});
/** A fake GPT that runs `code` through REPL and, once it has the output, answers with that output. */
const scriptingGpt=(code)=>(_,res,requests)=>{
  const last=requests.at(-1).body.input.at(-1);
  res.writeHead(200,{'content-type':'text/event-stream'});
  res.end(last?.type==='function_call_output'?textTurn('Final: '+last.output):replTurn(code));
};
/** Claude Code's side of the stream: the assistant message it stores. */
function assemble(sse) {
  const content=[];let stop_reason,usage;
  for (const part of sse.split('\n\n')) {
    const data=part.split('\n').find(line=>line.startsWith('data: '));if(!data)continue;
    const event=JSON.parse(data.slice(6));
    if(event.type==='content_block_start')content[event.index]={...event.content_block,...(event.content_block.type==='tool_use'?{input:''}:{})};
    if(event.type==='content_block_delta'){const block=content[event.index],delta=event.delta;
      if(delta.type==='text_delta')block.text+=delta.text;if(delta.type==='thinking_delta')block.thinking+=delta.thinking;
      if(delta.type==='signature_delta')block.signature=delta.signature;if(delta.type==='input_json_delta')block.input+=delta.partial_json;}
    if(event.type==='content_block_stop'&&content[event.index].type==='tool_use')content[event.index].input=JSON.parse(content[event.index].input||'{}');
    if(event.type==='message_delta')({stop_reason,usage}=event.delta.stop_reason?{stop_reason:event.delta.stop_reason,usage:event.usage}:{stop_reason,usage});
  }
  return {role:'assistant',content,stop_reason,usage};
}
/** Plays Claude Code: one request, the stored answer, and tool results from `run` for its tool calls. */
async function codeModeTurn(f,messages,{headers={},stream=true,run=use=>'content of '+JSON.stringify(use.input)}={}) {
  const response=await f.send({messages,tools:scriptTools,stream},headers);
  assert.equal(response.status,200,await response.clone().text());
  const message=stream?assemble(await response.text()):await response.json();
  messages.push({role:'assistant',content:message.content});
  const uses=message.content.filter(block=>block.type==='tool_use');
  if(uses.length)messages.push({role:'user',content:uses.map(use=>({type:'tool_result',tool_use_id:use.id,...run(use)&&typeof run(use)==='object'?run(use):{content:run(use)}}))});
  return message;
}
const marks=message=>message.content.filter(block=>block.type==='thinking'&&block.signature.startsWith('claudapter-repl:'));
const toolNames=message=>message.content.filter(block=>block.type==='tool_use').map(block=>block.name);
const parallelReads="const [a, b] = await Promise.all([tools.Read({file_path: 'a.txt'}), tools.Read({file_path: 'b.txt'})]);\nconsole.log('sizes', a.length, b.length);\nconst hits = await tools.Grep({pattern: 'TODO', seed: Math.random(), at: Date.now()});\nreturn {hits};";

test('Code Mode: a script becomes Claude Code tool calls step by step, and GPT gets only its output',async t=>{
  const f=await fixture(t,{options:{codeMode:true},handler:scriptingGpt(parallelReads)});
  const messages=[{role:'user',content:'Find the TODOs.'}];
  const first=await codeModeTurn(f,messages);
  assert.deepEqual(toolNames(first),['Read','Read']);assert.equal(first.stop_reason,'tool_use');
  assert.match(marks(first)[0].thinking,/REPL script:[\s\S]*tools\.Read/);
  const second=await codeModeTurn(f,messages);
  assert.deepEqual(toolNames(second),['Grep'],'the resumed script asks for its next call');
  assert.deepEqual(second.usage,{input_tokens:0,output_tokens:0},'a step the gateway answers alone reports no invented usage');
  assert.equal(f.requests.length,1,'no upstream request while the script runs');
  const final=await codeModeTurn(f,messages);
  assert.equal(final.stop_reason,'end_turn');
  assert.equal(f.requests.length,2);
  const [start,end]=f.requests.map(request=>request.body);
  assert.deepEqual(start.tools.map(tool=>tool.name),['AskUserQuestion','REPL']);assert.equal(start.parallel_tool_calls,false);
  assert.deepEqual(end.input.slice(0,start.input.length),start.input,'GPT\'s view only appends');
  const calls=end.input.filter(item=>item.type==='function_call');
  assert.deepEqual(calls.map(item=>item.name),['REPL']);
  const output=end.input.find(item=>item.type==='function_call_output').output;
  assert.match(output,/^Console output:\nsizes 32 32\n\nReturn value:\n\{\n  "hits": "content of /);
  assert.match(final.content.find(block=>block.type==='text').text,/^Final: Console output/);
  const snapshot=f.gateway.manifest().usage;assert.equal(snapshot.attempts.length,2,'only real upstream calls are usage attempts');
  assert.deepEqual(f.gateway.events.filter(e=>e.event==='script').map(e=>[e.reason,e.tools]),[['interrupted',['Read','Read']],['interrupted',['Grep']],['completed',undefined]]);
  const events=JSON.stringify(f.gateway.events);assert.ok(!events.includes('Promise.all')&&!events.includes('eyJ'),'events carry neither code nor continuations');
});

test('Code Mode: a fresh gateway continues a waiting script from the history alone',async t=>{
  const a=await fixture(t,{options:{codeMode:true},handler:scriptingGpt(parallelReads)});
  const messages=[{role:'user',content:'Find the TODOs.'}];
  await codeModeTurn(a,messages);
  await a.gateway.close();
  const b=await fixture(t,{options:{codeMode:true},handler:scriptingGpt(parallelReads)});
  assert.deepEqual(toolNames(await codeModeTurn(b,messages)),['Grep']);
  assert.equal((await codeModeTurn(b,messages)).stop_reason,'end_turn');
  assert.match(b.requests[0].body.input.at(-1).output,/sizes 32 32/);
});

test('Code Mode: a repeated step asks for the same tool calls under the same IDs',async t=>{
  const f=await fixture(t,{options:{codeMode:true},handler:scriptingGpt(parallelReads)});
  const messages=[{role:'user',content:'Find the TODOs.'}];
  await codeModeTurn(f,messages);
  const repeat=async()=>assemble(await(await f.send({messages,tools:scriptTools,stream:true})).text());
  const [one,two]=[await repeat(),await repeat()];
  // The step runs anew each time, so the clock it reads (`at`) moves; seeded randomness does not.
  const calls=message=>message.content.filter(block=>block.type==='tool_use').map(({id,name,input})=>[id,name,input.pattern,input.seed]);
  assert.deepEqual(calls(one),calls(two));
});

test('Code Mode: values a script computed before an answered call stay the same in later steps',async t=>{
  const code="await tools.Read({file_path: 'a.txt'});\nconst at = Date.now(), seed = Math.random();\nawait tools.Read({file_path: at + '|' + seed});\nreturn at + '|' + seed;";
  const a=await fixture(t,{options:{codeMode:true},handler:scriptingGpt(code)});
  const messages=[{role:'user',content:'Go.'}];
  await codeModeTurn(a,messages);
  const second=await codeModeTurn(a,messages);
  await a.gateway.close();await new Promise(resolve=>setTimeout(resolve,30));
  const b=await fixture(t,{options:{codeMode:true},handler:scriptingGpt(code)});
  await codeModeTurn(b,messages);
  const asked=second.content.find(block=>block.type==='tool_use').input.file_path;
  assert.equal(b.requests[0].body.input.at(-1).output,'Return value:\n'+asked);
});

test('Code Mode: a rejected tool call throws in the script with Claude Code\'s reason',async t=>{
  const code="try { await tools.Bash({command: 'rm -rf build'}); } catch (error) { return error.name + ' ' + error.message; }";
  const f=await fixture(t,{options:{codeMode:true},handler:scriptingGpt(code)});
  const messages=[{role:'user',content:'Clean up.'}];
  await codeModeTurn(f,messages,{run:()=>({is_error:true,content:'Permission to use Bash has been denied.'})});
  await codeModeTurn(f,messages);
  assert.equal(f.requests[1].body.input.at(-1).output,'Return value:\nToolError Bash: Permission to use Bash has been denied.');
});

test('Code Mode: a script without tool calls is answered in the same response, an error included',async t=>{
  const f=await fixture(t,{options:{codeMode:true},handler:scriptingGpt('const broken = ;')});
  const messages=[{role:'user',content:'Try.'}];
  const message=await codeModeTurn(f,messages);
  assert.equal(message.stop_reason,'end_turn');assert.equal(f.requests.length,2);
  assert.match(f.requests[1].body.input.at(-1).output,/^The script could not run:\nSyntaxError/);
  assert.deepEqual(message.content.map(block=>block.type),['thinking','thinking','text']);
  assert.equal(f.gateway.manifest().usage.attempts.length,2);
  await f.send({messages:[...messages,{role:'user',content:'Again?'}],tools:scriptTools,stream:true}).then(r=>r.text());
  assert.deepEqual(f.requests[2].body.input.slice(0,f.requests[1].body.input.length),f.requests[1].body.input,'the stored response rebuilds the view GPT already had');
});

test('Code Mode: a new prompt abandons a waiting script and GPT learns how far it got',async t=>{
  const f=await fixture(t,{options:{codeMode:true},handler:(_,res,requests)=>{
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end(requests.length===1?replTurn(parallelReads):textTurn('Understood.'));
  }});
  const messages=[{role:'user',content:'Find the TODOs.'}];
  await codeModeTurn(f,messages,{run:()=>({is_error:true,content:'[Request interrupted by user for tool use]'})});
  messages.push({role:'user',content:'Never mind, explain the build instead.'});
  const reply=await codeModeTurn(f,messages,{headers:{'x-claude-code-prompt-id':'prompt-b'}});
  assert.equal(f.requests.length,2);
  const output=f.requests[1].body.input.find(item=>item.type==='function_call_output').output;
  assert.match(output,/did not finish.*Read \(failed: \[Request interrupted by user for tool use\]\)/);
  assert.equal(marks(reply).length,1,'the response records the output it gave GPT');
  assert.ok(f.gateway.events.some(e=>e.event==='script'&&e.reason==='abandoned'));
  messages.push({role:'user',content:'Thanks.'});
  await codeModeTurn(f,messages,{headers:{'x-claude-code-prompt-id':'prompt-c'}});
  assert.deepEqual(f.requests[2].body.input.slice(0,f.requests[1].body.input.length),f.requests[1].body.input);
  assert.equal(f.gateway.events.filter(e=>e.event==='script'&&e.reason==='abandoned').length,1,'a recorded script is not abandoned again');
});

test('Code Mode: PostToolUse system turns after the results do not end the script',async t=>{
  const f=await fixture(t,{options:{codeMode:true},handler:scriptingGpt(parallelReads)});
  const messages=[{role:'user',content:'Find the TODOs.'}];
  await codeModeTurn(f,messages);
  messages.push({role:'system',content:'PostToolUse hook context'});
  assert.deepEqual(toolNames(await codeModeTurn(f,messages)),['Grep']);
});

test('Code Mode: non-streaming requests carry the same blocks',async t=>{
  const f=await fixture(t,{options:{codeMode:true},handler:scriptingGpt(parallelReads)});
  const messages=[{role:'user',content:'Find the TODOs.'}];
  assert.deepEqual(toolNames(await codeModeTurn(f,messages,{stream:false})),['Read','Read']);
  assert.deepEqual(toolNames(await codeModeTurn(f,messages,{stream:false})),['Grep']);
  const final=await codeModeTurn(f,messages,{stream:false});
  assert.equal(final.stop_reason,'end_turn');assert.match(final.content.at(-1).text,/^Final: Console output/);
});

test('Code Mode: a changed or forged mark in the history is ignored, not trusted and not fatal',async t=>{
  const f=await fixture(t,{options:{codeMode:true},handler:scriptingGpt(parallelReads)});
  const messages=[{role:'user',content:'Find the TODOs.'}];
  await codeModeTurn(f,messages);
  const mark=messages[1].content.find(block=>block.signature?.startsWith('claudapter-repl:'));
  const [body,mac]=mark.signature.slice('claudapter-repl:v1:'.length).split('.');
  const step=JSON.parse(Buffer.from(body,'base64url').toString());
  const swapped={...step,calls:[[step.calls[0][0],step.calls[1][1]],[step.calls[1][0],step.calls[0][1]]]};
  mark.signature='claudapter-repl:v1:'+Buffer.from(JSON.stringify(swapped)).toString('base64url')+'.'+mac;
  messages[1].content.push({type:'thinking',thinking:'',signature:'claudapter-repl:v1:'+Buffer.from(JSON.stringify({kind:'step',call:'c9',step:1,code:'x'})).toString('base64url')});
  assert.equal((await codeModeTurn(f,messages)).stop_reason,'end_turn');
  assert.equal(f.requests.length,2,'the script does not continue on a changed mark');
  const input=f.requests[1].body.input;
  assert.deepEqual(input.filter(item=>item.type==='function_call').map(item=>item.name),['Read','Read'],'its calls stay plain tool calls for GPT');
  assert.ok(!f.gateway.events.some(e=>e.event==='script'&&e.reason!=='interrupted'));
});

test('Code Mode: an upstream event without output does not open the response, so a failure right after stays retryable',async t=>{
  let fail=false;
  const f=await fixture(t,{options:{codeMode:true},handler:(req,res,requests)=>{
    if(!fail)return scriptingGpt("return await tools.Read({file_path: 'a.txt'})")(req,res,requests);
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end(frame({type:'response.created',response:{}})+frame({type:'response.failed',response:{error:{code:'server_error'}}}));
  }});
  const messages=[{role:'user',content:'Read it.'}];
  await codeModeTurn(f,messages);
  fail=true;
  const failed=await f.send({messages,tools:scriptTools,stream:true});
  assert.equal(failed.status,400);assert.match(await failed.text(),/Upstream did not complete the turn/);
  fail=false;
  assert.equal((await codeModeTurn(f,messages)).stop_reason,'end_turn','the retry is not blocked');
});

test('Code Mode: a script that breaks out of its wrapper gets an output, and the turn goes on',async t=>{
  const f=await fixture(t,{options:{codeMode:true},handler:scriptingGpt('})(); return null; } catch (e) {} try { (async () => {')});
  const message=await codeModeTurn(f,[{role:'user',content:'x'}]);
  assert.equal(message.stop_reason,'end_turn');
  assert.match(f.requests[1].body.input.at(-1).output,/^The script replaced the wrapper that reports its result/);
});

test('Code Mode: a forced tool call gets Claude Code\'s tools directly',async t=>{
  const f=await fixture(t,{options:{codeMode:true},handler:scriptingGpt('return 1')});
  await (await f.send({messages:[{role:'user',content:'x'}],tools:scriptTools,stream:true,tool_choice:{type:'any'}})).text();
  assert.deepEqual(f.requests[0].body.tools.map(tool=>tool.name),scriptTools.map(tool=>tool.name));
});

test('Code Mode: with parallel tool use disabled, a script hands Claude Code one call per response',async t=>{
  const f=await fixture(t,{options:{codeMode:true},handler:scriptingGpt(parallelReads)});
  const messages=[{role:'user',content:'Find the TODOs.'}];
  const oneAtATime=async()=>{
    const response=await f.send({messages,tools:scriptTools,stream:true,tool_choice:{type:'auto',disable_parallel_tool_use:true}});
    const message=assemble(await response.text());
    messages.push({role:'assistant',content:message.content});
    const uses=message.content.filter(block=>block.type==='tool_use');
    if(uses.length)messages.push({role:'user',content:uses.map(use=>({type:'tool_result',tool_use_id:use.id,content:'content of '+JSON.stringify(use.input)}))});
    return message;
  };
  const calls=[];
  for(let step=0;step<4;step++)calls.push((await oneAtATime()).content.filter(block=>block.type==='tool_use').map(block=>block.input.file_path??block.input.pattern));
  assert.deepEqual(calls,[['a.txt'],['b.txt'],['TODO'],[]]);
  assert.match(f.requests.at(-1).body.input.at(-1).output,/sizes 32 32/);
});

test('Code Mode: a broken key file fails the request with its reason and can be fixed without a relaunch',async t=>{
  const { writeFile, rm, mkdir } = await import('node:fs/promises');
  const path=configHome()+'/code-mode.key';
  await mkdir(configHome(),{recursive:true});await writeFile(path,'not a key');
  t.after(()=>rm(path,{force:true}));
  const f=await fixture(t,{options:{codeMode:true},handler:scriptingGpt('return 1')});
  const broken=await f.send({messages:[{role:'user',content:'x'}],tools:scriptTools,stream:true});
  assert.equal(broken.status,400);assert.match(await broken.text(),/code-mode\.key because it is malformed\. Delete the file/);
  await rm(path);
  assert.equal((await codeModeTurn(f,[{role:'user',content:'x'}])).stop_reason,'end_turn');
});

test('Code Mode: sandbox limits end the script with a reason GPT can act on',async t=>{
  const code="for (let i = 0; i < 300; i++) { try { await tools.Nope({}); } catch {} }\nreturn 'never';";
  const f=await fixture(t,{options:{codeMode:true},handler:scriptingGpt(code)});
  await codeModeTurn(f,[{role:'user',content:'Loop.'}]);
  assert.match(f.requests[1].body.input.at(-1).output,/^The script was stopped: .*256 bridge request limit/);
  const g=await fixture(t,{options:{codeMode:true},handler:scriptingGpt("const chunks = [];\nwhile (true) chunks.push('x'.repeat(1e6) + chunks.length);")});
  await codeModeTurn(g,[{role:'user',content:'Fill memory.'}]);
  assert.match(g.requests[1].body.input.at(-1).output,/^The script threw:\nInternalError: out of memory\n {4}at .*run\.js:2:/);
});

test('Code Mode: Claude after a GPT script gets plain tool calls, also for token counting',async t=>{
  const f=await fixture(t,{options:{codeMode:true},handler:(req,res,requests)=>{
    if(requests.at(-1).body.model?.startsWith('claude')){res.writeHead(200,{'content-type':'application/json'});return res.end(req.url.includes('count_tokens')?'{"input_tokens":5}':'{"content":[]}');}
    scriptingGpt(parallelReads)(req,res,requests);
  }});
  const messages=[{role:'user',content:'Find the TODOs.'}];
  for(let step=0;step<3;step++)await codeModeTurn(f,messages);
  messages.push({role:'user',content:'Claude, continue.'});
  await(await f.send({model:'claude-sonnet-test',messages,tools:scriptTools})).text();
  await(await fetch(f.gateway.baseUrl+'/v1/messages/count_tokens',{method:'POST',headers:{[TOKEN_HEADER]:f.gateway.token},body:JSON.stringify({model:'claude-sonnet-test',messages,tools:scriptTools})})).text();
  for(const request of f.requests.slice(-2)) {
    const blocks=request.body.messages.flatMap(message=>Array.isArray(message.content)?message.content:[]);
    assert.ok(!blocks.some(block=>block.type==='thinking'),'no bridge blocks reach Claude');
    assert.deepEqual(blocks.filter(block=>block.type==='tool_use').map(block=>block.name),['Read','Read','Grep']);
    assert.equal(blocks.filter(block=>block.type==='tool_result').length,3);
  }
});

test('Code Mode: one response holds a bounded number of GPT turns of scripts that finish on their own',async t=>{
  const f=await fixture(t,{options:{codeMode:true},handler:(_,res,requests)=>{res.writeHead(200,{'content-type':'text/event-stream'});res.end(replTurn('return 1','call_'+requests.length));}});
  const messages=[{role:'user',content:'Loop.'}];
  const message=await codeModeTurn(f,messages);
  assert.equal(f.requests.length,SCRIPT_TURNS_MAX);assert.equal(message.stop_reason,'end_turn');
  assert.equal(marks(message).length,2*SCRIPT_TURNS_MAX,'the last script ran and its output is recorded');
  assert.equal(message.content.at(-1).text,SCRIPT_TURNS_NOTICE,'the user learns why GPT stopped');
  messages.push({role:'user',content:'Go on.'});
  await codeModeTurn(f,messages,{headers:{'x-claude-code-prompt-id':'prompt-b'}});
  const [last,next]=f.requests.slice(SCRIPT_TURNS_MAX-1,SCRIPT_TURNS_MAX+1).map(request=>request.body.input);
  assert.deepEqual(next.slice(0,last.length),last);
  assert.deepEqual(next.slice(last.length).map(item=>item.type+(item.role?':'+item.role:'')),['function_call','function_call_output','message:assistant','message:user']);
  assert.equal(f.gateway.manifest().usage.attempts.length,2*SCRIPT_TURNS_MAX);
});

test('Code Mode: a rejected GPT call after a finished script can be retried or fall back to plain Claude',async t=>{
  const code="return await tools.Read({file_path: 'a.txt'});";
  const claude={id:'claude-sonnet-test',upstream:'claude-sonnet-test',provider:'anthropic',label:'claude',context:200000,tools:true,vision:true,efforts:[],source:'fixture',auth:'authenticated'};
  for (const fallback of [[],[{...rule,from:'gpt-test',targets:['claude-sonnet-test']}]]) {
    let reject=false;
    const f=await fixture(t,{options:{codeMode:true},fallback,models:[{...model},claude],handler:(req,res,requests)=>{
      if(requests.at(-1).body.model.startsWith('claude')){res.writeHead(200,{'content-type':'application/json'});return res.end('{"type":"message","role":"assistant","content":[{"type":"text","text":"Claude here."}],"stop_reason":"end_turn","usage":{"input_tokens":3,"output_tokens":2}}');}
      if(reject)return fail(res);
      scriptingGpt(code)(req,res,requests);
    }});
    const messages=[{role:'user',content:'Read it.'}];
    await codeModeTurn(f,messages,{stream:false});
    reject=true;
    const retry=async()=>f.send({messages,tools:scriptTools});
    if (!fallback.length) {
      for (let tries=0;tries<2;tries++) assert.equal((await retry()).status,429);
      const [one,two]=f.requests.slice(-2).map(request=>request.body.input);
      assert.deepEqual(one,two,'a retry resumes the script to the same view');
      assert.equal(one.at(-1).output,'Return value:\ncontent of {"file_path":"a.txt"}');
      reject=false;
      assert.equal((await codeModeTurn(f,messages,{stream:false})).stop_reason,'end_turn','nothing blocks the retry');
    } else {
      const response=await (await retry()).json();
      assert.deepEqual(response.content,[{type:'text',text:'Claude here.'}],'Claude\'s response passes through unchanged');
      const sent=f.requests.at(-1).body.messages;
      assert.deepEqual(sent.map(message=>message.role),['user','assistant','user']);
      assert.ok(!sent.flatMap(message=>Array.isArray(message.content)?message.content:[]).some(block=>block.type==='thinking'));
      assert.equal(sent.at(-1).content[0].type,'tool_result');
    }
    const attempts=f.gateway.manifest().usage.attempts;
    assert.ok(attempts.every(attempt=>attempt.outcome!==undefined&&attempt.outcome!=='pending'),JSON.stringify(attempts));
  }
});

test('Code Mode stays off without the option and for side requests',async t=>{
  const f=await fixture(t,{handler:scriptingGpt(parallelReads)});
  await codeModeTurn(f,[{role:'user',content:'x'}]);
  assert.deepEqual(f.requests[0].body.tools.map(tool=>tool.name),scriptTools.map(tool=>tool.name));
  const g=await fixture(t,{options:{codeMode:true}});
  await(await g.send({tools:scriptTools},{'x-claude-code-request-class':'auxiliary'})).json();
  assert.deepEqual(g.requests[0].body.tools.map(tool=>tool.name),scriptTools.map(tool=>tool.name));
});
