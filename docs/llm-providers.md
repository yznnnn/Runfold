# 模型接入层设计（协议适配器与厂商预设）

本文记录模型接入层的分层设计约定，适用于后续持续接入各家主流模型厂商。

> 状态：已实现。`@runfold/llm` 是独立模型基础设施 SDK，契约定义在 `packages/llm/src/contract.ts`（子入口 `@runfold/llm/contract`），不依赖 `agent-core`。

## 目标与原则

1. **协议是代码，厂商是数据**：按 API 形态维护少量协议适配器；厂商差异用声明式预设描述，不为每个厂商写空壳类。
2. **内核不感知厂商**：`Turn` 遵循 `@runfold/llm` 的 `ModelClient` 契约发起调用，`agent-core` 不维护厂商枚举与默认值。
3. **协议层用好官方 SDK**：SSE 解析、重试、超时、错误类型由官方 SDK 承担，适配器只做请求/响应映射与归一化。
4. **宽容归一化优先**：同一协议下的字段别名（如推理字段、缓存命中字段）优先在适配器内兼容，避免预设里堆大量开关。
5. **不提前抽象**：只有出现结构性差异（新的 API 形态）才新增协议适配器。

## 分层结构

```text
packages/llm/src/
├── contract.ts          # 自包含模型契约（@runfold/llm/contract；不依赖 agent-core、Node 或厂商 SDK）
├── adapters/            # 协议适配器：按 API 形态实现，数量少
│   ├── openai.ts        # OpenAI Chat Completions 及兼容厂商
│   ├── responses.ts     # OpenAI Responses API（SIWC 订阅额度走此协议）
│   ├── anthropic.ts     # Anthropic Messages 及兼容厂商
│   └── mock.ts          # 离线演示
├── auth/siwc/           # ChatGPT 订阅（SIWC）OAuth：登录、回调、ID token 校验、令牌刷新与凭据存储
│   ├── oauth.ts         # PKCE、授权 URL、code 兑换、refresh 轮换、revoke
│   ├── callback-server.ts # 127.0.0.1 loopback 回调监听（固定 /auth/callback）
│   ├── id-token.ts      # JWKS 验签与 iss/aud/exp/nonce 校验
│   ├── store.ts         # SIWC 凭据归一化与存储接口（支持注入宿主存储或回退到独立文件）
│   ├── manager.ts       # SiwcAuthManager：登录状态机、串行刷新、登出
│   └── types.ts         # 凭据记录、状态与错误类型
├── shared/              # 与协议无关的公共能力（错误归一化、调试日志、中止等）
├── catalog/             # 厂商预设与模型能力元数据（纯数据）
│   ├── types.ts         # ProviderPreset / ModelMetadata / AuthMode / 兼容参数类型
│   ├── models.ts        # 各预设的模型能力元数据
│   ├── providers.ts     # 厂商预设表
│   └── index.ts         # 查询与兜底解析
├── provider-api/        # 上游目录与额度接口（与对话协议无关）
│   ├── models.ts        # fetchProviderModels：DeepSeek / MiniMax / SIWC 模型列表归一化
│   ├── quota.ts         # fetchProviderQuota：MiniMax M Plan 额度快照
│   ├── http.ts          # Bearer JSON 请求、超时与错误包装
│   └── types.ts         # ProviderApiError / QuotaSnapshot 等类型
└── index.ts             # createModelClient 工厂：预设 + 鉴权凭据 → 协议适配器
```

`createModelClient(config: ModelClientConfig, ...)` 只要求 `provider`、`baseUrl`、`model` 与可选 `params`；`AgentConfig.provider` 保存的是**预设 id**（字符串），`AgentConfig` 是 `ModelClientConfig` 的结构超集，调用方可直接传入。`createModelClient` 通过 `resolveProviderPreset` 查到预设，再按 `preset.protocol` 创建对应适配器；未知 id 回退到 `mock`（与配置读取时的兜底一致）。

## 核心概念

### 协议（`ProtocolId`）

决定消息结构、流式事件和工具调用协议，由协议适配器实现：

