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
const MAX_BODY = 16 * 1024; // 16 KB cukup untuk semua request API ini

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
  return { id: user.id, username: user.username, sharing: user.sharing };
}

function memberView(user) {
  // Lokasi hanya ditampilkan kalau pengguna sedang berbagi.
  return {
    id: user.id,
    username: user.username,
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
  const { username, password } = await readBody(req);
  if (!isValidUsername(username)) {
    return fail(res, 400, 'Username harus 3-24 karakter (huruf, angka, titik, strip, underscore)');
  }
  if (!isValidPassword(password)) {
    return fail(res, 400, 'Password harus 6-128 karakter');
  }
  if (findUserByUsername(username)) {
    return fail(res, 409, 'Username sudah dipakai, coba yang lain');
  }
  const user = {
    id: crypto.randomUUID(),
    username,
    passwordHash: hashPassword(password),
    sharing: true,
    location: null,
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
      return sendJson(res, 200, { ok: true, app: 'MyLovely', version: '0.1.0' });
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

    const locationsMatch = pathname.match(/^\/groups\/([^/]+)\/locations$/);
    if (method === 'GET' && locationsMatch) {
      return handleGroupLocations(req, res, user, locationsMatch[1]);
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
