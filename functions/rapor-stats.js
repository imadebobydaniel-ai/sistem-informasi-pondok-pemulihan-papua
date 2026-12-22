const INDICATORS = {
    alkitab: {
        collection: "laporan_bacaan"
    },

    ibadah: {
        collection: "kehadiran_jemaat",
        kegiatan: "Absen Ibadah Raya",
        scope: "wilayah"
    },

    komsel: {
        collection: "laporan_komsel_umum",
        kegiatan: "Absen Komsel Reguler",
        scope: "komsel"
    },

    gabungan: {
        collection: "laporan_komsel_umum",
        kegiatan: "Absen Komsel Gabungan",
        scope: "global"
    },

    pemimpin: {
        collection: "kehadiran_jemaat",
        kegiatan: "Absen Pertemuan Pemimpin",
        scope: "global"
    },

    doa: {
        collection: "laporan_doa",
        scope: "wilayah"
    }
};

function normalize(value) {
    return String(value ?? "")
        .trim()
        .toLowerCase();
}

const REPORTING_TIME_ZONE = "Asia/Jayapura";
const CIVIL_DAY_MS = 86400000;
const WIT_DATE_PARTS = new Intl.DateTimeFormat(
    "en-US-u-ca-gregory-nu-latn",
    {
        timeZone: REPORTING_TIME_ZONE,
        year: "numeric",
        month: "2-digit",
        day: "2-digit"
    }
);

function isValidGregorianDate(year, month, day) {
    if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day) ||
        year < 1 || month < 1 || month > 12 || day < 1) return false;
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return day <= days[month - 1];
}

// Date objects in the Rapor calendar are WIT civil dates encoded at UTC midnight.
// They are not instants; calendar operations must use UTC getters/setters only.
function makeCivilDate(year, month, day) {
    if (!isValidGregorianDate(year, month, day)) return null;
    const date = new Date(0);
    date.setUTCHours(0, 0, 0, 0);
    date.setUTCFullYear(year, month - 1, day);
    return date;
}

function civilDateKey(date) {
    return `${String(date.getUTCFullYear()).padStart(4, "0")}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

function civilMonthKey(date) {
    return `${String(date.getUTCFullYear()).padStart(4, "0")}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

function civilDateFromInstant(value) {
    if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
        return { status: "invalid", date: null, reason: "invalid_instant" };
    }
    const parts = Object.fromEntries(WIT_DATE_PARTS.formatToParts(value).map(part => [part.type, part.value]));
    const date = makeCivilDate(Number(parts.year), Number(parts.month), Number(parts.day));
    return date
        ? { status: "valid", date, reason: null }
        : { status: "invalid", date: null, reason: "invalid_wit_calendar_date" };
}

function parseReportingDate(value) {
    if (value === undefined || value === null || (typeof value === "string" && !value.trim())) {
        return { status: "missing", date: null, reason: null };
    }

    if (value instanceof Date) return civilDateFromInstant(value);
    if (typeof value === "number") return civilDateFromInstant(new Date(value));
    if (typeof value === "object" && typeof value.toDate === "function") {
        try { return civilDateFromInstant(value.toDate()); }
        catch { return { status: "invalid", date: null, reason: "timestamp_conversion_failed" }; }
    }
    if (typeof value !== "string") return { status: "invalid", date: null, reason: "unsupported_date_type" };

    const text = value.trim();
    const isoDate = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (isoDate) {
        const [, y, m, d] = isoDate.map(Number);
        const date = makeCivilDate(y, m, d);
        return date
            ? { status: "valid", date, reason: null }
            : { status: "invalid", date: null, reason: "impossible_calendar_date" };
    }

    const dayFirst = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
    if (dayFirst) {
        const [, day, month, year] = dayFirst.map(Number);
        if (day <= 12 && month <= 12) return { status: "ambiguous", date: null, reason: "ambiguous_day_month_order" };
        const date = makeCivilDate(year, month, day);
        return date
            ? { status: "valid", date, reason: null }
            : { status: "invalid", date: null, reason: "impossible_calendar_date" };
    }

    const isoTimestamp = text.match(/^(\d{4})-(\d{2})-(\d{2})T/);
    if (isoTimestamp) {
        const [, y, m, d] = isoTimestamp.map(Number);
        if (!isValidGregorianDate(y, m, d)) return { status: "invalid", date: null, reason: "impossible_calendar_date" };
        if (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(text)) {
            return { status: "ambiguous", date: null, reason: "timezone_missing" };
        }
        const instant = new Date(text);
        return Number.isNaN(instant.getTime())
            ? { status: "invalid", date: null, reason: "invalid_timestamp" }
            : civilDateFromInstant(instant);
    }

    // Preserve parseable legacy values as reviewable ambiguity; never guess their zone/order.
    const legacy = new Date(text);
    return Number.isNaN(legacy.getTime())
        ? { status: "invalid", date: null, reason: "unrecognized_date_format" }
        : { status: "ambiguous", date: null, reason: "unsupported_or_timezone_less_format" };
}

