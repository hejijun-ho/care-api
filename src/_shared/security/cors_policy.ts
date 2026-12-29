// CORS 白名單（server-security-hardening-001）：取代各 handler 回的 Access-Control-Allow-Origin: *。
//
// CORS 只管瀏覽器。App、綠界的回呼、workers 都不帶 Origin 標頭，不受影響。
// CORS_ALLOWED_ORIGINS：逗號或空白分隔的完整來源（https://haiglobals.com），不含路徑。
// 沒設（或設成 *）時不動任何標頭，行為與改動前相同。
// 有設時：名單上的來源回 Access-Control-Allow-Origin: <該來源> 與 Vary: Origin；
// 名單外的來源不回 CORS 標頭（瀏覽器自己擋掉回應），預檢請求回 403。
//
// 注意：經 Caddy 對外時，Caddy 的站台設定若自己覆寫 Access-Control-Allow-Origin，這裡回的標頭會被蓋掉，
// 要一起改 Caddy 設定才會生效（見同目錄 README.md）。

export type CorsPolicy = {
  active: boolean;
  origins: string[];
  invalid: string[];
  isAllowed(origin: string | null | undefined): boolean;
  /** 名單外來源送來的預檢請求：回 403 的 Response；其他情況回 null（照常處理）。 */
  rejectPreflight(input: {
    method: string;
    origin: string | null;
    requestMethod: string | null;
  }): Response | null;
  /** 依政策改寫回應的 CORS 標頭（直接改傳入的 Headers）。 */
  apply(origin: string | null, headers: Headers): void;
  describe(): string;
};

function normalizeOrigin(value: unknown): string | null {
  const text = String(value ?? "").trim();
  if (!text || !URL.canParse(text)) return null;
  const url = new URL(text);
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  return url.origin.toLowerCase();
}

export function createCorsPolicy(env: NodeJS.ProcessEnv = process.env): CorsPolicy {
  const text = String(env.CORS_ALLOWED_ORIGINS ?? "").trim();
  const active = text !== "" && text !== "*";
  const origins: string[] = [];
  const invalid: string[] = [];

  if (active) {
    for (const raw of text.split(/[\s,]+/)) {
      if (!raw) continue;
      const origin = normalizeOrigin(raw);
      if (origin) {
        if (!origins.includes(origin)) origins.push(origin);
      } else {
        invalid.push(raw);
      }
    }
  }

  const allowed = new Set(origins);

  function isAllowed(origin: string | null | undefined): boolean {
    if (!active) return true;
    const normalized = normalizeOrigin(origin);
    return normalized !== null && allowed.has(normalized);
  }

  return {
    active,
    origins,
    invalid,
    isAllowed,
    rejectPreflight({ method, origin, requestMethod }) {
      if (!active || method !== "OPTIONS" || !origin || !requestMethod) return null;
      if (isAllowed(origin)) return null;
      return new Response(
        JSON.stringify({ ok: false, code: "CORS_ORIGIN_NOT_ALLOWED", error: "Origin not allowed" }),
        { status: 403, headers: { "Content-Type": "application/json; charset=utf-8" } },
      );
    },
    apply(origin, headers) {
      if (!active) return;

      headers.delete("Access-Control-Allow-Origin");
      headers.append("Vary", "Origin");

      if (origin && isAllowed(origin)) {
        headers.set("Access-Control-Allow-Origin", origin);
        return;
      }

      // 不在名單上（或根本不是瀏覽器的跨來源請求）：其餘 CORS 標頭也不必回。
      headers.delete("Access-Control-Allow-Headers");
      headers.delete("Access-Control-Allow-Methods");
      headers.delete("Access-Control-Allow-Credentials");
      headers.delete("Access-Control-Max-Age");
    },
    describe() {
      if (!active) return "CORS：未設定 CORS_ALLOWED_ORIGINS，維持各 API 原本的標頭（全開）";
      const bad = invalid.length ? `；格式錯誤已略過 ${invalid.length} 筆` : "";
      return `CORS：只允許 ${origins.join("、") || "(沒有任何來源)"}${bad}`;
    },
  };
}
