# security（server-security-hardening-001）

這台 API 的共用安全層。全部由 `src/server.ts` 在呼叫各 function 之前套用，各 function 不用改。

| 檔案                 | 做什麼                                                                         |
| -------------------- | ------------------------------------------------------------------------------ |
| `client_ip.ts`       | 來源 IP 判斷（Caddy 的 `X-Forwarded-For`）、IP／CIDR 白名單比對                |
| `request_context.ts` | 每個請求的 `requestId`、來源 IP、userId、裝置 ID，紀錄自動帶入                 |
| `rate_limit.ts`      | 依來源 IP／帳號／裝置的頻率限制；規則在 `src/_shared_care/rate_limit_rules.ts` |
| `cors_policy.ts`     | CORS 白名單                                                                    |
| `internal_access.ts` | 內部端點的來源 IP 白名單、等時間的密碼比對                                     |
| `logger.ts`          | JSON 紀錄格式                                                                  |
| `http_guard.ts`      | 把以上串起來給 `server.ts` 用                                                  |

## 環境變數（都設在各環境的 `.env`，容器啟動時讀）

| 變數                                                      | 沒設時                            | 說明                                                                                      |
| --------------------------------------------------------- | --------------------------------- | ----------------------------------------------------------------------------------------- |
| `SECURITY_RATE_LIMIT_ENABLED`                             | 關                                | 只有 `true` 才開                                                                          |
| `RATE_LIMIT_<規則>_PER_IP`／`_PER_ACCOUNT`／`_PER_DEVICE` | 用規則檔的預設值                  | 每分鐘上限。規則名稱大寫、`-` 換成 `_`，例如 `RATE_LIMIT_ORDER_ACTION_PER_ACCOUNT`        |
| `CORS_ALLOWED_ORIGINS`                                    | 不動標頭（全開）                  | 逗號分隔的完整來源                                                                        |
| `INTERNAL_ALLOWED_IPS`                                    | 不限制來源                        | 逗號分隔的 IP 或 CIDR。有設時內部端點只收本機、內部網段與名單上的來源                     |
| `CLIENT_IP_HEADER`                                        | `cf-connecting-ip`                | CDN 寫用戶端 IP 的標頭。只有連到 Caddy 的那一端確實是 CDN 的位址時才採信；`none` 表示不讀 |
| `TRUSTED_CDN_IPS`                                         | Cloudflare 公布的位址範圍         | CDN 的位址範圍（逗號分隔）。Cloudflare 的範圍有變動時用這個覆蓋                           |
| `CARE_INTERNAL_SECRET`                                    | 內部端點只收舊的 service_role key | 內部端點的專用密碼（`x-care-internal-secret`）                                            |
| `LOG_FORMAT`                                              | `text`（不動 console）            | `json`：每行一筆 JSON                                                                     |
| `MAX_REQUEST_BODY_BYTES`                                  | 不限制                            | 請求內容（body）的位元組上限，超過回 413                                                  |
| `HTTP_ACCESS_LOG`                                         | 跟著 `LOG_FORMAT=json` 開         | `true`／`false` 強制開關                                                                  |

全部沒設時，行為與加這一層之前相同（只多一個 `X-Request-Id` 回應標頭）。改值要重啟 process。

## 來源 IP

對外網域前面有 Cloudflare，Caddy 看到的連線來自 Cloudflare 的節點，不是用戶端。所以來源 IP 這樣取：

1. 服務的連線來自本機或內部網段（Caddy、Docker bridge）時，取 `X-Forwarded-For` 的最後一段，也就是連到 Caddy 的那一端。
2. 那一端若是 CDN 的位址，改用 `cf-connecting-ip`（CDN 寫的用戶端 IP）。
3. 那一端若不是 CDN（有人繞過 CDN 直接打主機），就用它自己的位址；它自己塞的 `cf-connecting-ip` 不採信。

頻率限制、內部端點的來源白名單、紀錄裡的 `ip` 都用這個結果。

## 頻率限制

固定視窗（一分鐘）計數，放在 process 的記憶體，容器重啟歸零；之後若跑多個容器要換共用儲存。
同主機與內部網段的呼叫（workers、其他容器）不做 IP 限制；帶著有效內部密碼的後端呼叫完全不限制。超過上限回 `429`、`Retry-After` 標頭與：