| ProtocolId | 适配器 | 覆盖范围 |
| --- | --- | --- |
| `openai-chat` | `OpenAICompatibleModelClient` | OpenAI、DeepSeek、MiniMax（OpenAI 兼容端点）、Kimi、Qwen、GLM、OpenRouter、Ollama、vLLM 等 |
| `openai-responses` | `ResponsesModelClient` | OpenAI Responses API（当前用于 ChatGPT 订阅 SIWC 来源） |
| `anthropic` | `AnthropicModelClient` | Anthropic Claude，以及提供 Anthropic 兼容端点的厂商 |
| `mock` | `MockModelClient` | 离线演示 |

后续按需新增：`gemini`（原生 generateContent）、`bedrock`（Converse）等。

### 厂商预设（`ProviderPreset`）

一条预设就是所选协议 + 该协议的参数取值：

```ts
interface ProviderPreset {
  id: string;                     // 存入 AgentConfig.provider
  label: string;                  // 设置界面展示名
  protocol: ProtocolId;           // 选择哪个协议适配器
  auth?: AuthMode;                // 可选：api-key（默认）或 siwc（ChatGPT 订阅 OAuth）
  defaultBaseUrl: string;         // 默认端点
  defaultModel: string;           // 默认模型
  defaultSupportsVision: boolean; // 切换预设时的默认能力
  defaultContextWindow: number;
  models: readonly ModelMetadata[];
  balance?: BalanceProviderId;    // 可选：余额探测实现（扩展侧）
  modelsApi?: ModelsApiId;        // 可选：动态模型列表接口实现
  quota?: QuotaProviderId;        // 可选：额度查询接口实现
  compat?: OpenAICompatOptions;   // 可选：仅 openai-chat 使用的兼容参数
}
```

### 模型能力元数据（`ModelMetadata`）

用于设置界面展示与自动带出模型能力，用户仍可手动覆盖：

```ts
interface ModelMetadata {
  id: string;
  contextWindow: number;
  maxOutputTokens?: number;
  supportsVision: boolean;
  supportsTools?: boolean;
  reasoning?: boolean;
}
```

### OpenAI 协议兼容参数（`OpenAICompatOptions`）

只声明已验证的差异，能由适配器宽容处理的别名不放进预设：

- `reasoningFields`：流式 delta / 非流式 message 中的推理文本字段优先级，默认 `["reasoning_content", "reasoning"]`。
- `cacheHitFields`：缓存命中 token 的字段路径优先级（支持点路径），默认 `["prompt_cache_hit_tokens", "prompt_tokens_details.cached_tokens"]`。
- `streamUsage`：是否发送 `stream_options.include_usage`，默认 `true`；部分网关不接受时在预设里关闭。

### 公共能力（`shared/`）

- `errors.ts`：将 SDK 错误与中止信号归一化为统一异常（HTTP 状态码 + 消息摘要 / Abort）。
- `debug.ts`：统一的 `[model request]` 调试日志格式（含系统提示词输出开关）。
- 适配器自行实现用量归一化与消息/工具映射。

## ChatGPT 订阅（SIWC）来源

`openai-siwc` 使用 OpenAI 官方的 Sign in with ChatGPT（token sharing for open-source）流程，以 ChatGPT 订阅额度调用 Responses API，不消耗 Platform API Key 余额。协议与约束：

