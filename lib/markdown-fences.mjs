const fenceMarker = /`{3,}|~{3,}/.source;
const markerLines = markers => new RegExp('^ {0,3}(' + markers + ')([^\\r\\n]*)', 'gm');
const fenceLines = markerLines(fenceMarker);
const structureLines = markerLines(fenceMarker + '|' + /#{1,6}(?=[ \t\r\n]|$)/.source);

// A small, offset-preserving subset of CommonMark for top-level source blocks.
// Headings are visible only outside code; an unfinished fence consumes the rest
// of the source without producing a complete example.
export function markdownBlocks(text, { includeHeadings = false } = {}) {
  let open;
  const blocks = [];
  const marks = includeHeadings ? structureLines : fenceLines;
  for (const { 0: line, 1: run, 2: tail, index } of text.matchAll(marks)) {
    if (run[0] === '#') {
      if (!open) blocks.push({
        level: run.length, title: tail.replace(/[ \t]+#+[ \t]*$/u, '').trim(),
      });
    } else if (open) {
      if (run[0] === open.char && run.length >= open.width && /^[ \t]*$/u.test(tail)) {
        const span = { start: open.start, end: index + line.length, body: text.slice(open.bodyStart, index) };
        if (includeHeadings) { span.info = open.info; span.bodyStart = open.bodyStart; }
        blocks.push(span);
        open = undefined;
      }
    } else if (run[0] !== '`' || !tail.includes('`')) {
      const eol = index + line.length;
      const bodyStart = Math.min(text.length, eol + (text.startsWith('\r\n', eol) ? 2 : 1));
      open = { start: index, char: run[0], width: run.length, info: includeHeadings ? tail.trim() : undefined, bodyStart };
    }
  }
  return blocks;
}
