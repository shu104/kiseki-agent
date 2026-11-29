'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createApp } = require('../server');
const { Agent, buildView, repairHistory } = require('../lib/agent');
const { tmpRepo, rmrf, rawRequest } = require('./helpers');

/** 台本どおりに応答する偽プロバイダ */
function fakeProviders(script) {
  const calls = [];
  const provider = {
    id: 'anthropic', label: 'Claude', model: 'fake-model', available: true,
    async *stream({ messages, system }) {
      calls.push({ messages: JSON.parse(JSON.stringify(messages)), system });
      const turn = script.shift();
      if (!turn) throw new Error('script exhausted');
      for (const ev of turn) yield ev;
    },
  };
  const gem = { id: 'gemini', label: 'Gemini', model: '', available: false, unavailableReason: 'GEMINI_MODEL が未設定です' };
  return {
    calls,
    providers: {
      get: (id) => (id === 'anthropic' ? provider : id === 'gemini' ? gem : undefined),
      list: () => [provider, gem],
      publicInfo: () => [
        { id: 'anthropic', label: 'Claude', model: 'fake-model', available: true, reason: '' },
        { id: 'gemini', label: 'Gemini', model: '', available: false, reason: 'GEMINI_MODEL が未設定です' },
      ],
    },
  };
}

async function startServer(repo, script) {
  const config = {
    repoRoot: repo, port: 0,
    agent: { contextTokens: 200000, maxSteps: 10, commandTimeoutSec: 30, shell: process.platform === 'win32' ? 'powershell' : 'sh' },
  };
  const { providers, calls } = fakeProviders(script);
  const agent = new Agent({ config, providers });
  const token = 'test-token-0123456789abcdef';
  const server = createApp({ config, token, providers, agent });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  config.port = server.address().port;
  const port = config.port;
  const h = (extra = {}) => ({ host: `127.0.0.1:${port}`, ...extra });
  const post = (p, body, extra = {}) => rawRequest(port, {
    method: 'POST', path: p, body,
    headers: h({ origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json', 'x-agent-token': token, ...extra }),
  });
  return { server, port, token, h, post, calls, agent };
}

function parseEvents(body) {
  return body.split('\n\n').filter((b) => b.startsWith('event:')).map((b) => {
    const [ev, data] = b.split('\n');
    return { event: ev.slice(7), data: JSON.parse(data.slice(6)) };
  });
}

test('認証・Host・Origin のチェック', async (t) => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const s = await startServer(repo, []);
  t.after(() => { s.server.close(); rmrf(repo); });
  const { port, token, h } = s;

  let r = await rawRequest(port, { path: '/', headers: h() });
  assert.equal(r.status, 401, 'トークンなしのページ');
  r = await rawRequest(port, { path: '/?token=wrong', headers: h() });
  assert.equal(r.status, 401);
  r = await rawRequest(port, { path: `/?token=${token}`, headers: h() });
  assert.equal(r.status, 200);
  const csp = r.headers['content-security-policy'];
  const nonce = /script-src 'nonce-([^']+)'/.exec(csp)[1];
  assert.ok(r.body.includes(`<script nonce="${nonce}">`));
  assert.ok(!r.body.includes('__NONCE__'));
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(r.headers['x-frame-options'], 'DENY');

  r = await rawRequest(port, { path: `/?token=${token}`, headers: { host: `evil.example:${port}` } });
  assert.equal(r.status, 403, 'DNSリバインディング');
  r = await rawRequest(port, { path: `/?token=${token}`, headers: { host: `localhost:${port}` } });
  assert.equal(r.status, 200, 'localhost は許可');

  r = await rawRequest(port, { path: '/api/config', headers: h() });
  assert.equal(r.status, 401, 'APIはトークン必須');
  r = await rawRequest(port, { path: '/api/config', headers: h({ 'x-agent-token': 'nope' }) });
  assert.equal(r.status, 401);
  r = await rawRequest(port, { path: `/api/config?token=${token}`, headers: h() });
  assert.equal(r.status, 401, 'APIのトークンはヘッダーのみ');
  r = await rawRequest(port, { path: '/api/config', headers: h({ 'x-agent-token': token }) });
  assert.equal(r.status, 200);
  const cfg = JSON.parse(r.body);
  assert.equal(cfg.providers[0].available, true);
  assert.equal(cfg.providers[1].available, false);
  assert.ok(!r.body.includes(repo), '絶対パスは返さない');

  r = await rawRequest(port, { path: '/api/config', headers: h({ 'x-agent-token': token, origin: 'http://evil.example' }) });
  assert.equal(r.status, 403, '他オリジン');
  r = await rawRequest(port, { method: 'POST', path: '/api/stop', body: { conversationId: 'abc' }, headers: h({ 'x-agent-token': token, 'content-type': 'application/json' }) });
  assert.equal(r.status, 403, 'POST は Origin 必須');
  r = await s.post('/api/stop', { conversationId: 'abc' }, { 'content-type': 'text/plain' });
  assert.equal(r.status, 415, 'フォーム送信型のCSRFを防ぐ');
  r = await s.post('/api/stop', { conversationId: 'abc' }, { 'sec-fetch-site': 'cross-site' });
  assert.equal(r.status, 403);
  r = await s.post('/api/stop', { conversationId: 'abc' });
  assert.equal(r.status, 200);
  r = await s.post('/api/stop', { conversationId: '../../x' });
  assert.equal(r.status, 400, '会話IDの検証');
  r = await rawRequest(port, { path: '/public/index.html', headers: h() });
  assert.equal(r.status, 404);
});

