(function (root) {
    'use strict';

    const config = () => ({
        endpoint: String(root.SIPAPUA_PUSH_ENDPOINT || '').replace(/\/$/, ''),
        vapidKey: String(root.SIPAPUA_PUSH_VAPID_KEY || '').trim()
    });
    const jsonHeaders = { 'Content-Type': 'application/json' };

    function supported() {
        return Boolean(root.isSecureContext && root.Notification && root.navigator?.serviceWorker &&
            root.firebase?.messaging && root.firebase.messaging.isSupported);
    }

    async function getMessaging() {
        if (!supported()) throw new Error('Perangkat ini tidak mendukung notifikasi web SIPAPUA.');
        if (!(await root.firebase.messaging.isSupported())) throw new Error('Browser ini tidak mendukung notifikasi web SIPAPUA.');
        return root.firebase.messaging();
    }

    function deviceId(uid) {
        const key = `sipapua.push.device.${uid}`;
        let id = root.localStorage.getItem(key);
        if (!id) {
            id = root.crypto.randomUUID();
            root.localStorage.setItem(key, id);
        }
        return id;
    }

    async function appCheckToken() {
        if (!root.SIPAPUA_APP_CHECK?.prepare) throw new Error('App Check tidak tersedia.');
        return root.SIPAPUA_APP_CHECK.prepare(root.firebase)();
    }

    async function request(path, payload, user) {
        const { endpoint } = config();
        if (!/^https:\/\//i.test(endpoint)) throw new Error('Layanan push belum dikonfigurasi.');
        if (!user || user.isAnonymous) throw new Error('Login anggota diperlukan.');
        const [idToken, checkToken] = await Promise.all([
            stage('AUTH', () => user.getIdToken()),
            stage('APP-CHECK', appCheckToken)
        ]);
        const response = await stage('WORKER-NETWORK', () => root.fetch(endpoint + path, {
            method: 'POST', cache: 'no-store', credentials: 'omit', redirect: 'error',
            headers: { ...jsonHeaders, Authorization: `Bearer ${idToken}`, 'X-Firebase-AppCheck': checkToken },
            body: JSON.stringify(payload)
        }));
        if (!response.ok) throw new Error(`WORKER-HTTP-${response.status}: Permintaan notifikasi ditolak.`);
        return stage('WORKER-RESPONSE', () => response.json());
    }

    async function stage(name, operation) {
        try { return await operation(); }
        catch (error) {
            const code = typeof error?.code === 'string' && /^[a-z0-9-]+\/[a-z0-9-]+$/i.test(error.code)
                ? ` (${error.code})` : '';
            throw new Error(`${name}${code}: Notifikasi belum dapat dikonfirmasi.`);
        }
    }

    async function registerDevice(user, prompt) {
        if (!user || user.isAnonymous) throw new Error('Login anggota diperlukan.');
        const { vapidKey } = config();
        if (!supported()) throw new Error('BROWSER-UNSUPPORTED: Notifikasi web tidak didukung.');
        const permission = prompt
            ? await stage('PERMISSION', () => root.Notification.requestPermission())
            : root.Notification.permission;
        if (permission !== 'granted') throw new Error('PERMISSION: Izin notifikasi belum diberikan.');
        const registration = await stage('SERVICE-WORKER', () => root.navigator.serviceWorker.register('/firebase-messaging-sw.js', { scope: '/' }));
        const messaging = await stage('FCM-SUPPORT', getMessaging);
        const options = { serviceWorkerRegistration: registration };
        if (vapidKey) options.vapidKey = vapidKey;
        const token = await stage('FCM-TOKEN', () => messaging.getToken(options));
        if (typeof token !== 'string' || !token) throw new Error('FCM-TOKEN: Token perangkat tidak tersedia.');
        if (root.firebase.auth().currentUser?.uid !== user.uid) throw new Error('AUTH: Sesi berubah.');
        const result = await request('/v1/devices/register', { token, deviceId: deviceId(user.uid), platform: 'web' }, user);
        if (result?.registered !== true) throw new Error('WORKER-ACK: Registrasi server belum dikonfirmasi.');
        if (root.firebase.auth().currentUser?.uid !== user.uid) throw new Error('AUTH: Sesi berubah.');
        root.localStorage.setItem(`sipapua.push.enabled.${user.uid}`, '1');
        return { enabled: true };
    }

    async function enable(firebase, user) {
        return registerDevice(user, true);
    }

    async function resume(firebase, user) {
        if (!enabled(user)) return { enabled: false };
        // Reconcile a previously opted-in device; never ask for permission on page load.
        return registerDevice(user, false);
    }

    async function revoke(firebase, user) {
        if (!user || user.isAnonymous) return { revoked: false };
        const id = deviceId(user.uid);
        await request('/v1/devices/revoke', { deviceId: id }, user);
        root.localStorage.removeItem(`sipapua.push.enabled.${user.uid}`);
        try { await (await getMessaging()).deleteToken(); } catch (_) { /* The server-side token was already revoked. */ }
        return { revoked: true };
    }

    function enabled(user) {
        return Boolean(user && root.localStorage.getItem(`sipapua.push.enabled.${user.uid}`) === '1');
    }

    async function dispatch(messageId, user) {
        if (!/^[A-Za-z0-9_-]{8,150}$/.test(String(messageId || ''))) throw new Error('ID pesan tidak valid.');
        return request('/v1/dispatch', { messageId }, user);
    }

    function messageUrl(messageId) {
        return new URL(`/menu.html?inbox=${encodeURIComponent(messageId)}`, root.location.origin).href;
    }

    async function showForegroundMessage(payload) {
        const data = payload?.data || {};
        if (!/^[A-Za-z0-9_-]{8,150}$/.test(data.messageId || '')) return;
        const registration = await root.navigator.serviceWorker.ready;
        await registration.showNotification(String(data.title || 'Pesan Inbox SIPAPUA').slice(0, 100), {
            body: String(data.body || 'Ada pesan baru di Inbox SIPAPUA.').slice(0, 180),
            tag: `sipapua-inbox-${data.messageId}`,
            renotify: false,
            data: { messageId: data.messageId, url: messageUrl(data.messageId) }
        });
    }

    async function listen(firebase, callback) {
        const messaging = await getMessaging();
        return messaging.onMessage(async payload => {
            try { await showForegroundMessage(payload); } catch (_) { /* Inbox realtime remains available. */ }
            if (typeof callback === 'function') callback(payload?.data || {});
        });
    }

    root.SIPAPUA_PUSH = Object.freeze({ supported, enable, resume, revoke, enabled, dispatch, listen });
    if (typeof module === 'object' && module.exports) module.exports = root.SIPAPUA_PUSH;
})(typeof window === 'object' ? window : globalThis);
