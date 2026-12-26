import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { server, wss } from '../server.js';

let base, wsBase;
test.before(() => new Promise(ok => server.listen(0, () => {
  const p = server.address().port; base = `http://127.0.0.1:${p}`; wsBase = `ws://127.0.0.1:${p}`; ok();
})));
test.after(() => { for (const c of wss.clients) c.terminate(); wss.close(); server.close(); });

const post = (path, b) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(b) }).then(async r => ({ code: r.status, body: await r.json() }));

// Buffer messages so none is missed between connect and the first read.
function listen(w) {
  w._q = []; w._waiters = [];
  w.on('message', raw => {
    const m = JSON.parse(raw);
    const i = w._waiters.findIndex(x => !x.type || x.type === m.type);
    if (i >= 0) w._waiters.splice(i, 1)[0].ok(m); else w._q.push(m);
  });
  return w;
}
const open = url => new Promise((ok, no) => {
  const w = new WebSocket(url);
  w.once('open', () => ok(listen(w)));
  w.once('error', no);
  w.once('close', c => no(new Error('closed ' + c)));
});
const next = (w, type) => new Promise(ok => {
  const i = w._q.findIndex(m => !type || m.type === type);
  if (i >= 0) ok(w._q.splice(i, 1)[0]); else w._waiters.push({ type, ok });
});
const closeCode = url => new Promise(ok => {
  const w = new WebSocket(url); w.once('close', c => ok(c)); w.once('error', () => {});
});

test('parent creates a session and pairs a child with a one-time code', async () => {
  const { body: s } = await post('/api/session', {});
  assert.ok(s.sessionId && s.parentToken && s.pairingCode);
  assert.equal((await post('/api/pair', { sessionId: s.sessionId, pairingCode: 'WRONG', name: 'Kid' })).code, 403);
  assert.equal((await post('/api/pair', { sessionId: s.sessionId, pairingCode: s.pairingCode, name: 'Kid' })).code, 200);
  assert.equal((await post('/api/pair', { sessionId: s.sessionId, pairingCode: s.pairingCode, name: 'Kid2' })).code, 403);
});

test('child location reaches the parent; parent token is required', async () => {
  const { body: s } = await post('/api/session', {});
  const { body: c } = await post('/api/pair', { sessionId: s.sessionId, pairingCode: s.pairingCode, name: 'Asha' });
  assert.equal(await closeCode(`${wsBase}/?role=parent&session=${s.sessionId}&token=wrong`), 4001);

  const parent = await open(`${wsBase}/?role=parent&session=${s.sessionId}&token=${s.parentToken}`);
  assert.equal((await next(parent, 'snapshot')).children.length, 1);
  const child = await open(`${wsBase}/?role=child&session=${s.sessionId}&child=${c.childId}&token=${c.childToken}`);
  await next(parent, 'online');
  child.send(JSON.stringify({ type: 'loc', point: { lat: 12.97, lng: 77.59, acc: 8, speed: 2 } }));
  const loc = await next(parent, 'loc');
  assert.equal(loc.childId, c.childId);
  assert.ok(Math.abs(loc.point.lat - 12.97) < 1e-9 && loc.point.acc === 8);
  child.send(JSON.stringify({ type: 'loc', point: { lat: 999, lng: 0 } })); // invalid: ignored, no crash
  child.close(); parent.close();
});

test('a child cannot connect with a bad token', async () => {
  const { body: s } = await post('/api/session', {});
  const { body: c } = await post('/api/pair', { sessionId: s.sessionId, pairingCode: s.pairingCode, name: 'X' });
  assert.equal(await closeCode(`${wsBase}/?role=child&session=${s.sessionId}&child=${c.childId}&token=bad`), 4001);
});
