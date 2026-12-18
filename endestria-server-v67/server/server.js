#!/usr/bin/env node
/* Endestria small real server (level 2).
   One shared world instance. Zero dependencies: plain Node http +
   a minimal RFC6455 WebSocket implementation, so it deploys anywhere
   Node runs (Render / Railway free tier, or a small VPS) with no build.

   Authoritative basics:
   - presence / movement / party frames (server relays, sanity-clamps)
   - party chat (server broadcasts, keeps last 30)
   - monster HP / death (server owns HP; clients send damage requests,
     server applies + broadcasts; dead monsters respawn after 60s)
   - character save sync (stored per hero name in data/saves.json,
     also via GET/POST /save)
   Honest limits: monster AI/positions still run on each client;
   this is a friends-scale server (tens of players), not an MMO shard. */
'use strict';
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 8787;
const DATA_DIR = path.join(__dirname, 'data');
const SAVE_FILE = path.join(DATA_DIR, 'saves.json');
const MAX_PLAYERS = 32;
const MONSTER_RESPAWN_MS = 60000;

let saves = {};
try { saves = JSON.parse(fs.readFileSync(SAVE_FILE, 'utf8')); } catch (e) { saves = {}; }
let saveTimer = null;
function persistSaves() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = SAVE_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(saves));
      fs.renameSync(tmp, SAVE_FILE);
    } catch (e) { console.error('save persist failed:', e.message); }
  }, 500);
}
const cleanName = n => String(n || 'Hero').replace(/[^\w \-']/g, '').slice(0, 32) || 'Hero';
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Number(v) || 0));

const players = new Map();   // id -> {info, send, alive}
const monsters = new Map();  // id -> {mid,hp,maxHp,dead,x,z,respawnAt}
const chatHistory = [];

function monsterList() {
  return [...monsters.values()].map(m => ({ t: 'mon', mid: m.mid, hp: Math.round(m.hp),
    maxHp: m.maxHp, dead: m.dead, x: m.x, z: m.z }));
}
function broadcast(msg, exceptId) {
  const s = JSON.stringify(msg);
  for (const [id, p] of players) if (id !== exceptId) p.send(s);
}

// ---------- HTTP ----------
const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const url = new URL(req.url, 'http://x');
  const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (url.pathname === '/' || url.pathname === '/health') {
    return json(200, { ok: true, game: 'Endestria', players: players.size,
      monstersTracked: monsters.size, uptimeSec: Math.round(process.uptime()) });
  }
  if (url.pathname === '/world') {
    return json(200, { players: [...players.values()].map(p => p.info), monsters: monsterList(), chat: chatHistory });
  }
  if (url.pathname === '/save' && req.method === 'GET') {
    const name = cleanName(url.searchParams.get('name'));
    return json(200, { name, save: saves[name] || null });
  }
  if (url.pathname === '/save' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 2e6) req.destroy(); });
    req.on('end', () => {
      try {
        const d = JSON.parse(body);
        const name = cleanName(d.name);
        if (!d.save || typeof d.save !== 'object') return json(400, { ok: false, error: 'save object required' });
        saves[name] = { save: d.save, savedAt: new Date().toISOString() };
        persistSaves();
        json(200, { ok: true, name });
      } catch (e) { json(400, { ok: false, error: 'bad json' }); }
    });
    return;
  }
  json(404, { ok: false, error: 'not found' });
});

