const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const { APP_VERSION } = require('./version');
const { evaluateRecordingState, resolveRecordSource, maskRtspUrl, normalizeMac, extractIpFromRtsp, getArpTableSync } = require('./shared-logic');
const { logWorkerEvent } = require('./logger');
const { getLicenseStatus } = require('./license');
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

function getFreeSpaceMb(dirPath) {
  try {
    const target = fs.existsSync(dirPath) ? dirPath : path.parse(dirPath).root;
    const st = fs.statfsSync(target);
    return (st.bavail * st.bsize) / (1024 * 1024);
  } catch {
    return null;
  }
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

  const lic = getLicenseStatus();
  // Signature hanya memuat kamera fisik yang menarik RTSP agar edit label/pos sharing tidak memutus rekaman!
  const sig = JSON.stringify({
    shouldRecord: recState.shouldRecord,
    recordRoot,
    segMin,
    licSig: `${lic.enforced}:${lic.valid}:${lic.status}:${lic.maxCams}`,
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
  const freeMb = getFreeSpaceMb(recordRoot);
  if (freeMb !== null && freeMb < 200) {
    console.warn(`[${cam.id}] PERINGATAN: Ruang disk tersisa ${freeMb.toFixed(0)} MB (< 200 MB). Menunda rekaman 30 detik menunggu cleanup...`);
    logWorkerEvent({
      level: 'CRITICAL',
      source: 'recorder',
      event_code: 'RECORDER_DISK_LOW',
      message: `Ruang disk tersisa ${freeMb.toFixed(0)} MB (< 200 MB) pada ${cam.id}, rekaman ditunda.`,
      context: { camId: cam.id, freeMb: Math.round(freeMb) }
    });
    setTimeout(() => startCamera(cam, recordRoot, segSec, mySig), 30000);
    return;
  }
  const camDir = path.join(recordRoot, cam.id);
  try {
    fs.mkdirSync(camDir, { recursive: true });
  } catch (err) {
    console.error(`[${cam.id}] Gagal buat folder ${camDir}:`, err.message);
    logWorkerEvent({
      level: 'ERROR',
      source: 'recorder',
      event_code: 'RECORDER_MKDIR_FAIL',
      message: `Gagal buat folder rekaman ${cam.id}: ${err.message}`,
      context: { camId: cam.id, camDir },
      stack: err.stack || ''
    });
    setTimeout(() => startCamera(cam, recordRoot, segSec, mySig), 15000);
    return;
  }

  const pattern = path.join(camDir, `${cam.id}_%Y-%m-%d_%H-%M-%S.mkv`).replace(/\\/g, '/');
  const args = [
    '-hide_banner',
    '-loglevel', 'info',
    '-fflags', '+genpts',
    '-rtsp_transport', 'tcp',
    '-timeout', '10000000',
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
  const expectedMac = normalizeMac(cam.mac || '');
  const camIp = String(cam.ip || '').trim() || extractIpFromRtsp(cam.rtsp);
  if (expectedMac && camIp) {
    const arpMac = getArpTableSync().byIp.get(camIp);
    if (arpMac && arpMac !== expectedMac) {
      const msg = `[${cam.id}] PERINGATAN KRITIS: IP ${camIp} merespons MAC ${arpMac} (seharusnya ${expectedMac})! Kemungkinan IP kamera tertukar/bentrok.`;
      console.error(msg);
      logWorkerEvent({
        level: 'CRITICAL',
        source: 'recorder',
        event_code: 'CAMERA_MAC_MISMATCH',
        message: msg,
        context: { camId: cam.id, ip: camIp, expectedMac, observedMac: arpMac }
      });
    }
  }
  console.log(`[${new Date().toISOString()}] Start ${cam.id} (${cam.meja}) | RTSP: ${maskRtspUrl(cam.rtsp)} -> ${pattern}`);
  const proc = spawn('ffmpeg', args, {
    stdio: ['pipe', 'ignore', 'pipe'],
    windowsHide: true
  });
  children.set(cam.id, proc);

  let stderrBuf = '';
  let authFailed = false;
  proc.stderr.on('data', data => {
    stderrBuf += data.toString();
    const lines = stderrBuf.split(/\r\n|\r|\n/);
    stderrBuf = lines.pop() || '';
    if (stderrBuf.length > 4096) stderrBuf = stderrBuf.slice(-1024);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      if (/^frame=|^size=/i.test(line)) continue;
      if (/401\s*\(?Unauthorized\)?|authorization failed/i.test(line)) {
        authFailed = true;
      }
      if (/Opening '|error|fail|invalid|refused|timed out|401|404|warning/i.test(line)) {
        console.log(`[${cam.id}] ${maskRtspUrl(line)}`);
      }
    }
  });

  proc.on('close', code => {
    if (children.get(cam.id) === proc) children.delete(cam.id);
    if (shuttingDown || reloading || mySig !== activeSig) return;

    if (authFailed) {
      console.error(`[${cam.id}] DIHENTIKAN: Autentikasi RTSP ditolak (401 Unauthorized). Tidak akan reconnect otomatis agar kamera tidak ter-lock! Perbaiki user/password RTSP di Admin -> Pengaturan Kamera.`);
      logWorkerEvent({
        level: 'CRITICAL',
        source: 'recorder',
        event_code: 'RTSP_AUTH_401',
        message: `Kamera ${cam.id} dihentikan: autentikasi RTSP ditolak (401 Unauthorized).`,
        context: { camId: cam.id, meja: cam.meja }
      });
      return;
    }

    const ranMs = Date.now() - startedAt;
    const prevFails = ranMs > 30000 ? 0 : (failCounts.get(cam.id) || 0) + 1;
    failCounts.set(cam.id, prevFails);
    const delayMs = prevFails <= 1 ? 5000 : prevFails === 2 ? 15000 : 30000;

    console.warn(`[${cam.id}] Terputus (code=${code}). Reconnect dalam ${delayMs / 1000} detik...`);
    if (prevFails === 1 || prevFails % 5 === 0) {
      logWorkerEvent({
        level: prevFails >= 5 ? 'ERROR' : 'WARN',
        source: 'recorder',
        event_code: 'RTSP_DISCONNECT',
        message: `Rekaman ${cam.id} terputus (code=${code}, gagal beruntun=${prevFails}x).`,
        context: { camId: cam.id, code, failCount: prevFails, ranSec: Math.round(ranMs / 1000) }
      });
    }
    setTimeout(() => startCamera(cam, recordRoot, segSec, mySig), delayMs);
  });

  proc.on('error', err => {
    console.error(`[${cam.id}] Gagal jalankan FFmpeg:`, err.message);
    logWorkerEvent({
      level: 'ERROR',
      source: 'recorder',
      event_code: 'RECORDER_SPAWN_FAIL',
      message: `Gagal jalankan FFmpeg untuk ${cam.id}: ${err.message}`,
      context: { camId: cam.id },
      stack: err.stack || ''
    });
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
  const lic = getLicenseStatus();
  const cfg = loadConfigState();
  activeSig = cfg.sig;
  lastSharedSig = cfg.sharedSig;

  if (!cfg.recState.shouldRecord) {
    lastStandbyReason = cfg.recState.reason;
    console.log(`[Recorder ${APP_VERSION}] Rekaman STANDBY/STOP: ${cfg.recState.reason}`);
    return;
  }

  lastStandbyReason = '';
  let camsToStart = cfg.validPhysical;
  if (lic.demoMode) {
    if (camsToStart.length > 1) {
      console.warn(`[Recorder ${APP_VERSION}] MODE DEMO (${lic.status}): Hanya 1 kamera fisik pertama yang dijalankan (${camsToStart.length} terkonfigurasi). Machine ID: ${lic.machineId}`);
      camsToStart = camsToStart.slice(0, 1);
    } else {
      console.warn(`[Recorder ${APP_VERSION}] MODE DEMO (${lic.status}): Maksimal 1 kamera fisik aktif. Machine ID: ${lic.machineId}`);
    }
  } else if (lic.enforced && lic.valid && lic.maxCams > 0 && camsToStart.length > lic.maxCams) {
    console.warn(`[Recorder ${APP_VERSION}] Lisensi membatasi maksimal ${lic.maxCams} kamera fisik (${camsToStart.length} terkonfigurasi). Hanya ${lic.maxCams} kamera pertama yang dijalankan.`);
    camsToStart = camsToStart.slice(0, lic.maxCams);
  }
  if (camsToStart.length === 0) {
    console.warn(`[Recorder ${APP_VERSION}] Belum ada kamera fisik aktif dengan URL RTSP di config/cameras.json. Menunggu perubahan config...`);
    logSharedInfo(cfg);
    return;
  }
  console.log(`[Recorder ${APP_VERSION}] Memulai ${camsToStart.length} kamera fisik (${cfg.recState.reason}) -> ${cfg.recordRoot} (.mkv / ${cfg.segSec}s)`);
  logSharedInfo(cfg);
  camsToStart.forEach(c => startCamera(c, cfg.recordRoot, cfg.segSec, cfg.sig));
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
