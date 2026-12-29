// API 頻率限制（server-security-hardening-001）：依來源 IP、帳號、裝置分桶的固定視窗（一分鐘）計數。
//
// 計數放在這個 process 的記憶體：pm2 以 fork 模式只跑一個 process，重啟就歸零。
// 之後若改成多個 process，要換成共用的儲存（例如 Redis）才擋得住。
// 這一層擋的是「同一來源短時間大量請求」；各功能自己的業務規則（試錯上限、鎖帳號）不受影響。
import { isInternalIp } from "./client_ip.ts";

const MAX_BUCKETS = 200_000;
const WINDOW_MS = 60_000;

export type RateLimitStore = {
  hit(key: string, windowMs: number): { count: number; resetAt: number };
  size(): number;
  stop(): void;
};

export function createFixedWindowStore(now: () => number = Date.now): RateLimitStore {
  const buckets = new Map<string, { count: number; resetAt: number }>();

  function sweep(): void {
    const current = now();
    for (const [key, bucket] of buckets) {
      if (bucket.resetAt <= current) buckets.delete(key);
    }
  }

  const timer = setInterval(sweep, WINDOW_MS);
  timer.unref?.();

  return {
    hit(key, windowMs) {
      const current = now();
      let bucket = buckets.get(key);

      if (!bucket || bucket.resetAt <= current) {
        // 桶數到上限時先清過期的；還是滿就不再開新桶（放行），避免被大量假 key 撐爆記憶體。
        if (!bucket && buckets.size >= MAX_BUCKETS) {
          sweep();
          if (buckets.size >= MAX_BUCKETS) return { count: 0, resetAt: current + windowMs };
        }
        bucket = { count: 0, resetAt: current + windowMs };
        buckets.set(key, bucket);
      }

      bucket.count += 1;
      return { count: bucket.count, resetAt: bucket.resetAt };
    },
    size: () => buckets.size,
    stop: () => clearInterval(timer),
  };
}

export type RateLimitDimension = "ip" | "account" | "device";

/**
 * 一條規則。name 會出現在紀錄、回應與環境變數名稱裡：
 * 每分鐘上限可以用 RATE_LIMIT_<NAME>_PER_IP／_PER_ACCOUNT／_PER_DEVICE 調（NAME 是大寫、- 換成 _）。
 */
export type RateLimitRule = {
  name: string;
  /** 這條規則管哪些請求。functionName 是 /functions/v1/<functionName> 的那一段。 */
  match: (input: { functionName: string; method: string }) => boolean;
  /** 各維度每分鐘的預設上限；沒列的維度不限制。 */
  limits: Partial<Record<RateLimitDimension, number>>;
};

export type RateLimitInput = {
  functionName: string;
  method: string;
  ip: string | null;
  account: string | null;
  device: string | null;
};

export type RateLimitVerdict = {
  rule: string;
  dimension: RateLimitDimension;
  limit: number;
  count: number;
  retryAfterSeconds: number;
};

function positiveInt(value: unknown, fallback: number): number {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

export function rateLimitEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^\s*true\s*$/i.test(String(env.SECURITY_RATE_LIMIT_ENABLED ?? ""));
}

export function createRateLimiter(options: {
  rules: readonly RateLimitRule[];
  env?: NodeJS.ProcessEnv;
  store?: RateLimitStore;
  now?: () => number;
}) {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const store = options.store ?? createFixedWindowStore(now);
  const enabled = rateLimitEnabled(env);

  const rules = options.rules.map((rule) => {
    const prefix = `RATE_LIMIT_${rule.name.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`;
    const dimensions = (Object.entries(rule.limits) as [RateLimitDimension, number][])
      .map(([dimension, fallback]) => ({
        dimension,
        limit: positiveInt(env[`${prefix}_PER_${dimension.toUpperCase()}`], fallback),
      }))
      .filter((item) => item.limit > 0);
    return { name: rule.name, match: rule.match, dimensions };
  });

  /** 回 null 代表放行。同一個請求符合的每條規則、每個維度都會計數，任何一個超過就擋。 */
  function check(input: RateLimitInput): RateLimitVerdict | null {
    if (!enabled || input.method === "OPTIONS") return null;

    const keys: Record<RateLimitDimension, string | null> = {
      // 同主機或內部網段的程式（workers、其他容器直接呼叫）不做 IP 限制。
      ip: input.ip && !isInternalIp(input.ip) ? input.ip : null,
      account: input.account,
      device: input.device,
    };

    let blocked: (RateLimitVerdict & { resetAt: number }) | null = null;

    for (const rule of rules) {
      if (!rule.match({ functionName: input.functionName, method: input.method })) continue;

      for (const { dimension, limit } of rule.dimensions) {
        const key = keys[dimension];
        if (!key) continue;

        const { count, resetAt } = store.hit(`${rule.name}|${dimension}|${key}`, WINDOW_MS);
        if (count > limit && (!blocked || resetAt > blocked.resetAt)) {
          blocked = {
            rule: rule.name,
            dimension,
            limit,
            count,
            resetAt,
            retryAfterSeconds: Math.max(1, Math.ceil((resetAt - now()) / 1000)),
          };
        }
      }
    }

    if (!blocked) return null;
    const { resetAt: _resetAt, ...verdict } = blocked;
    return verdict;
  }

  return { enabled, check, store };
}
