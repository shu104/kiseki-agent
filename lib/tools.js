'use strict';
// ツール定義（JSON Schema はここ1か所）と実装。
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Worker } = require('node:worker_threads');
const { resolveSafe, PathError, redact } = require('./security');
const { IgnoreMatcher } = require('./gitignore');
const { computeDiff } = require('./diff');

const LIMITS = {
  resultChars: 30000,
  readFileLines: 2000,
  readFileChars: 50000,
  readFileMaxBytes: 20 * 1024 * 1024,
  listEntries: 500,
  searchResults: 200,
  searchFileSize: 2 * 1024 * 1024,
  searchTimeoutMs: 20000,
  commandMaxTimeoutSec: 1800,
  commandBufferBytes: 256 * 1024,
};

// ---------------------------------------------------------------- 定義

const TOOL_DEFINITIONS = [
  {
    name: 'list_files',
    description: 'List the directory tree of the repository (or a subdirectory). Excludes .git, node_modules and files ignored by .gitignore. Directories end with "/".',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path relative to the repository root. Defaults to ".".' },
        depth: { type: 'integer', description: 'Maximum depth to descend (1-10). Defaults to 3.' },
      },
      required: [],
    },
  },
  {
    name: 'read_file',
    description: `Read a text file with line numbers ("<line>\\t<text>"). Use start_line/end_line for large files. At most ${LIMITS.readFileLines} lines are returned per call.`,
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path relative to the repository root.' },
        start_line: { type: 'integer', description: '1-based first line to read. Defaults to 1.' },
        end_line: { type: 'integer', description: '1-based last line to read (inclusive).' },
      },
      required: ['path'],
    },
  },
  {
    name: 'search',
    description: 'Search file contents in the repository with a JavaScript regular expression (like grep). Returns "path:line: text" for each match. Respects .gitignore.',
    input_schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'JavaScript regular expression (without slashes).' },
        path: { type: 'string', description: 'Directory or file to search, relative to the repository root. Defaults to ".".' },
        glob: { type: 'string', description: 'Optional file name filter, e.g. "*.js", "*.{ts,tsx}", "src/**/*.py".' },
        case_insensitive: { type: 'boolean', description: 'Case-insensitive match. Defaults to false.' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'edit_file',
    description: 'Replace an exact string in an existing file. old_string must match exactly once in the file (including whitespace and indentation); otherwise an error is returned. Include enough surrounding lines to make it unique. Read the file first.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path relative to the repository root.' },
        old_string: { type: 'string', description: 'Exact text to replace (must occur exactly once).' },
        new_string: { type: 'string', description: 'Replacement text.' },
      },
      required: ['path', 'old_string', 'new_string'],
    },
  },
  {
    name: 'write_file',
    description: 'Create a new file or overwrite an entire file with the given content. Parent directories are created automatically. Prefer edit_file for small changes to existing files.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path relative to the repository root.' },
        content: { type: 'string', description: 'Full file content.' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'run_command',
    description: 'Run a shell command in the repository root directory and return its combined stdout/stderr and exit code. The user must approve each command. Stdin is not available, so do not run interactive commands.',
    input_schema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The command line to execute.' },
        timeout_sec: { type: 'integer', description: 'Timeout in seconds. Defaults to the server setting (usually 120).' },
      },
      required: ['command'],
    },
  },
];

// ---------------------------------------------------------------- 入力検証

function validateInput(schema, input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return '引数はオブジェクトである必要があります';
  for (const key of schema.required || []) {
    if (!(key in input)) return `必須の引数 "${key}" がありません`;
  }
  for (const [key, val] of Object.entries(input)) {
    const prop = schema.properties[key];
    if (!prop) continue; // 未知の引数は無視
    if (val === null || val === undefined) continue;
    const t = prop.type;
    const ok = (t === 'string' && typeof val === 'string')
      || (t === 'boolean' && typeof val === 'boolean')
      || (t === 'integer' && Number.isInteger(val))
      || (t === 'number' && typeof val === 'number' && Number.isFinite(val));
    if (!ok) return `引数 "${key}" の型が不正です（${t} が必要）`;
  }
  return null;
}

// ---------------------------------------------------------------- 共通ヘルパ

