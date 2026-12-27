import { useCallback, useRef, useState } from "react";
import type { MutableRefObject } from "react";
import type { OfficeFormat, OfficePanelCommand } from "@runfold/protocol";
import { bytesToBase64 } from "../officeApi";
import { getOfficeEngineAdapter, serializeEngineBytes } from "../office-engine";
import type { OpenedDoc } from "../office-engine";

interface Params {
  docRef: MutableRefObject<OpenedDoc | null>;
  apiRef: MutableRefObject<any>;
  postOfficeCommand: (command: OfficePanelCommand) => void;
  setStatus: (value: string) => void;
}

/**
 * 文档就绪、脏状态与保存持久化逻辑：
 * 统一处理编辑器 onSave、宿主/按钮触发序列化、初始版本号与脏状态上报。
 */
export function useOfficePersistence({ docRef, apiRef, postOfficeCommand, setStatus }: Params) {
  const [readyApi, setReadyApi] = useState<any>(null);
  const readyRef = useRef(false);
  const dirtyRef = useRef(false);
  const cleanVersionRef = useRef<string | null>(null);
  /** 宿主/按钮请求序列化期间屏蔽编辑器的 onSave 回调，避免保存消息递归 */
  const suppressEditorSaveCountRef = useRef(0);

  const markDirty = useCallback(() => {
    if (!docRef.current || !readyRef.current || dirtyRef.current) {
      return;
    }
    dirtyRef.current = true;
    postOfficeCommand({ type: "office_dirty", dirty: true });
  }, [docRef, postOfficeCommand]);

  const handleDocumentChange = useCallback(
    (change?: { version?: string }) => {
      if (!readyRef.current) {
        return;
      }
      const version = change?.version;
      if (version && cleanVersionRef.current && version === cleanVersionRef.current) {
        return;
      }
      markDirty();
    },
    [markDirty],
  );

  const markClean = useCallback((version?: string) => {
    dirtyRef.current = false;
    cleanVersionRef.current = version ?? null;
  }, []);

  const handleEditorSave = useCallback(
    (bytes: Uint8Array, reason = "editor") => {
      dirtyRef.current = false;
      cleanVersionRef.current = null;
      postOfficeCommand({ type: "office_save", data: bytesToBase64(bytes), reason });
      setStatus("已保存到文件");
    },
    [postOfficeCommand, setStatus],
  );

  const serializeEditorBytes = useCallback(async (api: any): Promise<Uint8Array | null> => {
    suppressEditorSaveCountRef.current += 1;
    try {
      return await serializeEngineBytes(api);
    } finally {
      setTimeout(() => {
        suppressEditorSaveCountRef.current = Math.max(0, suppressEditorSaveCountRef.current - 1);
      }, 0);
    }
  }, []);

  /** 调用编辑器 ref.save() 并把返回的字节写回文件 */
  const saveEditorBytes = useCallback(
    async (api: any, reason: string) => {
      const bytes = await serializeEditorBytes(api);
      if (bytes) {
        handleEditorSave(bytes, reason);
        return true;
      }
      return false;
    },
    [handleEditorSave, serializeEditorBytes],
  );

  const handleDocxSave = useCallback(
    (buffer: ArrayBuffer) => {
      if (suppressEditorSaveCountRef.current > 0) {
        return;
      }
      handleEditorSave(new Uint8Array(buffer), "editor");
    },
    [handleEditorSave],
  );

  const handleBytesSave = useCallback(
    (bytes: Uint8Array) => {
      if (suppressEditorSaveCountRef.current > 0) {
        return;
      }
      handleEditorSave(bytes, "editor");
    },
    [handleEditorSave],
  );

  const beginOpen = useCallback(() => {
    apiRef.current = null;
    setReadyApi(null);
    readyRef.current = false;
    dirtyRef.current = false;
    cleanVersionRef.current = null;
    suppressEditorSaveCountRef.current = 0;
  }, [apiRef]);

  /** 编辑器就绪后读取初始版本并上报；revision 不匹配时返回 null（旧编辑器回调被忽略） */
  const prepareReady = useCallback(
    async (
      format: OfficeFormat,
      revision: number,
      api: any,
    ): Promise<{ version?: string } | null> => {
      if (docRef.current?.revision !== revision) {
        return null;
      }
      apiRef.current = api;
      setReadyApi(api);
      const version = await getOfficeEngineAdapter(format).readVersion(api);
      if (docRef.current?.revision !== revision) {
        return null;
      }
      cleanVersionRef.current = version ?? null;
      dirtyRef.current = false;
      readyRef.current = true;
      return version ? { version } : {};
    },
    [apiRef, docRef],
  );

  return {
    readyApi,
    readyRef,
    markDirty,
    handleDocumentChange,
    handleEditorSave,
    serializeEditorBytes,
    saveEditorBytes,
    handleDocxSave,
    handleBytesSave,
    beginOpen,
    prepareReady,
    markClean,
  };
}
