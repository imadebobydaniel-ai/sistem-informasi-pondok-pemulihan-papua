(function (root) {
    "use strict";
    const normalize = value => String(value).normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
    function confirmed(snapshot) {
        if (snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites)
            throw new Error("Unconfirmed reference");
        return snapshot;
    }
    async function search(value, purpose, current = () => true) {
        if (!["ayah", "ibu", "pasangan", "anak"].includes(purpose)) throw new Error("Invalid purpose");
        const query = normalize(value);
        if (query.length < 2 || query.length > 150) return [];
        if (typeof root.requireRegistrationAppCheck !== "function") throw new Error("App Check belum tersedia");
        const token = await root.requireRegistrationAppCheck();
        if (typeof token !== "string" || !token.trim()) throw new Error("App Check belum tersedia");
        if (!current()) return [];
        if (root.SIPAPUA_SECURE_REGISTRATION) return root.SIPAPUA_SECURE_REGISTRATION.search(query, purpose, current);
        const directory = root.firebase.firestore().collection("family_reference_directory");
        const rows = [];
        const parents = purpose === "ayah" || purpose === "ibu";
        let cursor;
        do {
            if (!current()) return [];
            let page = directory.orderBy("nama").limit(10);
            if (cursor) page = page.startAfter(cursor);
            const {docs} = confirmed(await page.get({source:"server"}));
            for (const doc of docs) {
                const data = doc.data();
                if (data.scope !== undefined && data.scope !== "family") continue;
                if (parents && data.scope !== "family") continue;
                if (normalize(data.nama).includes(query)) rows.push(doc);
                if (rows.length === 10) break;
            }
            cursor = docs.length === 10 ? docs[9] : null;
        } while (cursor && rows.length < 10);
        if (!current()) return [];
        const results = await Promise.all(rows.map(async doc => {
            const {nama, wilayah} = doc.data();
            const image = confirmed(await doc.ref.collection("images").doc("original").get({source:"server"}));
            if (!image.exists) return null;
            const {photo} = image.data();
            if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(photo)) return null;
            return {nama, wilayah, ref:doc.id, nij:doc.id, photo};
        }));
        return results.filter(Boolean);
    }
    root.SIPAPUA_FAMILY_DIRECTORY = Object.freeze({search});
})(window);
