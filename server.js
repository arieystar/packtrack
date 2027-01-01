const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { getLocalSubnets, discoverCameras } = require('./camera-discovery');
const { getLicenseStatus, saveLicenseToken, clearLicenseToken } = require('./license');

const DEMO_DAILY_SCAN_LIMIT = 20;
const demoScanTracker = { dayKey: '', count: 0 };
function checkDemoScanQuota() {
  const lic = getLicenseStatus();
  if (!lic.demoMode) return { ok: true };
  const today = formatDateFolder();
  if (demoScanTracker.dayKey !== today) {
    demoScanTracker.dayKey = today;
    demoScanTracker.count = 0;
  }
  if (demoScanTracker.count >= DEMO_DAILY_SCAN_LIMIT) {
    return {
      ok: false,
      error: `Batas scan Mode Demo (${DEMO_DAILY_SCAN_LIMIT}/hari) tercapai. Aktivasi lisensi di Admin untuk scan tanpa batas.`
    };
  }
  return { ok: true, track: true };
}

const {
  LOGS_DIR,
  WORKER_LOG_PATH,
  CRITICAL_LOG_PATH,
  maskSensitiveData,
  buildLogEntry,
  rotateIfNeeded
} = require('./logger');
const { APP_VERSION, BASE_VERSION, BUILD_CODE } = require('./version');
const {
  writeFileAtomic,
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
} = require('./shared-logic');
const CONFIG_DIR = path.join(__dirname, 'config');
const CONFIG_PATH = path.join(CONFIG_DIR, 'cameras.json');
const SETTINGS_PATH = path.join(CONFIG_DIR, 'settings.json');
const DATA_DIR = path.join(__dirname, 'data');

const DEFAULT_SETTINGS = {
  port: 3000,
  record_root: "./records",
  export_dir: "./exports",
  segment_minutes: 15,
  max_usage_pct: 85,
  target_usage_pct: 80,
  watermark_font: "./fonts/consola.ttf",
  recording_mode: "auto",
  schedule_enabled: false,
  schedule_start: "08:00",
  schedule_end: "17:30",
  schedule_days: [1, 2, 3, 4, 5, 6],
  duplicate_check: true,
  dup_debounce_sec: 5,
  min_resi_length: 5,
  max_resi_length: 35,
  reject_prefixes: "",
  repack_keyword: "REPACK",
  export_retention_days: 30,
  admin_pin: ""
};

fs.mkdirSync(CONFIG_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(SETTINGS_PATH)) {
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(DEFAULT_SETTINGS, null, 2), 'utf8');
}
if (!fs.existsSync(CONFIG_PATH)) {
  const defaultCameras = [
    {
      id: 'CAM-01',
      meja: 'Meja 1',
      zona: 'Zona A (Kiri)',
      osd: 'CAM-01 MEJA 1A',
      brand: 'hikvision',
      ip: '192.168.1.101',
      port_poe: 1,
      prefix: 'C01|',
      record_from: '',
      enabled: false,
      rtsp: 'rtsp://admin:PackTrack2026@192.168.1.101:554/Streaming/Channels/101',
      rtsp_sub: 'rtsp://admin:PackTrack2026@192.168.1.101:554/Streaming/Channels/102'
    }
  ];
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(defaultCameras, null, 2), 'utf8');
}