function truncateText(text, max = LIMITS.resultChars, { keepTail = false } = {}) {
  if (text.length <= max) return { text, truncated: false };
  if (keepTail) {
    const head = Math.floor(max * 0.3);
    const tail = max - head;
    const omitted = text.length - head - tail;
    return { text: `${text.slice(0, head)}\n\n...［出力が長いため中間の ${omitted} 文字を省略］...\n\n${text.slice(-tail)}`, truncated: true };
  }
  return { text: `${text.slice(0, max)}\n\n...［出力が長いため ${text.length - max} 文字を省略しました。範囲を絞って再実行してください］`, truncated: true };
}

function isBinaryBuffer(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function ok(content) { return { content, isError: false }; }
function fail(content) { return { content, isError: true }; }

// ---------------------------------------------------------------- list_files

async function buildTree(root, startRel, depth, maxEntries = LIMITS.listEntries) {
  const ignore = new IgnoreMatcher(root);
  const lines = [];
  let omitted = 0;
  const startAbs = startRel === '.' ? root : path.join(root, ...startRel.split('/'));
  async function walk(abs, rel, level) {
    let entries;
    try { entries = await fsp.readdir(abs, { withFileTypes: true }); } catch (e) {
      lines.push(`${'  '.repeat(level)}［読み込めません: ${e.code || e.message}］`);
      return;
    }
    entries.sort((x, y) => {
      const dx = x.isDirectory() ? 0 : 1, dy = y.isDirectory() ? 0 : 1;
      if (dx !== dy) return dx - dy;
      return x.name.localeCompare(y.name);
    });
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const isDir = e.isDirectory();
      if (ignore.isIgnored(r, isDir)) continue;
      if (lines.length >= maxEntries) { omitted++; continue; }
      const indent = '  '.repeat(level);
      if (e.isSymbolicLink()) lines.push(`${indent}${e.name} -> (symlink)`);
      else if (isDir) {
        lines.push(`${indent}${e.name}/`);
        if (level + 1 < depth) await walk(path.join(abs, e.name), r, level + 1);
      } else lines.push(`${indent}${e.name}`);
    }
  }
  await walk(startAbs, startRel === '.' ? '' : startRel, 0);
  let text = lines.join('\n') || '（空のディレクトリ）';
  if (omitted) text += `\n...［ほかに ${omitted} 件あります。path や depth を指定して絞り込んでください］`;
  return text;
}

async function listFiles(input, ctx) {
  const { abs, rel } = resolveSafe(ctx.root, input.path || '.');
  const st = await fsp.stat(abs).catch(() => null);
  if (!st) return fail(`存在しません: ${rel}`);
  if (!st.isDirectory()) return fail(`ディレクトリではありません: ${rel}`);
  const depth = Math.min(10, Math.max(1, input.depth || 3));
  const tree = await buildTree(ctx.root, rel, depth);
  return ok(`${rel === '.' ? '(repository root)' : rel + '/'}\n${tree}`);
}

// ---------------------------------------------------------------- read_file

async function readFile(input, ctx) {
  const { abs, rel } = resolveSafe(ctx.root, input.path);
  const st = await fsp.stat(abs).catch(() => null);
  if (!st) return fail(`ファイルが存在しません: ${rel}`);
  if (st.isDirectory()) return fail(`ディレクトリです（list_files を使ってください）: ${rel}`);
  if (st.size > LIMITS.readFileMaxBytes) return fail(`ファイルが大きすぎます (${st.size} bytes)。search で該当箇所を探してください: ${rel}`);
  const buf = await fsp.readFile(abs);
  if (isBinaryBuffer(buf)) return fail(`バイナリファイルのため表示できません: ${rel} (${st.size} bytes)`);
  const all = buf.toString('utf8').split(/\r?\n/);
  if (all.length > 1 && all[all.length - 1] === '') all.pop();
  const total = all.length;
  if (total === 0) return ok(`${rel}: （空のファイル）`);
  const start = Math.max(1, input.start_line || 1);
  if (start > total) return fail(`start_line (${start}) がファイルの行数 (${total}) を超えています`);
  let end = Math.min(total, input.end_line || total);
  if (end < start) return fail('end_line は start_line 以上にしてください');
  let notice = '';
  if (end - start + 1 > LIMITS.readFileLines) {
    end = start + LIMITS.readFileLines - 1;
    notice = `\n...［${LIMITS.readFileLines} 行で切り詰めました。続きは start_line=${end + 1} で読んでください］`;
  }
  const width = String(end).length;
  const out = [];
  let chars = 0;
  for (let i = start; i <= end; i++) {
    let line = all[i - 1];
    if (line.length > 2000) line = line.slice(0, 2000) + '…［長い行を省略］';
    const s = `${String(i).padStart(width)}\t${line}`;
    chars += s.length + 1;
    if (chars > LIMITS.readFileChars) {
      notice = `\n...［文字数の上限に達したため ${i - 1} 行目で切り詰めました。続きは start_line=${i} で読んでください］`;
      end = i - 1;
      break;
    }
    out.push(s);
  }
  return ok(`${rel} (lines ${start}-${end} of ${total})\n${out.join('\n')}${notice}`);
}

