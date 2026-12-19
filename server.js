'use strict';
/*
 * MyLovely - server backend MVP
 * Aplikasi lokasi teman yang ringan: lihat lokasi teman segrup di peta.
 *
 * Zero dependencies: hanya modul bawaan Node.js (http, crypto, fs).
 * Dengarkan 0.0.0.0:$PORT (Altare App Hosting mengisi PORT otomatis).
 * Data disimpan di file JSON (env DATA_FILE, default ./data.json).
 * CATATAN: filesystem di Altare bisa reset saat redeploy -> langkah
 * berikutnya pindah ke PostgreSQL (lihat README).
 */
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.PORT) || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const MAX_BODY = 320 * 1024; // foto profil base64 maks ~150 KB -> ~200 KB teks
const MAX_AVATAR_BYTES = 150 * 1024; // ukuran foto profil setelah decode
const HISTORY_RETENTION_MS = 30 * 24 * 3600_000; // riwayat disimpan 30 hari
const HISTORY_MAX_POINTS = 5000; // batas titik riwayat per pengguna
const TZ_OFFSET_MS = 7 * 3600_000; // Asia/Jakarta (WIB, UTC+7) untuk batas hari

// ---------- Penyimpanan (JSON file, atomic write) ----------
let db = { users: {}, tokens: {}, groups: {} };

function loadDb() {
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && parsed.users && parsed.tokens && parsed.groups) db = parsed;
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('Gagal membaca data, mulai kosong:', err.message);
  }
}

function saveDb() {
  // Tulis ke file sementara lalu rename = atomic, data tidak rusak
  // kalau proses mati di tengah penulisan.
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}

// ---------- Keamanan: password & token ----------
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return salt + ':' + hash;
}

function verifyPassword(password, stored) {
  const [salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  const candidate = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function issueToken(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  // Hanya hash token yang disimpan, token aslinya tidak pernah ke disk.
  db.tokens[sha256(token)] = { userId, createdAt: Date.now() };
  return token;
}

function userFromRequest(req) {
  const header = req.headers.authorization || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  const record = db.tokens[sha256(match[1].trim())];
  if (!record) return null;
  return db.users[record.userId] || null;
}

// ---------- Rate limiting sederhana per IP ----------
const rateBuckets = new Map(); // ip -> { windowStart, count, authCount }
function rateLimited(ip, isAuthRoute) {
  const now = Date.now();
  let bucket = rateBuckets.get(ip);
  if (!bucket || now - bucket.windowStart > 60_000) {
    bucket = { windowStart: now, count: 0, authCount: 0 };
    rateBuckets.set(ip, bucket);
  }
  bucket.count += 1;
  if (isAuthRoute) bucket.authCount += 1;
  // Maks 300 request/menit umum, 30 percobaan login/register per menit.
  return bucket.count > 300 || bucket.authCount > 30;
}
// Bersihkan bucket lama tiap 5 menit supaya memori tidak tumbuh terus.
setInterval(() => {
  const now = Date.now();
  for (const [ip, bucket] of rateBuckets) {
    if (now - bucket.windowStart > 60_000) rateBuckets.delete(ip);
  }
}, 5 * 60_000).unref();

// ---------- Helper HTTP ----------
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  });
  res.end(body);
}

function fail(res, status, message) {
  sendJson(res, status, { error: message });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('Body terlalu besar'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Body harus JSON yang valid'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

// ---------- Validasi ----------
const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,24}$/;
function isValidUsername(u) { return typeof u === 'string' && USERNAME_RE.test(u); }
function isValidPassword(p) { return typeof p === 'string' && p.length >= 6 && p.length <= 128; }
function isNumberIn(v, min, max) { return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max; }

function findUserByUsername(username) {
  const lower = username.toLowerCase();
  return Object.values(db.users).find((u) => u.username.toLowerCase() === lower) || null;
}

function makeInviteCode() {
  // Tanpa huruf yang membingungkan (0/O, 1/I/L) biar gampang dibacakan.
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i += 1) code += alphabet[crypto.randomInt(alphabet.length)];
  return code;
}

