# Direct HTML section scopes and exact quotes

This contract covers `read_pages` with `reader: "direct"`, a wholly quoted
query, and a section locator on a complete static HTML page. It does not
describe browser scrolling, CSS or script visibility, other readers, or the
scope of a Fetch preview. The executable examples are in
[html-section-quote-properties.test.mjs](../test/html-section-quote-properties.test.mjs).

## Source and boundaries

Let **T** be the normalized Direct text of the same acquired representation.
Offsets are zero-based UTF-16 code units in **T**, with an exclusive end.
They are not positions in the raw HTML, a rendered browser, or a saved JSON
archive. An unscoped Direct Fetch of the same unchanged body can supply **T**
for an independent check. Fetch can use a section to choose its initial offset;
its later text and cursor still refer to the full normalized document.

For the ordinary section IDs covered here, decode the fragment once and match
case-sensitively, without Unicode normalization. The resolved row retains the
section URL, not an alternative spelling inferred from the text. The following
shapes illustrate how a start **a** and a right boundary **b** can be supported:

| Supported shape | Boundaries in **T** |
| --- | --- |
| Unique ordinary rendered heading with its own ID and unambiguous heading flow | Start at the heading; end before the next retained same- or higher-level heading, or at end of text. Lower-level headings stay inside. |
| Bare heading starting with a unique empty `a[name]`, with a proven next same- or higher-level heading under the same parent | Start at the first heading; end before the next heading. |
| A unique `dt[id]`, its own consecutive `dd` descriptions, and an explicit following sibling `dt` in the same `dl` | Start at the selected term; end before the following term. A shared definition or an unproven sibling does not establish this range. |
| A standalone legacy anchor immediately followed by a heading, with a proven right boundary | Start at the anchor. In the supported Texinfo paired-anchor form, end **before the first** of the right-hand anchors, even if the following heading's self-link points at the second. |

For structural witnesses, a matching ID in raw HTML is insufficient. The
required elements, ordering, ownership and adjacent boundaries must be
unambiguous in the supported markup; both endpoints must map back to the same
unchanged **T**. A comment, duplicate live owner (even outside retained prose),
or intervening region can defeat a witness without changing **T**. This is a
condition on witness-based ranges, not a guarantee of DOM uniqueness for all
historical rendered permalinks. A container's HTML `id` alone (for example,
`<section id="spacing">`) does not guarantee a recognized rendered anchor.

For a verified range, `passageScope` is `{ kind: "fragment", start: a, end: e }`,
where **e** is the greatest Unicode scalar boundary at or before
`min(b, a + 16000)`. The right boundary limits the evidence, even if the same
words appear outside it. When the legacy anchor itself was resolved but its
adjacent section body cannot be proven, the narrower range may still be a
`fragment`: in the adjacent-heading form it ends at that heading's start.
That range does not confer section provenance on the body after the heading.

## No verified scope

- For a recognized section ID with no resolved marker or structural range,
  `passageScope.kind` is `first_window`, from offset 0 through at most 200,000
  UTF-16 units, ending at a scalar boundary. Cite the document `url`. Preserve
  the input with `fragmentStatus: "unresolved"` plus `requestedUrl`, or with the
  literal `unresolvedFragment` in a compact same-document row. A literal hit in
  this window is document evidence only.
- An opaque route or browser directive need not be treated as a section ID.
  HTTP 206 or an unexpected Content-Range yields an observed body only, with
  no section scope, passages or source cursor.

## Quoted passage invariant

Let **[a,e)** be the returned scope and **Q** the literal inside the query's
quote marks. For each returned exact hit **p**, let **L** and **R** be its
`before` and `after` strings, using the empty string when omitted:

- `a ≤ p.start - L.length ≤ p.start < p.end ≤ p.end + R.length ≤ e`.
- `p.text = Q = T.slice(p.start, p.end)`, with `queryMatch: "exact"`.
- `L = T.slice(p.start - L.length, p.start)` and
  `R = T.slice(p.end, p.end + R.length)`. Each side is at most 96 UTF-16
  units and must not split a Unicode scalar.

Context may shrink or disappear under output budgets. Exact matching does not
include hidden link destinations, and this is a soundness contract for hits
that are returned, not an exhaustive search guarantee. An empty result is not
proof of absence from the original document or from an unresolved section.
