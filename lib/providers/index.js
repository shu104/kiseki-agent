'use strict';
const { createAnthropicProvider } = require('./anthropic');
const { createGeminiProvider } = require('./gemini');

function createProviders(config) {
  const list = [createAnthropicProvider(config.anthropic), createGeminiProvider(config.gemini)];
  const map = new Map(list.map((p) => [p.id, p]));
  return {
    get: (id) => map.get(id),
    list: () => list,
    /** ブラウザに返す情報（キーは含めない） */
    publicInfo: () => list.map((p) => ({
      id: p.id,
      label: p.label,
      model: p.model || '',
      available: p.available,
      auth: p.available ? (p.authLabel || '') : '',
      reason: p.available ? '' : (p.unavailableReason || `${p.id === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'API キー'} が未設定です`),
    })),
  };
}

module.exports = { createProviders };
