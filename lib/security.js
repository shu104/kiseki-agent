'use strict';
// セキュリティ関連: トークン、Host/Origin検証、パス解決、秘密情報の伏せ字。
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// ---------------------------------------------------------------- トークン

function generateToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function tokenEquals(expected, provided) {
  if (typeof expected !== 'string' || typeof provided !== 'string' || !expected) return false;
  // 長さの違いも時間差で漏らさないよう、両者をハッシュしてから比較する
  const a = crypto.createHash('sha256').update(expected).digest();
  const b = crypto.createHash('sha256').update(provided).digest();
  return crypto.timingSafeEqual(a, b) && expected.length === provided.length;
}

// ---------------------------------------------------------------- Host / Origin

const ALLOWED_HOSTNAMES = new Set(['127.0.0.1', 'localhost']);

/** Hostヘッダーが 127.0.0.1 / localhost かつ待受ポートと一致するか */
function checkHost(hostHeader, port) {
  if (typeof hostHeader !== 'string' || hostHeader.length > 300) return false;
  const m = /^([A-Za-z0-9.-]+)(?::(\d{1,5}))?$/.exec(hostHeader.trim());
  if (!m) return false;
  if (!ALLOWED_HOSTNAMES.has(m[1].toLowerCase())) return false;
  const p = m[2] === undefined ? 80 : Number(m[2]);
  return p === Number(port);
}

function allowedOrigins(port) {
  const set = new Set();
  for (const h of ALLOWED_HOSTNAMES) {
    set.add(`http://${h}:${port}`);
    if (Number(port) === 80) set.add(`http://${h}`);
  }
  return set;
}

function checkOrigin(origin, port) {
  if (typeof origin !== 'string') return false;
  return allowedOrigins(port).has(origin.toLowerCase());
}

/**
 * リクエスト全体の検証。{ok:true} か {ok:false,status,reason} を返す。
 * - Host は常に検証（DNSリバインディング対策）
 * - Origin があれば自分自身のみ許可。状態を変えるメソッドでは Origin 必須
 * - Sec-Fetch-Site が same-origin / none 以外なら拒否
 * - /api/ はヘッダーのトークン、/ はクエリのトークンで認証
 */
