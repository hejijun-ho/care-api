// src/server.ts

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Buffer } from "node:buffer";
import { readdir } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { hasInternalCredential, INTERNAL_SECRET_HEADER } from "./_shared_care/internal_auth.ts";
import { INTERNAL_FUNCTIONS, RATE_LIMIT_RULES } from "./_shared_care/rate_limit_rules.ts";
import {
  bodyTooLargeResponse,
  describeBodyLimit,
  discardRemainingBody,
  readBodyWithLimit,
  RequestBodyTooLargeError,
  resolveBodyLimit,
} from "./_shared/security/body_limit.ts";
import { createClientIpResolver } from "./_shared/security/client_ip.ts";
import { createHttpGuard } from "./_shared/security/http_guard.ts";
import { installLogger, logEvent } from "./_shared/security/logger.ts";

// server-security-hardening-001（說明見 src/_shared/security/README.md）。
// 要在載入各 handler 之前：LOG_FORMAT=json 時，handler 在 import 當下印的訊息也要是同一個格式。
installLogger({ service: "care-api" });

type EdgeHandler = (req: Request) => Response | Promise<Response>;
type HandlerMap = Record<string, EdgeHandler>;

const FUNCTIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "functions");

// 每支 API 一個檔案：src/functions/<function-name>.ts，default export 為 handler。
// 新增 API 只要新增檔案，不需要在這裡登記。
async function loadHandlers(): Promise<HandlerMap> {
  const entries = await readdir(FUNCTIONS_DIR, { withFileTypes: true });
  const names = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts") && !entry.name.startsWith("_"))
    .map((entry) => entry.name.slice(0, -".ts".length))
    .sort();

  const loaded = await Promise.all(
    names.map(async (name) => {
      const module = (await import(pathToFileURL(join(FUNCTIONS_DIR, `${name}.ts`)).href)) as {
        default?: unknown;
      };
      if (typeof module.default !== "function") {
        throw new Error(`functions/${name}.ts 缺少 default export handler`);
      }
      return [name, module.default as EdgeHandler] as const;
    }),
  );

  return Object.fromEntries(loaded);
}

const handlers = await loadHandlers();
const functionNames = Object.keys(handlers);

function getPublicOrigin(req: IncomingMessage): string {
  const proto = String(req.headers["x-forwarded-proto"] ?? "http")
    .split(",")[0]
    .trim();
  const host = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? `localhost:${PORT}`)
    .split(",")[0]
    .trim();
  return `${proto}://${host}`;
}

function resolveFunctionName(pathname: string): string | undefined {
  const parts = pathname.split("/").filter(Boolean);
  if (parts[0] === "functions" && parts[1] === "v1") {
    return parts[2];
  }
  return parts[0];
}

async function toWebRequest(req: IncomingMessage): Promise<Request> {
  const origin = getPublicOrigin(req);
  const url = new URL(req.url ?? "/", origin);
  const headers = new Headers();

  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else if (typeof value === "string") {
      headers.set(key, value);
    }
  }

  const body = await readBodyWithLimit(req, BODY_LIMIT);
  return new Request(url, {
    method: req.method,
    headers,
    body,
    duplex: body ? "half" : undefined,
  } as RequestInit & { duplex?: "half" });
}

