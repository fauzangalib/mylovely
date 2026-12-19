# MyLovely Server

Backend untuk **MyLovely**, aplikasi lokasi teman yang ringan: lihat lokasi
teman segrup di peta, tanpa 3D/avatar/chat yang bikin berat. Aplikasi
Android-nya (menyusul) mengirim lokasi di latar belakang ke server ini.

Server ini **tanpa dependensi npm sama sekali** — hanya Node.js bawaan
(`http`, `crypto`, `fs`), jadi deploy-nya gampang dan ringan.

## Menjalankan di lokal

Butuh Node.js >= 18.

```bash
cd mylovely-server
npm start
# MyLovely server jalan di 0.0.0.0:3000, data: .../data.json
```

Environment variable:

| Variabel    | Default       | Keterangan                                   |
|-------------|---------------|----------------------------------------------|
| `PORT`      | `3000`        | Port dengar. Di Altare terisi otomatis.      |
| `DATA_FILE` | `./data.json` | Lokasi file penyimpanan data JSON.           |

Cek server hidup:

```bash
curl http://localhost:3000/
# {"ok":true,"app":"MyLovely","version":"0.2.0"}
```

## API

Semua request/response JSON. Endpoint selain `/`, `/register`, `/login`
butuh header `Authorization: Bearer <token>`.

| Method | Endpoint                    | Keterangan                                        |
|--------|-----------------------------|---------------------------------------------------|
| GET    | `/`                         | Health check                                      |
| POST   | `/register`                 | Daftar `{username, password, displayName?}` -> `{token, user}` |
| POST   | `/login`                    | Login `{username, password}` -> `{token, user}`   |
| POST   | `/logout`                   | Hapus token yang sedang dipakai                   |
| GET    | `/me`                       | Profil + lokasi terakhir saya                     |
| POST   | `/groups`                   | Buat grup `{name}` -> grup + kode undangan        |
| POST   | `/groups/join`              | Gabung grup `{code}`                              |
| GET    | `/groups`                   | Grup saya + anggota + lokasi mereka               |
| GET    | `/groups/:id/locations`     | Lokasi terakhir anggota grup                      |
| POST   | `/groups/:id/leave`         | Keluar dari grup                                  |
| POST   | `/location`                 | Kirim lokasi `{lat, lng, accuracy?, battery?, timestamp?}` |
| POST   | `/sharing`                  | Nyalakan/matikan berbagi `{enabled: true/false}`  |
| POST   | `/profile`                  | Ubah profil `{displayName?, avatar?}` (avatar: data URI/base64 JPEG/PNG/WebP maks 150 KB; `null` = hapus foto) |
| GET    | `/history?date=YYYY-MM-DD`  | Riwayat perjalanan saya pada tanggal itu (hari Asia/Jakarta/WIB) |
| GET    | `/groups/:id/history?userId=&date=` | Riwayat anggota grup (hanya sesama anggota) |

Catatan privasi: kalau `sharing` mati, lokasi pengguna disembunyikan dari
anggota grup lain (dikirim sebagai `null`), walaupun HP-nya masih
mengirim update; riwayatnya juga disembunyikan dari anggota lain.

Profil & riwayat (v0.2.0): objek `user` dan anggota grup kini berisi
`displayName` dan `avatar` (data URI foto profil atau `null`). Foto
maks 150 KB setelah decode; karena ikut terkirim di daftar anggota,
grup kecil tetap ringan, tapi jangan pakai foto raksasa. Setiap
`POST /location` juga dicatat ke riwayat perjalanan dengan penipisan:
titik yang <50 m dari titik terakhir dan <5 menit sejak titik terakhir
dilewati. Riwayat disimpan maks **30 hari** dan **5000 titik/pengguna**
(dipangkas saat menulis), jadi `data.json` tumbuh terbatas — kira-kira
beberapa ratus KB per pengguna aktif. Batas hari riwayat memakai
Asia/Jakarta (WIB, UTC+7). Password disimpan sebagai hash scrypt, token login
disimpan sebagai hash SHA-256 — tidak ada password/token asli di disk.

### Contoh alur

