/**
 * 跨端共享契约：扩展宿主（extension）与界面（webview）之间的消息与视图模型类型。
 * 仅依赖 agent-core 的内核类型，不依赖 vscode 或 DOM。
 */
export * from "./ui.ts";
export * from "./browser.ts";
export * from "./office.ts";
