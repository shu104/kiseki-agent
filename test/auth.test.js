'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createApp } = require('../server');
const { Agent } = require('../lib/agent');
const { createProviders } = require('../lib/providers');
const { CredentialStore } = require('../lib/credentials');
const { AuthManager } = require('../lib/auth-manager');
const { AnthropicCli } = require('../lib/anthropic-cli');
const { GoogleOAuthFlow, GoogleUserAuth, parseClientJson, emailFromIdToken } = require('../lib/google-oauth');
const anthropic = require('../lib/providers/anthropic');
const { tmpRepo, rmrf, rawRequest } = require('./helpers');

const idToken = (claims) => `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.y`;

function baseConfig(repo, dir) {
  return {
    repoRoot: repo, port: 0, configDir: dir,
    anthropic: { apiKey: '', auth: '', profile: '', model: 'claude-sonnet-5-5', baseUrl: 'https://api.anthropic.com', version: '2026-10-21', maxTokens: 1024, effort: '', fallbacks: true },
    gemini: { apiKey: '', auth: 'none', serviceAccountFile: '', oauthScopes: [], quotaProject: '', oauthClientId: '', oauthClientSecret: '', userScopes: [], model: '', baseUrl: 'https://generativelanguage.googleapis.com', maxTokens: 1024 },
    agent: { contextTokens: 200000, maxSteps: 5, commandTimeoutSec: 30, shell: 'sh' },
  };
}

function fakeCli({ installed = true, token = 'ant-access-token-123' } = {}) {
  return {
    installed, calls: [],
    async getAccessToken(p) { this.calls.push(['token', p]); return token; },
    invalidate() {}, jobInfo() { return null; }, cancelLogin() {},
    async logout(p) { this.calls.push(['logout', p]); },
    startLogin(p, done) { this.calls.push(['login', p]); setImmediate(() => done({ state: 'done' })); return { state: 'running' }; },
  };
}

test('CredentialStore: 保存と読み込み（本人のみ読み書き可）', (t) => {
  const dir = tmpRepo();
  t.after(() => rmrf(dir));
  const store = new CredentialStore({ dir: path.join(dir, 'cfg') });
  store.update('anthropic', (s) => { s.apiKey = 'sk-ant-secret-0001'; });
  const again = new CredentialStore({ dir: path.join(dir, 'cfg') });
  assert.equal(again.get('anthropic').apiKey, 'sk-ant-secret-0001');
  if (process.platform !== 'win32') assert.equal(fs.statSync(store.path).mode & 0o777, 0o600);
  fs.writeFileSync(store.path, '{broken');
  assert.match(new CredentialStore({ dir: path.join(dir, 'cfg') }).loadError, /壊れています/);
});

test('Google OAuth: PKCE と state の検証、コードの交換', async () => {
  let sent = null;
  const flow = new GoogleOAuthFlow({
    fetchToken: async (url, form) => {
      sent = new URLSearchParams(form);
      return { status: 200, json: { access_token: 'ya29.access', refresh_token: '1//refresh-token', expires_in: 3599, id_token: idToken({ email: 'me@example.com' }), scope: 'openid email' } };
    },
  });
  const { url, state } = flow.start({ clientId: 'cid.apps.googleusercontent.com', clientSecret: 'GOCSPX-secret', redirectUri: 'http://127.0.0.1:3000/oauth/google/callback' });
  const u = new URL(url);
  assert.equal(u.origin + u.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('access_type'), 'offline');
  assert.equal(u.searchParams.get('redirect_uri'), 'http://127.0.0.1:3000/oauth/google/callback');

  await assert.rejects(flow.finish(new URLSearchParams({ state: 'wrong', code: 'c' })), /期限切れ/);
  const r = await flow.finish(new URLSearchParams({ state, code: 'auth-code' }));
  assert.equal(r.refreshToken, '1//refresh-token');
  assert.equal(r.email, 'me@example.com');
  assert.equal(sent.get('grant_type'), 'authorization_code');
  assert.equal(sent.get('client_secret'), 'GOCSPX-secret');
  const challenge = crypto.createHash('sha256').update(sent.get('code_verifier')).digest('base64url');
  assert.equal(challenge, u.searchParams.get('code_challenge'));
  // state は1回限り
  await assert.rejects(flow.finish(new URLSearchParams({ state, code: 'auth-code' })), /期限切れ/);

  const { state: s2 } = flow.start({ clientId: 'cid', redirectUri: 'http://127.0.0.1:1/cb' });
  await assert.rejects(flow.finish(new URLSearchParams({ state: s2, error: 'access_denied' })), /キャンセル/);
});

