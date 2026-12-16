import { parseDocument, Parser } from 'htmlparser2';
import { witnessHtmlMethodList, witnessHtmlNamedHeading, witnessHtmlSection, witnessHtmlTerm } from './html-extraction.mjs';
import { evidenceFragment } from './passages.mjs';

const htmlLimit = 2 * 1024 * 1024;
const containers = new Set(['html', 'body', 'main', 'article', 'section', 'div']);
const roles = new Set(['', 'main', 'article', 'region', 'document']);
// This is a witness for simple document flow, not a registry of landmarks.
const proseElements = new Set(['p', 'ul', 'ol', 'li', 'blockquote', 'pre', 'span', 'a']);
const white = /^[\t\n\f\r ]*$/u;
// These checks apply to actual token bounds, not to apparent tags in source text.
const emptyAnchorTag = /^<a[\t\n\f\r ]+(?:name|id)[\t\n\f\r ]*=[\t\n\f\r ]*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)[\t\n\f\r ]*>$/iu;
const idHeading = /^<h[1-6][\t\n\f\r ]+id[\t\n\f\r ]*=[\t\n\f\r ]*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)[\t\n\f\r ]*>$/iu;
const explicitEmptyAnchorEnd = /^[\t\n\f\r ]*<\/a[\t\n\f\r ]*>$/iu;
const explicitHeadingEnd = /^<\/h[1-6][\t\n\f\r ]*>$/iu;

function ordinaryAttributes(attrs) {
  return roles.has((attrs.role ?? '').trim().toLowerCase()) &&
    attrs['aria-hidden']?.trim().toLowerCase() !== 'true' &&
    !['hidden', 'inert', 'popover', 'style'].some(key => Object.hasOwn(attrs, key));
}

function ordinaryParent(name, attrs) {
  return containers.has(name) && ordinaryAttributes(attrs);
}

function ordinaryProse(name, attrs) {
  if (!proseElements.has(name)) return false;
  const keys = Object.keys(attrs);
  // Do not infer the purpose of a decorated node or an intervening wrapper.
  // Ordinary links are retained, but named anchors follow the boundary path.
  return !keys.length || (name === 'a' && keys.length === 1 && keys[0] === 'href');
}

