import { createHandler } from "./router.ts";
import { createFirebaseVerifier } from "./firebase-auth.ts";
import { createFirestoreIdentityReader, createIdentityReader } from "./firestore-identity.ts";
import { createScheduleRepository } from "./postgres-repository.ts";
import postgres from "npm:postgres@3.4.7";
import { createFirebaseAccountStateReader } from "./firebase-account-status.ts";
import { createFirebaseAppCheckVerifier } from "./security/app-check.ts";
import { createRequestSecurity } from "./security/request-security.ts";
import { createSupabasePosterStorage } from "./poster-storage.ts";

// Supabase Edge Function entrypoint. Configure verify_jwt=false only for this
// function if the gateway cannot accept Firebase JWTs; this handler then
// verifies every request itself and fails closed.
const required = ["FIREBASE_PROJECT_ID", "FIREBASE_PROJECT_NUMBER", "FIREBASE_WEB_API_KEY", "FIREBASE_APP_CHECK_APP_IDS", "JADWAL_DATABASE_URL", "JADWAL_DATABASE_HOSTNAME", "JADWAL_DB_RUNTIME_ROLE", "JADWAL_PROJECT_REF", "JADWAL_HMAC_SECRET", "FIRESTORE_API_ORIGIN", "SIPAPUA_MASTER_UID"];
for (const key of required) if (!Deno.env.get(key)) throw new Error(`Missing server configuration: ${key}`);
const firebaseProjectId = Deno.env.get("FIREBASE_PROJECT_ID")!;
const firestoreOrigin = Deno.env.get("FIRESTORE_API_ORIGIN")!;
if (!/^[A-Za-z0-9_-]{1,128}$/.test(Deno.env.get("SIPAPUA_MASTER_UID")!)) throw new Error("Invalid Master identity configuration.");
const verifier = createFirebaseVerifier(firebaseProjectId);
const verifyAppCheck = createFirebaseAppCheckVerifier({
  projectNumber: Deno.env.get("FIREBASE_PROJECT_NUMBER")!,
  allowedAppIds: Deno.env.get("FIREBASE_APP_CHECK_APP_IDS")!.split(",").map((id) => id.trim()),
});
const verifyRequest = createRequestSecurity({
  verifyIdToken: verifier,
  verifyAppCheck,
  checkAuthAccount: createFirebaseAccountStateReader({ apiKey: Deno.env.get("FIREBASE_WEB_API_KEY")! }),
});
const firestore = createFirestoreIdentityReader({ projectId: firebaseProjectId, apiOrigin: firestoreOrigin });
// Identity and the caller's own activation audit are read with the same Firebase
// ID token that passed the verifier and existing Firestore Rules.
const identityReader = createIdentityReader(firestore);
const repository = await createScheduleRepository({
  databaseUrl: Deno.env.get("JADWAL_DATABASE_URL")!,
  runtimeRole: Deno.env.get("JADWAL_DB_RUNTIME_ROLE")!,
  projectRef: Deno.env.get("JADWAL_PROJECT_REF")!,
  hmacSecret: Deno.env.get("JADWAL_HMAC_SECRET")!,
  postgresFactory: postgres,
  hostedTls: {
    approvedHostname: Deno.env.get("JADWAL_DATABASE_HOSTNAME")!,
    caPem: Deno.env.get("JADWAL_DATABASE_CA_PEM"),
  },
});
const posterUrl = Deno.env.get("SUPABASE_URL") || `https://${Deno.env.get("JADWAL_PROJECT_REF")}.supabase.co`;
const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const posterStorage = serviceRoleKey ? createSupabasePosterStorage({ projectUrl: posterUrl, serviceRoleKey }) : undefined;
Deno.serve(createHandler({ verifyRequest, identityReader, repository, posterStorage, masterUid: Deno.env.get("SIPAPUA_MASTER_UID")!, corsOrigins: (Deno.env.get("JADWAL_CORS_ORIGINS") || "").split(",").map((origin) => origin.trim()).filter(Boolean) }));