// ===== DATABASE LAYER: Native node:sqlite (Node 22.5+/24) + Auto JSON Fallback (Node 20) =====
function createStore(dataDir) {
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(dataDir, 'packtrack.db'));
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS scans (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        resi TEXT NOT NULL,
        cam_id TEXT NOT NULL,
        record_cam TEXT DEFAULT '',
        meja TEXT NOT NULL,
        zona TEXT DEFAULT '',
        scan_time_ms INTEGER NOT NULL,
        scan_mode TEXT DEFAULT 'start',
        status TEXT DEFAULT 'packed',
        note TEXT DEFAULT '',
        export_file TEXT DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_scans_resi ON scans(resi);
      CREATE INDEX IF NOT EXISTS idx_scans_time ON scans(scan_time_ms DESC);
      CREATE TABLE IF NOT EXISTS system_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp_ms INTEGER NOT NULL,
        level TEXT NOT NULL,
        source TEXT NOT NULL,
        event_code TEXT DEFAULT 'GENERAL',
        message TEXT NOT NULL,
        context TEXT DEFAULT '',
        stack_trace TEXT DEFAULT '',
        status TEXT DEFAULT 'open',
        resolution_note TEXT DEFAULT '',
        resolved_at_ms INTEGER DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_logs_time ON system_logs(timestamp_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_logs_level_status ON system_logs(level, status);
      CREATE INDEX IF NOT EXISTS idx_logs_source ON system_logs(source);
    `);
    try {
      const cols = db.prepare('PRAGMA table_info(scans)').all();
      if (!cols.some(c => c.name === 'record_cam')) {
        db.exec("ALTER TABLE scans ADD COLUMN record_cam TEXT DEFAULT ''");
        console.log('[DB v10] Migrasi otomatis: kolom record_cam ditambahkan ke tabel scans.');
      }
    } catch (mErr) {
      console.warn('[DB v10] Gagal cek/migrasi kolom record_cam:', mErr.message);
    }
    console.log('[DB v10] Menggunakan SQLite bawaan Node.js (node:sqlite -> data/packtrack.db)');
    return {
      engine: 'node:sqlite',
      countScans() {
        return Number(db.prepare('SELECT COUNT(*) AS c FROM scans').get().c);
      },
      insertScan({ resi, cam_id, record_cam, meja, zona, scan_time_ms, scan_mode }) {
        const recCam = String(record_cam || cam_id || '').trim();
        const info = db.prepare(
          'INSERT INTO scans (resi, cam_id, record_cam, meja, zona, scan_time_ms, scan_mode) VALUES (?, ?, ?, ?, ?, ?, ?)'
        ).run(resi, cam_id, recCam, meja, zona, scan_time_ms, scan_mode);
        return Number(info.lastInsertRowid);
      },
      searchScans(q, status, camId, fromMs, toMs) {
        const where = [];
        const params = [];
        if (q) { where.push('(resi LIKE ? OR note LIKE ?)'); params.push(`%${q}%`, `%${q}%`); }
        if (status) { where.push('status = ?'); params.push(status); }
        if (camId) { where.push('cam_id = ?'); params.push(camId); }
        if (Number.isFinite(fromMs)) { where.push('scan_time_ms >= ?'); params.push(fromMs); }
        if (Number.isFinite(toMs)) { where.push('scan_time_ms <= ?'); params.push(toMs); }
        const sql = `SELECT * FROM scans ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY scan_time_ms DESC LIMIT 200`;
        return db.prepare(sql).all(...params);
      },
      getScanById(id) {
        return db.prepare('SELECT * FROM scans WHERE id = ?').get(Number(id)) || null;
      },
      updateScan(id, status, note) {
        db.prepare('UPDATE scans SET status = ?, note = ? WHERE id = ?').run(status, note, Number(id));
      },
      setExportFile(id, filename) {
        db.prepare('UPDATE scans SET export_file = ? WHERE id = ?').run(filename, Number(id));
      },
      deleteScan(id) {
        db.prepare('DELETE FROM scans WHERE id = ?').run(Number(id));
      },
      findLatestByResi(resi) {
        return db.prepare('SELECT * FROM scans WHERE UPPER(resi) = UPPER(?) ORDER BY scan_time_ms DESC LIMIT 1').get(resi) || null;
      },
      repackUpdateScan(id, { cam_id, record_cam, meja, zona, scan_time_ms, scan_mode, note }) {
        const recCam = String(record_cam || cam_id || '').trim();
        db.prepare(
          'UPDATE scans SET cam_id = ?, record_cam = ?, meja = ?, zona = ?, scan_time_ms = ?, scan_mode = ?, note = ?, export_file = ? WHERE id = ?'
        ).run(cam_id, recCam, meja, zona, scan_time_ms, scan_mode, note, '', Number(id));
      },
      getTodaySummary(startOfDayMs) {
        const rows = db.prepare('SELECT id, resi, cam_id, record_cam, meja, zona, scan_time_ms, note FROM scans WHERE scan_time_ms >= ? ORDER BY scan_time_ms DESC').all(Number(startOfDayMs));
        const byCam = {};
        for (const r of rows) {
          if (!byCam[r.cam_id]) {
            byCam[r.cam_id] = { count: 0, lastScan: r };
          }
          byCam[r.cam_id].count++;
        }
        return { totalToday: rows.length, byCam };
      },
      allScansForCsv() {
        return db.prepare('SELECT * FROM scans ORDER BY scan_time_ms DESC LIMIT 5000').all();
      },
      backupTo(destFile) {
        const safeDest = String(destFile).replace(/'/g, "''");
        db.exec(`VACUUM INTO '${safeDest}'`);
      },
      insertLog(entry) {
        const info = db.prepare(
          'INSERT INTO system_logs (timestamp_ms, level, source, event_code, message, context, stack_trace, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        ).run(
          Number(entry.timestamp_ms || Date.now()),
          String(entry.level || 'INFO'),
          String(entry.source || 'system'),
          String(entry.event_code || 'GENERAL'),
          String(entry.message || ''),
          String(entry.context || ''),
          String(entry.stack_trace || ''),
          'open'
        );
        return Number(info.lastInsertRowid);
      },
      queryLogs({ q, level, source, status, fromMs, toMs, limit = 150, offset = 0 }) {
        const where = [];
        const params = [];
        if (q) {
          where.push('(message LIKE ? OR event_code LIKE ? OR source LIKE ? OR context LIKE ? OR resolution_note LIKE ?)');
          const pat = `%${q}%`;
          params.push(pat, pat, pat, pat, pat);
        }
        if (level && level !== 'ALL') { where.push('level = ?'); params.push(level); }
        if (source && source !== 'ALL') { where.push('source = ?'); params.push(source); }
        if (status && status !== 'ALL') { where.push('status = ?'); params.push(status); }
        if (Number.isFinite(fromMs)) { where.push('timestamp_ms >= ?'); params.push(fromMs); }
        if (Number.isFinite(toMs)) { where.push('timestamp_ms <= ?'); params.push(toMs); }
        const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
        const total = Number(db.prepare(`SELECT COUNT(*) AS c FROM system_logs ${whereSql}`).get(...params).c);
        const safeLimit = Math.max(1, Math.min(500, Number(limit) || 150));
        const safeOffset = Math.max(0, Number(offset) || 0);
        const items = db.prepare(`SELECT * FROM system_logs ${whereSql} ORDER BY timestamp_ms DESC, id DESC LIMIT ? OFFSET ?`).all(...params, safeLimit, safeOffset);
        return { items, total };
      },
      getLogSummary(nowMs = Date.now()) {
        const since24h = nowMs - 24 * 60 * 60 * 1000;
        const rows24 = db.prepare('SELECT level, COUNT(*) AS c FROM system_logs WHERE timestamp_ms >= ? GROUP BY level').all(since24h);
        const counts = { CRITICAL: 0, ERROR: 0, WARN: 0, INFO: 0 };
        for (const r of rows24) counts[r.level] = Number(r.c);
        const openRow = db.prepare("SELECT COUNT(*) AS c FROM system_logs WHERE status = 'open' AND level IN ('CRITICAL', 'ERROR', 'WARN')").get();
        const totalRow = db.prepare('SELECT COUNT(*) AS c FROM system_logs').get();
        const latestPerSource = db.prepare('SELECT source, MAX(timestamp_ms) AS last_ms FROM system_logs GROUP BY source').all();
        return {
          critical24h: counts.CRITICAL,
          error24h: counts.ERROR,
          warn24h: counts.WARN,
          info24h: counts.INFO,
          openIssues: Number(openRow ? openRow.c : 0),
          totalLogs: Number(totalRow ? totalRow.c : 0),
          latestPerSource
        };
      },
      updateLogStatus(id, status, resolutionNote) {
        const st = ['open', 'resolved', 'ignored'].includes(status) ? status : 'resolved';
        const resolvedAt = st === 'open' ? 0 : Date.now();
        const info = db.prepare('UPDATE system_logs SET status = ?, resolution_note = ?, resolved_at_ms = ? WHERE id = ?')
          .run(st, String(resolutionNote || '').slice(0, 500), resolvedAt, Number(id));
        return info.changes > 0;
      },
      resolveAllOpenLogs(resolutionNote) {
        const resolvedAt = Date.now();
        const info = db.prepare("UPDATE system_logs SET status = 'resolved', resolution_note = ?, resolved_at_ms = ? WHERE status = 'open'")
          .run(String(resolutionNote || 'Ditandai selesai massal').slice(0, 500), resolvedAt);
        return info.changes;
      },
      pruneOldLogs(maxRows = 10000, maxAgeDays = 30) {
        const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
        db.prepare("DELETE FROM system_logs WHERE timestamp_ms < ? AND status != 'open'").run(cutoff);
        const total = Number(db.prepare('SELECT COUNT(*) AS c FROM system_logs').get().c);
        if (total > maxRows) {
          const excess = total - maxRows;
          db.prepare('DELETE FROM system_logs WHERE id IN (SELECT id FROM system_logs ORDER BY timestamp_ms ASC, id ASC LIMIT ?)').run(excess);
        }
      },
      clearLogs({ onlyResolved = true, olderThanDays = 0 }) {
        const where = [];
        const params = [];
        if (onlyResolved) where.push("status != 'open'");
        if (olderThanDays > 0) {
          where.push('timestamp_ms < ?');
          params.push(Date.now() - olderThanDays * 24 * 60 * 60 * 1000);
        }
        const sql = where.length ? `DELETE FROM system_logs WHERE ${where.join(' AND ')}` : 'DELETE FROM system_logs';
        const info = db.prepare(sql).run(...params);
        return info.changes;
      }
    };
  } catch (err) {
    console.log('[DB v10] node:sqlite tidak tersedia (' + err.message + '), memakai penyimpanan JSON lokal (data/packtrack_scans.json)');
    const jsonPath = path.join(dataDir, 'packtrack_scans.json');
    let state = { nextId: 1, rows: [] };
    try {
      if (fs.existsSync(jsonPath)) state = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    } catch { }
    const save = () => writeFileAtomic(jsonPath, JSON.stringify(state, null, 2));
    const logPath = path.join(dataDir, 'packtrack_logs.json');
    let logState = { nextId: 1, rows: [] };
    try {
      if (fs.existsSync(logPath)) logState = JSON.parse(fs.readFileSync(logPath, 'utf8'));
    } catch { }
    const saveLogs = () => writeFileAtomic(logPath, JSON.stringify(logState, null, 2));
    return {
      engine: 'json-local',
      countScans() { return state.rows.length; },
      insertScan({ resi, cam_id, record_cam, meja, zona, scan_time_ms, scan_mode }) {
        const id = state.nextId++;
        const recCam = String(record_cam || cam_id || '').trim();
        state.rows.push({ id, resi, cam_id, record_cam: recCam, meja, zona, scan_time_ms, scan_mode, status: 'packed', note: '', export_file: '' });
        save();
        return id;
      },
      searchScans(q, status, camId, fromMs, toMs) {
        const ql = String(q || '').toLowerCase();
        return state.rows
          .filter(r =>
            (!ql || r.resi.toLowerCase().includes(ql) || (r.note || '').toLowerCase().includes(ql)) &&
            (!status || r.status === status) &&
            (!camId || r.cam_id === camId) &&
            (!Number.isFinite(fromMs) || r.scan_time_ms >= fromMs) &&
            (!Number.isFinite(toMs) || r.scan_time_ms <= toMs)
          )
          .sort((a, b) => b.scan_time_ms - a.scan_time_ms)
          .slice(0, 200);
      },
      getScanById(id) { return state.rows.find(r => r.id === Number(id)) || null; },
      updateScan(id, status, note) {
        const r = state.rows.find(x => x.id === Number(id));
        if (r) { r.status = status; r.note = note; save(); }
      },
      setExportFile(id, filename) {
        const r = state.rows.find(x => x.id === Number(id));
        if (r) { r.export_file = filename; save(); }
      },
      deleteScan(id) {
        state.rows = state.rows.filter(x => x.id !== Number(id));
        save();
      },
      findLatestByResi(resi) {
        const up = String(resi || '').toUpperCase();
        const matches = state.rows.filter(r => String(r.resi || '').toUpperCase() === up).sort((a, b) => b.scan_time_ms - a.scan_time_ms);
        return matches[0] || null;
      },
      repackUpdateScan(id, { cam_id, record_cam, meja, zona, scan_time_ms, scan_mode, note }) {
        const r = state.rows.find(x => x.id === Number(id));
        if (r) {
          r.cam_id = cam_id; r.record_cam = String(record_cam || cam_id || '').trim();
          r.meja = meja; r.zona = zona;
          r.scan_time_ms = scan_time_ms; r.scan_mode = scan_mode;
          r.note = note; r.export_file = '';
          save();
        }
      },
      getTodaySummary(startOfDayMs) {
        const rows = state.rows.filter(r => r.scan_time_ms >= Number(startOfDayMs)).sort((a, b) => b.scan_time_ms - a.scan_time_ms);
        const byCam = {};
        for (const r of rows) {
          if (!byCam[r.cam_id]) {
            byCam[r.cam_id] = { count: 0, lastScan: r };
          }
          byCam[r.cam_id].count++;
        }
        return { totalToday: rows.length, byCam };
      },
      allScansForCsv() {
        return [...state.rows].sort((a, b) => b.scan_time_ms - a.scan_time_ms).slice(0, 5000);
      },
      insertLog(entry) {
        const id = logState.nextId++;
        logState.rows.push({
          id,
          timestamp_ms: Number(entry.timestamp_ms || Date.now()),
          level: String(entry.level || 'INFO'),
          source: String(entry.source || 'system'),
          event_code: String(entry.event_code || 'GENERAL'),
          message: String(entry.message || ''),
          context: String(entry.context || ''),
          stack_trace: String(entry.stack_trace || ''),
          status: 'open',
          resolution_note: '',
          resolved_at_ms: 0
        });
        if (logState.rows.length > 5000) logState.rows = logState.rows.slice(-5000);
        saveLogs();
        return id;
      },
      queryLogs({ q, level, source, status, fromMs, toMs, limit = 150, offset = 0 }) {
        const ql = String(q || '').toLowerCase();
        const filtered = logState.rows.filter(r =>
          (!ql || (r.message || '').toLowerCase().includes(ql) || (r.event_code || '').toLowerCase().includes(ql) || (r.source || '').toLowerCase().includes(ql) || (r.context || '').toLowerCase().includes(ql)) &&
          (!level || level === 'ALL' || r.level === level) &&
          (!source || source === 'ALL' || r.source === source) &&
          (!status || status === 'ALL' || r.status === status) &&
          (!Number.isFinite(fromMs) || r.timestamp_ms >= fromMs) &&
          (!Number.isFinite(toMs) || r.timestamp_ms <= toMs)
        ).sort((a, b) => b.timestamp_ms - a.timestamp_ms || b.id - a.id);
        const safeLimit = Math.max(1, Math.min(500, Number(limit) || 150));
        const safeOffset = Math.max(0, Number(offset) || 0);
        return { items: filtered.slice(safeOffset, safeOffset + safeLimit), total: filtered.length };
      },
      getLogSummary(nowMs = Date.now()) {
        const since24h = nowMs - 24 * 60 * 60 * 1000;
        const counts = { CRITICAL: 0, ERROR: 0, WARN: 0, INFO: 0 };
        let openIssues = 0;
        const srcMap = {};
        for (const r of logState.rows) {
          if (r.timestamp_ms >= since24h && counts[r.level] !== undefined) counts[r.level]++;
          if (r.status === 'open' && ['CRITICAL', 'ERROR', 'WARN'].includes(r.level)) openIssues++;
          if (!srcMap[r.source] || r.timestamp_ms > srcMap[r.source]) srcMap[r.source] = r.timestamp_ms;
        }
        return {
          critical24h: counts.CRITICAL,
          error24h: counts.ERROR,
          warn24h: counts.WARN,
          info24h: counts.INFO,
          openIssues,
          totalLogs: logState.rows.length,
          latestPerSource: Object.entries(srcMap).map(([source, last_ms]) => ({ source, last_ms }))
        };
      },
      updateLogStatus(id, status, resolutionNote) {
        const item = logState.rows.find(r => r.id === Number(id));
        if (!item) return false;
        item.status = ['open', 'resolved', 'ignored'].includes(status) ? status : 'resolved';
        item.resolution_note = String(resolutionNote || '').slice(0, 500);
        item.resolved_at_ms = item.status === 'open' ? 0 : Date.now();
        saveLogs();
        return true;
      },
      resolveAllOpenLogs(resolutionNote) {
        let count = 0;
        const now = Date.now();
        for (const item of logState.rows) {
          if (item.status === 'open') {
            item.status = 'resolved';
            item.resolution_note = String(resolutionNote || 'Ditandai selesai massal').slice(0, 500);
            item.resolved_at_ms = now;
            count++;
          }
        }
        saveLogs();
        return count;
      },
      pruneOldLogs() { },
      clearLogs({ onlyResolved = true, olderThanDays = 0 }) {
        const before = logState.rows.length;
        const cutoff = olderThanDays > 0 ? Date.now() - olderThanDays * 24 * 60 * 60 * 1000 : 0;
        logState.rows = logState.rows.filter(r => {
          if (onlyResolved && r.status === 'open') return true;
          if (cutoff > 0 && r.timestamp_ms >= cutoff) return true;
          return false;
        });
        saveLogs();
        return before - logState.rows.length;
      }
    };
  }
}

const store = createStore(DATA_DIR);

function loadSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
    const merged = { ...DEFAULT_SETTINGS, ...raw };
    if (/^c:[\\/]windows[\\/]fonts[\\/]arial\.ttf$/i.test(String(merged.watermark_font || '').trim()) &&
      fs.existsSync(path.join(__dirname, 'fonts', 'consola.ttf'))) {
      merged.watermark_font = './fonts/consola.ttf';
    }
    return merged;
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function resolveDir(p, fallback) {
  const raw = String(p || fallback || '').trim();
  if (!raw) return path.resolve(__dirname, fallback);
  return path.isAbsolute(raw) ? raw : path.resolve(__dirname, raw);
}

const FONTS_DIR = path.join(__dirname, 'fonts');

function resolveWatermarkFont(configuredFont) {
  const envFont = String(process.env.WATERMARK_FONT || '').trim();
  if (envFont) {
    const absEnv = resolveDir(envFont, '');
    if (fs.existsSync(absEnv)) return absEnv;
  }

  let bundledFont = '';
  try {
    if (fs.existsSync(FONTS_DIR)) {
      const files = fs.readdirSync(FONTS_DIR).filter(f => /\.(ttf|otf)$/i.test(f)).sort();
      const preferred = files.find(f => /^consola/i.test(f)) || files[0];
      if (preferred) bundledFont = path.join(FONTS_DIR, preferred);
    }
  } catch { }

  const cfgFont = String(configuredFont || '').trim();
  const isLegacyDefault = /^c:[\\/]windows[\\/]fonts[\\/]arial\.ttf$/i.test(cfgFont);
  if (cfgFont && !isLegacyDefault) {
    const absCfg = resolveDir(cfgFont, '');
    if (fs.existsSync(absCfg)) return absCfg;
  }

  if (bundledFont && fs.existsSync(bundledFont)) return bundledFont;

  const winFallbacks = [
    'C:/Windows/Fonts/consola.ttf',
    'C:/Windows/Fonts/arial.ttf'
  ];
  for (const fb of winFallbacks) {
    if (fs.existsSync(fb)) return fb;
  }
  return cfgFont || 'C:/Windows/Fonts/arial.ttf';
}

function getRuntimePaths() {
  const cfg = loadSettings();
  const recordRoot = resolveDir(process.env.RECORD_ROOT || cfg.record_root, DEFAULT_SETTINGS.record_root);
  const exportDir = resolveDir(cfg.export_dir, './exports');
  const segmentMs = Math.max(5, Number(cfg.segment_minutes) || 15) * 60 * 1000;
  const fontPath = resolveWatermarkFont(cfg.watermark_font);
  return { cfg, recordRoot, exportDir, segmentMs, fontPath };
}

function listAvailableDrives() {
  const drives = [];
  if (process.platform === 'win32') {
    for (let code = 67; code <= 90; code++) {
      const letter = String.fromCharCode(code);
      const root = letter + ':\\';
      try {
        if (!fs.existsSync(root)) continue;
        const st = fs.statfsSync(root);
        const totalGb = Number(((st.blocks * st.bsize) / 1024 / 1024 / 1024).toFixed(1));
        const freeGb = Number(((st.bavail * st.bsize) / 1024 / 1024 / 1024).toFixed(1));
        const usedPct = st.blocks ? Number(((1 - st.bavail / st.blocks) * 100).toFixed(1)) : 0;
        if (totalGb > 0) drives.push({ mount: letter + ':/', label: letter + ':\\', totalGb, freeGb, usedPct });
      } catch { }
    }
  } else {
    const candidates = ['/'];
    for (const base of ['/mnt', '/media']) {
      try {
        if (fs.existsSync(base)) {
          for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
            if (entry.isDirectory()) candidates.push(path.join(base, entry.name));
          }
        }
      } catch { }
    }
    for (const mp of candidates) {
      try {
        const st = fs.statfsSync(mp);
        const totalGb = Number(((st.blocks * st.bsize) / 1024 / 1024 / 1024).toFixed(1));
        const freeGb = Number(((st.bavail * st.bsize) / 1024 / 1024 / 1024).toFixed(1));
        const usedPct = st.blocks ? Number(((1 - st.bavail / st.blocks) * 100).toFixed(1)) : 0;
        if (totalGb > 0) drives.push({ mount: mp, label: mp, totalGb, freeGb, usedPct });
      } catch { }
    }
  }
  return drives;
}

const initPaths = getRuntimePaths();
const PORT = Number(process.env.PORT || initPaths.cfg.port || 3000);
try { fs.mkdirSync(initPaths.exportDir, { recursive: true }); } catch { }

function loadCameras() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (err) {
    console.error('Gagal membaca config/cameras.json:', err.message);
    return [];
  }
}

function parseFilenameTimeMs(filename) {
  const m = filename.match(/_(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})\.mkv$/);
  if (!m) return null;
  const [, y, mo, d, h, mi, sec] = m;
  return new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(sec)).getTime();
}

function fmtLocal(ms) {
  const d = new Date(ms);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function formatLokasi(meja, zona) {
  const m = String(meja || '').trim();
  const z = String(zona || '').trim();
  if (m && z) return `${m} · ${z}`;
  return m || z || '-';
}

function escapeDrawtext(str) {
  return String(str)
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/%/g, '\\%');
}

const healthCache = new Map();
const HEALTH_CACHE_TTL_MS = 5000;

function getCameraHealth(camId, recordRoot) {
  const now = Date.now();
  const key = `${recordRoot}|${camId}`;
  const cached = healthCache.get(key);
  if (cached && (now - cached.ts) < HEALTH_CACHE_TTL_MS) {
    if (cached.val.lastFileMs) {
      const ageSec = Math.round((now - cached.val.lastFileMs) / 1000);
      return { ...cached.val, status: ageSec < 90 ? 'RECORDING' : 'STALE', ageSec };
    }
    return cached.val;
  }

  const dir = path.join(recordRoot, camId);
  if (!fs.existsSync(dir)) {
    const val = { status: 'NO_DIR', lastFileMs: null };
    healthCache.set(key, { ts: now, val });
    return val;
  }
  let newest = 0;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.mkv')) continue;
    try {
      const m = fs.statSync(path.join(dir, f)).mtimeMs;
      if (m > newest) newest = m;
    } catch { }
  }
  if (!newest) {
    const val = { status: 'EMPTY', lastFileMs: null };
    healthCache.set(key, { ts: now, val });
    return val;
  }
  const ageSec = (now - newest) / 1000;
  const val = { status: ageSec < 90 ? 'RECORDING' : 'STALE', lastFileMs: newest, ageSec: Math.round(ageSec) };
  healthCache.set(key, { ts: now, val });
  return val;
}

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ===== REAL-TIME DISPLAY HUB (SSE) & RE-PACK ARMING =====
const sseClients = new Set();
const recentEvents = [];
const repackArmed = new Map(); // cam_id -> expiresAtMs
let eventSeq = 1;

function broadcastEvent(evt) {
  const now = Date.now();
  const payload = {
    seq: eventSeq++,
    ts: now,
    time: fmtLocal(now),
    ...evt
  };
  if (payload.type !== 'recording_change') {
    recentEvents.unshift(payload);
    if (recentEvents.length > 30) recentEvents.length = 30;
  }
  const msg = 'data: ' + JSON.stringify(payload) + '\n\n';
  for (const client of sseClients) {
    try { client.write(msg); } catch { sseClients.delete(client); }
  }
  return payload;
}

setInterval(() => {
  for (const client of sseClients) {
    try { client.write(': ping\n\n'); } catch { sseClients.delete(client); }
  }
}, 25000);

function getStartOfTodayMs() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

app.get('/', (req, res) => res.redirect('/admin.html'));

app.get('/api/version', (req, res) => {
  res.json({ ok: true, version: APP_VERSION, baseVersion: BASE_VERSION, build: BUILD_CODE, dbEngine: store.engine });
});

app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (res.flushHeaders) res.flushHeaders();
  res.write(': connected\n\n');
  sseClients.add(res);
  req.on('close', () => { sseClients.delete(res); });
});

app.get('/api/display-state', (req, res) => {
  const { cfg, recordRoot } = getRuntimePaths();
  const now = Date.now();
  const recState = evaluateRecordingState(cfg, new Date(now));
  const summary = store.getTodaySummary(getStartOfTodayMs());

  const allCams = loadCameras();
  const cams = allCams.filter(c => c.enabled !== false).map(c => {
    const recSrc = resolveRecordSource(c, allCams);
    const stat = summary.byCam[c.id] || { count: 0, lastScan: null };
    const armedUntil = repackArmed.get(c.id) || 0;
    if (armedUntil && armedUntil <= now) repackArmed.delete(c.id);
    const health = !recState.shouldRecord
      ? { status: recState.state === 'PAUSED' ? 'PAUSED' : 'STANDBY', lastFileMs: null }
      : !recSrc.ok
        ? { status: 'NO_PARENT', lastFileMs: null, sourceCam: recSrc.sourceId, error: recSrc.error }
        : getCameraHealth(recSrc.sourceId, recordRoot);
    return {
      id: c.id,
      meja: c.meja,
      zona: c.zona || '',
      prefix: c.prefix || '',
      record_from: recSrc.isShared ? recSrc.sourceId : '',
      is_shared: recSrc.isShared,
      record_source_ok: recSrc.ok,
      health,
      countToday: stat.count,
      lastScan: stat.lastScan ? {
        id: stat.lastScan.id,
        resi: stat.lastScan.resi,
        record_cam: stat.lastScan.record_cam || (recSrc.isShared ? recSrc.sourceId : c.id),
        time: fmtLocal(stat.lastScan.scan_time_ms),
        scan_time_ms: stat.lastScan.scan_time_ms,
        repacked: String(stat.lastScan.note || '').includes('[REPACK')
      } : null,
      repackArmedUntil: armedUntil > now ? armedUntil : 0
    };
  });

  res.json({
    ok: true,
    version: APP_VERSION,
    baseVersion: BASE_VERSION,
    build: BUILD_CODE,
    serverTime: fmtLocal(now),
    serverMs: now,
    recording: recState,
    demoMode: getLicenseStatus().demoMode,
    totalToday: summary.totalToday,
    cameras: cams,
    recentEvents: recentEvents.slice(0, 15),
    dupSettings: {
      duplicate_check: cfg.duplicate_check !== false,
      dup_debounce_sec: Number(cfg.dup_debounce_sec) || 5,
      min_resi_length: Number(cfg.min_resi_length) || 5,
      repack_keyword: String(cfg.repack_keyword || 'REPACK').trim().toUpperCase()
    }
  });
});

function resolveSafeExportPath(exportDir, relOrName) {
  const root = path.resolve(exportDir);
  const cleanRel = String(relOrName || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleanRel) return null;
  const full = path.resolve(root, cleanRel);
  if (full !== root && !full.startsWith(root + path.sep)) return null;
  return full;
}

app.get('/exports/*', requireAdmin, (req, res) => {
  const relPath = req.params[0] || '';
  const { exportDir } = getRuntimePaths();
  const fullPath = resolveSafeExportPath(exportDir, relPath);
  if (!fullPath || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    return res.status(404).send('File export tidak ditemukan');
  }
  res.sendFile(fullPath);
});

app.get('/api/status', (req, res) => {
  const { cfg, recordRoot, exportDir } = getRuntimePaths();
  let hdd = { usedPct: null, freeGb: null, totalGb: null, path: recordRoot };
  try {
    const statTarget = fs.existsSync(recordRoot) ? recordRoot : path.parse(recordRoot).root;
    const st = fs.statfsSync(statTarget);
    const total = st.blocks * st.bsize;
    const free = st.bavail * st.bsize;
    hdd = {
      path: recordRoot,
      usedPct: Number(((1 - st.bavail / st.blocks) * 100).toFixed(1)),
      freeGb: Number((free / 1024 / 1024 / 1024).toFixed(1)),
      totalGb: Number((total / 1024 / 1024 / 1024).toFixed(1))
    };
  } catch { }

  const recState = evaluateRecordingState(cfg, new Date());
  const allCams = loadCameras();
  const cams = allCams.map(c => {
    const recSrc = resolveRecordSource(c, allCams);
    const health = !c.enabled
      ? { status: 'DISABLED', lastFileMs: null }
      : !recState.shouldRecord
        ? { status: recState.state === 'PAUSED' ? 'PAUSED' : 'STANDBY', lastFileMs: null }
        : !recSrc.ok
          ? { status: 'NO_PARENT', lastFileMs: null, sourceCam: recSrc.sourceId, error: recSrc.error }
          : getCameraHealth(recSrc.sourceId, recordRoot);
    return {
      id: c.id, meja: c.meja, zona: c.zona, osd: c.osd || '', ip: c.ip || '', mac: c.mac || '',
      prefix: c.prefix, enabled: c.enabled !== false,
      record_from: recSrc.isShared ? recSrc.sourceId : '',
      is_shared: recSrc.isShared,
      record_source_ok: recSrc.ok,
      mac_warning: cameraMacAlerts.get(c.id) || '',
      health
    };
  });

  res.json({
    ok: true,
    version: APP_VERSION,
    baseVersion: BASE_VERSION,
    build: BUILD_CODE,
    dbEngine: store.engine,
    serverTime: fmtLocal(Date.now()),
    totalScans: store.countScans(),
    recording: recState,
    hdd,
    storage: { record_root: recordRoot, export_dir: exportDir, max_usage_pct: cfg.max_usage_pct },
    cameras: cams
  });
});

const ADMIN_SESSION_SECRET = crypto.randomBytes(32).toString('hex');
const loginAttempts = new Map(); // ip -> { count, resetAt }

function parseCookies(req) {
  const raw = String(req.headers.cookie || '');
  const out = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function makeSessionToken(expectedPin) {
  return crypto.createHmac('sha256', ADMIN_SESSION_SECRET).update(String(expectedPin || '')).digest('hex');
}

function hashAdminPin(pin) {
  const clean = String(pin || '').trim();
  if (!clean) return '';
  if (clean.startsWith('scrypt$')) return clean;
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(clean, salt, 32).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function setAdminSessionCookie(res, expectedPin) {
  const token = makeSessionToken(expectedPin);
  res.setHeader('Set-Cookie', `pt_admin_sess=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`);
}

function clearAdminSessionCookie(res) {
  res.setHeader('Set-Cookie', 'pt_admin_sess=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
}

function getActiveAdminPin() {
  const cfg = loadSettings();
  const raw = String(cfg.admin_pin || '').trim();
  if (raw && !raw.startsWith('scrypt$')) {
    const hashed = hashAdminPin(raw);
    try {
      writeFileAtomic(SETTINGS_PATH, JSON.stringify({ ...cfg, admin_pin: hashed }, null, 2));
      return hashed;
    } catch { }
  }
  return raw;
}

function pinMatches(expected, provided) {
  const exp = String(expected || '');
  const prov = String(provided || '');
  if (!exp || !prov) return false;
  if (exp.startsWith('scrypt$')) {
    const parts = exp.split('$');
    if (parts.length !== 3) return false;
    try {
      const expectedBuf = Buffer.from(parts[2], 'hex');
      const actualBuf = crypto.scryptSync(prov, parts[1], 32);
      if (expectedBuf.length !== actualBuf.length) return false;
      return crypto.timingSafeEqual(expectedBuf, actualBuf);
    } catch {
      return false;
    }
  }
  const a = Buffer.from(exp, 'utf8');
  const b = Buffer.from(prov, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function isAdminAuthenticated(req, expected) {
  if (!expected) return true;
  const provided = String(req.headers['x-admin-pin'] || '').trim();
  if (pinMatches(expected, provided)) return true;
  const cookies = parseCookies(req);
  const sess = String(cookies.pt_admin_sess || '').trim();
  const expectedToken = makeSessionToken(expected);
  const a = Buffer.from(expectedToken, 'utf8');
  const b = Buffer.from(sess, 'utf8');
  if (a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b)) return true;
  return false;
}

function requireAdmin(req, res, next) {
  const expected = getActiveAdminPin();
  if (isAdminAuthenticated(req, expected)) return next();
  return res.status(401).json({ ok: false, authRequired: true, error: 'PIN Admin diperlukan atau salah.' });
}

app.get('/api/auth/status', (req, res) => {
  const expected = getActiveAdminPin();
  if (!expected) return res.json({ ok: true, pinEnabled: false, unlocked: true });
  const unlocked = isAdminAuthenticated(req, expected);
  if (unlocked) setAdminSessionCookie(res, expected);
  res.json({ ok: true, pinEnabled: true, unlocked });
});

app.post('/api/auth/verify', (req, res) => {
  const expected = getActiveAdminPin();
  if (!expected) return res.json({ ok: true, unlocked: true });

  const ip = String(req.ip || req.socket.remoteAddress || 'unknown');
  const now = Date.now();
  const rec = loginAttempts.get(ip);
  if (rec && rec.resetAt > now && rec.count >= 5) {
    const waitSec = Math.ceil((rec.resetAt - now) / 1000);
    return res.status(429).json({ ok: false, error: `Terlalu banyak percobaan gagal. Coba lagi dalam ${waitSec} detik.` });
  }

  const provided = String((req.body && req.body.pin) || '').trim();
  if (pinMatches(expected, provided)) {
    loginAttempts.delete(ip);
    setAdminSessionCookie(res, expected);
    return res.json({ ok: true, unlocked: true });
  }

  const nextRec = (rec && rec.resetAt > now)
    ? { count: rec.count + 1, resetAt: rec.resetAt }
    : { count: 1, resetAt: now + 5 * 60 * 1000 };
  loginAttempts.set(ip, nextRec);
  if (nextRec.count === 5) {
    appLog({
      level: 'WARN',
      source: 'server',
      event_code: 'AUTH_LOCKOUT',
      message: `IP ${ip} terkunci 5 menit setelah 5x salah memasukkan PIN Admin.`,
      context: { ip }
    });
  }
  res.status(401).json({ ok: false, error: 'PIN Admin salah.' });
});

app.post('/api/auth/logout', (req, res) => {
  clearAdminSessionCookie(res);
  res.json({ ok: true });
});

app.get('/api/config', requireAdmin, (req, res) => {
  const settings = loadSettings();
  const maskedSettings = { ...settings, admin_pin: settings.admin_pin ? '********' : '' };
  const maskedCams = loadCameras().map(c => ({
    ...c,
    rtsp: maskRtspUrl(c.rtsp),
    rtsp_sub: maskRtspUrl(c.rtsp_sub)
  }));
  res.json({
    ok: true,
    version: APP_VERSION,
    baseVersion: BASE_VERSION,
    build: BUILD_CODE,
    platform: process.platform,
    dbEngine: store.engine,
    settings: maskedSettings,
    recording: evaluateRecordingState(settings, new Date()),
    license: getLicenseStatus(),
    cameras: maskedCams,
    drives: listAvailableDrives()
  });
});

app.get('/api/license', requireAdmin, (req, res) => {
  res.json({ ok: true, license: getLicenseStatus() });
});

app.post('/api/license/activate', requireAdmin, (req, res) => {
  const token = String((req.body && req.body.token) || '').trim();
  const result = saveLicenseToken(token);
  if (!result.valid) {
    return res.status(400).json({ ok: false, error: result.reason, license: result });
  }
  res.json({
    ok: true,
    message: `Lisensi aktif untuk ${result.client} (${result.reason}). Recorder otomatis sync dalam ±5 detik.`,
    license: result
  });
});

app.post('/api/license/deactivate', requireAdmin, (req, res) => {
  const result = clearLicenseToken();
  res.json({
    ok: true,
    message: 'Lisensi dihapus dari perangkat ini. PackTrack kembali ke Mode Demo (maks. 1 kamera).',
    license: result
  });
});

app.post('/api/recording/control', requireAdmin, (req, res) => {
  const reqMode = String((req.body && req.body.mode) || '').trim().toLowerCase();
  if (!['auto', 'on', 'off'].includes(reqMode)) {
    return res.status(400).json({ ok: false, error: 'Mode tidak valid (gunakan: on, off, atau auto)' });
  }
  const cur = loadSettings();
  const next = { ...cur, recording_mode: reqMode };
  try {
    writeFileAtomic(SETTINGS_PATH, JSON.stringify(next, null, 2));
    const rec = evaluateRecordingState(next, new Date());
    const msg = reqMode === 'off'
      ? 'Rekaman DIHENTIKAN (Stop Manual). Recorder berhenti dalam ±5 detik.'
      : reqMode === 'on'
        ? 'Rekaman DIMULAI (Paksa Jalan / Override Jadwal). Recorder aktif dalam ±5 detik.'
        : 'Mode dikembalikan ke Otomatis/Jadwal (' + rec.reason + ').';
    broadcastEvent({ type: 'recording_change', recording: rec });
    res.json({ ok: true, settings: next, recording: rec, message: msg });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Gagal menyimpan kontrol rekaman: ' + err.message });
  }
});

app.get('/api/storage/browse', requireAdmin, (req, res) => {
  const rawPath = String((req.query && req.query.path) || '').trim();
  if (!rawPath) {
    const drives = listAvailableDrives().map(d => ({
      name: `${d.label} (${d.freeGb} GB bebas / ${d.totalGb} GB)`,
      path: d.mount
    }));
    return res.json({ ok: true, mode: 'drives', current: '', parent: '', dirs: drives });
  }

  let target = resolveDir(rawPath, __dirname);
  if (process.platform === 'win32' && /^[A-Za-z]:$/.test(target)) target += '\\';
  try {
    if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
      return res.status(400).json({ ok: false, error: 'Folder tidak ditemukan: ' + target });
    }
    const entries = fs.readdirSync(target, { withFileTypes: true });
    const dirs = entries
      .filter(e => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('$') && e.name.toLowerCase() !== 'system volume information')
      .map(e => ({
        name: e.name,
        path: path.join(target, e.name).replace(/\\/g, '/')
      }))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));

    const normCurrent = target.replace(/\\/g, '/');
    const parsedParent = path.dirname(target);
    const isRoot = parsedParent === target || (process.platform === 'win32' && /^[A-Za-z]:[\\/]?$/.test(target));
    const parent = isRoot ? '' : parsedParent.replace(/\\/g, '/');

    res.json({ ok: true, mode: 'dir', current: normCurrent, parent, dirs });
  } catch (err) {
    res.status(400).json({ ok: false, error: 'Tidak bisa membuka folder: ' + err.message });
  }
});

app.post('/api/storage/test', requireAdmin, (req, res) => {
  const rawPath = String((req.body && req.body.path) || '').trim();
  if (!rawPath) return res.status(400).json({ ok: false, error: 'Path storage tidak boleh kosong' });
  const resolved = resolveDir(rawPath, DEFAULT_SETTINGS.record_root);
  try {
    fs.mkdirSync(resolved, { recursive: true });
    const probe = path.join(resolved, '.packtrack_write_test');
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    let freeGb = null, totalGb = null, usedPct = null;
    try {
      const st = fs.statfsSync(resolved);
      totalGb = Number(((st.blocks * st.bsize) / 1024 / 1024 / 1024).toFixed(1));
      freeGb = Number(((st.bavail * st.bsize) / 1024 / 1024 / 1024).toFixed(1));
      usedPct = Number(((1 - st.bavail / st.blocks) * 100).toFixed(1));
    } catch { }
    res.json({ ok: true, resolved, freeGb, totalGb, usedPct });
  } catch (err) {
    res.status(400).json({ ok: false, error: 'Gagal membuat/menulis folder: ' + err.message });
  }
});

app.post('/api/config/settings', requireAdmin, (req, res) => {
  const body = req.body || {};
  const cur = loadSettings();
  const nextPinRaw = body.admin_pin !== undefined
    ? (String(body.admin_pin).trim() === '********' ? String(cur.admin_pin || '') : String(body.admin_pin).trim())
    : String(cur.admin_pin || '');
  const nextPin = nextPinRaw ? hashAdminPin(nextPinRaw) : '';
  const next = {
    port: Number(body.port) || cur.port || 3000,
    record_root: String(body.record_root || cur.record_root).trim().replace(/\\/g, '/'),
    export_dir: String(body.export_dir || cur.export_dir || './exports').trim().replace(/\\/g, '/'),
    segment_minutes: Math.min(60, Math.max(5, Number(body.segment_minutes) || cur.segment_minutes || 15)),
    max_usage_pct: Math.min(95, Math.max(50, Number(body.max_usage_pct) || cur.max_usage_pct || 85)),
    target_usage_pct: Math.min(93, Math.max(40, Number(body.target_usage_pct) || cur.target_usage_pct || 80)),
    watermark_font: String(body.watermark_font || cur.watermark_font).trim().replace(/\\/g, '/'),
    recording_mode: ['auto', 'on', 'off'].includes(body.recording_mode) ? body.recording_mode : (cur.recording_mode || 'auto'),
    schedule_enabled: body.schedule_enabled !== undefined ? Boolean(body.schedule_enabled) : Boolean(cur.schedule_enabled),
    schedule_start: normalizeTimeStr(body.schedule_start !== undefined ? body.schedule_start : cur.schedule_start, '08:00'),
    schedule_end: normalizeTimeStr(body.schedule_end !== undefined ? body.schedule_end : cur.schedule_end, '17:30'),
    schedule_days: body.schedule_days !== undefined ? normalizeDays(body.schedule_days) : normalizeDays(cur.schedule_days),
    duplicate_check: body.duplicate_check !== undefined ? Boolean(body.duplicate_check) : (cur.duplicate_check !== false),
    dup_debounce_sec: Math.min(30, Math.max(0, Number(body.dup_debounce_sec !== undefined ? body.dup_debounce_sec : cur.dup_debounce_sec) || 0)),
    min_resi_length: Math.min(30, Math.max(1, Number(body.min_resi_length !== undefined ? body.min_resi_length : cur.min_resi_length) || 5)),
    max_resi_length: Math.min(60, Math.max(10, Number(body.max_resi_length !== undefined ? body.max_resi_length : cur.max_resi_length) || 35)),
    reject_prefixes: String(body.reject_prefixes !== undefined ? body.reject_prefixes : (cur.reject_prefixes || '')).trim(),
    repack_keyword: String(body.repack_keyword !== undefined ? body.repack_keyword : (cur.repack_keyword || 'REPACK')).trim().toUpperCase() || 'REPACK',
    export_retention_days: Math.min(365, Math.max(1, Number(body.export_retention_days !== undefined ? body.export_retention_days : cur.export_retention_days) || 30)),
    admin_pin: nextPin
  };
  if (next.target_usage_pct >= next.max_usage_pct) next.target_usage_pct = next.max_usage_pct - 5;
  if (next.max_resi_length < next.min_resi_length) next.max_resi_length = Math.min(60, Math.max(10, next.min_resi_length));

  const recAbs = resolveDir(next.record_root, DEFAULT_SETTINGS.record_root);
  const expAbs = resolveDir(next.export_dir, './exports');
  try {
    fs.mkdirSync(recAbs, { recursive: true });
    fs.mkdirSync(expAbs, { recursive: true });
    writeFileAtomic(SETTINGS_PATH, JSON.stringify(next, null, 2));
    if (next.admin_pin) setAdminSessionCookie(res, next.admin_pin);
    else clearAdminSessionCookie(res);
    const rec = evaluateRecordingState(next, new Date());
    broadcastEvent({ type: 'recording_change', recording: rec });
    res.json({
      ok: true,
      settings: { ...next, admin_pin: next.admin_pin ? '********' : '' },
      recording: rec,
      portChanged: next.port !== PORT,
      message: 'Tersimpan! Recorder & Cleanup otomatis menerapkan pengaturan baru dalam ±5 detik (' + rec.reason + ').'
    });
  } catch (err) {
    res.status(400).json({ ok: false, error: 'Gagal menyimpan storage/settings: ' + err.message });
  }
});

app.post('/api/config/cameras', requireAdmin, (req, res) => {
  const list = req.body && req.body.cameras;
  if (!Array.isArray(list) || list.length === 0) {
    return res.status(400).json({ ok: false, error: 'Daftar kamera tidak boleh kosong' });
  }
  const existingMap = new Map(loadCameras().map(c => [c.id, c]));
  const arp = getArpTableSync();
  const cleaned = list.map((c, idx) => {
    const id = String(c.id || `CAM-${String(idx + 1).padStart(2, '0')}`).trim();
    const prev = existingMap.get(id) || {};
    const rtsp = unmaskRtspUrl(c.rtsp, prev.rtsp);
    const rtspSub = unmaskRtspUrl(c.rtsp_sub, prev.rtsp_sub);
    const ip = String(c.ip || '').trim() || extractIpFromRtsp(rtsp);
    let mac = normalizeMac(c.mac || '');
    if (!mac && prev.mac && (!prev.ip || prev.ip === ip)) mac = normalizeMac(prev.mac);
    if (!mac && ip && !String(c.record_from || '').trim()) mac = arp.byIp.get(ip) || '';
    return {
      id,
      meja: String(c.meja || 'Meja 1').trim(),
      zona: String(c.zona || '').trim(),
      osd: String(c.osd || '').trim(),
      brand: String(c.brand || 'hikvision').trim(),
      ip,
      mac,
      port_poe: Number(c.port_poe) || (idx + 1),
      prefix: String(c.prefix || '').trim(),
      record_from: String(c.record_from || '').trim(),
      enabled: c.enabled !== false,
      rtsp,
      rtsp_sub: rtspSub
    };
  });

  const seenIds = new Set();
  const seenIps = new Map();
  const seenRtsps = new Map();
  for (const c of cleaned) {
    if (!c.id) return res.status(400).json({ ok: false, error: 'ID kamera/pos tidak boleh kosong.' });
    if (seenIds.has(c.id)) return res.status(400).json({ ok: false, error: `ID ganda terdeteksi: ${c.id}. Setiap pos wajib punya ID unik.` });
    seenIds.add(c.id);
    if (c.enabled && !c.record_from) {
      if (c.ip) {
        if (seenIps.has(c.ip)) {
          return res.status(400).json({ ok: false, error: `Bentrok IP terdeteksi: ${c.ip} dipakai oleh ${seenIps.get(c.ip)} dan ${c.id}. Gunakan fitur "Sumber Video (Sharing)" jika memang berbagi 1 kamera.` });
        }
        seenIps.set(c.ip, c.id);
      }
      if (c.rtsp) {
        const normRtsp = c.rtsp.toLowerCase();
        if (seenRtsps.has(normRtsp)) {
          return res.status(400).json({ ok: false, error: `Bentrok URL RTSP terdeteksi antara ${seenRtsps.get(normRtsp)} dan ${c.id}.` });
        }
        seenRtsps.set(normRtsp, c.id);
      }
    }
  }
  for (const c of cleaned) {
    if (c.record_from) {
      if (c.record_from === c.id) {
        return res.status(400).json({ ok: false, error: `${c.id}: Sumber Video tidak boleh menunjuk ke dirinya sendiri.` });
      }
      const src = resolveRecordSource(c, cleaned);
      if (!src.sourceId || !seenIds.has(src.sourceId)) {
        return res.status(400).json({ ok: false, error: `${c.id}: Sumber Video "${c.record_from}" tidak ditemukan di daftar kamera.` });
      }
      if (!src.ok && c.enabled) {
        return res.status(400).json({ ok: false, error: `${c.id}: ${src.error}` });
      }
    } else if (c.enabled && !c.rtsp) {
      return res.status(400).json({ ok: false, error: `${c.id}: URL RTSP wajib diisi jika memilih "Rekam sendiri" dan pos Aktif.` });
    }
  }

  try {
    const lic = getLicenseStatus();
    const physCnt = cleaned.filter(c => c.enabled && !c.record_from).length;
    if (lic.demoMode && physCnt > 1) {
      return res.status(403).json({
        ok: false,
        error: `Mode Demo (belum aktivasi): maksimal 1 kamera fisik aktif (terpilih ${physCnt}). Aktivasi lisensi untuk menambah kamera.`
      });
    }
    if (lic.enforced && lic.valid && lic.maxCams > 0 && physCnt > lic.maxCams) {
      return res.status(403).json({
        ok: false,
        error: `Lisensi Anda maksimal ${lic.maxCams} kamera fisik aktif (terpilih ${physCnt}).`
      });
    }
    writeFileAtomic(CONFIG_PATH, JSON.stringify(cleaned, null, 2));
    const shareCnt = cleaned.filter(c => c.enabled && c.record_from).length;
    res.json({
      ok: true,
      count: cleaned.length,
      message: `cameras.json tersimpan! (${physCnt} kamera fisik RTSP + ${shareCnt} pos sharing). Recorder otomatis sync dalam ±5 detik.`
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Gagal menulis cameras.json: ' + err.message });
  }
});

app.get('/api/cameras/subnets', requireAdmin, (req, res) => {
  try {
    const subnets = getLocalSubnets();
    res.json({ ok: true, subnets });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Gagal membaca subnet lokal: ' + err.message });
  }
});

app.post('/api/cameras/discover', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const result = await discoverCameras({
      mode: body.mode || 'auto',
      cidr: body.cidr || '',
      startIp: body.startIp || '',
      endIp: body.endIp || '',
      ports: Array.isArray(body.ports) ? body.ports : [554],
      includeOnvif: body.includeOnvif !== false,
      username: body.username || '',
      password: body.password || '',
      timeoutMs: body.timeoutMs || 600
    });
    if (!result.ok) {
      return res.status(400).json(result);
    }
    const existingCams = loadCameras();
    const byIp = new Map();
    for (const c of existingCams) {
      const ip = String(c.ip || '').trim();
      if (!ip) continue;
      if (!byIp.has(ip)) byIp.set(ip, []);
      byIp.get(ip).push(c.id);
    }
    result.cameras = result.cameras.map(cam => ({
      ...cam,
      configuredIds: byIp.get(cam.ip) || [],
      alreadyConfigured: byIp.has(cam.ip)
    }));
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Gagal scan kamera: ' + err.message });
  }
});

const activeSnapshots = new Set();

app.post('/api/cameras/snapshot', requireAdmin, (req, res) => {
  const { rtsp = '', cam_id = '' } = req.body || {};
  const allCams = loadCameras();
  const camId = String(cam_id || '').trim();
  const camObj = allCams.find(c => c.id === camId);
  let targetRtsp = unmaskRtspUrl(rtsp, camObj ? camObj.rtsp : '');

  if (!targetRtsp && camObj) {
    const src = resolveRecordSource(camObj, allCams);
    const srcCam = allCams.find(c => c.id === src.sourceId);
    if (srcCam && srcCam.rtsp) targetRtsp = String(srcCam.rtsp).trim();
  }

  if (!targetRtsp || !/^rtsp:\/\//i.test(targetRtsp)) {
    return res.status(400).json({ ok: false, error: 'URL RTSP tidak valid atau belum diisi.' });
  }
  if (targetRtsp.includes(':********@')) {
    return res.status(400).json({ ok: false, error: 'Password RTSP masih termasking. Simpan konfigurasi kamera terlebih dahulu atau masukkan URL RTSP lengkap.' });
  }

  const snapshotKey = camId || targetRtsp;
  if (activeSnapshots.has(snapshotKey)) {
    return res.status(429).json({ ok: false, error: 'Snapshot kamera ini sedang diambil. Tunggu beberapa detik.' });
  }
  if (activeSnapshots.size >= 4) {
    return res.status(429).json({ ok: false, error: 'Server sedang mengambil beberapa snapshot bersamaan. Coba lagi sebentar.' });
  }
  activeSnapshots.add(snapshotKey);

  const args = [
    '-hide_banner', '-loglevel', 'error',
    '-rtsp_transport', 'tcp',
    '-timeout', '5000000',
    '-i', targetRtsp,
    '-frames:v', '1',
    '-vf', 'scale=960:-2',
    '-f', 'image2pipe',
    '-vcodec', 'mjpeg',
    'pipe:1'
  ];

  const ff = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const chunks = [];
  let errLog = '';
  let responded = false;

  const timer = setTimeout(() => {
    activeSnapshots.delete(snapshotKey);
    if (responded) return;
    responded = true;
    try { ff.kill('SIGKILL'); } catch { }
    res.status(504).json({ ok: false, error: 'Timeout mengambil snapshot RTSP (10 detik). Cek koneksi/IP kamera.' });
  }, 10000);

  ff.stdout.on('data', d => chunks.push(d));
  ff.stderr.on('data', d => { errLog += d.toString(); });
  ff.on('error', err => {
    clearTimeout(timer);
    activeSnapshots.delete(snapshotKey);
    if (responded) return;
    responded = true;
    res.status(500).json({ ok: false, error: 'Gagal menjalankan FFmpeg: ' + err.message });
  });
  ff.on('close', code => {
    clearTimeout(timer);
    activeSnapshots.delete(snapshotKey);
    if (responded) return;
    responded = true;
    const buf = Buffer.concat(chunks);
    if (code !== 0 || buf.length === 0) {
      const safeErr = maskRtspUrl(errLog);
      return res.status(500).json({
        ok: false,
        error: 'Gagal mengambil snapshot dari kamera RTSP.',
        detail: safeErr.slice(-400) || 'Pastikan kamera menyala dan username/password RTSP benar.'
      });
    }
    res.json({
      ok: true,
      cam_id: camId,
      timestamp: fmtLocal(Date.now()),
      dataUrl: 'data:image/jpeg;base64,' + buf.toString('base64')
    });
  });
});

const HID_CONFIG_PATH = path.join(CONFIG_DIR, 'hid_scanners.json');

function loadHidConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(HID_CONFIG_PATH, 'utf8'));
    return {
      server_url: String(raw.server_url || 'http://127.0.0.1:3000'),
      scan_mode: raw.scan_mode === 'end' ? 'end' : 'start',
      debounce_ms: Math.max(0, Number(raw.debounce_ms) || 1500),
      devices: raw.devices && typeof raw.devices === 'object' ? raw.devices : {}
    };
  } catch {
    return { server_url: 'http://127.0.0.1:3000', scan_mode: 'start', debounce_ms: 1500, devices: {} };
  }
}

app.get('/api/hid/config', requireAdmin, (req, res) => {
  const cfg = loadHidConfig();
  const cams = loadCameras();
  const camMap = new Map(cams.map(c => [c.id, c]));
  const devices = Object.entries(cfg.devices).map(([deviceId, info]) => {
    const cam = camMap.get(info.cam_id) || {};
    const cleanId = deviceId.replace(/^\\\\\?\\/, '').replace(/#\{[0-9a-fA-F-]+\}$/, '');
    return {
      deviceId,
      shortId: cleanId.length > 42 ? cleanId.slice(0, 42) + '...' : cleanId,
      cam_id: info.cam_id,
      meja: cam.meja || '',
      zona: cam.zona || '',
      paired_at: info.paired_at || '',
      last_seen: info.last_seen || ''
    };
  });
  res.json({ ok: true, scan_mode: cfg.scan_mode, devices });
});

app.post('/api/hid/unpair', requireAdmin, (req, res) => {
  const deviceId = String((req.body && req.body.deviceId) || '').trim();
  if (!deviceId) return res.status(400).json({ ok: false, error: 'deviceId wajib diisi.' });
  const cfg = loadHidConfig();
  if (!cfg.devices[deviceId]) {
    return res.status(404).json({ ok: false, error: 'Device tidak ditemukan di hid_scanners.json.' });
  }
  delete cfg.devices[deviceId];
  try {
    writeFileAtomic(HID_CONFIG_PATH, JSON.stringify(cfg, null, 2));
    res.json({ ok: true, message: 'Pairing scanner berhasil diputus.' });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Gagal menyimpan hid_scanners.json: ' + err.message });
  }
});

app.post('/api/hid/pair-event', (req, res) => {
  const ip = String(req.ip || req.socket.remoteAddress || '');
  if (!ip.includes('127.0.0.1') && !ip.includes('::1')) {
    return res.status(403).json({ ok: false, error: 'Hanya dari localhost.' });
  }
  const { deviceId, cam_id } = req.body || {};
  const cam = loadCameras().find(c => c.id === cam_id);
  if (!cam) return res.status(404).json({ ok: false, error: 'Kamera tidak ditemukan.' });
  broadcastEvent({
    type: 'hid_paired',
    cam_id: cam.id,
    meja: cam.meja || '',
    zona: cam.zona || '',
    deviceId: String(deviceId || '').slice(-24)
  });
  res.json({ ok: true });
});

app.post('/api/scan', (req, res) => {
  const { raw, resi: directResi, cam_id: directCam, scan_mode = 'start', repack = false } = req.body || {};
  const cameras = loadCameras();
  let cam = null;
  let resi = '';

  if (raw) {
    const cleanRaw = String(raw).trim();
    const sortedByPrefix = cameras
      .filter(c => c.enabled !== false && c.prefix)
      .sort((a, b) => String(b.prefix).length - String(a.prefix).length);
    cam = sortedByPrefix.find(c => cleanRaw.toUpperCase().startsWith(c.prefix.toUpperCase()));
    if (!cam) {
      broadcastEvent({ type: 'invalid', resi: cleanRaw, cam_id: '-', meja: 'Unknown', zona: '', error: `Prefix tidak dikenali / kamera nonaktif: ${cleanRaw}` });
      return res.status(400).json({ ok: false, invalid: true, error: `Prefix tidak dikenali / kamera nonaktif: ${cleanRaw}` });
    }
    resi = cleanRaw.slice(cam.prefix.length).trim();
  } else if (directResi && directCam) {
    cam = cameras.find(c => c.id === directCam);
    if (!cam) return res.status(400).json({ ok: false, error: `Kamera tidak ditemukan: ${directCam}` });
    if (cam.enabled === false) return res.status(400).json({ ok: false, error: `Kamera/pos ${cam.id} sedang nonaktif.` });
    resi = String(directResi).trim();
  }

  if (!resi) return res.status(400).json({ ok: false, error: 'Nomor resi kosong' });

  const recSrc = resolveRecordSource(cam, cameras);
  const recordCam = recSrc.sourceId || cam.id;
  const curLok = formatLokasi(cam.meja, cam.zona);
  const cfg = loadSettings();
  const now = Date.now();
  const modeVal = scan_mode === 'end' ? 'end' : 'start';
  const repackKw = String(cfg.repack_keyword || 'REPACK').trim().toUpperCase() || 'REPACK';

  // 1. Pemicu Mode RE-PACK (scan barcode bertuliskan REPACK -> aktif 30 detik di kamera ini)
  if (resi.toUpperCase() === repackKw) {
    const expiresAt = now + 30000;
    repackArmed.set(cam.id, expiresAt);
    broadcastEvent({
      type: 'repack_armed',
      resi: repackKw,
      cam_id: cam.id,
      meja: cam.meja,
      zona: cam.zona || '',
      expiresAt
    });
    return res.json({
      ok: true,
      armed_repack: true,
      cam_id: cam.id,
      meja: cam.meja,
      zona: cam.zona || '',
      expires_sec: 30,
      time: fmtLocal(now),
      message: `Mode RE-PACK aktif 30 detik di ${cam.id} (${curLok}). Silakan scan resi untuk packing ulang.`
    });
  }

  // 2. Filter validasi resi (tolak URL/spasi, rentang panjang wajar, dan blacklist awalan)
  const minLen = Math.max(1, Number(cfg.min_resi_length) || 5);
  const maxLen = Math.max(minLen, Number(cfg.max_resi_length) || 35);
  const rejectList = String(cfg.reject_prefixes || '')
    .split(/[,\n;]+/)
    .map(s => s.trim().toUpperCase())
    .filter(Boolean);

  let rejectReason = '';
  if (/^(https?:\/\/|www\.)/i.test(resi)) {
    rejectReason = `Terdeteksi QR URL/Link (bukan resi pengiriman) di ${curLok} (${cam.id})`;
  } else if (/\s/.test(resi)) {
    rejectReason = `Kode mengandung spasi (bukan format resi) di ${curLok} (${cam.id}): "${resi}"`;
  } else if (resi.length < minLen) {
    rejectReason = `Kode terlalu pendek (${resi.length} karakter, min. ${minLen}) di ${curLok} (${cam.id}): "${resi}"`;
  } else if (resi.length > maxLen) {
    rejectReason = `Kode terlalu panjang (${resi.length} karakter, maks. ${maxLen}) di ${curLok} (${cam.id})`;
  } else {
    const matchedPrefix = rejectList.find(pfx => resi.toUpperCase().startsWith(pfx));
    if (matchedPrefix) {
      rejectReason = `Awalan "${matchedPrefix}" masuk daftar tolak (Blacklist SKU/Produk) di ${curLok} (${cam.id})`;
    }
  }

  if (rejectReason) {
    broadcastEvent({
      type: 'invalid',
      resi,
      cam_id: cam.id,
      meja: cam.meja,
      zona: cam.zona || '',
      error: rejectReason
    });
    return res.status(400).json({ ok: false, invalid: true, error: rejectReason });
  }

  // Cek apakah kamera sedang dalam mode RE-PACK aktif
  const armedUntil = repackArmed.get(cam.id) || 0;
  const isRepack = Boolean(repack) || armedUntil > now;
  if (armedUntil > 0) repackArmed.delete(cam.id);

  // 3. Cek Anti-Duplikat di Database
  if (cfg.duplicate_check !== false) {
    const existing = store.findLatestByResi(resi);
    if (existing) {
      const debounceMs = Math.max(0, Number(cfg.dup_debounce_sec) || 0) * 1000;

      // Lapis 1: Double-trigger sangat cepat di kamera yang sama -> abaikan halus tanpa alarm merah
      if (!isRepack && existing.cam_id === cam.id && (now - existing.scan_time_ms) <= debounceMs) {
        return res.json({
          ok: true,
          ignored: true,
          debounce: true,
          id: existing.id,
          resi: existing.resi,
          cam_id: cam.id,
          meja: cam.meja,
          zona: cam.zona || '',
          time: fmtLocal(existing.scan_time_ms),
          message: `Double-scan cepat diabaikan (${existing.resi} sudah tercatat barusan di ${curLok})`
        });
      }

      // Lapis 3: Sengaja Packing Ulang (Mode RE-PACK) -> perbarui timestamp & kamera, simpan jejak lama di catatan
      if (isRepack) {
        const prevTime = fmtLocal(existing.scan_time_ms);
        const prevLok = formatLokasi(existing.meja, existing.zona);
        const prevVid = existing.record_cam || existing.cam_id;
        const prevTag = prevVid !== existing.cam_id ? ` [vid: ${prevVid}]` : '';
        const trail = `[REPACK ${fmtLocal(now)} | Sebelumnya: ${existing.cam_id}${prevTag} (${prevLok}) @ ${prevTime}]`;
        const nextNote = existing.note ? `${existing.note}\n${trail}` : trail;
        if (existing.export_file) {
          const { exportDir } = getRuntimePaths();
          const oldExp = resolveSafeExportPath(exportDir, existing.export_file);
          try { if (oldExp && fs.existsSync(oldExp)) fs.unlinkSync(oldExp); } catch (uErr) {
            console.warn('[REPACK] Gagal hapus file export lama:', oldExp, uErr.message);
          }
        }
        store.repackUpdateScan(existing.id, {
          cam_id: cam.id,
          record_cam: recordCam,
          meja: cam.meja,
          zona: cam.zona || '',
          scan_time_ms: now,
          scan_mode: modeVal,
          note: nextNote.slice(0, 1000)
        });
        broadcastEvent({
          type: 'repack_ok',
          id: existing.id,
          resi: existing.resi,
          cam_id: cam.id,
          record_cam: recordCam,
          meja: cam.meja,
          zona: cam.zona || '',
          prev_cam: existing.cam_id,
          prev_meja: existing.meja,
          prev_zona: existing.zona || '',
          prev_time: prevTime
        });
        const vidNote = recordCam !== cam.id ? ` [vid: ${recordCam}]` : '';
        return res.json({
          ok: true,
          repacked: true,
          id: existing.id,
          resi: existing.resi,
          cam_id: cam.id,
          record_cam: recordCam,
          meja: cam.meja,
          zona: cam.zona || '',
          time: fmtLocal(now),
          message: `RE-PACK tersimpan! Video diarahkan ke ${cam.id}${vidNote} (${curLok}) @ ${fmtLocal(now)}`
        });
      }

      // Lapis 2: Duplikat Tegas -> TOLAK (HTTP 409) & bunyikan peringatan di Layar TV / Scanner!
      const prevTime = fmtLocal(existing.scan_time_ms);
      const prevLok = formatLokasi(existing.meja, existing.zona);
      const errMsg = `DUPLIKAT! Resi ${existing.resi} di ${curLok} (${cam.id}) sudah pernah di-scan di ${prevLok} (${existing.cam_id}) pada ${prevTime}`;
      broadcastEvent({
        type: 'duplicate',
        resi: existing.resi,
        cam_id: cam.id,
        meja: cam.meja,
        zona: cam.zona || '',
        existing: {
          id: existing.id,
          cam_id: existing.cam_id,
          meja: existing.meja,
          zona: existing.zona || '',
          time: prevTime
        }
      });
      return res.status(409).json({
        ok: false,
        duplicate: true,
        error: errMsg,
        existing: {
          id: existing.id,
          resi: existing.resi,
          cam_id: existing.cam_id,
          meja: existing.meja,
          zona: existing.zona || '',
          time: prevTime
        }
      });
    }
  }

  // 4. Simpan Scan Baru Normal
  const demoQuota = checkDemoScanQuota();
  if (!demoQuota.ok) {
    broadcastEvent({ type: 'invalid', resi, cam_id: cam.id, meja: cam.meja, zona: cam.zona || '', error: demoQuota.error });
    return res.status(403).json({ ok: false, error: demoQuota.error });
  }
  if (demoQuota.track) demoScanTracker.count++;

  const newId = store.insertScan({
    resi,
    cam_id: cam.id,
    record_cam: recordCam,
    meja: cam.meja,
    zona: cam.zona || '',
    scan_time_ms: now,
    scan_mode: modeVal
  });

  broadcastEvent({
    type: 'ok',
    id: newId,
    resi,
    cam_id: cam.id,
    record_cam: recordCam,
    meja: cam.meja,
    zona: cam.zona || ''
  });

  res.json({
    ok: true, id: newId, resi,
    cam_id: cam.id, record_cam: recordCam, meja: cam.meja, zona: cam.zona || '',
    time: fmtLocal(now)
  });
});

function parseLocalDateBoundMs(dateStr, endOfDay = false) {
  const m = String(dateStr || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return NaN;
  const [, y, mo, d] = m;
  return endOfDay
    ? new Date(Number(y), Number(mo) - 1, Number(d), 23, 59, 59, 999).getTime()
    : new Date(Number(y), Number(mo) - 1, Number(d), 0, 0, 0, 0).getTime();
}

app.get('/api/search', requireAdmin, (req, res) => {
  const q = String(req.query.q || '').trim();
  const status = String(req.query.status || '').trim();
  const camId = String(req.query.cam || '').trim();
  const fromMs = parseLocalDateBoundMs(req.query.from, false);
  const toMs = parseLocalDateBoundMs(req.query.to, true);
  const rows = store.searchScans(q, status, camId, fromMs, toMs);
  res.json(rows.map(r => ({ ...r, time_text: fmtLocal(r.scan_time_ms) })));
});

app.patch('/api/scans/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const { status, note } = req.body || {};
  const allowed = ['packed', 'komplain', 'banding_proses', 'menang', 'kalah'];
  const row = store.getScanById(id);
  if (!row) return res.status(404).json({ ok: false, error: 'Data tidak ditemukan' });

  const nextStatus = allowed.includes(status) ? status : row.status;
  const nextNote = note !== undefined ? String(note).slice(0, 1000) : row.note;
  store.updateScan(id, nextStatus, nextNote);
  res.json({ ok: true, id, status: nextStatus, note: nextNote });
});

app.delete('/api/scans/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const row = store.getScanById(id);
  if (!row) return res.status(404).json({ ok: false, error: 'Data tidak ditemukan' });
  if (row.export_file) {
    const { exportDir } = getRuntimePaths();
    const expPath = resolveSafeExportPath(exportDir, row.export_file);
    try { if (expPath && fs.existsSync(expPath)) fs.unlinkSync(expPath); } catch { }
  }
  store.deleteScan(id);
  res.json({ ok: true, id });
});

app.get('/api/export-csv', requireAdmin, (req, res) => {
  const rows = store.allScansForCsv();
  const esc = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  const lines = ['ID,Resi,Kamera,Meja,Zona,WaktuScan,Mode,Status,Catatan,FileExport,SumberRekam'];
  for (const r of rows) {
    lines.push([r.id, r.resi, r.cam_id, r.meja, r.zona, fmtLocal(r.scan_time_ms), r.scan_mode, r.status, r.note, r.export_file, r.record_cam || r.cam_id].map(esc).join(','));
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="rekap_resi_packtrack.csv"');
  res.send('\uFEFF' + lines.join('\r\n'));
});

app.post('/api/backup', requireAdmin, (req, res) => {
  try {
    const d = new Date();
    const p = n => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
    const destDir = path.join(DATA_DIR, 'backups', 'manual_' + stamp);
    fs.mkdirSync(destDir, { recursive: true });
    let count = 0;
    const dbSrc = path.join(DATA_DIR, 'packtrack.db');
    if (fs.existsSync(dbSrc)) {
      if (typeof store.backupTo === 'function') {
        store.backupTo(path.join(destDir, 'packtrack.db'));
      } else {
        fs.copyFileSync(dbSrc, path.join(destDir, 'packtrack.db'));
      }
      count++;
    }
    for (const src of [
      path.join(DATA_DIR, 'packtrack_scans.json'),
      SETTINGS_PATH,
      CONFIG_PATH
    ]) {
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(destDir, path.basename(src)));
        count++;
      }
    }
    res.json({ ok: true, dir: destDir.replace(/\\/g, '/'), count, message: `Backup ${count} file berhasil disimpan ke ${destDir.replace(/\\/g, '/')}` });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Gagal membuat backup: ' + err.message });
  }
});

const activeExports = new Set();
const MAX_CONCURRENT_EXPORTS = 2;

function loadCameraSegments(recordRoot, recTarget, segmentMs, filterStartMs = null, filterEndMs = null) {
  const camDir = path.join(recordRoot, recTarget);
  if (!fs.existsSync(camDir)) return { exists: false, camDir, segments: [] };

  let parsed = fs.readdirSync(camDir)
    .filter(f => f.endsWith('.mkv'))
    .map(f => ({ name: f, file: path.join(camDir, f), startMs: parseFilenameTimeMs(f) }))
    .filter(seg => seg.startMs !== null)
    .sort((a, b) => a.startMs - b.startMs);

  // Optimasi: jika rentang waktu diketahui, saring berdasarkan nama file sebelum memanggil statSync
  if (Number.isFinite(filterStartMs) && Number.isFinite(filterEndMs)) {
    const padBefore = segmentMs + 120000;
    parsed = parsed.filter(seg => seg.startMs <= filterEndMs && (seg.startMs + padBefore) >= filterStartMs);
  }

  const rawSegs = parsed
    .map(seg => {
      let size = 0;
      let mtimeMs = null;
      try {
        const st = fs.statSync(seg.file);
        size = st.size;
        mtimeMs = st.mtimeMs;
      } catch { }
      return { ...seg, size, mtimeMs };
    })
    .filter(seg => seg.size > 0);

  const segments = rawSegs.map((seg, i) => {
    const nextStart = i + 1 < rawSegs.length ? rawSegs[i + 1].startMs : Infinity;
    const maxLogicalEnd = seg.startMs + segmentMs + 120000;
    const estEnd = Math.min(nextStart, maxLogicalEnd);
    const endMs = (seg.mtimeMs && seg.mtimeMs > seg.startMs && seg.mtimeMs < estEnd)
      ? Math.max(seg.mtimeMs, seg.startMs + 5000)
      : estEnd;
    return { ...seg, endMs };
  });
  return { exists: true, camDir, segments };
}

function fmtClockOnly(ms) {
  const d = new Date(Number(ms));
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function escapeDrawtextVal(str) {
  return String(str || '').replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

function runFfmpegClipExport({ recTarget, startMs, endMs, outName, exportMode, wmRawText, scanTimeMs = null, tagId, res, onSuccess }) {
  const t0 = Date.now();
  const { recordRoot, exportDir, segmentMs, fontPath } = getRuntimePaths();
  fs.mkdirSync(exportDir, { recursive: true });

  const { exists, camDir, segments } = loadCameraSegments(recordRoot, recTarget, segmentMs, startMs, endMs);
  if (!exists) {
    return res.status(404).json({ ok: false, error: `Folder rekaman ${camDir} belum ada (sumber video: ${recTarget})` });
  }

  const overlapping = segments.filter(seg => seg.startMs <= endMs && seg.endMs >= startMs);
  if (overlapping.length === 0) {
    return res.status(404).json({ ok: false, error: 'File rekaman pada jam tersebut tidak ditemukan (mungkin sudah terhapus FIFO atau kamera sedang mati/standby)' });
  }

  const outPath = resolveSafeExportPath(exportDir, outName);
  if (!outPath) {
    return res.status(400).json({ ok: false, error: 'Path output export tidak valid.' });
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const relName = path.relative(exportDir, outPath).replace(/\\/g, '/');
  if (activeExports.has(outPath)) {
    return res.status(409).json({ ok: false, error: 'Export untuk klip ini sedang diproses. Tunggu beberapa detik.' });
  }
  if (activeExports.size >= MAX_CONCURRENT_EXPORTS) {
    return res.status(429).json({ ok: false, error: `Server sedang memproses ${activeExports.size} export bersamaan. Coba lagi sebentar.` });
  }
  activeExports.add(outPath);

  const seekSec = Math.max(0, (startMs - overlapping[0].startMs) / 1000);
  const durSec = Math.max(3, (endMs - startMs) / 1000);

  const inputArgs = [];
  let listPath = null;
  let wmPath = null;
  if (overlapping.length === 1) {
    if (seekSec > 0) inputArgs.push('-ss', seekSec.toFixed(3));
    inputArgs.push('-i', overlapping[0].file);
  } else {
    listPath = path.join(EXPORT_DIR_SAFE(exportDir), `concat_${tagId}_${Date.now()}.txt`);
    const lines = [];
    overlapping.forEach((seg, idx) => {
      lines.push(`file '${seg.file.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`);
      if (idx === 0 && seekSec > 0) lines.push(`inpoint ${seekSec.toFixed(3)}`);
    });
    fs.writeFileSync(listPath, lines.join('\n'), 'utf8');
    inputArgs.push('-f', 'concat', '-safe', '0', '-i', listPath);
  }

  let encodeArgs;
  if (exportMode === 'copy') {
    encodeArgs = [
      '-map', '0:v:0',
      '-map', '0:a:0?',
      '-c:v', 'copy',
      '-c:a', 'aac', '-b:a', '64k',
      '-movflags', '+faststart'
    ];
  } else {
    const fontEsc = fontPath.replace(/\\/g, '/').replace(/:/g, '\\:');
    const finalWmText = getLicenseStatus().demoMode ? `DEMO VERSION | ${wmRawText}` : wmRawText;
    wmPath = path.join(EXPORT_DIR_SAFE(exportDir), `wm_${tagId}_${Date.now()}.txt`);
    fs.writeFileSync(wmPath, finalWmText, 'utf8');
    const wmPathEsc = wmPath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
    const fontSize = exportMode === 'wm_720' ? 18 : 22;
    const lineStep = fontSize + 16;
    const startEpochSec = Math.floor(startMs / 1000);
    const rangeText = escapeDrawtextVal(`REKAM: ${fmtClockOnly(startMs)} - ${fmtClockOnly(endMs)} | JAM: `);

    const filters = [];
    if (exportMode === 'wm_720') filters.push('scale=1280:-2');
    filters.push(`drawtext=fontfile='${fontEsc}':textfile='${wmPathEsc}':x=18:y=18:fontsize=${fontSize}:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=6`);
    filters.push(`drawtext=fontfile='${fontEsc}':text='${rangeText}%{pts\\:localtime\\:${startEpochSec}\\:%H\\\\\\:%M\\\\\\:%S}':x=18:y=${18 + lineStep}:fontsize=${fontSize}:fontcolor=yellow:box=1:boxcolor=black@0.65:boxborderw=6`);

    if (Number.isFinite(scanTimeMs) && scanTimeMs >= startMs && scanTimeMs <= endMs) {
      const scanOffsetSec = (scanTimeMs - startMs) / 1000;
      const scanStart = Math.max(0, scanOffsetSec - 0.5).toFixed(2);
      const scanEnd = Math.min(durSec, scanOffsetSec + 2.5).toFixed(2);
      filters.push(`drawtext=fontfile='${fontEsc}':text='[TITIK SCAN]':x=18:y=${18 + lineStep * 2}:fontsize=${fontSize}:fontcolor=black:box=1:boxcolor=lime@0.9:boxborderw=6:enable='between(t,${scanStart},${scanEnd})'`);
    }

    const vf = filters.join(',');
    encodeArgs = [
      '-map', '0:v:0',
      '-map', '0:a:0?',
      '-vf', vf,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '24', '-pix_fmt', 'yuv420p', '-threads', '0',
      '-c:a', 'aac', '-b:a', '64k',
      '-movflags', '+faststart'
    ];
  }

  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    ...inputArgs,
    '-t', durSec.toFixed(3),
    ...encodeArgs,
    outPath
  ];

  const cleanupTempExportFiles = () => {
    if (listPath) { try { fs.unlinkSync(listPath); } catch { } }
    if (wmPath) { try { fs.unlinkSync(wmPath); } catch { } }
  };

  const ff = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let errLog = '';
  let responded = false;
  const exportTimeout = setTimeout(() => {
    if (responded) return;
    responded = true;
    try { ff.kill('SIGKILL'); } catch { }
    activeExports.delete(outPath);
    cleanupTempExportFiles();
    appLog({
      level: 'ERROR',
      source: 'server',
      event_code: 'EXPORT_TIMEOUT',
      message: `Export FFmpeg melebihi batas waktu 120 detik (${outName}).`,
      context: { recTarget, exportMode, outName }
    });
    res.status(504).json({ ok: false, error: 'Export FFmpeg melebihi batas waktu (120 detik) dan dihentikan.' });
  }, 120000);

  ff.stderr.on('data', d => { errLog += d.toString(); });
  ff.on('error', err => {
    clearTimeout(exportTimeout);
    activeExports.delete(outPath);
    cleanupTempExportFiles();
    if (responded) return;
    responded = true;
    appLog({
      level: 'ERROR',
      source: 'server',
      event_code: 'EXPORT_SPAWN_FAIL',
      message: `Gagal menjalankan FFmpeg untuk export: ${err.message}`,
      context: { recTarget, exportMode, outName },
      stack: err.stack || ''
    });
    res.status(500).json({ ok: false, error: 'Gagal menjalankan FFmpeg: ' + err.message });
  });
  ff.on('close', code => {
    clearTimeout(exportTimeout);
    activeExports.delete(outPath);
    cleanupTempExportFiles();
    if (responded) return;
    responded = true;
    if (code !== 0) {
      appLog({
        level: 'ERROR',
        source: 'server',
        event_code: 'EXPORT_FFMPEG_FAIL',
        message: `FFmpeg export gagal (exit code ${code}) untuk ${outName}.`,
        context: { recTarget, exportMode, outName, stderr: errLog.slice(-500) }
      });
      return res.status(500).json({ ok: false, error: 'Gagal export FFmpeg', detail: errLog.slice(-600) });
    }
    const elapsedSec = Number(((Date.now() - t0) / 1000).toFixed(1));
    if (onSuccess) onSuccess(relName);
    res.json({
      ok: true,
      url: `/exports/${relName}`,
      filename: relName,
      mode: exportMode,
      record_cam: recTarget,
      elapsedSec,
      startMs,
      endMs,
      scanTimeMs: Number.isFinite(scanTimeMs) ? scanTimeMs : null
    });
  });
}

