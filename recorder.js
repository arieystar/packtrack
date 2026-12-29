const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const { APP_VERSION } = require('./version');
const CONFIG_PATH = path.join(__dirname, 'config', 'cameras.json');
const SETTINGS_PATH = path.join(__dirname, 'config', 'settings.json');
const DEFAULT_RECORD_ROOT = './records';
const DEFAULT_SEG_MIN = 15;

const children = new Map();
const failCounts = new Map();
let shuttingDown = false;
let reloading = false;
let activeSig = '';
let lastStandbyReason = '';
let lastSharedSig = '';

function maskRtsp(url) {
  return String(url || '').replace(/:\/\/([^:@/]+):([^@/]+)@/, '://$1:***@');
}

function loadSettings() {
  try {
    return JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
  } catch {
    return {};
  }
}

function resolveDir(p, fallback) {
  const raw = String(p || fallback || '').trim();
  if (!raw) return path.resolve(__dirname, fallback);
  return path.isAbsolute(raw) ? raw : path.resolve(__dirname, raw);
}

function parseTimeMin(str, fallbackMin) {
  const m = String(str || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallbackMin;
  const h = Number(m[1]), mi = Number(m[2]);
  if (h < 0 || h > 23 || mi < 0 || mi > 59) return fallbackMin;
  return h * 60 + mi;
}

function evaluateRecordingState(st, nowDate = new Date()) {
  const mode = ['auto', 'on', 'off'].includes(st.recording_mode) ? st.recording_mode : 'auto';
  const schedEnabled = Boolean(st.schedule_enabled);
  const startStr = typeof st.schedule_start === 'string' && /^\d{1,2}:\d{2}$/.test(st.schedule_start) ? st.schedule_start : '08:00';
  const endStr = typeof st.schedule_end === 'string' && /^\d{1,2}:\d{2}$/.test(st.schedule_end) ? st.schedule_end : '17:30';
  const days = Array.isArray(st.schedule_days)
    ? st.schedule_days.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n <= 6)
    : [1, 2, 3, 4, 5, 6];

  if (mode === 'off') {
    return { shouldRecord: false, state: 'PAUSED', reason: 'Dihentikan manual (Stop)' };
  }
  if (mode === 'on') {
    return { shouldRecord: true, state: 'FORCED_ON', reason: 'Dipaksa rekam manual (Override Jadwal)' };
  }
  if (!schedEnabled) {
    return { shouldRecord: true, state: 'ALWAYS_ON', reason: 'Rekam 24 Jam (Jadwal nonaktif)' };
  }

  const startMin = parseTimeMin(startStr, 8 * 60);
  const endMin = parseTimeMin(endStr, 17 * 60 + 30);
  const nowMin = nowDate.getHours() * 60 + nowDate.getMinutes();
  const today = nowDate.getDay();

  let inWindow = false;
  if (startMin < endMin) {
    inWindow = days.includes(today) && nowMin >= startMin && nowMin < endMin;
  } else if (startMin > endMin) {
    const yesterday = (today + 6) % 7;
    inWindow = (days.includes(today) && nowMin >= startMin) || (days.includes(yesterday) && nowMin < endMin);
  } else {
    inWindow = days.includes(today);
  }

  if (inWindow) {
    return { shouldRecord: true, state: 'SCHEDULE_ACTIVE', reason: `Aktif sesuai jadwal (${startStr}-${endStr})` };
  }
  return { shouldRecord: false, state: 'SCHEDULE_STANDBY', reason: `Standby di luar jadwal (${startStr}-${endStr})` };
}

function resolveRecordSource(cam, allCameras) {
  const byId = new Map(allCameras.map(c => [String(c.id || '').trim(), c]));
  const visited = new Set();
  let cur = cam;
  let hops = 0;

  while (cur && hops < 5) {
    const curId = String(cur.id || '').trim();
    const ref = String(cur.record_from || '').trim();
    if (!ref) {
      return {
        sourceId: curId,
        sourceCam: cur,
        isShared: hops > 0,
        ok: cur.enabled !== false && Boolean(String(cur.rtsp || '').trim()),
        error: cur.enabled === false
          ? `Kamera induk ${curId} sedang nonaktif`
          : (!String(cur.rtsp || '').trim() ? `Kamera ${curId} belum memiliki URL RTSP` : '')
      };
    }
    if (visited.has(curId) || ref === curId) {
      return { sourceId: ref, sourceCam: null, isShared: true, ok: false, error: `Loop record_from terdeteksi pada ${curId}` };
    }
    visited.add(curId);
    const parent = byId.get(ref);
    if (!parent) {
      return { sourceId: ref, sourceCam: null, isShared: true, ok: false, error: `Kamera induk ${ref} tidak ditemukan` };
    }
    cur = parent;
    hops++;
  }
  return { sourceId: String(cam.record_from || cam.id), sourceCam: null, isShared: true, ok: false, error: 'Rantai record_from terlalu dalam' };
}

