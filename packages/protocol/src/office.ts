/** Office 文档面板（extension 宿主 ↔ webview 编辑器）双向协议 */

export type OfficeFormat = "docx" | "xlsx" | "pptx";

/** 文档提案的简要状态（用于面板状态展示） */
export interface OfficeProposalSummary {
  id: string;
  state: "proposed" | "accepted" | "rejected";
  preview?: string;
}

/** 协同编辑（L3）初始化参数 */
export interface OfficeCollabConfig {
  /** 编辑器（webview peer）使用的 Yrs clientId */
  clientId: number;
  /** 文档初始共享状态（base64 编码的 Yrs v1 update） */
  initialUpdate: string;
  /** 文档房间标识，仅用于日志与调试 */
  roomId: string;
}

/** 宿主 → Webview 消息 */
export type OfficePanelEvent =
  | {
      type: "office_open";
      /** 文件绝对路径 */
      path: string;
      fileName: string;
      format: OfficeFormat;
      /** 文件字节（base64） */
      data: string;
      /** 打开/重载序号，用于 webview 侧区分新文档 */
      revision: number;
      /** 提供时启用 L3 协同编辑 */
      collab?: OfficeCollabConfig;
    }
  | {
      type: "office_rpc";
      id: string;
      /** 方法名：propose / proposal_decision / read_state / apply_edit */
      method: string;
      params?: unknown;
    }
  | {
      /** L3：宿主 headless peer 发往 webview 编辑器的协同帧（base64） */
      type: "office_collab";
      frame: string;
    }
  | {
      type: "office_collab_status";
      connected: boolean;
      error?: string;
    };

/** Webview → 宿主消息 */
export type OfficePanelCommand =
  | { type: "office_ready" }
  | {
      type: "office_rpc_result";
      id: string;
      ok: boolean;
      result?: unknown;
      error?: string;
    }
  | {
      /** L3：webview 编辑器发往宿主 headless peer 的协同帧（base64） */
      type: "office_collab";
      frame: string;
    }
  | {
      /** 编辑器内容发生未保存修改，宿主据此向 VS Code 上报自定义文档脏状态 */
      type: "office_dirty";
      dirty: boolean;
    }
  | {
      /** 编辑器保存（用户保存或提案接受后持久化） */
      type: "office_save";
      data: string;
      reason?: string;
    }
  | {
      type: "office_state";
      /** 编辑器是否已完成当前文档的就绪加载 */
      ready?: boolean;
      version?: string;
      dirty?: boolean;
      error?: string;
      proposals?: OfficeProposalSummary[];
    };

/** L2：Agent 提交给编辑器的一份提案（DOCX 按段落搜索替换 / XLSX 按单元格 / PPTX 按文本） */
export interface OfficeProposalInput {
  id: string;
  /** DOCX：要查找的原文（空字符串表示在段落末尾/开头插入） */
  find?: string;
  /** DOCX/PPTX：替换文本 */
  replace?: string;
  /** DOCX：限定段落序号（0 开始，可选） */
  paragraphIndex?: number;
  /** DOCX：匹配第几次出现，缺省 first；all 表示全部 */
  occurrence?: "first" | "all" | number;
  /** XLSX：单元格地址，如 B2 */
  cell?: string;
  /** XLSX：工作表名称，缺省第一个工作表 */
  sheet?: string;
  /** XLSX/PPTX：写入的原始输入值 */
  value?: string;
  /** 提案说明 */
  note?: string;
}

/** Webview 侧提案 RPC 结果 */
export interface OfficeProposalRpcResult {
  ok: boolean;
  proposals: OfficeProposalSummary[];
  error?: string;
}
