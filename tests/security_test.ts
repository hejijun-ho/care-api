// 共用安全層（server-security-hardening-001，src/_shared/security）。跑法：npm run test:security
//
// 不連網、不連資料庫。
import assert from "node:assert/strict";
import { test } from "node:test";
import { Readable } from "node:stream";

import {
  bodyTooLargeResponse,
  describeBodyLimit,
  discardRemainingBody,
  readBodyWithLimit,
  RequestBodyTooLargeError,
  resolveBodyLimit,
} from "../src/_shared/security/body_limit.ts";
import {
  createClientIpResolver,
  isInternalIp,
  parseIpAllowlist,
  resolveProxyPeerIp,
} from "../src/_shared/security/client_ip.ts";
import { createCorsPolicy } from "../src/_shared/security/cors_policy.ts";
import { createHttpGuard, type GuardRequest } from "../src/_shared/security/http_guard.ts";
import { secretsEqual } from "../src/_shared/security/internal_access.ts";
import { formatJsonLine, installLogger } from "../src/_shared/security/logger.ts";
import {
  runWithRequestContext,
  setRequestUser,
  type RequestContext,
} from "../src/_shared/security/request_context.ts";
import { hasInternalCredential, internalCallerKind } from "../src/_shared_care/internal_auth.ts";
import { INTERNAL_FUNCTIONS, RATE_LIMIT_RULES } from "../src/_shared_care/rate_limit_rules.ts";

