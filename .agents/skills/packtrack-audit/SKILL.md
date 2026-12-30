---
name: packtrack-audit-360
description: Audit menyeluruh 360 derajat untuk seluruh lini aplikasi PackTrack VMS (keamanan, bug logika, keandalan, performa, hardware/bridge, data/storage, UI/UX gudang, dan operasional Windows/PM2).
version: 2.1.0
scope: full-stack, hardware-integration, windows-ops, security-audit
---

# PACKTRACK VMS — CUSTOM SKILL: AUDIT 360 DERAJAT (v2.1)

## 0. Protokol Eksekusi Agen (Wajib Dipatuhi)

Sebelum dan selama menjalankan audit, ikuti 4 aturan eksekusi berikut:

1. **Inspeksi & Pembacaan Bertahap:** Baca file proyek secara bertahap per lapisan (**Backend & Core → Video & Storage → Hardware Bridges & Discovery → Frontend Web UI → Windows Ops & Release**) agar konteks tidak penuh (*overflow*) dan analisis tetap tajam di setiap baris kode.
2. **Zero Hallucination:** Dilarang keras menebak isi file, fungsi, atau perilaku kode yang belum dibaca secara langsung. Jika suatu file belum tersedia di workspace/lampiran, tandai secara eksplisit sebagai `Belum Dilampirkan / Tidak Ditemukan`.
3. **Berbasis Bukti Konkret:** Setiap temuan wajib menyertakan **nama file**, **fungsi/endpoint**, dan **baris atau cuplikan kode aktual** beserta dampak operasional nyata di gudang.
4. **Verifikasi Runtime (Khusus Lingkungan IDE/Agen):** Jika memiliki akses terminal/browser (seperti di Antigravity), lakukan *smoke-test* non-destruktif (cek syntax, uji endpoint `/api/status` & `/api/scan`, serta inspeksi responsivitas UI) untuk memvalidasi temuan statis.

---

## 1. Tujuan & Peran Auditor

Bertindaklah sebagai **Principal Software Architect, Security Auditor, & Warehouse Systems Engineer** yang mengaudit **PackTrack VMS** secara menyeluruh (atas–bawah, kanan–kiri, 360 derajat) untuk lingkungan operasional gudang 24/7 berbasis **Windows + Node.js v22 + Express + SQLite/JSON + FFmpeg + PM2 + MediaMTX + Barcode Scanner (Panda PRJ-300R / PRJ-BT888-2D)**.

---

## 2. Peta Lengkap Lini Aplikasi yang Diaudit

Pastikan audit menyentuh seluruh 7 lapisan berikut:

1. **Core Backend & Versioning:** `server.js`, `version.js`, `package.json`, `version.json`
2. **Video Pipeline & Streaming:** `recorder.js`, `mediamtx/mediamtx.yml`
3. **Storage, Retention & Backup:** `cleanup.js`
4. **Hardware Bridges & Discovery:** `hid-bridge.js`, `serial-bridge.js`, `camera-discovery.js`
5. **Frontend Web UI:** `public/admin.html`, `public/display.html`, `public/scanner.html`
6. **Windows Deployment & Release:** `PACKTRACK.bat`, `install.ps1`, `BUILD_RELEASE.bat`, `README.txt`, `.gitignore`
7. **Hardware Integration:** Panda PRJ-300R (2.4G / BT HID / BT SPP / USB) & Panda PRJ-BT888-2D (USB HID-KBW / USB Virtual COM / RS232 / Batch QR)

---

## 3. Checklist Audit 360 Derajat (8 Pilar Utama)

### Pilar 1 — Keamanan & Kontrol Akses (Security)

