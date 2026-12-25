import type { ChatMessage, ToolCall, ToolSpec } from "../../types.ts";
import type { ModelClient, ModelRequestOptions, ModelResponse } from "../types.ts";

function abortError(): Error {
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (timer) {
        clearTimeout(timer);
      }
      reject(abortError());
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 离线演示模型：不调用任何外部 API，按固定剧本依次触发
 * ask_user（等待用户选择）-> read_file -> write_file（需审批）-> edit_file（需审批）-> run_command（需审批）-> 总结。
 * 用于在未配置真实模型时验证完整 Agent 链路。
 */
export class MockModelClient implements ModelClient {
  private seq = 0;

  async complete(
    messages: ChatMessage[],
    _tools: ToolSpec[],
    options: ModelRequestOptions,
  ): Promise<ModelResponse> {
    const lastUserMessage = [...messages].reverse().find((m) => m.role === "user");
    const lastUser = lastUserMessage?.content ?? "";
    const imageCount = lastUserMessage?.images?.length ?? 0;
    const calls = messages.flatMap((m) =>
      m.role === "assistant" ? (m.toolCalls ?? []) : [],
    );
    const hasCalled = (name: string) => calls.some((call) => call.name === name);

    let text: string;
    let pendingCall: { name: string; args: Record<string, unknown> } | undefined;

    if (!hasCalled("ask_user")) {
      text = "开始前先确认一下演示文件的内容风格。";
      pendingCall = {
        name: "ask_user",
        args: {
          questions: [
            {
              header: "演示文件",
              question: "接下来创建的演示文件用哪种风格？",
              options: [
                { label: "简洁", description: "只包含一行问候语，方便快速验证" },
                { label: "详细", description: "包含多行说明文字" },
              ],
              multiSelect: false,
              allowCustom: true,
            },
          ],
        },
      };
    } else if (!hasCalled("read_file")) {
      text = "我先读取 package.json 的前 20 行，确认项目结构。";
      pendingCall = {
        name: "read_file",
        args: { path: "package.json", startLine: 1, endLine: 20 },
      };
    } else if (!hasCalled("write_file")) {
      text = "接下来我会创建一个演示文件 agent-poc-demo.txt，这一步需要你审批。";
      pendingCall = {
        name: "write_file",
        args: {
          path: "agent-poc-demo.txt",
          content:
            "Hello from Native Agent POC v1!\n" +
            "This file was created by the mock model to verify write_file and edit_file.\n",
        },
      };
    } else if (!hasCalled("edit_file")) {
      text = "然后我用 edit_file 把文件里的 v1 精确替换成 v2，这一步需要你审批。";
      pendingCall = {
        name: "edit_file",
        args: {
          path: "agent-poc-demo.txt",
          oldText: "v1",
          newText: "v2",
        },
      };
    } else if (!hasCalled("run_command")) {
      text = "最后执行一条命令验证命令执行与审批流程。";
      pendingCall = { name: "run_command", args: { command: "echo POC_OK" } };
    } else {
      text =
        "Mock 演示已完成。\n\n" +
        `你刚才说：${lastUser || "（无文本）"}\n\n` +
        (imageCount > 0
          ? `收到图片附件：${imageCount} 张（Mock 模型不做视觉理解，仅用于验证附件链路）。\n\n`
          : "") +
        "本次依次调用了 ask_user、read_file、write_file、edit_file、run_command。\n" +
        "当前使用 Mock 模型，未调用真实 LLM。请在设置中切换到 OpenAI 兼容模型，并填写 Base URL、模型名与 API Key。";
    }

    await this.streamText(text, options);

    if (!pendingCall) {
      return { text, toolCalls: [] };
    }

    const call: ToolCall = {
      id: `call_mock_${++this.seq}`,
      name: pendingCall.name,
      arguments: pendingCall.args,
    };
    return { text, toolCalls: [call] };
  }

  private async streamText(text: string, options: ModelRequestOptions): Promise<void> {
    const chunkSize = 6;
    for (let i = 0; i < text.length; i += chunkSize) {
      if (options.signal?.aborted) {
        throw abortError();
      }
      options.onTextDelta?.(text.slice(i, i + chunkSize));
      await sleep(25, options.signal);
    }
  }
}
