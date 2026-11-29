'use strict';
// エージェントループ: 「AIに依頼 → ツール実行 → 結果を返す」をツール呼び出しがなくなるまで繰り返す。
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TOOL_DEFINITIONS, prepareToolCall, buildTree } = require('./tools');
const { redact } = require('./security');

const KEEP_RECENT_MESSAGES = 6;
const UI_RESULT_CHARS = 20000;

// ---------------------------------------------------------------- トークン見積もり

const estCache = new WeakMap();
function estimateStringTokens(s) {
  if (!s) return 0;
  let ascii = 0, other = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) < 128) ascii++; else other++;
  }
  // 英数字はおよそ4文字で1トークン、日本語などは1文字1トークン程度（安全側）
  return Math.ceil(ascii / 3.5 + other * 1.1);
}
function estimateMessageTokens(m) {
  if (estCache.has(m)) return estCache.get(m);
  let n = 4;
  if (m.role === 'tool_result') {
    for (const r of m.results) n += estimateStringTokens(r.content) + 10;
  } else {
    for (const b of m.content) {
      if (b.type === 'text') n += estimateStringTokens(b.text);
      else if (b.type === 'tool_call') n += estimateStringTokens(JSON.stringify(b.input || {})) + 20;
      else if (b.type === 'provider_block') n += estimateStringTokens(b.block?.thinking || '') + 50;
    }
  }
  estCache.set(m, n);
  return n;
}

// ---------------------------------------------------------------- 古いツール結果の省略

const elideCache = new WeakMap();
function elideMessage(m) {
  if (elideCache.has(m)) return elideCache.get(m);
  let out = m;
  if (m.role === 'tool_result') {
    out = {
      ...m,
      results: m.results.map((r) => (r.content.length > 300
        ? { ...r, content: `［省略: 会話が長くなったため古いツール結果（${r.content.length} 文字）を省略しました。必要なら再度取得してください］` }
        : r)),
    };
  } else if (m.role === 'assistant') {
    out = {
      ...m,
      content: m.content.map((b) => {
        if (b.type !== 'tool_call' || !b.input) return b;
        let changed = false;
        const input = {};
        for (const [k, v] of Object.entries(b.input)) {
          if (typeof v === 'string' && v.length > 800) { input[k] = `［省略: ${v.length} 文字］`; changed = true; } else input[k] = v;
        }
        return changed ? { ...b, input } : b;
      }),
    };
  }
  elideCache.set(m, out);
  return out;
}

/**
 * 送信用の履歴を作る。上限の75%を超えたら、古いものから順にツール結果を省略し50%まで下げる。
 * 省略の境界はセッションに保存し、毎回同じ内容を送る（キャッシュが効くように）。
 */
function buildView(session, limitTokens) {
  const h = session.history;
  const sysTokens = estimateStringTokens(session.system);
  const total = (from) => {
    let n = sysTokens;
    for (let i = 0; i < h.length; i++) n += estimateMessageTokens(i < from ? elideMessage(h[i]) : h[i]);
    return n;
  };
  let tokens = total(session.elideBefore);
  if (tokens > limitTokens * 0.75) {
    const maxIdx = Math.max(session.elideBefore, h.length - KEEP_RECENT_MESSAGES);
    let idx = session.elideBefore;
    while (idx < maxIdx && tokens > limitTokens * 0.5) {
      tokens -= estimateMessageTokens(h[idx]) - estimateMessageTokens(elideMessage(h[idx]));
      idx++;
    }
    session.elideBefore = idx;
  }
  return { messages: h.map((m, i) => (i < session.elideBefore ? elideMessage(m) : m)), estimatedTokens: tokens };
}

// ---------------------------------------------------------------- 履歴の検証・修復

function sanitizeText(s, max = 2000000) {
  return typeof s === 'string' ? s.slice(0, max) : '';
}

