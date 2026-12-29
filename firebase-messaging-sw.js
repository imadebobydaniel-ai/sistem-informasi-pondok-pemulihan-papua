/* Data-only FCM messages are rendered once here while the page is in background. */
importScripts('https://www.gstatic.com/firebasejs/12.18.0/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/12.18.0/firebase-messaging-compat.js');
importScripts('/sipapua-fcm-public-config.js');

if (self.SIPAPUA_FIREBASE_CONFIG &&
    /^[a-z][a-z0-9-]{4,29}$/.test(self.SIPAPUA_FIREBASE_CONFIG.projectId || '') &&
    /^1:[0-9]+:web:[a-zA-Z0-9]+$/.test(self.SIPAPUA_FIREBASE_CONFIG.appId || '')) {
    firebase.initializeApp(self.SIPAPUA_FIREBASE_CONFIG);
    const messaging = firebase.messaging();
    messaging.onBackgroundMessage(payload => {
        const data = payload?.data || {};
        if (!/^[A-Za-z0-9_-]{8,150}$/.test(data.messageId || '')) return;
        const url = new URL(`/menu.html?inbox=${encodeURIComponent(data.messageId)}`, self.location.origin).href;
        return self.registration.showNotification(String(data.title || 'Pesan Inbox SIPAPUA').slice(0, 100), {
            body: String(data.body || 'Ada pesan baru di Inbox SIPAPUA.').slice(0, 180),
            tag: `sipapua-inbox-${data.messageId}`,
            renotify: false,
            data: { messageId: data.messageId, url }
        });
    });
}

self.addEventListener('notificationclick', event => {
    event.notification.close();
    const data = event.notification.data || {};
    if (!/^[A-Za-z0-9_-]{8,150}$/.test(data.messageId || '')) return;
    const target = new URL(`/menu.html?inbox=${encodeURIComponent(data.messageId)}`, self.location.origin).href;
    event.waitUntil((async () => {
        const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        for (const client of windows) {
            if (new URL(client.url).origin === self.location.origin && new URL(client.url).pathname.endsWith('/menu.html')) {
                await client.navigate(target);
                return client.focus();
            }
        }
        return self.clients.openWindow(target);
    })());
});
