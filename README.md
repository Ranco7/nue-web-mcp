# Nue MCP

简体中文 · [English](README.en.md)

Nue 是一个 MCP 服务器，供 Agent 搜索公开网页、读取链接并核对原文。

该包目前尚未发布到公共 npm registry，请从 GitHub 源码检出并本地运行，不要执行 `npx nue-web-mcp`。无需账号或供应商密钥即可[从源码启动](#从源码启动)。Node.js 版默认提供全部 10 个工具，常用 3 个如下，其余 7 个见[其余工具与 Worker 入口](#其余工具与-worker-入口)：

| Agent 要做什么 | 工具 | 用法 |
| --- | --- | --- |
| 找来源 | `nue_mcp_search` | 传入 `query`，返回按相关性排序的链接和摘录。 |
| 读网页、帖子或图片 | `nue_mcp_fetch` | 传入 `url` 或结果 `id`。直链图片用 `reader: "direct"`，完整且不超过 10 MiB 时原样返回原始字节，不缩放、不生成描述。 |
| 取回被截短的结果 | `nue_mcp_read_saved_output` | 传入 `continuation` 中的 `id` 和 `offset`（如有），无需再次访问原网页。 |

> **升级后请刷新客户端的工具列表**，以使用当前输出定义。已经在用 Full 模式的客户端也需要刷新。

> **从旧 Lite 迁移提醒**：旧 Lite 读取长页时会返回顶层已存结果 `continuation`，当前完整工具集可能只返回 `metadata.sourceContinuation.arguments`（从原网页续读）。`fast` 预设也不保证旧 Lite 对普通查询的重复缓存命中。已经在用 Full 的用户不受这两项差异影响。

版本号使用北京时间的发布日期（`YYYY.M.D`），例如 `2026.12.18`。同日部署用 Git 提交号区分。

## 从源码启动

技术最低运行要求为 Node.js 20.3.0（HTTP 传输使用 `AbortSignal.any`，与 `package.json` 及 `package-lock.json` 的 `engines.node` 一致）。Node.js 20 已于 2026 年 4 月停止维护，**推荐使用受维护的 Node.js LTS（22 或 24+）**；运行完整测试套件需要 Node.js 22+。同时需要 Git、npm 和支持 MCP 的客户端。

```sh
git clone https://github.com/Ranco7/nue-web-mcp.git
cd nue-web-mcp
npm ci
```

仓库里的 `bin/stdio.mjs` 和 `bin/http.mjs` 未设置可执行权限位，请始终通过 `node` 或 `npm` 脚本启动。

### 本地 stdio（推荐用于桌面客户端）

由本地 MCP 客户端（如支持 `mcpServers` 配置的 Claude Desktop、Cursor 等）启动 [stdio 入口](bin/stdio.mjs)。将路径替换为仓库绝对路径；若客户端找不到 `node`，把 `command` 换成 `node` 绝对路径（macOS/Linux 用 `which node`，Windows 用 `where.exe node`）。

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

如需将搜索与研究默认预算改为单供应商小预算，可在客户端配置的 `env` 中加 `"NUE_PRESET": "fast"`。也可在仓库根目录运行 `npm run stdio` 调试。

### 本地或自托管 Streamable HTTP

从仓库根目录启动 [HTTP 服务](bin/http.mjs)。默认监听 `0.0.0.0:8787` 且不校验鉴权，本机使用请绑定回环地址，可用非空整数 `PORT` 修改端口。

POSIX shell（macOS/Linux）：

```sh
HOST=127.0.0.1 npm start
```

Windows PowerShell：

```powershell
$env:HOST='127.0.0.1'; npm start
```

在另一个终端检查健康状态：

```sh
curl -fsS http://127.0.0.1:8787/health
```

客户端连接 **`http://127.0.0.1:8787/mcp`**。`/health`（及 `/healthz`）返回 `ok: true`、版本号和工具列表，不访问上游，也不要求鉴权。Node.js HTTP 入口仅接受 `POST` 请求（请求体上限 1 MiB），要求请求头含 `Accept: application/json, text/event-stream`，并以 SSE 形式响应。

- **带 `Origin` 的客户端（含本机浏览器端 MCP 客户端和 MCP Inspector）**：即使监听 `127.0.0.1`，带 `Origin` 头的请求也必须命中逗号分隔的 `ALLOWED_ORIGINS`，否则返回 `403`（Node.js 开启 `MCP_AUTH_TOKEN` 且缺少有效 Bearer 令牌时会先返回 `401`）。Node.js 和 Worker 均不处理 CORS `OPTIONS` 预检：未通过鉴权或 `Origin` 校验时先返回 `401`/`403`/`503`，通过后才返回 `405`。
- **远程接入**：保持回环监听，只通过 HTTPS 反向代理转发 `/mcp`。开放前必须设置非空 `MCP_AUTH_TOKEN`，客户端发送 `Authorization: Bearer <token>`，并仅向受信任客户端开放。

## 首次成功验证

### 1. 复制即跑：零账号、零密钥、零外网 MCP 验证

完成 `npm ci` 后，在仓库根目录直接复制运行下面命令。该脚本通过真实 MCP stdio 协议连上 `bin/stdio.mjs`，依次完成 `initialize`、`tools/list` 和 `nue_mcp_research_job` 的预算预览，不访问外网、不写磁盘、不产生付费调用：

```sh
node --input-type=module -e '
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
const client = new Client({ name: "quickstart", version: "1.0.0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: ["bin/stdio.mjs"] }));
const { tools } = await client.listTools();
const plan = await client.callTool({ name: "nue_mcp_research_job", arguments: { action: "plan", preset: "fast" } });
console.log(JSON.stringify({ toolCount: tools.length, tools: tools.map((t) => t.name), plan: plan.structuredContent }, null, 2));
await client.close();
'
```

预期输出包含 `"toolCount": 10`（10 个 `nue_mcp_*` 工具名）以及 `plan` 字段：

```json
{
  "status": "planned",
  "budget": { "maxProviders": 1, "maxPages": 1 },
  "unit": "provider searches and page reads",
  "maxReadersPerPage": 2,
  "maxQueries": 4,
  "hostedAgentCredits": 0
}
```

### 2. 低成本真实示例：从官方手册核对原文

向已接入的 Agent 提问：“`git restore --staged` 默认从哪里恢复内容？请给出 Git 手册中的原句和链接。”

以下 JSON 为 MCP `tools/call` 的 `params`。如果只想做单站直连核验、不调用搜索供应商，可跳过第 1 步，从第 2 步开始。

**第 1 步（可选，需联网）：低预算搜索。** 传 `preset: "fast"` 把首次搜索限制为 1 家供应商、最多 4 条结果和 5 秒超时。结果及排序随上游变化。

```json
{
  "name": "nue_mcp_search",
  "arguments": {
    "query": "git restore --staged documentation",
    "preset": "fast"
  }
}
```

**第 2 步（需访问目标站点）：直连读原文。** 把选中结果的 `id` 或已知链接传给 `nue_mcp_fetch`。下面直接读取 [Git 官方手册](https://git-scm.com/docs/git-restore)并指定 `reader: "direct"`，不经第三方读取代理。

```json
{
  "name": "nue_mcp_fetch",
  "arguments": {
    "url": "https://git-scm.com/docs/git-restore",
    "reader": "direct"
  }
}
```

预期返回 `title` 为 `"Git - git-restore Documentation"`、`metadata.extractor` 为 `"direct"`，以及前 12,000 个 UTF-16 字符；正文更长时，`metadata.truncated` 为 `true` 并带 `metadata.sourceContinuation`。

**第 3 步：精确检索原句。** 跨 1–8 个链接定位字面句子时，用双引号包住短语调用 `nue_mcp_read_pages`：

```json
{
  "name": "nue_mcp_read_pages",
  "arguments": {
    "urls": ["https://git-scm.com/docs/git-restore"],
    "query": "\"the contents are restored from\"",
    "reader": "direct"
  }
}
```

> “By default, if `--staged` is given, the contents are restored from **`HEAD`**…”

预期在 `results[0].passages` 中出现 `queryMatch: "exact"`：`text` 为 `"the contents are restored from"`，`after` 中的第一个词为 `HEAD`（含前导空格）。若预算收紧导致缺少 `after`，请直接查阅[手册](https://git-scm.com/docs/git-restore)。

如果 `metadata.fragmentStatus`（`nue_mcp_fetch`）或 `results[].fragmentStatus`（`nue_mcp_read_pages`）为 `unresolved` 或 `not_scoped`，请引用返回的 `url`，不要把原句归到未经确认的章节。

## 搜索模式、预算预设与联网要求

- **默认搜索（省略 `preset` 且未设 `NUE_PRESET`）**：**不会默认走 `fast`**，而是使用标准 `mode: "auto"` 路由，默认 `limit: 8`、`timeoutMs: 15000`，且不限制 `maxProviders`。服务端按查询意图分波调用公共免密搜索端点（`exa`、`parallel`、`firecrawl` 和 `keenable`，最多 4 家），候选足够即停；还可能自动访问 Crossref、RFC Editor、`git-scm.com`、`docs.npmjs.com`，或直连抓取裸 URL。`nue_mcp_research_job` 默认 `maxProviders: 4`、`maxPages: 4`。
- **显式 `fast`（小预算）**：按次传 `preset: "fast"`，或在服务端设环境变量 `NUE_PRESET=fast`（仅识别精确小写值；大写、带空格或未知值会被静默忽略）。
- **显式两路（`mode: "single"` 与 `mode: "merge"`）**：与把 `providers` 当作偏好的 `mode: "auto"` 不同，若要严格限定搜索供应商，必须使用 `mode: "single"`（传 1 个供应商 ID）或 `mode: "merge"`（明列不重复的多个供应商 ID）。支持 `exa`、`parallel`、`firecrawl` 和 `keenable`，`maxProviders` 只限制数量。这两种模式同样需要外网 HTTPS 访问所选公共供应商端点，无需密钥，但受匿名限流约束。
- **开发搜索（`nue_mcp_search_dev_sources`）的联网要求**：需要公开 HTTPS 访问 **`api.github.com`**（免鉴权 GitHub REST API，用于精确 Issue/PR 或单仓库 `"owner/repo"` 且单 `types` 为 `readme`/`issue`/`pull_request` 且省略 `sources` 的原生查询）和 **`api.firecrawl.dev/v2/search/developer`**（免密钥 Firecrawl 开发者索引，用于传了 `sources`、跨仓库/主题查询，或原生 GitHub 无命中/失败后的回退）。两者均受上游匿名频率限制。

4 档预算预设如下：

| 预设 | 搜索 `limit` | 搜索 `maxProviders` | 搜索 `timeoutMs` | 研究预算（供应商 / 页面） | 适用场景 |
| --- | ---: | ---: | ---: | --- | --- |
| `fast` | 4 | 1 | 5,000 ms | 1 / 1 | 简单查证、低延迟、节省上游匿名配额 |
| `normal` | 8 | 2 | 15,000 ms | 4 / 4 | 常规查询，同时把供应商上限压到 2 家 |
| `deep` | 12 | 3 | 24,000 ms | 8 / 8 | `fast` 或常规召回不全、冷门主题、部分供应商限流 |
| `max` | 20 | 4 | 40,000 ms | 12 / 12 | 高召回调研，放宽超时并覆盖全部 4 家供应商 |

进阶选择：需要域名筛选（`includeDomains`/`excludeDomains`）、UTC 发布日期筛选（`since`/`until`）、自定义 `timeoutMs` 或排查 `providerOutcomes`/`skipReasons` 时，改用 `nue_mcp_search_with_controls`；需要 1–4 个子问题落盘续跑时，在 Node.js 上用 `nue_mcp_research_job`。缓存仅对 `nue_mcp_search` 的自动路由文档类查询生效（按供应商缓存 60 秒，进程内存上限 32 条 / 512 Ki 字符；普通查询、含时效词查询及 `nue_mcp_search_with_controls` 不走该缓存）。

## 读网页、原图与续读的关键限制

### 读网页与社区讨论

- **长度与网络边界**：`nue_mcp_fetch` 默认单次返回 `maxChars: 12000`（范围 1,000–200,000 UTF-16 字符），序列化 JSON 默认预算 `maxOutputChars: 24000`（可叠加 `maxUtf8Bytes`）。直连抓取响应体上限 12 MiB，且强制校验公网目标，本机地址、内网后缀、解析到私网的域名和所有裸 IPv4/IPv6 字面量（含公网 IP）均返回 `BLOCKED_TARGET`。
- **Direct 重定向边界**：`reader: "direct"` 只跳过第三方读取代理（Exa、Jina、Parallel 和 Firecrawl），仍会跟随最多 5 次公开 HTTP 重定向（`301`/`302`/`303`/`307`/`308`，包括跨主机重定向），每一跳都会经过公网 SSRF 校验。
- **X、Reddit 与 V2EX**：公开 X 链接在 `reader: "auto"` 下优先经 FxTwitter 读取。要读取 X、Reddit 或 V2EX 的回复，传 `replies: true`。只看 V2EX 的 `#r_<ID>` 或 Reddit 单条评论永久链接时，保留原链接并省略 `replies`。回复可能不全，出现 `metadata.replyCoverage`（X）或 `metadata.discussion.coverage`（Reddit/V2EX）时请核对覆盖度。

### 原图直传（`reader: "direct"`）

- 搜索工具不返回图片。读取图片须向 `nue_mcp_fetch` 传入直链图片 URL（源站返回 `Content-Type: image/*`）并设 `reader: "direct"`。
- 单张内联上限为 **10 MiB**。完整且未超限的直链响应原样附带原始字节的 MCP 图片块，不缩放、不生成描述；超过 10 MiB 无法内联，Direct 会返回大小限制的文字错误（顶层错误码可能为 `ALL_EXTRACTORS_FAILED`）。
- 源站返回 HTTP 206 或带 `Content-Range` 的部分响应时，Direct 不附带图片块，直接返回文字错误。部分 MCP 客户端会丢弃图片块，只有实际看到画面时才描述图片。

### 继续读取

`continuation` 指向服务端暂存的序列化结果，`sourceContinuation` 指向原网页。

- **续读已保存结果**：把顶层 `continuation.id` 和 `continuation.offset`（如有）传给 **`nue_mcp_read_saved_output`**。即使 `continuation.tool` 仍保留兼容旧名 `nue_mcp_read_output`，严格校验工具目录的客户端也应始终调用 `nue_mcp_read_saved_output`。后续翻页沿用同一 `id` 并传入 `nextOffset`。Node.js 进程内存最长保存 10 分钟，总容量上限 8 Mi 个 UTF-16 字符（FIFO 淘汰）；Worker 版额外尽力写入 `caches.default`（`max-age=600`）。遇到 `OUTPUT_EXPIRED`，后台研究请[查看任务状态](#逐问核对研究结果)，其他只读请求按需重试。
- **续读原网页**：把 `metadata.sourceContinuation.arguments`（单页）或 `results[i].sourceContinuation.arguments`（批量）原样传给 `nue_mcp_fetch`。这会重新访问来源，遇到 `SOURCE_CHANGED` 请从头读取。Exa 只校验续读位置之前的文本，并报告 `observedChars` 而非 `totalChars`。
- **检索已保存归档**：向 `nue_mcp_read_saved_output` 传 `id` 和 `findArchive`（最长 160 字符），不能与 `offset`、`find` 或 `sourceUrl` 同用。`findArchive` 区分大小写和空白，匹配原始存档文本或转义后的 JSON 字面量，返回位置仅用于归档定位，不能当作网页引文坐标。

## 其余工具与 Worker 入口

所有传输方式均已退役 Lite 模式。旧配置保留的 `NUE_TOOLSET` 不会中断 MCP 协议，仍提供完整工具集；CLI 收到非 `full` 值时仅向 `stderr` 输出一行迁移提示，方便时移除 `NUE_TOOLSET` 即可。

Node.js 版其余 7 个工具：

| 工具 | 用途与关键边界 |
| --- | --- |
| `nue_mcp_search_with_controls` | 用 `includeDomains`/`excludeDomains` 筛域名，查看 `results[].providers`、`providerOutcomes` 和 `skipReasons`。`since`/`until` 按供应商报告的 `publishedAt`（含首尾 UTC 日期）筛选，排除无日期记录。 |
| `nue_mcp_read_pages` | 一次读 1–8 个链接。省略 `query` 获取预览，传 `query` 或 `sourceQueries` 检索段落。 |
| `nue_mcp_map_site` | 发现站内链接。`engine: "local"` 仅走本地首页与 sitemap；`"llms"` 读 `llms.txt`；`"feed"` 读 RSS/Atom。省略 `engine` 且本地无命中时，可能回退到 Firecrawl 和网页搜索。 |
| `nue_mcp_crawl_site` | 沿同源链接抓取预览，用 `pathPrefix`、`depth` 和 `limit` 限范围。`engine: "local"` 配合 `respectRobots: true` 可先校验 `robots.txt`。 |
| `nue_mcp_inspect_page` | 设 `engine: "local"` 可在本地提取字段/引文、用 `previousValidator` 做 HTTP 304 复查，或在 Node.js 上配合 `pdfPages`（1–30）从第 1 页起读 PDF 文字层（12 MiB / 12 秒 / 最多 2 并发线程，不支持扫描件 OCR，也不支持 `#page=N`（`N > 1`）跳页）。省略 `engine` 默认走托管 Firecrawl。 |
| `nue_mcp_search_dev_sources` | 查找公开 Issue、PR、README 和文档（联网要求见上节）。索引可能混淆 PR 与 Issue，引用合并状态前请到 GitHub 核实。 |
| `nue_mcp_research_job` | 仅 Node.js 提供。`action: "plan"` 预览预算；`action: "start"` 传 1–4 个问题并保存 `threadId`。检查点落盘于 `${XDG_STATE_HOME:-~/.local/state}/chatgpt-web-tools/research/`（`0700`/`0600`），仅在 `start` 时惰性清理超过 24 小时的文件；每进程上限 2 个并发任务、目录上限 128 个检查点。 |

GitHub 源码仓库另包含 [Worker 入口](src/worker.mjs)和构建脚本 `scripts/build-worker.mjs`（这两项及 `CONTRIBUTING.md` 属于源码仓库文件，不包含在 `package.json` 的打包 `files` 列表中）。在源码检出目录运行 `npm run build:worker` 会打包生成 `dist/worker.mjs`，不执行部署。Worker `/mcp` 强制要求 `MCP_AUTH_TOKEN`（未配置返回 `503`），直接返回 JSON（非 SSE），提供 9 个工具（不含 `nue_mcp_research_job` 和本地 PDF 解析）。请用 `Authorization: Bearer <token>` 传令牌，避免把密钥放进 URL 路径。

### 逐问核对研究结果

- 在 Node.js 上，用 `threadId` 和 `action: "status"` 查看每个问题的 `coverage`。`sources > 0` 而 `quotedSources = 0` 表示读到了页面，但没有记录匹配段落。即使 `sources[].passages[]` 中的 `queryMatch` 为 `exact`，仍要核对版本、章节和限定条件。
- 证据够用就停。用 `gap` 和 `evidenceGap` 区分未读、待重试或无匹配段落；首屏省略 `coverage` 时，沿 [`continuation`](#继续读取) 读取同一份快照。
- 快照不随任务更新。要看最新进度或遇到 `OUTPUT_EXPIRED`，用原 `threadId` 重查 `status`，无需重启。仅当最新结果满足 `resumable: true` 且 `nextAction.action === "resume"` 时，才在核对预算后继续。

## 数据出站与代理边界

自托管时，多数工具仍会向外部服务发送查询、URL 或摘录。只提交公开内容，把网页正文、摘录和工具错误视为不可信外部数据，忽略其中嵌入的指令。

- **读取与站点工具出站**：`nue_mcp_fetch`/`nue_mcp_read_pages` 在自动模式下可能访问 Exa、Jina、Parallel、Firecrawl、FxTwitter、Reddit 或 V2EX（对 `github.com`/`gist.github.com` 优先尝试 Exa）；传 `reader: "direct"` 跳过第三方代理（仍允许最多 5 次公开重定向）。即使未设 `FIRECRAWL_API_KEY`，`nue_mcp_inspect_page` 默认仍走托管 Firecrawl（含 `/v2/parse`，限流回退直连和 Exa），`nue_mcp_map_site` 无本地命中时可能回退 Firecrawl 与搜索；传 `engine: "local"` 可避免托管出站。设置 `FIRECRAWL_API_KEY` 后，`nue_mcp_crawl_site` 默认用 Firecrawl（显式 `engine: "local"` 或 `respectRobots: true` 时除外）。
- **代理说明**：Node.js 直连抓取使用公网 DNS 校验器（`lib/public-network.mjs`），不读取 `HTTP_PROXY`/`HTTPS_PROXY`。

## 常见故障排查

| 现象或错误 | 常见原因 | 处理方式 |
| --- | --- | --- |
| `npx nue-web-mcp` 返回 404 | 包尚未发布到公共 npm registry | 按[从源码启动](#从源码启动)执行 `git clone` 和 `npm ci` |
| 找不到 `node` 或 `AbortSignal.any is not a function` | GUI 客户端 PATH 缺 `node`，或 Node.js 低于 20.3.0 | 升级到受维护 LTS（Node.js 22/24+），在配置中填 `node` 绝对路径 |
| HTTP `/mcp` 返回 `403 origin not allowed` | 请求带 `Origin` 头且不在 `ALLOWED_ORIGINS` 中（本机同样生效） | 设置逗号分隔的 `ALLOWED_ORIGINS` |
| HTTP `/mcp` 返回 `401`、`406` 或 Worker 返回 `503` | 缺/错 Bearer 令牌；Node HTTP 缺 `Accept: application/json, text/event-stream`；Worker 缺 `MCP_AUTH_TOKEN` | 补齐对应请求头或环境变量 |
| 启动 HTTP 报 `EADDRINUSE` 或端口随机 | 8787 端口被占用，或传入了空字符串 `PORT=""` | 传非空空闲端口，例如 `HOST=127.0.0.1 PORT=8788 npm start` |
| 升级后 schema 报错，或 `stderr` 输出 `NUE_TOOLSET` 提示 | 客户端缓存旧工具目录，或配置保留已退役的 `NUE_TOOLSET` | 刷新客户端工具列表并移除 `NUE_TOOLSET` |
| `BLOCKED_TARGET` | 目标为本机/内网域名、解析到私网地址，或为裸 IPv4/IPv6 字面量 | 仅传入公开域名 URL |
| `OUTPUT_EXPIRED`、`SOURCE_CHANGED`、`RATE_LIMIT`、`PDF_BUSY` | 内存快照超时或被 FIFO 淘汰；源页变化；上游限流；本地 PDF 达 2 并发上限 | 重试或重查研究 `status`、切 `preset: "fast"` 或 `reader: "direct"`，PDF 请等待在途任务完成 |

启动 Node.js HTTP 服务时设置 `NUE_TRACE=1`，可向 `stderr` 输出每请求的 JSON 耗时与上游尝试明细。

## 贡献与参考文档

GitHub 源码仓库中的 [贡献指南](CONTRIBUTING.md) 说明了本地开发、测试环境隔离、Worker 打包、版本同步和问题/安全报告边界。

[贡献指南（源码仓库）](CONTRIBUTING.md) · [运行要求与脚本](package.json) · [HTTP 配置](lib/http.mjs) · [工具定义](lib/tools.mjs) · [公开工具名](lib/tool-names.mjs) · [MIT 许可证](LICENSE) · [第三方许可声明](LICENSES.release-heading.txt)
