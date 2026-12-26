// Family tracker relay — PLAN A (no history) + STATELESS TOKENS.
// Parent/child identities are HMAC-signed with SECRET, so the relay verifies them
// WITHOUT storing sessions. It survives restarts / free-tier spin-down with NO
// re-pairing and NO database. Only each child's LATEST position lives in memory.
// Parent location is never sent to children.
import http from 'node:http';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.PORT || 8099);
const PAIR_TTL = 10 * 60 * 1000;   // a QR pairing token is valid 10 minutes
const CHILD_LIMIT = 25;            // max connected children per group
const STALE_AFTER = 45 * 1000;

// SECRET must stay the SAME across restarts, or all pairings break. Set it in the host's
// env. If missing we generate a random one (fine for local dev; tokens reset each restart).
const SECRET = process.env.SECRET || randomBytes(32).toString('hex');
if (!process.env.SECRET)
  console.warn('WARNING: SECRET not set — using a random one. Set SECRET in production so pairings survive restarts.');

const sign = (data) => createHmac('sha256', SECRET).update(data).digest('base64url');
const safe = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};
const parentToken = (gid) => sign('parent|' + gid);
const childToken = (gid, cid) => sign('child|' + gid + '|' + cid);

// Pairing token = base64url(payload).signature — self-contained, time-boxed.
function makePairing(gid) {
  const payload = Buffer.from(JSON.stringify({
    g: gid, exp: Date.now() + PAIR_TTL, jti: randomBytes(6).toString('base64url')
  })).toString('base64url');
  return payload + '.' + sign('pair|' + payload);
}
function readPairing(tok) {
  const [payload, mac] = String(tok).split('.');
  if (!payload || !mac || !safe(mac, sign('pair|' + payload))) return null;
  let o; try { o = JSON.parse(Buffer.from(payload, 'base64url').toString()); } catch { return null; }
  if (!o || typeof o.g !== 'string' || Date.now() > o.exp) return null;
  return o;
}
// Best-effort one-time pairing (within process life); bounded by TTL.
const usedJti = new Map();
setInterval(() => { const now = Date.now(); for (const [j, exp] of usedJti) if (exp < now) usedJti.delete(j); }, 60000).unref();

// Ephemeral routing only — rebuilt as clients reconnect; never the source of truth.
/** groups: gid -> { parents:Set<ws>, children:Map<cid,{ws,name,last,seen}> } */
const groups = new Map();
const group = (gid) => { let g = groups.get(gid); if (!g) { g = { parents: new Set(), children: new Map() }; groups.set(gid, g); } return g; };
const publicChild = (cid, c) => ({ id: cid, name: c.name, online: !!c.ws, last: c.last, seen: c.seen });
function toParents(g, type, data) {
  const msg = JSON.stringify({ type, ...data });
  for (const ws of g.parents) if (ws.readyState === 1) ws.send(msg);
}

// ---------- tiny JSON HTTP layer ----------
const send = (res, codeN, body) => {
  res.writeHead(codeN, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'POST,GET,OPTIONS' });
  res.end(JSON.stringify(body));
};
async function body(req) {
  let n = 0; const parts = [];
  for await (const c of req) { n += c.length; if (n > 50_000) throw { code: 413, msg: 'Too large' }; parts.push(c); }
  try { const o = JSON.parse(Buffer.concat(parts).toString() || '{}'); if (o && typeof o === 'object') return o; } catch {}
  throw { code: 400, msg: 'Bad request' };
}
const str = (v, max) => typeof v === 'string' ? v.trim().slice(0, max) : '';

const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  try {
    if (req.method === 'OPTIONS') return send(res, 204, {});
    if (req.method === 'GET' && url === '/health') return send(res, 200, { ok: true, groups: groups.size });

    // Parent creates a group: identity is derived, nothing stored.
    if (req.method === 'POST' && url === '/api/session') {
      const gid = randomUUID();
      return send(res, 200, { groupId: gid, parentToken: parentToken(gid) });
    }

    // Parent mints a pairing token for the QR (proves it is the parent of the group).
    if (req.method === 'POST' && url === '/api/pairing') {
      const b = await body(req);
      const gid = str(b.groupId, 64);
      if (!gid || !safe(b.parentToken ?? '', parentToken(gid))) throw { code: 401, msg: 'Not the parent' };
      return send(res, 200, { pairingToken: makePairing(gid), pairingExpires: Date.now() + PAIR_TTL });
    }

    // Child trades the pairing token for its own child token.
    if (req.method === 'POST' && url === '/api/pair') {
      const b = await body(req);
      const gid = str(b.groupId, 64);
      const p = readPairing(b.pairingToken);
      if (!p || p.g !== gid) throw { code: 403, msg: 'This pairing code is invalid or expired. Ask the parent for a new QR code.' };
      if (usedJti.has(p.jti)) throw { code: 403, msg: 'This QR code was already used. Ask the parent for a new one.' };
      const name = str(b.name, 40);
      if (!name) throw { code: 400, msg: 'A name is required.' };
      usedJti.set(p.jti, p.exp);
      const cid = randomUUID();
      return send(res, 200, { groupId: gid, childId: cid, childToken: childToken(gid, cid), name });
    }
    throw { code: 404, msg: 'Not found' };
  } catch (e) {
    if (!e || typeof e.code !== 'number') { console.error(e); e = { code: 500, msg: 'Server error' }; }
    send(res, e.code, { error: e.msg });
  }
});

