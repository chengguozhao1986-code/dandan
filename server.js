// 蛋碎防线 · 好友语音房 —— 零依赖服务器
// 作用：① 静态托管游戏页面 ② 用 WebSocket 给 WebRTC 做信令（帮两个人「牵上线」）
// 运行：node server.js     默认 http://localhost:8080
// 只用 Node 18 以上内置模块，不需要 npm install
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
const PUB = path.join(__dirname, 'public');
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.mp3': 'audio/mpeg', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8'
};

/* ================= 静态文件 ================= */
const Account = require('./account');

const server = http.createServer(function(req, res){
  let p = decodeURIComponent((req.url || '/').split('?')[0]);
  if (p.indexOf('/api/') === 0) return Account.handle(req, res, p);
  if (p === '/' || p === '') p = '/index.html';
  if (p === '/health'){ res.writeHead(200, {'content-type':'text/plain'}); return res.end('ok'); }
  const file = path.join(PUB, path.normalize(p).replace(/^(\.\.[\/\\])+/, ''));
  if (!file.startsWith(PUB)){ res.writeHead(403); return res.end('forbidden'); }
  fs.stat(file, function(err, st){
    if (err || !st.isFile()){ res.writeHead(404, {'content-type':'text/html; charset=utf-8'}); return res.end('<h1>404</h1>'); }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-cache',
      'content-length': st.size
    });
    fs.createReadStream(file).pipe(res);
  });
});

/* ================= 房间状态 ================= */
// room -> Map(id -> {id, name, socket, muted})
const ROOMS = new Map();
let SEQ = 0;

function roomOf(id){
  for (const [room, m] of ROOMS) if (m.has(id)) return room;
  return null;
}
function peersOf(room){
  const m = ROOMS.get(room);
  if (!m) return [];
  return Array.from(m.values()).map(p => ({id: p.id, name: p.name, muted: !!p.muted}));
}
function leave(id){
  const room = roomOf(id);
  if (!room) return;
  const m = ROOMS.get(room);
  if (!m) return;
  m.delete(id);
  if (!m.size) ROOMS.delete(room);
  broadcast(room, {t: 'peer-leave', id: id}, id);
}

function broadcast(room, msg, exceptId){
  const m = ROOMS.get(room);
  if (!m) return;
  const data = JSON.stringify(msg);
  for (const p of m.values()){
    if (p.id === exceptId) continue;
    send(p.socket, data);
  }
}

/* ================= 极简 WebSocket（RFC6455 服务端） ================= */
function sha1(s){ return crypto.createHash('sha1').update(s).digest(); }

server.on('upgrade', function(req, socket){
  const key = req.headers['sec-websocket-key'];
  if (!key){ socket.destroy(); return; }
  const accept = sha1(key + WS_GUID).toString('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
  );
  socket.setNoDelay(true);
  const ws = {socket: socket, id: 'u' + (++SEQ), alive: true};
  let buf = Buffer.alloc(0);

  socket.on('data', function(chunk){
    buf = Buffer.concat([buf, chunk]);
    for (;;){
      const f = parseFrame(buf);
      if (!f) break;
      buf = buf.subarray(f.consumed);
      if (f.opcode === 0x8){ close(); return; }             // close
      if (f.opcode === 0x9){ sendRaw(ws, f.payload, 0xA); continue; }  // ping
      if (f.opcode === 0xA) continue;                        // pong
      if (f.opcode === 0x1 || f.opcode === 0x2){
        let msg;
        try { msg = JSON.parse(f.payload.toString('utf8')); } catch(e){ continue; }
        handle(ws, msg);
      }
    }
  });
  socket.on('error', function(){ close(); });
  socket.on('close', function(){ close(); });
  socket.on('end', function(){ close(); });
  let closed = false;
  function close(){
    if (closed) return;
    closed = true;
    leave(ws.id);
    try { socket.destroy(); } catch(e){}
  }
});

