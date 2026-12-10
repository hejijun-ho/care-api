// 照護媒合：改 Email／手機／密碼／姓名（同 haiglobals-account-identity，haiglobals-docs modules/75）。
//
// POST { action: "email.change",    email, current_password }
// POST { action: "phone.change",    phone, current_password }
// POST { action: "password.change", password, current_password, nonce? }
// POST { action: "password.reset",  password }          ← 忘記密碼：驗證碼登入 10 分鐘內
// POST { action: "profile.update",  name?, contact_email? }
//
// 驗證碼（email_change／phone_change）仍由 App 呼叫 GoTrue /verify，不經過這裡。
// 共用的 Kong 之後只放行 service_role apikey 的 PUT /auth/v1/user，App 不能再直接 updateUser。
import { corsHeaders, handleCors } from "../_shared_care/cors.ts";
import { getSupabaseRuntimeConfig } from "../_shared_haiglobals/database.ts";
import {
  AccountIdentityError,
  requireCaller,
  runAccountIdentityAction,
  type Caller,
} from "../_shared_care/account_identity.ts";

const handleRequest = async (req: Request): Promise<Response> => {
  const corsResponse = handleCors(req);
  if (corsResponse) return corsResponse;
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const config = getSupabaseRuntimeConfig();
  let caller: Caller;
  try {
    caller = await requireCaller(req, config);
  } catch (_) {
    return json({ error: "session_invalid" }, 401);
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch (_) {
    return json({ error: "Invalid JSON body" }, 400);
  }

  try {
    await runAccountIdentityAction(config, caller, body);
    return json({ success: true }, 200);
  } catch (error) {
    if (error instanceof AccountIdentityError) {
      return json({ error: error.code }, error.status);
    }
    console.error("[care-account-identity]", error);
    return json({ error: "account_identity_failed" }, 500);
  }
};

function json(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

export default handleRequest;
