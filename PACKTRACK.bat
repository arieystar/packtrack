@echo off
setlocal EnableExtensions
title PackTrack VMS v10 - Pengelola Server

:: Minta izin Administrator otomatis jika belum Admin
net session >nul 2>&1
if errorlevel 1 (
  echo Meminta izin Administrator...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

cd /d "%~dp0"
set "APP_DIR=%CD%"

:: Jika belum pernah install (node_modules belum ada) tapi package.json ada, langsung jalankan install pertama!
if exist package.json (
  if not exist node_modules (
    echo ============================================================
    echo   PACKTRACK VMS v10 - INSTALASI PERTAMA OTOMATIS
    echo ============================================================
    echo   Folder Kerja: %APP_DIR%
    echo   Memulai pengecekan kebutuhan sistem ^& instalasi...
    echo.
    goto FULL_INSTALL
  )
)

:MAIN_MENU
cls
echo ============================================================
echo   PACKTRACK VMS v10 - MENU UTAMA
echo ============================================================
echo   Folder Kerja: %APP_DIR%
echo.
echo   [1] Install Ulang / Perbaiki Semua (Node, FFmpeg, npm, PM2, Firewall)
echo   [2] Restart Semua Layanan PM2 (Server, Recorder, Cleanup)
echo   [3] Cek Status Layanan PM2 ^& Alamat Akses (IP LAN / HP / TV)
echo   [4] Aktifkan Scanner USB-COM (Opsi B2 - Cek Port COM)
echo   [5] Uninstall / Reset Pengaturan (Buka Menu Pilihan Uninstall)
echo   [6] Update Aplikasi dari GitHub (Config ^& Video aman)
echo   [7] Reset PIN Admin (Jika Lupa PIN)
echo   [0] Keluar
echo ============================================================
echo   Petunjuk: Ketik angka pilihan di bawah lalu tekan ENTER.
set /p PILIH=Pilihan Anda [1/2/3/4/5/6/7/0]: 

if "%PILIH%"=="1" goto FULL_INSTALL
if "%PILIH%"=="2" goto RESTART_PM2
if "%PILIH%"=="3" goto STATUS_AND_IP
if "%PILIH%"=="4" goto SERIAL_COM
if "%PILIH%"=="5" goto UNINSTALL_MENU
if "%PILIH%"=="6" goto UPDATE_GITHUB
if "%PILIH%"=="7" goto RESET_ADMIN_PIN
if "%PILIH%"=="0" exit /b 0
echo.
echo [!] Pilihan tidak valid. Ketik angka 0 sampai 7 lalu tekan ENTER.
timeout /t 2 >nul
goto MAIN_MENU

:FULL_INSTALL
echo.
call :bar 10 "Mengecek Node.js..."
where node >nul 2>nul
if errorlevel 1 call :INSTALL_NODE
where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js gagal terinstall otomatis. Install manual dari https://nodejs.org lalu ulangi.
  pause
  goto MAIN_MENU
)
for /f "tokens=*" %%v in ('node -v') do echo [OK] Node.js: %%v

call :bar 30 "Mengecek FFmpeg..."
where ffmpeg >nul 2>nul
if errorlevel 1 call :INSTALL_FFMPEG
where ffmpeg >nul 2>nul
if errorlevel 1 (
  echo [ERROR] FFmpeg gagal terdeteksi di PATH. Restart PC atau cek Environment Variables.
  pause
  goto MAIN_MENU
)
echo [OK] FFmpeg terdeteksi.

echo.
call :bar 50 "Menyiapkan folder kerja & paket npm..."
if not exist package.json (
  echo [ERROR] File aplikasi ^(package.json / server.js^) tidak ditemukan di "%APP_DIR%"!
  echo Silakan ekstrak ulang PackTrack-v10-Release.zip.
  pause
  goto MAIN_MENU
)
if not exist config mkdir config
if not exist public mkdir public
if not exist data mkdir data
if not exist exports mkdir exports
if not exist logs mkdir logs
if not exist records mkdir records
if exist node_modules\better-sqlite3 (
  rmdir /s /q node_modules 2>nul
  del /f /q package-lock.json 2>nul
)
call npm install --no-audit --no-fund
if errorlevel 1 (
  echo [ERROR] npm install gagal! Pastikan PC terhubung internet sementara lalu coba lagi.
  pause
  goto MAIN_MENU
)

