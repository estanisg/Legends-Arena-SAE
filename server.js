// Legends Arena · servidor de cuentas y ranking
// Sin dependencias externas: solo Node.js >= 18.
//
// Variables de entorno (todas opcionales):
//   PORT         puerto (por defecto 3000)
//   DATA_DIR     carpeta donde se guarda db.json (por defecto ./data). En hosting
//                usa un disco/volumen persistente o los datos se perderán al reiniciar.
//   CORS_ORIGIN  origen permitido si el juego se sirve desde otro dominio (por defecto *)
//   SESSION_DAYS duración de la sesión en días (por defecto 60)
//   UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN
//                si existen, los datos se guardan en Upstash Redis (gratis, persistente)
//                en lugar de en un archivo. Ideal para hostings gratuitos sin disco.

'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const PORT = +process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';
const SESSION_MS = (+process.env.SESSION_DAYS || 60) * 864e5;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DB_FILE = path.join(DATA_DIR, 'db.json');

const USER_RE = /^[A-Za-z0-9_]{3,12}$/; // 12 = límite del campo de nombre online del juego
const MAX_SCORE = 2_000_000;
const MAX_WAVE = 999;
// Arena Coins: moneda del juego
const COINS_START = 500, COINS_VIP = 999999, VIP_NAME = 'estanis';
const CHAR_IDS = ['aurelio', 'zeta', 'goran', 'stanley', 'miracle', 'mikela', 'ivar', 'haspen', 'az', 'elaria', 'gina', 'azrael', 'boris', 'noxira', 'clid', 'elune', 'bob', 'paopao', 'jingji', 'radiela'];
const FREE_CHARS = ['aurelio', 'zeta', 'goran'], CHAR_PRICE = 100;
const SKIN_PRICES = { 'miracle:hielo': 2500 };
const COIN_PERCENT = 1; // % del puntaje de cada partida de arena que se entrega como Arena Coins (5000 pts = 50 coins)
const CHAT_MAX = 50, CHAT_COLS = ['r', 'b', 'p', 'y', 'g', 'w'], CHAT_AVS = 5; // chat global: últimos 50, 6 colores, 5 fotos

// ---------------------------------------------------------------- base de datos
const REDIS_URL = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const USE_REDIS = !!(REDIS_URL && REDIS_TOKEN);
const REDIS_KEY = 'legends-arena:db';
async function redis(cmd) {
  const r = await fetch(REDIS_URL, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + REDIS_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmd)
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) throw new Error(d.error || 'HTTP ' + r.status);
  return d.result;
}
if (!USE_REDIS) fs.mkdirSync(DATA_DIR, { recursive: true });
let db = { users: {}, sessions: {}, chat: [], chatSeq: 0 };
async function loadDb() {
  if (USE_REDIS) {
    const raw = await redis(['GET', REDIS_KEY]); // si falla, el servidor no arranca (así nunca se pisan datos)
    if (raw) db = Object.assign(db, JSON.parse(raw));
    console.log('Datos en Upstash Redis · usuarios:', Object.keys(db.users).length);
  } else {
    try { db = Object.assign(db, JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); } catch (_) {}
    console.log('Datos en ' + DB_FILE + ' · usuarios:', Object.keys(db.users).length);
  }
}
let saveTimer = null, saving = Promise.resolve();
function saveNow() {
  clearTimeout(saveTimer); saveTimer = null;
  const data = JSON.stringify(db);
  if (USE_REDIS) {
    saving = saving.then(() => redis(['SET', REDIS_KEY, data])).catch(e => { console.error('Error guardando en Redis:', e.message); save(5000); });
  } else {
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, DB_FILE); // escritura atómica
  }
  return saving;
}
function save(ms) { if (!saveTimer) saveTimer = setTimeout(saveNow, ms || 300); }
function cleanSessions() {
  const now = Date.now();
  for (const k of Object.keys(db.sessions)) if (db.sessions[k].exp < now) delete db.sessions[k];
}
setInterval(() => { cleanSessions(); save(); }, 36e5).unref();
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { try { await Promise.race([saveNow(), new Promise(r => setTimeout(r, 4000))]); } catch (_) {} process.exit(0); });

