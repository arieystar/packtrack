const fs = require('fs');
const path = require('path');
const { maskRtspUrl } = require('./shared-logic');

const LOGS_DIR = path.join(__dirname, 'logs');
const WORKER_LOG_PATH = path.join(LOGS_DIR, 'worker-events.jsonl');
const CRITICAL_LOG_PATH = path.join(LOGS_DIR, 'critical-errors.log');
const MAX_LOG_FILE_BYTES = 5 * 1024 * 1024; // 5 MB rotation

const VALID_LEVELS = new Set(['CRITICAL', 'ERROR', 'WARN', 'INFO']);

function maskSensitiveData(input) {
  if (input === null || input === undefined) return '';
  let str = typeof input === 'string' ? input : JSON.stringify(input);
  str = maskRtspUrl(str);
  // Mask PINs, passwords, session tokens
  str = str.replace(/("(?:admin_pin|pin|password|pass|token|pt_admin_sess|x-admin-pin)"\s*:\s*)"[^"]*"/gi, '$1"***"');
  str = str.replace(/(pt_admin_sess=)[^;\s]+/gi, '$1***');
  return str;
}

function rotateIfNeeded(filePath) {
  try {
    if (!fs.existsSync(filePath)) return;
    const st = fs.statSync(filePath);
    if (st.size >= MAX_LOG_FILE_BYTES) {
      const prevPath = filePath + '.prev';
      try { if (fs.existsSync(prevPath)) fs.unlinkSync(prevPath); } catch { }
      fs.renameSync(filePath, prevPath);
    }
  } catch { }
}

function normalizeLevel(level) {
  const up = String(level || 'INFO').toUpperCase().trim();
  return VALID_LEVELS.has(up) ? up : 'INFO';
}

function buildLogEntry({ level = 'INFO', source = 'system', event_code = 'GENERAL', message = '', context = null, stack = '' }) {
  const cleanCtx = context !== null && context !== undefined
    ? maskSensitiveData(typeof context === 'string' ? context : JSON.stringify(context)).slice(0, 4000)
    : '';
  return {
    timestamp_ms: Date.now(),
    level: normalizeLevel(level),
    source: String(source || 'system').trim().slice(0, 48),
    event_code: String(event_code || 'GENERAL').trim().slice(0, 64),
    message: maskSensitiveData(String(message || '')).slice(0, 1000),
    context: cleanCtx,
    stack_trace: maskSensitiveData(String(stack || '')).slice(0, 4000)
  };
}

/**
 * Menulis log terstruktur dari proses worker (recorder, cleanup, hid-bridge, serial-bridge)
 * ke logs/worker-events.jsonl agar tidak bentrok kunci SQLite antar proses.
 */
function logWorkerEvent(payload) {
  try {
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    rotateIfNeeded(WORKER_LOG_PATH);
    const entry = buildLogEntry(payload);
    fs.appendFileSync(WORKER_LOG_PATH, JSON.stringify(entry) + '\n', 'utf8');
    if (entry.level === 'CRITICAL' || entry.level === 'ERROR') {
      rotateIfNeeded(CRITICAL_LOG_PATH);
      const ts = new Date(entry.timestamp_ms).toISOString();
      fs.appendFileSync(CRITICAL_LOG_PATH, `[${ts}] [${entry.level}] [${entry.source}] [${entry.event_code}] ${entry.message}\n`, 'utf8');
    }
    return entry;
  } catch {
    return null;
  }
}

module.exports = {
  LOGS_DIR,
  WORKER_LOG_PATH,
  CRITICAL_LOG_PATH,
  maskSensitiveData,
  normalizeLevel,
  buildLogEntry,
  logWorkerEvent,
  rotateIfNeeded
};
