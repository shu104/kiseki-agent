#!/usr/bin/env node
'use strict';
// Kiseki — ブラウザから操作するローカルAIコーディングエージェント
// 使い方: node server.js --repo <リポジトリのパス> [--port 3000]
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { loadConfig } = require('./lib/config');
const { generateToken, checkRequest, checkHost, securityHeaders, registerSecret, redact } = require('./lib/security');
const { createProviders } = require('./lib/providers');
const { Agent } = require('./lib/agent');

const MAX_BODY = 32 * 1024 * 1024;
const INDEX_PATH = path.join(__dirname, 'public', 'index.html');

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    ...securityHeaders(null),
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('リクエストが大きすぎます'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        const v = text ? JSON.parse(text) : {};
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
        resolve(v);
      } catch {
        reject(Object.assign(new Error('JSON が不正です'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

/**
 * HTTP サーバを作る（listen はしない）。テストからも使う。
 */
function createApp({ config, token, providers, agent, log = () => {} }) {
  let indexTemplate = null;
  const loadIndex = () => {
    if (indexTemplate === null || process.env.KISEKI_DEV) indexTemplate = fs.readFileSync(INDEX_PATH, 'utf8');
    return indexTemplate;
  };

  async function handleApi(req, res, pathname, url) {
    const m = req.method;
    if (m === 'GET' && pathname === '/api/config') {
      return sendJson(res, 200, {
        app: 'Kiseki',
        repoName: path.basename(config.repoRoot),
        platform: process.platform,
        shell: config.agent.shell,
        providers: providers.publicInfo(),
      });
    }
    if (m === 'GET' && pathname === '/api/usage') {
      const id = url.searchParams.get('conversationId');
      let session = null;
      try { session = id ? agent.getSession(id) : null; } catch { session = null; }
      return sendJson(res, 200, agent.usageSnapshot(session));
    }
    if (m !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
    const body = await readJsonBody(req);

    switch (pathname) {
      case '/api/chat':
        return handleChat(req, res, body);
      case '/api/approve': {
        const okv = agent.answerApproval(String(body.approvalId || ''), body.decision, body.reason);
        return sendJson(res, okv ? 200 : 404, okv ? { ok: true } : { error: '承認待ちが見つかりません' });
      }
      case '/api/settings':
        agent.setAutoApprove(body.conversationId, !!body.autoApproveEdits);
        return sendJson(res, 200, { ok: true });
      case '/api/stop':
        agent.stop(body.conversationId);
        return sendJson(res, 200, { ok: true });
      case '/api/reset':
        agent.reset(body.conversationId);
        return sendJson(res, 200, { ok: true });
      default:
        return sendJson(res, 404, { error: 'not found' });
    }
  }

  async function handleChat(req, res, body) {
    // 実行可否のチェックは run 内で例外として投げられるので、SSE 開始前に軽く検証
    const provider = providers.get(body.provider);
    if (!provider) return sendJson(res, 400, { error: '不明なプロバイダです' });
    if (!provider.available) return sendJson(res, 400, { error: `${provider.label} は利用できません` });
    const session = agent.getSession(body.conversationId, { create: true });
    if (session.controller) return sendJson(res, 409, { error: 'この会話は実行中です' });
    if (typeof body.autoApproveEdits === 'boolean') session.autoApproveEdits = body.autoApproveEdits;

    res.writeHead(200, {
      ...securityHeaders(null),
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    let closed = false;
    const emit = (event, data) => {
      if (closed) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const heartbeat = setInterval(() => { if (!closed) res.write(': ping\n\n'); }, 15000);
    let finished = false;
    res.on('close', () => {
      closed = true;
      clearInterval(heartbeat);
      // ブラウザが切断したら実行も止める（承認待ちも破棄される）
      if (!finished) agent.stop(body.conversationId);
    });
    try {
      await agent.run({
        conversationId: body.conversationId,
        text: body.message,
        providerId: body.provider,
        history: body.history,
      }, emit);
    } catch (e) {
      emit('error', { message: redact(e.message) });
      emit('done', {});
    } finally {
      finished = true;
      clearInterval(heartbeat);
      if (!closed) res.end();
    }
  }

  return http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
    } catch {
      res.writeHead(400).end();
      return;
    }
    const pathname = url.pathname;
    const started = Date.now();
    res.on('finish', () => log(`${req.method} ${pathname} ${res.statusCode} ${Date.now() - started}ms`));

    try {
      if (pathname === '/favicon.ico') {
        if (!checkHost(req.headers.host, config.port)) { res.writeHead(403).end(); return; }
        res.writeHead(204, securityHeaders(null)).end();
        return;
      }
      const isApi = pathname.startsWith('/api/');
      if (!isApi && pathname !== '/') return sendJson(res, 404, { error: 'not found' });

      const check = checkRequest(req, { port: config.port, token, pathname, query: url.searchParams });
      if (!check.ok) return sendJson(res, check.status, { error: check.reason });

      if (isApi) return await handleApi(req, res, pathname, url);

      if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'method not allowed' });
      const nonce = crypto.randomBytes(18).toString('base64');
      const html = loadIndex().replace(/__NONCE__/g, nonce);
      res.writeHead(200, {
        ...securityHeaders(nonce),
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(html),
      });
      res.end(req.method === 'HEAD' ? undefined : html);
    } catch (e) {
      const status = e.status || 500;
      if (status >= 500) log(`エラー: ${redact(e.stack || e.message)}`);
      if (!res.headersSent) sendJson(res, status, { error: redact(e.message) });
      else res.end();
    }
  });
}

function main() {
  let config;
  try {
    config = loadConfig();
  } catch (e) {
    console.error(`エラー: ${e.message}`);
    console.error('使い方: node server.js --repo <リポジトリのパス> [--port 3000]');
    process.exit(1);
  }
  if (config.help) {
    console.log('使い方: node server.js --repo <リポジトリのパス> [--port 3000]');
    return;
  }
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 18) {
    console.error('Node.js 18 以上が必要です');
    process.exit(1);
  }
  registerSecret(config.anthropic.apiKey);
  registerSecret(config.gemini.apiKey);

  const token = generateToken();
  const providers = createProviders(config);
  const agent = new Agent({ config, providers });
  const server = createApp({ config, token, providers, agent, log: (s) => console.log(`[${new Date().toLocaleTimeString()}] ${s}`) });

  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') console.error(`ポート ${config.port} は使用中です。--port で別のポートを指定してください。`);
    else console.error(`サーバエラー: ${redact(e.message)}`);
    process.exit(1);
  });
  // 127.0.0.1 にだけバインドする（外部から接続させない）
  server.listen(config.port, '127.0.0.1', () => {
    const avail = providers.publicInfo().map((p) => `${p.label}: ${p.available ? `利用可（${p.model}${p.auth ? ` / ${p.auth}` : ''}）` : `利用不可（${p.reason}）`}`);
    console.log('');
    console.log('  Kiseki を起動しました');
    console.log(`  リポジトリ: ${config.repoRoot}`);
    console.log(`  シェル:     ${config.agent.shell}`);
    for (const a of avail) console.log(`  ${a}`);
    console.log('');
    console.log('  ブラウザで次のURLを開いてください（URLは他人に教えないでください）:');
    console.log(`  http://127.0.0.1:${config.port}/?token=${token}`);
    console.log('');
    if (!providers.list().some((p) => p.available)) {
      console.log('  ※ 利用できるプロバイダがありません。ANTHROPIC_API_KEY、または Gemini の認証情報（GEMINI_API_KEY かサービスアカウントのキーファイル）と GEMINI_MODEL を設定してください。');
    }
  });

  const shutdown = () => {
    for (const s of agent.sessions.values()) if (s.controller) s.controller.abort();
    server.close();
    setTimeout(() => process.exit(0), 300).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) main();

module.exports = { createApp };