// ---------------------------------------------------------------- utilidades
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
function hashPw(pw, salt) { return crypto.scryptSync(pw, salt, 64).toString('hex'); }
function newSession(key) {
  const tok = crypto.randomBytes(32).toString('hex');
  db.sessions[sha(tok)] = { u: key, exp: Date.now() + SESSION_MS };
  save();
  return tok;
}
function authUser(req) {
  const h = req.headers.authorization || '';
  const tok = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (!tok) return null;
  const s = db.sessions[sha(tok)];
  if (!s || s.exp < Date.now()) return null;
  const u = db.users[s.u];
  if (u) ensureAcc(u);
  return u ? { key: s.u, u, tokHash: sha(tok) } : null;
}
function ensureAcc(u) {
  let ch = false;
  if (typeof u.coins !== 'number') { u.coins = COINS_START; ch = true; }
  if (!Array.isArray(u.unlC)) { u.unlC = []; ch = true; }
  if (!Array.isArray(u.unlS)) { u.unlS = []; ch = true; }
  if (String(u.name).toLowerCase() === VIP_NAME && !u.vip) { u.coins = COINS_VIP; u.vip = 1; ch = true; }
  if (String(u.name).toLowerCase() === 'bartoafk' && !u.regaloBarto) { u.coins += 3000; u.regaloBarto = 1; ch = true; } // regalo único de 3000 Arena Coins
  if (ch) save();
}
const pub = u => { ensureAcc(u); return { name: u.name, best: u.best || 0, wave: u.wave || 0, coins: u.coins, unl: { c: u.unlC, s: u.unlS } }; };
function ranking() {
  return Object.values(db.users)
    .filter(u => u.best > 0)
    .sort((a, b) => b.best - a.best || a.bestAt - b.bestAt);
}

// Límite de intentos (en memoria)
const hits = new Map();
function limited(key, max, windowMs) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter(t => now - t < windowMs);
  if (arr.length >= max) { hits.set(key, arr); return true; }
  arr.push(now); hits.set(key, arr); return false;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.some(t => now - t < 6e4)) hits.delete(k); }, 6e4).unref();
