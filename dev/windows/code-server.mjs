// Windows 本地测试环境启动脚本（code-server + HTTPS 反向代理）
// 用法：
//   node dev/windows/code-server.mjs                               # 启动测试环境（局域网 https://<本机IP>:41880，密码 123）
//   node dev/windows/code-server.mjs --version                     # 透传 code-server CLI
//   node dev/windows/code-server.mjs --list-extensions --show-versions
//   node dev/windows/code-server.mjs --install-extension release/runfold-0.2.0.vsix --force
//
// 环境变量：
//   CODE_SERVER_PORT          对外端口，默认 41880
//   CODE_SERVER_INTERNAL_PORT 内部端口，默认对外端口 + 10000（51880）
//   CODE_SERVER_HOST          对外监听地址，默认 0.0.0.0（局域网开放）
//   CODE_SERVER_NODE          指定 Node 可执行文件，默认使用 code-server 自带 node.exe
//   OPENSSL_PATH              指定 openssl 可执行文件
//
// 目录约定：
//   dev/windows/runtime/code-server-4.151.0-windows-amd64/  运行时（已 gitignore）
//   dev/windows/data/                                      配置、用户数据、扩展与 TLS 证书（已 gitignore）

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const csRoot = path.join(root, "dev", "windows", "runtime", "code-server-4.151.0-windows-amd64");
const nodeExe = process.env.CODE_SERVER_NODE || path.join(csRoot, "lib", "node.exe");
const entry = path.join(csRoot, "out", "node", "entry.js");
const dataDir = path.join(root, "dev", "windows", "data");
const userData = path.join(dataDir, "user-data");
const extDir = path.join(dataDir, "extensions");
const tlsDir = path.join(dataDir, "tls");
const certPath = path.join(tlsDir, "cert.pem");
const keyPath = path.join(tlsDir, "key.pem");
const configPath = path.join(dataDir, "config.yaml");
const proxyScript = path.join(root, "dev", "windows", "https-proxy.mjs");

const port = Number(process.env.CODE_SERVER_PORT || 41880);
const internalPort = Number(process.env.CODE_SERVER_INTERNAL_PORT || port + 10000);
const host = process.env.CODE_SERVER_HOST || "0.0.0.0";
const password = "123";
const cookieSuffix = "runfold-win";

if (!fs.existsSync(entry)) {
  throw new Error(`未找到 code-server 运行时：${entry}。请先准备 dev/windows/runtime 运行时。`);
}
if (!fs.existsSync(nodeExe)) {
  throw new Error(`未找到 Node 可执行文件：${nodeExe}。`);
}

fs.mkdirSync(userData, { recursive: true });
fs.mkdirSync(extDir, { recursive: true });
fs.mkdirSync(tlsDir, { recursive: true });

function writeConfig() {
  const content = [
    "# 由 dev/windows/code-server.mjs 管理的本地测试环境配置（局域网开放：密码认证 + HTTPS）",
    "auth: password",
    `password: "${password}"`,
    "cert: false",
    "",
  ].join("\n");
  if (!fs.existsSync(configPath) || fs.readFileSync(configPath, "utf8") !== content) {
    fs.writeFileSync(configPath, content, "utf8");
  }
}

function baseEnv() {
  const env = { ...process.env };
  delete env.PORT;
  delete env.PASSWORD;
  delete env.HASHED_PASSWORD;
  delete env.CODE_SERVER_COOKIE_SUFFIX;
  env.CODE_SERVER_HOST = "127.0.0.1";
  env.CODE_SERVER_PORT = String(port);
  return env;
}

writeConfig();

const cliArgs = process.argv.slice(2);
if (cliArgs.length > 0) {
  const result = spawnSync(
    nodeExe,
    [entry, "--config", configPath, "--user-data-dir", userData, "--extensions-dir", extDir, ...cliArgs],
    { cwd: root, stdio: "inherit", env: baseEnv() },
  );
  process.exit(result.status ?? 1);
}

function getLanIps() {
  const ips = new Set();
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entryInfo of entries ?? []) {
      if (entryInfo.internal) continue;
      if (entryInfo.family !== "IPv4" && entryInfo.family !== 4) continue;
      if (entryInfo.address.startsWith("169.254.")) continue;
      ips.add(entryInfo.address);
    }
  }
  return [...ips];
}

function findOpenSsl() {
  const candidates = [
    process.env.OPENSSL_PATH,
    "openssl",
    "C:\\Program Files\\Git\\usr\\bin\\openssl.exe",
    "C:\\Program Files\\OpenSSL-Win64\\bin\\openssl.exe",
  ].filter(Boolean);
  for (const candidate of candidates) {
    const result = spawnSync(candidate, ["version"], { stdio: "ignore" });
    if (result.status === 0) return candidate;
  }
  return null;
}

