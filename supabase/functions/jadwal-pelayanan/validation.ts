const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const areas = new Set(["ABE", "STN", "DYO", "ARS1", "ARS2"]);
function validDate(value: string) { const parsed = new Date(`${value}T00:00:00.000Z`); return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value; }
export function validateFilter(params: URLSearchParams) {
  const area = params.get("area") || "", category = params.get("category") || "", from = params.get("from") || "", to = params.get("to") || "";
  if (area && !["abepura", "sentani", "doyo", "arso-1", "arso-2"].includes(area) || category && (!category.trim() || category.trim().length > 80) ||
    from && (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !validDate(from)) || to && (!/^\d{4}-\d{2}-\d{2}$/.test(to) || !validDate(to)) || from && to && from > to) throw Object.assign(new Error("invalid_filter"), { status: 400, code: "invalid_filter" });
  return { area, category, from, to };
}
export async function readJson(request: Request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") || "")) throw Object.assign(new Error("content_type"), { status: 415, code: "content_type" });
  if (!request.body) throw Object.assign(new Error("invalid_json"), { status: 400, code: "invalid_json" });
  const reader = request.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 65536) { await reader.cancel(); throw Object.assign(new Error("payload_too_large"), { status: 413, code: "payload_too_large" }); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size); let offset = 0; for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  try { const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(); return value; }
  catch { throw Object.assign(new Error("invalid_json"), { status: 400, code: "invalid_json" }); }
}
export function validateMutation(path: string, body: Record<string, unknown>) {
  const allowed = path.endsWith("/drafts") ? ["schedule", "expectedRevision", "operationId"] : ["scheduleId", "expectedRevision", "operationId"];
  if (Object.keys(body).some((key) => !allowed.includes(key)) || Object.hasOwn(body, "actorUid") || Object.hasOwn(body, "actorRole") || !uuid.test(String(body.operationId || "")) || !Number.isSafeInteger(body.expectedRevision)) throw Object.assign(new Error("invalid_request"), { status: 400, code: "invalid_request" });
  if (path.endsWith("/drafts")) {
    if ((body.expectedRevision as number) < 0 || !body.schedule || typeof body.schedule !== "object") throw Object.assign(new Error("invalid_request"), { status: 400, code: "invalid_request" });
    const s = body.schedule as Record<string, unknown>;
    const invalid = (code: string) => { throw Object.assign(new Error(code), { status: 400, code }); };
    const allowedSchedule = new Set(["id", "area", "category", "title", "date", "startTime", "endTime", "venueId", "leaderId", "leaderName", "officers", "theme", "scripture", "publicNotes", "internalNotes", "posterPath"]);
    const uuidValue = (value: unknown) => typeof value === "string" && uuid.test(value);
    const validName = (value: unknown) => typeof value === "string" && value.trim().length > 0 && value.trim().length <= 120;
    const validOfficers = (value: unknown) => Array.isArray(value) && value.length <= 20 && value.every((officer) => {
      if (!officer || typeof officer !== "object" || Array.isArray(officer)) return false;
      const row = officer as Record<string, unknown>;
      if (Object.keys(row).some((key) => !["personId", "name", "role"].includes(key)) || typeof row.role !== "string" || !row.role.trim() || row.role.trim().length > 80) return false;
      const hasId = Object.hasOwn(row, "personId"), hasName = Object.hasOwn(row, "name");
      return (hasId ? uuidValue(row.personId) : false) && (!hasName || validName(row.name)) || (!hasId && hasName && validName(row.name));
    });
    if (Object.keys(s).some((key) => !allowedSchedule.has(key))) invalid("invalid_schedule_fields");
    if (Object.hasOwn(s, "posterPath") && s.posterPath !== null && (typeof s.posterPath !== "string" || s.posterPath.split("/")[0] !== s.id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(jpg|png|webp)$/i.test(s.posterPath.split("/")[1] || "") || s.posterPath.split("/").length !== 2)) invalid("invalid_poster_path");
    if (!uuid.test(String(s.id || ""))) invalid("invalid_schedule_id");
    if (!areas.has(String(s.area || ""))) invalid("invalid_area");
    if (typeof s.category !== "string" || !s.category.trim() || s.category.trim().length > 80) invalid("invalid_category");
    if (typeof s.title !== "string" || !s.title.trim() || s.title.length > 160) invalid("invalid_title");
    if (typeof s.theme !== "string" || !s.theme.trim() || s.theme.length > 150) invalid("invalid_theme");
    if (typeof s.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s.date) || !validDate(s.date)) invalid("invalid_date");
    if (typeof s.startTime !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(s.startTime)) invalid("invalid_start_time");
    if (typeof s.endTime !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(s.endTime)) invalid("invalid_end_time");
    if (s.startTime >= s.endTime) invalid("invalid_time_range");
    if (!uuidValue(s.venueId)) invalid("invalid_venue");
    if (Object.hasOwn(s, "leaderId") ? !uuidValue(s.leaderId) : !validName(s.leaderName)) invalid("invalid_leader");
    if (Object.hasOwn(s, "leaderName") && !validName(s.leaderName)) invalid("invalid_leader");
    if (Object.hasOwn(s, "officers") && !validOfficers(s.officers)) invalid("invalid_officers");
  } else if (!uuid.test(String(body.scheduleId || "")) || (body.expectedRevision as number) < 1) throw Object.assign(new Error("invalid_request"), { status: 400, code: "invalid_request" });
}