test('チャット: テキスト → ツール実行 → 回答（SSE）', async (t) => {
  const repo = tmpRepo({ 'hello.txt': 'Hello from file\n' });
  const script = [
    [
      { type: 'text_delta', text: '読みます' },
      { type: 'tool_call', id: 'toolu_1', name: 'read_file', input: { path: 'hello.txt' } },
      { type: 'usage', input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
      { type: 'stop', reason: 'tool_use' },
    ],
    [
      { type: 'text_delta', text: '内容は Hello です' },
      { type: 'usage', input: 20, output: 6, cacheRead: 8, cacheWrite: 0 },
      { type: 'stop', reason: 'end' },
    ],
  ];
  const s = await startServer(repo, script);
  t.after(() => { s.server.close(); rmrf(repo); });
  const r = await s.post('/api/chat', { conversationId: 'conv1', provider: 'anthropic', message: '読んで' });
  assert.equal(r.status, 200);
  assert.match(r.headers['content-type'], /text\/event-stream/);
  const evs = parseEvents(r.body);
  const names = evs.map((e) => e.event);
  assert.ok(names.includes('tool_start'));
  const end = evs.find((e) => e.event === 'tool_end');
  assert.match(end.data.content, /Hello from file/);
  assert.equal(names[names.length - 1], 'done');
  const commits = evs.filter((e) => e.event === 'commit').map((e) => e.data.message.role);
  assert.deepEqual(commits, ['user', 'assistant', 'tool_result', 'assistant']);
  // 2回目の呼び出しにはツール結果が含まれる
  const second = s.calls[1].messages;
  assert.equal(second[2].role, 'tool_result');
  assert.match(s.calls[0].system, /リポジトリの概要/);
  const done = evs[evs.length - 1].data;
  assert.equal(done.usage.session.anthropic.input, 30);
  assert.equal(done.usage.session.anthropic.requests, 2);
});

test('チャット: 編集は承認するまで書き込まれない / 拒否も伝わる', async (t) => {
  const repo = tmpRepo({ 'a.txt': 'one\ntwo\n' });
  const script = [
    [
      { type: 'tool_call', id: 'toolu_e', name: 'edit_file', input: { path: 'a.txt', old_string: 'two', new_string: 'TWO' } },
      { type: 'tool_call', id: 'toolu_c', name: 'run_command', input: { command: 'echo should-not-run' } },
      { type: 'stop', reason: 'tool_use' },
    ],
    [{ type: 'text_delta', text: 'ok' }, { type: 'stop', reason: 'end' }],
  ];
  const s = await startServer(repo, script);
  t.after(() => { s.server.close(); rmrf(repo); });

  // SSE を受けながら承認する
  const http = require('node:http');
  const events = [];
  const done = new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: s.port, method: 'POST', path: '/api/chat',
      headers: { host: `127.0.0.1:${s.port}`, origin: `http://127.0.0.1:${s.port}`, 'content-type': 'application/json', 'x-agent-token': s.token },
    }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', async (c) => {
        buf += c;
        let i;
        while ((i = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (!block.startsWith('event:')) continue;
          const [ev, data] = block.split('\n');
          const e = { event: ev.slice(7), data: JSON.parse(data.slice(6)) };
          events.push(e);
          if (e.event === 'approval_request') {
            if (e.data.kind === 'edit') {
              assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'one\ntwo\n', '承認前は未変更');
              assert.equal(e.data.diff.added, 1);
              const r = await s.post('/api/approve', { approvalId: e.data.approvalId, decision: 'approve' });
              assert.equal(r.status, 200);
            } else {
              assert.equal(e.data.command, 'echo should-not-run');
              await s.post('/api/approve', { approvalId: e.data.approvalId, decision: 'reject', reason: '不要です' });
            }
          }
        }
      });
      res.on('end', resolve);
    });
    req.on('error', reject);
    req.end(JSON.stringify({ conversationId: 'conv2', provider: 'anthropic', message: '直して' }));
  });
  await done;
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'one\nTWO\n');
  const results = s.calls[1].messages.find((m) => m.role === 'tool_result').results;
  assert.equal(results[0].isError, false);
  assert.equal(results[1].isError, true);
  assert.match(results[1].content, /拒否/);
  assert.match(results[1].content, /不要です/);
  // 承認済みIDの再利用はできない
  const used = events.find((e) => e.event === 'approval_request').data.approvalId;
  assert.equal((await s.post('/api/approve', { approvalId: used, decision: 'approve' })).status, 404);
});

