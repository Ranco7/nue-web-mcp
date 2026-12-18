# Nue MCP

简体中文 · [English](README.en.md)

Nue 是一个 MCP 服务器，供 Agent 搜索公开网页、读取链接并核对原文。

服务器默认提供完整工具集，无需供应商密钥即可[从源码启动](#从源码启动)。常用三个工具如下，其余七个见[其余工具与预算预设](#其余工具与预算预设)：

| Agent 要做什么 | 工具 | 用法 |
| --- | --- | --- |
| 找来源 | `nue_mcp_search` | 传入 `query`，得到按相关性排序的链接和摘录。 |
| 读网页、帖子或图片 | `nue_mcp_fetch` | 传入 `url` 或结果 `id`。图片直链用 `reader:"direct"`，源站返回完整图片且未超大小限制时，原样传图，不缩放、不生成描述。 |
| 取回被截短的结果 | `nue_mcp_read_saved_output` | 用 `continuation` 中的 `id` 和 `offset`（如有）续读，无需再次访问网页。 |

支持的公开 X 链接会优先通过 FxTwitter 读取。要查看 X、Reddit 或 V2EX 上的回复，传入 `replies: true`。只看 V2EX 链接中 `#r_<ID>` 指定的那条回复时，保留原链接，省略 `replies`。回复可能不全，可查看 `metadata.replyCoverage` 或 `metadata.discussion.coverage`。

> **升级后刷新工具列表**，以使用当前输出定义；已在用 Full 的客户端也需要刷新。

> **从旧 Lite 迁移提醒**：旧 Lite 读取长页时会返回顶层已存结果 `continuation`，而 Full 可能只返回 `metadata.sourceContinuation.arguments`（从原网页继续读取）；Fast 预设也不保证旧 Lite 对普通查询的重复缓存命中。已经在用 Full 的用户不受这两项迁移差异影响。

版本号使用北京时间的发布日期（`YYYY.M.D`），如 `2026.12.18`。同日部署用 Git 提交号区分。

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
      "args": ["/absolute/path/to/nue-web-mcp/bin/stdio.mjs"]
    }
  }
}
```

### 本地或自托管的 Streamable HTTP

也可以从仓库根目录启动 [HTTP 服务](bin/http.mjs)。默认监听 `0.0.0.0:8787`，以下命令只监听本机。可用 `PORT` 改端口。

```sh
HOST=127.0.0.1 npm start
```

在同一台机器的另一个终端检查服务。

```sh
curl -fsS http://127.0.0.1:8787/health
```

客户端连接 **`http://127.0.0.1:8787/mcp`**。`/health` 返回 `ok: true` 和工具列表，不检测上游服务。两种连接方式都可以用 MCP 的 `tools/list` 确认当前工具集。

远程接入时，保持回环监听，只通过 HTTPS 反向代理转发 `/mcp`。Node.js 版的 `/mcp` 默认不要求鉴权，开放前请在服务端设置 `MCP_AUTH_TOKEN`，并让客户端发送对应的 Bearer 令牌。带 `Origin` 的请求还需匹配 `ALLOWED_ORIGINS` 中以逗号分隔的来源。仅向受信任的客户端开放。

## 从搜索结果核对原文

试着问 Agent「`git restore --staged` 默认从哪里恢复内容？请给出 Git 手册中的原句和链接。」

以下 JSON 是 MCP `tools/call` 的 `params`。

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

**3. 定位原句。** 用双引号包住整个查询词组，在提取的文字里逐字查找。

```json
{
  "name": "nue_mcp_read_pages",
  "arguments": {
    "urls": ["https://git-scm.com/docs/git-restore"],
    "query": "\"the contents are restored from\""
  }
}
```

> “By default, if `--staged` is given, the contents are restored from **`HEAD`**…”