app.post('/api/export', requireAdmin, (req, res) => {
  const { scan_id, pre_sec, post_sec, mode = 'wm_fast' } = req.body || {};
  const exportMode = ['wm_fast', 'wm_720', 'copy'].includes(mode) ? mode : 'wm_fast';
  const row = store.getScanById(Number(scan_id));
  if (!row) return res.status(404).json({ ok: false, error: 'Data scan tidak ditemukan' });

  const pre = Math.max(0, Math.min(300, Number.isFinite(Number(pre_sec)) ? Number(pre_sec) : (row.scan_mode === 'end' ? 90 : 5)));
  const post = Math.max(1, Math.min(600, Number.isFinite(Number(post_sec)) ? Number(post_sec) : (row.scan_mode === 'end' ? 10 : 90)));
  const startMs = row.scan_time_ms - pre * 1000;
  const endMs = row.scan_time_ms + post * 1000;

  const allCamsExp = loadCameras();
  const camCfgExp = allCamsExp.find(c => c.id === row.cam_id);
  const recSrcExp = camCfgExp ? resolveRecordSource(camCfgExp, allCamsExp) : null;
  const recTarget = String(row.record_cam || '').trim()
    || (recSrcExp ? recSrcExp.sourceId : '')
    || row.cam_id;

  const safeResi = row.resi.replace(/[^a-zA-Z0-9_-]/g, '') || 'RESI';
  const suffix = exportMode === 'copy' ? '_raw' : exportMode === 'wm_720' ? '_720p' : '';
  const dateSub = formatDateFolder(row.scan_time_ms || Date.now());
  const camSub = String(row.cam_id || recTarget).replace(/[^a-zA-Z0-9_-]/g, '') || 'CAM';
  const outName = `${dateSub}/${camSub}/${safeResi}_${row.cam_id}_${row.id}${suffix}.mp4`;
  const recWmTag = recTarget !== row.cam_id ? ` [vid: ${recTarget}]` : '';
  const wmLok = formatLokasi(row.meja, row.zona);
  const wmRawText = `RESI: ${row.resi} | ${row.cam_id}${recWmTag} (${wmLok}) | SCAN: ${fmtLocal(row.scan_time_ms)}`;

  runFfmpegClipExport({
    recTarget,
    startMs,
    endMs,
    outName,
    exportMode,
    wmRawText,
    scanTimeMs: row.scan_time_ms,
    tagId: row.id,
    res,
    onSuccess: name => store.setExportFile(row.id, name)
  });
});

