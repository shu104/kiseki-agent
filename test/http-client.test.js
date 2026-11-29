'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { shouldBypassProxy, getProxyForUrl, parseSSE, request } = require('../lib/http-client');
const { sseStream, collect } = require('./helpers');

test('NO_PROXY の判定', () => {
  assert.equal(shouldBypassProxy('api.anthropic.com', 443, ''), false);
  assert.equal(shouldBypassProxy('api.anthropic.com', 443, '*'), true);
  assert.equal(shouldBypassProxy('api.anthropic.com', 443, 'anthropic.com'), true);
  assert.equal(shouldBypassProxy('api.anthropic.com', 443, '.anthropic.com'), true);
  assert.equal(shouldBypassProxy('api.anthropic.com', 443, '*.anthropic.com'), true);
  assert.equal(shouldBypassProxy('anthropic.com', 443, '.anthropic.com'), true);
  assert.equal(shouldBypassProxy('notanthropic.com', 443, 'anthropic.com'), false);
  assert.equal(shouldBypassProxy('api.anthropic.com', 443, 'localhost, 127.0.0.1 ,api.anthropic.com'), true);
  assert.equal(shouldBypassProxy('api.anthropic.com', 443, 'api.anthropic.com:8443'), false);
  assert.equal(shouldBypassProxy('api.anthropic.com', 443, 'api.anthropic.com:443'), true);
  assert.equal(shouldBypassProxy('API.Anthropic.COM', 443, 'api.anthropic.com'), true);
});

test('プロキシの選択', () => {
  const url = 'https://api.anthropic.com/v1/messages';
  assert.equal(getProxyForUrl(url, {}), null);
  assert.equal(getProxyForUrl(url, { HTTPS_PROXY: 'http://proxy.local:8080' }).host, 'proxy.local:8080');
  assert.equal(getProxyForUrl(url, { https_proxy: 'proxy.local:3128' }).host, 'proxy.local:3128');
  assert.equal(getProxyForUrl(url, { HTTP_PROXY: 'http://p2:80' }).hostname, 'p2'); // HTTPS_PROXY がなければ HTTP_PROXY
  assert.equal(getProxyForUrl(url, { HTTPS_PROXY: 'http://p:1', NO_PROXY: '.anthropic.com' }), null);
  const withAuth = getProxyForUrl(url, { HTTPS_PROXY: 'http://user:p%40ss@proxy:8080' });
  assert.equal(decodeURIComponent(withAuth.password), 'p@ss');
  assert.throws(() => getProxyForUrl(url, { HTTPS_PROXY: 'socks5://x:1' }), /未対応/);
});

test('SSE パーサ（CRLF・チャンク分割・複数行data・コメント）', async () => {
  const text = ': comment\r\nevent: a\r\ndata: {"x":1}\r\n\r\nevent: b\ndata: line1\ndata: line2\n\ndata: 日本語のテキスト\n\n';
  for (const size of [1, 3, 7, 100]) {
    const evs = await collect(parseSSE(sseStream(text, size)));
    assert.deepEqual(evs, [
      { event: 'a', data: '{"x":1}' },
      { event: 'b', data: 'line1\nline2' },
      { event: 'message', data: '日本語のテキスト' },
    ], `chunk size ${size}`);
  }
});

test('プロキシが CONNECT を拒否したらエラー（認証ヘッダーを送る）', async (t) => {
  let seen = null;
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => {
    seen = { url: req.url, auth: req.headers['proxy-authorization'] };
    socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => proxy.close());
  const env = { HTTPS_PROXY: `http://u:pw@127.0.0.1:${proxy.address().port}` };
  await assert.rejects(request('https://api.example.com/v1', { env, body: {} }), /407/);
  assert.equal(seen.url, 'api.example.com:443');
  assert.equal(seen.auth, 'Basic ' + Buffer.from('u:pw').toString('base64'));
});

test('プロキシ経由で CONNECT トンネルが張られる', async (t) => {
  // CONNECT を受けたら上流（ここではダミーの TCP エコーではなく即切断）へ繋いだふりをして 200 を返す
  let tunneled = false;
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => {
    tunneled = req.url === 'api.example.com:443';
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    socket.end(); // TLS ハンドシェイク前に切断 → TLS エラーになる
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => proxy.close());
  const env = { HTTPS_PROXY: `http://127.0.0.1:${proxy.address().port}` };
  await assert.rejects(request('https://api.example.com/v1', { env, body: {} }), /TLS|socket|接続/);
  assert.equal(tunneled, true);
});
