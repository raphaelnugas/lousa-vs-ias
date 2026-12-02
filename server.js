// Lousa vs IAs — servidor das salas (Node 18+, sem dependências)
//
//   node server.js                 -> http://localhost:5173
//   PORT=8080 node server.js       -> outra porta
//   PUBLIC_URL=https://jogo.exemplo.com node server.js  -> endereço usado nos links de convite
//
// O que ele faz:
// - Serve o jogo e mantém as salas em memória (tempo real por Server-Sent Events).
// - Guarda a palavra secreta e decide quem acertou: os convidados nunca recebem a palavra.
// - Repassa as chamadas às APIs de IA (proxy sem CORS), mas só para quem usa o jogo
//   neste mesmo computador. Para liberar a todos (cuidado): ALLOW_PROXY=all
// - Escuta em todas as interfaces (HOST=0.0.0.0) para quem está na sua rede entrar.
//   As portas extras do proxy (5174–5178) ficam só em 127.0.0.1.

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const roomAi = require('./room-ai');

const PORT = Number(process.env.PORT) || 5173;
const EXTRA = Number(process.env.EXTRA_PORTS ?? 5);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const PROXY_ALL = process.env.ALLOW_PROXY === 'all';
const INDEX = path.join(__dirname, 'index.html');
const MAX_PROXY_BODY = 25 * 1024 * 1024;
const MAX_ACT_BODY = 6 * 1024 * 1024;
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const proxyPorts = [];

/* ---------- utilidades ---------- */
function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}
const json = (res, status, obj) => send(res, status, JSON.stringify(obj));
const fail = (res, status, message) => json(res, status, { error: { message } });
const isLocalReq = req => {
  if (PROXY_ALL) return true;
  const a = req.socket.remoteAddress || '';
  return (a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1') && !req.headers['x-forwarded-for'];
};
async function readBody(req, limit) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > limit) throw Object.assign(new Error('Requisição grande demais'), { status: 413 }); chunks.push(c); }
  return Buffer.concat(chunks);
}
const lanAddresses = () => Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/* ---------- acerto (igual ao do jogo) ---------- */
const STOP = new Set(['o', 'a', 'os', 'as', 'um', 'uma', 'uns', 'umas', 'the', 'an', 'el', 'la', 'los', 'las']);
const norm = s => { const w = String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean); return (w.length > 1 ? w.filter(x => !STOP.has(x)) : w).join(' '); };
const stem = s => s.split(' ').map(w => w.length < 4 ? w : w.replace(/(oes|aes)$/, 'ao').replace(/ais$/, 'al').replace(/s$/, '').replace(/e$/, '')).join(' ');
const keyOf = s => stem(norm(s)).split(' ').filter(Boolean);
function isHit(g, secret) {
  const a = keyOf(g), b = keyOf(secret); if (!a.length || !b.length) return false;
  for (let i = 0; i + b.length <= a.length; i++) if (b.every((w, k) => a[i + k] === w)) return true;
  return false;
}

/* ---------- salas ---------- */
const rooms = new Map();
const ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => { let c; do { c = Array.from(crypto.randomBytes(6), b => ABC[b % ABC.length]).join(''); } while (rooms.has(c)); return c; };
const getRoom = code => rooms.get(String(code || '').toUpperCase());

const playerList = room => [...room.players.values()].map(p => ({ id: p.id, name: p.name, online: p.clients.size > 0, leader: room.leader === p.id }));
function pubRound(room, pid) {
  const r = room.round; if (!r) return null;
  return { id: r.id, drawer: r.drawer, drawerName: r.drawerName, startAt: r.startAt, dur: r.dur, active: r.active, nAis: r.nAis, word: pid === r.drawer ? r.word : null, hint: pid === room.leader ? norm(r.word).split(' ').map(w => w.length) : null };
}
function sendTo(p, obj) {
  const line = 'data: ' + JSON.stringify({ ...obj, now: Date.now() }) + '\n\n';
  for (const c of p.clients) c.write(line);
}
function broadcast(room, obj, exceptPid) { for (const p of room.players.values()) if (p.id !== exceptPid) sendTo(p, obj); }
const syncPlayers = room => broadcast(room, { type: 'players', players: playerList(room), leader: room.leader, nAis: room.nAis });
// ranking: 1 ponto para quem acerta primeiro, 1 para quem teve o desenho acertado
const scoreList = room => [...room.scores.values()].map(e => ({ key: e.key, name: e.name, ai: e.ai, pts: e.pts }));
const syncScores = room => broadcast(room, { type: 'scores', scores: scoreList(room) });
function scoreEntry(room, key, name, ai) {
  let e = room.scores.get(key);
  if (!e) { e = { key, name, ai, pts: 0 }; room.scores.set(key, e); } else e.name = name;
  return e;
}

