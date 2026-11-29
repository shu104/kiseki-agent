'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { applyEdit, prepareToolCall, validateInput, TOOL_DEFINITIONS, truncateText } = require('../lib/tools');
const { computeDiff } = require('../lib/diff');
const { IgnoreMatcher } = require('../lib/gitignore');
const { tmpRepo, rmrf } = require('./helpers');

test('applyEdit: 置換ロジック', async (t) => {
  await t.test('1件一致なら置換', () => {
    const r = applyEdit('a\nfoo\nb\n', 'foo', 'bar');
    assert.deepEqual(r, { ok: true, text: 'a\nbar\nb\n' });
  });
  await t.test('0件ならエラー', () => {
    const r = applyEdit('a\nb\n', 'zzz', 'y');
    assert.equal(r.ok, false);
    assert.match(r.error, /見つかりません/);
  });
  await t.test('複数件ならエラー（行番号付き）', () => {
    const r = applyEdit('x\nfoo\ny\nfoo\n', 'foo', 'bar');
    assert.equal(r.ok, false);
    assert.match(r.error, /2 箇所/);
    assert.match(r.error, /2, 4/);
  });
  await t.test('空白・インデントも完全一致が必要', () => {
    assert.equal(applyEdit('  foo()\n', 'foo()  ', 'x').ok, false);
    assert.equal(applyEdit('  foo()\n', '  foo()', '  bar()').text, '  bar()\n');
  });
  await t.test('old_string が空、または new と同じならエラー', () => {
    assert.equal(applyEdit('abc', '', 'x').ok, false);
    assert.equal(applyEdit('abc', 'b', 'b').ok, false);
  });
  await t.test('CRLF のファイルに LF の文字列で編集できる（CRLFを保持）', () => {
    const r = applyEdit('a\r\nb\r\nc\r\n', 'a\nb', 'A\nB');
    assert.equal(r.ok, true);
    assert.equal(r.text, 'A\r\nB\r\nc\r\n');
  });
  await t.test('$ などの特殊文字もそのまま置換', () => {
    assert.equal(applyEdit('x = 1;', 'x = 1;', "x = '$&$1';").text, "x = '$&$1';");
  });
  await t.test('重なり合う一致は別々に数える', () => {
    assert.equal(applyEdit('aaa', 'aa', 'b').ok, true); // 非重複で1件
  });
});

test('edit_file / write_file ツール（承認前は書き込まない）', async (t) => {
  const root = tmpRepo({ 'a.txt': 'hello\nworld\n' });
  t.after(() => rmrf(root));
  const ctx = { root, shell: 'sh' };

  const p = await prepareToolCall('edit_file', { path: 'a.txt', old_string: 'world', new_string: 'there' }, ctx);
  assert.ok(!p.error);
  assert.equal(p.approval.kind, 'edit');
  assert.equal(p.approval.diff.added, 1);
  assert.equal(p.approval.diff.removed, 1);
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'hello\nworld\n');
  const r = await p.execute();
  assert.equal(r.isError, false);
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'hello\nthere\n');

  // 承認待ちの間に変更されたら失敗
  const p2 = await prepareToolCall('edit_file', { path: 'a.txt', old_string: 'there', new_string: 'X' }, ctx);
  fs.writeFileSync(path.join(root, 'a.txt'), 'changed there\n');
  assert.equal((await p2.execute()).isError, true);

  const w = await prepareToolCall('write_file', { path: 'sub/new.txt', content: 'n\n' }, ctx);
  assert.equal(w.approval.isNew, true);
  await w.execute();
  assert.equal(fs.readFileSync(path.join(root, 'sub', 'new.txt'), 'utf8'), 'n\n');

  const outside = await prepareToolCall('write_file', { path: '../evil.txt', content: 'x' }, ctx);
  assert.match(outside.error, /外/);
  const missing = await prepareToolCall('edit_file', { path: 'nope.txt', old_string: 'a', new_string: 'b' }, ctx);
  assert.match(missing.error, /存在しません/);
});

