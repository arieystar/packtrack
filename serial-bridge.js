const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const { APP_VERSION } = require('./version');
const { logWorkerEvent } = require('./logger');
const CONFIG_PATH = path.join(__dirname, 'config', 'serial_scanners.json');

const DEFAULT_CONFIG = {
  server_url: 'http://127.0.0.1:3000',
  scan_mode: 'start',
  debounce_ms: 1500,
  scanners: [
    {
      port: 'COM3',
      baud: 9600,
      cam_id: 'CAM-01',
      label: 'Meja 1 - Zona A',
      enabled: true
    }
  ]
};

function ensureConfig() {
  const dir = path.dirname(CONFIG_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(CONFIG_PATH)) {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2), 'utf8');
    console.log('[SerialBridge v10] File config baru dibuat:', CONFIG_PATH);
  }
}

function loadConfig() {
  ensureConfig();
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return {
      server_url: String(raw.server_url || 'http://127.0.0.1:3000').replace(/\/+$/, ''),
      scan_mode: raw.scan_mode === 'end' ? 'end' : 'start',
      debounce_ms: Math.max(0, Number(raw.debounce_ms) || 1500),
      scanners: Array.isArray(raw.scanners) ? raw.scanners : []
    };
  } catch (err) {
    console.error('[SerialBridge v10] Gagal baca config/serial_scanners.json:', err.message);
    return { ...DEFAULT_CONFIG, scanners: [] };
  }
}

// Mode cek daftar port COM: node serial-bridge.js --list
if (process.argv.includes('--list')) {
  const listPs = `
$ErrorActionPreference = 'SilentlyContinue'
$names = [System.IO.Ports.SerialPort]::GetPortNames() | Sort-Object
$pnp = Get-CimInstance Win32_PnPEntity | Where-Object { $_.Name -match '\\(COM\\d+\\)' }
Write-Output "=== Daftar Port COM Terdeteksi di Windows (SerialBridge v10) ==="
if (-not $names -and -not $pnp) {
  Write-Output "(Belum ada port COM terdeteksi. Pastikan scanner sudah di-scan mode USB COM / Bluetooth SPP.)"
  exit 0
}
foreach ($d in $pnp) {
  Write-Output (" - " + $d.Name)
}
$pnpText = ($pnp | ForEach-Object { $_.Name }) -join ' '
foreach ($n in $names) {
  if ($pnpText -notmatch ("\\(" + [regex]::Escape($n) + "\\)")) {
    Write-Output (" - " + $n + " (Serial Port)")
  }
}
`;
  const ps = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', listPs], {
    stdio: 'inherit'
  });
  ps.on('close', code => process.exit(code || 0));
} else {
  runBridge();
}