test('Google OAuth: リフレッシュトークンでの更新と、クライアント JSON の読み込み', async () => {
  let n = 0;
  const auth = new GoogleUserAuth({
    clientId: 'cid', refreshToken: 'rt',
    fetchToken: async (url, form) => {
      n++;
      assert.equal(new URLSearchParams(form).get('grant_type'), 'refresh_token');
      return { status: 200, json: { access_token: `tok${n}`, expires_in: 3600 } };
    },
  });
  assert.equal(await auth.getAccessToken(), 'tok1');
  assert.equal(await auth.getAccessToken(), 'tok1');
  auth.invalidate();
  assert.equal(await auth.getAccessToken(), 'tok2');
  const bad = new GoogleUserAuth({ clientId: 'c', refreshToken: 'r', fetchToken: async () => ({ status: 400, json: { error: 'invalid_grant' } }) });
  await assert.rejects(bad.getAccessToken(), /ログインし直して/);

  assert.deepEqual(parseClientJson(JSON.stringify({ installed: { client_id: 'a.apps.googleusercontent.com', client_secret: 's' } })), { clientId: 'a.apps.googleusercontent.com', clientSecret: 's' });
  assert.throws(() => parseClientJson('{}'), /client_id/);
  assert.equal(emailFromIdToken(idToken({ email: 'x@y.z' })), 'x@y.z');
  assert.equal(emailFromIdToken('garbage'), '');
});

test('Anthropic: CLI ログインのトークンは Bearer と oauth beta で送る', async () => {
  const cli = fakeCli();
  const auth = anthropic.createAnthropicAuth({ auth: 'oauth', cli, profile: 'work' });
  assert.equal(auth.kind, 'oauth');
  const req = anthropic.buildRequest({
    config: { model: 'claude-sonnet-5-5', maxTokens: 10, version: 'v', baseUrl: 'https://api.anthropic.com', fallbacks: true },
    system: 's', messages: [], tools: [], authHeaders: await auth.headers(), extraBetas: auth.betas,
  });
  assert.equal(req.headers.authorization, 'Bearer ant-access-token-123');
  assert.equal(req.headers['x-api-key'], undefined);
  assert.match(req.headers['anthropic-beta'], /oauth-2025-04-20/);
  assert.deepEqual(cli.calls[0], ['token', 'work']);
  assert.match(anthropic.createAnthropicAuth({ auth: 'oauth', cli: fakeCli({ installed: false }) }).error, /ant/);
});

test('AnthropicCli: トークン取得とログインの起動', async () => {
  const runs = [];
  const cli = new AnthropicCli({
    findBinary: () => '/usr/bin/ant',
    runner: async (bin, args) => { runs.push(args); return { code: 0, out: 'sk-ant-oat-token-xyz\n', err: '' }; },
    spawner: () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {};
      setImmediate(() => {
        child.stdout.write('Opening https://example.invalid/authorize?x=1 in your browser\n');
        setImmediate(() => child.emit('close', 0));
      });
      return child;
    },
  });
  assert.equal(await cli.getAccessToken('p1'), 'sk-ant-oat-token-xyz');
  assert.deepEqual(runs[0], ['auth', 'print-credentials', '--access-token', '--profile', 'p1']);
  await cli.getAccessToken('p1');
  assert.equal(runs.length, 1, 'キャッシュされる');
  assert.throws(() => cli.profileArgs('bad name; rm -rf'), /プロファイル名/);

  const done = await new Promise((resolve) => cli.startLogin('', resolve));
  assert.equal(done.state, 'done');
  assert.equal(cli.jobInfo().url, 'https://example.invalid/authorize?x=1');

  const failing = new AnthropicCli({ findBinary: () => '/usr/bin/ant', runner: async () => ({ code: 1, out: '', err: 'not logged in' }) });
  await assert.rejects(failing.getAccessToken(''), /ログインし直して/);
});

