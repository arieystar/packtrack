const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const { APP_VERSION } = require('./version');
const { writeFileAtomic } = require('./shared-logic');
const { logWorkerEvent } = require('./logger');
const CONFIG_PATH = path.join(__dirname, 'config', 'hid_scanners.json');
const CAMERAS_PATH = path.join(__dirname, 'config', 'cameras.json');

const DEFAULT_CONFIG = {
  server_url: 'http://127.0.0.1:3000',
  scan_mode: 'start',
  debounce_ms: 1500,
  devices: {}
};

function ensureConfig() {
  const dir = path.dirname(CONFIG_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(CONFIG_PATH)) {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2), 'utf8');
    console.log('[HIDBridge v10] File config baru dibuat:', CONFIG_PATH);
  }
}

let cachedCfg = null;
let cachedCfgTs = 0;
let cachedCams = null;
let cachedCamsTs = 0;

function loadConfig(force = false) {
  const now = Date.now();
  if (!force && cachedCfg && (now - cachedCfgTs) < 3000) return cachedCfg;
  ensureConfig();
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    cachedCfg = {
      server_url: String(raw.server_url || 'http://127.0.0.1:3000').replace(/\/+$/, ''),
      scan_mode: raw.scan_mode === 'end' ? 'end' : 'start',
      debounce_ms: Math.max(0, Number(raw.debounce_ms) || 1500),
      devices: raw.devices && typeof raw.devices === 'object' ? raw.devices : {}
    };
    cachedCfgTs = now;
    return cachedCfg;
  } catch (err) {
    console.error('[HIDBridge v10] Gagal baca config/hid_scanners.json:', err.message);
    return { ...DEFAULT_CONFIG, devices: {} };
  }
}

function saveConfig(cfg) {
  ensureConfig();
  writeFileAtomic(CONFIG_PATH, JSON.stringify(cfg, null, 2));
  cachedCfg = cfg;
  cachedCfgTs = Date.now();
}

function loadCameras(force = false) {
  const now = Date.now();
  if (!force && cachedCams && (now - cachedCamsTs) < 3000) return cachedCams;
  try {
    cachedCams = JSON.parse(fs.readFileSync(CAMERAS_PATH, 'utf8'));
    cachedCamsTs = now;
    return cachedCams;
  } catch {
    return [];
  }
}

