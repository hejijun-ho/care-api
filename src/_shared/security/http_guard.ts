// server.ts 用的安全層入口（server-security-hardening-001）：把請求 context、CORS 白名單、內部端點的來源限制、
// 頻率限制、存取紀錄串在一起。說明見同目錄 README.md。
import { createCorsPolicy } from "./cors_policy.ts";
import { createInternalAccess } from "./internal_access.ts";
import { logEvent, logFormat } from "./logger.ts";
import { createRateLimiter, type RateLimitRule, type RateLimitStore } from "./rate_limit.ts";
import {
  accountBucketKey,
  getRequestContext,
  newRequestId,
  readUnverifiedTokenSubject,
  runWithRequestContext,
  type RequestContext,
} from "./request_context.ts";

export type GuardRequest = {
  method: string;
  /** 不含 query 的路徑。 */
  path: string;
  functionName: string | null;
  ip: string | null;
  headers: {
    origin: string | null;
    authorization: string | null;
    requestId: string | null;
    accessControlRequestMethod: string | null;
    userAgent: string | null;
    deviceId: string | null;
    /** 後端對後端的密碼標頭（x-haiglobals-job-secret）。 */
    internalSecret: string | null;
  };
};

function json(payload: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

function accessLogEnabled(env: NodeJS.ProcessEnv): boolean {
  const flag = String(env.HTTP_ACCESS_LOG ?? "")
    .trim()
    .toLowerCase();
  if (flag === "true") return true;
  if (flag === "false") return false;
  return logFormat() === "json";
}

export function createHttpGuard(options: {
  rules: readonly RateLimitRule[];
  internalFunctions?: readonly string[];
  /**
   * 回 true 的請求不做頻率限制：帶著有效內部密碼的後端呼叫（排程一次送一批是正常的）。
   * 由各專案提供，這裡不認識任何密碼。
   */
  bypassRateLimit?: (request: GuardRequest) => boolean;
  env?: NodeJS.ProcessEnv;
  store?: RateLimitStore;
}) {
  const env = options.env ?? process.env;
  const cors = createCorsPolicy(env);
  const limiter = createRateLimiter({ rules: options.rules, env, store: options.store });
  const internal = createInternalAccess({
    internalFunctions: options.internalFunctions ?? [],
    env,
  });
  const logAccess = accessLogEnabled(env);
  const rejectedOrigins = new Set<string>();

  function precheck(request: GuardRequest): Response | null {
    const { origin } = request.headers;

    if (cors.active && origin && !cors.isAllowed(origin)) {
      // 同一個被拒絕的來源只記一次，避免紀錄被灌爆。
      const key = origin.slice(0, 200);
      if (rejectedOrigins.size < 500 && !rejectedOrigins.has(key)) {
        rejectedOrigins.add(key);
        logEvent("warn", `CORS：來源不在白名單 | origin=${key}`, {
          event: "cors_origin_rejected",
          origin: key,
        });
      }
    }

    const preflight = cors.rejectPreflight({
      method: request.method,
      origin,
      requestMethod: request.headers.accessControlRequestMethod,
    });
    if (preflight) return preflight;

    if (!request.functionName) return null;

    if (internal.denies(request.functionName, request.ip)) {
      logEvent("warn", `內部端點：來源 IP 不在允許名單 | function=${request.functionName}`, {
        event: "internal_access_denied",
        reason: "ip_not_allowed",
      });
      return json({ ok: false, success: false, error: "forbidden" }, 403);
    }

    if (limiter.enabled && options.bypassRateLimit?.(request)) return null;

    const verdict = limiter.check({
      functionName: request.functionName,
      method: request.method,
      ip: request.ip,
      account: accountBucketKey(request.headers.authorization),
      device: getRequestContext()?.deviceId ?? null,
    });
    if (!verdict) return null;

    // 每個桶在超過上限後只記前幾次與之後每 50 次，避免攻擊流量把紀錄灌爆。
    const over = verdict.count - verdict.limit;
    if (over <= 3 || over % 50 === 0) {
      logEvent(
        "warn",
        `頻率限制：已擋下 | 規則=${verdict.rule} 維度=${verdict.dimension} 上限=${verdict.limit} 次數=${verdict.count}`,
        {
          event: "rate_limited",
          rule: verdict.rule,
          dimension: verdict.dimension,
          limit: verdict.limit,
          count: verdict.count,
          method: request.method,
          path: request.path,
        },
      );
    }

    return json(
      {
        ok: false,
        success: false,
        code: "RATE_LIMITED",
        error: "Too many requests",
        message: "操作太頻繁，請稍後再試",
        retryAfterSeconds: verdict.retryAfterSeconds,
      },
      429,
      { "Retry-After": String(verdict.retryAfterSeconds) },
    );
  }

  /**
   * 包住一個請求的處理：建立 context → 預檢／來源限制／頻率限制 → 執行 run → 改寫 CORS 標頭、加 X-Request-Id → 記存取紀錄。
   * run 丟例外時照樣記一筆 500 的存取紀錄，再把例外往外丟（由 server.ts 原本的 catch 回 500）。
   */
  async function handle(request: GuardRequest, run: () => Promise<Response>): Promise<Response> {
    const context: RequestContext = {
      requestId: newRequestId(request.headers.requestId),
      ip: request.ip,
      method: request.method,
      path: request.path,
      functionName: request.functionName,
      userId: null,
      userIdUnverified: readUnverifiedTokenSubject(request.headers.authorization),
      deviceId: null,
    };
    if (request.headers.deviceId && /^[A-Za-z0-9_.:-]{4,128}$/.test(request.headers.deviceId)) {
      context.deviceId = request.headers.deviceId;
    }

    return await runWithRequestContext(context, async () => {
      const startedAt = process.hrtime.bigint();
      const record = (status: number) => {
        if (!logAccess) return;
        const durationMs = Number((process.hrtime.bigint() - startedAt) / 1_000_000n);
        const level = status >= 500 ? "error" : [401, 403, 429].includes(status) ? "warn" : "info";
        logEvent(level, `HTTP ${request.method} ${request.path} ${status} ${durationMs}ms`, {
          event: "http_request",
          method: request.method,
          path: request.path,
          status,
          durationMs,
          userAgent: request.headers.userAgent?.slice(0, 200) || null,
        });
      };

      let response: Response;
      try {
        response = precheck(request) ?? (await run());
      } catch (error) {
        record(500);
        throw error;
      }

      const headers = new Headers(response.headers);
      cors.apply(request.headers.origin, headers);
      headers.set("X-Request-Id", context.requestId);
      record(response.status);

      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    });
  }

  function describe(): string[] {
    return [
      cors.describe(),
      `頻率限制：${limiter.enabled ? "已啟用" : "未啟用（SECURITY_RATE_LIMIT_ENABLED 不是 true）"}`,
      internal.describe(),
      `紀錄格式：${logFormat()}`,
    ];
  }

  return { handle, describe, cors, limiter, internal };
}