echo.
call :bar 75 "Menyiapkan PIN Keamanan Admin & layanan 24 jam via PM2..."
set "SHOW_PIN="
if exist "config\settings.json" goto SKIP_PIN
set "NEW_PIN="
set /p NEW_PIN=Buat PIN Admin baru ^(Tekan ENTER untuk acak 6 digit otomatis^): 
for /f "tokens=*" %%F in ('powershell -NoProfile -Command "$pin = ($env:NEW_PIN + '').Trim(); if (-not $pin) { $pin = [string](Get-Random -Minimum 100000 -Maximum 999999) }; $sp = 'config\settings.json'; $j = [pscustomobject]@{ port=3000; record_root='./records'; export_dir='./exports'; segment_minutes=15; max_usage_pct=85; target_usage_pct=80; watermark_font='C:/Windows/Fonts/arial.ttf'; recording_mode='auto'; schedule_enabled=$false; schedule_start='08:00'; schedule_end='17:30'; schedule_days=@(1,2,3,4,5,6); duplicate_check=$true; dup_debounce_sec=5; min_resi_length=5; repack_keyword='REPACK'; export_retention_days=30; admin_pin=$pin }; [System.IO.File]::WriteAllText($sp, ($j | ConvertTo-Json -Depth 5), [System.Text.UTF8Encoding]::new($false)); Write-Output $pin"') do set "SHOW_PIN=%%F"
:SKIP_PIN

where pm2 >nul 2>nul
if errorlevel 1 (
  call npm install -g pm2 pm2-windows-startup
  call :refresh_path
)
call pm2 delete packtrack-recorder packtrack-server packtrack-cleanup packtrack-hid >nul 2>nul
call pm2 start recorder.js --name packtrack-recorder
call pm2 start server.js --name packtrack-server
call pm2 start cleanup.js --name packtrack-cleanup
call pm2 start hid-bridge.js --name packtrack-hid
call pm2 install pm2-logrotate >nul 2>nul
call pm2 set pm2-logrotate:max_size 20M >nul 2>nul
call pm2 set pm2-logrotate:retain 7 >nul 2>nul
call pm2-startup install >nul 2>nul
call pm2 save --force

call :detect_port
echo.
call :bar 90 "Membuka port Windows Firewall (%APP_PORT% & 8889)..."
netsh advfirewall firewall delete rule name="PackTrack Web %APP_PORT%" >nul 2>&1
netsh advfirewall firewall add rule name="PackTrack Web %APP_PORT%" dir=in action=allow protocol=TCP localport=%APP_PORT% >nul
netsh advfirewall firewall delete rule name="PackTrack MediaMTX 8889" >nul 2>&1
netsh advfirewall firewall add rule name="PackTrack MediaMTX 8889" dir=in action=allow protocol=TCP localport=8889 >nul

call :detect_ip
call :bar 100 "Instalasi & aktivasi selesai!"
echo.
echo ============================================================
echo   PACKTRACK VMS v10 BERHASIL DIINSTALL ^& AKTIF!
echo ============================================================
echo   Buka di PC Server ini:
echo     Admin Dashboard : http://localhost:%APP_PORT%/admin.html
if not "%SHOW_PIN%"=="" (
  echo     PIN Admin Baru  : %SHOW_PIN%  ^(Catat! Bisa diubah di Tab 2 admin.html^)
)
echo     Layar TV Pantau : http://localhost:%APP_PORT%/display.html
if not "%LAN_IP%"=="" (
  echo.
  echo   Buka dari HP Meja / TV / PC Lain di Wi-Fi yang sama:
  echo     Scanner HP Meja : http://%LAN_IP%:%APP_PORT%/scanner.html
  echo     Layar TV Lain   : http://%LAN_IP%:%APP_PORT%/display.html
  echo     Admin Jarak Jauh: http://%LAN_IP%:%APP_PORT%/admin.html
)
echo ============================================================
call pm2 status
start "" "http://localhost:%APP_PORT%/admin.html"
pause
goto MAIN_MENU

:RESTART_PM2
echo.
call pm2 restart packtrack-server packtrack-recorder packtrack-cleanup
call pm2 restart packtrack-hid >nul 2>nul
call pm2 restart packtrack-serial >nul 2>nul
call pm2 status
pause
goto MAIN_MENU

