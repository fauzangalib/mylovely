# MyLovely Server

Backend untuk **MyLovely**, aplikasi lokasi **pasangan** yang ringan:
dua orang saling terhubung memakai kode pasangan, lalu saling melihat
lokasi dan riwayat perjalanan di peta — tanpa 3D/avatar/chat yang
bikin berat. Aplikasi Android-nya mengirim lokasi di latar belakang
ke server ini.

Sejak **v0.3.0** modelnya pasangan (satu pengguna = satu pasangan),
menggantikan model grup di v0.1/v0.2. Endpoint grup lama masih ada
(deprecated, lihat di bawah) supaya data lama tidak rusak, tapi
aplikasi tidak lagi memakainya.

Server ini **tanpa dependensi npm sama sekali** — hanya Node.js bawaan
(`http`, `crypto`, `fs`), jadi deploy-nya gampang dan ringan.

## Cara pairing pasangan

1. Setiap pengguna otomatis punya **kode pasangan** (`partnerCode` /
   `myCode`): 6 karakter huruf/angka tanpa karakter yang membingungkan
   (`0`, `O`, `1`, `I`, `L`), unik untuk tiap pengguna. Kode dibuat
   saat daftar; akun lama (data v0.1/v0.2) otomatis diberi kode saat
   server start / login / membuka `/me`, jadi tidak perlu daftar ulang.
2. Berikan kodemu ke pasanganmu. Pasanganmu memasukkannya lewat
   `POST /partner/connect` (huruf besar/kecil tidak masalah).
3. Keduanya langsung terhubung dua arah. Satu pengguna hanya bisa
   punya **satu** pasangan: kalau salah satu sudah terhubung dengan
   orang lain, permintaan ditolak (`409`) sampai hubungan lama
   diputuskan dulu.
4. Setelah terhubung, `GET /partner` mengembalikan profil + lokasi
   terakhir pasangan, dan `GET /partner/history` riwayat
   perjalanannya. Kalau pasangan mematikan berbagi lokasi
   (`sharing: false`), lokasinya dikirim sebagai `null` dan
   riwayatnya disembunyikan (daftar kosong).
