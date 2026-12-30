import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import {
  ensureDriverInstalled,
  getDriverInstallDir,
} from "../src/computer/release-store.ts";
import {
  CUA_DRIVER_ARCHIVE_ROOT,
  CUA_DRIVER_VERSION,
  CUA_DRIVER_ZIP_SHA256,
  CUA_DRIVER_REQUIRED_FILES,
} from "../src/computer/release.ts";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** 构造最小标准 ZIP（混合 stored 0 与 deflate 8，验证纯 Node 解压器） */
function buildZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, "utf8");
    const raw = Buffer.from(content);
    const useDeflate = name.endsWith(".exe");
    const compressed = useDeflate ? deflateRawSync(raw) : raw;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + compressed.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

function fixtureZip() {
  const root = `${CUA_DRIVER_ARCHIVE_ROOT}/`;
  const zip = buildZip({
    [`${root}cua-driver.exe`]: "MZ-fake-driver-binary-" + "A".repeat(512),
    [`${root}cua-driver-uia.exe`]: "MZ-fake-uia-binary-" + "B".repeat(512),
    [`${root}LICENSE`]: "MIT License fixture text",
    [`${root}THIRD_PARTY_NOTICES.md`]: "# Third party notices fixture",
  });
  const sha256 = crypto.createHash("sha256").update(zip).digest("hex");
  return { zip, sha256 };
}

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runfold-cua-store-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test("内嵌 zip 存在且哈希正确时不发任何网络请求，平铺解压 4 个文件并写完成标记", async (t) => {
  const gs = await tempDir(t);
  const bundledDir = await tempDir(t);
  const { zip, sha256 } = fixtureZip();
  await fs.writeFile(path.join(bundledDir, "cua-driver.zip"), zip);

  let networkCalls = 0;
  let verifyCalls = 0;
  const phases = [];
  const fetchImpl = async () => {
    networkCalls += 1;
    throw new Error("不应发起网络请求");
  };
  const verifySignature = async (exePath) => {
    verifyCalls += 1;
    assert.ok(path.basename(exePath).startsWith("cua-driver"));
    assert.ok(exePath.includes(".tmp-"), "校验必须在临时目录的 exe 上执行");
    return true;
  };

  const exePath = await ensureDriverInstalled({
    globalStorageDir: gs,
    bundledZipDir: bundledDir,
    expectedSha256: sha256,
    fetchImpl,
    verifySignature,
    onProgress: (p) => phases.push(p.phase),
  });
  const installDir = getDriverInstallDir(gs);
  assert.equal(exePath, path.join(installDir, "cua-driver.exe"));
  assert.equal(networkCalls, 0);
  assert.equal(verifyCalls, 2, "两个 exe 都需签名校验");

  for (const name of CUA_DRIVER_REQUIRED_FILES) {
    const stat = await fs.stat(path.join(installDir, name));
    assert.ok(stat.size > 0, `${name} 应平铺存在于安装根目录`);
  }
  assert.equal(await fs.stat(path.join(installDir, CUA_DRIVER_ARCHIVE_ROOT)).then(() => true, () => false), false);
  const marker = JSON.parse(await fs.readFile(path.join(installDir, ".complete.json"), "utf8"));
  assert.equal(marker.zipSha256, sha256);
  assert.equal(marker.version, CUA_DRIVER_VERSION);
  assert.ok(phases.includes("bundled") && phases.includes("verify") && phases.includes("ready"));

  // 再次调用命中 .complete.json 缓存，不重复校验签名或联网
  const again = await ensureDriverInstalled({
    globalStorageDir: gs,
    bundledZipDir: bundledDir,
    expectedSha256: sha256,
    fetchImpl,
    verifySignature,
  });
  assert.equal(again, exePath);
  assert.equal(verifyCalls, 2);
  assert.equal(networkCalls, 0);
});

test("内嵌包缺失或哈希不符时回退在线下载，写入 .part 后原子改名并记录进度", async (t) => {
  const gs = await tempDir(t);
  const emptyBundled = await tempDir(t);
  const { zip, sha256 } = fixtureZip();
  let fetchCalls = 0;
  const fetchImpl = async (url) => {
    fetchCalls += 1;
    assert.ok(String(url).includes(CUA_DRIVER_VERSION));
    return new Response(zip, { status: 200, headers: { "Content-Length": String(zip.length) } });
  };
  const progress = [];

  const exePath = await ensureDriverInstalled({
    globalStorageDir: gs,
    bundledZipDir: emptyBundled,
    expectedSha256: sha256,
    fetchImpl,
    verifySignature: async () => true,
    onProgress: (p) => progress.push(p),
  });
  assert.ok(exePath.endsWith("cua-driver.exe"));
  assert.equal(fetchCalls, 1);
  const downloadsDir = path.join(gs, "computer", "cua-driver", "downloads");
  const files = await fs.readdir(downloadsDir);
  assert.ok(files.includes(`cua-driver-${CUA_DRIVER_VERSION}.zip`));
  assert.equal(files.some((f) => f.endsWith(".part")), false, "下载完成后 .part 应改名消失");
  const dlProgress = progress.find((p) => p.phase === "download");
  assert.ok(dlProgress && dlProgress.downloadedBytes === zip.length);
});

