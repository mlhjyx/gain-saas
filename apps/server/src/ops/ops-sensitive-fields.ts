const SECRET_FIELD_RE = /(api[_-]?key|secret|password|passwd|private[_-]?key|access[_-]?token|refresh[_-]?token|authorization|credential)/i;
const CONFIG_SECRET_FIELD_RE = /(^|[_-])key($|[_-])|token|bearer/i;
const REDACTED = '[REDACTED]';

/** 剥离代理响应里的凭据，或在审计中以占位符保留配置字段名。 */
export function sanitizeSensitiveFields(value: unknown, mode: 'omit' | 'redact'): unknown {
  function walk(node: unknown, depth: number): unknown {
    if (node === null || typeof node !== 'object') return node;
    // 审计遇到深层对象时整段遮盖，避免原样保存其中的凭据。
    if (depth > 10) return mode === 'redact' ? REDACTED : node;
    if (Array.isArray(node)) return node.map((item) => walk(item, depth + 1));

    return Object.fromEntries(Object.entries(node).flatMap(([key, child]) => {
      if (SECRET_FIELD_RE.test(key) || (mode === 'redact' && CONFIG_SECRET_FIELD_RE.test(key))) {
        return mode === 'redact' ? [[key, REDACTED]] : [];
      }
      return [[key, walk(child, depth + 1)]];
    }));
  }

  return walk(value, 0);
}
