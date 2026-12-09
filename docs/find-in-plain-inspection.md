# Find literal text in a saved local inspection

When a Full `nue_mcp_inspect_page` call saves `extraction.source` from a complete direct HTTP 200 `text/plain` response, Full `nue_mcp_read_output` can find a literal in those saved characters. Pass its id, the exact `finalUrl` from inspection without a URL fragment, and the phrase:

```json
{
  "id": "<extraction.source.id>",
  "sourceUrl": "https://archive.example.org/docs/municipal-ledger.txt",
  "find": "公示阈值 49.125 毫米",
  "maxUtf8Bytes": 1100
}
```

Redirects use the actual final address and preserve its query parameters. The phrase is trimmed at its ends by the tool input, then matched literally with the same case, spacing, and punctuation. `matchStart` and `matchEnd` are UTF‑16 positions in the saved decoded inspection text, not in the HTTP byte stream or in the inspect preview. The surrounding quote at `start` and `end` uses the same coordinates. With `matches: []`, `moreMatches: false` means no hit was found; `moreMatches: true` means at least one hit could not be shown within the response limits. No additional source request is made.

Use `offset` instead of `find` to page the archive normally. This lookup uses provenance set when the inspection first saves the text; a generic JSON result, HTML/Markdown extraction, unknown older archive, or partial HTTP response does not become searchable by advertising a text type. Existing saved `read_pages` evidence uses its existing lookup rules. Lite and other tools' archive windows are unchanged.