function uniqueName(room, pid, name) {
  const taken = new Set([...room.players.values()].filter(p => p.id !== pid).map(p => p.name.toLowerCase()));
  if (!taken.has(name.toLowerCase())) return name;
  for (let i = 2; ; i++) if (!taken.has(`${name} (${i})`.toLowerCase())) return `${name} (${i})`;
}

function endRound(room, reason, winner) {
  const r = room.round; if (!r || !r.active) return;
  r.active = false; clearTimeout(r.timer); clearTimeout(r.leftTimer);
  r.ai?.stop();
  room.last = { reason, word: r.word, drawer: r.drawer, drawerName: r.drawerName, winner, startAt: r.startAt, endAt: Date.now(), dur: r.dur, log: r.log, aiStats: r.ai?.stats() || [] };
  room.round = null; // o desenho (key/ops) continua na tela até a próxima rodada
  if (reason === 'win' && winner) {
    scoreEntry(room, winner.ai ? 'ai:' + winner.name : 'p:' + winner.pid, winner.name, winner.ai).pts++;
    scoreEntry(room, 'p:' + r.drawer, r.drawerName, false).pts++;
  }
  broadcast(room, { type: 'end', result: room.last });
  syncScores(room);
}
function removePlayer(room, pid) {
  if (!room.players.has(pid)) return;
  const p = room.players.get(pid); for (const c of p.clients) c.end();
  room.players.delete(pid);
  if (room.leader === pid) { // passa a liderança para quem está há mais tempo na sala
    const next = [...room.players.values()].find(q => q.clients.size) || [...room.players.values()][0];
    room.leader = next ? next.id : null;
  }
  if (room.round && room.round.active && room.round.drawer === pid) endRound(room, 'drawer-left', null);
  syncPlayers(room);
}

const okColor = c => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c);
const okNum = v => typeof v === 'number' && isFinite(v) && v >= -50 && v <= 1100;
const okPt = p => Array.isArray(p) && p.length === 2 && okNum(p[0]) && okNum(p[1]);
const okImg = u => typeof u === 'string' && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(u) && u.length < 4e6;
function okOp(o) {
  if (!o || typeof o !== 'object') return false;
  const w = typeof o.w === 'number' && o.w > 0 && o.w <= 200;
  if (o.t === 's') return okPt(o.a) && okPt(o.b) && okColor(o.c) && w;
  if (o.t === 'd') return okPt(o.p) && okColor(o.c) && w;
  if (o.t === 'c') return true;
  if (o.t === 'i' || o.t === 'k') return okImg(o.u);
  if (o.t === 'a') return o.u === null || okImg(o.u);
  return false;
}