async function sendWebResponse(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  res.statusMessage = response.statusText;

  response.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });

  if (!response.body) {
    res.end();
    return;
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  res.end(buffer);
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

const HOST = process.env.HOST ?? "127.0.0.1";
const PORT = Number(process.env.PORT ?? 9000);
// 請求內容大小上限（MAX_REQUEST_BODY_BYTES）；沒設＝不限制。
const BODY_LIMIT = resolveBodyLimit();

// 請求 context（requestId、來源 IP、userId）、CORS 白名單、內部端點的來源限制、頻率限制、存取紀錄。
const guard = createHttpGuard({
  rules: RATE_LIMIT_RULES,
  internalFunctions: INTERNAL_FUNCTIONS,
  bypassRateLimit: (request) => hasInternalCredential(request.headers),
});
// 對外網域前面有 Cloudflare：連線確實來自 CDN 時才讀 cf-connecting-ip，否則用 Caddy 寫的 X-Forwarded-For。
const clientIp = createClientIpResolver();

function headerText(req: IncomingMessage, name: string): string | null {
  const value = req.headers[name];
  const text = Array.isArray(value) ? value[0] : value;
  return typeof text === "string" && text.trim() ? text.trim() : null;
}

// 環境防呆：ENVIRONMENT 必須和 SUPABASE_URL 對得上，避免「測試程式碼打到正式庫」或反過來。
//   production ↔ https://api.haiglobals.com、staging ↔ https://api-staging.haiglobals.com
// 對不上就拒絕啟動（容器會 restart loop，docker logs 看得到原因），而不是默默跑錯庫。
function assertEnvironmentMatchesSupabaseUrl(): void {
  const environment = (process.env.ENVIRONMENT ?? "").trim().toLowerCase();
  const supabaseUrl = (process.env.SUPABASE_URL ?? "").trim();
  let host = "";
  try {
    host = new URL(supabaseUrl).host;
  } catch {
    host = "";
  }
  const looksStaging = host.startsWith("api-staging.");
  const looksProduction = host === "api.haiglobals.com";
  const ok =
    (environment === "production" && looksProduction) ||
    (environment === "staging" && looksStaging) ||
    (environment !== "production" && environment !== "staging" && host !== ""); // dev/local: 不限制
  if (!ok) {
    console.error(
      `[care-api] refusing to start: ENVIRONMENT=${environment || "(unset)"} does not match SUPABASE_URL=${supabaseUrl || "(unset)"}`,
    );
    process.exit(1);
  }
}
assertEnvironmentMatchesSupabaseUrl();

const server = createServer(async (req, res) => {
  try {
    const origin = getPublicOrigin(req);
    const url = new URL(req.url ?? "/", origin);

    if (url.pathname === "/" || url.pathname === "/healthz") {
      await sendWebResponse(res, jsonResponse({ ok: true, functions: functionNames }));
      return;
    }

    const functionName = resolveFunctionName(url.pathname);
    const handler = functionName ? handlers[functionName] : undefined;

    if (!functionName || !handler) {
      await sendWebResponse(
        res,
        jsonResponse(
          {
            error: "Function not found",
            functionName: functionName ?? null,
            supportedPaths: ["/functions/v1/:functionName", "/:functionName"],
            functions: functionNames,
          },
          404,
        ),
      );
      return;
    }

    let bodyRejected = false;
    const webResponse = await guard.handle(
      {
        method: req.method ?? "GET",
        path: url.pathname,
        functionName,
        ip: clientIp.resolve(req.socket.remoteAddress, req.headers) || null,
        headers: {
          origin: headerText(req, "origin"),
          authorization: headerText(req, "authorization"),
          requestId: headerText(req, "x-request-id"),
          accessControlRequestMethod: headerText(req, "access-control-request-method"),
          userAgent: headerText(req, "user-agent"),
          deviceId: headerText(req, "x-device-id"),
          internalSecret: headerText(req, INTERNAL_SECRET_HEADER),
        },
      },
      async () => {
        let webRequest: Request;
        try {
          webRequest = await toWebRequest(req);
        } catch (error) {
          if (!(error instanceof RequestBodyTooLargeError)) throw error;
          bodyRejected = true;
          logEvent("warn", `請求內容超過上限 | function=${functionName} 上限=${error.limit}`, {
            event: "body_too_large",
            limit: error.limit,
          });
          return bodyTooLargeResponse(error.limit);
        }
        return handler(webRequest);
      },
    );
    await sendWebResponse(res, webResponse);
    if (bodyRejected) discardRemainingBody(req);
  } catch (error) {
    console.error(error);
    await sendWebResponse(
      res,
      jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 500),
    );
  }
});

server.listen(PORT, HOST, () => {
  console.log(`haiglobals functions server listening on http://${HOST}:${PORT}`);
  // 啟動時各記一行目前的安全設定，方便確認環境變數有沒有生效。
  for (const line of [clientIp.describe(), ...guard.describe(), describeBodyLimit(BODY_LIMIT)]) {
    console.log(line);
  }
});
