# Linked bodies, reference search and citations

On six newly reserved documentation searches, the median time for an immediate second call to Nue fell from **222.12 ms to 7.28 ms (30.5×)**. Both revisions placed the target first on **5/6** second calls. Across the same six first calls, the median rose from **193.28 ms to 201.63 ms**. On four separately reserved section links, Nue returned the required quote on **4/4**, up from **1/4**. Public X/Fx post bodies stayed at **4/4**.

## Common four-provider workload

Each cell gives strict hits / scored calls · median elapsed milliseconds · MCP tool calls. A dash means zero scoreable observations. Each provider received six linked-body tasks, four first searches, their four immediate repeats, and four URL-only citation tasks. Four of the six linked bodies were historical public X posts.

| Provider | Linked body | Search rank 1, first call | Search rank 1, repeat | URL-only citation |
| --- | --- | --- | --- | --- |
| Nue before | 6/6 · 148.87 · 6 | 2/4 · 368.50 · 4 | 2/4 · 428.28 · 4 | 1/4 · 237.00 · 4 |
| Nue final | 6/6 · 149.25 · 6 | 2/4 · 425.36 · 4 | 3/4 · 5.44 · 4 | 4/4 · 203.92 · 4 |
| Exa | 0/1 · 207.23 · 1 | — · — · 1 | — · — · 0 | — · — · 1 |
| Parallel | 1/2 · 1,224.43 · 3 | — · — · 1 | — · — · 0 | 0/2 · 927.54 · 2 |
| Firecrawl | — · — · 1 | — · — · 1 | — · — · 0 | — · — · 0 |

Nue read the four X/Fx posts in one call each, with one outbound fetch per post. Exa returned a source error for the first X URL. Parallel returned the expected body for the first post and missed the second. Private posts, deleted posts and threads were outside this workload.