function loadConfigState() {
  const st = loadSettings();
  const recordRoot = resolveDir(process.env.RECORD_ROOT || st.record_root, DEFAULT_RECORD_ROOT);
  const segMin = Math.max(5, Number(st.segment_minutes) || DEFAULT_SEG_MIN);
  const recState = evaluateRecordingState(st, new Date());
  let allCameras = [];
  try {
    allCameras = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    if (!Array.isArray(allCameras)) allCameras = [];
  } catch (err) {
    console.error(`[Recorder ${APP_VERSION}] Gagal baca config/cameras.json:`, err.message);
  }

  const activeAll = allCameras.filter(c => c.enabled !== false);
  const physicalCams = activeAll.filter(c => !String(c.record_from || '').trim());
  const validPhysical = physicalCams.filter(c => Boolean(String(c.rtsp || '').trim()));
  const sharedCams = activeAll.filter(c => Boolean(String(c.record_from || '').trim()));
  const sharedDetails = sharedCams.map(c => {
    const src = resolveRecordSource(c, allCameras);
    return { id: c.id, meja: c.meja, record_from: src.sourceId, ok: src.ok, error: src.error };
  });

  // Signature hanya memuat kamera fisik yang menarik RTSP agar edit label/pos sharing tidak memutus rekaman!
  const sig = JSON.stringify({
    shouldRecord: recState.shouldRecord,
    recordRoot,
    segMin,
    cameras: validPhysical.map(c => ({ id: c.id, rtsp: c.rtsp }))
  });
  const sharedSig = JSON.stringify(sharedDetails);

  return {
    recordRoot,
    segSec: segMin * 60,
    allCameras,
    physicalCams,
    validPhysical,
    sharedDetails,
    recState,
    sig,
    sharedSig
  };
}

function logSharedInfo(cfg) {
  const missingRtsp = cfg.physicalCams.filter(c => !String(c.rtsp || '').trim());
  for (const m of missingRtsp) {
    console.warn(`[Recorder ${APP_VERSION}] PERINGATAN: ${m.id} aktif tanpa record_from tetapi URL RTSP kosong!`);
  }
  if (cfg.sharedDetails.length > 0) {
    const okPairs = cfg.sharedDetails.filter(s => s.ok).map(s => `${s.id}->${s.record_from}`);
    if (okPairs.length) {
      console.log(`[Recorder ${APP_VERSION}] Pos berbagi rekaman (1x RTSP, hemat HDD): ${okPairs.join(', ')}`);
    }
    for (const s of cfg.sharedDetails.filter(x => !x.ok)) {
      console.warn(`[Recorder ${APP_VERSION}] PERINGATAN SHARING ${s.id}: ${s.error}`);
    }
  }
}

function stopProcessGracefully(proc) {
  if (!proc || proc.exitCode !== null) return;
  try {
    if (proc.stdin && !proc.stdin.destroyed) {
      proc.stdin.write('q\n');
      proc.stdin.end();
    }
  } catch {}
  setTimeout(() => {
    try {
      if (proc.exitCode === null) proc.kill('SIGKILL');
    } catch {}
  }, 1500);
}