:STATUS_AND_IP
echo.
call :detect_ip
call :detect_port
where pm2 >nul 2>nul
if errorlevel 1 (
  echo [INFO] PM2 belum terinstall. Jalankan menu [1] terlebih dahulu.
) else (
  call pm2 status
)
echo.
echo Alamat Akses PC Ini : http://localhost:%APP_PORT%/admin.html
if not "%LAN_IP%"=="" (
  echo Alamat HP Meja - LAN: http://%LAN_IP%:%APP_PORT%/scanner.html
  echo Alamat TV - LAN     : http://%LAN_IP%:%APP_PORT%/display.html
)
pause
goto MAIN_MENU

:UPDATE_GITHUB
echo.
echo Mengunduh dan menjalankan update terbaru dari GitHub untuk: %APP_DIR%
powershell -NoProfile -ExecutionPolicy Bypass -Command "$env:PACKTRACK_DIR='%APP_DIR%'; $env:PACKTRACK_ACTION='update'; irm 'https://raw.githubusercontent.com/arieystar/packtrack/main/install.ps1' | iex"
goto MAIN_MENU

:RESET_ADMIN_PIN
echo.
echo ============================================================
echo   RESET PIN ADMIN PACKTRACK
echo ============================================================
if not exist "config\settings.json" (
  echo [INFO] File config\settings.json belum ada. Jalankan menu [1] atau buka server terlebih dahulu.
  pause
  goto MAIN_MENU
)
set "NEW_ADMIN_PIN="
set /p NEW_ADMIN_PIN="Masukkan PIN Admin baru (atau tekan ENTER untuk hapus PIN/buka kunci): "
powershell -NoProfile -Command "$sp = 'config\settings.json'; try { $j = Get-Content $sp -Raw -Encoding UTF8 | ConvertFrom-Json; if (-not $j) { $j = [pscustomobject]@{} }; $pin = ($env:NEW_ADMIN_PIN + '').Trim(); $j | Add-Member -NotePropertyName 'admin_pin' -NotePropertyValue $pin -Force; $tmp = $sp + '.tmp'; [System.IO.File]::WriteAllText($tmp, ($j | ConvertTo-Json -Depth 10), [System.Text.UTF8Encoding]::new($false)); Move-Item -Path $tmp -Destination $sp -Force; if ($pin) { Write-Host '[OK] PIN Admin berhasil diubah.' -ForegroundColor Green } else { Write-Host '[OK] PIN Admin dikosongkan (akses terbuka sementara).' -ForegroundColor Yellow } } catch { Write-Host ('[ERROR] Gagal memperbarui settings.json: ' + $_.Exception.Message) -ForegroundColor Red; exit 1 }"
if errorlevel 1 (
  pause
  goto MAIN_MENU
)
where pm2 >nul 2>nul
if not errorlevel 1 (
  echo Merestart packtrack-server untuk reset kunci percobaan login...
  call pm2 restart packtrack-server >nul 2>nul
)
echo Selesai. Silakan buka kembali halaman Admin atau Log Sistem.
pause
goto MAIN_MENU

:SERIAL_COM
echo.
echo Daftar port COM yang terdeteksi di Windows:
call node serial-bridge.js --list
echo.
set /p GO_SER=Jalankan packtrack-serial di PM2 sekarang? Ketik Y lalu ENTER [Y/N]: 
if /i "%GO_SER%"=="Y" (
  call pm2 delete packtrack-serial >nul 2>nul
  call pm2 start serial-bridge.js --name packtrack-serial
  call pm2 save --force
  call pm2 status
)
pause
goto MAIN_MENU

:: ================= SUB-MENU UNINSTALL DETAIL =================
:UNINSTALL_MENU
set "REC_DIR=%APP_DIR%\records"
set "EXP_DIR=%APP_DIR%\exports"
if not exist "config\settings.json" goto SKIP_UNINSTALL_PATHS
for /f "tokens=*" %%R in ('powershell -NoProfile -Command "try { $j = Get-Content 'config\settings.json' -Raw | ConvertFrom-Json; if ($j.record_root) { $j.record_root } } catch {}"') do set "REC_DIR=%%R"
for /f "tokens=*" %%E in ('powershell -NoProfile -Command "try { $j = Get-Content 'config\settings.json' -Raw | ConvertFrom-Json; if ($j.export_dir) { $j.export_dir } } catch {}"') do set "EXP_DIR=%%E"
:SKIP_UNINSTALL_PATHS
set "REC_DIR=%REC_DIR:/=\%"
set "EXP_DIR=%EXP_DIR:/=\%"