```json
{
  "ok": false,
  "success": false,
  "code": "RATE_LIMITED",
  "error": "Too many requests",
  "message": "操作太頻繁，請稍後再試",
  "retryAfterSeconds": 42
}
```

帳號的分桶 key 是 token 裡未驗簽的 `sub`：只拿來分桶，不當身分；偽造只能換桶，換不掉同時生效的 IP 限制。
登入、註冊、簡訊驗證碼是前端直接打 Supabase Auth（GoTrue），不經過這台 API，那一段的頻率限制要在 GoTrue 的設定（`GOTRUE_RATE_LIMIT_*`）調。

## CORS

`CORS_ALLOWED_ORIGINS` 有設時，名單上的來源回 `Access-Control-Allow-Origin: <該來源>` 與 `Vary: Origin`，
名單外的來源不回 CORS 標頭、預檢請求回 403。App 與後端對後端的呼叫不帶 `Origin`，不受影響。

**要先確認 Caddy 的站台設定有沒有自己覆寫 CORS 標頭。** 同一台主機上 haiglobals 的站台設定會把上游回的
`Access-Control-Allow-Origin` 拿掉、自己固定回 `*`；care-api 的站台設定若也是這樣，要一起改 Caddy 才會生效。

## 內部端點

後端對後端的端點（`care-ecpay-admin-subscription-cancel`、`haiglobals-lottery-notify`）改用
`x-care-internal-secret` 標頭驗證，密碼設在 `CARE_INTERNAL_SECRET`（至少 32 個隨機字元，每個環境不同）。
舊的 `Authorization: Bearer <service_role key>` 暫時仍接受並記一行警告；呼叫端（管理端後端）都改完之後要把這條路拿掉。
沒設 `CARE_INTERNAL_SECRET` 時只有舊的方式能通過，行為與改動前相同。

## 紀錄格式（`LOG_FORMAT=json`）

```json
{
  "ts": "2026-12-22T05:00:00.000Z",
  "level": "info",
  "service": "care-api",
  "env": "staging",
  "msg": "HTTP POST /functions/v1/care-account-identity 200 35ms",
  "requestId": "…",
  "ip": "203.0.113.10",
  "userId": "…",
  "deviceId": null,
  "function": "care-account-identity",
  "event": "http_request",
  "method": "POST",
  "path": "/functions/v1/care-account-identity",
  "status": 200,
  "durationMs": 35
}
```

- `ts`、`level`、`service`、`env`、`msg`、`requestId`、`ip`、`userId`、`deviceId`、`function` 每一行都有，沒有值時是 `null`。
- `userId` 是各支 API 向 GoTrue 驗過的身分（`requireUserId`、`requireCaller`、`authenticatedUserId`）。請求沒通過驗證時改記 `userIdUnverified`（token 自稱的 `sub`）。
- `deviceId` 取自請求的 `x-device-id` 標頭（前端有送才有）。

## 請求內容大小上限（`MAX_REQUEST_BODY_BYTES`）

程式在 `body_limit.ts`，`server.ts` 讀請求內容時套用。沒設、或不是正整數時不限制，行為和以前一樣。

- `Content-Length` 已經超過上限：不讀內容，直接回 413。
- 沒有 `Content-Length`（chunked）：邊讀邊數，超過就丟掉已收到的部分並回 413。
- 回應是 `{ "success": false, "error": "Request body too large", "code": "PAYLOAD_TOO_LARGE", "maxBytes": <上限> }`。
- 回 413 之後，還在路上的內容只讀掉丟棄、不放進記憶體；對方 10 秒內沒送完就斷線。
- 每次擋下記一筆 `event: "body_too_large"` 的警告；存取紀錄的 `status` 是 413。
- 檢查在頻率限制與 CORS 之後、handler 之前，所以也擋沒有登入的請求。
- 啟動時記一行「請求內容大小：…」，寫出目前的上限或「不限制」。

上限要大於最大的合法請求。設定前先確認有沒有端點會收檔案或 base64 內容。

- `event`：`http_request`（存取紀錄，路徑不含 query）、`rate_limited`、`cors_origin_rejected`、`internal_access_denied`。
- 既有的 `console.log／warn／error` 不用改。要帶額外欄位用 `logEvent(level, message, fields)`。
- 紀錄寫到容器的 stdout／stderr，用 `docker logs <容器>` 看，或由 SIEM 的 agent 收 Docker 的 log。
