const fs = require('fs');
const path = require('path');

const { APP_VERSION } = require('./version');
const { formatDateFolder } = require('./shared-logic');
const { logWorkerEvent } = require('./logger');
const SETTINGS_PATH = path.join(__dirname, 'config', 'settings.json');
const CONFIG_PATH = path.join(__dirname, 'config', 'cameras.json');
const DATA_DIR = path.join(__dirname, 'data');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const DEFAULT_RECORD_ROOT = "./records";
const DEFAULT_EXPORT_DIR = "./exports";
const SAFE_AGE_MS = 30 * 60 * 1000; // Jangan hapus file < 30 menit (sedang aktif)

function loadCleanupConfig() {
  let st = {};
  try { st = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8')); } catch {}
  const rawRoot = String(process.env.RECORD_ROOT || st.record_root || DEFAULT_RECORD_ROOT).trim();
  const recordRoot = path.isAbsolute(rawRoot) ? rawRoot : path.resolve(__dirname, rawRoot);
  const rawExp = String(st.export_dir || DEFAULT_EXPORT_DIR).trim();
  const exportDir = path.isAbsolute(rawExp) ? rawExp : path.resolve(__dirname, rawExp);
  const expDays = Math.min(365, Math.max(1, Number(st.export_retention_days) || 30));
  const maxPct = Math.min(95, Math.max(50, Number(st.max_usage_pct) || 85));
  const tgtPct = Math.min(maxPct - 2, Math.max(40, Number(st.target_usage_pct) || 80));
  return { recordRoot, exportDir, expRetentionMs: expDays * 24 * 60 * 60 * 1000, maxRatio: maxPct / 100, tgtRatio: tgtPct / 100 };
}

function getUsageRatio(dir) {
  const st = fs.statfsSync(dir);
  return 1 - (st.bavail / st.blocks);
}

function listAllRecordings(recordRoot) {
  if (!fs.existsSync(recordRoot)) return [];
  const files = [];
  for (const entry of fs.readdirSync(recordRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const camDir = path.join(recordRoot, entry.name);
    for (const f of fs.readdirSync(camDir)) {
      if (!f.endsWith('.mkv')) continue;
      const fullPath = path.join(camDir, f);
      try {
        const st = fs.statSync(fullPath);
        files.push({ fullPath, mtimeMs: st.mtimeMs, size: st.size });
      } catch {}
    }
  }
  return files.sort((a, b) => a.mtimeMs - b.mtimeMs);
}

function cleanupOldExports(exportDir, retentionMs) {
  if (!fs.existsSync(exportDir)) return;
  const now = Date.now();
  let removed = 0;

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fp = path.join(dir, entry.name);
      try {
        if (entry.isDirectory()) {
          walk(fp);
          if (fs.readdirSync(fp).length === 0) {
            fs.rmdirSync(fp);
          }
          continue;
        }
        const st = fs.statSync(fp);
        if (entry.name.endsWith('.mp4') && (now - st.mtimeMs > retentionMs)) {
          fs.unlinkSync(fp);
          removed++;
        } else if (/^(concat|wm)_.*\.txt$/.test(entry.name) && (now - st.mtimeMs > SAFE_AGE_MS)) {
          fs.unlinkSync(fp);
        }
      } catch (e) {
        console.warn('[Cleanup v10] Gagal proses export lama:', fp, e.message);
      }
    }
  }

  walk(exportDir);
  if (removed > 0) console.log(`[Cleanup v10] Hapus ${removed} klip MP4 export lama di ${exportDir}`);
}

function cleanupExportsByDiskQuota(exportDir, maxRatio, tgtRatio) {
  if (!fs.existsSync(exportDir)) return;
  let usage = getUsageRatio(exportDir);
  if (usage < maxRatio) return;

  const now = Date.now();
  const mp4Files = [];
  function collect(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fp = path.join(dir, entry.name);
      try {
        if (entry.isDirectory()) {
          collect(fp);
        } else if (entry.name.endsWith('.mp4')) {
          const st = fs.statSync(fp);
          mp4Files.push({ fullPath: fp, mtimeMs: st.mtimeMs });
        }
      } catch { }
    }
  }
  collect(exportDir);
  mp4Files.sort((a, b) => a.mtimeMs - b.mtimeMs);

  let deleted = 0;
  for (const f of mp4Files) {
    if (now - f.mtimeMs < SAFE_AGE_MS) continue;
    try {
      fs.unlinkSync(f.fullPath);
      deleted++;
    } catch (e) {
      console.error('[Cleanup v10] Gagal hapus export saat kuota penuh:', f.fullPath, e.message);
    }
    usage = getUsageRatio(exportDir);
    if (usage <= tgtRatio) break;
  }
  if (deleted > 0) {
    console.log(`[Cleanup v10] Drive export penuh -> hapus ${deleted} MP4 lama. Terpakai: ${(usage * 100).toFixed(1)}%`);
  }
}

