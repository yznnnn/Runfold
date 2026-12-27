import { useCallback, useRef } from "react";
import type { OfficeSelectionAnchor } from "@runfold/protocol";
import { errorMessage, getOfficeEngineAdapter } from "../office-engine";

interface Params {
  setStatus: (value: string) => void;
  reportError: (message: string) => void;
}

/** 上下文回跳定位：按格式适配层校验并定位原选区，支持文档未就绪时暂存请求 */
export function useOfficeReveal({ setStatus, reportError }: Params) {
  const pendingRevealRef = useRef<OfficeSelectionAnchor | null>(null);

  const applyOfficeReveal = useCallback(
    async (api: any, target: OfficeSelectionAnchor) => {
      try {
        const adapter = getOfficeEngineAdapter(target.format);
        await adapter.applyReveal(api, target, { setStatus });
      } catch (e) {
        reportError(`定位选区失败：${errorMessage(e)}`);
      }
    },
    [reportError, setStatus],
  );

  const queueReveal = useCallback((target: OfficeSelectionAnchor | null) => {
    pendingRevealRef.current = target;
  }, []);

  const clearPendingReveal = useCallback(() => {
    pendingRevealRef.current = null;
  }, []);

  const flushPendingReveal = useCallback(
    (api: any) => {
      const pending = pendingRevealRef.current;
      if (pending) {
        pendingRevealRef.current = null;
        void applyOfficeReveal(api, pending);
      }
    },
    [applyOfficeReveal],
  );

  return { applyOfficeReveal, queueReveal, clearPendingReveal, flushPendingReveal };
}
