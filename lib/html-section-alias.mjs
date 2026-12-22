import { Parser, parseDocument } from 'htmlparser2';
import { htmlToText, witnessHtmlNamedHeading, witnessHtmlSection, witnessHtmlTerm, witnessSiblingNamedHeading } from './html-extraction.mjs';
import { evidenceFragment } from './passages.mjs';

const htmlLimit = 2 * 1024 * 1024; // UTF-16 code units, like the parser offsets.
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

/** Certify both sides from one acquired HTML document and one unchanged render. */
export function authorSectionAlias(html, text, url, finalUrl, alias, head, right, normalize, shared) {
  const physical = finalUrl.split('#', 1)[0];
  if (html.length > htmlLimit || url.split('#', 1)[0] !== physical) return false;
  const opening = targetBoundary(head, finalUrl, physical, false);
  const ending = targetBoundary(right, finalUrl, physical, true);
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
const canContainDfn = /<dfn(?=[\t\n\f\r />])/iu;
// Hidden or context-dependent content cannot establish a prose definition.
const nonDefinitionFlow = new Set(['head', 'script', 'style', 'title', 'noscript', 'textarea',
  'xmp', 'iframe', 'noembed', 'noframes', 'svg', 'math', 'select', 'datalist', 'object',
  'canvas', 'audio', 'video', 'details', 'table']);

function headingDefinitionOwners(html, wanted) {
  const owners = new Map(), definitions = new Map(), headings = new Map();
  const relevant = id => Boolean(id && (!wanted || wanted.has(id)));
  const count = id => { if (relevant(id)) owners.set(id, (owners.get(id) ?? 0) + 1); };
  let depth = 0, templateAt = 0, blockedAt = 0, headingAt = 0;
  let head, definition, unsupported = false;
  const parser = new Parser({
    onopentag(name, attrs, implied) {
      depth++;
      if (templateAt) return;
      // The parser decodes both owner spellings. A template element can own
      // an ID, but its descendants are not owners in the active document.
      count(attrs.id);
      if (name === 'a' && attrs.name !== attrs.id) count(attrs.name);
      if (name === 'template') { templateAt = depth; return; }
      if (name === 'base') { unsupported = true; parser.pause(); return; }
      if (!blockedAt && (nonDefinitionFlow.has(name) || !ordinaryAttributes(attrs))) blockedAt = depth;
      if (implied || blockedAt) return;
      if (sectionHeadingTag.test(name)) {
        if (headingAt) return;
        headingAt = depth;
        if (relevant(attrs.id)) head = { depth, start: parser.startIndex, id: attrs.id, tag: name, hrefs: [] };
      } else if (head && name === 'a' && attrs.href) {
        head.hrefs.push(attrs.href);
      } else if (!headingAt && !definition && name === 'dfn' && relevant(attrs.id)) {
        definition = { depth, id: attrs.id };
      }
    },
    onclosetag(name, implied) {
      if (templateAt) {
        if (templateAt === depth) {
          if (implied || name !== 'template') unsupported = true;
          templateAt = 0;
        }
      } else {
        const end = parser.endIndex + 1;
        if (definition?.depth === depth) {
          if (!implied && name === 'dfn') definitions.set(definition.id, end);
          definition = undefined;
        }
        if (head?.depth === depth) {
          if (!implied && head.tag === name && end - head.start <= 4096 && head.hrefs.length)
            headings.set(head.id, { start: head.start, end, tag: name, hrefs: head.hrefs });
          head = undefined;
        }
        if (headingAt === depth) headingAt = 0;
        if (blockedAt === depth) blockedAt = 0;
      }
      depth--;
    },
  });
  parser.end(html);
  return !unsupported && definitions.size ? { owners, definitions, headings } : false;
}

/** Reject only a proved cross-reference, without inventing a dfn section. */
export function authorHeadingDefinitionReference(html, url, finalUrl, id, line, shared) {
  const physical = finalUrl.split('#', 1)[0];
  if (html.length > htmlLimit || url.split('#', 1)[0] !== physical) return false;
  const heading = targetBoundary({ line }, finalUrl, physical, false);
  if (!heading || heading.id === id) return false;
  const literal = url.slice(url.indexOf('#') + 1);
  let index = shared?.headingDefinitionOwners;
  if (index === undefined) {
    // The HTML index is lazy and confined to the same acquired batch body.
    // A single read only keeps the owner IDs relevant to its own candidate.
    index = canContainDfn.test(html) && headingDefinitionOwners(html, shared ? undefined : new Set([id, heading.id, literal]));
    if (shared) shared.headingDefinitionOwners = index;
  }
  if (!index || index.owners.get(id) !== 1 || index.owners.get(heading.id) !== 1 ||
      literal !== id && index.owners.has(literal)) return false;
  const head = index.headings.get(heading.id);
  if (head?.tag !== heading.tag || !(index.definitions.get(id) <= head.start)) return false;
  const referenced = head.hrefs.some(href => {
    if (!URL.canParse(href, finalUrl)) return false;
    const target = new URL(href, finalUrl).href;
    return target.split('#', 1)[0] === physical && evidenceFragment(target) === id;
  });
  // Confirm that the actual native heading is the disputed rendered line.
  return referenced && htmlToText(html.slice(head.start, head.end), finalUrl).text.trim() === line;
}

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

const sectionIdCandidate = /<section[\t\n\f\r ]+id[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))[\t\n\f\r ]*>/giu;
const bareSectionId = new RegExp('^' + sectionIdCandidate.source + '$', 'iu');
const explicitSectionEnd = /^<\/section[\t\n\f\r ]*>$/iu;

