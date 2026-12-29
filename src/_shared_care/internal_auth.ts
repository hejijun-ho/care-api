// 後端對後端端點的認證（server-security-hardening-001）。
import { optionalEnv } from "../_shared/env.ts";
import { secretsEqual } from "../_shared/security/internal_access.ts";

export const INTERNAL_SECRET_HEADER = "x-care-internal-secret";

function bearerOf(authorization: string | null): string {
  return (authorization ?? "").replace(/^Bearer\s+/i, "").trim();
}

/**
 * 內部端點（管理端後端、排程）的認證。
 *
 * 優先用 x-care-internal-secret（環境變數 CARE_INTERNAL_SECRET）：專用密碼，外流了也只能打這幾支內部端點。
 * 舊的呼叫方式「Authorization: Bearer <service_role key>」暫時仍接受，讓還沒改的呼叫端不會壞；
 * service_role key 能繞過資料庫所有權限，不該當成端點密碼在網路上傳，所有呼叫端都改完之後要把這條路拿掉。
 * 沒設 CARE_INTERNAL_SECRET 時只有舊的方式能通過。兩種比對都是等時間比對。
 * 回傳用了哪一種，呼叫端可以記下來追還有誰在用舊的。
 */
export function internalCallerKind(
  req: Request,
  serviceRoleKey: string,
): "internal-secret" | "service-role-key" | null {
  const provided = (req.headers.get(INTERNAL_SECRET_HEADER) ?? "").trim();
  if (secretsEqual(provided, optionalEnv("CARE_INTERNAL_SECRET"))) return "internal-secret";

  if (secretsEqual(bearerOf(req.headers.get("authorization")), serviceRoleKey)) {
    return "service-role-key";
  }

  return null;
}

/**
 * 頻率限制的豁免：帶著有效內部密碼的後端呼叫不限制（排程一次送一批推播是正常的）。
 * 認得的密碼：CARE_INTERNAL_SECRET、service_role key、CRON_PUSH_SECRET（pg_cron 排程推播用）。
 */
export function hasInternalCredential(input: {
  authorization: string | null;
  internalSecret: string | null;
}): boolean {
  if (secretsEqual(input.internalSecret, optionalEnv("CARE_INTERNAL_SECRET"))) return true;

  const bearer = bearerOf(input.authorization);
  return (
    secretsEqual(bearer, optionalEnv("SUPABASE_SERVICE_ROLE_KEY")) ||
    secretsEqual(bearer, optionalEnv("CRON_PUSH_SECRET"))
  );
}
