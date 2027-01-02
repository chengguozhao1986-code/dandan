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

/* ================= 云端备份：把 GitHub 私有仓库当免费数据库 =================
   为什么：Render/Glitch 这类免费主机没有持久硬盘，一重启 data/db.json 就没了。
   GitHub 仓库是永久的，所以每次存档写入后推一份到仓库，冷启动时先拉回来。
   需要的环境变量（只这三个，都是一个仓库的读写信箱）：
     GH_REPO   = 用户名/仓库名   例：xiaodan/egg-save
     GH_TOKEN  = GitHub 令牌（Fine-grained，只给这个仓库 Contents: Read and write）
     GH_PATH   = 可选，仓库里的文件名，默认 db.json
     GH_BRANCH = 可选，默认 main
   没配这三个变量时一切照旧（只用本地文件），不会报错、不影响游戏。
*/
const GH_API    = (process.env.GH_API || 'https://api.github.com').replace(/\/+$/, '');
const GH_REPO   = (process.env.GH_REPO || '').trim();
const GH_TOKEN  = (process.env.GH_TOKEN || '').trim();
const GH_FILE_N = (process.env.GH_PATH || 'db.json').trim();
const GH_BRANCH = (process.env.GH_BRANCH || 'main').trim();
const CLOUD_ON  = !!(GH_TOKEN && GH_REPO.indexOf('/') > 0);
const GH_FILE_U = '/repos/' + GH_REPO + '/contents/' + encodeURIComponent(GH_FILE_N);

const cloud = { on: CLOUD_ON, repo: GH_REPO, ok: null, at: 0, err: '', sha: null, users: 0, pushes: 0 };
if (CLOUD_ON) console.log('[cloud] 云端备份已启用 → ' + GH_REPO + ':' + GH_FILE_N + ' (' + GH_BRANCH + ')');

async function ghReq(method, url, body) {
  return fetch(GH_API + url, {
    method: method,
    headers: Object.assign({
      'authorization': 'Bearer ' + GH_TOKEN,
      'accept': 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'egg-defense-save'
    }, body ? { 'content-type': 'application/json' } : {}),
    body: body ? JSON.stringify(body) : undefined
  });
}

/* 冷启动：云端存档是权威版本，拉回来覆盖本地 */
async function cloudPull() {
  if (!CLOUD_ON) return false;
  try {
    const r = await ghReq('GET', GH_FILE_U + '?ref=' + encodeURIComponent(GH_BRANCH));
    if (r.status === 404) {                       /* 云端还没有文件：把本地推上去当第一份 */
      console.log('[cloud] 仓库里还没有存档，先把本地推上去');
      await cloudPush();
      return false;
    }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    cloud.sha = j.sha || null;
    const o = JSON.parse(Buffer.from(j.content || '', 'base64').toString('utf8'));
    if (o && o.users) {
      const n = Object.keys(o.users).length;
      DB = o; if (!DB.users) DB.users = {};
      dirty = true; flush(true);                  /* 立刻落到本地，冷启动期间也能用 */
      cloud.ok = true; cloud.at = Date.now(); cloud.err = ''; cloud.users = n;
      console.log('[cloud] 已从 GitHub 恢复存档：' + n + ' 个账号');
      return true;
    }
    throw new Error('云端文件格式不对');
  } catch (e) {
    cloud.ok = false; cloud.err = String(e.message || e);
    console.error('[cloud] 拉取失败：' + cloud.err + '（继续用本地文件）');
    return false;
  }
}

let pushTimer = null, pushing = false, pushAgain = false;
function schedulePush() {
  if (!CLOUD_ON || pushTimer) return;
  pushTimer = setTimeout(function () { pushTimer = null; cloudPush(); }, 3000);
}

