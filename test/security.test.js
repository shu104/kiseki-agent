'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {
  resolveSafe, PathError, tokenEquals, checkHost, checkOrigin, checkRequest, generateToken, redact, registerSecret,
} = require('../lib/security');
const { tmpRepo, rmrf } = require('./helpers');

test('パス制限', async (t) => {
  const root = tmpRepo({ 'src/a.js': 'x', '.git/config': '[core]' });
  const outside = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kiseki-out-')));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  t.after(() => { rmrf(root); rmrf(outside); });

  await t.test('リポジトリ内の相対パスは許可', () => {
    const r = resolveSafe(root, 'src/a.js');
    assert.equal(r.abs, path.join(root, 'src', 'a.js'));
    assert.equal(r.rel, 'src/a.js');
    assert.equal(r.exists, true);
  });
  await t.test('ルート自体（. と空文字）', () => {
    assert.equal(resolveSafe(root, '.').rel, '.');
    assert.equal(resolveSafe(root, '').rel, '.');
  });
  await t.test('.. で外に出るパスは拒否', () => {
    assert.throws(() => resolveSafe(root, '../x'), PathError);
    assert.throws(() => resolveSafe(root, 'src/../../x'), PathError);
  });
  await t.test('中で .. を使ってもリポジトリ内なら許可', () => {
    assert.equal(resolveSafe(root, 'src/../src/a.js').rel, 'src/a.js');
  });
  await t.test('リポジトリ外の絶対パスは拒否', () => {
    assert.throws(() => resolveSafe(root, path.join(outside, 'secret.txt')), PathError);
    assert.throws(() => resolveSafe(root, os.tmpdir()), PathError);
  });
  await t.test('リポジトリ内の絶対パスは許可', () => {
    assert.equal(resolveSafe(root, path.join(root, 'src', 'a.js')).rel, 'src/a.js');
  });
  await t.test('存在しないファイル（新規作成）も検査できる', () => {
    const r = resolveSafe(root, 'new/dir/file.txt', { write: true });
    assert.equal(r.exists, false);
    assert.equal(r.rel, 'new/dir/file.txt');
  });
  await t.test('NUL文字とUNCパスは拒否', () => {
    assert.throws(() => resolveSafe(root, 'a\0b'), PathError);
    assert.throws(() => resolveSafe(root, '\\\\server\\share\\x'), PathError);
    assert.throws(() => resolveSafe(root, '//server/share/x'), PathError);
  });
  await t.test('.git への書き込みは拒否、読み込みは許可', () => {
    assert.throws(() => resolveSafe(root, '.git/config', { write: true }), PathError);
    assert.equal(resolveSafe(root, '.git/config').rel, '.git/config');
  });
  await t.test('ルート自体への書き込みは拒否', () => {
    assert.throws(() => resolveSafe(root, '.', { write: true }), PathError);
  });
  await t.test('Windows: 代替データストリームと予約デバイス名は拒否', () => {
    assert.throws(() => resolveSafe(root, 'src/a.js:stream', { platform: 'win32' }), PathError);
    assert.throws(() => resolveSafe(root, 'CON', { platform: 'win32' }), PathError);
    assert.throws(() => resolveSafe(root, 'src/nul.txt', { platform: 'win32' }), PathError);
    assert.throws(() => resolveSafe(root, 'C:foo', { platform: 'win32' }), PathError);
  });

  // シンボリックリンク（Windows では権限が必要なため作れなければスキップ）
  let canLink = true;
  try {
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'link-file'));
    fs.symlinkSync(outside, path.join(root, 'link-dir'), 'junction');
    fs.symlinkSync(path.join(root, 'src'), path.join(root, 'link-inside'), 'junction');
    fs.symlinkSync(path.join(outside, 'nope.txt'), path.join(root, 'dangling'));
  } catch { canLink = false; }

  await t.test('外を指すシンボリックリンク（ファイル）は拒否', { skip: !canLink }, () => {
    assert.throws(() => resolveSafe(root, 'link-file'), PathError);
  });
  await t.test('外を指すリンク経由の既存ファイルは拒否', { skip: !canLink }, () => {
    assert.throws(() => resolveSafe(root, 'link-dir/secret.txt'), PathError);
  });
  await t.test('外を指すリンク経由の新規ファイルも拒否', { skip: !canLink }, () => {
    assert.throws(() => resolveSafe(root, 'link-dir/new/evil.txt', { write: true }), PathError);
  });
  await t.test('内側を指すリンクは許可（実体パスで返す）', { skip: !canLink }, () => {
    assert.equal(resolveSafe(root, 'link-inside/a.js').rel, 'src/a.js');
  });
  await t.test('リンク先が存在しないリンクは拒否', { skip: !canLink }, () => {
    assert.throws(() => resolveSafe(root, 'dangling', { write: true }), PathError);
  });
});