function reportingEventDateFields(record) {
    const data = record?.data || record || {};
    if (record?.collection === "laporan_komsel_umum" && normalize(data.kegiatan) === normalize("Absen Komsel Gabungan")) {
        return ["gabungan_tanggal_pelaksanaan", "tanggal_str", "tanggal", "tanggal_kegiatan"];
    }
    if (record?.collection === "kehadiran_jemaat" && data.kegiatan === "Absen Extention") {
        return ["extension_tanggal", "tanggal_kegiatan", "tanggal", "tanggal_str"];
    }
    if (record?.collection === "laporan_pelayanan") return ["tanggal", "tanggal_kegiatan", "tanggal_str"];
    if (record?.collection === "laporan_bacaan") return ["tanggal_str", "tanggal"];
    if (record?.collection === "kehadiran_jemaat" || record?.collection === "laporan_doa") {
        return ["tanggal", "tanggal_str", "tanggal_kegiatan"];
    }
    return ["tanggal_str", "tanggal", "tanggal_kegiatan"];
}

function resolveReportingDate(record) {
    const data = record?.data || record || {};
    for (const field of reportingEventDateFields(record)) {
        const value = data[field];
        if (value === undefined || value === null || (typeof value === "string" && !value.trim())) continue;
        return { ...parseReportingDate(value), source: "event", field };
    }
    for (const field of ["timestamp", "created_at"]) {
        const value = data[field];
        if (value === undefined || value === null || (typeof value === "string" && !value.trim())) continue;
        return { ...parseReportingDate(value), source: "submission_fallback", field };
    }
    return { status: "missing", date: null, reason: null, source: null, field: null };
}

function getRecordDate(record) {
    const resolved = resolveReportingDate(record);
    return resolved.status === "valid" ? resolved.date : null;
}


// Reporting dates are WIT civil days encoded at UTC midnight, not instants.
function dateKey(date) { return civilDateKey(date); }
function weekKey(date) {
    const d = new Date(date.getTime());
    const day = d.getUTCDay();
    d.setUTCDate(d.getUTCDate() + (day === 0 ? -6 : 1 - day));
    return civilDateKey(d);
}
function monthKey(date) { return civilMonthKey(date); }
function yearKey(date) { return String(date.getUTCFullYear()); }

function harmonizedAttendanceStatus(data) {
    const values = [];
    for (const value of [data.status, data.Status, data.status_doa]) {
        if (value == null || (typeof value === "string" && !value.trim())) continue;
        if (typeof value !== "string") return "";
        const status = value.trim().toUpperCase();
        if (status !== "HADIR" && status !== "TIDAK HADIR") return "";
        values.push(status);
    }
    return values.length && values.every(value => value === values[0]) ? values[0] : "";
}