// Keep exact parser attributes for the nodes the proof may classify. Other
// nodes can still be ID owners, including hidden and malformed markup.
const structuralTags = [...new Set(['', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', ...containers, ...proseElements])];
const tagCode = new Map(structuralTags.map((name, i) => [name, i]));
const OPEN = 1, IMPLIED = 2, HREF_ONLY = 4, emptyAttrs = Object.freeze({}), hrefOnlyAttrs = Object.freeze({ href: '' });
const maxEvents = 32768, maxAttributes = 4096, maxAttributeChars = 65536;

function playStructure(html, shared, positions, handlers) {
  if (shared.tape) {
    const { words, attributes } = shared.tape;
    for (let i = 0; i < words.length; i += 3) {
      const flags = words[i], name = structuralTags[flags >> 3], implied = Boolean(flags & IMPLIED);
      positions.endIndex = words[i + 2];
      if (flags & OPEN) {
        positions.startIndex = words[i + 1];
        const attrs = (flags & HREF_ONLY) ? hrefOnlyAttrs : (attributes.get(i) ?? emptyAttrs);
        handlers.onopentag(name, attrs, implied);
      } else handlers.onclosetag(name, implied);
    }
    return;
  }
  const words = [], attributes = new Map();
  let attributeCount = 0, attributeChars = 0, keep = true;
  function stopRecording() {
    keep = false;
    words.length = 0;
    attributes.clear();
  }
  function record(code, flags, start, end, attrs) {
    if (words.length === maxEvents * 3) return stopRecording();
    if (attrs) {
      let keysLen = 0, soleKey;
      for (const key in attrs) {
        if (Object.hasOwn(attrs, key)) {
          keysLen++;
          soleKey = key;
        }
      }
      if (keysLen === 1 && soleKey === 'href' && structuralTags[code] === 'a') {
        flags |= HREF_ONLY;
      } else if (keysLen > 0) {
        attributeCount += keysLen;
        if (attributeCount > maxAttributes) return stopRecording();
        for (const key in attrs) {
          if (!Object.hasOwn(attrs, key)) continue;
          attributeChars += key.length + attrs[key].length;
          if (attributeChars > maxAttributeChars) return stopRecording();
        }
        attributes.set(words.length, attrs);
      }
    }
    words.push((code << 3) | flags, start, end);
  }
  const parser = new Parser({
    onopentag(name, attrs, implied) {
      positions.startIndex = parser.startIndex;
      positions.endIndex = parser.endIndex;
      handlers.onopentag(name, attrs, implied);
      if (!keep) return;
      const code = tagCode.get(name) ?? 0;
      record(code, OPEN | (implied ? IMPLIED : 0), parser.startIndex, parser.endIndex,
        code ? attrs : (attrs.id ? { id: attrs.id } : undefined));
    },
    onclosetag(name, implied) {
      positions.endIndex = parser.endIndex;
      handlers.onclosetag(name, implied);
      if (keep) record(tagCode.get(name) ?? 0, implied ? IMPLIED : 0, 0, parser.endIndex);
    },
  });
  // Overflow does not affect the first proof, which just used the streaming
  // parser, or subsequent proofs, which must not see any partial tape.
  parser.end(html);
  shared.tape = keep ? { words, attributes } : false;
}

function authorBoundaries(html, alias, opening, ending, shared) {
  let depth = 0, excludedAt = 0, aliasOwners = 0, firstOwners = 0, lastOwners = 0;
  let openingAnchor, previousAnchorEnd, anchor, head, right;
  let leftParentClosed = false, unprovedFlow = false;
  let parser;
  const handlers = {
    onopentag(name, attrs, implied) {
      const ordinary = excludedAt === 0;
      depth++;
      if (ordinary && !ordinaryParent(name, attrs)) excludedAt = depth;
      const id = attrs.id, legacy = name === 'a' ? attrs.name : undefined;
      if (id === alias || legacy === alias) aliasOwners++;
      if (id === opening.id || legacy === opening.id) firstOwners++;
      const ownsRight = id === ending.id || legacy === ending.id;
      if (ownsRight) lastOwners++;
      if (implied) return;
      const start = parser.startIndex, openEnd = parser.endIndex + 1;
      if (head && !right && !unprovedFlow) {
        if (head.closed && !leftParentClosed && name === ending.tag && ownsRight &&
            (name === 'a' ? emptyAnchorTag : idHeading).test(html.slice(start, openEnd))) {
          right = { depth, openEnd, closed: false };
        } else if (!ordinaryProse(name, attrs)) unprovedFlow = true;
      }
      if (!ordinary) return;
      if (name === 'a' && (legacy || id) && !Object.hasOwn(attrs, 'href')) {
        // Do not choose a winner from a chain of adjacent named anchors.
        const isolated = previousAnchorEnd === undefined || !white.test(html.slice(previousAnchorEnd, start));
        openingAnchor = { depth, openEnd, requested: isolated && legacy === alias &&
          emptyAnchorTag.test(html.slice(start, openEnd)) };
      } else if (name === opening.tag && id === opening.id && anchor &&
          depth === anchor.depth && white.test(html.slice(anchor.end, start)) &&
          idHeading.test(html.slice(start, openEnd))) {
        head = { depth, openEnd, closed: false };
      }
    },
    onclosetag(name, implied) {
      const end = parser.endIndex + 1;
      if (name === 'a' && openingAnchor?.depth === depth) {
        if (!implied && explicitEmptyAnchorEnd.test(html.slice(openingAnchor.openEnd, end))) {
          previousAnchorEnd = end;
          if (openingAnchor.requested) anchor = { depth, end };
        }
        openingAnchor = undefined;
      }
      if (!implied && name === opening.tag && head?.depth === depth && !head.closed) {
        const start = html.lastIndexOf('<', end - 1);
        head.closed = start >= head.openEnd && explicitHeadingEnd.test(html.slice(start, end));
      }
      if (!implied && name === ending.tag && right?.depth === depth && !right.closed) {
        const start = html.lastIndexOf('<', end - 1);
        right.closed = name === 'a' ? explicitEmptyAnchorEnd.test(html.slice(right.openEnd, end))
          : start >= right.openEnd && explicitHeadingEnd.test(html.slice(start, end));
      }
      if (head && depth === head.depth - 1) leftParentClosed = true;
      if (excludedAt === depth) excludedAt = 0;
      depth--;
    },
  };
  if (shared && shared.tape !== false) {
    parser = { startIndex: 0, endIndex: 0 };
    playStructure(html, shared, parser, handlers);
  } else {
    parser = new Parser(handlers);
    parser.end(html);
  }
  if (aliasOwners === 1 && firstOwners === 1 && lastOwners === 1 && head?.closed && right?.closed)
    return [head.openEnd, right.openEnd];
}

function targetBoundary(boundary, finalUrl, physical, allowAnchor) {
  const heading = /^(#{1,6})[ \t]+\S.*\[\]\(([^)\n]{1,1800})\)$/u.exec(boundary.line);
  const anchor = !heading && allowAnchor && /^\[\]\(([^)\n]{1,1800})\)$/u.exec(boundary.line);
  const href = heading?.[2] || anchor?.[1];
  if (!href || !URL.canParse(href, finalUrl)) return;
  const target = new URL(href, finalUrl).href;
  const id = evidenceFragment(target);
  if (!id || target.split('#', 1)[0] !== physical) return;
  return { ...boundary, id, tag: heading ? 'h' + heading[1].length : 'a' };
}

const legacyMethod = id => /^([A-Za-z_$][\w$]*)-[\w.$:[\]-]*-$/u.exec(id)?.[1];
const methodSpacer = node => (node.type === 'text' || node.type === 'comment') && white.test(node.data);
function followingMethodNode(node) {
  do { node = node.next; } while (node && methodSpacer(node));
  return node;
}
const opensThrough = (html, node) => html.indexOf('>', node.startIndex) + 1;
function explicitMethodClose(html, node) {
  const close = html.lastIndexOf('<', node.endIndex);
  return close > node.startIndex && new RegExp('^</' + node.name + '\\s*>$', 'iu').test(html.slice(close, node.endIndex + 1));
}
function methodListHeading(html, list, method, noArgs = false) {
  if (list?.name !== 'ul' || !ordinaryAttributes(list.attribs)) return;
  const items = list.children.filter(node => !methodSpacer(node));
  const [item] = items;
  if (items.length !== 1 || item.name !== 'li' || !ordinaryAttributes(item.attribs) ||
      item.endIndex >= list.endIndex || !explicitMethodClose(html, item) || !explicitMethodClose(html, list)) return;
  const [head, signature] = item.children.filter(node => !methodSpacer(node));
  if (!/^h[1-6]$/u.test(head?.name ?? '') || signature?.name !== 'pre' ||
      !bareHeading.test(html.slice(head.startIndex, opensThrough(html, head))) ||
      Object.keys(signature.attribs).length ||
      ![head, signature].every(node => explicitMethodClose(html, node))) return;
  const plain = node => node.children.every(child => child.type === 'text');
  if (!plain(head) || head.children.map(child => child.data).join('').trim() !== method) return;
  const signatureText = [];
  for (const part of signature.children) {
    if (part.type === 'text') signatureText.push(part.data);
    else if (part.name === 'a' && ordinaryAttributes(part.attribs) && plain(part))
      signatureText.push(...part.children.map(child => child.data));
    else return;
  }
  const declaration = /^(?:[\w$.]+\s+)+([A-Za-z_$][\w$]*)\s*\(([^()\r\n]*)\)$/u.exec(signatureText.join('').trim());
  if (declaration?.[1] === method && (!noArgs || !declaration[2].trim())) return head;
}

function authorMethodListAlias(html, text, finalUrl, alias, head, ending, normalize) {
  const method = /^([A-Za-z_$][\w$]*)--$/u.exec(alias)?.[1];
  const neighbor = legacyMethod(ending?.id ?? '');
  // The list marker and two matching method labels gate a bounded DOM proof.
  if (html.length > 128 * 1024 || !method || !neighbor || ending.tag !== 'a' || ending.id === alias ||
      head.line.replace(/^#{1,6}[ \t]+/u, '') !== method) return false;
  let left, right;
  const nodes = [parseDocument(html, { withStartIndices: true, withEndIndices: true })];
  while (nodes.length) {
    const node = nodes.pop(), attrs = node.attribs;
    const name = node.name === 'a' ? attrs.name : undefined;
    if (name === alias || attrs?.id === alias) {
      if (left || name !== alias) return false;
      left = node;
    }
    if (name === ending.id || attrs?.id === ending.id) {
      if (right || name !== ending.id) return false;
      right = node;
    }
    for (const child of node.children ?? []) nodes.push(child);
  }
  const empty = node => node?.children.every(methodSpacer) && explicitMethodClose(html, node) &&
    emptyAnchorTag.test(html.slice(node.startIndex, opensThrough(html, node)));
  if (!empty(left) || !empty(right) || left.parent !== right.parent) return false;
  for (let parent = left.parent; parent?.type === 'tag'; parent = parent.parent)
    if (!(ordinaryParent(parent.name, parent.attribs) ||
        (parent.name === 'ul' || parent.name === 'li' || parent.name === 'ol') && ordinaryAttributes(parent.attribs))) return false;
  const list = followingMethodNode(left);
  if (!list || followingMethodNode(list) !== right) return false;
  const title = methodListHeading(html, list, method, true);
  // The next item proves where to stop, not which overload its link names.
  const nextTitle = methodListHeading(html, followingMethodNode(right), neighbor);
  if (!title || title.name !== nextTitle?.name) return false;
  return witnessHtmlMethodList(html, finalUrl, text, opensThrough(html, title), opensThrough(html, right), head.at, ending.at, normalize);
}

/** Certify both sides from one acquired HTML document and one unchanged render. */
export function authorSectionAlias(html, text, url, finalUrl, alias, head, right, normalize, shared) {
  const physical = finalUrl.split('#', 1)[0];
  if (html.length > htmlLimit || url.split('#', 1)[0] !== physical) return false;
  const ending = targetBoundary(right, finalUrl, physical, true);
  if (head.methodList) return authorMethodListAlias(html, text, finalUrl, alias, head, ending, normalize);
  const opening = targetBoundary(head, finalUrl, physical, false);
  if (!opening || !ending || new Set([alias, opening.id, ending.id]).size !== 3) return false;
  const points = authorBoundaries(html, alias, opening, ending, shared);
  if (!points) return false;
  return witnessHtmlSection(html, finalUrl, text, {
    openingEnd: points[0], openingId: opening.id, openingOffset: opening.at,
    endingEnd: points[1], endingTag: ending.tag, endingOffset: ending.at,
  }, normalize, shared);
}


const possibleTerms = /<dt[\t\n\f\r ]+id[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))[\t\n\f\r ]*>/giu;
const termWithId = new RegExp('^' + possibleTerms.source + '$', 'iu');
const bareDescription = /^<dd[\t\n\f\r ]*>$/iu;
const explicitTermEnd = /^<\/dt[\t\n\f\r ]*>$/iu;
const explicitDescriptionEnd = /^<\/dd[\t\n\f\r ]*>$/iu;
const explicitListEnd = /^<\/dl[\t\n\f\r ]*>$/iu;

const ordinaryTermMarkup = new Set([...proseElements,
  'b', 'br', 'cite', 'code', 'em', 'i', 'kbd', 'samp', 'small', 'strong', 'var']);

function authorTermBoundaries(html, id, focusOnly) {
  let depth = 0, excludedAt = 0, owners = 0, list, points;
  let style = false, embeddedCss = false;
  const parser = new Parser({
    onopentag(name, attrs, implied) {
      if (focusOnly && !implied) {
        if (name === 'style') style = true;
        // A stylesheet link carrying a data URL is another embedded style
        // body. Parse the URL protocol, not CSS or its transfer encoding.
        else if (name === 'link' && attrs.rel?.toLowerCase().split(/[\t\n\f\r ]+/u).includes('stylesheet') &&
            attrs.href && URL.canParse(attrs.href) && new URL(attrs.href).protocol === 'data:') embeddedCss = true;
      }
      if (attrs.id === id || name === 'a' && attrs.name === id) owners++;
      if (points) return; // Keep checking ownership and CSS, but no longer track flow.
      const child = list?.child;
      // A focused Fetch uses the statically evidenced term only. Do not
      // extend that privilege into styled, hidden or non-prose descendants.
      if (focusOnly && list?.term && child && depth > list.depth &&
          (child.openEnd === list.term || child.description) &&
          (implied || !ordinaryTermMarkup.has(name) || !ordinaryAttributes(attrs))) child.opaque = true;
      const ordinary = excludedAt === 0;
      depth++;
      if (ordinary && (implied || !ordinaryParent(name, attrs))) excludedAt = depth;
      const start = parser.startIndex, openEnd = parser.endIndex + 1;
      if (ordinary && name === 'dl' && !implied && ordinaryAttributes(attrs)) {
        list = { depth, openEnd };
        return;
      }
      if (!list || depth !== list.depth + 1) return;
      const prev = list.previous;
      const adjacent = !implied && white.test(html.slice(prev?.end ?? list.openEnd, start));
      const item = { name, openEnd };
      if (list.term) {
        if (adjacent && prev?.closed && name === 'dd' &&
            (prev.openEnd === list.term || prev.description) && bareDescription.test(html.slice(start, openEnd))) {
          item.description = true;
        } else {
          if (adjacent && prev?.closed && prev.description && name === 'dt' && ordinaryAttributes(attrs))
            item.rightOf = list.term;
          list.term = undefined;
        }
      }
      // Multiple adjacent terms may share a description. Do not treat them
      // as independently proven definition ranges.
      if (adjacent && name === 'dt' && attrs.id === id &&
          (!prev || prev.name === 'dd' && prev.closed) && termWithId.test(html.slice(start, openEnd)))
        list.term = openEnd;
      list.child = item;
    },
    ontext(text) {
      if (style && !white.test(text)) embeddedCss = true;
    },
    onclosetag(name, implied) {
      if (focusOnly && name === 'style') style = false;
      if (points) return;
      if (list && depth === list.depth + 1) {
        const child = list.child;
        const end = parser.endIndex + 1;
        const expected = name === 'dt' ? explicitTermEnd : name === 'dd' ? explicitDescriptionEnd : undefined;
        child.end = end;
        child.closed = !implied && child.name === name && expected?.test(html.slice(parser.startIndex, end));
        if (child.opaque) list.term = undefined;
        if (child.rightOf && child.closed) list.points = [child.rightOf, child.openEnd];
        list.previous = child;
      }
      if (list && depth === list.depth) {
        if (!implied && name === 'dl' && list.points &&
            explicitListEnd.test(html.slice(parser.startIndex, parser.endIndex + 1))) points = list.points;
        list = undefined;
      }
      if (excludedAt === depth) excludedAt = 0;
      depth--;
    },
  });
  parser.end(html);
  // No stylesheet interpretation: any actual nonempty embedded stylesheet
  // can alter visibility anywhere in the document, even after this term.
  if (owners === 1 && !embeddedCss) return points;
}

/** Prove one term and its own descriptions, ending at a real sibling term. */
export function authorDefinitionTerm(html, text, url, finalUrl, id, normalize, focusOnly = false) {
  if (html.length > htmlLimit || url.split('#', 1)[0] !== finalUrl.split('#', 1)[0]) return;
  // This is only a cheap negative screen; tokens in examples, comments and
  // attribute values can never establish ownership. An entity still goes
  // through the actual HTML parser's own attribute decoding.
  for (const [, double, single, bare] of html.matchAll(possibleTerms)) {
    const raw = double ?? single ?? bare;
    if (raw !== id && !raw.includes('&')) continue;
    const points = authorTermBoundaries(html, id, focusOnly);
    return points && witnessHtmlTerm(html, finalUrl, text, points[0], points[1], normalize);
  }
}


// This narrow form occurs in WebKit's authored blog HTML. Requiring a
// literal leading name under a bare heading makes the negative check cheap
// and avoids sending ordinary heading-ID pages through another parser.
const nestedNamedCandidate = /<h[1-6][\t\n\f\r ]*>[\t\n\f\r ]*<a[\t\n\f\r ]+name[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))[\t\n\f\r ]*>[\t\n\f\r ]*<\/a[\t\n\f\r ]*>/giu;
const bareHeading = /^<h[1-6][\t\n\f\r ]*>$/iu;

// The new witness is limited to simple published prose, headings and the
// image markup used by the target pages. Other markup keeps the old fallback.
const simpleSectionTags = new Set(['p', 'br', 'hr', 'em', 'strong', 'b', 'i', 'span', 'code', 'pre',
  'ul', 'ol', 'li', 'blockquote', 'figure', 'figcaption', 'picture']);
const sectionTagAttributes = new Map([
  ['a', new Set(['href', 'name'])],
  ['source', new Set(['srcset', 'type', 'media'])],
  ['img', new Set(['loading', 'decoding', 'src', 'alt', 'width', 'height', 'class', 'srcset', 'sizes'])],
]);
const ownHeadingAttributes = new Set(['id']);
const sectionVoidTags = new Set(['br', 'hr', 'source', 'img']);
const sectionHeadingTag = /^h[1-6]$/u;
const sectionAttributeValue = /[\t\n\f\r ]+([a-z][a-z0-9-]*)[\t\n\f\r ]*=[\t\n\f\r ]*(?:"[^"]*"|'[^']*'|[^\s"'=<>\x60]+)/iy;

function ordinarySectionToken(name, raw) {
  if (!simpleSectionTags.has(name) && !sectionTagAttributes.has(name) && !sectionHeadingTag.test(name)) return false;
  // The bare tag stripper would stop at an early '>' even if the parser
  // correctly treated it as an attribute value. Reject such tokens.
  const opening = /^<([a-z][a-z0-9]*)\b([^<>]*)>$/iu.exec(raw);
  if (!opening || opening[1].toLowerCase() !== name) return false;
  const allowed = sectionHeadingTag.test(name) ? ownHeadingAttributes : sectionTagAttributes.get(name);
  const attrs = opening[2], seen = new Set();
  let cursor = 0;
  for (;;) {
    sectionAttributeValue.lastIndex = cursor;
    const attribute = sectionAttributeValue.exec(attrs);
    if (!attribute) break;
    const key = attribute[1].toLowerCase();
    if (!allowed?.has(key) || seen.has(key)) return false;
    seen.add(key);
    cursor = sectionAttributeValue.lastIndex;
  }
  const tail = attrs.slice(cursor);
  return white.test(tail) || sectionVoidTags.has(name) && /^[\t\n\f\r ]*\/$/u.test(tail);
}

function authorNamedHeadingPoints(html, id) {
  let depth = 0, excludedAt = 0, templateAt = 0, owners = 0;
  let head, anchor, left, right, pictureAt = 0, done = false;
  const inSection = () => !head?.boundary && Boolean(left || head?.owns);
  const parser = new Parser({
    onopentag(name, attrs, implied) {
      if (!templateAt && (attrs.id === id || name === 'a' && attrs.name === id)) owners++;
      depth++;
      if (name === 'template' && !templateAt) {
        // The current renderer may stop at an inner literal close and
        // expose an inert tail. No template is required in the proven form.
        if (inSection()) done = true;
        templateAt = depth;
      }
      if (done || templateAt) return;
      const start = parser.startIndex, openEnd = parser.endIndex + 1;
      if (inSection()) {
        const pictureChild = pictureAt && depth === pictureAt + 1 && (name === 'source' || name === 'img');
        if (implied || !ordinarySectionToken(name, html.slice(start, openEnd)) ||
            pictureAt && !pictureChild || name === 'source' && !pictureChild) {
          done = true;
          return;
        }
        if (name === 'picture') pictureAt = depth;
      }
      const ordinary = !implied && excludedAt === 0;
      if (!excludedAt && (!ordinary || !ordinaryParent(name, attrs))) excludedAt = depth;
      if (!implied && name === 'a' && attrs.name === id && head && !left && depth === head.depth + 1 &&
          white.test(html.slice(head.openEnd, start)) && emptyAnchorTag.test(html.slice(start, openEnd)))
        anchor = { depth, openEnd };
      if (!sectionHeadingTag.test(name)) {
        if (left && depth === left.depth && containers.has(name)) done = true;
        return;
      }
      const level = Number(name[1]);
      if (!left && ordinary && bareHeading.test(html.slice(start, openEnd)))
        head = { name, depth, level, openEnd };
      if (left && level <= left.level) {
        if (ordinary && depth === left.depth && ordinaryAttributes(attrs))
          head = { name, depth, openEnd, boundary: true };
        else done = true;
      }
    },
    ontext() {
      if (done || templateAt || !inSection()) return;
      const raw = html.slice(parser.startIndex, parser.endIndex + 1);
      if (raw.includes('<') || pictureAt && !white.test(raw)) done = true;
    },
    oncomment() { if (!templateAt && inSection()) done = true; },
    onprocessinginstruction() { if (!templateAt && inSection()) done = true; },
    onclosetag(name, implied) {
      if (templateAt === depth) templateAt = 0;
      if (pictureAt === depth) pictureAt = 0;
      if (!done && !templateAt) {
        const end = parser.endIndex + 1;
        if (inSection() && (depth >= (left?.depth ?? head.depth)) && !sectionVoidTags.has(name)) {
          const close = html.lastIndexOf('<', end - 1);
          const matched = /^<\/([a-z][a-z0-9]*)[\t\n\f\r ]*>$/iu.exec(html.slice(close, end));
          if (implied || matched?.[1].toLowerCase() !== name) done = true;
        }
        if (anchor?.depth === depth && name === 'a') {
          if (!implied && explicitEmptyAnchorEnd.test(html.slice(anchor.openEnd, end))) head.owns = true;
          anchor = undefined;
        }
        if (head?.depth === depth && head.name === name) {
          const close = html.lastIndexOf('<', end - 1);
          const valid = !implied && close >= head.openEnd && explicitHeadingEnd.test(html.slice(close, end));
          if (head.boundary) {
            if (valid) right = head.openEnd;
            done = true;
          } else if (valid && head.owns) left = head;
          head = undefined;
        }
        // Never follow the last heading to a different parent container.
        if (left && depth === left.depth - 1) done = true;
        if (excludedAt === depth) excludedAt = 0;
      }
      depth--;
    },
  });
  parser.end(html);
  if (owners === 1 && left && right) return [left.openEnd, right];
}

export function authorNamedHeadingSection(html, text, url, finalUrl, id, normalize) {
  if (html.length > htmlLimit || url.split('#', 1)[0] !== finalUrl.split('#', 1)[0]) return;
  for (const [, double, single, bare] of html.matchAll(nestedNamedCandidate)) {
    if ((double ?? single ?? bare) !== id) continue;
    const positions = authorNamedHeadingPoints(html, id);
    return positions && witnessHtmlNamedHeading(html, finalUrl, text, positions[0], positions[1], normalize);
  }
}