function readCertificate() {
  if (!fs.existsSync(certPath) || !fs.existsSync(keyPath)) return null;
  try {
    const cert = new crypto.X509Certificate(fs.readFileSync(certPath));
    return {
      san: cert.subjectAltName || "",
      validTo: new Date(cert.validTo),
    };
  } catch {
    return null;
  }
}

function ensureTls(lanIps) {
  const existing = readCertificate();
  if (existing) {
    const valid = existing.validTo.getTime() > Date.now();
    const coversCurrent = lanIps.every((ip) => existing.san.includes(`IP Address:${ip}`));
    const coversLocalhost = existing.san.includes("IP Address:127.0.0.1") || existing.san.includes("DNS:localhost");
    if (valid && coversCurrent && coversLocalhost) {
      return;
    }
  }
  const openssl = findOpenSsl();
  if (!openssl) {
    throw new Error("未找到 openssl，无法生成 HTTPS 自签名证书；请安装 Git 或设置 OPENSSL_PATH。");
  }
  const san = ["DNS:localhost", "IP:127.0.0.1", ...lanIps.map((ip) => `IP:${ip}`)].join(",");
  const result = spawnSync(
    openssl,
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "825",
      "-subj",
      "/CN=runfold-dev",
      "-addext",
      `subjectAltName=${san}`,
    ],
    { stdio: "pipe", encoding: "utf8" },
  );
  if (result.status !== 0 || !fs.existsSync(certPath) || !fs.existsSync(keyPath)) {
    throw new Error(`生成 HTTPS 自签名证书失败：${result.stderr || result.stdout || "未知错误"}`);
  }
  console.log(`[code-server] 已生成 HTTPS 自签名证书（SAN: ${san}）`);
}

function isPortFree(targetPort, targetHost) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => server.close(() => resolve(true)));
    server.listen(targetPort, targetHost);
  });
}

function killTree(pid) {
  if (!pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // 进程已退出
    }
  }
}

const lanIps = getLanIps();
ensureTls(lanIps);

if (!(await isPortFree(port, host))) {
  throw new Error(`端口 ${port} 已被占用，请释放后重试。`);
}
if (!(await isPortFree(internalPort, "127.0.0.1"))) {
  throw new Error(`内部端口 ${internalPort} 已被占用，请释放后重试。`);
}

const serverEnv = baseEnv();
serverEnv.CODE_SERVER_TLS_CERT = certPath;
serverEnv.CODE_SERVER_TLS_KEY = keyPath;

const codeServer = spawn(
  nodeExe,
  [
    entry,
    "--config",
    configPath,
    "--user-data-dir",
    userData,
    "--extensions-dir",
    extDir,
    "--bind-addr",
    `127.0.0.1:${internalPort}`,
    "--disable-telemetry",
    "--disable-update-check",
    "--disable-workspace-trust",
    "--ignore-last-opened",
    "--cookie-suffix",
    cookieSuffix,
  ],
  { cwd: root, stdio: "inherit", env: serverEnv, windowsHide: true },
);

const proxyEnv = {
  ...process.env,
  CODE_SERVER_HOST: host,
  CODE_SERVER_PORT: String(port),
  CODE_SERVER_INTERNAL_PORT: String(internalPort),
  CODE_SERVER_TLS_CERT: certPath,
  CODE_SERVER_TLS_KEY: keyPath,
};

const proxy = spawn(process.execPath, [proxyScript], {
  cwd: root,
  stdio: "inherit",
  env: proxyEnv,
  windowsHide: true,
});

console.log(`[code-server] 本地访问：https://127.0.0.1:${port}/`);
for (const ip of lanIps) {
  console.log(`[code-server] 局域网访问：https://${ip}:${port}/`);
}
console.log(`[code-server] 登录密码：${password}`);
console.log(`[code-server] 证书安装页：https://<本机IP>:${port}/__runfold/setup`);

let shuttingDown = false;
function shutdown(exitCode) {
  if (shuttingDown) return;
  shuttingDown = true;
  killTree(proxy.pid);
  killTree(codeServer.pid);
  setTimeout(() => process.exit(exitCode), 300).unref();
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
codeServer.on("exit", (code, signal) => {
  if (!shuttingDown) {
    console.error(`[code-server] 进程退出（code=${code}, signal=${signal}）`);
    shutdown(code ?? 1);
  }
});
proxy.on("exit", (code, signal) => {
  if (!shuttingDown) {
    console.error(`[https-proxy] 进程退出（code=${code}, signal=${signal}）`);
    shutdown(code ?? 1);
  }
});
