import { Buffer } from "node:buffer";
import type { SupabaseKeys } from "../_shared_haiglobals/orders.ts";
import { setRequestUser } from "../_shared/security/request_context.ts";

// 照護媒合：改 Email／手機／密碼／姓名改由 care-api 經手。
//
// 照搬 haiglobals-api 的 account_identity.ts（haiglobals-docs modules/75，2026-12-08），
// 兩邊共用同一個 GoTrue、同一批帳號，規則要一致。差別只有：
//   - profile.update 改的是照護媒合自己的 metadata（name、contact_email），不是 displayName。
//   - 呼叫者由這裡自己向 GoTrue 查（care-api 沒有 haiglobals 的 caller.ts、也沒有跨 App token）。
//
// GoTrue 的 PUT /auth/v1/user 改 email、phone 時不問舊密碼，登入 24 小時內改密碼也不用
// nonce；拿到 access token 的人可以不經過 App 直接改、再用忘記密碼拿走帳號。之後 Kong
// 會只讓 service_role 的 apikey 呼叫 PUT /auth/v1/user，前端一律走這裡：
//
//   1. 需要時先驗目前密碼（GoTrue password grant，比對 user id，立刻登出那個暫時 session）
//   2. 帶「service_role apikey＋使用者自己的 access token」原封不動轉送給 GoTrue
//
// 第 2 步 GoTrue 仍把它當成使用者改自己的資料：重複檢查、寄驗證碼到新信箱／新號碼、
// 24 小時 nonce、same_password 規則全部照舊。這裡不碰 auth schema、不用 admin API。

/** 呼叫者：由 Authorization 的 access token 向 GoTrue 查出來。 */
export type Caller = {
  id: string;
  email: string | null;
  phone: string | null;
  token: string;
};

export type AccountIdentityKeys = Pick<
  SupabaseKeys,
  "supabaseUrl" | "supabaseAnonKey" | "supabaseServiceRoleKey"
>;

export type AccountIdentityDeps = {
  fetchImpl?: typeof fetch;
  nowSeconds?: () => number;
  limiter?: PasswordAttemptLimiter;
};

/** 前端看 `code` 決定訊息；`status` 是 HTTP 狀態。 */
export class AccountIdentityError extends Error {
  constructor(
    readonly code: string,
    readonly status = 400,
  ) {
    super(code);
    this.name = "AccountIdentityError";
  }
}

export const ACCOUNT_IDENTITY_ACTIONS = [
  "email.change",
  "phone.change",
  "password.change",
  "password.reset",
  "profile.update",
] as const;
export type AccountIdentityAction = (typeof ACCOUNT_IDENTITY_ACTIONS)[number];

/** 忘記密碼：驗證碼登入後多久內可以直接設新密碼（R4）。 */
export const PASSWORD_RESET_WINDOW_SECONDS = 10 * 60;
const RESET_AMR_METHODS = new Set(["otp", "recovery", "magiclink"]);

/** GoTrue 回的錯誤碼裡，前端看得懂、可以原樣轉回去的。 */
const PASSTHROUGH_GOTRUE_CODES = new Set([
  "email_exists",
  "phone_exists",
  "email_address_invalid",
  "validation_failed",
  "same_password",
  "weak_password",
  "reauthentication_needed",
  "reauthentication_not_valid",
  "over_email_send_rate_limit",
  "over_sms_send_rate_limit",
  "sms_send_failed",
  "email_provider_disabled",
  "phone_provider_disabled",
]);

const NAME_MAX_LENGTH = 50;

// ---------------------------------------------------------------------------
// 密碼驗證失敗次數（R6）：同一帳號 15 分鐘內失敗 5 次就先擋，回 429。
// api 在 pm2 是單一 fork 程序，放記憶體就夠；重啟會歸零，只是少擋一輪。
// ---------------------------------------------------------------------------

export class PasswordAttemptLimiter {
  private readonly failures = new Map<string, number[]>();

  constructor(
    readonly maxFailures = 5,
    readonly windowSeconds = 15 * 60,
  ) {}

  isBlocked(userId: string, now: number): boolean {
    return this.recent(userId, now).length >= this.maxFailures;
  }

  recordFailure(userId: string, now: number): void {
    const list = this.recent(userId, now);
    list.push(now);
    this.failures.set(userId, list);
  }

  clear(userId: string): void {
    this.failures.delete(userId);
  }

  private recent(userId: string, now: number): number[] {
    const list = (this.failures.get(userId) ?? []).filter((at) => now - at < this.windowSeconds);
    if (list.length === 0) this.failures.delete(userId);
    else this.failures.set(userId, list);
    return list;
  }
}

const defaultLimiter = new PasswordAttemptLimiter();

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

