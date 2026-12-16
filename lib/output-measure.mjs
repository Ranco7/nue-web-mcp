// Wire budgets count serialized UTF-8 bytes and UTF-16 code units independently.
const nativeByteLength = typeof globalThis.Buffer?.byteLength === 'function'
  ? str => globalThis.Buffer.byteLength(str, 'utf8')
  : null;

export function utf8ByteLength(str) {
  if (nativeByteLength) return nativeByteLength(str);
  const len = str.length;
  let bytes = len;
  for (let i = 0; i < len; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) continue;
    if (code < 0x800) {
      bytes += 1;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 2;
        i++;
      } else {
        bytes += 2;
      }
    } else {
      bytes += 2;
    }
  }
  return bytes;
}

export function utf8Limit(args) {
  // maxTokens was always bytes. Keep the legacy limit, including when both are set.
  return Math.min(args.maxUtf8Bytes ?? Infinity, args.maxTokens ?? Infinity);
}
export function characterLimit(args) {
  return args.maxOutputChars ?? 24000;
}
export function serializedFits(raw, args) {
  if (raw.length > characterLimit(args)) return false;
  const bytes = utf8Limit(args);
  if (bytes === Infinity) return true;
  if (raw.length > bytes) return false;
  if (raw.length * 3 <= bytes) return true;
  return utf8ByteLength(raw) <= bytes;
}

export function resultSize(value, args) {
  return serializedFits(JSON.stringify(value), args);
}

// Offsets remain UTF-16, but boundaries we pick must not bisect a surrogate pair.
export function scalarBoundary(text, end) {
  const high = text.charCodeAt(end - 1);
  const low = text.charCodeAt(end);
  return high >= 0xd800 && high <= 0xdbff &&
    low >= 0xdc00 && low <= 0xdfff ? end - 1 : end;
}
export function utf16Prefix(text, limit) {
  return text.slice(0, scalarBoundary(text, Math.min(text.length, limit)));
}