app.get('/api/video/segments', requireAdmin, (req, res) => {
  const camId = String(req.query.cam_id || '').trim();
  const dateStr = String(req.query.date || '').trim();
  if (!camId) return res.status(400).json({ ok: false, error: 'cam_id wajib diisi' });

  const allCams = loadCameras();
  const camCfg = allCams.find(c => c.id === camId);
  const recSrc = camCfg ? resolveRecordSource(camCfg, allCams) : null;
  const recTarget = (recSrc && recSrc.sourceId) ? recSrc.sourceId : camId;
  const { recordRoot, segmentMs } = getRuntimePaths();
  let filterFrom = null;
  let filterTo = null;
  if (dateStr) {
    const f = parseLocalDateBoundMs(dateStr, false);
    const t = parseLocalDateBoundMs(dateStr, true);
    if (Number.isFinite(f) && Number.isFinite(t)) {
      filterFrom = f;
      filterTo = t;
    }
  }
  const { exists, segments } = loadCameraSegments(recordRoot, recTarget, segmentMs, filterFrom, filterTo);
  if (!exists) return res.json({ ok: true, cam_id: camId, record_cam: recTarget, segments: [] });

  let filtered = segments;
  if (Number.isFinite(filterFrom) && Number.isFinite(filterTo)) {
    filtered = segments.filter(s => s.endMs >= filterFrom && s.startMs <= filterTo);
  }

  res.json({
    ok: true,
    cam_id: camId,
    record_cam: recTarget,
    segments: filtered.map(s => ({
      name: s.name,
      startMs: s.startMs,
      endMs: s.endMs,
      startText: fmtLocal(s.startMs),
      endText: fmtLocal(s.endMs),
      sizeMb: Number((s.size / 1024 / 1024).toFixed(1))
    }))
  });
});

