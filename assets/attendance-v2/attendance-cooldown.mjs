// Advisory only. R3 must compare Firestore request.time with the stored timestamp.
export const COOLDOWN_MS = 86_400_000;
export const agendaCodes = Object.freeze({
  'Absen Ibadah Raya': 'ibadah_raya',
  'Absen Komsel Reguler': 'komsel_reguler',
  'Absen Komsel Gabungan': 'komsel_gabungan',
  'Absen Doa': 'doa',
  'Doa Puasa Jemaat': 'doa_puasa_jemaat',
  'Absen KD': 'kd',
  'Absen Pertemuan Pemimpin': 'pertemuan_pemimpin',
  'Absen Latihan PW': 'latihan_pw',
  'Absen Pelayanan PW': 'pelayanan_pw',
  'Pelayanan Non PW': 'pelayanan_non_pw',
  'Absen Extention': 'extention',
});

export function lockPath(uid, kegiatan) {
  if (typeof uid !== 'string' || !uid.trim() || uid.includes('/') ||
      uid === '.' || uid === '..' || /^__.*__$/s.test(uid) || /[\uD800-\uDFFF]/u.test(uid)) {
    throw new TypeError('Invalid UID segment');
  }
  if (typeof kegiatan !== 'string' || !Object.hasOwn(agendaCodes, kegiatan)) {
    throw new TypeError('Unsupported attendance category');
  }
  return `attendanceLocks/${uid}/categories/${agendaCodes[kegiatan]}`;
}

function requireMillis(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value > Number.MAX_SAFE_INTEGER - COOLDOWN_MS) {
    throw new TypeError('Expected nonnegative epoch milliseconds');
  }
}

// WIT is UTC+09:00 year-round. All calendar operations use the shifted UTC date.
export function worshipWindow(now, last = null) {
  requireMillis(now);
  const hour = 3600000;
  const wit = new Date(now + 9 * hour);
  const sunday = Math.floor(wit.getTime() / COOLDOWN_MS) - wit.getUTCDay();
  const opens = sunday * COOLDOWN_MS - 6 * hour;
  const closes = opens + 19 * hour;
  const recorded = wit.getUTCDay() === 0 && last !== null && last >= opens && last < closes;
  const eligible = !recorded && now >= opens && now < closes;
  const next = now < opens ? opens : opens + 7 * COOLDOWN_MS;
  return { eligible, recorded, next, remainingMs: eligible ? 0 : next - now };
}

// null means confirmed absence after historical reconciliation. Missing data fails closed.
// The caller supplies the snapshot for this exact path. No clock, storage or writes here.
export function checkCooldown({ uid, kegiatan }, lock, nowMs) {
  const path = lockPath(uid, kegiatan);
  requireMillis(nowMs);
  const last = lock === null ? null : lock?.lastAcceptedAtMs;
  if (lock !== null) {
    if (lock?.path !== path) throw new TypeError('Missing or mismatched lock');
    requireMillis(last);
    if (last > nowMs) throw new RangeError('Future acceptance timestamp');
  }
  if (agendaCodes[kegiatan] === 'ibadah_raya') {
    const { eligible, remainingMs } = worshipWindow(nowMs, last);
    return { path, eligible, remainingMs };
  }
  if (last === null) return { path, eligible: true, remainingMs: 0 };
  const remainingMs = Math.max(0, last + COOLDOWN_MS - nowMs);
  return { path, eligible: remainingMs === 0, remainingMs };
}
