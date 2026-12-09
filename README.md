# Nue Web MCP

简体中文 · [English](README.en.md)

Nue Web MCP 是一个为 AI Agent 提供网页读取和搜索的 MCP 服务器。读取只需一个 URL；搜索只需一句问题或几个关键词。

## 为什么做 Nue

起初只是想把 𝕏 上的一张梗图分享给 Agent。自己点开就能看，Agent 却常常只读到登录页，得再发一次截图或把帖子抄过来。Nue 从这件小事开始：希望发一个链接过去，就能一起聊里面的东西。

## 核心用法

| 用法 | 最少参数 | 返回 |
| --- | --- | --- |
| 读取链接 | `url` | 网页正文或整理后的公开帖子内容；Nue 自动选择读取方式。 |
| 搜索网页 | `query` | 按相关性排序的来源链接与摘录。 |

```js
nue_mcp_fetch({ url: "https://example.org/" })
nue_mcp_search({ query: "Git 如何撤销上一次提交并保留改动？" })
```

在支持 MCP 的聊天客户端里，也可以只贴链接，或直接问问题。遇到长内容可以续读；需要指定来源、筛选范围或调整读取格式时，再加相应参数。Nue 默认启动 Lite（推荐使用 Full），保留读取、搜索和结果续读；需要更多控制时设置 `NUE_TOOLSET=full`。

Full 模式下，`sourceContinuation` 用于接着读网页，`continuation` 用于取回因输出限额而截短的已保存响应。Exa 的 `observedChars` 只计本次取得的正文，源游标也只校验偏移量之前的规范化文本。

要定位长档案里的字面内容，Full 模式可用 `nue_mcp_read_output({ id, findArchive: "关键字" })`，包括 HTML 提取的 `extraction.source.id`。它只找已保存内容的首个匹配，区分大小写和空白；如果档案是 JSON，就匹配未解码时的拼写（含转义）。`archiveMatch.start`、`end` 是档案的 UTF-16 起止位置（终点不含在内），可直接用旧的 `offset: archiveMatch.start` 复核；`null` 表示档内未找到。该模式既不补抓网页，也不提供原网页的证据坐标，不能与 `find`、`sourceUrl` 或 `offset` 同时使用。

## 快速开始

需要 **Node.js 20 或更新版本**，以及支持 stdio 或 Streamable HTTP 的 MCP 客户端。以下命令从解压后的源码根目录运行。

### 本地：stdio

```sh
npm ci
```

在客户端的 MCP 配置中加入下面这段，把 `/absolute/path/to/nue-web-mcp` 换成实际源码目录。由客户端启动进程；使用图形客户端时，若找不到 `node`，将 `command` 换成 Node 的绝对路径。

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

### 本地 HTTP 或自托管服务器

在本机启动，或登录服务器后执行同一条命令。默认端口是 `8787`，可用 `PORT` 更改。

```sh
npm ci && HOST=127.0.0.1 npm start
```

在运行 Nue 的机器上检查：

```sh
curl -fsS http://127.0.0.1:8787/health
```

`ok` 为 `true` 表示服务已启动；响应还会列出启用的工具。MCP 客户端连接的是 **`http://127.0.0.1:8787/mcp`**，不是健康检查地址。连接后，用「核心用法」中的两个例子分别检查读取和搜索；健康检查本身不检查上游服务。

远程客户端接入时，保持 Nue 监听回环地址，用反向代理在 **HTTPS** 上转发 `/mcp`，并用 systemd 等服务管理器托管 Node 进程。为服务设置 `MCP_AUTH_TOKEN`，通过客户端或接入层发送对应的 Bearer 凭据。面向浏览器的接入可设置 `ALLOWED_ORIGINS`；来源白名单不能代替鉴权。自托管实例具备对外发起请求的能力，建议只向受信任的用户开放。

## 怎样看搜索来源与日期

在 Full 工具 `nue_mcp_search_web` 的响应中，`results[i].providers` 表示哪些供应商交回了这一条。顶层 `vendor` 是按调度顺序第一批有可用结果的供应商，可能与第一名不同。`attempts` 列出已尝试的批次、耗时和数量（`cached: true` 表示复用了旧结果）；`skipped` 中的供应商没有调用。`skipReasons` 区分已满足候选数量与词项条件（`candidate_sufficient`）、`maxProviders` 上限（`max_providers`）、上游要求稍后再试（`retry_after`）、总截止时间、终止错误和直接读取网址。并行供应商的耗时不能相加当作总耗时。

看供应商有没有带回候选，用 `providerOutcomes`：`withCandidates` 是筛选后至少留下一条的批次，`empty` 是没找到或全部被筛掉的批次，`failed` 是未取得可用响应的批次。它统计整个搜索的批次（含缓存），与融合后显示几条无关，也不计入直接读链接或补查官方文档。旧 `coverage.provider_coverage.succeeded` 仍统计路由标为 `ok` 的供应商，`coverage.successfulProviders` 仍统计留下候选的供应商。四家都返回空时，可以同时是「四个空批次、零个有候选」。预览受限时 `attempts` 可能只剩前几项或为空，完整列表仍可用 `read_output` 从续读中恢复。摘要计数有空间才显示。

