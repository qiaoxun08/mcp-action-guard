import { createHash } from 'node:crypto';

const DEFAULT_SECRET_KEY_PATTERN = /(token|secret|password|passwd|api[_-]?key|authorization|cookie|private[_-]?key|credential)/i;
const SECRET_VALUE_PATTERNS = [
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]'],
  [/\b(Basic\s+)[A-Za-z0-9+/=]{8,}/gi, '$1[REDACTED]'],
  [/\b(sk-[A-Za-z0-9_-]{12,})\b/g, '[REDACTED]'],
  [/\b(eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g, '[REDACTED]'],
  [/\b(AKIA[0-9A-Z]{16})\b/g, '[REDACTED]'],
  [/\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, '[REDACTED]'],
  [/\b(xox[baprs]-[A-Za-z0-9-]{10,})\b/g, '[REDACTED]'],
  [/\b(npm_[A-Za-z0-9]{20,})\b/g, '[REDACTED]'],
  [/\b(AIza[0-9A-Za-z_-]{30,})\b/g, '[REDACTED]'],
  [/\b((?:mongodb(?:\+srv)?|postgres(?:ql)?|mysql|redis|rediss|amqp|amqps):\/\/)([^:\s/@]+):([^@\s/]+)@/gi, '$1$2:[REDACTED]@'],
];

export function canonicalJson(value, seen = new WeakSet()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonicalJson only accepts finite numbers.');
    return JSON.stringify(value);
  }
  if (typeof value === 'bigint') return JSON.stringify(value.toString());
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new TypeError('canonicalJson only accepts valid Date values.');
    return JSON.stringify(value.toISOString());
  }
  if (typeof value !== 'object') {
    throw new TypeError(`canonicalJson does not support ${typeof value} values.`);
  }
  if (seen.has(value)) throw new TypeError('canonicalJson rejects circular structures.');
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => canonicalJson(item, seen)).join(',')}]`;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('canonicalJson only accepts JSON values and Date instances.');
    }
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key], seen)}`).join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

export function sha256Json(value) {
  return createHash('sha256').update(canonicalJson(value ?? null)).digest('hex');
}

function redactString(input) {
  let output = input;
  for (const [pattern, replacement] of SECRET_VALUE_PATTERNS) {
    output = output.replace(pattern, replacement);
  }
  return output;
}

export function redactSecrets(value, extraKeys = [], seen = new WeakSet()) {
  if (typeof value === 'string') return redactString(value);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactSecrets(item, extraKeys, seen));
    }
    if (value instanceof Date) return value.toISOString();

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
  } finally {
    seen.delete(value);
  }
}
