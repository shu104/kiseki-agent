'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { validateServiceAccount, loadServiceAccount, createSignedJwt, ServiceAccountAuth } = require('../lib/google-auth');
const { createAuth, buildRequest } = require('../lib/providers/gemini');
const { resolveGeminiAuth } = require('../lib/config');
const { redact } = require('../lib/security');
const { tmpRepo, rmrf } = require('./helpers');

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const saJson = {
  type: 'service_account', project_id: 'proj-1', private_key_id: 'kid-123', private_key: pem,
  client_email: 'agent@proj-1.iam.gserviceaccount.com', token_uri: 'https://oauth2.googleapis.com/token',
};

test('サービスアカウントのキーの検証', () => {
  const sa = validateServiceAccount(saJson);
  assert.equal(sa.client_email, saJson.client_email);
  assert.throws(() => validateServiceAccount({ ...saJson, type: 'authorized_user' }), /サービスアカウントのキーではありません/);
  assert.throws(() => validateServiceAccount({ ...saJson, private_key: 'nope' }), /private_key/);
  assert.throws(() => validateServiceAccount({ ...saJson, token_uri: 'http://evil/token' }), /https/);
  assert.throws(() => validateServiceAccount({ type: 'service_account' }), /client_email/);
  // 秘密鍵はログに出さない
  assert.ok(!redact(`oops ${pem}`).includes('PRIVATE KEY-----\nMI'));
});

test('署名付き JWT（RS256）', () => {
  const sa = validateServiceAccount(saJson);
  const jwt = createSignedJwt(sa, ['scope-a', 'scope-b'], 1000);
  const [h, c, sig] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'RS256', typ: 'JWT', kid: 'kid-123' });
  assert.deepEqual(JSON.parse(Buffer.from(c, 'base64url')), {
    iss: saJson.client_email, scope: 'scope-a scope-b', aud: 'https://oauth2.googleapis.com/token', iat: 1000, exp: 4600,
  });
  assert.equal(crypto.verify('RSA-SHA256', Buffer.from(`${h}.${c}`), publicKey, Buffer.from(sig, 'base64url')), true);
});

test('アクセストークンの取得・キャッシュ・更新', async () => {
  let now = 1_000_000;
  const calls = [];
  const auth = new ServiceAccountAuth({
    credentials: validateServiceAccount(saJson),
    scopes: ['s1'],
    now: () => now,
    fetchToken: async (uri, form) => {
      calls.push({ uri, form: new URLSearchParams(form) });
      await new Promise((r) => setTimeout(r, 5));
      return { status: 200, json: { access_token: `ya29.token-${calls.length}`, expires_in: 3600 } };
    },
  });
  // 同時要求は1回にまとめる
  const [a, b] = await Promise.all([auth.getAccessToken(), auth.getAccessToken()]);
  assert.equal(a, 'ya29.token-1');
  assert.equal(b, 'ya29.token-1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].uri, 'https://oauth2.googleapis.com/token');
  assert.equal(calls[0].form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  assert.equal(calls[0].form.get('assertion').split('.').length, 3);
  // 期限の5分前まではキャッシュ
  now += 50 * 60 * 1000;
  assert.equal(await auth.getAccessToken(), 'ya29.token-1');
  now += 6 * 60 * 1000;
  assert.equal(await auth.getAccessToken(), 'ya29.token-2');
  // 失効させたら取り直す
  auth.invalidate();
  assert.equal(await auth.getAccessToken(), 'ya29.token-3');
  // トークンもログでは伏せる
  assert.equal(redact('Bearer ya29.token-3'), 'Bearer ***');
});

test('トークン取得の失敗は分かりやすいエラーにする', async () => {
  const auth = new ServiceAccountAuth({
    credentials: validateServiceAccount(saJson),
    fetchToken: async () => ({ status: 400, json: { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' } }),
  });
  await assert.rejects(auth.getAccessToken(), /invalid_grant Invalid JWT Signature/);
  // 失敗後は次の要求で再試行できる
  await assert.rejects(auth.getAccessToken(), /invalid_grant/);
});

test('Gemini: 認証方式の選択とヘッダー', async (t) => {
  const dir = tmpRepo({ 'sa.json': JSON.stringify(saJson), 'user.json': JSON.stringify({ type: 'authorized_user' }) });
  t.after(() => rmrf(dir));
  const file = path.join(dir, 'sa.json');

  assert.equal(resolveGeminiAuth({ GEMINI_API_KEY: 'k' }), 'api_key');
  assert.equal(resolveGeminiAuth({ GOOGLE_APPLICATION_CREDENTIALS: file }), 'service_account');
  assert.equal(resolveGeminiAuth({ GEMINI_API_KEY: 'k', GEMINI_SERVICE_ACCOUNT_FILE: file }), 'api_key');
  assert.equal(resolveGeminiAuth({ GEMINI_API_KEY: 'k', GEMINI_SERVICE_ACCOUNT_FILE: file, GEMINI_AUTH: 'service-account' }), 'service_account');
  assert.equal(resolveGeminiAuth({}), 'none');
  assert.equal(resolveGeminiAuth({ GEMINI_AUTH: 'oauth' }), 'oauth');
  assert.throws(() => resolveGeminiAuth({ GEMINI_AUTH: 'password' }), /GEMINI_AUTH/);

  assert.equal(loadServiceAccount(file).project_id, 'proj-1');
  assert.throws(() => loadServiceAccount(path.join(dir, 'missing.json')), /見つかりません/);
  assert.match(createAuth({ auth: 'service_account', serviceAccountFile: path.join(dir, 'user.json') }).error, /サービスアカウントのキーではありません/);
  assert.match(createAuth({ auth: 'service_account', serviceAccountFile: '' }).error, /未設定/);
  assert.match(createAuth({ auth: 'none' }).error, /未設定/);

  const sa = createAuth({ auth: 'service_account', serviceAccountFile: file, quotaProject: 'billing-proj' });
  assert.equal(sa.kind, 'service_account');
  assert.match(sa.label, /agent@proj-1/);
  sa.sa.fetchToken = async () => ({ status: 200, json: { access_token: 'ya29.abc', expires_in: 3600 } });
  const headers = await sa.headers();
  assert.deepEqual(headers, { authorization: 'Bearer ya29.abc', 'x-goog-user-project': 'billing-proj' });

  // リクエストには API キーを含めない
  const req = buildRequest({ config: { model: 'gemini-x', baseUrl: 'https://generativelanguage.googleapis.com', maxTokens: 10, apiKey: '' }, system: 's', messages: [], tools: [], foreignMode: 'dummy', authHeaders: headers });
  assert.equal(req.headers.authorization, 'Bearer ya29.abc');
  assert.equal(req.headers['x-goog-api-key'], undefined);
  assert.ok(!req.url.includes('ya29'));

  const key = createAuth({ auth: 'api_key', apiKey: 'AIza-k' });
  assert.deepEqual(await key.headers(), { 'x-goog-api-key': 'AIza-k' });
});