- [ ] **Autentikasi & PIN Admin:** Cek konsistensi middleware `requireAdmin` di semua endpoint sensitif (`/api/config`, `/api/storage/*`, `/api/scans/*`, `/api/export`, `/api/backup`, `/api/recording/control`, `/api/export-csv`, endpoint discovery & HID pairing).
- [ ] **Eksposur Video Mentah & Klip Export:** Pastikan folder `records/` dan `cctv_records/` tidak bisa diakses langsung lewat browser tanpa PIN Admin (termasuk jika `record_root` salah diarahkan ke dalam `public/`), serta evaluasi proteksi `/exports/:filename` yang saat ini dapat diakses tanpa `requireAdmin`.
- [ ] **Brute-Force & Kebocoran PIN:** Cek rate-limiting/lockout pada `/api/auth/verify`, penyimpanan PIN plaintext di `config/settings.json`, dan paparan `?pin=` di URL query string (`/api/export-csv?pin=...`) yang bisa terekam di browser history/log.
- [ ] **Command & Argument Injection:** Audit semua pemanggilan `spawn()` / `execFileSync()` (FFmpeg `drawtext`/`concat` di `server.js`, PowerShell `FolderBrowserDialog` di `/api/storage/native-pick`, `serial-bridge.js`, `hid-bridge.js`, `PACKTRACK.bat`, `install.ps1`).
- [ ] **Path Traversal & File Access:** Audit `/exports/:filename`, `/api/storage/browse`, `/api/storage/test`, dan penghapusan file export agar tidak bisa membaca/menulis/menghapus direktori sistem di luar batas aman.
- [ ] **XSS (Cross-Site Scripting):** Audit semua penggunaan `innerHTML` dan atribut `onclick="..."` di `admin.html`, `display.html`, `scanner.html`. Pastikan `esc()` diterapkan konsisten dan aman terhadap *JS string breakout*.
- [ ] **SSRF / Penyalahgunaan Network Scan (`camera-discovery.js`):** Pastikan endpoint discovery diproteksi `requireAdmin`, batas `MAX_SCAN_IPS` (1024) ditegakkan, dan tidak bisa disalahgunakan untuk memindai jaringan di luar LAN lokal.
- [ ] **Kebocoran Kredensial:** Cek `maskRtspUrl` / `unmaskRtspUrl`, default password hardcoded (`PackTrack2026` di `server.js`, `camera-discovery.js`, `mediamtx.yml`, `BUILD_RELEASE.bat`), serta keamanan file backup.
- [ ] **Supply Chain & Eksekusi Installer:** Audit pola `irm ... | iex` di `install.ps1` (tidak ada verifikasi hash/signature, download ke `%TEMP%\packtrack_runner.ps1` lalu run as Admin).

### Pilar 2 — Fungsionalitas & Bug Logika (Business Logic)

- [ ] **Alur Scan 4 Lapis (`/api/scan`):**
  - Deteksi prefix (`C01|`) vs `cam_id` langsung, urutan kecocokan prefix (prefix panjang vs pendek), case-sensitivity, dan pembersihan karakter kontrol.
  - Filter panjang minimal resi (`min_resi_length`) & penolakan kode noise/SKU.
  - Anti-duplikat: Lapis 1 (debounce cepat di pos sama), Lapis 2 (duplikat tegas HTTP 409), Lapis 3 (Mode `REPACK` 30 detik, hapus export lama, simpan jejak di `note`).
- [ ] **Sharing Kamera (`record_from`):** Cek `resolveRecordSource` (deteksi loop, rantai multi-hop, kamera induk nonaktif, konsistensi `record_cam` saat scan normal, repack, dan export MP4 meski `cameras.json` diubah belakangan).
- [ ] **Jadwal Operasional (`evaluateRecordingState`):** Cek sinkronisasi antara `server.js` dan `recorder.js` untuk shift malam lintas tengah malam (`22:00–06:00`), batas menit inklusif/eksklusif, hari Minggu (`0`), dan override manual (`on`/`off`/`auto`).
- [ ] **Export MP4 (`/api/export`):** Cek perhitungan `pre_sec`/`post_sec`, overlap lintas 2–3 segmen `.mkv`, akurasi `inpoint` / `-ss` / `-t`, perilaku saat memotong segmen `.mkv` yang masih aktif ditulis FFmpeg, dan 3 mode (`wm_fast`, `wm_720`, `copy`).
- [ ] **Encoding Karakter (Mojibake):** Cek karakter rusak (`Â·`, `â€”`, `âš `, `ðŸ’¾`, `â‰ `) di `.js`, `.html`, dan `README.txt` akibat ketidakcocokan UTF-8 / Windows-1252.

### Pilar 3 — Keandalan, Konkurensi & Pemulihan (Reliability)