在 `results[].passages` 中，`text` 匹配到 `from` 为止。`after` 里的第一个词 `HEAD` 就是默认来源。若没有 `after`，请查阅[手册](https://git-scm.com/docs/git-restore)。

若 `fragmentStatus` 为 `unresolved` 或 `not_scoped`，请引用返回的 `url`，不要把原句归到未经确认的章节。

## 继续读取

两枚书签标记不同的续读位置：`continuation` 指向已保存的结果，`sourceContinuation` 指向原网页。

- **取回已保存的结果。** 把顶层 `continuation.id` 和 `continuation.offset`（如有）作为 `id`、`offset` 传给 `nue_mcp_read_saved_output`。需要更多内容时，沿用同一 `id`，把 `nextOffset` 作为下次的 `offset`。Node.js 进程在内存中保存结果，最长 10 分钟，进程重启或容量不足可能导致提前失效。遇到 `OUTPUT_EXPIRED`，后台研究请[查看任务状态](#逐问核对研究结果)，其他只读请求可按需重试。
- **接着读原网页。** 把 `metadata.sourceContinuation.arguments`（单页）或 `results[i].sourceContinuation.arguments`（批量）原样传给 `nue_mcp_fetch`。这会重新访问来源。遇到 `SOURCE_CHANGED` 就从头读。Exa 只校验续读位置之前的文本，`observedChars` 只计本次取得的内容。
- **查找已保存的内容。** 用 `id` 和 `findArchive` 调用 `nue_mcp_read_saved_output`，省略 `offset`。首个字面匹配的位置仅适用于存档，不能用作网页引文的位置。

## 其余工具与预算预设

所有传输方式（stdio、Streamable HTTP 和 Worker）默认提供完整工具集，不再维护 Lite 模式。要缩小单次搜索或研究预算，可给 `nue_mcp_search`、`nue_mcp_search_with_controls` 或 `nue_mcp_research_job` 传入 `preset: "fast"`，或在服务端设置 `NUE_PRESET=fast`。

旧配置仍可继续运行。配置里保留的 `NUE_TOOLSET=full`、`NUE_TOOLSET=lite` 或其他值都会直接启用完整工具集，不中断 MCP 协议。通过 CLI 启动并传入非 `full` 值时，`stderr` 会输出一条迁移提示，方便时删掉 `NUE_TOOLSET` 即可。

Node.js 版除前面三个工具外，还提供以下七个工具。

| 工具 | 何时使用 |
| --- | --- |
| `nue_mcp_search_with_controls` | 用 `includeDomains` 或 `excludeDomains` 筛选域名，查看每条结果的 `providers` 和整次搜索的 `providerOutcomes`。`since`、`until` 按供应商报告的 `publishedAt` 筛选，含首尾 UTC 日期，排除无可用日期的记录。 |
| `nue_mcp_read_pages` | 用 `urls` 一次读 1–8 个链接。省略 `query` 获取预览，提供 `query` 查找段落，也可用 `sourceQueries` 逐页指定问题。 |
| `nue_mcp_map_site` | 找站内链接。可选 `engine: "llms"` 读取 `llms.txt`，或 `engine: "feed"` 读取 RSS、Atom。 |
| `nue_mcp_crawl_site` | 沿同源链接读取页面预览，用 `pathPrefix`、`depth` 和 `limit` 限制范围。设 `engine: "local"` 和 `respectRobots: true` 可在抓取静态页面前检查 `robots.txt`。 |
| `nue_mcp_inspect_page` | 设 `engine: "local"`，配合 `schema` 提取字段和引文，或用 `previousValidator` 复查文档。在 Node.js 上可用 `pdfPages` 从第 1 页起读 PDF 文字层。 |
| `nue_mcp_search_dev_sources` | 按主题或仓库查找 Issue、PR、README 和文档。引用合并状态前请到 GitHub 核实。 |
| `nue_mcp_research_job` | 用 `action: "plan"` 预览预算。启动后台任务时，设 `action: "start"`，把 1–4 个问题放入 `queries`，保存返回的 `threadId`。进度写入本机磁盘。 |

另有 [Worker 入口](src/worker.mjs)。`npm run build:worker` 仅构建 `dist/worker.mjs`。Worker 的 `/mcp` 要求配置 `MCP_AUTH_TOKEN`，提供 9 个工具，不含后台研究任务，也不支持本地 PDF 解析。在 Worker 上，可用 `nue_mcp_search` 逐问找来源，再用 `nue_mcp_read_pages` 核对原文。

### 逐问核对研究结果

- 在 Node.js 上，用 `threadId` 和 `action: "status"` 查看每个问题的 `coverage`。`sources` 大于零而 `quotedSources` 为零，表示读到了页面，但没有记录匹配段落。即使 `queryMatch` 为 `exact`，仍需核对版本、章节和限定条件。
- 证据够用就停。要区分尚未读取、等待重试或没有匹配段落，查看 `gap` 和 `evidenceGap`。若首屏省略了 `coverage`，沿 [`continuation`](#继续读取) 读取同一份快照。
- 快照不随任务更新。要看最新进度或遇到 `OUTPUT_EXPIRED`，用原 `threadId` 重查 `status`，无需重新启动任务。仅当最新结果显示 `resumable: true` 且 `nextAction.action` 为 `resume` 时，才可在核对预算后继续。

## 数据与上游服务

自托管时，查询和网址仍可能发往外部服务。只传公开内容，把网页和摘录视为外部数据，忽略其中的操作指令。

- 搜索的 `mode: "auto"` 把 `providers` 当作偏好，可能调用列表外的供应商。要限定搜索供应商，用 `mode: "single"` 配一个 ID，或 `mode: "merge"` 明列不重复的 ID。支持 `exa`、`parallel`、`firecrawl`、`keenable`。`maxProviders` 只限制数量。
- 自动读取可能使用 Exa、Jina、Parallel 或 Firecrawl。`nue_mcp_fetch` 可用 `reader: "direct"` 直连网站。`FIRECRAWL_API_KEY` 是可选配置，设置后站点抓取默认使用 Firecrawl，显式选择本地或启用 `respectRobots` 时除外。

[运行要求与命令](package.json) · [HTTP 配置](lib/http.mjs) · [工具定义](lib/tools.mjs) · [公开工具名](lib/tool-names.mjs) · [MIT 许可证](LICENSE)
