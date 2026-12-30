const BLOCKED_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
]);

const BLOCKED_IPS = new Set(["169.254.169.254", "100.100.100.200", "fd00:ec2::254"]);

function normalizeHostname(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

/** 判断目标主机是否属于需要阻止的云元数据 / 链路本地地址 */
export function isBlockedHost(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (!host) {
    return true;
  }
  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_IPS.has(host)) {
    return true;
  }
  if (/^169\.254\./.test(host)) {
    return true;
  }
  if (host.startsWith("fe80:") || host.startsWith("fd00:ec2:")) {
    return true;
  }
  return false;
}

/** 校验并规范化导航地址：仅允许 http/https，阻止云元数据与链路本地地址 */
export function validateBrowserUrl(raw: string): URL {
  const input = String(raw ?? "").trim();
  if (!input) {
    throw new Error("url 不能为空");
  }
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    throw new Error("url 必须是合法的 http/https 地址");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("仅允许访问 http/https 网页地址");
  }
  if (!parsed.hostname) {
    throw new Error("url 缺少主机名");
  }
  if (isBlockedHost(parsed.hostname)) {
    throw new Error(`出于安全考虑，禁止访问该地址：${parsed.hostname}`);
  }
  return parsed;
}

/** 用于上下文请求拦截：命中元数据或链路本地地址时阻止请求 */
export function isBlockedRequestUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return true;
    }
    return isBlockedHost(parsed.hostname);
  } catch {
    return true;
  }
}