- [ ] **Skenario Disk Penuh (0 MB):** Cek perilaku FFmpeg di `recorder.js` jika kapasitas hard disk habis (0 MB) sebelum siklus `cleanup.js` (tiap 15 menit) sempat menghapus file lama — apakah terjadi *crash-loop* tiap 30 detik, file `.mkv` 0-byte menumpuk, atau proses hang.
- [ ] **Race Condition & Atomic Write:**
  - Penulisan bersamaan ke `settings.json`, `cameras.json`, `hid_scanners.json`, atau `packtrack_scans.json` (`writeFileSync` non-atomik berisiko korup jika mati listrik atau ada request paralel).
  - Konkurensi export (`activeExports` & `MAX_CONCURRENT_EXPORTS = 2`), pembersihan file `concat_*.txt` saat error, dan ketiadaan timeout jika proses FFmpeg hang.
- [ ] **Process Lifecycle & Graceful Shutdown:**
  - `recorder.js`: kirim `q\n` ke FFmpeg + fallback `SIGKILL` (1,5 detik) agar file `.mkv` terfinalisasi rapi dan tidak meninggalkan zombie `ffmpeg.exe`.
  - `serial-bridge.js` & `hid-bridge.js`: pemulihan worker PowerShell saat crash, USB cabut-colok, atau server belum aktif (`fetchWithRetry`).
- [ ] **Memory & Handle Leaks:** Cek pertumbuhan `sseClients`, `recentEvents`, `repackArmed`, `lastScanMap`, `lastSeenSavedMap`, `stderrBuf`, serta cleanup socket/timer di `camera-discovery.js`.

### Pilar 4 — Performa & Efisiensi Sumber Daya (Performance)

- [ ] **Event Loop & Synchronous I/O:** Audit `readdirSync`, `statSync`, `writeFileSync` pada endpoint panas (`/api/status`, `/api/display-state`, `/api/scan`, `/api/export`) saat folder kamera berisi ribuan `.mkv`.
- [ ] **Beban CPU & Disk I/O:** Dampak export `libx264 -preset ultrafast -threads 0` terhadap kelancaran rekaman live FFmpeg pada PC gudang spesifikasi rendah.
- [ ] **Skalabilitas Database:** Performa `LIKE '%...%'`, `UPPER(resi)` tanpa index case-insensitive, `getTodaySummary` tanpa index `scan_time_ms`, dan beban `json-local` saat data mencapai puluhan ribu baris.
- [ ] **Efisiensi Polling & DOM:** Evaluasi polling 15 detik (`loadStatus`, `fetchDisplayState`) + SSE + render ulang DOM tiap 1 detik di `display.html`.

### Pilar 5 — Integrasi Hardware, Bridge & Jaringan

- [ ] **HID Bridge (`hid-bridge.js` — Windows Raw Input):**
  - *Keystroke leakage:* `RIDEV_INPUTSINK` hanya menyadap (tidak memblokir), sehingga ketikan scanner tetap masuk ke jendela aktif (browser/admin/notepad) jika tidak diantisipasi.
  - Akurasi `ToUnicode` + `st.ShiftDown` + `GetKeyState(0x14)` (CapsLock) pada kecepatan scan tinggi dan karakter simbol (`|`, `-`), serta timeout buffer `3000ms`.
  - Stabilitas `deviceId` (`RIDI_DEVICENAME`) saat dongle/kabel USB dipindah port, dan risiko keamanan pairing fisik via barcode `PAIR|CAM-xx`.
  - Kompilasi C# `Add-Type` saat startup (file sementara di `%TEMP%`, potensi *false positive* Windows Defender).
- [ ] **Serial Bridge (`serial-bridge.js` — USB Virtual COM / BT SPP):**
  - Kompatibilitas parameter `9600, 8N1` (cocok dengan default Panda PRJ-BT888-2D), split CR/LF vs fallback flush `180ms`, dan interaksi debounce (`1500ms` di bridge vs `dup_debounce_sec` di server).
- [ ] **Camera Discovery (`camera-discovery.js`):**
  - Filter adapter virtual/VPN (`Tailscale`, `ZeroTier`, `vEthernet`, `100.64.0.0/10`), potensi error `decodeURIComponent` pada ONVIF `Scopes` yang tidak standar, dan dukungan RTSP Digest Auth (RFC 2617 `qop="auth"` belum didukung di `buildDigestHeader`, baru RFC 2069).
