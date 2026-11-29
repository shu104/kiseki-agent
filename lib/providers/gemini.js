'use strict';
// Google Gemini API（streamGenerateContent?alt=sse + function calling）
// 内部形式 ⇔ API形式の変換をここに閉じ込める。
const crypto = require('node:crypto');
const { request, parseSSE, errorFromResponse } = require('../http-client');
const { redact } = require('../security');
const { toolsToGemini } = require('./schema');
const { sleep } = require('./anthropic');
const { loadServiceAccount, ServiceAccountAuth, DEFAULT_SCOPES } = require('../google-auth');
const { GoogleUserAuth } = require('../google-oauth');

const PROVIDER = 'gemini';
// 他プロバイダが作った関数呼び出しには thoughtSignature がない。
// 新しいモデルは署名を検証するため、検証をスキップさせるダミー値を付ける。
// これで拒否された場合は、他プロバイダ由来のやり取りをテキストに変換して再送する。
const DUMMY_SIGNATURE = 'skip_thought_signature_validator';

function newCallId() {
  return 'gm_' + crypto.randomBytes(9).toString('base64url').replace(/-/g, 'x');
}

// ---------------------------------------------------------------- 変換: 内部 → API

function stringifyArgs(input) {
  try { return JSON.stringify(input); } catch { return '{}'; }
}

/**
 * 内部メッセージ列 → Gemini contents。
 * @param {'dummy'|'text'} foreignMode 他プロバイダ由来のツール呼び出しの扱い
 */
function messagesToGemini(messages, { foreignMode = 'dummy' } = {}) {
  // ツール呼び出しIDごとの由来を把握
  const calls = new Map();
  for (const m of messages) {
    if (m.role !== 'assistant') continue;
    for (const b of m.content) {
      if (b.type === 'tool_call') {
        calls.set(b.id, { name: b.name, native: m.provider === PROVIDER, hasId: !!b.meta?.gemini?.hasId });
      }
    }
  }

  const contents = [];
  const push = (role, parts) => {
    if (!parts.length) return;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };

  for (const m of messages) {
    if (m.role === 'user') {
      push('user', m.content.filter((b) => b.type === 'text' && b.text).map((b) => ({ text: b.text })));
    } else if (m.role === 'assistant') {
      const native = m.provider === PROVIDER;
      const parts = [];
      let firstForeignCall = true;
      for (const b of m.content) {
        if (b.type === 'text') {
          const sig = native ? b.meta?.gemini?.thoughtSignature : undefined;
          if (b.text || sig) parts.push({ text: b.text || '', ...(sig ? { thoughtSignature: sig } : {}) });
        } else if (b.type === 'tool_call') {
          if (native) {
            const fc = { name: b.name, args: b.input || {} };
            if (b.meta?.gemini?.hasId) fc.id = b.id;
            const part = { functionCall: fc };
            if (b.meta?.gemini?.thoughtSignature) part.thoughtSignature = b.meta.gemini.thoughtSignature;
            parts.push(part);
          } else if (foreignMode === 'text') {
            parts.push({ text: `[ツール呼び出し ${b.name} ${stringifyArgs(b.input)}]` });
          } else {
            const part = { functionCall: { name: b.name, args: b.input || {} } };
            if (firstForeignCall) part.thoughtSignature = DUMMY_SIGNATURE;
            firstForeignCall = false;
            parts.push(part);
          }
        }
        // provider_block（Anthropic の thinking など）は Gemini には送らない
      }
      push('model', parts);
    } else if (m.role === 'tool_result') {
      const parts = [];
      for (const r of m.results) {
        const info = calls.get(r.toolCallId) || { name: r.name, native: false, hasId: false };
        if (!info.native && foreignMode === 'text') {
          parts.push({ text: `[ツール結果 ${info.name}${r.isError ? '（エラー）' : ''}]\n${r.content}` });
        } else {
          const fr = { name: info.name || r.name, response: r.isError ? { error: r.content } : { result: r.content } };
          if (info.hasId) fr.id = r.toolCallId;
          parts.push({ functionResponse: fr });
        }
      }
      push('user', parts);
    }
  }
  if (contents.length && contents[0].role !== 'user') contents.unshift({ role: 'user', parts: [{ text: '(continue)' }] });
  return contents;
}

