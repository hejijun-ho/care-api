// 每個 HTTP 請求的紀錄用 context（server-security-hardening-001）：requestId、來源 IP、userId、裝置 ID。
// logger 寫每一行時來這裡取，所以請求處理過程中任何 console.log／console.error 都會自動帶上這些欄位。
import { AsyncLocalStorage } from "node:async_hooks";
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";

export type RequestContext = {
  requestId: string;
  ip: string | null;
  method: string;
  path: string;
  functionName: string | null;
  /** 驗證過的使用者（requireCaller 認出來之後寫入）。 */
  userId: string | null;
  /** token 自稱的 sub，沒有驗簽：只拿來當紀錄與頻率限制的分桶 key，不能當成身分。 */
  userIdUnverified: string | null;
  deviceId: string | null;
};

const storage = new AsyncLocalStorage<RequestContext>();

export function runWithRequestContext<T>(context: RequestContext, fn: () => T): T {
  return storage.run(context, fn);
}

export function getRequestContext(): RequestContext | undefined {
  return storage.getStore();
}

/** 驗證 middleware（requireCaller）認出使用者之後呼叫；不在請求裡時什麼都不做。 */
export function setRequestUser(userId: unknown): void {
  const context = storage.getStore();
  const text = String(userId ?? "").trim();
  if (context && text) context.userId = text;
}

export function setRequestDevice(deviceId: unknown): void {
  const context = storage.getStore();
  const text = String(deviceId ?? "").trim();
  if (context && /^[A-Za-z0-9_.:-]{4,128}$/.test(text)) context.deviceId = text;
}

export function newRequestId(incoming: unknown): string {
  const value = String(incoming ?? "").trim();
  return /^[A-Za-z0-9_.-]{8,64}$/.test(value) ? value : randomUUID();
}

export function readBearer(authorization: unknown): string {
  const match = String(authorization ?? "").match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

/** 只解 JWT payload 的 sub，不驗簽。 */
export function readUnverifiedTokenSubject(authorization: unknown): string | null {
  const parts = readBearer(authorization).split(".");
  if (parts.length !== 3) return null;

  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as {
      sub?: unknown;
      role?: unknown;
    };
    // anon／service_role 的金鑰也是 JWT，但沒有 sub，不是使用者。
    const sub = typeof payload?.sub === "string" ? payload.sub.trim() : "";
    return /^[A-Za-z0-9_-]{1,64}$/.test(sub) ? sub : null;
  } catch {
    return null;
  }
}

/**
 * 頻率限制用的帳號分桶 key：token 裡的 sub。
 * 沒有 sub 的 token（anon／service_role 金鑰、後端用的密碼）是很多呼叫端共用的，不是「帳號」，回 null。
 */
export function accountBucketKey(authorization: unknown): string | null {
  const sub = readUnverifiedTokenSubject(authorization);
  return sub ? `a:${sub}` : null;
}
