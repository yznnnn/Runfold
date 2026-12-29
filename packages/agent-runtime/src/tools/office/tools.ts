import type { ToolDefinition, ToolExecutionResult } from "@runfold/agent-core";
import type { OfficeProposalInput } from "@runfold/protocol";
import { asString, json } from "../shared/args.ts";
import {
  officeCloseSpec,
  officeCollabSpec,
  officeEditSpec,
  officeOpenSpec,
  officeProposalsSpec,
  officeProposeSpec,
  officeReadSpec,
} from "./specs.ts";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseInputs(raw: unknown, name: string, prefix: string): OfficeProposalInput[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`参数 ${name} 必须是非空数组`);
  }
  return raw.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`${name}[${index}] 必须是对象`);
    }
    const record = item as Record<string, unknown>;
    const input: OfficeProposalInput = {
      id:
        typeof record.id === "string" && record.id.trim()
          ? record.id.trim()
          : `${prefix}-${index + 1}`,
    };
    if (typeof record.find === "string") {
      input.find = record.find;
    }
    if (typeof record.replace === "string") {
      input.replace = record.replace;
    }
    if (typeof record.paragraphIndex === "number" && Number.isFinite(record.paragraphIndex)) {
      input.paragraphIndex = record.paragraphIndex;
    }
    if (typeof record.occurrence === "string" && record.occurrence) {
      if (record.occurrence === "first" || record.occurrence === "all") {
        input.occurrence = record.occurrence;
      } else if (/^\d+$/.test(record.occurrence)) {
        input.occurrence = Number(record.occurrence);
      }
    } else if (typeof record.occurrence === "number" && Number.isFinite(record.occurrence)) {
      input.occurrence = record.occurrence;
    }
    if (typeof record.cell === "string") {
      input.cell = record.cell;
    }
    if (typeof record.sheet === "string") {
      input.sheet = record.sheet;
    }
    if (typeof record.value === "string") {
      input.value = record.value;
    }
    if (typeof record.note === "string") {
      input.note = record.note;
    }
    return input;
  });
}

async function run(
  handler: () => Promise<unknown> | unknown,
): Promise<ToolExecutionResult> {
  try {
    const result = await handler();
    return { ok: true, content: json(result) };
  } catch (error) {
    return { ok: false, content: errorMessage(error) };
  }
}

export interface OfficeToolManager {
  open(filePath: string, options: { collab?: boolean }): unknown;
  read(filePath: string, options: { sheet?: string; range?: string; limit?: number }): unknown;
  edit(filePath: string, edits: OfficeProposalInput[]): unknown;
  propose(filePath: string, proposals: OfficeProposalInput[]): unknown;
  state(filePath: string): unknown;
  decide(filePath: string, action: "accept" | "reject" | "withdraw", ids?: string[]): unknown;
  collab(filePath: string, action: "start" | "stop" | "status"): unknown;
  close(filePath: string): unknown;
}

export function createOfficeTools(manager: OfficeToolManager): ToolDefinition[] {
  return [
    {
      spec: officeOpenSpec,
      execute: (args) =>
        run(async () => {
          const filePath = asString(args.path, "path");
          const collab = typeof args.collab === "boolean" ? args.collab : undefined;
          return manager.open(filePath, collab === undefined ? {} : { collab });
        }),
    },
    {
      spec: officeReadSpec,
      execute: (args) =>
        run(async () => {
          const filePath = asString(args.path, "path");
          return manager.read(filePath, {
            ...(typeof args.sheet === "string" ? { sheet: args.sheet } : {}),
            ...(typeof args.range === "string" ? { range: args.range } : {}),
            ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
          });
        }),
    },
    {
      spec: officeEditSpec,
      execute: (args) =>
        run(async () => {
          const filePath = asString(args.path, "path");
          const edits = parseInputs(args.edits, "edits", "edit");
          return manager.edit(filePath, edits);
        }),
    },
    {
      spec: officeProposeSpec,
      execute: (args) =>
        run(async () => {
          const filePath = asString(args.path, "path");
          const proposals = parseInputs(args.proposals, "proposals", "proposal");
          return manager.propose(filePath, proposals);
        }),
    },
    {
      spec: officeProposalsSpec,
      execute: (args) =>
        run(async () => {
          const filePath = asString(args.path, "path");
          const action = asString(args.action, "action");
          if (action === "list") {
            return manager.state(filePath);
          }
          if (action !== "accept" && action !== "reject" && action !== "withdraw") {
            throw new Error(`不支持的 action：${action}`);
          }
          const ids = Array.isArray(args.ids)
            ? args.ids.filter((item): item is string => typeof item === "string")
            : undefined;
          return manager.decide(filePath, action, ids);
        }),
    },
    {
      spec: officeCollabSpec,
      execute: (args) =>
        run(async () => {
          const filePath = asString(args.path, "path");
          const action = asString(args.action, "action");
          if (action !== "start" && action !== "stop" && action !== "status") {
            throw new Error(`不支持的 action：${action}`);
          }
          return manager.collab(filePath, action);
        }),
    },
    {
      spec: officeCloseSpec,
      execute: (args) =>
        run(async () => {
          const filePath = asString(args.path, "path");
          return manager.close(filePath);
        }),
    },
  ];
}