function checkRequest(req, { port, token, pathname, query }) {
  const h = req.headers;
  if (!checkHost(h.host, port)) return { ok: false, status: 403, reason: 'invalid host' };

  const method = req.method || 'GET';
  const stateChanging = !['GET', 'HEAD'].includes(method);
  if (h.origin !== undefined) {
    if (!checkOrigin(h.origin, port)) return { ok: false, status: 403, reason: 'invalid origin' };
  } else if (stateChanging) {
    return { ok: false, status: 403, reason: 'origin required' };
  }
  const sfs = h['sec-fetch-site'];
  if (sfs !== undefined && sfs !== 'same-origin' && sfs !== 'none') {
    return { ok: false, status: 403, reason: 'cross-site request' };
  }

  if (pathname.startsWith('/api/')) {
    if (!tokenEquals(token, h['x-agent-token'])) return { ok: false, status: 401, reason: 'invalid token' };
    if (stateChanging) {
      const ct = String(h['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (ct !== 'application/json') return { ok: false, status: 415, reason: 'content-type must be application/json' };
    }
  } else {
    const t = query && query.get('token');
    if (!tokenEquals(token, t)) return { ok: false, status: 401, reason: 'invalid token' };
  }
  return { ok: true };
}

function securityHeaders(nonce) {
  const csp = [
    "default-src 'none'",
    nonce ? `script-src 'nonce-${nonce}'` : "script-src 'none'",
    nonce ? `style-src 'nonce-${nonce}'` : "style-src 'none'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
  return {
    'Content-Security-Policy': csp,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
}

// ---------------------------------------------------------------- パス

const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

class PathError extends Error {}

function samePathCase(platform) {
  return platform === 'win32' || platform === 'darwin';
}

/** target が root 自身またはその配下か（root, target とも解決済みの絶対パス） */
function isInside(root, target, p = path) {
  const rel = p.relative(root, target);
  if (rel === '') return true;
  if (p.isAbsolute(rel)) return false; // Windows で別ドライブ
  const first = rel.split(/[\\/]/)[0];
  return first !== '..';
}

function realpathOrNull(p) {
  try { return fs.realpathSync.native(p); } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw e;
  }
}

function lstatOrNull(p) {
  try { return fs.lstatSync(p); } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw e;
  }
}

/**
 * ユーザー（AI）指定のパスをリポジトリ内の実パスに解決する。
 * root は realpath 済みであること。リポジトリ外を指す場合は PathError。
 * 存在しないパス（新規作成）も、存在する最も近い祖先を realpath して検査する。
 * @returns {{abs:string, rel:string, exists:boolean}}
 */
function resolveSafe(root, userPath, { write = false, platform = process.platform } = {}) {
  if (typeof userPath !== 'string') throw new PathError('path は文字列で指定してください');
  let p0 = userPath.trim();
  if (p0 === '') p0 = '.';
  if (p0.includes('\0')) throw new PathError('パスに不正な文字が含まれています');
  if (/^[\\/]{2}/.test(p0)) throw new PathError('UNC / デバイスパスは使用できません');
  if (platform === 'win32') {
    // 代替データストリーム（file.txt:stream）やドライブ相対（C:foo）を拒否
    const withoutDrive = p0.replace(/^[A-Za-z]:(?=[\\/])/, '');
    if (withoutDrive.includes(':')) throw new PathError('パスに使用できない文字(:)が含まれています');
    for (const seg of p0.split(/[\\/]/)) {
      if (WIN_RESERVED.test(seg.replace(/[. ]+$/, ''))) throw new PathError(`予約されたデバイス名は使用できません: ${seg}`);
    }
  }

  const abs = path.resolve(root, p0);
  if (!isInside(root, abs)) throw new PathError(`リポジトリの外のパスは操作できません: ${userPath}`);

  // 実在する部分を realpath（シンボリックリンク・ジャンクションを解決）
  let real = realpathOrNull(abs);
  let exists = real !== null;
  if (!exists) {
    // 壊れたシンボリックリンクはリンク先が分からないので拒否
    if (lstatOrNull(abs)) throw new PathError(`リンク先が存在しないシンボリックリンクです: ${userPath}`);
    let cur = abs;
    const rest = [];
    for (;;) {
      const parent = path.dirname(cur);
      rest.unshift(path.basename(cur));
      if (parent === cur) throw new PathError('パスを解決できません');
      cur = parent;
      const r = realpathOrNull(cur);
      if (r !== null) { real = path.join(r, ...rest); break; }
      if (lstatOrNull(cur)) throw new PathError(`リンク先が存在しないシンボリックリンクを含みます: ${userPath}`);
    }
  }
  if (!isInside(root, real)) throw new PathError(`リポジトリの外を指しています（シンボリックリンク等）: ${userPath}`);

  const rel = path.relative(root, real).split(path.sep).join('/');
  if (write) {
    const first = rel.split('/')[0];
    const isGit = samePathCase(platform) ? first.toLowerCase() === '.git' : first === '.git';
    if (isGit) throw new PathError('.git ディレクトリ内には書き込めません');
    if (rel === '') throw new PathError('リポジトリのルート自体には書き込めません');
  }
  return { abs: real, rel: rel || '.', exists };
}

// ---------------------------------------------------------------- 秘密情報

const secrets = new Set();
function registerSecret(s) {
  if (typeof s === 'string' && s.length >= 8) secrets.add(s);
}
/** 登録済みの秘密情報（APIキーやプロキシのパスワード）を伏せ字にする */
function redact(text) {
  let s = String(text);
  for (const sec of secrets) {
    if (s.includes(sec)) s = s.split(sec).join('***');
  }
  // URLに埋め込まれた認証情報やキー
  s = s.replace(/(\/\/)[^/@\s:]+:[^/@\s]+@/g, '$1***:***@');
  s = s.replace(/([?&]key=)[^&\s]+/gi, '$1***');
  return s;
}

module.exports = {
  generateToken, tokenEquals, checkHost, checkOrigin, checkRequest, securityHeaders,
  resolveSafe, isInside, PathError, registerSecret, redact,
};
