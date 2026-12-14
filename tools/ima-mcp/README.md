# IMA MCP gateway

Dependency-free Node.js MCP (stdio) server that exposes the Tencent IMA OpenAPI as read-only tools, plus the DSH bundle manifest that installs it.

```
ima-client.mjs   credentials + HTTP calls against https://ima.qq.com/openapi
server.mjs       MCP stdio gateway (nine read-only tools)
cordis.patch.yml DSH patch inserting @deepseek-ai/dsh-mcp-client with serverName "ima"
```

Install into the current DSH profile with:

```
plugin_manager install_bundle target=D:/github/WIKI-RSI/tools/ima-mcp
```

Credentials: `~/.config/ima/client_id` and `~/.config/ima/api_key` (UTF-8 without BOM), from <https://ima.qq.com/agent-interface>. Optional default knowledge base id: `~/.config/ima/default_kb`.

Tools are registered as `mcp__ima__<tool>`: `search_knowledge_base`, `get_knowledge_base`, `list_knowledge`, `search_knowledge`, `get_media_info`, `read_knowledge`, `list_note_folders`, `list_notes`, `get_note_content`.
