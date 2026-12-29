export const WEB_SEARCH_TOOL_LINE =
  "- web_search：搜索互联网获取最新信息，返回标题、URL、摘要与发布时间（只读，无需审批）。如果当前提供的是 MCP 搜索工具，按对应工具的描述使用。";
export const WEB_FETCH_TOOL_LINE =
  "- web_fetch：读取指定网页的 Markdown 正文（只读，无需审批）。只能抓取用户消息或搜索结果中出现过的 URL，需要细读某个结果时使用。";

export const WEB_RULES = [
  `联网搜索与网页抓取原则：
- 涉及最新信息、版本发布、文档更新或需要事实核实时，先用可用的联网搜索工具（web_search 或 MCP 搜索工具）；一次搜索通常足够，只有结果明显不足或需要核实细节时才换关键词补充，最多补充 1-2 次，不要反复改写关键词重复搜索同一问题；需要细读某个结果时再用 web_fetch 读取全文。
- 回答中引用网页信息时附上来源 URL（Markdown 链接），不要编造链接。`,
];
