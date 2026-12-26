(function (root) {
    "use strict";
    const normalize = value => String(value).normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
    function confirmed(snapshot) {
        if (snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites)
            throw new Error("Unconfirmed reference");
        return snapshot;
    }
    // Share only card pages within this tab. Never reuse a photo or a failed read.
    let cache;
    function pagesFor(directory) {
        if (!cache || Date.now() >= cache.until) {
            const pages = new Map();
            cache = {until: Date.now() + 60000, load(cursor) {
                const key = cursor?.id;
                if (!pages.has(key)) {
                    let page = directory.orderBy("nama").limit(10);
                    if (cursor) page = page.startAfter(cursor);
                    pages.set(key, page.get({source:"server"}).then(confirmed).catch(error => {
                        pages.delete(key);
                        throw error;
                    }));
                }
                return pages.get(key);
            }};
        }
        return cache;
    }
    async function search(value, purpose, current = () => true) {
        if (!["pasangan", "anak"].includes(purpose)) throw new Error("Invalid purpose");
        const query = normalize(value);
        if (query.length < 2 || query.length > 150) return [];
        if (root.requireRegistrationAppCheck) await root.requireRegistrationAppCheck();
        const pages = pagesFor(root.firebase.firestore().collection("family_reference_directory"));
        const rows = [];
        let cursor;
        do {
            if (!current()) return [];
            const {docs} = await pages.load(cursor);
            for (const doc of docs) {
                if (normalize(doc.data().nama).includes(query)) rows.push(doc);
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
            return {nama, wilayah, nij:doc.id, photo};
        }));
        return results.filter(Boolean);
    }
    root.SIPAPUA_FAMILY_DIRECTORY = Object.freeze({search});
})(window);
