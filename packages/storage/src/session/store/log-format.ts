/**
 * 会话 JSONL 文件格式门面：
 * 日志解析、记录归一化与兼容委托 log-parser，回放事件与附件引用还原委托 replay。
 */
export {
  ASSET_NAME_PATTERN,
  SESSION_SCHEMA_VERSION,
  deriveTitle,
  isRecord,
  normalizeGeneratedTitle,
  normalizePositiveInt,
  normalizeSummary,
  parseLogFile,
  summarizeLog,
  toToolCallLogRecord,
  type ParsedLog,
} from "./log-parser.ts";
export { toReplayEvents } from "./replay.ts";
