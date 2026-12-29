const FIREBASE_JWKS = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const APPCHECK_JWKS = 'https://firebaseappcheck.googleapis.com/v1/jwks';
const MAX_BODY = 4096;
const MAX_RECIPIENTS = 1000;
const ADMIN_ROLES = new Set(['master', 'super_admin', 'admin']);
const jwksCache = new Map();

const json = (status, value, headers = {}) => new Response(status === 204 ? null : JSON.stringify(value), {
    status,
    headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        ...headers
    }
});

function configIsValid(env) {
    return /^[a-z][a-z0-9-]{4,29}$/.test(env.FIREBASE_PROJECT_ID || '') &&
        /^[1-9][0-9]{5,19}$/.test(env.FIREBASE_PROJECT_NUMBER || '') &&
        /^1:[0-9]+:web:[A-Za-z0-9]+$/.test(env.FIREBASE_WEB_APP_ID || '') &&
        env.FIREBASE_WEB_APP_ID.startsWith(`1:${env.FIREBASE_PROJECT_NUMBER}:web:`) &&
        /^https:\/\/[a-zA-Z0-9.-]+$/.test(env.ALLOWED_ORIGIN || '') &&
        env.DEVICE_DB && typeof env.DEVICE_DB.prepare === 'function' &&
        env.GOOGLE_FCM && typeof env.GOOGLE_FCM.fetch === 'function' &&
        typeof env.DEVICE_TOKEN_ENCRYPTION_KEY === 'string';
}

function decodeBase64Url(text) {
    const normalized = text.replace(/-/g, '+').replace(/_/g, '/');
    const bytes = Uint8Array.from(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=')), ch => ch.charCodeAt(0));
    return bytes;
}

function decodeJsonPart(part) {
    return JSON.parse(new TextDecoder().decode(decodeBase64Url(part)));
}

async function getJwks(url, fetcher, now) {
    const cached = jwksCache.get(url);
    if (cached && cached.expires > now) return cached.keys;
    const response = await fetcher(url, { headers: { Accept: 'application/json' }, redirect: 'error' });
    if (!response.ok) throw new Error('key-unavailable');
    const body = await response.json();
    if (!Array.isArray(body.keys) || !body.keys.length) throw new Error('key-unavailable');
    jwksCache.set(url, { keys: body.keys, expires: now + 10 * 60 * 1000 });
    return body.keys;
}

async function verifyJwt(token, url, issuer, audience, now, fetcher = fetch) {
    if (typeof token !== 'string' || token.length > 20000) throw new Error('token-invalid');
    const parts = token.split('.');
    if (parts.length !== 3) throw new Error('token-invalid');
    const header = decodeJsonPart(parts[0]);
    const claims = decodeJsonPart(parts[1]);
    if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new Error('token-invalid');
    const jwk = (await getJwks(url, fetcher, now)).find(key => key.kid === header.kid && key.kty === 'RSA');
    if (!jwk) throw new Error('token-invalid');
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    const signature = decodeBase64Url(parts[2]);
    const verified = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
    const nowSeconds = Math.floor(now / 1000);
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!verified || claims.iss !== issuer || !audiences.includes(audience) ||
        !Number.isFinite(claims.exp) || claims.exp <= nowSeconds ||
        !Number.isFinite(claims.iat) || claims.iat > nowSeconds + 60 ||
        typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 128) throw new Error('token-invalid');
    return claims;
}

async function readJson(request) {
    const length = Number(request.headers.get('Content-Length') || 0);
    if (length > MAX_BODY) throw new Error('body-limit');
    const text = await request.text();
    if (new TextEncoder().encode(text).length > MAX_BODY) throw new Error('body-limit');
    const body = JSON.parse(text);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('body-invalid');
    return body;
}

function bearer(request) {
    const value = request.headers.get('Authorization') || '';
    const match = /^Bearer ([A-Za-z0-9._~-]+)$/.exec(value);
    if (!match) throw new Error('auth-required');
    return match[1];
}

