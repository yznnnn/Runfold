/** 跨模块共享的窄接口：客户端同步只依赖此契约，不感知具体 SettingsStore 实现 */
export interface SettingsSnapshotSink {
  applyRemoteSnapshot(payload: Buffer | string): Promise<unknown>;
}
