/**
 * Shared plumbing for the vendor clients: deadlines, abort composition, body
 * decoding and error shaping.
 *
 * Everything here is plain ESM using only Node 20+ globals (`fetch`,
 * `AbortController`, `TextDecoder`), so the module runs unchanged under Node,
 * and stays easy to port to a Worker runtime later.
 *
 * @module util
 */

import { VERSION } from './version.mjs';

/** Cap on vendor text echoed into an error message. */
export const ERROR_TEXT_LIMIT = 300;
const utf8Decoder = new TextDecoder();

/**
 * Typed error for anything a vendor did wrong.
 *
 * `code` is stable and machine-routable; `vendor` names the culprit so the
 * caller can report a per-vendor reason list instead of one opaque failure.
 */
export class VendorError extends Error {
  /**
   * @param {string} message - human-readable failure reason.
   * @param {object} [options]
   * @param {string} [options.vendor] - vendor label that produced the error.
   * @param {string} [options.code] - stable code, defaults to `VENDOR_ERROR`.
   * @param {boolean} [options.failover] - whether the walk should continue.
   * @param {Error} [options.cause] - underlying error.
   * @param {number} [options.status] - HTTP status if known.
   */
  constructor(message, { vendor, code = 'VENDOR_ERROR', failover = !['BAD_REQUEST', 'ABORTED'].includes(code), cause, status } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'VendorError';
    this.code = code;
    this.vendor = vendor;
    this.failover = failover;
    if (status !== undefined) this.status = status;
  }
}

/** True for an error caused by an aborted signal. */
export function isAbortError(error) {
  return (
    error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
  );
}

/** Normalize any thrown value into the caller's abort reason. */
export function abortedError(signal, fallback) {
  const reason = signal?.reason;
  const error = new VendorError('Request was aborted by the caller', {
    code: 'ABORTED',
    failover: false,
    cause: reason instanceof Error ? reason : fallback instanceof Error ? fallback : undefined,
  });
  return error;
}

/** Throw if the caller already cancelled. */
export function throwIfAborted(signal) {
  if (signal?.aborted === true) throw abortedError(signal);
}

/**
 * Run `operation` under a per-vendor deadline composed with the caller's signal.
 *
 * The caller's abort wins over the deadline: it surfaces as `ABORTED`, while an
 * elapsed deadline normally surfaces as a failover-eligible `TIMEOUT`. The composed
 * controller is private, so the deadline never reaches the caller's signal, and
 * the abort listener is always removed.
 *
 * @template T
 * @param {(signal: AbortSignal) => Promise<T>} operation - receives the composed signal.
 * @param {AbortSignal | undefined} signal - the request's cancellation signal.
 * @param {number} timeoutMs - per-vendor deadline.
 * @param {string} label - vendor label for the timeout message.
 * @param {object} [options]
 * @param {boolean} [options.hard] - settle even if the operation does not respond to abort.
 * @param {() => Error | undefined} [options.timeoutError] - more precise evidence for an elapsed local deadline.
 * @returns {Promise<T>}
 */