- **登录**：本机 `127.0.0.1` 临时 loopback 回调（路径固定 `/auth/callback`，仅端口可变），首次以 `client_id=dynamic_agent_client` + `agent_name_hint` + 持久化的 `ext_agent_host_id`（`urn:uuid:...`）动态注册，回调返回已签发 `client_id` 后保存复用；后续登录复用该 `client_id`，带上 `id_token_hint` / `login_hint`，不再发送 `agent_name_hint`。
- **令牌**：authorization code + PKCE(S256) 换取 `access_token`（1 小时）、`refresh_token`（30 天，每次刷新轮换）与 `id_token`；校验 ID token 的 JWKS 签名、`iss`、`aud=client_id`、`exp`、`nonce`，并检查授权 scope 含 `chatgpt.tokens.use.direct`。刷新在过期前 5 分钟触发并串行化，轮换后的 refresh token 与 access/id token 整体落盘；登出先尝试 OIDC revocation 再清理本地 token，但保留 client 注册与 host id。
- **推理**：`POST https://api.openai.com/v1/responses`，请求固定 `store: false`、`stream: true`；系统提示词走 `instructions`（不发 `role: system` 消息），历史全量放 `input`，不使用 `previous_response_id`；不发送 `temperature`、`top_p`、`max_output_tokens`、`metadata`、`user` 等该来源不支持的字段。工具为扁平 function 定义 `{ type: "function", name, description, parameters }`。
- **流式与错误**：必须以收到 `response.completed` 视为成功；`response.failed`、`response.incomplete`、`error` 与结构化错误码（如 `subscription_sharing_usage_limit_exceeded`、`subscription_sharing_user_not_eligible`）会被映射为中文提示并保留原始 code。
- **模型目录**：`GET https://api.openai.com/v1/models` 返回账号下全部可用模型（含 `visibility=hide` 的遗留/内部模型），读取 `slug` / `display_name` 以及 `context_window`、`input_modalities`、`supported_reasoning_levels` 等能力元数据，完整展示在模型候选中；该来源没有可用的余额或额度查询接口（OAuth token 访问 ChatGPT usage 端点会返回 401）。
- **凭据存储**：统一保存在 `<globalStorageUri>/settings.json` 的 `secrets.siwc` 域（随整个文件原子写与 `0600` 保护），保存 host id、注册信息与 token 集合；宿主侧通过 `SiwcAuthService` 向 `SiwcAuthManager` 注入凭据存储适配器、打开系统浏览器，并将动态 access token 通过 `ModelCredential.tokenProvider` 传给适配器，每次请求前自动取有效令牌。
- **网络与代理**：Node 内置 fetch 不读取系统代理，在地区受限网络下直连 `auth.openai.com` 会返回 `HTTP 403 unsupported_country_region_territory`。扩展启动时自动解析代理（VS Code `http.proxy` 设置 → `HTTPS_PROXY` / `ALL_PROXY` / `HTTP_PROXY` 环境变量 → Windows 系统代理），检测到后通过 `createProxyFetch`（undici `ProxyAgent`）为模型请求、SIWC OAuth 换票/刷新/JWKS 校验、模型列表与余额查询注入代理 fetch；`http.proxy = "off"` 表示显式禁用代理。

## 当前预设

| id | 协议 | 鉴权 | 默认 Base URL | 默认模型 | 视觉 | 上下文窗口 | 余额 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `mock` | `mock` | - | - | - | 是 | 128,000 | 无 |
| `openai` | `openai-chat` | api-key | `https://api.openai.com/v1` | `gpt-4o-mini` | 是 | 128,000 | 按域名兜底 |
| `openai-siwc` | `openai-responses` | siwc | `https://api.openai.com/v1` | `gpt-6.2-sol` | 是 | 128,000 | 无（仅展示 Using ChatGPT plan） |
| `anthropic` | `anthropic` | api-key | `https://api.anthropic.com` | `claude-sonnet-4-5` | 是 | 200,000 | 无 |
| `openrouter` | `openai-chat` | api-key | `https://openrouter.ai/api/v1` | `openai/gpt-4o-mini` | 是 | 128,000 | OpenRouter credits |
| `deepseek` | `openai-chat` | api-key | `https://api.deepseek.com` | `deepseek-flash` | 是 | 1,048,576 | DeepSeek |
| `deepseek-anthropic` | `anthropic` | api-key | `https://api.deepseek.com/anthropic` | `deepseek-flash` | 是 | 1,048,576 | DeepSeek |
| `minimax` | `openai-chat` | api-key | `https://api.minimax.cn/v1` | `MiniMax-M4` | 是 | 1,000,000 | M Plan 额度接口 |
| `minimax-anthropic` | `anthropic` | api-key | `https://api.minimax.cn/anthropic` | `MiniMax-M4` | 是 | 1,000,000 | M Plan 额度接口 |

说明：

