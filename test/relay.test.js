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

function listen(w) {
  w._q = []; w._waiters = [];
  w.on('message', raw => { const m = JSON.parse(raw);
    const i = w._waiters.findIndex(x => !x.type || x.type === m.type);
    if (i >= 0) w._waiters.splice(i, 1)[0].ok(m); else w._q.push(m); });
  return w;
}
const open = url => new Promise((ok, no) => { const w = new WebSocket(url);
  w.once('open', () => ok(listen(w))); w.once('error', no); w.once('close', c => no(new Error('closed ' + c))); });
const next = (w, type) => new Promise(ok => { const i = w._q.findIndex(m => !type || m.type === type);
  if (i >= 0) ok(w._q.splice(i, 1)[0]); else w._waiters.push({ type, ok }); });
const closeCode = url => new Promise(ok => { const w = new WebSocket(url); w.once('close', c => ok(c)); w.once('error', () => {}); });

async function newGroup() {
  const { body: s } = await post('/api/session', {});
  const { body: pr } = await post('/api/pairing', { groupId: s.groupId, parentToken: s.parentToken });
  return { ...s, pairingToken: pr.pairingToken };
}

test('stateless pairing: valid once, bad/reused rejected', async () => {
  const g = await newGroup();
  assert.ok(g.groupId && g.parentToken && g.pairingToken);
  assert.equal((await post('/api/pair', { groupId: g.groupId, pairingToken: 'bad.sig', name: 'Kid' })).code, 403);
  const ok = await post('/api/pair', { groupId: g.groupId, pairingToken: g.pairingToken, name: 'Kid' });
  assert.equal(ok.code, 200);
  assert.ok(ok.body.childId && ok.body.childToken);
  // reuse of the same pairing token is refused
  assert.equal((await post('/api/pair', { groupId: g.groupId, pairingToken: g.pairingToken, name: 'Kid2' })).code, 403);
});

test('forged parent token cannot mint a pairing code', async () => {
  const { body: s } = await post('/api/session', {});
  assert.equal((await post('/api/pairing', { groupId: s.groupId, parentToken: 'forged' })).code, 401);
});

test('child location + name reach the parent; tokens enforced; order-independent', async () => {
  const g = await newGroup();
  const { body: c } = await post('/api/pair', { groupId: g.groupId, pairingToken: g.pairingToken, name: 'Asha' });

  assert.equal(await closeCode(`${wsBase}/?role=parent&group=${g.groupId}&token=wrong`), 4001);
  assert.equal(await closeCode(`${wsBase}/?role=child&group=${g.groupId}&child=${c.childId}&token=bad`), 4001);

  // child connects FIRST (parent not yet connected) — stateless, no stored session needed
  const child = await open(`${wsBase}/?role=child&group=${g.groupId}&child=${c.childId}&token=${c.childToken}&name=${encodeURIComponent('Asha')}`);
  const parent = await open(`${wsBase}/?role=parent&group=${g.groupId}&token=${g.parentToken}`);
  const snap = await next(parent, 'snapshot');
  assert.equal(snap.children.length, 1);
  assert.equal(snap.children[0].name, 'Asha');

  child.send(JSON.stringify({ type: 'loc', point: { lat: 12.97, lng: 77.59, acc: 8, speed: 2 } }));
  const loc = await next(parent, 'loc');
  assert.ok(Math.abs(loc.point.lat - 12.97) < 1e-9 && loc.point.acc === 8);
  child.send(JSON.stringify({ type: 'loc', point: { lat: 999, lng: 0 } })); // invalid ignored
  child.close(); parent.close();
});

test('tokens remain valid after relay memory is wiped (restart survivability)', async () => {
  const g = await newGroup();
  const { body: c } = await post('/api/pair', { groupId: g.groupId, pairingToken: g.pairingToken, name: 'Rex' });
  // First connection then full disconnect empties in-memory routing (simulates a restart's empty state)
  const child1 = await open(`${wsBase}/?role=child&group=${g.groupId}&child=${c.childId}&token=${c.childToken}&name=Rex`);
  child1.close();
  await new Promise(r => setTimeout(r, 50));
  // Reconnect with the SAME token — still accepted, no re-pairing
  const parent = await open(`${wsBase}/?role=parent&group=${g.groupId}&token=${g.parentToken}`);
  const child2 = await open(`${wsBase}/?role=child&group=${g.groupId}&child=${c.childId}&token=${c.childToken}&name=Rex`);
  const on = await next(parent, 'online');
  assert.equal(on.childId, c.childId);
  assert.equal(on.online, true);
  child2.close(); parent.close();
});