async function startAuthServer(t, { fetchToken, cli = fakeCli() } = {}) {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const dir = tmpRepo();
  t.after(() => { rmrf(repo); rmrf(dir); });
  const config = baseConfig(repo, path.join(dir, 'cfg'));
  const auth = new AuthManager({ config, cli, fetchToken });
  const providers = createProviders(config, { auth });
  const agent = new Agent({ config, providers });
  const token = 'test-token-0123456789abcdef';
  const server = createApp({ config, token, providers, agent, auth });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  config.port = server.address().port;
  const port = config.port;
  const headers = (extra = {}) => ({ host: `127.0.0.1:${port}`, 'x-agent-token': token, ...extra });
  const get = async (p) => { const r = await rawRequest(port, { path: p, headers: headers() }); return { ...r, json: JSON.parse(r.body) }; };
  const post = async (p, body) => {
    const r = await rawRequest(port, { method: 'POST', path: p, body, headers: headers({ origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' }) });
    return { ...r, json: JSON.parse(r.body) };
  };
  return { port, get, post, auth, providers, config };
}

test('サーバ: 画面から API キーを保存すると使えるようになり、キーは返さない', async (t) => {
  const s = await startAuthServer(t);
  let st = await s.get('/api/auth/status');
  assert.equal(st.status, 200);
  assert.equal(st.json.anthropic.available, false);

  const bad = await s.post('/api/auth/save', { provider: 'anthropic', apiKey: 'has space' });
  assert.equal(bad.status, 400);

  const r = await s.post('/api/auth/save', { provider: 'anthropic', apiKey: 'sk-ant-api03-supersecretvalue1234' });
  assert.equal(r.status, 200);
  assert.equal(r.json.anthropic.available, true);
  assert.equal(r.json.anthropic.apiKey.hint, '…1234');
  assert.ok(!r.body.includes('supersecretvalue'), 'キーそのものは返さない');
  assert.equal(s.providers.get('anthropic').available, true);
  const cfg = await s.get('/api/config');
  assert.equal(cfg.json.authSettings, true);
  assert.equal(cfg.json.providers[0].available, true);

  // モデルの変更とキーの削除
  await s.post('/api/auth/save', { provider: 'anthropic', model: 'claude-opus-5-5' });
  assert.equal(s.providers.get('anthropic').model, 'claude-opus-5-5');
  st = await s.post('/api/auth/save', { provider: 'anthropic', apiKey: '' });
  assert.equal(st.json.anthropic.available, false);

  // トークンなしは拒否
  const noTok = await rawRequest(s.port, { path: '/api/auth/status', headers: { host: `127.0.0.1:${s.port}` } });
  assert.equal(noTok.status, 401);
});

test('サーバ: Claude Console へのログイン（Anthropic CLI）', async (t) => {
  const cli = fakeCli();
  const s = await startAuthServer(t, { cli });
  await s.post('/api/auth/anthropic/login', { profile: 'work' });
  await new Promise((r) => setTimeout(r, 20));
  let st = await s.get('/api/auth/status');
  assert.equal(st.json.anthropic.cli.loggedIn, true);
  assert.equal(st.json.anthropic.mode, 'oauth');
  assert.equal(st.json.anthropic.available, true);
  assert.match(st.json.anthropic.authLabel, /work/);
  assert.equal((await s.post('/api/auth/anthropic/login', { profile: '../x' })).status, 400);
  st = await s.post('/api/auth/anthropic/logout', {});
  assert.equal(st.json.anthropic.available, false);
  assert.deepEqual(cli.calls.at(-1), ['logout', 'work']);
});

test('サーバ: Google アカウントでのログイン（コールバックは state で検証）', async (t) => {
  const calls = [];
  const fetchToken = async (url, form) => {
    calls.push({ url, form: new URLSearchParams(form) });
    if (url.endsWith('/revoke')) return { status: 200, json: {} };
    return { status: 200, json: { access_token: 'ya29.tok', refresh_token: '1//rt-secret', expires_in: 3600, id_token: idToken({ email: 'dev@example.com' }) } };
  };
  const s = await startAuthServer(t, { fetchToken });
  assert.equal((await s.post('/api/auth/google/start', {})).status, 400, 'クライアント未設定');
  assert.equal((await s.post('/api/auth/save', { provider: 'gemini', clientId: 'bad id!' })).status, 400);
  await s.post('/api/auth/save', { provider: 'gemini', clientJson: JSON.stringify({ installed: { client_id: '123-abc.apps.googleusercontent.com', client_secret: 'GOCSPX-abcdefgh' } }) });
  let st = await s.get('/api/auth/status');
  assert.equal(st.json.gemini.oauth.clientId, '123-abc.apps.googleusercontent.com');
  assert.equal(st.json.gemini.oauth.clientSecretSet, true);
  assert.ok(!st.body.includes('GOCSPX-abcdefgh'));

  const start = await s.post('/api/auth/google/start', {});
  const authUrl = new URL(start.json.url);
  const state = authUrl.searchParams.get('state');
  assert.equal(authUrl.searchParams.get('redirect_uri'), `http://127.0.0.1:${s.port}/oauth/google/callback`);

  // 別サイトからの遷移（Sec-Fetch-Site: cross-site）でも、state が正しければ受け付ける
  const host = { host: `127.0.0.1:${s.port}`, 'sec-fetch-site': 'cross-site' };
  const badState = await rawRequest(s.port, { path: '/oauth/google/callback?state=nope&code=c', headers: host });
  assert.equal(badState.status, 400);
  const badHost = await rawRequest(s.port, { path: `/oauth/google/callback?state=${state}&code=c`, headers: { host: 'evil.example' } });
  assert.equal(badHost.status, 403);
  const ok = await rawRequest(s.port, { path: `/oauth/google/callback?state=${encodeURIComponent(state)}&code=the-code`, headers: host });
  assert.equal(ok.status, 200);
  assert.match(ok.body, /dev@example\.com/);
  assert.match(ok.headers['content-security-policy'], /default-src 'none'/);

  st = await s.get('/api/auth/status');
  assert.equal(st.json.gemini.oauth.loggedIn, true);
  assert.equal(st.json.gemini.oauth.email, 'dev@example.com');
  assert.equal(st.json.gemini.mode, 'oauth');
  assert.equal(st.json.gemini.available, false, 'モデル未設定');
  assert.ok(!st.body.includes('1//rt-secret'));

  await s.post('/api/auth/save', { provider: 'gemini', model: 'gemini-2.5-pro', projectId: 'my-project-1' });
  const p = s.providers.get('gemini');
  assert.equal(p.available, true);
  assert.match(p.authLabel, /dev@example\.com/);
  const h = await p.auth.headers();
  assert.equal(h.authorization, 'Bearer ya29.tok');
  assert.equal(h['x-goog-user-project'], 'my-project-1');

  st = await s.post('/api/auth/google/logout', {});
  assert.equal(st.json.gemini.oauth.loggedIn, false);
  assert.ok(calls.some((c) => c.url.endsWith('/revoke') && c.form.get('token') === '1//rt-secret'));
});
