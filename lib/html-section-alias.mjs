import { Parser } from 'htmlparser2';
import { witnessHtmlSection } from './html-extraction.mjs';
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

function ordinaryParent(name, attrs) {
  return containers.has(name) && roles.has((attrs.role ?? '').trim().toLowerCase()) &&
    attrs['aria-hidden']?.trim().toLowerCase() !== 'true' &&
    !['hidden', 'inert', 'popover', 'style'].some(key => Object.hasOwn(attrs, key));
}

function ordinaryProse(name, attrs) {
  if (!proseElements.has(name)) return false;
  const keys = Object.keys(attrs);
  // Do not infer the purpose of a decorated node or an intervening wrapper.
  // Ordinary links are retained, but named anchors follow the boundary path.
  return !keys.length || (name === 'a' && keys.length === 1 && keys[0] === 'href');
}

function authorBoundaries(html, alias, opening, ending) {
  let depth = 0, excludedAt = 0, aliasOwners = 0, firstOwners = 0, lastOwners = 0;
  let openingAnchor, previousAnchorEnd, anchor, head, right;
  let leftParentClosed = false, unprovedFlow = false;
  const parser = new Parser({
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
  });
  parser.end(html);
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
export function authorSectionAlias(html, text, url, finalUrl, alias, head, right, normalize) {
  const physical = finalUrl.split('#', 1)[0];
  if (html.length > htmlLimit || url.split('#', 1)[0] !== physical) return false;
  const opening = targetBoundary(head, finalUrl, physical, false);
  const ending = targetBoundary(right, finalUrl, physical, true);
  if (!opening || !ending || new Set([alias, opening.id, ending.id]).size !== 3) return false;
  const points = authorBoundaries(html, alias, opening, ending);
  if (!points) return false;
  return witnessHtmlSection(html, finalUrl, text, {
    openingEnd: points[0], openingId: opening.id, openingOffset: opening.at,
    endingEnd: points[1], endingTag: ending.tag, endingOffset: ending.at,
  }, normalize);
}
