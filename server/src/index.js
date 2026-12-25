/**
 * dum-rooms — real-time room server for DUM GAME.
 *
 * Cloudflare Worker + Durable Objects. One Durable Object per room holds the WebSocket
 * connections (hibernation API, so an idle room costs nothing), and a single Registry
 * Durable Object keeps the public list of open rooms.
 *
 * No client library: a plain browser `new WebSocket(url)` is enough.
 *
 * ---------------------------------------------------------------------------
 * HTTP
 *   GET  /api/health                 -> {ok:true, now, service:'dum-rooms'}
 *   GET  /api/rooms                  -> {ok:true, rooms:[{code,players,mode,started,created,age}]}
 *   GET  /api/newroom                -> {ok:true, code:'1234'}
 *   GET  /api/room?code=1234         -> {ok:true, room:{code,players,mode,started,created}} | 404
 *
 * WebSocket
 *   wss://<worker>/ws?room=1234&name=Ahmed&role=host|join
 *     role=host  creates the room if it does not exist
 *     role=join  fails with {"t":"error","code":"no_room"} when the code is unknown
 *
 * Client -> server
 *   {"t":"join","name":"Ahmed"}                 optional after the URL handshake; renames
 *   {"t":"pos","x":1.2,"y":0,"z":-3.4,"ry":1.57}   player transform, throttled by the client
 *   {"t":"mode","mode":"hide"}                  lobby mode, host only: 'lobby' | 'hide' | 'seek'
 *   {"t":"start"}                               host only: start the round
 *   {"t":"result","winner":"Ahmed","detail":"..."}   host only: round result
 *   {"t":"say","text":"..."}                    short chat / system text from a player
 *   {"t":"ping"}                                -> {"t":"pong","now":...}
 *
 * Server -> client
 *   {"t":"welcome","you":{id,name,host},"room":{code,mode,started},"players":[...],"now":...}
 *   {"t":"players","players":[{"id","name","host","x","y","z","ry"}]}   on join/leave/mode/rename
 *   {"t":"joined","player":{...}}               someone joined
 *   {"t":"left","id":"p3","name":"Ahmed"}       someone left
 *   {"t":"pos","id":"p3","x":..,"y":..,"z":..,"ry":..}   relayed movement
 *   {"t":"mode","mode":"seek"}                  mode changed
 *   {"t":"start","at":<ms>,"now":<ms>}          round started
 *   {"t":"system","text":"...","kind":"start|result|join|leave|info"}
 *   {"t":"result","winner":"...","detail":"..."}
 *   {"t":"pong","now":...}
 *   {"t":"error","code":"no_room|full|bad_request|not_host","message":"..."}
 *
 * Every frame is a JSON object with a "t" field. Unknown "t" values are ignored, so the
 * client and server can add message types independently.
 * ---------------------------------------------------------------------------
 */

const MAX_PLAYERS = 20;
const ROOM_TTL_MS = 6 * 60 * 60 * 1000; // an empty room is forgotten after 6h
const LIST_TTL_MS = 5 * 60 * 1000; // rooms idle this long drop off the public list

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,OPTIONS',
  'access-control-allow-headers': 'content-type',
  'access-control-max-age': '86400',
};

const CODE_RE = /^[0-9]{4,6}$/;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS },
  });
}