cls
echo ============================================================
echo   PACKTRACK VMS v10 - MENU UNINSTALL ^& RESET
echo ============================================================
echo   Folder Aplikasi : %APP_DIR%
echo   Folder Rekaman  : %REC_DIR%
echo   Folder Export   : %EXP_DIR%
echo.
echo   [1] Hentikan ^& Hapus Layanan PM2 + Firewall saja
echo       (Database resi, config, dan video TETAP AMAN)
echo   [2] Reset Fresh: Hapus Layanan + Database + Pengaturan (config)
echo       (File aplikasi ^& video rekaman TETAP AMAN)
echo   [3] Hapus Video Rekaman ^& Klip Export saja
echo       (Aplikasi, database, dan config TETAP AMAN)
echo   [4] UNINSTALL BERSIH (Hapus PM2, Firewall, node_modules, DB, Config ^& Video)
echo       (File installer ^& source code DISISAKAN agar bisa langsung install ulang)
echo   [5] UNINSTALL TOTAL (Hapus semua file PackTrack saja; file lain aman)
echo   [0] Kembali ke Menu Utama
echo ============================================================
echo   Petunjuk: Ketik angka pilihan di bawah lalu tekan ENTER.
set /p UPILIH=Pilihan Uninstall [1/2/3/4/5/0]: 

if "%UPILIH%"=="1" goto U_OPT1
if "%UPILIH%"=="2" goto U_OPT2
if "%UPILIH%"=="3" goto U_OPT3
if "%UPILIH%"=="4" goto U_OPT4
if "%UPILIH%"=="5" goto U_OPT5
if "%UPILIH%"=="0" goto MAIN_MENU
echo Pilihan tidak valid!
timeout /t 2 >nul
goto UNINSTALL_MENU

:STOP_SERVICES
echo.
call :bar 20 "Menghentikan layanan PM2, proses Node/FFmpeg & auto-startup..."
where pm2 >nul 2>nul
if not errorlevel 1 (
  echo   - Menghapus daftar proses PM2...
  call pm2 delete all >nul 2>nul
  call pm2 save --force >nul 2>nul
  echo   - Menghapus auto-startup Windows...
  call pm2-startup uninstall >nul 2>nul
  echo   - Mematikan daemon PM2...
  call pm2 kill >nul 2>nul
)
echo   - Menghentikan sisa proses Node/FFmpeg/Bridge di folder ini...
powershell -NoProfile -Command "$d = '%APP_DIR%'; Get-CimInstance Win32_Process | Where-Object { ($_.Name -in @('node.exe','ffmpeg.exe','mediamtx.exe') -and $_.CommandLine -and ($_.CommandLine -like ('*' + $d + '*') -or $_.CommandLine -like '*PM2*')) -or ($_.Name -eq 'powershell.exe' -and $_.CommandLine -and ($_.CommandLine -like '*RegisterRawInputDevices*' -or $_.CommandLine -like '*System.IO.Ports.SerialPort*')) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>nul
call :detect_port
call :bar 45 "Menghapus aturan Windows Firewall..."
netsh advfirewall firewall delete rule name="PackTrack Web %APP_PORT%" >nul 2>&1
netsh advfirewall firewall delete rule name="PackTrack Web 3000" >nul 2>&1
netsh advfirewall firewall delete rule name="PackTrack MediaMTX 8889" >nul 2>&1
exit /b 0

:U_OPT1
call :STOP_SERVICES
call :bar 100 "Selesai! Layanan & firewall dihapus."
echo.
echo Data resi, config, dan video Anda tetap aman.
pause
goto MAIN_MENU

:U_OPT2
echo.
set /p YAKIN2=Yakin hapus DATABASE RESI ^& PENGATURAN? Ketik YA lalu ENTER: 
if /i not "%YAKIN2%"=="YA" goto UNINSTALL_MENU
call :STOP_SERVICES
call :bar 70 "Menghapus database & file config..."
if exist data ( echo   - Menghapus folder data... & rmdir /s /q data )
if exist logs ( echo   - Menghapus folder logs... & rmdir /s /q logs )
if exist config\settings.json ( echo   - Menghapus config\settings.json... & del /f /q config\settings.json )
if exist config\cameras.json ( echo   - Menghapus config\cameras.json... & del /f /q config\cameras.json )
if exist config\serial_scanners.json ( echo   - Menghapus config\serial_scanners.json... & del /f /q config\serial_scanners.json )
if exist config\hid_scanners.json ( echo   - Menghapus config\hid_scanners.json... & del /f /q config\hid_scanners.json )
call :bar 100 "Reset fresh selesai!"
echo.
pause
goto MAIN_MENU

