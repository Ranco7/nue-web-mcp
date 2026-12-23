import { DomUtils, parseDocument } from 'htmlparser2';

// Preformatted RFCs sometimes use "5 - Title". A number and dash alone could
// just be prose. Locate both publisher-owned headings in the literal output.
export function adjacentRfcHeadings(html, text, number) {
  if (!html || !text.includes('\n' + number + ' - ')) return;
  const levels = number.split('.');
  const last = Number(levels.at(-1));
  if (levels.length > 5 || !Number.isSafeInteger(last)) return;
  const next = [...levels.slice(0, -1), last + 1].join('.');
  const ids = ['section-' + number, 'section-' + next];
  const doc = parseDocument(html, { withStartIndices: true, withEndIndices: true });
  if (doc.children.some(el => !(el.type === 'comment' || (el.type === 'text' && !el.data.trim()) ||
      el.name === 'pre' || el.name === 'hr'))) return;
  const level = levels.length + 1;
  const boundary = new RegExp('(?:^|[\\t\\n\\f\\r ])h[1-' + level + '](?:$|[\\t\\n\\f\\r ])', 'u');
  const headings = [];
  let printed = true;
  const owners = DomUtils.findAll(el => {
    if (!['a', 'span', 'pre', 'hr'].includes(el.name)) printed = false;
    // A nested or additionally styled heading can end the section even though
    // it cannot certify an offset. Collect barriers in document order.
    const rank = el.attribs['aria-level'];
    if (boundary.test(el.attribs.class) || /(?:^|[\t\n\f\r ])heading(?:$|[\t\n\f\r ])/u.test(el.attribs.role) &&
        (!/^[1-6]$/u.test(rank) || Number(rank) <= level)) headings.push(el);
    return ids.includes(el.attribs.id) || (el.name === 'a' && ids.includes(el.attribs.name));
  }, doc.children);
  // An actual dashed selflink vetoes a weaker dotted lookalike if its extent
  // cannot be proved. Pages with no such author marker retain the old reader.
  if (!owners.some(a => a.name === 'a' && a.attribs.id === ids[0] && a.attribs.href === '#' + ids[0] &&
      a.parent?.name === 'span' && a.parent.children[0] === a && DomUtils.textContent(a.parent).startsWith(number + ' - '))) return;
  if (!printed || owners.length !== 2) return null;

  const i = headings.indexOf(owners[0].parent);
  if (i < 0 || headings[i + 1] !== owners[1].parent) return null;
  const offsets = [];
  for (const [j, anchor] of owners.entries()) {
    const head = anchor.parent, pre = head.parent;
    // An inline label could share its spelling with an unrelated whole line.
    if (html[head.startIndex - 1] !== '\n' || !/^\r?\n/u.test(html.slice(head.endIndex + 1, head.endIndex + 3))) return null;
    if (head.name !== 'span' || pre.name !== 'pre' || pre.parent !== doc ||
        anchor.name !== 'a' || anchor.attribs.id !== ids[j] || anchor.attribs.href !== '#' + ids[j] ||
        anchor.attribs.class !== 'selflink' || Object.keys(anchor.attribs).length !== 3 ||
        anchor.children.length !== 1 || anchor.children[0].type !== 'text' || anchor.children[0].data !== (j ? next : number) ||
        head.children[0] !== anchor || head.attribs.class !== 'h' + level || Object.keys(head.attribs).length !== 1 ||
        Object.keys(pre.attribs).some(key => key !== 'class' || pre.attribs.class !== 'newpage')) return null;
    // Accept simple titles, including a visible inline citation. If markup or
    // duplicate rendered lines make their location ambiguous, keep it unresolved.
    if (head.children.slice(1).some(el => el.type !== 'text' && !(el.name === 'a' &&
        Object.keys(el.attribs).length === 1 && el.attribs.href && el.children.every(n => n.type === 'text')))) return null;
    const line = DomUtils.textContent(head);
    if (line.includes('\n') || line.length > 160) return null;
    const needle = '\n' + line + '\n', at = text.indexOf(needle);
    if (at < 0 || text.indexOf(needle, at + 1) >= 0) return null;
    offsets.push(at + 1);
  }
  return offsets[1] > offsets[0] ? offsets : null;
}