// ---------------------------------------------------------------- search

function search(input, ctx) {
  try { new RegExp(input.pattern); } catch (e) { return Promise.resolve(fail(`正規表現が不正です: ${e.message}`)); }
  const { abs, rel } = resolveSafe(ctx.root, input.path || '.');
  if (!fs.existsSync(abs)) return Promise.resolve(fail(`存在しません: ${rel}`));
  return new Promise((resolve) => {
    const matches = [];
    let finished = false;
    const worker = new Worker(path.join(__dirname, 'search-worker.js'), {
      workerData: {
        root: ctx.root, startRel: rel, pattern: input.pattern, caseInsensitive: !!input.case_insensitive,
        glob: input.glob || '', maxResults: LIMITS.searchResults, maxFileSize: LIMITS.searchFileSize,
      },
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    const finish = (extra) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (ctx.signal) ctx.signal.removeEventListener('abort', onAbort);
      worker.terminate();
      const lines = matches.map((m) => `${m.file}:${m.line}: ${m.text}`);
      let text = lines.length ? lines.join('\n') : '一致するものはありませんでした。';
      if (extra) text += `\n${extra}`;
      resolve(ok(truncateText(text).text));
    };
    const onAbort = () => finish('［中断されました］');
    const timer = setTimeout(() => finish(`［${LIMITS.searchTimeoutMs / 1000} 秒でタイムアウトしました。結果は途中までです。範囲を絞るか、正規表現を単純にしてください］`), LIMITS.searchTimeoutMs);
    if (ctx.signal) ctx.signal.addEventListener('abort', onAbort, { once: true });
    worker.on('message', (msg) => {
      if (msg.type === 'matches') matches.push(...msg.matches);
      else if (msg.type === 'done') finish(msg.limited ? `［結果が ${LIMITS.searchResults} 件に達したため打ち切りました。条件を絞ってください］` : `（${msg.count} 件 / ${msg.filesScanned} ファイルを検索）`);
      else if (msg.type === 'error') {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        worker.terminate();
        resolve(fail(`検索エラー: ${msg.message}`));
      }
    });
    worker.on('error', (e) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(fail(`検索エラー: ${e.message}`));
    });
  });
}

// ---------------------------------------------------------------- edit_file

function countOccurrences(text, sub) {
  let count = 0, idx = 0;
  const positions = [];
  while ((idx = text.indexOf(sub, idx)) !== -1) {
    positions.push(idx);
    count++;
    idx += sub.length;
  }
  return { count, positions };
}

