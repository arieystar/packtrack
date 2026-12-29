====================================================================
PACKTRACK VMS v10 — PANDUAN CEPAT INSTALASI & PENGGUNAAN
====================================================================

1. CARA INSTALL / UPDATE ONLINE (PALING MUDAH - POWERSHELL)
------------------------------------------------------------
Buka PowerShell, lalu jalankan 1 baris perintah berikut:
  irm https://raw.githubusercontent.com/arieystar/packtrack/main/install.ps1 | iex

- Bisa pilih folder instalasi sendiri (atau tekan ENTER untuk C:\packtrack).
- Jika folder sudah ada, otomatis masuk MODE UPDATE (config, database, dan
  video TIDAK tertimpa).


2. CARA INSTALL OFFLINE DARI ZIP (1 KLIK)
----------------------------------------
- Pastikan PC memiliki koneksi internet sementara (hanya untuk unduh
  paket awal; setelah aktif, sistem berjalan 100% lokal/offline).
- Klik 2x file: PACKTRACK.bat
  (Jika muncul jendela konfirmasi Windows/UAC, klik "Yes").
- Pada instalasi pertama, script OTOMATIS menjalankan instalasi penuh:
  * Mengecek / menginstall Node.js v22 LTS & FFmpeg otomatis
  * Menginstall paket server (npm install)
  * Menyalakan layanan 24 jam + auto-startup via PM2
  * Membuka port Windows Firewall (3000 & 8889)
  * Menampilkan IP LAN server & membuka halaman Admin di browser
- Jika diklik lagi setelah terinstall, muncul menu pilihan 1-5
  (Restart, Cek Status/IP, Scanner USB-COM, dan Menu Uninstall).


2. HALAMAN YANG DIGUNAKAN SEHARI-HARI
-------------------------------------
- Admin CS (Cari Resi, Export MP4, Setting Storage & Kamera):
  http://localhost:3000/admin.html
  * PIN Admin dibuat saat instalasi pertama (acak 6 digit atau custom),
    dan bisa diubah kapan saja di Tab 2 "Storage, Start/Stop & Jadwal".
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
   - Klik "Scan Kamera Lokal" untuk auto-detect kamera di switch lokal atau
     scan range IP tertentu, lalu tambahkan ke daftar.
   - Atau isi IP kamera, URL RTSP, Meja, Zona, dan Prefix scanner manual.
   - Klik "Simpan cameras.json".


4. BARCODE SCANNER USB-HID PLUG & PLAY (REKOMENDASI TANPA MODE COM)
--------------------------------------------------------------------
Scanner tetap menggunakan mode default pabrik (USB Keyboard/HID), tanpa
ubah mode COM dan tanpa setting prefix di scanner:
- Layanan "packtrack-hid" (hid-bridge.js) otomatis berjalan via PM2.
- Buka admin.html -> Tab 3 -> klik "Barcode Pairing Scanner" -> cetak
  stiker barcode PAIR|CAM-xx untuk tiap meja.
- Colok scanner ke USB Hub, lalu tembak stiker PAIR|CAM-xx sekali untuk
  mengunci scanner tersebut ke pos mejanya masing-masing.

(Opsional) Jika memakai mode USB Virtual COM (serial-bridge.js):
- Cek daftar port COM: node serial-bridge.js --list
- Sesuaikan mapping di: config\serial_scanners.json
- Jalankan di PM2:
  pm2 start serial-bridge.js --name packtrack-serial
  pm2 save


5. UNINSTALL / RESET PENGATURAN
-------------------------------
Klik 2x file: PACKTRACK.bat -> pilih angka [5] lalu tekan ENTER.
Anda bisa memilih detail penghapusan:
  [1] Hentikan layanan & firewall saja (data/video aman)
  [2] Reset Fresh (hapus database & config, video tetap aman)
  [3] Hapus video rekaman & export saja
  [4] Uninstall Bersih (hapus layanan, DB, config & video; sisakan installer)
  [5] Hapus Folder Total (hapus permanen seluruh folder)
====================================================================
