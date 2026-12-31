const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

/**
 * Menulis file secara atomik (tulis ke file sementara lalu rename)
 * untuk mencegah file korup/kosong jika mati listrik atau write paralel.
 */
function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function parseTimeMin(str, fallbackMin) {
  const m = String(str || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallbackMin;
  const h = Number(m[1]), mi = Number(m[2]);
  if (h < 0 || h > 23 || mi < 0 || mi > 59) return fallbackMin;
  return h * 60 + mi;
}

function normalizeTimeStr(str, fallback) {
  const m = String(str || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallback;
  const h = Number(m[1]), mi = Number(m[2]);
  if (h < 0 || h > 23 || mi < 0 || mi > 59) return fallback;
  return String(h).padStart(2, '0') + ':' + String(mi).padStart(2, '0');
}

function normalizeDays(arr) {
  if (!Array.isArray(arr)) return [1, 2, 3, 4, 5, 6];
  return [...new Set(arr.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n <= 6))];
}

function evaluateRecordingState(st, nowDate = new Date()) {
  const mode = ['auto', 'on', 'off'].includes(st.recording_mode) ? st.recording_mode : 'auto';
  const schedEnabled = Boolean(st.schedule_enabled);
  const startStr = normalizeTimeStr(st.schedule_start, '08:00');
  const endStr = normalizeTimeStr(st.schedule_end, '17:30');
  const days = normalizeDays(st.schedule_days);

  let shouldRecord = true;
  let state = 'ALWAYS_ON';
  let reason = 'Rekam 24 Jam (Jadwal nonaktif)';

  if (mode === 'off') {
    shouldRecord = false;
    state = 'PAUSED';
    reason = 'Dihentikan manual (Stop)';
  } else if (mode === 'on') {
    shouldRecord = true;
    state = 'FORCED_ON';
    reason = 'Dipaksa rekam manual (Override Jadwal)';
  } else if (schedEnabled) {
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
      shouldRecord = true;
      state = 'SCHEDULE_ACTIVE';
      reason = `Aktif sesuai jadwal (${startStr}-${endStr})`;
    } else {
      shouldRecord = false;
      state = 'SCHEDULE_STANDBY';
      reason = `Standby di luar jadwal (${startStr}-${endStr})`;
    }
  }

  return {
    shouldRecord,
    state,
    reason,
    mode,
    schedule_enabled: schedEnabled,
    schedule_start: startStr,
    schedule_end: endStr,
    schedule_days: days
  };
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
          ? `Kamera induk ${curId} nonaktif`
          : (!String(cur.rtsp || '').trim() ? `Kamera ${curId} belum punya RTSP` : '')
      };
    }
    if (visited.has(curId) || ref === curId) {
      return { sourceId: ref, sourceCam: null, isShared: true, ok: false, error: `Loop record_from pada ${curId}` };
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

function maskRtspUrl(textOrUrl) {
  const s = String(textOrUrl || '').trim();
  if (!s) return '';
  return s.replace(/(rtsp:\/\/[^:/?#\s]+:)([^@/?#\s]+)(@)/gi, '$1********$3');
}

function unmaskRtspUrl(newUrl, oldUrl) {
  const s = String(newUrl || '').trim();
  if (!s || !s.includes(':********@')) return s;
  const m = String(oldUrl || '').match(/^rtsp:\/\/[^:/?#]+:([^@/?#]+)@/i);
  if (!m) return s;
  return s.replace(':********@', ':' + m[1] + '@');
}

function formatDateFolder(ms = Date.now()) {
  const d = new Date(ms);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function normalizeMac(mac) {
  const hex = String(mac || '').replace(/[^a-fA-F0-9]/g, '').toUpperCase();
  if (hex.length !== 12) return '';
  return hex.match(/.{2}/g).join(':');
}

function extractIpFromRtsp(rtspUrl) {
  const m = String(rtspUrl || '').match(/^rtsp:\/\/(?:[^@/?#]+@)?(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?/i);
  return m ? m[1] : '';
}

function getArpTableSync() {
  const byIp = new Map();
  const byMac = new Map();
  try {
    const out = execFileSync('arp', ['-a'], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true
    });
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/(\d{1,3}(?:\.\d{1,3}){3})\s+([0-9a-fA-F]{2}(?:[:-][0-9a-fA-F]{2}){5})/);
      if (!m) continue;
      const ip = m[1];
      const mac = normalizeMac(m[2]);
      if (!mac || mac === 'FF:FF:FF:FF:FF:FF' || mac.startsWith('01:00:5E')) continue;
      if (ip.startsWith('224.') || ip.startsWith('239.') || ip.endsWith('.255')) continue;
      byIp.set(ip, mac);
      if (!byMac.has(mac)) byMac.set(mac, ip);
    }
  } catch { }
  return { byIp, byMac };
}

module.exports = {
  writeFileAtomic,
  parseTimeMin,
  normalizeTimeStr,
  normalizeDays,
  evaluateRecordingState,
  resolveRecordSource,
  maskRtspUrl,
  unmaskRtspUrl,
  formatDateFolder,
  normalizeMac,
  extractIpFromRtsp,
  getArpTableSync
};