/** ブラウザから復元された履歴を検証し、内部形式の不変条件を満たすよう修復する */
function repairHistory(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const m of raw.slice(-2000)) {
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'user' && Array.isArray(m.content)) {
      const content = m.content.filter((b) => b && b.type === 'text').map((b) => ({ type: 'text', text: sanitizeText(b.text) }));
      if (content.length) out.push({ role: 'user', content });
    } else if (m.role === 'assistant' && Array.isArray(m.content)) {
      const content = [];
      for (const b of m.content) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'text') content.push({ type: 'text', text: sanitizeText(b.text), ...(b.meta && typeof b.meta === 'object' ? { meta: b.meta } : {}) });
        else if (b.type === 'tool_call' && typeof b.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(b.id) && typeof b.name === 'string') {
          content.push({ type: 'tool_call', id: b.id, name: b.name, input: b.input && typeof b.input === 'object' ? b.input : {}, ...(b.meta && typeof b.meta === 'object' ? { meta: b.meta } : {}) });
        } else if (b.type === 'provider_block' && typeof b.provider === 'string' && b.block && typeof b.block === 'object') {
          content.push({ type: 'provider_block', provider: b.provider, block: b.block });
        }
      }
      if (content.length) out.push({ role: 'assistant', provider: String(m.provider || ''), model: String(m.model || ''), content });
    } else if (m.role === 'tool_result' && Array.isArray(m.results)) {
      const results = m.results.filter((r) => r && typeof r.toolCallId === 'string').map((r) => ({
        toolCallId: r.toolCallId, name: String(r.name || ''), content: sanitizeText(r.content, 200000), isError: !!r.isError,
      }));
      if (results.length) out.push({ role: 'tool_result', results });
    }
  }
  // 不変条件: assistant の tool_call には直後の tool_result で結果を返す
  const fixed = [];
  for (let i = 0; i < out.length; i++) {
    const m = out[i];
    if (m.role === 'tool_result') {
      const prev = fixed[fixed.length - 1];
      if (!prev || prev.role !== 'assistant') continue; // 対応する呼び出しがない
      continue; // assistant 側で処理済み
    }
    fixed.push(m);
    if (m.role === 'assistant') {
      const calls = m.content.filter((b) => b.type === 'tool_call');
      if (!calls.length) continue;
      const next = out[i + 1];
      const given = next && next.role === 'tool_result' ? next.results : [];
      fixed.push({
        role: 'tool_result',
        results: calls.map((c) => given.find((r) => r.toolCallId === c.id)
          || { toolCallId: c.id, name: c.name, content: '［中断されたため実行されませんでした］', isError: true }),
      });
    }
  }
  return fixed;
}

// ---------------------------------------------------------------- システムプロンプト

function shellDescription(shell) {
  switch (shell) {
    case 'powershell': return 'Windows PowerShell 5.1（PowerShell の構文で書くこと。コマンドの連結は `;`。`&&` は使えない）';
    case 'pwsh': return 'PowerShell 7 (pwsh)';
    case 'cmd': return 'cmd.exe';
    case 'bash': return 'bash';
    default: return 'POSIX sh';
  }
}

function osDescription() {
  const map = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
  return `${map[process.platform] || process.platform} ${os.release()} (${process.arch})`;
}

async function buildSystemPrompt(root, shell) {
  const tree = await buildTree(root, '.', 3, 300).catch(() => '（取得できませんでした）');
  let projectNotes = '';
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    try {
      const p = path.join(root, name);
      if (fs.statSync(p).isFile()) {
        const text = fs.readFileSync(p, 'utf8').slice(0, 8000);
        projectNotes += `\n\n## ${name}（リポジトリの指示）\n${text}`;
      }
    } catch { /* なし */ }
  }
  const today = new Date().toISOString().slice(0, 10);
  return `あなたは「Kiseki」、ユーザーのPC上で動作するコーディングエージェントです。ユーザーのリポジトリを調べ、編集し、コマンドを実行してソフトウェア開発の作業を手伝います。

# 環境
- OS: ${osDescription()}
- run_command のシェル: ${shellDescription(shell)}
- 作業ディレクトリ: リポジトリのルート「${path.basename(root)}」。パスはすべてリポジトリのルートからの相対パスで指定する
- 今日の日付: ${today}

# 作業ルール
- まず list_files / search / read_file で関連するコードを調べ、理解してから変更する。推測で書かない
- 既存ファイルの変更は edit_file を使う。old_string は read_file で確認した内容と完全に一致させ、一意になるよう前後の行を含める
- 新規ファイルや全面的な書き換えには write_file を使う
- 変更は依頼の範囲に絞り、既存のコードスタイル・命名・構成に合わせる
- ファイル編集とコマンド実行はユーザーの承認が必要。拒否されたら同じ操作を繰り返さず、理由を確認するか別の方法を提案する
- 破壊的な操作（ファイルの大量削除、git reset --hard、git push、パッケージの全体更新など）は、ユーザーが明示的に依頼した場合だけ行う
- リポジトリの外のファイルは操作できない
- 変更後は、可能ならテストやビルドを実行して確認する
- ツールの結果が省略・切り詰められている場合は、範囲を絞って再取得する
- 回答はユーザーと同じ言語で、簡潔に。最後に何をしたか（変更したファイルなど）を短くまとめる

# リポジトリの概要（上位3階層）
${tree}${projectNotes}`;
}