```bash
# 1. Daftar (simpan token-nya)
curl -s -X POST http://localhost:3000/register \
  -H 'Content-Type: application/json' \
  -d '{"username":"fauzan","password":"rahasia123"}'
# {"token":"<TOKEN>","user":{"id":"...","username":"fauzan","sharing":true}}

TOKEN=<TOKEN dari langkah 1>

# 2. Buat grup, dapat kode undangan buat teman
curl -s -X POST http://localhost:3000/groups \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"Teman Nongkrong"}'
# {"group":{...,"code":"K7PX2A",...}}

# 3. Teman daftar lalu gabung pakai kode itu
curl -s -X POST http://localhost:3000/groups/join \
  -H "Authorization: Bearer $TOKEN_TEMAN" -H 'Content-Type: application/json' \
  -d '{"code":"K7PX2A"}'

# 4. Kirim lokasi (dari aplikasi Android, di latar belakang)
curl -s -X POST http://localhost:3000/location \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"lat":-6.2088,"lng":106.8456,"accuracy":12,"battery":87}'

# 5. Lihat lokasi semua anggota grup
curl -s http://localhost:3000/groups/<GROUP_ID>/locations \
  -H "Authorization: Bearer $TOKEN"

# 6. Matikan berbagi lokasi
curl -s -X POST http://localhost:3000/sharing \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"enabled":false}'
```

## Deploy di Altare

Altare App Hosting deploy dari repository GitHub dan menjalankan Node.js;
aplikasi harus dengar di `0.0.0.0:$PORT` (server ini sudah begitu) dan
HTTPS + WebSocket disediakan Altare di edge.

1. Buat repository GitHub baru, misalnya `mylovely-server`, lalu push
   folder ini ke sana.
2. Di console Altare: **Apps -> New app**, pilih repository itu.
   Altare mendeteksi Node.js; perintah start-nya `npm start`
   (sudah ada di `package.json`).
3. Environment variable: `PORT` terisi otomatis oleh Altare, tidak perlu
   diatur. `DATA_FILE` boleh dibiarkan default.
4. Deploy. Aplikasi dapat alamat HTTPS seperti
   `mylovely-server.go.altare.global`.
5. Setiap `git push` ke branch utama akan deploy ulang.

### Pasang domain api.skippertechno.com

1. Di Altare, buka app-nya -> **Network** -> tambahkan domain
   `api.skippertechno.com`. Console akan menunjukkan target CNAME-nya.
2. Di Cloudflare (DNS skippertechno.com), tambahkan record:
   - Type: `CNAME`, Name: `api`, Target: alamat dari Altare,
     Proxy status: **DNS only** (awan abu-abu) supaya sertifikat HTTPS
     dari Altare bisa terbit.
3. Tunggu beberapa menit; Altare mengurus sertifikat HTTPS-nya.
   Setelah itu API bisa diakses di `https://api.skippertechno.com/`.

Domain utama `skippertechno.com` tidak diganggu sama sekali.

## Keterbatasan MVP & langkah berikutnya

- **Penyimpanan file JSON**: filesystem Altare bisa reset saat redeploy,
  jadi akun/grup/foto/riwayat bisa hilang. Ini cukup untuk tes awal;
  langkah berikutnya pindah ke **PostgreSQL** (Altare menyediakan,
  tinggal attach ke app) sebelum dipakai beneran oleh teman-teman.
  File juga ditulis ulang utuh tiap update lokasi — dengan riwayat
  30 hari file membesar, makin terasa perlunya PostgreSQL.
- Belum ada WebSocket/push: aplikasi Android nanti polling
  `GET /groups/:id/locations` berkala, atau kita tambah WebSocket.
- Belum ada reset password, hapus akun, dan moderasi grup
  (kick anggota, ganti kode undangan).
- Rate limit masih per IP di memori (300 request/menit, 30 percobaan
  login/register per menit).
- Berikutnya: PostgreSQL, lalu Play Store kalau sudah ramai.
  (Aplikasi Android-nya sudah jadi: foto profil di pin peta +
  riwayat perjalanan sejak v0.2.0 — fitur itu butuh server ini
  versi 0.2.0 ter-deploy dulu.)
