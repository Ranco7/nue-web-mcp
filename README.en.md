# Nue Web MCP

[简体中文](README.md) · English

Nue Web MCP is an MCP server for reading web content and searching the web from AI agents. A URL is enough to read a page. A question or a few keywords is enough to search.

## Why Nue exists

It started with a meme on X that I wanted to share with an agent. I could open the link, but the agent would often see only a sign-in page. I'd end up taking a screenshot or copying the post. I wanted to paste the link and talk about what was in it.

## Core usage

| Task | Minimum input | Output |
| --- | --- | --- |
| Read a link | `url` | Page text or structured content from a public post. Nue selects the reader automatically. |
| Search the web | `query` | Source links and excerpts ranked by relevance. |

```js
nue_mcp_fetch({ url: "https://example.org/" })
nue_mcp_search({ query: "How do I undo the last Git commit but keep the changes?" })
```

In an MCP-enabled chat client, paste a link or ask a question. Continue reading if a result is truncated, or pass extra parameters to select a source, narrow the search, or change the output format. Nue starts in Lite mode by default (Full is recommended), which includes reading, search, and continuation. Set `NUE_TOOLSET=full` for advanced tools.

In Full mode, use `sourceContinuation` to read more from a URL and `continuation` to recover a clipped saved result. For Exa, `observedChars` measures only the acquired text and a source cursor verifies only the normalized text before its offset.

In Full mode, `nue_mcp_read_output({ id, findArchive: "literal" })` locates the first case- and whitespace-sensitive match in an existing archive, including HTML extraction's `extraction.source.id`. JSON archives are searched as serialized, including escapes. `archiveMatch.start` (inclusive) and `end` (exclusive) are UTF-16 archive offsets, not source evidence; use a separate call with `offset: archiveMatch.start` to verify. A null match means absent from the saved payload, not the whole page. This mode does not reread the page and cannot be combined with `find`, `sourceUrl` or `offset`.

## Getting started

You'll need **Node.js 20 or later** and an MCP client that supports stdio or Streamable HTTP. Run these commands from the root of the extracted source directory.

### Local: stdio

```sh
npm ci
```

Add the following to your client's MCP configuration. Replace `/absolute/path/to/nue-web-mcp` with the path to the source directory. The client starts Nue. If a graphical client cannot find `node`, set `command` to the absolute path to the Node executable.

```json
{
  "mcpServers": {
    "nue": {
      "command": "node",
      "args": ["/absolute/path/to/nue-web-mcp/bin/stdio.mjs"]
    }
  }
}
```

### Local HTTP or self-hosting

Run the same command on your computer or on the server. The default port is `8787`; set `PORT` to change it.

```sh
npm ci && HOST=127.0.0.1 npm start
```

Check the service from the machine running Nue:

```sh
curl -fsS http://127.0.0.1:8787/health
```

An `ok` value of `true` means the service is running. The response also lists the enabled tools. Point your MCP client at **`http://127.0.0.1:8787/mcp`**. Once connected, try both core examples above: the health endpoint does not check upstream services.

For remote access, keep Nue bound to the loopback address, forward `/mcp` over **HTTPS** through a reverse proxy, and run the Node process under a service manager such as systemd. Set `MCP_AUTH_TOKEN` and configure the client or gateway to send it as a Bearer token. For browser clients, configure `ALLOWED_ORIGINS` as needed; it does not replace authentication. Since Nue makes outbound web requests, restrict access to trusted users.

## Read a documentation subtree

In Full mode, `nue_mcp_crawl_site({ url: "https://www.w3.org/WAI/", pathPrefix: "/WAI/", engine: "local", limit: 6, depth: 1 })` follows public static page links within the requested origin and path. Local mode needs no vendor credentials. If you configure `FIRECRAWL_API_KEY`, Firecrawl remains the default crawl engine unless you select `local`. See the [Web MCP comparison and reproducible crawl checks](docs/web-mcp-comparison.md).

