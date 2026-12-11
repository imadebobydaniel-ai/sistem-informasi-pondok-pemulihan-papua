(function (root) {
    "use strict";

    // This file consumes an already public projection. Never read users here.
    // Publication consent, status_akun and NIJ allocation must be verified upstream.
    const normalize = value => value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
    const fields = new Set(["reference_id", "nama", "nama_lengkap", "nij", "wilayah",
        "lokasi_berjemaat", "foto_profil", "status_akun", "authorized"]);
    const photoPath = /^\/parent-photos\/[a-zA-Z0-9_-]+\.(?:jpg|jpeg|png|webp)$/i;

    function requireValid(condition) {
        if (!condition) throw new Error("Directory unavailable");
    }

    function display(value, max) {
        requireValid(typeof value === "string" && value.trim() && value.length <= max);
        return value.trim();
    }

    function project(profile) {
        requireValid(profile && Object.keys(profile).every(key => fields.has(key)));
        requireValid(profile.authorized === true && profile.status_akun === "Aktif");
        const ref = display(profile.reference_id, 36).toLowerCase();
        requireValid(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(ref));
        const path = display(profile.foto_profil, 180);
        requireValid(photoPath.test(path));
        return {
            ref,
            nama: display(profile.nama_lengkap || profile.nama, 150),
            nij: display(profile.nij, 100),
            wilayah: display(profile.wilayah || profile.lokasi_berjemaat, 150),
            // Resolve within the site, including GitHub Pages project subpaths.
            photo: new URL("." + path, document.baseURI).href
        };
    }

    async function search(value) {
        const query = normalize(value);
        if (!query) return [];
        const response = await fetch("./parent-reference/directory.json", {
            cache: "no-store", credentials: "omit", redirect: "error",
            mode: "same-origin", signal: AbortSignal.timeout(8000)
        });
        requireValid(response.ok);
        const directory = await response.json();
        const local = ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname);
        requireValid(directory?.version === 1 &&
            directory.environment === (local ? "LOCAL" : "PRODUCTION") &&
            directory.publication_status === "AUTHORIZED" &&
            Array.isArray(directory.profiles) && directory.profiles.length > 0);

        const unique = new Map();
        for (const profile of directory.profiles) {
            const row = project(profile);
            const prior = unique.get(row.ref);
            requireValid(!prior || JSON.stringify(prior) === JSON.stringify(row));
            unique.set(row.ref, row);
        }
        return [...unique.values()].filter(row => normalize(row.nama).includes(query)).slice(0, 10);
    }

    root.SIPAPUA_PARENT_DIRECTORY = Object.freeze({search});
})(window);