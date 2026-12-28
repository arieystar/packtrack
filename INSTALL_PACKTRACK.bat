@echo off
setlocal EnableExtensions
title PackTrack VMS v10 - Installer & Kontrol Layanan

:: Minta izin Administrator otomatis jika belum Admin
net session >nul 2>&1
if errorlevel 1 (
  echo Meminta izin Administrator...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

cd /d "%~dp0"

:MENU
cls
echo ============================================================
echo   PACKTRACK VMS v10 - MENU INSTALLER ^& LAYANAN
echo ============================================================
echo   Folder Kerja: %CD%
echo.
echo   [1] Install Lengkap ^& Jalankan 24 Jam (Rekomendasi Awal)
echo       (Cek/Install Node ^& FFmpeg, npm install, PM2, Firewall)
echo   [2] Install / Perbarui Paket npm saja (npm install)
echo   [3] Restart Semua Layanan PM2 (Server, Recorder, Cleanup)
echo   [4] Aktifkan Scanner USB-COM (Opsi B2 - Cek Port COM)
echo   [5] Cek Status Layanan PM2 saat ini
echo   [0] Keluar
echo ============================================================
set /p PILIH=Pilih menu [1/2/3/4/5/0]: 

if "%PILIH%"=="1" goto FULL_INSTALL
if "%PILIH%"=="2" goto NPM_ONLY
if "%PILIH%"=="3" goto RESTART_PM2
if "%PILIH%"=="4" goto SERIAL_COM
if "%PILIH%"=="5" goto STATUS_PM2
if "%PILIH%"=="0" exit /b 0
echo Pilihan tidak valid!
timeout /t 2 >nul
goto MENU

:FULL_INSTALL
echo.
echo [1/4] Mengecek Node.js ^& FFmpeg...
where node >nul 2>nul
if errorlevel 1 (
  echo [INFO] Node.js belum terinstall. Menginstall Node.js LTS via winget...
  where winget >nul 2>nul
  if errorlevel 1 (
    echo [ERROR] winget tidak tersedia. Install Node.js v22 LTS manual dari https://nodejs.org
    pause
    goto MENU
  )
  winget install OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements
  call :refresh_path
  where node >nul 2>nul
  if errorlevel 1 (
    echo [ERROR] Node.js gagal terdeteksi. Install manual dari nodejs.org lalu ulangi.
    pause
    goto MENU
  )
)
for /f "tokens=*" %%v in ('node -v') do echo [OK] Node.js: %%v

where ffmpeg >nul 2>nul
if errorlevel 1 (
  echo [INFO] FFmpeg belum terinstall. Menginstall FFmpeg via winget...
  where winget >nul 2>nul
  if errorlevel 1 (
    echo [ERROR] winget tidak tersedia. Download FFmpeg dari gyan.dev lalu tambah C:\ffmpeg\bin ke PATH.
    pause
    goto MENU
  )
  winget install Gyan.FFmpeg --accept-package-agreements --accept-source-agreements
  call :refresh_path
  where ffmpeg >nul 2>nul
  if errorlevel 1 (
    echo [ERROR] FFmpeg belum terdeteksi di PATH. Restart PC atau cek Environment Variables.
    pause
    goto MENU
  )
)
echo [OK] FFmpeg terdeteksi.

echo.
echo [2/4] Menyiapkan folder kerja ^& paket npm...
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
  echo [ERROR] npm install gagal! Cek koneksi internet lalu coba lagi.
  pause
  goto MENU
)

echo.
echo [3/4] Menyalakan layanan 24 jam via PM2...
where pm2 >nul 2>nul
if errorlevel 1 (
  call npm install -g pm2 pm2-windows-startup
  call :refresh_path
)
call pm2 delete packtrack-recorder packtrack-server packtrack-cleanup >nul 2>nul
call pm2 start recorder.js --name packtrack-recorder
call pm2 start server.js --name packtrack-server
call pm2 start cleanup.js --name packtrack-cleanup
call pm2-startup install >nul 2>nul
call pm2 save --force

echo.
echo [4/4] Membuka port Windows Firewall (3000 ^& 8889)...
netsh advfirewall firewall delete rule name="PackTrack Web 3000" >nul 2>&1
netsh advfirewall firewall add rule name="PackTrack Web 3000" dir=in action=allow protocol=TCP localport=3000 >nul
netsh advfirewall firewall delete rule name="PackTrack MediaMTX 8889" >nul 2>&1
netsh advfirewall firewall add rule name="PackTrack MediaMTX 8889" dir=in action=allow protocol=TCP localport=8889 >nul

echo.
echo ============================================================
echo   PACKTRACK VMS v10 BERHASIL DIINSTALL ^& AKTIF!
echo ============================================================
echo   Admin Dashboard : http://localhost:3000/admin.html
echo   Layar TV Pantau : http://localhost:3000/display.html
echo   Scanner HP Meja : http://localhost:3000/scanner.html
echo ============================================================
call pm2 status
start "" "http://localhost:3000/admin.html"
pause
goto MENU

:NPM_ONLY
echo.
call npm install --no-audit --no-fund
pause
goto MENU

:RESTART_PM2
echo.
call pm2 restart packtrack-server packtrack-recorder packtrack-cleanup
call pm2 status
pause
goto MENU

:SERIAL_COM
echo.
echo Daftar port COM yang terdeteksi di Windows:
call node serial-bridge.js --list
echo.
set /p GO_SER=Jalankan packtrack-serial di PM2 sekarang? [Y/N]: 
if /i "%GO_SER%"=="Y" (
  call pm2 delete packtrack-serial >nul 2>nul
  call pm2 start serial-bridge.js --name packtrack-serial
  call pm2 save --force
  call pm2 status
)
pause
goto MENU

:STATUS_PM2
echo.
call pm2 status
pause
goto MENU

:refresh_path
for /f "tokens=*" %%P in ('powershell -NoProfile -Command "[Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')"') do set "PATH=%%P"
exit /b 0
