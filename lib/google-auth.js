'use strict';
// Google のサービスアカウント（JSON キー）で OAuth 2.0 アクセストークンを取得する。
// RFC 7523（JWT Bearer）: サービスアカウントの秘密鍵で署名した JWT をトークンエンドポイントに送り、
// アクセストークンと交換する。標準ライブラリ（crypto）だけで実装している。
const crypto = require('node:crypto');
const fs = require('node:fs');
const { request, readText } = require('./http-client');
const { registerSecret, redact } = require('./security');

const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const DEFAULT_SCOPES = ['https://www.googleapis.com/auth/cloud-platform'];
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

const b64url = (buf) => Buffer.from(buf).toString('base64url');

/**
 * サービスアカウントの JSON キーを読み込み、検証する。
 * @returns {{client_email:string, private_key:string, private_key_id?:string, token_uri:string, project_id?:string}}
 */
function loadServiceAccount(file) {
  let st;
  try { st = fs.statSync(file); } catch { throw new Error(`サービスアカウントのキーファイルが見つかりません: ${file}`); }
  if (!st.isFile() || st.size > 64 * 1024) throw new Error(`サービスアカウントのキーファイルが不正です: ${file}`);
  let json;
  try { json = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new Error(`サービスアカウントのキーファイルを JSON として読めません: ${file}`); }
  return validateServiceAccount(json);
}

function validateServiceAccount(json) {
  if (!json || typeof json !== 'object') throw new Error('サービスアカウントのキーが不正です');
  if (json.type !== 'service_account') {
    throw new Error(`サービスアカウントのキーではありません（type: ${json.type || 'なし'}）。Google Cloud コンソールで作成したサービスアカウントの JSON キーを指定してください`);
  }
  if (typeof json.client_email !== 'string' || typeof json.private_key !== 'string') {
    throw new Error('サービスアカウントのキーに client_email または private_key がありません');
  }
  try { crypto.createPrivateKey(json.private_key); } catch { throw new Error('サービスアカウントの private_key を読み込めません'); }
  const tokenUri = json.token_uri || DEFAULT_TOKEN_URI;
  let u;
  try { u = new URL(tokenUri); } catch { throw new Error('サービスアカウントの token_uri が不正です'); }
  if (u.protocol !== 'https:') throw new Error('サービスアカウントの token_uri は https である必要があります');
  registerSecret(json.private_key);
  return {
    client_email: json.client_email,
    private_key: json.private_key,
    private_key_id: typeof json.private_key_id === 'string' ? json.private_key_id : undefined,
    token_uri: tokenUri,
    project_id: typeof json.project_id === 'string' ? json.project_id : undefined,
  };
}

/** トークンエンドポイントに送る署名付き JWT を作る */
function createSignedJwt(sa, scopes, nowSec = Math.floor(Date.now() / 1000)) {
  const header = { alg: 'RS256', typ: 'JWT', ...(sa.private_key_id ? { kid: sa.private_key_id } : {}) };
  const claims = {
    iss: sa.client_email,
    scope: scopes.join(' '),
    aud: sa.token_uri,
    iat: nowSec,
    exp: nowSec + 3600,
  };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(input), sa.private_key);
  return `${input}.${b64url(signature)}`;
}

/** 既定のトークン取得処理（プロキシ設定を共有する http-client 経由） */
async function defaultFetchToken(tokenUri, form, signal) {
  const res = await request(tokenUri, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form,
    signal,
    idleTimeoutMs: 60000,
  });
  const text = await readText(res, 256 * 1024);
  let json = {};
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.statusCode, json };
}

/**
 * アクセストークンを取得・キャッシュする。期限の5分前に更新し、同時要求は1回にまとめる。
 */
class ServiceAccountAuth {
  constructor({ credentials, scopes = DEFAULT_SCOPES, fetchToken = defaultFetchToken, now = () => Date.now() }) {
    this.sa = credentials;
    this.scopes = scopes;
    this.fetchToken = fetchToken;
    this.now = now;
    this.token = null;
    this.expiresAt = 0;
    this.pending = null;
  }

  get email() { return this.sa.client_email; }

  invalidate() {
    this.token = null;
    this.expiresAt = 0;
  }

  async getAccessToken(signal) {
    if (this.token && this.now() < this.expiresAt - REFRESH_MARGIN_MS) return this.token;
    if (!this.pending) {
      this.pending = this.refresh(signal).finally(() => { this.pending = null; });
    }
    return this.pending;
  }

  async refresh(signal) {
    const jwt = createSignedJwt(this.sa, this.scopes, Math.floor(this.now() / 1000));
    const form = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }).toString();
    let r;
    try {
      r = await this.fetchToken(this.sa.token_uri, form, signal);
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      throw new Error(`サービスアカウントのトークン取得に失敗しました: ${redact(e.message)}`);
    }
    if (r.status !== 200 || !r.json || typeof r.json.access_token !== 'string') {
      const why = r.json && (r.json.error_description || r.json.error) ? `${r.json.error || ''} ${r.json.error_description || ''}`.trim() : `HTTP ${r.status}`;
      throw new Error(redact(`サービスアカウントのトークン取得に失敗しました（${why}）`));
    }
    const ttl = Number(r.json.expires_in) > 0 ? Number(r.json.expires_in) : 3600;
    this.token = r.json.access_token;
    this.expiresAt = this.now() + ttl * 1000;
    registerSecret(this.token);
    return this.token;
  }
}

module.exports = { loadServiceAccount, validateServiceAccount, createSignedJwt, ServiceAccountAuth, DEFAULT_SCOPES, defaultFetchToken, REFRESH_MARGIN_MS };