5. `POST /partner/disconnect` memutuskan hubungan dari kedua sisi
   sekaligus. `POST /partner/code/regenerate` membuat kode baru
   (kode lama tidak berlaku lagi) — boleh dilakukan kapan saja,
   termasuk saat sedang berpasangan, dan tidak memutus hubungan
   yang sudah ada. Ganti kode kalau kodemu tersebar ke orang lain.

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
# {"ok":true,"app":"MyLovely","version":"0.3.1"}
```

## API

Semua request/response JSON. Endpoint selain `/`, `/register`, `/login`
butuh header `Authorization: Bearer <token>`. Pesan error berbahasa
Indonesia di field `error`.

### Akun & pasangan (utama, v0.3.0)

| Method | Endpoint                     | Keterangan                                        |
|--------|------------------------------|---------------------------------------------------|
| GET    | `/`                          | Health check, berisi `version`                    |
| POST   | `/register`                  | Daftar `{username, password, displayName?}` -> `{token, myCode, user}` |
| POST   | `/login`                     | Login `{username, password}` -> `{token, myCode, user}` |
| POST   | `/logout`                    | Hapus token yang sedang dipakai                   |
| GET    | `/me`                        | Profil + lokasi terakhir saya + `myCode`/`partnerCode` + ringkasan `partner` (`{id, username, displayName}` atau `null`) |
| GET    | `/partner`                   | `{partner, myCode}` — `partner` berisi `{id, username, displayName, avatar, sharing, location}` atau `null` kalau belum berpasangan; `location` null kalau pasangan mematikan berbagi |
| POST   | `/partner/connect`           | Terhubung ke pasangan `{code}`. Error: format kode salah `400`, kode tidak ditemukan `404`, kode sendiri `400`, saya/pemilik kode sudah berpasangan `409` |
| POST   | `/partner/disconnect`        | Putuskan hubungan pasangan (kedua sisi). Aman dipanggil walau belum berpasangan |
| POST   | `/partner/code/regenerate`   | Buat kode pasangan baru -> `{myCode}`. Hubungan yang ada tidak terpengaruh |
| GET    | `/partner/history?date=YYYY-MM-DD` | Riwayat perjalanan pasangan pada tanggal itu (hari Asia/Jakarta/WIB). `404` kalau belum berpasangan; kosong kalau pasangan mematikan berbagi |
| POST   | `/location`                  | Kirim lokasi `{lat, lng, accuracy?, battery?, speed?, bearing?, timestamp?}` — `speed` kecepatan km/jam 0–300, `bearing` arah 0–360° (v0.3.1; aplikasi lama tanpa field ini tetap jalan, tersimpan `null`) |
| POST   | `/sharing`                   | Nyalakan/matikan berbagi `{enabled: true/false}`  |
| POST   | `/profile`                   | Ubah profil `{displayName?, avatar?}` (avatar: data URI/base64 JPEG/PNG/WebP maks 150 KB; `null` = hapus foto) |
| GET    | `/history?date=YYYY-MM-DD`   | Riwayat perjalanan saya pada tanggal itu (hari Asia/Jakarta/WIB) |

Objek `user` (dari `/register`, `/login`, `/me`, `/profile`) berisi
`id`, `username`, `displayName`, `avatar` (data URI foto profil atau
`null`), `sharing`, `partnerCode`/`myCode`, `partnerId`, dan `partner`
(ringkasan pasangan atau `null`).

Catatan privasi: kalau `sharing` mati, lokasi pengguna disembunyikan
dari pasangannya (dikirim sebagai `null`), walaupun HP-nya masih
mengirim update; riwayatnya juga disembunyikan dari pasangan.

Kecepatan (v0.3.1): `speed` (km/jam) dan `bearing` (derajat) dari
GPS HP disimpan di lokasi terakhir dan tiap titik riwayat, lalu
ikut terkirim di `/me`, `/partner`, dan riwayat. Nilai di luar
0–300 km/jam / 0–360° ditolak `400`.

Lama singgah (v0.3.1): lokasi di `/me` dan `/partner` juga berisi
`stayedSince` + `stayedMinutes` — dihitung dari riwayat dengan
menelusuri titik mundur selama masih dalam radius ~100 m dari
lokasi terakhir. Resolusinya mengikuti penipisan riwayat
(~5 menit), jadi sifatnya perkiraan.

Riwayat perjalanan: setiap `POST /location` dicatat dengan penipisan
(thinning) — titik yang <50 m dari titik terakhir dan <5 menit sejak
titik terakhir dilewati. Riwayat disimpan maks **30 hari** dan
**5000 titik/pengguna** (dipangkas saat menulis), jadi `data.json`
tumbuh terbatas — kira-kira beberapa ratus KB per pengguna aktif.
Batas hari riwayat memakai Asia/Jakarta (WIB, UTC+7). Password
disimpan sebagai hash scrypt, token login disimpan sebagai hash
SHA-256 — tidak ada password/token asli di disk.

### Grup (deprecated sejak v0.3.0)

Endpoint grup dari v0.1/v0.2 **masih berfungsi** supaya data lama
tidak rusak, tapi aplikasi MyLovely tidak lagi memakainya dan fitur
baru tidak akan ditambahkan ke sini. Jangan bangun fitur baru di
atas endpoint ini.

| Method | Endpoint                    | Keterangan                                        |
|--------|-----------------------------|---------------------------------------------------|
| POST   | `/groups`                   | Buat grup `{name}` -> grup + kode undangan        |
| POST   | `/groups/join`              | Gabung grup `{code}`                              |
| GET    | `/groups`                   | Grup saya + anggota + lokasi mereka               |
| GET    | `/groups/:id/locations`     | Lokasi terakhir anggota grup                      |
| POST   | `/groups/:id/leave`         | Keluar dari grup                                  |
| GET    | `/groups/:id/history?userId=&date=` | Riwayat anggota grup (hanya sesama anggota) |

### Contoh alur pasangan

```bash
# 1. Kamu daftar (simpan token + myCode-nya)
curl -s -X POST http://localhost:3000/register \
  -H 'Content-Type: application/json' \
  -d '{"username":"fauzan","password":"rahasia123","displayName":"Fauzan"}'
# {"token":"<TOKEN>","myCode":"K7PX2A","user":{...,"partner":null}}

TOKEN=<TOKEN dari langkah 1>

# 2. Pasanganmu daftar di HP-nya, lalu memasukkan kodemu (K7PX2A)
curl -s -X POST http://localhost:3000/partner/connect \
  -H "Authorization: Bearer $TOKEN_PASANGAN" -H 'Content-Type: application/json' \
  -d '{"code":"K7PX2A"}'
# {"ok":true,"partner":{"username":"fauzan",...},...}

# 3. Kirim lokasi (dari aplikasi Android, di latar belakang)
curl -s -X POST http://localhost:3000/location \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"lat":-6.2088,"lng":106.8456,"accuracy":12,"battery":87}'