function normalizeModel(model) {
  return model.replace(/^models\//, '');
}

function buildRequest({ config, system, messages, tools, foreignMode, authHeaders }) {
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: messagesToGemini(messages, { foreignMode }),
    tools: toolsToGemini(tools),
    toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
    generationConfig: { maxOutputTokens: config.maxTokens },
  };
  const url = `${config.baseUrl}/v1beta/models/${encodeURIComponent(normalizeModel(config.model))}:streamGenerateContent?alt=sse`;
  const headers = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    // 認証情報はヘッダーで送り、URLには入れない
    ...(authHeaders || { 'x-goog-api-key': config.apiKey }),
  };
  return { url, headers, body };
}

// ---------------------------------------------------------------- 変換: ストリーム → 内部イベント

const REFUSAL_REASONS = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'LANGUAGE', 'IMAGE_SAFETY']);

async function* convertStream(sseEvents) {
  let finishReason = null;
  let usageMeta = null;
  let sawToolCall = false;
  let blockReason = null;
  let finishMessage = '';

  for await (const ev of sseEvents) {
    if (!ev.data || ev.data === '[DONE]') continue;
    let d;
    try { d = JSON.parse(ev.data); } catch { continue; }
    if (d.error) {
      const err = new Error(redact(`Gemini API エラー: ${d.error.message || JSON.stringify(d.error)}`));
      err.retryable = [429, 500, 503].includes(d.error.code);
      throw err;
    }
    if (d.usageMetadata) usageMeta = d.usageMetadata;
    if (d.modelVersion) yield { type: 'model', model: d.modelVersion };
    if (d.promptFeedback?.blockReason) blockReason = d.promptFeedback.blockReason;
    const cand = d.candidates && d.candidates[0];
    if (!cand) continue;
    if (cand.finishReason) finishReason = cand.finishReason;
    if (cand.finishMessage) finishMessage = cand.finishMessage;
    for (const part of cand.content?.parts || []) {
      if (part.thought === true) {
        // 思考の要約は表示しない。署名だけは保持
        if (part.thoughtSignature) yield { type: 'text_signature', signature: part.thoughtSignature };
        continue;
      }
      if (part.functionCall) {
        sawToolCall = true;
        const fc = part.functionCall;
        const meta = { gemini: { hasId: !!fc.id } };
        if (part.thoughtSignature) meta.gemini.thoughtSignature = part.thoughtSignature;
        yield { type: 'tool_call', id: fc.id || newCallId(), name: fc.name, input: fc.args || {}, meta };
        continue;
      }
      if (typeof part.text === 'string' && part.text) yield { type: 'text_delta', text: part.text };
      if (part.thoughtSignature) yield { type: 'text_signature', signature: part.thoughtSignature };
    }
  }

  const u = usageMeta || {};
  const cached = u.cachedContentTokenCount || 0;
  yield {
    type: 'usage',
    input: Math.max(0, (u.promptTokenCount || 0) - cached) + (u.toolUsePromptTokenCount || 0),
    output: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0),
    cacheRead: cached,
    cacheWrite: 0,
  };
  if (blockReason) {
    yield { type: 'stop', reason: 'refusal', raw: blockReason, details: { explanation: `入力がブロックされました (${blockReason})` } };
    return;
  }
  let reason;
  if (sawToolCall) reason = 'tool_use';
  else if (!finishReason || finishReason === 'STOP') reason = 'end';
  else if (finishReason === 'MAX_TOKENS') reason = 'max_tokens';
  else if (REFUSAL_REASONS.has(finishReason)) reason = 'refusal';
  else if (finishReason === 'MALFORMED_FUNCTION_CALL' || finishReason === 'UNEXPECTED_TOOL_CALL') reason = 'malformed_tool_call';
  else reason = String(finishReason).toLowerCase();
  if (!finishReason && !sawToolCall && !usageMeta) {
    const err = new Error('Gemini の応答が空、または途中で切れました');
    err.retryable = true;
    throw err;
  }
  yield { type: 'stop', reason, raw: finishReason, details: finishMessage ? { explanation: finishMessage } : null };
}

// ---------------------------------------------------------------- プロバイダ

/**
 * 認証方式ごとのヘッダーを作る。
 * - api_key: x-goog-api-key
 * - service_account: サービスアカウントで取得した OAuth アクセストークン（Authorization: Bearer）
 * - oauth: Google アカウントでログインして得たアクセストークン（Authorization: Bearer）
 */
