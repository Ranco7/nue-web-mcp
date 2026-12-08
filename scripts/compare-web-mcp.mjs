import { performance } from 'node:perf_hooks';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { EnvHttpProxyAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { createServer } from '../lib/server.mjs';
import { decodeEntities } from '../lib/html-extraction.mjs';

const cases = [
  { id: 'python-tomllib', query: 'Python tomllib load binary file documentation',
    url: 'https://docs.python.org/3/library/tomllib.html',
    evidence: /readable and binary file object/iu },
  { id: 'mdn-429', query: 'HTTP 429 Too Many Requests Retry-After MDN',
    url: 'https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/429',
    evidence: /retry-after.{0,160}(?:wait|retry)/iu },
  { id: 'git-reset', query: 'Git official git reset soft HEAD index working tree',
    url: 'https://git-scm.com/docs/git-reset',
    evidence: /(?:leave your working tree files and the index unchanged|does not touch the index file or the working tree)/iu },
  { id: 'github-fork', query: 'GitHub Docs fork a repository keep upstream changes',
    url: 'https://docs.github.com/en/pull-requests/how-tos/work-with-forks/fork-a-repo',
    evidence: /(?:upstream.{0,140}fork|fork.{0,140}upstream)/iu },
  { id: 'w3c-alt', query: 'W3C WAI alt decision tree informative decorative image',
    url: 'https://www.w3.org/WAI/tutorials/images/decision-tree/',
    evidence: /(?:empty alt attribute|empty alt text)/iu },
];

const additionalCases = [
  { id: 'python-contextvars', query: 'Python contextvars ContextVar default documentation',
    url: 'https://docs.python.org/3/library/contextvars.html',
    evidence: /lookupError/iu },
  { id: 'mdn-503', query: 'MDN HTTP 503 Service Unavailable Retry-After',
    url: 'https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/503',
    evidence: /retry-after/iu },
  { id: 'mdn-401', query: 'HTTP 401 Unauthorized WWW-Authenticate MDN',
    url: 'https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/401',
    evidence: /www-authenticate/iu },
  { id: 'sqlite-window', query: 'SQLite window functions documentation OVER clause',
    url: 'https://sqlite.org/windowfunctions.html',
    evidence: /partition by/iu },
  { id: 'git-rebase', query: 'Git rebase official documentation interactive',
    url: 'https://git-scm.com/docs/git-rebase',
    evidence: /interactive/iu },
  { id: 'npm-ci', query: 'npm ci lockfile documentation',
    url: 'https://docs.npmjs.com/cli/v11/commands/npm-ci',
    evidence: /package-lock\.json/iu },
];
const multilingualCases = [
  { id: 'python-csv-ja', query: 'Python csv reader newline 日本語ドキュメント',
    url: 'https://docs.python.org/ja/3/library/csv.html',
    evidence: /改行|文字列のイテラブル/iu },
  { id: 'mdn-display-zh', query: 'MDN CSS display 属性 中文文档',
    url: 'https://developer.mozilla.org/zh-CN/docs/Web/CSS/Reference/Properties/display',
    evidence: /块级|行内/iu },
  { id: 'mdn-fetch-fr', query: 'MDN Fetch API documentation en français',
    url: 'https://developer.mozilla.org/fr/docs/Web/API/Fetch_API',
    evidence: /requêtes? HTTP|requêtes? réseau/iu },
  { id: 'mdn-promise-es', query: 'MDN Promise documentación en español estados',
    url: 'https://developer.mozilla.org/es/docs/Web/JavaScript/Reference/Global_Objects/Promise',
    evidence: /pendiente|cumplida|rechazada/iu },
  { id: 'unesco-taj-mahal', query: 'Taj Mahal UNESCO World Heritage official site white marble',
    url: 'https://whc.unesco.org/en/list/252/',
    evidence: /white marble/iu },
  { id: 'rfc-ascii', query: 'RFC 20 ASCII format for network interchange RFC Editor',
    url: 'https://www.rfc-editor.org/rfc/rfc20.txt',
    evidence: /ASCII FORMAT FOR NETWORK INTERCHANGE/iu },
];
const longEvidenceCases = [
  { id: 'node-watch-output', query: 'What does --watch-preserve-output do to clearing the console when watch mode restarts?',
    url: 'https://nodejs.org/api/cli.html#--watch-preserve-output',
    evidence: /disable the clearing of the console/iu },
  { id: 'python-memoryview-hex', query: 'How many hexadecimal digits does memoryview.hex return for each byte?',
    url: 'https://docs.python.org/3/builtins/stdtypes.html#memoryview.hex',
    evidence: /two hexadecimal digits.{0,80}(?:each|every) byte/iu },
  { id: 'sqlite-schema-version', query: 'When does SQLite automatically increment the schema_version pragma?',
    url: 'https://www.sqlite.org/pragma.html#pragma_schema_version',
    evidence: /automatically increments the schema-version whenever the schema changes/iu },
  { id: 'rfc-421', query: 'What does HTTP 421 indicate about the authoritative response for the target URI?',
    url: 'https://www.rfc-editor.org/rfc/rfc9110.html#section-15.5.20',
    evidence: /unable or unwilling to produce an authoritative response/iu },
  { id: 'mdn-array-copy', query: 'Do copying methods on Array copy property values shallowly?',
    url: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array#copying_methods_and_mutating_methods',
    evidence: /the copy always happens shallowly/iu },
];
const crawlCases = [
  { id: 'mdn-http-cookies', url: 'https://developer.mozilla.org/en-US/docs/Web/HTTP',
    query: 'HTTP cookies', target: 'https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Cookies' },
  { id: 'github-repository-practices', url: 'https://docs.github.com/en/repositories',
    query: 'best practices repositories', target: 'https://docs.github.com/en/repositories/creating-and-managing-repositories/best-practices-for-repositories' },
  { id: 'w3c-alt-decision-tree', url: 'https://www.w3.org/WAI/tutorials/images/',
    query: 'decision tree', target: 'https://www.w3.org/WAI/tutorials/images/decision-tree/' },
];
const structuredCases = [
  { id: 'rfc-9110-metadata', url: 'https://www.rfc-editor.org/rfc/rfc9110.json',
    expected: { doc_id: 'RFC9110', title: 'HTTP Semantics', status: 'INTERNET STANDARD' } },
  { id: 'rfc-9111-metadata', url: 'https://www.rfc-editor.org/rfc/rfc9111.json',
    expected: { doc_id: 'RFC9111', title: 'HTTP Caching', status: 'INTERNET STANDARD' } },
  { id: 'npm-react-metadata', url: 'https://registry.npmjs.org/react/latest',
    expected: { name: 'react', license: 'MIT' } },
];
const jsonLdCases = [
  { id: 'nasa-hubble-json-ld', url: 'https://science.nasa.gov/mission/hubble/overview/about-hubble/',
    jsonLd: { type: 'WebPage', id: 'https://science.nasa.gov/mission/hubble/overview/about-hubble/#webpage' },
    expected: { name: 'About Hubble - NASA Science', inLanguage: 'en-US', datePublished: '2022-10-06T02:56:47-04:00' } },
  { id: 'vercel-grpc-json-ld', url: 'https://vercel.com/i/grpc-vs-rest', jsonLd: { type: 'TechArticle' },
    expected: { headline: 'gRPC vs REST: When each protocol fits ', datePublished: '2026-07-23T13:54:16.942Z', dateModified: '2026-07-23T14:01:01.101Z' } },
  { id: 'w3c-checkbox-json-ld', url: 'https://www.w3.org/WAI/ARIA/apg/patterns/checkbox/', jsonLd: { type: 'WebPage' },
    expected: { headline: 'Checkbox Pattern', url: 'https://www.w3.org/WAI/ARIA/apg/patterns/checkbox/' } },
  { id: 'bbc-pancake-json-ld', url: 'https://www.bbcgoodfood.com/recipes/easy-pancakes', jsonLd: { type: 'Recipe' },
    expected: { name: 'Easy pancakes', cookTime: 'PT20M', prepTime: 'PT10M', totalTime: 'PT30M' } },
];
const feedCases = [
  { id: 'w3c-blog-feed', url: 'https://www.w3.org/blog/', feed: 'https://www.w3.org/blog/feed/',
    target: 'https://www.w3.org/blog/2026/tag-note-explained-user-agents/', title: 'TAG Note explained: User Agents',
    query: 'User Agents', published: 'Tue, 24 Nov 2026 10:49:00 +0000' },
  { id: 'nodejs-blog-feed', url: 'https://nodejs.org/en/blog', feed: 'https://nodejs.org/en/feed/blog.xml',
    target: 'https://nodejs.org/en/blog/release/v24.23.0', title: 'Node.js 24.23.0 (LTS)',
    query: 'Node.js 24.23.0', published: 'Mon, 30 Nov 2026 23:08:34 GMT' },
  { id: 'github-blog-feed', url: 'https://blog.github.com/', feed: 'https://blog.github.com/feed/',
    target: 'https://blog.github.com/ai-and-ml/github-copilot/more-agents-fewer-blind-spots-inside-github-copilot-code-review/',
    title: 'More agents, fewer blind spots: Inside GitHub Copilot code review',
    query: 'fewer blind spots', published: 'Mon, 30 Nov 2026 17:30:00 +0000' },
  { id: 'github-nodejs-atom', url: 'https://github.com/nodejs/node/releases.atom', feed: 'https://github.com/nodejs/node/releases.atom',
    target: 'https://github.com/nodejs/node/releases/tag/v24.23.0', title: "2026-11-30, Version 24.23.0 'Krypton' (LTS), @aduh95",
    query: 'Version 24.23.0', updated: '2026-11-30T23:07:40Z' },
];
const developerCases = [
  { id: 'requests-issue-5902', type: 'issue',
    query: 'psf/requests#5902 Spanish documentation translation links 404',
    url: 'https://github.com/psf/requests/issues/5902',
    evidence: /Spanish translation links.{0,120}404/iu },
  { id: 'requests-pr-6876', type: 'pull_request',
    query: 'psf/requests#6876 Requests netrc file search documentation',
    url: 'https://github.com/psf/requests/pull/6876',
    evidence: /where Requests search for.{0,20}\.netrc/iu },
  { id: 'requests-merged-title', type: 'pull_request',
    query: 'Add netrc file search information to authentication documentation',
    url: 'https://github.com/psf/requests/pull/6876',
    evidence: /where Requests search for.{0,20}\.netrc/iu },
  { id: 'requests-readme', type: 'readme',
    query: 'Which Python versions does the Requests README officially support?',
    url: 'https://github.com/psf/requests/blob/main/README.md',
    evidence: /Requests officially supports Python/iu },
];
const publicXCases = [
  { id: 'x-first-post', url: 'https://x.com/jack/status/20', evidence: /just setting up my twttr/iu },
  { id: 'x-first-post-legacy-fx', url: 'https://api.fxtwitter.com/jack/status/20', evidence: /just setting up my twttr/iu },
  { id: 'x-first-post-legacy-vx', url: 'https://api.vxtwitter.com/jack/status/20', evidence: /just setting up my twttr/iu },
  { id: 'x-developer-post', url: 'https://x.com/XDevelopers/status/1354143047324299264',
    evidence: /Academics are one of the biggest groups/iu },
  { id: 'x-first-post-conversation', url: 'https://x.com/jack/status/20', replies: true,
    evidence: /just setting up my twttr/iu },
];
const pdfCases = [
  { id: 'w3c-dummy-pdf', url: 'https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf',
    evidence: /Dummy PDF file/iu },
  { id: 'rfc-9110-pdf', url: 'https://www.rfc-editor.org/rfc/rfc9110.pdf', evidence: /HTTP Semantics/iu },
  { id: 'rfc-9111-pdf', url: 'https://www.rfc-editor.org/rfc/rfc9111.pdf', evidence: /HTTP Caching/iu },
];
const markdownCases = [
  { id: 'cloudflare-fetch', url: 'https://developers.cloudflare.com/workers/runtime-apis/fetch/',
    evidence: /asynchronously fetching resources via HTTP requests/iu,
    structure: /\x60{3}(?:js|javascript)\r?\nexport default \{\r?\n[\t ]+async scheduled/u },
  { id: 'vercel-cli', url: 'https://vercel.com/docs/cli',
    evidence: /Vercel CLI Overview/iu, structure: /\x60{3}(?:bash|sh)\r?\nnpm i -g vercel/u },
  { id: 'github-rest', url: 'https://docs.github.com/en/rest',
    evidence: /GitHub REST API documentation/iu,
    structure: /\[Quickstart for GitHub REST API\]\((?:https:\/\/docs\.github\.com)?\/en\/rest\/quickstart\)/u },
  { id: 'mdn-429-html', url: 'https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/429',
    evidence: /retry-after.{0,160}(?:wait|retry)/iu },
];
const legacyEncodingCases = [
  { id: 'sina-opening-gb2312', url: 'https://news.sina.com.cn/c/2008-08-09/061816088164.shtml',
    evidence: /第29届奥林匹克运动会在北京开幕/u },
  { id: 'sina-broadcast-gb2312', url: 'https://news.sina.com.cn/c/2008-08-21/093916151551.shtml',
    evidence: /北京奥运会转播缔造历史/u },
  { id: 'seiai-shift-jis', url: 'https://www.seiai.ed.jp/t2000/htm3/h06a02.html',
    evidence: /文字符号化方法の指定|文字符号化方法とは/u },
  { id: 'asahi-iso-2022-jp', url: 'https://www.asahi-net.or.jp/~sd5a-ucd/essay/htmlcharset.html',
    evidence: /文字符号化方法を記したMETA宣言|META情報を持つことが出来ません/iu },
];
const publicReferenceCases = [
  { id: 'nasa-hubble-orbit', query: 'NASA About Hubble Space Telescope distance above Earth’s surface',
    url: 'https://science.nasa.gov/mission/hubble/overview/about-hubble/', evidence: /Orbiting 300 miles.{0,20}483 km/iu },
  { id: 'iana-time-zones', query: 'IANA Time Zone Database history of local time and release downloads',
    url: 'https://www.iana.org/time-zones', evidence: /history of local time/iu },
  { id: 'rust-oncelock', query: 'Rust standard library OnceLock synchronization primitive initialized only once',
    url: 'https://doc.rust-lang.org/std/sync/struct.OnceLock.html', evidence: /written to only once|thread-safe OnceCell/iu },
  { id: 'nist-speed-of-light', query: 'NIST CODATA speed of light in vacuum exact numerical value',
    url: 'https://physics.nist.gov/cgi-bin/cuu/Value?c', evidence: /299\s*792\s*458/u },
  { id: 'w3c-checkbox-keyboard', query: 'W3C ARIA APG checkbox keyboard interaction space changes checked state',
    url: 'https://www.w3.org/WAI/ARIA/apg/patterns/checkbox/', evidence: /Space.{0,80}changes the state/iu },
  { id: 'go-122-loop', query: 'Go 1.22 release notes loop variables allocated per iteration',
    url: 'https://go.dev/doc/go1.22', evidence: /each iteration(?: of the loop)? creates new variables/iu },
  { id: 'archives-senate', query: 'US National Archives Constitution transcript Article I Senate age and citizenship qualifications',
    url: 'https://www.archives.gov/founding-docs/constitution-transcript', evidence: /nine Years a Citizen/iu },
  { id: 'iana-canonical-link', query: 'IANA link relation type registry canonical preferred version of a resource',
    url: 'https://www.iana.org/assignments/link-relations', evidence: /preferred version of a resource/iu },
  { id: 'postgres-update-returning', query: 'PostgreSQL UPDATE SQL command RETURNING updated rows official documentation',
    url: 'https://www.postgresql.org/docs/current/sql-update.html', evidence: /each row actually updated/iu },
  { id: 'noaa-ocean-water', query: 'NOAA Ocean Service how much of Earth’s water is in the ocean',
    url: 'https://oceanservice.noaa.gov/facts/oceanwater.html', evidence: /97(?: percent|%) of Earth[’']s water is in the ocean/iu },
  { id: 'rfc-9309-group', query: 'RFC 9309 definition of a robots exclusion protocol group user-agent lines rules',
    url: 'https://www.rfc-editor.org/rfc/rfc9309.txt', evidence: /one or more user-agent lines.{0,60}one or more rules/iu },
  { id: 'k8s-rollout-undo', query: 'Kubernetes kubectl rollout undo command reference restore a specific deployment revision',
    url: 'https://kubernetes.io/docs/reference/kubectl/generated/kubectl_rollout/kubectl_rollout_undo/',
    evidence: /previous revision|--to-revision/iu },
];
const suiteFlags = ['--additional-cases', '--multilingual', '--long-evidence', '--crawl', '--structured', '--json-ld', '--feeds', '--developer', '--public-x', '--pdf', '--markdown', '--legacy-encoding', '--public-references'];
const selectedSuites = suiteFlags.filter(flag => process.argv.includes(flag));
if (selectedSuites.length > 1) throw new Error('Select one benchmark suite');
const longEvidence = selectedSuites[0] === '--long-evidence';
const crawl = selectedSuites[0] === '--crawl';
const jsonLd = selectedSuites[0] === '--json-ld';
const structured = selectedSuites[0] === '--structured' || jsonLd;
const feeds = selectedSuites[0] === '--feeds';
const localMap = process.argv.includes('--local-map');
if (localMap && !feeds) throw new Error('--local-map requires --feeds');
const developer = selectedSuites[0] === '--developer';
const publicX = selectedSuites[0] === '--public-x';
const pdf = selectedSuites[0] === '--pdf';
const markdown = selectedSuites[0] === '--markdown';
const legacyEncoding = selectedSuites[0] === '--legacy-encoding';
const documentInspection = pdf || markdown || legacyEncoding;
const prioritizeLinks = !process.argv.includes('--without-query');
const respectRobots = process.argv.includes('--respect-robots');
const fixtures = selectedSuites[0] === '--public-references' ? publicReferenceCases :
  feeds ? feedCases : jsonLd ? jsonLdCases : legacyEncoding ? legacyEncodingCases : markdown ? markdownCases : pdf ? pdfCases : publicX ? publicXCases : developer ? developerCases : structured ? structuredCases : crawl ? crawlCases : longEvidence ? longEvidenceCases : selectedSuites[0] === '--additional-cases' ? additionalCases :
  selectedSuites[0] === '--multilingual' ? multilingualCases : cases;
const contentBudget = longEvidence ? 2400 : 12000;

const searchObjective = 'Find the official documentation that best matches the search query.';
const readObjective = 'Read the public documentation at the supplied URL.';
const exaPattern = /^URL: (https?:\/\/\S+)/gmu;
const vendors = {
  nue: {
    search: ['nue_mcp_search', c => ({ query: c.query, limit: 5 })],
    read: documentInspection
      ? ['nue_mcp_inspect_page', c => ({ url: c.url, engine: 'local', maxChars: contentBudget, maxOutputChars: 16000,
        ...(pdf && { pdfPages: 1 }), ...(markdown && { preferMarkdown: true }) })] : longEvidence
      ? ['nue_mcp_read_pages', c => ({ urls: [c.url], query: c.query, maxOutputChars: contentBudget })]
      : ['nue_mcp_fetch', c => ({ url: c.url, maxChars: contentBudget, ...(c.replies && { replies: true }) })],
    urls: payload => payload.results.map(result => result.url),
    text: payload => longEvidence
      ? payload.results?.[0]?.passages?.map(passage => passage.text).join('\n')
      : payload.text,
  },
  exa: {
    endpoint: 'https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa',
    search: ['web_search_exa', c => ({ query: c.query, numResults: 5, objective: searchObjective })],
    read: ['web_fetch_exa', c => ({ urls: [c.url], maxCharacters: contentBudget })],
    urls: payload => [...payload.matchAll(exaPattern)].map(match => match[1]),
    text: payload => payload,
  },
  parallel: {
    endpoint: 'https://mcp.parallel.ai/mcp',
    search: ['web_search', c => ({ search_queries: [c.query], objective: searchObjective })],
    read: ['web_fetch', c => ({ urls: [c.url], objective: longEvidence ? c.query : readObjective, full_content: !longEvidence })],
    urls: payload => payload.results.map(result => result.url),
    text: payload => payload.results.map(row => row.full_content ?? row.excerpts?.join('\n')).join('\n'),
  },
  firecrawl: {
    endpoint: 'https://mcp.firecrawl.dev/v2/mcp',
    search: ['firecrawl_search', c => ({ query: c.query, objective: searchObjective, limit: 5 })],
    read: ['firecrawl_scrape', c => ({ url: c.url, objective: longEvidence ? c.query : readObjective, formats: ['markdown'] })],
    urls: payload => (payload.web ?? payload.data?.web).map(result => result.url),
    text: payload => payload.markdown ?? payload.data?.markdown,
  },
  tavily: {
    endpoint: 'https://mcp.tavily.com/mcp/',
    search: ['tavily_search', c => ({ query: c.query, max_results: 5 })],
    read: ['tavily_extract', c => ({ urls: [c.url] })],
    urls: payload => payload.results.map(result => result.url),
    text: payload => payload.results.map(result => result.raw_content).join('\n'),
  },
  reference: {
    stdio: ['mcp-server-fetch==2026.12.5'],
    read: ['fetch', c => ({ url: c.url, max_length: contentBudget })],
    text: payload => payload,
  },
  rss: {
    stdio: ['--with', 'fastmcp==2.5.2', '--with', 'mcp==1.9.4', '--with', 'pydantic==2.11.7', 'mcp-server-rss==0.1.0'],
    feedItems: ['feed', c => ({ url: c.url, limit: 10 })],
  },
  'honest-rss': {
    stdio: ['honest-rss-mcp==0.2.0'],
    feedItems: ['fetch_feed', c => ({ url: c.feed, limit: 10 })],
  },
  'honest-rss-search': {
    stdio: ['honest-rss-mcp==0.2.0'],
    feedItems: ['search_entries', c => ({ url: c.feed, query: c.query, limit: 10 })],
  },
  'mcpgrid-rss': {
    endpoint: 'https://rss.mcpgrid.io',
    feedRead: ['read_feed', c => ({ feed_url: c.feed, max_items: 10 })],
    text: payload => payload,
  },
};

// Redirect targets were checked against the documentation sites. Scope
// the alias rules to the fixture URLs to avoid credit for unrelated pages.
const verifiedAliases = new Map([
  ['developer.mozilla.org/en/docs/Web/HTTP/Status/429', 'developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/429'],
  ['docs.github.com/en/get-started/quickstart/fork-a-repo', 'docs.github.com/en/pull-requests/how-tos/work-with-forks/fork-a-repo'],
  ['docs.github.com/en/pull-requests/collaborating-with-pull-requests/working-with-forks/fork-a-repo', 'docs.github.com/en/pull-requests/how-tos/work-with-forks/fork-a-repo'],
  ['science.nasa.gov/mission/hubble/overview', 'science.nasa.gov/mission/hubble/overview/about-hubble'],
  ['nasa.gov/mission_pages/hubble/about', 'science.nasa.gov/mission/hubble/overview/about-hubble'],
  ['iana.org/assignments/link-relations/link-relations.xhtml', 'iana.org/assignments/link-relations'],
  ['physics.nist.gov/cuu/Constants/Value/c.html', 'physics.nist.gov/cgi-bin/cuu/Value?c'],
]);

function normalizeUrl(raw) {
  const url = new URL(raw);
  let path = url.pathname.replace(/\/{2,}/gu, '/').replace(/\/$/u, '');
  const host = url.hostname.replace(/^www\./u, '');
  if (host === 'docs.python.org') path = path.replace(/^(\/(?:[a-z-]+\/)?)3\.\d{1,2}\/library\//u, (_match, prefix) => prefix + '3/library/');
  if (host === 'git-scm.com') path = path.replace(/^(\/docs\/git-(?:reset|rebase))\.html$/u, '$1');
  if (host === 'docs.npmjs.com') path = path.replace(/^\/cli\/(?:v\d+\/)?commands\/npm-ci$/u, '/cli/v11/commands/npm-ci');
  if (host === 'developer.mozilla.org')
    path = path.replace(/^\/en-US\/docs\/Web\/HTTP\/Status\/(401|429|503)$/u, '/en-US/docs/Web/HTTP/Reference/Status/$1');
  if (/^(?:rfc-editor\.org|ietf\.org|datatracker\.ietf\.org)$/u.test(host)) {
    const rfc = host === 'datatracker.ietf.org'
      ? /^\/doc\/(?:html\/rfc0*(20|9309)(?:\.(?:txt|html))?|rfc0*(20|9309))$/u.exec(path)
      : /^\/(?:rfc|info|ietf-ftp\/rfc)\/rfc0*(20|9309)(?:\.(?:txt|html|pdf))?$/u.exec(path);
    if (rfc) return 'rfc-editor.org/rfc/rfc' + (rfc[1] ?? rfc[2]) + '.txt';
  }
  if (host === 'developer.mozilla.org') {
    if (/^\/zh-cn\/docs\/web\/css\/display$/iu.test(path)) path = '/zh-CN/docs/Web/CSS/Reference/Properties/display';
    path = path.replace(/^\/fr-FR\/docs\//iu, '/fr/docs/');
  }
  const key = host + path;
  if (key === 'physics.nist.gov/cgi-bin/cuu/Value') return key + url.search;
  return verifiedAliases.get(key) ?? key;
}

function payloadOf(reply, vendor) {
  if (reply.isError) {
    const message = reply.content?.find(block => block.type === 'text')?.text ?? '';
    if (/rate.limit|daily limit|429|too many requests/iu.test(message))
      throw new Error('rate_limited');
    if (/unauthori[sz]ed|authentication|API key|401|403/iu.test(message))
      throw new Error('authentication_required');
    throw new Error('tool_error');
  }
  if (reply.structuredContent && !['exa', 'reference'].includes(vendor)) return reply.structuredContent;
  const text = reply.content?.filter(block => block.type === 'text').map(block => block.text).join('\n') ?? '';
  if (['exa', 'reference', 'mcpgrid-rss'].includes(vendor)) return text;
  return JSON.parse(text);
}

function failure(error) {
  const message = String(error.message);
  if (error.code === 429 || /rate_limited|\b429\b/u.test(message)) return 'rate_limited';
  if ([401, 403].includes(error.code) || /authentication_required|\b40[13]\b|Unauthorized/iu.test(message)) return 'authentication_required';
  if (/timed? ?out|timeout/iu.test(message)) return 'timeout';
  if (message === 'tool_error') return message;
  return 'protocol_or_network_error';
}

function exaPages(payload) {
  const headers = [...payload.matchAll(/^(?:# +|Title: *)[^\n]+\r?\nURL(?: Source)?:[ \t]*(https?:\/\/\S+)[^\n]*/gmu)];
  return headers.map((header, index) => ({
    url: header[1],
    text: payload.slice(header.index + header[0].length, headers[index + 1]?.index),
  }));
}

async function measureCrawl(vendor, config, client, fixture) {
  const seed = new URL(fixture.url);
  const prefix = seed.pathname.endsWith('/') ? seed.pathname.slice(0, -1) : seed.pathname;
  const inScope = raw => {
    if (!URL.canParse(raw)) return false;
    const url = new URL(raw);
    return url.origin === seed.origin &&
      (url.pathname === prefix || url.pathname.startsWith(prefix + '/'));
  };
  let calls = 0;
  const rows = [];
  let attempted, stopReason, robots;
  const batchRead = ['exa', 'parallel', 'tavily'].includes(vendor);
  const strategy = vendor === 'nue' ? (prioritizeLinks ? 'query-guided crawl' : 'document-order crawl')
    : batchRead ? 'site search and batch read' : 'site search and individual reads';
  const invoke = async (name, args) => {
    calls++;
    return payloadOf(await client.callTool({ name, arguments: args }, undefined, { timeout: 35000 }), vendor);
  };
  try {
    if (vendor === 'nue') {
      const result = await invoke('nue_mcp_crawl_site', {
        url: fixture.url, pathPrefix: prefix, engine: 'local', limit: 3, depth: 1, maxChars: 500,
        ...(prioritizeLinks ? { query: fixture.query } : {}),
        ...(respectRobots && { respectRobots }),
      });
      attempted = result.attempted;
      stopReason = result.stopReason;
      robots = result.robots;
      for (const row of result.results)
        rows.push({ url: row.finalUrl ?? row.url, readable: row.text?.trim().length >= 80 });
    } else {
      const [search, searchArgs] = config.search;
      const [read, readArgs] = config.read;
      const query = fixture.query + ' site:' + seed.hostname + prefix;
      const candidateUrls = config.urls(await invoke(search, searchArgs({ ...fixture, query })));
      const targets = [...new Map(candidateUrls.filter(inScope).map(url => [normalizeUrl(url), url])).values()].slice(0, 3);
      attempted = 0;
      if (targets.length && batchRead) {
        attempted = targets.length;
        const payload = await invoke(read, { ...readArgs({ ...fixture, url: targets[0] }), urls: targets });
        const pages = vendor === 'exa' ? exaPages(payload) : (payload.results ?? []).map(row => ({
          url: row.url,
          text: row.full_content ?? row.raw_content ?? row.excerpts?.join('\n') ?? '',
        }));
        for (const url of targets) {
          const page = pages.find(row => inScope(row.url) && normalizeUrl(row.url) === normalizeUrl(url));
          rows.push({ url: page?.url ?? url, readable: (page?.text?.trim().length ?? 0) >= 80 });
        }
      } else for (const url of targets) {
        attempted++;
        try {
          const page = await invoke(read, readArgs({ ...fixture, url }));
          const finalUrl = page.metadata?.url ?? page.data?.metadata?.url ?? url;
          rows.push({ url: finalUrl, readable: inScope(finalUrl) && (config.text(page)?.trim().length ?? 0) >= 80 });
        } catch (error) {
          const status = failure(error);
          if (['rate_limited', 'authentication_required'].includes(status)) throw error;
          rows.push({ url, readable: false, status });
        }
      }
    }
    return {
      status: rows.length ? 'ok' : 'empty',
      strategy,
      calls, attempted, stopReason, robots,
      targetRead: rows.some(row => row.readable && normalizeUrl(row.url) === normalizeUrl(fixture.target)),
      rows,
    };
  } catch (error) {
    return { status: failure(error), strategy, calls, attempted, rows };
  }
}

async function measureDeveloper(vendor, config, client, fixture) {
  let calls = 0;
  const invoke = async (name, args) => {
    calls++;
    return payloadOf(await client.callTool({ name, arguments: args }, undefined, { timeout: 25000 }), vendor);
  };
  try {
    let urls, body, source;
    if (vendor === 'nue') {
      const result = await invoke('nue_mcp_search_developer', {
        query: fixture.query, repos: ['psf/requests'], types: [fixture.type], limit: 5,
      });
      urls = result.results.map(row => row.url);
      const row = result.results.find(item => normalizeUrl(item.url) === normalizeUrl(fixture.url));
      body = row?.passages?.join('\n');
      source = result.searchStatus?.source ?? row?.match;
    } else {
      const [search, searchArgs] = config.search;
      const [read, readArgs] = config.read;
      const query = fixture.query + ' site:github.com/psf/requests';
      urls = config.urls(await invoke(search, searchArgs({ ...fixture, query })));
      const match = urls.slice(0, 5).find(url => URL.canParse(url) && normalizeUrl(url) === normalizeUrl(fixture.url));
      if (match) body = config.text(await invoke(read, readArgs({ ...fixture, url: match })));
    }
    const rank = urls.slice(0, 5).findIndex(url => URL.canParse(url) && normalizeUrl(url) === normalizeUrl(fixture.url)) + 1;
    return { status: urls.length ? 'ok' : 'empty', calls, rank: rank || null, source,
      evidence: fixture.evidence.test((body ?? '').slice(0, 12000).replace(/\x60/gu, '').replace(/\s+/gu, ' ')) };
  } catch (error) {
    return { status: failure(error), calls };
  }
}

async function measureStructured(vendor, client, fixture) {
  const keys = Object.keys(fixture.expected);
  const schema = {
    type: 'object', required: keys, additionalProperties: false,
    properties: Object.fromEntries(keys.map(key => [key, { type: 'string' }])),
  };
  const name = vendor === 'nue' ? 'nue_mcp_inspect_page' : 'firecrawl_scrape';
  const args = vendor === 'nue'
    ? { url: fixture.url, engine: 'local', schema, maxChars: 20000, maxOutputChars: 26000,
      ...(fixture.jsonLd && { jsonLd: fixture.jsonLd }) }
    : { url: fixture.url, objective: fixture.jsonLd
      ? 'Extract the requested fields from the publisher JSON-LD entity of type ' + fixture.jsonLd.type + '.'
      : 'Extract the requested JSON metadata fields.',
      formats: [{ type: 'json', schema }] };
  try {
    const payload = payloadOf(await client.callTool({ name, arguments: args }, undefined, { timeout: 25000 }), vendor);
    const fields = (vendor === 'nue' ? payload.fields : payload.json ?? payload.data?.json) ?? {};
    const verified = vendor === 'nue' ? keys.filter(key => payload.evidence?.some(row => {
      if (row.path !== '/' + key || payload.text?.slice(row.start, row.end) !== row.quote) return false;
      try { return JSON.parse(row.quote) === fixture.expected[key]; } catch { return false; }
    })) : undefined;
    return {
      status: 'ok', expected: keys.length,
      correct: keys.filter(key => fields[key] === fixture.expected[key]).length,
      extra: Object.keys(fields).filter(key => !keys.includes(key)),
      ...(verified && { verified: verified.length }),
    };
  } catch (error) {
    return { status: failure(error) };
  }
}

async function measure(vendor, config, client, task, fixture) {
  const [name, args] = config[task];
  try {
    const reply = await client.callTool({ name, arguments: args(fixture) }, undefined, { timeout: 25000 });
    const payload = payloadOf(reply, vendor);
    if (task === 'search') {
      const ranked = config.urls(payload).filter(raw => URL.canParse(raw)).slice(0, 5);
      const rank = ranked.findIndex(url => normalizeUrl(url) === normalizeUrl(fixture.url)) + 1;
      return { status: ranked.length ? 'ok' : 'empty', rank: rank || null,
        targetOccurrences: ranked.filter(url => normalizeUrl(url) === normalizeUrl(fixture.url)).length,
        results: ranked };
    }
    const prefix = config.text(payload)?.slice(0, contentBudget) ?? '';
    const body = prefix.replace(/\[([^\]\n]*)\]\(https?:\/\/[^)\n]+\)/gu, '$1')
      .replace(/\*\*([^*\r\n]+)\*\*|__([^_\r\n]+)__/gu, '$1$2')
      .replace(/`/gu, '').replace(/\s+/gu, ' ').trim();
    return { status: body ? 'ok' : 'empty', evidence: fixture.evidence.test(body), chars: body.length,
      ...(vendor === 'nue' ? { reader: longEvidence ? payload.results?.[0]?.reader : payload.metadata?.extractor } : {}),
      ...(vendor === 'nue' && longEvidence ? { scope: payload.results?.[0]?.passageScope } : {}),
      ...(vendor === 'nue' && pdf ? { totalPages: payload.pdfTotalPages, pages: payload.pages?.map(page => page.pageNumber) } : {}),
      ...(vendor === 'nue' && markdown ? { sourceMediaType: payload.sourceMediaType } : {}),
      ...(vendor === 'nue' && legacyEncoding ? { sourceEncoding: payload.sourceEncoding } : {}),
      ...(fixture.structure ? { structure: fixture.structure.test(prefix) } : {}),
      ...(vendor === 'nue' && publicX ? { post: payload.metadata?.tweetId, replyCoverage: payload.metadata?.replyCoverage,
        replyCount: payload.metadata?.replyCount } : {}) };
  } catch (error) {
    return { status: failure(error), ...(typeof error.code === 'number' ? { code: error.code } : {}) };
  }
}

async function measureFeed(vendor, config, client, fixture) {
  try {
    const date = fixture.published ?? fixture.updated;
    if (vendor === 'nue') {
      const reply = await client.callTool({ name: 'nue_mcp_map_site', arguments: {
        url: fixture.url, query: fixture.query, engine: localMap ? 'local' : 'feed', limit: 10, maxOutputChars: 16000,
      } }, undefined, { timeout: 30000 });
      const payload = payloadOf(reply, vendor);
      const index = payload.links.findIndex(row => row.url === fixture.target);
      const row = payload.links[index];
      return { status: payload.links.length ? 'ok' : 'empty', rank: index < 0 ? null : index + 1,
        feed: payload.manifestUrl === fixture.feed, link: Boolean(row), title: row?.title === fixture.title,
        date: fixture.published ? row?.published === date : row?.updated === date };
    }
    if (config.feedItems) {
      const [name, args] = config.feedItems;
      const reply = await client.callTool({ name, arguments: args(fixture) }, undefined, { timeout: 30000 });
      const result = payloadOf(reply, vendor);
      const payload = typeof result === 'string' ? JSON.parse(result) : result;
      const rows = payload.entries ?? payload.matches ?? [];
      const index = rows.findIndex(row => row.link === fixture.target);
      const row = rows[index];
      return { status: rows.length ? 'ok' : 'empty', rank: index < 0 ? null : index + 1,
        ...(payload.metadata?.feed_url && { feed: payload.metadata.feed_url === fixture.feed }),
        link: Boolean(row), title: row?.title === fixture.title,
        date: row?.published === date, dateField: row?.published === date ? 'published' : null };
    }

    const [name, args] = config.feedRead ?? config.read;
    const reply = await client.callTool({ name, arguments: args(config.feedRead ? fixture : { url: fixture.feed }) }, undefined, { timeout: 28000 });
    const upstream = reply.isError && /^Feed fetch error: HTTP (\d{3})\b/u.exec(reply.content[0]?.text ?? '');
    if (upstream) return { status: 'publisher_http_error', code: Number(upstream[1]) };
    const payload = payloadOf(reply, vendor);
    const body = decodeEntities(config.text(payload) ?? '').replace(/\s+/gu, ' ').trim();
    const target = fixture.target.replace(/\/$/u, '');
    const positions = [...body.matchAll(/https?:\/\/[^\s<>"')\]]+/gu)]
      .filter(([href]) => href.replace(/[.,]+$/u, '').replace(/\/$/u, '') === target);
    const windows = positions.map(({ index }) => body.slice(Math.max(0, index - 500), index + 500));
    const isoDate = new Date(date).toISOString().replace('.000Z', 'Z');
    return { status: body ? 'ok' : 'empty', link: positions.length > 0,
      title: windows.some(text => text.includes(fixture.title)),
      date: windows.some(text => text.includes(date) || text.includes(isoDate)) };
  } catch (error) {
    return { status: failure(error) };
  }
}

const selected = process.argv.slice(2).filter(arg => !suiteFlags.includes(arg) && !['--without-query', '--respect-robots', '--local-map'].includes(arg));
const names = selected.length ? selected : localMap ? ['nue'] : feeds ? ['nue', 'rss', 'honest-rss-search', 'mcpgrid-rss', 'exa', 'parallel', 'firecrawl']
  : documentInspection ? ['nue', 'exa', 'parallel', 'firecrawl'] : developer || publicX ? ['nue', 'exa', 'parallel']
  : structured ? ['nue', 'firecrawl'] : Object.keys(vendors).filter(name => vendors[name].search);
if (names.some(name => !Object.hasOwn(vendors, name))) throw new Error('Unknown benchmark vendor');
const previousDispatcher = getGlobalDispatcher();
const proxy = process.env.NUE_COMPARE_PROXY === '1' ? new EnvHttpProxyAgent() : null;
if (proxy) setGlobalDispatcher(proxy);

async function run(vendor) {
  const config = vendors[vendor];
  const client = new Client({ name: 'nue-web-mcp-comparison', version: '1' });
  let server;
  try {
    if (vendor === 'nue') {
      server = createServer({ toolset: 'full', apiKey: '', fetch: proxy ? { dispatcher: proxy } : {} });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      await client.connect(clientTransport);
    } else if (config.stdio) {
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
        /^(?:PATH|SYSTEMROOT|SSL_CERT_FILE|SSL_CERT_DIR|REQUESTS_CA_BUNDLE|UV_NATIVE_TLS|(?:https?|no|all)_proxy)$/iu.test(name)));
      await client.connect(new StdioClientTransport({
        command: 'uvx', args: config.stdio, env, stderr: 'ignore',
      }));
    } else {
      const transport = new StreamableHTTPClientTransport(new URL(config.endpoint), {
        fetch: (input, init) => fetch(input, {
          ...init, signal: init?.signal
            ? AbortSignal.any([init.signal, AbortSignal.timeout(28000)])
            : AbortSignal.timeout(28000),
        }),
      });
      await client.connect(transport);
    }
  } catch (error) {
    console.log(JSON.stringify({ vendor, task: 'initialize', status: failure(error), ...(typeof error.code === 'number' ? { code: error.code } : {}) }));
    await client.close();
    await server?.close();
    return;
  }

  try {
    for (const task of developer ? ['developer'] : structured ? ['structured'] : crawl ? ['crawl'] : feeds ? ['feed'] : longEvidence || publicX || documentInspection ? ['read'] : ['search', 'read']) {
      if (task === 'developer' ? !config.search : task === 'structured' ? !['nue', 'firecrawl'].includes(vendor) :
          task === 'crawl' ? !config.search : task === 'feed' ? !(config.feedItems || config.feedRead || config.read) : !config[task]) continue;
      for (const fixture of fixtures) {
        const start = performance.now();
        const row = task === 'developer' ? await measureDeveloper(vendor, config, client, fixture)
          : task === 'structured' ? await measureStructured(vendor, client, fixture) :
          task === 'crawl' ? await measureCrawl(vendor, config, client, fixture)
          : task === 'feed' ? await measureFeed(vendor, config, client, fixture)
          : await measure(vendor, config, client, task, fixture);
        const elapsedMs = Math.round(performance.now() - start);
        console.log(JSON.stringify({ vendor, task, case: fixture.id, elapsedMs, ...row }));
        if (['rate_limited', 'authentication_required'].includes(row.status)) break;
      }
    }
  } finally {
    await client.close();
    await server?.close();
  }
}

try {
  for (const vendor of names) await run(vendor);
} finally {
  if (proxy) {
    setGlobalDispatcher(previousDispatcher);
    await proxy.close();
  }
}
