/**
 * 跨边界共享契约：跨进程、跨网络、跨宿主边界的消息、视图模型与 API 数据契约。
 * 仅包含纯数据类型（按需引用 @runfold/core 内核类型），不依赖 vscode、DOM 或 Node 运行时类型。
 */
export * from "./ui.ts";
export * from "./browser.ts";
export * from "./computer.ts";
export * from "./office.ts";
export * from "./api.ts";