// Native section ownership proves the body; heading witnesses only locate its
// unchanged rendered boundaries. An invisible gap must not expand ownership.
function containerSectionPoints(html, id, literalId) {
  const frames = [], owners = new Map();
  let left, right, interrupted = false;
  const count = value => { if (value) owners.set(value, (owners.get(value) ?? 0) + 1); };
  const parser = new Parser({
    onopentag(name, attrs, implied) {
      const parent = frames.at(-1), start = parser.startIndex, openEnd = parser.endIndex + 1;
      const frame = {
        name, openEnd, parent, id: attrs.id, inert: parent?.inert || name === 'template',
        ordinary: !implied && (parent?.ordinary ?? true) && ordinaryParent(name, attrs),
      };
      frames.push(frame);
      // The template element owns its own ID; its inert descendants do not.
      if (parent?.inert) return;
      count(attrs.id);
      if (name === 'a' && attrs.name !== attrs.id) count(attrs.name);
      if (interrupted || right?.end) return;

      if (!left || left.end && !right) {
        const eligible = frame.ordinary && name === 'section' && attrs.id &&
          bareSectionId.test(html.slice(start, openEnd));
        if (!left) {
          if (eligible && attrs.id === id) left = frame;
        } else if (eligible && parent === left.parent && attrs.id !== id &&
            white.test(html.slice(left.end, start))) {
          right = frame;
        } else interrupted = true;
        return;
      }

      const section = right ?? left;
      if (parent === section && !section.heading) {
        if (implied || !bareHeading.test(html.slice(start, openEnd)) ||
            !white.test(html.slice(section.openEnd, start)) || right && name !== left.heading.name) {
          interrupted = true;
        } else section.heading = frame;
      } else if (!right && left.heading && sectionHeadingTag.test(name) && name[1] <= left.heading.name[1]) {
        interrupted = true;
      }
    },
    onclosetag(name, implied) {
      const frame = frames.pop();
      if (!frame || frame.name !== name || name === 'template' && implied) interrupted = true;
      if (interrupted || frame.inert) return;
      const section = right ?? left;
      if (!section || section.end || frame !== section && frame !== section.heading) return;
      const end = parser.endIndex + 1;
      const close = html.slice(html.lastIndexOf('<', end - 1), end);
      if (frame === section.heading) {
        if (!implied && explicitHeadingEnd.test(close)) frame.closed = true;
        else interrupted = true;
      } else if (!implied && explicitSectionEnd.test(close) && section.heading?.closed) {
        section.end = end;
      } else interrupted = true;
    },
  });
  parser.end(html);
  // Browsers try the literal fragment before its percent-decoded spelling.
  if (!interrupted && right?.end && owners.get(id) === 1 && owners.get(right.id) === 1 &&
      (literalId === id || !owners.has(literalId))) return [left.heading.openEnd, right.heading.openEnd];
}