function beginRoomAi(room) {
  const r = room.round; if (!r || !r.active) return;
  r.ai?.stop();
  r.ai = roomAi.startEngine({
    ais: room.ais, rules: room.rules, hint: norm(r.word).split(' ').map(w => w.length),
    image: () => r.aiImage, history: () => r.log.filter(l => !l.hit),
    onGuess: (who, word) => {
      if (room.round !== r || !r.active) return;
      const t = Date.now() - r.startAt, hit = isHit(word, r.word);
      if (r.log.length < 8000) r.log.push({ t, who, ai: true, word, hit });
      if (!room.scores.has('ai:' + who)) { scoreEntry(room, 'ai:' + who, who, true); syncScores(room); }
      if (hit) endRound(room, 'win', { name: who, ai: true, pid: null, word, t });
      else broadcast(room, { type: 'guess', word });
    },
    onStatus: stats => { if (room.round === r && r.active) broadcast(room, { type: 'ai-status', stats }); },
  });
}
function handleAct(room, pid, b, session) {
  const p = room.players.get(pid);
  if (!p || p.session !== session) return [403, { error: { message: 'Você não está nesta sala. Recarregue a página.' } }];
  const r = room.round;
  switch (b.type) {
    case 'start': {
      if (r && r.active) return [409, { error: { message: `${r.drawerName} já está desenhando. Espere a rodada acabar.` } }];
      const word = clean(b.word, 40);
      if (!norm(word)) return [400, { error: { message: 'Escreva a palavra secreta.' } }];
      const dur = room.rules.duration * 1000;
      room.round = { id: ++room.seq, drawer: pid, drawerName: p.name, word, startAt: Date.now(), dur, active: true, nAis: room.nAis, log: [], said: new Map(), rate: new Map(), aiImage: null };
      room.round.timer = setTimeout(() => endRound(room, 'time', null), dur);
      room.key = null; room.ops = []; room.last = null;
      for (const q of room.players.values()) sendTo(q, { type: 'round', round: pubRound(room, q.id) });
      beginRoomAi(room);
      return [200, { ok: true }];
    }
    case 'draw': {
      if (!r || !r.active || r.drawer !== pid) return [200, { ok: false }];
      const ops = Array.isArray(b.ops) ? b.ops.slice(0, 2000).filter(okOp) : [];
      const out = [];
      for (const o of ops) {
        if (o.t === 'a') { r.aiImage = o.u; continue; }
        if (o.t === 'k') { room.key = o.u; room.ops = []; continue; }
        out.push(o);
        if (o.t === 'i') { room.key = o.u; room.ops = []; }
        else if (o.t === 'c') { room.key = null; room.ops = []; }
        else if (room.ops.length < 40000) room.ops.push(o);
      }
      if (out.length) broadcast(room, { type: 'draw', ops: out }, pid);
      return [200, { ok: true }];
    }
    case 'guess': {
      if (!r || !r.active) return [200, { ok: false }];
      const ai = typeof b.ai === 'string' && b.ai.trim();
      let who, word, short;
      if (ai) {
        return [403, { error: { message: 'Os palpites das IAs são enviados pelo servidor da sala.' } }];
      } else {
        if (r.drawer === pid) return [200, { ok: false }];
        const now = Date.now(), times = (r.rate.get(pid) || []).filter(t => now - t < 1000);
        if (times.length >= 4) return [429, { error: { message: 'Calma, muitos palpites seguidos.' } }];
        times.push(now); r.rate.set(pid, times);
        who = p.name; word = clean(b.word, 40); short = word;
        const n = norm(word), said = r.said.get(pid) || new Set();
        if (!n || said.has(n)) return [200, { ok: true }];
        said.add(n); r.said.set(pid, said);
      }
      if (!norm(word)) return [200, { ok: true }];
      const t = Date.now() - r.startAt, hit = isHit(word, r.word);
      if (r.log.length < 8000) r.log.push({ t, who, ai: !!ai, word, hit });
      if (ai && !room.scores.has('ai:' + who)) { scoreEntry(room, 'ai:' + who, who, true); syncScores(room); }
      if (hit) endRound(room, 'win', { name: who, ai: !!ai, pid: ai ? null : pid, word: short.split(' ').length > 4 ? r.word : short, t });
      else broadcast(room, { type: 'guess', word: short });
      return [200, { ok: true, hit }];
    }
    case 'ais':
      return [409, { error: { message: 'Atualize a página para usar as IAs da sala.' } }];
    case 'stop':
      if (r && r.active && r.drawer === pid) endRound(room, 'manual', null);
      return [200, { ok: true }];
    case 'leave':
      removePlayer(room, pid);
      return [200, { ok: true }];
  }
  return [400, { error: { message: 'Ação desconhecida' } }];
}

function openEvents(req, res, q) {
  const room = getRoom(q.get('room'));
  if (!room) return fail(res, 404, 'Sala não encontrada');
  const pid = String(q.get('pid') || '');
  if (!/^[a-z0-9]{6,24}$/i.test(pid)) return fail(res, 400, 'Identificador inválido');
  let p = room.players.get(pid);
  if (p && p.session !== req.session) return fail(res, 403, 'Esse jogador pertence a outra sessão. Abra uma nova aba.');
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 2000\n\n');
  if (!p) {
    if (room.players.size >= 40) { res.write('data: ' + JSON.stringify({ type: 'full' }) + '\n\n'); return res.end(); }
    p = { id: pid, session: req.session, name: uniqueName(room, pid, clean(q.get('name'), 24) || 'Convidado'), clients: new Set(), lastSeen: Date.now() };
    room.players.set(pid, p);
  }
  if ((!room.leader || !room.players.has(room.leader)) && (!room.creatorSession || room.creatorSession === req.session)) { room.leader = pid; room.creatorSession = null; }
  scoreEntry(room, 'p:' + pid, p.name, false);
  p.clients.add(res); room.emptySince = null;
  if (room.round && room.round.drawer === pid) clearTimeout(room.round.leftTimer);
  res.write('data: ' + JSON.stringify({ type: 'state', code: room.code, me: pid, name: p.name, players: playerList(room), leader: room.leader, nAis: room.nAis, rules: room.rules, aiStats: room.round?.ai?.stats() || [], scores: scoreList(room), round: pubRound(room, pid), key: room.key, ops: room.ops, last: room.last, now: Date.now() }) + '\n\n');
  syncPlayers(room); syncScores(room);
  req.on('close', () => {
    p.clients.delete(res); p.lastSeen = Date.now();
    if (p.clients.size || !room.players.has(pid)) return;
    syncPlayers(room);
    const r = room.round;
    if (r && r.active && r.drawer === pid) r.leftTimer = setTimeout(() => { if (!p.clients.size) endRound(room, 'drawer-left', null); }, 15000);
  });
}

