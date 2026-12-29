import { createHash } from 'node:crypto';

const DEFAULT_SECRET_KEY_PATTERN = /(token|secret|password|passwd|api[_-]?key|authorization|cookie|private[_-]?key|credential)/i;
const BEARER_PATTERN = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const SK_PATTERN = /\b(sk-[A-Za-z0-9_-]{12,})\b/g;

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

export function sha256Json(value) {
  return createHash('sha256').update(canonicalJson(value ?? null)).digest('hex');
}

function redactString(input) {
  return input
    .replace(BEARER_PATTERN, '$1[REDACTED]')
    .replace(SK_PATTERN, '[REDACTED]');
}

export function redactSecrets(value, extraKeys = [], seen = new WeakSet()) {
  if (typeof value === 'string') return redactString(value);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactSecrets(item, extraKeys, seen));
  }

  const lowerExtras = new Set(extraKeys.map((k) => String(k).toLowerCase()));
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (DEFAULT_SECRET_KEY_PATTERN.test(key) || lowerExtras.has(key.toLowerCase())) {
      out[key] = '[REDACTED]';
    } else {
      out[key] = redactSecrets(val, extraKeys, seen);
    }
  }
  return out;
}