function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName || user.username,
    avatar: user.avatar || null,
    sharing: user.sharing,
  };
}

// ---------- Foto profil (avatar) ----------
// Avatar diterima sebagai data URI ("data:image/jpeg;base64,...") atau
// base64 mentah, divalidasi ukuran + magic bytes, disimpan sebagai data URI.
function parseAvatar(input) {
  if (typeof input !== 'string' || input.length === 0) return null;
  let mime = null;
  let b64 = input.trim();
  const m = b64.match(/^data:(image\/(?:jpeg|png|webp));base64,(.+)$/s);
  if (m) { mime = m[1]; b64 = m[2]; }
  if (!/^[A-Za-z0-9+/=\s]+$/.test(b64)) return null;
  let buf;
  try { buf = Buffer.from(b64, 'base64'); } catch { return null; }
  if (buf.length === 0 || buf.length > MAX_AVATAR_BYTES) return null;
  // Cek magic bytes supaya yang disimpan benar-benar gambar.
  let detected = null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) detected = 'image/jpeg';
  else if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) detected = 'image/png';
  else if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF'
      && buf.toString('ascii', 8, 12) === 'WEBP') detected = 'image/webp';
  if (!detected) return null;
  if (mime && mime !== detected) return null;
  return 'data:' + detected + ';base64,' + buf.toString('base64');
}

// ---------- Riwayat perjalanan ----------
function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180)
    * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// Tambahkan titik ke riwayat dengan penipisan (thinning): titik yang
// <50 m dari titik terakhir DAN <5 menit sejak titik terakhir dilewati,
// supaya riwayat tidak membengkak saat diam. Retensi 30 hari / 5000 titik.
function appendHistory(user, point) {
  if (!Array.isArray(user.history)) user.history = [];
  const last = user.history[user.history.length - 1];
  const ts = point.timestamp;
  if (last) {
    const dist = haversineMeters(last.lat, last.lng, point.lat, point.lng);
    if (dist < 50 && ts - last.timestamp < 5 * 60_000) return false;
  }
  user.history.push({
    lat: point.lat, lng: point.lng,
    accuracy: point.accuracy, battery: point.battery, timestamp: ts,
  });
  const cutoff = Date.now() - HISTORY_RETENTION_MS;
  user.history = user.history.filter((pt) => pt.timestamp >= cutoff);
  if (user.history.length > HISTORY_MAX_POINTS) {
    user.history = user.history.slice(-HISTORY_MAX_POINTS);
  }
  return true;
}

// Rentang satu hari kalender Asia/Jakarta (WIB) untuk tanggal YYYY-MM-DD.
function dayRangeWib(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || '');
  if (!m) return null;
  const startUtc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - TZ_OFFSET_MS;
  // Tolak tanggal tidak valid seperti 2026-02-31 (Date.UTC meluber ke bulan lain).
  const check = new Date(startUtc + TZ_OFFSET_MS);
  if (check.getUTCFullYear() !== Number(m[1])
      || check.getUTCMonth() !== Number(m[2]) - 1
      || check.getUTCDate() !== Number(m[3])) return null;
  return { start: startUtc, end: startUtc + 24 * 3600_000 };
}

function todayWib() {
  return new Date(Date.now() + TZ_OFFSET_MS).toISOString().slice(0, 10);
}

function historyForDate(user, dateStr) {
  const range = dayRangeWib(dateStr);
  if (!range) return null;
  return (Array.isArray(user.history) ? user.history : [])
    .filter((pt) => pt.timestamp >= range.start && pt.timestamp < range.end)
    .sort((a, b) => a.timestamp - b.timestamp);
}

