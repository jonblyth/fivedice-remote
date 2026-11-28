// Fivedice Remote: the shared-game service.
// Each game lives in its own Durable Object, named by a 6-letter code. The app owns the game rules;
// this service stores the latest state, checks each phone's seat token, pushes changes to the other
// phone over a WebSocket, and sends "It's Your Turn!" notifications to a phone that isn't looking.
import { DurableObject } from 'cloudflare:workers';
import { sendPush } from './push.js';

const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
const newCode = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), b => CODE_CHARS[b % CODE_CHARS.length]).join('');
const newToken = () => Array.from(crypto.getRandomValues(new Uint8Array(24)), b => b.toString(16).padStart(2, '0')).join('');
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const MAX_BODY = 64 * 1024;
const SEATS = 2;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const origin = req.headers.get('Origin') || '';
    const allowed = env.ALLOWED_ORIGINS.split(',');
    const cors = {
      'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0],
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    };
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    const withCors = res => {
      if (res.status === 101) return res; // WebSocket upgrade
      const r = new Response(res.body, res);
      for (const [k, v] of Object.entries(cors)) r.headers.set(k, v);
      return r;
    };

    if (url.pathname === '/api/games' && req.method === 'POST') {
      const body = await req.text();
      if (body.length > MAX_BODY) return withCors(json({ error: 'too big' }, 413));
      for (let i = 0; i < 6; i++) {
        const code = newCode();
        const stub = env.GAMES.get(env.GAMES.idFromName(code));
        const res = await stub.fetch(`https://game/${code}/create`, { method: 'POST', body });
        if (res.status !== 409) return withCors(res);
      }
      return withCors(json({ error: 'could not make a code' }, 500));
    }

    const m = url.pathname.match(/^\/api\/games\/([A-Z0-9]{6})(\/(?:join|update|subscribe|test|ws|react))?$/);
    if (!m) return withCors(json({ error: 'not found' }, 404));
    const stub = env.GAMES.get(env.GAMES.idFromName(m[1]));
    const inner = new Request(`https://game/${m[1]}${m[2] || ''}${url.search}`, req);
    return withCors(await stub.fetch(inner));
  },
};

export class Game extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async fetch(req) {
    const url = new URL(req.url);
    const [, code, action = ''] = url.pathname.split('/');
    const meta = await this.ctx.storage.get('meta');
    const game = await this.ctx.storage.get('game');

    if (action === 'create') {
      if (meta) return json({ error: 'taken' }, 409);
      const { state } = await req.json();
      const token = newToken();
      await this.ctx.storage.put('meta', { code, created: Date.now(), tokens: [token, null], subs: [null, null] });
      await this.ctx.storage.put('game', { v: 1, state });
      return json({ code, seat: 0, token, v: 1, state });
    }
    if (!meta) return json({ error: 'No game with that code' }, 404);

