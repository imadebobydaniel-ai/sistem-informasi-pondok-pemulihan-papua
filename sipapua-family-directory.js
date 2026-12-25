(function (root) {
    "use strict";

    const normalize = value => String(value ?? "")
        .normalize("NFKC")
        .trim()
        .replace(/\s+/g, " ")
        .toLowerCase();

    const purposes = new Set(["pasangan", "anak"]);

    function requireValid(condition) {
        if (!condition) {
            throw new Error("Family directory unavailable");
        }
    }

    function display(value, max) {
        requireValid(
            typeof value === "string" &&
            value.trim() &&
            value.length <= max
        );
        return value.trim();
    }

    function project(profile, purpose) {
        requireValid(
            profile &&
            profile.authorized === true &&
            profile.status_akun === "Aktif" &&
            Array.isArray(profile.purposes) &&
            profile.purposes.includes(purpose)
        );

        const ref = display(profile.reference_id, 36);
        requireValid(
            /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(ref)
        );

        const photo = display(profile.foto_profil, 180);

        requireValid(
            /^\/family-photos\/[a-zA-Z0-9_-]+\.(jpg|jpeg|png|webp)$/i.test(photo)
        );

        return Object.freeze({
            ref: ref.toLowerCase(),
            nama: display(profile.nama_lengkap, 150),
            nij: display(profile.nij, 100),
            wilayah: display(profile.wilayah, 150),
            photo: new URL("." + photo, document.baseURI).href
        });
    }

    async function search(value, purpose) {
        requireValid(purposes.has(purpose));

        const query = normalize(value);

        if (query.length < 2) return [];

        const response = await fetch(
            "./family-reference/directory.json",
            {
                cache: "no-store",
                credentials: "omit",
                redirect: "error",
                mode: "same-origin",
                signal: AbortSignal.timeout(8000)
            }
        );

        requireValid(response.ok);

        const directory = await response.json();

        const local = [
            "127.0.0.1",
            "localhost",
            "[::1]"
        ].includes(location.hostname);

        requireValid(
            directory?.version === 1 &&
            directory.environment === (
                local ? "LOCAL" : "PRODUCTION"
            ) &&
            directory.publication_status === "AUTHORIZED" &&
            Array.isArray(directory.profiles)
        );

        const unique = new Map();

        for (const profile of directory.profiles) {
            if (
                profile?.authorized !== true ||
                profile.status_akun !== "Aktif" ||
                !Array.isArray(profile.purposes) ||
                !profile.purposes.includes(purpose)
            ) continue;

            const row = project(profile, purpose);
            const previous = unique.get(row.ref);

            requireValid(
                !previous ||
                JSON.stringify(previous) === JSON.stringify(row)
            );

            unique.set(row.ref, row);
        }

        return [...unique.values()]
            .filter(row => normalize(row.nama).includes(query))
            .slice(0, 10);
    }

    root.SIPAPUA_FAMILY_DIRECTORY = Object.freeze({
        search
    });

})(window);