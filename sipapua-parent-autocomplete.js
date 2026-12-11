(function (root) {
    'use strict';

    function attach({auth, email, enabled, fields, search, confirm, now = Date.now}) {
        const document = email.ownerDocument;
        const attempts = [];
        let cooldownUntil = 0;
        let epoch = 0;
        const state = fields.map(field => ({...field, version: 0, timer: null, selected: null}));

        function session() {
            const user = auth.currentUser;
            const applicant = email.value.trim().toLowerCase();
            return enabled.value === 'Ya' && applicant && user?.uid && !user.isAnonymous && user.emailVerified === true
                && String(user.email || '').trim().toLowerCase() === applicant ? user : null;
        }

        function clear(field, selected = true) {
            clearTimeout(field.timer);
            field.version++;
            field.confirming = false;
            if (selected) field.selected = null;
            field.results.replaceChildren();
            field.status.textContent = '';
        }

        function clearAll() {
            epoch++;
            for (const field of state) clear(field);
        }

        function excluded(field, uid, user) {
            return uid === user.uid || state.some(other => other !== field && other.selected?.uid === uid && other.input.value === other.selected.name);
        }

        function show(field, rows, current, user) {
            let count = 0;
            const seen = new Set();
            for (const row of rows.slice(0, 10)) {
                if (typeof row?.uid !== 'string' || !row.uid || row.uid.length > 160 ||
                    typeof row.nama !== 'string' || !row.nama.trim() || row.nama.length > 150 ||
                    seen.has(row.uid) || excluded(field, row.uid, user)) continue;
                seen.add(row.uid);
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'parent-reference-option';
                button.textContent = row.nama;
                button.addEventListener('click', async () => {
                    if (!current() || field.confirming) return;
                    if (confirm) {
                        field.confirming = true;
                        button.disabled = true;
                        let confirmed = false;
                        try { confirmed = await confirm(row, user); } catch { /* fail closed */ }
                        if (!current()) return;
                        field.confirming = false;
                        if (!confirmed) {
                            clear(field);
                            field.status.textContent = 'Saran tidak lagi tersedia. Silakan ketik nama manual.';
                            field.input.focus();
                            return;
                        }
                    }
                    if (excluded(field, row.uid, user)) {
                        clear(field);
                        field.status.textContent = 'Referensi ini sudah dipilih. Pilih nama lain atau ketik manual.';
                        field.input.focus();
                        return;
                    }
                    clear(field);
                    field.selected = {uid: row.uid, name: row.nama};
                    field.input.value = row.nama;
                    field.status.textContent = 'Nama diisi dari saran. Hubungan keluarga belum ditautkan.';
                    field.input.focus();
                });
                field.results.append(button);
                count++;
            }
            field.status.textContent = count ? count + ' saran nama tersedia.' : 'Tidak ada saran. Nama dapat diketik manual.';
        }

        function lookup(field) {
            clear(field);
            const user = session();
            const query = field.input.value.trim();
            if (query.length < 2 || query.length > 100 || enabled.value !== "Ya") return;
            if (!user) {
                field.status.textContent = "Saran memerlukan akun sesuai yang telah diverifikasi. Nama dapat diketik manual.";
                return;
            }
            const snapshot = epoch;
            const version = field.version;
            const current = () => snapshot === epoch && version === field.version
                && session() === user && field.input.value.trim() === query;
            field.timer = setTimeout(async () => {
                if (!current()) return;
                const time = now();
                while (attempts.length && time - attempts[0] >= 60000) attempts.shift();
                if (attempts.length >= 5 || time < cooldownUntil) {
                    field.status.textContent = 'Batas pencarian tercapai. Ketik nama manual atau coba lagi nanti.';
                    return;
                }
                attempts.push(time);
                field.status.textContent = 'Mencari saran nama...';
                try {
                    const payload = await search({query, purpose: 'registration-parent'}, user);
                    if (!current()) return;
                    if (payload?.scope !== 'consent' || !Array.isArray(payload.results)) throw new Error('Invalid scope');
                    show(field, payload.results, current, user);
                } catch (error) {
                    if (current() && String(error?.code || '').endsWith('resource-exhausted')) cooldownUntil = now() + 60000;
                    if (current()) field.status.textContent = 'Saran tidak tersedia. Silakan ketik nama manual.';
                }
            }, 350);
        }

        for (const field of state) {
            field.input.addEventListener('input', () => lookup(field));
            const dismiss = event => {
                if (event.key === 'Escape') {
                    clear(field, false);
                    field.input.focus();
                }
            };
            field.input.addEventListener('keydown', dismiss);
            field.results.addEventListener('keydown', dismiss);
        }
        email.addEventListener('input', clearAll);
        enabled.addEventListener('change', clearAll);
        let observedUser = auth.currentUser;
        auth.onAuthStateChanged(user => {
            if (user !== observedUser) clearAll();
            observedUser = user;
        }, clearAll);
    }

    const api = {attach};
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.SIPAPUA_PARENT_AUTOCOMPLETE = api;
})(typeof window === 'object' ? window : globalThis);