app.post('/api/video/cut', requireAdmin, (req, res) => {
  const { cam_id, date, time, duration_sec = 90, mode = 'wm_fast', label = '' } = req.body || {};
  const camId = String(cam_id || '').trim();
  if (!camId) return res.status(400).json({ ok: false, error: 'Pilih kamera/pos terlebih dahulu' });

  const dm = String(date || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const tm = String(time || '').trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!dm || !tm) {
    return res.status(400).json({ ok: false, error: 'Format tanggal (YYYY-MM-DD) dan jam (HH:MM:SS) wajib valid' });
  }

  const startMs = new Date(
    Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]),
    Number(tm[1]), Number(tm[2]), Number(tm[3] || 0), 0
  ).getTime();
  const dur = Math.max(5, Math.min(600, Number(duration_sec) || 90));
  const endMs = startMs + dur * 1000;
  const exportMode = ['wm_fast', 'wm_720', 'copy'].includes(mode) ? mode : 'wm_fast';

  const allCams = loadCameras();
  const camCfg = allCams.find(c => c.id === camId);
  const recSrc = camCfg ? resolveRecordSource(camCfg, allCams) : null;
  const recTarget = (recSrc && recSrc.sourceId) ? recSrc.sourceId : camId;
  const suffix = exportMode === 'copy' ? '_raw' : exportMode === 'wm_720' ? '_720p' : '';
  const stamp = `${dm[1]}${dm[2]}${dm[3]}_${String(tm[1]).padStart(2, '0')}${String(tm[2]).padStart(2, '0')}${String(tm[3] || '00').padStart(2, '0')}`;
  const camSub = camId.replace(/[^a-zA-Z0-9_-]/g, '') || 'CAM';
  const outName = `${dm[1]}-${dm[2]}-${dm[3]}/${camSub}/MANUAL_${camId}_${stamp}_${dur}s${suffix}.mp4`;

  const lok = camCfg ? formatLokasi(camCfg.meja, camCfg.zona) : camId;
  const noteTag = String(label || '').trim() ? ` | ${String(label).trim().slice(0, 40)}` : '';
  const wmRawText = `MANUAL: ${camId} (${lok}) | ${fmtLocal(startMs)} (${dur}s)${noteTag}`;

  runFfmpegClipExport({
    recTarget,
    startMs,
    endMs,
    outName,
    exportMode,
    wmRawText,
    tagId: 'manual',
    res
  });
});

