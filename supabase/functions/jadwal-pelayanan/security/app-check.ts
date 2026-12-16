const JWKS_URL = "https://firebaseappcheck.googleapis.com/v1/jwks";
const B64URL = /^[A-Za-z0-9_-]+$/;
function decode(segment: string): Uint8Array<ArrayBuffer> {
  if (!segment || !B64URL.test(segment)) throw new Error("invalid_app_check");
  const padded = segment.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - segment.length % 4) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}
function jsonSegment(segment: string): Record<string, unknown> {
  const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decode(segment)));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid_app_check");
  return value;
}
export function createFirebaseAppCheckVerifier({ projectNumber, allowedAppIds, fetcher = fetch, now = () => Date.now() }: {
  projectNumber: string; allowedAppIds: readonly string[]; fetcher?: typeof fetch; now?: () => number;
}) {
  if (!/^[0-9]{6,20}$/.test(projectNumber) || !Array.isArray(allowedAppIds) || !allowedAppIds.length ||
      allowedAppIds.some((id) => typeof id !== "string" || !/^1:[0-9]+:(web|ios|android):[A-Za-z0-9]+$/.test(id))) {
    throw new Error("app_check_configuration_denied");
  }
  let keys = new Map<string, JsonWebKey>(), expiresAt = 0, pending: Promise<void> | undefined;
  async function refresh() {
    if (pending) return pending;
    pending = (async () => {
      const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 4000);
      try {
        const response = await fetcher(JWKS_URL, { redirect: "error", credentials: "omit", cache: "no-store", signal: controller.signal });
        if (!response.ok || response.url && new URL(response.url).href !== JWKS_URL ||
            !/^application\/(?:jwk-set\+)?json(?:\s*;|$)/i.test(response.headers.get("content-type") || "")) throw new Error("app_check_keys_unavailable");
        const text = await response.text();
        if (new TextEncoder().encode(text).length > 262144) throw new Error("app_check_keys_unavailable");
        const body = JSON.parse(text);
        if (!Array.isArray(body?.keys) || body.keys.length > 32) throw new Error("app_check_keys_unavailable");
        const next = new Map<string, JsonWebKey>();
        for (const key of body.keys) if (key?.kty === "RSA" && typeof key.kid === "string" &&
          (!key.use || key.use === "sig") && (!key.alg || key.alg === "RS256")) next.set(key.kid, key);
        if (!next.size) throw new Error("app_check_keys_unavailable");
        keys = next;
        const maxAge = /(?:^|,)\s*max-age=(\d+)/i.exec(response.headers.get("cache-control") || "");
        expiresAt = now() + Math.min(21600, Math.max(5, Number(maxAge?.[1] || 3600))) * 1000;
      } finally { clearTimeout(timeout); pending = undefined; }
    })();
    return pending;
  }
  return async (token: string): Promise<{ appId: string }> => {
    if (typeof token !== "string" || token.length > 16384) throw new Error("invalid_app_check");
    const parts = token.split(".");
    if (parts.length !== 3) throw new Error("invalid_app_check");
    const [head, payload, signature] = parts, header = jsonSegment(head), claims = jsonSegment(payload);
    if (header.alg !== "RS256" || header.typ !== "JWT" || typeof header.kid !== "string" ||
        !B64URL.test(header.kid) || header.crit !== undefined || header.jku !== undefined || header.x5u !== undefined) {
      throw new Error("invalid_app_check");
    }
    if (now() >= expiresAt || !keys.has(header.kid)) await refresh();
    const jwk = keys.get(header.kid);
    if (!jwk || (jwk as JsonWebKey & { kid?: string }).kid && (jwk as JsonWebKey & { kid?: string }).kid !== header.kid) throw new Error("invalid_app_check");
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, decode(signature), new TextEncoder().encode(head + "." + payload));
    const current = Math.floor(now() / 1000), aud = claims.aud;
    if (!valid || claims.iss !== "https://firebaseappcheck.googleapis.com/" + projectNumber ||
        !Array.isArray(aud) || !aud.includes("projects/" + projectNumber) ||
        typeof claims.sub !== "string" || !allowedAppIds.includes(claims.sub) ||
        !Number.isSafeInteger(claims.exp) || (claims.exp as number) <= current ||
        !Number.isSafeInteger(claims.iat) || (claims.iat as number) > current + 60) throw new Error("invalid_app_check");
    return { appId: claims.sub };
  };
}
