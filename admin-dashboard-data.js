(function (root) {
    "use strict";

    const REFRESH_MS = 5 * 60 * 1000;
    const EVENT_LIMIT = 20;
    const REFRESH_THROTTLE_MS = 30 * 1000;
    const COUNT_SPECS = [
        { key: "people", collection: "users" },
        { key: "tickets", collection: "saran_masukan" },
        { key: "news", collection: "sipapua_news", status: "published" }
    ];
    const JAYAPURA_TZ = "Asia/Jayapura";

    function getCountValue(payload) {
        const rows = Array.isArray(payload) ? payload : [payload];
        for (const row of rows) {
            const value = row && row.result && row.result.aggregateFields &&
                row.result.aggregateFields.count && row.result.aggregateFields.count.integerValue;
            if (value !== undefined && value !== null) {
                const count = Number(value);
                if (Number.isSafeInteger(count) && count >= 0) return count;
            }
        }
        throw new Error("AGGREGATION_RESULT_INVALID");
    }

    function dateKey(date) {
        const parts = new Intl.DateTimeFormat("en-CA", {
            timeZone: JAYAPURA_TZ, year: "numeric", month: "2-digit", day: "2-digit"
        }).formatToParts(date);
        const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
        return values.year + "-" + values.month + "-" + values.day;
    }

    function shiftDateKey(key, amount) {
        const [year, month, day] = key.split("-").map(Number);
        const shifted = new Date(Date.UTC(year, month - 1, day + amount));
        return [shifted.getUTCFullYear(), String(shifted.getUTCMonth() + 1).padStart(2, "0"), String(shifted.getUTCDate()).padStart(2, "0")].join("-");
    }

    function jayapuraDayStart(key) {
        return new Date(key + "T00:00:00+09:00");
    }

    function buildDailyAuditSpecs(now) {
        const today = dateKey(now);
        return Array.from({ length: 7 }, (_, index) => {
            const key = shiftDateKey(today, index - 6);
            const start = jayapuraDayStart(key);
            const end = key === today ? now : jayapuraDayStart(shiftDateKey(key, 1));
            return {
                key: "audit-" + key,
                dateKey: key,
                collection: "registration_audit",
                range: { start: start.toISOString(), end: end.toISOString() },
                label: new Intl.DateTimeFormat("id-ID", { day: "2-digit", month: "short", timeZone: JAYAPURA_TZ }).format(start)
            };
        });
    }

    function buildAggregationBody(collection, status, range) {
        const structuredQuery = { from: [{ collectionId: collection }] };
        const filters = [];
        if (status) {
            filters.push({
                fieldFilter: {
                    field: { fieldPath: "status" },
                    op: "EQUAL",
                    value: { stringValue: status }
                }
            });
        }
        if (range) {
            filters.push({ fieldFilter: {
                field: { fieldPath: "createdAt" }, op: "GREATER_THAN_OR_EQUAL",
                value: { timestampValue: range.start }
            } });
            filters.push({ fieldFilter: {
                field: { fieldPath: "createdAt" }, op: "LESS_THAN",
                value: { timestampValue: range.end }
            } });
        }
        if (filters.length === 1) structuredQuery.where = filters[0];
        if (filters.length > 1) structuredQuery.where = { compositeFilter: { op: "AND", filters } };
        return {
            structuredAggregationQuery: {
                structuredQuery,
                aggregations: [{ count: {}, alias: "count" }]
            }
        };
    }

    function safeErrorKind(error) {
        const code = String(error && error.code || "").toLowerCase();
        if (code.includes("permission-denied") || code.includes("unauthorized") || code === "403") return "unauthorized";
        if (code.includes("failed-precondition") || code.includes("unavailable") || code.includes("network") || error instanceof TypeError) return "unavailable";
        return "error";
    }

    function createController(options) {
        const doc = options.document;
        const db = options.db;
        const fetchImpl = options.fetchImpl || root.fetch.bind(root);
        const now = options.now || (() => new Date());
        const setIntervalImpl = options.setIntervalImpl || root.setInterval.bind(root);
        const clearIntervalImpl = options.clearIntervalImpl || root.clearInterval.bind(root);
        const windowObject = options.windowObject || root;
        const documentObject = options.documentObject || doc;
        let user = null;
        let role = null;
        let activityUnsubscribe = null;
        let intervalHandle = null;
        let inFlight = null;
        let lastAttempt = 0;
        let lastSuccess = null;
        let started = false;
        let generation = 0;
        let activityChartHasValue = false;

        function byId(id) { return doc && doc.getElementById(id); }
        function put(id, value) {
            const element = byId(id);
            if (element) element.textContent = String(value);
        }
        function setBadge(id, label, healthy) {
            const element = byId(id);
            if (!element) return;
            element.textContent = label;
            if (element.classList) element.classList.toggle("verified", Boolean(healthy));
        }
        function updateLastSuccess() {
            if (!lastSuccess) return;
            const formatted = "Pembaruan data terakhir: " + new Intl.DateTimeFormat("id-ID", {
                dateStyle: "medium", timeStyle: "short", timeZone: JAYAPURA_TZ
            }).format(lastSuccess) + " WIT";
            put("dashboardLastUpdated", formatted);
            put("dashboardRefreshState", formatted);
        }
        function updateFailedRefreshDisplay() {
            if (!lastSuccess) {
                put("dashboardLastUpdated", "Pembaruan data belum berhasil");
                put("dashboardRefreshState", "Pembaruan data belum berhasil");
                return;
            }
            const formatted = "Pembaruan terakhir: " + new Intl.DateTimeFormat("id-ID", {
                dateStyle: "medium", timeStyle: "short", timeZone: JAYAPURA_TZ
            }).format(lastSuccess) + " WIT · pembaruan terbaru gagal";
            put("dashboardLastUpdated", formatted);
            put("dashboardRefreshState", formatted);
        }
        function updateLoadingDisplay() {
            if (lastSuccess) {
                updateLastSuccess();
                return;
            }
            put("dashboardLastUpdated", "Memuat data dashboard…");
            put("dashboardRefreshState", "Memuat data dashboard…");
        }
        function setMetric(key, value, note) {
            const card = doc && doc.querySelector("[data-dashboard-metric='" + key + "']");
            if (!card) return;
            const valueNode = card.querySelector(".metric-value");
            const noteNode = card.querySelector(".metric-note");
            if (valueNode) valueNode.textContent = value === null ? "—" : new Intl.NumberFormat("id-ID").format(value);
            if (noteNode) noteNode.textContent = note;
        }
        function markMetricFailure(key) {
            const card = doc && doc.querySelector("[data-dashboard-metric='" + key + "']");
            if (!card) return;
            const valueNode = card.querySelector(".metric-value");
            const noteNode = card.querySelector(".metric-note");
            if (noteNode) noteNode.textContent = card.dataset.hasValue === "true"
                ? "Data sebelumnya; pembaruan gagal" : "Tidak tersedia";
            if (valueNode && card.dataset.hasValue !== "true") valueNode.textContent = "—";
        }
        function setDatabaseState(kind) {
            const states = {
                healthy: ["Terhubung", true],
                degraded: ["Sebagian tersedia", false],
                unauthorized: ["Tidak diizinkan", false],
                unavailable: ["Tidak tersedia", false]
            };
            const value = states[kind] || states.unavailable;
            setBadge("databaseStatus", value[0], value[1]);
            const indicator = doc && doc.querySelector(".online-indicator");
            if (indicator) indicator.style.display = value[1] ? "inline-flex" : "none";
        }
        function setApiState(successes, total, error) {
            if (total > 0 && successes === total) {
                setBadge("apiStatus", "Terhubung", true);
            } else if (successes > 0) {
                setBadge("apiStatus", "Sebagian tersedia", false);
            } else {
                const kind = safeErrorKind(error);
                const labels = { unauthorized: "Tidak diizinkan", unavailable: "Tidak tersedia", error: "Tidak tersedia" };
                setBadge("apiStatus", labels[kind] || "Tidak tersedia", false);
            }
        }
        function getProjectId() {
            const projectId = db && db.app && db.app.options && db.app.options.projectId;
            if (!projectId) throw new Error("FIRESTORE_PROJECT_UNAVAILABLE");
            return projectId;
        }
        async function requestCount(token, spec) {
            const projectId = encodeURIComponent(getProjectId());
            const url = "https://firestore.googleapis.com/v1/projects/" + projectId +
                "/databases/%28default%29/documents:runAggregationQuery";
            const response = await fetchImpl(url, {
                method: "POST",
                headers: {
                    "Authorization": "Bearer " + token,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify(buildAggregationBody(spec.collection, spec.status, spec.range))
            });
            if (!response || !response.ok) {
                const error = new Error("FIRESTORE_AGGREGATION_FAILED");
                error.code = response && response.status === 403 ? "permission-denied" :
                    response && response.status === 401 ? "unauthorized" :
                    response && response.status >= 500 ? "unavailable" : "http-error";
                throw error;
            }
            return getCountValue(await response.json());
        }
        async function refresh(force) {
            if (!started || !user) return false;
            const time = now().getTime();
            if (inFlight) return inFlight;
            if (!force && time - lastAttempt < REFRESH_THROTTLE_MS) return false;
            lastAttempt = time;
            const requestGeneration = generation;
            inFlight = (async () => {
                let token;
                try {
                    if (typeof user.getIdToken !== "function") throw new Error("AUTH_TOKEN_UNAVAILABLE");
                    token = await user.getIdToken();
                    if (!token) throw new Error("AUTH_TOKEN_UNAVAILABLE");
                    const dailySpecs = buildDailyAuditSpecs(now());
                    const allSpecs = COUNT_SPECS.concat(dailySpecs);
                    const results = await Promise.allSettled(allSpecs.map(spec => requestCount(token, spec)));
                    if (requestGeneration !== generation) return false;
                    let successes = 0;
                    let firstFailure = null;
                    const metricResults = results.slice(0, COUNT_SPECS.length);
                    const dailyResults = results.slice(COUNT_SPECS.length);
                    const successfulRequests = results.filter(result => result.status === "fulfilled").length;
                    const failedRequest = results.find(result => result.status === "rejected");
                    setApiState(successfulRequests, results.length, failedRequest && failedRequest.reason);
                    metricResults.forEach((result, index) => {
                        const spec = COUNT_SPECS[index];
                        if (result.status === "fulfilled") {
                            successes += 1;
                            const notes = { people: "Data anggota", tickets: "Semua tiket tercatat", news: "Status publikasi: published" };
                            setMetric(spec.key, result.value, notes[spec.key]);
                        } else {
                            firstFailure = firstFailure || result.reason;
                            markMetricFailure(spec.key);
                        }
                    });
                    COUNT_SPECS.forEach((spec, index) => {
                        const card = doc && doc.querySelector("[data-dashboard-metric='" + spec.key + "']");
                        if (card && metricResults[index].status === "fulfilled") card.dataset.hasValue = "true";
                    });
                    const dailySuccesses = dailyResults.filter(result => result.status === "fulfilled").length;
                    const chartStatus = byId("dashboardActivityStatus");
                    if (dailySuccesses === dailySpecs.length) {
                        renderActivityChart(dailySpecs.map((spec, index) => ({ label: spec.label, dateKey: spec.dateKey, count: dailyResults[index].value })));
                        if (chartStatus) chartStatus.textContent = "Jumlah seluruh audit per hari · Asia/Jayapura";
                    } else {
                        const failure = dailyResults.find(result => result.status === "rejected");
                        firstFailure = firstFailure || failure && failure.reason;
                        markChartFailure();
                        if (chartStatus) chartStatus.textContent = "Statistik audit belum dapat diperbarui";
                    }
                    if (successes === COUNT_SPECS.length && dailySuccesses === dailySpecs.length) {
                        lastSuccess = now();
                        updateLastSuccess();
                        setDatabaseState("healthy");
                    } else if (successes > 0 || dailySuccesses > 0) {
                        updateFailedRefreshDisplay();
                        setDatabaseState("degraded");
                    } else {
                        updateFailedRefreshDisplay();
                        setDatabaseState(safeErrorKind(firstFailure));
                    }
                    return successes === COUNT_SPECS.length && dailySuccesses === dailySpecs.length;
                } catch (error) {
                    if (requestGeneration !== generation) return false;
                    COUNT_SPECS.forEach(spec => markMetricFailure(spec.key));
                    updateFailedRefreshDisplay();
                    markChartFailure();
                    setDatabaseState(safeErrorKind(error));
                    setApiState(0, COUNT_SPECS.length + 7, error);
                    return false;
                } finally {
                    if (requestGeneration === generation) inFlight = null;
                }
            })();
            return inFlight;
        }
        function activityLabel(action) {
            const labels = {
                "activate-verified-email": "Akun anggota diaktifkan melalui verifikasi email",
                "activate-admin-override": "Akun anggota diaktifkan oleh administrator",
                "profile-update": "Profil anggota diperbarui",
                "profile-delete": "Penghapusan anggota tercatat",
                "profile-contact-update": "Kontak profil diperbarui"
            };
            if (action && action.startsWith("registry-")) return "Aktivitas registry tercatat";
            return labels[action] || "Aktivitas administrator tercatat";
        }
        function renderActivity(rows) {
            const list = byId("dashboardActivityList");
            if (!list) return;
            list.replaceChildren();
            if (!rows.length) {
                list.textContent = "Belum ada aktivitas terbaru.";
                return;
            }
            rows.slice(0, EVENT_LIMIT).forEach(row => {
                const item = doc.createElement("div");
                item.className = "activity-entry";
                const title = doc.createElement("span");
                title.textContent = activityLabel(row.action);
                const time = doc.createElement("time");
                const date = row.createdAt && typeof row.createdAt.toDate === "function" ? row.createdAt.toDate() : null;
                time.textContent = date && !Number.isNaN(date.getTime())
                    ? new Intl.DateTimeFormat("id-ID", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Jayapura" }).format(date)
                    : "Waktu tidak tersedia";
                item.append(title, time);
                list.appendChild(item);
            });
        }
        function renderActivityChart(series) {
            const chart = byId("dashboardActivityChart");
            if (!chart) return;
            chart.replaceChildren();
            const ns = "http://www.w3.org/2000/svg";
            const svg = doc.createElementNS(ns, "svg");
            const compact = Number(chart.clientWidth || 620) < 440;
            const viewWidth = compact ? 440 : 620;
            const left = compact ? 52 : 76;
            const right = compact ? 430 : 604;
            svg.setAttribute("viewBox", "0 0 " + viewWidth + " 310");
            svg.setAttribute("role", "img");
            svg.setAttribute("aria-label", "Jumlah seluruh aktivitas audit untuk tujuh hari kalender terakhir di Asia Jayapura");
            svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
            svg.classList.add("dashboard-activity-svg");
            const add = (tag, attrs, text) => {
                const element = doc.createElementNS(ns, tag);
                Object.entries(attrs || {}).forEach(([key, value]) => element.setAttribute(key, String(value)));
                if (text !== undefined) element.textContent = text;
                svg.appendChild(element);
                return element;
            };
            add("title", {}, "Audit tersimpan per hari, tujuh hari terakhir");
            const top = 28;
            const bottom = 230;
            const plotHeight = bottom - top;
            const plotWidth = right - left;
            const maximum = Math.max(0, ...series.map(item => item.count));
            const step = maximum === 0 ? 1 : Math.max(1, Math.ceil(maximum / 4));
            const axisMaximum = maximum === 0 ? 1 : step * 4;
            for (let tick = 0; tick <= 4; tick++) {
                const value = maximum === 0 ? (tick === 0 ? 0 : tick === 4 ? 1 : null) : tick * step;
                if (value === null) continue;
                const y = bottom - (value / axisMaximum) * plotHeight;
                add("line", { x1: left, y1: y, x2: right, y2: y, stroke: "rgba(143,167,194,.20)", "stroke-width": 1 });
                add("text", { x: left - 12, y: y + 5, fill: "#a4b8cb", "font-size": compact ? 18 : 16, "text-anchor": "end" }, String(value));
            }
            add("line", { x1: left, y1: top, x2: left, y2: bottom, stroke: "#7893aa", "stroke-width": 1.4 });
            add("line", { x1: left, y1: bottom, x2: right, y2: bottom, stroke: "#7893aa", "stroke-width": 1.4 });
            const axisX = compact ? 14 : 20;
            add("text", { x: axisX, y: 130, fill: "#c1d0df", "font-size": compact ? 15 : 15, "text-anchor": "middle", transform: "rotate(-90 " + axisX + " 130)" }, "Jumlah audit");
            add("text", { x: (left + right) / 2, y: 302, fill: "#c1d0df", "font-size": compact ? 16 : 15, "text-anchor": "middle" }, "Tanggal · Asia/Jayapura");
            const slotWidth = plotWidth / Math.max(1, series.length);
            const barWidth = Math.min(42, slotWidth * .52);
            series.forEach((item, index) => {
                const center = left + slotWidth * (index + .5);
                const height = item.count === 0 ? 0 : (item.count / axisMaximum) * plotHeight;
                const y = bottom - height;
                add("rect", {
                    x: center - barWidth / 2, y: item.count === 0 ? bottom - 1 : y,
                    width: barWidth, height: item.count === 0 ? 2 : height,
                    rx: 5, fill: "#00d9ff", opacity: item.count === 0 ? .38 : 1
                });
                add("text", { x: center, y: Math.max(top + 18, y - 8), fill: "#f4f8ff", "font-size": compact ? 17 : 16, "font-weight": 700, "text-anchor": "middle" }, String(item.count));
                add("text", { x: center, y: bottom + 22, fill: "#a4b8cb", "font-size": compact ? 15 : 15, "text-anchor": "middle" }, item.label);
            });
            chart.appendChild(svg);
            activityChartHasValue = true;
        }
        function markChartFailure() {
            if (activityChartHasValue) return;
            const chart = byId("dashboardActivityChart");
            if (chart) chart.textContent = "Statistik audit sementara tidak tersedia.";
        }
        function listenActivity() {
            if (activityUnsubscribe || !db || typeof db.collection !== "function") return;
            try {
                activityUnsubscribe = db.collection("registration_audit")
                    .orderBy("createdAt", "desc")
                    .limit(EVENT_LIMIT)
                    .onSnapshot(snapshot => {
                        const rows = [];
                        snapshot.forEach(document => rows.push(document.data() || {}));
                        renderActivity(rows);
                        setDatabaseState("healthy");
                    }, error => {
                        const kind = safeErrorKind(error);
                        const list = byId("dashboardActivityList");
                        if (list) list.textContent = kind === "unauthorized" ? "Aktivitas tidak diizinkan untuk akun ini." : "Aktivitas sementara tidak tersedia.";
                        setDatabaseState(kind);
                    });
            } catch (error) {
                const list = byId("dashboardActivityList");
                if (list) list.textContent = "Aktivitas sementara tidak tersedia.";
                setDatabaseState(safeErrorKind(error));
            }
        }
        function maybeRefresh() {
            if (documentObject && documentObject.visibilityState === "hidden") return;
            refresh(false);
        }
        function onVisibility() {
            if (!documentObject) return;
            if (documentObject.visibilityState === "hidden") {
                if (activityUnsubscribe) activityUnsubscribe();
                activityUnsubscribe = null;
                return;
            }
            listenActivity();
            maybeRefresh();
        }
        function start(nextUser, adminData, nextRole) {
            if (started) stop();
            generation += 1;
            user = nextUser;
            role = nextRole;
            if (!user) return;
            started = true;
            setDatabaseState("unavailable");
            updateLoadingDisplay();
            setBadge("authStatus", "Sesi aktif", true);
            put("accessVerifiedAt", user.emailVerified ? "Email terverifikasi" : "Email belum terverifikasi");
            put("accessUser", String(adminData && adminData.username || "").trim() || user.email || "Administrator");
            put("accessRole", String(role || "").replace(/_/g, " "));
            put("accessAuthMode", "Firebase Auth");
            const reportCard = doc && doc.querySelector("[data-dashboard-metric='reports']");
            if (reportCard) {
                const valueNode = reportCard.querySelector(".metric-value");
                const noteNode = reportCard.querySelector(".metric-note");
                if (valueNode) valueNode.textContent = "—";
                if (noteNode) noteNode.textContent = "Sumber laporan tahunan belum tersedia";
            }
            put("dashboardStorageStatus", "Data penggunaan belum tersedia.");
            setBadge("storageStatus", "Tidak dipantau", false);
            setBadge("apiStatus", "Memeriksa…", false);
            listenActivity();
            refresh(true);
            intervalHandle = setIntervalImpl(() => {
                if (!documentObject || documentObject.visibilityState !== "hidden") refresh(true);
            }, REFRESH_MS);
            if (documentObject && typeof documentObject.addEventListener === "function") documentObject.addEventListener("visibilitychange", onVisibility);
            if (windowObject && typeof windowObject.addEventListener === "function") windowObject.addEventListener("online", maybeRefresh);
        }
        function stop() {
            generation += 1;
            if (activityUnsubscribe) activityUnsubscribe();
            activityUnsubscribe = null;
            if (intervalHandle !== null) clearIntervalImpl(intervalHandle);
            intervalHandle = null;
            if (documentObject && typeof documentObject.removeEventListener === "function") documentObject.removeEventListener("visibilitychange", onVisibility);
            if (windowObject && typeof windowObject.removeEventListener === "function") windowObject.removeEventListener("online", maybeRefresh);
            started = false;
            user = null;
            role = null;
            inFlight = null;
            setBadge("authStatus", "Tidak aktif", false);
        }
        return { start, stop, refresh: () => refresh(true), getCountValue, buildAggregationBody, getRefreshInterval: () => REFRESH_MS };
    }

    const api = { createController, getCountValue, buildAggregationBody, buildDailyAuditSpecs, dateKey, refreshIntervalMs: REFRESH_MS, eventLimit: EVENT_LIMIT };
    if (typeof module !== "undefined" && module.exports) module.exports = api;
    if (root) root.AdminDashboardData = api;
})(typeof window !== "undefined" ? window : globalThis);