function jwtWithSub(sub: string): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "HS256" })}.${part({ sub })}.signature`;
}

function request(
  overrides: Partial<Omit<GuardRequest, "headers">> & {
    headers?: Partial<GuardRequest["headers"]>;
  } = {},
): GuardRequest {
  const functionName = overrides.functionName === undefined ? "translate" : overrides.functionName;
  return {
    method: "POST",
    path: `/functions/v1/${functionName ?? ""}`,
    functionName,
    ip: "203.0.113.10",
    ...overrides,
    headers: {
      origin: null,
      authorization: null,
      requestId: null,
      accessControlRequestMethod: null,
      userAgent: null,
      deviceId: null,
      internalSecret: null,
      ...overrides.headers,
    },
  };
}

const ok = async () =>
  new Response(JSON.stringify({ ok: true }), {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "authorization",
    },
  });

function guardWith(env: Record<string, string>) {
  return createHttpGuard({ rules: RATE_LIMIT_RULES, internalFunctions: INTERNAL_FUNCTIONS, env });
}

test("來源 IP：只採信本機 Caddy 寫的最後一個 X-Forwarded-For；CDN 標頭只在連線來自 CDN 時採信", () => {
  assert.equal(resolveProxyPeerIp("127.0.0.1", "203.0.113.10"), "203.0.113.10");
  assert.equal(
    resolveProxyPeerIp("::ffff:127.0.0.1", "198.51.100.5, 203.0.113.10"),
    "203.0.113.10",
  );
  assert.equal(resolveProxyPeerIp("127.0.0.1", undefined), "127.0.0.1", "同主機直接呼叫");
  assert.equal(resolveProxyPeerIp("127.0.0.1", "not-an-ip"), "127.0.0.1");
  assert.equal(
    resolveProxyPeerIp("198.51.100.99", "203.0.113.10"),
    "198.51.100.99",
    "連線來自公開 IP 時不採信標頭",
  );
  assert.equal(resolveProxyPeerIp("172.18.0.1", "203.0.113.10"), "203.0.113.10", "Docker bridge");
  assert.equal(resolveProxyPeerIp("172.18.0.5", undefined), "172.18.0.5", "同一個 Docker 網路");
  assert.deepEqual(
    [
      "127.0.0.1",
      "::1",
      "10.1.2.3",
      "172.31.0.9",
      "192.168.0.1",
      "fd00::1",
      "172.32.0.1",
      "8.8.8.8",
    ].map(isInternalIp),
    [true, true, true, true, true, true, false, false],
  );

  const cloudflare = "104.21.0.147";
  const resolver = createClientIpResolver({});
  assert.equal(
    resolver.resolve("127.0.0.1", {
      "x-forwarded-for": cloudflare,
      "cf-connecting-ip": "203.0.113.10",
    }),
    "203.0.113.10",
    "經 Cloudflare 進來：用 cf-connecting-ip",
  );
  assert.equal(
    resolver.resolve("127.0.0.1", {
      "x-forwarded-for": "198.51.100.7",
      "cf-connecting-ip": "203.0.113.10",
    }),
    "198.51.100.7",
    "繞過 CDN 直接打主機、自己塞 cf-connecting-ip：不採信",
  );
  assert.equal(
    resolver.resolve("127.0.0.1", { "x-forwarded-for": cloudflare, "cf-connecting-ip": "垃圾" }),
    cloudflare,
  );
  assert.equal(resolver.resolve("127.0.0.1", { "cf-connecting-ip": "203.0.113.10" }), "127.0.0.1");
  assert.equal(
    resolver.resolve("127.0.0.1", {
      "x-forwarded-for": cloudflare,
      "cf-connecting-ip": "127.0.0.1",
    }),
    cloudflare,
    "CDN 標頭寫本機位址：不採信",
  );
  assert.equal(
    resolver.resolve("172.18.0.1", {
      "x-forwarded-for": "2606:4700::1",
      "cf-connecting-ip": "2001:db8::5",
    }),
    "2001:db8::5",
    "IPv6",
  );

  const off = createClientIpResolver({ CLIENT_IP_HEADER: "none" });
  assert.equal(
    off.resolve("127.0.0.1", { "x-forwarded-for": cloudflare, "cf-connecting-ip": "203.0.113.10" }),
    cloudflare,
  );
  const custom = createClientIpResolver({
    CLIENT_IP_HEADER: "X-Real-Client",
    TRUSTED_CDN_IPS: "198.51.100.0/24",
  });
  assert.equal(
    custom.resolve("127.0.0.1", {
      "x-forwarded-for": "198.51.100.7",
      "x-real-client": "203.0.113.10",
    }),
    "203.0.113.10",
  );

  const list = parseIpAllowlist("203.0.113.10, 198.51.100.0/24 2001:db8::/32, nope, 1.2.3.4/99");
  assert.equal(list.contains("203.0.113.10"), true);
  assert.equal(list.contains("::ffff:198.51.100.77"), true);
  assert.equal(list.contains("2001:db8::1"), true);
  assert.equal(list.contains("203.0.113.11"), false);
  assert.deepEqual(list.invalid, ["nope", "1.2.3.4/99"]);
});

test("全部沒設：不擋、不動 CORS 標頭，只多 X-Request-Id", async () => {
  const guard = guardWith({});
  const res = await guard.handle(request({ headers: { origin: "https://evil.example" } }), ok);

  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  assert.match(res.headers.get("x-request-id") ?? "", /^[0-9a-f-]{36}$/);
  assert.deepEqual(await res.json(), { ok: true });

  for (let i = 0; i < 30; i += 1) {
    const again = await guard.handle(request({ functionName: "delete-account" }), ok);
    assert.equal(again.status, 200, "頻率限制總開關沒開");
  }
});

test("CORS 白名單：名單上的來源回該來源；名單外不回標頭、預檢 403", async () => {
  const guard = guardWith({
    CORS_ALLOWED_ORIGINS: "https://care-matching.com, https://ad.care-matching.com/",
  });

  const allowed = await guard.handle(
    request({ headers: { origin: "https://care-matching.com" } }),
    ok,
  );
  assert.equal(allowed.headers.get("access-control-allow-origin"), "https://care-matching.com");
  assert.equal(allowed.headers.get("vary"), "Origin");
  assert.equal(allowed.headers.get("access-control-allow-headers"), "authorization");

  const viaTrailingSlashEntry = await guard.handle(
    request({ headers: { origin: "https://ad.care-matching.com" } }),
    ok,
  );
  assert.equal(
    viaTrailingSlashEntry.headers.get("access-control-allow-origin"),
    "https://ad.care-matching.com",
  );

  for (const origin of ["https://evil.example", "https://care-matching.com.evil.example"]) {
    const rejected = await guard.handle(request({ headers: { origin } }), ok);
    assert.equal(rejected.status, 200, "伺服器照常回應，由瀏覽器擋");
    assert.equal(rejected.headers.get("access-control-allow-origin"), null);
    assert.equal(rejected.headers.get("access-control-allow-headers"), null);
  }

  const noOrigin = await guard.handle(request(), ok);
  assert.equal(noOrigin.status, 200, "App 與後端呼叫不帶 Origin，不受影響");
  assert.equal(noOrigin.headers.get("access-control-allow-origin"), null);

  let ran = false;
  const preflight = await guard.handle(
    request({
      method: "OPTIONS",
      headers: { origin: "https://evil.example", accessControlRequestMethod: "POST" },
    }),
    async () => {
      ran = true;
      return new Response("ok");
    },
  );
  assert.equal(preflight.status, 403);
  assert.equal(ran, false, "被拒絕的預檢不會進到 handler");

  const policy = createCorsPolicy({ CORS_ALLOWED_ORIGINS: "*" });
  assert.equal(policy.active, false);
});

test("頻率限制：帳號類依帳號擋，換帳號不受影響；回 429 與 Retry-After", async () => {
  const guard = guardWith({
    SECURITY_RATE_LIMIT_ENABLED: "true",
    RATE_LIMIT_ACCOUNT_PER_ACCOUNT: "3",
  });
  const as = (sub: string, ip = "203.0.113.10") =>
    request({
      functionName: "care-account-identity",
      ip,
      headers: { authorization: `Bearer ${jwtWithSub(sub)}` },
    });

  for (let i = 0; i < 3; i += 1) assert.equal((await guard.handle(as("user-a"), ok)).status, 200);

  let ran = false;
  const blocked = await guard.handle(as("user-a", "198.51.100.7"), async () => {
    ran = true;
    return new Response("ok");
  });
  assert.equal(blocked.status, 429, "換 IP 也擋：是同一個帳號");
  assert.equal(ran, false);
  assert.ok(Number(blocked.headers.get("retry-after")) >= 1);
  const body = (await blocked.json()) as { code: string; retryAfterSeconds: number };
  assert.equal(body.code, "RATE_LIMITED");
  assert.ok(body.retryAfterSeconds >= 1);

  assert.equal((await guard.handle(as("user-b"), ok)).status, 200);
  guard.limiter.store.stop();
});

test("頻率限制：每個來源 IP 的總量；同主機的呼叫不受 IP 限制；其他 API 不吃帳號類的上限", async () => {
  const guard = guardWith({
    SECURITY_RATE_LIMIT_ENABLED: "true",
    RATE_LIMIT_GLOBAL_PER_IP: "5",
    RATE_LIMIT_REDEEM_PER_ACCOUNT: "1",
  });

  for (let i = 0; i < 5; i += 1) assert.equal((await guard.handle(request(), ok)).status, 200);
  assert.equal((await guard.handle(request(), ok)).status, 429);
  assert.equal((await guard.handle(request({ ip: "198.51.100.7" }), ok)).status, 200, "別的 IP");

  for (let i = 0; i < 20; i += 1) {
    assert.equal((await guard.handle(request({ ip: "127.0.0.1" }), ok)).status, 200);
  }

  const redeem = (sub: string) =>
    request({
      functionName: "care-subscription-code-redeem",
      ip: "192.0.2.50",
      headers: { authorization: `Bearer ${jwtWithSub(sub)}` },
    });
  assert.equal((await guard.handle(redeem("user-c"), ok)).status, 200);
  assert.equal((await guard.handle(redeem("user-c"), ok)).status, 429);
  assert.equal((await guard.handle(redeem("user-d"), ok)).status, 200);

  const cronSecret = request({
    functionName: "care-subscription-code-redeem",
    ip: "192.0.2.52",
    headers: { authorization: "Bearer some-backend-secret" },
  });
  for (let i = 0; i < 3; i += 1) {
    assert.equal(
      (await guard.handle(cronSecret, ok)).status,
      200,
      "不是 JWT 的 token 不當成帳號分桶",
    );
  }

  const bypass = createHttpGuard({
    rules: RATE_LIMIT_RULES,
    env: { SECURITY_RATE_LIMIT_ENABLED: "true", RATE_LIMIT_GLOBAL_PER_IP: "1" },
    bypassRateLimit: (req) => req.headers.internalSecret === "valid",
  });
  for (let i = 0; i < 3; i += 1) {
    assert.equal(
      (await bypass.handle(request({ headers: { internalSecret: "valid" } }), ok)).status,
      200,
      "帶有效內部密碼的後端呼叫不限制",
    );
  }
  assert.equal(
    (await bypass.handle(request({ headers: { internalSecret: "x" } }), ok)).status,
    200,
  );
  assert.equal(
    (await bypass.handle(request({ headers: { internalSecret: "x" } }), ok)).status,
    429,
  );
  bypass.limiter.store.stop();

  const anonKeyOnly = request({
    functionName: "care-subscription-code-redeem",
    ip: "192.0.2.51",
    headers: { authorization: `Bearer ${Buffer.from("{}").toString("base64url")}.e30.sig` },
  });
  for (let i = 0; i < 3; i += 1) {
    assert.equal(
      (await guard.handle(anonKeyOnly, ok)).status,
      200,
      "沒有 sub 的 JWT（anon 金鑰）是所有人共用的，不當成帳號分桶",
    );
  }
  guard.limiter.store.stop();
});

test("內部端點：設了 INTERNAL_ALLOWED_IPS 只收本機與名單上的來源", async () => {
  const guard = guardWith({ INTERNAL_ALLOWED_IPS: "203.0.113.0/24" });
  const internal = (ip: string) =>
    request({ functionName: "care-ecpay-admin-subscription-cancel", ip });

  assert.equal((await guard.handle(internal("203.0.113.10"), ok)).status, 200);
  assert.equal((await guard.handle(internal("127.0.0.1"), ok)).status, 200);
  assert.equal((await guard.handle(internal("172.18.0.5"), ok)).status, 200, "內部網段");
  assert.equal((await guard.handle(internal("198.51.100.7"), ok)).status, 403);
  assert.equal(
    (await guard.handle(request({ ip: "198.51.100.7" }), ok)).status,
    200,
    "一般端點不受這份名單影響",
  );

  const open = guardWith({});
  assert.equal((await open.handle(internal("198.51.100.7"), ok)).status, 200, "沒設就不限制");
});

test("內部端點的認證：專用密碼優先；舊的 service_role key Bearer 暫時仍收；其他一律拒絕", () => {
  const previous = process.env.CARE_INTERNAL_SECRET;
  process.env.CARE_INTERNAL_SECRET = "job-secret-value";
  const call = (headers: Record<string, string>) =>
    internalCallerKind(
      new Request("https://api.test/x", { method: "POST", headers }),
      "service-key",
    );

  try {
    assert.equal(call({ "x-care-internal-secret": "job-secret-value" }), "internal-secret");
    assert.equal(call({ Authorization: "Bearer service-key" }), "service-role-key");
    assert.equal(call({ "x-care-internal-secret": "wrong" }), null);
    assert.equal(call({ Authorization: "Bearer service-kex" }), null);
    assert.equal(call({ Authorization: "Bearer " }), null);
    assert.equal(call({}), null);
  } finally {
    if (previous === undefined) delete process.env.CARE_INTERNAL_SECRET;
    else process.env.CARE_INTERNAL_SECRET = previous;
  }

  const previousKeys = [process.env.CARE_INTERNAL_SECRET, process.env.SUPABASE_SERVICE_ROLE_KEY];
  process.env.CARE_INTERNAL_SECRET = "job-secret-value";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
  try {
    const has = (authorization: string | null, internalSecret: string | null) =>
      hasInternalCredential({ authorization, internalSecret });
    assert.equal(has(null, "job-secret-value"), true);
    assert.equal(has("Bearer service-key", null), true);
    process.env.CRON_PUSH_SECRET = "cron-secret-value";
    assert.equal(has("Bearer cron-secret-value", null), true, "pg_cron 排程推播用的密碼");
    delete process.env.CRON_PUSH_SECRET;
    assert.equal(has("Bearer cron-secret-value", null), false);
    assert.equal(has("Bearer user-token", "wrong"), false);
    assert.equal(has(null, null), false);
    delete process.env.CARE_INTERNAL_SECRET;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    assert.equal(has("Bearer ", ""), false, "沒設密碼時空值不算通過");
  } finally {
    for (const [index, name] of ["CARE_INTERNAL_SECRET", "SUPABASE_SERVICE_ROLE_KEY"].entries()) {
      if (previousKeys[index] === undefined) delete process.env[name];
      else process.env[name] = previousKeys[index];
    }
  }

  assert.equal(secretsEqual("", ""), false, "空字串不算相等");
  assert.equal(secretsEqual("a", "ab"), false);
});

test("紀錄：json 格式每行一筆，固定欄位，請求裡自動帶 requestId／ip／userId／function", async () => {
  const out: string[] = [];
  const err: string[] = [];
  const format = installLogger({
    service: "care-api",
    env: { LOG_FORMAT: "json", ENVIRONMENT: "staging" },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  assert.equal(format, "json");

  const context: RequestContext = {
    requestId: "req-12345678",
    ip: "203.0.113.10",
    method: "POST",
    path: "/functions/v1/translate",
    functionName: "translate",
    userId: null,
    userIdUnverified: "claimed-sub",
    deviceId: null,
  };

  runWithRequestContext(context, () => {
    console.log("還沒驗證", { a: 1 });
    setRequestUser("user-42");
    console.error("出錯了\n第二行", new Error("boom"));
  });
  console.warn("不在請求裡");

  const records = [...out, ...err].map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(records.length, 3, "訊息含換行也只佔一行");
  for (const record of records) {
    assert.deepEqual(Object.keys(record).slice(0, 10), [
      "ts",
      "level",
      "service",
      "env",
      "msg",
      "requestId",
      "ip",
      "userId",
      "deviceId",
      "function",
    ]);
    assert.match(String(record.ts), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.equal(record.service, "care-api");
    assert.equal(record.env, "staging");
  }

  const [before, failed, outside] = records;
  assert.equal(before.msg, "還沒驗證 { a: 1 }");
  assert.deepEqual(
    [before.requestId, before.ip, before.userId, before.userIdUnverified, before.function],
    ["req-12345678", "203.0.113.10", null, "claimed-sub", "translate"],
  );
  assert.equal(failed.level, "error");
  assert.equal(failed.userId, "user-42");
  assert.equal(failed.userIdUnverified, undefined, "已有驗證過的身分就不記未驗證的 sub");
  assert.match(String(failed.msg), /^出錯了\n第二行 Error: boom/);
  assert.deepEqual(
    [outside.level, outside.requestId, outside.ip, outside.userId],
    ["warn", null, null, null],
  );

  const extra = JSON.parse(
    formatJsonLine("info", "x", { event: "http_request", ip: "覆蓋不了" }),
  ) as {
    event: string;
    ip: unknown;
  };
  assert.deepEqual([extra.event, extra.ip], ["http_request", null]);

  // 存取紀錄：json 格式時每個請求一筆，路徑不含 query。
  out.length = 0;
  err.length = 0;
  const guard = guardWith({ SECURITY_RATE_LIMIT_ENABLED: "true", RATE_LIMIT_GLOBAL_PER_IP: "1" });
  await guard.handle(
    request({ headers: { authorization: `Bearer ${jwtWithSub("u1")}` } }),
    async () => {
      setRequestUser("user-42");
      return new Response("ok");
    },
  );
  await guard.handle(request(), ok);
  guard.limiter.store.stop();

  const access = [...out, ...err]
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((record) => record.event === "http_request");
  assert.deepEqual(
    access.map((record) => [record.level, record.status, record.path, record.userId, record.ip]),
    [
      ["info", 200, "/functions/v1/translate", "user-42", "203.0.113.10"],
      ["warn", 429, "/functions/v1/translate", null, "203.0.113.10"],
    ],
  );
  assert.ok(err.some((line) => JSON.parse(line).event === "rate_limited"));
});

// ── 請求內容大小上限（body_limit.ts） ─────────────────────────────────────────────

function fakeRequest(
  chunks: Array<string | Buffer>,
  options: { method?: string; contentLength?: number | string } = {},
) {
  const stream = Readable.from(chunks, { objectMode: false }) as Readable & {
    method?: string;
    headers: Record<string, string>;
  };
  stream.method = options.method ?? "POST";
  stream.headers =
    options.contentLength === undefined ? {} : { "content-length": String(options.contentLength) };
  return stream;
}

test("body limit：MAX_REQUEST_BODY_BYTES 沒設或不合法＝不限制", () => {
  for (const value of [
    undefined,
    "",
    "  ",
    "abc",
    "-5",
    "0",
    "1.5",
    "1e6",
    "99999999999999999999",
  ]) {
    assert.equal(resolveBodyLimit({ MAX_REQUEST_BODY_BYTES: value }), null, String(value));
  }
  assert.equal(resolveBodyLimit({ MAX_REQUEST_BODY_BYTES: " 1048576 " }), 1048576);
});

test("body limit：沒設上限時照原本讀完整個內容；GET 不讀", async () => {
  const big = "a".repeat(300_000);
  const body = await readBodyWithLimit(fakeRequest([big, big]), null);
  assert.equal(body?.length, 600_000);
  assert.equal(await readBodyWithLimit(fakeRequest(["x"], { method: "GET" }), 10), undefined);
  assert.equal(await readBodyWithLimit(fakeRequest([]), 10), undefined);
});

test("body limit：上限以內（含剛好等於）通過", async () => {
  const body = await readBodyWithLimit(fakeRequest(["12345", "67890"], { contentLength: 10 }), 10);
  assert.equal(body?.toString(), "1234567890");
});

test("body limit：Content-Length 超過上限時不讀內容就拒絕", async () => {
  const req = fakeRequest(["a".repeat(100)], { contentLength: 100 });
  await assert.rejects(readBodyWithLimit(req, 99), (error: unknown) => {
    assert.ok(error instanceof RequestBodyTooLargeError);
    assert.equal(error.limit, 99);
    return true;
  });
  assert.equal(req.readableFlowing, null, "內容不應該被讀取");
});

test("body limit：沒有 Content-Length（chunked）邊讀邊數，超過就拒絕，之後的內容只丟棄", async () => {
  const req = fakeRequest(["a".repeat(60), "b".repeat(60), "c".repeat(60), "d".repeat(60)]);
  await assert.rejects(readBodyWithLimit(req, 100), RequestBodyTooLargeError);
  // 串流沒有被中斷：剩下的內容被讀掉丟棄，正常結束。
  if (!req.readableEnded) await new Promise<void>((resolve) => req.once("end", () => resolve()));
  assert.equal(req.readableEnded, true);
});

test("body limit：實際收到的位元組數超過上限就擋，不管 Content-Length 寫多少", async () => {
  const req = fakeRequest(["a".repeat(500)], { contentLength: 5 });
  await assert.rejects(readBodyWithLimit(req, 100), RequestBodyTooLargeError);
});

test("body limit：對方中途斷線時回報錯誤，不會一直等", async () => {
  const req = new Readable({ read() {} }) as Readable & {
    method?: string;
    headers: Record<string, string>;
  };
  req.method = "POST";
  req.headers = {};
  const pending = readBodyWithLimit(req, 100);
  req.push("abc");
  req.destroy();
  await assert.rejects(pending, /aborted/);
});

test("body limit：413 的回應內容；回應後剩下的內容被丟棄，逾時才斷線", async () => {
  const response = bodyTooLargeResponse(1234);
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), {
    success: false,
    error: "Request body too large",
    code: "PAYLOAD_TOO_LARGE",
    maxBytes: 1234,
  });

  const finished = fakeRequest(["a".repeat(50)]);
  discardRemainingBody(finished, 20);
  await new Promise<void>((resolve) => finished.once("close", () => resolve()));
  assert.equal(finished.readableEnded, true, "送得完的請求是讀完才關，不是被中斷");

  const stuck = new Readable({ read() {} });
  discardRemainingBody(stuck, 20);
  await new Promise<void>((resolve) => stuck.once("close", () => resolve()));
  assert.equal(stuck.destroyed, true, "一直不送完的請求在逾時後被斷線");
});

test("body limit：呼叫時請求已經斷線或已經讀完，不會一直等", async () => {
  const gone = fakeRequest(["abc"]);
  gone.destroy();
  await new Promise<void>((resolve) => gone.once("close", () => resolve()));
  await assert.rejects(readBodyWithLimit(gone, null), /aborted/);

  const consumed = fakeRequest(["abc"]);
  assert.equal((await readBodyWithLimit(consumed, null))?.toString(), "abc");
  assert.equal(await readBodyWithLimit(consumed, null), undefined);
});

test("body limit：啟動訊息分得出沒設、設錯與有設", () => {
  assert.match(describeBodyLimit(null, {}), /未設定/);
  assert.match(describeBodyLimit(null, { MAX_REQUEST_BODY_BYTES: "1MB" }), /「1MB」不是正整數/);
  assert.match(
    describeBodyLimit(1048576, { MAX_REQUEST_BODY_BYTES: "1048576" }),
    /上限 1048576 bytes/,
  );
});
