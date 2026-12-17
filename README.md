# WebBridge - AI File Connector

Koneksi AI chat web (Claude, Qwen, dan DeepSeek) ke file lokal via browser extension + local bridge server.

## Arsitektur

```
Browser (AI Chat Site)
  ↕ Chrome Extension (content script + background service worker)
  ↕ WebSocket ws://127.0.0.1:9800
Node.js Bridge Server
  ↕ File System API
Local Files (dalam workspace)
```

## Quick Start

### 1. Start Bridge Server

```bash
cd server
npm install
npm start
```

Atau double-click `server/start.bat` (Windows).

Server menampilkan **Server URL** berisi token, misalnya `ws://127.0.0.1:9800/?token=…`. Token disimpan di `~/.webbridge-token` (hapus file itu lalu restart untuk menggantinya).

### 2. Install Extension

1. Buka `chrome://extensions`
2. Aktifkan "Developer mode"
3. Klik "Load unpacked"
4. Pilih folder `extension/`
5. Buka popup WebBridge, tempel Server URL dari jendela server, klik **Reconnect** (cukup sekali)

### 3. Sync Workspace VS Code (Windows)

Urutan penentuan workspace saat server start:

1. Argumen CLI: `start.bat "C:\path\to\project"` / `node server.js "C:\path\to\project"`.
2. Workspace tersimpan di `server/workspace.json` (hasil Set Workspace terakhir).
3. Auto-detect folder VS Code terakhir dari `%APPDATA%\Code\User\globalStorage\storage.json`.

Bisa diganti kapan saja lewat popup WebBridge → Set Workspace. Bridge membatasi baca/tulis ke folder itu (kecuali Global Access aktif).

### 4. Gunakan

- Buka Claude, Qwen, atau DeepSeek
- Klik tombol 🔗 (kanan bawah) untuk mengaktifkan WebBridge **di chat itu**; klik lagi untuk mematikan. Setelah pindah chat atau reload, klik lagi
- Chat seperti biasa: minta AI membaca, menulis, mengedit, atau mencari file di workspace kamu
- WebBridge mengeksekusi tool file secara otomatis. `run_command`, `open_app`, `close_app`, dan hapus file/folder selalu minta persetujuan lewat dialog; begitu juga menulis `package.json` dan isi `.husky/` atau `.vscode/` (bisa dijalankan alat lain); dengan Global Access, semua tulis/pindah/salin
- Jika kolom chat berisi ketikan Anda, agent menunggu. Kalau ketikan itu Anda kirim, hasil tool yang tertunda dibuang
- `timeout` pada `run_command` dalam milidetik, angka di bawah 1000 dianggap detik (maksimal 120 detik). Program yang ditinggalkan berjalan di latar tidak ikut dihentikan tombol Stop

## Fitur

| Fitur | Status |
|-------|--------|
| Read file / lines | ✅ |
| Write / Create file | ✅ |
| Edit file (find & replace / patch) | ✅ |
| Delete file & directory | ✅ |
| Create directory | ✅ |
| Move / Copy file | ✅ |
| Search files (glob + teks di dalam file) | ✅ |
| File info & tree listing | ✅ |
| Automated Agent tool execution | ✅ |
| Workspace sandbox & security | ✅ |
| Countdown cooldown / rate limit / jeda kirim (realtime, 50 ms) | ✅ |
| Tombol ⏹ Stop untuk menghentikan agent | ✅ |

## Security

- Server hanya bind ke `127.0.0.1` (tidak bisa diakses dari luar)
- Operasi file di-sandbox ke workspace yang di-set. `run_command` **tidak** di-sandbox (workspace hanya folder awalnya), karena itu selalu minta persetujuan
- AI tidak bisa mengubah workspace atau Global Access; hanya lewat popup
- Path traversal dilindungi (tidak bisa akses file di luar workspace)
- Proteksi symlink/junction dan proteksi workspace root
- Hapus folder berisi butuh `recursive: true`
- Setiap sambungan wajib membawa token; dari browser hanya extension ini yang diterima (ID dikunci lewat `key` di `manifest.json`)
- Folder `.git`, folder `server/` dan `extension/` milik bridge ini tidak bisa diubah lewat tool file, juga saat Global Access
- Global Access hanya berlaku sampai server dimatikan
- Hasil tool di atas 50.000 karakter dipotong sebelum dikirim ke chat
- Max file size 10MB
- Max WebSocket payload 128MB

## Tombol Stop

Saat agent berjalan, tombol **⏹ Stop** muncul di status bar (kanan bawah). Jika salah memberi perintah, klik Stop lalu ketik perintah baru di chat. Stop akan:

1. membatalkan hitung mundur dan tool call yang sedang ditunggu,
2. membunuh `run_command` yang masih berjalan di bridge server,
3. menekan tombol stop bawaan AI (Claude/Qwen/DeepSeek) agar AI berhenti menjawab,
4. menandai jawaban yang terpotong sebagai "sudah ditangani" sehingga tool call setengah jadi tidak dieksekusi.

Tool file yang sudah terkirim ke server (mis. `write_file`) berjalan sangat cepat dan tetap selesai; yang dibatalkan adalah langkah-langkah berikutnya.

## Test

```bash
cd server
npm install
npm test
```

## Supported AI Sites

- Claude (claude.ai)
- Qwen (chat.qwen.ai, chat.qwenlm.ai, tongyi.aliyun.com)
- DeepSeek (chat.deepseek.com)