function cleanName(v, fallback = 'لاعب') {
  const s = String(v == null ? '' : v)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[<>]/g, '')
    .trim();
  return s.slice(0, 20) || fallback;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    if (url.pathname === '/api/health') {
      return json({ ok: true, now: Date.now(), service: 'dum-rooms', maxPlayers: MAX_PLAYERS });
    }

    const registry = () => env.REGISTRY.get(env.REGISTRY.idFromName('registry'));

    if (url.pathname === '/api/rooms' && request.method === 'GET') {
      return registry().fetch('https://registry/list');
    }

    if (url.pathname === '/api/newroom' && (request.method === 'GET' || request.method === 'POST')) {
      return registry().fetch('https://registry/new');
    }

    if (url.pathname === '/api/room' && request.method === 'GET') {
      const code = String(url.searchParams.get('code') || '').trim();
      if (!CODE_RE.test(code)) return json({ ok: false, error: 'bad code' }, 400);
      return registry().fetch('https://registry/room?code=' + code);
    }

    if (url.pathname === '/ws') {
      const code = String(url.searchParams.get('room') || '').trim();
      const role = url.searchParams.get('role') === 'host' ? 'host' : 'join';
      const name = cleanName(url.searchParams.get('name'));
      if (!CODE_RE.test(code)) return json({ ok: false, error: 'room must be 4-6 digits' }, 400);
      if (request.headers.get('upgrade') !== 'websocket') {
        return json({ ok: false, error: 'expected a websocket upgrade' }, 426);
      }
      if (role === 'join') {
        const info = await registry().fetch('https://registry/room?code=' + code);
        const body = await info.json();
        if (!body.ok) return json({ ok: false, error: 'no such room', code: 'no_room' }, 404);
      }
      const room = env.ROOMS.get(env.ROOMS.idFromName(code));
      const internal = new Request(
        'https://room/ws?code=' + code + '&name=' + encodeURIComponent(name),
        request
      );
      return room.fetch(internal);
    }

    return json(
      {
        ok: true,
        service: 'dum-rooms',
        endpoints: ['/api/health', '/api/rooms', '/api/newroom', '/api/room?code=', '/ws?room=&name=&role='],
      },
      200
    );
  },
};

/* ------------------------------------------------------------------ registry */