export function authorContainerSection(html, text, url, finalUrl, id, normalize) {
  if (html.length > htmlLimit || url.split('#', 1)[0] !== finalUrl.split('#', 1)[0]) return;
  let decoded, parser;
  for (const [tag, double, single, bare] of html.matchAll(sectionIdCandidate)) {
    const raw = double ?? single ?? bare;
    if (raw.includes('&')) {
      decoded = undefined;
      if (parser) parser.reset();
      else parser = new Parser({
        onopentag(name, attrs, implied) {
          if (!implied && name === 'section') decoded = attrs.id;
        },
      });
      parser.end(tag);
      if (decoded !== id) continue;
    } else if (raw !== id) continue;
    const points = containerSectionPoints(html, id, url.slice(url.indexOf('#') + 1));
    return points && witnessHtmlNamedHeading(html, finalUrl, text, points[0], points[1], normalize);
  }
}

// A publisher may put an explicit empty named anchor immediately before an
// ID-less heading and use a hidden "#" self-permalink inside that heading.
// Require this small authored shape on both boundaries. The permalink is
// ownership evidence only: UI chrome is still removed by the normal renderer.
function hiddenSelfHeading(html, frame, end, id, forbidId) {
  if (end - frame.start > 1024 || !explicitHeadingEnd.test(html.slice(html.lastIndexOf('<', end - 1), end))) return false;
  const document = parseDocument(html.slice(frame.start, end));
  const [node] = document.children;
  if (document.children.length !== 1 || node?.name !== frame.name ||
      Object.keys(node.attribs).some(a => a !== 'class')) return false;
  let own = 0, label = false;
  for (const child of node.children) {
    if (child.type === 'text') {
      if (!white.test(child.data)) label = true;
      continue;
    }
    const controls = child.name === 'span' && Object.keys(child.attribs).every(a => a === 'class')
      ? child.children : [child];
    for (const control of controls) {
      if (control.type === 'text' && white.test(control.data)) continue;
      if (control.name !== 'a' || control.attribs['aria-hidden'] !== 'true' ||
          !/^#[A-Za-z0-9_.:-]+$/u.test(control.attribs.href ?? '') ||
          Object.keys(control.attribs).some(a => !['href', 'class', 'aria-hidden'].includes(a)) ||
          control.children.length !== 1 || control.children[0].type !== 'text') return false;
      if (control.attribs.href === '#' + id) {
        if (control.children[0].data !== '#') return false;
        own++;
      } else if (forbidId && (control.attribs.href === '#' + forbidId || control.children[0].data === '#')) {
        return false;
      }
    }
  }
  return label && own === 1;
}

// Only ordinary prose and simple option lists can connect the two proven
// boundaries. A hidden title or wrapper can disappear from canonical text
// while leaving its sibling/descendant prose; its raw boundary must still win.
const siblingFlowTags = new Set(['p', 'dl', 'dt', 'dd', 'samp', 'var', 'a',
  'code', 'em', 'strong', 'b', 'i', 'ul', 'ol', 'li', 'br']);
const siblingFlowClasses = new Map([
  ['dl', new Set(['table'])],
  ['samp', new Set(['option', 'file'])],
  ['var', new Set(['var'])],
  ['a', new Set(['ref'])],
  ['em', new Set(['emph'])],
  ['code', new Set(['code'])],
  ['ul', new Set(['itemize mark-bullet'])],
]);
const siblingExampleClasses = new Map([
  ['div', 'example'],
  ['pre', 'example-preformatted'],
]);
function plainSiblingFlow(name, attrs) {
  if (siblingExampleClasses.has(name)) {
    const keys = Object.keys(attrs);
    return keys.length === 1 && keys[0] === 'class' && attrs.class === siblingExampleClasses.get(name);
  }
  return siblingFlowTags.has(name) && Object.entries(attrs).every(([key, value]) =>
    (key === 'class' && Boolean(siblingFlowClasses.get(name)?.has(value))) ||
    (name === 'a' && (key === 'href' || key === 'data-manual' && /^[a-z0-9_-]+$/iu.test(value))));
}