function EXPORT_DIR_SAFE(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// === SYSTEM LOGGING & DIAGNOSTICS ===
const WORKER_OFFSET_PATH = path.join(LOGS_DIR, '.worker_offset.json');
const clientLogRateMap = new Map(); // ip -> { count, resetAt }

function appLog(payload) {
  try {
    const entry = buildLogEntry(payload);
    const id = store.insertLog(entry);
    if (entry.level === 'CRITICAL' || entry.level === 'ERROR') {
      fs.mkdirSync(LOGS_DIR, { recursive: true });
      rotateIfNeeded(CRITICAL_LOG_PATH);
      const ts = new Date(entry.timestamp_ms).toISOString();
      fs.appendFileSync(CRITICAL_LOG_PATH, `[${ts}] [${entry.level}] [${entry.source}] [${entry.event_code}] ${entry.message}\n`, 'utf8');
    }
    return id;
  } catch (e) {
    console.error('[AppLog] Gagal menulis log:', e.message);
    return null;
  }
}

function loadWorkerOffset() {
  try {
    if (!fs.existsSync(WORKER_OFFSET_PATH)) return 0;
    const raw = JSON.parse(fs.readFileSync(WORKER_OFFSET_PATH, 'utf8'));
    return Math.max(0, Number(raw.offset) || 0);
  } catch {
    return 0;
  }
}

function saveWorkerOffset(offset) {
  try {
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    writeFileAtomic(WORKER_OFFSET_PATH, JSON.stringify({ offset, updated_ms: Date.now() }));
  } catch { }
}

let workerIngestBusy = false;
function ingestWorkerLogs() {
  if (workerIngestBusy) return;
  workerIngestBusy = true;
  try {
    if (!fs.existsSync(WORKER_LOG_PATH)) return;
    const st = fs.statSync(WORKER_LOG_PATH);
    let offset = loadWorkerOffset();
    if (st.size < offset) offset = 0; // File rotated
    if (st.size === offset) return;

    const bytesToRead = Math.min(st.size - offset, 512 * 1024); // Max 512KB per tick
    const fd = fs.openSync(WORKER_LOG_PATH, 'r');
    const buf = Buffer.alloc(bytesToRead);
    try {
      fs.readSync(fd, buf, 0, bytesToRead, offset);
    } finally {
      fs.closeSync(fd);
    }

    const chunk = buf.toString('utf8');
    const lastNl = chunk.lastIndexOf('\n');
    if (lastNl === -1) return; // Incomplete line, wait next tick

    const completeText = chunk.slice(0, lastNl);
    const consumedBytes = Buffer.byteLength(chunk.slice(0, lastNl + 1), 'utf8');
    const lines = completeText.split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && parsed.message) {
          store.insertLog(buildLogEntry(parsed));
        }
      } catch { }
    }
    saveWorkerOffset(offset + consumedBytes);
  } catch (e) {
    console.error('[IngestWorkerLogs] Error:', e.message);
  } finally {
    workerIngestBusy = false;
  }
}

