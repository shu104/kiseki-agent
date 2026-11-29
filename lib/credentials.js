'use strict';
// GUI で入力・ログインした認証情報の保存先。
// リポジトリの外（ユーザーごとの設定ディレクトリ）に JSON で保存し、本人だけが読めるようにする。
//   Windows: %APPDATA%\Kiseki\credentials.json
//   macOS / Linux: $XDG_CONFIG_HOME/kiseki/credentials.json（既定は ~/.config/kiseki）
//   KISEKI_CONFIG_DIR を設定するとその場所を使う
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { registerSecret } = require('./security');

function defaultConfigDir(env = process.env, platform = process.platform) {
  if (env.KISEKI_CONFIG_DIR) return path.resolve(env.KISEKI_CONFIG_DIR);
  if (platform === 'win32') return path.join(env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Kiseki');
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'kiseki');
}

const SECRET_FIELDS = [
  ['anthropic', 'apiKey'],
  ['gemini', 'apiKey'],
  ['gemini', 'oauthClient', 'clientSecret'],
  ['gemini', 'oauth', 'refreshToken'],
];

function pick(obj, keys) {
  let cur = obj;
  for (const k of keys) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = cur[k];
  }
  return cur;
}

class CredentialStore {
  constructor({ dir = defaultConfigDir(), file = 'credentials.json' } = {}) {
    this.dir = dir;
    this.path = path.join(dir, file);
    this.data = { anthropic: {}, gemini: {} };
    this.loadError = '';
    this.load();
  }

  load() {
    let text;
    try {
      text = fs.readFileSync(this.path, 'utf8');
    } catch (e) {
      if (e.code !== 'ENOENT') this.loadError = `認証情報ファイルを読めません: ${e.message}`;
      return;
    }
    try {
      const json = JSON.parse(text);
      if (json && typeof json === 'object') {
        this.data = {
          anthropic: json.anthropic && typeof json.anthropic === 'object' ? json.anthropic : {},
          gemini: json.gemini && typeof json.gemini === 'object' ? json.gemini : {},
        };
      }
    } catch {
      this.loadError = `認証情報ファイルが壊れています: ${this.path}`;
    }
    this.registerSecrets();
  }

  registerSecrets() {
    for (const keys of SECRET_FIELDS) registerSecret(pick(this.data, keys));
  }

  get(provider) {
    return this.data[provider] || {};
  }

  /** provider の設定を fn で書き換えて保存する（fn は設定オブジェクトを直接変更してよい） */
  update(provider, fn) {
    const next = JSON.parse(JSON.stringify(this.data));
    next[provider] = next[provider] || {};
    fn(next[provider]);
    this.write(next);
    this.data = next;
    this.registerSecrets();
  }

  write(data) {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(this.dir, `.credentials-${crypto.randomBytes(6).toString('hex')}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    try {
      fs.renameSync(tmp, this.path);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw e;
    }
    try { fs.chmodSync(this.path, 0o600); } catch { /* Windows など */ }
  }
}

module.exports = { CredentialStore, defaultConfigDir };
