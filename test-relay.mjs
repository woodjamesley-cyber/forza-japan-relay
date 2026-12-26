// Self-test for the relay server: starts server.js on a free port, then drives
// several WebSocket clients through the whole protocol.
// Run: node test-relay.mjs   (exit code 0 = all checks passed)
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';
import WebSocket from 'ws';

const HERE = dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let checks = 0;
function ok(cond, label) { assert.ok(cond, label); checks++; console.log('PASS', label); }
function eq(a, b, label) { assert.deepEqual(a, b, label); checks++; console.log('PASS', label); }

class Client {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.msgs = [];
    this.waiters = [];
    this.closeInfo = null;
    this.ws.on('message', (d) => { this.msgs.push(JSON.parse(d.toString())); this._flush(); });
    this.ws.on('close', (code) => { this.closeInfo = { code }; });
    this.ws.on('error', () => {});
  }
  _flush() {
    for (const w of [...this.waiters]) {
      const i = this.msgs.findIndex(w.pred);
      if (i >= 0) {
        const [m] = this.msgs.splice(i, 1);
        this.waiters.splice(this.waiters.indexOf(w), 1);
        clearTimeout(w.timer);
        w.resolve(m);
      }
    }
  }
  next(pred, label, ms = 3000) {
    const i = this.msgs.findIndex(pred);
    if (i >= 0) return Promise.resolve(this.msgs.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const w = { pred, resolve };
      w.timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        reject(new Error('timeout waiting for ' + label + '; got ' + JSON.stringify(this.msgs.slice(0, 4))));
      }, ms);
      this.waiters.push(w);
      this._flush();
    });
  }
  open() { return new Promise((res, rej) => { if (this.ws.readyState === 1) return res(); this.ws.once('open', res); this.ws.once('error', rej); }); }
  send(o) { this.ws.send(typeof o === 'string' ? o : JSON.stringify(o)); }
  close() { this.ws.close(); }
  get open_() { return this.ws.readyState === 1; }
}

const child = spawn(process.execPath, ['server.js'], {
  cwd: HERE,
  env: { ...process.env, PORT: '0', HOST: '127.0.0.1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverOut = '';
child.stdout.on('data', (d) => { serverOut += d.toString(); });
child.stderr.on('data', (d) => { serverOut += d.toString(); });

const port = await new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('server did not start: ' + serverOut)), 8000);
  const check = () => {
    const m = serverOut.match(/listening on [^:]+:(\d+)/);
    if (m) { clearTimeout(t); resolve(Number(m[1])); }
  };
  child.stdout.on('data', check);
  child.on('exit', (code) => { clearTimeout(t); reject(new Error('server exited early: ' + code + ' ' + serverOut)); });
});
const base = `http://127.0.0.1:${port}`;
const wsUrl = `ws://127.0.0.1:${port}/ws`;
const clients = [];
const mk = async () => { const c = new Client(wsUrl); clients.push(c); await c.open(); return c; };
const health = async () => (await fetch(base + '/health')).json();

