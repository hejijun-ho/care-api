/**
 * care-account-identity 的離線單元測試（假的 GoTrue，不連網）。
 *
 * 釘住共用 GoTrue 的安全規則（同 haiglobals-api，haiglobals-docs modules/75）：
 *   - 轉送 PUT /auth/v1/user 帶 service_role apikey＋使用者自己的 token
 *   - 改 Email／手機／密碼要先驗目前密碼；驗密碼的請求帶 service_role（Turnstile 不擋）
 *   - 忘記密碼只准驗證碼登入 10 分鐘內
 *   - profile.update 只動 name／contact_email
 *
 * 跑法（在 care-api 目錄）：npx tsx tests/account_identity_test.ts
 */
import { Buffer } from "node:buffer";
import {
  AccountIdentityError,
  PasswordAttemptLimiter,
  requireCaller,
  runAccountIdentityAction,
  type Caller,
} from "../src/_shared_care/account_identity.ts";

let failures = 0;
function check(name: string, actual: unknown, expected: unknown): void {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  if (!ok) {
    console.log(`      實際: ${JSON.stringify(actual)}`);
    console.log(`      預期: ${JSON.stringify(expected)}`);
  }
}

const KEYS = {
  supabaseUrl: "https://gotrue.test",
  supabaseAnonKey: "ANON",
  supabaseServiceRoleKey: "SERVICE",
};
const NOW = 1_800_000_000;
const jwt = (claims: Record<string, unknown>) =>
  `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
const USER_ID = "11111111-1111-4111-8111-111111111111";

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };
function fakeGoTrue(
  opts: { password?: string; putError?: { status: number; error_code: string } } = {},
) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
    const u = String(url);
    const headers = (init.headers ?? {}) as Record<string, string>;
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url: u, method: init.method ?? "GET", headers, body });
    const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status });
    if (u.endsWith("/auth/v1/user") && (init.method ?? "GET") === "GET") {
      return headers.Authorization === "Bearer good-token"
        ? json(200, { id: USER_ID, email: "amy@care.test", phone: "886912345678" })
        : json(401, { msg: "invalid" });
    }
    if (u.includes("/auth/v1/token")) {
      if (body.password === (opts.password ?? "right")) {
        return json(200, { access_token: "temp-token", user: { id: USER_ID } });
      }
      return json(400, { error_code: "invalid_credentials" });
    }
    if (u.endsWith("/auth/v1/user") && init.method === "PUT") {
      if (opts.putError)
        return json(opts.putError.status, { error_code: opts.putError.error_code });
      return json(200, { id: USER_ID });
    }
    if (u.includes("/auth/v1/logout")) return new Response(null, { status: 204 });
    return json(404, {});
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const caller = (token = "good-token"): Caller => ({
  id: USER_ID,
  email: "amy@care.test",
  phone: null,
  token,
});
async function run(
  body: Record<string, unknown>,
  g = fakeGoTrue(),
  c = caller(),
  limiter = new PasswordAttemptLimiter(),
) {
  try {
    await runAccountIdentityAction(KEYS, c, body, {
      fetchImpl: g.fetchImpl,
      nowSeconds: () => NOW,
      limiter,
    });
    return "ok";
  } catch (e) {
    return e instanceof AccountIdentityError ? `${e.status}:${e.code}` : `throw:${String(e)}`;
  }
}

// ── 呼叫者 ────────────────────────────────────────────────────────────────
{
  const g = fakeGoTrue();
  const req = (auth?: string) =>
    new Request("https://api.test/care-account-identity", {
      headers: auth ? { Authorization: auth } : {},
    });
  const ok = await requireCaller(req("Bearer good-token"), KEYS, g.fetchImpl);
  check(
    "用 token 查出呼叫者",
    [ok.id, ok.email, ok.phone],
    [USER_ID, "amy@care.test", "886912345678"],
  );
  const bad = await requireCaller(req("Bearer bad"), KEYS, g.fetchImpl).catch((e) => e.code);
  check("token 無效 → session_invalid", bad, "session_invalid");
  const none = await requireCaller(req(), KEYS, g.fetchImpl).catch((e) => e.code);
  check("沒有 token → session_invalid", none, "session_invalid");
}

// ── 改 Email：先驗目前密碼，再帶 service_role apikey 轉送 ────────────────
{
  const g = fakeGoTrue();
  check(
    "改 Email 成功",
    await run({ action: "email.change", email: " New@Care.Test ", current_password: "right" }, g),
    "ok",
  );
  const verify = g.calls.find((c) => c.url.includes("/token"))!;
  check(
    "驗密碼：anon apikey＋service_role Authorization（Turnstile 不擋）",
    [verify.headers.apikey, verify.headers.Authorization],
    ["ANON", "Bearer SERVICE"],
  );
  check(
    "驗密碼用的暫時 session 立刻登出",
    g.calls.some(
      (c) =>
        c.url.includes("logout?scope=local") && c.headers.Authorization === "Bearer temp-token",
    ),
    true,
  );
  const put = g.calls.find((c) => c.method === "PUT")!;
  check(
    "轉送：service_role apikey＋使用者自己的 token",
    [put.headers.apikey, put.headers.Authorization],
    ["SERVICE", "Bearer good-token"],
  );
  check("Email 轉小寫、去空白", put.body, { email: "new@care.test" });
}
check(
  "改 Email 沒給目前密碼 → 擋",
  await run({ action: "email.change", email: "a@b.co" }),
  "400:current_password_required",
);
check(
  "改手機密碼錯 → current_password_invalid",
  await run({ action: "phone.change", phone: "+886912000111", current_password: "wrong" }),
  "400:current_password_invalid",
);
{
  const limiter = new PasswordAttemptLimiter();
  for (let i = 0; i < 5; i += 1)
    await run(
      { action: "phone.change", phone: "+886912000111", current_password: "wrong" },
      fakeGoTrue(),
      caller(),
      limiter,
    );
  check(
    "15 分鐘內錯 5 次 → 429",
    await run(
      { action: "phone.change", phone: "+886912000111", current_password: "right" },
      fakeGoTrue(),
      caller(),
      limiter,
    ),
    "429:current_password_too_many_attempts",
  );
}
check(
  "手機格式錯 → phone_invalid",
  await run({ action: "phone.change", phone: "0912", current_password: "right" }),
  "400:phone_invalid",
);
check(
  "Email 已被使用（GoTrue email_exists）原樣轉回",
  await run(
    { action: "email.change", email: "x@y.co", current_password: "right" },
    fakeGoTrue({ putError: { status: 422, error_code: "email_exists" } }),
  ),
  "400:email_exists",
);

// ── 改密碼：成功後登出其他裝置 ────────────────────────────────────────────
{
  const g = fakeGoTrue();
  check(
    "改密碼成功",
    await run({ action: "password.change", password: "newpass1", current_password: "right" }, g),
    "ok",
  );
  check(
    "改密碼後登出其他裝置",
    g.calls.some((c) => c.url.includes("logout?scope=others")),
    true,
  );
}

// ── 忘記密碼：只准驗證碼登入 10 分鐘內 ────────────────────────────────────
check(
  "驗證碼登入 3 分鐘內可重設",
  await run(
    { action: "password.reset", password: "newpass1" },
    fakeGoTrue(),
    caller(jwt({ amr: [{ method: "otp", timestamp: NOW - 180 }] })),
  ),
  "ok",
);
check(
  "驗證碼登入超過 10 分鐘 → 403",
  await run(
    { action: "password.reset", password: "newpass1" },
    fakeGoTrue(),
    caller(jwt({ amr: [{ method: "otp", timestamp: NOW - 700 }] })),
  ),
  "403:password_reset_not_allowed",
);
check(
  "密碼登入的 session 不能用重設 → 403",
  await run(
    { action: "password.reset", password: "newpass1" },
    fakeGoTrue(),
    caller(jwt({ amr: [{ method: "password", timestamp: NOW - 10 }] })),
  ),
  "403:password_reset_not_allowed",
);

// ── 姓名與聯絡 email ───────────────────────────────────────────────────────
{
  const g = fakeGoTrue();
  check(
    "profile.update 不用密碼",
    await run(
      { action: "profile.update", name: " 王小美 ", contact_email: "Amy@Care.Test", role: "admin" },
      g,
    ),
    "ok",
  );
  check(
    "只改 name／contact_email（其他欄位不會被帶進 metadata）",
    g.calls.find((c) => c.method === "PUT")!.body,
    { data: { name: "王小美", contact_email: "amy@care.test" } },
  );
}
{
  const g = fakeGoTrue();
  await run({ action: "profile.update", name: "Amy", contact_email: "" }, g);
  check("聯絡 email 清空 → null", g.calls.find((c) => c.method === "PUT")!.body, {
    data: { name: "Amy", contact_email: null },
  });
}
check(
  "什麼都沒給 → nothing_to_update",
  await run({ action: "profile.update" }),
  "400:nothing_to_update",
);
check("不支援的 action", await run({ action: "admin.delete" }), "400:unsupported_action");

console.log(failures === 0 ? "\n全部通過" : `\n${failures} 項失敗`);
process.exit(failures === 0 ? 0 : 1);
