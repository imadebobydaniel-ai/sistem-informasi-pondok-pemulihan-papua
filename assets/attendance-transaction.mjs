import { lockPath, checkCooldown } from './attendance-cooldown.mjs';

export class AttendanceRejected extends Error {}

const daily = new Map([
  ['Absen Ibadah Raya', 'ibadah'],
  ['Absen Komsel Reguler', 'komsel'],
  ['Doa Puasa Jemaat', 'doa'],
]);

// Allocate once outside runTransaction. Preserve the complete flat draft, including GPS.
export function prepareAttendance(db, fields) {
  const { uid, kegiatan, tanggal, status } = fields;
  const path = lockPath(uid, kegiatan);
  if (!['HADIR', 'TIDAK HADIR'].includes(status) || !/^\d{4}-\d{2}-\d{2}$/.test(tanggal)
      || !fields.profile_id || !fields.nama || 'timestamp' in fields || 'type' in fields) {
    throw new AttendanceRejected('Laporan tidak valid.');
  }
  const collection = db.collection(
    kegiatan === 'Absen Komsel Reguler' || kegiatan === 'Absen Komsel Gabungan'
      ? 'laporan_komsel_umum' : kegiatan === 'Doa Puasa Jemaat' ? 'laporan_doa' : 'kehadiran_jemaat'
  );
  const operationId = collection.doc().id;
  const id = daily.has(kegiatan) ? `${uid}-${daily.get(kegiatan)}-${tanggal}` : operationId;
  return Object.freeze({
    fields: Object.freeze({ ...fields }), operationId,
    report: collection.doc(id),
    mirror: db.collection('statistik_jemaat_pusat').doc(id),
    lock: db.doc(path),
  });
}

function matches(snapshot, expected, timestamp) {
  const data = snapshot.data();
  return snapshot.exists && Object.keys(data).length === Object.keys(expected).length + 1
    && Object.keys(expected).every(key => data[key] === expected[key])
    && timestamp.isEqual(data.timestamp);
}

export async function submitAttendance(operation, { db, auth, user, reportingState, serverTimestamp }) {
  const { fields, report, mirror, lock, operationId } = operation;
  const { uid, tanggal, profile_id, nama } = fields;
  function session() {
    if (!user || user.isAnonymous || user.uid !== uid || auth.currentUser !== user) {
      throw new AttendanceRejected('Sesi berubah. Silakan masuk kembali.');
    }
  }
  function allowed() {
    session();
    const now = new Date();
    const state = reportingState(now);
    if (!state.isOpen || state.date !== tanggal) throw new AttendanceRejected('Periode pelaporan tidak aktif.');
    return now.getTime();
  }
  allowed();
  const stamp = serverTimestamp();
  const summary = { ...fields, type: 'Umum_Entry' };
  const result = await db.runTransaction(async tx => {
    allowed();
    // R3 must protect this marker and enforce the same gate in Rules.
    const activation = await tx.get(db.doc('attendanceConfig/rolling24h'));
    if (!activation.exists || activation.data().historyVerified !== true) {
      throw new AttendanceRejected('Riwayat kehadiran belum terverifikasi.');
    }
    const profile = (await tx.get(db.collection('users').doc(profile_id))).data();
    if (profile?.status_akun !== 'Aktif' || (profile.uid || profile_id) !== uid
        || (profile.nama || profile.nama_lengkap || 'Jemaat') !== nama) {
      throw new AttendanceRejected('Profil jemaat tidak sesuai.');
    }
    const current = await tx.get(lock);
    const previous = current.data();
    const time = previous?.lastAcceptedAt;
    if (current.exists !== false && (!current.exists || typeof time?.toMillis !== 'function'
        || typeof time.isEqual !== 'function' || typeof previous.reportId !== 'string'
        || !previous.reportId || previous.reportId.includes('/')
        || typeof previous.operationId !== 'string' || !/^[A-Za-z0-9]{20}$/.test(previous.operationId))) {
      throw new AttendanceRejected('Data kunci tidak valid.');
    }
    const millis = current.exists ? time.toMillis() : null;
    if (current.exists && (!Number.isFinite(millis) || millis < 0 || millis >= 253402300800000)) {
      throw new AttendanceRejected('Waktu kunci tidak valid.');
    }
    const prior = current.exists ? {
      path: current.ref.path, lastAcceptedAtMs: Math.ceil(millis),
    } : null;
    const replay = current.exists && previous.operationId === operationId;
    function requireQuota() {
      if (!checkCooldown(fields, prior, allowed()).eligible) {
        throw new AttendanceRejected(fields.kegiatan === 'Absen Ibadah Raya'
          ? 'Jadwal atau kuota Ibadah Raya tidak tersedia.' : 'Laporan masih dalam periode 24 jam.');
      }
    }
    if (!replay) requireQuota();
    else checkCooldown(fields, prior, allowed());
    const original = await tx.get(report);
    const copy = await tx.get(mirror);
    if (replay) {
      if (previous.reportId !== report.id || !matches(original, fields, time)
          || !matches(copy, summary, time)) throw new AttendanceRejected('Referensi laporan tidak sesuai.');
      return { id: report.id, replay: true };
    }
    if (original.exists !== false || copy.exists !== false || previous?.reportId === report.id) {
      throw new AttendanceRejected('Referensi laporan sudah digunakan.');
    }
    requireQuota();
    tx.set(report, { ...fields, timestamp: stamp });
    tx.set(mirror, { ...summary, timestamp: stamp });
    tx.set(lock, { reportId: report.id, operationId, lastAcceptedAt: stamp });
    return { id: report.id, replay: false };
  });
  session();
  return result;
}