function buildRawInputPsScript() {
  return `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$cs = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

public class RawHidReader : NativeWindow {
    private const int WM_INPUT = 0x00FF;
    private const int RIM_TYPEKEYBOARD = 1;
    private const int RID_INPUT = 0x10000003;
    private const int RIDI_DEVICENAME = 0x20000007;
    private const int RIDEV_INPUTSINK = 0x00000100;
    private const int RI_KEY_BREAK = 0x0001;

    [StructLayout(LayoutKind.Sequential)]
    struct RAWINPUTDEVICE {
        public ushort usUsagePage;
        public ushort usUsage;
        public int dwFlags;
        public IntPtr hwndTarget;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct RAWINPUTHEADER {
        public int dwType;
        public int dwSize;
        public IntPtr hDevice;
        public IntPtr wParam;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct RAWKEYBOARD {
        public ushort MakeCode;
        public ushort Flags;
        public ushort Reserved;
        public ushort VKey;
        public uint Message;
        public uint ExtraInformation;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct RAWINPUT {
        public RAWINPUTHEADER header;
        public RAWKEYBOARD keyboard;
    }

    [DllImport("user32.dll", SetLastError = true)]
    static extern bool RegisterRawInputDevices(RAWINPUTDEVICE[] pRawInputDevices, uint uiNumDevices, uint cbSize);

    [DllImport("user32.dll", SetLastError = true)]
    static extern uint GetRawInputData(IntPtr hRawInput, uint uiCommand, IntPtr pData, ref uint pcbSize, uint cbSizeHeader);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern uint GetRawInputDeviceInfo(IntPtr hDevice, uint uiCommand, StringBuilder pData, ref uint pcbSize);

    [DllImport("user32.dll")]
    static extern int ToUnicode(uint wVirtKey, uint wScanCode, byte[] lpKeyState, [Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pwszBuff, int cchBuff, uint wFlags);

    [DllImport("user32.dll")]
    static extern short GetKeyState(int nVirtKey);

    private class DevState {
        public StringBuilder Buffer = new StringBuilder();
        public bool ShiftDown = false;
        public long LastKeyMs = 0;
    }

    private readonly Dictionary<IntPtr, string> _deviceNames = new Dictionary<IntPtr, string>();
    private readonly Dictionary<string, DevState> _states = new Dictionary<string, DevState>();

    public RawHidReader() {
        CreateParams cp = new CreateParams();
        this.CreateHandle(cp);

        RAWINPUTDEVICE[] rid = new RAWINPUTDEVICE[1];
        rid[0].usUsagePage = 0x01; // Generic Desktop Controls
        rid[0].usUsage = 0x06;     // Keyboard
        rid[0].dwFlags = RIDEV_INPUTSINK;
        rid[0].hwndTarget = this.Handle;

        if (!RegisterRawInputDevices(rid, 1, (uint)Marshal.SizeOf(typeof(RAWINPUTDEVICE)))) {
            throw new Exception("RegisterRawInputDevices failed: " + Marshal.GetLastWin32Error());
        }
        EmitJson("{\\"type\\":\\"ready\\"}");
    }

    private string GetDeviceName(IntPtr hDevice) {
        if (hDevice == IntPtr.Zero) return "UNKNOWN";
        string cached;
        if (_deviceNames.TryGetValue(hDevice, out cached)) return cached;

        uint size = 0;
        GetRawInputDeviceInfo(hDevice, RIDI_DEVICENAME, null, ref size);
        string name = "DEV_" + hDevice.ToInt64();
        if (size > 0) {
            StringBuilder sb = new StringBuilder((int)size);
            if (GetRawInputDeviceInfo(hDevice, RIDI_DEVICENAME, sb, ref size) != uint.MaxValue) {
                name = sb.ToString();
            }
        }
        _deviceNames[hDevice] = name;
        return name;
    }

    private static string EscapeJson(string s) {
        if (s == null) return "";
        return s.Replace("\\\\", "\\\\\\\\").Replace("\\"", "\\\\\\"").Replace("\\r", "").Replace("\\n", "");
    }

    private static void EmitJson(string json) {
        Console.Out.WriteLine(json);
        Console.Out.Flush();
    }

    protected override void WndProc(ref Message m) {
        if (m.Msg == WM_INPUT) {
            ProcessRawInput(m.LParam);
        }
        base.WndProc(ref m);
    }

    private void ProcessRawInput(IntPtr hRawInput) {
        uint dwSize = 0;
        uint headerSize = (uint)Marshal.SizeOf(typeof(RAWINPUTHEADER));
        GetRawInputData(hRawInput, RID_INPUT, IntPtr.Zero, ref dwSize, headerSize);
        if (dwSize == 0) return;

        IntPtr buffer = Marshal.AllocHGlobal((int)dwSize);
        try {
            if (GetRawInputData(hRawInput, RID_INPUT, buffer, ref dwSize, headerSize) != dwSize) return;
            RAWINPUT raw = (RAWINPUT)Marshal.PtrToStructure(buffer, typeof(RAWINPUT));
            if (raw.header.dwType != RIM_TYPEKEYBOARD) return;

            string devName = GetDeviceName(raw.header.hDevice);
            DevState st;
            if (!_states.TryGetValue(devName, out st)) {
                st = new DevState();
                _states[devName] = st;
            }

            bool isBreak = (raw.keyboard.Flags & RI_KEY_BREAK) != 0;
            ushort vk = raw.keyboard.VKey;

            // Track Shift key state
            if (vk == 0x10 || vk == 0xA0 || vk == 0xA1) {
                st.ShiftDown = !isBreak;
                return;
            }
            if (isBreak) return;

            long nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            if (st.LastKeyMs > 0 && (nowMs - st.LastKeyMs) > 3000) {
                st.Buffer.Clear();
            }
            st.LastKeyMs = nowMs;

            if (vk == 0x0D) { // VK_RETURN
                string text = st.Buffer.ToString().Trim();
                st.Buffer.Clear();
                if (text.Length > 0) {
                    EmitJson("{\\"type\\":\\"scan\\",\\"deviceId\\":\\"" + EscapeJson(devName) + "\\",\\"text\\":\\"" + EscapeJson(text) + "\\"}");
                }
                return;
            }

            byte[] keyState = new byte[256];
            if (st.ShiftDown) {
                keyState[0x10] = 0x80;
                keyState[0xA0] = 0x80;
            }
            if ((GetKeyState(0x14) & 1) != 0) {
                keyState[0x14] = 0x01;
            }
            StringBuilder charBuf = new StringBuilder(8);
            int rc = ToUnicode(vk, raw.keyboard.MakeCode, keyState, charBuf, charBuf.Capacity, 0);
            if (rc > 0) {
                for (int i = 0; i < rc; i++) {
                    char c = charBuf[i];
                    if (c >= 32 && c != 127) st.Buffer.Append(c);
                }
            }
        } finally {
            Marshal.FreeHGlobal(buffer);
        }
    }
}
'@

Add-Type -TypeDefinition $cs -ReferencedAssemblies System.Windows.Forms, System.Drawing
$reader = New-Object RawHidReader
[System.Windows.Forms.Application]::Run()
`;
}

