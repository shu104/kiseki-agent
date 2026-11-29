'use strict';
const { createAnthropicProvider } = require('./anthropic');
const { createGeminiProvider } = require('./gemini');

/**
 * プロバイダの一覧。auth（AuthManager）があれば、GUI での設定・ログインを反映した実効設定を使い、
 * 設定が変わったら reload() で作り直す。
 */
function createProviders(config, { auth } = {}) {
  let list = [];
  let map = new Map();
  const reload = () => {
    const eff = auth ? auth.effectiveConfigs() : { anthropic: config.anthropic, gemini: config.gemini };
    list = [createAnthropicProvider(eff.anthropic), createGeminiProvider(eff.gemini)];
    map = new Map(list.map((p) => [p.id, p]));
  };
  reload();
  const providers = {
    get: (id) => map.get(id),
    list: () => list,
    reload,
    /** ブラウザに返す情報（キーは含めない） */
    publicInfo: () => list.map((p) => ({
      id: p.id,
      label: p.label,
      model: p.model || '',
      available: p.available,
      auth: p.available ? (p.authLabel || '') : '',
      reason: p.available ? '' : (p.unavailableReason || 'ログインしていません'),
    })),
  };
  if (auth) auth.onChange = reload;
  return providers;
}

module.exports = { createProviders };
