# IMA 知识库连接

这个 bundle 安装一个本地 stdio MCP 网关（`server.mjs`），把腾讯 IMA 的 OpenAPI 包装成九个只读工具，供 DSH 的 Agent 直接调用。它不改变 IMA 中的数据，也不写入任何内容。

## 工具

| 工具 | 作用 |
| --- | --- |
| `search_knowledge_base` | 列出或按名称搜索账号下的知识库，返回 `kb_id` |
| `get_knowledge_base` | 按 id 获取知识库详情 |
| `list_knowledge` | 浏览知识库根目录或某个文件夹，返回条目的 `media_id`、标题、`media_type` |
| `search_knowledge` | 在指定知识库内全文搜索 |
| `get_media_info` | 解析条目的类型、源 URL 或笔记 id |
| `read_knowledge` | 读取单个条目：笔记返回正文，Markdown 返回文本，网页返回原始 URL，文件夹会被拒绝 |
| `list_note_folders` | 列出个人笔记的笔记本 |
| `list_notes` | 列出笔记本中的笔记 |
| `get_note_content` | 按笔记 id 读取正文 |

Web 页面类条目（`media_type: 2`）不会在 MCP 内抓取正文；工具返回原始 URL，由调用方自行抓取，避免网关被当作任意网络代理使用。

## 凭据

网关按以下顺序读取凭据：

1. 环境变量 `IMA_OPENAPI_CLIENTID` / `IMA_OPENAPI_APIKEY`
2. `~/.config/ima/client_id` 与 `~/.config/ima/api_key`

凭据来自 <https://ima.qq.com/agent-interface>。文件必须是无 BOM 的 UTF-8；BOM 会导致 20004 鉴权错误。凭据不会写进 DSH 的 profile 配置。

可选的默认知识库：把 `kb_id` 写入 `~/.config/ima/default_kb`，`list_knowledge` 与 `search_knowledge` 在省略 `knowledge_base_id` 时使用它。

## 已知限制

- 仅实现只读能力：搜索、浏览、读取。上传、导入、创建笔记需要额外的写接口和权限确认，未在此版本提供。
- 笔记正文通过 `get_doc_content` 获取，依赖笔记所有者权限；不属于当前账号的笔记会返回 `210005 not author`。
- 单条文本输出超过 80,000 字符会被截断，并附截断提示。
- 知识库条目的标题来自 IMA 索引；`search_knowledge` 命中较依赖 IMA 侧的索引质量。
- 网关仅允许访问 `https://ima.qq.com/openapi/` 前缀的接口，拒绝其他路径。

## 排障

- 工具全部超时或连接失败：确认 `node` 在 DSH Host 进程的 PATH 中，并手动运行 `node D:/github/WIKI-RSI/tools/ima-mcp/server.mjs`，再向 stdin 发送一行 `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`。
- `IMA error: IMA request failed (HTTP 404)`：检查接口版本与参数；笔记列表接口是 `/openapi/note/v1/list_note`，不是 `list_note_by_cursor`。
- `code 20004`：凭据文件带 BOM 或复制时混入空白。
