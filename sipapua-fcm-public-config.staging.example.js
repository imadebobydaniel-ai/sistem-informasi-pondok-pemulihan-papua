/* Copy to sipapua-fcm-public-config.js only in the isolated staging release checkout. */
self.SIPAPUA_FIREBASE_CONFIG = Object.freeze({
    apiKey: 'REPLACE_WITH_VERIFIED_STAGING_WEB_API_KEY',
    authDomain: 'sipapua-qr-stg-boby.firebaseapp.com',
    projectId: 'sipapua-qr-stg-boby',
    storageBucket: 'REPLACE_WITH_VERIFIED_STAGING_STORAGE_BUCKET',
    messagingSenderId: 'REPLACE_WITH_VERIFIED_STAGING_PROJECT_NUMBER',
    appId: 'REPLACE_WITH_VERIFIED_STAGING_WEB_APP_ID'
});
self.SIPAPUA_APP_CHECK_CONFIG = Object.freeze({
    provider: 'recaptcha-enterprise',
    siteKey: 'REPLACE_WITH_STAGING_APPCHECK_ENTERPRISE_SITE_KEY'
});
self.SIPAPUA_PUSH_ENDPOINT = 'https://REPLACE_WITH_NEW_STAGING_WORKER.workers.dev';
self.SIPAPUA_PUSH_VAPID_KEY = 'REPLACE_WITH_STAGING_FIREBASE_VAPID_PUBLIC_KEY';
