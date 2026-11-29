'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const anthropic = require('../lib/providers/anthropic');
const gemini = require('../lib/providers/gemini');
const { sanitizeSchema, toolsToGemini } = require('../lib/providers/schema');
const { parseSSE } = require('../lib/http-client');
const { TOOL_DEFINITIONS } = require('../lib/tools');
const { sseStream, sse, collect } = require('./helpers');

// 共通の内部形式の会話（Claude で始めて Gemini に切り替えた想定）
const history = [
  { role: 'user', content: [{ type: 'text', text: 'README を読んで' }] },
  {
    role: 'assistant', provider: 'anthropic', model: 'claude-sonnet-5-5',
    content: [
      { type: 'provider_block', provider: 'anthropic', block: { type: 'thinking', thinking: '', signature: 'sig-a' } },
      { type: 'text', text: '読みます。' },
      { type: 'tool_call', id: 'toolu_1', name: 'read_file', input: { path: 'README.md' } },
      { type: 'tool_call', id: 'toolu_2', name: 'list_files', input: {} },
    ],
  },
  { role: 'tool_result', results: [
    { toolCallId: 'toolu_1', name: 'read_file', content: '# hi', isError: false },
    { toolCallId: 'toolu_2', name: 'list_files', content: 'denied', isError: true },
  ] },
  {
    role: 'assistant', provider: 'gemini', model: 'gemini-x',
    content: [
      { type: 'text', text: '検索します', meta: { gemini: { thoughtSignature: 'gsig-text' } } },
      { type: 'tool_call', id: 'gm_abc', name: 'search', input: { pattern: 'x' }, meta: { gemini: { hasId: false, thoughtSignature: 'gsig-fc' } } },
    ],
  },
  { role: 'tool_result', results: [{ toolCallId: 'gm_abc', name: 'search', content: 'none', isError: false }] },
];

test('Anthropic: 内部形式 → API形式', () => {
  const msgs = anthropic.messagesToApi(history);
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'user', 'assistant', 'user']);
  // Anthropic 由来の thinking は戻す
  assert.deepEqual(msgs[1].content[0], { type: 'thinking', thinking: '', signature: 'sig-a' });
  assert.deepEqual(msgs[1].content[2], { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'README.md' } });
  assert.deepEqual(msgs[2].content[0], { type: 'tool_result', tool_use_id: 'toolu_1', content: '# hi' });
  assert.equal(msgs[2].content[1].is_error, true);
  // Gemini 由来のメタ情報は送らない
  assert.deepEqual(msgs[3].content, [
    { type: 'text', text: '検索します' },
    { type: 'tool_use', id: 'gm_abc', name: 'search', input: { pattern: 'x' } },
  ]);
  // 末尾にキャッシュのブレークポイント
  assert.deepEqual(msgs[4].content[0].cache_control, { type: 'ephemeral' });
  assert.equal(msgs[2].content[0].cache_control, undefined);
});

test('Anthropic: tool_result の後のユーザー発言はマージし、tool_result を先頭に置く', () => {
  const msgs = anthropic.messagesToApi([
    ...history.slice(0, 3),
    { role: 'user', content: [{ type: 'text', text: '続けて' }] },
  ]);
  assert.equal(msgs.length, 3);
  assert.deepEqual(msgs[2].content.map((b) => b.type), ['tool_result', 'tool_result', 'text']);
});

test('Anthropic: Gemini 由来の provider_block は送らない', () => {
  const msgs = anthropic.messagesToApi([
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    { role: 'assistant', provider: 'gemini', content: [{ type: 'provider_block', provider: 'gemini', block: { x: 1 } }, { type: 'text', text: 'yo' }] },
  ]);
  assert.deepEqual(msgs[1].content, [{ type: 'text', text: 'yo' }]);
});

test('Anthropic: リクエスト（キャッシュ・ヘッダー・ツール）', () => {
  const config = { apiKey: 'sk-test', model: 'claude-sonnet-5-5', baseUrl: 'https://api.anthropic.com', version: '2026-10-21', maxTokens: 64000, effort: '', fallbacks: true };
  const { url, headers, body } = anthropic.buildRequest({ config, system: 'SYS', messages: history, tools: TOOL_DEFINITIONS });
  assert.equal(url, 'https://api.anthropic.com/v1/messages');
  assert.equal(headers['x-api-key'], 'sk-test');
  assert.equal(headers['anthropic-version'], '2026-10-21');
  assert.match(headers['anthropic-beta'], /thinking-binding-controls-2026-08-01/);
  assert.match(headers['anthropic-beta'], /server-side-fallback-2026-07-01/);
  assert.equal(body.stream, true);
  assert.deepEqual(body.system, [{ type: 'text', text: 'SYS', cache_control: { type: 'ephemeral' } }]);
  assert.deepEqual(body.tools[body.tools.length - 1].cache_control, { type: 'ephemeral' });
  assert.equal(body.tools[0].cache_control, undefined);
  assert.equal(body.tools[0].eager_input_streaming, true);
  assert.equal(body.thinking.type, 'adaptive');
  assert.equal(body.fallbacks, 'default');
  assert.equal(body.temperature, undefined);
  // 古いモデルでは thinking や beta を送らない
  const old = anthropic.buildRequest({ config: { ...config, model: 'claude-sonnet-4-6' }, system: 'S', messages: history, tools: TOOL_DEFINITIONS });
  assert.equal(old.body.thinking, undefined);
  assert.equal(old.body.fallbacks, undefined);
  assert.equal(old.headers['anthropic-beta'], undefined);
});