:U_OPT3
echo.
echo PERINGATAN: Semua video di "%REC_DIR%" dan "%EXP_DIR%" akan dihapus!
set /p YAKIN3=Ketik HAPUS lalu ENTER untuk konfirmasi: 
if /i not "%YAKIN3%"=="HAPUS" goto UNINSTALL_MENU
call :bar 30 "Menghapus rekaman video & folder export..."
call :SAFE_RMDIR "%REC_DIR%"
call :SAFE_RMDIR "%EXP_DIR%"
if exist records ( echo   - Menghapus records\... & rmdir /s /q records )
if exist exports ( echo   - Menghapus exports\... & rmdir /s /q exports )
call :bar 100 "Semua video rekaman & export telah dihapus!"
echo.
pause
goto MAIN_MENU

:U_OPT4
echo.
echo PERINGATAN: Layanan PM2, Firewall, node_modules, Database, Config,
echo dan Video di "%REC_DIR%" akan DIHAPUS (installer ^& source code disisakan).
set /p YAKIN4=Ketik HAPUS lalu ENTER untuk melanjutkan: 
if /i not "%YAKIN4%"=="HAPUS" goto UNINSTALL_MENU
call :STOP_SERVICES
set /p DEL_PM2=Hapus juga PM2 global (npm uninstall -g pm2)? Ketik Y/N lalu ENTER [Y/N]: 
if /i "%DEL_PM2%"=="Y" (
  call :bar 60 "Menghapus PM2 global..."
  call npm uninstall -g pm2 pm2-windows-startup
)
call :bar 75 "Menghapus video, node_modules, database & config..."
call :SAFE_RMDIR "%REC_DIR%"
call :SAFE_RMDIR "%EXP_DIR%"
for %%D in (node_modules data logs records exports cctv_records) do (
  if exist "%%D" ( echo   - Menghapus %%D\... & rmdir /s /q "%%D" )
)
for %%C in (settings.json cameras.json serial_scanners.json hid_scanners.json) do (
  if exist "config\%%C" ( echo   - Menghapus config\%%C... & del /f /q "config\%%C" )
)
call :bar 100 "Uninstall bersih selesai!"
echo.
echo Jalankan PACKTRACK.bat jika ingin install ulang.
pause
goto MAIN_MENU

:U_OPT5
echo.
echo PERINGATAN: Seluruh file aplikasi PackTrack di "%APP_DIR%" akan DIHAPUS.
echo Anda bisa memilih apakah database, config, dan video transaksi ikut dihapus atau disimpan.
set /p YAKIN5=Ketik HAPUS lalu ENTER untuk melanjutkan: 
if /i not "%YAKIN5%"=="HAPUS" goto UNINSTALL_MENU
call :STOP_SERVICES
set "DEL_DATA=N"
echo.
echo Apakah DATABASE RESI, CONFIG, dan VIDEO REKAMAN/EXPORT juga ingin dihapus?
echo   [Y] Hapus SEMUA (aplikasi + database + config + video rekaman ^& export)
echo   [N] Simpan DATA (hapus aplikasi saja; database, config ^& video TETAP AMAN)
set /p DEL_DATA=Pilihan Anda [Y/N] (Default N): 
set "DEL_PM2_5=N"
set /p DEL_PM2_5=Hapus juga PM2 global (npm uninstall -g pm2)? Ketik Y/N lalu ENTER [Y/N]: 
if /i "%DEL_PM2_5%"=="Y" (
  call :bar 60 "Menghapus PM2 global..."
  call npm uninstall -g pm2 pm2-windows-startup
  if exist "%USERPROFILE%\.pm2" rmdir /s /q "%USERPROFILE%\.pm2" >nul 2>nul
)
if /i "%DEL_DATA%"=="Y" (
  call :bar 70 "Menghapus database, config & video rekaman/export..."
  call :SAFE_RMDIR "%REC_DIR%"
  call :SAFE_RMDIR "%EXP_DIR%"
  for %%D in (data records exports cctv_records config) do (
    if exist "%%D" ( echo   - Menghapus %%D\... & rmdir /s /q "%%D" )
  )
) else (
  echo   [AMAN] Database, config ^& video transaksi tetap disimpan.
)
call :bar 85 "Menghapus seluruh file aplikasi PackTrack..."
for %%D in (node_modules logs public fonts mediamtx .git .agents ".bat installer & manual") do (
  if exist %%D ( echo   - Menghapus %%D... & rmdir /s /q %%D )
)
for %%F in (server.js recorder.js cleanup.js serial-bridge.js hid-bridge.js camera-discovery.js license.js shared-logic.js logger.js version.js version.json package.json package-lock.json install.ps1 README.txt BUILD_RELEASE.bat .gitignore) do (
  if exist "%%F" ( echo   - Menghapus %%F... & del /f /q "%%F" )
)
call :bar 100 "Uninstall total selesai!"
echo.
if /i not "%DEL_DATA%"=="Y" (
  echo Data transaksi, config, dan video Anda masih tersimpan aman di "%APP_DIR%" / "%REC_DIR%".
)
echo Menghapus file installer PackTrack...
echo Jendela ini akan menutup otomatis setelah penghapusan selesai.
cd /d "%TEMP%"
start "" /b cmd /c "ping -n 3 127.0.0.1 >nul & del /f /q "%APP_DIR%\PACKTRACK.bat" 2>nul & rmdir "%APP_DIR%" 2>nul"
exit /b 0

