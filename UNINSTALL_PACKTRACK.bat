@echo off
setlocal EnableExtensions
title PackTrack VMS v10 - Uninstaller & Reset

:: Minta izin Administrator otomatis
net session >nul 2>&1
if errorlevel 1 (
  echo Meminta izin Administrator...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

cd /d "%~dp0"
set "APP_DIR=%CD%"

:: Baca path record_root dan export_dir dari config\settings.json jika ada
set "REC_DIR=%APP_DIR%\records"
set "EXP_DIR=%APP_DIR%\exports"
if exist "config\settings.json" (
  for /f "tokens=*" %%R in ('powershell -NoProfile -Command "try { $j = Get-Content 'config\settings.json' -Raw | ConvertFrom-Json; if ($j.record_root) { $j.record_root } } catch {}"') do set "REC_DIR=%%R"
  for /f "tokens=*" %%E in ('powershell -NoProfile -Command "try { $j = Get-Content 'config\settings.json' -Raw | ConvertFrom-Json; if ($j.export_dir) { $j.export_dir } } catch {}"') do set "EXP_DIR=%%E"
)
set "REC_DIR=%REC_DIR:/=\%"
set "EXP_DIR=%EXP_DIR:/=\%"

:MENU
cls
echo ============================================================
echo   PACKTRACK VMS v10 - UNINSTALL ^& RESET PENGATURAN
echo ============================================================
echo   Folder Aplikasi : %APP_DIR%
echo   Folder Rekaman  : %REC_DIR%
echo   Folder Export   : %EXP_DIR%
echo.
echo   [1] Hentikan ^& Hapus Layanan PM2 + Firewall saja
echo       (Database resi, pengaturan, dan video TETAP AMAN)
echo   [2] Reset Fresh: Hapus Layanan + Database + Pengaturan (config)
echo       (Script aplikasi ^& video rekaman TETAP AMAN)
echo   [3] Hapus Video Rekaman ^& Klip Export saja
echo       (Aplikasi, database, dan pengaturan TETAP AMAN)
echo   [4] UNINSTALL TOTAL (Hapus Semua: Layanan, Aplikasi, DB, Config ^& Video)
echo   [0] Batal / Keluar
echo ============================================================
set /p PILIH=Pilih menu [1/2/3/4/0]: 

if "%PILIH%"=="1" goto OPT_1
if "%PILIH%"=="2" goto OPT_2
if "%PILIH%"=="3" goto OPT_3
if "%PILIH%"=="4" goto OPT_4
if "%PILIH%"=="0" exit /b 0
echo Pilihan tidak valid!
timeout /t 2 >nul
goto MENU

:STOP_SERVICES
echo.
echo Menghentikan layanan PM2 ^& menghapus auto-startup...
where pm2 >nul 2>nul
if not errorlevel 1 (
  call pm2 delete packtrack-recorder packtrack-server packtrack-cleanup packtrack-serial mediamtx >nul 2>nul
  call pm2 save --force >nul 2>nul
  call pm2-startup uninstall >nul 2>nul
)
echo Menghapus aturan Windows Firewall...
netsh advfirewall firewall delete rule name="PackTrack Web 3000" >nul 2>&1
netsh advfirewall firewall delete rule name="PackTrack MediaMTX 8889" >nul 2>&1
exit /b 0

:OPT_1
call :STOP_SERVICES
echo.
echo [SELESAI] Layanan PackTrack, auto-startup, dan firewall sudah dihapus.
echo Data resi, config, dan video Anda tetap aman.
pause
goto MENU

:OPT_2
echo.
set /p YAKIN2=Yakin hapus DATABASE RESI ^& PENGATURAN (Reset Fresh)? Ketik YA: 
if /i not "%YAKIN2%"=="YA" goto MENU
call :STOP_SERVICES
if exist data rmdir /s /q data
if exist logs rmdir /s /q logs
if exist config\settings.json del /f /q config\settings.json
if exist config\cameras.json del /f /q config\cameras.json
if exist config\serial_scanners.json del /f /q config\serial_scanners.json
echo.
echo [SELESAI] Database & pengaturan sudah di-reset fresh!
echo Jalankan INSTALL_PACKTRACK.bat jika ingin memulai ulang dari awal.
pause
goto MENU

:OPT_3
echo.
echo PERINGATAN: Semua video rekaman .mkv di "%REC_DIR%" dan MP4 di "%EXP_DIR%" akan dihapus!
set /p YAKIN3=Ketik HAPUS VIDEO untuk konfirmasi: 
if /i not "%YAKIN3%"=="HAPUS VIDEO" goto MENU
if exist "%REC_DIR%" rmdir /s /q "%REC_DIR%"
if exist "%EXP_DIR%" rmdir /s /q "%EXP_DIR%"
if exist records rmdir /s /q records
if exist exports rmdir /s /q exports
echo.
echo [SELESAI] Semua video rekaman & hasil export telah dihapus.
pause
goto MENU

:OPT_4
echo.
echo PERINGATAN KERAS: Seluruh aplikasi PackTrack, PM2, Firewall, Database,
echo Config, dan Video di "%REC_DIR%" akan DIHAPUS PERMANEN!
set /p YAKIN4=Ketik HAPUS SEMUA untuk melanjutkan: 
if /i not "%YAKIN4%"=="HAPUS SEMUA" goto MENU
call :STOP_SERVICES

set /p DEL_PM2=Hapus juga PM2 global (npm uninstall -g pm2)? [Y/N]: 
if /i "%DEL_PM2%"=="Y" (
  call npm uninstall -g pm2 pm2-windows-startup >nul 2>nul
)

if exist "%REC_DIR%" rmdir /s /q "%REC_DIR%"
if exist "%EXP_DIR%" rmdir /s /q "%EXP_DIR%"

echo.
echo Menghapus folder aplikasi "%APP_DIR%"...
echo Jendela ini akan menutup otomatis setelah penghapusan selesai.
start "" /b cmd /c "ping -n 3 127.0.0.1 >nul & rmdir /s /q "%APP_DIR%""
exit /b 0