async function fetchWithRetry(url, options, retries = 2) {
  let lastErr = null;
  for (let i = 0; i <= retries; i++) {
    try {
      return await fetch(url, options);
    } catch (err) {
      lastErr = err;
      if (i < retries) await new Promise(r => setTimeout(r, 800));
    }
  }
  throw lastErr;
}

function runHidBridge() {
  let worker = null;
  let shuttingDown = false;
  let currentCfg = loadConfig();
  const lastScanMap = new Map();
  const lastSeenSavedMap = new Map();

  function formatLokasi(meja, zona) {
    const m = String(meja || '').trim();
    const z = String(zona || '').trim();
    if (m && z) return `${m} · ${z}`;
    return m || z || '-';
  }

  async function handlePairBarcode(deviceId, rawCamId) {
    const cameras = loadCameras();
    const cam = cameras.find(c => String(c.id || '').toUpperCase() === rawCamId.toUpperCase());
    if (!cam) {
      console.warn(`[HID-PAIR GAGAL] Kamera "${rawCamId}" tidak ditemukan di config/cameras.json`);
      return;
    }
    if (cam.enabled === false) {
      console.warn(`[HID-PAIR DITOLAK] Pos "${cam.id}" sedang berstatus NONAKTIF di config/cameras.json`);
      return;
    }
    currentCfg = loadConfig(true);
    const nowIso = new Date().toISOString();
    currentCfg.devices[deviceId] = {
      cam_id: cam.id,
      paired_at: nowIso,
      last_seen: nowIso
    };
    saveConfig(currentCfg);
    const lok = formatLokasi(cam.meja, cam.zona);
    console.log(`[HID-PAIRED] Scanner (${deviceId.slice(-24)}) -> ${cam.id} (${lok})`);

    try {
      await fetchWithRetry(`${currentCfg.server_url}/api/hid/pair-event`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId, cam_id: cam.id })
      }, 1);
    } catch {}
  }

  async function handleScan(msg) {
    const deviceId = String(msg.deviceId || '').trim();
    const rawText = String(msg.text || '').replace(/[\x00-\x1F\x7F]/g, '').trim();
    if (!deviceId || !rawText) return;

    // 1. Cek apakah ini barcode PAIRING (format: PAIR|CAM-01)
    const pairMatch = rawText.match(/^PAIR\|([A-Za-z0-9_-]+)$/i);
    if (pairMatch) {
      await handlePairBarcode(deviceId, pairMatch[1].trim());
      return;
    }

    // 2. Cek apakah device sudah di-pair (keyboard admin biasa tidak pernah di-pair, jadi otomatis diabaikan)
    currentCfg = loadConfig(true);
    const binding = currentCfg.devices[deviceId];
    if (!binding || !binding.cam_id) {
      return;
    }

    const camId = String(binding.cam_id).trim();
    let resi = rawText;

    // Jika scanner masih membawa prefix kamera (misal C01|), bersihkan otomatis
    const cameras = loadCameras();
    const cam = cameras.find(c => c.id === camId);
    if (cam && cam.prefix && resi.toUpperCase().startsWith(cam.prefix.toUpperCase())) {
      resi = resi.slice(cam.prefix.length).trim();
    }
    if (!resi) return;

    const now = Date.now();
    const prev = lastScanMap.get(camId);
    if (prev && prev.resi === resi && (now - prev.ts) < currentCfg.debounce_ms) {
      console.log(`[SKIP] Duplikat cepat diabaikan: ${resi} (${camId})`);
      return;
    }
    lastScanMap.set(camId, { resi, ts: now });

    // Update last_seen (throttled max 1x / 60 detik & re-read agar tidak menimpa unpair dari admin)
    const lastSaved = lastSeenSavedMap.get(deviceId) || 0;
    if ((now - lastSaved) >= 60000) {
      lastSeenSavedMap.set(deviceId, now);
      try {
        const freshCfg = loadConfig(true);
        if (freshCfg.devices && freshCfg.devices[deviceId]) {
          freshCfg.devices[deviceId].last_seen = new Date(now).toISOString();
          saveConfig(freshCfg);
        }
      } catch {}
    }

    try {
      const resp = await fetchWithRetry(`${currentCfg.server_url}/api/scan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          resi,
          cam_id: camId,
          scan_mode: currentCfg.scan_mode
        })
      }, 2);
      const data = await resp.json();
      const lok = formatLokasi(data.meja, data.zona);
      if (data.ok && data.armed_repack) {
        console.log(`[REPACK-SIAP] HID -> ${data.cam_id} (${lok}) | ${data.message}`);
      } else if (data.ok && data.ignored) {
        console.log(`[DEBOUNCE] HID -> ${data.cam_id} (${lok}) | ${data.message}`);
      } else if (data.ok && data.repacked) {
        console.log(`[REPACK-OK] HID -> ${data.cam_id} (${lok}) | Resi: ${data.resi} @ ${data.time}`);
      } else if (data.ok) {
        console.log(`[OK] HID -> ${data.cam_id} (${lok}) | Resi: ${data.resi} @ ${data.time}`);
      } else if (data.duplicate) {
        console.warn(`[DUPLIKAT!] HID -> ${camId} | ${data.error}`);
      } else {
        console.error(`[GAGAL] HID -> ${camId} | ${data.error}`);
      }
    } catch (err) {
      console.error(`[ERROR] Gagal kirim ke ${currentCfg.server_url}/api/scan:`, err.message);
      logWorkerEvent({
        level: 'ERROR',
        source: 'hid-bridge',
        event_code: 'BRIDGE_SERVER_UNREACHABLE',
        message: `Gagal kirim scan HID ke server: ${err.message}`,
        context: { camId, serverUrl: currentCfg.server_url }
      });
    }
  }

  function startWorker() {
    if (shuttingDown) return;
    currentCfg = loadConfig(true);
    const pairedCount = Object.keys(currentCfg.devices || {}).length;
    console.log(`[HIDBridge v10] Listener Windows Raw Input aktif (${pairedCount} scanner ter-pair) -> ${currentCfg.server_url}`);

    const psScript = buildRawInputPsScript();
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    const proc = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-EncodedCommand', encoded], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    worker = proc;

    let outBuf = '';
    proc.stdout.on('data', chunk => {
      outBuf += chunk.toString('utf8');
      const lines = outBuf.split(/\r?\n/);
      outBuf = lines.pop() || '';
      for (const line of lines) {
        const clean = line.trim();
        if (!clean) continue;
        try {
          const msg = JSON.parse(clean);
          if (msg.type === 'ready') {
            console.log('[HIDBridge v10] Siap menerima scan USB HID (tanpa mode COM). Scan PAIR|CAM-xx untuk pairing.');
          } else if (msg.type === 'scan') {
            handleScan(msg);
          }
        } catch {
          console.log('[HID-PS]', clean);
        }
      }
    });

    proc.stderr.on('data', chunk => {
      const err = chunk.toString('utf8').trim();
      if (err) console.error('[HID-ERR]', err);
    });

    proc.on('close', code => {
      if (worker === proc) worker = null;
      if (shuttingDown) return;
      console.warn(`[HIDBridge v10] Worker berhenti (code=${code}). Restart dalam 3 detik...`);
      logWorkerEvent({
        level: 'WARN',
        source: 'hid-bridge',
        event_code: 'HID_WORKER_EXIT',
        message: `Worker PowerShell HID berhenti (code=${code}), restart otomatis.`,
        context: { code }
      });
      setTimeout(startWorker, 3000);
    });
  }

  function shutdown() {
    shuttingDown = true;
    if (worker) {
      try { worker.kill(); } catch {}
      worker = null;
    }
    setTimeout(() => process.exit(0), 400);
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  startWorker();
}

runHidBridge();