test('チャット: 自動承認がONなら編集は確認なし、コマンドは確認あり', async (t) => {
  const repo = tmpRepo({});
  const script = [
    [{ type: 'tool_call', id: 'toolu_w', name: 'write_file', input: { path: 'new.txt', content: 'hi\n' } }, { type: 'stop', reason: 'tool_use' }],
    [{ type: 'text_delta', text: 'done' }, { type: 'stop', reason: 'end' }],
  ];
  const s = await startServer(repo, script);
  t.after(() => { s.server.close(); rmrf(repo); });
  const r = await s.post('/api/chat', { conversationId: 'conv3', provider: 'anthropic', message: '作って', autoApproveEdits: true });
  const evs = parseEvents(r.body);
  assert.ok(!evs.some((e) => e.event === 'approval_request'));
  assert.equal(evs.find((e) => e.event === 'approval_resolved').data.decision, 'auto');
  assert.equal(fs.readFileSync(path.join(repo, 'new.txt'), 'utf8'), 'hi\n');
});

test('チャット: 利用できないプロバイダ・空メッセージは拒否', async (t) => {
  const repo = tmpRepo({});
  const s = await startServer(repo, []);
  t.after(() => { s.server.close(); rmrf(repo); });
  assert.equal((await s.post('/api/chat', { conversationId: 'c', provider: 'gemini', message: 'x' })).status, 400);
  assert.equal((await s.post('/api/chat', { conversationId: 'c', provider: 'nope', message: 'x' })).status, 400);
  const r = await s.post('/api/chat', { conversationId: 'c', provider: 'anthropic', message: '   ' });
  assert.match(r.body, /メッセージが空/);
});

test('古いツール結果の省略（コンテキスト圧縮）', () => {
  const big = 'x'.repeat(40000);
  const session = { system: 'sys', elideBefore: 0, history: [] };
  for (let i = 0; i < 10; i++) {
    session.history.push({ role: 'user', content: [{ type: 'text', text: `q${i}` }] });
    session.history.push({ role: 'assistant', content: [{ type: 'tool_call', id: `t${i}`, name: 'read_file', input: { path: 'a' } }] });
    session.history.push({ role: 'tool_result', results: [{ toolCallId: `t${i}`, name: 'read_file', content: big, isError: false }] });
  }
  const { messages } = buildView(session, 50000);
  assert.ok(session.elideBefore > 0);
  const elided = messages.filter((m) => m.role === 'tool_result' && m.results[0].content.startsWith('［省略'));
  assert.ok(elided.length > 0);
  // 直近のツール結果は残る
  assert.equal(messages[messages.length - 1].results[0].content, big);
  // 元の履歴は変更しない
  assert.equal(session.history[2].results[0].content, big);
  // 同じ入力なら同じ境界（キャッシュが効く）
  const before = session.elideBefore;
  buildView(session, 50000);
  assert.equal(session.elideBefore, before);
});

test('ブラウザから復元した履歴の修復', () => {
  const fixed = repairHistory([
    { role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image', data: 'x' }] },
    { role: 'assistant', provider: 'anthropic', content: [{ type: 'tool_call', id: 't1', name: 'read_file', input: { path: 'a' } }] },
    // tool_result が欠けている
    { role: 'user', content: [{ type: 'text', text: 'next' }] },
    { role: 'tool_result', results: [{ toolCallId: 'orphan', content: 'x' }] },
    { role: 'system', content: 'evil' },
    { role: 'assistant', content: [{ type: 'tool_call', id: 'bad id!', name: 'x' }] },
  ]);
  assert.deepEqual(fixed.map((m) => m.role), ['user', 'assistant', 'tool_result', 'user']);
  assert.equal(fixed[0].content.length, 1);
  assert.equal(fixed[2].results[0].toolCallId, 't1');
  assert.equal(fixed[2].results[0].isError, true);
});