test('Anthropic: ストリーム → 内部イベント', async () => {
  const text = sse([
    { type: 'message_start', message: { model: 'claude-sonnet-5-5', usage: { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 10, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'SIG' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'ping' },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'こんに' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'ちは' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_x', name: 'read_file', input: {} } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"path":' } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"a.js"}' } },
    { type: 'content_block_stop', index: 2 },
    { type: 'content_block_start', index: 3, content_block: { type: 'tool_use', id: 'toolu_y', name: 'write_file', input: {} } },
    { type: 'content_block_delta', index: 3, delta: { type: 'input_json_delta', partial_json: '{"path":"b' } },
    { type: 'content_block_stop', index: 3 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 42 } },
    { type: 'message_stop' },
  ]);
  const evs = await collect(anthropic.convertStream(parseSSE(sseStream(text))));
  assert.deepEqual(evs.filter((e) => e.type === 'text_delta').map((e) => e.text).join(''), 'こんにちは');
  assert.deepEqual(evs.find((e) => e.type === 'provider_block').block, { type: 'thinking', thinking: '', signature: 'SIG' });
  const calls = evs.filter((e) => e.type === 'tool_call');
  assert.deepEqual(calls[0], { type: 'tool_call', id: 'toolu_x', name: 'read_file', input: { path: 'a.js' }, invalidJson: null });
  assert.equal(calls[1].invalidJson, '{"path":"b'); // 不正なJSONは検出する
  assert.deepEqual(evs.find((e) => e.type === 'usage'), { type: 'usage', input: 100, output: 42, cacheRead: 50, cacheWrite: 10 });
  assert.equal(evs[evs.length - 1].reason, 'tool_use');
});

test('Anthropic: ストリーム中のエラーイベントは例外', async () => {
  const text = sse([{ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }]);
  await assert.rejects(collect(anthropic.convertStream(parseSSE(sseStream(text)))), /Overloaded/);
});

test('Gemini: 内部形式 → API形式（他プロバイダの履歴を含む）', () => {
  const contents = gemini.messagesToGemini(history);
  assert.deepEqual(contents.map((c) => c.role), ['user', 'model', 'user', 'model', 'user']);
  // Claude の thinking は送らない。Claude の関数呼び出しは最初の1件にダミー署名
  assert.deepEqual(contents[1].parts, [
    { text: '読みます。' },
    { functionCall: { name: 'read_file', args: { path: 'README.md' } }, thoughtSignature: gemini.DUMMY_SIGNATURE },
    { functionCall: { name: 'list_files', args: {} } },
  ]);
  assert.deepEqual(contents[2].parts, [
    { functionResponse: { name: 'read_file', response: { result: '# hi' } } },
    { functionResponse: { name: 'list_files', response: { error: 'denied' } } },
  ]);
  // Gemini 由来は署名を保持し、IDがなかった呼び出しには id を付けない
  assert.deepEqual(contents[3].parts, [
    { text: '検索します', thoughtSignature: 'gsig-text' },
    { functionCall: { name: 'search', args: { pattern: 'x' } }, thoughtSignature: 'gsig-fc' },
  ]);
  assert.deepEqual(contents[4].parts, [{ functionResponse: { name: 'search', response: { result: 'none' } } }]);
});

test('Gemini: テキストモード（署名検証で拒否された場合の代替）', () => {
  const contents = gemini.messagesToGemini(history, { foreignMode: 'text' });
  assert.match(contents[1].parts[1].text, /ツール呼び出し read_file/);
  assert.match(contents[2].parts[0].text, /ツール結果 read_file/);
  assert.ok(contents[3].parts[1].functionCall); // Gemini 自身の呼び出しはそのまま
});

test('Gemini: IDつきの呼び出しは id を返す', () => {
  const contents = gemini.messagesToGemini([
    { role: 'user', content: [{ type: 'text', text: 'x' }] },
    { role: 'assistant', provider: 'gemini', content: [{ type: 'tool_call', id: 'call-9', name: 'list_files', input: {}, meta: { gemini: { hasId: true } } }] },
    { role: 'tool_result', results: [{ toolCallId: 'call-9', name: 'list_files', content: 'ok', isError: false }] },
  ]);
  assert.equal(contents[1].parts[0].functionCall.id, 'call-9');
  assert.equal(contents[2].parts[0].functionResponse.id, 'call-9');
});

