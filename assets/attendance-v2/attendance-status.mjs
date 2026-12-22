import { COOLDOWN_MS, agendaCodes, lockPath, worshipWindow, checkCooldown } from './attendance-cooldown.mjs';

const wit = new Intl.DateTimeFormat('id-ID', {
  timeZone: 'Asia/Jayapura', day: '2-digit', month: 'long', year: 'numeric',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const format = ms => wit.format(ms) + ' WIT';
const clock = (ms, weekly) => {
  const s = Math.ceil(ms / 1000);
  const h = Math.floor(s / 3600);
  return [...(weekly ? [Math.floor(h / 24), h % 24] : [h]), Math.floor(s / 60) % 60, s % 60]
    .map(n => String(n).padStart(2, '0')).join(':');
};
const signIn = 'Silakan masuk kembali untuk memeriksa absensi.';
const skew = 'Waktu perangkat tidak sesuai. Periksa waktu perangkat lalu coba lagi.';
const invalid = 'Data waktu absensi tidak valid. Silakan periksa lagi.';
const history = 'Verifikasi riwayat absensi belum tersedia.';
const offline = 'Koneksi terputus. Periksa jaringan lalu coba lagi.';

function failure(error, saving) {
  if (error.code === 'permission-denied') return 'Akses ditolak. Status absensi belum dapat dikonfirmasi.';
  if (error.code === 'unauthenticated') return signIn;
  if (navigator.onLine === false || error.code === 'unavailable') return offline;
  return saving ? 'Penyimpanan belum dapat dikonfirmasi. Coba lagi dengan laporan yang sama.'
    : 'Status absensi tidak dapat dibaca. Silakan periksa lagi.';
}

export function mountStatus({ db, auth, deadline, reporting, refresh, sending }) {
  const el = id => document.getElementById(id);
  const menu = el('jenis-kegiatan');
  const dialog = el('attendance-notice');
  const retry = el('agenda-check');
  const overlay = el('lock-display');
  let generation = 0, timer, state, active = true, unsubscribe, trigger, gateRead, retryOperation;
  const weekly = () => agendaCodes[menu.value] === "ibadah_raya";
  function stop() {
    clearInterval(timer);
    timer = undefined;
  }
  function close() {
    stop();
    if (dialog.open) dialog.close();
  }
  function display(mode, message) {
    state = mode;
    el('agenda-message').textContent = message;
    retry.hidden = mode === 'checking' || mode === 'signedOut';
    retry.textContent = mode === 'locked' ? 'Lihat waktu tersisa' : 'Periksa lagi';
    refresh();
  }
  function reset(keepTime = false) {
    generation++;
    retryOperation = undefined;
    close();
    for (const key of ['agenda','last','next','time']) {
      if (!keepTime || key !== 'time') el('notice-' + key).textContent = '';
    }
  }
  function show(last, now, valid, schedule) {
    const sunday = !!schedule;
    const closed = sunday && !schedule.recorded;
    const next = sunday ? schedule.next : last + COOLDOWN_MS;
    const start = performance.now();
    el('notice-heading').textContent = closed ? 'ABSENSI BELUM DIBUKA' : 'ABSENSI SUDAH TERCATAT';
    el('notice-intro').textContent = closed
      ? 'Shalom! Absensi Ibadah Raya hanya tersedia pada jadwal ibadah hari Minggu.'
      : 'Shalom! Anda telah melakukan absensi untuk agenda kegiatan ini.';
    el('notice-agenda').textContent = sunday ? 'IBADAH RAYA MINGGU' : menu.selectedOptions[0].textContent.trim();
    el('notice-label').hidden = el('notice-last').hidden = closed;
    el('notice-last').textContent = closed ? '' : format(last);
    el('notice-opening').textContent = closed ? 'Jadwal pembukaan berikutnya' : 'Waktu absensi berikutnya';
    el('notice-next').textContent = sunday ? new Date(next).toLocaleDateString('id-ID', {
      timeZone: 'Asia/Jayapura', weekday: 'long', day: '2-digit', month: 'long', year: 'numeric',
    }) + ' · Pukul 03.00 WIT' : format(next);
    el('notice-time').textContent = clock(next - now, sunday);
    el('notice-units').textContent = sunday ? 'HARI : JAM : MENIT : DETIK' : 'jam : menit : detik';
    display('locked', sunday ? 'Ibadah Raya dibuka kembali ' + el('notice-next').textContent
      : 'Absensi tercatat. Periode 24 jam berakhir ' + format(next) + '.');
    dialog.showModal();
    timer = setInterval(() => {
      if (!valid() || !dialog.open) return close();
      const current = Date.now();
      if (Math.abs(current - now - (performance.now() - start)) > 5000) {
        close();
        display('error', skew);
        return;
      }
      el('notice-time').textContent = clock(Math.max(0, next - current), sunday);
      if (current >= next) {
        stop();
        check('expired');
      }
    }, 1000);
  }
  async function check(reason) {
    trigger = document.activeElement === retry ? retry : menu;
    reset(reason === 'expired');
    if (!active) return;
    const ticket = generation;
    const user = auth.currentUser;
    const kegiatan = menu.value;
    const valid = () => ticket === generation && user === auth.currentUser && kegiatan === menu.value;
    if (!user || user.isAnonymous) return display('signedOut', signIn);
    if (navigator.onLine === false) return display('error', offline);
    display('checking', 'Memeriksa status agenda…');
    const read = path => deadline(db.doc(path).get({ source: 'server' }));
    try {
      const path = lockPath(user.uid, kegiatan);
      // Share only an in-flight gate read, never a previous availability decision.
      if (!gateRead) {
        const pending = read('attendanceRollout/' + user.uid);
        gateRead = pending;
        const clear = () => { if (gateRead === pending) gateRead = undefined; };
        pending.then(clear, clear);
      }
      const gate = await gateRead;
      if (!valid()) return;
      if (gate.metadata?.hasPendingWrites || gate.metadata?.fromCache ||
          !gate.exists || gate.data()?.historyVerified !== true) return display('inactive', 'Absensi baru belum diaktifkan untuk akun ini. Gunakan absensi yang sedang berjalan.');
      const snap = await read(path);
      if (!valid()) return;
      if (snap.ref.path !== path || snap.metadata?.hasPendingWrites || snap.metadata?.fromCache) {
        return display('error', 'Status absensi belum terverifikasi.');
      }
      if (snap.exists === false) {
        if (weekly()) {
          const now = Date.now();
          const schedule = worshipWindow(now);
          if (!schedule.eligible) return show(null, now, valid, schedule);
        }
        return display('ready', 'Belum ada catatan untuk agenda ini. Status diperiksa kembali saat dikirim.');
      }
      const data = snap.data();
      const time = data?.lastAcceptedAt;
      if (!snap.exists || !data || Object.keys(data).length !== 3 ||
          typeof data.reportId !== 'string' || !/^[^/]{1,256}$/.test(data.reportId) ||
          typeof data.operationId !== 'string' || !/^[a-zA-Z0-9]{20}$/.test(data.operationId) ||
          typeof time?.toMillis !== 'function' || typeof time.isEqual !== 'function') {
        return display('error', invalid);
      }
      const value = time.toMillis();
      if (!Number.isFinite(value) || value < 0 || value >= 253402300800000) return display('error', invalid);
      const last = Math.ceil(value);
      const now = Date.now();
      if (last > now) return display('error', skew);
      if (weekly()) {
        const schedule = worshipWindow(now, last);
        if (!schedule.eligible) return show(last, now, valid, schedule);
        return display('ready', 'Absensi Ibadah Raya dibuka hingga pukul 22.00 WIT.');
      }
      const result = checkCooldown({ uid: user.uid, kegiatan }, { path, lastAcceptedAtMs: last }, now);
      if (result.eligible) return display('ready', 'Periode 24 jam telah berlalu. Status diperiksa kembali saat dikirim.');
      show(last, now, valid);
    } catch (error) {
      if (valid()) display('error', failure(error, false));
    }
  }
  function session() {
    gateRead = undefined;
    overlay.style.display = 'none';
    check();
  }
  function connect() {
    active = true;
    unsubscribe = auth.onAuthStateChanged(session, () => {
      reset();
      overlay.style.display = 'none';
      display('signedOut', signIn);
    });
  }
  menu.addEventListener('change', check);
  retry.onclick = async () => {
    if (!retryOperation) return check();
    const ticket = generation;
    const repeat = retryOperation;
    retryOperation = undefined;
    display('checking', 'Memeriksa dan mengirim ulang laporan yang sama…');
    try {
      await deadline(repeat());
      if (ticket === generation) display('saved', 'Laporan untuk kegiatan ini sudah tersimpan.');
      return;
    } catch (error) {
      if (ticket !== generation) return;
      if (error.name !== 'AttendanceRejected' && error.code !== 'permission-denied') {
        uncertainRetry(repeat, failure(error, true));
        return;
      }
    }
    if (ticket === generation) await check();
  };
  function uncertainRetry(repeat, message) {
    retryOperation = repeat;
    display('uncertain', message);
    retry.textContent = 'Verifikasi dan kirim ulang laporan yang sama';
  }
  el('notice-ok').onclick = close;
  dialog.oncancel = stop;
  dialog.onclose = () => {
    if (dialog.open) return;
    stop();
    if (active && state === 'locked') (trigger.hidden ? menu : trigger).focus();
  };
  window.addEventListener('pagehide', () => {
    active = false;
    gateRead = undefined;
    unsubscribe?.();
    reset();
    display('checking', 'Memeriksa status agenda…');
  });
  window.addEventListener('pageshow', event => { if (event.persisted) connect(); });
  window.addEventListener('online', () => { if (!sending()) check(); });
  window.addEventListener('offline', () => {
    gateRead = undefined;
    reset();
    overlay.style.display = 'none';
    display('error', sending() ? offline + ' Penyimpanan belum dikonfirmasi.' : offline);
  });
  connect();
  return {
    blocked: () => state !== 'ready' || !reporting().isOpen || (weekly() && !worshipWindow(Date.now()).eligible),
    ticket: () => generation,
    current: ticket => active && generation === ticket,
    saved() {
      reset();
      display('saved', 'Absensi telah tersimpan.');
    },
    async failed(error, submitted, repeat) {
      if (error.message === 'Laporan masih dalam periode 24 jam.' ||
          error.message === 'Jadwal atau kuota Ibadah Raya tidak tersedia.') {
        overlay.style.display = 'none';
        await check();
        return;
      }
      const uncertain = submitted && error.name !== 'AttendanceRejected' && error.code !== 'permission-denied';
      if (error.message === 'Riwayat kehadiran belum terverifikasi.') {
        display('error', history);
        return history;
      }
      if (error.message === 'Data kunci tidak valid.' || error.message === 'Waktu kunci tidak valid.') {
        display('error', invalid);
        return invalid;
      }
      if (error instanceof RangeError) {
        display('error', skew);
        return skew;
      }
      const message = error.code || uncertain ? failure(error, submitted) : error.message;
      if (uncertain && repeat) uncertainRetry(repeat, message);
      else display('error', message);
      return uncertain && message === offline ? offline + ' Penyimpanan belum dikonfirmasi.' : message;
    },
  };
}


