'use strict';
// CLI引数と環境変数の読み込み。
const fs = require('node:fs');
const path = require('node:path');

function parseArgs(argv) {
  const out = { repo: null, port: 3000 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} には値が必要です`);
      return argv[++i];
    };
    if (a === '--repo') out.repo = next();
    else if (a.startsWith('--repo=')) out.repo = a.slice(7);
    else if (a === '--port') out.port = Number(next());
    else if (a.startsWith('--port=')) out.port = Number(a.slice(7));
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error(`不明な引数: ${a}`);
  }
  if (!Number.isInteger(out.port) || out.port < 1 || out.port > 65535) {
    throw new Error('--port は 1〜65535 の整数で指定してください');
  }
  return out;
}

function intEnv(env, name, def, min, max) {
  const v = env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/** Gemini の認証方式: 'api_key' | 'service_account' | 'oauth' | 'none' */
function resolveGeminiAuth(env) {
  const explicit = (env.GEMINI_AUTH || '').toLowerCase().replace(/-/g, '_');
  if (explicit === 'api_key' || explicit === 'service_account' || explicit === 'oauth') return explicit;
  if (explicit) throw new Error('GEMINI_AUTH は api_key / service_account / oauth のいずれかを指定してください');
  if (env.GEMINI_API_KEY) return 'api_key';
  if (env.GEMINI_SERVICE_ACCOUNT_FILE || env.GOOGLE_APPLICATION_CREDENTIALS) return 'service_account';
  return 'none';
}

function loadConfig(argv = process.argv.slice(2), env = process.env) {
  const args = parseArgs(argv);
  if (args.help) return { help: true };
  if (!args.repo) throw new Error('--repo <リポジトリのパス> を指定してください');
  const repoPath = path.resolve(args.repo);
  let st;
  try { st = fs.statSync(repoPath); } catch { throw new Error(`リポジトリが見つかりません: ${repoPath}`); }
  if (!st.isDirectory()) throw new Error(`ディレクトリではありません: ${repoPath}`);
  const repoRoot = fs.realpathSync.native(repoPath);

  const shellPref = (env.AGENT_SHELL || '').toLowerCase();
  return {
    repoRoot,
    port: args.port,
    anthropic: {
      apiKey: env.ANTHROPIC_API_KEY || '',
      // 'api_key' | 'oauth'（Anthropic CLI のログイン）| ''（自動）
      auth: (env.ANTHROPIC_AUTH || '').toLowerCase().replace(/-/g, '_'),
      profile: env.ANTHROPIC_PROFILE || '',
      model: env.ANTHROPIC_MODEL || 'claude-sonnet-5-5',
      baseUrl: (env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, ''),
      version: env.ANTHROPIC_VERSION || '2026-10-21',
      maxTokens: intEnv(env, 'ANTHROPIC_MAX_TOKENS', 64000, 1024, 128000),
      effort: env.ANTHROPIC_EFFORT || '',
      fallbacks: (env.ANTHROPIC_FALLBACKS || 'on').toLowerCase() !== 'off',
    },
    gemini: {
      apiKey: env.GEMINI_API_KEY || '',
      auth: resolveGeminiAuth(env),
      serviceAccountFile: env.GEMINI_SERVICE_ACCOUNT_FILE || env.GOOGLE_APPLICATION_CREDENTIALS || '',
      oauthScopes: (env.GEMINI_OAUTH_SCOPES || '').split(/[\s,]+/).filter(Boolean),
      quotaProject: env.GEMINI_QUOTA_PROJECT || '',
      oauthClientId: env.GOOGLE_OAUTH_CLIENT_ID || '',
      oauthClientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET || '',
      userScopes: (env.GOOGLE_OAUTH_SCOPES || '').split(/[\s,]+/).filter(Boolean),
      model: env.GEMINI_MODEL || '',
      baseUrl: (env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com').replace(/\/+$/, ''),
      maxTokens: intEnv(env, 'GEMINI_MAX_TOKENS', 65536, 1024, 1000000),
    },
    configDir: env.KISEKI_CONFIG_DIR || '',
    agent: {
      contextTokens: intEnv(env, 'AGENT_CONTEXT_TOKENS', 200000, 20000, 2000000),
      maxSteps: intEnv(env, 'AGENT_MAX_STEPS', 60, 1, 500),
      commandTimeoutSec: intEnv(env, 'AGENT_COMMAND_TIMEOUT', 120, 5, 3600),
      shell: shellPref || (process.platform === 'win32' ? 'powershell' : 'sh'),
    },
  };
}

module.exports = { loadConfig, parseArgs, resolveGeminiAuth };