/* 解析一帧；数据不够就返回 null */
function parseFrame(buf){
  if (buf.length < 2) return null;
  const b0 = buf[0], b1 = buf[1];
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) === 0x80;
  let len = b1 & 0x7f;
  let off = 2;
  if (len === 126){
    if (buf.length < off + 2) return null;
    len = buf.readUInt16BE(off); off += 2;
  } else if (len === 127){
    if (buf.length < off + 8) return null;
    const hi = buf.readUInt32BE(off), lo = buf.readUInt32BE(off + 4);
    len = hi * 4294967296 + lo; off += 8;
  }
  let mask = null;
  if (masked){
    if (buf.length < off + 4) return null;
    mask = buf.subarray(off, off + 4); off += 4;
  }
  if (buf.length < off + len) return null;
  let payload = buf.subarray(off, off + len);
  if (masked){
    payload = Buffer.from(payload);          // 复制，别改动原 buffer
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
  }
  return {opcode: opcode, payload: payload, consumed: off + len};
}

function sendRaw(ws, payload, opcode){
  if (!ws.alive || !ws.socket.writable) return;
  const len = payload.length;
  let head;
  if (len < 126){
    head = Buffer.alloc(2);
    head[1] = len;
  } else if (len < 65536){
    head = Buffer.alloc(4);
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[1] = 127;
    head.writeUInt32BE(0, 2);
    head.writeUInt32BE(len, 6);
  }
  head[0] = 0x80 | (opcode || 0x1);
  try { ws.socket.write(Buffer.concat([head, payload])); } catch(e){ ws.alive = false; }
}
function send(ws, text){ sendRaw(ws, Buffer.from(text, 'utf8'), 0x1); }

/* ================= 信令协议 ================= */
function handle(ws, m){
  if (!m || typeof m.t !== 'string') return;

  if (m.t === 'join'){
    const room = String(m.room || '').slice(0, 8);
    if (!room){ send(ws, JSON.stringify({t:'err', msg:'房间号不能为空'})); return; }
    leave(ws.id);
    if (!ROOMS.has(room)) ROOMS.set(room, new Map());
    const r = ROOMS.get(room);
    if (r.size >= 8){ send(ws, JSON.stringify({t:'err', msg:'这个房间人满了（最多 8 人）'})); return; }
    const name = String(m.name || '玩家').slice(0, 12);
    ws.room = room; ws.name = name;
    const others = Array.from(r.values()).map(p => ({id: p.id, name: p.name, muted: !!p.muted}));
    r.set(ws.id, ws);
    send(ws, JSON.stringify({t:'joined', id: ws.id, room: room, peers: others}));
    broadcast(room, {t:'peer-join', id: ws.id, name: name, muted: false}, ws.id);
    console.log('[room ' + room + '] +' + name + ' (' + ws.id + ') -> ' + r.size + ' 人');
    return;
  }

  if (m.t === 'signal'){
    const room = ws.room;
    if (!room) return;
    const target = ROOMS.get(room) && ROOMS.get(room).get(m.to);
    if (!target) return;
    send(target, JSON.stringify({t:'signal', from: ws.id, fromName: ws.name, data: m.data}));
    return;
  }

  if (m.t === 'mute'){
    ws.muted = !!m.muted;
    if (ws.room) broadcast(ws.room, {t:'mute', id: ws.id, muted: ws.muted}, ws.id);
    return;
  }

  if (m.t === 'bye'){ leave(ws.id); return; }

  if (m.t === 'ping'){ send(ws, JSON.stringify({t:'pong'})); return; }
}

/* 心跳：顺便把死连接清掉，房间不会越堆越多 */
setInterval(function(){
  for (const [room, m] of ROOMS){
    for (const p of m.values()){
      if (!p.socket.writable){ leave(p.id); continue; }
      send(p, JSON.stringify({t:'heartbeat'}));
    }
  }
}, 25000);

server.listen(PORT, function(){
  console.log('蛋碎防线服务器已启动：http://localhost:' + PORT);
  console.log('  游戏：/        语音房：/voice.html');
});
