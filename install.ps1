param([switch]$UiWindow)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$RepoOwner = 'arieystar'
$RepoName  = 'packtrack'
$Branch    = 'main'
$RawScript = "https://raw.githubusercontent.com/$RepoOwner/$RepoName/$Branch/install.ps1"
$ZipUrl    = "https://github.com/$RepoOwner/$RepoName/archive/refs/heads/$Branch.zip"

# Selalu buka di jendela PowerShell baru (Administrator) agar tampilan rapi & tidak mengotori terminal asal
if (-not $UiWindow) {
  $Runner = Join-Path $env:TEMP 'packtrack_runner.ps1'
  Invoke-WebRequest -Uri $RawScript -OutFile $Runner -UseBasicParsing
  Start-Process powershell.exe -Verb RunAs -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$Runner`" -UiWindow"
  return
}

$Host.UI.RawUI.WindowTitle = 'PackTrack VMS v10 - Installer & Manager'
Clear-Host

Write-Host '============================================================' -ForegroundColor Cyan
Write-Host '  PACKTRACK VMS v10 - ONLINE INSTALLER & UPDATER (GitHub)' -ForegroundColor Cyan
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host ''

# Pilih folder instalasi (default C:\packtrack, bisa diubah)
$DefaultDir = if ($env:PACKTRACK_DIR) { $env:PACKTRACK_DIR } else { 'C:\packtrack' }
$InputDir = Read-Host "Folder instalasi [Tekan ENTER untuk $DefaultDir]"
$InstallDir = if ([string]::IsNullOrWhiteSpace($InputDir)) { $DefaultDir } else { $InputDir.Trim().Trim('"', "'").TrimEnd('\') }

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
  Write-Host -NoNewline '  Status: '
  Write-Host ' SUDAH TERINSTALL ' -BackgroundColor DarkGreen -ForegroundColor White -NoNewline
  Write-Host "  ($InstallDir)" -ForegroundColor Gray
  Write-Host ''
  Write-Host '  [1] Buka Menu PackTrack (Restart / Status / USB-COM / Uninstall)'
  Write-Host '  [2] Update Aplikasi ke versi terbaru dari GitHub (Config & Video aman)'
  Write-Host '  [0] Keluar'
  Write-Host ''
  $act = Read-Host 'Pilih [1/2/0] (Tekan ENTER untuk 1)'
  if ([string]::IsNullOrWhiteSpace($act) -or $act -eq '1') {
    $BatPath = Join-Path $InstallDir 'PACKTRACK.bat'
    if (Test-Path $BatPath) {
      & cmd.exe /c "`"$BatPath`""
      return
    }
    Write-Host '[!] PACKTRACK.bat tidak ditemukan, lanjut ke mode update...' -ForegroundColor Yellow
  } elseif ($act -eq '0') {
    return
  } elseif ($act -ne '2') {
    Write-Host '[!] Pilihan tidak valid.' -ForegroundColor Red
    Read-Host 'Tekan ENTER untuk menutup'
    return
  }
} else {
  Write-Host -NoNewline '  Status: '
  Write-Host ' BELUM TERINSTALL ' -BackgroundColor DarkYellow -ForegroundColor White -NoNewline
  Write-Host "  (Target: $InstallDir)" -ForegroundColor Gray
  Write-Host ''
}

$TempZip = Join-Path $env:TEMP 'packtrack_github.zip'
$TempExt = Join-Path $env:TEMP 'packtrack_github_ext'
if (Test-Path $TempZip) { Remove-Item $TempZip -Force }
if (Test-Path $TempExt) { Remove-Item $TempExt -Recurse -Force }

Write-Host "[1/3] Mengunduh versi terbaru dari GitHub ($RepoOwner/$RepoName)..."
Invoke-WebRequest -Uri $ZipUrl -OutFile $TempZip -UseBasicParsing

Write-Host '[2/3] Mengekstrak paket...'
Expand-Archive -Path $TempZip -DestinationPath $TempExt -Force
$SrcRoot = (Get-ChildItem -Path $TempExt -Directory | Select-Object -First 1).FullName

if (-not (Test-Path $InstallDir)) {
  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
}

Write-Host '[3/3] Menyalin file aplikasi...'
if ($IsInstalled) {
  $CodeFiles = @('server.js', 'recorder.js', 'cleanup.js', 'serial-bridge.js', 'package.json', 'package-lock.json', 'PACKTRACK.bat', 'README.txt')
  foreach ($f in $CodeFiles) {
    $src = Join-Path $SrcRoot $f
    if (Test-Path $src) { Copy-Item $src (Join-Path $InstallDir $f) -Force }
  }
  foreach ($dir in @('public', 'mediamtx')) {
    $srcDir = Join-Path $SrcRoot $dir
    $dstDir = Join-Path $InstallDir $dir
    if (Test-Path $srcDir) {
      if (-not (Test-Path $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
      Copy-Item "$srcDir\*" $dstDir -Recurse -Force
    }
  }
} else {
  Copy-Item "$SrcRoot\*" $InstallDir -Recurse -Force
}

# Hanya hapus file developer jika bukan folder repo .git
if (-not (Test-Path (Join-Path $InstallDir '.git'))) {
  foreach ($unused in @('.gitignore', 'BUILD_RELEASE.bat', 'install.ps1')) {
    $p = Join-Path $InstallDir $unused
    if (Test-Path $p) { Remove-Item $p -Force -ErrorAction SilentlyContinue }
  }
}
Remove-Item $TempZip, $TempExt -Recurse -Force -ErrorAction SilentlyContinue

if ($IsInstalled) {
  Write-Host ''
  Write-Host 'Memperbarui dependensi npm & me-restart layanan PM2...' -ForegroundColor Cyan
  Push-Location $InstallDir
  try {
    npm install --no-audit --no-fund
    if (Get-Command pm2 -ErrorAction SilentlyContinue) {
      pm2 restart packtrack-server packtrack-recorder packtrack-cleanup
      pm2 status
    }
  } finally {
    Pop-Location
  }
  Write-Host ''
  Write-Host "[SELESAI] PackTrack di $InstallDir berhasil di-update ke versi terbaru!" -ForegroundColor Green
  Read-Host 'Tekan ENTER untuk menutup'
} else {
  Write-Host ''
  Write-Host 'Menjalankan setup PackTrack...' -ForegroundColor Cyan
  $BatPath = Join-Path $InstallDir 'PACKTRACK.bat'
  & cmd.exe /c "`"$BatPath`""
}