- [ ] **Kesesuaian Scanner Panda:**
  - **PRJ-BT888-2D:** USB Virtual COM (`$>: S0F0216.<$`) untuk `serial-bridge.js`, atau USB HID-KBW (dengan `hid-bridge.js` via `PAIR|CAM-xx` tanpa perlu prefix, atau `scanner.html` dengan prefix/Batch QR).
  - **PRJ-300R:** Sangat cocok dengan `hid-bridge.js` (mode 2.4G/BT HID + `PAIR|CAM-xx` tanpa butuh fitur custom prefix di scanner) atau BT SPP ke `serial-bridge.js`.
- [ ] **MediaMTX (`mediamtx/mediamtx.yml`):** Sinkronisasi manual dengan `cameras.json`, konflik port (`8888`/`8889`), dan beban bandwidth menarik main stream + sub stream bersamaan.

### Pilar 6 — Integritas Data, Storage, FIFO & Backup

- [ ] **Konflik File Locking Windows (`EBUSY` / `EPERM`):** Audit bagaimana `cleanup.js` dan `/api/backup` menangani error saat file `.mkv` masih dikunci FFmpeg atau `packtrack.db` / `packtrack.db-wal` masih dikunci SQLite aktif di Windows (perhatikan blok `catch {}` kosong yang berpotensi menelan error diam-diam).
- [ ] **SQLite & JSON Fallback:** Cek pragma SQLite (`WAL`, `busy_timeout`, `synchronous`), migrasi kolom `record_cam`, dan konsistensi data jika berpindah engine.
- [ ] **FIFO Cleanup (`cleanup.js`):** Perlindungan `SAFE_AGE_MS` (30 menit), akurasi `statfsSync` jika `record_root` dan `export_dir` di drive berbeda, skenario disk penuh oleh file non-PackTrack, dan referensi `export_file` di DB yang menggantung setelah MP4 lama dihapus.
- [ ] **Keamanan Hot-Copy Backup:** `fs.copyFileSync` pada `packtrack.db` yang sedang aktif ditulis (di `cleanup.js` & `/api/backup`) berisiko menghasilkan salinan korup; evaluasi penggunaan `VACUUM INTO` atau SQLite backup API, serta ketersediaan alur *restore*.

### Pilar 7 — UI, UX & Ergonomi Operasional Gudang

- [ ] **`admin.html`:** Kemudahan alur CS (cari resi → potong/putar MP4 → salin teks banding → update status), visibilitas batas 200 baris, konfirmasi aksi destruktif, dan peringatan perubahan belum disimpan pada tab Kamera/Storage.
- [ ] **`display.html` (Layar TV):** Keterbacaan jarak 3–5 meter, kepadatan grid (1–12+ kamera), penanganan *autoplay policy* browser untuk WebAudio & TTS setelah reload/mati listrik, serta kejelasan alert Duplikat vs Invalid vs Kamera Mati.
- [ ] **`scanner.html` (HP/PC Meja):** Keandalan auto-focus (`1800ms`) agar tidak mengganggu saat memilih dropdown/checkbox, feedback audio/visual cepat, dan responsivitas layar HP.

### Pilar 8 — Operasional Windows, Installer & Maintainability