:INSTALL_NODE
echo [INFO] Node.js belum terinstall. Menginstall otomatis...
where winget >nul 2>nul
if not errorlevel 1 (
  winget install OpenJS.NodeJS.LTS --source winget --accept-package-agreements --accept-source-agreements
  call :refresh_path
)
where node >nul 2>nul
if not errorlevel 1 exit /b 0

echo [INFO] Mengunduh installer resmi Node.js v22 LTS dari nodejs.org...
powershell -NoProfile -Command "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; $v = ((Invoke-RestMethod 'https://nodejs.org/dist/index.json') | Where-Object { $_.lts -and $_.version -like 'v22.*' } | Select-Object -First 1).version; if (-not $v) { $v = 'v22.14.0' }; $url = 'https://nodejs.org/dist/' + $v + '/node-' + $v + '-x64.msi'; $req = [System.Net.HttpWebRequest]::Create($url); $resp = $req.GetResponse(); $tot = $resp.ContentLength; $in = $resp.GetResponseStream(); $out = [System.IO.File]::Create($env:TEMP + '\node-lts.msi'); $buf = New-Object byte[] 32768; $rd = 0L; $t = [Environment]::TickCount; while(($n = $in.Read($buf,0,$buf.Length)) -gt 0){ $out.Write($buf,0,$n); $rd += $n; if(([Environment]::TickCount - $t) -ge 150){ $t = [Environment]::TickCount; $pct = if($tot -gt 0){ [int](($rd*100)/$tot) } else { 0 }; Write-Host ('`r    Mengunduh Node.js ' + $v + ' : ' + $pct + '%% (' + ($rd/1MB).ToString('0.0') + ' MB)   ') -NoNewline } }; Write-Host ('`r    Mengunduh Node.js ' + $v + ' : 100%% selesai!          '); $out.Dispose(); $in.Dispose(); $resp.Dispose()"
if exist "%TEMP%\node-lts.msi" (
  echo [INFO] Menjalankan installer Node.js v22 LTS...
  msiexec /i "%TEMP%\node-lts.msi" /passive /norestart
  del /f /q "%TEMP%\node-lts.msi" >nul 2>nul
  call :refresh_path
)
exit /b 0

:INSTALL_FFMPEG
echo [INFO] FFmpeg belum terinstall. Menginstall otomatis...
where winget >nul 2>nul
if not errorlevel 1 (
  winget install Gyan.FFmpeg --source winget --accept-package-agreements --accept-source-agreements
  call :refresh_path
)
where ffmpeg >nul 2>nul
if not errorlevel 1 exit /b 0

