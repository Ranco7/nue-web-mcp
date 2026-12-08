# Core web MCP acceptance

The next round measured repeated searches over Streamable HTTP and verified four additional section-linked quotations. [Follow-up results and quota table](web-core-followup.md)

Cloud run on 2026-12-08. The two groups contain 16 distinct tasks each. Each group has six linked-body reads, including four X/Fx links, six search queries and four citation checks. The URLs, queries and expected text are in the frozen [fixture manifest](../scripts/web-core-fixtures.mjs) at `54c4994`. These tasks had not been used in the earlier tuning suites. The holdout ran after the ranking patch was frozen at `cf7dadf`.

## Method

- All four vendors received the same literal URL for a linked-body read or URL-only citation check, and the same literal query for search. The SDK allowed one MCP tool call and 25 seconds per case, with no retries, no pagination and no paid credentials. For read and citation scoring, the verifier consumed at most 12,000 returned UTF-16 code units. A search counted only the first result. The runner stopped a provider's read or search operation family on explicit quota or authentication rejection and recorded the remaining cases as unattempted.
- A body read passed when all prewritten text anchors appeared in the content attributed to the requested source. URLs under the tested X, Twitter and Fx hosts could match by post ID. An ordinary page had to match the named document or a fixture alias. The X gold text came from the public posts, checked against X oEmbed or Fx's public status response. Ordinary gold text came from the publishers. The body score measures those anchors and source identity.
- A search passed on the prewritten URL or a verified equivalent. The benchmark ignores fragments, ordinary tracking parameters and trailing-slash differences, and recognizes sampled versioned Python URLs. The tuning log was rescored after stripping the `trk` parameter on all search rows, correcting the Parallel GitHub concurrency hit. The corrected rule was committed before the holdout.
- A citation passed when the required exact text appeared in one returned part from the correct document. The verifier ignored whitespace, HTML entity spelling and common Markdown emphasis while matching, then sliced the verbatim span from that part. The log includes the returned source, the reference URL, the quote, zero-based UTF-16 offsets within the returned part and its SHA-256 digest. A nearby excerpt with the right words on an unrelated URL could not pass.
- Accuracy uses called cases with a scoreable outcome. An upstream source error or timeout counts as a miss. Explicit quota and authentication rejections are excluded from the denominator. Calls include those rejections. Median latency covers scoreable calls, including errors and timeouts, from tool invocation to reply or failure. It excludes initialization and scoring. Downstream provider calls are opaque for hosted competitors. The log also reports `fetch()` invocations observed inside Nue.

## Results

Each cell shows passes / scoreable, median milliseconds, and MCP tool calls. The citation column uses the common URL-only input. The separate subsection below measures the task with a supplied question where the provider accepts one.

### Tuning baseline

| Vendor | Linked body | X/Fx subset | Search rank 1 | URL-only citation |
| --- | --- | --- | --- | --- |
| Nue | 6/6 · 161 ms · 6 | 4/4 | 4/6 · 379 ms · 6 | 3/4 · 225 ms · 4 |
| Exa | 0/1 · 164 ms · 2 | 0/1 | 1/1 · 376 ms · 2 | 1/1 · 120 ms · 1 |
| Parallel | 6/6 · 943 ms · 6 | 4/4 | 5/6 · 596 ms · 6 | 3/4 · 967 ms · 4 |
| Firecrawl | — · — · 1 | — | — · — · 1 | — · — · 0 |

### Independent holdout

| Vendor | Linked body | X/Fx subset | Search rank 1 | URL-only citation |
| --- | --- | --- | --- | --- |
| Nue | 6/6 · 278 ms · 6 | 4/4 | 4/6 · 493 ms · 6 | 2/4 · 115 ms · 4 |
| Exa | 0/2 · 148 ms · 2 | 0/2 | 5/6 · 334 ms · 6 | 0/1 · 161 ms · 2 |
| Parallel | 5/6 · 1,017 ms · 6 | 3/4 | 2/2 · 737 ms · 3 | 2/4 · 824 ms · 4 |
| Firecrawl | — · — · 1 | — | — · — · 1 | — · — · 0 |