- [ ] **Installer & Updater (`install.ps1`, `PACKTRACK.bat`, `BUILD_RELEASE.bat`):**
  - **Simetri Stop/Restart PM2 di `install.ps1`:** Pastikan seluruh layanan yang di-`pm2 stop` saat update (`packtrack-server`, `packtrack-recorder`, `packtrack-cleanup`, `packtrack-hid`, dan `packtrack-serial`) di-restart kembali secara simetris tanpa ada layanan aktif yang tertinggal dalam kondisi mati.
  - **Keamanan File Config saat Update:** Pastikan `config/`, `data/`, `records/`, `exports/` aman; cek apakah `mediamtx/mediamtx.yml` ikut tertimpa saat update.
  - **Keamanan Uninstall `PACKTRACK.bat`:** Pastikan `U_OPT3`/`U_OPT4`/`U_OPT5` tidak bisa menghapus root drive (mis. jika `record_root` salah diisi `D:\`).
  - **Template Release (`BUILD_RELEASE.bat`):** Cek perbedaan default `enabled=$true` (di template ZIP) vs `enabled: false` (di `server.js`), serta keamanan regex patch `cd /d "%~dp0"`.
- [ ] **Sinkronisasi Versi (`version.js`):** Pastikan seluruh layanan (`server.js`, `recorder.js`, `cleanup.js`, `serial-bridge.js`, `hid-bridge.js`) memakai `version.js` secara seragam dan tidak bentrok dengan `UI_VERSION` di frontend.
- [ ] **Observability & Maintainability:** Rotasi log PM2 (agar tidak membengkak berbulan-bulan), eliminasi duplikasi kode (`evaluateRecordingState` & `resolveRecordSource` di `server.js` dan `recorder.js`), dan audit `.gitignore`.

---

## 4. Matriks Alur Lintas-Lini (Cross-Layer)

Audit wajib menelusuri 4 alur end-to-end berikut untuk menemukan celah integrasi:

1. **Scan → Bridge (`hid`/`serial`/`scanner.html`) → `server.js` → DB → SSE → `display.html`**
2. **Kamera (`camera-discovery.js`) → `cameras.json` → `recorder.js` → `.mkv` → `/api/export` → `cleanup.js`**
3. **Admin UI (`admin.html`) → `/api/config/*` → File JSON → Auto-Reload (`recorder.js`, `serial-bridge.js`, `hid-bridge.js`, `cleanup.js`)**
4. **Release (`BUILD_RELEASE.bat`) → Install/Update (`install.ps1` / `PACKTRACK.bat`) → PM2 Startup → Uninstall**

---

## 5. Matriks Prioritas Temuan (Severity)

| Level | Kode | Kriteria | Target Tindakan |
| :--- | :---: | :--- | :--- |
| **Critical** | `P0` | Celah keamanan kritis (RCE/Injection/Bypass auth), kehilangan data/video permanen, atau crash total layanan. | Perbaiki segera sebelum produksi/rilis. |
| **High** | `P1` | Bug logika serius (duplikat lolos, salah kamera saat export, jadwal meleset, service gagal restart saat update), memory/process leak, atau kegagalan bridge. | Perbaiki pada rilis berikutnya. |
| **Medium** | `P2` | Masalah performa pada skala besar, UX membingungkan operator/CS, edge-case protokol (Digest qop, non-atomic write), atau duplikasi kode berisiko. | Jadwalkan dalam fase stabilisasi. |
| **Low / Info** | `P3` | Kosmetik, mojibake teks, hardening tambahan, atau saran peningkatan maintainability. | Perbaiki saat refactoring/poles. |

---

## 6. Format Output Laporan Audit (Wajib Diikuti)

Saat skill ini dijalankan, susun laporan dengan struktur berikut:

1. **Ringkasan Eksekutif & Skor Kesehatan 360°**
   - Daftar file yang **sudah diaudit** vs **belum dilampirkan / tidak ditemukan**.
   - Tabel 8 Pilar: Status (`Baik` / `Perlu Perbaikan` / `Kritis`), Skor (`0–100`), Jumlah Temuan (`P0 / P1 / P2 / P3`), dan Catatan Utama.
2. **Daftar Temuan Prioritas (Urut P0 → P3)**
   - Format tiap temuan:
     - `### [ID] [P0/P1/P2/P3] Judul Singkat`
     - **Lini:** Pilar terkait
     - **Lokasi:** `nama_file.js` → `namaFungsi()` / endpoint `/api/...`
     - **Akar Masalah:** Penjelasan teknis berbasis kode aktual.
     - **Dampak di Gudang:** Konsekuensi nyata saat operasional berjalan.
     - **Rekomendasi Perbaikan:** Langkah konkret atau cuplikan kode siap pakai.
     - **Cara Verifikasi:** Langkah uji untuk memastikan masalah sudah teratasi.
3. **Analisis Alur Lintas-Lini (Cross-Layer)**
   - Ringkasan celah integrasi dari 4 alur end-to-end.
4. **Roadmap Perbaikan Terprioritas**
   - **Fase 1 — Hotfix Segera (P0 & P1):** Wajib dibereskan sebelum produksi/rilis.
   - **Fase 2 — Stabilisasi 24/7 (P2):** Penting untuk operasi jangka panjang.
   - **Fase 3 — Poles & Maintainability (P3):** Kenyamanan tim gudang & kerapian kode.