function nestedOptionAnchor(name, attrs, parent, leftParent) {
  if (name !== 'a' || !parent?.inDl || parent === leftParent) return false;
  const keys = Object.keys(attrs);
  return keys.length === 2 && attrs.class === 'anchor' &&
    typeof attrs.id === 'string' && attrs.id.length > 0 && !white.test(attrs.id);
}

const pairFlowClasses = new Map([
  ['samp', 'samp'],
  ['code', 'command'],
]);
function pairOnlySiblingFlow(name, attrs) {
  if (!pairFlowClasses.has(name)) return false;
  const keys = Object.keys(attrs);
  return keys.length === 1 && keys[0] === 'class' && attrs.class === pairFlowClasses.get(name);
}

const pairFirstAnchorTag = /^<a(?:[\t\n\f\r ]+(?:class|id)[\t\n\f\r ]*=[\t\n\f\r ]*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)){2}[\t\n\f\r ]*>$/iu;
function pairFirstAnchor(name, attrs, raw, leftId) {
  if (name !== 'a' || !pairFirstAnchorTag.test(raw)) return false;
  const keys = Object.keys(attrs);
  return keys.length === 2 && attrs.class === 'anchor' &&
    typeof attrs.id === 'string' && attrs.id.length > 0 && !white.test(attrs.id) && attrs.id !== leftId;
}