function startCamera(cam, recordRoot, segSec, mySig) {
  if (shuttingDown || reloading || mySig !== activeSig) return;
  const camDir = path.join(recordRoot, cam.id);
  try {
    fs.mkdirSync(camDir, { recursive: true });
  } catch (err) {
    console.error(`[${cam.id}] Gagal buat folder ${camDir}:`, err.message);
    setTimeout(() => startCamera(cam, recordRoot, segSec, mySig), 15000);
    return;
  }

  const pattern = path.join(camDir, `${cam.id}_%Y-%m-%d_%H-%M-%S.mkv`).replace(/\\/g, '/');
  const args = [
    '-hide_banner',
    '-loglevel', 'info',
    '-fflags', '+genpts',
    '-rtsp_transport', 'tcp',
    '-rw_timeout', '10000000',
    '-i', cam.rtsp,
    '-map', '0:v',
    '-map', '0:a?',
    '-c', 'copy',
    '-flush_packets', '1',
    '-f', 'segment',
    '-segment_time', String(segSec),
    '-reset_timestamps', '1',
    '-strftime', '1',
    pattern
  ];

  const startedAt = Date.now();
  console.log(`[${new Date().toISOString()}] Start ${cam.id} (${cam.meja}) | RTSP: ${maskRtsp(cam.rtsp)} -> ${pattern}`);
  const proc = spawn('ffmpeg', args, {
    stdio: ['pipe', 'ignore', 'pipe'],
    windowsHide: true
  });
  children.set(cam.id, proc);

  let stderrBuf = '';
  proc.stderr.on('data', data => {
    stderrBuf += data.toString();
    const lines = stderrBuf.split(/\r\n|\r|\n/);
    stderrBuf = lines.pop() || '';
    if (stderrBuf.length > 4096) stderrBuf = stderrBuf.slice(-1024);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      if (/^frame=|^size=/i.test(line)) continue;
      if (/Opening '|error|fail|invalid|refused|timed out|401|404|warning/i.test(line)) {
        console.log(`[${cam.id}] ${line}`);
      }
    }
  });

  proc.on('close', code => {
    if (children.get(cam.id) === proc) children.delete(cam.id);
    if (shuttingDown || reloading || mySig !== activeSig) return;

    const ranMs = Date.now() - startedAt;
    const prevFails = ranMs > 30000 ? 0 : (failCounts.get(cam.id) || 0) + 1;
    failCounts.set(cam.id, prevFails);
    const delayMs = prevFails <= 1 ? 5000 : prevFails === 2 ? 15000 : 30000;

    console.warn(`[${cam.id}] Terputus (code=${code}). Reconnect dalam ${delayMs / 1000} detik...`);
    setTimeout(() => startCamera(cam, recordRoot, segSec, mySig), delayMs);
  });

  proc.on('error', err => {
    console.error(`[${cam.id}] Gagal jalankan FFmpeg:`, err.message);
  });
}

function stopAllChildren() {
  for (const [, proc] of children) {
    stopProcessGracefully(proc);
  }
  children.clear();
}

function startAllFromDisk() {
  failCounts.clear();
  const cfg = loadConfigState();
  activeSig = cfg.sig;
  lastSharedSig = cfg.sharedSig;

  if (!cfg.recState.shouldRecord) {
    lastStandbyReason = cfg.recState.reason;
    console.log(`[Recorder ${APP_VERSION}] Rekaman STANDBY/STOP: ${cfg.recState.reason}`);
    return;
  }

  lastStandbyReason = '';
  if (cfg.validPhysical.length === 0) {
    console.warn(`[Recorder ${APP_VERSION}] Belum ada kamera fisik aktif dengan URL RTSP di config/cameras.json. Menunggu perubahan config...`);
    logSharedInfo(cfg);
    return;
  }
  console.log(`[Recorder ${APP_VERSION}] Memulai ${cfg.validPhysical.length} kamera fisik (${cfg.recState.reason}) -> ${cfg.recordRoot} (.mkv / ${cfg.segSec}s)`);
  logSharedInfo(cfg);
  cfg.validPhysical.forEach(c => startCamera(c, cfg.recordRoot, cfg.segSec, cfg.sig));
}

function checkConfigReload() {
  if (shuttingDown || reloading) return;
  const cfg = loadConfigState();
  if (cfg.sig !== activeSig) {
    console.log(`[Recorder ${APP_VERSION}] Perubahan jadwal/kontrol/kamera fisik terdeteksi (${cfg.recState.reason}). Reloading...`);
    reloading = true;
    activeSig = cfg.sig;
    lastSharedSig = cfg.sharedSig;
    stopAllChildren();
    setTimeout(() => {
      reloading = false;
      startAllFromDisk();
    }, 2200);
  } else {
    if (cfg.sharedSig !== lastSharedSig) {
      lastSharedSig = cfg.sharedSig;
      logSharedInfo(cfg);
    }
    if (!cfg.recState.shouldRecord && cfg.recState.reason !== lastStandbyReason) {
      lastStandbyReason = cfg.recState.reason;
      console.log(`[Recorder ${APP_VERSION}] Status standby diperbarui: ${cfg.recState.reason}`);
    }
  }
}

function shutdown() {
  shuttingDown = true;
  console.log(`[Recorder ${APP_VERSION}] Menghentikan semua proses FFmpeg dengan aman...`);
  stopAllChildren();
  setTimeout(() => process.exit(0), 2500);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

console.log(`[Recorder ${APP_VERSION}] PackTrack Recorder dimulai.`);
startAllFromDisk();
setInterval(checkConfigReload, 5000);
