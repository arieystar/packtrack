@echo off
setlocal EnableExtensions
title PackTrack VMS v10 - Build Paket Rilis (ZIP)

cd /d "%~dp0"
set "REL_DIR=%TEMP%\PackTrack-v10-Release"
set "REL_ZIP=%CD%\PackTrack-v10-Release.zip"

echo ============================================================
echo   PACKTRACK VMS v10 - BUILD PAKET RILIS SIAP KIRIM
echo ============================================================
echo.

echo [1/5] Membersihkan folder rilis sebelumnya...
if exist "%REL_DIR%" rmdir /s /q "%REL_DIR%"
if exist "%REL_ZIP%" del /f /q "%REL_ZIP%"
mkdir "%REL_DIR%\app"
mkdir "%REL_DIR%\app\config"
mkdir "%REL_DIR%\app\public"
mkdir "%REL_DIR%\app\mediamtx"

echo [2/5] Menyalin file aplikasi terbaru ke app\...
for %%F in (server.js recorder.js cleanup.js serial-bridge.js hid-bridge.js camera-discovery.js license.js shared-logic.js logger.js version.js package.json package-lock.json) do (
  if exist "%%F" copy /y "%%F" "%REL_DIR%\app\" >nul
)
if exist "public" xcopy /e /i /y "public\*" "%REL_DIR%\app\public\" >nul
if exist "fonts" xcopy /e /i /y "fonts\*" "%REL_DIR%\app\fonts\" >nul
if exist "mediamtx" xcopy /e /i /y "mediamtx\*" "%REL_DIR%\app\mediamtx\" >nul

echo [3/5] Membuat template config bersih (tanpa password asli)...
powershell -NoProfile -Command "$s = @{ port=3000; record_root='./records'; export_dir='./exports'; segment_minutes=15; max_usage_pct=85; target_usage_pct=80; watermark_font='C:/Windows/Fonts/arial.ttf'; recording_mode='auto'; schedule_enabled=$false; schedule_start='08:00'; schedule_end='17:30'; schedule_days=@(1,2,3,4,5,6); duplicate_check=$true; dup_debounce_sec=5; min_resi_length=5; repack_keyword='REPACK'; export_retention_days=30; admin_pin='' } | ConvertTo-Json -Depth 5; [System.IO.File]::WriteAllText('%REL_DIR%\app\config\settings.json', $s, [System.Text.UTF8Encoding]::new($false))"
powershell -NoProfile -Command "$c = @(@{ id='CAM-01'; meja='Meja 1'; zona='Zona A (Kiri)'; osd='CAM-01 MEJA 1A'; brand='hikvision'; ip='192.168.1.101'; port_poe=1; prefix='C01|'; record_from=''; enabled=$false; rtsp='rtsp://admin:CHANGE_ME@192.168.1.101:554/Streaming/Channels/101'; rtsp_sub='rtsp://admin:CHANGE_ME@192.168.1.101:554/Streaming/Channels/102' }); [System.IO.File]::WriteAllText('%REL_DIR%\app\config\cameras.json', ($c | ConvertTo-Json -Depth 5), [System.Text.UTF8Encoding]::new($false))"
powershell -NoProfile -Command "$sc = @{ server_url='http://127.0.0.1:3000'; scan_mode='start'; debounce_ms=1500; scanners=@(@{ port='COM3'; cam_id='CAM-01'; baud=9600; label='Meja 1 - Zona A'; enabled=$false }) } | ConvertTo-Json -Depth 5; [System.IO.File]::WriteAllText('%REL_DIR%\app\config\serial_scanners.json', $sc, [System.Text.UTF8Encoding]::new($false))"
powershell -NoProfile -Command "$hc = @{ server_url='http://127.0.0.1:3000'; scan_mode='start'; debounce_ms=1500; devices=@{} } | ConvertTo-Json -Depth 5; [System.IO.File]::WriteAllText('%REL_DIR%\app\config\hid_scanners.json', $hc, [System.Text.UTF8Encoding]::new($false))"
powershell -NoProfile -Command "$b = ''; try { $b = (git rev-parse --short HEAD 2>$null).Trim() } catch {}; if (-not $b) { $b = Get-Date -Format 'yyyyMMdd-HHmm' }; $pj = Get-Content 'package.json' -Raw | ConvertFrom-Json; $v = @{ version=('v' + $pj.version); build=$b; updatedAt=(Get-Date -Format 'o') } | ConvertTo-Json; [System.IO.File]::WriteAllText('%REL_DIR%\app\version.json', $v, [System.Text.UTF8Encoding]::new($false))"

echo [4/5] Menyiapkan PACKTRACK.bat, panduan ^& README...
if exist "README.txt" copy /y "README.txt" "%REL_DIR%\README.txt" >nul
if exist ".bat installer & manual\packtrack_panduan_lengkap_all_in_one-v10.html" (
  copy /y ".bat installer & manual\packtrack_panduan_lengkap_all_in_one-v10.html" "%REL_DIR%\Panduan_Lengkap.html" >nul
)
powershell -NoProfile -Command "(Get-Content 'PACKTRACK.bat' -Raw) -replace 'cd /d \"%%~dp0\"', 'cd /d \"%%~dp0app\"' | Set-Content '%REL_DIR%\PACKTRACK.bat' -NoNewline"

echo [5/5] Mengemas ke PackTrack-v10-Release.zip...
powershell -NoProfile -Command "Compress-Archive -Path '%REL_DIR%\*' -DestinationPath '%REL_ZIP%' -Force"
if errorlevel 1 (
  if exist "%REL_DIR%" rmdir /s /q "%REL_DIR%"
  echo [ERROR] Gagal membuat file ZIP!
  pause
  exit /b 1
)
if exist "%REL_DIR%" rmdir /s /q "%REL_DIR%"
powershell -NoProfile -Command "$h = (Get-FileHash -Path '%REL_ZIP%' -Algorithm SHA256).Hash; [System.IO.File]::WriteAllText('%REL_ZIP%.sha256', ($h + '  PackTrack-v10-Release.zip'), [System.Text.UTF8Encoding]::new($false)); Write-Host ('  SHA256: ' + $h) -ForegroundColor Cyan"

echo.
echo ============================================================
echo   BUILD RILIS SELESAI!
echo ============================================================
echo   File ZIP siap kirim: %REL_ZIP%
echo ============================================================
echo.
pause

