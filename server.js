// FORZA MOBILE: JAPAN — online room relay.
//
// One small Node process: players join a room by code, their car state is
// relayed to everyone else in the room, plus chat, race/emote events and ping.
// Rooms live in memory. No accounts, no database, no secrets.
//
// HTTP:  GET /health  -> { ok, rooms:[{code, players}], uptimeSec }
//        GET /         -> text
// WS:    JSON text frames (protocol in iphone/docs/RELAY.md)

import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_PLAYERS = 10;
const RATE_PER_SEC = 120; // token bucket capacity and refill rate per client
const HEARTBEAT_MS = 20000;
const MAX_FRAME_BYTES = 2048;
const MAX_PAYLOAD_CHARS = 1000;
const ROOM_RE = /^[A-Z0-9]{4,6}$/;
const STATE_FIELDS = new Set([
  'x', 'y', 'z', 'yaw', 'speed', 'steer', 'rpm', 'gear', 'wheel', 'flags',
  'vx', 'vz', 'car', 'paint', 'dirt', 'scratch', 'lap', 'cp', 'race',
]);
const STARTED = Date.now();
let idCounter = 0;

/** @type {Map<string, {code: string, players: Set<any>}>} */
const rooms = new Map();

const http = createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://relay.local');
  if (req.method === 'GET' && url.pathname === '/health') {
    const body = JSON.stringify({
      ok: true,
      rooms: [...rooms.values()].map((r) => ({ code: r.code, players: r.players.size })),
      uptimeSec: Math.round((Date.now() - STARTED) / 1000),
    });
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
    });
    res.end(body);
    return;
  }
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '')) {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'access-control-allow-origin': '*' });
    res.end('Forza Japan relay');
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

const wss = new WebSocketServer({ server: http, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false });

function mkId() {
  idCounter = (idCounter + 1) % 46656;
  return 'p' + idCounter.toString(36).padStart(3, '0') + randomBytes(2).toString('hex');
}

function send(ws, obj) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

function broadcast(room, obj, except = null) {
  const raw = JSON.stringify(obj);
  for (const c of room.players) {
    if (c !== except && c.ws.readyState === WebSocket.OPEN) c.ws.send(raw);
  }
}

function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  // Keep printable characters, collapse control codes, trim.
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function fail(ws, code, message) {
  send(ws, { t: 'error', code, message: message || code });
  try { ws.close(1008, code); } catch { /* already closing */ }
}

function leaveRoom(client) {
  const room = client.room;
  if (!room) return;
  room.players.delete(client);
  client.room = null;
  broadcast(room, { t: 'leave', id: client.id });
  if (room.players.size === 0) rooms.delete(room.code);
}

wss.on('connection', (ws) => {
  /** @type {any} */
  const client = {
    ws,
    id: mkId(),
    room: null,
    name: '',
    carId: '',
    alive: true,
    tokens: RATE_PER_SEC,
    refilledAt: Date.now(),
    dropped: 0,
    warnedAt: 0,
  };

  ws.on('pong', () => { client.alive = true; });
  ws.on('error', () => { /* close handler does the cleanup */ });

  ws.on('message', (data, isBinary) => {
    client.alive = true;

    // Token bucket rate limit: drop excess messages silently.
    const now = Date.now();
    client.tokens = Math.min(RATE_PER_SEC, client.tokens + ((now - client.refilledAt) / 1000) * RATE_PER_SEC);
    client.refilledAt = now;
    if (client.tokens < 1) {
      client.dropped++;
      if (now - client.warnedAt > 1000) {
        client.warnedAt = now;
        send(ws, { t: 'error', code: 'rate', message: 'slow down' });
      }
      return;
    }
    client.tokens -= 1;

    if (isBinary) { ws.terminate(); return; }
    let msg;
    try {
      msg = JSON.parse(data.toString('utf8'));
    } catch {
      ws.terminate(); // invalid JSON: drop the client
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.t !== 'string') {
      ws.terminate();
      return;
    }

    switch (msg.t) {
      case 'hello': {
        if (client.room) { send(ws, { t: 'error', code: 'already_joined' }); return; }
        const code = String(msg.room ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (!ROOM_RE.test(code)) { fail(ws, 'bad_room', 'room code must be 4-6 letters or digits'); return; }
        let room = rooms.get(code);
        if (!room) { room = { code, players: new Set() }; rooms.set(code, room); }
        if (room.players.size >= MAX_PLAYERS) { fail(ws, 'room_full', 'room is full'); return; }
        client.room = room;
        client.name = cleanText(msg.name, 16) || 'Racer';
        client.carId = cleanText(msg.carId, 32) || 'jp-016';
        const players = [...room.players].map((c) => ({ id: c.id, name: c.name, carId: c.carId }));
        room.players.add(client);
        send(ws, { t: 'welcome', id: client.id, room: room.code, players, ts: now });
        broadcast(room, { t: 'join', id: client.id, name: client.name, carId: client.carId }, client);
        break;
      }
      case 'state': {
        if (!client.room) return;
        const out = { t: 'state', id: client.id };
        for (const key of Object.keys(msg)) {
          if (!STATE_FIELDS.has(key)) continue;
          const v = msg[key];
          if (typeof v === 'number' && Number.isFinite(v)) out[key] = Math.round(v * 1000) / 1000;
          else if (typeof v === 'boolean') out[key] = v;
          else if (typeof v === 'string') out[key] = v.slice(0, 24);
        }
        if (JSON.stringify(out).length > MAX_PAYLOAD_CHARS) return;
        broadcast(client.room, out, client);
        break;
      }
      case 'chat': {
        if (!client.room) return;
        const text = cleanText(msg.text, 200);
        if (!text) return;
        broadcast(client.room, { t: 'chat', id: client.id, name: client.name, text, ts: now });
        break;
      }
      case 'event': {
        if (!client.room) return;
        const kind = cleanText(msg.kind, 24);
        if (!kind) return;
        let data = msg.data;
        if (data !== undefined && data !== null && (typeof data !== 'object' || Array.isArray(data))) data = { value: data };
        const out = { t: 'event', id: client.id, name: client.name, kind, data: data ?? {}, ts: now };
        if (JSON.stringify(out).length > MAX_FRAME_BYTES - 64) return;
        broadcast(client.room, out, client);
        break;
      }
      case 'ping': {
        send(ws, { t: 'pong', t0: typeof msg.t0 === 'number' ? msg.t0 : null, ts: now });
        break;
      }
      case 'pong':
        break;
      default:
        break;
    }
  });

  ws.on('close', () => leaveRoom(client));
});

// Heartbeat: if a client sent nothing since the previous ping, terminate it.
const heartbeat = setInterval(() => {
  for (const room of rooms.values()) {
    for (const c of room.players) {
      if (!c.alive) { c.ws.terminate(); continue; }
      c.alive = false;
      send(c.ws, { t: 'ping', t0: Date.now() });
    }
  }
}, HEARTBEAT_MS);
heartbeat.unref?.();

http.listen(PORT, HOST, () => {
  const addr = http.address();
  console.log(`Forza Japan relay listening on ${HOST}:${typeof addr === 'object' && addr ? addr.port : PORT}`);
});

function shutdown() {
  clearInterval(heartbeat);
  for (const room of rooms.values()) for (const c of room.players) { try { c.ws.terminate(); } catch { /* ignore */ } }
  wss.close();
  http.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
