# Web MCP comparison

The [core web acceptance report](web-core-acceptance.md) covers the separate equal-budget comparison of linked body reads, rank-one search and citations, including the independent holdout.

Public discovery snapshot, 2026-12-08. It covers separately maintained MCP servers whose primary workflow is public web search, site discovery, reading, extraction, research or browser interaction. API-only services and directory mirrors are excluded. Search results came from Exa across general search, research, keyless and regional search, fetch, site extraction and browser automation. The [MCP Registry](https://registry.modelcontextprotocol.io/) and [Awesome MCP Servers search index](https://github.com/TensorBlock/awesome-mcp-servers/blob/main/docs/search.md) surface additional implementations. Unlisted servers and changes after the snapshot can affect coverage.

The [Registry discovery inventory](web-mcp-registry-inventory.tsv) contains 477 candidate names across 19 terms. The initial 16-term sweep found 420 names. A focused `rss`, `atom-feed` and `feed-reader` sweep added 57 distinct names. Run `node scripts/discover-web-mcp.mjs` for the per-term counts, candidate metadata and repositories, or add `--tsv` to reproduce the inventory format. The script requests the latest version, follows every cursor and deduplicates by server name. Browser automation, SEO, domain-specific tools and wrapper registrations overlap with those results. A separate discovery pass used the first 30 results per query in MCP Toplist for `web search fetch citation research`, `web content extraction html markdown website crawler` and `web search MCP news language regional sources`. The matrix covers 76 alternatives with first-party references, including eight feed-focused implementations. [MCP Toplist](https://mcptoplist.com/)

The matrix records capabilities exposed by each MCP offering according to linked first-party material. It does not score output quality, latency or reliability. Credentials and plan requirements vary by operation and deployment. Keyless hosted access still routes requests through the hosted provider.

| MCP | Publicly documented focus | Reference |
| --- | --- | --- |
| Nue Web MCP | Multi-provider search and reading, public X adapters, query-scoped evidence, output continuation, sitemap discovery and checkpointed research. This PR adds local static-site traversal, structured extraction and Node PDF text-layer reading. | [Nue README](../README.en.md) |
| Tavily | Search and extract, map, crawl and multi-source research. Its documented keyless tools are Search and Extract. | [Tavily MCP](https://docs.tavily.com/documentation/mcp) |
| Firecrawl | Search, scrape, structured extraction, file parsing, map, crawl, interaction and agent jobs, with mode-dependent availability. Hosted keyless exposes search, scrape and parse. | [Firecrawl tools](https://docs.firecrawl.dev/mcp-server/tools) |
| Exa | Web search, code context, company research and web fetch with configurable tool availability. | [Exa MCP](https://exa.ai/docs/get-started/exa-mcp) |
| Parallel | Search, web fetch, image search, verticals and decision evidence. Its research tool requires authorization. | [Parallel transports and tools](https://docs.parallel.ai/integrations/mcp/programmatic-use) |
| Brave Search | Web, local, image, video and news search, LLM context and grounded answers. | [Brave Search MCP](https://github.com/brave/brave-search-mcp-server) |
| Perplexity | Web search, grounded chat, reasoning and deep research. | [Perplexity MCP](https://docs.perplexity.ai/docs/getting-started/integrations/mcp-server) |
| Linkup | Web search with selectable depth and sourced or structured output. | [Linkup MCP](https://docs.linkup.so/pages/integrations/mcp/mcp) |
| Kagi | Search and web summarization through Kagi's MCP server. | [Kagi MCP](https://github.com/kagisearch/kagimcp) |
| You.com | Web search, content access and research tools. | [You.com MCP](https://you.com/docs/agents/mcp-server) |
| Bocha | Web search backed by Bocha, useful for evaluating Chinese search coverage. | [Bocha MCP](https://github.com/BochaAI/bocha-search-mcp) |
| mcp-searxng | Search, suggestions and URL reading backed by an operator-selected SearXNG instance. | [mcp-searxng tools](https://github.com/ihor-sokoliuk/mcp-searxng/blob/main/docs/tools.md) |
| OneSearch | Self-hostable MCP with search, site mapping, scrape and extract tools. | [OneSearch tool surface](https://github.com/yokingma/one-search-mcp/) |
| keyless-web-search-mcp | Keyless web search via a local MCP server. | [Project README](https://github.com/dollarser/keyless-web-search-mcp) |
| Web Researcher MCP | Multi-step web research tools and configurable providers. | [Tool specifications](https://zoharbabin.com/web-researcher-mcp/docs/tools/) |
| MCP Fetch | Single URL to Markdown, raw mode and offset-based continuation. | [Reference Fetch server](https://github.com/modelcontextprotocol/servers/blob/main/src/fetch/README.md) |
| Bright Data | Search and web fetch, batch operations, dataset scrapers and job status. | [Bright Data MCP tools](https://docs.brightdata.com/products/mcp-server/tools) |
| Apify Web Fetch | Web extraction through the `apify/web-fetch` Actor. | [Actor MCP](https://apify.com/apify/web-fetch/api/mcp) |
| Playwright | Browser interaction via structured accessibility snapshots. | [Playwright MCP](https://playwright.dev/docs/getting-started-mcp) |
| Chrome DevTools | Browser automation, network and console inspection, performance tracing. | [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp) |
| Browserbase | Hosted browser sessions, natural-language actions and structured extraction through Stagehand. | [Browserbase MCP](https://docs.browserbase.com/integrations/mcp/introduction) |
| Browser Use | Hosted browser interaction for agent clients. | [Browser Use MCP](https://browser-use.com/mcp) |
| Browserless | Managed browser access through its MCP offering. | [Browserless MCP](https://docs.browserless.io/mcp/overview) |
| Steel | Managed browser sessions and controls. | [Steel MCP](https://steel.dev/docs/control/mcp-server) |
| Cloudflare Browser Rendering | Browser-rendered page reads, screenshots and additional browser-rendering tools. | [Cloudflare Browser Rendering MCP](https://github.com/cloudflare/mcp-server-cloudflare/tree/main/apps/browser-rendering) |
| Keenable | Web-index-backed search and Markdown page fetch. | [Keenable MCP](https://github.com/keenableai/keenable-mcp) |
| GroundRoute | Hosted routing and caching across six search engines. | [GroundRoute MCP](https://github.com/PROJECT-B-26/groundroute-mcp) |
| HasData | Managed fetch, JavaScript rendering and extraction rules. | [HasData MCP](https://github.com/HasData/web-scraping-mcp) |
| CSOAI Web Research | Search, browse pages and extract information through one server. | [CSOAI registry entry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.CSOAI-ORG%2Fweb-research-mcp/versions/latest) |
| JerryLiu369 Agent Web Search | Provider-neutral search with keyless defaults and grounding APIs. | [Agent Web Search registry entry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.JerryLiu369%2Fagent-web-search/versions/latest) |
| bumbaRasch SearXNG MCP | Self-hosted metasearch, citation references, deep search and crawling. | [SearXNG registry entry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.bumbaRasch%2Fsearxng-mcp-server/versions/latest) |
| Laptime | Search with result snippets and dates, Markdown page reads and a crawler. | [Laptime registry entry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.laptimehq%2Fweb-search-mcp/versions/latest) |
| Pipeworx Web Fetch | Live reads of individual public URLs. | [Pipeworx registry entry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.pipeworx-io%2Fweb-fetch/versions/latest) |
| SerpApi | Search Google, Bing and other engines with geographic controls and JSON or Markdown output. | [SerpApi MCP](https://serpapi.com/integrations/mcp) |
| SearchApi.io | Search multiple public engines and verticals through its SERP API. | [SearchApi MCP](https://www.searchapi.io/integrations/mcp) |
| Oxylabs Web API | Live search, single and batch scraping, schema-guided extraction, rendering jobs and paged results. | [Oxylabs MCP](https://developers.oxylabs.io/ai-workflows/mcp) |
| ZenRows | Page scraping, structured extraction, batch and crawl jobs, and usage information. | [ZenRows tool reference](https://docs.zenrows.com/mcp/tool-reference) |
| ScrapingBee | Page scraping and search through its hosted API. | [ScrapingBee MCP](https://github.com/scrapingbee/mcp-server) |
| ScrapeGraph | Scraping, schema-driven extraction, search and stoppable or resumable crawl jobs. | [ScrapeGraph MCP](https://github.com/scrapegraphai/scrapegraph-mcp) |
| open-WebSearch | Multi-engine search and content fetching with a locally run MCP server. | [open-WebSearch](https://github.com/Aas-ee/open-WebSearch/) |
| WebSearch Forge | Unified search, search with page reads, deep research and bounded website crawling. | [WebSearch Forge MCP](https://github.com/iuiu-py/websearch-forge-mcp) |
| Anchor Browser | Browser interaction and tools for workflows scoped to a site. | [Anchor Browser MCP](https://docs.anchorbrowser.io/advanced/mcp) |
| BrowserOS | MCP tools for a locally installed browser and its active tabs. | [BrowserOS MCP](https://www.browseros.com/mcp/) |
| Hyperbrowser | Hosted page scraping, site crawling and browser-based tasks. | [Hyperbrowser MCP](https://www.hyperbrowser.ai/docs/mcp/overview) |
| BrowserCat | Browser-driven page navigation, screenshots and extraction. | [BrowserCat MCP](https://github.com/browsercat/browsercat-mcp-server) |
| Deepcrawl | Local scraping, cloning, website crawling and site mapping. | [Deepcrawl](https://github.com/Soflutionltd/deepcrawl) |
| Crawlberg | Local website crawling, mapping and HTML-to-Markdown extraction with CLI and MCP entry points. | [Crawlberg](https://github.com/xberg-io/crawlberg) |
| CrawlEyes | Search, page extraction, sitemap discovery and research with optional reranking. | [CrawlEyes](https://github.com/waiky-github/CrawlEyes) |
| unbrowser | Stateful headless web runtime with navigation, element queries and extraction. | [unbrowser](https://github.com/protostatis/unbrowser) |
| WebCrawlerAPI | Public URL to Markdown over a hosted MCP server with OAuth. | [WebCrawlerAPI MCP](https://github.com/WebCrawlerAPI/mcp-server) |
| CloudBrowser | Remote Chrome sessions with navigation, page reads, interaction and screenshots. | [CloudBrowser MCP](https://github.com/CloudBrowser-AI/cloudbrowser-mcp) |
| Mamba Site Crawler | Crawl multiple seeds and extract links, lists and HTML tables with depth and page limits. | [Site Crawler MCP](https://github.com/mambalabsdev/mcp-site-crawler-links-tables) |
| daidaiJ WebSearch MCP | Keyless multi-engine web and academic search, guarded fetch and PDF parsing. | [WebSearch MCP](https://github.com/daidaiJ/websearch-mcpserver) |
| Pipeworx Jina Reader | Wraps Jina search and page-to-Markdown reading. | [Jina Reader registry entry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.pipeworx-io%2Fjina-reader/versions/latest) |
| OpenSERP | Multi-engine search with original ranks and public page extraction. | [OpenSERP registry entry](https://registry.modelcontextprotocol.io/v0.1/servers/org.openserp%2Fmcp/versions/latest) |
| SERPdive | Web search that returns answer-ready page content. | [SERPdive registry entry](https://registry.modelcontextprotocol.io/v0.1/servers/com.serpdive%2Fserpdive-mcp/versions/latest) |
| Strale Web Page Reader | Page reads in Markdown or text with links, metadata or requested fields. | [Strale registry entry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.strale-io%2Fweb-reader/versions/latest) |
| AIsa Web Search & Research | Web search and page extraction across multiple providers. | [AIsa Registry entry](https://registry.modelcontextprotocol.io/v0.1/servers/one.aisa%2Fweb-search/versions/latest) |
| Webz.io News Search | News search with date, language, country, domain and sentiment filters. | [Webz.io Registry entry](https://registry.modelcontextprotocol.io/v0.1/servers/io.webz%2Fnews-search/versions/latest) |
| pataek/mcp-web | SearXNG results and direct page-to-Markdown reading. Search uses a separately configured SearXNG service. | [Project README](https://github.com/pataek/mcp-web) |
| mzxrai/mcp-webresearch | Google search, page reading, screenshots and a session resource that tracks queries and visited pages. | [Project README](https://github.com/mzxrai/mcp-webresearch) |
| qpd-v/mcp-deepwebresearch | A separately maintained fork with batch search queues, retries, deduplication and relevance-scored extraction. | [Project README](https://github.com/qpd-v/mcp-deepwebresearch) |
| Idapixl Web Research MCP | Hosted search, page extraction and a research tool that searches, reads and synthesizes. | [Project README](https://github.com/idapixl/idapixl-web-research-mcp) |
| UnivOl MCP | Keyless DDGS web and news search, Markdown page reads, batch fetching and optional Chromium rendering. | [Project README](https://github.com/ORAMAN/UnivOl_MCP) |
| Read Website Fast | Local Markdown reads and concurrent depth-based crawling with configurable delays and robots.txt support. | [Project README](https://github.com/just-every/mcp-read-website-fast) |
| Digidai Website2Markdown | Native Markdown negotiation, HTML conversion, browser rendering and adapters for Chinese sites including WeChat and Zhihu. | [Project README](https://github.com/Digidai/website2markdown) |
| SunZhi-Will Website to Markdown | Page cleanup with language detection and OpenAPI or Swagger document extraction. | [Project README](https://github.com/SunZhi-Will/website-to-markdown-mcp) |
| Fast Web Search MCP | DuckDuckGo search with Bing fallback, Wikipedia lookup, page extraction and combined search-and-read. | [Project README](https://github.com/iPraBhu/fast-web-search-mcp) |
| Zhipu Web Search MCP | Local stdio wrapper for Zhipu Web Search API with date range, domain and summary-size parameters. | [Project README](https://github.com/cr-zhichen/cc-zhipu-web-search) |
| MCP RSS Feed Server | Discovers feeds from a page and returns structured RSS or Atom entries. | [PyPI package](https://pypi.org/project/mcp-server-rss/) |
| honest-rss-mcp | Local feed parsing, entry substring search and multi-feed metadata. | [Project README](https://github.com/bartosz-kuc/honest-rss-mcp) |
| MCPGrid RSS | Hosted reads of recent entries in a supplied public RSS or Atom feed. | [Registry entry](https://registry.modelcontextprotocol.io/v0.1/servers/io.mcpgrid%2Frss/versions/latest) |
| RSS Feed MCP | Hosted RSS, Atom, RDF and JSON Feed with feed discovery and news search. | [Project README](https://github.com/ux-xd/rss-feed-mcp) |
| rss-reader-mcp | Local RSS and Atom fetch, keyword search and feed metadata. | [Project README](https://github.com/GaryRogers/rss-reader-mcp) |
| rss-cli | Locally run MCP with feed discovery, batch fetching, cached items and content budgets. | [Project README](https://github.com/anderender/rss-cli) |
| RSS Feed MCP Server | Local RSS, Atom and JSON Feed parsing, filtering, validation and comparison. | [Project README](https://github.com/kiliczsh/rss-mcp-server) |
| huangcheng/rss-mcp | Local recurring RSS and Atom subscriptions with cached entries and full-text search. | [Project README](https://github.com/huangcheng/rss-mcp) |


## Live search and reading comparison

Run `node scripts/compare-web-mcp.mjs` from a checkout after `npm ci`. It runs the same five documentation cases through native MCP calls to Nue Full, Exa, Parallel, Firecrawl and Tavily. Add vendor names to select a subset. Include `reference` to run the pinned Fetch server through `uvx`. Set `NUE_COMPARE_PROXY=1` when the host requires its configured HTTP proxy. No paid credentials are passed by the runner.

Search scores the reference URL's first rank in the first five results, counts equivalent URLs within those results and accepts the verified redirects encoded in the fixtures. Reading checks for a case-specific source phrase in the first 12,000 returned characters with whitespace and inline code formatting normalized. This measures availability of evidence for the selected fact. The JSONL output reports failures and call times separately. Hosted tools may use cached pages and underlying providers can overlap with Nue's.

The first 2026-12-07 Cloud run used the configured proxy and completed five cases for the four servers below. Exa totals come from the earlier complete run, before its anonymous quota was hit on a repeat. For Parallel, the two older URLs in its result lists were verified as redirects to the reference targets before counting the ranks.

| Server | Target at rank 1 | Target in first 5 | Reading checks matched | Median search / read call |
| --- | ---: | ---: | ---: | ---: |
| Nue Full | 3/5 | 5/5 | 5/5 | 327 / 72 ms |
| Exa | 5/5 | 5/5 | 5/5 | 285 / 147 ms |
| Parallel | 5/5 | 5/5 | 5/5 | 543 / 549 ms |
| Firecrawl | 4/5 | 4/5 | 4/5 | 203 / 184 ms |

Tavily returned HTTP 401 at initialization. The optional reference Fetch server returned evidence for one case and timed out at 25 seconds on four. Firecrawl and Exa also returned anonymous quota errors in separate attempts. The timings include the MCP tool call and the network path for that run, with server startup excluded.

On the Git reset query, Nue initially returned both the `.html` and extensionless forms of the same manual page. After the identity fix, the equivalent target occupied one of the five slots. Versioned manuals and distinct section anchors still have separate identities, with a deterministic regression test. That run placed the Python and MDN references second and showed a duplicate W3C result under the apex and `www` hostnames.

### Documentation ranking follow-up

The ranking change gives a bounded preference to exact reference pages on explicit documentation queries. It can offset one provider vote. The existing locale and source constraints still apply. MDN's previous English HTTP status paths and the WAI apex and `www` routes now share result identities with their observed equivalents. Different locale, version, query and anchor targets remain separate.

Use `node scripts/compare-web-mcp.mjs --additional-cases nue` for the six additional cases. The repeat of the original five MCP cases placed all five target sources first and matched all five reading checks. The six additional live cases matched all reading checks and placed four target sources first. The Git rebase and npm ci targets fell outside the top five during a period of anonymous provider throttling.

An 11-case before-and-after check shared upstream responses between the previous PR revision (`9fac450`) and the new ranker. This held acquisition constant even when providers throttled requests. On these inputs, first-place hits went from 5 to 9, and top-five hits stayed at 9. Four target pages moved from second to first. The two absent targets remained absent under both rankers.

| Case | Before | After |
| --- | ---: | ---: |
| Python tomllib | 2 | 1 |
| MDN HTTP 429 | 2 | 1 |
| Git reset | 1 | 1 |
| GitHub fork | 1 | 1 |
| W3C alt text | 1 | 1 |
| Python contextvars | 1 | 1 |
| MDN HTTP 503 | 2 | 1 |
| MDN HTTP 401 | 2 | 1 |
| SQLite window functions | 1 | 1 |
| Git rebase | Outside top five | Outside top five |
| npm ci | Outside top five | Outside top five |

The additional competitor calls covered all six search cases on Parallel and Firecrawl. Parallel put all six references first after documented URL aliases were counted. Firecrawl put five references first. Exa completed four search cases before a quota response, with three first-place hits. These sample runs cover documentation tasks and have different anonymous quota conditions.

### Twelve public reference lookups

Run `node scripts/compare-web-mcp.mjs --public-references nue exa parallel firecrawl tavily reference`. The suite uses four public agency pages, four standards or registry pages, and four developer references. It checks the first five search results for the expected publisher page and the first 12,000 read characters for a source phrase. It accepts verified URL aliases and keeps the NIST constant selector when scoring its legacy CGI URL. For text comparisons, it removes link wrappers, simple bold markup and inline code delimiters after applying the character limit. The structure checks in other suites still use the original returned formatting. [NASA Hubble overview](https://science.nasa.gov/mission/hubble/overview/about-hubble/) · [NIST CODATA](https://physics.nist.gov/cgi-bin/cuu/Value?c) · [IANA link registry](https://www.iana.org/assignments/link-relations) · [Go 1.22 notes](https://go.dev/doc/go1.22)

| Reader or search server | Target at rank 1 | Target in first 5 | Reading checks matched |
| --- | ---: | ---: | ---: |
| Nue before changes (`f9a2dd5`) | 10/12 | 12/12 | 12/12 |
| Nue after changes | 12/12 | 12/12 | 12/12 |
| Exa anonymous | 12/12 | 12/12 | 2/2 completed, third call rate limited |
| Parallel anonymous | 10/12 | 12/12 | 12/12 |
| Firecrawl anonymous | — | — | First search and read both rate limited |
| Tavily anonymous | — | — | Authorization required at initialization |
| Fetch reference server | — | — | 7/7 completed, five timeouts |

The 2026-12-08 live runs used the same fixture URLs. The Parallel follow-up confirmed the NOAA statistic in bold text. The amended scorer removes those markers for every reader. Exact publisher-page rank describes the 12 lookup tasks. Other pages may supply useful evidence about the same subject.

A separate before-and-after check reused the same captured provider replies across all 12 queries. The first-place count rose from 10 to 12, with both versions finding all targets in the top five. The Archives transcript moved from second to first after merging its verified apex and www URLs. The NASA overview moved from fourth to first when the query named the publisher and the exact page title. A title match gets the existing bounded reference preference. Four cases initially repeated the target in separate slots. Each used one slot after the change. The alias tests preserve distinct National Archives sections, PostgreSQL editions and NIST selectors. [National Archives transcript](https://www.archives.gov/founding-docs/constitution-transcript) · [PostgreSQL UPDATE](https://www.postgresql.org/docs/current/sql-update.html) · [RFC 9309](https://datatracker.ietf.org/doc/html/rfc9309) · [kubectl rollout undo](https://kubernetes.io/docs/reference/kubectl/generated/kubectl_rollout/kubectl_rollout_undo/)

### Official command references during search outages

An explicit unversioned Git or npm command documentation query can make one direct reference read when the normal search providers produce no matching URL. The fallback checks publisher, path, title and page content. It respects the remaining search deadline, spends at most 2.2 seconds and reports the direct read alongside provider attempts. It applies to automatic search without explicit provider, domain, date or edition constraints. The npm lookup uses the v12 documentation branch.

In a repeat of the six additional MCP cases, all six targets ranked first and all six reading checks matched. In a separate fault-injection check, the search providers returned simulated HTTP 429 responses while the Git and npm publishers remained live. Nue returned the official Git rebase and npm ci manual URLs first. The first request recorded four rate limits. The second used the direct reference with all four search providers still in cooldown. The automated fixtures cover total and partial provider failures, skipping the fallback when an exact result exists, and blocking a redirect that changes the requested command.


### Multilingual and public reference pages

Run `node scripts/compare-web-mcp.mjs --multilingual nue exa parallel firecrawl` to test localized documentation in Japanese, Chinese, French and Spanish alongside a UNESCO listing and an RFC plain-text read. Search scoring accepts verified legacy redirects and RFC representations. Versioned pages in the requested language can meet the relevance check. Nue keeps explicit publication editions separate in results. Reading uses the same 12,000-character evidence window as the earlier runs.

| Server | Target at rank 1 | Target in first 5 | Reading checks matched |
| --- | ---: | ---: | ---: |
| Nue before alias and ranking changes | 4/6 | 6/6 | 6/6 |
| Nue after changes | 5/6 | 6/6 | 6/6 |
| Exa | 5/6 | 5/6 | 4/4 successful reads |
| Parallel | 4/6 | 5/6 | 6/6 |
| Firecrawl | 2/6 | 3/6 | 6/6 |

Exa's fifth read received a quota response. The sixth was skipped. On the French MDN query, the reference moved from second to first. The Chinese CSS result and the RFC result each occupied one top-five slot after merging their observed URL equivalents. The UNESCO listing remained second behind another official Taj Mahal source. These are live runs with independently acquired results. The regression fixtures also check the ranking and alias decisions with fixed inputs.


### Legacy Chinese and Japanese encodings

Run `node scripts/compare-web-mcp.mjs --legacy-encoding`. The 2026-12-08 run checked for literal Chinese or Japanese phrases within the first 12,000 characters of four responses. Both Sina articles declare GB2312 in HTML. The Seiai tutorial declares Shift_JIS in HTML, and the Asahi Net essay declares ISO-2022-JP in its HTTP header. [Sina opening article](https://news.sina.com.cn/c/2008-08-09/061816088164.shtml) · [Sina broadcasting article](https://news.sina.com.cn/c/2008-08-21/093916151551.shtml) · [Seiai tutorial](https://www.seiai.ed.jp/t2000/htm3/h06a02.html) · [Asahi Net essay](https://www.asahi-net.or.jp/~sd5a-ucd/essay/htmlcharset.html)

| Reader | Expected passages |
| --- | ---: |
| Nue local inspection at `9e0bb62` | 0/4 |
| Nue local inspection with declared encodings | 4/4 |
| Exa web fetch | 3/3 completed, fourth call rate limited |
| Parallel web fetch | 3/4 |
| Firecrawl anonymous scrape | —, first call rate limited |

The direct reader checks for a byte-order mark, then a supported HTTP charset, then an HTML declaration within the first 1,024 bytes. It falls back to UTF-8 when those checks yield no supported encoding. Local inspection reports the decoder's name in `sourceEncoding`, including `gbk` for the GB2312 label. The reader decodes before extracting body text and links. Regression fixtures verify decoded quote offsets, precedence between declarations and crawl URLs containing non-ASCII text. [WHATWG Encoding Standard](https://encoding.spec.whatwg.org/)


### Evidence in long pages

Run `node scripts/compare-web-mcp.mjs --long-evidence nue exa parallel firecrawl` to read five public URLs with fragments. The check gives each tool one call and examines at most 2,400 characters of its returned text. Nue uses its query-focused batch reader with one URL, Parallel and Firecrawl receive the question as the read objective, and Exa uses its URL fetch tool. The checker removes Markdown link wrappers and normalizes whitespace after applying the character limit. The comparison measures these MCP workflows at a small output budget. A client that retrieves the full page and searches it locally uses a different budget and workflow.

| Reader | Expected evidence found | Availability |
| --- | ---: | --- |
| Nue before the fragment change | 4/5 | Five responses |
| Nue after the fragment change | 5/5 | Five responses |
| Parallel | 1/5 | Five responses |
| Exa | 0/3 | Three responses, then HTTP 429 |
| Firecrawl | — | Anonymous quota error on first call |

The SQLite schema version case improved from a miss to a hit. All five Nue replies now carry fragment scopes at this budget. The underlying offsets include 150,034 for the Node CLI flag and 506,421 for the RFC 9110 section in this run. The regression tests construct HTML beyond 200,000 UTF-16 code units and check that returned quotes are literal slices of the extracted page for ordinary heading IDs, linked headings, qualified Sphinx definitions and legacy named anchors. They also check that the fragment bounds survive response compaction.


### Research checkpoint and retry behavior

Run `node --test test/research-resume.test.mjs` to exercise start, status and resume through MCP with controlled provider and page responses. A page temporarily returns HTTP 503 for the second of two queries. Resuming with one additional page attempt retries that uncovered query and recovers an anchored passage beyond 200,000 UTF-16 code units. A second fixture keeps one page unavailable and verifies that a later resume spends its next page attempt on an alternative. A terminal HTTP 401 has a distinct `search_failed` gap and partial status.

The previous PR revision (`fd30bd4`) spent the additional page attempt on a query that already had a quote and still reported the other query as pending. Its terminal-error fixture reported `partial: false` without evidence. The updated tests cover both differences.

A live smoke test used two queries about Python TOML parsing and W3C decorative images. With two provider searches and two page attempts, both queries had one source with a matching passage. Resuming with a four-page budget increased both counts to two while keeping the provider search count at two. Both queries still had unread candidates. The retry and live research checks measure Nue's checkpoint contract. The competitor research tools in the matrix have different job and quota interfaces, and these checks do not provide a comparative research-quality score.


If a requested section cannot be verified, Research cites the document in `url` and preserves the original input as `requestedUrl` with `fragmentStatus: "unresolved"`. Use each related group's own citation. Quotes and offsets remain unchanged, and document evidence can count in `quotedSources`. Separate inputs can have the same citation URL; the saved job still tracks the original inputs for retries and resuming.

A Direct redirect without a fragment inherits the effective fragment. An explicit fragment replaces it, even an empty one. If the final navigation no longer targets the requested section, Research and queried Read Pages can keep document-level quotes but do not cite the unchanged request as a section. [HTTP Location](https://www.rfc-editor.org/rfc/rfc9110.html#section-10.2.2)

When the full state cannot fit, Research uses its regular `read_output` continuation. It forms a stable evidence order for the saved state, prioritizing one complete passage per question before additional passages. Both JSON limits determine where to stop, rather than which earlier passages to replace. Raising either limit without lowering the other on the same state cannot remove a previously visible passage. This prefix need not fill every combination of limits. The inline sources and passages can be a subset, and omitted records are not evidence of a gap. If it fits alongside the quotes, `coverage` still describes the entire job. Job status and resume actions remain in the reply even when optional progress totals do not fit. The continuation retrieves the full quotes, source associations, previews, and job state without another publisher read.

When the smallest supported budget allows the same number of questions and exact matches, the initial selection favors passages with a verified section, including related passages with their own stored verification. A Direct section earns this priority only after acquiring a whole-response candidate (HTTP 200 without Content-Range) and establishing the section with the usual evidence checks. A final Direct HTTP 206 or a successful body with an unexpected Content-Range is a charged `PARTIAL_RESPONSE` read without source quotes, section coordinates, or pending passages; Read Pages can still show its observed text. An unexpected header does not verify which part was received. Response byte positions do not identify offsets in the rendered full document. [HTTP semantics](https://www.rfc-editor.org/rfc/rfc9110.html#section-14.4)

Older checkpoints did not always record how the content was obtained. Their existing passages remain readable; without that acquisition proof they do not get additional section priority. Proof and related-group citation details are private to the matching saved checkpoint, leaving older readers' records unchanged. If an older service rewrites the checkpoint, the passages remain readable, but the new reader does not assume the old proof or a redirect destination for a related quote. Use a new read to verify a historical quote. After the initial selection, an already visible document quote is retained; a stronger section quote may require enough room for both.


### Structured extraction with source offsets

Run `node scripts/compare-web-mcp.mjs --structured`. It requests the same strict top-level string field schemas for RFC 9110, RFC 9111 and React npm metadata through Nue's local inspection and Firecrawl's JSON scrape format. The runner counts exact field values, extra fields and, on Nue, whether JSON-decoding each quoted slice yields the expected value at the reported offsets.

| Engine | Correct fields | Extra fields | Verified field offsets |
| --- | ---: | ---: | ---: |
| Nue local inspection | 8/8 across three documents | 0 | 8/8 |
| Firecrawl anonymous JSON scrape | —, first call rate limited | — | — |

Use `engine: "local"` on `nue_mcp_inspect_page` to fetch source text directly and extract top-level JSON fields, labeled values and simple two-cell field/value rows. It omits a scalar when the source supplies conflicting verified values and returns both alternatives with their quotes. The direct engine supports static text, comparisons with supplied `previousText`, and conditional HTTP checks with `previousValidator`. Content selectors and provider-managed change tracking require the hosted engine. The live suite tests literal JSON metadata. The regression fixtures cover HTML tables, escaped strings and contradictory values.


### Publisher JSON-LD extraction

Run `node scripts/compare-web-mcp.mjs --json-ld`. The 2026-12-08 run asked for 12 literal JSON-LD properties across four public pages. The fixtures cover a NASA `WebPage` in a graph, a Vercel `TechArticle`, a W3C `WebPage`, and a `Recipe` from Good Food. The runner checks exact field values, extra fields and quotes whose offsets resolve to matching JSON literals. [NASA Hubble](https://science.nasa.gov/mission/hubble/overview/about-hubble/) · [Vercel gRPC vs REST](https://vercel.com/i/grpc-vs-rest) · [W3C checkbox](https://www.w3.org/WAI/ARIA/apg/patterns/checkbox/) · [Good Food pancakes](https://www.bbcgoodfood.com/recipes/easy-pancakes)

| Reader | Exact fields | Extra fields | Verified field offsets |
| --- | ---: | ---: | ---: |
| Nue ordinary local inspection at `5250e05` | 0/12 | 0 | 0/12 |
| Nue local JSON-LD selection | 12/12 | 0 | 12/12 |
| Firecrawl anonymous JSON scrape | —, first call rate limited | — | — |

All four returned entity spans also matched the exact substring of the decoded HTTP response.

Pass `engine: "local"` and `jsonLd: { type: "WebPage" }` to `nue_mcp_inspect_page` to select a declared entity. Supply its exact `@id` or `url` as `jsonLd.id` when several nodes have the same type. The selector reads inline JSON-LD and standalone `application/ld+json` documents, including top-level objects, arrays and direct `@graph` nodes. It compares declared type strings and treats contexts and references as literal data. The returned `text` is the selected JSON, and `jsonLdSource` locates it in the decoded response. Field quote offsets refer to the selected JSON. The regression fixtures verify ambiguous selection, escaped literal values, and a field after the usual extraction section boundary. [JSON-LD 1.1](https://www.w3.org/TR/json-ld11/) · [Firecrawl scrape formats](https://docs.firecrawl.dev/api-reference/endpoint/scrape)

### Conditional document revalidation

Call `nue_mcp_inspect_page` with `engine: "local"`, then pass the returned `validator` as `previousValidator` on a subsequent call. Nue prefers an ETag and uses a Last-Modified date when the response has no usable ETag. It sends the conditional header only to the saved URL with the same Markdown preference. HTTP 304 returns empty `text` and identifies the check in `changes.basis`. An HTTP 200 returns a normal inspection result, with a text diff if the caller supplies `previousText`. The validator tracks a publisher representation at the precision of the selected HTTP header. [HTTP 304](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/304) · [RFC 9110 conditional requests](https://www.rfc-editor.org/rfc/rfc9110.html#name-conditional-requests)

The 2026-12-08 probe used two MCP calls per public URL with `maxChars: 3000`. It counted the response body bytes returned to the HTTP reader after any decompression. All six rechecks returned HTTP 304 and an empty tool text field.

| Source | Validator used | First body bytes | Recheck body bytes |
| --- | --- | ---: | ---: |
| [RFC 9110](https://www.rfc-editor.org/rfc/rfc9110.txt) | ETag | 502,941 | 0 |
| [MDN HTTP 304](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/304) | ETag | 215,444 | 0 |
| [Python tomllib](https://docs.python.org/3/library/tomllib.html) | ETag | 34,923 | 0 |
| [RFC 9111 metadata](https://www.rfc-editor.org/rfc/rfc9111.json) | ETag | 1,014 | 0 |
| [W3C alt text decision tree](https://www.w3.org/WAI/tutorials/images/decision-tree/) | Last-Modified | 47,022 | 0 |
| [W3C HTML 4 character set reference](https://www.w3.org/TR/1999/REC-html401-19991224/charset.html) | Last-Modified | 24,348 | 0 |

The anonymous Exa and Parallel fetch schemas exposed general retrieval controls and no caller-supplied HTTP validators in this probe. Firecrawl's anonymous scrape schema exposed a cache age control. Firecrawl documents hosted snapshots and diffs as a separate workflow. The body-byte measurements above apply to Nue's direct requests. [Exa MCP](https://exa.ai/docs/get-started/exa-mcp) · [Parallel MCP](https://docs.parallel.ai/integrations/mcp/programmatic-use) · [Firecrawl change tracking](https://docs.firecrawl.dev/features/change-tracking)


### Public PDF text layers

Run `node scripts/compare-web-mcp.mjs --pdf`. The 2026-12-08 run checked the body text of the W3C dummy PDF, RFC 9110 and RFC 9111. It searches for a known phrase within the first 12,000 characters of each reader's extract. Nue requests only the first page. Exa and Parallel use their general fetch tools with the same PDF URLs.

| Reader | Text matches | Page information returned |
| --- | ---: | --- |
| Nue local inspection | 3/3 | Page 1 for each input. Total page counts were 1, 194 and 35. |
| Exa web fetch | 3/3 | General page text in this run. |
| Parallel web fetch | 3/3 | General page text in this run. |
| Firecrawl anonymous scrape | —, first call rate limited | — |

In the Node Full toolset, call `nue_mcp_inspect_page` with `engine: "local"` and `pdfPages` from 1 to 30. It downloads the public PDF directly, returns `pdfTotalPages` and includes a numbered preview for each parsed page. The input limit is 12 MiB, with a 12-second deadline for download and extraction. The parser reads the embedded text layer. Scans need OCR, and Worker deployments use the hosted PDF parser. [W3C fixture](https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf) · [RFC 9110](https://www.rfc-editor.org/rfc/rfc9110.pdf) · [RFC 9111](https://www.rfc-editor.org/rfc/rfc9111.pdf)


### Publisher Markdown and HTML fallback

Run `node scripts/compare-web-mcp.mjs --markdown` for three publishers that offer Markdown and one HTML fallback. The 2026-12-08 run checks expected text in the first 12,000 characters. It separately checks a JavaScript fence on Cloudflare's Fetch reference, a shell fence and install command on Vercel's CLI overview, and the GitHub REST API quickstart link. The MDN case checks Retry-After guidance in an HTML response. [Cloudflare Fetch](https://developers.cloudflare.com/workers/runtime-apis/fetch/) · [Vercel CLI](https://vercel.com/docs/cli) · [GitHub REST API](https://docs.github.com/en/rest) · [MDN HTTP 429](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/429)

| Reader | Expected text | Selected Markdown structures |
| --- | ---: | ---: |
| Nue local inspection with Markdown preference | 4/4 | 3/3 |
| Parallel web fetch | 4/4 | 3/3 |
| Exa web fetch | 4/4 | 1/3 |
| Firecrawl anonymous scrape | —, first call rate limited | — |

Call `nue_mcp_inspect_page` with `engine: "local"` and `preferMarkdown: true` to request Markdown and allow HTML. `sourceMediaType` reports what the publisher returned. If the server rejects the preferred media type with HTTP 406, Nue retries once with its standard HTML preference. The default local request received HTML from all four fixtures and matched one of the three structure checks. The tests verify that paged Markdown preserves code indentation, literal tags and link targets.


### Repository-scoped developer sources

Run `node scripts/compare-web-mcp.mjs --developer` for four public Requests repository tasks. These cover an exact issue, an exact merged PR, discovery of a merged PR by title, and evidence from a README. The target is the GitHub URL. The checker requires relevant source text in the returned passages or fetched page. Nue uses its developer tool. Exa and Parallel use their general web search and read tools with a repository-shaped site query, followed by a read only when the target appears in the first five. The Exa code-context tool and GitHub account-linked integrations are outside this run.

| Workflow | Target and evidence hits | MCP calls per hit |
| --- | ---: | ---: |
| Nue developer tool | 4/4 | 1 |
| Exa web search then read | 1/3 completed cases, one quota error | 2 |
| Parallel web search then read | 1/4 | 2 |

An explicit single-repository README request now reads the public GitHub README directly and checks that the returned URL stays inside the requested repository. Native issue and merged-PR responses select query passages from the issue or PR body, including beyond its initial preview. The regression fixtures verify literal excerpts, exclusion of unmerged PRs and partial results when a completed native lookup has no matching content and the hosted index cannot respond.


### Public X post reading

Run `node scripts/compare-web-mcp.mjs --public-x`. The 2026-12-08 run used five inputs covering two public posts, two legacy representations of the same post, and a request for a conversation page. It scores the presence of the expected root-post text. Nue's reply coverage is reported separately. The other servers use their general page readers with the same input URLs.

| Reader | Root-post evidence | Post identity and reply metadata |
| --- | ---: | --- |
| Nue before adapter change | 5/5 | Three typed post results. Both legacy API forms fell back to raw JSON. |
| Nue after adapter change | 5/5 | Five typed post results. The conversation returned 33 visible replies and indicated that the provider offered another page. |
| Parallel web fetch | 5/5 | General page text in this run. |
| Exa web fetch | 2/3 before quota error | Two legacy URL reads succeeded. The direct X URL returned a tool error. |

The adapter now accepts the observed `tweet` and flat `tweetID` legacy envelopes, routes public mirror and media-view URLs to the original post, and checks upstream post IDs before rendering. A mismatched continuation root leaves preceding matched pages intact and marks their coverage partial. Replies are deduplicated by post ID. Compact replies retain the reply coverage, and an unavailable root is marked separately from the replies the provider surfaces. `provider_exhausted` means that the provider supplied no further cursor. [FxEmbed API](https://docs.fxembed.com/api/twitter/)


## What this PR measures

Search and extraction vendors already bundle individual page reads, sitemaps and managed crawl. The change targets static public documentation where local execution is enough. The server contacts the requested site directly, traverses links in breadth-first order, bounds the pending queue and rejects scope-changing redirects before issuing a follow-up request. Browser-based servers remain the capability reference for interaction and rendered JavaScript. Search quality, provider latency, dynamic rendering, and researcher answer quality require separate comparative measurements on matched inputs.

Run `npm ci` and `node --test test/crawl-site.test.mjs`. The fixture exercises the real MCP SDK handshake and tool call with deterministic outbound HTTP responses. The first scenario supplies static documentation, a duplicate fragment, a redirect alias, a scope-changing redirect, and a second-depth leaf. It asserts request order, returned rows, stable path boundaries, and limit and depth behavior. The test also verifies engine selection when a Firecrawl key is configured.

| Check | Base `1227d95` | This change |
| --- | --- | --- |
| Keyless static-site fixture | Attempts a Firecrawl scrape for the seed | Four ordered rows, including the in-scope request that reports its redirect error. Zero vendor requests. |
| Crawl with Firecrawl configured | Firecrawl scrape | Firecrawl scrape by default. Caller can choose local. |
| Limit of two page attempts | Hosted reads | Two direct requests on the bounded fixture, with three discovered pages left queued. |
| Public-site smoke test | Not measured | Three readable rows each on W3C WAI, MDN HTTP and GitHub repository docs over the configured Cloud proxy. The default direct dispatcher encountered outbound connection errors in Cloud. |

Page attempts count candidate URLs. Redirect hops can add HTTP requests, and different aliases can lead to the same final URL. Duplicate final URLs appear once in results. `remaining` counts discovered pages that could still be processed within the depth limit. `discoveryTruncated` signals that the pending queue reached its cap. The path prefix matches a path or its descendants, so `/docs` includes `/docs/setup` and excludes `/docsets`.

## Site discovery and reading

Run `node scripts/compare-web-mcp.mjs --crawl nue exa parallel firecrawl tavily`. The tests ask for one known readable target each under MDN HTTP, GitHub repository docs and W3C image tutorials. Nue visits the seed and at most two more pages at depth one. The optional query ranks discovered URL paths within a depth. `--crawl --without-query nue` repeats the same workflow in document order. Every returned target was checked against the expected URL and a minimum of 80 extracted characters.

Exa and Parallel use one scoped search followed by one batch read of up to three in-scope URLs. Indexed search can jump directly to pages that a link traversal would need more depth to reach, and it does not read the seed automatically. This measures both workflows on shared target pages. The anonymous Firecrawl tool list exposed Search, Scrape and Parse. Its search hit the anonymous quota before it could run the search-and-read workflow. Tavily returned HTTP 401 at initialization.

| Workflow | Readable targets | MCP tool calls per completed case | Median completed case |
| --- | ---: | ---: | ---: |
| Nue document-order crawl | 2/3 | 1 | 230 ms |
| Nue query-guided crawl | 3/3 | 1 | 183 ms |
| Parallel scoped search and batch read | 3/3 | 2 | 1,311 ms |
| Exa scoped search and batch read | 1/1, one attempt rate limited | 2 | 571 ms |
| Firecrawl anonymous | —, first attempt rate limited | — | — |
| Tavily anonymous | —, initialization required authorization | — | — |

The W3C target was the new hit. Query guidance moved the Decision Tree ahead of generic links at the same depth. Nue also reports candidate page attempts and the stop reason, including in compact replies. The timings describe one Cloud run through its configured proxy.


### Keyless local crawler follow-up

Read Website Fast 0.1.37 initialized as a local MCP server and exposed `read_website`. The probe used the same MDN, GitHub Docs and W3C seeds with `pages: 3`. Direct fetching failed on all three seeds from Cloud. A separate probe substituted a dispatcher configured for the Cloud HTTP proxy while keeping the package's link selection and text extraction. The MDN call timed out on its first proxy attempt and reached the three-page limit with a fresh cache and a longer deadline.

In that proxy-assisted probe, the target was absent from all three Read Website Fast results. The MDN run spent its two follow-up reads on the site homepage and HTML docs. GitHub Docs visited its homepage and received a 404 on a second link. The W3C run visited site preferences and translations. Nue's rerun returned all three targets within the same three-page budget. Nue's caller supplied the target topic and restricted the path to the seed's section. Read Website Fast exposes a page count and follows same-origin links. [Read Website Fast tools](https://github.com/just-every/mcp-read-website-fast#available-tools)



### Site access rules

Pass `respectRobots: true` to `nue_mcp_crawl_site` to use the local engine with same-origin `robots.txt` rules. The crawler checks the seed, the candidate frontier and redirect destinations before issuing their page requests. It selects the named agent groups when present and otherwise uses the wildcard groups. Missing policies (404 or 410) are reported separately. The crawl stops when the policy is inaccessible, invalid or exceeds the configured read limits. It reports the number of distinct disallowed candidates and does not count the policy request against the page budget. The check covers Allow and Disallow path directives with wildcards and end anchors. It does not implement Crawl-delay.

On 2026-12-08, `node scripts/compare-web-mcp.mjs --crawl --respect-robots nue` recovered all three MDN, GitHub Docs and W3C targets with their published rules active. Those specific targets were allowed. Fixtures additionally verify exclusions before network requests, including when an allowed URL redirects to a disallowed path.

CrawlEyes documents opt-in robots handling. Mamba Site Crawler documents it on by default and supports Crawl-delay. Deepcrawl 1.2.0 documents reading robots.txt sitemap declarations only. [CrawlEyes](https://github.com/waiky-github/CrawlEyes) · [Mamba Site Crawler](https://github.com/mambalabsdev/mcp-site-crawler-links-tables) · [Deepcrawl](https://github.com/Soflutionltd/deepcrawl) · [RFC 9309](https://www.rfc-editor.org/rfc/rfc9309.html)

### Publisher index discovery

Pass `engine: "llms"` to `nue_mcp_map_site` to search a publisher's `llms.txt`. Nue checks for an index under the requested path and then at the origin root when needed. It downloads at most 1 MiB per index, accepts same-origin redirects and file links, and reports the index used in `manifestUrl`. It ranks the URL, title and publisher description. The fixtures verify description-only matches, relative links, deduplication, and rejection of off-origin redirects and links. [llms.txt format](https://llmstxt.org/)

On 2026-12-08, the Cloud run used `limit: 3` with both Nue discovery engines. Exa `web_search_exa` and Parallel `web_search` received the same query with `site:<host>` appended. The comparison checks the first three results on the requested origin and accepts the publisher's Markdown URL for the same page. These three queries were selected to exercise terms present in index descriptions.

| Seed and query | Target page | Nue `llms` | Nue `local` | Exa | Parallel |
| --- | --- | ---: | ---: | ---: | ---: |
| `https://developers.cloudflare.com/workers/` · `memory management lifecycle rpc stubs` | [Workers RPC lifecycle](https://developers.cloudflare.com/workers/runtime-apis/rpc/lifecycle/) | 1 | 1 | 1 | 1 |
| `https://modelcontextprotocol.io/` · `individual MCP specification features Deprecated Removed states` | [MCP feature lifecycle](https://modelcontextprotocol.io/community/feature-lifecycle) | 1 | — | — | 3 |
| `https://nextjs.org/docs/` · `static dynamic rendering spectrum component` | [Next.js rendering philosophy](https://nextjs.org/docs/app/guides/rendering-philosophy) | 1 | — | 1 | 1 |

The follow-up passed each first-ranked publisher URL to local inspection with `preferMarkdown: true`. All three returned Markdown with the expected passage.

### Publisher feed discovery

Pass a feed URL or a page that advertises one to `nue_mcp_map_site` with `engine: "feed"`. Nue reads RSS 2.0 or Atom, checks up to three same-origin alternate feeds in page order, and returns the first feed with same-origin entries. It uses each entry's URL, title and description for query ranking and preserves feed order for ties. `manifestUrl` identifies the feed, and `published` and `updated` preserve the dates supplied by the publisher. Each document is limited to 2 MiB and each feed scan to 2,000 entries. [RSS autodiscovery](https://www.rssboard.org/rss-autodiscovery) · [RSS 2.0](https://www.rssboard.org/rss-specification) · [Atom](https://www.rfc-editor.org/rfc/rfc4287)

Run `node scripts/compare-web-mcp.mjs --feeds` for the four public cases from W3C, Node.js, the GitHub Blog and the Node.js repository. Add `--local-map` to test Nue's existing URL mapper. The 2026-12-08 Cloud run used the configured proxy. Nue and MCP RSS Feed Server received the same inputs. Three were landing pages and one was an explicit Atom URL. The other tools received the known feed URLs. Nue and `honest-rss-mcp` search received the same queries. Two Python competitors run through `uvx` with pinned versions. The runner pins compatible FastMCP, MCP SDK and Pydantic versions for `mcp-server-rss==0.1.0`. [W3C RSS](https://www.w3.org/blog/feed/) · [Node.js RSS](https://nodejs.org/en/feed/blog.xml) · [GitHub Blog RSS](https://blog.github.com/feed/) · [Node.js releases Atom](https://github.com/nodejs/node/releases.atom)

| Workflow | Target URL | Exact title | Date value | Rank when returned as items |
| --- | ---: | ---: | ---: | --- |
| Nue local map | 3/4 | 3/4 | 0/4 | 1, 1, 1, — |
| Nue feed map | 4/4 | 4/4 | 4/4 | 1, 1, 1, 1 |
| `mcp-server-rss` feed discovery and parsing | 4/4 | 4/4 | 4/4 | 3, 2, 3, 2 in feed order |
| `honest-rss-mcp` entry search | 4/4 | 4/4 | 4/4 | 1, 1, 1, 1 |
| MCPGrid RSS `read_feed` | 3/3 | 3/3 | 3/3 | W3C returned upstream HTTP 403 |
| Exa web fetch | 1/4 | 0/4 | 1/4 | |
| Parallel web fetch | 2/4 | 2/4 | 2/4 | |
| MCP Fetch reference server | 1/3 | 1/3 | 1/3 | Atom call returned a tool error |

For text responses, the runner checks the title and timestamp within 500 characters of a matching entry URL. Nue returned the Atom entry's timestamp as `updated` and omitted `published`. Both local Python competitors returned the same timestamp as `published`. Firecrawl hit its anonymous quota on the first call. Tavily required authentication at initialization. RSS Feed MCP's advertised endpoint failed to connect from the Cloud environment. [RSS Feed MCP tool reference](https://rssfeedmcp.dev/llms-full.txt)

### Large XML and gzip sitemaps

Call `nue_mcp_map_site` with `engine: "local"`, `limit: 3`, and the seed and query below. In the 2026-12-08 Cloud runs, the old 200,000-character scan window missed all four targets. The updated reader scanned the sitemap bodies below and placed each target first. Both revisions kept the five-sitemap budget. The HTTP request counts include homepage, robots.txt, sitemap and fallback reads, plus redirects.

| Seed and query | Target | Offset in uncompressed XML | Before requests | After requests |
| --- | --- | ---: | ---: | ---: |
| `https://developer.mozilla.org/` · `view_transition_api` | [View Transition API](https://developer.mozilla.org/en-US/docs/Web/API/View_Transition_API) | 1,177,110 | 12 | 8 |
| `https://www.postgresql.org/` · `16 catalog-pg-sequence.html` | [PostgreSQL 16 pg_sequence](https://www.postgresql.org/docs/16/catalog-pg-sequence.html) | 952,341 | 3 | 3 |
| `https://vercel.com/` · `grpc-vs-rest` | [gRPC vs REST](https://vercel.com/i/grpc-vs-rest) | 1,367,060 | 9 | 5 |
| `https://kubernetes.io/` · `using-api client-libraries` | [Kubernetes client libraries](https://kubernetes.io/docs/reference/using-api/client-libraries/) | 236,703 | 7 | 7 |

The first sitemap is a gzip child of the MDN sitemap index. The PostgreSQL response was 4,633,390 bytes with 29,711 entries in the source snapshot. The parser reads URL entries and child sitemaps in XML order and keeps extension metadata and comments out of discovery. It allows up to 12 MiB of fetched and decompressed data per sitemap, 50,000 entries per sitemap, and 100,000 retained same-origin URLs across the discovery call, subject to a cumulative URL length budget. The tests cover late links, compressed transfer limits and the pending sitemap budget. [Sitemap protocol](https://www.sitemaps.org/protocol.html)

Exa and Parallel received the same queries with `site:<host>` appended. Exa placed three of the four targets first and missed the PostgreSQL 16 edition in its first three results. Parallel placed all four first after counting the verified MDN redirect. These calls used indexed search. Firecrawl documents a hosted sitemap-only map mode, and its anonymous MCP endpoint omitted Map in this probe. Tavily did not initialize. [MDN redirect](https://developer.mozilla.org/en-US/docs/Web/API/View_Transitions_API) · [Firecrawl Map](https://docs.firecrawl.dev/api-reference/endpoint/map) · [Tavily Map](https://docs.tavily.com/documentation/api-reference/endpoint/map)

## Installation and transport checks

Run `node --test test/transport-contract.test.mjs` to check the stdio executable, Streamable HTTP and the Worker transport through the MCP client SDK. Stdio and HTTP expose the same ten Full tools. The Worker exposes nine tools because its deployment does not provide the filesystem checkpoint store used by research. All three expose the local inspection option and return a tool error for an invalid URL.

A copy of the `npm pack` tarball installed successfully in a clean temporary directory. Both packaged command launchers initialized on Node 20.20.2 and listed the expected tools, and the package contained this comparison. A separate check initialized the compiled Worker bundle and verified tool discovery and error handling through its request handler.

The Worker now rejects unsupported protocol versions on subsequent HTTP requests while continuing to negotiate initialization. Invalid JSON-RPC identifiers return HTTP 400. The HTTP entry point forwards a caller-supplied research directory and attaches its disconnect signal to the web request. Against the previous PR revision (`0ffcdd8`), the unsupported-version and checkpoint-location tests failed.


The catalog expansion also identified keyless local crawler Deepcrawl. Its pinned 1.2.0 stdio package initialized and exposed native crawl and map tools. Its direct crawl of the W3C image tutorials returned zero pages and a seed error in the Cloud executor, which also blocked direct connections from Nue's default dispatcher. The earlier Nue and hosted competitor timings used the configured proxy. The direct connectivity probe supplies no comparable target-coverage score for Deepcrawl.

Local site mapping now supports gzip sitemap indexes and child sitemaps. Regression fixtures cover nested gzip, the decompressed-byte limit, and rejection of a cross-origin sitemap redirect before fetching its destination.

## Public-site smoke check

Run the following after installation. The check uses the normal direct reader by default. On a network that requires a managed HTTP proxy, opt in to its existing environment configuration with `NUE_SMOKE_PROXY=1`. This setting is for the command below.

```sh
node --input-type=module <<'NODE'
import { EnvHttpProxyAgent } from 'undici';
import { publicDispatcher } from './lib/public-network.mjs';
import { crawlSite } from './lib/research.mjs';

const dispatcher = process.env.NUE_SMOKE_PROXY === '1'
  ? new EnvHttpProxyAgent() : publicDispatcher;
const urls = [
  'https://www.w3.org/WAI/',
  'https://developer.mozilla.org/en-US/docs/Web/HTTP/',
  'https://docs.github.com/en/repositories/',
];
try {
  for (const url of urls) {
    const result = await crawlSite(
      { url, pathPrefix: new URL(url).pathname, limit: 3, depth: 1, maxChars: 500 },
      { crawlDispatcher: dispatcher },
    );
    const rows = result.results.map(({ finalUrl, depth, text, error }) => ({
      finalUrl, depth, chars: text?.length, error,
    }));
    console.log(JSON.stringify({ url, remaining: result.remaining, rows }));
    if (rows.length !== 3 || rows.some(row => !row.chars || row.error))
      process.exitCode = 1;
  }
} finally {
  await dispatcher.close();
}
NODE
```