function createAuth(config) {
  const quota = () => (config.quotaProject ? { 'x-goog-user-project': config.quotaProject } : {});
  if (config.auth === 'oauth') {
    const o = config.oauth || {};
    if (!o.clientId) return { error: 'Google の OAuth クライアント ID が未設定です' };
    if (!o.refreshToken) return { error: 'Google にログインしていません' };
    const user = o.userAuth || new GoogleUserAuth({ clientId: o.clientId, clientSecret: o.clientSecret, refreshToken: o.refreshToken, email: o.email });
    return {
      kind: 'oauth',
      label: `Google アカウント${o.email ? `（${o.email}）` : ''}`,
      async headers(signal) {
        return { authorization: `Bearer ${await user.getAccessToken(signal)}`, ...quota() };
      },
      invalidate: () => user.invalidate(),
      user,
    };
  }
  if (config.auth === 'service_account') {
    if (!config.serviceAccountFile) {
      return { error: 'サービスアカウントのキーファイル（GEMINI_SERVICE_ACCOUNT_FILE または GOOGLE_APPLICATION_CREDENTIALS）が未設定です' };
    }
    let sa;
    try { sa = new ServiceAccountAuth({ credentials: loadServiceAccount(config.serviceAccountFile), scopes: config.oauthScopes && config.oauthScopes.length ? config.oauthScopes : DEFAULT_SCOPES }); } catch (e) { return { error: e.message }; }
    return {
      kind: 'service_account',
      label: `サービスアカウント（${sa.email}）`,
      async headers(signal) {
        const token = await sa.getAccessToken(signal);
        return { authorization: `Bearer ${token}`, ...quota() };
      },
      invalidate: () => sa.invalidate(),
      sa,
    };
  }
  if (config.auth === 'api_key' && config.apiKey) {
    return { kind: 'api_key', label: config.keySource === 'stored' ? 'API キー（画面で設定）' : 'API キー', headers: async () => ({ 'x-goog-api-key': config.apiKey }), invalidate: () => {} };
  }
  return { error: config.unavailableReason || 'ログインしていません（API キーも未設定です）' };
}

function createGeminiProvider(config, { auth = createAuth(config) } = {}) {
  let foreignMode = 'dummy';
  const available = !auth.error && !!config.model;
  return {
    id: PROVIDER,
    label: 'Gemini',
    model: config.model,
    available,
    authLabel: auth.error ? '' : auth.label,
    unavailableReason: auth.error || (!config.model ? 'モデルが未設定です（画面の認証設定か GEMINI_MODEL で指定）' : ''),
    auth,
    async *stream({ system, messages, tools, signal }) {
      let attempt = 0;
      let switchedMode = false;
      let reauthed = false;
      for (;;) {
        const authHeaders = await auth.headers(signal);
        const { url, headers, body } = buildRequest({ config, system, messages, tools, foreignMode, authHeaders });
        const res = await request(url, { headers, body, signal });
        if (res.statusCode >= 200 && res.statusCode < 300) {
          yield* convertStream(parseSSE(res));
          return;
        }
        const err = await errorFromResponse(res, 'Gemini');
        // トークンが失効・取り消された場合は取り直して1回だけ再試行
        if (res.statusCode === 401 && (auth.kind === 'service_account' || auth.kind === 'oauth') && !reauthed) {
          reauthed = true;
          auth.invalidate();
          continue;
        }
        if (res.statusCode === 403 && auth.kind === 'service_account') {
          err.message += '（サービスアカウントの権限、プロジェクトで Generative Language API が有効か、GEMINI_OAUTH_SCOPES を確認してください）';
        } else if (res.statusCode === 403 && auth.kind === 'oauth') {
          err.message += '（認証設定の「プロジェクト ID」に、Generative Language API を有効にした Google Cloud プロジェクトを指定してください）';
        }
        const hasForeign = messages.some((m) => m.role === 'assistant' && m.provider !== PROVIDER && m.content.some((b) => b.type === 'tool_call'));
        if (res.statusCode === 400 && hasForeign && foreignMode === 'dummy' && !switchedMode && /signature|function ?call|function ?response/i.test(err.message)) {
          foreignMode = 'text';
          switchedMode = true;
          yield { type: 'notice', text: '別プロバイダでのツール履歴をテキストに変換して再送します…' };
          continue;
        }
        if ([429, 500, 502, 503, 504].includes(res.statusCode) && attempt < 2) {
          attempt++;
          const wait = Math.min(30, Number(res.headers['retry-after']) || 2 ** attempt * 2) * 1000;
          yield { type: 'notice', text: `Gemini API が混雑しています（HTTP ${res.statusCode}）。${Math.round(wait / 1000)} 秒後に再試行します…` };
          await sleep(wait, signal);
          continue;
        }
        throw err;
      }
    },
  };
}

module.exports = { createGeminiProvider, createAuth, messagesToGemini, buildRequest, convertStream, DUMMY_SIGNATURE };
