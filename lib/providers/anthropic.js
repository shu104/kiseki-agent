'use strict';
// Anthropic Messages API（ストリーミング + tool use + プロンプトキャッシュ）
// 内部形式 ⇔ API形式の変換をここに閉じ込める。
const { request, parseSSE, errorFromResponse } = require('../http-client');
const { redact } = require('../security');
const { OAUTH_BETA } = require('../anthropic-cli');

const PROVIDER = 'anthropic';

// 会話の改変チェック（preserved thinking）を行うモデル。thinking の block_binding を送る
const BINDING_MODELS = /^claude-(fable-5-[12]|mythos-5-[12]|opus-5-5|sonnet-5-5|haiku-5-5)\b/;
// サーバ側フォールバック（拒否時に別モデルで再実行）を使えるモデル
const FALLBACK_MODELS = /^claude-(fable-5-[12]|opus-5-5|opus-5|sonnet-5-5)$/;

function modelProfile(model) {
  return {
    binding: BINDING_MODELS.test(model),
    fallbacks: FALLBACK_MODELS.test(model),
  };
}

// ---------------------------------------------------------------- 変換: 内部 → API

function toolsToApi(tools) {
  return tools.map((t, i) => {
    const out = { name: t.name, description: t.description, input_schema: t.input_schema, eager_input_streaming: true };
    if (i === tools.length - 1) out.cache_control = { type: 'ephemeral' };
    return out;
  });
}

/**
 * 内部メッセージ列 → Anthropic messages。
 * - tool_result は role:user の tool_result ブロック
 * - 同じ role が続いたらマージ
 * - Anthropic 由来の provider_block（thinking 等）はそのまま戻す。他プロバイダ由来は捨てる
 */
function messagesToApi(messages) {
  const out = [];
  const push = (role, blocks) => {
    if (!blocks.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) {
      // tool_result は user メッセージの先頭に来る必要がある
      if (role === 'user' && blocks.some((b) => b.type === 'tool_result')) {
        const results = blocks.filter((b) => b.type === 'tool_result');
        const others = blocks.filter((b) => b.type !== 'tool_result');
        const lastResults = last.content.filter((b) => b.type === 'tool_result');
        const lastOthers = last.content.filter((b) => b.type !== 'tool_result');
        last.content = [...lastResults, ...results, ...lastOthers, ...others];
      } else {
        last.content.push(...blocks);
      }
    } else {
      out.push({ role, content: blocks });
    }
  };

  for (const m of messages) {
    if (m.role === 'user') {
      push('user', m.content.filter((b) => b.type === 'text' && b.text).map((b) => ({ type: 'text', text: b.text })));
    } else if (m.role === 'assistant') {
      const blocks = [];
      for (const b of m.content) {
        if (b.type === 'text') {
          if (b.text) blocks.push({ type: 'text', text: b.text });
        } else if (b.type === 'tool_call') {
          blocks.push({ type: 'tool_use', id: b.id, name: b.name, input: b.input || {} });
        } else if (b.type === 'provider_block' && b.provider === PROVIDER) {
          blocks.push(b.block);
        }
      }
      // thinking などだけのメッセージは送らない
      if (blocks.some((b) => b.type === 'text' || b.type === 'tool_use')) push('assistant', blocks);
      else if (blocks.length) {
        // 中身のない assistant は省略（対応する tool_result も無いはず）
      }
    } else if (m.role === 'tool_result') {
      push('user', m.results.map((r) => ({
        type: 'tool_result',
        tool_use_id: r.toolCallId,
        content: r.content || '(empty)',
        ...(r.isError ? { is_error: true } : {}),
      })));
    }
  }
  if (out.length && out[0].role !== 'user') out.unshift({ role: 'user', content: [{ type: 'text', text: '(continue)' }] });
  // 会話の末尾ブロックにキャッシュのブレークポイントを置く
  const last = out[out.length - 1];
  if (last && last.role === 'user' && last.content.length) {
    const lb = last.content[last.content.length - 1];
    last.content[last.content.length - 1] = { ...lb, cache_control: { type: 'ephemeral' } };
  }
  return out;
}