test('トークン照合', () => {
  const tok = generateToken();
  assert.ok(tok.length >= 40);
  assert.equal(tokenEquals(tok, tok), true);
  assert.equal(tokenEquals(tok, tok + 'x'), false);
  assert.equal(tokenEquals(tok, tok.slice(0, -1)), false);
  assert.equal(tokenEquals(tok, ''), false);
  assert.equal(tokenEquals(tok, undefined), false);
  assert.equal(tokenEquals('', ''), false);
  assert.notEqual(generateToken(), tok);
});

test('Hostチェック', () => {
  assert.equal(checkHost('127.0.0.1:3000', 3000), true);
  assert.equal(checkHost('localhost:3000', 3000), true);
  assert.equal(checkHost('LOCALHOST:3000', 3000), true);
  assert.equal(checkHost('127.0.0.1:3001', 3000), false);
  assert.equal(checkHost('evil.example.com:3000', 3000), false);
  assert.equal(checkHost('127.0.0.1.evil.com:3000', 3000), false);
  assert.equal(checkHost('localhost.evil.com:3000', 3000), false);
  assert.equal(checkHost('0.0.0.0:3000', 3000), false);
  assert.equal(checkHost('[::1]:3000', 3000), false);
  assert.equal(checkHost('127.0.0.1', 3000), false);
  assert.equal(checkHost('127.0.0.1', 80), true);
  assert.equal(checkHost(undefined, 3000), false);
  assert.equal(checkHost('', 3000), false);
});

test('Originチェック', () => {
  assert.equal(checkOrigin('http://127.0.0.1:3000', 3000), true);
  assert.equal(checkOrigin('http://localhost:3000', 3000), true);
  assert.equal(checkOrigin('http://localhost:3001', 3000), false);
  assert.equal(checkOrigin('https://127.0.0.1:3000', 3000), false);
  assert.equal(checkOrigin('http://evil.com', 3000), false);
  assert.equal(checkOrigin('null', 3000), false);
});

test('checkRequest の総合判定', () => {
  const token = 'tok-1234567890';
  const mk = (method, headers) => ({ method, headers });
  const base = { port: 3000, token };
  const goodPost = { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', 'x-agent-token': token, 'content-type': 'application/json' };
  assert.equal(checkRequest(mk('POST', goodPost), { ...base, pathname: '/api/chat' }).ok, true);
  assert.equal(checkRequest(mk('POST', { ...goodPost, origin: undefined }), { ...base, pathname: '/api/chat' }).status, 403);
  assert.equal(checkRequest(mk('POST', { ...goodPost, 'content-type': 'text/plain' }), { ...base, pathname: '/api/chat' }).status, 415);
  assert.equal(checkRequest(mk('POST', { ...goodPost, 'x-agent-token': 'bad' }), { ...base, pathname: '/api/chat' }).status, 401);
  assert.equal(checkRequest(mk('POST', { ...goodPost, 'sec-fetch-site': 'cross-site' }), { ...base, pathname: '/api/chat' }).status, 403);
  assert.equal(checkRequest(mk('GET', { host: 'evil.com:3000', 'x-agent-token': token }), { ...base, pathname: '/api/config' }).status, 403);
  // ページはクエリのトークン
  const q = new URLSearchParams({ token });
  assert.equal(checkRequest(mk('GET', { host: 'localhost:3000' }), { ...base, pathname: '/', query: q }).ok, true);
  assert.equal(checkRequest(mk('GET', { host: 'localhost:3000' }), { ...base, pathname: '/', query: new URLSearchParams() }).status, 401);
  // 画面の GET はOriginなしでも良いが、他オリジンからは拒否
  assert.equal(checkRequest(mk('GET', { host: 'localhost:3000', origin: 'http://evil.com' }), { ...base, pathname: '/', query: q }).status, 403);
});

test('秘密情報の伏せ字', () => {
  registerSecret('sk-test-SECRET-VALUE-123');
  assert.equal(redact('error with sk-test-SECRET-VALUE-123 inside'), 'error with *** inside');
  assert.equal(redact('http://user:pass@proxy:8080'), 'http://***:***@proxy:8080');
  assert.equal(redact('https://x/y?key=abc&b=1'), 'https://x/y?key=***&b=1');
});
