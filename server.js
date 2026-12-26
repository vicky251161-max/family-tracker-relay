// Family tracker relay — PLAN A: nothing is stored on disk, no location history.
// Holds only each child's latest position in memory and forwards it to the parent.
// Parent location is never sent to children.
import http from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.PORT || 8099);
const PAIR_TTL = 10 * 60 * 1000;      // a QR pairing code is valid 10 minutes
const CHILD_LIMIT = 25;               // children per session
const STALE_AFTER = 45 * 1000;        // mark a child "lost" after this silence
const MAX_SESSIONS = 500;             // bound memory against session-spam

const token = () => randomBytes(24).toString('base64url');
const code = () => randomBytes(5).toString('hex').toUpperCase(); // 10-char one-time code
const safe = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

/** sessions: id -> { parentToken, pairing:{code,expires,used}, children:Map, parents:Set<ws> } */
const sessions = new Map();

function publicChild(c) {
  return { id: c.id, name: c.name, online: c.online, last: c.last, seen: c.seen };
}
function toParents(session, type, data) {
  const msg = JSON.stringify({ type, ...data });
  for (const ws of session.parents) if (ws.readyState === 1) ws.send(msg);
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
    if (req.method === 'GET' && url === '/health') return send(res, 200, { ok: true, sessions: sessions.size });

    if (req.method === 'POST' && url === '/api/session') {
      if (sessions.size >= MAX_SESSIONS) throw { code: 503, msg: 'Server busy, try again shortly.' };
      const id = randomUUID();
      const session = { parentToken: token(), pairing: { code: code(), expires: Date.now() + PAIR_TTL, used: false },
        children: new Map(), parents: new Set() };
      sessions.set(id, session);
      return send(res, 200, { sessionId: id, parentToken: session.parentToken,
        pairingCode: session.pairing.code, pairingExpires: session.pairing.expires });
    }

    // Parent asks for a fresh pairing code (old one expired or used).
    if (req.method === 'POST' && url === '/api/pairing') {
      const b = await body(req);
      const s = sessions.get(str(b.sessionId, 64));
      if (!s || !safe(b.parentToken ?? '', s.parentToken)) throw { code: 401, msg: 'Not the parent' };
      s.pairing = { code: code(), expires: Date.now() + PAIR_TTL, used: false };
      return send(res, 200, { pairingCode: s.pairing.code, pairingExpires: s.pairing.expires });
    }

    // Child trades the one-time code for its own token.
    if (req.method === 'POST' && url === '/api/pair') {
      const b = await body(req);
      const s = sessions.get(str(b.sessionId, 64));
      const p = s?.pairing;
      if (!s || !p || p.used || Date.now() > p.expires || !safe(b.pairingCode ?? '', p.code))
        throw { code: 403, msg: 'This pairing code is invalid or expired. Ask the parent for a new QR code.' };
      const name = str(b.name, 40);
      if (!name) throw { code: 400, msg: 'A name is required.' };
      if (s.children.size >= CHILD_LIMIT) throw { code: 429, msg: 'This family group is full.' };
      p.used = true; // one-time
      const child = { id: randomUUID(), token: token(), name, online: false, last: null, seen: 0 };
      s.children.set(child.id, child);
      toParents(s, 'joined', { child: publicChild(child) });
      return send(res, 200, { sessionId: str(b.sessionId, 64), childId: child.id, childToken: child.token, name });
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
  const s = sessions.get(q.get('session') || '');
  const role = q.get('role');
  if (!s) return ws.close(4004, 'No such session');

  if (role === 'parent') {
    if (!safe(q.get('token') || '', s.parentToken)) return ws.close(4001, 'Bad token');
    ws.role = 'parent'; s.parents.add(ws);
    ws.send(JSON.stringify({ type: 'snapshot', children: [...s.children.values()].map(publicChild) }));
    ws.on('message', raw => {              // parent may push its own location (kept only to echo back to itself)
      let m; try { m = JSON.parse(raw); } catch { return; }
      if (m.type === 'drop' && s.children.delete(str(m.childId, 64))) toParents(s, 'left', { childId: m.childId });
    });
    ws.on('close', () => s.parents.delete(ws));
    return;
  }

  if (role === 'child') {
    const child = s.children.get(q.get('child') || '');
    if (!child || !safe(q.get('token') || '', child.token)) return ws.close(4001, 'Bad token');
    ws.role = 'child'; child.online = true; child.ws?.close(4000, 'Replaced'); child.ws = ws;
    toParents(s, 'online', { childId: child.id, online: true });
    ws.on('message', raw => {
      let m; try { m = JSON.parse(raw); } catch { return; }
      if (m.type !== 'loc') return;
      const p = m.point || {};
      if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng) || Math.abs(p.lat) > 90 || Math.abs(p.lng) > 180) return;
      child.last = { lat: p.lat, lng: p.lng,
        acc: Number.isFinite(p.acc) ? p.acc : null,
        speed: Number.isFinite(p.speed) ? p.speed : null,
        bearing: Number.isFinite(p.bearing) ? p.bearing : null, t: Date.now() };
      child.seen = Date.now();
      toParents(s, 'loc', { childId: child.id, point: child.last });
    });
    ws.on('close', () => {
      if (child.ws === ws) { child.online = false; child.ws = null; toParents(s, 'online', { childId: child.id, online: false }); }
    });
    return;
  }
  ws.close(4003, 'Unknown role');
});

// Heartbeat + stale sweep.
setInterval(() => {
  for (const s of sessions.values()) {
    for (const c of s.children.values())
      if (c.online && Date.now() - c.seen > STALE_AFTER) toParents(s, 'stale', { childId: c.id, seen: c.seen });
    for (const ws of [...s.parents, ...[...s.children.values()].map(c => c.ws).filter(Boolean)])
      if (ws.readyState === 1) ws.ping();
  }
}, 15000).unref();

// Drop empty sessions after a while so memory stays bounded.
setInterval(() => {
  for (const [id, s] of sessions) {
    if (s.parents.size) continue;                     // a parent is watching: keep
    const expired = Date.now() > s.pairing.expires;
    if (s.children.size === 0 && expired) { sessions.delete(id); continue; }        // abandoned/spam
    const anyOnline = [...s.children.values()].some(c => c.online);
    if (!anyOnline && Date.now() > s.pairing.expires + 36e5) sessions.delete(id);   // grace for reconnect
  }
}, 60000).unref();

if (process.env.NODE_ENV !== 'test')
  server.listen(PORT, () => console.log(`Relay on http://localhost:${PORT}  (Plan A: no history stored)`));

export { server, sessions, wss };
