import test from 'node:test';
import assert from 'node:assert/strict';
import { toResponsesRequest, TurnTranslator, withoutBridgeBlocks } from '../dist/translate.js';

/**
 * The bridge's translation layer. Everything here is a shape the ChatGPT
 * backend or the Claude Code harness actually insists on - the interesting
 * failures are silent ones, like a tool call whose id does not survive the
 * round trip, so the assertions are about identity and ordering.
 */

const options = { model: 'gpt-5.6-sol', sessionId: 'session-1' };
const instructionsOf = (request) => request.input[0]?.role === 'developer' ? request.input[0].content[0].text : undefined;

test('a plain turn becomes a leading developer message plus the user message', () => {
  const request = toResponsesRequest(
    { system: 'Be terse.', messages: [{ role: 'user', content: 'Hello' }] },
    options,
  );
  assert.equal(request.instructions, undefined);
  assert.deepEqual(request.input, [
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Be terse.' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
  ]);
  assert.equal(request.stream, true);
  assert.equal(request.store, false);
});

test('the leading attribution block is stripped like the Anthropic API does, not shown to GPT', () => {
  const attribution = { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.346.c30; cc_entrypoint=cli;' };
  const request = toResponsesRequest({ system: [attribution, { type: 'text', text: 'Be terse.' }], messages: [{ role: 'user', content: 'Hi' }] }, options);
  assert.equal(instructionsOf(request), 'Be terse.');
  const later = toResponsesRequest({ system: [{ type: 'text', text: 'Be terse.' }, attribution], messages: [{ role: 'user', content: 'Hi' }] }, options);
  assert.match(instructionsOf(later), /x-anthropic-billing-header/, 'only the leading block is attribution');
});

test('a system turn in the history stays in place as a developer message', () => {
  // The backend answers "System messages are not allowed" to `role: system`; folded into the instructions the turn
  // would change the front of every later prompt.
  const request = toResponsesRequest(
    {
      system: 'First.',
      messages: [
        { role: 'user', content: 'Hi' },
        { role: 'system', content: [{ type: 'text', text: 'Hook context.' }, { type: 'text', text: 'Reminder.' }] },
      ],
    },
    options,
  );
  assert.equal(instructionsOf(request), 'First.');
  assert.deepEqual(request.input[2], {
    type: 'message', role: 'developer',
    content: [{ type: 'input_text', text: 'Hook context.' }, { type: 'input_text', text: 'Reminder.' }],
  });
});

test('a tool added mid-conversation is declared after the request tools', () => {
  const late = { name: 'mcp__docs__search', description: 'Search docs', input_schema: { type: 'object', properties: { q: { type: 'string' } } } };
  const request = toResponsesRequest(
    {
      messages: [
        { role: 'user', content: 'Hi' },
        { role: 'system', content: [{ type: 'tool_addition', tool: { type: 'tool_definition', definition: late } }] },
      ],
      tools: [{ name: 'Read', input_schema: { type: 'object' } }],
    },
    options,
  );
  assert.deepEqual(request.tools.map((tool) => tool.name), ['Read', 'mcp__docs__search']);
  assert.deepEqual(request.tools[1].parameters, late.input_schema);
  assert.equal(request.input.length, 1, 'a turn with only a tool addition adds no input item');
});

test('system turn content the bridge cannot map is refused instead of dropped', () => {
  const translate = (turn) => () => toResponsesRequest({ messages: [{ role: 'user', content: 'Hi' }, turn] }, options);
  assert.throws(translate({ role: 'system', content: [{ type: 'tool_removal', name: 'Read' }] }), /Unsupported system turn block: tool_removal/);
  assert.throws(translate({ role: 'system', content: [{ type: 'tool_addition', tool: { type: 'tool_reference' } }] }), /Unsupported tool addition/);
  assert.throws(translate({ role: 'system', content: '', output_config: { effort: 'low' } }), /Unsupported system turn field: output_config\. Switch this conversation/);
  assert.doesNotThrow(translate({ role: 'system', content: 'Hook context.', cache_control: { type: 'ephemeral' } }));
});

test('a growing tool loop with system turns only ever appends to the previous prompt', () => {
  const messages = [{ role: 'user', content: 'Read the chain.' }, { role: 'system', content: 'Session hook context.' }];
  const prompts = [];
  for (let step = 1; step <= 4; step++) {
    prompts.push(toResponsesRequest({ system: 'Base.', messages, tools: [{ name: 'Read' }] }, options));
    messages.push(
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_' + step, name: 'Read', input: { file: step + '.txt' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_' + step, content: 'part ' + step }] },
      { role: 'system', content: 'PostToolUse hook context ' + step },
    );
  }
  for (let n = 1; n < prompts.length; n++) {
    const [before, after] = [prompts[n - 1], prompts[n]];
    assert.deepEqual(after.tools, before.tools);
    assert.deepEqual(after.input.slice(0, before.input.length), before.input);
  }
});