function buildRequest({ config, system, messages, tools, authHeaders, extraBetas = [] }) {
  const prof = modelProfile(config.model);
  const body = {
    model: config.model,
    max_tokens: config.maxTokens,
    stream: true,
    system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
    tools: toolsToApi(tools),
    messages: messagesToApi(messages),
  };
  const betas = [...extraBetas];
  if (prof.binding) {
    // 古いツール結果を省略すると履歴が変わるため、該当する thinking ブロックは捨ててもらう
    body.thinking = { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } };
    betas.push('thinking-binding-controls-2026-08-01');
  }
  if (config.effort) body.output_config = { effort: config.effort };
  if (config.fallbacks && prof.fallbacks) {
    body.fallbacks = 'default';
    betas.push('server-side-fallback-2026-07-01');
  }
  const headers = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    ...(authHeaders || { 'x-api-key': config.apiKey }),
    'anthropic-version': config.version,
  };
  if (betas.length) headers['anthropic-beta'] = betas.join(',');
  return { url: `${config.baseUrl}/v1/messages`, headers, body };
}

// ---------------------------------------------------------------- 変換: ストリーム → 内部イベント

/**
 * Anthropic の SSE イベント列を内部イベントに変換する。
 * yield: {type:'text_delta',text} / {type:'tool_call',id,name,input} / {type:'provider_block',block}
 *        {type:'usage',...} / {type:'stop',reason} / {type:'model', model}
 */
async function* convertStream(sseEvents) {
  const blocks = new Map(); // index -> state
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let stopReason = null;
  let stopDetails = null;
  let sawStop = false;

  for await (const ev of sseEvents) {
    if (!ev.data || ev.data === '[DONE]') continue;
    let d;
    try { d = JSON.parse(ev.data); } catch { continue; }
    const type = d.type || ev.event;
    if (type === 'ping') continue;
    if (type === 'error') {
      const msg = d.error?.message || JSON.stringify(d.error || d);
      const err = new Error(redact(`Anthropic API エラー: ${d.error?.type || ''} ${msg}`.trim()));
      err.retryable = ['overloaded_error', 'api_error', 'rate_limit_error'].includes(d.error?.type);
      throw err;
    }
    if (type === 'message_start') {
      const u = d.message?.usage || {};
      usage.input = u.input_tokens || 0;
      usage.cacheRead = u.cache_read_input_tokens || 0;
      usage.cacheWrite = u.cache_creation_input_tokens || 0;
      usage.output = u.output_tokens || 0;
      if (d.message?.model) yield { type: 'model', model: d.message.model };
    } else if (type === 'content_block_start') {
      const cb = d.content_block || {};
      if (cb.type === 'text') {
        blocks.set(d.index, { kind: 'text' });
      } else if (cb.type === 'tool_use') {
        blocks.set(d.index, { kind: 'tool_use', id: cb.id, name: cb.name, json: '' });
      } else if (cb.type === 'thinking') {
        blocks.set(d.index, { kind: 'thinking', thinking: cb.thinking || '', signature: cb.signature || '' });
      } else if (cb.type === 'fallback') {
        // サーバ側フォールバックの境界。これより前の thinking / tool_use は無効（エージェント側で破棄）。
        // fallback ブロック自体は位置を保って送り返す必要がある
        blocks.set(d.index, { kind: 'raw', block: cb });
        yield { type: 'fallback' };
      } else {
        blocks.set(d.index, { kind: 'raw', block: cb });
      }
    } else if (type === 'content_block_delta') {
      const st = blocks.get(d.index);
      const delta = d.delta || {};
      if (!st) continue;
      if (delta.type === 'text_delta' && st.kind === 'text') {
        yield { type: 'text_delta', text: delta.text };
      } else if (delta.type === 'input_json_delta' && st.kind === 'tool_use') {
        st.json += delta.partial_json || '';
      } else if (delta.type === 'thinking_delta' && st.kind === 'thinking') {
        st.thinking += delta.thinking || '';
      } else if (delta.type === 'signature_delta' && st.kind === 'thinking') {
        st.signature += delta.signature || '';
      }
    } else if (type === 'content_block_stop') {
      const st = blocks.get(d.index);
      if (!st) continue;
      if (st.kind === 'tool_use') {
        let input;
        let invalid = null;
        try { input = st.json.trim() ? JSON.parse(st.json) : {}; } catch (e) { invalid = st.json; }
        yield { type: 'tool_call', id: st.id, name: st.name, input: invalid === null ? input : {}, invalidJson: invalid };
      } else if (st.kind === 'thinking') {
        yield { type: 'provider_block', block: { type: 'thinking', thinking: st.thinking, signature: st.signature } };
      } else if (st.kind === 'raw') {
        yield { type: 'provider_block', block: st.block };
      }
    } else if (type === 'message_delta') {
      if (d.delta?.stop_reason) stopReason = d.delta.stop_reason;
      if (d.delta?.stop_details) stopDetails = d.delta.stop_details;
      const u = d.usage || {};
      if (u.output_tokens !== undefined) usage.output = u.output_tokens;
      if (u.input_tokens) usage.input = u.input_tokens;
      if (u.cache_read_input_tokens) usage.cacheRead = u.cache_read_input_tokens;
      if (u.cache_creation_input_tokens) usage.cacheWrite = u.cache_creation_input_tokens;
    } else if (type === 'message_stop') {
      sawStop = true;
    }
  }
  yield { type: 'usage', ...usage };
  if (!sawStop && !stopReason) {
    const err = new Error('Anthropic の応答が途中で切れました');
    err.retryable = true;
    throw err;
  }
  yield { type: 'stop', reason: mapStopReason(stopReason), raw: stopReason, details: stopDetails };
}