function runDailyBackup() {
  try {
    const dayKey = formatDateFolder();
    const todayDir = path.join(BACKUP_DIR, dayKey);
    if (fs.existsSync(todayDir)) return;
    fs.mkdirSync(todayDir, { recursive: true });
    const dbSrc = path.join(DATA_DIR, 'packtrack.db');
    if (fs.existsSync(dbSrc)) {
      const dbDst = path.join(todayDir, 'packtrack.db');
      let backedUp = false;
      try {
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(dbSrc);
        db.exec('PRAGMA busy_timeout = 5000;');
        db.exec(`VACUUM INTO '${dbDst.replace(/'/g, "''")}'`);
        db.close();
        backedUp = true;
      } catch (sqlErr) {
        console.warn('[Cleanup v10] VACUUM INTO gagal, fallback copyFileSync:', sqlErr.message);
      }
      if (!backedUp) {
        try { fs.copyFileSync(dbSrc, dbDst); } catch (e) {
          console.error('[Cleanup v10] Gagal backup packtrack.db:', e.message);
        }
      }
    }
    for (const src of [
      path.join(DATA_DIR, 'packtrack_scans.json'),
      SETTINGS_PATH,
      CONFIG_PATH
    ]) {
      if (fs.existsSync(src)) {
        try { fs.copyFileSync(src, path.join(todayDir, path.basename(src))); } catch (e) {
          console.error('[Cleanup v10] Gagal backup file:', src, e.message);
        }
      }
    }
    // Keep only the 7 most recent daily backups
    const dirs = fs.readdirSync(BACKUP_DIR, { withFileTypes: true })
      .filter(e => e.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(e.name))
      .map(e => e.name)
      .sort();
    while (dirs.length > 7) {
      const oldest = dirs.shift();
      try { fs.rmSync(path.join(BACKUP_DIR, oldest), { recursive: true, force: true }); } catch {}
    }
    console.log(`[Cleanup v10] Backup harian tersimpan: ${todayDir}`);
  } catch (err) {
    console.error('[Cleanup v10] Gagal backup harian:', err.message);
  }
}

function runCleanup() {
  try {
    const { recordRoot, exportDir, expRetentionMs, maxRatio, tgtRatio } = loadCleanupConfig();
    cleanupOldExports(exportDir, expRetentionMs);
    const recRootDrive = path.parse(path.resolve(recordRoot)).root.toLowerCase();
    const expRootDrive = path.parse(path.resolve(exportDir)).root.toLowerCase();
    if (recRootDrive !== expRootDrive) {
      cleanupExportsByDiskQuota(exportDir, maxRatio, tgtRatio);
    }
    runDailyBackup();
    if (!fs.existsSync(recordRoot)) {
      console.log('[Cleanup v10] Folder rekaman belum ada:', recordRoot);
      return;
    }
    let usage = getUsageRatio(recordRoot);
    console.log(`[Cleanup v10] ${recordRoot} terpakai: ${(usage * 100).toFixed(1)}% (batas ${(maxRatio * 100).toFixed(0)}%)`);
    if (usage < maxRatio) return;

    const now = Date.now();
    const files = listAllRecordings(recordRoot);
    let deleted = 0;

    for (const f of files) {
      if (now - f.mtimeMs < SAFE_AGE_MS) continue;
      try {
        fs.unlinkSync(f.fullPath);
        deleted++;
      } catch (e) {
        console.error('[Cleanup v10] Gagal hapus:', f.fullPath, e.message);
      }
      usage = getUsageRatio(recordRoot);
      if (usage <= tgtRatio) break;
    }
    console.log(`[Cleanup v10] Hapus ${deleted} file lama. Terpakai kini: ${(usage * 100).toFixed(1)}%`);
    if (usage >= maxRatio && deleted === 0) {
      console.warn(`[Cleanup v10] PERINGATAN: Disk masih ${(usage * 100).toFixed(1)}% namun tidak ada file .mkv > 30 menit yang bisa dihapus (cek file non-PackTrack di drive ini).`);
      logWorkerEvent({
        level: 'WARN',
        source: 'cleanup',
        event_code: 'DISK_HIGH_NO_MKV',
        message: `Disk mencapai ${(usage * 100).toFixed(1)}% namun tidak ada file .mkv > 30 menit yang bisa dihapus.`,
        context: { recordRoot, usagePct: Number((usage * 100).toFixed(1)) }
      });
    }
  } catch (err) {
    console.error('[Cleanup v10] Error:', err.message);
    logWorkerEvent({
      level: 'ERROR',
      source: 'cleanup',
      event_code: 'CLEANUP_ERROR',
      message: `Error saat menjalankan cleanup: ${err.message}`,
      stack: err.stack || ''
    });
  }
}

runCleanup();
setInterval(runCleanup, 15 * 60 * 1000);
