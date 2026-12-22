# auto-absen

Auto absen MyBest UBSI lewat Mira API, dikontrol penuh dari Telegram bot. Zero dependency (Node.js >= 20, native `fetch`).

## Fitur

- Auto absen matkul saat dosen membuka sesi presensi.
- On/off auto global dan per matkul lewat tombol Telegram.
- Otomatis isi kuesioner persepsi (gate presensi MyBest) lalu submit presensi.
- Preset jawaban kuesioner global atau per matkul: rentang (`4-5`), fixed (`all5`, `all4`), atau map per kode (`f31=5,f32=4,default=3`).
- Komentar kuesioner F6 global atau per matkul.
- UI tombol inline Telegram (menu utama, daftar matkul, detail matkul, preset, status, log, bantuan) + slash command fallback.
- Cek presensi hanya di sekitar jadwal kuliah (WIB), tiap 15 detik selama jendela aktif. Di luar jendela tidak ada fetch presensi.
- Matkul yang sudah absen hari ini dilewati sampai jadwal berikutnya/hari berikutnya.
- Retry otomatis untuk error jaringan Telegram, prioritas IPv4 (`ipv4first`), dan backoff `Retry-After` untuk rate limit Mira.

## Cara kerja schedule-aware

1. Daftar matkul diambil dari Mira (`/v1/elearning/courses`): `hari`, `jam`, dan `token_absen`.
2. Waktu dihitung eksplisit di zona `Asia/Jakarta` (WIB), tidak tergantung timezone OS.
3. Sebuah matkul dicek presensinya hanya jika:
   - hari cocok dengan `hari` matkul,
   - waktu sekarang ada di jendela `jam_masuk - CLASS_WINDOW_BEFORE_MIN` s/d `jam_keluar + CLASS_WINDOW_AFTER_MIN`,
   - auto matkul itu ON,
   - belum tercatat sudah absen hari ini.
4. Di dalam jendela: cek `presence` tiap `POLL_INTERVAL_SEC` (default 15 detik). Kalau `questionnaire_required` isi kuesioner dulu, lalu kalau `can_submit` submit presensi.
5. Begitu presensi sukses atau Mira mengembalikan `present_today: true`, matkul ditandai selesai dengan key `YYYY-MM-DD|kode` dan tidak di-fetch lagi sisa hari itu. Besok jadwalnya masuk, otomatis dicek lagi.
6. Di luar semua jendela: tidak ada fetch presensi sama sekali. Daftar matkul di-refresh maks tiap 5 menit saat jam kuliah dan tiap 6 jam saat idle.
7. Matkul dengan jadwal yang tidak bisa di-parse tetap dicek (fail-safe).

Contoh dengan `CLASS_WINDOW_BEFORE_MIN=30` dan `CLASS_WINDOW_AFTER_MIN=60`:
matkul Selasa `09:10-10:50` dicek mulai `08:40 WIB` sampai `11:50 WIB`.

## Environment

| Variable | Wajib | Default | Keterangan |
|---|---|---|---|
| `MIRA_KEY` | ya | - | Personal API Key Mira (`muara_mira_...`) |
| `TELEGRAM_MIRA_CURZY_BOT_KEY` | ya | - | Token bot Telegram |
| `TELEGRAM_OWNER_ID` | ya | - | Chat ID owner, bot fail-closed selain ID ini |
| `MIRA_BASE_URL` | tidak | `https://api.muaraai.com/v1/mira` | Base URL Mira |
| `POLL_INTERVAL_SEC` | tidak | `15` | Interval cek presensi saat jendela jadwal aktif (detik) |
| `CLASS_WINDOW_BEFORE_MIN` | tidak | `15` | Mulai cek berapa menit sebelum jam masuk |
| `CLASS_WINDOW_AFTER_MIN` | tidak | `15` | Berhenti cek berapa menit setelah jam keluar |
| `TIMEZONE` | tidak | `Asia/Jakarta` | Zona waktu untuk jadwal dan log |
| `DATA_DIR` | tidak | `data` | Lokasi `state.json` dan `activity.log` |