function mapStopReason(r) {
  switch (r) {
    case 'end_turn': case 'stop_sequence': return 'end';
    case 'tool_use': return 'tool_use';
    case 'max_tokens': return 'max_tokens';
    case 'refusal': return 'refusal';
    case 'pause_turn': return 'pause';
    default: return r || 'end';
  }
}

// ---------------------------------------------------------------- プロバイダ

/**
 * 認証方式:
 * - api_key: x-api-key
 * - oauth: Anthropic CLI（ant）でログインしたプロファイルのアクセストークン（Authorization: Bearer）
 */
function createAnthropicAuth(config) {
  if (config.auth === 'oauth') {
    const cli = config.cli;
    if (!cli || !cli.installed) return { error: 'Anthropic CLI（ant）が見つかりません' };
    const profile = config.profile || '';
    return {
      kind: 'oauth',
      label: `Claude Console にログイン${profile ? `（${profile}）` : ''}`,
      betas: [OAUTH_BETA],
      async headers() { return { authorization: `Bearer ${await cli.getAccessToken(profile)}` }; },
      invalidate: () => cli.invalidate(profile),
    };
  }
  if (config.apiKey) {
    return { kind: 'api_key', label: config.keySource === 'stored' ? 'API キー（画面で設定）' : 'API キー', betas: [], headers: async () => ({ 'x-api-key': config.apiKey }), invalidate: () => {} };
  }
  return { error: config.unavailableReason || 'ログインしていません（API キーも未設定です）' };
}

function createAnthropicProvider(config, { auth = createAnthropicAuth(config) } = {}) {
  return {
    id: PROVIDER,
    label: 'Claude',
    model: config.model,
    available: !auth.error,
    authLabel: auth.error ? '' : auth.label,
    unavailableReason: auth.error || '',
    auth,
    async *stream({ system, messages, tools, signal }) {
      let attempt = 0;
      let reauthed = false;
      for (;;) {
        const authHeaders = await auth.headers(signal);
        const { url, headers, body } = buildRequest({ config, system, messages, tools, authHeaders, extraBetas: auth.betas });
        const res = await request(url, { headers, body, signal });
        if (res.statusCode >= 200 && res.statusCode < 300) {
          yield* convertStream(parseSSE(res));
          return;
        }
        const err = await errorFromResponse(res, 'Anthropic');
        if (res.statusCode === 401 && auth.kind === 'oauth' && !reauthed) {
          reauthed = true;
          auth.invalidate();
          continue;
        }
        const retryable = [408, 429, 500, 502, 503, 504, 529].includes(res.statusCode) && res.headers['x-should-retry'] !== 'false';
        if (retryable && attempt < 2) {
          attempt++;
          const wait = Math.min(30, Number(res.headers['retry-after']) || 2 ** attempt * 2) * 1000;
          yield { type: 'notice', text: `Anthropic API が混雑しています（HTTP ${res.statusCode}）。${Math.round(wait / 1000)} 秒後に再試行します…` };
          await sleep(wait, signal);
          continue;
        }
        throw err;
      }
    },
  };
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('中断されました'), { name: 'AbortError' })); }, { once: true });
  });
}

module.exports = { createAnthropicProvider, createAnthropicAuth, messagesToApi, toolsToApi, buildRequest, convertStream, modelProfile, sleep };