- 模型名、上下文窗口与能力以各家官方文档为准（快照：2026-12-21），可在 `catalog/models.ts` 中持续补充；用户配置中的 `baseUrl`、`model`、`supportsVision`、`contextWindow` 始终可以覆盖预设默认值。
- DeepSeek 官方提供 OpenAI Chat Completions 兼容接口、Responses API 与 Anthropic Messages 端点；当前提供 OpenAI 兼容与 Anthropic 兼容两个预设。其推理字段与缓存命中字段通过 `compat` 声明；当前模型为 `deepseek-flash`（支持图片）与 `deepseek-v4-pro`（纯文本），均 1M 上下文 / 384K 最大输出。
- MiniMax 官方 CN 域名同时提供 OpenAI 兼容端点（`https://api.minimax.cn/v1`）与 Anthropic 兼容端点（`https://api.minimax.cn/anthropic`，官方推荐）；当前同时提供两个预设。当前预置模型为 `MiniMax-M4`、`MiniMax-M3.1-Flash`、`MiniMax-M3`，以及 M Plan 自部署的 `DeepSeek-Flash`（即 DeepSeek-V4.1-Flash-1214，能力元数据与 DeepSeek 官方 `deepseek-flash` 一致，1M 上下文 / 384K 最大输出）。
- `openai-siwc` 的可用模型随 ChatGPT 账号动态变化，静态目录留空，由 `/v1/models` 拉取结果填充；默认模型值仅作为配置兜底，设置界面可从账号模型列表中选取（当前返回约 13 个模型及各自上下文窗口/视觉/推理档位）。该预设不声明 `balance` / `quota`，按官方 UI 规范展示「Using ChatGPT plan」并链接到 ChatGPT Usage 页面。
- `openrouter` 为 OpenRouter 兼容接口预设：对话走 `openai-chat`，模型目录由 `GET {baseUrl}/models` 动态拉取（读取 `context_length`、`top_provider.max_completion_tokens`、`architecture.input_modalities`、`supported_parameters`），余额探测 `GET {origin}/api/v1/credits` 以 `total_credits - total_usage` 计算剩余额度；`/credits` 响应可选 `data.currency` 字段自定义展示币种（缺省 `USD`，不填时为 `余额 $x.xx`）。Base URL 可改为任意 OpenRouter 兼容网关地址。
- 模型来源卡片、对话输入框模型选择器与输入框当前模型左侧会展示剩余额度/余额摘要：MiniMax M Plan 走 `fetchProviderQuota`（`剩余 5h x% · 周 y%`），DeepSeek / Moonshot / OpenRouter 走 `fetchProviderBalance`（`余额 ¥x.xx`）；其余来源暂无可用查询接口时不展示。额度在打开会话、切换/保存来源与每轮对话结束后异步刷新，结果以 `sources_updated` 推送给所有界面。

## 目录与余额接口现状

| 上游接口 | DeepSeek | MiniMax |
| --- | --- | --- |
| 模型列表 | `GET https://api.deepseek.com/models`，返回 id、展示名、上下文窗口、输出上限、输入模态、推理 effort 档位等元数据 | `GET https://api.minimax.cn/v1/models`，仅返回 id / created / owned_by，能力元数据与本地目录合并 |
| 余额 / 额度 | `GET /user/balance`，扩展侧余额探测已接入并按预设触发自动刷新 | M Plan 订阅额度 `GET /backend/account/token_plan/remains_percent` 返回 5h / 周窗口百分比（非货币余额）；按量付费 Admin 余额需独立 Admin Key，未接入 |

后端接口已实现并从 `@runfold/llm` 导出：

- `fetchProviderModels(config, apiKey, options?)`：按预设 `modelsApi` 分发。DeepSeek 映射完整元数据（`context_window`、`max_output_tokens`、`input_modalities`、`effort.supported_levels` 等）；MiniMax 仅返回 id，与本地模型目录合并，未知模型能力保守降级；SIWC 以当前 OAuth access token 作为 Bearer 调用 `/v1/models`，解析 `models[].slug` / `display_name` 并过滤 `visibility=list`；OpenRouter 解析 `data[]` 的 `id` / `name` / `context_length` / `top_provider` / `architecture` / `supported_parameters`。调用时兼容 OpenAI 兼容基址与 Anthropic 端点基址，无 Key 或接口错误抛出 `ProviderApiError`。
- `fetchProviderQuota(config, apiKey, options?)`：按预设 `quota` 分发，当前支持 MiniMax M Plan 额度，输出 `QuotaSnapshot`（含 5h / weekly 窗口的 `usedPercent`、`totalPercent`、`remainingPercent`、`status`、`resetAt`）。
- `catalog/models.ts` 仍是静态兜底目录；SIWC 账号模型列表已接入设置界面（登录后异步拉取并作为模型输入建议）；DeepSeek / MiniMax 的模型列表也会在打开设置界面与保存配置时按当前 API Key 自动异步拉取（`GET /models`），与静态目录合并后全部展示在模型选择建议中，拉取失败仅记录日志并保留静态目录。

