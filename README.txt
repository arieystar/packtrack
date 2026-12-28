====================================================================
PACKTRACK VMS v10 — PANDUAN CEPAT INSTALASI & PENGGUNAAN
====================================================================

1. CARA INSTALL (1 KLIK)
------------------------
- Pastikan PC memiliki koneksi internet sementara (hanya untuk unduh
  paket awal; setelah aktif, sistem berjalan 100% lokal/offline).
- Klik 2x file: INSTALL_PACKTRACK.bat
  (Jika muncul jendela konfirmasi Windows/UAC, klik "Yes").
- Script otomatis akan:
  * Mengecek / menginstall Node.js LTS & FFmpeg (via winget)
  * Menginstall paket server (npm install)
  * Menyalakan layanan 24 jam + auto-startup via PM2
  * Membuka port Windows Firewall (3000 & 8889)
  * Membuka halaman Admin di browser


2. HALAMAN YANG DIGUNAKAN SEHARI-HARI
-------------------------------------
- Admin CS (Cari Resi, Export MP4, Setting Storage & Kamera):
  http://localhost:3000/admin.html
  * PIN Admin default: 123456 (bisa diubah di Tab 2 "Storage, Start/Stop & Jadwal")
  (Jika diakses dari komputer lain di Wi-Fi/LAN, ganti "localhost"
  dengan IP PC Server, misal: http://192.168.1.50:3000/admin.html)

- Layar TV Pantau Packing (Fokus Meja -> Zona -> Cam):
  http://localhost:3000/display.html
  * PENTING: Klik tombol "Aktifkan Suara & Layar Penuh" setiap kali
    halaman dibuka/di-refresh agar alarm & suara TTS aktif.
  * Bisa difilter per meja, contoh: ?meja=Meja+1

- Input Barcode Scanner HP Meja:
  http://localhost:3000/scanner.html


3. PENGATURAN AWAL SETELAH SERVER NYALA
---------------------------------------
1) Buka admin.html -> Tab "2. Storage, Start/Stop & Jadwal":
   - Klik "Pilih Folder..." untuk menentukan lokasi rekaman CCTV
     (disarankan di drive HDD terpisah, misal D:\cctv_records).
   - Atur Jadwal Jam Operasional & PIN Keamanan Admin (disarankan).
2) Buka Tab "3. Pengaturan Meja & Kamera":
   - Isi IP kamera, URL RTSP, Meja, Zona, dan Prefix scanner.
   - Klik "Simpan cameras.json".


4. OPSIONAL: BARCODE SCANNER USB-COM (TANPA HP MEJA)
----------------------------------------------------
Jika memakai scanner mode USB Virtual COM:
- Cek daftar port COM: node serial-bridge.js --list
- Sesuaikan mapping di: config\serial_scanners.json
- Jalankan di PM2:
  pm2 start serial-bridge.js --name packtrack-serial
  pm2 save


5. UNINSTALL / RESET PENGATURAN
-------------------------------
Klik 2x file: UNINSTALL_PACKTRACK.bat
Anda bisa memilih:
  [1] Hentikan layanan & firewall saja (data/video aman)
  [2] Reset Fresh (hapus database & config, video tetap aman)
  [3] Hapus video rekaman & export saja
  [4] Uninstall Total (hapus semua aplikasi, DB, config & video)
====================================================================
