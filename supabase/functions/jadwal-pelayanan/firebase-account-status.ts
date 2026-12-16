const LOOKUP_URL = "https://identitytoolkit.googleapis.com/v1/accounts:lookup";

type AccountState = { disabled: boolean; revoked: boolean };

function validKey(value: string) {
  return /^AIza[0-9A-Za-z_-]{20,}$/.test(value);
}

/** Checks only the caller's account, using its Firebase ID token. No IAM key. */
export function createFirebaseAccountStateReader({
  apiKey,
  fetcher = fetch,
  now = () => Math.floor(Date.now() / 1000),
}: {
  apiKey: string;
  fetcher?: typeof fetch;
  now?: () => number;
}) {
  if (!validKey(apiKey)) throw new Error("firebase_api_key_invalid");

  return async function checkAccountState(uid: string, idToken: string, authTime?: number): Promise<AccountState | null> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid) || !idToken || idToken.length > 16384 ||
        !Number.isSafeInteger(authTime) || (authTime as number) < 0 || (authTime as number) > now() + 60) {
      throw new Error("firebase_account_request_invalid");
    }
    const url = new URL(LOOKUP_URL);
    url.searchParams.set("key", apiKey);
    url.searchParams.set("fields", "users(localId,disabled,validSince)");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const response = await fetcher(url, {
        method: "POST",
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken }),
        signal: controller.signal,
      });
      if (!response.ok || response.redirected || response.url && response.url !== url.href) {
        throw new Error("firebase_account_unavailable");
      }
      const text = await response.text();
      if (new TextEncoder().encode(text).length > 65536) throw new Error("firebase_account_response_invalid");
      const body = JSON.parse(text);
      const users = body?.users;
      if (!Array.isArray(users) || users.length !== 1) throw new Error("firebase_account_response_invalid");
      const user = users[0];
      if (!user || user.localId !== uid || (user.disabled !== undefined && typeof user.disabled !== "boolean") ||
          typeof user.validSince !== "string" || !/^\d{1,16}$/.test(user.validSince) ||
          !Number.isSafeInteger(Number(user.validSince))) {
        throw new Error("firebase_account_response_invalid");
      }
      return { disabled: user.disabled === true, revoked: (authTime as number) < Number(user.validSince) };
    } catch {
      // Authentication state cannot be established: callers fail closed.
      throw new Error("firebase_account_unavailable");
    } finally {
      clearTimeout(timer);
    }
  };
}