app.post('/api/logs/client', (req, res) => {
  const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
  const now = Date.now();
  const rate = clientLogRateMap.get(ip);
  if (rate && now < rate.resetAt) {
    if (rate.count >= 20) {
      return res.status(429).json({ ok: false, error: 'Rate limit log klien tercapai.' });
    }
    rate.count++;
  } else {
    clientLogRateMap.set(ip, { count: 1, resetAt: now + 60000 });
  }
  if (clientLogRateMap.size > 500) {
    for (const [k, v] of clientLogRateMap.entries()) {
      if (now >= v.resetAt) clientLogRateMap.delete(k);
    }
  }

  const body = req.body || {};
  const allowedSources = new Set(['scanner-ui', 'display-ui', 'admin-ui', 'logs-ui']);
  const source = allowedSources.has(String(body.source || '').trim()) ? String(body.source).trim() : 'frontend-ui';
  const rawLvl = String(body.level || 'ERROR').toUpperCase();
  const level = (rawLvl === 'WARN' || rawLvl === 'ERROR') ? rawLvl : 'ERROR';
  const message = String(body.message || '').trim();
  if (!message) return res.status(400).json({ ok: false, error: 'Pesan log kosong.' });

  const id = appLog({
    level,
    source,
    event_code: String(body.event_code || 'CLIENT_JS_ERROR').slice(0, 64),
    message,
    context: {
      url: String(body.url || '').slice(0, 200),
      userAgent: String(req.headers['user-agent'] || '').slice(0, 150),
      extra: body.context || null
    },
    stack: String(body.stack || '')
  });
  res.json({ ok: true, id });
});

