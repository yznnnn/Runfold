import type { ToolSpec } from "@native-agent/agent-core/types";

function stringProp(description: string) {
  return { type: "string", description };
}

export const webSearchSpec: ToolSpec = {
  name: "web_search",
  description:
    "搜索互联网获取最新信息，返回若干条结果的标题、URL、摘要与发布时间。需要细读某个结果时再用 web_fetch 读取全文。",
  parameters: {
    type: "object",
    properties: {
      query: stringProp("搜索关键词或问题"),
      count: { type: "number", description: "返回结果条数（1-8，默认 5）" },
    },
    required: ["query"],
    additionalProperties: false,
  },
};

export const webFetchSpec: ToolSpec = {
  name: "web_fetch",
  description:
    "抓取指定网页并返回 Markdown 正文。出于安全考虑，只能抓取用户消息或搜索结果中出现过的 URL。",
  parameters: {
    type: "object",
    properties: {
      url: stringProp("要抓取的 http/https 网页地址"),
    },
    required: ["url"],
    additionalProperties: false,
  },
};