function siblingNamedPoints(html, leftId, headingTag) {
  // Track all id / a[name] owners to EOF, including hidden and malformed markup,
  // so duplicates of either leftId or the discovered sibling rightId are rejected.
  const frames = [], owners = new Map();
  let adjacent, leftParent, inFlow = false, inPairGap = false, usedPairFlow = false, interrupted = false;
  let leftAnchor, leftHead, rightFirst, rightAnchor, rightHead, rightId;
  const rejectFlowBoundary = () => { if (inFlow || inPairGap) interrupted = true; };
  const parser = new Parser({
    onopentag(name, attrs, implied) {
      const parent = frames.at(-1);
      const start = parser.startIndex, openEnd = parser.endIndex + 1;
      const legacy = name === 'a' ? attrs.name : undefined;
      const attrId = attrs.id;
      if (attrId) owners.set(attrId, (owners.get(attrId) ?? 0) + 1);
      if (legacy && legacy !== attrId) owners.set(legacy, (owners.get(legacy) ?? 0) + 1);
      const ordinary = (parent?.ordinary ?? true) && !implied;
      const frame = {
        name, start, openEnd, parent,
        ordinary: ordinary && ordinaryParent(name, attrs),
        inDl: inFlow && (parent?.inDl || name === 'dl'),
      };
      const prior = parent?.lastChildAnchor;
      if (prior !== undefined) parent.lastChildAnchor = undefined;
      if (ordinary && name === 'a' && (legacy || attrId) && emptyAnchorTag.test(html.slice(start, openEnd))) {
        frame.emptyAnchor = true;
        if (legacy && (prior === undefined ||
            !white.test(html.slice(prior, start).replace(/<!--[\s\S]*?-->/gu, ''))) &&
            (legacy === leftId || (inFlow && parent === leftParent && legacy !== leftId))) {
          frame.id = legacy;
        }
      }
      if (ordinary && adjacent && parent === adjacent.parent && sectionHeadingTag.test(name) &&
          white.test(html.slice(adjacent.end, start))) frame.anchor = adjacent;
      adjacent = undefined;
      if (inFlow) {
        if (frame.id && frame.id !== leftId && parent === leftParent) {
          rightId = frame.id;
          inFlow = false;
        } else if (ordinary && parent === leftParent &&
            (prior === undefined || !white.test(html.slice(prior, start).replace(/<!--[\s\S]*?-->/gu, ''))) &&
            pairFirstAnchor(name, attrs, html.slice(start, openEnd), leftId)) {
          frame.pairFirst = true;
          frame.pairFirstId = attrId;
          inFlow = false;
          inPairGap = true;
        } else if (parent?.nestedAnchor) {
          interrupted = true;
        } else if (!implied && nestedOptionAnchor(name, attrs, parent, leftParent)) {
          frame.nestedAnchor = true;
        } else if (!implied && pairOnlySiblingFlow(name, attrs)) {
          usedPairFlow = true;
        } else if (implied || !plainSiblingFlow(name, attrs)) {
          interrupted = true;
        }
      } else if (inPairGap) {
        if (rightFirst && ordinary && parent === leftParent && name === 'a' &&
            legacy && !attrId && legacy !== leftId && legacy !== rightFirst.id &&
            emptyAnchorTag.test(html.slice(start, openEnd)) &&
            white.test(html.slice(rightFirst.end, start))) {
          frame.emptyAnchor = true;
          frame.id = legacy;
          rightId = legacy;
        } else {
          interrupted = true;
        }
        inPairGap = false;
      }
      frames.push(frame);
    },
    oncomment: rejectFlowBoundary,
    onprocessinginstruction: rejectFlowBoundary,
    oncdatastart: rejectFlowBoundary,
    ontext() {
      if (inFlow && html.slice(parser.startIndex, parser.endIndex + 1).includes('<')) interrupted = true;
      if (inPairGap && !white.test(html.slice(parser.startIndex, parser.endIndex + 1))) interrupted = true;
    },
    onclosetag(name, implied) {
      const frame = frames.pop();
      if ((inFlow || inPairGap) && (frame === leftParent || !frame || frame.name !== name || implied && name !== 'br'))
        interrupted = true;
      if (implied || !frame || frame.name !== name) return;
      const end = parser.endIndex + 1;
      if (inPairGap) {
        if (frame.pairFirst && explicitEmptyAnchorEnd.test(html.slice(frame.openEnd, end))) {
          rightFirst = { openEnd: frame.openEnd, parent: frame.parent, id: frame.pairFirstId, end };
        } else interrupted = true;
        return;
      }
      if (inFlow && frame.nestedAnchor && !explicitEmptyAnchorEnd.test(html.slice(frame.openEnd, end)))
        interrupted = true;
      if (frame.emptyAnchor && explicitEmptyAnchorEnd.test(html.slice(frame.openEnd, end))) {
        if (frame.parent) frame.parent.lastChildAnchor = end;
        if (frame.id) {
          adjacent = { openEnd: frame.openEnd, parent: frame.parent, id: frame.id, end };
          if (frame.id === leftId && !leftAnchor) leftAnchor = adjacent;
          else if (frame.id === rightId && !rightAnchor) rightAnchor = adjacent;
        }
      }
      if (frame.anchor && hiddenSelfHeading(html, frame, end, frame.anchor.id,
          frame.anchor.id === rightId ? rightFirst?.id : undefined)) {
        if (frame.anchor.id === leftId && !leftHead) {
          leftHead = frame;
          leftParent = frame.parent;
          inFlow = true;
        } else if (frame.anchor.id === rightId && !rightHead) {
          rightHead = frame;
        }
      }
    },
  });
  parser.end(html);
  const leftLevel = Number(leftHead?.name[1]);
  const rightLevel = Number(rightHead?.name[1]);
  if (interrupted || inFlow || inPairGap || !leftAnchor || !rightAnchor || !leftHead || !rightHead ||
      (!rightFirst && usedPairFlow) ||
      owners.get(leftId) !== 1 || owners.get(rightId) !== 1 ||
      (rightFirst && (owners.get(rightFirst.id) !== 1 || rightFirst.parent !== leftAnchor.parent)) ||
      leftAnchor.parent !== rightAnchor.parent || leftHead.name !== headingTag ||
      (rightFirst ? rightLevel !== leftLevel + 1 : !(rightLevel <= leftLevel + 1)) ||
      !(leftAnchor.openEnd < leftHead.openEnd &&
        (rightFirst
          ? leftHead.openEnd < rightFirst.openEnd && rightFirst.openEnd < rightAnchor.openEnd &&
            rightAnchor.openEnd < rightHead.openEnd
          : leftHead.openEnd < rightAnchor.openEnd))) return;
  return rightFirst
    ? {
        points: [leftAnchor.openEnd, leftHead.openEnd, rightFirst.openEnd, rightAnchor.openEnd, rightHead.openEnd],
        rightFirstId: rightFirst.id, rightId, rightLevel,
      }
    : { points: [leftAnchor.openEnd, leftHead.openEnd, rightAnchor.openEnd], rightId };
}

