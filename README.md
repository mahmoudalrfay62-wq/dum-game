# DUM GAME

The game page lives at **https://mahmoudalrfay62-wq.github.io/dum-game/** (GitHub Pages, branch `main`, root).

The real-time room server is a Cloudflare Worker + Durable Objects:
**wss://dum-rooms.mahmoudalrfay62.workers.dev**

`index.html` is the v99 engine, the starting point. Replace it with the DUM GAME build and keep
the server contract below so the room server keeps working.

## Server contract

Base: `https://dum-rooms.mahmoudalrfay62.workers.dev` (HTTP) and `wss://dum-rooms.mahmoudalrfay62.workers.dev` (sockets).
No client library is needed: plain `fetch` and `new WebSocket`.

### HTTP

| Method | Path | Returns |
| --- | --- | --- |
| GET | `/api/health` | `{"ok":true,"now":1798239526260,"service":"dum-rooms","maxPlayers":20}` |
| GET | `/api/newroom` | `{"ok":true,"code":"4997"}` — allocates an unused 4-digit code |
| GET | `/api/rooms` | `{"ok":true,"now":...,"rooms":[{"code":"4997","players":2,"mode":"lobby","started":false,"created":...,"age":120}]}` |
| GET | `/api/room?code=4997` | `{"ok":true,"room":{"code":"4997","players":2,"mode":"lobby","started":false,"created":...}}`, or 404 |

`/api/rooms` lists only rooms that currently have players in them, and only if they were active
in the last 5 minutes. Empty rooms are forgotten after 6 hours.

### WebSocket

```js
const code = (await (await fetch(BASE + '/api/newroom')).json()).code;   // host
const ws = new WebSocket(`wss://dum-rooms.mahmoudalrfay62.workers.dev/ws?room=${code}&name=${encodeURIComponent(name)}&role=host`);
// a player joining: same URL with role=join
```

`role=host` creates the room if it does not exist. `role=join` on an unknown code is refused
before the upgrade (HTTP 404 with `{"ok":false,"error":"no such room","code":"no_room"}`).
A room holds at most **20 players**; the 21st player's handshake is refused with HTTP 409
(`{"ok":false,"error":"room is full","code":"full","maxPlayers":20}`), so the browser's WebSocket
fires `error` instead of `open`.

Every frame is a JSON object with a `t` field. Unknown `t` values are ignored, so either side can
add message types without breaking the other.

#### Client -> server

| Frame | Meaning |
| --- | --- |
| `{"t":"pos","x":1.2,"y":0,"z":-3.4,"ry":1.57}` | this player's transform; relayed to everyone else |
| `{"t":"mode","mode":"hide"}` | host only: `lobby` / `hide` / `seek` / `over` |
| `{"t":"start"}` | host only: start the round |
| `{"t":"result","winner":"سارة","detail":"..."}` | host only: round result |
| `{"t":"say","text":"..."}` | short chat line, broadcast as a system message |
| `{"t":"join","name":"أحمد"}` | rename after connecting |
| `{"t":"ping"}` | latency check |

#### Server -> client

| Frame | Meaning |
| --- | --- |
| `{"t":"welcome","you":{"id":"ppdnzl8","name":"أحمد","host":true},"room":{"code":"4997","mode":"lobby","started":false},"players":[...],"now":...}` | first frame after connecting |
| `{"t":"players","players":[{"id":"...","name":"...","host":true,"x":0,"y":0,"z":0,"ry":0}]}` | full roster on join / leave / rename / mode change |
| `{"t":"joined","player":{"id":"...","name":"...","host":false}}` | someone joined |
| `{"t":"left","id":"p94pq4s","name":"سارة"}` | someone left |
| `{"t":"pos","id":"p94pq4s","x":1,"y":0,"z":2,"ry":0}` | another player moved (never echoes your own) |
| `{"t":"mode","mode":"hide"}` | mode changed |
| `{"t":"start","at":1798239592684,"now":1798239592684}` | round start timestamp |
| `{"t":"result","winner":"سارة","detail":"..."}` | round result |
| `{"t":"system","text":"الجولة بدأت","kind":"start"}` | line for the chat/HUD; kind is `start` / `result` / `join` / `leave` / `info` |
| `{"t":"pong","now":...}` | reply to ping |
| `{"t":"error","code":"no_room","message":"..."}` | problem; code is `bad_request` / `not_host` |

#### Wiring notes

- Send `pos` at most ~10 times a second; the server relays as fast as you send, so throttle on the client.
- The server keeps the authoritative roster and the mode/started flags; trust `players`, `mode`, `start` and `result`.
- Reconnect with the same `room` and `role=join`; the room and its code survive as long as someone is connected.
- Player `id`s are per connection, not per person.

## Server source

The Worker lives in the same repo under `server/` (`wrangler.toml` + `src/index.js`), so it can be
redeployed with `npx wrangler deploy` from that folder.

## Local check

```bash
node server/test-ws.mjs https://dum-rooms.mahmoudalrfay62.workers.dev   # two real WebSocket clients
```