try {
  // --- HTTP endpoints
  const h0 = await health();
  ok(h0.ok === true && Array.isArray(h0.rooms) && h0.rooms.length === 0, 'GET /health -> ok, no rooms');
  ok(typeof h0.uptimeSec === 'number', 'health has uptimeSec');
  const rootRes = await fetch(base + '/');
  eq(await rootRes.text(), 'Forza Japan relay', 'GET / -> relay text');
  const notFound = await fetch(base + '/nope');
  eq(notFound.status, 404, 'unknown path -> 404');

  // --- join + welcome + join broadcast (room code normalised to upper case)
  const a = await mk();
  a.send({ t: 'hello', room: 'room1', name: 'Aiko', carId: 'jp-016' });
  const wa = await a.next((m) => m.t === 'welcome', 'welcome A');
  eq(wa.room, 'ROOM1', 'room code upper-cased');
  ok(typeof wa.id === 'string' && wa.id.length >= 4, 'welcome has an id');
  eq(wa.players, [], 'first player sees empty player list');
  ok(typeof wa.ts === 'number', 'welcome has ts');

  const b = await mk();
  b.send({ t: 'hello', room: 'ROOM1', name: 'Ren', carId: 'jp-025' });
  const wb = await b.next((m) => m.t === 'welcome', 'welcome B');
  eq(wb.players.length, 1, 'second player sees first player');
  eq(wb.players[0], { id: wa.id, name: 'Aiko', carId: 'jp-016' }, 'player list entry shape');
  const joinA = await a.next((m) => m.t === 'join', 'join at A');
  eq({ id: joinA.id, name: joinA.name, carId: joinA.carId }, { id: wb.id, name: 'Ren', carId: 'jp-025' }, 'join broadcast to other player');

  // --- state relay (to others only, numeric fields rounded, unknown fields dropped)
  a.send({ t: 'state', x: 1.23456, y: 2, z: -3, yaw: 0.5, speed: 42.5, steer: -0.2, gear: 3, secret: 'x', flags: 'nitro' });
  const stB = await b.next((m) => m.t === 'state', 'state at B');
  eq(stB.id, wa.id, 'state carries sender id');
  eq(stB.x, 1.235, 'state numbers rounded to 3 decimals');
  eq(stB.secret, undefined, 'unknown state fields dropped');
  eq(stB.flags, 'nitro', 'state string field relayed');
  await sleep(60);
  ok(!a.msgs.some((m) => m.t === 'state'), 'state is not echoed to its sender');

  // --- chat reaches everyone including the sender
  a.send({ t: 'chat', text: '  Hello   Neo Harbor!  ' });
  const chatA = await a.next((m) => m.t === 'chat', 'chat at A');
  const chatB = await b.next((m) => m.t === 'chat', 'chat at B');
  eq(chatA.text, 'Hello Neo Harbor!', 'chat text trimmed/collapsed');
  eq(chatA.name, 'Aiko', 'chat carries name');
  ok(typeof chatA.ts === 'number', 'chat has ts');
  eq(chatB.id, wa.id, 'chat at B has sender id');

  // --- event
  a.send({ t: 'event', kind: 'race', data: { action: 'start', route: 'neon' } });
  const evB = await b.next((m) => m.t === 'event', 'event at B');
  eq(evB.id, wa.id, 'event sender id');
  eq(evB.name, 'Aiko', 'event carries name');
  eq(evB.kind, 'race', 'event kind');
  eq(evB.data, { action: 'start', route: 'neon' }, 'event data relayed');
  await sleep(40);
  ok(!a.msgs.some((m) => m.t === 'event'), 'event is not echoed to its sender');

  // --- ping / pong
  a.send({ t: 'ping', t0: 123456 });
  const pong = await a.next((m) => m.t === 'pong', 'pong');
  eq(pong.t0, 123456, 'pong echoes t0');

  // --- invalid JSON drops the client
  const c = await mk();
  c.send('{not json');
  await sleep(150);
  ok(c.closeInfo !== null, 'invalid JSON -> client disconnected');
  ok(!(await health()).rooms.some((r) => r.code === 'C'), 'invalid JSON client never joined');

  // --- bad room code -> error + close
  const bad = await mk();
  bad.send({ t: 'hello', room: 'ab', name: 'X' });
  const errBad = await bad.next((m) => m.t === 'error', 'bad room error');
  eq(errBad.code, 'bad_room', 'bad room code -> error bad_room');
  await sleep(120);
  ok(bad.closeInfo !== null, 'bad room code -> closed');

  // --- leave broadcast on close
  const c2 = await mk();
  c2.send({ t: 'hello', room: 'room1', name: 'Hana', carId: 'jp-015' });
  const wc2 = await c2.next((m) => m.t === 'welcome', 'welcome C2');
  await a.next((m) => m.t === 'join' && m.id === wc2.id, 'join C2 at A');
  c2.close();
  const leaveA = await a.next((m) => m.t === 'leave', 'leave at A');
  eq(leaveA.id, wc2.id, 'leave broadcast has id');

  // --- room capacity: 10 players ok, 11th rejected
  const full = [];
  for (let i = 0; i < 10; i++) {
    const p = await mk();
    p.send({ t: 'hello', room: 'FULL1', name: 'P' + i, carId: 'jp-016' });
    const w = await p.next((m) => m.t === 'welcome', 'welcome P' + i);
    full.push({ p, w });
  }
  eq((await health()).rooms.find((r) => r.code === 'FULL1')?.players, 10, 'room holds 10 players');
  const extra = await mk();
  extra.send({ t: 'hello', room: 'FULL1', name: 'P10', carId: 'jp-016' });
  const errFull = await extra.next((m) => m.t === 'error', 'room full error');
  eq(errFull.code, 'room_full', '11th player gets room_full');
  await sleep(120);
  ok(extra.closeInfo !== null, '11th player is closed');
  for (const { p } of full) p.close();

  // --- rate limit: burst of 400 states -> excess is dropped, client stays on
  const rx = await mk();
  const ry = await mk();
  rx.send({ t: 'hello', room: 'RATE1', name: 'X', carId: 'jp-016' });
  await rx.next((m) => m.t === 'welcome', 'welcome X');
  ry.send({ t: 'hello', room: 'RATE1', name: 'Y', carId: 'jp-016' });
  await ry.next((m) => m.t === 'welcome', 'welcome Y');
  await rx.next((m) => m.t === 'join', 'join Y');
  await sleep(200); // let the bucket refill fully
  ry.msgs.length = 0;
  for (let i = 0; i < 400; i++) rx.send({ t: 'state', x: i, z: -i, speed: 10 });
  await sleep(500);
  const got = ry.msgs.filter((m) => m.t === 'state').length;
  ok(got >= 60 && got <= 150, `rate limit drops excess (Y received ${got} of 400)`);
  rx.send({ t: 'ping', t0: 7 });
  const pongX = await rx.next((m) => m.t === 'pong', 'pong after burst');
  eq(pongX.t0, 7, 'rate-limited client stays connected');

  // --- health reflects rooms
  const h1 = await health();
  ok(h1.ok && h1.rooms.some((r) => r.code === 'ROOM1' && r.players === 2), 'health lists ROOM1 with 2 players');
  eq(h1.rooms.find((r) => r.code === 'RATE1')?.players, 2, 'health lists RATE1 with 2 players');

  // --- everyone leaves -> rooms disappear
  a.close(); b.close(); rx.close(); ry.close();
  await sleep(250);
  const h2 = await health();
  eq(h2.rooms.length, 0, 'empty rooms are removed');

  console.log(`\nALL RELAY TESTS PASSED (${checks} checks)`);
  child.kill('SIGTERM');
  for (const cl of clients) { try { cl.ws.terminate(); } catch { /* ignore */ } }
  await sleep(150);
  process.exit(0);
} catch (err) {
  console.error('RELAY TEST FAILED:', err && err.stack ? err.stack : err);
  child.kill('SIGTERM');
  for (const cl of clients) { try { cl.ws.terminate(); } catch { /* ignore */ } }
  process.exit(1);
}
