'use strict';
// Anthropic CLI（ant）を使った Claude Console へのブラウザログイン。
// `ant auth login` がブラウザでのログインとトークンの保存を行い、
// `ant auth print-credentials --access-token` が（必要なら更新した）短期のアクセストークンを返す。
// アクセストークンは Authorization: Bearer と anthropic-beta: oauth-2025-04-20 で送る。
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { registerSecret, redact } = require('./security');

const OAUTH_BETA = 'oauth-2025-04-20';
const TOKEN_CACHE_MS = 4 * 60 * 1000;
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const PROFILE_RE = /^[A-Za-z0-9_.-]{1,64}$/;

function validProfile(p) {
  return p === '' || p === undefined || p === null || PROFILE_RE.test(String(p));
}

/** PATH から ant を探す（KISEKI_ANT_PATH があればそれを使う） */
function findAnt(env = process.env, platform = process.platform) {
  if (env.KISEKI_ANT_PATH) return fs.existsSync(env.KISEKI_ANT_PATH) ? env.KISEKI_ANT_PATH : null;
  const names = platform === 'win32' ? ['ant.exe', 'ant.cmd', 'ant.bat'] : ['ant'];
  const sep = platform === 'win32' ? ';' : ':';
  for (const dir of String(env.PATH || env.Path || '').split(sep)) {
    if (!dir) continue;
    for (const n of names) {
      const p = path.join(dir.replace(/^"|"$/g, ''), n);
      try {
        if (fs.statSync(p).isFile()) return p;
      } catch { /* not found */ }
    }
  }
  return null;
}

/** ant に渡す環境変数（API キーがあるとプロファイルより優先されるので外す） */
function antEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_PROFILE'].includes(k.toUpperCase())) delete env[k];
  }
  return env;
}

function spawnAnt(bin, args, options = {}) {
  // .cmd / .bat は cmd.exe 経由でしか起動できない。引数は固定値と検証済みのプロファイル名だけ。
  if (/\.(cmd|bat)$/i.test(bin)) {
    const line = [`"${bin}"`, ...args].join(' ');
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { ...options, windowsVerbatimArguments: true });
  }
  return spawn(bin, args, options);
}

function run(bin, args, { timeoutMs = 30000 } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let child;
    try {
      child = spawnAnt(bin, args, { env: antEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      resolve({ code: -1, out: '', err: e.message });
      return;
    }
    const t = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (c) => { if (out.length < 64 * 1024) out += c; });
    child.stderr.on('data', (c) => { if (err.length < 64 * 1024) err += c; });
    child.on('error', (e) => { clearTimeout(t); resolve({ code: -1, out, err: err + e.message }); });
    child.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
  });
}

class AnthropicCli {
  constructor({ findBinary = findAnt, runner = run, spawner = spawnAnt } = {}) {
    this.findBinary = findBinary;
    this.runner = runner;
    this.spawner = spawner;
    this.cache = new Map(); // profile -> {token, at}
    this.pending = new Map();
    this.job = null; // ログイン中のプロセス
  }

  get binary() { return this.findBinary(); }
  get installed() { return !!this.binary; }

  profileArgs(profile) {
    if (!validProfile(profile)) throw new Error('プロファイル名には英数字と _ . - だけを使えます');
    return profile ? ['--profile', String(profile)] : [];
  }

  invalidate(profile = '') { this.cache.delete(profile || ''); }

  /** アクセストークンを取得する（数分キャッシュする） */
  async getAccessToken(profile = '') {
    const key = profile || '';
    const c = this.cache.get(key);
    if (c && Date.now() - c.at < TOKEN_CACHE_MS) return c.token;
    if (!this.pending.has(key)) {
      this.pending.set(key, this.fetchToken(key).finally(() => this.pending.delete(key)));
    }
    return this.pending.get(key);
  }

  async fetchToken(profile) {
    const bin = this.binary;
    if (!bin) throw new Error('Anthropic CLI（ant）が見つかりません');
    const r = await this.runner(bin, ['auth', 'print-credentials', '--access-token', ...this.profileArgs(profile)]);
    const token = String(r.out || '').trim().split(/\s+/)[0] || '';
    if (r.code !== 0 || !token || token.startsWith('{')) {
      const msg = redact(String(r.err || r.out || '').trim().split('\n').slice(-3).join(' '));
      throw new Error(`Claude のログイン情報を取得できません。画面の「Claude にログイン」からログインし直してください${msg ? `（${msg}）` : ''}`);
    }
    registerSecret(token);
    this.cache.set(profile, { token, at: Date.now() });
    return token;
  }

  /** `ant auth login` を起動する。ブラウザが開き、ログインが終わるとプロセスが終了する */
  startLogin(profile = '', onDone = () => {}) {
    const bin = this.binary;
    if (!bin) throw new Error('Anthropic CLI（ant）が見つかりません');
    if (this.job && this.job.state === 'running') return this.job;
    const args = ['auth', 'login', ...this.profileArgs(profile)];
    const job = { state: 'running', profile: profile || '', url: '', message: '', startedAt: Date.now() };
    let child;
    try {
      child = this.spawner(bin, args, { env: antEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      throw new Error(`ant を起動できません: ${e.message}`);
    }
    job.child = child;
    let log = '';
    const onData = (c) => {
      log = (log + c).slice(-8000);
      // ブラウザが開かない環境向けに、表示された認可 URL を拾っておく
      const m = /https:\/\/[^\s"'<>]+/.exec(log);
      if (m && !job.url) job.url = m[0];
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const timer = setTimeout(() => { job.message = 'タイムアウトしました'; child.kill(); }, LOGIN_TIMEOUT_MS);
    const finish = (ok, msg) => {
      clearTimeout(timer);
      if (job.state !== 'running') return;
      job.state = ok ? 'done' : 'failed';
      if (!ok) job.message = job.message || redact(msg || log.trim().split('\n').slice(-3).join(' ')) || 'ログインに失敗しました';
      job.child = null;
      this.invalidate(profile);
      onDone(job);
    };
    child.on('error', (e) => finish(false, e.message));
    child.on('close', (code) => finish(code === 0));
    this.job = job;
    return job;
  }

  cancelLogin() {
    if (this.job && this.job.state === 'running' && this.job.child) {
      this.job.message = 'キャンセルしました';
      this.job.child.kill();
    }
  }

  jobInfo() {
    if (!this.job) return null;
    const { state, url, message, profile } = this.job;
    return { state, url, message, profile };
  }

  async logout(profile = '') {
    this.invalidate(profile);
    const bin = this.binary;
    if (!bin) return;
    await this.runner(bin, ['auth', 'logout', ...this.profileArgs(profile)]);
  }
}

module.exports = { AnthropicCli, findAnt, validProfile, OAUTH_BETA };
