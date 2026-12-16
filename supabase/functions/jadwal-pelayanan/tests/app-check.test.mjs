import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { createFirebaseAppCheckVerifier } from "../security/app-check.ts";

const projectNumber = "125984859692";
const appId = "1:125984859692:web:09f75df5d2e4b6e3bcd389";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "synthetic-appcheck-key", use: "sig", alg: "RS256" };
const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
const now = Math.floor(Date.now() / 1000);
function token(claims = {}) {
  const head = encode({ alg: "RS256", typ: "JWT", kid: jwk.kid });
  const payload = encode({ iss: `https://firebaseappcheck.googleapis.com/${projectNumber}`, aud: [`projects/${projectNumber}`], sub: appId, iat: now, exp: now + 300, ...claims });
  const input = `${head}.${payload}`;
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url")}`;
}

test("Firebase App Check verifier enforces signed project and authorized app claims", async () => {
  let keyReads = 0;
  const verify = createFirebaseAppCheckVerifier({ projectNumber, allowedAppIds: [appId], now: () => now * 1000, fetcher: async url => {
    keyReads++;
    assert.equal(url, "https://firebaseappcheck.googleapis.com/v1/jwks");
    return new Response(JSON.stringify({ keys: [jwk] }), { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "max-age=3600" } });
  } });
  assert.deepEqual(await verify(token()), { appId });
  await assert.rejects(() => verify(token({ iss: "https://firebaseappcheck.googleapis.com/999999999999" })), /invalid_app_check/);
  await assert.rejects(() => verify(token({ sub: "1:125984859692:web:unauthorized" })), /invalid_app_check/);
  await assert.rejects(() => verify(token({ exp: now - 1 })), /invalid_app_check/);
  const parts = token().split("."); parts[2] = `${parts[2][0] === "A" ? "B" : "A"}${parts[2].slice(1)}`;
  await assert.rejects(() => verify(parts.join(".")), /invalid_app_check/);
  assert.equal(keyReads, 1, "verification reuses the bounded cached JWK set");
});
