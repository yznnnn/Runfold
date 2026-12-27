import type { OfficeFormat } from "@runfold/protocol";
import { docxEngineAdapter } from "./docx";
import { pptxEngineAdapter } from "./pptx";
import { xlsxEngineAdapter } from "./xlsx";
import type { OfficeEngineAdapter } from "./types";

const ADAPTERS: Record<OfficeFormat, OfficeEngineAdapter> = {
  docx: docxEngineAdapter,
  xlsx: xlsxEngineAdapter,
  pptx: pptxEngineAdapter,
};

export function getOfficeEngineAdapter(format: OfficeFormat): OfficeEngineAdapter {
  return ADAPTERS[format];
}

export { errorMessage, serializeEngineBytes } from "./shared";
export type {
  OfficeEngineAdapter,
  OpenedDoc,
  ProposalAction,
  ProposalDecisionOutcome,
  RevealStatus,
} from "./types";