async function cloudPush() {
  if (!CLOUD_ON) return;
  if (pushing) { pushAgain = true; return; }
  pushing = true;
  try {
    const body = function (sha) {
      const b = {
        message: '存档同步 ' + new Date().toISOString() + ' · ' + Object.keys(DB.users).length + ' 个账号',
        content: Buffer.from(JSON.stringify(DB)).toString('base64'),
        branch: GH_BRANCH
      };
      if (sha) b.sha = sha;
      return b;
    };
    let r = await ghReq('PUT', GH_FILE_U, body(cloud.sha));
    if (r.status === 409 || r.status === 422) {   /* sha 过期（别处改过）→ 重取一次再推 */
      const g = await ghReq('GET', GH_FILE_U + '?ref=' + encodeURIComponent(GH_BRANCH));
      cloud.sha = g.ok ? ((await g.json()).sha || null) : null;
      r = await ghReq('PUT', GH_FILE_U, body(cloud.sha));
    }
    if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + (await r.text()).slice(0, 160));
    const j = await r.json();
    cloud.sha = (j.content && j.content.sha) || cloud.sha;
    cloud.ok = true; cloud.at = Date.now(); cloud.err = ''; cloud.users = Object.keys(DB.users).length; cloud.pushes++;
    console.log('[cloud] 已备份到 GitHub（' + cloud.users + ' 个账号）');
  } catch (e) {
    cloud.ok = false; cloud.err = String(e.message || e);
    console.error('[cloud] 备份失败：' + cloud.err);
  } finally {
    pushing = false;
    if (pushAgain) { pushAgain = false; schedulePush(); }
  }
}
/* 兜底：每 5 分钟检查一次，有改动就补推（防手滑断网漏推） */
const _cloudWatch = setInterval(function () { if (CLOUD_ON && dirty) cloudPush(); }, 5 * 60 * 1000);
if (_cloudWatch.unref) _cloudWatch.unref();
setTimeout(function () { cloudPull(); }, 300);

