'use strict';
// 認証情報のとりまとめ。環境変数と、GUI で設定・ログインした内容（CredentialStore）を合わせて
// 各プロバイダの実効設定を作り、ブラウザ向けの状態（秘密情報は含めない）と操作を提供する。
const { request, readText, errorFromResponse } = require('./http-client');
const { registerSecret } = require('./security');
const { CredentialStore, defaultConfigDir } = require('./credentials');
const { AnthropicCli, validProfile } = require('./anthropic-cli');
const { GoogleOAuthFlow, GoogleUserAuth, revokeToken, parseClientJson, DEFAULT_USER_SCOPES, CALLBACK_PATH } = require('./google-oauth');

const KEY_RE = /^[\x21-\x7e]{8,500}$/;
const MODEL_RE = /^[A-Za-z0-9._:@/-]{1,128}$/;
const PROJECT_RE = /^[a-z][a-z0-9-]{3,62}$/i;

function keyHint(k) {
  return k ? `…${k.slice(-4)}` : '';
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

class AuthManager {
  constructor({ config, store, cli, flow, fetchToken } = {}) {
    this.config = config;
    this.store = store || new CredentialStore({ dir: config.configDir || defaultConfigDir() });
    this.cli = cli || new AnthropicCli();
    this.flow = flow || new GoogleOAuthFlow(fetchToken ? { fetchToken } : {});
    this.fetchToken = fetchToken;
    this.googleUser = null; // {refreshToken, auth}
    this.onChange = () => {};
    registerSecret(config.gemini.oauthClientSecret);
  }

  // ------------------------------------------------------------ 実効設定

  anthropicConfig() {
    const env = this.config.anthropic;
    const s = this.store.get('anthropic');
    const apiKey = s.apiKey || env.apiKey;
    const keySource = s.apiKey ? 'stored' : env.apiKey ? 'env' : '';
    const profile = typeof s.profile === 'string' ? s.profile : env.profile;
    let auth = s.mode || env.auth || '';
    if (!auth) auth = apiKey ? 'api_key' : s.loggedIn ? 'oauth' : '';
    let unavailableReason = '';
    if (auth === 'api_key' && !apiKey) unavailableReason = 'API キーが未設定です';
    if (!auth) unavailableReason = 'ログインしていません（API キーも未設定です）';
    return { ...env, apiKey, keySource, profile, auth, model: s.model || env.model, cli: this.cli, unavailableReason };
  }

  googleClient() {
    const env = this.config.gemini;
    const s = this.store.get('gemini');
    if (s.oauthClient && s.oauthClient.clientId) return { ...s.oauthClient, source: 'stored' };
    if (env.oauthClientId) return { clientId: env.oauthClientId, clientSecret: env.oauthClientSecret, source: 'env' };
    return { clientId: '', clientSecret: '', source: '' };
  }

  googleLogin() {
    const s = this.store.get('gemini');
    const client = this.googleClient();
    const o = s.oauth;
    // 別のクライアントで取ったリフレッシュトークンは使えない
    if (!o || !o.refreshToken || o.clientId !== client.clientId) return null;
    return o;
  }

  geminiConfig() {
    const env = this.config.gemini;
    const s = this.store.get('gemini');
    const apiKey = s.apiKey || env.apiKey;
    const keySource = s.apiKey ? 'stored' : env.apiKey ? 'env' : '';
    const login = this.googleLogin();
    const client = this.googleClient();
    let auth = s.mode || (env.auth !== 'none' ? env.auth : '');
    if (!auth) auth = login ? 'oauth' : s.apiKey ? 'api_key' : '';
    let oauth = null;
    if (auth === 'oauth') {
      oauth = { clientId: client.clientId, clientSecret: client.clientSecret, refreshToken: login ? login.refreshToken : '', email: login ? login.email : '' };
      if (login) {
        if (!this.googleUser || this.googleUser.refreshToken !== login.refreshToken) {
          this.googleUser = {
            refreshToken: login.refreshToken,
            auth: new GoogleUserAuth({ ...oauth, ...(this.fetchToken ? { fetchToken: this.fetchToken } : {}) }),
          };
        }
        oauth.userAuth = this.googleUser.auth;
      }
    }
    let unavailableReason = '';
    if (auth === 'api_key' && !apiKey) unavailableReason = 'API キーが未設定です';
    if (!auth) unavailableReason = 'ログインしていません（API キーも未設定です）';
    return {
      ...env, apiKey, keySource, auth, oauth,
      model: s.model || env.model,
      quotaProject: s.projectId || env.quotaProject,
      unavailableReason,
    };
  }

  effectiveConfigs() {
    return { anthropic: this.anthropicConfig(), gemini: this.geminiConfig() };
  }

  changed() { this.onChange(); }

  // ------------------------------------------------------------ ブラウザ向けの状態

  redirectUri() {
    return `http://127.0.0.1:${this.config.port}${CALLBACK_PATH}`;
  }

  status(providers) {
    const a = this.anthropicConfig();
    const g = this.geminiConfig();
    const sa = this.store.get('anthropic');
    const sg = this.store.get('gemini');
    const pa = providers ? providers.get('anthropic') : null;
    const pg = providers ? providers.get('gemini') : null;
    const client = this.googleClient();
    const login = this.googleLogin();
    return {
      configPath: this.store.path,
      loadError: this.store.loadError,
      anthropic: {
        mode: a.auth,
        available: pa ? pa.available : false,
        reason: pa ? (pa.unavailableReason || '') : '',
        authLabel: pa && pa.available ? pa.authLabel : '',
        model: a.model,
        modelSource: sa.model ? 'stored' : 'env',
        apiKey: { set: !!a.apiKey, source: a.keySource, hint: keyHint(a.apiKey) },
        cli: {
          installed: this.cli.installed,
          loggedIn: !!sa.loggedIn,
          profile: a.profile || '',
          job: this.cli.jobInfo(),
        },
      },
      gemini: {
        mode: g.auth,
        available: pg ? pg.available : false,
        reason: pg ? (pg.unavailableReason || '') : '',
        authLabel: pg && pg.available ? pg.authLabel : '',
        model: g.model,
        apiKey: { set: !!g.apiKey, source: g.keySource, hint: keyHint(g.apiKey) },
        projectId: g.quotaProject || '',
        serviceAccount: { configured: !!this.config.gemini.serviceAccountFile },
        oauth: {
          clientId: client.clientId,
          clientSecretSet: !!client.clientSecret,
          clientSource: client.source,
          loggedIn: !!login,
          email: login ? login.email || '' : '',
          redirectUri: this.redirectUri(),
        },
        storedMode: sg.mode || '',
      },
    };
  }

  // ------------------------------------------------------------ 設定の保存

  save(provider, body) {
    if (provider !== 'anthropic' && provider !== 'gemini') throw httpError(400, '不明なプロバイダです');
    const modes = provider === 'anthropic' ? ['', 'api_key', 'oauth'] : ['', 'api_key', 'oauth', 'service_account'];
    let clientUpdate = null;
    if (provider === 'gemini' && (body.clientJson !== undefined || body.clientId !== undefined)) {
      if (body.clientJson) clientUpdate = parseClientJson(String(body.clientJson));
      else clientUpdate = { clientId: String(body.clientId || '').trim(), clientSecret: body.clientSecret === undefined ? undefined : String(body.clientSecret).trim() };
      if (clientUpdate.clientId && !/^[\w.-]{8,200}$/.test(clientUpdate.clientId)) throw httpError(400, 'OAuth クライアント ID の形式が正しくありません');
      if (clientUpdate.clientSecret && !KEY_RE.test(clientUpdate.clientSecret)) throw httpError(400, 'クライアント シークレットの形式が正しくありません');
    }
    if (body.apiKey !== undefined && body.apiKey !== '' && !KEY_RE.test(String(body.apiKey).trim())) throw httpError(400, 'API キーの形式が正しくありません（空白や全角文字が含まれていないか確認してください）');
    if (body.model !== undefined && body.model !== '' && !MODEL_RE.test(String(body.model).trim())) throw httpError(400, 'モデル名の形式が正しくありません');
    if (body.mode !== undefined && !modes.includes(body.mode)) throw httpError(400, '認証方式が不正です');
    if (body.profile !== undefined && !validProfile(String(body.profile).trim())) throw httpError(400, 'プロファイル名には英数字と _ . - だけを使えます');
    if (body.projectId !== undefined && body.projectId !== '' && !PROJECT_RE.test(String(body.projectId).trim())) throw httpError(400, 'プロジェクト ID の形式が正しくありません');

    this.store.update(provider, (s) => {
      const setOrDel = (k, v) => { if (v) s[k] = v; else delete s[k]; };
      if (body.apiKey !== undefined) {
        setOrDel('apiKey', String(body.apiKey).trim());
        if (body.apiKey && body.mode === undefined) s.mode = 'api_key';
        if (!body.apiKey && s.mode === 'api_key') delete s.mode;
      }
      if (body.model !== undefined) setOrDel('model', String(body.model).trim());
      if (body.mode !== undefined) setOrDel('mode', body.mode);
      if (body.profile !== undefined) s.profile = String(body.profile).trim();
      if (body.projectId !== undefined) setOrDel('projectId', String(body.projectId).trim());
      if (clientUpdate) {
        const prev = s.oauthClient || {};
        const secret = clientUpdate.clientSecret === undefined
          ? (prev.clientId === clientUpdate.clientId ? prev.clientSecret : '')
          : clientUpdate.clientSecret;
        if (clientUpdate.clientId) s.oauthClient = { clientId: clientUpdate.clientId, clientSecret: secret || '' };
        else delete s.oauthClient;
      }
    });
    this.changed();
  }

  // ------------------------------------------------------------ Claude（Anthropic CLI）

  anthropicLogin(profile) {
    const p = profile === undefined ? (this.anthropicConfig().profile || '') : String(profile).trim();
    if (!validProfile(p)) throw httpError(400, 'プロファイル名には英数字と _ . - だけを使えます');
    if (!this.cli.installed) throw httpError(400, 'Anthropic CLI（ant）が見つかりません。インストールして PATH を通してから、もう一度お試しください');
    const job = this.cli.startLogin(p, (j) => {
      if (j.state !== 'done') return;
      this.store.update('anthropic', (s) => { s.loggedIn = true; s.mode = 'oauth'; s.profile = p; });
      this.changed();
    });
    return { state: job.state };
  }

  /** ターミナルで既に `ant auth login` 済みのログインを使う */
  async anthropicUseExisting(profile) {
    const p = profile === undefined ? (this.anthropicConfig().profile || '') : String(profile).trim();
    if (!validProfile(p)) throw httpError(400, 'プロファイル名には英数字と _ . - だけを使えます');
    if (!this.cli.installed) throw httpError(400, 'Anthropic CLI（ant）が見つかりません');
    this.cli.invalidate(p);
    try {
      await this.cli.getAccessToken(p);
    } catch (e) {
      throw httpError(400, e.message);
    }
    this.store.update('anthropic', (s) => { s.loggedIn = true; s.mode = 'oauth'; s.profile = p; });
    this.changed();
  }

  async anthropicLogout() {
    const p = this.anthropicConfig().profile || '';
    this.cli.cancelLogin();
    try { await this.cli.logout(p); } catch { /* ignore */ }
    this.store.update('anthropic', (s) => { delete s.loggedIn; if (s.mode === 'oauth') delete s.mode; });
    this.changed();
  }

  // ------------------------------------------------------------ Google

  googleStart() {
    const client = this.googleClient();
    if (!client.clientId) throw httpError(400, '先に OAuth クライアント ID（とシークレット）を設定してください');
    const scopes = this.config.gemini.userScopes && this.config.gemini.userScopes.length ? this.config.gemini.userScopes : DEFAULT_USER_SCOPES;
    const { url } = this.flow.start({ clientId: client.clientId, clientSecret: client.clientSecret, redirectUri: this.redirectUri(), scopes });
    return { url };
  }

  async googleCallback(query) {
    const r = await this.flow.finish(query);
    const old = this.store.get('gemini').oauth;
    this.store.update('gemini', (s) => {
      s.oauth = { refreshToken: r.refreshToken, email: r.email, clientId: r.clientId, scopes: r.scopes, at: new Date().toISOString() };
      s.mode = 'oauth';
    });
    const client = this.googleClient();
    this.googleUser = {
      refreshToken: r.refreshToken,
      auth: new GoogleUserAuth({
        clientId: client.clientId, clientSecret: client.clientSecret, refreshToken: r.refreshToken, email: r.email,
        initial: { accessToken: r.accessToken, expiresIn: r.expiresIn },
        ...(this.fetchToken ? { fetchToken: this.fetchToken } : {}),
      }),
    };
    if (old && old.refreshToken && old.refreshToken !== r.refreshToken) revokeToken(old.refreshToken, this.fetchToken);
    this.changed();
    return { email: r.email };
  }

  async googleLogout() {
    const o = this.store.get('gemini').oauth;
    this.store.update('gemini', (s) => { delete s.oauth; if (s.mode === 'oauth') delete s.mode; });
    this.googleUser = null;
    this.changed();
    if (o && o.refreshToken) await revokeToken(o.refreshToken, this.fetchToken);
  }

  // ------------------------------------------------------------ モデル一覧

  async listModels(providers, id, { requester = request } = {}) {
    const p = providers.get(id);
    if (!p) throw httpError(400, '不明なプロバイダです');
    const auth = p.auth;
    if (!auth || auth.error) throw httpError(400, `${p.label} の認証が設定されていません`);
    const signal = AbortSignal.timeout(30000);
    let url;
    let headers;
    if (id === 'anthropic') {
      const c = this.anthropicConfig();
      url = `${c.baseUrl}/v1/models?limit=1000`;
      headers = { ...(await auth.headers(signal)), 'anthropic-version': c.version, accept: 'application/json' };
      if (auth.betas && auth.betas.length) headers['anthropic-beta'] = auth.betas.join(',');
    } else {
      const c = this.geminiConfig();
      url = `${c.baseUrl}/v1beta/models?pageSize=1000`;
      headers = { ...(await auth.headers(signal)), accept: 'application/json' };
    }
    const res = await requester(url, { method: 'GET', headers, signal, idleTimeoutMs: 30000 });
    if (res.statusCode < 200 || res.statusCode >= 300) {
      const e = await errorFromResponse(res, p.label);
      throw httpError(502, e.message);
    }
    let json;
    try { json = JSON.parse(await readText(res, 4 * 1024 * 1024)); } catch { throw httpError(502, 'モデル一覧を読めません'); }
    if (id === 'anthropic') {
      return (json.data || []).filter((m) => m && typeof m.id === 'string').map((m) => ({ id: m.id, name: m.display_name || m.id }));
    }
    return (json.models || [])
      .filter((m) => m && typeof m.name === 'string' && (!m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent')))
      .map((m) => ({ id: m.name.replace(/^models\//, ''), name: m.displayName || m.name }));
  }
}

module.exports = { AuthManager, keyHint };
