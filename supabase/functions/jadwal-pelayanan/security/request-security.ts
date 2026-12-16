type VerifiedFirebaseIdentity = { uid: string; emailVerified?: boolean; authTime?: number; expiresAt?: number };
type AuthAccountState = { disabled: boolean; revoked: boolean };
type RequestSecurity = {
  verifyIdToken(token: string): Promise<VerifiedFirebaseIdentity>;
  checkAuthAccount(uid: string, idToken: string, authTime?: number): Promise<AuthAccountState | null>;
  verifyAppCheck(token: string): Promise<{ appId: string }>;
};
export function createRequestSecurity(deps: Partial<RequestSecurity>) {
  if (typeof deps.verifyIdToken !== "function" || typeof deps.checkAuthAccount !== "function" ||
      typeof deps.verifyAppCheck !== "function") throw new Error("request_security_dependency_missing");
  const { verifyIdToken, checkAuthAccount, verifyAppCheck } = deps as RequestSecurity;
  return async function verifyRequest(request: Request): Promise<{ uid: string; appId: string; emailVerified: boolean; idToken: string; expiresAt: number }> {
    const authorization = request.headers.get("authorization") || "";
    const bearer = /^Bearer\s+(\S+)$/i.exec(authorization);
    if (!bearer) throw Object.assign(new Error("authentication_required"), { status: 401 });
    const appCheckToken = request.headers.get("x-firebase-appcheck") || "";
    if (!appCheckToken) throw Object.assign(new Error("app_check_required"), { status: 401 });
    let identity: VerifiedFirebaseIdentity;
    try { identity = await verifyIdToken(bearer[1]); }
    catch { throw Object.assign(new Error("invalid_identity_token"), { status: 401 }); }
    if (!identity || typeof identity.uid !== "string" || !identity.uid.trim() || identity.uid.length > 128) {
      throw Object.assign(new Error("invalid_identity_token"), { status: 401 });
    }
    let app: { appId: string };
    try { app = await verifyAppCheck(appCheckToken); }
    catch { throw Object.assign(new Error("invalid_app_check"), { status: 401 }); }
    if (!app || typeof app.appId !== "string" || !app.appId) throw Object.assign(new Error("invalid_app_check"), { status: 401 });
    let state: AuthAccountState | null;
    try { state = await checkAuthAccount(identity.uid, bearer[1], identity.authTime); }
    catch { throw Object.assign(new Error("auth_account_status_unavailable"), { status: 503 }); }
    if (!state || typeof state.disabled !== "boolean" || typeof state.revoked !== "boolean") {
      throw Object.assign(new Error("auth_account_status_unavailable"), { status: 503 });
    }
    if (state.disabled || state.revoked) throw Object.assign(new Error("identity_inactive"), { status: 401 });
    if (!Number.isSafeInteger(identity.expiresAt) || (identity.expiresAt as number) <= Math.floor(Date.now() / 1000)) {
      throw Object.assign(new Error("invalid_identity_token"), { status: 401 });
    }
    return { uid: identity.uid, appId: app.appId, emailVerified: identity.emailVerified === true, idToken: bearer[1], expiresAt: identity.expiresAt as number };
  };
}