`since` 和 `until` 只按供应商报告的 `publishedAt` 筛选，含 UTC 边界当日。`dateFilter.candidateRows` 分别统计进入日期筛选的来源行、在范围内、在范围外、没有可用日期的行；多个来源可能报告同一 URL。未核实网页更新时间或事件发生日：12 月的报道可以讲 9 月的发布，滚动页面也不能凭一个搜索日期确认新增了哪条消息。要核实事件，请读原始公告；核对页面本身何时发布或更新时，可用下方订阅源或 JSON-LD 工具查看发布方给出的字段。预算紧张时优先保留来源和正文，补充诊断可能不显示。

## 读取文档子树

Full 工具集中的 `nue_mcp_crawl_site({ url: "https://www.w3.org/WAI/", pathPrefix: "/WAI/", engine: "local", limit: 6, depth: 1 })` 会沿链接读取指定站点和路径内的公开静态页面。本地模式无需供应商凭据。配置 `FIRECRAWL_API_KEY` 后，默认使用 Firecrawl，也可以显式选择 `local`。参见 [Web MCP 竞品对照和可复跑的抓取验证](docs/web-mcp-comparison.md)。

在 Node.js 部署上，`nue_mcp_inspect_page({ url: "https://www.rfc-editor.org/rfc/rfc9111.pdf", engine: "local", pdfPages: 2 })` 直接读取公开 PDF 前两页的文字层，并返回带页码的摘录和文档总页数。当链接只带 `#page=N` 且 `N > 1`，本地模式会提示不支持。移除片段可以从第一页读取，跳页请用 PDF 阅读器。参见[公开 PDF 对照实测](docs/web-mcp-comparison.md#public-pdf-text-layers)。

本地检查支持 `preferMarkdown: true`，可向发布站点优先请求 Markdown。`sourceMediaType` 标明站点实际返回的媒体类型，正文里的相对链接以 `finalUrl` 为基准。参见 [Markdown 读取实测](docs/web-mcp-comparison.md#publisher-markdown-and-html-fallback)。

直接读取会按页面声明的编码解码，保留旧网页里的字符和链接。本地检查通过 `sourceEncoding` 返回实际采用的解码器。参见[旧版中日文网页实测](docs/web-mcp-comparison.md#legacy-chinese-and-japanese-encodings)。

本地检查可用 `jsonLd: { type: "WebPage" }` 选择发布方声明的一个实体，并按 `schema` 提取字段和原文引文。参见[JSON-LD 实测](docs/web-mcp-comparison.md#publisher-json-ld-extraction)。

重复检查同一页面时，可将上次本地检查的 `validator` 传给 `previousValidator`。站点返回 HTTP 304 时，Nue 返回校验结果，正文为空。参见[条件请求实测](docs/web-mcp-comparison.md#conditional-document-revalidation)。

`nue_mcp_map_site({ url: "https://nextjs.org/docs/", engine: "llms", query: "static dynamic rendering spectrum component" })` 可按发布方 `llms.txt` 中的网址、标题和描述查找文档，并返回目录来源。参见[发布方目录实测](docs/web-mcp-comparison.md#publisher-index-discovery)。

`nue_mcp_map_site({ url: "https://www.w3.org/blog/", engine: "feed", query: "User Agents" })` 可发现发布方的 RSS 或 Atom feed 并排序条目，返回 feed 地址和发布方提供的发布日期、更新日期。参见[订阅源实测](docs/web-mcp-comparison.md#publisher-feed-discovery)。

`nue_mcp_map_site` 每条链接的 `firstSource` 表示该 URL 第一次如何找到，例如 `input-page`（输入页）、`sitemap`（站点地图）或 `linked-page`（链接页）。`engine` 和 `stages` 是工作流程标签，尝试读取站点地图不代表它提供了链接。输出限额很紧时，优先保留链接，`firstSource` 可能省略。

## 配置

| 环境变量 | 用途 |
| --- | --- |
| `NUE_TOOLSET` | 默认 `lite`（推荐 `full`）；设为 `full` 启用高级工具。 |
| `FIRECRAWL_API_KEY` | 配置 Firecrawl 的可选能力。 |
| `HOST` / `PORT` | HTTP 监听地址及端口。 |
| `MCP_AUTH_TOKEN` / `ALLOWED_ORIGINS` | HTTP Bearer 鉴权、浏览器来源白名单。 |

## 依赖与致谢

**FxTwitter** 为公开 𝕏 帖子和讨论串提供读取来源。Nue 会自动将支持的 𝕏 链接转换到对应的 FxTwitter 读取入口，并针对返回结构整理正文、媒体链接和可获取的回复。帖子被删除、设为私密或上游暂时不可用时，返回内容可能不完整。

**Exa、Parallel、Keenable、Firecrawl** 是可用的搜索或内容读取上游。启用范围取决于配置与上游可用性；自托管 Nue 不等于自托管这些上游。相关 URL 或查询可能按读取和搜索策略发送给所用的上游服务。

## 许可证

MIT，见 [LICENSE](LICENSE)。