function memberView(user) {
  // Lokasi hanya ditampilkan kalau pengguna sedang berbagi.
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName || user.username,
    avatar: user.avatar || null,
    sharing: user.sharing,
    location: user.sharing && user.location ? user.location : null,
  };
}

function groupView(group) {
  return {
    id: group.id,
    name: group.name,
    code: group.code,
    ownerId: group.ownerId,
    createdAt: group.createdAt,
    members: group.memberIds
      .map((id) => db.users[id])
      .filter(Boolean)
      .map(memberView),
  };
}

// ---------- Route handlers ----------
async function handleRegister(req, res) {
  const { username, password, displayName } = await readBody(req);
  if (!isValidUsername(username)) {
    return fail(res, 400, 'Username harus 3-24 karakter (huruf, angka, titik, strip, underscore)');
  }
  if (!isValidPassword(password)) {
    return fail(res, 400, 'Password harus 6-128 karakter');
  }
  if (findUserByUsername(username)) {
    return fail(res, 409, 'Username sudah dipakai, coba yang lain');
  }
  const cleanDisplayName = typeof displayName === 'string'
    ? displayName.trim().slice(0, 50) : '';
  const user = {
    id: crypto.randomUUID(),
    username,
    displayName: cleanDisplayName || username,
    avatar: null,
    passwordHash: hashPassword(password),
    sharing: true,
    location: null,
    history: [],
    createdAt: Date.now(),
  };
  db.users[user.id] = user;
  const token = issueToken(user.id);
  saveDb();
  return sendJson(res, 201, { token, user: publicUser(user) });
}

async function handleLogin(req, res) {
  const { username, password } = await readBody(req);
  if (!isValidUsername(username) || typeof password !== 'string') {
    return fail(res, 400, 'Username atau password tidak valid');
  }
  const user = findUserByUsername(username);
  // Pesan sama untuk user tidak ada / password salah, biar tidak bisa
  // dipakai menebak username mana yang terdaftar.
  if (!user || !verifyPassword(password, user.passwordHash)) {
    return fail(res, 401, 'Username atau password salah');
  }
  const token = issueToken(user.id);
  saveDb();
  return sendJson(res, 200, { token, user: publicUser(user) });
}

async function handleCreateGroup(req, res, user) {
  const { name } = await readBody(req);
  if (typeof name !== 'string' || name.trim().length < 1 || name.trim().length > 50) {
    return fail(res, 400, 'Nama grup harus 1-50 karakter');
  }
  let code = makeInviteCode();
  while (Object.values(db.groups).some((g) => g.code === code)) code = makeInviteCode();
  const group = {
    id: crypto.randomUUID(),
    name: name.trim(),
    code,
    ownerId: user.id,
    memberIds: [user.id],
    createdAt: Date.now(),
  };
  db.groups[group.id] = group;
  saveDb();
  return sendJson(res, 201, { group: groupView(group) });
}

async function handleJoinGroup(req, res, user) {
  const { code } = await readBody(req);
  if (typeof code !== 'string' || code.trim().length < 4 || code.trim().length > 12) {
    return fail(res, 400, 'Kode undangan tidak valid');
  }
  const group = Object.values(db.groups).find(
    (g) => g.code === code.trim().toUpperCase(),
  );
  if (!group) return fail(res, 404, 'Grup dengan kode itu tidak ditemukan');
  if (!group.memberIds.includes(user.id)) {
    group.memberIds.push(user.id);
    saveDb();
  }
  return sendJson(res, 200, { group: groupView(group) });
}

function handleMyGroups(req, res, user) {
  const groups = Object.values(db.groups)
    .filter((g) => g.memberIds.includes(user.id))
    .map(groupView);
  return sendJson(res, 200, { groups });
}

function handleGroupLocations(req, res, user, groupId) {
  const group = db.groups[groupId];
  if (!group) return fail(res, 404, 'Grup tidak ditemukan');
  if (!group.memberIds.includes(user.id)) {
    return fail(res, 403, 'Kamu bukan anggota grup ini');
  }
  return sendJson(res, 200, {
    groupId: group.id,
    name: group.name,
    members: group.memberIds
      .map((id) => db.users[id])
      .filter(Boolean)
      .map(memberView),
  });
}