function validRaporIdentity(value) {
    return typeof value === "string" && value === value.trim() &&
        /^[^/]{1,128}$/u.test(value) && value !== "." && value !== "..";
}

function isSuccessful(indicatorKey, data) {
    return indicatorKey === "alkitab" || harmonizedAttendanceStatus(data) === "HADIR";
}

function matchesIndicator(
    indicatorKey,
    data
) {
    const indicator =
        INDICATORS[indicatorKey];

    if (!indicator) {
        return false;
    }

    if (
        indicator.collection ===
        "laporan_bacaan"
    ) {
        return true;
    }

    if (
        indicator.collection ===
        "laporan_doa"
    ) {
        // Unverified legacy or mismatched activity is not a confirmed Doa Puasa event.
        return typeof data.kegiatan === "string" && data.kegiatan.trim() === "Doa Puasa Jemaat";
    }

    return typeof data.kegiatan === "string" && normalize(
        data.kegiatan
    ) === normalize(
        indicator.kegiatan
    );
}

function profileScope(
    indicatorKey,
    profile
) {
    const data =
        profile || {};

    if (
        indicatorKey === "ibadah" ||
        indicatorKey === "doa"
    ) {
        return normalize(
            data.wilayah_ibadah ||
            data.wilayah_jemaat ||
            data.wilayah
        );
    }

    if (
        indicatorKey === "komsel"
    ) {
        return normalize(
            data.komsel ||
            data.jc ||
            data.nama_komsel ||
            data.lokasi_komsel
        );
    }

    return "";
}

function recordScope(
    indicatorKey,
    data
) {
    if (
        indicatorKey === "ibadah" ||
        indicatorKey === "doa"
    ) {
        return normalize(
            data.wilayah_ibadah ||
            data.wilayah_jemaat ||
            data.wilayah
        );
    }

    if (
        indicatorKey === "komsel"
    ) {
        return normalize(
            data.jc ||
            data.komsel ||
            data.nama_komsel ||
            data.gabungan_nama_komsel
        );
    }

    return "";
}

function eventKey(
    indicatorKey,
    data,
    date
) {
    const base = dateKey(date);

    if (
        indicatorKey === "ibadah" ||
        indicatorKey === "doa"
    ) {
        return (
            `${base}|` +
            recordScope(
                indicatorKey,
                data
            )
        );
    }

    if (
        indicatorKey === "komsel"
    ) {
        return (
            `${base}|` +
            recordScope(
                indicatorKey,
                data
            )
        );
    }

    if (
        indicatorKey === "gabungan"
    ) {
        return (
            `${base}|` +
            `${normalize(data.gabungan_nama_komsel)}|` +
            `${normalize(data.gabungan_lokasi)}`
        );
    }

    return base;
}

function periodFor(
    date
) {
    return {
        WEEK: weekKey(date),
        MONTH: monthKey(date),
        YEAR: yearKey(date)
    };
}

async function readCollection(
    db,
    collectionName
) {
    const snapshot =
        await db
            .collection(
                collectionName
            )
            .get();

    return snapshot.docs.map(
        doc => ({
            id: doc.id,
            data:
                doc.data() || {}
        })
    );
}

