import { validatePoster } from "./poster-validation.ts";

const BUCKET = "jadwal-posters";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UUID_BODY = UUID.source.slice(1, -1);
const PATH = new RegExp(`^(${UUID_BODY})/(${UUID_BODY})\\.(jpg|png|webp)$`, "i");

export type PosterStorage = {
  upload(scheduleId: string, bytes: Uint8Array, contentType: string): Promise<{ path: string; url: string }>;
  remove(path: string): Promise<void>;
  signedUrl(path: string): Promise<string>;
};

export function createSupabasePosterStorage({ projectUrl, serviceRoleKey, fetcher = fetch }: {
  projectUrl: string; serviceRoleKey: string; fetcher?: typeof fetch;
}): PosterStorage {
  const base = new URL(projectUrl);
  if (base.protocol !== "https:" || !base.hostname.endsWith(".supabase.co") || base.pathname !== "/" || base.search || base.hash || !serviceRoleKey.trim()) {
    throw new Error("poster_storage_configuration_denied");
  }
  const headers = { apikey: serviceRoleKey, authorization: `Bearer ${serviceRoleKey}` };
  const signedUrlCache = new Map<string, { url: string; expiresAt: number }>();
  const safePath = (path: string) => {
    if (!PATH.test(path)) throw Object.assign(new Error("poster_path_denied"), { status: 400, code: "poster_path_denied" });
    return path;
  };
  return {
    async signedUrl(path) {
      const checked = safePath(path);
      const cached = signedUrlCache.get(checked);
      if (cached && cached.expiresAt > Date.now()) return cached.url;
      const response = await fetcher(`${base.origin}/storage/v1/object/sign/${BUCKET}/${checked.split("/").map(encodeURIComponent).join("/")}`, {
        method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ expiresIn: 3600 }), signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw Object.assign(new Error("poster_sign_failed"), { status: 503, code: "poster_sign_failed" });
      const result = await response.json().catch(() => null);
      if (!result || typeof result.signedURL !== "string" || !result.signedURL.startsWith(`/object/sign/${BUCKET}/`)) throw Object.assign(new Error("poster_sign_failed"), { status: 503, code: "poster_sign_failed" });
      const url = `${base.origin}/storage/v1${result.signedURL}`;
      signedUrlCache.set(checked, { url, expiresAt: Date.now() + 50 * 60 * 1000 });
      return url;
    },
    async upload(scheduleId, bytes, declaredType) {
      if (!UUID.test(scheduleId)) throw Object.assign(new Error("invalid_schedule_id"), { status: 400, code: "invalid_schedule_id" });
      const { contentType, objectKey } = validatePoster(bytes, declaredType);
      const path = `${scheduleId}/${objectKey}`;
      const response = await fetcher(`${base.origin}/storage/v1/object/${BUCKET}/${path.split("/").map(encodeURIComponent).join("/")}`, {
        method: "POST", headers: { ...headers, "content-type": contentType, "cache-control": "31536000", "x-upsert": "false" }, body: bytes,
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw Object.assign(new Error("poster_upload_failed"), { status: 503, code: "poster_upload_failed" });
      return { path, url: await this.signedUrl(path) };
    },
    async remove(path) {
      const checked = safePath(path);
      signedUrlCache.delete(checked);
      const response = await fetcher(`${base.origin}/storage/v1/object/${BUCKET}`, {
        method: "DELETE", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ prefixes: [checked] }),
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw Object.assign(new Error("poster_remove_failed"), { status: 503, code: "poster_remove_failed" });
    },
  };
}
