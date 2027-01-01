const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { writeFileAtomic } = require('./shared-logic');

const LICENSE_FILE = path.join(__dirname, 'config', 'license.key');

// Tempel Public Key Ed25519 dari proyek packtrack-license-gen di sini.
// Selama kosong (''), mode pengaman belum mengunci aplikasi (aman untuk internal).
// Begitu diisi -----BEGIN PUBLIC KEY----- ... -----END PUBLIC KEY-----,
// PackTrack otomatis mewajibkan kode aktivasi yang cocok dengan Machine ID PC.
const PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAiBD+jccBylhvlnnyWX1SwB69+EOiTJD3eh58HKe5I1o=
-----END PUBLIC KEY-----`;

let cachedMachineId = '';

function readWindowsMachineGuid() {
  if (process.platform !== 'win32') return '';
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
      { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }
    );
    const m = out.match(/MachineGuid\s+REG_SZ\s+([^\r\n]+)/i);
    return m ? m[1].trim() : '';
  } catch {
    return '';
  }
}

function getFirstPhysicalMac() {
  const ifaces = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!Array.isArray(addrs)) continue;
    if (/(loopback|virtual|vmware|vbox|vethernet|tailscale|zerotier|wsl)/i.test(name)) continue;
    for (const a of addrs) {
      if (!a.internal && a.mac && a.mac !== '00:00:00:00:00:00') {
        return a.mac.toUpperCase();
      }
    }
  }
  return '';
}

function getMachineId() {
  if (cachedMachineId) return cachedMachineId;
  const guid = readWindowsMachineGuid();
  const mac = getFirstPhysicalMac();
  const raw = guid
    ? `WIN:${guid}|${os.arch()}`
    : `HOST:${os.hostname()}|${os.platform()}|${os.arch()}|${mac}`;
  const hex = crypto.createHash('sha256').update(raw).digest('hex').toUpperCase().slice(0, 12);
  cachedMachineId = `PT-${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}`;
  return cachedMachineId;
}

function verifyLicenseToken(rawToken) {
  const machineId = getMachineId();
  const hasFile = fs.existsSync(LICENSE_FILE);
  const pubKey = String(PUBLIC_KEY_PEM || '').trim();
  if (!pubKey) {
    return {
      ok: true,
      enforced: false,
      valid: true,
      demoMode: false,
      hasFile,
      status: 'UNCONFIGURED',
      reason: 'Public Key belum dipasang di license.js (mode internal bebas).',
      machineId,
      client: 'Internal',
      maxCams: 0,
      expiresAt: '',
      daysLeft: null
    };
  }

  const token = String(rawToken || '').trim();
  if (!token) {
    return {
      ok: false,
      enforced: true,
      valid: false,
      demoMode: true,
      hasFile,
      status: 'MISSING',
      reason: 'Kode aktivasi belum dimasukkan.',
      machineId,
      client: '',
      maxCams: 1,
      expiresAt: '',
      daysLeft: null
    };
  }

  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'PT1') {
    return {
      ok: false,
      enforced: true,
      valid: false,
      demoMode: true,
      hasFile,
      status: 'INVALID_FORMAT',
      reason: 'Format kode aktivasi tidak valid (harus diawali PT1.).',
      machineId,
      client: '',
      maxCams: 1,
      expiresAt: '',
      daysLeft: null
    };
  }

  const [, payloadB64, sigB64] = parts;
  let sigOk = false;
  try {
    const sigBuf = Buffer.from(sigB64, 'base64url');
    sigOk = crypto.verify(null, Buffer.from(payloadB64, 'utf8'), pubKey, sigBuf);
  } catch {
    sigOk = false;
  }
  if (!sigOk) {
    return {
      ok: false,
      enforced: true,
      valid: false,
      demoMode: true,
      hasFile,
      status: 'INVALID_SIGNATURE',
      reason: 'Tanda tangan kode aktivasi tidak valid atau kode telah diubah.',
      machineId,
      client: '',
      maxCams: 1,
      expiresAt: '',
      daysLeft: null
    };
  }

  let payload = null;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return {
      ok: false,
      enforced: true,
      valid: false,
      demoMode: true,
      hasFile,
      status: 'CORRUPT_PAYLOAD',
      reason: 'Isi kode aktivasi rusak.',
      machineId,
      client: '',
      maxCams: 1,
      expiresAt: '',
      daysLeft: null
    };
  }

  const tokenMid = String(payload.mid || '').trim().toUpperCase();
  if (!tokenMid || tokenMid !== machineId) {
    return {
      ok: false,
      enforced: true,
      valid: false,
      demoMode: true,
      hasFile,
      status: 'MACHINE_MISMATCH',
      reason: `Kode aktivasi ini untuk perangkat ${tokenMid || '?'}, bukan ${machineId}.`,
      machineId,
      client: String(payload.client || ''),
      maxCams: 1,
      expiresAt: String(payload.exp || ''),
      daysLeft: null
    };
  }

  const expStr = String(payload.exp || '').trim();
  let daysLeft = null;
  if (expStr) {
    const expMs = Date.parse(`${expStr}T23:59:59.999Z`);
    if (!Number.isFinite(expMs) || Date.now() > expMs) {
      return {
        ok: false,
        enforced: true,
        valid: false,
        demoMode: true,
        hasFile,
        status: 'EXPIRED',
        reason: `Lisensi kedaluwarsa pada ${expStr}.`,
        machineId,
        client: String(payload.client || ''),
        maxCams: 1,
        expiresAt: expStr,
        daysLeft: 0
      };
    }
    daysLeft = Math.max(0, Math.ceil((expMs - Date.now()) / 86400000));
  }

  return {
    ok: true,
    enforced: true,
    valid: true,
    demoMode: false,
    hasFile,
    status: 'ACTIVE',
    reason: expStr ? `Aktif s/d ${expStr}` : 'Aktif (Lifetime)',
    machineId,
    client: String(payload.client || 'Licensed'),
    maxCams: Math.max(0, Number(payload.max_cams) || 0),
    expiresAt: expStr,
    daysLeft
  };
}

function getLicenseStatus() {
  let raw = '';
  try {
    if (fs.existsSync(LICENSE_FILE)) {
      raw = fs.readFileSync(LICENSE_FILE, 'utf8').trim();
    }
  } catch { }
  return verifyLicenseToken(raw);
}

function saveLicenseToken(rawToken) {
  const token = String(rawToken || '').trim();
  const check = verifyLicenseToken(token);
  if (!check.valid) return check;
  writeFileAtomic(LICENSE_FILE, token + '\n');
  return { ...check, hasFile: true };
}

function clearLicenseToken() {
  try {
    if (fs.existsSync(LICENSE_FILE)) fs.unlinkSync(LICENSE_FILE);
  } catch {}
  return getLicenseStatus();
}

module.exports = {
  LICENSE_FILE,
  getMachineId,
  verifyLicenseToken,
  getLicenseStatus,
  saveLicenseToken,
  clearLicenseToken
};
