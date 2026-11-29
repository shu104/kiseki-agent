'use strict';
// JSON Schema → Gemini の functionDeclarations.parameters（OpenAPI サブセット）への変換。
// Gemini が受け付けないキー（additionalProperties, $schema, default, examples, const など）は除去する。

const ALLOWED_KEYS = new Set([
  'type', 'format', 'title', 'description', 'nullable', 'enum', 'properties', 'required', 'items',
  'minItems', 'maxItems', 'minimum', 'maximum', 'minLength', 'maxLength', 'pattern', 'anyOf',
  'propertyOrdering', 'minProperties', 'maxProperties',
]);
const TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object', 'null']);

function sanitizeSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return undefined;
  const out = {};
  for (const [key, val] of Object.entries(schema)) {
    if (!ALLOWED_KEYS.has(key)) continue;
    if (key === 'type') {
      if (Array.isArray(val)) {
        // ["string","null"] → type:STRING, nullable:true
        const types = val.filter((t) => t !== 'null');
        if (val.includes('null')) out.nullable = true;
        if (types.length === 1 && TYPES.has(types[0])) out.type = types[0].toUpperCase();
      } else if (typeof val === 'string' && TYPES.has(val)) {
        out.type = val.toUpperCase();
      }
    } else if (key === 'properties') {
      const props = {};
      for (const [pk, pv] of Object.entries(val || {})) {
        const s = sanitizeSchema(pv);
        if (s) props[pk] = s;
      }
      if (Object.keys(props).length) out.properties = props;
    } else if (key === 'items') {
      const s = sanitizeSchema(val);
      if (s) out.items = s;
    } else if (key === 'anyOf') {
      const list = (Array.isArray(val) ? val : []).map(sanitizeSchema).filter(Boolean);
      if (list.length) out.anyOf = list;
    } else if (key === 'enum') {
      if (Array.isArray(val) && val.length) out.enum = val.map(String);
    } else if (key === 'required') {
      if (Array.isArray(val) && val.length) out.required = val.slice();
    } else {
      out[key] = val;
    }
  }
  // required は存在するプロパティだけに絞る
  if (out.required) {
    out.required = out.required.filter((r) => out.properties && r in out.properties);
    if (!out.required.length) delete out.required;
  }
  if (out.enum && out.type && out.type !== 'STRING') out.type = 'STRING';
  if (!out.type && !out.anyOf) out.type = out.properties ? 'OBJECT' : 'STRING';
  return out;
}

/** ツール定義（共通形式）→ Gemini の tools 配列 */
function toolsToGemini(tools) {
  return [{
    functionDeclarations: tools.map((t) => {
      const decl = { name: t.name, description: t.description };
      const params = sanitizeSchema(t.input_schema);
      if (params && params.properties) decl.parameters = params;
      return decl;
    }),
  }];
}

module.exports = { sanitizeSchema, toolsToGemini };
