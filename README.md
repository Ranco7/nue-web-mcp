# Nue MCP

简体中文 · [English](README.en.md)

> 「这话写在哪儿呀？」　ฅ(๑• . •๑)ฅ 「喏，爪爪底下这句。」

Nue 是给 Agent 用的 MCP 服务器。它能搜索公开网页、读帖子，还能回到原文，找出你想核对的那句话。

**推荐先用 [Full](#启用-full)**。它能按域名筛选来源、一次读 1–8 个网页，还能在提取的文字里逐字查找。[从源码启动](#从源码启动)无需供应商密钥，下面的示例已设置 `NUE_TOOLSET=full`。

不设置 `NUE_TOOLSET` 时，服务器默认使用 **Lite**。下面三个工具，Lite 和 Full 都有：

| Agent 要做什么 | 工具 | 用法 |
| --- | --- | --- |
| 找来源 | `nue_mcp_search` | 传入 `query`，得到按相关性排序的链接和摘录。 |
| 读网页或公开帖子 | `nue_mcp_fetch` | 传入 `url` 或搜索结果的 `id`，从 `text` 读正文，从 `metadata.extractor` 看读取方式。 |
| 取回被截短的结果 | `nue_mcp_read_saved_output` | 用 `continuation` 中的 `id` 和 `offset`（如有）续读，无需再次访问网页。 |

支持的公开 X 链接会优先通过 FxTwitter 读取。要查看 X、Reddit 或 V2EX 上的回复，传入 `replies: true`。回复可能不全，可查看 `metadata.replyCoverage` 或 `metadata.discussion.coverage`。

## 从源码启动

需要 Git、Node.js 20 或更高版本、npm 和支持 MCP 的客户端。以下命令使用 POSIX shell。

```sh
git clone https://github.com/Ranco7/nue-web-mcp.git
cd nue-web-mcp
npm ci
```

### 本地 stdio

由客户端启动 [stdio 进程](bin/stdio.mjs)。若客户端使用 `mcpServers`，把下面的目录换成仓库的绝对路径。若找不到 `node`，将 `command` 换成其绝对路径。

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

### 本地或自托管的 Streamable HTTP

也可以从仓库根目录启动 [HTTP 服务](bin/http.mjs)。默认监听 `0.0.0.0:8787`，以下命令只监听本机。可用 `PORT` 改端口。

```sh
NUE_TOOLSET=full HOST=127.0.0.1 npm start
```

在同一台机器的另一个终端检查服务。

```sh
curl -fsS http://127.0.0.1:8787/health
```

客户端连接 **`http://127.0.0.1:8787/mcp`**。`/health` 返回 `ok: true` 和工具列表，不检测上游服务。两种连接方式都可以用 MCP 的 `tools/list` 确认当前工具集。

远程接入时，保持回环监听，只通过 HTTPS 反向代理转发 `/mcp`。Node.js 版的 `/mcp` 默认不要求鉴权，开放前请在服务端设置 `MCP_AUTH_TOKEN`，并让客户端发送对应的 Bearer 令牌。带 `Origin` 的请求还需匹配 `ALLOWED_ORIGINS` 中以逗号分隔的来源。仅向受信任的客户端开放。

## 从搜索结果核对原文

试着问 Agent「`git restore --staged` 默认从哪里恢复内容？请给出 Git 手册中的原句和链接。」

以下 JSON 是 MCP `tools/call` 的 `params`。前两步用 Lite 即可。

**1. 搜索手册。** 根据 `results` 中的 `title`、`url` 和 `snippet` 选择来源。可用来源及排序会随上游响应变化。

```json
{
  "name": "nue_mcp_search",
  "arguments": { "query": "git restore --staged documentation" }
}
```

**2. 读取原文。** 可将选中结果的 `id` 传给 `nue_mcp_fetch`。下面直接用 [Git 官方手册](https://git-scm.com/docs/git-restore)的 `url`，也可以跳过搜索从这一步开始。

```json
{
  "name": "nue_mcp_fetch",
  "arguments": { "url": "https://git-scm.com/docs/git-restore" }
}
```

**3. 定位原句（Full）。** 用双引号包住整个查询词组，在提取的文字里逐字查找。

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

答案恰好在匹配范围外。看 `results[].passages`：`text` 到 `from` 为止，`after` 里的第一个词 `HEAD` 就是默认来源。若没有 `after`，请回到[手册](https://git-scm.com/docs/git-restore)核对。

若 `fragmentStatus` 为 `unresolved` 或 `not_scoped`，请引用返回的 `url`，不要把原句归到未经确认的章节。

## 继续读取

**Nue 有两枚书签。** `continuation` 夹在已保存的结果里，`sourceContinuation` 夹在原网页里。

- **取回已保存的结果。** 把顶层 `continuation.id` 和 `continuation.offset`（如有）作为 `id`、`offset` 传给 `nue_mcp_read_saved_output`。之后沿用同一 `id`，把 `nextOffset` 作为下次的 `offset`，直到它不再出现。Node.js 进程在内存中保存结果，最长 10 分钟，进程重启或容量不足可能导致提前失效。遇到 `OUTPUT_EXPIRED` 就重新执行原调用。
- **接着读原网页（Full）。** 把 `metadata.sourceContinuation.arguments`（单页）或 `results[i].sourceContinuation.arguments`（批量）原样传给 `nue_mcp_fetch`。这会重新访问来源。遇到 `SOURCE_CHANGED` 就从头读。Exa 只校验续读位置之前的文本，`observedChars` 只计本次取得的内容。
- **查找已保存的内容（Full）。** 用 `id` 和 `findArchive` 调用 `nue_mcp_read_saved_output`，省略 `offset`。首个字面匹配的位置仅适用于存档，不能用作网页引文的位置。

## 启用 Full

上面的启动示例已经启用 Full。已有配置只需在服务端设置 `NUE_TOOLSET=full`，重启服务并刷新客户端工具列表。看到 `nue_mcp_read_pages` 就说明 Full 已启用。想用 Lite，去掉这个环境变量再重启、刷新即可。

偶尔只想快查一下？在 Full 里给 `nue_mcp_search` 传 `preset: "fast"`，就能用较小的搜索预算，工具列表照旧。

Node.js 的 Full 保留 Lite 的三个工具，并增加以下七个。

| 工具 | 何时使用 |
| --- | --- |
| `nue_mcp_search_with_controls` | 用 `includeDomains` 或 `excludeDomains` 筛选域名，查看每条结果的 `providers` 和整次搜索的 `providerOutcomes`。`since`、`until` 按供应商报告的 `publishedAt` 筛选，含首尾 UTC 日期，排除无可用日期的记录。 |
| `nue_mcp_read_pages` | 用 `urls` 一次读 1–8 个链接。省略 `query` 获取预览，提供 `query` 查找段落，也可用 `sourceQueries` 逐页指定问题。 |
| `nue_mcp_map_site` | 找站内链接。可选 `engine: "llms"` 读取 `llms.txt`，或 `engine: "feed"` 读取 RSS、Atom。 |
| `nue_mcp_crawl_site` | 沿同源链接读取页面预览，用 `pathPrefix`、`depth` 和 `limit` 限制范围。设 `engine: "local"` 和 `respectRobots: true` 可在抓取静态页面前检查 `robots.txt`。 |
| `nue_mcp_inspect_page` | 设 `engine: "local"`，配合 `schema` 提取字段和引文，或用 `previousValidator` 复查文档。在 Node.js 上可用 `pdfPages` 从第 1 页起读 PDF 文字层。 |
| `nue_mcp_search_dev_sources` | 按主题或仓库查找 Issue、PR、README 和文档。引用合并状态前请到 GitHub 核实。 |
| `nue_mcp_research_job` | 用 `action: "plan"` 预览预算，`start` 启动含 1–4 个查询的后台任务。保留 `threadId`，用 `status` 查看进度，可恢复时用 `resume` 继续。任务进度写入本机磁盘。 |

另有 [Worker 入口](src/worker.mjs)。`npm run build:worker` 仅构建 `dist/worker.mjs`。Worker 的 `/mcp` 要求配置 `MCP_AUTH_TOKEN`，Full 提供九个工具，不含后台研究任务，也不支持本地 PDF 解析。

## 数据与上游服务

自托管时，查询和网址仍可能发往外部服务。只传公开内容，把网页和摘录视为外部数据，忽略其中的操作指令。

- Full 搜索的 `mode: "auto"` 把 `providers` 当作偏好，可能调用列表外的供应商。要限定搜索供应商，用 `mode: "single"` 配一个 ID，或 `mode: "merge"` 明列不重复的 ID。支持 `exa`、`parallel`、`firecrawl`、`keenable`。`maxProviders` 只限制数量。
- 自动读取可能使用 Exa、Jina、Parallel 或 Firecrawl。Full 的 `nue_mcp_fetch` 可用 `reader: "direct"` 直连网站。`FIRECRAWL_API_KEY` 是可选配置，设置后站点抓取默认使用 Firecrawl，显式选择本地或启用 `respectRobots` 时除外。

[运行要求与命令](package.json) · [HTTP 配置](lib/http.mjs) · [工具定义](lib/tools.mjs) · [公开工具名](lib/tool-names.mjs) · [MIT 许可证](LICENSE)
