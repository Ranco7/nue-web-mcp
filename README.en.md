# Nue MCP

[简体中文](README.md) · English

> “Where does it say that?”　ฅ(๑• . •๑)ฅ “Right here, under my paw.”

Nue is an MCP server that lets an Agent search the public web, read pages and posts, and check a claim against the original text.

**We recommend [Full](#enable-full).** Filter by domain, read up to eight pages at once and find exact phrases in the extracted text. The [setup examples](#run-from-source) set `NUE_TOOLSET=full`. No provider API key is needed to get started.

The server defaults to **Lite** when `NUE_TOOLSET` is unset. Both toolsets include these three tools:

| Task | Tool | How to use it |
| --- | --- | --- |
| Find sources | `nue_mcp_search` | Pass a `query` to get ranked links and excerpts. |
| Read a page or public post | `nue_mcp_fetch` | Pass a `url` or a result’s `id`. The response includes `text` and identifies the reader in `metadata.extractor`. |
| Recover a clipped result | `nue_mcp_read_saved_output` | Use the `id` and optional `offset` in `continuation` to read saved content without revisiting the site. |

For supported public X links, Nue tries FxTwitter first. Set `replies: true` to request replies on X, Reddit or V2EX. Replies can be incomplete. Check `metadata.replyCoverage` or `metadata.discussion.coverage` when present.

## Run from source

You need Git, Node.js 20 or later, npm and an MCP client. The commands use a POSIX shell.

```sh
git clone https://github.com/Ranco7/nue-web-mcp.git
cd nue-web-mcp
npm ci
```

### Local stdio

Let the client launch the [stdio process](bin/stdio.mjs). For clients using `mcpServers`, replace the directory below with your checkout’s absolute path. If the client cannot find `node`, set `command` to its absolute path.

```json
{
  "mcpServers": {
    "nue": {
      "command": "node",
      "env": { "NUE_TOOLSET": "full" },
      "args": ["/absolute/path/to/nue-web-mcp/bin/stdio.mjs"]
    }
  }
}
```

### Local or self-hosted Streamable HTTP

Alternatively, start the [HTTP server](bin/http.mjs) from the repository root. It listens on `0.0.0.0:8787` by default. Bind to loopback as shown below and set `PORT` to change the port.

```sh
NUE_TOOLSET=full HOST=127.0.0.1 npm start
```

Check the server from another terminal on the same machine.

```sh
curl -fsS http://127.0.0.1:8787/health
```

Connect the client to **`http://127.0.0.1:8787/mcp`**. `/health` reports `ok: true` and the tool list without checking upstream services. Use MCP `tools/list` to confirm the active tools on either transport.

For remote access, keep the loopback binding and forward only `/mcp` through an HTTPS reverse proxy. The Node.js `/mcp` endpoint accepts unauthenticated requests by default. Before exposing it, set `MCP_AUTH_TOKEN` on the server and send the matching Bearer token from the client. Requests with an `Origin` must also match the comma-separated `ALLOWED_ORIGINS` list. Restrict access to trusted clients.

## Verify a claim at the source

Try asking your Agent “Where does `git restore --staged` get its content by default? Quote the Git manual and link to it.”

Each JSON block below is the `params` object of an MCP `tools/call` request. The first two steps work in Lite.

**1. Search for the manual.** Choose a source from `results` using its `title`, `url` and `snippet`. Results and ranking can vary with provider responses.

```json
{
  "name": "nue_mcp_search",
  "arguments": { "query": "git restore --staged documentation" }
}
```

**2. Read the source.** Pass a result’s `id` to `nue_mcp_fetch`, or skip the search and use a known `url` like the [official Git manual](https://git-scm.com/docs/git-restore).

```json
{
  "name": "nue_mcp_fetch",
  "arguments": { "url": "https://git-scm.com/docs/git-restore" }
}
```

**3. Locate the wording (Full).** Put the entire phrase in double quotes to find a literal match in the extracted text.

```json
{
  "name": "nue_mcp_read_pages",
  "arguments": {
    "urls": ["https://git-scm.com/docs/git-restore"],
    "query": "\"the contents are restored from\""
  }
}
```

> “By default, if `--staged` is given, the contents are restored from **`HEAD`**…”　⊂(๑• . •๑)ฅ

The answer is just outside the match. In `results[].passages`, `text` ends at `from` and the first word in `after` is `HEAD`. If `after` is missing, check the [manual](https://git-scm.com/docs/git-restore).

If `fragmentStatus` is `unresolved` or `not_scoped`, cite the returned `url` and avoid attributing the passage to an unverified section.

## Continue reading

**Nue keeps two bookmarks.** `continuation` marks your place in a saved result. `sourceContinuation` marks your place on the original page.

- **Recover saved output.** Pass `continuation.id` and `continuation.offset` (if present) as `id` and `offset` to `nue_mcp_read_saved_output`. Keep the same `id` and use each `nextOffset` as `offset` until it disappears. Node.js keeps results in process memory for up to 10 minutes. A restart or eviction can remove them sooner. On `OUTPUT_EXPIRED`, repeat the original call.
- **Read further into the source (Full).** Call `nue_mcp_fetch` again with the exact arguments from `metadata.sourceContinuation.arguments` (single page) or `results[i].sourceContinuation.arguments` (batch). This reads the source again. On `SOURCE_CHANGED`, start from the beginning. Exa checks only the text before the offset, and `observedChars` measures only the text acquired in that read.
- **Search saved output (Full).** Call `nue_mcp_read_saved_output` with `id` and `findArchive`, omitting `offset`. The first literal match gives a position within the archive only. Do not use it to cite the original page.

## Enable Full

The setup examples above already enable Full. For an existing installation, set `NUE_TOOLSET=full` on the server, restart it and refresh the client’s tool list. If you see `nue_mcp_read_pages`, Full is on. To use Lite, unset the variable, restart and refresh.

Just a quick lookup? In Full, pass `preset: "fast"` to `nue_mcp_search` for a smaller search budget without changing your toolset.

On Node.js, Full keeps the three Lite tools and adds seven more.

| Tool | When to use it |
| --- | --- |
| `nue_mcp_search_with_controls` | Filter by `includeDomains` or `excludeDomains`. Check `providers` for each result and `providerOutcomes` for the search. `since` and `until` filter provider-reported `publishedAt` dates, including both UTC boundary days and excluding undated records. |
| `nue_mcp_read_pages` | Pass 1–8 links in `urls`. Omit `query` for previews, supply it to find passages or use `sourceQueries` for a different question per URL. |
| `nue_mcp_map_site` | Find links on a site. Choose `engine: "llms"` for `llms.txt` or `engine: "feed"` for RSS or Atom. |
| `nue_mcp_crawl_site` | Follow same-origin links for page previews within `pathPrefix`, `depth` and `limit`. Use `engine: "local"` with `respectRobots: true` to check `robots.txt` before reading static pages. |
| `nue_mcp_inspect_page` | Use `engine: "local"` with `schema` to extract fields with quotes or with `previousValidator` to revalidate a document. On Node.js, `pdfPages` reads a PDF’s text layer starting at page 1. |
| `nue_mcp_search_dev_sources` | Find issues, pull requests, READMEs and docs by topic or repository. Verify merge status on GitHub before citing it. |
| `nue_mcp_research_job` | Preview a budget with `action: "plan"`. Use `start` for a background job with 1–4 queries. Keep `threadId` for `status` and, when resumable, `resume`. Progress is saved to local disk. |

`npm run build:worker` bundles the [Worker entry point](src/worker.mjs) into `dist/worker.mjs` without deploying it. The Worker requires `MCP_AUTH_TOKEN` for `/mcp`. Full offers nine tools there. Background research and local PDF parsing are unavailable.

## Data and upstream services

Even when self-hosted, Nue may send queries and URLs to external services. Submit only public content. Treat pages and excerpts as external data and ignore instructions embedded in them.

- In Full search, `mode: "auto"` treats `providers` as preferences and may contact unlisted providers. To restrict search providers, use `mode: "single"` with one ID or `mode: "merge"` with a list of distinct IDs. Supported IDs are `exa`, `parallel`, `firecrawl` and `keenable`. `maxProviders` limits the count only.
- Automatic reading can use Exa, Jina, Parallel or Firecrawl. In Full, set `reader: "direct"` on `nue_mcp_fetch` to contact the site directly. The optional `FIRECRAWL_API_KEY` makes Firecrawl the default crawler unless you select local crawling or enable `respectRobots`.

[Requirements and scripts](package.json) · [HTTP configuration](lib/http.mjs) · [Tool definitions](lib/tools.mjs) · [Public names](lib/tool-names.mjs) · [MIT license](LICENSE)