// mantém as conexões vivas e limpa quem saiu
setInterval(() => { for (const room of rooms.values()) for (const p of room.players.values()) for (const c of p.clients) c.write(': ping\n\n'); }, 20000);
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    for (const p of [...room.players.values()]) if (!p.clients.size && now - p.lastSeen > 60000) removePlayer(room, p.id);
    if (!room.players.size) { room.emptySince = room.emptySince || now; if (now - room.emptySince > 10 * 60000) rooms.delete(code); }
  }
}, 10000);

/* ---------- proxy das IAs ---------- */
async function proxy(req, res) {
  let url;
  try { url = new URL(req.headers['x-target-url']); } catch { return fail(res, 400, 'X-Target-Url inválida'); }
  if (!/^https?:$/.test(url.protocol)) return fail(res, 400, 'Só http/https');
  let body;
  if (req.method === 'POST') { try { body = await readBody(req, MAX_PROXY_BODY); } catch (e) { return fail(res, e.status || 400, e.message); } }
  const ctrl = new AbortController();
  res.on('close', () => { if (!res.writableEnded) ctrl.abort(); });
  const headers = req.method === 'POST' ? { 'Content-Type': 'application/json' } : {};
  if (req.headers.authorization) headers.Authorization = req.headers.authorization;
  let up;
  try { up = await fetch(url, { method: req.method, headers, body, signal: ctrl.signal }); }
  catch (e) { if (!ctrl.signal.aborted) fail(res, 502, 'Proxy não alcançou ' + url.host + ': ' + (e.cause?.code || e.message)); return; }
  const out = { 'Content-Type': up.headers.get('content-type') || 'application/json', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' };
  const ra = up.headers.get('retry-after'); if (ra) out['Retry-After'] = ra;
  res.writeHead(up.status, out);
  try { if (up.body) for await (const chunk of up.body) res.write(chunk); res.end(); } catch { res.destroy(); }
}

/* ---------- rotas ---------- */
function handler(main) {
  return async (req, res) => {
    const u = new URL(req.url || '/', 'http://x'), p = u.pathname;
    const origin = req.headers.origin, okOrigin = origin && LOCAL_ORIGIN.test(origin);
    if (!main) { // portas extras: só o proxy, só para o jogo aberto em localhost
      if (okOrigin) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); }
      if (req.method === 'OPTIONS') {
        if (!okOrigin) return send(res, 403, '', 'text/plain');
        res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'content-type, authorization, x-target-url', 'Access-Control-Max-Age': '7200' });
        return res.end();
      }
      if (origin && !okOrigin) return send(res, 403, '', 'text/plain');
      if (p === '/__proxy' && (req.method === 'POST' || req.method === 'GET')) return proxy(req, res).catch(() => res.destroy());
      return send(res, 404, 'Não encontrado', 'text/plain');
    }
    try {
      const cookie = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith('lousa_session='))?.slice(14);
      req.session = /^[a-f0-9]{64}$/.test(cookie || '') ? cookie : crypto.randomBytes(32).toString('hex');
      if (req.session !== cookie) res.setHeader('Set-Cookie', 'lousa_session=' + req.session + '; HttpOnly; SameSite=Strict; Path=/' + (PUBLIC_URL.startsWith('https:') ? '; Secure' : ''));
      if (p === '/__proxy/ping') {
        const local = isLocalReq(req);
        return json(res, 200, { ok: true, proxy: local, ports: local ? proxyPorts : [], lan: lanAddresses(), port: PORT, publicUrl: PUBLIC_URL });
      }
      if (p === '/__proxy' && (req.method === 'POST' || req.method === 'GET')) {
        if (!isLocalReq(req)) return fail(res, 403, 'O proxy só atende quem joga no computador que roda o server.js.');
        return proxy(req, res).catch(() => res.destroy());
      }
      if (p === '/api/room' && req.method === 'POST') {
        if (rooms.size >= 1000) return fail(res, 503, 'Muitas salas abertas agora.');
        const code = newCode();
        rooms.set(code, { code, creatorSession: req.session, players: new Map(), scores: new Map(), leader: null, nAis: 0, ais: [], rules: { ...roomAi.DEFAULT_RULES }, round: null, last: null, key: null, ops: [], seq: 0, emptySince: Date.now() });
        return json(res, 200, { code });
      }
      if (p === '/api/room' && req.method === 'GET') {
        const room = getRoom(u.searchParams.get('code'));
        return room ? json(res, 200, { ok: true, code: room.code, players: room.players.size }) : fail(res, 404, 'Sala não encontrada');
      }
      if (p === '/api/events' && req.method === 'GET') return openEvents(req, res, u.searchParams);
      if (p === '/api/ais' || p === '/api/ai-request') {
        const b = req.method === 'POST' ? JSON.parse((await readBody(req, 256 * 1024)).toString('utf8') || '{}') : Object.fromEntries(u.searchParams);
        const room = getRoom(b.room), player = room?.players.get(String(b.pid || ''));
        if (!player || player.session !== req.session || room.leader !== player.id) return fail(res, 403, 'Só o líder pode configurar as IAs da sala.');
        if (p === '/api/ais') {
          if (req.method === 'POST') {
            const ais = roomAi.normalizeAis(b.ais, room.ais), rules = roomAi.normalizeRules(b.rules);
            room.ais = ais; room.rules = rules; room.nAis = roomAi.activeAis(ais).length;
            if (room.round) { room.round.nAis = room.nAis; beginRoomAi(room); }
            broadcast(room, { type: 'room-ais', nAis: room.nAis, rules }); syncPlayers(room);
          } else if (req.method !== 'GET') return fail(res, 405, 'Método inválido.');
          return json(res, 200, { ais: roomAi.publicAis(room.ais), rules: room.rules });
        }
        if (req.method !== 'POST' || !['chat','models'].includes(b.operation)) return fail(res, 400, 'Operação inválida.');
        const ai = room.ais.find(a => a.id === b.aiId);
        if (!ai) return fail(res, 404, 'IA não cadastrada nesta sala.');
        const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), 45000);
        res.on('close', () => { if (!res.writableEnded) ctrl.abort(); });
        try {
          const upstream = await roomAi.requestAi(ai, b.operation, b.body, ctrl.signal);
          if (!upstream.ok) {
            const raw = await roomAi.textLimited(upstream);
            let message = 'HTTP ' + upstream.status;
            try { message += ': ' + String(JSON.parse(raw).error?.message || '').slice(0, 160); } catch {}
            return fail(res, upstream.status, message.split(ai.apiKey || '\0').join('[chave oculta]'));
          }
          res.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') || 'application/json', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
          if (upstream.body) for await (const chunk of upstream.body) { if (!res.write(chunk)) await new Promise(resolve => res.once('drain', resolve)); }
          res.end();
        } finally { clearTimeout(timer); }
        return;
      }
      if (p === '/api/act' && req.method === 'POST') {
        const b = JSON.parse((await readBody(req, MAX_ACT_BODY)).toString('utf8') || '{}');
        const room = getRoom(b.room);
        if (!room) return fail(res, 404, 'Sala não encontrada');
        const [status, out] = handleAct(room, String(b.pid || ''), b, req.session);
        return json(res, status, out);
      }
      if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
        return fs.readFile(INDEX, (err, data) => err ? send(res, 500, 'index.html não encontrado', 'text/plain') : send(res, 200, data, 'text/html; charset=utf-8'));
      }
      send(res, 404, 'Não encontrado', 'text/plain');
    } catch (e) {
      if (!res.headersSent) fail(res, e.status || 400, e.message || 'Erro');
      else res.destroy();
    }
  };
}

const mainSrv = http.createServer(handler(true));
mainSrv.on('error', e => { console.error(`Não consegui usar a porta ${PORT}: ${e.code}. Tente PORT=outra node server.js`); process.exit(1); });
mainSrv.listen(PORT, HOST, () => {
  proxyPorts.push(PORT);
  console.log(`Lousa vs IAs rodando em http://localhost:${PORT}  (Ctrl+C para parar)`);
  const lan = lanAddresses();
  if (HOST === '0.0.0.0' && lan.length) console.log('Na sua rede, os convidados entram por: ' + lan.map(a => `http://${a}:${PORT}`).join('  '));
  if (PUBLIC_URL) console.log('Links de convite usam: ' + PUBLIC_URL);
  for (let k = 1; k <= EXTRA; k++) {
    const s = http.createServer(handler(false));
    s.on('error', () => {});
    s.listen(PORT + k, '127.0.0.1', () => proxyPorts.push(PORT + k));
  }
});
