import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VERSION = "0.88.0";
const ASSET_NAME = `cua-driver-rs-${VERSION}-windows-x86_64-cli.zip`;
const DOWNLOAD_URL = `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${VERSION}/${ASSET_NAME}`;
const SHA256 = "f8b7e3d8b24c6bf86170fd83817f2be95e351d75ef622765fbfa6d88cab41ccd";

const cacheDir = path.join(root, "node_modules", ".cache", "runfold", "cua-driver");
const cachedZip = path.join(cacheDir, ASSET_NAME);
const destDir = path.join(root, "packages", "vscode-extension", "dist", "vendor", "cua-driver", VERSION);
const destZip = path.join(destDir, "cua-driver.zip");

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

async function main() {
  fs.mkdirSync(cacheDir, { recursive: true });
  if (!fs.existsSync(cachedZip) || sha256File(cachedZip) !== SHA256) {
    console.log(`[cua-driver] 下载 ${ASSET_NAME}...`);
    const response = await fetch(DOWNLOAD_URL, {
      headers: { "User-Agent": "runfold-vsix-packager" },
    });
    if (!response.ok || !response.body) {
      throw new Error(`下载 Cua Driver 失败：HTTP ${response.status}`);
    }
    const partFile = `${cachedZip}.part`;
    const buffer = Buffer.from(await response.arrayBuffer());
    if (crypto.createHash("sha256").update(buffer).digest("hex") !== SHA256) {
      throw new Error("下载的 Cua Driver zip SHA256 与固定常量不符");
    }
    fs.writeFileSync(partFile, buffer);
    fs.rmSync(cachedZip, { force: true });
    fs.renameSync(partFile, cachedZip);
  } else {
    console.log(`[cua-driver] 复用本地缓存 ${cachedZip}`);
  }

  fs.mkdirSync(destDir, { recursive: true });
  fs.copyFileSync(cachedZip, destZip);
  if (sha256File(destZip) !== SHA256) {
    throw new Error("复制到 dist/vendor 的 Cua Driver zip 哈希不匹配");
  }
  console.log(`[cua-driver] 内嵌离线包就位：${destZip}`);
}

main().catch((error) => {
  console.error(`[cua-driver] 准备失败：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