export async function withDeadline(operation, signal, timeoutMs, label, { hard = false, timeoutError } = {}) {
  throwIfAborted(signal);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`${label} timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  const onAbort = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    if (!hard) return await operation(controller.signal);
    const stopped = new Promise((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    });
    return await Promise.race([operation(controller.signal), stopped]);
  } catch (error) {
    if (signal?.aborted === true) throw abortedError(signal, error);
    if (timedOut) {
      throw timeoutError?.() ?? new VendorError(`${label} timed out after ${timeoutMs}ms`, {
        vendor: label,
        code: 'TIMEOUT',
        cause: error,
      });
    }
    if (isAbortError(error)) throw abortedError(signal, error);
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Collapse whitespace runs into single spaces and keep only a short prefix. */
export function oneLine(text, limit = Infinity) {
  if (typeof text !== 'string') return '';
  const flat = text.replace(/\s+/gu, ' ').trim();
  return flat.length > limit ? `${flat.slice(0, limit).trimEnd()}…` : flat;
}

/** Flatten an error and its `cause` chain into one line. */
export function errorChain(value) {
  const parts = [];
  const seen = new Set();
  let current = value;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (current instanceof Error) {
      parts.push(current.message === '' ? current.name : current.message);
      current = current.cause;
    } else {
      parts.push(String(current));
      current = undefined;
    }
  }
  return parts.join(': ');
}

export function httpErrorCode(status) {
  if (status === 429) return 'RATE_LIMIT';
  if (status === 401 || status === 402 || status === 403) return 'AUTH';
  if (status === 408) return 'TIMEOUT';
  if ([404, 405, 410].includes(status) || status >= 500) return 'UPSTREAM';
  return status >= 400 && status < 500 ? 'BAD_REQUEST' : 'UPSTREAM';
}

/** Pull a vendor's stated reason out of an error body. */
export function reasonSuffix(text) {
  const raw = (text ?? '').trim();
  if (raw.length === 0) return '';
  try {
    const parsed = JSON.parse(raw);
    const candidate =
      (typeof parsed?.error === 'string' ? parsed.error : undefined) ??
      parsed?.error?.message ??
      parsed?.message ??
      parsed?.detail ??
      (Array.isArray(parsed?.errors) ? parsed.errors.join('; ') : undefined);
    if (typeof candidate === 'string' && candidate.length > 0) {
      return `: ${oneLine(candidate, ERROR_TEXT_LIMIT)}`;
    }
  } catch {
    // Not JSON: fall through to the raw body.
  }
  return `: ${oneLine(raw, ERROR_TEXT_LIMIT)}`;
}

/** Consume a stream through a hard byte cap without trusting Content-Length. */
export async function readBoundedBytes(response, limit, label) {
  const tooLarge = () => new VendorError(`${label} response exceeds ${limit} bytes`, {
    vendor: label, code: 'TOO_LARGE',
  });
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  const reader = response.body?.getReader();
  const chunks = [];
  let size = 0;
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) {
          await reader.cancel().catch(() => {});
          throw tooLarge();
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  if (chunks.length === 1 && chunks[0].byteOffset === 0 && chunks[0].byteLength === chunks[0].buffer.byteLength) {
    return chunks[0];
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

// HTTP validators and publication timestamps share the exact IMF-fixdate form.
export function parseHttpDate(value) {
  if (typeof value !== 'string' || value.length !== 29) return;
  const date = new Date(value);
  if (date.toUTCString() === value) return date.getTime();
}

// Retry-After is either seconds after receipt or an absolute HTTP date.
function retryAfterUntil(value) {
  const now = Date.now();
  value = value?.trim();
  const until = /^\d+$/.test(value) ? now + Number(value) * 1000
    : /^[A-Za-z]{3},/.test(value) ? Date.parse(value) : NaN;
  return Number.isFinite(until) && until > now ? until : 0;
}

async function requestForText(url, options, signal, label, { skipThrottleBody = false, observeRetryAt } = {}) {
  let response;
  try {
    response = await fetch(url, { ...options, signal });
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new VendorError(`${label} request failed: ${errorChain(error)}`, {
      vendor: label, code: 'NETWORK', cause: error,
    });
  }
  const retryHeader = response.status === 429 ? response.headers.get('retry-after') : null;
  const retryAt = retryHeader === null ? 0 : retryAfterUntil(retryHeader);
  if (retryAt && observeRetryAt && !response.redirected) {
    const value = retryHeader.trim();
    // Require an unambiguous wait before relying on headers alone. Do not
    // extend this route to Date.parse's other, permissive input forms.
    if (/^\d+$/u.test(value) || (value.length === 29 && new Date(retryAt).toUTCString() === value))
      observeRetryAt(retryAt);
  }
  if (retryAt && skipThrottleBody) {
    // An automatic reader can try its fallback as soon as the upstream has
    // answered. Release the unused body; do not wait for it to drain.
    void response.body?.cancel().catch(() => {});
    throw Object.assign(new VendorError(`${label} returned HTTP 429 with Retry-After`, {
      vendor: label, code: 'RATE_LIMIT',
    }), { retryAfterMs: retryAt - Date.now() });
  }
  let text;
  try {
    const bytes = await readBoundedBytes(response, 12 * 1024 * 1024, label);
    text = utf8Decoder.decode(bytes);
    throwIfAborted(signal);
  } catch (error) {
    if (isAbortError(error)) throw error;
    if (error instanceof VendorError) {
      if (error.code !== 'TOO_LARGE') throw error;
      if (response.ok)
        throw new VendorError(error.message, { vendor: label, code: 'INVALID_RESPONSE', cause: error });
      text = '';
    } else {
      throw new VendorError(`${label} response body could not be read: ${errorChain(error)}`, {
        vendor: label, code: 'NETWORK', cause: error,
      });
    }
  }
  if (!response.ok) {
    const error = new VendorError(`${label} returned HTTP ${response.status}${reasonSuffix(text)}`, {
      vendor: label, code: httpErrorCode(response.status), status: response.status,
    });
    if (retryAt > Date.now()) error.retryAfterMs = retryAt - Date.now();
    throw error;
  }
  if (!text.trim()) {
    throw new VendorError(`${label} returned an empty response body`, {
      vendor: label, code: response.status === 204 ? 'EMPTY' : 'INVALID_RESPONSE',
    });
  }
  return text;
}

export function postForText(url, payload, headers, signal, label, responsePolicy) {
  const multipart = payload instanceof FormData;
  return requestForText(url, {
    method: 'POST',
    headers: {
      ...(multipart ? {} : { 'content-type': 'application/json' }),
      accept: 'application/json, text/event-stream',
      'user-agent': userAgent(),
      ...headers,
    },
    body: multipart ? payload : JSON.stringify(payload),
  }, signal, label, responsePolicy);
}

export function getForText(url, headers, signal, label) {
  return requestForText(url, {
    method: 'GET', headers: { 'user-agent': userAgent(), ...headers },
  }, signal, label);
}

/** User-Agent sent on every outbound request. */
export function userAgent() {
  return `nue-web-mcp/${VERSION}`;
}

/**
 * Constant-time comparison of two byte arrays.
 *
 * Used to compare secret digests. The SHA-256 output has a fixed length, so
 * there is nothing to leak about length; this removes the prefix-timing signal
 * a `===` on the raw secret would give.
 *
 * @param {Uint8Array} a
 * @param {Uint8Array} b
 * @returns {boolean}
 */
export function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) diff |= a[index] ^ b[index];
  return diff === 0;
}
