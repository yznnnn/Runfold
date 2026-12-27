import { useCallback, useRef, useState } from "react";
import type { OfficePanelCommand } from "@runfold/protocol";
import { bytesToBase64 } from "../officeApi";
import { errorMessage } from "../office-engine";

interface Params {
  postOfficeCommand: (command: OfficePanelCommand) => void;
  reportError: (message: string) => void;
}

/** 实时协同副本与本地/远端 Yjs 更新桥接 */
export function useOfficeCollab({ postOfficeCommand, reportError }: Params) {
  const [collabConnected, setCollabConnected] = useState(false);
  const replicaRef = useRef<any>(null);
  const collabCleanupRef = useRef<(() => void) | null>(null);

  const cleanupCollab = useCallback(() => {
    collabCleanupRef.current?.();
    collabCleanupRef.current = null;
  }, []);

  const resetCollab = useCallback(() => {
    cleanupCollab();
    replicaRef.current = null;
    setCollabConnected(false);
  }, [cleanupCollab]);

  const handleReplica = useCallback(
    (replica: any) => {
      cleanupCollab();
      replicaRef.current = replica;
      if (!replica) {
        setCollabConnected(false);
        return;
      }
      try {
        const unsubscribe = replica.onUpdate?.((update: Uint8Array, origin: string) => {
          if (origin === "local") {
            postOfficeCommand({ type: "office_collab", frame: bytesToBase64(update) });
          }
        });
        collabCleanupRef.current = typeof unsubscribe === "function" ? unsubscribe : null;
        setCollabConnected(true);
      } catch (e) {
        setCollabConnected(false);
        reportError(`协同初始化失败：${errorMessage(e)}`);
      }
    },
    [cleanupCollab, postOfficeCommand, reportError],
  );

  const applyRemoteFrame = useCallback(
    async (frame: Uint8Array) => {
      const replica = replicaRef.current;
      if (!replica) {
        return;
      }
      try {
        const target = replica.async ?? replica;
        await target.applyUpdate(frame);
      } catch (e) {
        reportError(`应用远端协同更新失败：${errorMessage(e)}`);
      }
    },
    [reportError],
  );

  return {
    collabConnected,
    setCollabConnected,
    replicaRef,
    handleReplica,
    applyRemoteFrame,
    resetCollab,
    cleanupCollab,
  };
}