test('a tool call and its result survive the round trip in order', () => {
  const request = toResponsesRequest(
    {
      messages: [
        { role: 'user', content: 'read it' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Looking.' },
            { type: 'tool_use', id: 'call_7', name: 'Read', input: { path: 'a.txt' } },
          ],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'call_7', content: 'file body' }],
        },
      ],
      tools: [{ name: 'Read', description: 'Read a file', input_schema: { type: 'object' } }],
    },
    options,
  );

  assert.deepEqual(
    request.input.map((item) => item.type),
    ['message', 'message', 'function_call', 'function_call_output'],
  );
  const call = request.input[2];
  assert.equal(call.call_id, 'call_7');
  assert.equal(call.name, 'Read');
  assert.equal(call.arguments, '{"path":"a.txt"}');
  assert.deepEqual(request.input[3], {
    type: 'function_call_output',
    call_id: 'call_7',
    output: 'file body',
  });
  assert.equal(request.tools[0].name, 'Read');
  assert.deepEqual(request.tools[0].parameters, { type: 'object' });
});

test('assistant text is output_text, user text is input_text', () => {
  const request = toResponsesRequest(
    {
      messages: [
        { role: 'assistant', content: 'earlier answer' },
        { role: 'user', content: 'and now' },
      ],
    },
    options,
  );
  assert.equal(request.input[0].content[0].type, 'output_text');
  assert.equal(request.input[1].content[0].type, 'input_text');
});

test('screenshots remain image content instead of becoming base64 text in tool results', () => {
  const data = 'a'.repeat(610_236);
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } };
  const request = toResponsesRequest({ messages: [{ role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'shot', content: [{ type: 'text', text: 'Desktop' }, image] },
    image,
  ] }] }, options);
  assert.ok(Array.isArray(request.input[0].output), 'image tool results must not become a base64 text string');
  assert.deepEqual(request.input[0], {
    type: 'function_call_output', call_id: 'shot', output: [
      { type: 'input_text', text: 'Desktop' },
      { type: 'input_image', image_url: 'data:image/jpeg;base64,' + data, detail: 'auto' },
    ],
  });
  assert.deepEqual(request.input[1], {
    type: 'message', role: 'user', content: [
      { type: 'input_image', image_url: 'data:image/jpeg;base64,' + data, detail: 'auto' },
    ],
  });
  const remote = toResponsesRequest({ messages: [{ role: 'user', content: [
    { type: 'image', source: { type: 'url', url: 'https://example.com/image.png' } },
  ] }] }, options);
  assert.equal(remote.input[0].content[0].image_url, 'https://example.com/image.png');
  assert.throws(() => toResponsesRequest({ messages: [{ role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'bad', content: [{ type: 'image', source: { type: 'base64', media_type: 'text/plain', data } }] },
  ] }] }, options), /Unsupported image source/);
});

/** Collect the Anthropic events a scripted backend stream produces. */
function translate(events) {
  const translator = new TurnTranslator('gpt-5.6-sol');
  const out = [];
  for (const event of events) out.push(...translator.handle(event));
  return out;
}

test('text deltas open one block, stream, and close with end_turn', () => {
  const events = translate([
    { type: 'response.output_text.delta', delta: 'Hel' },
    { type: 'response.output_text.delta', delta: 'lo' },
    { type: 'response.completed', response: { usage: { input_tokens: 7, output_tokens: 2 } } },
  ]);
  const names = events.map((event) => event.event);
  assert.deepEqual(names, [
    'message_start',
    'content_block_start',
    'content_block_delta',
    'content_block_delta',
    'content_block_stop',
    'message_delta',
    'message_stop',
  ]);
  const delta = events.find((event) => event.event === 'message_delta');
  assert.equal(delta.data.delta.stop_reason, 'end_turn');
  assert.deepEqual(delta.data.usage, { input_tokens: 7, output_tokens: 2 });
});

test('a function call becomes a complete tool_use block and forces stop_reason tool_use', () => {
  const events = translate([
    { type: 'response.output_text.delta', delta: 'One moment.' },
    {
      type: 'response.output_item.done',
      item: { type: 'function_call', name: 'Read', arguments: '{"path":"a.txt"}', call_id: 'call_9' },
    },
    { type: 'response.completed', response: { usage: {input_tokens:0,output_tokens:0} } },
  ]);

  const start = events.find(
    (event) => event.event === 'content_block_start' && event.data.content_block.type === 'tool_use',
  );
  assert.equal(start.data.content_block.id, 'call_9');
  assert.equal(start.data.content_block.name, 'Read');
  // The text block must be closed before the tool block opens, and the two
  // must not share an index.
  assert.equal(start.data.index, 1);
  const json = events.find((event) => event.data?.delta?.type === 'input_json_delta');
  assert.equal(json.data.delta.partial_json, '{"path":"a.txt"}');
  // Without this the harness never runs the tool.
  const delta = events.find((event) => event.event === 'message_delta');
  assert.equal(delta.data.delta.stop_reason, 'tool_use');
});