function buildPsWorkerScript(scanners) {
  const cfgB64 = Buffer.from(JSON.stringify(scanners), 'utf8').toString('base64');
  return `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$jsonStr = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${cfgB64}'))
$items = ConvertFrom-Json $jsonStr
if ($items -isnot [System.Array]) { $items = @($items) }

$entries = @()
foreach ($it in $items) {
  $entries += [PSCustomObject]@{
    PortName  = [string]$it.port
    BaudRate  = [int]($(if ($it.baud) { $it.baud } else { 9600 }))
    CamId     = [string]$it.cam_id
    Label     = [string]$it.label
    Serial    = $null
    Buffer    = ''
    LastRxMs  = 0L
    NextTryMs = 0L
    IsOpen    = $false
    LastState = ''
  }
}

function Emit-Json($obj) {
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
}

function Open-Entry($e, $nowMs) {
  if ($e.IsOpen -and $e.Serial -and $e.Serial.IsOpen) { return }
  if ($nowMs -lt $e.NextTryMs) { return }
  $e.NextTryMs = $nowMs + 5000
  try {
    if ($e.Serial) {
      try { $e.Serial.Dispose() } catch {}
      $e.Serial = $null
    }
    $sp = New-Object System.IO.Ports.SerialPort $e.PortName, $e.BaudRate, 'None', 8, 'One'
    $sp.ReadTimeout = 50
    $sp.DtrEnable = $true
    $sp.RtsEnable = $true
    $sp.Encoding = [System.Text.Encoding]::ASCII
    $sp.Open()
    $e.Serial = $sp
    $e.IsOpen = $true
    $e.Buffer = ''
    $e.LastState = 'OPEN'
    Emit-Json @{ type = 'status'; status = 'OPEN'; port = $e.PortName; cam_id = $e.CamId; label = $e.Label }
  } catch {
    $e.IsOpen = $false
    $errMsg = $_.Exception.Message
    if ($e.LastState -ne ('WAIT:' + $errMsg)) {
      $e.LastState = 'WAIT:' + $errMsg
      Emit-Json @{ type = 'status'; status = 'WAIT'; port = $e.PortName; cam_id = $e.CamId; error = $errMsg }
    }
  }
}

try {
  while ($true) {
    $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    foreach ($e in $entries) {
      if (-not $e.IsOpen -or -not $e.Serial -or -not $e.Serial.IsOpen) {
        Open-Entry $e $nowMs
        continue
      }
      try {
        if ($e.Serial.BytesToRead -gt 0) {
          $chunk = $e.Serial.ReadExisting()
          if ($chunk) {
            $e.Buffer += $chunk
            $e.LastRxMs = $nowMs
          }
        }
        while ($e.Buffer -match '[\\r\\n]') {
          $parts = $e.Buffer -split '[\\r\\n]+', 2
          $code = $parts[0].Trim()
          $e.Buffer = if ($parts.Length -gt 1) { $parts[1] } else { '' }
          if ($code.Length -gt 0) {
            Emit-Json @{ type = 'scan'; port = $e.PortName; cam_id = $e.CamId; resi = $code }
          }
        }
        # Fallback jika scanner mematikan akhiran Enter (CR/LF): flush otomatis setelah jeda 180ms
        if ($e.Buffer.Length -gt 0 -and ($nowMs - $e.LastRxMs) -ge 180) {
          $code = $e.Buffer.Trim()
          $e.Buffer = ''
          if ($code.Length -gt 0) {
            Emit-Json @{ type = 'scan'; port = $e.PortName; cam_id = $e.CamId; resi = $code }
          }
        }
      } catch {
        $e.IsOpen = $false
        try { $e.Serial.Close() } catch {}
        try { $e.Serial.Dispose() } catch {}
        $e.Serial = $null
        $e.NextTryMs = $nowMs + 5000
        $e.LastState = 'CLOSED'
        Emit-Json @{ type = 'status'; status = 'CLOSED'; port = $e.PortName; cam_id = $e.CamId; error = $_.Exception.Message }
      }
    }
    Start-Sleep -Milliseconds 30
  }
} finally {
  foreach ($e in $entries) {
    if ($e.Serial) {
      try { $e.Serial.Close() } catch {}
      try { $e.Serial.Dispose() } catch {}
    }
  }
}
`;
}

