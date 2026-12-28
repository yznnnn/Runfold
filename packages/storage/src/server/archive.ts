import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isSafeFileId, isSafeMachineKey } from "../core/storage.ts";
import { parseLogFile, summarizeLog } from "../session/store/log-format.ts";

export interface ArchiveMachineInfo {
  machineKey: string;
  name: string;
  platform: string;
  lastSeenAt: number;
}

export interface ArchiveSessionSummary {
  machineKey: string;
  workspaceKey: string;
  workspaceRoot: string;
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  model: string;
  stepCount: number;
}

export interface ArchiveScanResult {
  machines: ArchiveMachineInfo[];
  sessions: ArchiveSessionSummary[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export async function readMachineMeta(
  dataDir: string,
  machineKey: string,
): Promise<ArchiveMachineInfo | null> {
  if (!isSafeMachineKey(machineKey)) {
    return null;
  }
  try {
    const text = await fs.readFile(
      path.join(dataDir, "sessions", machineKey, "machine.json"),
      "utf8",
    );
    const raw: unknown = JSON.parse(text);
    if (!isRecord(raw)) {
      return null;
    }
    return {
      machineKey,
      name: asString(raw.name, machineKey) || machineKey,
      platform: asString(raw.platform),
      lastSeenAt: asNumber(raw.lastSeenAt),
    };
  } catch {
    return null;
  }
}

interface WorkspaceIndexData {
  workspaceRoot: string;
  sessions: ArchiveSessionSummary[];
}

function normalizeIndexEntry(
  raw: unknown,
  machineKey: string,
  workspaceKey: string,
  fallbackWorkspaceRoot: string,
): ArchiveSessionSummary | null {
  if (!isRecord(raw)) {
    return null;
  }
  const id = asString(raw.id);
  if (!isSafeFileId(id)) {
    return null;
  }
  return {
    machineKey,
    workspaceKey,
    workspaceRoot: asString(raw.workspaceRoot, fallbackWorkspaceRoot),
    id,
    title: asString(raw.title, id),
    createdAt: asNumber(raw.createdAt),
    updatedAt: asNumber(raw.updatedAt),
    model: asString(raw.model),
    stepCount: asNumber(raw.stepCount),
  };
}

async function loadWorkspaceIndex(
  dataDir: string,
  machineKey: string,
  workspaceKey: string,
  log: (line: string) => void,
): Promise<WorkspaceIndexData | null> {
  const dir = path.join(dataDir, "sessions", machineKey, workspaceKey);
  try {
    const text = await fs.readFile(path.join(dir, "index.json"), "utf8");
    const raw: unknown = JSON.parse(text);
    if (isRecord(raw) && Array.isArray(raw.sessions)) {
      const workspaceRoot = asString(raw.workspaceRoot);
      const sessions = raw.sessions
        .map((item) => normalizeIndexEntry(item, machineKey, workspaceKey, workspaceRoot))
        .filter((item): item is ArchiveSessionSummary => item !== null);
      return { workspaceRoot, sessions };
    }
  } catch {
    // index.json 缺失或损坏时回退扫描日志重建摘要（不写回）
  }
  const rebuilt = await rebuildWorkspaceSummaries(dir, machineKey, workspaceKey, log);
  return rebuilt.sessions.length > 0 ? rebuilt : null;
}

/** 仅扫描 .jsonl 重建会话摘要并合并为一条机器/工作区记录，不写回磁盘 */
async function rebuildWorkspaceSummaries(
  dir: string,
  machineKey: string,
  workspaceKey: string,
  log: (line: string) => void,
): Promise<WorkspaceIndexData> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const sessions: ArchiveSessionSummary[] = [];
  let workspaceRoot = "";
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) {
      continue;
    }
    const id = entry.name.slice(0, -".jsonl".length);
    if (!isSafeFileId(id)) {
      continue;
    }
    try {
      const text = await fs.readFile(path.join(dir, entry.name), "utf8");
      const parsed = parseLogFile(text, log, entry.name);
      if (!parsed) {
        continue;
      }
      workspaceRoot = workspaceRoot || parsed.header.workspaceRoot || "";
      const summary = summarizeLog(id, parsed);
      sessions.push({
        machineKey,
        workspaceKey,
        workspaceRoot,
        id: summary.id,
        title: summary.title ?? id,
        createdAt: summary.createdAt,
        updatedAt: summary.updatedAt,
        model: summary.model ?? "",
        stepCount: summary.stepCount ?? 0,
      });
    } catch (error) {
      log(
        `[archive] 扫描 ${entry.name} 失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return { workspaceRoot, sessions };
}

/** 扫描 sessions/<machineKey>/<workspaceKey>/ 汇总归档列表 */
export async function scanArchive(
  dataDir: string,
  log: (line: string) => void,
): Promise<ArchiveScanResult> {
  const sessionsRoot = path.join(dataDir, "sessions");
  const machines: ArchiveMachineInfo[] = [];
  const sessions: ArchiveSessionSummary[] = [];
  const machineDirs = await fs.readdir(sessionsRoot, { withFileTypes: true }).catch(() => []);
  for (const machineDir of machineDirs) {
    if (!machineDir.isDirectory() || !isSafeMachineKey(machineDir.name)) {
      continue;
    }
    const machineKey = machineDir.name;
    const meta = await readMachineMeta(dataDir, machineKey);
    machines.push(
      meta ?? { machineKey, name: machineKey, platform: "", lastSeenAt: 0 },
    );
    const workspaceDirs = await fs
      .readdir(path.join(sessionsRoot, machineKey), { withFileTypes: true })
      .catch(() => []);
    for (const workspaceDir of workspaceDirs) {
      if (!workspaceDir.isDirectory() || !isSafeFileId(workspaceDir.name)) {
        continue;
      }
      const workspaceKey = workspaceDir.name;
      const indexed = await loadWorkspaceIndex(dataDir, machineKey, workspaceKey, log);
      if (!indexed) {
        continue;
      }
      for (const session of indexed.sessions) {
        sessions.push({
          ...session,
          workspaceRoot: session.workspaceRoot || indexed.workspaceRoot,
        });
      }
    }
  }
  sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  machines.sort((a, b) => a.machineKey.localeCompare(b.machineKey));
  return { machines, sessions };
}
