import * as zlib from "node:zlib";

/**
 * XLSX 图表缓存补齐：
 * openpyxl / pandas 等程序生成的 xlsx 中，chart XML 的 numRef / strRef 只有公式引用而没有缓存值，
 * BetterOffice 渲染器不会回算图表引用，导致图表只显示标题。这里在打开前用 headless 引擎读取
 * 引用单元格的原始值，把 numCache / strCache 写回图表 XML，仅影响面板展示字节，不改磁盘文件。
 */

export interface XlsxCellValue {
  kind: string;
  value: unknown;
}

export interface ChartCacheBackfillResult {
  data: Uint8Array;
  changed: boolean;
  filled: number;
}

interface ZipEntry {
  name: string;
  data: Buffer;
}

function readZipEntries(buf: Buffer): ZipEntry[] {
  let eocd = -1;
  const min = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    throw new Error("不是有效的 ZIP 文件");
  }
  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const entries: ZipEntry[] = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error("ZIP 中央目录损坏");
    }
    const method = buf.readUInt16LE(offset + 10);
    const compSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString("utf8");
    if (buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error("ZIP 本地文件头损坏");
    }
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 0 ? Buffer.from(raw) : zlib.inflateRawSync(raw);
    entries.push({ name, data });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

let crcTable: Uint32Array | null = null;

function crc32(buf: Buffer): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function writeZipEntries(entries: ZipEntry[]): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const compressed = zlib.deflateRawSync(entry.data);
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, name, compressed);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(entry.data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += 30 + name.length + compressed.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, centralBuf, eocd]);
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function columnName(col: number): string {
  let name = "";
  let n = col;
  while (n > 0) {
    const rem = (n - 1) % 26;
    name = String.fromCharCode(65 + rem) + name;
    n = Math.floor((n - 1) / 26);
  }
  return name;
}

function parseCellRef(text: string): { row: number; col: number } | null {
  const match = /^\$?([A-Za-z]+)\$?(\d+)$/.exec(text.trim());
  if (!match) {
    return null;
  }
  let col = 0;
  for (const ch of match[1].toUpperCase()) {
    col = col * 26 + (ch.charCodeAt(0) - 64);
  }
  return { row: Number(match[2]), col };
}

function normalizeRange(range: string): string | null {
  const parts = range.split(":");
  if (parts.length > 2) {
    return null;
  }
  const a = parseCellRef(parts[0]);
  if (!a) {
    return null;
  }
  const b = parts.length === 2 ? parseCellRef(parts[1]) : a;
  if (!b) {
    return null;
  }
  const r1 = Math.min(a.row, b.row);
  const r2 = Math.max(a.row, b.row);
  const c1 = Math.min(a.col, b.col);
  const c2 = Math.max(a.col, b.col);
  return `${columnName(c1)}${r1}:${columnName(c2)}${r2}`;
}

function parseChartRef(ref: string): { sheet: string; range: string } | null {
  const trimmed = ref.trim();
  const bang = trimmed.lastIndexOf("!");
  if (bang <= 0) {
    return null;
  }
  let sheet = trimmed.slice(0, bang).trim();
  const rangePart = trimmed.slice(bang + 1).trim();
  if (sheet.startsWith("'") && sheet.endsWith("'")) {
    sheet = sheet.slice(1, -1).replace(/''/g, "'");
  }
  if (!sheet) {
    return null;
  }
  const range = normalizeRange(rangePart);
  if (!range) {
    return null;
  }
  return { sheet, range };
}

