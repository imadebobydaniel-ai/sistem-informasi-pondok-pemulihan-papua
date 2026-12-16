import { readJson, validateFilter, validateMutation } from "./validation.ts";
import { isActiveMember } from "./firestore-identity.ts";
import type { createIdentityReader } from "./firestore-identity.ts";
import type { createRequestSecurity } from "./security/request-security.ts";
import type { PosterStorage } from "./poster-storage.ts";
import { validatePoster } from "./poster-validation.ts";

const ADMIN_ROLES = new Set(["master", "super_admin"]);
const ROUTES = new Set(["/api/admin/session", "/api/member/session", "/api/admin/schedules", "/api/member/schedules", "/api/admin/audit", "/api/admin/drafts", "/api/admin/publish", "/api/admin/cancel", "/api/admin/delete", "/api/admin/posters", "/api/admin/resources", "/api/admin/categories"]);
const ACTION: Record<string, string> = { "/api/admin/drafts": "save", "/api/admin/publish": "publish", "/api/admin/cancel": "cancel", "/api/admin/delete": "delete" };
function reply(status: number, code: string, data?: unknown, requestId?: string, field?: string, conflicts?: unknown) { return Response.json(data === undefined ? { ok: false, code, error: "Permintaan tidak dapat diproses.", ...(requestId ? { requestId } : {}), ...(field ? { field } : {}), ...(Array.isArray(conflicts) ? { conflicts } : {}) } : { ok: true, data }, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } }); }
function cors(response: Response, origin: string | null, requestId: string) {
  response.headers.set("X-SIPAPUA-Request-ID", requestId);
  response.headers.set("Access-Control-Expose-Headers", "X-SIPAPUA-Request-ID");
  if (origin) { response.headers.set("Access-Control-Allow-Origin", origin); response.headers.set("Vary", "Origin"); }
  return response;
}
function apiPath(url: URL) {
  const path = url.pathname;
  const prefixes = [
    "/functions/v1/jadwal-pelayanan",
    "/jadwal-pelayanan"
  ];

  for (const prefix of prefixes) {
    if (path === prefix) return "/";
    if (path.startsWith(prefix + "/")) {
      return path.slice(prefix.length);
    }
  }

  return path;
}
async function readPosterBytes(request: Request, maxBytes: number) {
  if (!request.body) throw Object.assign(new Error("invalid_poster_size"), { status: 400, code: "invalid_poster_size" });
  const reader=request.body.getReader(),chunks:Uint8Array[]=[];let size=0;
  try {
    while(true){const {value,done}=await reader.read();if(done)break;size+=value.length;if(size>maxBytes){await reader.cancel();throw Object.assign(new Error("invalid_poster_size"),{status:413,code:"invalid_poster_size"});}chunks.push(value)}
  } finally { reader.releaseLock(); }
  const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length}return bytes;
}