app.get('/api/logs', requireAdmin, (req, res) => {
  ingestWorkerLogs();
  const q = String(req.query.q || '').trim();
  const level = String(req.query.level || 'ALL').toUpperCase();
  const source = String(req.query.source || 'ALL').trim();
  const status = String(req.query.status || 'ALL').toLowerCase();
  const fromMs = req.query.from_ms ? Number(req.query.from_ms) : NaN;
  const toMs = req.query.to_ms ? Number(req.query.to_ms) : NaN;
  const limit = Number(req.query.limit) || 150;
  const offset = Number(req.query.offset) || 0;

  const { items, total } = store.queryLogs({ q, level, source, status, fromMs, toMs, limit, offset });
  const summary = store.getLogSummary(Date.now());
  res.json({ ok: true, items, total, summary });
});

app.patch('/api/logs/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ ok: false, error: 'ID log tidak valid.' });
  const status = String(req.body?.status || 'resolved').toLowerCase();
  const resolutionNote = String(req.body?.resolution_note || '').trim();
  const updated = store.updateLogStatus(id, status, resolutionNote);
  if (!updated) return res.status(404).json({ ok: false, error: 'Log tidak ditemukan.' });
  res.json({ ok: true });
});

app.post('/api/logs/resolve-bulk', requireAdmin, (req, res) => {
  const note = String(req.body?.resolution_note || 'Ditandai selesai massal oleh Admin').trim();
  const changed = store.resolveAllOpenLogs(note);
  res.json({ ok: true, changed });
});

app.get('/api/logs/export', requireAdmin, (req, res) => {
  ingestWorkerLogs();
  const q = String(req.query.q || '').trim();
  const level = String(req.query.level || 'ALL').toUpperCase();
  const source = String(req.query.source || 'ALL').trim();
  const status = String(req.query.status || 'ALL').toLowerCase();
  const fromMs = req.query.from_ms ? Number(req.query.from_ms) : NaN;
  const toMs = req.query.to_ms ? Number(req.query.to_ms) : NaN;
  const format = String(req.query.format || 'json').toLowerCase();

  const { items } = store.queryLogs({ q, level, source, status, fromMs, toMs, limit: 500, offset: 0 });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

  if (format === 'csv') {
    const escCsv = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const header = ['id', 'timestamp_wib', 'level', 'source', 'event_code', 'status', 'message', 'context', 'resolution_note'];
    const lines = [header.join(',')];
    for (const r of items) {
      lines.push([
        r.id,
        fmtLocal(r.timestamp_ms),
        r.level,
        r.source,
        r.event_code,
        r.status,
        r.message,
        r.context,
        r.resolution_note
      ].map(escCsv).join(','));
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="packtrack-logs-${stamp}.csv"`);
    return res.send('\uFEFF' + lines.join('\r\n'));
  }

  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="packtrack-logs-${stamp}.json"`);
  return res.send(JSON.stringify({ exportedAt: new Date().toISOString(), count: items.length, items }, null, 2));
});

app.delete('/api/logs/clear', requireAdmin, (req, res) => {
  const onlyResolved = req.query.only_resolved !== 'false';
  const olderThanDays = Math.max(0, Number(req.query.older_than_days) || 0);
  const deleted = store.clearLogs({ onlyResolved, olderThanDays });
  appLog({
    level: 'INFO',
    source: 'server',
    event_code: 'LOGS_CLEARED',
    message: `Admin menghapus ${deleted} entri log (onlyResolved=${onlyResolved}, olderThanDays=${olderThanDays}).`
  });
  res.json({ ok: true, deleted });
});

process.on('uncaughtException', (err) => {
  console.error('[CRITICAL] uncaughtException:', err);
  appLog({
    level: 'CRITICAL',
    source: 'server',
    event_code: 'UNCAUGHT_EXCEPTION',
    message: err && err.message ? err.message : String(err),
    stack: err && err.stack ? err.stack : ''
  });
});

process.on('unhandledRejection', (reason) => {
  console.error('[ERROR] unhandledRejection:', reason);
  appLog({
    level: 'ERROR',
    source: 'server',
    event_code: 'UNHANDLED_REJECTION',
    message: reason && reason.message ? reason.message : String(reason),
    stack: reason && reason.stack ? reason.stack : ''
  });
});

const cameraMacAlerts = new Map(); // cam_id -> warning string
const lastMacLogAt = new Map(); // cam_id -> timestamp

function verifyCameraMacBindings() {
  try {
    const cams = loadCameras();
    const arp = getArpTableSync();
    if (arp.byIp.size === 0) return;
    const now = Date.now();

    for (const c of cams) {
      if (c.enabled === false || c.record_from) {
        cameraMacAlerts.delete(c.id);
        continue;
      }
      const expectedMac = normalizeMac(c.mac || '');
      if (!expectedMac) continue;
      const ip = String(c.ip || '').trim() || extractIpFromRtsp(c.rtsp);
      if (!ip) continue;

      const observedMac = arp.byIp.get(ip);
      if (observedMac && observedMac !== expectedMac) {
        const msg = `IP ${ip} milik ${c.id} sekarang merespons MAC ${observedMac} (seharusnya ${expectedMac})! Kemungkinan IP tertukar/bentrok.`;
        cameraMacAlerts.set(c.id, msg);
        if ((now - (lastMacLogAt.get(c.id) || 0)) > 10 * 60 * 1000) {
          lastMacLogAt.set(c.id, now);
          appLog({
            level: 'CRITICAL',
            source: 'server',
            event_code: 'CAMERA_MAC_MISMATCH',
            message: msg,
            context: { camId: c.id, ip, expectedMac, observedMac }
          });
        }
      } else if (!observedMac && arp.byMac.get(expectedMac) && arp.byMac.get(expectedMac) !== ip) {
        const newIp = arp.byMac.get(expectedMac);
        const msg = `Kamera ${c.id} (${expectedMac}) tidak ditemukan di ${ip}, terdeteksi pindah ke IP ${newIp}.`;
        cameraMacAlerts.set(c.id, msg);
        if ((now - (lastMacLogAt.get(c.id) || 0)) > 10 * 60 * 1000) {
          lastMacLogAt.set(c.id, now);
          appLog({
            level: 'WARN',
            source: 'server',
            event_code: 'CAMERA_IP_CHANGED',
            message: msg,
            context: { camId: c.id, oldIp: ip, newIp, expectedMac }
          });
        }
      } else if (observedMac === expectedMac) {
        cameraMacAlerts.delete(c.id);
      }
    }
  } catch { }
}

setInterval(verifyCameraMacBindings, 5 * 60 * 1000);
setTimeout(verifyCameraMacBindings, 10000);

setInterval(ingestWorkerLogs, 5000);
setInterval(() => {
  try { store.pruneOldLogs(10000, 30); } catch { }
}, 6 * 60 * 60 * 1000);

app.listen(PORT, '0.0.0.0', () => {
  ingestWorkerLogs();
  appLog({
    level: 'INFO',
    source: 'server',
    event_code: 'SERVER_START',
    message: `PackTrack Server ${APP_VERSION} aktif di port ${PORT} (DB: ${store.engine}).`
  });
  console.log(`PackTrack Server ${APP_VERSION} aktif: http://0.0.0.0:${PORT} (DB: ${store.engine} | Admin: /admin.html | Logs: /logs.html | TV Display: /display.html | Scanner: /scanner.html)`);
});