export async function runAccountIdentityAction(
  keys: AccountIdentityKeys,
  caller: Caller,
  body: Record<string, unknown>,
  deps: AccountIdentityDeps = {},
): Promise<void> {
  const action = String(body.action ?? "") as AccountIdentityAction;
  if (!ACCOUNT_IDENTITY_ACTIONS.includes(action)) {
    throw new AccountIdentityError("unsupported_action");
  }
  const ctx = {
    keys,
    caller,
    fetchImpl: deps.fetchImpl ?? fetch,
    now: deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000)),
    limiter: deps.limiter ?? defaultLimiter,
  };

  switch (action) {
    case "email.change": {
      const email = normalizeEmail(body.email);
      await verifyCurrentPassword(ctx, body.current_password);
      await forwardUserUpdate(ctx, { email });
      return;
    }
    case "phone.change": {
      const phone = normalizePhone(body.phone);
      await verifyCurrentPassword(ctx, body.current_password);
      await forwardUserUpdate(ctx, { phone });
      return;
    }
    case "password.change": {
      const password = requirePassword(body.password);
      await verifyCurrentPassword(ctx, body.current_password);
      const nonce = String(body.nonce ?? "").trim();
      await forwardUserUpdate(ctx, nonce ? { password, nonce } : { password });
      await signOutOtherSessions(ctx);
      return;
    }
    case "password.reset": {
      const password = requirePassword(body.password);
      if (!isRecentCodeSignIn(caller.token, ctx.now())) {
        throw new AccountIdentityError("password_reset_not_allowed", 403);
      }
      await forwardUserUpdate(ctx, { password });
      await signOutOtherSessions(ctx);
      return;
    }
    case "profile.update": {
      // 照護媒合「帳號資料」的姓名與聯絡 email（user_metadata.name／contact_email）。
      // GoTrue 會把 data 合併進 user_metadata，只改這兩個鍵；其他 metadata（角色等）碰不到。
      const data: Record<string, unknown> = {};
      if (body.name !== undefined) {
        const name = String(body.name ?? "").trim();
        if (name.length > NAME_MAX_LENGTH) throw new AccountIdentityError("name_invalid");
        data.name = name;
      }
      if (body.contact_email !== undefined) {
        const raw = String(body.contact_email ?? "").trim();
        data.contact_email = raw ? normalizeEmail(raw) : null;
      }
      if (Object.keys(data).length === 0) throw new AccountIdentityError("nothing_to_update");
      await forwardUserUpdate(ctx, { data });
      return;
    }
  }
}

type Ctx = {
  keys: AccountIdentityKeys;
  caller: Caller;
  fetchImpl: typeof fetch;
  now: () => number;
  limiter: PasswordAttemptLimiter;
};

// ---------------------------------------------------------------------------
// 驗目前密碼
// ---------------------------------------------------------------------------

async function verifyCurrentPassword(ctx: Ctx, rawPassword: unknown): Promise<void> {
  const password = String(rawPassword ?? "");
  if (!password) throw new AccountIdentityError("current_password_required");

  const { caller } = ctx;
  const now = ctx.now();
  if (ctx.limiter.isBlocked(caller.id, now)) {
    throw new AccountIdentityError("current_password_too_many_attempts", 429);
  }

  const email = (caller.email ?? "").trim();
  const phone = (caller.phone ?? "").trim();
  if (!email && !phone) throw new AccountIdentityError("account_identifier_missing");

  const response = await ctx.fetchImpl(`${baseUrl(ctx.keys)}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: {
      apikey: ctx.keys.supabaseAnonKey,
      // admin 角色的 Authorization 讓之後打開的 Turnstile 不擋這個伺服器端呼叫（modules/73）。
      Authorization: `Bearer ${ctx.keys.supabaseServiceRoleKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(email ? { email, password } : { phone, password }),
  });
  const text = await response.text();

  if (!response.ok) {
    const code = readErrorCode(text);
    if (response.status === 400 && (code === "invalid_credentials" || code === "")) {
      ctx.limiter.recordFailure(caller.id, now);
      throw new AccountIdentityError("current_password_invalid");
    }
    if (response.status === 429) {
      throw new AccountIdentityError("current_password_too_many_attempts", 429);
    }
    throw new Error(`GoTrue password check failed (${response.status}): ${text.slice(0, 300)}`);
  }

  const payload = parseJson(text);
  const accessToken = String(payload.access_token ?? "");
  const verifiedId = String(((payload.user ?? {}) as Record<string, unknown>).id ?? "");
  // 驗證用的 session 不留著。
  if (accessToken) await revokeSession(ctx, accessToken, "local");

  if (verifiedId !== caller.id) {
    console.error("[account-identity] password check matched another user", { userId: caller.id });
    throw new AccountIdentityError("current_password_invalid");
  }
  ctx.limiter.clear(caller.id);
}

// ---------------------------------------------------------------------------
// 轉送給 GoTrue
// ---------------------------------------------------------------------------

