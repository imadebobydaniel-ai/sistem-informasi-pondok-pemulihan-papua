/* Copy to sipapua-fcm-public-config.js only in the isolated staging release checkout. */
self.SIPAPUA_FIREBASE_CONFIG = Object.freeze({
    apiKey: 'AIzaSyA6_YU30GWzKH07HQeK387KwGcNeCSRkaM',
    authDomain: 'sipapua-qr-stg-boby.firebaseapp.com',
    projectId: 'sipapua-qr-stg-boby',
    storageBucket: 'sipapua-qr-stg-boby.firebasestorage.app',
    messagingSenderId: '1058899168814',
    appId: '1:1058899168814:web:fe1ce62b49b5378cc1d9bf'
});
self.SIPAPUA_APP_CHECK_CONFIG = Object.freeze({
    provider: 'recaptcha-enterprise',
    siteKey: '6LcepNEtAAAAAFuRFqJWbzCbkdWXzKYf_xr7kQ_i'
});
self.SIPAPUA_PUSH_ENDPOINT = 'https://sipapua-notification-sender-stg.bobydaniel4.workers.dev';
self.SIPAPUA_PUSH_VAPID_KEY = 'REPLACE_WITH_STAGING_FIREBASE_VAPID_PUBLIC_KEY';
