// ポータル配下（https://energio-hub.work/solar-circuit/）で動くときの認証。
// 仕様: EESchedule の docs/portal-apps-migration-plan.md §11。参考実装は pcs-pr-diagnosis の functions/_shared/portal.ts。
// 中継が付ける合言葉（secret PORTAL_GATEWAY_TOKEN）が合う要求だけを信用し、本人は社員IDで決める。
// このアプリは自前のログインを持たない。

export interface PortalEnv {
  /** "true" のとき、ポータルの中継を通った要求だけを受ける。本番は必ず "true"。 */
  PORTAL_AUTH?: boolean | string;
  /** 中継と共有する合言葉。secret であり、vars には書かない。 */
  PORTAL_GATEWAY_TOKEN?: string;
  /** ローカル開発（wrangler dev で PORTAL_AUTH を "false" にしたとき）だけ使う利用者ID。本番では読まない。 */
  DEV_USER_ID?: string;
}

export const PORTAL_TOKEN_HEADER = "X-Portal-Gateway-Token";
export const PORTAL_EMPLOYEE_HEADER = "X-Portal-Employee-Id";
/** EESchedule の社員ID（`yamazaki`、`wake.sp`）の形。これ以外は本人として扱わない。 */
export const PORTAL_EMPLOYEE_ID_PATTERN = /^[A-Za-z0-9._@-]{1,64}$/u;

/** ちょうど "true"（または true）のときだけ有効。 */
export function portalAuthEnabled(env: PortalEnv): boolean {
  return env.PORTAL_AUTH === true || env.PORTAL_AUTH === "true";
}

/** 一定時間の比較。両辺を SHA-256 にしてから、途中で抜けずに比べる（長さも漏らさない）。 */
async function constantTimeEqual(left: string, right: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(left)),
    crypto.subtle.digest("SHA-256", encoder.encode(right)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let difference = 0;
  for (let index = 0; index < x.length; index += 1) difference |= x[index] ^ y[index];
  return difference === 0;
}

/** 合言葉だけを確かめる（社員IDは見ない）。secret が未設定・空のときは何も通さない。 */
export async function verifyPortalToken(request: Request, env: PortalEnv): Promise<boolean> {
  const secret = env.PORTAL_GATEWAY_TOKEN;
  const presented = request.headers.get(PORTAL_TOKEN_HEADER);
  if (typeof secret !== "string" || secret === "" || !presented) return false;
  return constantTimeEqual(presented, secret);
}

export type PortalAuthentication =
  | { ok: true; userId: string }
  | { ok: false; status: 401 | 403 | 500; error: string };

/**
 * 401: 合言葉が無い・違う、または secret が未設定（空の比較を成功させない）。
 * 403: 合言葉は正しいが、社員IDが無い・形が不正。
 * ポータルモードが切れているときは、DEV_USER_ID（ローカル開発用）があればその利用者、無ければ 500 で止める。
 */
export async function authenticate(request: Request, env: PortalEnv): Promise<PortalAuthentication> {
  if (!portalAuthEnabled(env)) {
    const devUser = env.DEV_USER_ID?.trim() ?? "";
    if (PORTAL_EMPLOYEE_ID_PATTERN.test(devUser)) return { ok: true, userId: devUser };
    return { ok: false, status: 500, error: "Portal authentication is not configured" };
  }
  if (!(await verifyPortalToken(request, env))) {
    return { ok: false, status: 401, error: "Authentication required" };
  }
  const employeeId = request.headers.get(PORTAL_EMPLOYEE_HEADER)?.trim() ?? "";
  if (!PORTAL_EMPLOYEE_ID_PATTERN.test(employeeId)) {
    return { ok: false, status: 403, error: "Access denied" };
  }
  return { ok: true, userId: employeeId };
}

export function authErrorResponse(result: Extract<PortalAuthentication, { ok: false }>): Response {
  return Response.json({ error: result.error }, { status: result.status, headers: { "cache-control": "no-store" } });
}
