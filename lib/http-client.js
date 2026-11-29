'use strict';
// 上流API（Anthropic / Gemini）への共通HTTPS接続。
// - HTTPS_PROXY / HTTP_PROXY / NO_PROXY を解釈し、プロキシ経由なら HTTP CONNECT トンネルを張る
// - ストリーミングで受信し、SSE をイベント単位に分解する
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const { redact, registerSecret } = require('./security');

// ---------------------------------------------------------------- プロキシ判定

function envGet(env, name) {
  return env[name] || env[name.toLowerCase()] || '';
}

function normalizeHost(h) {
  return String(h || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

/** NO_PROXY に該当するか。'*'、'.example.com'、'example.com'、'host:port' に対応 */
function shouldBypassProxy(hostname, port, noProxy) {
  if (!noProxy) return false;
  const host = normalizeHost(hostname);
  for (let entry of String(noProxy).split(/[,\s]+/)) {
    entry = entry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    let entryPort = null;
    const pm = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(entry);
    if (pm) {
      entry = pm[1];
      entryPort = Number(pm[2]);
    }
    if (entryPort !== null && entryPort !== Number(port)) continue;
    entry = normalizeHost(entry.replace(/^\*\./, '.'));
    if (entry.startsWith('.')) {
      if (host === entry.slice(1) || host.endsWith(entry)) return true;
    } else if (host === entry || host.endsWith('.' + entry)) {
      return true;
    }
  }
  return false;
}

/** 接続先URLに使うプロキシURL（なければ null） */
function getProxyForUrl(targetUrl, env = process.env) {
  const u = new URL(targetUrl);
  const isHttps = u.protocol === 'https:';
  const proxy = isHttps
    ? (envGet(env, 'HTTPS_PROXY') || envGet(env, 'HTTP_PROXY'))
    : envGet(env, 'HTTP_PROXY');
  if (!proxy) return null;
  const port = u.port || (isHttps ? 443 : 80);
  if (shouldBypassProxy(u.hostname, port, envGet(env, 'NO_PROXY'))) return null;
  const p = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(proxy) ? proxy : `http://${proxy}`);
  if (p.protocol !== 'http:' && p.protocol !== 'https:') {
    throw new Error(`未対応のプロキシ方式です: ${p.protocol}（http:// または https:// を指定してください）`);
  }
  if (p.password) registerSecret(decodeURIComponent(p.password));
  return p;
}

// ---------------------------------------------------------------- CONNECT トンネル

function proxyAuthHeader(p) {
  if (!p.username && !p.password) return null;
  const cred = `${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`;
  return 'Basic ' + Buffer.from(cred).toString('base64');
}

/** プロキシに CONNECT し、トンネル上で TLS 接続した socket を返す */
function connectThroughProxy(proxyUrl, host, port, { signal, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const isHttpsProxy = proxyUrl.protocol === 'https:';
    const headers = { Host: `${host}:${port}` };
    const auth = proxyAuthHeader(proxyUrl);
    if (auth) headers['Proxy-Authorization'] = auth;
    const req = (isHttpsProxy ? https : http).request({
      host: proxyUrl.hostname.replace(/^\[|\]$/g, ''),
      port: Number(proxyUrl.port) || (isHttpsProxy ? 443 : 80),
      method: 'CONNECT',
      path: `${host}:${port}`,
      headers,
      agent: false,
      servername: isHttpsProxy ? proxyUrl.hostname : undefined,
    });
    let done = false;
    const fail = (err) => {
      if (done) return;
      done = true;
      cleanup();
      req.destroy();
      reject(err);
    };
    const onAbort = () => fail(abortError());
    const timer = setTimeout(() => fail(new Error('プロキシへの接続がタイムアウトしました')), timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    if (signal) {
      if (signal.aborted) return fail(abortError());
      signal.addEventListener('abort', onAbort, { once: true });
    }
    req.on('error', (e) => fail(new Error(`プロキシ接続エラー: ${redact(e.message)}`)));
    req.on('connect', (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        return fail(new Error(`プロキシが CONNECT を拒否しました (HTTP ${res.statusCode})`));
      }
      if (head && head.length) socket.unshift(head);
      const tlsSock = tls.connect({ socket, servername: host, ALPNProtocols: ['http/1.1'] });
      tlsSock.once('close', () => socket.destroy());
      tlsSock.rawSocket = socket;
      tlsSock.once('secureConnect', () => {
        if (done) return tlsSock.destroy();
        done = true;
        cleanup();
        resolve(tlsSock);
      });
      tlsSock.once('error', (e) => fail(new Error(`TLS エラー（プロキシ経由）: ${e.message}`)));
    });
    req.end();
  });
}