export class Registry {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS rooms (
      code       TEXT PRIMARY KEY,
      created    INTEGER NOT NULL,
      updated    INTEGER NOT NULL,
      players    INTEGER NOT NULL DEFAULT 0,
      mode       TEXT NOT NULL DEFAULT 'lobby',
      started    INTEGER NOT NULL DEFAULT 0
    )`);
  }

  async fetch(request) {
    const url = new URL(request.url);
    const now = Date.now();

    if (url.pathname === '/new') {
      this.sql.exec('DELETE FROM rooms WHERE updated < ?', now - ROOM_TTL_MS);
      for (let i = 0; i < 40; i++) {
        const code = String(Math.floor(1000 + Math.random() * 9000));
        const taken = [...this.sql.exec('SELECT code FROM rooms WHERE code = ?', code)][0];
        if (!taken) {
          this.sql.exec(
            'INSERT INTO rooms (code, created, updated, players, mode, started) VALUES (?, ?, ?, 0, ?, 0)',
            code, now, now, 'lobby'
          );
          return json({ ok: true, code });
        }
      }
      return json({ ok: false, error: 'could not allocate a room code' }, 503);
    }

    if (url.pathname === '/list') {
      const rows = [...this.sql.exec(
        `SELECT code, players, mode, started, created, updated FROM rooms
          WHERE updated > ? ORDER BY created DESC LIMIT 100`,
        now - LIST_TTL_MS
      )];
      return json({
        ok: true,
        now,
        rooms: rows.map((r) => ({
          code: r.code,
          players: r.players,
          mode: r.mode,
          started: !!r.started,
          created: r.created,
          age: now - r.updated,
        })),
      });
    }

    if (url.pathname === '/room') {
      const code = String(url.searchParams.get('code') || '');
      const r = [...this.sql.exec('SELECT code, players, mode, started, created FROM rooms WHERE code = ?', code)][0];
      if (!r) return json({ ok: false, error: 'not found' }, 404);
      return json({ ok: true, room: { code: r.code, players: r.players, mode: r.mode, started: !!r.started, created: r.created } });
    }

    // internal: a room reports its state
    if (url.pathname === '/touch') {
      const body = await request.json().catch(() => null);
      if (!body || !CODE_RE.test(String(body.code || ''))) return json({ ok: false }, 400);
      const code = String(body.code);
      const players = Math.max(0, Math.min(MAX_PLAYERS, Number(body.players) || 0));
      const mode = ['lobby', 'hide', 'seek', 'over'].includes(body.mode) ? body.mode : 'lobby';
      const started = body.started ? 1 : 0;
      const exists = [...this.sql.exec('SELECT code FROM rooms WHERE code = ?', code)][0];
      if (exists) {
        this.sql.exec('UPDATE rooms SET updated = ?, players = ?, mode = ?, started = ? WHERE code = ?', now, players, mode, started, code);
      } else {
        this.sql.exec(
          'INSERT INTO rooms (code, created, updated, players, mode, started) VALUES (?, ?, ?, ?, ?, ?)',
          code, now, now, players, mode, started
        );
      }
      if (players === 0) this.sql.exec('DELETE FROM rooms WHERE code = ? AND created < ?', code, now - 60 * 1000);
      return json({ ok: true });
    }

    return json({ ok: false, error: 'not found' }, 404);
  }
}

/* ---------------------------------------------------------------------- room */

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS players (
      id      TEXT PRIMARY KEY,
      name    TEXT NOT NULL,
      host    INTEGER NOT NULL DEFAULT 0,
      x REAL, y REAL, z REAL, ry REAL,
      seen    INTEGER NOT NULL
    )`);
    if (!this.meta('created')) this.setMeta('created', String(Date.now()));
  }

  meta(k) {
    const row = [...this.sql.exec('SELECT v FROM meta WHERE k = ?', k)][0];
    return row ? row.v : null;
  }

  setMeta(k, v) {
    this.sql.exec('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, v);
  }

  async fetch(request) {
    const url = new URL(request.url);

    // the DO is keyed by the room code; remember it so broadcasts and the registry can use it
    const qCode = String(url.searchParams.get('code') || '');
    if (CODE_RE.test(qCode) && this.meta('code') !== qCode) this.setMeta('code', qCode);

    if (url.pathname === '/info') {
      const players = this.playerList();
      return json({
        ok: true,
        room: {
          code: this.meta('code') || qCode,
          players: players.length,
          mode: this.meta('mode') || 'lobby',
          started: this.meta('started') === '1',
          created: Number(this.meta('created') || 0),
        },
      });
    }

    if (request.headers.get('upgrade') !== 'websocket') {
      return json({ ok: false, error: 'expected websocket' }, 426);
    }

    const name = cleanName(url.searchParams.get('name'));
    const sockets = this.ctx.getWebSockets();
    if (sockets.length >= MAX_PLAYERS) {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();
      server.send(JSON.stringify({ t: 'error', code: 'full', message: 'الغرفة مليانة' }));
      server.close(1013, 'room full');
      return new Response(null, { status: 101, webSocket: client });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);

    const id = 'p' + Math.random().toString(36).slice(2, 8);
    const isHost = this.playerList().length === 0;
    this.sql.exec(
      'INSERT INTO players (id, name, host, x, y, z, ry, seen) VALUES (?, ?, ?, 0, 0, 0, 0, ?)',
      id, name, isHost ? 1 : 0, Date.now()
    );
    server.serializeAttachment({ id, name });

    server.send(
      JSON.stringify({
        t: 'welcome',
        you: { id, name, host: isHost },
        room: { code: this.meta('code') || '', mode: this.meta('mode') || 'lobby', started: this.meta('started') === '1' },
        players: this.playerList(),
        now: Date.now(),
      })
    );
    this.broadcast({ t: 'joined', player: this.playerById(id) }, id);
    this.broadcast({ t: 'players', players: this.playerList() });
    this.broadcast({ t: 'system', text: name + ' دخل الغرفة', kind: 'join' });
    this.touch();

    return new Response(null, { status: 101, webSocket: client });
  }

  /* hibernation handlers */
  async webSocketMessage(ws, raw) {
    let msg;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw));
    } catch {
      return ws.send(JSON.stringify({ t: 'error', code: 'bad_request', message: 'bad json' }));
    }
    if (!msg || typeof msg !== 'object') return;
    const att = ws.deserializeAttachment() || {};
    const id = att.id;
    const me = id ? this.playerById(id) : null;
    if (!me) return;

    switch (msg.t) {
      case 'ping':
        return ws.send(JSON.stringify({ t: 'pong', now: Date.now() }));

      case 'join': {
        const name = cleanName(msg.name);
        this.sql.exec('UPDATE players SET name = ?, seen = ? WHERE id = ?', name, Date.now(), id);
        ws.serializeAttachment({ id, name });
        this.broadcast({ t: 'players', players: this.playerList() });
        return this.touch();
      }

      case 'pos': {
        const x = num(msg.x), y = num(msg.y), z = num(msg.z), ry = num(msg.ry);
        this.sql.exec('UPDATE players SET x = ?, y = ?, z = ?, ry = ?, seen = ? WHERE id = ?', x, y, z, ry, Date.now(), id);
        return this.broadcast({ t: 'pos', id, x, y, z, ry }, id);
      }

      case 'mode': {
        if (!me.host) return ws.send(JSON.stringify({ t: 'error', code: 'not_host', message: 'host only' }));
        const mode = ['lobby', 'hide', 'seek', 'over'].includes(msg.mode) ? msg.mode : 'lobby';
        this.setMeta('mode', mode);
        this.broadcast({ t: 'mode', mode });
        return this.touch();
      }

      case 'start': {
        if (!me.host) return ws.send(JSON.stringify({ t: 'error', code: 'not_host', message: 'host only' }));
        this.setMeta('started', '1');
        this.setMeta('mode', 'hide');
        const at = Date.now();
        this.broadcast({ t: 'start', at, now: at });
        this.broadcast({ t: 'system', text: 'الجولة بدأت', kind: 'start' });
        return this.touch();
      }

      case 'result': {
        if (!me.host) return ws.send(JSON.stringify({ t: 'error', code: 'not_host', message: 'host only' }));
        const winner = cleanName(msg.winner, '');
        const detail = String(msg.detail == null ? '' : msg.detail).replace(/[<>]/g, '').slice(0, 120);
        this.setMeta('started', '0');
        this.setMeta('mode', 'lobby');
        this.broadcast({ t: 'result', winner, detail });
        this.broadcast({ t: 'system', text: winner ? 'الفايز: ' + winner : 'خلصت الجولة', kind: 'result' });
        return this.touch();
      }

      case 'say': {
        const text = String(msg.text == null ? '' : msg.text).replace(/[<>]/g, '').slice(0, 120).trim();
        if (!text) return;
        return this.broadcast({ t: 'system', text: me.name + ': ' + text, kind: 'info' });
      }

      default:
        return; // unknown types are ignored on purpose
    }
  }

  async webSocketClose(ws) {
    const att = ws.deserializeAttachment() || {};
    if (att.id) {
      const me = this.playerById(att.id);
      this.sql.exec('DELETE FROM players WHERE id = ?', att.id);
      this.broadcast({ t: 'left', id: att.id, name: att.name || '' });
      this.broadcast({ t: 'players', players: this.playerList() });
      if (me) this.broadcast({ t: 'system', text: me.name + ' خرج', kind: 'leave' });
    }
    this.touch();
    try {
      ws.close();
    } catch {}
  }

  async webSocketError(ws) {
    return this.webSocketClose(ws);
  }

  playerList() {
    return [...this.sql.exec('SELECT id, name, host, x, y, z, ry FROM players ORDER BY seen')].map((p) => ({
      id: p.id,
      name: p.name,
      host: !!p.host,
      x: p.x || 0,
      y: p.y || 0,
      z: p.z || 0,
      ry: p.ry || 0,
    }));
  }

  playerById(id) {
    const p = [...this.sql.exec('SELECT id, name, host FROM players WHERE id = ?', id)][0];
    return p ? { id: p.id, name: p.name, host: !!p.host } : null;
  }

  broadcast(obj, exceptId) {
    const data = JSON.stringify(obj);
    for (const ws of this.ctx.getWebSockets()) {
      if (exceptId) {
        const att = ws.deserializeAttachment() || {};
        if (att.id === exceptId) continue;
      }
      try {
        ws.send(data);
      } catch {}
    }
  }

  async touch() {
    const players = this.playerList().length;
    const registry = this.env.REGISTRY.get(this.env.REGISTRY.idFromName('registry'));
    const code = this.meta('code');
    if (!code) return;
    try {
      await registry.fetch('https://registry/touch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          code,
          players,
          mode: this.meta('mode') || 'lobby',
          started: this.meta('started') === '1',
        }),
      });
    } catch {}
  }
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}