### Quota and unattempted cases

| Split | Vendor | Quota responses | Cases skipped after quota | Where it stopped |
| --- | --- | ---: | ---: | --- |
| Tune | Exa | 2 | 11 | Read on its second case and search on its second case |
| Holdout | Exa | 1 | 6 | Read family on the Python `zoneinfo` citation, with all six search calls completed |
| Holdout | Parallel | 1 | 3 | Search on its third case, with the reads completed |
| Tune | Firecrawl | 2 | 14 | First call in both the read and search families |
| Holdout | Firecrawl | 2 | 14 | First call in both the read and search families |

The common URL-only citation rows for Exa reuse its existing calls, since its fetch tool accepts a URL and no question. The Firecrawl read quota carried over to the URL-only control. The URL-only control made separate one-call checks for Nue and Parallel. The driver sent the same fixture question in the other citation workflow through Nue's query or Parallel's read objective. Both passed 4/4 with four calls in each group. On the holdout, the median was 169 ms for Nue and 795 ms for Parallel. The additional question and targeted excerpts recovered the late RFC 8259 and Linux `swappiness` evidence for both in this run.

## Fix and independent check

The first tuning run missed two navigation queries where the requested reference was already present. The SQLite source file and the MDN API overview outranked the published JSON functions page and the `rootMargin` reference. The patch removes the documentation bonus for literal source-file paths and gives a matching title phrase on a named publisher's site a soft preference. It leaves the provider route and request budget unchanged.

In a separate tuning replay, both revisions received the same captured provider responses. Rank one went from **2/6 to 5/6**, with 14 observed fetch invocations on each revision. SQLite and MDN corrected, and the more volatile GitHub concurrency query also corrected. In that capture the PostgreSQL target was absent from the returned candidate list. The original live tuning baseline and the replay used separate responses.

The holdout replay used the captured search replies from the live holdout. It returned **4/6 before and 4/6 after**, with 13 observed fetch invocations on each revision. Every held search had the same first result on both revisions. The two strict misses had the expected source at rank two. Ranking changes were based exclusively on the tuning group.

## Remaining gaps

- Nue returned the broader Go module reference for the replace-directive query. It is a relevant official source, but the prewritten target was the separate `go.mod` file reference. Rust's rendered source file ranked ahead of the requested `Option` API page. Exa led the six fully observed holdout searches by one strict hit. Parallel's quota prevented a six-case search comparison.
- All four X/Fx holdout posts passed for Nue, including a long media-link post, a Japanese handle-free permalink, a Vx API URL and a FixupX link. Parallel missed the FixupX body. Exa returned source errors for the first two X links and later hit the read quota. The sample does not measure private posts, deleted posts or conversation completeness.
- With just a URL and the fixed output budget, both Nue and Parallel missed the same two held quotations. The questioned workflow was stronger on this small sample. The Firecrawl quota prevented an accuracy score on any of these tasks.
- Latencies are single Cloud observations on small groups. Provider caches, route overlap and changing anonymous availability can affect them. Native Nue search used two or three observed outbound fetch invocations on held cases. Hosted competitors did not expose underlying request counts. One top-level MCP call is the comparable call budget.

## Reproduction and evidence

```sh
npm ci
NUE_COMPARE_PROXY=1 node scripts/compare-web-core.mjs tune
NUE_COMPARE_PROXY=1 node scripts/compare-web-core.mjs holdout
NUE_COMPARE_PROXY=1 node scripts/compare-web-core.mjs tune --cite-url-only nue parallel
NUE_COMPARE_PROXY=1 node scripts/compare-web-core.mjs holdout --cite-url-only nue parallel
```

Remove `NUE_COMPARE_PROXY=1` on a host that can reach the providers directly. Add vendor names to compare a subset. For a new baseline run, copy the two core benchmark scripts from this PR into a checkout of `54c4994`. Use this PR head for the patched library. The case ledger records actual attempts and retained quotes. The paired ledger records both first URLs, scores, target presence and request counts from identical upstream replies. [Case ledger](benchmarks/web-core-results.jsonl) · [Paired search ledger](benchmarks/web-core-search-replay.jsonl)