On Node.js, `nue_mcp_inspect_page({ url: "https://www.rfc-editor.org/rfc/rfc9111.pdf", engine: "local", pdfPages: 2 })` reads the first two pages of a public PDF directly and returns numbered excerpts and the total page count. This mode requires a text layer. A sole PDF fragment `#page=N` with `N > 1` is unsupported in this mode. Remove the fragment to read from page 1, or open the link in a PDF viewer to jump to that page. See the [public PDF comparison](docs/web-mcp-comparison.md#public-pdf-text-layers).

With local inspection, set `preferMarkdown: true` to request the publisher's Markdown representation. The response reports `sourceMediaType`, and relative links resolve against `finalUrl`. See the [Markdown reader comparison](docs/web-mcp-comparison.md#publisher-markdown-and-html-fallback).

Local inspection reports the text decoder in `sourceEncoding`. The direct reader honors supported HTTP and HTML charset declarations so older pages retain their original characters and links. See the [legacy encoding comparison](docs/web-mcp-comparison.md#legacy-chinese-and-japanese-encodings).

Set `jsonLd: { type: "WebPage" }` in local inspection to read one publisher JSON-LD entity. A supplied `schema` selects literal properties with quotes. See the [JSON-LD comparison](docs/web-mcp-comparison.md#publisher-json-ld-extraction).

For repeated local checks, pass the first response's `validator` as `previousValidator`. An HTTP 304 confirms the publisher's validator matched, and the tool returns empty `text`. See the [conditional revalidation measurements](docs/web-mcp-comparison.md#conditional-document-revalidation).

Use `nue_mcp_map_site({ url: "https://nextjs.org/docs/", engine: "llms", query: "static dynamic rendering spectrum component" })` to discover pages from a publisher's `llms.txt`. It ranks URLs, titles and descriptions and reports the index URL. See the [publisher index comparison](docs/web-mcp-comparison.md#publisher-index-discovery).

Use `nue_mcp_map_site({ url: "https://www.w3.org/blog/", engine: "feed", query: "User Agents" })` to discover and rank entries from a publisher's RSS or Atom feed. Results include the feed URL and any published or updated dates the feed supplies. See the [feed comparison](docs/web-mcp-comparison.md#publisher-feed-discovery).

For `nue_mcp_map_site`, use each link’s `firstSource` (e.g. `input-page`, `sitemap`, or `linked-page`) to see how the URL was first found. `engine` and `stages` are workflow labels; an attempted sitemap can fail without supplying any links. A tight output budget may omit `firstSource` to retain more links.

## Interpreting search sources and dates

For Full `nue_mcp_search_web`, `results[i].providers` attributes a ranked row. The legacy `vendor` is the first nonempty batch in dispatch order, not necessarily the provider of rank one. `attempts` records attempted batches (`cached: true` indicates reuse); `skipReasons` explains providers listed in `skipped`: `candidate_sufficient`, `max_providers`, `retry_after`, `deadline`, `terminal_provider_error`, or `direct_url`. Durations of concurrent attempts must not be summed as wall time.

Use `providerOutcomes` to distinguish batches with at least one surviving candidate (`withCandidates`), empty or fully filtered batches (`empty`), and unusable replies (`failed`). This counts all search-provider batches, including caches, before merging or ranking. It excludes direct URL reads and official-reference fallback. The older `coverage.provider_coverage.succeeded` still counts mode-specific routing votes marked `ok`; `coverage.successfulProviders` counts batches with candidates. Four empty batches can therefore leave zero candidates. A clipped preview can show only a prefix of `attempts`, or none. Recover the full list with `read_output`. The summary uses spare preview space only.

`since` and `until` compare provider-reported `publishedAt` against inclusive UTC day bounds. `dateFilter.candidateRows` counts source rows considered, in or out of the window, and without a usable date, before URL deduplication. Update and event dates are not assessed: a December retrospective can discuss a September launch; a rolling page’s date alone cannot date a particular entry. Check the original announcement to date the event; publisher feed or JSON-LD fields can separately establish what the publisher says about the page. Extra diagnostics may be omitted under tight budgets.

## Configuration

| Environment variable | Purpose |
| --- | --- |
| `NUE_TOOLSET` | Defaults to `lite` (`full` recommended). Set to `full` to enable advanced tools. |
| `FIRECRAWL_API_KEY` | Enables optional Firecrawl capabilities. |
| `HOST` / `PORT` | HTTP listen address and port. |
| `MCP_AUTH_TOKEN` / `ALLOWED_ORIGINS` | HTTP Bearer authentication and allowed browser origins. |

## Upstream services and acknowledgments

**FxTwitter** provides a source for public X posts and threads. Nue rewrites supported X URLs to their FxTwitter equivalents and parses the response for post text, media links, and available replies. Results may be incomplete if a post is deleted or private, or if an upstream service is unavailable.

**Exa, Parallel, Keenable, and Firecrawl** are available as search or reading providers. Availability depends on configuration and on each provider. Self-hosting Nue does not self-host its providers. Nue may send URLs or queries to a provider when it uses that provider to read or search.

## License

MIT. See [LICENSE](LICENSE).