function buildCacheXml(
  prefix: string,
  tag: "strRef" | "numRef",
  values: Array<XlsxCellValue | null>,
): string | null {
  const p = prefix ? `${prefix}:` : "";
  const count = values.length;
  if (count === 0) {
    return null;
  }
  let points = "";
  let written = 0;
  for (let i = 0; i < count; i++) {
    const cell = values[i];
    if (!cell) {
      continue;
    }
    let text: string | null = null;
    if (cell.kind === "number") {
      const num = typeof cell.value === "number" ? cell.value : Number(cell.value);
      if (Number.isFinite(num)) {
        text = String(num);
      }
    } else if (cell.kind === "boolean") {
      text = cell.value ? (tag === "strRef" ? "TRUE" : "1") : tag === "strRef" ? "FALSE" : "0";
    } else if (cell.kind === "text" || cell.kind === "string" || cell.kind === "error") {
      text = typeof cell.value === "string" ? cell.value : String(cell.value ?? "");
    } else if (cell.value !== undefined && cell.value !== null) {
      text = String(cell.value);
    }
    if (text === null) {
      continue;
    }
    points += `<${p}pt idx="${i}"><${p}v>${escapeXml(text)}</${p}v></${p}pt>`;
    written++;
  }
  if (written === 0) {
    return null;
  }
  if (tag === "strRef") {
    return `<${p}strCache><${p}ptCount val="${count}"/>${points}</${p}strCache>`;
  }
  return `<${p}numCache><${p}formatCode>General</${p}formatCode><${p}ptCount val="${count}"/>${points}</${p}numCache>`;
}

function injectChartCaches(
  xml: string,
  readRange: (sheet: string, range: string) => Array<XlsxCellValue | null>,
): { xml: string; filled: number } {
  let filled = 0;
  const refPattern = /<(?:([A-Za-z0-9_]+):)?(strRef|numRef)>([\s\S]*?)<\/(?:([A-Za-z0-9_]+):)?\2>/g;
  const next = xml.replace(
    refPattern,
    (full: string, openPrefix: string | undefined, tag: string, content: string, closePrefix: string | undefined) => {
      if (/(?:strCache|numCache)>/.test(content)) {
        return full;
      }
      const fMatch = /<(?:\w+:)?f>([\s\S]*?)<\/(?:\w+:)?f>/.exec(content);
      if (!fMatch) {
        return full;
      }
      const ref = parseChartRef(fMatch[1]);
      if (!ref) {
        return full;
      }
      let values: Array<XlsxCellValue | null>;
      try {
        values = readRange(ref.sheet, ref.range);
      } catch {
        return full;
      }
      if (!values || values.length === 0) {
        return full;
      }
      let hasText = false;
      let hasNumber = false;
      for (const value of values) {
        if (!value) {
          continue;
        }
        if (value.kind === "number" || value.kind === "boolean") {
          hasNumber = true;
        } else {
          hasText = true;
        }
      }
      const prefix = openPrefix || closePrefix || "";
      const p = prefix ? `${prefix}:` : "";
      // 文本分类轴：openpyxl 会把文本分类写成 numRef，这里改写为 strRef 并写入 strCache
      if (tag === "numRef" && hasText && !hasNumber) {
        const cache = buildCacheXml(prefix, "strRef", values);
        if (!cache) {
          return full;
        }
        filled++;
        const body = content.replace(fMatch[0], fMatch[0] + cache);
        return `<${p}strRef>${body}</${p}strRef>`;
      }
      const cache = buildCacheXml(prefix, tag as "strRef" | "numRef", values);
      if (!cache) {
        return full;
      }
      filled++;
      const body = content.replace(fMatch[0], fMatch[0] + cache);
      return `<${p}${tag}>${body}</${p}${tag}>`;
    },
  );
  return { xml: next, filled };
}

export function backfillXlsxChartCaches(
  data: Uint8Array,
  readRange: (sheet: string, range: string) => Array<XlsxCellValue | null>,
): ChartCacheBackfillResult {
  let entries: ZipEntry[];
  try {
    entries = readZipEntries(Buffer.from(data));
  } catch {
    return { data, changed: false, filled: 0 };
  }
  let filled = 0;
  const nextEntries = entries.map((entry) => {
    if (!/^xl\/charts\/chart[^/]*\.xml$/i.test(entry.name)) {
      return entry;
    }
    const result = injectChartCaches(entry.data.toString("utf8"), readRange);
    if (result.filled === 0) {
      return entry;
    }
    filled += result.filled;
    return { name: entry.name, data: Buffer.from(result.xml, "utf8") };
  });
  if (filled === 0) {
    return { data, changed: false, filled: 0 };
  }
  try {
    return { data: new Uint8Array(writeZipEntries(nextEntries)), changed: true, filled };
  } catch {
    return { data, changed: false, filled: 0 };
  }
}