test('Gemini: リクエスト（キーはヘッダー、URLに入れない）', () => {
  const config = { apiKey: 'AIza-test-key', model: 'models/gemini-test', baseUrl: 'https://generativelanguage.googleapis.com', maxTokens: 1000 };
  const { url, headers, body } = gemini.buildRequest({ config, system: 'SYS', messages: history, tools: TOOL_DEFINITIONS, foreignMode: 'dummy' });
  assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-test:streamGenerateContent?alt=sse');
  assert.ok(!url.includes('AIza'));
  assert.equal(headers['x-goog-api-key'], 'AIza-test-key');
  assert.deepEqual(body.systemInstruction, { parts: [{ text: 'SYS' }] });
  assert.equal(body.tools[0].functionDeclarations.length, TOOL_DEFINITIONS.length);
});

test('Gemini: ストリーム → 内部イベント（IDなし呼び出しに一意のIDを振る）', async () => {
  const chunks = [
    { candidates: [{ content: { role: 'model', parts: [{ text: '確認' }] } }] },
    { candidates: [{ content: { role: 'model', parts: [{ text: 'します' }] } }] },
    { candidates: [{ content: { role: 'model', parts: [
      { functionCall: { name: 'read_file', args: { path: 'a' } }, thoughtSignature: 'S1' },
      { functionCall: { name: 'read_file', args: { path: 'b' } } },
    ] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 120, cachedContentTokenCount: 20, candidatesTokenCount: 30, thoughtsTokenCount: 5 } },
  ];
  const text = chunks.map((c) => `data: ${JSON.stringify(c)}\r\n\r\n`).join('');
  const evs = await collect(gemini.convertStream(parseSSE(sseStream(text, 5))));
  assert.equal(evs.filter((e) => e.type === 'text_delta').map((e) => e.text).join(''), '確認します');
  const calls = evs.filter((e) => e.type === 'tool_call');
  assert.equal(calls.length, 2);
  assert.match(calls[0].id, /^gm_[A-Za-z0-9_]+$/);
  assert.notEqual(calls[0].id, calls[1].id);
  assert.deepEqual(calls[0].meta, { gemini: { hasId: false, thoughtSignature: 'S1' } });
  assert.deepEqual(evs.find((e) => e.type === 'usage'), { type: 'usage', input: 100, output: 35, cacheRead: 20, cacheWrite: 0 });
  assert.equal(evs[evs.length - 1].reason, 'tool_use');
});

test('Gemini: 終了理由の変換と署名だけのパート', async () => {
  const text = [
    { candidates: [{ content: { parts: [{ text: 'a' }] } }] },
    { candidates: [{ content: { parts: [{ text: '', thoughtSignature: 'TS' }] }, finishReason: 'MAX_TOKENS' }], usageMetadata: {} },
  ].map((c) => `data: ${JSON.stringify(c)}\n\n`).join('');
  const evs = await collect(gemini.convertStream(parseSSE(sseStream(text))));
  assert.deepEqual(evs.find((e) => e.type === 'text_signature'), { type: 'text_signature', signature: 'TS' });
  assert.equal(evs[evs.length - 1].reason, 'max_tokens');

  const blocked = `data: ${JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' }, usageMetadata: {} })}\n\n`;
  const evs2 = await collect(gemini.convertStream(parseSSE(sseStream(blocked))));
  assert.equal(evs2[evs2.length - 1].reason, 'refusal');
});

test('Gemini: JSON Schema のサニタイズ', () => {
  const s = sanitizeSchema({
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    additionalProperties: false,
    properties: {
      a: { type: 'string', default: 'x', examples: ['y'] },
      b: { type: ['integer', 'null'], minimum: 0 },
      c: { type: 'array', items: { type: 'string', const: 'z' } },
      d: { enum: [1, 2] },
    },
    required: ['a', 'missing'],
  });
  assert.deepEqual(s, {
    type: 'OBJECT',
    properties: {
      a: { type: 'STRING' },
      b: { type: 'INTEGER', nullable: true, minimum: 0 },
      c: { type: 'ARRAY', items: { type: 'STRING' } },
      d: { enum: ['1', '2'], type: 'STRING' },
    },
    required: ['a'],
  });
  const decl = toolsToGemini(TOOL_DEFINITIONS)[0].functionDeclarations;
  const lf = decl.find((d) => d.name === 'list_files');
  assert.equal(lf.parameters.required, undefined); // 空の required は除去
  assert.equal(JSON.stringify(decl).includes('additionalProperties'), false);
});
