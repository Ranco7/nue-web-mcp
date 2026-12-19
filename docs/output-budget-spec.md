# Logical JSON budgets and saved output

This spec covers a JSON result and its saved JSON pagination. The MCP
envelope, separate image blocks, source fetch budgets, and source cursors are
outside its scope. Its executable checks are in
[test/output-budget-properties.test.mjs](../test/output-budget-properties.test.mjs).

## Serialization budget

For one successful logical result object **R**, let **J = JSON.stringify(R)**.
After the tool normalizes its inputs:

- **C** is `maxOutputChars`, or 24,000 when omitted.
- **B** is the smaller of `maxUtf8Bytes` and legacy `maxTokens`, treating an
  omitted byte limit as unlimited. Both count UTF-8 bytes, not tokens.
- **J.length ≤ C** (UTF-16 code units) and **UTF8(J).byteLength ≤ B**.
  Count JSON escaping, metadata, and any cursor fields. Equality is allowed.

## A page of saved output

Let **S** be the exact string retained for a valid saved JSON ID, **N = S.length**,
and **o** the requested offset in `[0, N]` (default 0). If **o** splits a surrogate
pair, reject it. Otherwise, for a successful page let **e = o + text.length**:

- `offset = o`, `totalChars = N`, and `text = S.slice(o, e)`.
- If **o < N**, then **o < e ≤ N**; both endpoints are Unicode scalar
  boundaries. If even the smallest legal page cannot fit, return a budget
  error rather than a page with a stalled cursor.
- `nextOffset = e` exactly when **e < N**; it is absent at the end.
- Follow the returned offsets from zero to recover **S** without gaps or
  repeats, provided every request reads the same unexpired archive and has
  enough budget to make progress. A page need not be maximally long.

The archive can intentionally differ from the initial tool input or preview:
these guarantees apply to the retained string. Archive lifetime, explicit
search views, and source-coordinate fields are separate contracts.