    if (action === 'ws') {
      if (req.headers.get('Upgrade') !== 'websocket') return json({ error: 'expected websocket' }, 426);
      const seat = meta.tokens.indexOf(url.searchParams.get('token'));
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1], seat >= 0 ? ['s' + seat] : []);
      pair[1].serializeAttachment({ seat, t: Date.now() });
      pair[1].send(JSON.stringify({ v: game.v, state: game.state, react: await this.ctx.storage.get('react') }));
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    if (req.method === 'GET' && !action) return json({ v: game.v, state: game.state, seats: meta.tokens.map(Boolean), react: await this.ctx.storage.get('react') });
    if (req.method !== 'POST') return json({ error: 'not found' }, 404);
    const text = await req.text();
    if (text.length > MAX_BODY) return json({ error: 'too big' }, 413);
    const body = JSON.parse(text || '{}');

    if (action === 'join') {
      const seat = meta.tokens.indexOf(null);
      if (seat < 0) return json({ error: 'This game already has two players' }, 409);
      if (body.v !== game.v) return json({ error: 'stale', v: game.v, state: game.state }, 409);
      meta.tokens[seat] = newToken();
      await this.ctx.storage.put('meta', meta);
      await this.save(body.state, game.v + 1);
      const n = body.notify;
      if (n && Number.isInteger(n.seat) && n.seat !== seat && !this.present(n.seat)) {
        this.ctx.waitUntil(this.notify(meta, n.seat, { title: String(n.title || '').slice(0, 80), body: String(n.body || '').slice(0, 200), tag: 'turn-' + code, url: this.env.APP_URL + '?g=' + code }));
      }
      return json({ code, seat, token: meta.tokens[seat], v: game.v + 1, state: body.state });
    }

    const seat = meta.tokens.indexOf(body.token);
    if (seat < 0) return json({ error: 'not your game' }, 403);

    if (action === 'update') {
      if (body.v !== game.v) return json({ error: 'stale', v: game.v, state: game.state }, 409);
      await this.save(body.state, game.v + 1);
      const n = body.notify;
      if (n && Number.isInteger(n.seat) && n.seat !== seat && !this.present(n.seat)) {
        this.ctx.waitUntil(this.notify(meta, n.seat, { title: String(n.title || '').slice(0, 80), body: String(n.body || '').slice(0, 200), tag: 'turn-' + code, url: this.env.APP_URL + '?g=' + code }));
      }
      return json({ v: game.v + 1 });
    }

    if (action === 'subscribe') {
      const s = body.sub;
      meta.subs[seat] = s && s.endpoint && s.keys ? { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } } : null;
      await this.ctx.storage.put('meta', meta);
      return json({ ok: true });
    }

    // A quick emoji message to the other player. It's kept (just the latest one) so a phone that wasn't open sees it later.
    if (action === 'react') {
      const r = body.r || {};
      const kind = String(r.kind || '').slice(0, 12), e = String(r.e || '').slice(0, 16), cap = String(r.cap || '').slice(0, 40);
      if (!kind || !e) return json({ error: 'nothing to send' }, 400);
      const react = { id: newToken().slice(0, 12), from: seat, kind, e, cap, t: Date.now() };
      await this.ctx.storage.put('react', react);
      const msg = JSON.stringify({ react });
      for (const ws of this.ctx.getWebSockets('s' + (1 - seat))) { try { ws.send(msg); } catch (e) {} }
      return json({ ok: true, id: react.id });
    }

    if (action === 'test') {
      if (!meta.subs[seat]) return json({ error: 'Notifications aren’t turned on for this phone' }, 400);
      const status = await this.notify(meta, seat, { title: 'It’s Your Turn!', body: 'Test notification from Henry Fivedice. They’re working.', tag: 'test', url: this.env.APP_URL });
      return json({ status });
    }
    return json({ error: 'not found' }, 404);
  }

  async save(state, v) {
    await this.ctx.storage.put('game', { v, state });
    const msg = JSON.stringify({ v, state });
    for (const ws of this.ctx.getWebSockets()) { try { ws.send(msg); } catch (e) {} }
  }

  // A seat counts as "looking" if its app has an open connection that answered a ping in the last 45 seconds.
  present(seat) {
    return this.ctx.getWebSockets('s' + seat).some(ws => {
      const ping = this.ctx.getWebSocketAutoResponseTimestamp(ws);
      const a = ws.deserializeAttachment() || {};
      return Date.now() - Math.max(ping ? ping.getTime() : 0, a.t || 0) < 45000;
    });
  }

  async notify(meta, seat, message) {
    const sub = meta.subs[seat];
    if (!sub) return 0;
    try {
      const status = await sendPush(sub, message, this.env);
      if (status === 404 || status === 410) { meta.subs[seat] = null; await this.ctx.storage.put('meta', meta); }
      return status;
    } catch (e) { console.error('push failed', e && e.message); return -1; }
  }

  webSocketClose(ws, code) { try { ws.close(code, 'bye'); } catch (e) {} }
  webSocketError(ws) { try { ws.close(1011, 'error'); } catch (e) {} }
}