## 新增厂商流程

1. **确认协议形态**：能落入 `openai-chat`、`openai-responses` 或 `anthropic` 时，不写新代码。
2. **补充模型元数据**：在 `catalog/models.ts` 添加模型能力项。
3. **添加预设**：在 `catalog/providers.ts` 添加一条 `ProviderPreset`，填写端点、默认模型、能力、鉴权方式、兼容参数与可选余额探测。
4. **验证字段差异**：若官方接口存在结构差异，优先在协议适配器做宽容归一化；只有出现全新协议形态时才新增协议适配器。
5. **补测试**：工厂解析、预设数据与必要时的字段兼容用例。

## 配置与界面联动

- 配置存储（`config-store.ts`）读取/保存时通过预设解析默认 `baseUrl`、`model` 与能力值，未知 provider 回退到 `mock`。
- 扩展在 Webview `init` 消息中下发 `providers` 预设快照（仅展示所需字段），Webview 设置面板据此渲染下拉选项与模型建议；切换预设时自动带出默认端点、模型与能力，允许用户继续手动修改。
- 预设 `auth === "siwc"` 时，设置面板隐藏 API Key 输入，改为「Continue with ChatGPT」登录区：通过 `siwc_login` / `siwc_logout` 消息触发宿主 `SiwcAuthService`，宿主以 `init.siwc` 与 `siwc_status` 消息同步登录状态、邮箱、订阅额度权限与账号可用模型列表；登录期间设置面板展示等待授权提示。
- 模型来源是唯一事实来源：每条来源固定对应一个模型配置（Provider、Base URL、模型、API Key / SIWC 登录、模型参数及由模型元数据派生的 `supportsVision` / `contextWindow`）。对话输入框右下角的模型选择器只是来源列表的 1:1 投影，通过 `sources_updated` 同步、通过 `activate_source` 切换当前来源；要使用同厂商的另一个模型或不同参数组合，在设置中复制来源卡片并修改即可。
- 模型可调参数由 `buildModelParamFields(providerId, protocol, model)` 按协议能力动态生成并预填厂商默认值：`openai-chat` 为推理强度、温度（1.0）、Top P（DeepSeek/OpenAI 1.0，MiniMax 0.95、M2 系列 0.9）、最大输出 tokens（DeepSeek 默认 64K，MiniMax 默认 128K，其余 16K）；`openai-responses`（SIWC）为 `reasoning.effort`（取模型 `default_reasoning_level`）、`text.verbosity`（默认 `low`）与 `service_tier`（默认标准，不需要时不发送）；`anthropic` 为 `output_config.effort`（默认 high）与 `max_tokens`（默认 8192）。参数经 `normalizeModelParams` 落界校验后存入来源 `params`，由 `AgentConfig.params` 传入各协议适配器；`agent-core` 的新增参数定义与 `ModelParams` 类型保持零依赖。设置中的模型配置卡片、对话输入框来源选择器卡片与输入框当前模型区域会展示参数摘要。
- Webview 不直接依赖 `@runfold/llm`，避免把模型 SDK 打包进浏览器侧产物。

## 余额探测

余额查询不属于协议适配器职责：

- 预设通过 `balance` 字段声明探测实现（如 DeepSeek → `/user/balance`）。
- 扩展侧 `balance.ts` 按预设 id 分发探测逻辑；对通用 `openai` 预设保留按域名兜底，兼容用户手填的其他兼容厂商地址。
- 没有公开余额接口的厂商直接不配置 `balance`，界面自动隐藏余额。

## 边界与反模式

- 不为每个厂商创建派生类或独立适配器；厂商差异用预设与兼容参数表达。
- `@runfold/llm` 不依赖 `agent-core`；不在内核中写厂商分支，协议与厂商知识都留在 `packages/llm`。
- 不把结构性协议差异硬塞成参数字段；出现新 API 形态时新增协议适配器。
- 不提前引入插件注册表或声明式 DSL；当前"预设表 + 少量协议适配器"已足够覆盖主流厂商。
