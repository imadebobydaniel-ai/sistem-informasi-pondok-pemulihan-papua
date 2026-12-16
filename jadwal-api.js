(function (root) {
  "use strict";
  const loopback = root.location.protocol === "http:" && ["127.0.0.1", "localhost", "::1"].includes(root.location.hostname);
  const messages = {
    400: "Layanan menolak isian jadwal yang tidak dapat dipetakan ke kolom. Gunakan referensi permintaan untuk diagnosis.", 401: "Sesi atau pemeriksaan aplikasi tidak valid.",
    403: "Akses jadwal ditolak.", 409: "Jadwal berubah atau berbenturan. Muat ulang dan periksa perubahan.",
    503: "Layanan jadwal tidak tersedia. Coba lagi.",
  };
  const firebaseConfig = Object.freeze({
    apiKey: "AIzaSyDU2rk0rIF-sos_Sj7C5IMM9dU8z8p_VJM",
    authDomain: "boby-apps-project.firebaseapp.com",
    projectId: "boby-apps-project",
    appId: "1:125984859692:web:09f75df5d2e4b6e3bcd389",
  });
  const productionDefaults = Object.freeze({
    endpoint: "https://cfnimvrxrnmefmxtzqks.supabase.co/functions/v1/jadwal-pelayanan",
    supabaseUrl: "https://cfnimvrxrnmefmxtzqks.supabase.co",
    publishableKey: "sb_publishable_wgucJVERaaymia6eNj2riw_oL31966i",
    realtimeSdkUrl: "https://esm.sh/@supabase/supabase-js@2.91.0",
    appCheckSiteKey: root.SIPAPUA_APPCHECK_SITE_KEY || "",
  });
  const config = root.SIPAPUA_JADWAL_CONFIG || productionDefaults;

  function create({ base, credentials, local = false }) {
    const endpoint = new URL(base);
    const exactOrigin = endpoint.origin === root.location.origin;
    if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
        (local ? !loopback || !exactOrigin : endpoint.protocol !== "https:" ||
          ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname))) {
      throw new Error("Alamat layanan jadwal tidak diizinkan.");
    }
    const intents = new Map();
    async function send(path, body) {
      const { idToken, appCheck } = await credentials();
      if (!idToken || !appCheck) throw Object.assign(new Error(messages[401]), { status: 401 });
      const requestId = root.crypto.randomUUID();
      let response;
      try {
        response = await fetch(endpoint.href.replace(/\/$/, "") + path, {
          method: body ? "POST" : "GET", cache: "no-store", credentials: "omit", redirect: "error",
          headers: { authorization: "Bearer " + idToken, "X-Firebase-AppCheck": appCheck,
            "X-SIPAPUA-Request-ID": requestId,
            ...(body ? { "content-type": "application/json" } : {}) },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(12000),
        });
      } catch {
        throw Object.assign(new Error(messages[503]), { status: 503 });
      }
      const result = await response.json().catch(() => null);
      if (!response.ok || result?.ok !== true) {
        const status = response.ok ? 503 : response.status;
        const correlationId = response.headers.get("X-SIPAPUA-Request-ID") || requestId;
        const code = result?.code || "unknown_response";
        console.warn("[SIPAPUA Jadwal API]", { requestId: correlationId, endpoint: path, status, code });
        const resourceMessages = {
          resource_selection_required: "Nama ini sudah ada di riwayat. Pilih entri yang tampil agar identitasnya tetap tepat.",
          ambiguous_resource_name: "Nama ini memiliki beberapa entri. Minta pengelola mengklarifikasi identitasnya sebelum melanjutkan.",
          resource_selection_mismatch: "Nama dan pilihan personel tidak cocok. Pilih ulang nama personel.",
          invalid_title: "Judul pelayanan wajib diisi dan tidak boleh melebihi batas karakter.",
          invalid_theme: "Tema khotbah wajib diisi dan maksimal 150 karakter.",
          invalid_area: "Pilih wilayah pelayanan yang tersedia.",
          invalid_category: "Kategori pelayanan wajib diisi dan maksimal 80 karakter.",
          invalid_date: "Tanggal pelayanan tidak valid.",
          invalid_start_time: "Jam mulai tidak valid.",
          invalid_end_time: "Jam selesai tidak valid.",
          invalid_time_range: "Jam selesai harus setelah jam mulai.",
          invalid_venue: "Pilih lokasi gereja terdaftar.",
          invalid_leader: "Masukkan atau pilih nama pelayan firman.",
          invalid_officers: "Periksa nama dan peran setiap petugas tambahan.",
          duplicate_personnel: "Orang yang sama tidak dapat ditugaskan lebih dari sekali.",
          schedule_conflict: "Jadwal berbenturan dengan pelayanan atau sumber daya lain.",
          revision_or_state_conflict: "Jadwal berubah sejak dibuka. Muat ulang daftar sebelum mencoba lagi.",
          auth_account_status_unavailable: "Status akun belum dapat diperiksa. Periksa koneksi lalu masuk kembali.",
        };
        const knownCode = Object.hasOwn(resourceMessages, code);
        const errorMessage = knownCode ? resourceMessages[code] : status === 400
          ? `Server menolak permintaan tanpa kode kolom yang dikenal (HTTP 400). Referensi: ${correlationId}`
          : status >= 500 ? `${messages[status] || messages[503]} Referensi: ${correlationId}` : messages[status] || messages[503];
        const field = ["title","theme","area","category","date","startTime","endTime","venue","leader","officers"].includes(result?.field) ? result.field : undefined;
        throw Object.assign(new Error(errorMessage), { status, code, field, conflicts: Array.isArray(result?.conflicts) ? result.conflicts : undefined, requestId: correlationId, endpoint: path, knownCode });
      }
      return result.data;
    }
    async function sendPoster(scheduleId, file) {
      const { idToken, appCheck } = await credentials();
      if (!idToken || !appCheck) throw Object.assign(new Error(messages[401]), { status: 401 });
      const requestId = root.crypto.randomUUID();
      let response;
      try {
        response = await fetch(endpoint.href.replace(/\/$/, "") + "/api/admin/posters", {
          method: "POST", cache: "no-store", credentials: "omit", redirect: "error",
          headers: { authorization: "Bearer " + idToken, "X-Firebase-AppCheck": appCheck,
            "X-SIPAPUA-Request-ID": requestId, "X-Jadwal-Schedule-ID": scheduleId,
            "content-type": file.type },
          body: file, signal: AbortSignal.timeout(20000),
        });
      } catch { throw Object.assign(new Error("Unggahan poster tidak tersedia. Perubahan jadwal tetap tersimpan."), {status:503,code:"poster_upload_failed"}); }
      const result = await response.json().catch(() => null);
      if (!response.ok || result?.ok !== true) {
        const correlationId = response.headers.get("X-SIPAPUA-Request-ID") || requestId;
        const code = result?.code || "poster_upload_failed";
        console.warn("[SIPAPUA Jadwal API]", {requestId:correlationId,endpoint:"/api/admin/posters",status:response.status,code});
        throw Object.assign(new Error(code === "invalid_poster_type" ? "Pilih poster JPEG, PNG, atau WebP yang valid." : code === "invalid_poster_size" ? "Ukuran poster harus maksimal 2 MB." : `Poster gagal diunggah. Referensi: ${correlationId}`), {status:response.status,code,requestId:correlationId});
      }
      return result.data;
    }
    return {
      get: path => send(path),
      async mutate(path, payload) {
        const key = path + "\n" + JSON.stringify(payload);
        const operationId = intents.get(key) || root.crypto.randomUUID();
        intents.set(key, operationId);
        try { return await send(path, { ...payload, operationId }); }
        catch (error) { if ([400, 403, 409].includes(error.status)) intents.delete(key); throw error; }
      },
      uploadPoster: sendPoster,
      async watchScheduleChanges(onChange, onStatus) {
        const getFirebaseAccessToken = async () => {
          const { idToken } = await credentials();
          if (!idToken) throw new Error("Sesi Firebase tidak tersedia.");
          return idToken;
        };
        if (typeof root.SIPAPUA_JADWAL_REALTIME_FACTORY === "function") {
          if (!local || !loopback) throw new Error("Realtime mock hanya diizinkan pada loopback.");
          return root.SIPAPUA_JADWAL_REALTIME_FACTORY({ getAccessToken: getFirebaseAccessToken, onChange, onStatus });
        }
        if (typeof config.supabaseUrl !== "string" || typeof config.publishableKey !== "string" || !config.publishableKey.startsWith("sb_publishable_")) {
          throw new Error("Konfigurasi Realtime tidak tersedia.");
        }
        const { createClient } = await import(config.realtimeSdkUrl);
        const supabase = createClient(config.supabaseUrl, config.publishableKey, {
          accessToken: getFirebaseAccessToken,
          auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
        });
        const channel = supabase.channel("jadwal:member:published", { config: { private: true } })
          .on("broadcast", { event: "schedule_changed" }, ({ payload }) => {
            if (
              payload !== null &&
              typeof payload === "object" &&
              !Array.isArray(payload) &&
              payload.refresh === true &&
              Object.keys(payload).every(
                key => key === "refresh" || key === "id"
              ) &&
              (
                !Object.hasOwn(payload, "id") ||
                (
                  typeof payload.id === "string" &&
                  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(payload.id)
                )
              )
            ) onChange();
          })
          .subscribe(status => onStatus(status));
        let closed = false;
        return async () => {
          if (closed) return;
          closed = true;
          await supabase.removeChannel(channel);
        };
      },
    };
  }

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const existing = [...root.document.scripts].find(script => script.src === src);
      if (existing) { if (existing.dataset.loaded === "true") resolve(); else existing.addEventListener("load", resolve, { once: true }); return; }
      const script = root.document.createElement("script"); script.src = src;
      script.onload = () => { script.dataset.loaded = "true"; resolve(); };
      script.onerror = () => reject(new Error("Layanan SIPAPUA tidak termuat."));
      root.document.head.appendChild(script);
    });
  }

  async function ensureFirebase() {
    const v = "12.18.0";
    for (const name of ["firebase-app-compat.js", "firebase-auth-compat.js", "firebase-app-check-compat.js"]) {
      await loadScript(`https://www.gstatic.com/firebasejs/${v}/${name}`);
    }
    if (!root.firebase.apps.length) root.firebase.initializeApp(firebaseConfig);
    if (typeof root.SIPAPUA_APP_CHECK?.prepare !== "function") {
      throw new Error("Helper App Check SIPAPUA belum tersedia.");
    }
    const acquireToken = root.SIPAPUA_APP_CHECK.prepare(root.firebase);
    await acquireToken();
    return root.firebase;
  }

  async function watch(onSession, onError) {
    if (loopback) {
      try {
        const fixture = new URL(root.location.href).searchParams.get("fixture");
        if (!["master", "super", "member", "inactive", "unauthorized", "revoked"].includes(fixture)) return onSession(null);
        const response = await fetch("/__r9d1/session/" + fixture, { cache: "no-store", redirect: "error" });
        if (!response.ok) throw new Error(messages[503]);
        const tokens = await response.json();
        return onSession(create({ base: root.location.origin, credentials: async () => tokens, local: true }));
      } catch (error) { return onError(error); }
    }
    try {
      const firebase = await ensureFirebase();
      let activeUser;
      const stop = firebase.auth().onAuthStateChanged(async user => {
        activeUser = user;
        if (!user || user.isAnonymous) return onSession(null);
        try {
          const appCheck = await firebase.appCheck().getToken(false);
          if (!appCheck?.token) throw new Error(messages[401]);
          return await onSession(create({
            base: config.endpoint,
            credentials: async () => ({ idToken: await user.getIdToken(), appCheck: (await firebase.appCheck().getToken(false)).token }),
          }));
        } catch (error) { onError(error); }
      }, onError);
      const stopPage = () => stop();
      root.addEventListener("pagehide", stopPage, { once: true });
      return () => { root.removeEventListener("pagehide", stopPage); stop(); activeUser = undefined; };
    } catch (error) { onError(error); }
  }

  root.SIPAPUA_JADWAL_API = Object.freeze({ watch, create });
})(window);