let dirty = false;
function flush(force) {
  if (!dirty && !force) return;
  try {
    const tmp = DBF + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(DB));
    fs.renameSync(tmp, DBF);
    dirty = false;
    if (CLOUD_ON) schedulePush();          /* 落盘后同步一份到 GitHub */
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

/* ================= 在线状态（好友在线/进度对比用，只存内存，重启即清） ================= */
const PRESENCE = new Map();   /* uid -> {name, adv, room, ts} */
const PRES_ALIVE = 70 * 1000;

function presSweep(){
  const now = Date.now();
  for (const [k, v] of PRESENCE) if (now - v.ts > PRES_ALIVE) PRESENCE.delete(k);
}
const ACC_ON = new Map();     /* 账号key -> {name, adv, room, ts} 在线登记（带登录态才算） */

function handlePresence(req, res){
  return readBody(req, b => {
    if (!b) return json(res, 400, { ok: false, err: '请求格式不对' });
    const now = Date.now();
    const uid = String(b.uid || '').slice(0, 24);
    /* 登录过来的人顺手登记账号在线：好友列表靠这个亮绿灯 */
    const accK = userByToken(req);
    if (accK && DB.users[accK]){
      const adv = Math.max(0, Math.min(999, parseInt(b.adv, 10) || 0));
      ACC_ON.set(accK, { name: DB.users[accK].name, adv: adv, room: String(b.room || '').replace(/\D/g, '').slice(0, 4), ts: now });
      const rec0 = DB.users[accK];
      if (rec0.lastAdv !== adv){ rec0.lastAdv = adv; rec0.lastSeen = now; dirty = true; }   /* 只在通关数变了才落盘，不刷盘 */
    }
    if (uid){
      PRESENCE.set(uid, {
        name: String(b.name || '').slice(0, 20),
        adv: Math.max(0, Math.min(999, parseInt(b.adv, 10) || 0)),
        room: String(b.room || '').replace(/\D/g, '').slice(0, 4),
        ts: now
      });
    }
    presSweep();
    const on = {};
    const watch = Array.isArray(b.watch) ? b.watch.slice(0, 60) : [];
    watch.forEach(w => {
      const k = String(w || '').slice(0, 24);
      const v = PRESENCE.get(k);
      if (v) on[k] = { name: v.name, adv: v.adv, ago: Math.round((now - v.ts) / 1000) };
    });
    return json(res, 200, { ok: true, on: on, online: PRESENCE.size });
  });
}

/* ================= 账号好友关系（真的双向好友，换设备也在） ================= */
function friendView(k, now){
  const u = DB.users[k];
  if (!u) return null;
  const on = ACC_ON.get(k);
  const alive = !!(on && now - on.ts < 70000);
  return {
    name: u.name,
    online: alive,
    adv: alive ? on.adv : (u.lastAdv || 0),
    room: alive ? (on.room || '') : '',
    ago: alive ? Math.round((now - on.ts) / 1000) : null
  };
}
function handleFriend(req, res, p){
  const me = userByToken(req);
  if (!me) return json(res, 401, { ok: false, err: '先登录账号' });
  const rec = DB.users[me];
  rec.friends = Array.isArray(rec.friends) ? rec.friends : [];
  const now = Date.now();
  const method = (req.method || 'GET').toUpperCase();

  if (p === '/api/friend/list' && method === 'GET'){
    const list = rec.friends.map(k => friendView(k, now)).filter(Boolean);
    list.sort((a, b) => (b.online ? 1 : 0) - (a.online ? 1 : 0) || (b.adv - a.adv));
    return json(res, 200, { ok: true, name: rec.name, adv: rec.lastAdv || 0, friends: list });
  }

  if (p === '/api/friend/add' && method === 'POST'){
    return readBody(req, b => {
      const nm = String((b && b.name) || '').trim();
      const tk = nameKey(nm);
      if (!tk) return json(res, 400, { ok: false, err: '填对方账号名' });
      if (tk === me) return json(res, 400, { ok: false, err: '不能加自己' });
      const tgt = DB.users[tk];
      if (!tgt) return json(res, 404, { ok: false, err: '没这个账号，让对方先注册（封面 🔑 登录）' });
      if (rec.friends.indexOf(tk) >= 0) return json(res, 200, { ok: true, name: tgt.name, already: true });
      rec.friends.push(tk);
      tgt.friends = Array.isArray(tgt.friends) ? tgt.friends : [];
      if (tgt.friends.indexOf(me) < 0) tgt.friends.push(me);
      dirty = true; flush();
      return json(res, 200, { ok: true, name: tgt.name, already: false });
    });
  }

  if (p === '/api/friend/remove' && method === 'POST'){
    return readBody(req, b => {
      const tk = nameKey((b && b.name) || '');
      rec.friends = rec.friends.filter(k => k !== tk);
      const tgt = DB.users[tk];
      if (tgt && Array.isArray(tgt.friends)) tgt.friends = tgt.friends.filter(k => k !== me);
      dirty = true; flush();
      return json(res, 200, { ok: true });
    });
  }

  if (p === '/api/friend/find' && method === 'GET'){
    const qs = (req.url.split('?')[1] || '');
    const q = decodeURIComponent((qs.split('q=')[1] || '').split('&')[0] || '').toLowerCase().slice(0, 20);
    const out = [];
    if (q.length >= 1){
      Object.keys(DB.users).forEach(k => {
        if (k === me) return;
        if (k.indexOf(q) < 0 && DB.users[k].name.toLowerCase().indexOf(q) < 0) return;
        if (out.length >= 8) return;
        out.push({ name: DB.users[k].name, friend: rec.friends.indexOf(k) >= 0 });
      });
    }
    return json(res, 200, { ok: true, users: out });
  }

  return json(res, 404, { ok: false, err: 'no such api' });
}

function handle(req, res, p) {
  if (p.indexOf('/api/friend/') === 0) return handleFriend(req, res, p);
  if (p === '/api/presence' && (req.method || 'GET').toUpperCase() === 'POST') return handlePresence(req, res);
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

  /* 云端备份状态：前端「登录」面板里显示一行，能看见到底存没存上 */
  if (p === '/api/cloud' && method === 'GET') {
    return json(res, 200, Object.assign({ ok: true }, cloudInfo()));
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

function cloudInfo() {
  return { on: cloud.on, repo: cloud.repo, ok: cloud.ok, at: cloud.at, err: cloud.err,
           users: cloud.users, pushes: cloud.pushes, file: GH_FILE_N, branch: GH_BRANCH };
}
module.exports = { handle: handle, cloudInfo: cloudInfo, cloudPull: cloudPull, cloudPush: cloudPush };