// ---------- WebSocket (minimal RFC6455) ----------
function wsAccept(key) {
  return crypto.createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
}
function encodeFrame(str) {
  const data = Buffer.from(str);
  let header;
  if (data.length < 126) { header = Buffer.from([0x81, data.length]); }
  else if (data.length < 65536) {
    header = Buffer.alloc(4); header[0] = 0x81; header[1] = 126; header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10); header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  return Buffer.concat([header, data]);
}
server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n' +
    'Connection: Upgrade\r\nSec-WebSocket-Accept: ' + wsAccept(key) + '\r\n\r\n');
  socket.setNoDelay(true);
  let buf = Buffer.alloc(0), frags = [], myId = null, alive = true;
  const send = s => { try { socket.write(encodeFrame(s)); } catch (e) {} };
  const sendObj = o => send(JSON.stringify(o));

  function handle(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.t === 'hello' && msg.info) {
      if (players.size >= MAX_PLAYERS && !players.has(msg.info.id)) { sendObj({ t: 'full' }); return; }
      myId = String(msg.info.id).slice(0, 64);
      const info = sanitizeInfo(msg.info);
      players.set(myId, { info, send, alive: true });
      sendObj({ t: 'welcome', you: myId,
        players: [...players.values()].map(p => p.info).filter(i => i.id !== myId),
        monsters: monsterList(), chat: chatHistory });
      broadcast({ t: 'hello', info }, myId);
      console.log('[join]', info.name, 'Lv' + info.level, '(' + players.size + ' online)');
    } else if (msg.t === 'state' && msg.info && myId) {
      const info = sanitizeInfo(msg.info);
      const p = players.get(myId); if (p) p.info = info;
      broadcast({ t: 'state', info }, myId);
    } else if (msg.t === 'chat' && myId) {
      const p = players.get(myId);
      const entry = { name: p ? p.info.name : cleanName(msg.name),
        text: String(msg.text || '').slice(0, 200) };
      if (!entry.text) return;
      chatHistory.push(entry); if (chatHistory.length > 30) chatHistory.shift();
      broadcast({ t: 'chat', ...entry }, myId);
    } else if (msg.t === 'dmg' && myId) {
      applyDamage(msg, myId);
    } else if (msg.t === 'save' && myId) {
      const p = players.get(myId);
      const name = cleanName(p ? p.info.name : msg.name);
      if (msg.save && typeof msg.save === 'object' && JSON.stringify(msg.save).length < 2e6) {
        saves[name] = { save: msg.save, savedAt: new Date().toISOString() };
        persistSaves();
        sendObj({ t: 'saveAck', name, savedAt: saves[name].savedAt });
      }
    } else if (msg.t === 'ping') {
      sendObj({ t: 'pong' });
    } else if (msg.t === 'bye') {
      cleanup();
    }
  }
  function sanitizeInfo(i) {
    return { id: String(i.id).slice(0, 64), name: cleanName(i.name),
      classId: String(i.classId || 'ranger').slice(0, 24),
      className: String(i.className || 'Adventurer').slice(0, 32),
      level: clamp(i.level, 1, 100), hp: clamp(i.hp, 0, 1e6), maxHp: clamp(i.maxHp, 1, 1e6),
      x: clamp(i.x, -5000, 5000), y: clamp(i.y, -50, 500), z: clamp(i.z, -5000, 5000),
      angle: Number(i.angle) || 0, host: false, server: true };
  }
  function applyDamage(msg, byId) {
    const mid = msg.mid;
    if (mid == null) return;
    let m = monsters.get(mid);
    if (!m) {
      const maxHp = clamp(msg.maxHp || 100, 1, 1e7);
      m = { mid, hp: maxHp, maxHp, dead: false,
        x: clamp(msg.x, -5000, 5000), z: clamp(msg.z, -5000, 5000), respawnAt: 0 };
      monsters.set(mid, m);
    }
    if (m.dead) { broadcast({ t: 'mon', mid, hp: 0, maxHp: m.maxHp, dead: true, x: m.x, z: m.z }); return; }
    if (msg.x != null) { m.x = clamp(msg.x, -5000, 5000); m.z = clamp(msg.z, -5000, 5000); }
    const dmg = clamp(Math.round(msg.dmg), 0, 99999);
    m.hp = Math.max(0, m.hp - dmg);
    if (m.hp <= 0 && !m.dead) {
      m.dead = true; m.respawnAt = Date.now() + MONSTER_RESPAWN_MS;
      broadcast({ t: 'mon', mid, hp: 0, maxHp: m.maxHp, dead: true, x: m.x, z: m.z });
      const p = players.get(byId);
      broadcast({ t: 'kill', mid, xp: clamp(msg.xp, 0, 1e6), name: String(msg.name || 'Monster').slice(0, 48),
        byName: p ? p.info.name : '' });
      console.log('[kill] monster', mid, 'by', p ? p.info.name : byId);
    } else {
      broadcast({ t: 'mon', mid, hp: Math.round(m.hp), maxHp: m.maxHp, dead: false, x: m.x, z: m.z });
    }
  }
  function cleanup() {
    if (myId && players.has(myId)) {
      console.log('[leave]', players.get(myId).info.name, '(' + (players.size - 1) + ' online)');
      players.delete(myId);
      broadcast({ t: 'bye', id: myId });
      myId = null;
    }
  }
  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const fin = (buf[0] & 0x80) !== 0, op = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (len > 2e6) { socket.destroy(); return; }
      const maskLen = masked ? 4 : 0;
      if (buf.length < off + maskLen + len) return;
      let payload = buf.slice(off + maskLen, off + maskLen + len);
      if (masked) {
        const mask = buf.slice(off, off + 4);
        payload = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]));
      }
      buf = buf.slice(off + maskLen + len);
      if (op === 8) { cleanup(); try { socket.end(); } catch (e) {} return; }
      if (op === 9) { try { socket.write(Buffer.from([0x8a, 0])); } catch (e) {} continue; }
      if (op === 10) { alive = true; const p = myId && players.get(myId); if (p) p.alive = true; continue; }
      frags.push(payload);
      if (fin) {
        const text = Buffer.concat(frags).toString('utf8'); frags = [];
        try { handle(JSON.parse(text)); } catch (e) { /* ignore bad frame */ }
      }
    }
  });
  socket.on('close', cleanup);
  socket.on('error', cleanup);
  const hb = setInterval(() => {
    if (!alive) { cleanup(); socket.destroy(); clearInterval(hb); return; }
    alive = false;
    try { socket.write(Buffer.from([0x89, 0])); } catch (e) {}
  }, 30000);
  socket.on('close', () => clearInterval(hb));
});

// monster respawn sweep
setInterval(() => {
  const now = Date.now();
  for (const m of monsters.values()) {
    if (m.dead && m.respawnAt && now >= m.respawnAt) {
      m.dead = false; m.hp = m.maxHp; m.respawnAt = 0;
      broadcast({ t: 'mon', mid: m.mid, hp: Math.round(m.hp), maxHp: m.maxHp, dead: false, x: m.x, z: m.z });
    }
  }
}, 2000);

server.listen(PORT, () => console.log('Endestria server listening on :' + PORT +
  '  health: http://localhost:' + PORT + '/  ws: ws://localhost:' + PORT));
