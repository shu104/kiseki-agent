'use strict';
// Google アカウントでのログイン（OAuth 2.0 認可コード + PKCE、インストール型アプリ向けのループバック方式）。
// 1. ブラウザで Google のログイン画面を開く
// 2. Google が http://127.0.0.1:<port>/oauth/google/callback に認可コードを返す
// 3. コードをリフレッシュトークンと交換して保存し、以後はアクセストークンを自動で更新する
// クライアント ID / シークレットは Google Cloud コンソールで作る「デスクトップアプリ」の OAuth クライアント。
const crypto = require('node:crypto');
const { registerSecret, redact } = require('./security');
const { defaultFetchToken, REFRESH_MARGIN_MS } = require('./google-auth');

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const DEFAULT_USER_SCOPES = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/generative-language.retriever',
];
const STATE_TTL_MS = 10 * 60 * 1000;
const CALLBACK_PATH = '/oauth/google/callback';

const b64url = (buf) => Buffer.from(buf).toString('base64url');

function tokenError(r, what) {
  const j = r && r.json;
  const why = j && (j.error_description || j.error) ? `${j.error || ''} ${j.error_description || ''}`.trim() : `HTTP ${r && r.status}`;
  return new Error(redact(`${what}に失敗しました（${why}）`));
}

/** id_token（トークンエンドポイントから直接受け取ったもの）からメールアドレスを取り出す */
function emailFromIdToken(idToken) {
  if (typeof idToken !== 'string') return '';
  const part = idToken.split('.')[1];
  if (!part) return '';
  try {
    const claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return typeof claims.email === 'string' ? claims.email : '';
  } catch {
    return '';
  }
}

/** Google Cloud コンソールからダウンロードした client_secret_*.json を読む */
function parseClientJson(text) {
  let j;
  try { j = typeof text === 'string' ? JSON.parse(text) : text; } catch { throw new Error('OAuth クライアントの JSON を読めません'); }
  const c = j && (j.installed || j.web || j);
  if (!c || typeof c.client_id !== 'string') throw new Error('OAuth クライアントの JSON に client_id がありません');
  return { clientId: c.client_id, clientSecret: typeof c.client_secret === 'string' ? c.client_secret : '' };
}

/** 認可フロー（state と PKCE の検証、コードの交換） */
class GoogleOAuthFlow {
  constructor({ fetchToken = defaultFetchToken, now = () => Date.now() } = {}) {
    this.fetchToken = fetchToken;
    this.now = now;
    this.pending = new Map(); // state -> {verifier, clientId, clientSecret, redirectUri, scopes, at}
  }

  prune() {
    for (const [k, v] of this.pending) if (this.now() - v.at > STATE_TTL_MS) this.pending.delete(k);
  }