async function forwardUserUpdate(ctx: Ctx, attributes: Record<string, unknown>): Promise<void> {
  const response = await ctx.fetchImpl(`${baseUrl(ctx.keys)}/auth/v1/user`, {
    method: "PUT",
    headers: {
      // Kong 只讓 service_role 的 apikey 呼叫 PUT /auth/v1/user（modules/75 G1）。
      apikey: ctx.keys.supabaseServiceRoleKey,
      // GoTrue 依這個認人：仍然是使用者改自己的資料。
      Authorization: `Bearer ${ctx.caller.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(attributes),
  });
  if (response.ok) return;

  const text = await response.text();
  const code = readErrorCode(text);
  if (PASSTHROUGH_GOTRUE_CODES.has(code)) {
    throw new AccountIdentityError(code, response.status === 429 ? 429 : 400);
  }
  if (response.status === 401 || response.status === 403) {
    throw new AccountIdentityError("session_invalid", 401);
  }
  throw new Error(`GoTrue user update failed (${response.status}): ${text.slice(0, 300)}`);
}

/** 改密碼後把這個帳號的其他裝置登出（R5）。失敗只記 log，不影響已經改好的密碼。 */
async function signOutOtherSessions(ctx: Ctx): Promise<void> {
  try {
    await revokeSession(ctx, ctx.caller.token, "others");
  } catch (error) {
    console.error("[account-identity] sign out other sessions failed", error);
  }
}

async function revokeSession(ctx: Ctx, token: string, scope: "local" | "others"): Promise<void> {
  const response = await ctx.fetchImpl(`${baseUrl(ctx.keys)}/auth/v1/logout?scope=${scope}`, {
    method: "POST",
    headers: { apikey: ctx.keys.supabaseAnonKey, Authorization: `Bearer ${token}` },
  });
  if (!response.ok && response.status !== 401 && response.status !== 403) {
    console.error("[account-identity] logout failed", { scope, status: response.status });
  }
}

// ---------------------------------------------------------------------------
// 忘記密碼：只有剛用驗證碼登入的 session 可以不問舊密碼直接設新密碼
// ---------------------------------------------------------------------------

/**
 * token 的 `amr` 有 otp／recovery／magiclink，且那次驗證在 10 分鐘內。
 * GoTrue 續期時 amr 的 timestamp 不會變，所以超過時間續期也沒用。
 * 簽章不在這裡驗：requireCaller 已經問過 GoTrue，轉送時 GoTrue 也會再驗一次。
 */
export function isRecentCodeSignIn(token: string, nowSeconds: number): boolean {
  const claims = decodeJwtPayload(token);
  const amr = Array.isArray(claims?.amr) ? claims.amr : [];
  return amr.some((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const { method, timestamp } = entry as Record<string, unknown>;
    if (typeof method !== "string" || !RESET_AMR_METHODS.has(method)) return false;
    const at = Number(timestamp);
    return (
      Number.isFinite(at) &&
      at <= nowSeconds + 60 &&
      nowSeconds - at <= PASSWORD_RESET_WINDOW_SECONDS
    );
  });
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const value = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as unknown;
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch (_) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

export function normalizeEmail(value: unknown): string {
  const email = String(value ?? "")
    .trim()
    .toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new AccountIdentityError("email_invalid");
  return email;
}

/** E.164（可有可無 +）。GoTrue 會再驗一次並去掉 +。 */
export function normalizePhone(value: unknown): string {
  const phone = String(value ?? "").replace(/[\s-]/g, "");
  if (!/^\+?[1-9]\d{7,14}$/.test(phone)) throw new AccountIdentityError("phone_invalid");
  return phone.startsWith("+") ? phone : `+${phone}`;
}

function requirePassword(value: unknown): string {
  const password = String(value ?? "");
  if (!password) throw new AccountIdentityError("password_required");
  return password;
}

function readErrorCode(text: string): string {
  const body = parseJson(text);
  // GoTrue 的 `code` 是 HTTP 狀態數字，錯誤碼在 `error_code`。
  const code = body.error_code ?? (typeof body.code === "string" ? body.code : "");
  return String(code ?? "").trim();
}

function parseJson(text: string): Record<string, unknown> {
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  } catch (_) {
    return {};
  }
}

function baseUrl(keys: AccountIdentityKeys): string {
  return keys.supabaseUrl.replace(/\/+$/, "");
}

/**
 * 用 access token 向 GoTrue 查呼叫者。查不到（過期、被登出）丟 session_invalid。
 * 只認 Authorization header：body 裡有密碼，不拿 body 當登入 token 來源。
 */
export async function requireCaller(
  req: Request,
  keys: AccountIdentityKeys,
  fetchImpl: typeof fetch = fetch,
): Promise<Caller> {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!token) throw new AccountIdentityError("session_invalid", 401);
  const response = await fetchImpl(`${baseUrl(keys)}/auth/v1/user`, {
    headers: { apikey: keys.supabaseAnonKey, Authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw new AccountIdentityError("session_invalid", 401);
  const user = parseJson(await response.text());
  const id = String(user.id ?? "").trim();
  if (!id) throw new AccountIdentityError("session_invalid", 401);
  const text = (v: unknown) => {
    const t = String(v ?? "").trim();
    return t ? t : null;
  };
  setRequestUser(id);
  return { id, email: text(user.email), phone: text(user.phone), token };
}