function lineNumberAt(text, index) {
  let n = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

/**
 * 完全一致置換の純粋関数。
 * @returns {{ok:true,text:string}|{ok:false,error:string}}
 */
function applyEdit(text, oldString, newString) {
  if (typeof oldString !== 'string' || oldString === '') return { ok: false, error: 'old_string が空です。新規作成や全体の書き換えには write_file を使ってください' };
  if (oldString === newString) return { ok: false, error: 'old_string と new_string が同じです' };
  let oldS = oldString, newS = newString;
  let { count, positions } = countOccurrences(text, oldS);
  // CRLF のファイルに LF の文字列が来た場合は改行を合わせて再試行
  if (count === 0 && text.includes('\r\n') && oldS.includes('\n') && !oldS.includes('\r\n')) {
    oldS = oldS.replace(/\n/g, '\r\n');
    newS = newS.replace(/\r?\n/g, '\r\n');
    ({ count, positions } = countOccurrences(text, oldS));
  }
  if (count === 0) {
    return { ok: false, error: 'old_string がファイル内に見つかりませんでした。空白・インデント・改行を含めて完全に一致させる必要があります。read_file で現在の内容を確認してください。' };
  }
  if (count > 1) {
    const lines = positions.slice(0, 20).map((p) => lineNumberAt(text, p));
    return { ok: false, error: `old_string が ${count} 箇所に一致しました（行: ${lines.join(', ')}${count > 20 ? ', ...' : ''}）。前後の行を含めて一意になるようにしてください。` };
  }
  const idx = positions[0];
  return { ok: true, text: text.slice(0, idx) + newS + text.slice(idx + oldS.length) };
}

async function readTextFileForEdit(abs, rel) {
  const st = await fsp.stat(abs).catch(() => null);
  if (!st) return { error: `ファイルが存在しません: ${rel}（新規作成には write_file を使ってください）` };
  if (!st.isFile()) return { error: `通常のファイルではありません: ${rel}` };
  if (st.size > LIMITS.readFileMaxBytes) return { error: `ファイルが大きすぎます: ${rel}` };
  const buf = await fsp.readFile(abs);
  if (isBinaryBuffer(buf)) return { error: `バイナリファイルは編集できません: ${rel}` };
  return { text: buf.toString('utf8') };
}

async function prepareEdit(input, ctx) {
  const { abs, rel } = resolveSafe(ctx.root, input.path, { write: true });
  const r = await readTextFileForEdit(abs, rel);
  if (r.error) return { error: r.error };
  const res = applyEdit(r.text, input.old_string, input.new_string);
  if (!res.ok) return { error: res.error };
  const diff = computeDiff(r.text, res.text);
  return {
    approval: { kind: 'edit', tool: 'edit_file', path: rel, diff },
    execute: async () => {
      const again = resolveSafe(ctx.root, input.path, { write: true });
      const cur = await readTextFileForEdit(again.abs, again.rel);
      if (cur.error) return fail(cur.error);
      if (cur.text !== r.text) return fail('承認待ちの間にファイルが変更されました。もう一度読み込んでから編集してください。');
      await fsp.writeFile(again.abs, res.text, 'utf8');
      return ok(`${rel} を編集しました（+${diff.added} -${diff.removed} 行）`);
    },
  };
}

// ---------------------------------------------------------------- write_file

async function prepareWrite(input, ctx) {
  const { abs, rel, exists } = resolveSafe(ctx.root, input.path, { write: true });
  let oldText = '';
  if (exists) {
    const st = await fsp.stat(abs);
    if (st.isDirectory()) return { error: `ディレクトリです: ${rel}` };
    const buf = await fsp.readFile(abs);
    oldText = isBinaryBuffer(buf) ? '［バイナリファイル］\n' : buf.toString('utf8');
  }
  const diff = computeDiff(oldText, input.content);
  return {
    approval: { kind: 'edit', tool: 'write_file', path: rel, isNew: !exists, diff },
    execute: async () => {
      const again = resolveSafe(ctx.root, input.path, { write: true });
      await fsp.mkdir(path.dirname(again.abs), { recursive: true });
      // mkdir 後に再検証（途中のディレクトリがリンクに差し替えられていないか）
      const final = resolveSafe(ctx.root, input.path, { write: true });
      await fsp.writeFile(final.abs, input.content, 'utf8');
      return ok(`${rel} を${exists ? '上書き' : '新規作成'}しました（${input.content.split('\n').length} 行）`);
    },
  };
}

// ---------------------------------------------------------------- run_command

const SECRET_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'GEMINI_API_KEY', 'GEMINI_SERVICE_ACCOUNT_FILE', 'GOOGLE_OAUTH_CLIENT_SECRET'];

function childEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (SECRET_ENV.includes(k.toUpperCase())) continue;
    env[k] = v;
  }
  return env;
}

function shellInvocation(shell, command) {
  if (shell === 'powershell' || shell === 'pwsh') {
    const script = [
      "$ProgressPreference = 'SilentlyContinue'",
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      '$OutputEncoding = [System.Text.Encoding]::UTF8',
      command,
      '$__agentOk = $?; if ($LASTEXITCODE) { exit $LASTEXITCODE }; if (-not $__agentOk) { exit 1 }',
    ].join('\n');
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    return {
      file: shell === 'pwsh' ? 'pwsh' : 'powershell.exe',
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      options: {},
    };
  }
  if (shell === 'cmd') {
    return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${command}"`], options: { windowsVerbatimArguments: true } };
  }
  if (shell === 'bash') return { file: 'bash', args: ['-c', command], options: {} };
  return { file: '/bin/sh', args: ['-c', command], options: {} };
}

function killTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    try { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* ignore */ }
  } else {
    try { process.kill(-child.pid, 'SIGTERM'); } catch { /* ignore */ }
    setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* ignore */ } }, 2000).unref();
  }
}