test("哈希错误、Authenticode 非 Valid 或非法 ZIP 路径时拒绝安装且不留下正式半成品目录", async (t) => {
  // 1) ZIP 哈希不符
  const gsHash = await tempDir(t);
  const bundledBadHash = await tempDir(t);
  const { zip, sha256 } = fixtureZip();
  const corrupted = Buffer.concat([zip.subarray(0, zip.length - 30), Buffer.from("corrupted-tail-1234567890")]);
  await fs.writeFile(path.join(bundledBadHash, "cua-driver.zip"), corrupted);
  await assert.rejects(
    ensureDriverInstalled({
      globalStorageDir: gsHash,
      bundledZipDir: bundledBadHash,
      expectedSha256: sha256,
      fetchImpl: async () => new Response(corrupted, { status: 200 }),
      verifySignature: async () => true,
    }),
    /SHA256/,
  );
  assert.equal(await fs.stat(getDriverInstallDir(gsHash)).then(() => true, () => false), false);

  // 2) 签名校验失败：目标目录不存在且临时目录被清理
  const gsSig = await tempDir(t);
  const bundledGood = await tempDir(t);
  await fs.writeFile(path.join(bundledGood, "cua-driver.zip"), zip);
  await assert.rejects(
    ensureDriverInstalled({
      globalStorageDir: gsSig,
      bundledZipDir: bundledGood,
      expectedSha256: sha256,
      verifySignature: async () => false,
    }),
    /Authenticode/,
  );
  const installDir = getDriverInstallDir(gsSig);
  assert.equal(await fs.stat(installDir).then(() => true, () => false), false);
  const releasesEntries = await fs.readdir(path.dirname(installDir));
  assert.deepEqual(releasesEntries, [], "失败后 releases 目录不应残留临时目录");

  // 3) 包含路径穿越条目的 zip
  const evilZip = buildZip({
    "../evil.txt": "evil",
    "cua-driver.exe": "x",
    "cua-driver-uia.exe": "y",
    LICENSE: "z",
    "THIRD_PARTY_NOTICES.md": "n",
  });
  const gsSlip = await tempDir(t);
  const slipBundled = await tempDir(t);
  await fs.writeFile(path.join(slipBundled, "cua-driver.zip"), evilZip);
  await assert.rejects(
    ensureDriverInstalled({
      globalStorageDir: gsSlip,
      bundledZipDir: slipBundled,
      expectedSha256: crypto.createHash("sha256").update(evilZip).digest("hex"),
      verifySignature: async () => true,
    }),
    /非法路径/,
  );
});

test("在线下载超时后中止并清理临时文件，不会无限挂起", async (t) => {
  const gs = await tempDir(t);
  const emptyBundled = await tempDir(t);
  await assert.rejects(
    ensureDriverInstalled({
      globalStorageDir: gs,
      bundledZipDir: emptyBundled,
      expectedSha256: "abc",
      downloadTimeoutMs: 60,
      fetchImpl: (_url, init) =>
        new Promise((resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("timeout"), { name: "TimeoutError" })), { once: true });
        }),
    }),
  );
  const downloadsDir = path.join(gs, "computer", "cua-driver", "downloads");
  const files = await fs.readdir(downloadsDir).catch(() => []);
  assert.equal(files.some((f) => f.endsWith(".part")), false);
  assert.equal(await fs.stat(getDriverInstallDir(gs)).then(() => true, () => false), false);
});

test("并发调用 ensureDriverInstalled 共享同一次安装过程，不重复解压或校验", async (t) => {
  const gs = await tempDir(t);
  const bundledDir = await tempDir(t);
  const { zip, sha256 } = fixtureZip();
  await fs.writeFile(path.join(bundledDir, "cua-driver.zip"), zip);
  let verifyCount = 0;
  const verifySignature = async () => {
    verifyCount += 1;
    await new Promise((r) => setTimeout(r, 10));
    return true;
  };
  const results = await Promise.all(
    Array.from({ length: 6 }, () =>
      ensureDriverInstalled({
        globalStorageDir: gs,
        bundledZipDir: bundledDir,
        expectedSha256: sha256,
        verifySignature,
      }),
    ),
  );
  assert.ok(results.every((r) => r === results[0]));
  assert.equal(verifyCount, 2, "并发请求只应执行一轮（2 个 exe）签名校验");
});

test("打包脚本与 release.ts 常量保持一致（版本与 SHA256 防漂移守卫）", async () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "..", "..");
  const scriptText = await fs.readFile(path.join(root, "scripts", "prepare-cua-driver.mjs"), "utf8");
  assert.ok(scriptText.includes(`const VERSION = "${CUA_DRIVER_VERSION}";`));
  assert.ok(scriptText.includes(`const SHA256 = "${CUA_DRIVER_ZIP_SHA256}";`));
});
