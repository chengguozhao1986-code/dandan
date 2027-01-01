/* 蛋碎防线 · 账号与云端存档（零依赖，Node 18+）
 * 数据存在 ./data/db.json，密码用 scrypt 加盐哈希，token 60 天有效。
 * 接口：
 *   POST /api/register {user, pass}          -> {ok, token, name, data}
 *   POST /api/login    {user, pass}          -> {ok, token, name, data}
 *   GET  /api/me       (Bearer token)        -> {ok, name}
 *   GET  /api/data     (Bearer token)        -> {ok, data}
 *   POST /api/data     {data:{k:v,...}}      -> {ok, saved, at}
 *   POST /api/logout                         -> {ok}
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIR = path.join(__dirname, 'data');
const DBF = path.join(DIR, 'db.json');
const MAX_BODY = 512 * 1024;      /* 单次请求体上限 */
const MAX_DATA = 256 * 1024;      /* 单个账号存档上限 */
const TOKEN_TTL = 60 * 24 * 3600 * 1000;

let DB = { users: {} };
try {
  fs.mkdirSync(DIR, { recursive: true });
  const raw = fs.readFileSync(DBF, 'utf8');
  const o = JSON.parse(raw);
  if (o && o.users) DB = o;
} catch (e) { /* 首次运行没有文件，正常 */ }
if (!DB.users) DB.users = {};

let dirty = false;
function flush() {
  if (!dirty) return;
  try {
    const tmp = DBF + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(DB));
    fs.renameSync(tmp, DBF);
    dirty = false;
  } catch (e) { console.error('[db] 写入失败', e.message); }
}
/* 每 2 秒落盘一次，避免高频写 */
const _flusher = setInterval(flush, 2000);
if (_flusher.unref) _flusher.unref();

function json(res, code, obj) {
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type'
  });
  res.end(JSON.stringify(obj));
}
function readBody(req, cb) {
  let d = '', over = false;
  req.on('data', c => {
    d += c;
    if (d.length > MAX_BODY) { over = true; req.destroy(); }
  });
  req.on('end', () => {
    if (over) return cb(null);
    try { cb(JSON.parse(d || '{}')); } catch (e) { cb(null); }
  });
  req.on('error', () => cb(null));
}
function h(pass, salt) {
  return crypto.scryptSync(String(pass), salt, 32).toString('hex');
}
function nameKey(u) { return String(u == null ? '' : u).trim().toLowerCase(); }

function newToken(user) {
  const t = crypto.randomBytes(24).toString('hex');
  const rec = DB.users[user];
  rec.tokens = (rec.tokens || []).filter(x => x.exp > Date.now()).slice(-2);
  rec.tokens.push({ t: t, exp: Date.now() + TOKEN_TTL });
  rec.seen = Date.now();
  dirty = true;
  return t;
}
function bearer(req) {
  const hd = (req.headers.authorization || '');
  const m = /^Bearer\s+([a-f0-9]{20,})$/.exec(hd.trim());
  return m ? m[1] : '';
}
function userByToken(req) {
  const t = bearer(req);
  if (!t) return null;
  for (const k in DB.users) {
    const r = DB.users[k];
    const hit = (r.tokens || []).find(x => x.t === t && x.exp > Date.now());
    if (hit) return k;
  }
  return null;
}

function handle(req, res, p) {
  const method = (req.method || 'GET').toUpperCase();

  if (p === '/api/register' && method === 'POST') {
    return readBody(req, b => {
      if (!b) return json(res, 400, { ok: false, err: '请求格式不对' });
      const name = String(b.user || '').trim();
      const pass = String(b.pass || '');
      if (name.length < 2 || name.length > 20) return json(res, 400, { ok: false, err: '账号要 2~20 个字' });
      if (pass.length < 4) return json(res, 400, { ok: false, err: '密码至少 4 位' });
      const k = nameKey(name);
      if (DB.users[k]) return json(res, 409, { ok: false, err: '这个账号已经有了，直接登录' });
      const salt = crypto.randomBytes(16).toString('hex');
      DB.users[k] = { name: name, salt: salt, hash: h(pass, salt), created: Date.now(), data: {}, tokens: [] };
      DB.users[k].tokens = [];
      dirty = true; flush();
      const token = newToken(k);
      return json(res, 200, { ok: true, token: token, name: name, data: {} });
    });
  }

  if (p === '/api/login' && method === 'POST') {
    return readBody(req, b => {
      if (!b) return json(res, 400, { ok: false, err: '请求格式不对' });
      const k = nameKey(b.user);
      const rec = DB.users[k];
      if (!rec) return json(res, 404, { ok: false, err: '账号不存在，先注册' });
      if (h(b.pass, rec.salt) !== rec.hash) return json(res, 401, { ok: false, err: '密码不对' });
      const token = newToken(k);
      return json(res, 200, { ok: true, token: token, name: rec.name, data: rec.data || {} });
    });
  }

  if (p === '/api/me' && method === 'GET') {
    const k = userByToken(req);
    if (!k) return json(res, 401, { ok: false, err: '登录已过期' });
    return json(res, 200, { ok: true, name: DB.users[k].name });
  }

  if (p === '/api/data' && method === 'GET') {
    const k = userByToken(req);
    if (!k) return json(res, 401, { ok: false, err: '登录已过期' });
    return json(res, 200, { ok: true, data: DB.users[k].data || {} });
  }

  if (p === '/api/data' && method === 'POST') {
    const k = userByToken(req);
    if (!k) return json(res, 401, { ok: false, err: '登录已过期' });
    return readBody(req, b => {
      if (!b || typeof b.data !== 'object' || !b.data) return json(res, 400, { ok: false, err: '存档格式不对' });
      const str = JSON.stringify(b.data);
      if (str.length > MAX_DATA) return json(res, 413, { ok: false, err: '存档太大了' });
      const rec = DB.users[k];
      /* 合并写入：客户端传来的键覆盖，其余保留 */
      rec.data = Object.assign({}, rec.data || {}, b.data);
      rec.seen = Date.now();
      dirty = true; flush();
      return json(res, 200, { ok: true, saved: Object.keys(rec.data).length, at: rec.seen });
    });
  }

  if (p === '/api/logout' && method === 'POST') {
    const k = userByToken(req);
    if (k) {
      const rec = DB.users[k];
      rec.tokens = (rec.tokens || []).filter(x => x.t !== bearer(req));
      dirty = true; flush();
    }
    return json(res, 200, { ok: true });
  }

  return json(res, 404, { ok: false, err: 'no such api' });
}

module.exports = { handle: handle };