  /** ログイン画面の URL を作る */
  start({ clientId, clientSecret = '', redirectUri, scopes = DEFAULT_USER_SCOPES, loginHint = '' }) {
    if (!clientId) throw new Error('OAuth クライアント ID が未設定です');
    this.prune();
    const state = b64url(crypto.randomBytes(24));
    const verifier = b64url(crypto.randomBytes(48));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    this.pending.set(state, { verifier, clientId, clientSecret, redirectUri, scopes, at: this.now() });
    const q = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: scopes.join(' '),
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
    });
    if (loginHint) q.set('login_hint', loginHint);
    return { url: `${AUTH_URL}?${q}`, state };
  }

  /**
   * コールバックのクエリを処理する。state が一致しなければ拒否。
   * @returns {Promise<{refreshToken:string, accessToken:string, expiresIn:number, email:string, scopes:string[], clientId:string}>}
   */
  async finish(query) {
    const state = query.get('state') || '';
    const entry = this.pending.get(state);
    if (!state || !entry || this.now() - entry.at > STATE_TTL_MS) {
      throw Object.assign(new Error('ログインの要求が見つからないか、期限切れです。Kiseki の画面からやり直してください'), { status: 400 });
    }
    this.pending.delete(state); // 1回限り
    const err = query.get('error');
    if (err) {
      throw Object.assign(new Error(err === 'access_denied' ? 'ログインがキャンセルされました' : `Google がエラーを返しました（${err}）`), { status: 400 });
    }
    const code = query.get('code');
    if (!code) throw Object.assign(new Error('認可コードがありません'), { status: 400 });
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      code_verifier: entry.verifier,
      client_id: entry.clientId,
      redirect_uri: entry.redirectUri,
    });
    if (entry.clientSecret) form.set('client_secret', entry.clientSecret);
    const r = await this.fetchToken(TOKEN_URL, form.toString());
    if (r.status !== 200 || !r.json || typeof r.json.access_token !== 'string') throw tokenError(r, 'トークンの取得');
    if (typeof r.json.refresh_token !== 'string') {
      throw new Error('リフレッシュトークンを受け取れませんでした。Google アカウントの「サードパーティのアクセス」から Kiseki のアクセス権を削除して、もう一度ログインしてください');
    }
    registerSecret(r.json.access_token);
    registerSecret(r.json.refresh_token);
    return {
      refreshToken: r.json.refresh_token,
      accessToken: r.json.access_token,
      expiresIn: Number(r.json.expires_in) > 0 ? Number(r.json.expires_in) : 3600,
      email: emailFromIdToken(r.json.id_token),
      scopes: typeof r.json.scope === 'string' ? r.json.scope.split(' ') : entry.scopes,
      clientId: entry.clientId,
    };
  }
}

/** 保存したリフレッシュトークンからアクセストークンを取得・キャッシュする */
class GoogleUserAuth {
  constructor({ clientId, clientSecret = '', refreshToken, email = '', fetchToken = defaultFetchToken, now = () => Date.now(), initial = null }) {
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.refreshToken = refreshToken;
    this.email = email;
    this.fetchToken = fetchToken;
    this.now = now;
    this.token = initial ? initial.accessToken : null;
    this.expiresAt = initial ? now() + initial.expiresIn * 1000 : 0;
    this.pending = null;
  }

  invalidate() {
    this.token = null;
    this.expiresAt = 0;
  }

  async getAccessToken(signal) {
    if (this.token && this.now() < this.expiresAt - REFRESH_MARGIN_MS) return this.token;
    if (!this.pending) this.pending = this.refresh(signal).finally(() => { this.pending = null; });
    return this.pending;
  }

  async refresh(signal) {
    const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: this.refreshToken, client_id: this.clientId });
    if (this.clientSecret) form.set('client_secret', this.clientSecret);
    let r;
    try {
      r = await this.fetchToken(TOKEN_URL, form.toString(), signal);
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      throw new Error(`Google のトークン更新に失敗しました: ${redact(e.message)}`);
    }
    if (r.status !== 200 || !r.json || typeof r.json.access_token !== 'string') {
      const e = tokenError(r, 'Google のトークン更新');
      if (r.json && r.json.error === 'invalid_grant') e.message += '。ログインの有効期限が切れたか取り消されました。画面の「Google でログイン」からログインし直してください';
      throw e;
    }
    const ttl = Number(r.json.expires_in) > 0 ? Number(r.json.expires_in) : 3600;
    this.token = r.json.access_token;
    this.expiresAt = this.now() + ttl * 1000;
    registerSecret(this.token);
    return this.token;
  }
}

/** トークンを取り消す（失敗しても無視） */
async function revokeToken(token, fetchToken = defaultFetchToken) {
  if (!token) return;
  try { await fetchToken(REVOKE_URL, new URLSearchParams({ token }).toString()); } catch { /* ignore */ }
}

module.exports = {
  GoogleOAuthFlow, GoogleUserAuth, revokeToken, parseClientJson, emailFromIdToken,
  DEFAULT_USER_SCOPES, CALLBACK_PATH, AUTH_URL, TOKEN_URL,
};