async function verifyRequest(request, env, now, fetcher) {
    const idToken = bearer(request);
    const appCheck = request.headers.get('X-Firebase-AppCheck') || '';
    const claims = await verifyJwt(
        idToken,
        FIREBASE_JWKS,
        `https://securetoken.google.com/${env.FIREBASE_PROJECT_ID}`,
        env.FIREBASE_PROJECT_ID,
        now,
        fetcher
    );
    const provider = claims.firebase?.sign_in_provider;
    if (provider === 'anonymous') throw new Error('auth-required');
    const attestation = await verifyJwt(
        appCheck,
        APPCHECK_JWKS,
        `https://firebaseappcheck.googleapis.com/${env.FIREBASE_PROJECT_NUMBER}`,
        `projects/${env.FIREBASE_PROJECT_NUMBER}`,
        now,
        fetcher
    );
    if (attestation.sub !== env.FIREBASE_WEB_APP_ID) throw new Error('app-check-required');
    return { uid: claims.sub, idToken };
}

async function firestoreDocument(project, path, idToken, fetcher) {
    const parts = path.split('/').map(encodeURIComponent).join('/');
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(project)}/databases/(default)/documents/${parts}`;
    const response = await fetcher(url, {
        headers: { Authorization: `Bearer ${idToken}`, Accept: 'application/json', 'Cache-Control': 'no-store' },
        cache: 'no-store', redirect: 'error'
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error('firestore-denied');
    return response.json();
}

function field(doc, name, kind = 'stringValue') {
    return doc?.fields?.[name]?.[kind];
}

async function activeAdmin(env, uid, idToken, readDocument = firestoreDocument) {
    const admin = await readDocument(env.FIREBASE_PROJECT_ID, `admin_users/${uid}`, idToken);
    const role = String(field(admin, 'role') || '').toLowerCase();
    return field(admin, 'status') === 'active' && ADMIN_ROLES.has(role);
}

function decodeKey(value) {
    let raw;
    try { raw = Uint8Array.from(atob(value), ch => ch.charCodeAt(0)); } catch (_) { throw new Error('server-config'); }
    if (raw.byteLength !== 32) throw new Error('server-config');
    return raw;
}

async function encryptToken(token, keyBytes) {
    const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(token));
    return { iv: btoa(String.fromCharCode(...iv)), cipher: btoa(String.fromCharCode(...new Uint8Array(ciphertext))) };
}

async function decryptToken(cipher, ivText, keyBytes) {
    const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['decrypt']);
    const iv = Uint8Array.from(atob(ivText), ch => ch.charCodeAt(0));
    const data = Uint8Array.from(atob(cipher), ch => ch.charCodeAt(0));
    const token = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, data);
    return new TextDecoder().decode(token);
}

async function rateLimit(env, key, limit, windowMs, now) {
    const start = Math.floor(now / windowMs) * windowMs;
    const result = await env.DEVICE_DB.prepare(`
        INSERT INTO push_rate_limits (bucket_key, window_start, count) VALUES (?, ?, 1)
        ON CONFLICT(bucket_key) DO UPDATE SET
          count = CASE WHEN push_rate_limits.window_start < excluded.window_start THEN 1 ELSE push_rate_limits.count + 1 END,
          window_start = excluded.window_start
        WHERE push_rate_limits.window_start < excluded.window_start OR push_rate_limits.count < ?
    `).bind(key, start, limit).run();
    return Number(result?.meta?.changes || 0) === 1;
}

async function rateGuard(request, uid, env, now) {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const ipHash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ip));
    const ipKey = [...new Uint8Array(ipHash)].map(byte => byte.toString(16).padStart(2, '0')).join('');
    if (!(await rateLimit(env, `ip:${ipKey}`, 120, 60_000, now))) return false;
    if (uid && !(await rateLimit(env, `uid:${uid}`, 30, 60_000, now))) return false;
    return true;
}

async function dispatch(messageId, caller, env, deps, now) {
    const message = await deps.firestoreDocument(env.FIREBASE_PROJECT_ID, `pengumuman_komsel/${messageId}`, caller.idToken);
    if (!message || field(message, 'pushRequested', 'booleanValue') !== true ||
        field(message, 'createdByUid') !== caller.uid || field(message, 'aktif', 'booleanValue') === false ||
        (field(message, 'target_jc') !== 'Semua JC' && field(message, 'target') !== 'Semua JC')) {
        throw new Error('message-not-dispatchable');
    }
    const countRow = await env.DEVICE_DB.prepare('SELECT COUNT(*) AS total FROM push_devices').first();
    const total = Number(countRow?.total || 0);
    if (total > MAX_RECIPIENTS) throw new Error('recipient-limit');

    const claim = await env.DEVICE_DB.prepare(
        'INSERT OR IGNORE INTO push_dispatches (message_id, requested_by, status, attempted_at, accepted_count, failed_count) VALUES (?, ?, ?, ?, 0, 0)'
    ).bind(messageId, caller.uid, 'claimed', now).run();
    if (Number(claim?.meta?.changes || 0) !== 1) return { duplicate: true, sent: 0, failed: 0 };

    const devices = await env.DEVICE_DB.prepare('SELECT uid, device_id, token_cipher, token_iv FROM push_devices').all();
    const title = String(field(message, 'judul') || 'Pesan Inbox SIPAPUA').replace(/[\r\n\u0000-\u001f]/g, ' ').trim().slice(0, 100) || 'Pesan Inbox SIPAPUA';
    const body = `${title} — buka Inbox untuk melihat isi pesan.`.slice(0, 180);
    const url = new URL(`/menu.html?inbox=${encodeURIComponent(messageId)}`, env.ALLOWED_ORIGIN).href;
    let sent = 0, failed = 0;
    for (let index = 0; index < devices.results.length; index += 20) {
        const batch = devices.results.slice(index, index + 20);
        const results = await Promise.all(batch.map(async device => {
            let token;
            try { token = await decryptToken(device.token_cipher, device.token_iv, deps.keyBytes); }
            catch (_) { return { device, invalid: true }; }
            try {
                const response = await env.GOOGLE_FCM.fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(env.FIREBASE_PROJECT_ID)}/messages:send`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        message: {
                            token,
                            data: { messageId, title, body },
                            webpush: { headers: { TTL: '3600', Urgency: 'normal' }, fcm_options: { link: url } }
                        }
                    })
                });
                const result = { device, ok: response.ok };
                if (!response.ok) {
                    result.invalid = response.status === 404;
                    try { const detail = await response.json(); result.invalid ||= /UNREGISTERED|INVALID_ARGUMENT/.test(JSON.stringify(detail)); } catch (_) { /* Status is sufficient. */ }
                }
                return result;
            } catch (_) { return { device, ok: false }; }
        }));
        for (const result of results) {
            if (result.ok) sent++;
            else failed++;
            if (result.invalid) await env.DEVICE_DB.prepare('DELETE FROM push_devices WHERE uid = ? AND device_id = ?').bind(result.device.uid, result.device.device_id).run();
        }
    }
    await env.DEVICE_DB.prepare('UPDATE push_dispatches SET status = ?, accepted_count = ?, failed_count = ? WHERE message_id = ?')
        .bind(failed ? (sent ? 'partial' : 'failed') : 'sent', sent, failed, messageId).run();
    return { duplicate: false, sent, failed };
}