# 4. Lihat lokasi pasangan
curl -s http://localhost:3000/partner \
  -H "Authorization: Bearer $TOKEN"

# 5. Lihat riwayat perjalanan pasangan hari ini (WIB)
curl -s "http://localhost:3000/partner/history?date=2026-12-19" \
  -H "Authorization: Bearer $TOKEN"

# 6. Putuskan hubungan / ganti kode
curl -s -X POST http://localhost:3000/partner/disconnect \
  -H "Authorization: Bearer $TOKEN"
curl -s -X POST http://localhost:3000/partner/code/regenerate \
  -H "Authorization: Bearer $TOKEN"
```

## Deploy / update di Altare (GitHub)

Server live di Altare App Hosting dari repository GitHub
**fauzangalib/mylovely** dan bisa diakses di
<https://mylovely.go.altare.global>. Altare menjalankan Node.js;
aplikasi harus dengar di `0.0.0.0:$PORT` (server ini sudah begitu)
dan HTTPS disediakan Altare di edge. `PORT` terisi otomatis,
`DATA_FILE` boleh dibiarkan default.

### Update ke v0.3.1

1. Ekstrak `mylovely-server.zip`, lalu upload **isi** folder
   `mylovely-server/` (`server.js`, `package.json`, `README.md`,
   `.gitignore`) ke root repository GitHub fauzangalib/mylovely,
   menimpa file lama. **Jangan upload `data.json`** — file itu data
   pengguna di server dan sudah ada di `.gitignore`.
2. Commit perubahan itu di GitHub. Altare akan deploy ulang otomatis
   dari branch utama (kalau tidak, buka console Altare -> app
   MyLovely -> deploy/redeploy manual).
3. Tunggu deploy selesai, lalu cek versi live:

   ```bash
   curl https://mylovely.go.altare.global/
   # {"ok":true,"app":"MyLovely","version":"0.3.1"}
   ```

   Kalau `version` masih `0.3.0`, deploy belum selesai atau file
   lama belum tertimpa — periksa lagi langkah 1-2.
4. Akun lama tidak perlu daftar ulang: kode pasangan dibuat otomatis
   saat server start / login / membuka `/me`. Buka aplikasi, login,
   dan kode pasanganmu muncul untuk diberikan ke pasangan.

Catatan: request dengan User-Agent kosong/aneh (mis. Python polos)
bisa kena blokir Cloudflare 403 di depan Altare; aplikasi Android
dan browser normal tidak masalah karena mengirim User-Agent sendiri.

### Pasang domain api.skippertechno.com (opsional, belum dipakai)

1. Di Altare, buka app-nya -> **Network** -> tambahkan domain
   `api.skippertechno.com`. Console akan menunjukkan target CNAME-nya.
2. Di Cloudflare (DNS skippertechno.com), tambahkan record:
   - Type: `CNAME`, Name: `api`, Target: alamat dari Altare,
     Proxy status: **DNS only** (awan abu-abu) supaya sertifikat HTTPS
     dari Altare bisa terbit.
3. Tunggu beberapa menit; Altare mengurus sertifikat HTTPS-nya.
   Setelah itu API bisa diakses di `https://api.skippertechno.com/`.

Domain utama `skippertechno.com` tidak diganggu sama sekali.

## Keterbatasan & langkah berikutnya

- **Penyimpanan file JSON (`data.json`)**: filesystem Altare bisa
  reset saat redeploy, jadi akun, hubungan pasangan, foto, dan
  riwayat bisa hilang. Ini cukup untuk tes awal; langkah berikutnya
  pindah ke **PostgreSQL** (Altare menyediakan, tinggal attach ke
  app) sebelum dipakai beneran. File juga ditulis ulang utuh tiap
  update lokasi — dengan riwayat 30 hari file membesar, makin
  terasa perlunya PostgreSQL.
- Belum ada WebSocket/push: aplikasi Android polling
  `GET /partner` berkala untuk lokasi pasangan terbaru.
- Belum ada reset password dan hapus akun. Lupa password = daftar
  akun baru, lalu pairing ulang (pasangan harus disconnect dulu).
- Kode pasangan 6 karakter cukup untuk dibagikan manual, tapi
  perlakukan seperti kata sandi kecil: jangan sebar ke publik, dan
  pakai `POST /partner/code/regenerate` kalau bocor. Rate limit
  per IP (300 request/menit, 30 percobaan login/register per menit)
  membantu menahan tebakan kode.
- Berikutnya: PostgreSQL, lalu Play Store kalau sudah ramai.