function abortError() {
  const e = new Error('中断されました');
  e.name = 'AbortError';
  return e;
}

// ---------------------------------------------------------------- リクエスト

/**
 * HTTPS リクエストを送り、レスポンス（ストリーム）を返す。
 * @returns {Promise<http.IncomingMessage>}
 */
async function request(url, { method = 'POST', headers = {}, body, signal, idleTimeoutMs = 300000, env = process.env } = {}) {
  const u = new URL(url);
  if (u.protocol !== 'https:') throw new Error('https のURLのみ対応しています');
  const port = Number(u.port) || 443;
  const proxy = getProxyForUrl(url, env);
  let socket = null;
  if (proxy) socket = await connectThroughProxy(proxy, u.hostname, port, { signal });

  const payload = body === undefined ? undefined : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const opts = {
    method,
    host: u.hostname,
    port,
    path: u.pathname + u.search,
    headers: { ...headers, Host: u.host, ...(payload ? { 'Content-Length': payload.length } : {}) },
    agent: false,
    servername: u.hostname,
  };
  if (socket) opts.createConnection = () => socket;

  return new Promise((resolve, reject) => {
    const req = https.request(opts, (res) => {
      res.setTimeout(idleTimeoutMs, () => res.destroy(new Error('応答が途絶えました（タイムアウト）')));
      // 1リクエスト1接続（agent なし）なので、読み終えたら接続を閉じる
      const closeSocket = () => {
        if (res.socket && !res.socket.destroyed) res.socket.destroy();
        if (socket) { socket.destroy(); if (socket.rawSocket) socket.rawSocket.destroy(); }
      };
      res.once('end', closeSocket);
      res.once('close', closeSocket);
      resolve(res);
    });
    req.setTimeout(idleTimeoutMs, () => req.destroy(new Error('接続がタイムアウトしました')));
    req.on('error', (e) => {
      if (socket) { socket.destroy(); if (socket.rawSocket) socket.rawSocket.destroy(); }
      reject(e.name === 'AbortError' ? e : new Error(`接続エラー: ${redact(e.message)}`));
    });
    if (signal) {
      if (signal.aborted) { req.destroy(abortError()); return; }
      signal.addEventListener('abort', () => req.destroy(abortError()), { once: true });
    }
    if (payload) req.write(payload);
    req.end();
  });
}

async function readText(res, limit = 1024 * 1024) {
  res.setEncoding('utf8');
  let s = '';
  for await (const chunk of res) {
    s += chunk;
    if (s.length > limit) { res.destroy(); break; }
  }
  return s;
}

/**
 * SSE ストリームをイベントに分解する。
 * @yields {{event:string, data:string}}
 */
async function* parseSSE(stream) {
  if (typeof stream.setEncoding === 'function') stream.setEncoding('utf8');
  const decoder = new TextDecoder();
  let buf = '';
  let event = '';
  let data = [];
  const flushLine = function* (line) {
    if (line === '') {
      if (data.length) yield { event: event || 'message', data: data.join('\n') };
      event = '';
      data = [];
      return;
    }
    if (line.startsWith(':')) return;
    const idx = line.indexOf(':');
    const field = idx === -1 ? line : line.slice(0, idx);
    let value = idx === -1 ? '' : line.slice(idx + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  };
  for await (const chunk of stream) {
    buf += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let m;
    const re = /\r\n|\r|\n/g;
    let last = 0;
    while ((m = re.exec(buf)) !== null) {
      // 末尾の \r は次のチャンクの \n と対かもしれないので保留
      if (m[0] === '\r' && m.index === buf.length - 1) break;
      yield* flushLine(buf.slice(last, m.index));
      last = m.index + m[0].length;
    }
    buf = buf.slice(last);
  }
  if (buf) yield* flushLine(buf);
  yield* flushLine('');
}

/** エラー応答の本文から分かりやすいメッセージを作る（秘密情報は伏せる） */
async function errorFromResponse(res, label) {
  let text = '';
  try { text = await readText(res, 64 * 1024); } catch { /* ignore */ }
  let msg = text;
  try {
    const j = JSON.parse(text);
    const e = Array.isArray(j) ? j[0]?.error : j.error;
    if (e) msg = e.message || JSON.stringify(e);
  } catch { /* not json */ }
  const err = new Error(redact(`${label} API エラー (HTTP ${res.statusCode}): ${String(msg).slice(0, 2000)}`));
  err.status = res.statusCode;
  err.retryAfter = res.headers['retry-after'];
  return err;
}

module.exports = { request, parseSSE, readText, errorFromResponse, getProxyForUrl, shouldBypassProxy, abortError };