test('read_file / list_files / search', async (t) => {
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n');
  const root = tmpRepo({
    'big.txt': lines,
    'src/app.js': 'function hello() {}\n// TODO: fix\n',
    'src/ignored.log': 'TODO hidden',
    'node_modules/x/index.js': 'TODO no',
    'dist/out.js': 'TODO no',
    '.gitignore': '*.log\n/dist/\n',
    'bin.dat': Buffer.from([0, 1, 2, 3]),
  });
  t.after(() => rmrf(root));
  const ctx = { root, shell: 'sh' };
  const run = async (name, input) => { const p = await prepareToolCall(name, input, ctx); return p.error ? { content: p.error, isError: true } : p.execute(); };

  const r1 = await run('read_file', { path: 'big.txt', start_line: 5, end_line: 7 });
  assert.match(r1.content, /lines 5-7 of 30/);
  assert.match(r1.content, /\n5\tline 5/);
  assert.doesNotMatch(r1.content, /line 8/);
  assert.equal((await run('read_file', { path: 'bin.dat' })).isError, true);
  assert.equal((await run('read_file', { path: 'big.txt', start_line: 99 })).isError, true);

  const tree = (await run('list_files', {})).content;
  assert.match(tree, /src\//);
  assert.match(tree, /app\.js/);
  assert.doesNotMatch(tree, /node_modules/);
  assert.doesNotMatch(tree, /ignored\.log/);
  assert.doesNotMatch(tree, /dist/);

  const s = (await run('search', { pattern: 'TODO' })).content;
  assert.match(s, /src\/app\.js:2: \/\/ TODO: fix/);
  assert.doesNotMatch(s, /hidden|node_modules|dist/);
  const s2 = (await run('search', { pattern: 'hello', glob: '*.{js,ts}' })).content;
  assert.match(s2, /src\/app\.js:1/);
  assert.equal((await run('search', { pattern: '(' })).isError, true);
});

test('run_command はシェルで実行し、承認が必要', async (t) => {
  const root = tmpRepo({});
  t.after(() => rmrf(root));
  const p = await prepareToolCall('run_command', { command: process.platform === 'win32' ? 'Write-Output hi' : 'echo hi' }, { root, shell: process.platform === 'win32' ? 'powershell' : 'sh', commandTimeoutSec: 30 });
  assert.equal(p.approval.kind, 'command');
  const r = await p.execute();
  assert.match(r.content, /終了コード: 0/);
  assert.match(r.content, /hi/);
});

test('入力の検証', () => {
  const schema = TOOL_DEFINITIONS.find((d) => d.name === 'read_file').input_schema;
  assert.equal(validateInput(schema, { path: 'a' }), null);
  assert.match(validateInput(schema, {}), /必須/);
  assert.match(validateInput(schema, { path: 1 }), /型/);
  assert.match(validateInput(schema, { path: 'a', start_line: 1.5 }), /型/);
  assert.match(validateInput(schema, null), /オブジェクト/);
});

test('出力の切り詰め', () => {
  const t1 = truncateText('a'.repeat(100), 10);
  assert.equal(t1.truncated, true);
  assert.match(t1.text, /90 文字を省略/);
  const t2 = truncateText('x'.repeat(50) + 'END', 20, { keepTail: true });
  assert.match(t2.text, /END$/);
});

test('差分', () => {
  const d = computeDiff('a\nb\nc\n', 'a\nB\nc\nd\n');
  assert.equal(d.added, 2);
  assert.equal(d.removed, 1);
  const lines = d.hunks.flatMap((h) => h.lines.map((l) => l.t + l.text));
  assert.deepEqual(lines, [' a', '-b', '+B', ' c', '+d']);
});

test('gitignore', () => {
  const root = tmpRepo({ '.gitignore': '*.log\n!keep.log\nbuild/\n/root-only.txt\ndocs/**/*.tmp\n', 'sub/.gitignore': 'local.txt\n' });
  const m = new IgnoreMatcher(root);
  assert.equal(m.isIgnored('a.log', false), true);
  assert.equal(m.isIgnored('x/y/a.log', false), true);
  assert.equal(m.isIgnored('keep.log', false), false);
  assert.equal(m.isIgnored('build', true), true);
  assert.equal(m.isIgnored('build', false), false);
  assert.equal(m.isIgnored('root-only.txt', false), true);
  assert.equal(m.isIgnored('sub/root-only.txt', false), false);
  assert.equal(m.isIgnored('docs/a/b/c.tmp', false), true);
  assert.equal(m.isIgnored('sub/local.txt', false), true);
  assert.equal(m.isIgnored('local.txt', false), false);
  assert.equal(m.isIgnored('node_modules', true), true);
  assert.equal(m.isIgnored('.git', true), true);
  rmrf(root);
});
