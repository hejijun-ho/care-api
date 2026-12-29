// 內部端點（只給後端對後端呼叫的 API）的存取控制（server-security-hardening-001）。
import { createHash, timingSafeEqual } from "node:crypto";
import { isInternalIp, parseIpAllowlist } from "./client_ip.ts";

/** 等時間比對兩個密碼。先雜湊成等長再比，長度不同也不會提早結束、不洩漏長度。 */
export function secretsEqual(provided: unknown, expected: unknown): boolean {
  const a = String(provided ?? "");
  const b = String(expected ?? "");
  if (!a || !b) return false;
  return timingSafeEqual(
    createHash("sha256").update(a).digest(),
    createHash("sha256").update(b).digest(),
  );
}

/**
 * 內部端點的來源 IP 白名單 INTERNAL_ALLOWED_IPS（逗號或空白分隔，可寫單一 IP 或 CIDR）。
 * 有設時，internalFunctions 列的端點只收本機、內部網段與名單上的來源，其他一律 403（密碼正確也一樣）。
 * 沒設時不限制來源，行為與改動前相同。
 */
export function createInternalAccess(options: {
  internalFunctions: readonly string[];
  env?: NodeJS.ProcessEnv;
}) {
  const env = options.env ?? process.env;
  const allowlist = parseIpAllowlist(env.INTERNAL_ALLOWED_IPS);
  const internal = new Set(options.internalFunctions);

  return {
    restricted: !allowlist.isEmpty,
    isInternal: (functionName: string) => internal.has(functionName),
    /** 回 true 代表要擋。 */
    denies(functionName: string, ip: string | null): boolean {
      if (allowlist.isEmpty || !internal.has(functionName)) return false;
      if (ip && (isInternalIp(ip) || allowlist.contains(ip))) return false;
      return true;
    },
    describe(): string {
      if (internal.size === 0) return "內部端點：沒有登記任何內部端點";
      const names = [...internal].join("、");
      if (allowlist.isEmpty) {
        return `內部端點（${names}）：未設定 INTERNAL_ALLOWED_IPS，不限制來源 IP`;
      }
      const bad = allowlist.invalid.length ? `；格式錯誤已略過 ${allowlist.invalid.length} 筆` : "";
      return `內部端點（${names}）：只允許本機、內部網段與 ${allowlist.entries.join("、")}${bad}`;
    },
  };
}