const ipOf = req => (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?';

function send(res, code, obj) {
  const body = code === 204 ? '' : JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': CORS_ORIGIN,
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Vary': 'Origin'
  });
  res.end(body);
}
function readBody(req, max) {
  max = max || 4096;
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', c => { n += c.length; if (n > max) { reject(new Error('big')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------- amigos, mensajes privados y presencia
const FR_MAX = 100, DM_MAX = 60, ONLINE_MS = 45000, ROOM_MS = 20000;
const presence = new Map(); // key -> { seen, room, pw, roomAt } (solo en memoria)
// Invitaciones a sala (en memoria): destinatario -> [{ id, from, code, at }] · espera de 10 s tras un rechazo
const invites = new Map(), invCool = new Map(); let invSeq = 0;
const INV_TTL = 60000, INV_WAIT = 10000;
const invWait = (from, to) => Math.max(0, Math.ceil(((invCool.get(from + '>' + to) || 0) - Date.now()) / 1000));
const MATCH_COINS = 50, MATCH_WIN_BONUS = 20;
const pairKey = (a, b) => a < b ? a + '|' + b : b + '|' + a;
function ensureFr(u) {
  if (!Array.isArray(u.friends)) u.friends = [];
  if (!u.read || typeof u.read !== 'object') u.read = {};
  if (!Array.isArray(u.reqIn)) u.reqIn = [];   // solicitudes recibidas (claves de usuario)
  if (!Array.isArray(u.reqOut)) u.reqOut = []; // solicitudes enviadas
}
function makeFriends(ka, ua, kb, ub) {
  ensureFr(ua); ensureFr(ub);
  if (!ua.friends.includes(kb)) ua.friends.push(kb);
  if (!ub.friends.includes(ka)) ub.friends.push(ka);
  ua.reqIn = ua.reqIn.filter(k => k !== kb); ua.reqOut = ua.reqOut.filter(k => k !== kb);
  ub.reqIn = ub.reqIn.filter(k => k !== ka); ub.reqOut = ub.reqOut.filter(k => k !== ka);
}
function touch(key) { const p = presence.get(key) || {}; p.seen = Date.now(); presence.set(key, p); return p; }
function dmList(a, b) { if (!db.dms) db.dms = {}; return db.dms[pairKey(a, b)] || []; }
const dmOut = (m, me) => ({ id: m.id, mine: m.from === me, text: m.text, t: m.t });

async function friendsApi(req, res, url) {
  const route = url.pathname;
  if (!(route === '/api/presence' || route === '/api/friends' || route.startsWith('/api/friends/') || route === '/api/dm' || route === '/api/dm/read' || route === '/api/invite' || route === '/api/invites' || route === '/api/invite/answer')) return false;
  const a = authUser(req);
  if (!a) { send(res, 401, { error: 'Sesión caducada' }); return true; }
  ensureFr(a.u);
  const me = a.key; touch(me);
  const find = name => { const k = String(name || '').trim().toLowerCase(); const u = db.users[k]; return u ? { k, u } : null; };
  const body = async () => { try { return await readBody(req); } catch (_) { return null; } };

  if (route === '/api/presence' && req.method === 'POST') {
    const b = await body(); if (!b) { send(res, 400, { error: 'Solicitud inválida' }); return true; }
    const p = touch(me), room = String(b.room || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
    if (room.length === 5) { p.room = room; p.pw = b.pw ? 1 : 0; p.roomAt = Date.now(); } else p.room = '';
    send(res, 200, { ok: true }); return true;
  }

  if (route === '/api/friends' && req.method === 'GET') {
    const now = Date.now(); let total = 0;
    const list = a.u.friends.map(fk => {
      const fu = db.users[fk]; if (!fu) return null;
      const p = presence.get(fk) || {}, online = now - (p.seen || 0) < ONLINE_MS;
      const room = online && p.room && now - (p.roomAt || 0) < ROOM_MS ? { code: p.room, pw: p.pw ? 1 : 0 } : null;
      const msgs = dmList(me, fk), lr = a.u.read[fk] || 0;
      const unread = msgs.filter(m => m.from === fk && m.id > lr).length; total += unread;
      const last = msgs[msgs.length - 1];
      return { name: fu.name, av: Number.isInteger(fu.chatAv) ? fu.chatAv : -1, best: fu.best || 0, online, room, unread, inv: invWait(me, fk),
        last: last ? { text: last.text.slice(0, 40), mine: last.from === me, t: last.t } : null };
    }).filter(Boolean);
    list.sort((x, y) => (y.unread > 0) - (x.unread > 0) || (y.online - x.online) || x.name.localeCompare(y.name));
    const requests = a.u.reqIn.map(k => db.users[k]).filter(Boolean).map(u => ({ name: u.name, av: Number.isInteger(u.chatAv) ? u.chatAv : -1, best: u.best || 0 }));
    const sent = a.u.reqOut.map(k => db.users[k]).filter(Boolean).map(u => u.name);
    send(res, 200, { friends: list, unread: total, requests, sent }); return true;
  }

  if (route === '/api/friends/add' && req.method === 'POST') {
    if (limited('fra:' + me, 20, 6e4)) { send(res, 429, { error: 'Más despacio' }); return true; }
    const b = await body(); if (!b) { send(res, 400, { error: 'Solicitud inválida' }); return true; }
    const f = find(b.name);
    if (!f) { send(res, 404, { error: 'Ese usuario no existe' }); return true; }
    if (f.k === me) { send(res, 400, { error: 'No puedes agregarte a ti mismo' }); return true; }
    ensureFr(f.u);
    if (a.u.friends.includes(f.k)) { send(res, 200, { ok: true, already: true, name: f.u.name }); return true; }
    if (a.u.friends.length >= FR_MAX || f.u.friends.length >= FR_MAX) { send(res, 400, { error: 'Lista de amigos llena' }); return true; }
    if (a.u.reqIn.includes(f.k)) { // ya te había enviado solicitud: se acepta
      makeFriends(me, a.u, f.k, f.u); save(); send(res, 200, { ok: true, accepted: true, name: f.u.name }); return true;
    }
    if (a.u.reqOut.includes(f.k)) { send(res, 200, { ok: true, pending: true, name: f.u.name }); return true; }
    if (f.u.reqIn.length >= 50) { send(res, 400, { error: 'Ese usuario tiene demasiadas solicitudes' }); return true; }
    f.u.reqIn.push(me); a.u.reqOut.push(f.k);
    save(); send(res, 200, { ok: true, sent: true, name: f.u.name }); return true;
  }

  if (route === '/api/friends/accept' && req.method === 'POST') {
    const b = await body(); if (!b) { send(res, 400, { error: 'Solicitud inválida' }); return true; }
    const f = find(b.name);
    if (!f || !a.u.reqIn.includes(f.k)) { send(res, 404, { error: 'No hay solicitud de ese usuario' }); return true; }
    if (a.u.friends.length >= FR_MAX || (f.u.friends || []).length >= FR_MAX) { send(res, 400, { error: 'Lista de amigos llena' }); return true; }
    makeFriends(me, a.u, f.k, f.u); save(); send(res, 200, { ok: true, name: f.u.name }); return true;
  }

  if (route === '/api/friends/decline' && req.method === 'POST') {
    const b = await body(); if (!b) { send(res, 400, { error: 'Solicitud inválida' }); return true; }
    const f = find(b.name);
    if (f) { ensureFr(f.u); a.u.reqIn = a.u.reqIn.filter(k => k !== f.k); f.u.reqOut = f.u.reqOut.filter(k => k !== me); save(); }
    send(res, 200, { ok: true }); return true;
  }

  if (route === '/api/friends/remove' && req.method === 'POST') {
    const b = await body(); if (!b) { send(res, 400, { error: 'Solicitud inválida' }); return true; }
    const f = find(b.name);
    if (f) {
      ensureFr(f.u);
      a.u.friends = a.u.friends.filter(k => k !== f.k); f.u.friends = f.u.friends.filter(k => k !== me);
      delete a.u.read[f.k]; delete f.u.read[me];
      if (db.dms) delete db.dms[pairKey(me, f.k)];
      save();
    }
    send(res, 200, { ok: true }); return true;
  }

  // ---- invitaciones a la sala ----
  if (route === '/api/invite' && req.method === 'POST') {
    if (limited('inv:' + me, 12, 6e4)) { send(res, 429, { error: 'Más despacio' }); return true; }
    const b = await body(); if (!b) { send(res, 400, { error: 'Solicitud inválida' }); return true; }
    const f = find(b.to), code = String(b.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
    ensureFr(f ? f.u : {});
    if (!f || !a.u.friends.includes(f.k) || !(f.u.friends || []).includes(me)) { send(res, 403, { error: 'No es tu amigo' }); return true; }
    if (code.length !== 5) { send(res, 400, { error: 'Primero crea tu sala' }); return true; }
    const w = invWait(me, f.k);
    if (w > 0) { send(res, 429, { error: 'Espera ' + w + ' s para volver a invitarlo', wait: w }); return true; }
    const now = Date.now(), list = (invites.get(f.k) || []).filter(i => now - i.at < INV_TTL && i.from !== me);
    list.push({ id: ++invSeq, from: me, code, at: now }); invites.set(f.k, list);
    send(res, 200, { ok: true }); return true;
  }
  if (route === '/api/invites' && req.method === 'GET') {
    const now = Date.now(), list = (invites.get(me) || []).filter(i => now - i.at < INV_TTL);
    invites.set(me, list);
    send(res, 200, { invites: list.map(i => { const u = db.users[i.from]; return u ? { id: i.id, name: u.name, av: Number.isInteger(u.chatAv) ? u.chatAv : -1, best: u.best || 0, code: i.code } : null; }).filter(Boolean) }); return true;
  }
  if (route === '/api/invite/answer' && req.method === 'POST') {
    const b = await body(); if (!b) { send(res, 400, { error: 'Solicitud inválida' }); return true; }
    const list = invites.get(me) || [], inv = list.find(i => i.id === +b.id);
    if (!inv) { send(res, 200, { ok: true, gone: true }); return true; }
    invites.set(me, list.filter(i => i !== inv));
    if (!b.accept) invCool.set(inv.from + '>' + me, Date.now() + INV_WAIT); // quien invitó espera 10 s
    send(res, 200, { ok: true, code: inv.code }); return true;
  }

  if (route === '/api/dm' && req.method === 'GET') {
    const f = find(url.searchParams.get('with'));
    if (!f || !a.u.friends.includes(f.k)) { send(res, 403, { error: 'No es tu amigo' }); return true; }
    const after = +url.searchParams.get('after') || 0, all = dmList(me, f.k);
    if (url.searchParams.get('read') === '1' && all.length) {
      const lastId = all[all.length - 1].id;
      if ((a.u.read[f.k] || 0) < lastId) { a.u.read[f.k] = lastId; save(2000); }
    }
    send(res, 200, { messages: all.filter(m => m.id > after).map(m => dmOut(m, me)) }); return true;
  }

  if (route === '/api/dm' && req.method === 'POST') {
    if (limited('dm:' + me, 1, 800)) { send(res, 429, { error: 'Más despacio' }); return true; }
    const b = await body(); if (!b) { send(res, 400, { error: 'Solicitud inválida' }); return true; }
    const f = find(b.to);
    ensureFr(f ? f.u : {});
    if (!f || !a.u.friends.includes(f.k) || !(f.u.friends || []).includes(me)) { send(res, 403, { error: 'No es tu amigo' }); return true; }
    const text = String(b.text || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    if (!text) { send(res, 400, { error: 'Mensaje vacío' }); return true; }
    if (!db.dms) db.dms = {};
    const key = pairKey(me, f.k), arr = db.dms[key] || (db.dms[key] = []);
    const m = { id: (db.dmSeq = (db.dmSeq || 0) + 1), from: me, text, t: Date.now() };
    arr.push(m); while (arr.length > DM_MAX) arr.shift();
    a.u.read[f.k] = m.id; // si respondes, lo anterior ya está leído
    save(1500); send(res, 200, { ok: true, message: dmOut(m, me) }); return true;
  }

  send(res, 404, { error: 'No encontrado' }); return true;
}

// ---------------------------------------------------------------- API
async function api(req, res, url) {
  const route = url.pathname;
  if (req.method === 'OPTIONS') return send(res, 204, {});

  // Novedades de cada versión + texto de versión: lo lee cualquiera, solo "Estanis" puede guardarlo
  if (route === '/api/news' && req.method === 'GET') return send(res, 200, { news: db.news || null });
  if (route === '/api/news' && req.method === 'POST') {
    const a = authUser(req);
    if (!a) return send(res, 401, { error: 'Sesión caducada' });
    if (a.key !== VIP_NAME) return send(res, 403, { error: 'Solo Estanis puede editar las novedades' });
    let b; try { b = await readBody(req, 131072); } catch (_) { return send(res, 400, { error: 'Solicitud inválida' }); }
    const n = b && b.news; if (!n || typeof n !== 'object') return send(res, 400, { error: 'Datos inválidos' });
    const S = (v, m) => String(v == null ? '' : v).slice(0, m), F = o => ({ c: /^#[0-9a-f]{6}$/i.test((o && o.c) || '') ? o.c : '', b: o && o.b ? 1 : 0, i: o && o.i ? 1 : 0 });
    const v = n.ver || {};
    db.news = { ver: { x: S(v.x, 60), ...F(v) }, items: (Array.isArray(n.items) ? n.items : []).slice(0, 40).map(i => ({ t: S(i && i.t, 40), x: S(i && i.x, 1500), ...F(i) })) };
    save(500);
    return send(res, 200, { ok: true, news: db.news });
  }

  if (route === '/api/health') return send(res, 200, { ok: true });

  if (route === '/api/register' && req.method === 'POST') {
    if (limited('reg:' + ipOf(req), 5, 36e5)) return send(res, 429, { error: 'Demasiados registros desde tu red. Prueba más tarde.' });
    let b; try { b = await readBody(req); } catch (_) { return send(res, 400, { error: 'Solicitud inválida' }); }
    const name = String(b.username || '').trim(), pw = String(b.password || '');
    if (!USER_RE.test(name)) return send(res, 400, { error: 'Usuario: 3 a 12 caracteres (letras, números o _)' });
    if (pw.length < 6 || pw.length > 64) return send(res, 400, { error: 'La contraseña debe tener entre 6 y 64 caracteres' });
    const key = name.toLowerCase();
    if (db.users[key]) return send(res, 409, { error: 'Ese nombre de usuario ya existe' });
    const salt = crypto.randomBytes(16).toString('hex');
    db.users[key] = { name, salt, hash: hashPw(pw, salt), best: 0, wave: 0, bestAt: 0, created: Date.now(), lastScoreAt: 0 };
    const token = newSession(key); save();
    return send(res, 201, { token, user: pub(db.users[key]) });
  }

  if (route === '/api/login' && req.method === 'POST') {
    let b; try { b = await readBody(req); } catch (_) { return send(res, 400, { error: 'Solicitud inválida' }); }
    const name = String(b.username || '').trim(), pw = String(b.password || '');
    const key = name.toLowerCase();
    if (limited('log:' + ipOf(req), 20, 6e4) || limited('logu:' + key, 8, 6e4))
      return send(res, 429, { error: 'Demasiados intentos. Espera un minuto.' });
    const u = db.users[key];
    // se calcula el hash aunque el usuario no exista (evita revelar cuentas por tiempo de respuesta)
    const salt = u ? u.salt : 'x'.repeat(32);
    const h = Buffer.from(hashPw(pw.slice(0, 64), salt), 'hex');
    const ok = u && crypto.timingSafeEqual(h, Buffer.from(u.hash, 'hex'));
    if (!ok) return send(res, 401, { error: 'Usuario o contraseña incorrectos' });
    return send(res, 200, { token: newSession(key), user: pub(u) });
  }

  if (route === '/api/logout' && req.method === 'POST') {
    const a = authUser(req);
    if (a) { delete db.sessions[a.tokHash]; save(); }
    return send(res, 200, { ok: true });
  }

  if (route === '/api/me' && req.method === 'GET') {
    const a = authUser(req);
    if (!a) return send(res, 401, { error: 'Sesión caducada' });
    return send(res, 200, { user: pub(a.u) });
  }

  if (route === '/api/score' && req.method === 'POST') {
    const a = authUser(req);
    if (!a) return send(res, 401, { error: 'Sesión caducada' });
    let b; try { b = await readBody(req); } catch (_) { return send(res, 400, { error: 'Solicitud inválida' }); }
    const score = Math.floor(+b.score), wave = Math.floor(+b.wave) || 0;
    if (!Number.isFinite(score) || score < 0 || score > MAX_SCORE || wave < 0 || wave > MAX_WAVE)
      return send(res, 400, { error: 'Puntuación no válida' });
    if (Date.now() - (a.u.lastScoreAt || 0) < 3000) return send(res, 429, { error: 'Demasiado rápido' });
    a.u.lastScoreAt = Date.now();
    let improved = false;
    if (score > (a.u.best || 0)) { a.u.best = score; a.u.wave = wave; a.u.bestAt = Date.now(); improved = true; }
    ensureAcc(a.u);
    const added = Math.floor(score * COIN_PERCENT / 100);
    if (added > 0) a.u.coins += added;
    save();
    const rank = ranking().findIndex(u => u.name === a.u.name) + 1;
    return send(res, 200, { improved, best: a.u.best, wave: a.u.wave, rank: rank || null, coins: a.u.coins, added });
  }

  if (route === '/api/match' && req.method === 'POST') { // premio por jugar una partida multijugador: 50 Arena Coins (+20 si ganas)
    const a = authUser(req);
    if (!a) return send(res, 401, { error: 'Sesión caducada' });
    let b; try { b = await readBody(req); } catch (_) { return send(res, 400, { error: 'Solicitud inválida' }); }
    ensureAcc(a.u);
    if (Date.now() - (a.u.lastMatchAt || 0) < 90000) return send(res, 429, { error: 'Demasiado rápido' });
    a.u.lastMatchAt = Date.now();
    const added = MATCH_COINS + (b && b.win ? MATCH_WIN_BONUS : 0);
    a.u.coins += added; save(300);
    return send(res, 200, { coins: a.u.coins, added });
  }

  if (route === '/api/leaderboard' && req.method === 'GET') {
    const limit = Math.max(1, Math.min(100, +url.searchParams.get('limit') || 50));
    const all = ranking();
    const top = all.slice(0, limit).map((u, i) => ({ rank: i + 1, name: u.name, score: u.best, wave: u.wave || 0 }));
    const a = authUser(req);
    let me = null;
    if (a && a.u.best > 0) { const i = all.indexOf(a.u); me = { rank: i + 1, name: a.u.name, score: a.u.best, wave: a.u.wave || 0 }; }
    return send(res, 200, { top, me, total: all.length });
  }

  if (route === '/api/unlock' && req.method === 'POST') {
    const a = authUser(req);
    if (!a) return send(res, 401, { error: 'Sesión caducada' });
    if (limited('unl:' + a.key, 10, 6e4)) return send(res, 429, { error: 'Más despacio' });
    let b; try { b = await readBody(req); } catch (_) { return send(res, 400, { error: 'Solicitud inválida' }); }
    const type = String(b.type || ''), id = String(b.id || '');
    let price = 0, list = null;
    if (type === 'char' && CHAR_IDS.includes(id) && !FREE_CHARS.includes(id)) { price = CHAR_PRICE; list = a.u.unlC; }
    else if (type === 'skin' && SKIN_PRICES[id]) { price = SKIN_PRICES[id]; list = a.u.unlS; }
    else return send(res, 400, { error: 'No se puede desbloquear eso' });
    if (!list.includes(id)) {
      if (a.u.coins < price) return send(res, 402, { error: 'No tienes suficientes Arena Coins' });
      a.u.coins -= price; list.push(id); save(300);
    }
    return send(res, 200, { coins: a.u.coins, unl: { c: a.u.unlC, s: a.u.unlS } });
  }

  if (route === '/api/chat' && req.method === 'GET') {
    // se devuelve siempre la lista completa, con la foto y el color ACTUALES de cada autor
    const messages = (db.chat || []).map(m => {
      const u = db.users[String(m.name).toLowerCase()];
      return { ...m, av: u && Number.isInteger(u.chatAv) ? u.chatAv : m.av, col: u && CHAT_COLS.includes(u.chatCol) ? u.chatCol : m.col };
    });
    return send(res, 200, { messages });
  }

  if (route === '/api/chat/profile' && req.method === 'POST') {
    const a = authUser(req);
    if (!a) return send(res, 401, { error: 'Sesión caducada' });
    if (limited('chatp:' + a.key, 10, 6e4)) return send(res, 429, { error: 'Más despacio' });
    let b; try { b = await readBody(req); } catch (_) { return send(res, 400, { error: 'Solicitud inválida' }); }
    let av = parseInt(b.av, 10); if (!(av >= 0 && av < CHAT_AVS)) av = -1;
    a.u.chatAv = av; a.u.chatCol = CHAT_COLS.includes(b.col) ? b.col : 'w';
    save(1000);
    return send(res, 200, { ok: true, av: a.u.chatAv, col: a.u.chatCol });
  }

  if (route === '/api/chat' && req.method === 'POST') {
    const a = authUser(req);
    if (!a) return send(res, 401, { error: 'Sesión caducada' });
    if (limited('chat:' + a.key, 1, 1200)) return send(res, 429, { error: 'Más despacio' });
    let b; try { b = await readBody(req); } catch (_) { return send(res, 400, { error: 'Solicitud inválida' }); }
    const text = String(b.text || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    if (!text) return send(res, 400, { error: 'Mensaje vacío' });
    let av = parseInt(b.av, 10); if (!(av >= 0 && av < CHAT_AVS)) av = -1;
    const col = CHAT_COLS.includes(b.col) ? b.col : 'w';
    if (!Array.isArray(db.chat)) db.chat = [];
    const message = { id: (db.chatSeq = (db.chatSeq || 0) + 1), name: a.u.name, text, av, col, t: Date.now() };
    a.u.chatAv = av; a.u.chatCol = col; // el perfil queda en la cuenta
    db.chat.push(message);
    while (db.chat.length > CHAT_MAX) db.chat.shift(); // al pasar de 50 se borran los anteriores
    save(2000);
    return send(res, 200, { ok: true, message });
  }

  if (await friendsApi(req, res, url)) return;

  return send(res, 404, { error: 'No encontrado' });
}

// ---------------------------------------------------------------- archivos estáticos (el juego)
const gzCache = new Map();
function serveGame(req, res, file) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Falta el juego: sube index.html junto a server.js'); }
    const type = file.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/octet-stream';
    const etag = '"' + st.size + '-' + st.mtimeMs + '"';
    if (req.headers['if-none-match'] === etag) { res.writeHead(304); return res.end(); }
    const head = { 'Content-Type': type, 'ETag': etag, 'Cache-Control': 'no-cache' };
    const wantsGz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    if (!wantsGz) { res.writeHead(200, head); return fs.createReadStream(file).pipe(res); }
    const c = gzCache.get(file);
    if (c && c.etag === etag) { res.writeHead(200, { ...head, 'Content-Encoding': 'gzip' }); return res.end(c.buf); }
    fs.readFile(file, (e, data) => {
      if (e) { res.writeHead(500); return res.end(); }
      zlib.gzip(data, { level: 6 }, (e2, buf) => {
        if (e2) { res.writeHead(500); return res.end(); }
        gzCache.set(file, { etag, buf });
        res.writeHead(200, { ...head, 'Content-Encoding': 'gzip' }); res.end(buf);
      });
    });
  });
}

// ---------------------------------------------------------------- recursos del juego (carpeta assets/)
const ASSET_TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml', mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav', glb: 'model/gltf-binary', json: 'application/json', bin: 'application/octet-stream' };
function serveAsset(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname.slice('/assets/'.length)); } catch (_) { res.writeHead(400); return res.end(); }
  const base = fs.existsSync(path.join(PUBLIC_DIR, 'assets')) ? path.join(PUBLIC_DIR, 'assets') : path.join(__dirname, 'assets');
  const file = path.join(base, rel);
  if (!file.startsWith(base + path.sep)) { res.writeHead(403); return res.end(); } // evita salirse de la carpeta
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('No encontrado'); }
    const type = ASSET_TYPES[path.extname(file).slice(1).toLowerCase()] || 'application/octet-stream';
    const head = { 'Content-Type': type, 'Cache-Control': 'public, max-age=31536000, immutable', 'Accept-Ranges': 'bytes' };
    const rg = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || ''); // Safari necesita rangos para reproducir video
    if (rg && (rg[1] || rg[2])) {
      let a = rg[1] ? +rg[1] : Math.max(0, st.size - +rg[2]), b = rg[1] && rg[2] ? Math.min(+rg[2], st.size - 1) : st.size - 1;
      if (a > b || a >= st.size) { res.writeHead(416, { 'Content-Range': 'bytes */' + st.size }); return res.end(); }
      res.writeHead(206, { ...head, 'Content-Range': 'bytes ' + a + '-' + b + '/' + st.size, 'Content-Length': b - a + 1 });
      return req.method === 'HEAD' ? res.end() : fs.createReadStream(file, { start: a, end: b }).pipe(res);
    }
    res.writeHead(200, { ...head, 'Content-Length': st.size });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    if (url.pathname.startsWith('/assets/')) return serveAsset(req, res, url.pathname);
    const pf = path.join(PUBLIC_DIR, 'index.html');
    return serveGame(req, res, fs.existsSync(pf) ? pf : path.join(__dirname, 'index.html'));
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: 'Error del servidor' }); else res.end();
  }
});
loadDb().then(() => { cleanSessions(); server.listen(PORT, () => console.log('Legends Arena server en http://localhost:' + PORT)); })
  .catch(e => { console.error('No se pudo cargar la base de datos:', e.message); process.exit(1); });
