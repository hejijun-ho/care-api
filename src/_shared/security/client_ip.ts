// 來源 IP 的判斷與白名單比對（server-security-hardening-001）。
import { BlockList, isIP } from "node:net";

export function normalizeIp(value: unknown): string {
  const text = String(value ?? "")
    .trim()
    .toLowerCase();
  if (!text) return "";
  if (text === "localhost") return "127.0.0.1";
  // IPv4-mapped IPv6（::ffff:1.2.3.4）一律當成 IPv4。
  return text.replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/, "$1");
}

export function isLoopbackIp(ip: string): boolean {
  const normalized = normalizeIp(ip);
  return normalized === "::1" || normalized.startsWith("127.");
}

const PRIVATE_RANGES = new BlockList();
PRIVATE_RANGES.addSubnet("10.0.0.0", 8, "ipv4");
PRIVATE_RANGES.addSubnet("172.16.0.0", 12, "ipv4");
PRIVATE_RANGES.addSubnet("192.168.0.0", 16, "ipv4");
PRIVATE_RANGES.addSubnet("169.254.0.0", 16, "ipv4");
PRIVATE_RANGES.addSubnet("fc00::", 7, "ipv6");
PRIVATE_RANGES.addSubnet("fe80::", 10, "ipv6");

/** 本機或內部網段（Docker 的 bridge、區網）。對外的用戶端經 Caddy 進來時，解析出來的來源一定是公開 IP。 */
export function isInternalIp(ip: string): boolean {
  const normalized = normalizeIp(ip);
  if (isLoopbackIp(normalized)) return true;
  const family = isIP(normalized);
  if (!family) return false;
  return PRIVATE_RANGES.check(normalized, family === 6 ? "ipv6" : "ipv4");
}

function firstHeader(value: unknown): string {
  return Array.isArray(value) ? String(value[0] ?? "") : String(value ?? "");
}

/**
 * 連到 Caddy 的那一端的位址。
 *
 * 對外流量一律由同主機的 Caddy 轉進來：服務綁 127.0.0.1，或跑在 Docker 裡、只把 port 開給主機的 127.0.0.1
 * （這時服務看到的連線來源是 Docker bridge 的內部位址）。所以：
 * - 連線來自本機或內部網段、而且有 X-Forwarded-For：取最後一個（Caddy 寫的那一個；用戶端自己塞的排在前面，不採信）。
 * - 連線來自本機或內部網段、沒有 X-Forwarded-For：同主機或同一個 Docker 網路的程式直接呼叫，來源就是該位址。
 * - 連線來自公開 IP（服務被改成直接對外）：不採信任何標頭，用連線的位址。
 */
export function resolveProxyPeerIp(remoteAddress: unknown, forwardedFor: unknown): string {
  const remote = normalizeIp(remoteAddress);
  if (!isInternalIp(remote)) return remote;

  const header = Array.isArray(forwardedFor) ? forwardedFor.join(",") : String(forwardedFor ?? "");
  const hops = header
    .split(",")
    .map((hop) => normalizeIp(hop))
    .filter((hop) => isIP(hop) !== 0);

  return hops.length > 0 ? hops[hops.length - 1] : remote;
}

/** Cloudflare 公布的位址範圍（https://www.cloudflare.com/ips/）。有變動時用 TRUSTED_CDN_IPS 覆蓋。 */
export const CLOUDFLARE_IP_RANGES = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
].join(",");

/**
 * 用戶端的真實 IP。
 *
 * 對外網域前面有 Cloudflare：Caddy 看到的連線來自 Cloudflare 的節點，真正的用戶端在 Cloudflare 寫的
 * cf-connecting-ip 標頭裡。這個標頭任何人都能自己塞，所以只有在「連到 Caddy 的那一端確實是 CDN 的位址」時才採信；
 * 繞過 CDN 直接打主機的請求，用的是它自己的連線位址。
 *
 * CLIENT_IP_HEADER：CDN 寫用戶端 IP 的標頭，預設 cf-connecting-ip；設成 none 不讀任何 CDN 標頭。
 * TRUSTED_CDN_IPS：CDN 的位址範圍（逗號分隔），預設是 Cloudflare 公布的範圍。
 */
export function createClientIpResolver(env: NodeJS.ProcessEnv = process.env) {
  const configured = String(env.CLIENT_IP_HEADER ?? "")
    .trim()
    .toLowerCase();
  const headerName = configured === "none" ? null : configured || "cf-connecting-ip";
  const cdn = parseIpAllowlist(String(env.TRUSTED_CDN_IPS ?? "").trim() || CLOUDFLARE_IP_RANGES);

  return {
    headerName,
    resolve(remoteAddress: unknown, headers: Record<string, unknown>): string {
      const peer = resolveProxyPeerIp(remoteAddress, headers["x-forwarded-for"]);
      if (!headerName || !cdn.contains(peer)) return peer;

      // CDN 不會把本機或內部位址當成用戶端；出現這種值就不採信。
      const claimed = normalizeIp(firstHeader(headers[headerName]));
      return isIP(claimed) !== 0 && !isInternalIp(claimed) ? claimed : peer;
    },
    describe(): string {
      if (!headerName) return "來源 IP：X-Forwarded-For 的最後一段（不讀 CDN 標頭）";
      return `來源 IP：連線來自 CDN（${cdn.entries.length} 個位址範圍）時讀 ${headerName}，否則用 X-Forwarded-For 的最後一段`;
    },
  };
}

export type IpAllowlist = {
  entries: string[];
  invalid: string[];
  isEmpty: boolean;
  contains(ip: string): boolean;
};

/** 「1.2.3.4」「1.2.3.0/24」「2001:db8::/32」，逗號或空白分隔。格式錯的略過並列在 invalid。 */
export function parseIpAllowlist(value: unknown): IpAllowlist {
  const blockList = new BlockList();
  const entries: string[] = [];
  const invalid: string[] = [];

  for (const raw of String(value ?? "").split(/[\s,]+/)) {
    const item = normalizeIp(raw);
    if (!item) continue;

    const [address, prefixText] = item.split("/");
    const family = isIP(address);
    if (!family) {
      invalid.push(raw);
      continue;
    }

    const type = family === 6 ? "ipv6" : "ipv4";
    if (prefixText === undefined) {
      blockList.addAddress(address, type);
      entries.push(address);
      continue;
    }

    const prefix = Number(prefixText);
    if (!/^\d+$/.test(prefixText) || prefix > (family === 6 ? 128 : 32)) {
      invalid.push(raw);
      continue;
    }

    blockList.addSubnet(address, prefix, type);
    entries.push(`${address}/${prefix}`);
  }

  return {
    entries,
    invalid,
    isEmpty: entries.length === 0,
    contains(ip: string): boolean {
      const normalized = normalizeIp(ip);
      const family = isIP(normalized);
      if (!family) return false;
      return blockList.check(normalized, family === 6 ? "ipv6" : "ipv4");
    },
  };
}