Deployment VPS saat ini memakai `CLASS_WINDOW_BEFORE_MIN=30`, `CLASS_WINDOW_AFTER_MIN=60`.

## Menjalankan lokal

```bash
# isi .env
node src/index.js
```

## Deploy di VPS (pm2)

VPS: `curzy-vps-tencent`, direktori `/home/ubuntu/auto-absen`.

```bash
rsync -az --delete --exclude node_modules --exclude data ./ curzy-vps-tencent:/home/ubuntu/auto-absen/
ssh curzy-vps-tencent '
  chmod 600 /home/ubuntu/auto-absen/.env
  cd /home/ubuntu/auto-absen
  pm2 restart auto-absen --time 2>/dev/null || pm2 start src/index.js --name auto-absen --time
  pm2 save
'
ssh curzy-vps-tencent 'pm2 logs auto-absen --lines 30 --nostream'
```

Melihat log:
```bash
ssh curzy-vps-tencent 'pm2 logs auto-absen --lines 30 --nostream'
ssh curzy-vps-tencent 'tail -f /home/ubuntu/.pm2/logs/auto-absen-out.log'
```

Jalankan bot hanya di satu tempat (laptop atau VPS). Dua instance dengan token sama akan rebutan `getUpdates`.

## Menu Tombol Telegram

- `/start` atau `/menu` membuka menu utama.
- `▶️ Nyalakan Auto` / `⏸️ Matikan Auto` untuk auto global.
- `📚 Matkul & Auto` -> pilih matkul -> toggle auto matkul, `➕ Absen Matkul Ini`, `📝 Isi Kuesioner`, `⚙️ Atur Preset Matkul`.
- `⚙️ Preset Global` -> preset cepat rentang 4-5, semua 5, semua 4, rentang 3-5, reset.
- `📊 Status Lengkap` -> cek live semua matkul (manual, fetch sekarang).
- `📜 Log` -> 20 aktivitas terakhir dalam WIB (format kategori: `JADWAL AKTIF`, `KUESIONER`, `ABSEN`, `AUTO`, `PRESET`, `TELEGRAM`), tombol refresh.
- `❓ Bantuan`.

## Perintah Telegram (fallback)

| Perintah | Fungsi |
|---|---|
| `/menu` | Buka menu tombol |
| `/status` | Status auto + kehadiran live semua matkul |
| `/on` / `/off` | Nyalakan / matikan auto absen global |
| `/absen [kode/nama]` | Absen manual semua atau satu matkul |
| `/kuesioner [kode/nama]` | Isi kuesioner gate secara manual |
| `/matkul` | Daftar matkul, jadwal, preset efektif |
| `/preset` | Lihat preset |
| `/preset 4-5` | Set preset global rentang 4-5 |
| `/preset all5` | Set preset global semua 5 |
| `/preset 104 4-5` | Set preset khusus matkul kode 104 |
| `/preset 104 f31=5,f32=4,default=3` | Set preset map kode 104 |
| `/preset 104 reset` | Hapus override preset matkul 104 |
| `/komentar` | Lihat komentar |
| `/komentar <teks>` | Set komentar global |
| `/komentar 104 <teks>` | Set komentar khusus matkul 104 |
| `/komentar 104 reset` | Hapus override komentar matkul 104 |
| `/log` | Aktivitas terakhir (WIB) |

## Penyimpanan

- `data/state.json`: auto global, preset/komentar global, override per matkul (`auto`, `preset`, `comment`).
- `data/activity.log`: log aktivitas JSON lines ber-timestamp ISO UTC; UI menampilkan dalam WIB.

## Test

```bash
node --test tests/
```

Coverage: parsing preset (`range`, `fixed`, `map`), `buildAnswers` terhadap opsi form, konversi UTC ke WIB, parsing jadwal, batas jendela kuliah, dan fallback jadwal kosong.
