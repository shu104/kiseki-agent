'use strict';
// search ツールの本体。正規表現の暴走（ReDoS）に備えて Worker で実行し、親がタイムアウトで止める。
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');
const { IgnoreMatcher } = require('./gitignore');

function globToRegex(glob) {
  let re = '';
  let inBrace = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') { re += '(?:'; inBrace++; }
    else if (c === '}' && inBrace) { re += ')'; inBrace--; }
    else if (c === ',' && inBrace) re += '|';
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, process.platform === 'win32' ? 'i' : '');
}

function isBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function run() {
  const { root, startRel, pattern, caseInsensitive, glob, maxResults, maxFileSize } = workerData;
  const regex = new RegExp(pattern, caseInsensitive ? 'i' : '');
  const globRe = glob ? globToRegex(glob) : null;
  const globHasSlash = glob ? glob.includes('/') : false;
  const ignore = new IgnoreMatcher(root);
  let count = 0;
  let filesScanned = 0;
  let batch = [];
  const flush = () => {
    if (batch.length) parentPort.postMessage({ type: 'matches', matches: batch });
    batch = [];
  };

  const visitFile = (abs, rel) => {
    if (globRe) {
      const target = globHasSlash ? rel : path.posix.basename(rel);
      if (!globRe.test(target)) return;
    }
    let st;
    try { st = fs.statSync(abs); } catch { return; }
    if (st.size > maxFileSize) return;
    let buf;
    try { buf = fs.readFileSync(abs); } catch { return; }
    if (isBinary(buf)) return;
    filesScanned++;
    const lines = buf.toString('utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (regex.test(lines[i])) {
        let text = lines[i];
        if (text.length > 300) text = text.slice(0, 300) + '…';
        batch.push({ file: rel, line: i + 1, text });
        count++;
        if (count >= maxResults) return;
      }
    }
  };

  const walk = (dirAbs, dirRel) => {
    let entries;
    try { entries = fs.readdirSync(dirAbs, { withFileTypes: true }); } catch { return; }
    entries.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
    for (const e of entries) {
      if (count >= maxResults) return;
      const rel = dirRel ? `${dirRel}/${e.name}` : e.name;
      const abs = path.join(dirAbs, e.name);
      if (e.isSymbolicLink()) continue; // リンクは辿らない（リポジトリ外への脱出・ループ防止）
      if (e.isDirectory()) {
        if (ignore.isIgnored(rel, true)) continue;
        walk(abs, rel);
      } else if (e.isFile()) {
        if (ignore.isIgnored(rel, false)) continue;
        visitFile(abs, rel);
        flush();
      }
    }
  };

  const startAbs = startRel === '.' ? root : path.join(root, ...startRel.split('/'));
  let st;
  try { st = fs.statSync(startAbs); } catch { st = null; }
  if (st && st.isFile()) visitFile(startAbs, startRel);
  else if (st) walk(startAbs, startRel === '.' ? '' : startRel);
  flush();
  parentPort.postMessage({ type: 'done', count, filesScanned, limited: count >= maxResults });
}

try { run(); } catch (e) { parentPort.postMessage({ type: 'error', message: e.message }); }
