// care-api 的頻率限制規則（server-security-hardening-001，說明見 src/_shared/security/README.md）。
// 數字是每分鐘上限的預設值，可以用 RATE_LIMIT_<NAME>_PER_IP／_PER_ACCOUNT 調，不必改程式。
import type { RateLimitRule } from "../_shared/security/rate_limit.ts";

const oneOf = (names: readonly string[]) => {
  const set = new Set(names);
  return ({ functionName }: { functionName: string }) => set.has(functionName);
};

/** 改帳號資料、跨 App 換 session、刪帳號：被拿來試密碼或大量建立 session 的風險最高。 */
const ACCOUNT_FUNCTIONS = ["care-account-identity", "cross-app-session", "delete-account"];

/** 兌換碼。 */
const REDEEM_FUNCTIONS = ["care-subscription-code-redeem"];

/** 建立付款（會向綠界開單）。 */
const CHECKOUT_FUNCTIONS = [
  "care-ecpay-subscription-checkout",
  "care-ecpay-topup-checkout",
  "haiglobals-ecpay-checkout",
  "haiglobals-ecpay-vendor-subscription-checkout",
];

/** 發推播、撥打與取消通話：會打擾到別人的裝置。 */
const PUSH_FUNCTIONS = [
  "send-call-push",
  "send-call-cancel",
  "send-notification",
  "haiglobals-register-push",
  "haiglobals-unregister-push",
];

/** 取消訂閱、退款、改訂單狀態、建立出貨：寫入類的操作。 */
const ORDER_ACTION_FUNCTIONS = [
  "care-ecpay-refund",
  "care-ecpay-subscription-cancel",
  "haiglobals-order-actions",
  "haiglobals-order-cancel",
  "haiglobals-order-return",
  "haiglobals-vendor-subscription-cancel",
  "haiglobals-ecpay-create-shipment",
  "haiglobals-manual-create-shipment",
  "haiglobals-manual-update-shipment",
  "haiglobals-lottery-draw",
];

export const RATE_LIMIT_RULES: readonly RateLimitRule[] = [
  // 所有 API，每個來源 IP。行動網路與公司出口是多人共用一個 IP，不能設太低。
  { name: "global", match: () => true, limits: { ip: 1200 } },
  { name: "account", match: oneOf(ACCOUNT_FUNCTIONS), limits: { ip: 30, account: 10 } },
  { name: "redeem", match: oneOf(REDEEM_FUNCTIONS), limits: { ip: 20, account: 10 } },
  { name: "checkout", match: oneOf(CHECKOUT_FUNCTIONS), limits: { ip: 60, account: 20 } },
  { name: "push", match: oneOf(PUSH_FUNCTIONS), limits: { ip: 240, account: 60 } },
  { name: "order-action", match: oneOf(ORDER_ACTION_FUNCTIONS), limits: { ip: 240, account: 60 } },
];

/**
 * 只給後端對後端呼叫的端點。設了 INTERNAL_ALLOWED_IPS 時，這幾支只收本機、內部網段與名單上的來源。
 * send-notification 不列在這裡：登入的使用者也會呼叫它。
 */
export const INTERNAL_FUNCTIONS: readonly string[] = [
  "care-ecpay-admin-subscription-cancel",
  "haiglobals-lottery-notify",
];