function runBridge() {
  let worker = null;
  let activeSig = '';
  let shuttingDown = false;
  let reloading = false;
  let currentCfg = loadConfig();
  const lastScanMap = new Map();

  function formatLokasi(meja, zona) {
    const m = String(meja || '').trim();
    const z = String(zona || '').trim();
    if (m && z) return `${m} · ${z}`;
    return m || z || '-';
  }

  async function forwardScan(msg) {
    const resi = String(msg.resi || '').replace(/[\x00-\x1F\x7F]/g, '').trim();
    const camId = String(msg.cam_id || '').trim();
    if (!resi || !camId) return;

    const now = Date.now();
    const prev = lastScanMap.get(camId);
    if (prev && prev.resi === resi && (now - prev.ts) < currentCfg.debounce_ms) {
      console.log(`[SKIP] Duplikat cepat diabaikan: ${resi} (${camId})`);
      return;
    }
    lastScanMap.set(camId, { resi, ts: now });

    try {
      const resp = await fetch(`${currentCfg.server_url}/api/scan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          resi,
          cam_id: camId,
          scan_mode: currentCfg.scan_mode
        })
      });
      const data = await resp.json();
      const lok = formatLokasi(data.meja, data.zona);
      if (data.ok && data.armed_repack) {
        console.log(`[REPACK-SIAP] ${msg.port} -> ${data.cam_id} (${lok}) | ${data.message}`);
      } else if (data.ok && data.ignored) {
        console.log(`[DEBOUNCE] ${msg.port} -> ${data.cam_id} (${lok}) | ${data.message}`);
      } else if (data.ok && data.repacked) {
        const vTag = (data.record_cam && data.record_cam !== data.cam_id) ? ` [vid: ${data.record_cam}]` : '';
        console.log(`[REPACK-OK] ${msg.port} -> ${data.cam_id}${vTag} (${lok}) | Resi: ${data.resi} @ ${data.time}`);
      } else if (data.ok) {
        const vTag = (data.record_cam && data.record_cam !== data.cam_id) ? ` [vid: ${data.record_cam}]` : '';
        console.log(`[OK] ${msg.port} -> ${data.cam_id}${vTag} (${lok}) | Resi: ${data.resi} @ ${data.time}`);
      } else if (data.duplicate) {
        console.warn(`[DUPLIKAT!] ${msg.port} -> ${camId} | ${data.error}`);
      } else {
        console.error(`[GAGAL] ${msg.port} -> ${camId} | ${data.error}`);
      }
    } catch (err) {
      console.error(`[ERROR] Tidak bisa kirim ke ${currentCfg.server_url}/api/scan:`, err.message);
      logWorkerEvent({
        level: 'ERROR',
        source: 'serial-bridge',
        event_code: 'BRIDGE_SERVER_UNREACHABLE',
        message: `Gagal kirim scan Serial ke server: ${err.message}`,
        context: { camId, port: msg.port, serverUrl: currentCfg.server_url }
      });
    }
  }

  function stopWorker() {
    if (!worker) return;
    try { worker.kill(); } catch {}
    worker = null;
  }

  function startWorker() {
    if (shuttingDown) return;
    currentCfg = loadConfig();
    const activeScanners = currentCfg.scanners.filter(s => s.enabled !== false && s.port && s.cam_id);
    activeSig = JSON.stringify({
      server_url: currentCfg.server_url,
      scan_mode: currentCfg.scan_mode,
      scanners: activeScanners
    });

    if (activeScanners.length === 0) {
      console.warn('[SerialBridge v10] Belum ada scanner aktif di config/serial_scanners.json. Menunggu perubahan config...');
      return;
    }

    console.log(`[SerialBridge v10] Membuka ${activeScanners.length} port COM (mode SOP: ${currentCfg.scan_mode}) -> ${currentCfg.server_url}`);
    const psScript = buildPsWorkerScript(activeScanners);
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');

    const proc = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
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
          if (msg.type === 'scan') {
            forwardScan(msg);
          } else if (msg.type === 'status') {
            if (msg.status === 'OPEN') {
              console.log(`[READY] ${msg.port} terhubung -> ${msg.cam_id} (${msg.label || ''})`);
            } else {
              console.warn(`[${msg.status}] ${msg.port} (${msg.cam_id}): ${msg.error || 'Menunggu perangkat...'}`);
            }
          }
        } catch {
          console.log('[PS]', clean);
        }
      }
    });

    proc.stderr.on('data', chunk => {
      const err = chunk.toString('utf8').trim();
      if (err) console.error('[PS-ERR]', err);
    });

    proc.on('close', code => {
      if (worker === proc) worker = null;
      if (shuttingDown || reloading) return;
      console.warn(`[SerialBridge v10] Worker berhenti (code=${code}). Restart dalam 3 detik...`);
      setTimeout(startWorker, 3000);
    });
  }

  function watchConfig() {
    if (shuttingDown || reloading) return;
    const next = loadConfig();
    const activeScanners = next.scanners.filter(s => s.enabled !== false && s.port && s.cam_id);
    const nextSig = JSON.stringify({
      server_url: next.server_url,
      scan_mode: next.scan_mode,
      scanners: activeScanners
    });
    if (nextSig !== activeSig) {
      console.log('[SerialBridge v10] Perubahan config/serial_scanners.json terdeteksi! Reload port COM...');
      reloading = true;
      stopWorker();
      setTimeout(() => {
        reloading = false;
        startWorker();
      }, 1200);
    }
  }

  function shutdown() {
    shuttingDown = true;
    stopWorker();
    setTimeout(() => process.exit(0), 500);
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  startWorker();
  setInterval(watchConfig, 5000);
}