function findStandaloneAnchorOffset(text, from, finalUrl, physical, id) {
  const anchorLine = /^[ \t]*\[\]\([^)\n]{1,1800}\)[ \t]*$/gmu;
  anchorLine.lastIndex = from;
  for (let m; (m = anchorLine.exec(text)); ) {
    const bound = targetBoundary({ line: m[0].trim(), at: m.index }, finalUrl, physical, true);
    if (bound?.tag === 'a' && bound.id === id) return m.index;
  }
}

function nextLineAt(text, after) {
  const lineEnd = text.indexOf('\n', after);
  if (lineEnd < 0) return;
  let at = lineEnd + 1;
  while (at < text.length) {
    const end = text.indexOf('\n', at);
    const stop = end < 0 ? text.length : end;
    const line = text.slice(at, stop).trim();
    if (line) return { line, at };
    if (end < 0) return;
    at = end + 1;
  }
}

const methodId = /^([A-Za-z_$][\w$]*)-[\w.$:[\]-]*-$/u;
const emptyMethodAnchorBody = /^[\t\n\f\r ]*(?:<!--[\t\n\f\r ]*-->[\t\n\f\r ]*)?$/u;
function matchesMethod(signature, id) {
  const declaration = /^(?:[\w$.]+\s+)+([A-Za-z_$][\w$]*)\s*\(([^()\r\n]*)\)$/u.exec(signature.trim());
  if (!declaration || declaration[1] !== methodId.exec(id)?.[1]) return false;
  return id.endsWith('--') ? !declaration[2].trim() : Boolean(declaration[2].trim());
}

// Old Javadoc places the member *outside* its anchor, in a one-item list.
// Track just the two named members, not a DOM or a second copy of the prose.
function methodListPoints(html, leftId, rightId, tag) {
  const members = new Map([leftId, rightId].map(id => [id, { id, owners: 0 }]));
  const stack = [];
  const spaced = (a, b) => a !== undefined && a <= b && white.test(html.slice(a, b));
  const parser = new Parser({
    onopentag(name, attrs, implied) {
      const parent = stack.at(-1), previous = parent?.last;
      const start = parser.startIndex, openEnd = parser.endIndex + 1;
      const ordinary = !implied && (parent?.ordinary ?? true);
      const listTag = name === 'ul' || name === 'ol' || name === 'li';
      const node = { name, start, openEnd, ordinary: ordinary &&
        (listTag ? ordinaryAttributes(attrs) : ordinaryParent(name, attrs)) };
      stack.push(node);
      if (parent) parent.last = node;
      const named = name === 'a' && members.get(attrs.name), byId = members.get(attrs.id);
      if (byId && byId !== named) byId.owners++;
      if (named) {
        named.owners++;
        if (ordinary && emptyAnchorTag.test(html.slice(start, openEnd))) {
          named.parent = parent;
          named.anchor = node;
          node.member = named;
        }
      }
      const after = previous?.member;
      if (after && previous === after.anchor && name === 'ul' && node.ordinary && spaced(previous.end, start)) {
        after.list = node;
        node.member = after;
      }
      const m = parent?.member;
      if (!m) return;
      if (parent === m.list && !previous && name === 'li' && node.ordinary && spaced(parent.openEnd, start)) {
        m.item = node;
      } else if (parent === m.item && !previous && name === tag && !implied &&
          spaced(parent.openEnd, start) && bareHeading.test(html.slice(start, openEnd))) {
        m.head = node;
        node.text = '';
      } else if (parent === m.item && previous && previous === m.head && name === 'pre' &&
          !implied && !Object.keys(attrs).length && spaced(previous.end, start)) {
        m.signature = node;
        node.text = '';
      } else if (parent === m.signature && name === 'a' && !implied && ordinaryAttributes(attrs)) {
        node.textOwner = parent;
      } else {
        if (parent === m.head || parent === m.signature || parent.textOwner) m.invalid = true;
        return;
      }
      node.member = m;
    },
    ontext(value) {
      const node = stack.at(-1), field = node?.textOwner ?? node;
      if (field?.text !== undefined) field.text += value;
    },
    onclosetag(name, implied) {
      const node = stack.pop(), m = node.member;
      if (!m) return;
      const end = parser.endIndex + 1, close = html.lastIndexOf('<', end - 1);
      if (implied || node.name !== name || html.slice(close, end).toLowerCase() !== '</' + name + '>') {
        m.invalid = true;
        return;
      }
      node.end = end;
      if (node === m.anchor && !emptyMethodAnchorBody.test(html.slice(node.openEnd, close)) ||
          node === m.list && (!m.item || node.last !== m.item || !spaced(m.item.end, close))) m.invalid = true;
    },
  });
  parser.end(html);
  const [left, right] = members.values();
  if ([left, right].some(m => m.owners !== 1 || m.invalid || !m.anchor || !m.list?.end ||
      m.head?.text.trim() !== methodId.exec(m.id)?.[1] || !m.signature ||
      !matchesMethod(m.signature.text, m.id)) || left.parent !== right.parent ||
      !spaced(left.list.end, right.anchor.start)) return;
  return [left.anchor.openEnd, left.head.openEnd, right.anchor.openEnd];
}