export function createHandler({ verifyRequest, identityReader, repository, masterUid, posterStorage, corsOrigins = [] }: {
  verifyRequest: ReturnType<typeof createRequestSecurity>;
  identityReader: ReturnType<typeof createIdentityReader>;
  repository: {
    execute(name: string, payload: Record<string, unknown>): Promise<unknown>;
    writerRequest(name: string, payload: Record<string, unknown>, actor: { uid: string; role: string }, action: string): Promise<unknown>;
  };
  posterStorage?: PosterStorage;
  masterUid: string;
  corsOrigins?: readonly string[];
}) {
  if (!Array.isArray(corsOrigins) || corsOrigins.some((value) => {
    try { const parsed = new URL(value); return parsed.origin !== value || parsed.protocol !== "https:" && !(parsed.protocol === "http:" && ["127.0.0.1", "localhost"].includes(parsed.hostname)); }
    catch { return true; }
  })) throw new Error("cors_origin_configuration_denied");
  const identity = identityReader;
  return async (request: Request): Promise<Response> => {
    const origin = request.headers.get("origin");
    const suppliedRequestId = request.headers.get("x-sipapua-request-id") || "";
    const requestId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(suppliedRequestId) ? suppliedRequestId : crypto.randomUUID();
    if (request.method === "OPTIONS") {
      if (!origin || !corsOrigins.includes(origin)) return cors(reply(403, "origin_denied"), origin, requestId);
      return cors(new Response(null, { status: 204, headers: { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Headers": "authorization,content-type,x-firebase-appcheck,x-sipapua-request-id,x-jadwal-schedule-id", "Access-Control-Allow-Methods": "GET,POST,OPTIONS", "Vary": "Origin" } }), origin, requestId);
    }
    if (origin && !corsOrigins.includes(origin)) return cors(reply(403, "origin_denied"), origin, requestId);
    const url = new URL(request.url), path = apiPath(url);
    if (!ROUTES.has(path)) return cors(reply(404, "not_found"), origin, requestId);
    if (ACTION[path] || path === "/api/admin/posters" ? request.method !== "POST" : request.method !== "GET") return cors(reply(405, "method_not_allowed"), origin, requestId);
    let claims: Awaited<ReturnType<typeof verifyRequest>>;
    let conflictScheduleId = "";
    let conflictSchedule: Record<string, unknown> | undefined;
    let verifiedAdminActor: { uid: string; role: string } | undefined;
    try {
      claims = await verifyRequest(request);
    } catch (error) {
      const status = error instanceof Error && "status" in error ? error.status : undefined;
      const code = error instanceof Error ? error.message : "";
      if (status === 401 && ["authentication_required", "app_check_required", "invalid_identity_token", "invalid_app_check", "identity_inactive"].includes(code)) {
        return cors(reply(401, code), origin, requestId);
      }
      return cors(reply(503, "auth_account_status_unavailable"), origin, requestId);
    }
    const { uid, idToken, emailVerified } = claims;
    try {
      let actor: { uid: string; role: string };
      if (path.startsWith("/api/admin/")) {
        const admin = await identity.admin(uid, idToken);
        const role = String(admin?.role || "").trim().toLowerCase();
        if (!admin?.found || admin.status !== "active" || !ADMIN_ROLES.has(role) || uid === masterUid && (role !== "master" || admin.protected !== true)) return cors(reply(403, "administrator_denied"), origin, requestId);
        actor = { uid, role };
        verifiedAdminActor = actor;
      } else {
        const member = await identity.member(uid, idToken);
        const auditId = typeof member?.activation?.auditId === "string" ? member.activation.auditId : "";
        const audit = !emailVerified && member?.uid === uid && member.status === "Aktif" && member.activation?.method === "admin-override" && /^[A-Za-z0-9_-]{1,128}$/.test(auditId) ? await identity.readActivationAudit(auditId, idToken) : null;
        if (!isActiveMember(member, emailVerified, audit)) return cors(reply(403, "member_access_denied"), origin, requestId);
        actor = { uid, role: "member" };
      }
      if (path.endsWith("/session")) return cors(reply(200, "ok", actor), origin, requestId);
      if (path === "/api/member/schedules") {
        const rows = await repository.execute("api_member_list", validateFilter(url.searchParams));
        const projected = Array.isArray(rows) ? await Promise.all(rows.map(async row => {
          const { posterPath, ...publicRow } = row as Record<string, unknown>;
          let posterUrl: string | undefined;
          if (typeof posterPath === "string" && posterStorage) { try { posterUrl = await posterStorage.signedUrl(posterPath); } catch { /* Keep schedule visible with its image fallback. */ } }
          return { ...publicRow, ...(posterUrl ? { posterUrl } : {}) };
        })) : rows;
        return cors(reply(200, "ok", projected), origin, requestId);
      }
      if (path === "/api/admin/schedules") {
        const rows = await repository.writerRequest("api_admin_list", { operationId: crypto.randomUUID() }, actor, "admin_read");
        const projected = Array.isArray(rows) ? await Promise.all(rows.map(async row => { const item = row as Record<string, unknown>; let posterUrl: string | null = null; if (typeof item.poster_path === "string" && posterStorage) { try { posterUrl = await posterStorage.signedUrl(item.poster_path); } catch { /* Honest unavailable image state is represented by null. */ } } return { ...item, posterUrl }; })) : rows;
        return cors(reply(200, "ok", projected), origin, requestId);
      }
      if (path === "/api/admin/resources") return cors(reply(200, "ok", await repository.writerRequest("api_resource_list", { operationId: crypto.randomUUID() }, actor, "resource_read")), origin, requestId);
      if (path === "/api/admin/categories") return cors(reply(200, "ok", await repository.writerRequest("api_category_list", { operationId: crypto.randomUUID() }, actor, "resource_read")), origin, requestId);
      if (path === "/api/admin/posters") {
        if (!posterStorage) throw Object.assign(new Error("poster_storage_unavailable"), { status: 503, code: "poster_storage_unavailable" });
        const length = Number(request.headers.get("content-length") || 0);
        if (length > 2 * 1024 * 1024) throw Object.assign(new Error("invalid_poster_size"), { status: 413, code: "invalid_poster_size" });
        const scheduleId = request.headers.get("x-jadwal-schedule-id") || "";
        const contentType = request.headers.get("content-type") || "";
        const bytes = await readPosterBytes(request, 2 * 1024 * 1024);
        validatePoster(bytes, contentType);
        const uploaded = await posterStorage.upload(scheduleId, bytes, contentType);
        return cors(reply(200, "ok", uploaded), origin, requestId);
      }
      if (path === "/api/admin/audit") {
        const scheduleId = url.searchParams.get("scheduleId") || "";
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(scheduleId)) return cors(reply(400, "invalid_schedule_id"), origin, requestId);
        return cors(reply(200, "ok", await repository.writerRequest("api_audit_list", { scheduleId, operationId: crypto.randomUUID() }, actor, "audit_read")), origin, requestId);
      }
      const body = await readJson(request);
      validateMutation(path, body);
      conflictScheduleId = path.endsWith("/publish") ? String(body.scheduleId || "") : String((body.schedule as Record<string, unknown> | undefined)?.id || "");
      if (path.endsWith("/drafts") && body.schedule && typeof body.schedule === "object" && !Array.isArray(body.schedule)) conflictSchedule = body.schedule as Record<string, unknown>;
      const action = ACTION[path];
      const rpc = path.endsWith("/drafts") ? "api_save_draft" : path.endsWith("/publish") ? "api_publish" : path.endsWith("/cancel") ? "api_cancel" : "api_delete";
      const result = await repository.writerRequest(rpc, body, actor, action) as Record<string, unknown>;
      if (path === "/api/admin/delete" && typeof result.posterPath === "string" && posterStorage) {
        try { await posterStorage.remove(result.posterPath); result.posterCleanup = "removed"; }
        catch { result.posterCleanup = "pending"; }
      }
      return cors(reply(200, "ok", result), origin, requestId);
    } catch (error) {
      const code = (error as any)?.code || "schedule_store_unavailable";
      const status = Number.isInteger((error as any)?.status) ? (error as any).status : code === "schedule_conflict" || code === "revision_or_state_conflict" ? 409 : code.startsWith("invalid_") ? 400 : 503;
      const fields: Record<string,string> = { invalid_title:"title", invalid_theme:"theme", invalid_area:"area", invalid_category:"category", invalid_date:"date", invalid_start_time:"startTime", invalid_end_time:"endTime", invalid_time_range:"endTime", invalid_venue:"venue", invalid_leader:"leader", invalid_officers:"officers", duplicate_personnel:"officers" };
      const allowedFields = new Set(["title","theme","area","category","date","startTime","endTime","venue","leader","officers"]);
      const candidateField = fields[code] || ((error as any)?.field as string | undefined);
      const rejectedField = candidateField && allowedFields.has(candidateField) ? candidateField : undefined;
      const sqlState = typeof (error as any)?.sqlState === "string" && /^[0-9A-Z]{5}$/.test((error as any).sqlState) ? (error as any).sqlState : undefined;
      const constraint = typeof (error as any)?.constraint === "string" && /^[a-zA-Z0-9_]{1,100}$/.test((error as any).constraint) ? (error as any).constraint : undefined;
      console.warn("[jadwal-pelayanan]", JSON.stringify({ requestId, endpoint: path, status, validationCode: code, rejectedField, sqlState, constraint }));
      let conflictDetails: unknown;
      if (code === "schedule_conflict" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(conflictScheduleId) && verifiedAdminActor) {
        try { conflictDetails = await repository.writerRequest("api_conflict_details", { scheduleId: conflictScheduleId, ...(conflictSchedule ? { schedule: conflictSchedule } : {}), operationId: crypto.randomUUID() }, verifiedAdminActor, "admin_read"); }
        catch { /* Keep the safe conflict response when detail lookup is unavailable. */ }
      }
      return cors(reply(status, code, undefined, requestId, rejectedField, conflictDetails), origin, requestId);
    }
  };
}
