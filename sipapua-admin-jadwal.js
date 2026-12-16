(function (root) {
    "use strict";

    const areas = Object.freeze({
        ABE: ["Abepura", "abepura"], STN: ["Sentani", "sentani"], DYO: ["Doyo", "doyo"],
        ARS1: ["Arso 1", "arso-1"], ARS2: ["Arso 2", "arso-2"]
    });
    const statuses = { draft: "Draft", published: "Terbit", cancelled: "Dibatalkan", deleted: "Dihapus" };
    const legacyCategories = Object.freeze({ "sunday-worship": "Ibadah Minggu", "other-ministry": "Pelayanan lainnya" });
    const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
    const datePattern = /^\d{4}-\d{2}-\d{2}$/;
    const dayLength = 86_400_000;
    const day = date => new Date(date + "T00:00:00Z");
    const isoDate = date => date.toISOString().slice(0, 10);
    const validDate = value => datePattern.test(value) && Number.isFinite(+day(value)) && isoDate(day(value)) === value;
    const plusDays = (date, amount) => isoDate(new Date(+day(date) + amount * dayLength));
    const daysBetween = (a, b) => (+day(b) - +day(a)) / dayLength;
    const normalize = name => name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
    const categoryLabel = value => legacyCategories[value] || value;
    const witDate = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Jayapura", year: "numeric", month: "2-digit", day: "2-digit" });
    const dayLabel = new Intl.DateTimeFormat("id-ID", { timeZone: "Asia/Jayapura", weekday: "short", day: "numeric", month: "short" });
    const auditTime = new Intl.DateTimeFormat("id-ID", { timeZone: "Asia/Jayapura", dateStyle: "medium", timeStyle: "short" });

    function validate(fields) {
        if (!fields.title.trim() || !fields.venue.trim() || !fields.leader.trim()) throw new Error("Lengkapi judul, lokasi, dan pemimpin pelayanan.");
        if (!fields.theme.trim() || fields.theme.trim().length > 150) throw new Error("Tema khotbah wajib diisi (maksimal 150 karakter).");
        if (!Object.hasOwn(areas, fields.area) || !fields.category.trim() || fields.category.trim().length > 80) throw new Error("Kategori pelayanan wajib diisi, maksimal 80 karakter.");
        if (!validDate(fields.date)) throw new Error("Tanggal WIT tidak valid.");
        if (!timePattern.test(fields.startTime) || !timePattern.test(fields.endTime) || fields.startTime >= fields.endTime) {
            throw new Error("Waktu selesai harus setelah waktu mulai pada tanggal WIT yang sama.");
        }
        const participants = [fields.leader, ...fields.officers.map(person => person.name)].map(normalize);
        if (participants.some(name => !name) || new Set(participants).size !== participants.length) {
            throw new Error("Nama petugas wajib diisi dan setiap orang hanya boleh ditugaskan sekali dalam satu jadwal.");
        }
    }

    function plan(fields, records, options) {
        const { editId, id, scope, weeks, leaderOverrides, makeId } = options;
        if (editId) {
            const selected = records.find(record => record.id === editId);
            if (!selected || selected.status === "cancelled") throw new Error("Jadwal ini tidak dapat diedit.");
            if (scope !== "one" && scope !== "future") throw new Error("Cakupan edit tidak valid.");
            const targets = scope === "future" && selected.seriesId
                ? records.filter(record => record.seriesId === selected.seriesId &&
                    record.seriesIndex >= selected.seriesIndex && record.status !== "cancelled").sort((a, b) => a.seriesIndex - b.seriesIndex)
                : [selected];
            const shift = daysBetween(selected.date, fields.date);
            return targets.map((record, index) => ({
                ...record, ...fields,
                date: plusDays(record.date, shift),
                leader: leaderOverrides.get(index) ?? (index === 0 ? fields.leader : record.leader)
            }));
        }

        if (!Number.isInteger(weeks) || weeks < 1 || weeks > 12) throw new Error("Pengulangan harus antara 1 dan 12 pekan.");
        const used = new Set(records.map(record => record.id));
        return Array.from({ length: weeks }, (_, index) => {
            const recordId = index === 0 ? id : makeId(index);
            if (!recordId || used.has(recordId)) throw new Error("ID jadwal tidak unik.");
            used.add(recordId);
            return {
                ...fields, id: recordId, date: plusDays(fields.date, index * 7),
                leader: leaderOverrides.get(index) ?? fields.leader,
                seriesId: weeks > 1 ? id : null, seriesIndex: index,
                status: "draft", publishedAt: null
            };
        });
    }

    function conflicts(proposed, records) {
        const edited = new Set(proposed.map(record => record.id));
        const candidates = records.filter(record => !edited.has(record.id) && record.status === "published");
        const results = [];
        for (const item of proposed) {
            for (const existing of candidates) {
                if (existing.date !== item.date || existing.startTime >= item.endTime || existing.endTime <= item.startTime) continue;
                const causes = [];
                const personnel = [];
                if (item.venue_id && item.venue_id === existing.venue_id) causes.push("lokasi");
                const requested = [
                    ...(item.leader_id ? [{ id:item.leader_id,name:item.leader,role:"Pelayan firman" }] : []),
                    ...item.officers.filter(person=>person.personId).map(person=>({id:person.personId,name:person.name,role:person.role||"Petugas pelayanan"}))
                ];
                const current = [
                    ...(existing.leader_id ? [{id:existing.leader_id,name:existing.leader,role:"Pelayan firman"}] : []),
                    ...existing.officers.filter(person=>person.personId).map(person=>({id:person.personId,name:person.name,role:person.role||"Petugas pelayanan"}))
                ];
                for(const person of requested){const served=current.find(other=>other.id===person.id);if(served)personnel.push({name:person.name,requestedRole:person.role,existingRole:served.role});}
                if(personnel.length)causes.push("petugas");
                if (causes.length) results.push({ item, existing, causes, personnel });
            }
            candidates.push(item);
        }
        return results;
    }

    function transition(record, target, timestamp) {
        if (record.status === "draft" && target === "published" && !record.publishedAt) {
            return { ...record, status: target, publishedAt: timestamp };
        }
        if (record.status === "published" && target === "cancelled" && record.publishedAt) {
            return { ...record, status: target };
        }
        throw new Error("Perubahan status ini tidak diizinkan.");
    }

    // The member adapter must receive this allowlisted projection only. Auth
    // ownership, revision, recurrence IDs and audit stay on the admin side.
    function memberProjection(record) {
        if (!["published", "cancelled"].includes(record.status) || !record.publishedAt) return null;
        const { id, title, date, startTime, endTime, category, venue, leader, theme, scripture, publicNotes, status, publishedAt } = record;
        return {
            id, title, date, startTime, endTime, area: areas[record.area][1], category, venue, leader,
            officers: record.officers.map(({ name, role }) => role ? name + " — " + role : name),
            theme, scripture, publicNotes, status, publishedAt
        };
    }

    function calendarPeriod(anchor, mode) {
        const date = day(anchor);
        if (mode === "month") {
            date.setUTCDate(1);
            const start = isoDate(date);
            const offset = (date.getUTCDay() + 6) % 7;
            date.setUTCMonth(date.getUTCMonth() + 1, 0);
            return { start, count: date.getUTCDate(), offset };
        }
        return { start: plusDays(anchor, -(date.getUTCDay() + 6) % 7), count: 7, offset: 0 };
    }

    const managerRole = data => data?.status === "active" && ["master", "super_admin"].includes(data.role) ? data.role : null;
    if (typeof module === "object" && module.exports) {
        module.exports = { areas, validDate, validate, plan, conflicts, transition, memberProjection, calendarPeriod, managerRole };
        return;
    }

    const document = root.document;
    const get = id => document.getElementById(id);
    const form = get("schedule-form");
    const scheduleBackendEnabled = true;
    get("save").disabled = true;
    get("save").textContent = "Simpan Draft";
    get("publish").disabled = true;
    get("cancel").disabled = true;
    const field = name => form.elements.namedItem(name);
    const newId = () => root.crypto.randomUUID();
    const createElement = (tag, label) => {
        const element = document.createElement(tag);
        if (label) element.textContent = label;
        return element;
    };
    for (const [id, [label]] of Object.entries(areas)) {
        get("area-filter").add(new Option(label, id));
        field("area").add(new Option(label, id));
    }

    let records = [];
    let audit = [];
    let session;
    let generation = 0;
    let editingId;
    let pendingId;
    let pendingOccurrences = [];
    let rotation = new Map();
    let dirty = false;
    let saving = false;
    let posterUploading = false;
    let posterUploadError = false;
    let posterPath = null;
    let posterUrl = null;
    let posterChanged = false;
    let posterFile = null;
    let resources = [];
    let categoryHistory = ["Ibadah Minggu", "Pelayanan lainnya"];
    let selectedLeaderId = "";
    let resourceRefreshAt = 0;
    const selectedOfficerIds = new WeakMap();
    const anchor = get("anchor");
    anchor.value = witDate.format();

    function render() {
        const status = get("status-filter").value;
        const area = get("area-filter").value;
        const start = validDate(anchor.value) ? anchor.value : witDate.format();
        const end = plusDays(start, 6);
        const query = normalize(get("search").value || "");
        const selected = records.filter(record => record.date >= start && record.date <= end &&
            (!area || record.area === area) && (!status || record.status === status) &&
            (!query || [record.title, record.theme, record.venue, record.leader].some(value => normalize(value || "").includes(query))));
        get("summary").textContent = Object.entries(statuses).map(([key, label]) =>
            label + " " + records.filter(record => record.status === key).length).join(" · ");
        get("period").textContent = "Sesi " + dayLabel.format(day(start)) + " – " + dayLabel.format(day(end)) + " " + end.slice(0, 4) + " · WIT";
        get("empty").hidden = selected.length > 0;
        const rows = selected.slice().sort((a, b) => (a.date + a.startTime).localeCompare(b.date + b.startTime)).map(item => {
            const article = createElement("article");
            article.className = "schedule-row";
            // COMPACT-SCHEDULE-R09A
            const time = createElement("div", undefined, "compact-time");
            time.append(
                createElement("strong", item.startTime),
                createElement("small", "WIT")
            );

            const info = createElement("div", undefined, "compact-info");

            const meta = createElement("div",
                areas[item.area][0] + " \u00b7 " +
                item.date.split("-").reverse().join("/"),
                "row-meta"
            );

            const staff = createElement("div",
                item.leader || "",
                "compact-leader"
            );

            const state = createElement("span",
                statuses[item.status],
                "status " + item.status
            );

            info.append(
                createElement("h3", item.title),
                meta
            );

            if (item.leader) info.append(staff);

            info.append(state);

            const button = createElement("button", "\u203a");
            button.className = "button compact-open";
            button.type = "button";
            button.title = "Buka detail jadwal";
            button.setAttribute("aria-label", "Edit jadwal " + item.title);
            button.addEventListener("click", async () => {
                if (!authorized()) return;
                if (dirty && !await showPopup({ type: "confirmation", title: "Buang perubahan?", message: "Perubahan yang belum disimpan akan hilang sebelum jadwal lain dibuka.", primary: "BUANG PERUBAHAN", secondary: "TETAP EDIT" })) return;
                dirty = false; openEditor(item);
            });
            article.append(time, info, button);
            return article;
        });
        get("calendar").replaceChildren(...rows);
        get("audit").replaceChildren(...audit.slice().reverse().map(event => createElement("li",
            auditTime.format(new Date(event.at)) + " WIT · " + (event.action === "publish" ? "Jadwal diterbitkan" :
                event.action === "cancel" ? "Jadwal dibatalkan" : "Jadwal disimpan") + " · " + event.title)));
        get("audit-empty").hidden = audit.length > 0;
        get("member-preview").textContent = JSON.stringify(records.map(memberProjection).filter(Boolean), null, 2);
    }

    function authorized() {
        return !saving && Boolean(session);
    }

    function feedback(message, state = "") {
        get("editor-feedback").textContent = message;
        get("editor-feedback").dataset.state = state;
    }
    const popupRoot = get("schedule-popup");
    const popupCard = get("schedule-popup-card");
    let popupResolve = null;
    let popupPreviousFocus = null;
    let popupCanDismiss = true;
    let popupOpen = false;
    const popupTypes = {
        confirmation: ["?", "Konfirmasi"], success: ["✓", "Berhasil"], warning: ["!", "Perhatian"],
        validation: ["!", "Periksa isian"], error: ["×", "Layanan bermasalah"], processing: ["◌", "Sedang diproses"],
        cancellation: ["!", "Konfirmasi pembatalan"], conflict: ["↔", "Jadwal berbenturan"],
    };
    function closePopup(result = false) {
        if (!popupOpen) return;
        popupOpen = false;
        popupRoot.hidden = true;
        document.body.classList.remove("popup-open");
        const resolve = popupResolve; popupResolve = null;
        if (popupPreviousFocus?.isConnected) popupPreviousFocus.focus();
        popupPreviousFocus = null;
        resolve?.(result);
    }
    function showPopup({ type = "warning", title, message = "", summary = "", items = [], primary = "Mengerti", secondary = "", dismissible = true } = {}) {
        if (popupOpen) return Promise.resolve(false);
        const [icon, defaultTitle] = popupTypes[type] || popupTypes.warning;
        get("schedule-popup-icon").textContent = icon;
        get("schedule-popup-title").textContent = title || defaultTitle;
        get("schedule-popup-message").textContent = message;
        get("schedule-popup-summary").textContent = summary;
        get("schedule-popup-list").replaceChildren(...items.map(item => createElement("li", item)));
        popupCard.dataset.type = type;
        popupCanDismiss = dismissible;
        const primaryButton = get("schedule-popup-primary");
        const secondaryButton = get("schedule-popup-secondary");
        primaryButton.textContent = primary || "Mengerti";
        primaryButton.hidden = !primary;
        secondaryButton.textContent = secondary;
        secondaryButton.hidden = !secondary;
        popupPreviousFocus = document.activeElement;
        popupOpen = true;
        document.body.classList.add("popup-open");
        popupRoot.hidden = false;
        return new Promise(resolve => {
            popupResolve = resolve;
            queueMicrotask(() => (secondary ? secondaryButton : primaryButton).hidden ? popupCard.focus() : (secondary ? secondaryButton : primaryButton).focus());
        });
    }
    get("schedule-popup-primary").addEventListener("click", () => closePopup(true));
    get("schedule-popup-secondary").addEventListener("click", () => closePopup(false));
    popupRoot.addEventListener("click", event => { if (event.target.matches("[data-popup-backdrop]") && popupCanDismiss) closePopup(false); });
    document.addEventListener("keydown", event => {
        if (!popupOpen) return;
        if (event.key === "Escape") { event.preventDefault(); if (popupCanDismiss) closePopup(false); return; }
        if (event.key !== "Tab") return;
        const focusable = [...popupCard.querySelectorAll("button:not([hidden]):not(:disabled),[href],input:not([disabled]),[tabindex]:not([tabindex='-1'])")].filter(element => !element.hidden);
        if (!focusable.length) { event.preventDefault(); popupCard.focus(); return; }
        const first = focusable[0], last = focusable.at(-1);
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    });

    function fieldErrorElement(input) {
        let hint = input.parentElement.querySelector(`.field-error[data-for="${CSS.escape(input.name || input.id)}"]`);
        if (!hint) {
            hint = createElement("small");
            hint.className = "field-error";
            hint.dataset.for = input.name || input.id;
            hint.id = `field-error-${input.name || input.id || newId()}`;
            input.parentElement.append(hint);
        }
        return hint;
    }
    function markField(input, message) {
        const hint = fieldErrorElement(input);
        input.classList.add("field-invalid");
        input.setAttribute("aria-invalid", "true");
        const ids = new Set((input.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean));
        ids.add(hint.id);
        input.setAttribute("aria-describedby", [...ids].join(" "));
        hint.textContent = "! " + message;
    }
    function clearField(input) {
        input.classList.remove("field-invalid");
        input.removeAttribute("aria-invalid");
        const hint = input.parentElement.querySelector(`.field-error[data-for="${CSS.escape(input.name || input.id)}"]`);
        if (hint) hint.textContent = "";
        const ids = (input.getAttribute("aria-describedby") || "").split(/\s+/).filter(id => id && id !== hint?.id);
        if (ids.length) input.setAttribute("aria-describedby", ids.join(" ")); else input.removeAttribute("aria-describedby");
    }
    function clearFormErrors() { for (const input of form.querySelectorAll("input,select,textarea")) clearField(input); }
    function collectFormErrors() {
        clearFormErrors();
        const errors = [];
        const issue = (input, message) => { markField(input, message); errors.push({ input, message }); };
        const required = [
            ["title", "Judul pelayanan wajib diisi."], ["theme", "Tema khotbah wajib diisi."],
            ["area", "Pilih wilayah pelayanan."], ["venue", "Pilih lokasi gereja."], ["date", "Tanggal pelayanan wajib diisi."],
            ["startTime", "Jam mulai wajib diisi."], ["endTime", "Jam selesai wajib diisi."], ["leader", "Nama pelayan firman wajib diisi."],
        ];
        for (const [name, message] of required) if (!field(name).value.trim()) issue(field(name), message);
        if (field("title").value.trim().length > 120) issue(field("title"), "Judul pelayanan maksimal 120 karakter.");
        if (field("theme").value.trim().length > 150) issue(field("theme"), "Tema khotbah maksimal 150 karakter.");
        if (field("scripture").value.length > 100) issue(field("scripture"), "Ayat referensi maksimal 100 karakter.");
        if (field("publicNotes").value.length > 1000) issue(field("publicNotes"), "Keterangan publik maksimal 1000 karakter.");
        if (!field("category").value.trim()) issue(field("category"), "Kategori pelayanan wajib diisi.");
        else if (field("category").value.trim().length > 80) issue(field("category"), "Kategori pelayanan maksimal 80 karakter.");
        if (field("area").value && !Object.hasOwn(areas, field("area").value)) issue(field("area"), "Pilih wilayah pelayanan yang tersedia.");
        if (field("venue").value && !resources.some(item => item.id === field("venue").value && item.kind === "venue" && item.active && item.area===field("area").value)) issue(field("venue"), "Pilih cabang lokasi yang sesuai dengan wilayah pelayanan.");
        if (field("date").value && !validDate(field("date").value)) issue(field("date"), "Masukkan tanggal kalender yang valid.");
        if (field("startTime").value && !timePattern.test(field("startTime").value)) issue(field("startTime"), "Masukkan jam mulai yang valid.");
        if (field("endTime").value && !timePattern.test(field("endTime").value)) issue(field("endTime"), "Masukkan jam selesai yang valid.");
        if (timePattern.test(field("startTime").value) && timePattern.test(field("endTime").value) && field("endTime").value <= field("startTime").value) issue(field("endTime"), "Jam selesai harus setelah jam mulai.");
        const leader = field("leader").value.trim();
        if (leader.length > 120) issue(field("leader"), "Nama pelayan firman maksimal 120 karakter.");
        const people = new Map();
        if (leader) people.set(normalize(leader), { input: field("leader"), label: "pelayan firman" });
        for (const [index, row] of [...get("personnel-rows").querySelectorAll(".personnel-row")].entries()) {
            const inputs = row.querySelectorAll("input"), name = inputs[0].value.trim(), role = inputs[1].value.trim();
            if (!name && !role) continue;
            if (!name) issue(inputs[0], `Nama petugas ${index + 1} belum diisi.`);
            if (!role) issue(inputs[1], `Peran petugas ${index + 1} belum diisi.`);
            if (name.length > 120) issue(inputs[0], `Nama petugas ${index + 1} maksimal 120 karakter.`);
            if (role.length > 80) issue(inputs[1], `Peran petugas ${index + 1} maksimal 80 karakter.`);
            if (name) {
                const key = normalize(name);
                if (people.has(key)) issue(inputs[0], `Nama petugas ${index + 1} sudah digunakan oleh ${people.get(key).label}.`);
                else people.set(key, { input: inputs[0], label: `petugas ${index + 1}` });
            }
        }
        return errors;
    }
    function inputNowValid(input) {
        if (input.closest(".personnel-row")) {
            const [name, role] = input.closest(".personnel-row").querySelectorAll("input");
            const n = name.value.trim(), r = role.value.trim();
            if (!n && !r) return true;
            if (!n || !r || n.length > 120 || r.length > 80) return false;
            const allNames = [field("leader").value, ...[...get("personnel-rows").querySelectorAll(".personnel-row input:first-child")].map(node => node.value)].map(normalize).filter(Boolean);
            return new Set(allNames).size === allNames.length;
        }
        switch (input.name) {
            case "title": return Boolean(input.value.trim()) && input.value.trim().length <= 120;
            case "theme": return Boolean(input.value.trim()) && input.value.trim().length <= 150;
            case "area": return Object.hasOwn(areas, input.value);
            case "category": return Boolean(input.value.trim()) && input.value.trim().length <= 80;
            case "venue": return resources.some(item => item.id === input.value && item.kind === "venue" && item.active && item.area === field("area").value);
            case "leader": return Boolean(input.value.trim()) && input.value.trim().length <= 120;
            case "date": return validDate(input.value);
            case "startTime": return timePattern.test(input.value) && (!timePattern.test(field("endTime").value) || input.value < field("endTime").value);
            case "endTime": return timePattern.test(input.value) && timePattern.test(field("startTime").value) && input.value > field("startTime").value;
            default: return input.validity.valid;
        }
    }
    form.addEventListener("input", event => {
        if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement || event.target instanceof HTMLTextAreaElement) {
            if (inputNowValid(event.target)) clearField(event.target);
        }
    });
    function showValidation(errors) {
        if (!errors.length) return true;
        errors[0].input.scrollIntoView({ behavior: "smooth", block: "center" });
        errors[0].input.focus({ preventScroll: true });
        const lines = errors.map(error => error.message);
        void showPopup({ type: "validation", title: "Periksa isian jadwal", message: "Lengkapi atau perbaiki kolom yang ditandai.", items: lines, primary: "Perbaiki isian" });
        feedback(lines.join(" "), "error");
        return false;
    }
    function showBackendFailure(error) {
        const code = error?.code || "";
        const fields = {
            invalid_title: [field("title")], invalid_theme: [field("theme")], invalid_area: [field("area")], invalid_category: [field("category")],
            invalid_date: [field("date")], invalid_start_time: [field("startTime")], invalid_end_time: [field("endTime"), field("startTime")],
            invalid_time_range: [field("endTime")], invalid_venue: [field("venue")], invalid_leader: [field("leader")],
        };
        const fieldNames = { title:"title", theme:"theme", area:"area", category:"category", date:"date", startTime:"startTime", endTime:"endTime", venue:"venue", leader:"leader" };
        let fieldTargets = fields[code] || (fieldNames[error?.field] ? [field(fieldNames[error.field])] : []);
        if (code === "invalid_officers" || code === "duplicate_personnel" || code === "resource_selection_required" || code === "ambiguous_resource_name" || code === "resource_selection_mismatch") {
            fieldTargets = code === "resource_selection_required" || code === "ambiguous_resource_name" ? [field("leader")] : [...get("personnel-rows").querySelectorAll(".personnel-row input:first-child")];
            if (!fieldTargets.length && code !== "resource_selection_required" && code !== "ambiguous_resource_name") fieldTargets = [field("leader")];
        }
        if (code === "schedule_conflict" && Array.isArray(error?.conflicts) && error.conflicts.length) {
            const details=error.conflicts.map(conflict=>`${conflict.type === "person" ? `${conflict.name} (${conflict.existingRole})` : conflict.name} berbenturan dengan ${conflict.existingTitle} di ${conflict.existingArea}, ${new Intl.DateTimeFormat("id-ID",{timeZone:"Asia/Jayapura",dateStyle:"long"}).format(day(conflict.existingDate))}, pukul ${conflict.existingStart}-${conflict.existingEnd} WIT. Jadwal yang diminta: ${conflict.requestedTitle} di ${conflict.requestedArea}, pukul ${conflict.requestedStart}-${conflict.requestedEnd} WIT.`);
            void showPopup({type:"conflict",title:error.conflicts.some(row=>row.type==="person")?"BENTURAN PETUGAS PELAYANAN":"Lokasi pelayanan berbenturan",message:error.conflicts.some(row=>row.type==="person")?"Orang yang sama telah ditugaskan pada waktu yang bertumpang tindih. Pilih petugas lain atau sesuaikan waktu pelayanan.":"Lokasi fisik yang sama sudah digunakan pada waktu yang bertumpang tindih.",items:details});
            feedback(details.join(" "),"error");
            return;
        }
        for (const target of fieldTargets) markField(target, error.message || "Periksa kolom ini.");
        if (fieldTargets.length) {
            fieldTargets[0].scrollIntoView({ behavior: "smooth", block: "center" });
            fieldTargets[0].focus({ preventScroll: true });
        }
        const knownValidation = Boolean(fieldTargets.length) || ["invalid_officers", "duplicate_personnel"].includes(code);
        const type = code === "schedule_conflict" || code === "revision_or_state_conflict" ? "conflict" : error?.status === 401 || error?.status === 403 || error?.status >= 500 || !knownValidation && !["invalid_category"].includes(code) ? "error" : "validation";
        const title = type === "conflict" ? "Jadwal berubah atau berbenturan" : type === "error" ? "Permintaan layanan gagal" : "Periksa isian jadwal";
        feedback(error?.message || "Permintaan tidak dapat diselesaikan. Coba lagi.", "error");
        void showPopup({ type, title, message: error?.message || "Permintaan tidak dapat diselesaikan. Periksa koneksi dan coba lagi." });
    }

    function renderConflicts(found) {
        const dateText=value=>new Intl.DateTimeFormat("id-ID",{timeZone:"Asia/Jayapura",dateStyle:"long"}).format(day(value));
        get("conflicts").replaceChildren(...found.flatMap(({item,existing,causes,personnel})=>personnel.length
            ? personnel.map(person=>createElement("li",`${person.name} (${person.existingRole}) sudah dijadwalkan pada ${existing.title} di ${areas[existing.area][0]}, ${dateText(existing.date)} pukul ${existing.startTime}-${existing.endTime} WIT; permintaan ${person.requestedRole} di ${areas[item.area][0]} pukul ${item.startTime}-${item.endTime} WIT.`))
            : [createElement("li",`${item.title} berbenturan dengan ${existing.title} di ${areas[existing.area][0]}, ${dateText(existing.date)} ${existing.startTime}-${existing.endTime} WIT karena ${causes.join(", ")}.`)]));
    }
    function updateActions(record) {
        const cancelled = record?.status === "cancelled" || record?.status === "deleted";
        const unresolved = Boolean(record?.resourceResolutionError);
        get("save").disabled = !scheduleBackendEnabled || saving || posterUploading || posterUploadError || cancelled || unresolved;
        get("preview").disabled = cancelled || posterUploading;
        get("publish").hidden = record?.status === "published" || record?.status === "cancelled" || record?.status === "deleted";
        get("cancel").hidden = record?.status !== "published";
        get("publish").disabled = !scheduleBackendEnabled || saving || posterUploading || posterUploadError || unresolved || ["published","cancelled","deleted"].includes(record?.status);
        get("cancel").disabled = !scheduleBackendEnabled || saving || dirty;
        get("delete-schedule").hidden = !record || record.status === "deleted";
        get("delete-schedule").disabled = saving || posterUploading;
        get("remove-poster").hidden = !posterPath;
        get("editor-state").textContent = (record ? statuses[record.status] : "Draft baru") +
            (record?.publishedAt ? " · Pertama terbit " + auditTime.format(new Date(record.publishedAt)) + " WIT" : "") +
            (dirty ? " · Simpan perubahan sebelum mengubah status." : "");
    }

    function openEditor(record, focus = true) {
        form.reset();
        clearFormErrors();
        posterDataUrl = null;
        posterUploading = false; posterUploadError = false; posterPath = record?.poster_path || null; posterUrl = record?.posterUrl || null; posterChanged = false; posterFile = null;
        get("poster-file").value = "";
        get("poster-note").textContent = posterPath ? "Poster tersimpan untuk jadwal ini dan tampil kepada anggota saat jadwal diterbitkan." : "Poster disimpan di Storage jadwal setelah diunggah. Anggota hanya melihat poster pada jadwal yang diterbitkan.";
        get("member-preview-image").src = posterUrl || "poster-fallback.svg";
        get("member-preview-image").alt = posterPath ? "Poster pelayanan tersimpan" : "Poster fallback Jadwal Pelayanan SIPAPUA";
        editingId = record?.id;
        audit = [];
        get("audit-empty").textContent = "Belum ada riwayat untuk jadwal ini.";
        render();
        pendingId = record?.id || newId();
        pendingOccurrences = [];
        posterFile = null; posterDataUrl = null; posterPath = null; posterUrl = null; posterChanged = false; posterUploading = false; posterUploadError = false;
        rotation = new Map();
        dirty = false;
        selectedLeaderId = record?.leader_id || "";
        field("id").value = pendingId;
        field("date").value = record?.date || anchor.value || witDate.format();
        if (record) {
            for (const name of ["title", "area", "startTime", "endTime", "theme", "scripture", "publicNotes"]) {
                field(name).value = record[name];
            }
            showResources();
            field("category").value = categoryLabel(record.category);
            field("venue").value = record.venue_id;
            const leaderResource = resources.find(item => item.id === record.leader_id && item.kind === "person");
            field("leader").value = leaderResource?.name || "";
            renderOfficerRows(record.officers);
        } else {
            field("leader").value = "";
            renderOfficerRows([]);
        }
        for (const input of form.querySelectorAll("input, select, textarea")) input.disabled = record?.status === "cancelled" || record?.status === "deleted";
        field("weeks").value = "1";
        field("weeks").disabled = true;
        get("recurrence-label").hidden = true;
        get("scope-label").hidden = !record?.seriesId || record.status === "cancelled";
        get("editor-title").textContent = record ? (["cancelled","deleted"].includes(record.status) ? "Lihat jadwal" : "Edit jadwal") : "Tambah jadwal";
        get("rotation").replaceChildren();
        renderConflicts([]);
        feedback("");
        updateActions(record);
        const missingResources = [
            !resources.some(item => item.active && item.kind === "venue") ? "lokasi" : "",
        ].filter(Boolean);
        if (missingResources.length) feedback("Daftar sumber daya terdaftar belum memiliki " + missingResources.join(" dan ") + ". Minta pengelola data menambahkan sebelum menyimpan atau broadcast.", "error");
        renderPreview();
        get("editor").hidden = false;
        if (focus) get("editor-title").focus();
        if (record) void loadAudit(record);
    }

    function buildPlan() {
        const fields = Object.fromEntries(["title", "category", "area", "venue", "date", "startTime", "endTime", "leader", "theme", "scripture", "publicNotes"]
            .map(name => [name, field(name).value.trim()]));
        const venue = resources.find(item => item.id === field("venue").value && item.active && item.kind === "venue");
        if (!venue) throw new Error("Pilih lokasi gereja dari daftar lokasi terdaftar.");
        fields.venue = resourceLabel(venue);
        fields.leader = field("leader").value.trim();
        fields.officers = readOfficerRows();
        validate(fields);
        const items = plan(fields, records, {
            editId: editingId, id: pendingId, scope: field("scope").value, weeks: Number(field("weeks").value),
            leaderOverrides: rotation, makeId: index => pendingOccurrences[index] ??= newId()
        });
        for (const item of items) validate(item);
        return items;
    }

    let posterDataUrl = null;
    function renderPreview() {
        const title = field("title").value.trim();
        const theme = field("theme").value.trim();
        const areaLabel = areas[field("area").value]?.[0] || "Wilayah";
        const dateValue = field("date").value;
        const dateText = validDate(dateValue) ? dayLabel.format(day(dateValue)) : "Tanggal";
        const timeText = field("startTime").value || "Jam";
        const venueResource = resources.find(item => item.id === field("venue").value && item.kind === "venue");
        const venue = venueResource?.name || (field("venue").value ? "Lokasi tidak tersedia" : "Lokasi gereja");
        get("preview-category").textContent = (field("category").value.trim() || "Kategori pelayanan").toLocaleUpperCase("id-ID");
        get("preview-title").textContent = title || "Judul pelayanan";
        get("preview-theme").textContent = theme || "Tema khotbah akan tampil di sini";
        get("preview-facts").textContent = `${dateText} · ${timeText} WIT · ${venue} · ${areaLabel}`;
        get("preview-leader").textContent = field("leader").value.trim() || "Pelayan firman";
        const previewOfficers = readOfficerRows();
        get("preview-officers").textContent = previewOfficers.map(person => `${person.name} · ${person.role}`).join("; ");
        get("preview-officers").hidden = previewOfficers.length === 0;
        get("member-preview-image").src = posterDataUrl || posterUrl || "poster-fallback.svg";
        get("member-preview-image").alt = get("preview-image-alt").value.trim() || (posterDataUrl || posterUrl ? "Poster pelayanan" : "Poster fallback Jadwal Pelayanan SIPAPUA");
    }

    function sniffPoster(bytes) {
        const b = new Uint8Array(bytes);
        if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
        if (b.length >= 8 && [137,80,78,71,13,10,26,10].every((value,index) => b[index] === value)) return "image/png";
        if (b.length >= 12 && String.fromCharCode(...b.slice(0,4)) === "RIFF" && String.fromCharCode(...b.slice(8,12)) === "WEBP") return "image/webp";
        return null;
    }

    get("poster-file").addEventListener("change", async () => {
        const file = get("poster-file").files?.[0];
        posterDataUrl = null;
        if (!file) { posterFile = null; posterChanged = true; posterPath = null; posterUrl = null; dirty = true; get("poster-note").textContent = "Poster akan dihapus saat draft disimpan. Kartu anggota memakai poster fallback."; renderPreview(); updateActions(records.find(item => item.id === editingId)); return; }
        if (file.size < 1 || file.size > 2 * 1024 * 1024) {
            get("poster-file").value = "";
            get("poster-note").textContent = "Berkas harus berukuran maksimal 2 MB. Tidak ada berkas yang diunggah.";
            feedback("Ukuran poster tidak valid.", "error");
            void showPopup({ type: "validation", title: "Poster tidak dapat ditinjau", message: "Berkas harus berukuran maksimal 2 MB. Tidak ada berkas yang diunggah." });
            renderPreview();
            return;
        }
        try {
            const bytes = await file.arrayBuffer();
            const detected = sniffPoster(bytes);
            if (!detected || !["image/jpeg","image/png","image/webp"].includes(file.type) || detected !== file.type) throw new Error("Format atau isi poster tidak didukung.");
            const view = new Uint8Array(bytes);
            let binary = "";
            for (let offset = 0; offset < view.length; offset += 0x8000) binary += String.fromCharCode(...view.subarray(offset, offset + 0x8000));
            const base64 = btoa(binary);
            posterUploadError = false; posterDataUrl = `data:${detected};base64,${base64}`; posterFile = file; posterChanged = true; dirty = true;
            get("poster-note").textContent = "Poster valid. Berkas akan diunggah dan disimpan saat Anda menyimpan draft atau broadcast.";
            feedback("Poster siap disimpan bersama jadwal.");
            renderPreview();
        } catch (error) {
            get("poster-file").value = ""; posterFile = null; posterUploadError = true;
            posterDataUrl = null;
            get("poster-note").textContent = "Poster tidak lolos pemeriksaan. Tidak ada berkas yang diunggah.";
            feedback(error.message || "Poster tidak valid.", "error");
            void showPopup({ type: "validation", title: "Poster tidak valid", message: error.message || "Pilih gambar JPEG, PNG, atau WebP yang sah." });
            renderPreview();
        }
    });
    get("preview-image-alt").addEventListener("input", renderPreview);
    form.addEventListener("input", renderPreview);
    form.addEventListener("change", renderPreview);

    function showRotation(items) {
        get("rotation").replaceChildren(...items.map((item, index) => {
            const label = createElement("label", "Pemimpin · " + item.date + " · " + areas[item.area][0]);
            const input = createElement("input");
            input.value = item.leader;
            input.required = true;
            input.maxLength = 100;
            input.addEventListener("input", () => { rotation.set(index, input.value.trim()); });
            label.append(input);
            return label;
        }));
    }

    get("add").addEventListener("click", () => { if (authorized()) openEditor(); });
    get("close-editor").addEventListener("click", async () => {
        if (dirty && !await showPopup({ type: "confirmation", title: "Buang perubahan?", message: "Perubahan yang belum disimpan akan hilang.", primary: "BUANG PERUBAHAN", secondary: "TETAP EDIT" })) return;
        get("editor").hidden = true; dirty = false; get("add").focus();
    });
    form.addEventListener("input", event => {
        if (!get("rotation").contains(event.target) && ["date", "weeks", "scope", "leader", "area"].includes(event.target.name)) {
            rotation.clear();
            get("rotation").replaceChildren();
        }
        dirty = true;
        renderConflicts([]);
        updateActions(records.find(item => item.id === editingId));
    });

    get("preview").addEventListener("click", () => {
        if (!authorized()) return;
        if (!showValidation(collectFormErrors())) return;
        try {
            const items = buildPlan();
            const prepared = items.map(item=>{
                const venue=resources.find(row=>row.kind==="venue"&&row.active&&row.area===item.area&&normalize(row.name)===normalize(item.venue));
                const leaderMatches=resources.filter(row=>row.kind==="person"&&row.active&&normalize(row.name)===normalize(item.leader));
                const leaderId=selectedLeaderId&&normalize(resources.find(row=>row.id===selectedLeaderId)?.name||"")===normalize(item.leader)?selectedLeaderId:leaderMatches.length===1?leaderMatches[0].id:null;
                return{...item,venue_id:venue?.id||null,leader_id:leaderId,officers:item.officers.map(person=>{const matches=resources.filter(row=>row.kind==="person"&&row.active&&normalize(row.name)===normalize(person.name));return{...person,personId:person.personId||(matches.length===1?matches[0].id:null)}})};
            });
            const found = conflicts(prepared, records);
            showRotation(items);
            renderConflicts(found);
            feedback(items.length + " kejadian siap ditinjau. " + (found.length ? "Periksa benturan sebelum terbit." : "Tidak ada benturan."), found.length ? "error" : "");
            if (found.length) {
                const personnelConflict=found.some(row=>row.personnel.length);
                const dateText=value=>new Intl.DateTimeFormat("id-ID",{timeZone:"Asia/Jayapura",dateStyle:"long"}).format(day(value));
                const messages=found.flatMap(({item,existing,personnel})=>personnel.map(person=>`${person.name} (${person.existingRole}) sudah dijadwalkan melayani di ${areas[existing.area][0]} pada ${dateText(existing.date)}, pukul ${existing.startTime}-${existing.endTime} WIT. Permintaan lain: ${person.requestedRole} di ${areas[item.area][0]}, pukul ${item.startTime}-${item.endTime} WIT. Silakan pilih petugas lain atau sesuaikan waktu pelayanan.`));
                void showPopup({type:"conflict",title:personnelConflict?"BENTURAN PETUGAS PELAYANAN":"Lokasi pelayanan berbenturan",message:personnelConflict?"Petugas yang sama sudah memiliki jadwal aktif pada waktu tersebut.":"Lokasi fisik yang sama sudah digunakan pada waktu tersebut.",items:messages.length?messages:found.map(({item,existing})=>`${existing.title} di ${areas[existing.area][0]} dan ${item.title} di ${areas[item.area][0]} memiliki waktu yang bertumpang tindih.`)});
            }
        } catch (error) { showBackendFailure(error); }
    });

    const resourceLabel = (resource) => {
        if (resource.kind === "person") return resource.name;
        const duplicates = resources.filter(other => other.kind === resource.kind && other.area===resource.area && normalize(other.name) === normalize(resource.name));
        return duplicates.length > 1 ? resource.name + " (pilihan " + (duplicates.findIndex(other => other.id === resource.id) + 1) + ")" : resource.name;
    };
    function showResources() {
        const select = field("venue");
        const previous = select.value;
        const available = resources.filter(resource => resource.active && resource.kind === "venue" && resource.area===field("area").value);
        select.replaceChildren(new Option(available.length ? "Pilih lokasi terdaftar" : "Belum ada lokasi terdaftar", ""));
        for (const item of available) select.add(new Option(resourceLabel(item), item.id));
        select.disabled = available.length === 0;
        if (previous && [...select.options].some(option => option.value === previous)) select.value = previous;
    }
    field("area").addEventListener("change",()=>{showResources();renderPreview();});
    function showCategoryHistory() {
        get("category-history").replaceChildren(...categoryHistory.map(label => new Option(label, label)));
    }
    function normalizedMatches(name) {
        const key = normalize(name);
        return key ? resources.filter(item => item.active && item.kind === "person" && normalize(item.name) === key) : [];
    }
    function showSuggestions(input, box, selected, onSelect) {
        const query = normalize(input.value);
        const matches = query ? resources.filter(item => item.active && item.kind === "person" && normalize(item.name).includes(query)).slice(0, 8) : [];
        box.replaceChildren();
        if (!query) { box.hidden = true; return; }
        const exact = normalizedMatches(input.value);
        const ambiguousNames = new Set(matches.filter(item => resources.filter(other => other.active && other.kind === "person" && normalize(other.name) === normalize(item.name)).length > 1).map(item => normalize(item.name)));
        for (const item of matches) {
            if (ambiguousNames.has(normalize(item.name))) continue;
            const button = createElement("button", item.name);
            button.type = "button";
            button.className = "resource-suggestion";
            button.setAttribute("role", "option");
            button.addEventListener("click", () => { onSelect(item); box.hidden = true; });
            box.append(button);
        }
        if (exact.length > 1 || ambiguousNames.size > 0) {
            const warning = createElement("p", "Sebagian nama memiliki beberapa entri dan tidak dapat dipilih berdasarkan nama saja. Minta pengelola mengklarifikasi identitas.");
            warning.className = "resource-ambiguous";
            box.append(warning);
        } else if (!matches.length) {
            const note = createElement("p", "Nama baru akan disimpan bersama saat draft disimpan.");
            note.className = "resource-new";
            box.append(note);
        }
        box.hidden = false;
        selected();
    }
    function makeOfficerRow(value = {}) {
        const row = createElement("div"); row.className = "personnel-row";
        const nameLabel = createElement("label", "Nama petugas");
        const name = createElement("input"); name.type = "text"; name.maxLength = 120; name.autocomplete = "off"; name.placeholder = "Ketik atau pilih nama"; name.value = value.name || ""; name.required = true;
        const suggestions = createElement("div"); suggestions.className = "resource-suggestions personnel-suggestions"; suggestions.setAttribute("role", "listbox"); suggestions.hidden = true;
        nameLabel.append(name, suggestions);
        const roleLabel = createElement("label", "Peran pelayanan");
        const role = createElement("input"); role.type = "text"; role.maxLength = 80; role.placeholder = "Contoh: WL"; role.value = value.role || ""; role.required = true;
        roleLabel.append(role);
        const remove = createElement("button", "Hapus"); remove.type = "button"; remove.className = "button"; remove.setAttribute("aria-label", "Hapus petugas");
        selectedOfficerIds.set(name, value.personId || "");
        name.addEventListener("input", () => { selectedOfficerIds.set(name, ""); showSuggestions(name, suggestions, () => {}, item => { name.value = item.name; selectedOfficerIds.set(name, item.id); dirty = true; renderPreview(); }); });
        name.addEventListener("focus", () => { void refreshResourcesIfStale().then(() => showSuggestions(name, suggestions, () => {}, item => { name.value = item.name; selectedOfficerIds.set(name, item.id); dirty = true; renderPreview(); })).catch(() => {}); });
        remove.addEventListener("click", () => { row.remove(); dirty = true; updateActions(records.find(item => item.id === editingId)); });
        row.append(nameLabel, roleLabel, remove);
        return row;
    }
    function renderOfficerRows(officers) {
        get("personnel-rows").replaceChildren(...officers.map(makeOfficerRow));
    }
    function readOfficerRows() {
        const rows = [...get("personnel-rows").querySelectorAll(".personnel-row")];
        return rows.map(row => {
            const name = row.querySelector('input[type="text"]');
            const inputs = row.querySelectorAll("input");
            return { name: name.value.trim(), role: inputs[1].value.trim(), personId: selectedOfficerIds.get(name) || "" };
        }).filter(person => person.name || person.role);
    }
    async function refreshResourcesIfStale(force = false) {
        const owner = session;
        if (!owner || !force && Date.now() - resourceRefreshAt < 5000) return;
        const latest = await owner.get("/api/admin/resources");
        if (session !== owner) return;
        resources = latest; resourceRefreshAt = Date.now(); showResources();
    }
    const leaderBox = get("leader-suggestions");
    field("leader").addEventListener("input", () => {
        if (selectedLeaderId && normalize(resources.find(item => item.id === selectedLeaderId)?.name || "") !== normalize(field("leader").value)) selectedLeaderId = "";
        showSuggestions(field("leader"), leaderBox, () => {}, item => { field("leader").value = item.name; selectedLeaderId = item.id; dirty = true; renderPreview(); });
        dirty = true; renderPreview(); updateActions(records.find(item => item.id === editingId));
    });
    field("leader").addEventListener("focus", () => { void refreshResourcesIfStale(true).then(() => showSuggestions(field("leader"), leaderBox, () => {}, item => { field("leader").value = item.name; selectedLeaderId = item.id; dirty = true; renderPreview(); })).catch(() => {}); });
    document.addEventListener("click", event => { if (!leaderBox.contains(event.target) && event.target !== field("leader")) leaderBox.hidden = true; });
    get("add-officer").addEventListener("click", () => { get("personnel-rows").append(makeOfficerRow()); get("personnel-rows").lastElementChild.querySelector("input").focus(); });
    function resolveResource(kind, label, priorId, area) {
        const exact = resources.find(item => item.id === priorId && item.kind === kind && (kind!=="venue"||item.area===area) && resourceLabel(item) === label);
        if (exact) return exact.id;
        const matches = resources.filter(item => item.active && item.kind === kind && (kind!=="venue"||item.area===area) && normalize(item.name) === normalize(label));
        if (matches.length !== 1) throw new Error(kind === "venue" ? "Lokasi belum tersedia. Pilih lokasi terdaftar dari daftar." : matches.length ? "Nama personel memiliki beberapa entri. Pilih identitas yang tepat dari riwayat." : "Nama personel belum dipilih dengan jelas.");
        return matches[0].id;
    }
    function fromRow(row) {
        const label = id => {
            const resource = resources.find(item => item.id === id);
            return resource ? resourceLabel(resource) : "Sumber daya tidak tersedia";
        };
        return {
            ...row, category: categoryLabel(row.category), storedCategory: row.category, date: row.service_date, startTime: row.start_time.slice(0, 5), endTime: row.end_time.slice(0, 5),
            venue: label(row.venue_id), leader: label(row.leader_id), publishedAt: row.published_at,
            publicNotes: row.public_notes, officers: row.officers.map(officer => ({...officer, name: label(officer.personId)})),
            resourceResolutionError: !resources.some(item => item.id === row.venue_id && item.kind === "venue") || !resources.some(item => item.id === row.leader_id && item.kind === "person") || row.officers.some(officer => !resources.some(item => item.id === officer.personId && item.kind === "person")),
        };
    }
    async function loadAudit(record) {
        const owner = session;
        try {
            const rows = await owner.get("/api/admin/audit?scheduleId=" + encodeURIComponent(record.id));
            if (session !== owner || editingId !== record.id) return;
            audit = rows.map(event => ({at: event.recorded_at, action: event.action, title: record.title}));
            render();
        } catch (error) {
            if (session === owner && editingId === record.id) {
                get("audit-empty").hidden = false;
                get("audit-empty").textContent = error.message;
            }
        }
    }
    async function refresh(owner, refreshRegistry = false) {
        if (refreshRegistry) {
            const [latest, categories] = await Promise.all([owner.get("/api/admin/resources"), owner.get("/api/admin/categories")]);
            if (session !== owner) return false;
            resources = latest;
            categoryHistory = [...new Map(categories.map(label => [normalize(label), label])).values()];
            resourceRefreshAt = Date.now();
            showResources();
            showCategoryHistory();
        }
        const rows = await owner.get("/api/admin/schedules");
        if (session !== owner) return false;
        records = rows.map(fromRow);
        render();
        return true;
    }
    async function perform(path, payload, id, successText = "Perubahan jadwal tersimpan.") {
        const owner = session;
        saving = true;
        updateActions(records.find(item => item.id === editingId));
        feedback("Menyimpan perubahan...");
        void showPopup({ type: "processing", title: "Menyimpan jadwal", message: "Menunggu konfirmasi dari layanan jadwal.", primary: "", dismissible: false });
        try {
            await owner.mutate(path, payload);
            if (!await refresh(owner)) return;
            openEditor(records.find(item => item.id === id), false);
            feedback(successText);
            closePopup(false);
            await showPopup({ type: "success", title: "Perubahan tersimpan", message: successText });
        } catch (error) {
            closePopup(false);
            if (session === owner) showBackendFailure(error);
        } finally {
            saving = false;
            if (session === owner) updateActions(records.find(item => item.id === editingId));
        }
    }
    function buildSchedulePayload(item, existing) {
        const {id, area, category, title, date, startTime, endTime, theme, scripture, publicNotes} = item;
        const storedCategory = existing && normalize(category) === normalize(categoryLabel(existing.storedCategory || existing.category)) ? existing.storedCategory : category.trim().replace(/\s+/g, " ");
        return {id, area, category: storedCategory, title, date, startTime, endTime, theme, scripture, publicNotes,
            ...(posterChanged ? { posterPath } : posterPath ? { posterPath } : {}),
            internalNotes: existing?.internal_notes ?? "",
            venueId: resolveResource("venue", item.venue, existing?.venue_id,item.area),
            ...(selectedLeaderId && normalize(resources.find(row => row.id === selectedLeaderId)?.name || "") === normalize(item.leader) ? { leaderId: selectedLeaderId } : { leaderName: item.leader }),
            officers: item.officers.map(({name, role, personId}) => ({ ...(personId ? { personId } : {}), name, role })),
        };
    }

    function broadcastSummary(item) {
        const dateText = new Intl.DateTimeFormat("id-ID", { timeZone: "Asia/Jayapura", dateStyle: "long" }).format(new Date(`${item.date}T00:00:00+09:00`));
        return `${item.title}\n${dateText} · ${item.startTime}–${item.endTime} WIT\n${areas[item.area][0]} · ${item.venue}\nPelayan firman: ${item.leader}`;
    }
    async function saveDraftOrBroadcast(broadcast) {
        if (!authorized()) return;
        if (!showValidation(collectFormErrors())) return;
        let item, existing, schedule;
        try {
            [item] = buildPlan();
            existing = records.find(row => row.id === editingId);
            schedule = buildSchedulePayload(item, existing);
        } catch (error) { showBackendFailure(error); return; }
        if (!broadcast && existing && !dirty) {
            void showPopup({ type: "warning", title: "Tidak ada perubahan", message: "Jadwal ini sudah tersimpan. Ubah kolom yang diperlukan sebelum menyimpan draft lagi." });
            return;
        }
        if (broadcast && !await showPopup({ type: "confirmation", title: "Broadcast jadwal?", message: "Jadwal ini akan diterbitkan dan ditampilkan kepada anggota.", summary: broadcastSummary(item), primary: "YA, BROADCAST", secondary: "BATAL" })) return;

        const owner = session;
        let savedResult, publishedResult, retryPublication = false, retryDraft = false, publicationAttempted = false;
        const needsSave = !existing || dirty || posterChanged;
        saving = true;
        updateActions(records.find(record => record.id === editingId));
        feedback(broadcast ? "Memproses draft dan broadcast..." : "Menyimpan draft...");
        void showPopup({ type: "processing", title: broadcast ? "Menerbitkan jadwal" : "Menyimpan draft", message: "Menunggu konfirmasi layanan jadwal.", primary: "", dismissible: false });
        try {
            let publishRevision = existing?.revision;
            if (needsSave) {
                savedResult = await owner.mutate("/api/admin/drafts", { schedule, expectedRevision: existing?.revision ?? 0 });
                if (!savedResult || savedResult.id !== item.id || !Number.isSafeInteger(savedResult.revision)) throw Object.assign(new Error("Backend belum mengonfirmasi penyimpanan draft."), { code: "save_unconfirmed" });
                publishRevision = savedResult.revision;
            }
            if (posterFile) {
                posterUploading = true; updateActions(records.find(record => record.id === editingId));
                get("poster-note").textContent = "Mengunggah poster ke penyimpanan jadwal…";
                const uploaded = await owner.uploadPoster(item.id, posterFile);
                if (!uploaded || typeof uploaded.path !== "string" || typeof uploaded.url !== "string") throw Object.assign(new Error("Layanan belum mengonfirmasi poster tersimpan."), { code: "poster_upload_unconfirmed" });
                posterPath = uploaded.path; posterUrl = uploaded.url; posterFile = null; posterDataUrl = null;
                const latestResources = await owner.get("/api/admin/resources");
                const findPerson = name => { const matches=latestResources.filter(row=>row.kind==="person"&&row.active&&normalize(row.name)===normalize(name));if(matches.length!==1)throw Object.assign(new Error(matches.length?"Nama pelayan tercatat lebih dari satu kali. Pilih identitas dari daftar.":"Nama pelayan belum tersedia setelah draft tersimpan."),{code:matches.length?"ambiguous_resource_name":"resource_selection_required",status:409});return matches[0]; };
                const leaderResource=findPerson(item.leader);
                const posterSchedule = { ...schedule, posterPath, leaderId: leaderResource.id, leaderName: leaderResource.name,
                    officers: item.officers.map(person=>{const resource=findPerson(person.name);return{personId:resource.id,name:resource.name,role:person.role}}) };
                const posterSaved = await owner.mutate("/api/admin/drafts", { schedule: posterSchedule, expectedRevision: publishRevision });
                if (!posterSaved || posterSaved.id !== item.id || !Number.isSafeInteger(posterSaved.revision)) throw Object.assign(new Error("Poster terunggah, tetapi perubahan jadwal belum dikonfirmasi."), { code: "poster_save_unconfirmed" });
                publishRevision = posterSaved.revision; schedule.posterPath = posterPath; posterChanged = false;
                get("poster-note").textContent = "Poster tersimpan dan akan ditampilkan kepada anggota setelah jadwal diterbitkan.";
            } else if (posterChanged && needsSave) {
                schedule.posterPath = posterPath;
                const posterSaved = await owner.mutate("/api/admin/drafts", { schedule, expectedRevision: publishRevision });
                if (!posterSaved || !Number.isSafeInteger(posterSaved.revision)) throw Object.assign(new Error("Penghapusan poster belum dikonfirmasi oleh layanan."), { code: "poster_save_unconfirmed" });
                publishRevision = posterSaved.revision; posterChanged = false;
            }
            if (!broadcast) {
                await refresh(owner, true);
                const saved = records.find(record => record.id === item.id);
                if (saved) openEditor(saved, false);
                const saveTitle = existing ? "Perubahan Tersimpan!" : "Draft Tersimpan!";
                const saveMessage = existing ? "Perubahan jadwal berhasil disimpan dan status publiknya tetap mengikuti alur yang sudah berlaku." : "Draft berhasil disimpan dan belum ditampilkan kepada anggota.";
                feedback(existing ? "Perubahan jadwal berhasil disimpan." : "Draft berhasil disimpan.");
                closePopup(false);
                await showPopup({ type: "success", title: saveTitle, message: saveMessage });
                return;
            }
            publicationAttempted = true;
            publishedResult = await owner.mutate("/api/admin/publish", { scheduleId: item.id, expectedRevision: publishRevision });
            if (publishedResult?.status !== "published" || publishedResult.id !== item.id) throw Object.assign(new Error("Backend belum mengonfirmasi publikasi jadwal."), { code: "publish_unconfirmed" });
            try { await refresh(owner, true); } catch { /* Publication response is authoritative. */ }
            const published = records.find(record => record.id === item.id);
            if (published) openEditor(published, false);
            const successText = "Broadcast Berhasil!" + (published ? "" : " Daftar administrator perlu disegarkan.");
            feedback(successText);
            closePopup(false);
            await showPopup({ type: "success", title: "Broadcast Berhasil!", message: "Backend telah mengonfirmasi jadwal diterbitkan dan tersedia untuk anggota." + (published ? "" : " Daftar administrator perlu disegarkan.") });
        } catch (error) {
            closePopup(false);
            if (session === owner) {
                if (savedResult && broadcast && publishedResult?.status !== "published") {
                    try { await refresh(owner, true); } catch { /* Keep saved form data and current editor revision. */ }
                    const savedRecord=records.find(record=>record.id===item.id);
                    if(savedRecord){editingId=savedRecord.id;pendingId=savedRecord.id;field("id").value=savedRecord.id;selectedLeaderId=savedRecord.leader_id;const rows=[...get("personnel-rows").querySelectorAll(".personnel-row")];rows.forEach((row,index)=>{const person=savedRecord.officers[index];const input=row.querySelector("input");if(person&&input)selectedOfficerIds.set(input,person.personId);});}
                    const reason = error.message || "Layanan belum mengonfirmasi perubahan.";
                    if (publicationAttempted) {
                        feedback("Draft tersimpan, tetapi broadcast gagal. " + reason, "error");
                        retryPublication = await showPopup({ type: "error", title: "Broadcast Gagal", message: "Draft tersimpan, tetapi broadcast gagal. Isian draft tetap tersimpan.", summary: reason, primary: "COBA LAGI", secondary: "NANTI" });
                    } else {
                        feedback("Draft tersimpan, tetapi poster gagal disimpan. " + reason, "error");
                        retryPublication = await showPopup({ type: "error", title: "Poster Gagal Disimpan", message: "Draft tersimpan, tetapi poster belum tersimpan. Isian dan draft tetap tersedia untuk dicoba kembali.", summary: reason, primary: "COBA LAGI", secondary: "NANTI" });
                    }
                } else if (savedResult && !broadcast && publishedResult?.status !== "published") {
                    try { await refresh(owner, true); } catch { /* Preserve the editor state. */ }
                    feedback("Draft tersimpan, tetapi poster atau pembaruan terkait gagal disimpan. " + (error.message || "Coba lagi."), "error");
                    retryDraft = await showPopup({ type: "error", title: "Draft Tersimpan Sebagian", message: "Draft berhasil disimpan, tetapi poster atau pembaruan terkait belum terkonfirmasi. Isian tetap tersedia untuk dicoba kembali.", summary: error.message || "Coba lagi.", primary: "COBA LAGI", secondary: "NANTI" });
                } else if (publishedResult?.status === "published") {
                    feedback("Backend mengonfirmasi broadcast, tetapi daftar belum dapat diperbarui.", "error");
                    await showPopup({ type: "success", title: "Broadcast Berhasil!", message: "Backend mengonfirmasi publikasi. Daftar administrator belum dapat diperbarui." });
                } else showBackendFailure(error);
            }
        } finally {
            posterUploading = false;
            saving = false;
            if (session === owner) updateActions(records.find(record => record.id === editingId));
            if (retryPublication && session === owner) queueMicrotask(() => void saveDraftOrBroadcast(true));
            if (retryDraft && session === owner) queueMicrotask(() => void saveDraftOrBroadcast(false));
        }
    }

    form.addEventListener("submit", event => {
        event.preventDefault();
        void saveDraftOrBroadcast(false);
    });
    function changeStatus(target) {
        if (!authorized() || dirty) return;
        const record = records.find(item => item.id === editingId);
        if (!record) return;
        const action = target === "published" ? "publish" : "cancel";
        if (record.status !== (action === "publish" ? "draft" : "published")) return;
        if (action === "cancel") {
            void showPopup({ type: "cancellation", title: "Batalkan jadwal?", message: "Jadwal tidak lagi tampil sebagai layanan aktif. Riwayat pembatalan akan tetap tersimpan.", summary: broadcastSummary(record), primary: "YA, BATALKAN", secondary: "KEMBALI" }).then(confirmed => {
                if (confirmed) void perform("/api/admin/cancel", {scheduleId: record.id, expectedRevision: record.revision}, record.id, "Jadwal dibatalkan. Riwayatnya tetap tersimpan.");
            });
        }
    }
    get("publish").addEventListener("click", () => {
        if (!authorized()) return;
        void saveDraftOrBroadcast(true);
    });
    get("cancel").addEventListener("click", () => changeStatus("cancelled"));
    get("remove-poster").addEventListener("click", () => {
        if (!authorized() || saving || posterUploading) return;
        posterFile = null; posterPath = null; posterUrl = null; posterDataUrl = null; posterChanged = true; posterUploadError = false; dirty = true;
        get("poster-file").value = ""; get("poster-note").textContent = "Poster akan dihapus saat draft disimpan.";
        renderPreview(); updateActions(records.find(item => item.id === editingId));
    });
    get("delete-schedule").addEventListener("click", () => {
        if (!authorized() || saving || !editingId) return;
        const record = records.find(item => item.id === editingId);
        if (!record || record.status === "deleted") return;
        void showPopup({ type: "cancellation", title: "Hapus jadwal?", message: "Jadwal akan dihapus dari daftar anggota. Catatan audit dan riwayat jadwal tetap tersimpan.", summary: broadcastSummary(record), primary: "HAPUS JADWAL", secondary: "BATAL" }).then(confirmed => {
            if (confirmed) void perform("/api/admin/delete", { scheduleId: record.id, expectedRevision: record.revision }, record.id, "Jadwal dihapus dari tampilan anggota; riwayat audit tetap tersimpan.");
        });
    });
    for (const id of ["anchor", "area-filter", "status-filter"]) get(id).addEventListener("change", render);
    get("search").addEventListener("input", render);
    for (const [id, step] of [["previous", -1], ["next", 1]]) {
        get(id).addEventListener("click", () => {
            const date = validDate(anchor.value) ? anchor.value : witDate.format();
            anchor.value = plusDays(date, 7 * step);
            render();
        });
    }

    function clearWorkspace() {
        closePopup(false);
        session = undefined;
        records = [];
        audit = [];
        rotation.clear();
        pendingOccurrences = [];
        editingId = undefined;
        form.reset();
        clearFormErrors();
        get("rotation").replaceChildren();
        renderConflicts([]);
        feedback("");
        get("workspace").hidden = true;
        get("editor").hidden = true;
        render();
    }

    const showSessionError = error => {
        clearWorkspace();
        const message = error?.status === 401 ? "Sesi telah berakhir atau tidak valid. Masuk kembali untuk melanjutkan." : error?.status === 403 ? "Akun ini tidak memiliki izin administrator untuk mengelola jadwal." : "Sambungan ke layanan jadwal tidak tersedia. Periksa koneksi lalu coba lagi.";
        get("access").textContent = message;
        void showPopup({ type: "error", title: error?.status === 401 ? "Sesi berakhir" : "Akses Jadwal Pelayanan", message });
    };
    void root.SIPAPUA_JADWAL_API.watch(async client => {
        const request = ++generation;
        clearWorkspace();
        get("login").hidden = Boolean(client);
        if (!client) {
            get("access").textContent = "Masuk sebagai Master atau SuperAdmin aktif.";
            return;
        }
        get("access").textContent = "Memeriksa izin administrator...";
        try {
            const actor = await client.get("/api/admin/session");
            if (!["master", "super_admin"].includes(actor.role)) throw new Error("Akses jadwal ditolak.");
            const [available, categories] = await Promise.all([client.get("/api/admin/resources"), client.get("/api/admin/categories")]);
            if (generation !== request) return;
            resources = available;
            categoryHistory = [...new Map(categories.map(label => [normalize(label), label])).values()];
            showResources();
            showCategoryHistory();
            session = client;
            if (!await refresh(client)) return;
            get("workspace").hidden = false;
            get("backend-state").textContent = "Backend jadwal terhubung. Perubahan disimpan melalui layanan terotorisasi.";
            get("access").textContent = actor.role === "master" ? "Akses Master terverifikasi." : "Akses SuperAdmin terverifikasi.";
        } catch (error) {
            if (generation === request) showSessionError(error);
        }
    }, showSessionError);
})(typeof window === "object" ? window : globalThis);
