/*
  紀錄格式（server-security-hardening-001）。LOG_FORMAT：

  text（預設，沒設或其他值）：不動 console，行為與改動前完全相同。
  json：console.log／info／warn／error 每次呼叫輸出一行 JSON，欄位固定，給 SIEM 收：
    ts（ISO 8601 UTC）、level、service、env、msg、requestId、ip、userId、deviceId、function，
    以及 logEvent 帶的額外欄位（event、method、path、status、durationMs 等）。
    requestId／ip／userId／deviceId／function 由請求的 context 自動帶入；不在 HTTP 請求裡的紀錄這幾欄是 null。

  pm2 把 stdout／stderr 收進 ~/.pm2/logs/<name>-out.log、<name>-error.log，所以這裡只寫 stdout／stderr，不自己開檔。
*/
import { inspect } from "node:util";
import { getRequestContext } from "./request_context.ts";

export type LogLevel = "info" | "warn" | "error";
export type LogFields = Record<string, unknown>;

const CORE_FIELDS = new Set([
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

type LoggerState = {
  format: "text" | "json";
  service: string;
  env: string | null;
  out: (line: string) => void;
  err: (line: string) => void;
  installed: boolean;
};

const state: LoggerState = {
  format: "text",
  service: "server",
  env: null,
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
  installed: false,
};

export function resolveLogFormat(env: NodeJS.ProcessEnv = process.env): "text" | "json" {
  return String(env.LOG_FORMAT ?? "")
    .trim()
    .toLowerCase() === "json"
    ? "json"
    : "text";
}

function messageOf(args: unknown[]): string {
  return args
    .map((item) => {
      if (typeof item === "string") return item;
      if (item instanceof Error) return item.stack || item.message;
      return inspect(item, { depth: 6, breakLength: Infinity, compact: true });
    })
    .join(" ");
}

export function formatJsonLine(level: LogLevel, message: string, fields?: LogFields): string {
  const context = getRequestContext();
  const record: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    service: state.service,
    env: state.env,
    msg: message,
    requestId: context?.requestId ?? null,
    ip: context?.ip ?? null,
    userId: context?.userId ?? null,
    deviceId: context?.deviceId ?? null,
    function: context?.functionName ?? null,
  };

  // 還沒驗證（或驗證失敗）的請求：記 token 自稱的 sub，欄位名稱標明未驗證。
  if (context && !context.userId && context.userIdUnverified) {
    record.userIdUnverified = context.userIdUnverified;
  }

  for (const [key, value] of Object.entries(fields ?? {})) {
    if (CORE_FIELDS.has(key) || value === undefined || value === null) continue;
    record[key] = value;
  }

  try {
    return JSON.stringify(record);
  } catch {
    return JSON.stringify({ ...record, msg: String(message) });
  }
}

/**
 * 啟動時呼叫一次。LOG_FORMAT=json 才改寫 console；其他情況不動。
 * out／err 只給測試換掉輸出用。
 */
export function installLogger(options: {
  service: string;
  env?: NodeJS.ProcessEnv;
  out?: (line: string) => void;
  err?: (line: string) => void;
}): "text" | "json" {
  const env = options.env ?? process.env;
  state.format = resolveLogFormat(env);
  state.service = options.service;
  state.env = String(env.ENVIRONMENT ?? env.DEPLOY_ENV ?? env.NODE_ENV ?? "").trim() || null;
  if (options.out) state.out = options.out;
  if (options.err) state.err = options.err;

  if (state.format === "json" && !state.installed) {
    state.installed = true;
    console.log = (...args: unknown[]) => state.out(formatJsonLine("info", messageOf(args)));
    console.info = (...args: unknown[]) => state.out(formatJsonLine("info", messageOf(args)));
    console.debug = (...args: unknown[]) => state.out(formatJsonLine("info", messageOf(args)));
    console.warn = (...args: unknown[]) => state.err(formatJsonLine("warn", messageOf(args)));
    console.error = (...args: unknown[]) => state.err(formatJsonLine("error", messageOf(args)));
  }

  return state.format;
}

export function logFormat(): "text" | "json" {
  return state.format;
}

/** 帶結構化欄位的紀錄。json 格式時 fields 併進同一筆 JSON；text 格式時只印訊息。 */
export function logEvent(level: LogLevel, message: string, fields?: LogFields): void {
  if (state.format === "json") {
    const line = formatJsonLine(level, message, fields);
    if (level === "info") state.out(line);
    else state.err(line);
    return;
  }

  if (level === "error") console.error(message);
  else if (level === "warn") console.warn(message);
  else console.log(message);
}
