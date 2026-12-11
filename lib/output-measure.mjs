// Wire budgets count serialized UTF-8 bytes and UTF-16 code units independently.
const encoder = new TextEncoder();

export function utf8Limit(args) {
  // maxTokens was always bytes. Keep the legacy limit, including when both are set.
  return Math.min(args.maxUtf8Bytes ?? Infinity, args.maxTokens ?? Infinity);
}
export function characterLimit(args) {
  return args.maxOutputChars ?? 24000;
}
export function serializedFits(raw, args) {
  const bytes = utf8Limit(args);
  return raw.length <= characterLimit(args) &&
    (bytes === Infinity || encoder.encode(raw).length <= bytes);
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
