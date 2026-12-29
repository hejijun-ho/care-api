// 請求內容（body）的大小上限。
//
// MAX_REQUEST_BODY_BYTES 沒設、或不是正整數＝不限制（原本的行為）。
// 有設時：Content-Length 已經超過就不讀內容；沒有 Content-Length（chunked）的請求邊讀邊數，
// 超過就丟掉已經收到的部分。兩種情況都回 413，剩下還在路上的內容只丟棄、不放進記憶體。
import { Buffer } from "node:buffer";
import type { Readable } from "node:stream";

export class RequestBodyTooLargeError extends Error {
  readonly limit: number;

  constructor(limit: number) {
    super("Request body too large");
    this.name = "RequestBodyTooLargeError";
    this.limit = limit;
  }
}

export function resolveBodyLimit(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = String(env.MAX_REQUEST_BODY_BYTES ?? "").trim();
  if (!/^\d+$/.test(raw)) return null;
  const limit = Number(raw);
  return Number.isSafeInteger(limit) && limit > 0 ? limit : null;
}

export function describeBodyLimit(
  limit: number | null,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (limit !== null) return `請求內容大小：上限 ${limit} bytes`;
  const raw = String(env.MAX_REQUEST_BODY_BYTES ?? "").trim();
  return raw
    ? `請求內容大小：MAX_REQUEST_BODY_BYTES 的值「${raw.slice(0, 40)}」不是正整數（只收位元組數，例如 1048576），目前不限制`
    : "請求內容大小：未設定 MAX_REQUEST_BODY_BYTES，不限制";
}

/** node:http 的 IncomingMessage 符合這個形狀；測試用一般的 Readable 加上 method、headers。 */
export type BodySource = Readable & {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
};

function declaredLength(req: BodySource): number | null {
  const header = req.headers["content-length"];
  const text = Array.isArray(header) ? header[0] : header;
  if (typeof text !== "string" || !/^\d+$/.test(text.trim())) return null;
  return Number(text.trim());
}

export function readBodyWithLimit(
  req: BodySource,
  limit: number | null,
): Promise<Buffer | undefined> {
  if (req.method === "GET" || req.method === "HEAD") return Promise.resolve(undefined);

  if (limit !== null) {
    const declared = declaredLength(req);
    if (declared !== null && declared > limit) {
      return Promise.reject(new RequestBodyTooLargeError(limit));
    }
  }

  // 呼叫時請求已經讀完或已經斷線：end／close 不會再發一次，掛監聽器會永遠等不到。
  if (req.readableEnded) return Promise.resolve(undefined);
  if (req.destroyed) {
    return Promise.reject(
      req.errored ?? new Error("Request aborted before the body was fully received"),
    );
  }

  return new Promise((resolve, reject) => {
    let chunks: Buffer[] = [];
    let size = 0;
    let settled = false;

    req.on("data", (chunk: Buffer | string) => {
      // 已經結束（超過上限）之後收到的內容只丟棄：不累加、不保留。
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (limit !== null && size > limit) {
        settled = true;
        chunks = [];
        reject(new RequestBodyTooLargeError(limit));
        return;
      }
      chunks.push(buffer);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(chunks.length > 0 ? Buffer.concat(chunks) : undefined);
    });
    req.on("error", (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    req.on("close", () => {
      if (settled) return;
      settled = true;
      reject(new Error("Request aborted before the body was fully received"));
    });
  });
}

export function bodyTooLargeResponse(limit: number): Response {
  return new Response(
    JSON.stringify({
      success: false,
      error: "Request body too large",
      code: "PAYLOAD_TOO_LARGE",
      maxBytes: limit,
    }),
    { status: 413, headers: { "Content-Type": "application/json; charset=utf-8" } },
  );
}

/** 回了 413 之後：還在路上的內容讀掉丟棄；對方一直不送完就在 graceMs 後斷線。 */
export function discardRemainingBody(req: Readable, graceMs = 10_000): void {
  req.resume();
  const timer = setTimeout(() => req.destroy(), graceMs);
  timer.unref();
  req.once("close", () => clearTimeout(timer));
}