Three quote checks improved. The fetch tool now opens a recognized section in a long document. The selected text keeps its UTF-16 source offset, explicit offsets still page the full document, and Lite retains the whole source in its continuation when its response needs clipping. For example, the no-store link now returns “This directive applies to both private and shared caches.” in the first response. The ledger retains the exact returned quote, its span within that response part, and the SHA-256 of the scored part. [RFC 9111 §5.2.2.5](https://www.rfc-editor.org/rfc/rfc9111.html#section-5.2.2.5) · [Case ledger](benchmarks/web-core-followup.jsonl)

## Independent search-speed acceptance

Six more documentation queries were frozen at `28f8095`, before the final cache change at `8463d16`. Each first call immediately preceded the same literal query, with the same limit and the same MCP session. Both revisions started with a fresh Nue server. The two corresponding live runs used one call per query occurrence with no retries.

| Provider | First call | Immediate repeat | Observed outbound fetches, first / repeat |
| --- | --- | --- | --- |
| Nue before | 5/6 · 193.28 · 6 | 5/6 · 222.12 · 6 | 8 / 6 |
| Nue final | 5/6 · 201.63 · 6 | 5/6 · 7.28 · 6 | 8 / 1 |
| Exa | — · — · 1 | — · — · 0 | Unavailable |
| Parallel | 4/6 · 592.12 · 6 | 4/6 · 545.39 · 6 | Unavailable |
| Firecrawl | — · — · 1 | — · — · 0 | Unavailable |

Nue reused successful provider replies for five of the six repeats. The other query contained the API term `aria-current`. The freshness filter treated it as time-sensitive and fetched again. The strict miss on both revisions was the locale-free MDN URL, which redirected to the expected English reference when checked. The table keeps the frozen score. A Python 3.9 page counted under the predeclared Python 3 version-equivalence rule. The result measures page identity, including that rule. [MDN result](https://developer.mozilla.org/docs/Web/JavaScript/Reference/Global_Objects/Array/toSorted) · [Fixture manifest](../scripts/web-core-fixtures.mjs)

The full search tool reuses successful results from each provider for up to 60 seconds for eligible automatic document queries. An unavailable provider can recover and contribute to the next ranking. The ranking still runs over the current eligible providers, which can change during a cooldown. Explicit routes, custom endpoints, and recognized time-sensitive queries bypass reuse. Long source excerpts remain available through fresh continuation IDs.

## Quota and coverage

Each independent workload stopped a provider's read or search family at the first explicit rejection. Every rejection counted as one tool call. Quota-rejected and skipped cases were excluded from accuracy and median latency. Source errors counted as misses.

| Workload | Provider | Quota rejections | Skipped cases | Affected family |
| --- | --- | ---: | ---: | --- |
| Common | Exa | 2 | 15 | Read and search |
| Common | Parallel | 2 | 12 | Read and search |
| Common | Firecrawl | 2 | 16 | Read and search |
| Six-query acceptance | Exa | 1 | 11 | Search |
| Six-query acceptance | Firecrawl | 1 | 11 | Search |

Nue completed every top-level call. Its internal search routes encountered upstream limits. Parallel completed all twelve calls in the independent search-speed workload. Provider-internal request counts for the hosted services were unavailable.

## What changed in search quality

The ranker recognizes precise file-reference titles on the named publisher's host and deprioritizes HTML renderings of source files on documentation lookups. The previous round's holdout became development data for this change. On identical captured responses from those six searches, first-place hits went from 4/6 to 6/6 with thirteen outbound requests on each revision. Go's file reference and Rust's API documentation moved ahead of the broader manual and the rendered source. On identical responses from the **new** four first searches, both rankers returned the same first URLs and scored **2/4**. Rust returned a different official VecDeque path from the predeclared targets. SQLite returned an API function page for the requested backup guide. [Paired first results](benchmarks/web-core-followup-replay.jsonl)

An intermediate build at `5fe03e1` already scored 4/4 on the four new citations. It cached only an entire successfully completed search. With active provider cooldowns, its four repeated queries still made four outbound fetches and had a 276.99 ms median. This prompted the per-provider change and the six new acceptance queries. The original four repeats became development data for that final speed change.

## Timing and reproduction

The run used Node 24.22.3 on 2026-12-08. The driver timed MCP calls from invocation to reply, including transport, tool processing and any upstream requests. Initialization and offline scoring were excluded. Nue used its full Streamable HTTP server over loopback. Hosted peers used the SDK over public HTTPS from the same machine. Each call had 25 seconds and the reader verifier considered at most 12,000 UTF-16 units. Search accuracy used the first returned URL. Citation accuracy required the prewritten literal passage and the expected document. Quoted spans follow the earlier benchmark's whitespace and Markdown normalization. [Scoring method](web-core-acceptance.md#method)

The 30.5× figure divides the two medians of the same six repeat tasks. All samples are included. First-call measurements include any upstream caching, and single-run timings vary with provider availability and network paths. The observed first-call latencies, small samples and quota coverage do not establish a 100× general speedup or a four-provider overall ranking.

```sh
NUE_COMPARE_PROXY=1 node scripts/compare-web-core.mjs followup
NUE_COMPARE_PROXY=1 node scripts/compare-web-core.mjs repeatHoldout
```

The baseline runtime is `9784a28`, which has the same library code as `bda07cb`. Use the driver and fixture manifest from `28f8095` or later for both revisions. Omit the proxy setting on a host with direct outbound access. The ledger distinguishes the baseline, intermediate build, final build and hosted runs. [Case ledger](benchmarks/web-core-followup.jsonl) · [Previous acceptance](web-core-acceptance.md)

## X/Fx follow-up

Four public post links covering X media and handle-free URLs, legacy Vx and FixupX were each read twice over loopback MCP HTTP. Each call checked the post ID and all prewritten body anchors. On the same four posts, the median immediate repeat fell from 158.03 ms to 3.66 ms (43.2×). Repeat outbound requests fell from four to zero. The first-call medians were 232.04 ms and 147.81 ms with four outbound requests on each revision. Network timing varied between runs. Four additional posts also passed on both reads with a 3.69 ms repeat median and zero repeat outbound requests. Each observation used one MCP tool call. [Individual timings](benchmarks/fx-repeat.jsonl) · [Benchmark driver](../scripts/measure-fx-repeat.mjs)

The server can reuse an anonymous public status response for up to ten seconds. Source restrictions can shorten or disable reuse. Replies, threads, explicit API query parameters and tombstones bypass storage. A post edit or engagement change can take up to ten seconds to appear on an eligible repeat. The first call still reads the upstream API.

The prior four captured search cases now score 4/4 on replay, up from 2/4. Rust standard-library type queries favor the requested type in the standard-library reference. SQLite's named backup guide outranks the individual function page. These two misses informed the correction. The stable documentation cache also recognizes the ARIA attribute spelling in the earlier breadcrumb query. Independent new-query ranking accuracy and third-party quotas were outside this targeted retest.

## First reads and document bases

Six public NASA and JPL posts linked from the Perseverance and Ingenuity articles were new to the benchmark. A fresh full HTTP server read each once per revision. Every call made one upstream request and matched the returned post ID and full source text. Timings cover loopback MCP and the public upstream via the same proxy. Upstream time runs from fetch invocation through the final response chunk. The remainder includes MCP, local processing and measurement overhead. [Raw timings](benchmarks/fx-first.jsonl) · [Driver](../scripts/measure-fx-first.mjs)

| Median across six posts | Before | After |
| --- | ---: | ---: |
| First read | 179.95 ms | 134.29 ms |
| Fx request and response body | 173.77 ms | 129.42 ms |
| Remaining time | 5.35 ms | 4.88 ms |

The median upstream fraction before the change was 97%. A four-post alternating-order probe of the legacy endpoint produced different rendered output on all four, so the public adapter continues using v2. Nue now constructs fallback readers only when it reaches them. The upstream timing changed substantially between live runs. The measurements establish the location of the bottleneck and do not isolate a causal end-to-end speedup.

A loopback HTTP origin verified a redirect to `/docs/v1/index.html` with `<base href="../shared/">`. Before the fix the crawler requested `/docs/v1/manual.html?x=1&y=2`. Afterward the origin received `/docs/shared/manual.html?x=1&y=2`, the returned body linked to that same address, and the child's body contained the destination text. The reported document URL and generated heading anchor retained the redirect destination.

Three fresh search questions used one MCP call each. The ranker was unchanged. The Go strings CutPrefix query returned `go.dev/pkg/strings`, verified to redirect to the expected `pkg.go.dev/strings`. Rust Barrier returned the exact standard-library page. SQLite VACUUM INTO returned a versioned System.Data.SQLite copy instead of the requested SQLite command reference. This gives one exact first URL and two first-place publisher targets after following redirects.