/** コマンド実行。出力は先頭と末尾を保持し、長すぎる中間は捨てる */
function runShell(command, { cwd, shell, timeoutSec, signal }) {
  return new Promise((resolve) => {
    const inv = shellInvocation(shell, command);
    const started = Date.now();
    let child;
    try {
      child = spawn(inv.file, inv.args, {
        cwd, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
        detached: process.platform !== 'win32', ...inv.options,
      });
    } catch (e) {
      resolve(fail(`コマンドを起動できませんでした: ${e.message}`));
      return;
    }
    const cap = LIMITS.commandBufferBytes;
    let head = [], headLen = 0, tail = [], tailLen = 0, dropped = 0;
    const onData = (chunk) => {
      if (headLen < cap) {
        const take = chunk.subarray(0, cap - headLen);
        head.push(take);
        headLen += take.length;
        chunk = chunk.subarray(take.length);
      }
      if (chunk.length) {
        tail.push(chunk);
        tailLen += chunk.length;
        while (tailLen - tail[0].length >= cap) { dropped += tail[0].length; tailLen -= tail[0].length; tail.shift(); }
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    let timedOut = false, aborted = false, settled = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutSec * 1000);
    const onAbort = () => { aborted = true; killTree(child); };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const done = (code, errMsg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      const dec = new TextDecoder('utf-8');
      let out = dec.decode(Buffer.concat(head));
      if (dropped) out += `\n...［${dropped} バイトを省略］...\n`;
      out += dec.decode(Buffer.concat(tail));
      out = out.replace(/\r\n/g, '\n');
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      let status;
      if (errMsg) status = `起動エラー: ${errMsg}`;
      else if (aborted) status = 'ユーザーにより中断されました';
      else if (timedOut) status = `${timeoutSec} 秒でタイムアウトしたため強制終了しました`;
      else status = `終了コード: ${code}`;
      const body = truncateText(out.trim() ? out : '（出力なし）', LIMITS.resultChars, { keepTail: true }).text;
      resolve({ content: `${status}（${secs} 秒）\n${redact(body)}`, isError: !!errMsg || aborted || timedOut || code !== 0 });
    };
    child.on('error', (e) => done(null, e.message));
    child.on('close', (code, sig) => done(code === null ? `シグナル ${sig}` : code));
  });
}

async function prepareCommand(input, ctx) {
  const command = input.command.trim();
  if (!command) return { error: 'command が空です' };
  const timeoutSec = Math.min(LIMITS.commandMaxTimeoutSec, Math.max(1, input.timeout_sec || ctx.commandTimeoutSec || 120));
  return {
    approval: { kind: 'command', tool: 'run_command', command, timeoutSec, shell: ctx.shell },
    execute: (signal) => runShell(command, { cwd: ctx.root, shell: ctx.shell, timeoutSec, signal }),
  };
}

// ---------------------------------------------------------------- ディスパッチ

const IMPLS = {
  list_files: (input, ctx) => ({ execute: () => listFiles(input, ctx) }),
  read_file: (input, ctx) => ({ execute: () => readFile(input, ctx) }),
  search: (input, ctx) => ({ execute: (signal) => search(input, { ...ctx, signal }) }),
  edit_file: prepareEdit,
  write_file: prepareWrite,
  run_command: prepareCommand,
};

/**
 * ツール呼び出しを準備する。
 * @returns {Promise<{error:string}|{approval?:object, execute:(signal?:AbortSignal)=>Promise<{content:string,isError:boolean}>}>}
 */
async function prepareToolCall(name, input, ctx) {
  const def = TOOL_DEFINITIONS.find((d) => d.name === name);
  if (!def) return { error: `不明なツールです: ${name}` };
  const verr = validateInput(def.input_schema, input);
  if (verr) return { error: verr };
  try {
    const prepared = await IMPLS[name](input, ctx);
    if (prepared.error) return prepared;
    const exec = prepared.execute;
    prepared.execute = async (signal) => {
      try {
        const r = await exec(signal);
        const t = truncateText(r.content, LIMITS.resultChars * 2);
        return { content: t.text, isError: r.isError };
      } catch (e) {
        return fail(e instanceof PathError ? e.message : `ツール実行エラー: ${redact(e.message)}`);
      }
    };
    return prepared;
  } catch (e) {
    return { error: e instanceof PathError ? e.message : `ツール準備エラー: ${redact(e.message)}` };
  }
}

module.exports = {
  TOOL_DEFINITIONS, prepareToolCall, applyEdit, validateInput, buildTree, truncateText,
  shellInvocation, runShell, LIMITS,
};