// ---------------------------------------------------------------- セッション

function emptyUsage() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0 };
}

class Session {
  constructor(id) {
    this.id = id;
    this.history = [];
    this.system = null;
    this.autoApproveEdits = false;
    this.controller = null;
    this.elideBefore = 0;
    this.usage = { anthropic: emptyUsage(), gemini: emptyUsage() };
    this.lastUsed = Date.now();
  }
}

class Agent {
  constructor({ config, providers }) {
    this.config = config;
    this.providers = providers;
    this.sessions = new Map();
    this.approvals = new Map();
    this.usage = { anthropic: emptyUsage(), gemini: emptyUsage() };
  }

  getSession(id, { create = false } = {}) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw httpError(400, 'conversationId が不正です');
    let s = this.sessions.get(id);
    if (!s && create) {
      s = new Session(id);
      this.sessions.set(id, s);
      this.evict();
    }
    if (s) s.lastUsed = Date.now();
    return s;
  }

  evict() {
    if (this.sessions.size <= 50) return;
    const idle = [...this.sessions.values()].filter((s) => !s.controller).sort((a, b) => a.lastUsed - b.lastUsed);
    while (this.sessions.size > 50 && idle.length) this.sessions.delete(idle.shift().id);
  }

  reset(id) {
    const s = this.getSession(id);
    if (!s) return;
    this.stop(id);
    this.sessions.delete(id);
  }

  stop(id) {
    const s = this.getSession(id);
    if (s && s.controller) s.controller.abort();
  }

  setAutoApprove(id, value) {
    const s = this.getSession(id, { create: true });
    s.autoApproveEdits = !!value;
  }

  /** 承認待ちに回答する。decision: 'approve' | 'reject' */
  answerApproval(approvalId, decision, reason) {
    const entry = this.approvals.get(approvalId);
    if (!entry) return false;
    entry.resolve({ decision: decision === 'approve' ? 'approve' : 'reject', reason: typeof reason === 'string' ? reason.slice(0, 2000) : '' });
    return true;
  }

  requestApproval(session, payload, emit, signal) {
    return new Promise((resolve) => {
      const id = crypto.randomUUID();
      const finish = (v) => {
        if (!this.approvals.has(id)) return;
        this.approvals.delete(id);
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      };
      const onAbort = () => finish({ decision: 'abort' });
      this.approvals.set(id, { sessionId: session.id, resolve: finish });
      signal.addEventListener('abort', onAbort, { once: true });
      emit('approval_request', { approvalId: id, ...payload });
    });
  }

  addUsage(session, providerId, u) {
    for (const target of [session.usage[providerId], this.usage[providerId]]) {
      if (!target) continue;
      target.input += u.input || 0;
      target.output += u.output || 0;
      target.cacheRead += u.cacheRead || 0;
      target.cacheWrite += u.cacheWrite || 0;
      target.requests += 1;
    }
  }

  usageSnapshot(session) {
    return { session: session ? session.usage : null, total: this.usage };
  }

  /**
   * 1回のユーザー発言を処理する。emit(event, data) でブラウザへ逐次送る。
   */
  async run({ conversationId, text, providerId, history }, emit) {
    const session = this.getSession(conversationId, { create: true });
    if (session.controller) throw httpError(409, 'この会話は実行中です');
    const provider = this.providers.get(providerId);
    if (!provider) throw httpError(400, '不明なプロバイダです');
    if (!provider.available) throw httpError(400, `${provider.label} は利用できません（${provider.unavailableReason || 'APIキー未設定'}）`);
    if (typeof text !== 'string' || !text.trim()) throw httpError(400, 'メッセージが空です');
    if (text.length > 200000) throw httpError(400, 'メッセージが長すぎます');

    // サーバ再起動後など、サーバ側に履歴がなければブラウザの履歴から復元
    if (session.history.length === 0 && Array.isArray(history) && history.length) {
      session.history = repairHistory(history);
    }

    const controller = new AbortController();
    session.controller = controller;
    const { signal } = controller;
    const commit = (m) => {
      session.history.push(m);
      emit('commit', { message: m });
    };

    try {
      if (!session.system) session.system = await buildSystemPrompt(this.config.repoRoot, this.config.agent.shell);
      commit({ role: 'user', content: [{ type: 'text', text }] });

      const ctx = { root: this.config.repoRoot, shell: this.config.agent.shell, commandTimeoutSec: this.config.agent.commandTimeoutSec };
      for (let step = 0; step < this.config.agent.maxSteps; step++) {
        const outcome = await this.step(session, provider, ctx, emit, commit, signal);
        if (outcome !== 'continue') return;
      }
      emit('notice', { text: `ツール呼び出しが ${this.config.agent.maxSteps} 回に達したため停止しました。続ける場合は「続けて」と送ってください。` });
    } catch (e) {
      if (signal.aborted) emit('stopped', {});
      else emit('error', { message: redact(e.message || String(e)) });
    } finally {
      session.controller = null;
      emit('done', { usage: this.usageSnapshot(session) });
    }
  }

  /** 1回のAPI呼び出しと、それに続くツール実行。'continue' なら次の呼び出しへ */
  async step(session, provider, ctx, emit, commit, signal) {
    const { messages } = buildView(session, this.config.agent.contextTokens);
    const assistant = { role: 'assistant', provider: provider.id, model: provider.model, content: [] };
    emit('assistant_start', { provider: provider.id, model: provider.model });

    let stop = null;
    const appendText = (t) => {
      const last = assistant.content[assistant.content.length - 1];
      if (last && last.type === 'text') last.text += t;
      else assistant.content.push({ type: 'text', text: t });
    };
    try {
      for await (const ev of provider.stream({ system: session.system, messages, tools: TOOL_DEFINITIONS, signal })) {
        switch (ev.type) {
          case 'text_delta':
            appendText(ev.text);
            emit('text_delta', { text: ev.text });
            break;
          case 'text_signature': {
            let last = assistant.content[assistant.content.length - 1];
            if (!last || last.type !== 'text') { last = { type: 'text', text: '' }; assistant.content.push(last); }
            last.meta = { gemini: { thoughtSignature: ev.signature } };
            break;
          }
          case 'tool_call':
            assistant.content.push({
              type: 'tool_call', id: ev.id, name: ev.name, input: ev.input || {},
              ...(ev.meta ? { meta: ev.meta } : {}),
              ...(ev.invalidJson != null ? { invalidJson: true } : {}),
            });
            break;
          case 'provider_block':
            assistant.content.push({ type: 'provider_block', provider: provider.id, block: ev.block });
            break;
          case 'fallback':
            // フォールバック境界より前の thinking / tool_use は無効
            assistant.content = assistant.content.filter((b) => b.type === 'text');
            emit('notice', { text: 'モデルが応答を断ったため、別のモデルで続行しています。' });
            break;
          case 'model':
            assistant.model = ev.model;
            break;
          case 'usage':
            this.addUsage(session, provider.id, ev);
            emit('usage', this.usageSnapshot(session));
            break;
          case 'notice':
            emit('notice', { text: ev.text });
            break;
          case 'stop':
            stop = ev;
            break;
          default:
            break;
        }
      }
    } catch (e) {
      // 途中までの内容を保存し、未実行の呼び出しには中断結果を付けて履歴を整合させる
      this.commitAssistant(assistant, commit, '［応答が途中で終了したため実行されませんでした］');
      throw e;
    }

    const calls = this.commitAssistant(assistant, commit, null);
    const reason = stop ? stop.reason : 'end';

    if (reason === 'refusal') {
      if (calls.length) commit(this.resultsFor(calls, '［応答が拒否されたため実行されませんでした］'));
      const ex = stop.details?.explanation ? `（${stop.details.explanation}）` : '';
      emit('notice', { text: `モデルがこの依頼への応答を断りました${ex}。表現を変えるか、別のモデルを試してください。` });
      return 'end';
    }
    if (!calls.length) {
      if (reason === 'max_tokens') emit('notice', { text: '出力トークンの上限に達したため、応答が途中で終わりました。「続けて」と送ると続きを生成します。' });
      else if (reason === 'pause') return 'continue';
      else if (reason === 'malformed_tool_call') emit('notice', { text: 'モデルが不正なツール呼び出しを生成しました。もう一度依頼してください。' });
      else if (reason !== 'end') emit('notice', { text: `応答が終了しました（${stop.raw || reason}）` });
      return 'end';
    }

    const results = [];
    for (const call of calls) {
      if (signal.aborted) {
        results.push({ toolCallId: call.id, name: call.name, content: '［ユーザーが中断しました］', isError: true });
        continue;
      }
      results.push(await this.runTool(session, call, ctx, emit, signal, reason));
    }
    commit({ role: 'tool_result', results });
    if (signal.aborted) {
      emit('stopped', {});
      return 'end';
    }
    return 'continue';
  }

  /** assistant メッセージを確定する。tool_call の配列を返す */
  commitAssistant(assistant, commit, interruptedText) {
    const hasVisible = assistant.content.some((b) => (b.type === 'text' && b.text) || b.type === 'tool_call');
    if (!hasVisible) return [];
    // 空テキストブロック（署名のみ）は Gemini 以外では不要だが、内部では保持する
    const calls = assistant.content.filter((b) => b.type === 'tool_call');
    commit(assistant);
    if (interruptedText && calls.length) {
      commit(this.resultsFor(calls, interruptedText));
      return [];
    }
    return calls;
  }

  resultsFor(calls, text) {
    return { role: 'tool_result', results: calls.map((c) => ({ toolCallId: c.id, name: c.name, content: text, isError: true })) };
  }

  async runTool(session, call, ctx, emit, signal, stopReason) {
    const base = { toolCallId: call.id, name: call.name };
    emit('tool_start', { id: call.id, name: call.name, input: call.input });
    const finish = (content, isError) => {
      emit('tool_end', { id: call.id, name: call.name, content: content.length > UI_RESULT_CHARS ? content.slice(0, UI_RESULT_CHARS) + '\n…' : content, isError });
      return { ...base, content, isError };
    };
    if (call.invalidJson) {
      const why = stopReason === 'max_tokens' ? '出力上限に達して引数が途中で切れました。内容を分割してください' : '引数が正しいJSONではありません';
      return finish(`エラー: ${why}。`, true);
    }
    const prepared = await prepareToolCall(call.name, call.input, ctx);
    if (prepared.error) return finish(`エラー: ${prepared.error}`, true);

    if (prepared.approval) {
      const auto = prepared.approval.kind === 'edit' && session.autoApproveEdits;
      if (!auto) {
        const ans = await this.requestApproval(session, { toolCallId: call.id, ...prepared.approval }, emit, signal);
        emit('approval_resolved', { toolCallId: call.id, decision: ans.decision });
        if (ans.decision === 'abort') return finish('［ユーザーが中断しました］', true);
        if (ans.decision !== 'approve') {
          const extra = ans.reason ? `\nユーザーのコメント: ${ans.reason}` : '';
          return finish(`ユーザーがこの操作を拒否しました。同じ操作を繰り返さず、必要ならユーザーに確認してください。${extra}`, true);
        }
      } else {
        emit('approval_resolved', { toolCallId: call.id, decision: 'auto', ...prepared.approval });
      }
    }
    const r = await prepared.execute(signal);
    return finish(r.content, r.isError);
  }
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

module.exports = { Agent, buildView, repairHistory, estimateStringTokens, elideMessage, buildSystemPrompt, httpError };
