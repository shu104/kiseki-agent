'use strict';
// .gitignore の簡易マッチャ（ネストした .gitignore、否定 !、**、ディレクトリ指定 / に対応）
const fs = require('node:fs');
const path = require('node:path');

const ALWAYS_IGNORED = new Set(['.git', 'node_modules']);

function globToRegexSource(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        const prevSlash = i === 0 || glob[i - 1] === '/';
        const nextSlash = glob[i + 2] === '/' || i + 2 === glob.length;
        if (prevSlash && nextSlash) {
          if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
          continue;
        }
        re += '[^/]*';
        i += 1;
        continue;
      }
      re += '[^/]*';
    } else if (c === '?') {
      re += '[^/]';
    } else if (c === '[') {
      const end = glob.indexOf(']', i + 2);
      if (end === -1) { re += '\\['; continue; }
      let cls = glob.slice(i + 1, end);
      if (cls.startsWith('!')) cls = '^' + cls.slice(1);
      re += '[' + cls.replace(/\\/g, '\\\\') + ']';
      i = end;
    } else if (c === '\\' && i + 1 < glob.length) {
      re += '\\' + glob[++i];
    } else {
      re += c.replace(/[.+^${}()|\\]/g, '\\$&');
    }
  }
  return re;
}

/** .gitignore の1行をルールに変換（無効行は null） */
function parseLine(line) {
  let s = line.replace(/\r$/, '');
  if (!s || s.startsWith('#')) return null;
  s = s.replace(/(?<!\\)\s+$/, '');
  if (!s) return null;
  let negate = false;
  if (s.startsWith('!')) { negate = true; s = s.slice(1); }
  else if (s.startsWith('\\!') || s.startsWith('\\#')) s = s.slice(1);
  let dirOnly = false;
  if (s.endsWith('/')) { dirOnly = true; s = s.slice(0, -1); }
  if (!s) return null;
  const anchored = s.includes('/');
  if (s.startsWith('/')) s = s.slice(1);
  const src = globToRegexSource(s);
  const regex = new RegExp(anchored ? `^${src}$` : `^(?:.*/)?${src}$`);
  return { negate, dirOnly, regex };
}

function parseGitignore(content) {
  return content.split('\n').map(parseLine).filter(Boolean);
}

/**
 * リポジトリ全体の ignore 判定。ディレクトリごとの .gitignore を遅延読み込みする。
 */
class IgnoreMatcher {
  constructor(root) {
    this.root = root;
    this.cache = new Map(); // relDir -> rules
  }

  rulesFor(relDir) {
    if (this.cache.has(relDir)) return this.cache.get(relDir);
    let rules = [];
    try {
      const file = path.join(this.root, relDir, '.gitignore');
      const st = fs.statSync(file);
      if (st.isFile() && st.size < 1024 * 1024) rules = parseGitignore(fs.readFileSync(file, 'utf8'));
    } catch { /* なし */ }
    this.cache.set(relDir, rules);
    return rules;
  }

  /** relPath: ルートからの '/' 区切り相対パス */
  isIgnored(relPath, isDir) {
    const parts = relPath.split('/');
    if (parts.some((p) => ALWAYS_IGNORED.has(p))) return true;
    let ignored = false;
    // ルートから順に各階層の .gitignore を適用（深いほど優先、同一ファイル内は後勝ち）
    for (let i = 0; i < parts.length; i++) {
      const dir = parts.slice(0, i).join('/');
      const sub = parts.slice(i).join('/');
      for (const r of this.rulesFor(dir)) {
        if (r.dirOnly && !isDir) continue;
        if (r.regex.test(sub)) ignored = !r.negate;
      }
    }
    return ignored;
  }
}

module.exports = { IgnoreMatcher, parseGitignore, parseLine, ALWAYS_IGNORED };