export function createHandler({ verify = verifyRequest, firestoreDocument: firestoreReader = firestoreDocument, now = Date.now, fetcher = fetch } = {}) {
    return async function handle(request, env) {
        const origin = request.headers.get('Origin') || '';
        const cors = origin === env?.ALLOWED_ORIGIN;
        const headers = { Vary: 'Origin' };
        if (cors) {
            headers['Access-Control-Allow-Origin'] = origin;
            headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
            headers['Access-Control-Allow-Headers'] = 'Authorization, Content-Type, X-Firebase-AppCheck';
        }
        if (!cors || new URL(request.url).search) return json(403, { error: 'denied' }, headers);
        if (request.method === 'OPTIONS') return json(204, null, headers);
        if (request.method !== 'POST' || !/^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers.get('Content-Type') || '')) {
            return json(405, { error: 'method-not-allowed' }, headers);
        }
        if (!configIsValid(env)) return json(503, { error: 'sender-unavailable' }, headers);

        const timestamp = now();
        let caller;
        try { caller = await verify(request, env, timestamp, fetcher); }
        catch (_) { return json(403, { error: 'denied' }, headers); }
        if (!(await rateGuard(request, caller.uid, env, timestamp))) return json(429, { error: 'rate-limit' }, headers);
        let body;
        try { body = await readJson(request); }
        catch (_) { return json(400, { error: 'invalid-request' }, headers); }

        const deps = { firestoreDocument: (project, path, idToken) => firestoreReader(project, path, idToken, fetcher) };
        try { deps.keyBytes = decodeKey(env.DEVICE_TOKEN_ENCRYPTION_KEY); }
        catch (_) { return json(503, { error: 'sender-unavailable' }, headers); }

        const route = new URL(request.url).pathname;
        if (route === '/v1/devices/register') {
            const token = body.token;
            const deviceId = body.deviceId;
            if (typeof token !== 'string' || token.length < 100 || token.length > 4096 ||
                typeof deviceId !== 'string' || !/^[0-9a-f-]{36}$/i.test(deviceId) || body.platform !== 'web') {
                return json(400, { error: 'invalid-request' }, headers);
            }
            try {
                const profile = await deps.firestoreDocument(env.FIREBASE_PROJECT_ID, `users/${caller.uid}`, caller.idToken);
                if (!profile || (field(profile, 'uid') && field(profile, 'uid') !== caller.uid)) return json(403, { error: 'denied' }, headers);
                const encrypted = await encryptToken(token, deps.keyBytes);
                await env.DEVICE_DB.prepare('INSERT INTO push_devices (uid, device_id, token_cipher, token_iv, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(uid, device_id) DO UPDATE SET token_cipher = excluded.token_cipher, token_iv = excluded.token_iv, updated_at = excluded.updated_at')
                    .bind(caller.uid, deviceId, encrypted.cipher, encrypted.iv, timestamp).run();
                return json(200, { registered: true }, headers);
            } catch (_) { return json(503, { error: 'registration-unavailable' }, headers); }
        }
        if (route === '/v1/devices/revoke') {
            const deviceId = body.deviceId;
            if (typeof deviceId !== 'string' || !/^[0-9a-f-]{36}$/i.test(deviceId)) return json(400, { error: 'invalid-request' }, headers);
            try {
                await env.DEVICE_DB.prepare('DELETE FROM push_devices WHERE uid = ? AND device_id = ?').bind(caller.uid, deviceId).run();
                return json(200, { revoked: true }, headers);
            } catch (_) { return json(503, { error: 'revocation-unavailable' }, headers); }
        }
        if (route === '/v1/dispatch') {
            if (typeof body.messageId !== 'string' || !/^[A-Za-z0-9_-]{8,150}$/.test(body.messageId)) return json(400, { error: 'invalid-request' }, headers);
            try {
                if (!(await activeAdmin(env, caller.uid, caller.idToken, deps.firestoreDocument))) {
                    return json(403, { error: 'denied' }, headers);
                }
                const result = await dispatch(body.messageId, caller, env, deps, timestamp);
                return json(200, { accepted: true, ...result }, headers);
            } catch (error) {
                if (error?.message === 'recipient-limit') return json(429, { error: 'recipient-limit' }, headers);
                return json(503, { error: 'dispatch-unavailable' }, headers);
            }
        }
        return json(404, { error: 'not-found' }, headers);
    };
}

export default { fetch: createHandler() };
