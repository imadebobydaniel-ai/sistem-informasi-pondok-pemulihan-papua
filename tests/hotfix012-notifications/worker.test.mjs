import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandler } from '../../workers/sipapua-push-sender/src/worker.mjs';

const uid = 'synthetic-admin-001';
const messageId = 'syntheticInboxMsg001';
const appId = '1:123456789012:web:syntheticabcd';
const key = Buffer.alloc(32, 7).toString('base64');
const fields = values => ({ fields: Object.fromEntries(Object.entries(values).map(([name, value]) => [name,
    typeof value === 'boolean' ? { booleanValue: value } : { stringValue: value }])) });

function fixture({ admin = true, verifyError = false } = {}) {
    const devices = new Map();
    const dispatches = new Map();
    const counters = new Map();
    const fcmCalls = [];
    let now = 1_800_000_000_000;
    const db = { prepare(sql) {
        let args = [];
        const stmt = {
            bind(...values) { args = values; return stmt; },
            async run() {
                if (sql.includes('push_rate_limits')) {
                    const [bucket, windowStart, limit] = args;
                    const previous = counters.get(bucket);
                    if (!previous || previous.windowStart < windowStart) counters.set(bucket, { windowStart, count: 1 });
                    else if (previous.count < limit) previous.count++;
                    else return { meta: { changes: 0 } };
                    return { meta: { changes: 1 } };
                }
                if (sql.includes('INSERT INTO push_devices')) devices.set(`${args[0]}:${args[1]}`, { uid: args[0], device_id: args[1], token_cipher: args[2], token_iv: args[3] });
                if (sql.includes('DELETE FROM push_devices')) devices.delete(`${args[0]}:${args[1]}`);
                if (sql.includes('INSERT OR IGNORE INTO push_dispatches')) {
                    if (dispatches.has(args[0])) return { meta: { changes: 0 } };
                    dispatches.set(args[0], { status: 'claimed' });
                    return { meta: { changes: 1 } };
                }
                if (sql.includes('UPDATE push_dispatches')) dispatches.set(args[3], { status: args[0] });
                return { meta: { changes: 1 } };
            },
            async first() { return { total: devices.size }; },
            async all() { return { results: [...devices.values()] }; }
        };
        return stmt;
    }};
    const firestoreDocument = async (_project, path) => {
        if (path === `admin_users/${uid}`) return fields({ role: admin ? 'admin' : 'viewer', status: 'active' });
        if (path === `users/${uid}`) return fields({ uid });
        if (path === `pengumuman_komsel/${messageId}`) return fields({
            judul: 'Synthetic inbox message', target_jc: 'Semua JC', aktif: true,
            pushRequested: true, createdByUid: uid
        });
        return null;
    };
    const verify = async () => {
        if (verifyError) throw new Error('synthetic invalid credentials');
        return { uid, idToken: 'synthetic-firebase-id-token' };
    };
    const handler = createHandler({ verify, firestoreDocument, now: () => now });
    const env = {
        FIREBASE_PROJECT_ID: 'synthetic-project', FIREBASE_PROJECT_NUMBER: '123456789012',
        FIREBASE_WEB_APP_ID: appId, ALLOWED_ORIGIN: 'https://staging.example.test',
        DEVICE_DB: db, DEVICE_TOKEN_ENCRYPTION_KEY: key,
        GOOGLE_FCM: { async fetch(url, options) { fcmCalls.push({ url, body: JSON.parse(options.body) }); return new Response('{}', { status: 200 }); } }
    };
    const request = (path, body) => new Request(`https://sender.example.test${path}`, {
        method: 'POST', headers: {
            Origin: env.ALLOWED_ORIGIN, 'Content-Type': 'application/json',
            Authorization: 'Bearer synthetic-token', 'X-Firebase-AppCheck': 'synthetic-app-check'
        }, body: JSON.stringify(body)
    });
    return { handler, env, request, devices, dispatches, fcmCalls, setNow: value => { now = value; } };
}

test('requires verified Firebase authentication and App Check before handling a request', async () => {
    const f = fixture({ verifyError: true });
    const response = await f.handler(f.request('/v1/dispatch', { messageId }), f.env);
    assert.equal(response.status, 403);
    assert.equal(f.fcmCalls.length, 0);
});

test('registers an opted-in synthetic device with encrypted token material', async () => {
    const f = fixture();
    const token = 'synthetic-fcm-token-'.padEnd(128, 'x');
    const response = await f.handler(f.request('/v1/devices/register', {
        token, deviceId: '11111111-2222-4333-8444-555555555555', platform: 'web'
    }), f.env);
    assert.equal(response.status, 200);
    const stored = [...f.devices.values()][0];
    assert.ok(stored);
    assert.equal(stored.token_cipher.includes(token), false);
});

test('revokes only the caller owned synthetic device', async () => {
    const f = fixture();
    const deviceId = '11111111-2222-4333-8444-555555555555';
    f.devices.set(`${uid}:${deviceId}`, { uid, device_id: deviceId, token_cipher: 'cipher', token_iv: 'iv' });
    const response = await f.handler(f.request('/v1/devices/revoke', { deviceId }), f.env);
    assert.equal(response.status, 200);
    assert.equal(f.devices.size, 0);
});

test('denies a non-writer Administrator before dispatching', async () => {
    const f = fixture({ admin: false });
    const response = await f.handler(f.request('/v1/dispatch', { messageId }), f.env);
    assert.equal(response.status, 403);
    assert.equal(f.fcmCalls.length, 0);
});

test('dispatches an authorized global Inbox message once and treats replay idempotently', async () => {
    const f = fixture();
    await f.handler(f.request('/v1/devices/register', {
        token: 'synthetic-fcm-token-'.padEnd(128, 'x'),
        deviceId: '11111111-2222-4333-8444-555555555555', platform: 'web'
    }), f.env);
    const first = await f.handler(f.request('/v1/dispatch', { messageId }), f.env);
    const second = await f.handler(f.request('/v1/dispatch', { messageId }), f.env);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(f.fcmCalls.length, 1);
    assert.equal(JSON.parse(await second.text()).duplicate, true);
    assert.match(f.fcmCalls[0].body.message.webpush.fcm_options.link, /menu\.html\?inbox=syntheticInboxMsg001$/);
});
