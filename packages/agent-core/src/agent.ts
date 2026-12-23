import type {
  AgentEvent,
  AgentHost,
  ChatMessage,
  ImageAttachment,
  ModelClient,
  ToolCall,
  ToolDefinition,
} from "./types";

export const DEFAULT_SYSTEM_PROMPT = `你是嵌入 code-server 的原生编程 Agent。你在用户的工作区中工作，通过以下 4 个工具完成任务：

- read_file：读取文本文件，可用 startLine / endLine 分段读取。修改文件前先读取。
- write_file：创建或覆盖文件（提供完整内容），需要用户审批。适合新建文件或整体重写。
- edit_file：用 oldText / newText 做精确替换，oldText 必须在文件中唯一匹配，需要用户审批。修改已有文件时优先使用。
- run_command：在工作区根目录执行 shell 命令，需要用户审批。

工作原则：
1. 先理解任务；需要上下文时使用 read_file，不要臆测文件内容。
2. 修改已有文件优先用 edit_file；oldText 匹配失败时先重新读取文件再调整。
3. 如果用户拒绝了某个操作，不要重复尝试同一操作，应说明情况并询问用户。
4. 每次工具调用后根据结果继续推进，直到任务完成或确认无法继续。
5. 回答保持简洁，使用与用户相同的语言。`;

export interface AgentSessionOptions {
  tools: ToolDefinition[];
  systemPrompt?: string;
  maxSteps?: number;
}

export interface SendParams {
  host: AgentHost;
  model: ModelClient;
  signal?: AbortSignal;
  onEvent: (event: AgentEvent) => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function describeCall(call: ToolCall): { summary: string; preview?: string } {
  const args = call.arguments;
  switch (call.name) {
    case "write_file": {
      const path = typeof args.path === "string" ? args.path : "(未知路径)";
      const content = typeof args.content === "string" ? args.content : "";
      return {
        summary: `写入文件：${path}（${content.length} 字符）`,
        preview: content.length > 1200 ? `${content.slice(0, 1200)}\n…(内容已截断)` : content,
      };
    }
    case "run_command": {
      const command = typeof args.command === "string" ? args.command : JSON.stringify(args);
      return { summary: `执行命令：${command}` };
    }
    default:
      return { summary: `调用工具 ${call.name}` };
  }
}

export class AgentSession {
  readonly messages: ChatMessage[];
  private readonly toolMap: Map<string, ToolDefinition>;
  private readonly maxSteps: number;

  constructor(private readonly options: AgentSessionOptions) {
    this.messages = [
      { role: "system", content: options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT },
    ];
    this.toolMap = new Map(options.tools.map((tool) => [tool.spec.name, tool]));
    this.maxSteps = options.maxSteps ?? 12;
  }

  reset(): void {
    this.messages.length = 1;
  }

  async send(
    userInput: string,
    params: SendParams,
    images?: ImageAttachment[],
  ): Promise<void> {
    const { host, model, signal, onEvent } = params;
    this.messages.push({
      role: "user",
      content: userInput,
      ...(images && images.length > 0 ? { images } : {}),
    });
    const specs = this.options.tools.map((tool) => tool.spec);

    try {
      for (let step = 0; step < this.maxSteps; step++) {
        if (signal?.aborted) {
          onEvent({ type: "aborted" });
          return;
        }

        onEvent({ type: "assistant_start", step });

        let streamedText = "";
        const response = await model.complete([...this.messages], specs, {
          signal,
          onTextDelta: (delta) => {
            streamedText += delta;
            onEvent({ type: "text_delta", delta });
          },
        });

        if (signal?.aborted) {
          onEvent({ type: "aborted" });
          return;
        }

        const assistantMessage: ChatMessage = {
          role: "assistant",
          content: response.text || streamedText,
          ...(response.toolCalls.length > 0 ? { toolCalls: response.toolCalls } : {}),
        };
        this.messages.push(assistantMessage);

        if (response.toolCalls.length === 0) {
          onEvent({ type: "done", finishReason: "completed" });
          return;
        }

        for (const call of response.toolCalls) {
          if (signal?.aborted) {
            onEvent({ type: "aborted" });
            return;
          }

          const tool = this.toolMap.get(call.name);
          let result: { ok: boolean; content: string };

          if (!tool) {
            result = {
              ok: false,
              content: JSON.stringify({ error: `未知工具：${call.name}` }),
            };
          } else {
            if (tool.spec.requiresApproval) {
              const { summary, preview } = describeCall(call);
              const approved = await host.approve({
                id: call.id,
                toolName: call.name,
                arguments: call.arguments,
                summary,
                preview,
              });
              if (signal?.aborted) {
                onEvent({ type: "aborted" });
                return;
              }
              if (!approved) {
                result = {
                  ok: false,
                  content: JSON.stringify({ error: "用户拒绝了此操作。" }),
                };
                onEvent({
                  type: "tool_result",
                  callId: call.id,
                  name: call.name,
                  ok: false,
                  content: result.content,
                });
                this.messages.push({
                  role: "tool",
                  toolCallId: call.id,
                  toolName: call.name,
                  content: result.content,
                });
                continue;
              }
            }

            onEvent({ type: "tool_start", call });
            try {
              result = await tool.execute(call.arguments, { host, signal });
            } catch (error) {
              result = {
                ok: false,
                content: JSON.stringify({ error: errorMessage(error) }),
              };
            }
          }

          onEvent({
            type: "tool_result",
            callId: call.id,
            name: call.name,
            ok: result.ok,
            content: result.content,
          });
          this.messages.push({
            role: "tool",
            toolCallId: call.id,
            toolName: call.name,
            content: result.content,
          });
        }
      }

      onEvent({ type: "done", finishReason: "max_steps" });
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) {
        onEvent({ type: "aborted" });
        return;
      }
      onEvent({ type: "error", message: errorMessage(error) });
    }
  }
}