async function buildRaporStatistics(
    db,
    uid
) {
    const profileSnapshot =
        await db
            .collection("users")
            .doc(uid)
            .get();

    const profile =
        profileSnapshot.exists
            ? profileSnapshot.data() || {}
            : {};

    const profileCache = new Map([[uid, profileSnapshot]]);
    async function validReportIdentity(data) {
        if (!validRaporIdentity(data.uid)) return false;
        const ref = data.profile_id;
        if (ref === undefined) return true;
        if (!validRaporIdentity(ref)) return false;
        if (!profileCache.has(ref)) {
            profileCache.set(ref, await db.collection("users").doc(ref).get());
        }
        const snapshot = profileCache.get(ref);
        if (!snapshot.exists) return false;
        const owner = (snapshot.data() || {}).uid;
        return owner === data.uid || (ref === data.uid && (owner === undefined || owner === ""));
    }

    const collections = [
        "laporan_bacaan",
        "kehadiran_jemaat",
        "laporan_komsel_umum",
        "laporan_doa"
    ];

    const allRecords = {};

    for (
        const collectionName
        of collections
    ) {
        allRecords[
            collectionName
        ] =
            await readCollection(
                db,
                collectionName
            );
    }

    const result = {
        generatedAt:
            new Date().toISOString(),
        basis:
            "Observed activity events from Firestore reports",
        WEEK: {},
        MONTH: {},
        YEAR: {}
    };

    for (
        const indicatorKey
        of Object.keys(INDICATORS)
    ) {
        const indicator =
            INDICATORS[
                indicatorKey
            ];

        const records =
            allRecords[
                indicator.collection
            ] || [];

        const userScope =
            profileScope(
                indicatorKey,
                profile
            );

        const opportunities = {
            WEEK: new Map(),
            MONTH: new Map(),
            YEAR: new Map()
        };

        const successful = {
            WEEK: new Map(),
            MONTH: new Map(),
            YEAR: new Map()
        };

        for (
            const entry of records
        ) {
            const data =
                entry.data;

            if (
                !matchesIndicator(
                    indicatorKey,
                    data
                )
            ) {
                continue;
            }

            if (indicatorKey !== "alkitab" && !harmonizedAttendanceStatus(data)) continue;

            const date =
                getRecordDate({ collection: indicator.collection, data });

            if (!date) {
                continue;
            }

            if (
                indicator.scope !==
                "global" &&
                indicator.scope
            ) {
                const scope =
                    recordScope(
                        indicatorKey,
                        data
                    );

                if (
                    userScope &&
                    scope &&
                    scope !== userScope
                ) {
                    continue;
                }
            }

            if (!(await validReportIdentity(data))) continue;

            const periods =
                periodFor(date);

            const key =
                eventKey(
                    indicatorKey,
                    data,
                    date
                );

            for (
                const mode of [
                    "WEEK",
                    "MONTH",
                    "YEAR"
                ]
            ) {
                const period =
                    periods[mode];

                if (
                    !opportunities[
                        mode
                    ].has(period)
                ) {
                    opportunities[
                        mode
                    ].set(
                        period,
                        new Set()
                    );
                }

                opportunities[
                    mode
                ].get(period).add(
                    key
                );

                if (
                    entry.data.uid ===
                        uid &&
                    isSuccessful(
                        indicatorKey,
                        data
                    )
                ) {
                    if (
                        !successful[
                            mode
                        ].has(period)
                    ) {
                        successful[
                            mode
                        ].set(
                            period,
                            new Set()
                        );
                    }

                    successful[
                        mode
                    ].get(period).add(
                        key
                    );
                }
            }
        }

        for (
            const mode of [
                "WEEK",
                "MONTH",
                "YEAR"
            ]
        ) {
            for (
                const [
                    period,
                    eventSet
                ] of opportunities[
                    mode
                ].entries()
            ) {
                const target =
                    eventSet.size;

                const successSet =
                    successful[
                        mode
                    ].get(period) ||
                    new Set();

                const count =
                    successSet.size;

                const percentage =
                    target > 0
                        ? Math.min(
                            100,
                            Math.max(
                                0,
                                (
                                    count /
                                    target
                                ) * 100
                            )
                        )
                        : null;

                if (
                    !result[
                        mode
                    ][period]
                ) {
                    result[
                        mode
                    ][period] = {};
                }

                result[
                    mode
                ][period][
                    indicatorKey
                ] = {
                    count,
                    target,
                    percentage
                };
            }
        }
    }

    return result;
}

module.exports = {
    buildRaporStatistics
};