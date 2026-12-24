import { VendorError, oneLine } from './util.mjs';

/** Validate and normalize a URL the model asked us to fetch. */
export function normalizeUrl(raw, publicOnly = false) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (trimmed.length === 0) {
    throw new VendorError('URL must not be empty', { code: 'BAD_REQUEST', failover: false });
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new VendorError(`Not a valid URL: ${oneLine(trimmed, 200)}`, {
      code: 'BAD_REQUEST',
      failover: false,
    });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new VendorError(`Only http(s) URLs can be fetched, got ${parsed.protocol}`, {
      code: 'BAD_REQUEST',
      failover: false,
    });
  }
  if (publicOnly) {
    const host = parsed.hostname.toLowerCase().replace(/\.$/u, '');
    if (parsed.username || parsed.password || !host.includes('.') || host.includes(':') ||
        /^\d+(?:\.\d+){3}$/u.test(host) || /(?:^|\.)(?:localhost|local|internal|lan|home|test|invalid)$/u.test(host)) {
      throw new VendorError('Only public DNS hostnames are allowed', { code: 'BLOCKED_TARGET', failover: false });
    }
  }
  return parsed.toString();
}

// Decode exactly once, as for a section ID. Keep the original URL spelling
// for identity and citation; a malformed escape supplies no decoded proof.
function decodedUrlFragment(url) {
  try { return decodeURIComponent(new URL(url).hash.slice(1)); }
  catch { return undefined; }
}

// A complete static HTML document can be cited even when a non-route,
// escaped browser destination lies outside our proven section grammar.
// This classification does not assert the fragment exists.
export function needsEscapedDocumentCitation(url) {
  const at = url.indexOf('#');
  if (at < 0 || sectionFragment(url) !== undefined) return false;
  const raw = url.slice(at + 1);
  if (!/%[0-9a-f]{2}/iu.test(raw) || raw.length > 480 || raw.includes(':~:') || /^[!/:?]/u.test(raw)) return false;
  const id = decodedUrlFragment(url);
  return Boolean(id && id !== raw && id.length <= 160 && !/^[!/:?]/u.test(id) &&
    !id.includes('%') && !id.includes(':~:') && !/[\u0000-\u0020\u007f/?!&=]/u.test(id));
}

export function sectionFragment(url) {
  const decoded = decodedUrlFragment(url);
  return decoded !== undefined && decoded.length <= 160 && /^[\p{L}\p{M}\p{N}_.:-]+$/u.test(decoded) &&
    !decoded.startsWith(':') ? decoded : undefined;
}

// Non-route, non-directive '=' anchor token (e.g. systemd's #Persistent=).
// Syntax alone never strips a hash; Direct requires an already-rendered
// same-document permalink witness for the requested token.
export const isEqualsAnchorId = id => typeof id === 'string' && id.length >= 2 && id.length <= 160 &&
  id.includes('=') && !/^[:=]/u.test(id) && /[\p{L}\p{N}]/u.test(id) && /^[\p{L}\p{M}\p{N}_.:=-]+$/u.test(id);

export function equalsAnchorFragment(url) {
  const at = url.indexOf('#');
  if (at < 0) return;
  const raw = url.slice(at + 1);
  if (!raw || raw.length > 480 || raw.includes(':~:') || /^[!/:?]/u.test(raw)) return;
  const id = decodedUrlFragment(url);
  if (!id || id.includes('%') || !isEqualsAnchorId(id)) return;
  return { raw, id };
}

// Some static API manuals use member signatures, which are stronger
// candidates than arbitrary browser hashes but are not proof of ownership.
const signatureName="[\\p{L}$_][\\p{L}\\p{M}\\p{N}$_]*";
const signatureDotted=signatureName+"(?:\\."+signatureName+")*";
const signatureType=signatureDotted+"(?:\\[\\]){0,4}(?:\\.\\.\\.)?";
const signatureShape=new RegExp("^(?:"+signatureDotted+"|<init>)"+"\\((?:"+signatureType+"(?:,"+signatureType+")*)?\\)$","u");
export function methodSignatureFragment(url) {
  if(!url.includes('#'))return;
  const id=decodedUrlFragment(url);
  return id&&id.length<=160&&id.endsWith(')')&&signatureShape.test(id)?id:undefined;
}