// ---------- WebSocket: live link ----------
const wss = new WebSocketServer({ server, maxPayload: 50_000 });
wss.on('connection', (ws, req) => {
  const q = new URL(req.url, 'http://x').searchParams;
  const gid = q.get('group') || '';
  const role = q.get('role');
  if (!gid) return ws.close(4004, 'No group');

  if (role === 'parent') {
    if (!safe(q.get('token') || '', parentToken(gid))) return ws.close(4001, 'Bad token');
    const g = group(gid);
    ws.role = 'parent'; g.parents.add(ws);
    ws.send(JSON.stringify({ type: 'snapshot',
      children: [...g.children].map(([cid, c]) => publicChild(cid, c)) }));
    ws.on('message', raw => {
      let m; try { m = JSON.parse(raw); } catch { return; }
      if (m.type === 'drop') { const cid = str(m.childId, 64);
        const c = g.children.get(cid);
        if (c) { c.ws?.close(4006, 'Removed'); g.children.delete(cid); toParents(g, 'left', { childId: cid }); }
      }
    });
    ws.on('close', () => { g.parents.delete(ws); sweep(gid); });
    return;
  }

  if (role === 'child') {
    const cid = q.get('child') || '';
    if (!cid || !safe(q.get('token') || '', childToken(gid, cid))) return ws.close(4001, 'Bad token');
    const g = group(gid);
    const existing = g.children.get(cid);
    if (!existing && g.children.size >= CHILD_LIMIT) return ws.close(4005, 'Group full');
    const name = str(q.get('name'), 40) || existing?.name || 'Phone';
    const c = existing || { ws: null, name, last: null, seen: 0 };
    c.name = name; c.ws?.close(4000, 'Replaced'); c.ws = ws; g.children.set(cid, c);
    toParents(g, 'online', { childId: cid, online: true, name: c.name, last: c.last });
    ws.on('message', raw => {
      let m; try { m = JSON.parse(raw); } catch { return; }
      if (m.type !== 'loc') return;
      const p = m.point || {};
      if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng) || Math.abs(p.lat) > 90 || Math.abs(p.lng) > 180) return;
      c.last = { lat: p.lat, lng: p.lng,
        acc: Number.isFinite(p.acc) ? p.acc : null,
        speed: Number.isFinite(p.speed) ? p.speed : null,
        bearing: Number.isFinite(p.bearing) ? p.bearing : null, t: Date.now() };
      c.seen = Date.now();
      toParents(g, 'loc', { childId: cid, point: c.last });
    });
    ws.on('close', () => {
      if (c.ws === ws) { c.ws = null; toParents(g, 'online', { childId: cid, online: false }); sweep(gid); }
    });
    return;
  }
  ws.close(4003, 'Unknown role');
});

// Remove a group from memory once nobody is connected to it (routing only; no data lost).
function sweep(gid) {
  const g = groups.get(gid); if (!g) return;
  if (!g.parents.size && ![...g.children.values()].some(c => c.ws)) groups.delete(gid);
}

setInterval(() => {
  for (const g of groups.values()) {
    for (const [cid, c] of g.children)
      if (c.ws && Date.now() - c.seen > STALE_AFTER) toParents(g, 'stale', { childId: cid, seen: c.seen });
    for (const ws of [...g.parents, ...[...g.children.values()].map(c => c.ws).filter(Boolean)])
      if (ws.readyState === 1) ws.ping();
  }
}, 15000).unref();

if (process.env.NODE_ENV !== 'test')
  server.listen(PORT, () => console.log(`Relay on http://localhost:${PORT}  (Plan A, stateless tokens)`));

export { server, wss, parentToken, childToken, makePairing };
