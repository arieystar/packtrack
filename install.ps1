param(
  [switch]$UiWindow,
  [switch]$AutoUpdate,
  [string]$TargetDir = ''
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$RepoOwner = 'arieystar'
$RepoName = 'packtrack'
$Branch = 'main'
$RawScript = "https://raw.githubusercontent.com/$RepoOwner/$RepoName/$Branch/install.ps1"
$ZipUrl = "https://github.com/$RepoOwner/$RepoName/archive/refs/heads/$Branch.zip"

function Show-Bar([int]$Pct, [string]$Text) {
  $Pct = [Math]::Max(0, [Math]::Min(100, $Pct))
  Write-Progress -Activity 'PackTrack VMS v10 - Installer & Updater' -Status $Text -PercentComplete $Pct
  if ($Pct -ge 100) {
    Write-Progress -Activity 'PackTrack VMS v10 - Installer & Updater' -Completed
    Write-Host ("  [OK] {0}" -f $Text) -ForegroundColor Green
  }
  else {
    Write-Host ("  [->] {0}" -f $Text) -ForegroundColor Cyan
  }
}

function Get-FileWithProgress([string]$Url, [string]$OutFile, [string]$Label) {
  for ($try = 1; $try -le 3; $try++) {
    $resp = $null
    $inStream = $null
    $outStream = $null
    try {
      $req = [System.Net.HttpWebRequest]::Create($Url)
      $req.UserAgent = 'PackTrack-Installer'
      $req.Timeout = 15000
      $req.ReadWriteTimeout = 15000
      $resp = $req.GetResponse()
      $total = $resp.ContentLength
      $inStream = $resp.GetResponseStream()
      $outStream = [System.IO.File]::Create($OutFile)
      $buf = New-Object byte[] 32768
      $readTotal = 0L
      $lastTick = [Environment]::TickCount
      while (($n = $inStream.Read($buf, 0, $buf.Length)) -gt 0) {
        $outStream.Write($buf, 0, $n)
        $readTotal += $n
        $now = [Environment]::TickCount
        if (($now - $lastTick) -ge 120) {
          $lastTick = $now
          $mb = ($readTotal / 1MB).ToString('0.00')
          if ($total -gt 0) {
            $pct = [int][Math]::Min(100, ($readTotal * 100) / $total)
            $totMb = ($total / 1MB).ToString('0.00')
            $fill = [int][Math]::Round(($pct / 100) * 20)
            $bar = ('#' * $fill) + ('-' * (20 - $fill))
            Write-Host ("`r  [{0}] {1,3}%  {2} ({3}/{4} MB)   " -f $bar, $pct, $Label, $mb, $totMb) -NoNewline -ForegroundColor Yellow
          }
          else {
            Write-Host ("`r  [mengunduh...]  {0} ({1} MB diterima)   " -f $Label, $mb) -NoNewline -ForegroundColor Yellow
          }
        }
      }
      $mbFinal = ($readTotal / 1MB).ToString('0.00')
      Write-Host ("`r  [####################] 100%  {0} ({1} MB)          " -f $Label, $mbFinal) -ForegroundColor Green
      return
    }
    catch {
      if ($try -eq 3) { throw }
      Write-Host ""
      Write-Host "  [!] Koneksi/unduhan terputus (percobaan $try/3), mencoba lagi..." -ForegroundColor Yellow
      Start-Sleep -Seconds 2
    }
    finally {
      if ($outStream) { $outStream.Dispose() }
      if ($inStream) { $inStream.Dispose() }
      if ($resp) { $resp.Dispose() }
    }
  }
}

# Selalu buka di jendela PowerShell baru (Administrator) agar tampilan rapi & tidak mengotori terminal asal
if (-not $UiWindow) {
  $Runner = Join-Path $env:TEMP 'packtrack_runner.ps1'
  $RawFallback = "https://github.com/$RepoOwner/$RepoName/raw/$Branch/install.ps1"
  $ok = $false
  foreach ($u in @($RawScript, $RawFallback)) {
    for ($try = 1; $try -le 2; $try++) {
      try {
        Invoke-WebRequest -Uri $u -OutFile $Runner -UseBasicParsing
        $ok = $true
        break
      }
      catch {
        Start-Sleep -Seconds 1
      }
    }
    if ($ok) { break }
  }
  if (-not $ok) { throw "Gagal mengunduh installer dari GitHub (cek DNS/internet)." }
  $isAutoUpd = $AutoUpdate -or ($env:PACKTRACK_ACTION -eq 'update')
  $tgtArg = if ($TargetDir) { $TargetDir } elseif ($env:PACKTRACK_DIR) { $env:PACKTRACK_DIR } else { '' }
  $argList = "-NoProfile -ExecutionPolicy Bypass -File `"$Runner`" -UiWindow"
  if ($isAutoUpd) { $argList += " -AutoUpdate" }
  if ($tgtArg) { $argList += " -TargetDir `"$tgtArg`"" }
  Start-Process powershell.exe -Verb RunAs -ArgumentList $argList
  return
}

$Host.UI.RawUI.WindowTitle = 'PackTrack VMS v10 - Installer & Manager'
try {
  try {
    $Host.UI.RawUI.BackgroundColor = 'Black'
    $Host.UI.RawUI.ForegroundColor = 'Gray'
  } catch {}
  Clear-Host

  Write-Host '============================================================' -ForegroundColor Cyan
  Write-Host '  PACKTRACK VMS v10 - ONLINE INSTALLER & UPDATER (GitHub)' -ForegroundColor Cyan
  Write-Host '============================================================' -ForegroundColor Cyan
  Write-Host ''

  # Pilih folder instalasi (default C:\packtrack, bisa diubah)
  $isAutoUpd = $AutoUpdate -or ($env:PACKTRACK_ACTION -eq 'update')
  $DefaultDir = if ($TargetDir) { $TargetDir } elseif ($env:PACKTRACK_DIR) { $env:PACKTRACK_DIR } else { 'C:\packtrack' }
  if ($isAutoUpd) {
    $InstallDir = $DefaultDir.Trim().Trim('"', "'").TrimEnd('\')
    Write-Host "  Mode Update Langsung: $InstallDir" -ForegroundColor Cyan
  }
  else {
    $InputDir = Read-Host "Folder instalasi [Tekan ENTER untuk $DefaultDir]"
    $InstallDir = if ([string]::IsNullOrWhiteSpace($InputDir)) { $DefaultDir } else { $InputDir.Trim().Trim('"', "'").TrimEnd('\') }
  }

  $DriveRoot = [System.IO.Path]::GetPathRoot($InstallDir)
  if (-not $DriveRoot -or -not (Test-Path $DriveRoot)) {
    Write-Host "[ERROR] Drive '$DriveRoot' tidak ditemukan atau belum siap di PC ini!" -ForegroundColor Red
    Read-Host 'Tekan ENTER untuk menutup'
    return
  }

  $IsInstalled = (Test-Path (Join-Path $InstallDir 'package.json')) -and (Test-Path (Join-Path $InstallDir 'node_modules'))
  if (-not $IsInstalled -and (Test-Path $InstallDir)) {
    $hasOther = (Get-ChildItem -Path $InstallDir -Force -ErrorAction SilentlyContinue | Measure-Object).Count -gt 0
    if ($hasOther -and -not (Test-Path (Join-Path $InstallDir 'server.js'))) {
      Write-Host "[PERHATIAN] Folder '$InstallDir' sudah berisi file lain." -ForegroundColor Yellow
      $sub = Join-Path $InstallDir 'packtrack'
      $ans = Read-Host "Install ke subfolder '$sub' agar terpisah aman? [Tekan ENTER = Ya / ketik N = tetap di $InstallDir]"
      if ($ans -ine 'N') { $InstallDir = $sub }
      $IsInstalled = (Test-Path (Join-Path $InstallDir 'package.json')) -and (Test-Path (Join-Path $InstallDir 'node_modules'))
    }
  }

  Write-Host ''
  if ($IsInstalled) {
    $curVerTxt = ''
    $vjPath = Join-Path $InstallDir 'version.json'
    if (Test-Path $vjPath) {
      try {
        $vj = Get-Content $vjPath -Raw | ConvertFrom-Json
        if ($vj.version) { $curVerTxt = " | $($vj.version)" + $(if ($vj.build) { " ($($vj.build))" } else { '' }) }
      }
      catch {}
    }
    Write-Host -NoNewline '  Status: '
    Write-Host ' SUDAH TERINSTALL ' -BackgroundColor DarkGreen -ForegroundColor White -NoNewline
    Write-Host "  ($InstallDir$curVerTxt)" -ForegroundColor Gray
    Write-Host ''
    if (-not $isAutoUpd) {
      Write-Host '  [1] Buka Menu PackTrack (Restart / Status / USB-COM / Uninstall)'
      Write-Host '  [2] Update Aplikasi ke versi terbaru dari GitHub (Config & Video aman)'
      Write-Host '  [0] Keluar'
      Write-Host ''
      $act = Read-Host 'Pilih [1/2/0] (Tekan ENTER untuk 1)'
      if ([string]::IsNullOrWhiteSpace($act) -or $act -eq '1') {
        $BatPath = Join-Path $InstallDir 'PACKTRACK.bat'
        if (Test-Path $BatPath) {
          Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', "`"$BatPath`"" -WorkingDirectory $InstallDir -Wait
          return
        }
        Write-Host '[!] PACKTRACK.bat tidak ditemukan, lanjut ke mode update...' -ForegroundColor Yellow
      }
      elseif ($act -eq '0') {
        return
      }
      elseif ($act -ne '2') {
        Write-Host '[!] Pilihan tidak valid.' -ForegroundColor Red
        Read-Host 'Tekan ENTER untuk menutup'
        return
      }
    }
  }
  else {
    Write-Host -NoNewline '  Status: '
    Write-Host ' BELUM TERINSTALL ' -BackgroundColor DarkRed -ForegroundColor White -NoNewline
    Write-Host "  (Target: $InstallDir)" -ForegroundColor Gray
    Write-Host ''
  }

  $TempZip = Join-Path $env:TEMP 'packtrack_github.zip'
  $TempExt = Join-Path $env:TEMP 'packtrack_github_ext'
  if (Test-Path $TempZip) { Remove-Item $TempZip -Force }
  if (Test-Path $TempExt) { Remove-Item $TempExt -Recurse -Force }

  Show-Bar 10 "Mengunduh paket dari GitHub ($RepoName)..."
  Get-FileWithProgress -Url $ZipUrl -OutFile $TempZip -Label 'packtrack-main.zip'

  Show-Bar 35 'Mengekstrak & memverifikasi arsip paket...'
  $zipHash = (Get-FileHash -Path $TempZip -Algorithm SHA256).Hash
  Write-Host "  [i] SHA256 paket: $zipHash" -ForegroundColor DarkGray
  Expand-Archive -Path $TempZip -DestinationPath $TempExt -Force
  $SrcRoot = (Get-ChildItem -Path $TempExt -Directory | Select-Object -First 1).FullName
  if (-not $SrcRoot -or -not (Test-Path (Join-Path $SrcRoot 'server.js')) -or -not (Test-Path (Join-Path $SrcRoot 'package.json'))) {
    throw 'Arsip ZIP tidak valid atau korup (server.js / package.json tidak ditemukan).'
  }

  if (-not (Test-Path $InstallDir)) {
    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
  }

  Show-Bar 55 'Menyalin file aplikasi...'
  if ($IsInstalled) {
    if (Get-Command pm2 -ErrorAction SilentlyContinue) {
      $prevEap = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      pm2 stop packtrack-server packtrack-recorder packtrack-cleanup packtrack-hid packtrack-serial *> $null
      $ErrorActionPreference = $prevEap
    }
    $CodeFiles = @('server.js', 'recorder.js', 'cleanup.js', 'serial-bridge.js', 'hid-bridge.js', 'camera-discovery.js', 'license.js', 'shared-logic.js', 'logger.js', 'version.js', 'package.json', 'package-lock.json', 'PACKTRACK.bat', 'README.txt')
    foreach ($f in $CodeFiles) {
      $src = Join-Path $SrcRoot $f
      if (Test-Path $src) {
        Write-Host "    -> $f" -ForegroundColor Gray
        $dst = Join-Path $InstallDir $f
        if ($f -ieq 'PACKTRACK.bat') {
          $batRaw = [System.IO.File]::ReadAllText($src, [System.Text.Encoding]::UTF8)
          $batCrlf = $batRaw -replace "`r?`n", "`r`n"
          [System.IO.File]::WriteAllText($dst, $batCrlf, [System.Text.UTF8Encoding]::new($false))
        }
        else {
          Copy-Item $src $dst -Force
        }
      }
    }
    $pubSrc = Join-Path $SrcRoot 'public'
    $pubDst = Join-Path $InstallDir 'public'
    if (Test-Path $pubSrc) {
      if (-not (Test-Path $pubDst)) { New-Item -ItemType Directory -Path $pubDst -Force | Out-Null }
      Write-Host "    -> public\" -ForegroundColor Gray
      Copy-Item "$pubSrc\*" $pubDst -Recurse -Force
    }
    $fontsSrc = Join-Path $SrcRoot 'fonts'
    $fontsDst = Join-Path $InstallDir 'fonts'
    if (Test-Path $fontsSrc) {
      if (-not (Test-Path $fontsDst)) { New-Item -ItemType Directory -Path $fontsDst -Force | Out-Null }
      Write-Host "    -> fonts\" -ForegroundColor Gray
      Copy-Item "$fontsSrc\*" $fontsDst -Recurse -Force
    }
    $mtxSrc = Join-Path $SrcRoot 'mediamtx'
    $mtxDst = Join-Path $InstallDir 'mediamtx'
    if (Test-Path $mtxSrc) {
      if (-not (Test-Path $mtxDst)) { New-Item -ItemType Directory -Path $mtxDst -Force | Out-Null }
      Get-ChildItem -Path $mtxSrc -Force | ForEach-Object {
        $target = Join-Path $mtxDst $_.Name
        if ($_.Name -ieq 'mediamtx.yml' -and (Test-Path $target)) {
          Write-Host "    -> mediamtx\mediamtx.yml (dilewati, config lokal dipertahankan)" -ForegroundColor DarkGray
        }
        else {
          Write-Host "    -> mediamtx\$($_.Name)" -ForegroundColor Gray
          Copy-Item $_.FullName $target -Recurse -Force
        }
      }
    }
  }
  else {
    Get-ChildItem -Path $SrcRoot -Force | ForEach-Object {
      Write-Host "    -> $($_.Name)" -ForegroundColor Gray
      Copy-Item $_.FullName $InstallDir -Recurse -Force
    }
  }

  Show-Bar 75 'Membersihkan file sementara...'
  if (-not (Test-Path (Join-Path $InstallDir '.git'))) {
    foreach ($unused in @('.gitignore', 'BUILD_RELEASE.bat', 'install.ps1')) {
      $p = Join-Path $InstallDir $unused
      if (Test-Path $p) { Remove-Item $p -Force -ErrorAction SilentlyContinue }
    }
  }
  Remove-Item $TempZip, $TempExt -Recurse -Force -ErrorAction SilentlyContinue

  # Tulis metadata build/commit ke version.json agar versi tampil lengkap di UI & log
  $BuildCode = (Get-Date -Format 'yyyyMMdd-HHmm')
  try {
    $ghApi = "https://api.github.com/repos/$RepoOwner/$RepoName/commits/$Branch"
    $ghInfo = Invoke-RestMethod -Uri $ghApi -Headers @{ 'User-Agent' = 'PackTrack-Installer' } -TimeoutSec 5
    if ($ghInfo -and $ghInfo.sha) {
      $BuildCode = ([string]$ghInfo.sha).Substring(0, [Math]::Min(7, ([string]$ghInfo.sha).Length))
    }
  }
  catch {}
  try {
    $pkgPath = Join-Path $InstallDir 'package.json'
    $pkgVer = '10.1.0'
    if (Test-Path $pkgPath) {
      $pj = Get-Content $pkgPath -Raw | ConvertFrom-Json
      if ($pj.version) { $pkgVer = [string]$pj.version }
    }
    $verObj = @{ version = ('v' + $pkgVer); build = $BuildCode; updatedAt = (Get-Date -Format 'o') } | ConvertTo-Json
    [System.IO.File]::WriteAllText((Join-Path $InstallDir 'version.json'), $verObj, [System.Text.UTF8Encoding]::new($false))
    Write-Host "  [i] Versi terpasang: v$pkgVer ($BuildCode)" -ForegroundColor Gray
  }
  catch {}

  if ($IsInstalled) {
    Show-Bar 85 'Memperbarui paket npm...'
    Push-Location $InstallDir
    try {
      $prevEap = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      npm install --no-audit --no-fund
      Show-Bar 95 'Me-restart layanan PM2...'
      if (Get-Command pm2 -ErrorAction SilentlyContinue) {
        pm2 restart packtrack-server packtrack-recorder packtrack-cleanup *> $null
        pm2 describe packtrack-hid *> $null
        if ($LASTEXITCODE -eq 0) {
          pm2 restart packtrack-hid *> $null
        }
        else {
          pm2 start hid-bridge.js --name packtrack-hid *> $null
          pm2 save *> $null
        }
        pm2 describe packtrack-serial *> $null
        if ($LASTEXITCODE -eq 0) {
          pm2 restart packtrack-serial *> $null
        }
        pm2 status
      }
      $ErrorActionPreference = $prevEap
    }
    finally {
      Pop-Location
    }
    Show-Bar 100 'Update selesai!'
    Write-Host ''
    Write-Host "[SELESAI] PackTrack di $InstallDir berhasil di-update ke versi terbaru! v$pkgVer ($BuildCode)" -ForegroundColor Green
    Read-Host 'Tekan ENTER untuk menutup'
  }
  else {
    Show-Bar 100 'Siap menjalankan setup PackTrack.bat...'
    Write-Host ''
    $BatPath = Join-Path $InstallDir 'PACKTRACK.bat'
    Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', "`"$BatPath`"" -WorkingDirectory $InstallDir -Wait
  }
}
catch {
  Write-Progress -Activity 'PackTrack VMS v10 - Installer & Updater' -Completed
  Write-Host ''
  Write-Host "[ERROR] Proses gagal: $($_.Exception.Message)" -ForegroundColor Red
  Write-Host ($_.ScriptStackTrace) -ForegroundColor DarkGray
  Write-Host ''
  Read-Host 'Tekan ENTER untuk menutup'
}