function handleLeaveGroup(req, res, user, groupId) {
  const group = db.groups[groupId];
  if (!group) return fail(res, 404, 'Grup tidak ditemukan');
  if (!group.memberIds.includes(user.id)) {
    return fail(res, 403, 'Kamu bukan anggota grup ini');
  }
  group.memberIds = group.memberIds.filter((id) => id !== user.id);
  if (group.memberIds.length === 0) delete db.groups[group.id];
  saveDb();
  return sendJson(res, 200, { ok: true, message: 'Kamu keluar dari grup' });
}

async function handlePostLocation(req, res, user) {
  const body = await readBody(req);
  const { lat, lng, accuracy, battery, timestamp } = body;
  if (!isNumberIn(lat, -90, 90)) return fail(res, 400, 'Latitude harus angka -90 sampai 90');
  if (!isNumberIn(lng, -180, 180)) return fail(res, 400, 'Longitude harus angka -180 sampai 180');
  if (accuracy !== undefined && !isNumberIn(accuracy, 0, 100_000)) {
    return fail(res, 400, 'Accuracy tidak valid');
  }
  if (battery !== undefined && !isNumberIn(battery, 0, 100)) {
    return fail(res, 400, 'Battery harus 0-100');
  }
  if (timestamp !== undefined && !isNumberIn(timestamp, 0, Date.now() + 24 * 3600_000)) {
    return fail(res, 400, 'Timestamp tidak valid');
  }
  user.location = {
    lat,
    lng,
    accuracy: accuracy ?? null,
    battery: battery ?? null,
    // timestamp = waktu GPS di HP, updatedAt = waktu server menerima.
    timestamp: timestamp ?? Date.now(),
    updatedAt: Date.now(),
  };
  appendHistory(user, user.location);
  saveDb();
  return sendJson(res, 200, { ok: true, sharing: user.sharing, location: user.location });
}

async function handleSharing(req, res, user) {
  const { enabled } = await readBody(req);
  if (typeof enabled !== 'boolean') {
    return fail(res, 400, 'enabled harus true atau false');
  }
  user.sharing = enabled;
  saveDb();
  return sendJson(res, 200, {
    ok: true,
    sharing: user.sharing,
    message: enabled ? 'Berbagi lokasi dinyalakan' : 'Berbagi lokasi dimatikan, lokasimu disembunyikan',
  });
}

async function handleProfile(req, res, user) {
  const body = await readBody(req);
  if (body.displayName !== undefined) {
    if (typeof body.displayName !== 'string'
        || body.displayName.trim().length < 1
        || body.displayName.trim().length > 50) {
      return fail(res, 400, 'Nama tampilan harus 1-50 karakter');
    }
    user.displayName = body.displayName.trim();
  }
  if (body.avatar !== undefined) {
    if (body.avatar === null) {
      user.avatar = null;
    } else {
      const avatar = parseAvatar(body.avatar);
      if (!avatar) {
        return fail(res, 400, 'Foto profil harus gambar JPEG/PNG/WebP maks 150 KB');
      }
      user.avatar = avatar;
    }
  }
  saveDb();
  return sendJson(res, 200, { user: publicUser(user) });
}

function handleMyHistory(req, res, user, url) {
  const date = url.searchParams.get('date') || todayWib();
  const points = historyForDate(user, date);
  if (points === null) return fail(res, 400, 'Tanggal harus format YYYY-MM-DD');
  return sendJson(res, 200, { date, userId: user.id, points });
}