echo [INFO] Mengunduh FFmpeg stabil terbaru ke C:\ffmpeg\bin...
powershell -NoProfile -Command "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; $zip = $env:TEMP + '\ffmpeg.zip'; $ext = $env:TEMP + '\ffmpeg_ext'; if (Test-Path $ext) { Remove-Item $ext -Recurse -Force }; $req = [System.Net.HttpWebRequest]::Create('https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip'); $resp = $req.GetResponse(); $tot = $resp.ContentLength; $in = $resp.GetResponseStream(); $out = [System.IO.File]::Create($zip); $buf = New-Object byte[] 32768; $rd = 0L; $t = [Environment]::TickCount; while(($n = $in.Read($buf,0,$buf.Length)) -gt 0){ $out.Write($buf,0,$n); $rd += $n; if(([Environment]::TickCount - $t) -ge 150){ $t = [Environment]::TickCount; $pct = if($tot -gt 0){ [int](($rd*100)/$tot) } else { 0 }; Write-Host ('`r    Mengunduh FFmpeg: ' + $pct + '%% (' + ($rd/1MB).ToString('0.0') + ' MB)   ') -NoNewline } }; Write-Host '`r    Mengunduh FFmpeg: 100%% selesai!          '; $out.Dispose(); $in.Dispose(); $resp.Dispose(); Write-Host '    Mengekstrak FFmpeg ke C:\ffmpeg\bin...'; Expand-Archive -Path $zip -DestinationPath $ext -Force; New-Item -ItemType Directory -Path 'C:\ffmpeg\bin' -Force | Out-Null; $bin = (Get-ChildItem -Path $ext -Recurse -Filter 'ffmpeg.exe' | Select-Object -First 1).DirectoryName; Copy-Item ($bin + '\*.exe') 'C:\ffmpeg\bin\' -Force; Remove-Item $zip,$ext -Recurse -Force; $mp = [Environment]::GetEnvironmentVariable('Path','Machine'); if ($mp -notlike '*C:\ffmpeg\bin*') { [Environment]::SetEnvironmentVariable('Path', $mp.TrimEnd(';') + ';C:\ffmpeg\bin', 'Machine') }"
call :refresh_path
exit /b 0

:bar
powershell -NoProfile -Command "$p = [Math]::Max(0, [Math]::Min(100, [int]'%~1')); $f = [int][Math]::Round(($p/100)*20); $b = ('#'*$f) + ('-'*(20-$f)); Write-Host ('  [' + $b + '] ' + $p + '%%  %~2') -ForegroundColor Cyan"
exit /b 0

:detect_port
set "APP_PORT=3000"
if exist "%TEMP%\pt_port.txt" del /f /q "%TEMP%\pt_port.txt" >nul 2>nul
powershell -NoProfile -Command "if (Test-Path 'config\settings.json') { try { $j = Get-Content 'config\settings.json' -Raw | ConvertFrom-Json; if ($j.port) { [System.IO.File]::WriteAllText($env:TEMP + '\pt_port.txt', [string]$j.port) } } catch {} }" >nul 2>nul
if exist "%TEMP%\pt_port.txt" (
  set /p APP_PORT=<"%TEMP%\pt_port.txt"
  del /f /q "%TEMP%\pt_port.txt" >nul 2>nul
)
exit /b 0

:detect_ip
set "LAN_IP="
if exist "%TEMP%\pt_ip.txt" del /f /q "%TEMP%\pt_ip.txt" >nul 2>nul
powershell -NoProfile -Command "$ip = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.InterfaceAlias -notlike '*Loopback*' -and $_.InterfaceAlias -notlike '*vEthernet*' } | Select-Object -First 1).IPAddress; if ($ip) { [System.IO.File]::WriteAllText($env:TEMP + '\pt_ip.txt', $ip) }" >nul 2>nul
if exist "%TEMP%\pt_ip.txt" (
  set /p LAN_IP=<"%TEMP%\pt_ip.txt"
  del /f /q "%TEMP%\pt_ip.txt" >nul 2>nul
)
exit /b 0

:refresh_path
for /f "tokens=*" %%P in ('powershell -NoProfile -Command "[Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')"') do set "PATH=%%P"
exit /b 0

:SAFE_RMDIR
set "TGT=%~1"
if "%TGT%"=="" exit /b 0
powershell -NoProfile -Command "$t = ($env:TGT + '').Trim().TrimEnd('\'); if (-not $t -or $t -match '^[A-Za-z]:$' -or $t -match '^[A-Za-z]:\\(Windows|Program Files|Program Files \(x86\)|Users)$') { Write-Host ('  [AMAN] Dilewati (path sistem/root drive): ' + $t) -ForegroundColor Yellow; exit 2 }"
if errorlevel 2 exit /b 0
if exist "%TGT%" (
  echo   - Menghapus "%TGT%"...
  rmdir /s /q "%TGT%"
)
exit /b 0
