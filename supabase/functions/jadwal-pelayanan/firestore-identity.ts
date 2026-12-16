type AdminRecord = { found: boolean; role?: string; status?: string; protected?: boolean };
type MemberRecord = { found: boolean; status?: string; uid?: string; emailVerified?: boolean; activation?: Record<string, unknown>; profileId?: string };

export function decodeFields(fields: Record<string, any>) {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields || {})) {
    if (value && typeof value === "object") {
      if ("stringValue" in value) out[key] = value.stringValue;
      else if ("booleanValue" in value) out[key] = value.booleanValue;
      else if ("timestampValue" in value) out[key] = value.timestampValue;
      else if ("mapValue" in value) out[key] = decodeFields(value.mapValue.fields || {});
    }
  }
  return out;
}

export function createFirestoreIdentityReader({ projectId, apiOrigin, fetcher = fetch }: { projectId: string; apiOrigin: string; fetcher?: typeof fetch }) {
  const origin = new URL(apiOrigin);
  if (origin.pathname !== "/" || origin.search || origin.hash || origin.username || origin.password) throw new Error("firestore_origin_denied");
  const isEmulator = origin.protocol === "http:" && origin.hostname === "127.0.0.1" && origin.port !== "" && /^demo-[a-z0-9-]+$/.test(projectId);
  if (origin.origin !== "https://firestore.googleapis.com" && !isEmulator) throw new Error("firestore_origin_denied");
  async function readDocument(collection: string, id: string, token: string): Promise<Record<string, unknown> | null> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error("invalid_identity");
    const url = new URL(`/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/${collection}/${encodeURIComponent(id)}`, origin);
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 4000);
    try {
      const response = await fetcher(url, { method: "GET", redirect: "error", credentials: "omit", cache: "no-store", headers: { Authorization: `Bearer ${token}` }, signal: controller.signal });
      if (response.status === 404) return null;
      if (!response.ok || response.url && new URL(response.url).href !== url.href) throw new Error("identity_lookup_failed");
      const body = await response.json();
      return { ...decodeFields(body.fields || {}), name: body.name };
    } finally { clearTimeout(timer); }
  }
  async function legacyMember(uid: string, token: string): Promise<Record<string, unknown> | null> {
    const url = new URL(`/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents:runQuery`, origin);
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 4000);
    try {
      const response = await fetcher(url, { method: "POST", redirect: "error", credentials: "omit", cache: "no-store", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, signal: controller.signal,
        body: JSON.stringify({ structuredQuery: { from: [{ collectionId: "users" }], where: { fieldFilter: { field: { fieldPath: "uid" }, op: "EQUAL", value: { stringValue: uid } } }, limit: 2 } }) });
      if (!response.ok || response.url && new URL(response.url).href !== url.href) throw new Error("identity_lookup_failed");
      const rows = (await response.json()).filter((item: any) => item.document);
      if (rows.length !== 1) return null;
      const document = rows[0].document;
      const prefix = `projects/${projectId}/databases/(default)/documents/users/`;
      const name = String(document.name || "");
      if (!name.startsWith(prefix)) throw new Error("identity_lookup_failed");
      return { ...decodeFields(document.fields || {}), pathId: decodeURIComponent(name.slice(prefix.length)) };
    } finally { clearTimeout(timer); }
  }
  return { readDocument, legacyMember };
}

export function createIdentityReader(
  source: ReturnType<typeof createFirestoreIdentityReader>,
  trustedAuditReader?: (auditId: string) => Promise<Record<string, unknown> | null>,
) {
  const { readDocument, legacyMember } = source;
  return {
    readActivationAudit: (id: string, token: string) =>
      trustedAuditReader ? trustedAuditReader(id) : readDocument("registration_audit", id, token),
    async admin(uid: string, token: string): Promise<AdminRecord | null> {
      const value = await readDocument("admin_users", uid, token);
      return value ? { found: true, role: typeof value.role === "string" ? value.role : undefined, status: typeof value.status === "string" ? value.status : undefined, protected: value.protected === true } : null;
    },
    async member(uid: string, token: string): Promise<MemberRecord | null> {
      // Current helper first resolves users/{uid}, then permits exactly one
      // legacy users document where uid == Auth UID. Never scans the collection.
      const value = await readDocument("users", uid, token);
      const resolved = value || await legacyMember(uid, token);
      if (!resolved) return null;
      const documentUid = typeof resolved.uid === "string" ? resolved.uid : uid;
      if (documentUid !== uid) return { found: true, uid: documentUid, status: "identity_mismatch" };
      const profileId = !value && typeof resolved.pathId === "string" ? resolved.pathId : uid;
      return { found: true, uid, status: typeof resolved.status_akun === "string" ? resolved.status_akun : undefined, emailVerified: undefined, activation: resolved.activation as Record<string, unknown>, profileId };
    },
  };
}

export function isActiveMember(record: MemberRecord | null, tokenEmailVerified: boolean, audit: Record<string, unknown> | null): boolean {
  if (!record || record.found !== true || record.status !== "Aktif") return false;
  if (tokenEmailVerified) return true;
  const activation = record.activation || {};
  const at = activation.at, auditAt = audit?.createdAt;
  if (!audit || activation.method !== "admin-override" || typeof activation.auditId !== "string" ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(activation.auditId) || !record.uid || !record.profileId) return false;
  // Only a canonical UID document can use the missing-profileId format. The
  // caller-editable activation link alone cannot bind a noncanonical profile.
  const auditPath = typeof audit.name === "string" ? audit.name.split("/") : [];
  const boundProfile = Object.hasOwn(audit, "profileId")
    ? audit.profileId === record.profileId
    : record.profileId === record.uid && auditPath.length === 7 &&
      auditPath[0] === "projects" && auditPath[2] === "databases" && auditPath[4] === "documents" &&
      auditPath[5] === "registration_audit" && auditPath[6] === activation.auditId;
  return boundProfile && audit.uid === record.uid && audit.targetUid === record.uid &&
    audit.action === "activate-admin-override" && audit.activationPath === "admin-override" && audit.identityVerificationAttested === true &&
    audit.newStatus === "Aktif" && ["Pending", "Menunggu Verifikasi", "Aktif"].includes(String(audit.previousStatus)) &&
    typeof audit.actorUid === "string" && !!audit.actorUid && typeof at === "string" && at === auditAt;
}