function handleGroupHistory(req, res, user, groupId, url) {
  const group = db.groups[groupId];
  if (!group) return fail(res, 404, 'Grup tidak ditemukan');
  if (!group.memberIds.includes(user.id)) {
    return fail(res, 403, 'Kamu bukan anggota grup ini');
  }
  const targetId = url.searchParams.get('userId') || user.id;
  if (!group.memberIds.includes(targetId)) {
    return fail(res, 404, 'Pengguna itu bukan anggota grup ini');
  }
  const target = db.users[targetId];
  if (!target) return fail(res, 404, 'Pengguna tidak ditemukan');
  const date = url.searchParams.get('date') || todayWib();
  const points = historyForDate(target, date);
  if (points === null) return fail(res, 400, 'Tanggal harus format YYYY-MM-DD');
  // Hormati sharing mati untuk orang lain: riwayatnya disembunyikan.
  const visible = target.id === user.id || target.sharing;
  return sendJson(res, 200, {
    date,
    userId: target.id,
    username: target.username,
    displayName: target.displayName || target.username,
    points: visible ? points : [],
  });
}

// ---------- Server ----------
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method;
    const ip = req.socket.remoteAddress || 'unknown';
    const isAuthRoute = pathname === '/register' || pathname === '/login';

    if (method === 'OPTIONS') return sendJson(res, 204, {});
    if (rateLimited(ip, isAuthRoute)) {
      return fail(res, 429, 'Terlalu banyak permintaan, coba lagi sebentar lagi');
    }

    // Endpoint publik
    if (method === 'GET' && pathname === '/') {
      return sendJson(res, 200, { ok: true, app: 'MyLovely', version: '0.2.0' });
    }
    if (method === 'POST' && pathname === '/register') return await handleRegister(req, res);
    if (method === 'POST' && pathname === '/login') return await handleLogin(req, res);

    // Semua endpoint di bawah butuh login (Bearer token)
    const user = userFromRequest(req);
    if (!user) return fail(res, 401, 'Silakan login dulu');

    if (method === 'GET' && pathname === '/me') {
      return sendJson(res, 200, { user: { ...publicUser(user), location: user.location } });
    }
    if (method === 'POST' && pathname === '/logout') {
      const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
      delete db.tokens[sha256(token)];
      saveDb();
      return sendJson(res, 200, { ok: true, message: 'Sudah logout' });
    }
    if (method === 'POST' && pathname === '/groups') return await handleCreateGroup(req, res, user);
    if (method === 'POST' && pathname === '/groups/join') return await handleJoinGroup(req, res, user);
    if (method === 'GET' && pathname === '/groups') return handleMyGroups(req, res, user);
    if (method === 'POST' && pathname === '/location') return await handlePostLocation(req, res, user);
    if (method === 'POST' && pathname === '/sharing') return await handleSharing(req, res, user);
    if (method === 'POST' && pathname === '/profile') return await handleProfile(req, res, user);
    if (method === 'GET' && pathname === '/history') return handleMyHistory(req, res, user, url);

    const locationsMatch = pathname.match(/^\/groups\/([^/]+)\/locations$/);
    if (method === 'GET' && locationsMatch) {
      return handleGroupLocations(req, res, user, locationsMatch[1]);
    }
    const historyMatch = pathname.match(/^\/groups\/([^/]+)\/history$/);
    if (method === 'GET' && historyMatch) {
      return handleGroupHistory(req, res, user, historyMatch[1], url);
    }
    const leaveMatch = pathname.match(/^\/groups\/([^/]+)\/leave$/);
    if (method === 'POST' && leaveMatch) {
      return handleLeaveGroup(req, res, user, leaveMatch[1]);
    }

    return fail(res, 404, 'Endpoint tidak ditemukan');
  } catch (err) {
    console.error(err);
    if (!res.headersSent) fail(res, err.status || 500, err.status ? err.message : 'Terjadi kesalahan di server');
    return undefined;
  }
});

loadDb();
server.listen(PORT, '0.0.0.0', () => {
  console.log(`MyLovely server jalan di 0.0.0.0:${PORT}, data: ${DATA_FILE}`);
});