// Only the reader's existing section syntax can be downgraded to a
// document address. A route or other unknown fragment is left intact.
function documentAddress(url) {
  const at = url.indexOf('#');
  return at >= 0 && sectionFragment(url) !== undefined ? url.slice(0, at) : url;
}

const routePrefix = /^[!/]/u;

export function hasExplicitHashRoute(url) {
  const at = url.indexOf('#');
  if (at < 0) return false;
  const raw = url.slice(at + 1);
  return routePrefix.test(raw) || raw.includes('%') && routePrefix.test(decodedUrlFragment(url) ?? '');
}

// A reader that labels a recognized route or ambiguous escape must agree on
// the exact serialized hash. Do not extend its existing plain-page identity
// rules to other fragment shapes, which may be browser directives or app state.
export function readerIdentityHash(url) {
  const at = url.indexOf('#');
  if (at < 0) return '';
  const raw = url.slice(at + 1);
  const decoded = raw.includes('%') ? decodedUrlFragment(url) : raw;
  return decoded === undefined || routePrefix.test(decoded) || decoded.includes('%') ? url.slice(at) : '';
}

export function sectionRequestUrl(requestedUrl, finalUrl, reader, redirectFragment) {
  if (reader === 'direct') {
    if (redirectFragment === undefined) return requestedUrl;
    // Evidence for the original section may only link back to the request
    // when following it would reach that section, not a server-selected
    // different section, route, or an explicitly empty fragment.
    const requested = sectionFragment(requestedUrl);
    return requested && requested === sectionFragment(finalUrl + redirectFragment) ? requestedUrl : finalUrl;
  }
  // A hosted reader may return mutually different sourceURL and metadata.url.
  // Its unverified location hint cannot establish that a heading (including a
  // relative permalink in its text) belongs to the requested document.
  if (!finalUrl || finalUrl === requestedUrl) return requestedUrl;
  const doc = documentAddress(requestedUrl);
  return doc === documentAddress(finalUrl) ? requestedUrl : doc;
}

export function unscopedDocumentUrl(requestedUrl, finalUrl, reader) {
  const doc = documentAddress(requestedUrl);
  if (doc === requestedUrl) {
    if(reader==='direct'&&methodSignatureFragment(requestedUrl))return (finalUrl??requestedUrl).split('#',1)[0];
    return;
  }
  // Only Direct followed this redirect itself. Keep a hosted observation on
  // the requested resource, never on a different provider-reported page.
  return reader === 'direct' && finalUrl ? documentAddress(finalUrl) : doc;
}

// A same-document input can be represented losslessly by its literal
// fragment, including the '#'. Never infer it after redirects or normalizing
// an input spelling. The field name preserves the reason as well as the URL.
export function compactFragmentRequest(row) {
  if (!row.requestedUrl || !row.requestedUrl.startsWith(row.url + '#') ||
      !['unresolved', 'not_scoped'].includes(row.fragmentStatus)) return row;
  const { requestedUrl, fragmentStatus, ...rest } = row;
  const key = fragmentStatus === 'unresolved' ? 'unresolvedFragment' : 'unscopedFragment';
  return { ...rest, [key]: requestedUrl.slice(row.url.length) };
}

// Several inputs can fall back to the same document URL. Lookup and preview
// correlation must continue using the exact input, never another row's evidence.
export const requestedReadUrl = row => row.requestedUrl ??
  (row.unresolvedFragment || row.unscopedFragment ? row.url + (row.unresolvedFragment ?? row.unscopedFragment) : row.url);