export function authorSiblingNamedHeading(html, text, url, finalUrl, id, start, head, right, normalize) {
  const physical = finalUrl.split('#', 1)[0];
  if (html.length > htmlLimit || url.split('#', 1)[0] !== physical || /<base(?=[\s/>])/iu.test(html)) return false;
  const end = targetBoundary(right, finalUrl, physical, true);
  const heading = /^(#{1,6})[ \t]+[^#[\]]/u.exec(head.line);
  // Adjacent visible anchors remain ambiguous even when invisible comments
  // or filtered wrappers separated their raw tokens.
  const before = text.slice(Math.max(0, start - 2000), start).trimEnd().split('\n').at(-1)?.trim();
  if (!heading || end?.tag !== 'a' || end.id === id || targetBoundary(head, finalUrl, physical, false) ||
      before && /^\[\]\([^\n]*\)$/u.test(before)) return false;
  const tag = 'h' + heading[1].length;
  let found;
  if (head.methodList) {
    if (html.length > 128 * 1024 || !/^[A-Za-z_$][\w$]*--$/u.test(id) || !methodId.test(end.id) ||
        url.slice(url.indexOf('#') + 1) !== id) return false;
    const after = head.at + head.line.length;
    const signature = /^\n+```\n([^\n]{1,512})\n```(?:\n|$)/u.exec(text.slice(after, after + 540));
    if (!signature || !matchesMethod(signature[1], id)) return false;
    const points = methodListPoints(html, id, end.id, tag);
    if (points) found = { points, rightId: end.id };
  } else found = siblingNamedPoints(html, id, tag);
  if (!found) return false;
  if (found.rightFirstId) {
    const firstAt = found.rightFirstId === end.id
      ? right.at
      : findStandaloneAnchorOffset(text, right.at, finalUrl, physical, found.rightFirstId);
    if (firstAt === undefined) return false;
    const second = nextLineAt(text, firstAt);
    const secondBound = second && targetBoundary(second, finalUrl, physical, true);
    const nextHead = secondBound?.tag === 'a' && secondBound.id === found.rightId
      ? nextLineAt(text, second.at) : undefined;
    const nextHeading = nextHead && /^(#{1,6})[ \t]+[^#[\]]/u.exec(nextHead.line);
    if (!nextHeading || nextHeading[1].length !== found.rightLevel ||
        targetBoundary(nextHead, finalUrl, physical, false)) return false;
    return witnessSiblingNamedHeading(html, finalUrl, text, normalize, [
      { openEnd: found.points[0], offset: start, kind: 'anchor' },
      { openEnd: found.points[1], offset: head.at, kind: 'heading' },
      { openEnd: found.points[2], offset: firstAt, kind: 'anchor' },
      { openEnd: found.points[3], offset: second.at, kind: 'anchor' },
      { openEnd: found.points[4], offset: nextHead.at, kind: 'heading' },
    ]) ? firstAt : false;
  }
  const rightAt = found.rightId === end.id
    ? right.at
    : findStandaloneAnchorOffset(text, right.at, finalUrl, physical, found.rightId);
  if (rightAt === undefined) return false;
  return witnessSiblingNamedHeading(html, finalUrl, text, normalize, [
    { openEnd: found.points[0], offset: start, kind: 'anchor' },
    { openEnd: found.points[1], offset: head.at, kind: 'heading' },
    { openEnd: found.points[2], offset: rightAt, kind: 'anchor' },
  ]) ? rightAt : false;
}