const reasoningTurn = [
  { type: 'response.reasoning_summary_part.added', summary_index: 0 },
  { type: 'response.reasoning_summary_text.delta', delta: '**Planning**' },
  { type: 'response.reasoning_summary_part.added', summary_index: 1 },
  { type: 'response.reasoning_summary_text.delta', delta: '**Checking**' },
  { type: 'response.output_item.done', item: { type: 'reasoning', encrypted_content: 'enc-1', summary: [] } },
  { type: 'response.output_text.delta', delta: 'done' },
  { type: 'response.completed', response: { usage: {input_tokens:0,output_tokens:0} } },
];

test('GPT reasoning becomes a native thinking block, kept apart from the answer text', () => {
  const events = translate(reasoningTurn);
  const thinking = events.filter(event => event.data?.delta?.type === 'thinking_delta').map(event => event.data.delta.thinking);
  assert.equal(thinking.join(''), '**Planning**\n\n**Checking**');
  const text = events.filter(event => event.data?.delta?.type === 'text_delta').map(event => event.data.delta.text);
  assert.deepEqual(text, ['done']);
  const starts = events.filter(event => event.event === 'content_block_start').map(event => event.data.content_block.type);
  assert.deepEqual(starts, ['thinking', 'text']);
});

test('the thinking signature returns GPT its own encrypted reasoning on the next request', () => {
  const translator = new TurnTranslator('gpt-5.6-sol');
  for (const event of reasoningTurn) translator.handle(event);
  const assistant = translator.toMessage();
  const next = (model) => toResponsesRequest(
    { messages: [{ role: 'user', content: 'go' }, { role: 'assistant', content: assistant.content }, { role: 'user', content: 'more' }] },
    { ...options, model },
  ).input[1];
  assert.deepEqual(next('gpt-5.6-sol'), { type: 'reasoning', summary: [{ type: 'summary_text', text: '**Planning**\n\n**Checking**' }], encrypted_content: 'enc-1' });
  // Another model cannot decrypt it, so only the readable summary travels.
  assert.equal(next('gpt-6-sol').type, 'message');
  assert.match(next('gpt-6-sol').content[0].text, /Prior reasoning summary/);
});

test('bridge thinking never reaches another provider as forged Claude thinking', () => {
  const translator = new TurnTranslator('gpt-5.6-sol');
  for (const event of reasoningTurn) translator.handle(event);
  const genuine = { type: 'thinking', thinking: 'claude', signature: 'anthropic-signature' };
  const body = withoutBridgeBlocks({ messages: [
    { role: 'assistant', content: [...translator.toMessage().content] },
    { role: 'assistant', content: [genuine] },
  ] });
  assert.deepEqual(body.messages, [{ role: 'assistant', content: [{ type: 'text', text: 'done' }] }, { role: 'assistant', content: [genuine] }]);
});

test('parallel tool calls follow Claude Code unless it disables them', () => {
  const tools = [{ name: 'Read', input_schema: { type: 'object' } }];
  const messages = [{ role: 'user', content: 'x' }];
  assert.equal(toResponsesRequest({ messages, tools }, options).parallel_tool_calls, true);
  assert.equal(toResponsesRequest({ messages, tools, tool_choice: { type: 'auto', disable_parallel_tool_use: true } }, options).parallel_tool_calls, false);
});

test('a failed turn is reported as an error rather than a silent stop', () => {
  const events = translate([
    { type: 'response.failed', response: { error: { message: 'rate limited' } } },
  ]);
  const error = events.find((event) => event.event === 'error');
  assert.match(error.data.error.message, /ended the turn early/);
});

test('the non-streaming shape carries the same blocks in the order they were streamed', () => {
  const translator = new TurnTranslator('gpt-5.6-sol');
  translator.handle({
    type: 'response.output_item.done',
    item: { type: 'function_call', name: 'Read', arguments: '{"path":"a.txt"}', call_id: 'call_3' },
  });
  translator.handle({ type: 'response.output_text.delta', delta: 'some text' });
  translator.handle({ type: 'response.completed', response: { usage: { input_tokens: 4,output_tokens:0 } } });
  const message = translator.toMessage();

  assert.equal(message.role, 'assistant');
  assert.equal(message.stop_reason, 'tool_use');
  assert.deepEqual(message.content, [
    { type: 'tool_use', id: 'call_3', name: 'Read', input: { path: 'a.txt' } },
    { type: 'text', text: 'some text' },
  ]);
});
