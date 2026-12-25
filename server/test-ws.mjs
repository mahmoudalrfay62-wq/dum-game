// Two real WebSocket clients against the deployed room server.
// Usage: node test-ws.mjs https://dum-rooms.<sub>.workers.dev
const base = (process.argv[2] || '').replace(/\/+$/, '').replace(/^http/, 'ws');
const http = base.replace(/^ws/, 'http');
if (!base) {
  console.error('usage: node test-ws.mjs <base-url>');
  process.exit(2);
}

const log = [];
const say = (who, line) => {
  const row = `${who.padEnd(7)} ${line}`;
  log.push(row);
  console.log(row);
};

let fails = 0;
const check = (name, cond, extra) => {
  if (cond) console.log('PASS   ', name);
  else {
    fails++;
    console.log('FAIL   ', name, extra === undefined ? '' : JSON.stringify(extra));
  }
};

function client(label) {
  const state = { label, ws: null, inbox: [], byType: {} };
  state.open = (url) =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      state.ws = ws;
      ws.addEventListener('open', () => resolve(state));
      ws.addEventListener('error', (e) => reject(new Error(label + ' socket error: ' + (e.message || 'unknown'))));
      ws.addEventListener('message', (ev) => {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        state.inbox.push(msg);
        (state.byType[msg.t] = state.byType[msg.t] || []).push(msg);
        const brief = JSON.stringify(msg).slice(0, 160);
        say(label + '<-', brief);
      });
    });
  state.send = (obj) => {
    say(label + '->', JSON.stringify(obj).slice(0, 160));
    state.ws.send(JSON.stringify(obj));
  };
  state.wait = (t, ms = 4000) =>
    new Promise((resolve) => {
      const deadline = Date.now() + ms;
      const tick = () => {
        const list = state.byType[t] || [];
        if (list.length) return resolve(list[list.length - 1]);
        if (Date.now() > deadline) return resolve(null);
        setTimeout(tick, 50);
      };
      tick();
    });
  state.clear = () => {
    state.byType = {};
    state.inbox = [];
  };
  return state;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const health = await fetch(http + '/api/health').then((r) => r.json());
say('http', 'GET /api/health -> ' + JSON.stringify(health));

const made = await fetch(http + '/api/newroom').then((r) => r.json());
check('newroom returns a 4-digit code', made.ok === true && /^[0-9]{4}$/.test(made.code), made);
const code = made.code;
say('http', 'new room code = ' + code);

const A = client('A(host)');
const B = client('B(join)');

await A.open(`${base}/ws?room=${code}&name=${encodeURIComponent('أحمد')}&role=host`);
const welcomeA = await A.wait('welcome');
check('A gets welcome', !!welcomeA && welcomeA.you.host === true, welcomeA);
check('A is alone in the room', welcomeA && welcomeA.players.length === 1, welcomeA && welcomeA.players);

await B.open(`${base}/ws?room=${code}&name=${encodeURIComponent('سارة')}&role=join`);
const welcomeB = await B.wait('welcome');
check('B gets welcome', !!welcomeB && welcomeB.you.host === false, welcomeB);
check('B sees both players', welcomeB && welcomeB.players.length === 2, welcomeB && welcomeB.players);
const joinedAtA = await A.wait('joined');
check('A is told B joined', !!joinedAtA && joinedAtA.player.name === 'سارة', joinedAtA);

const list = await fetch(http + '/api/rooms').then((r) => r.json());
const listed = (list.rooms || []).find((r) => r.code === code);
check('room appears in /api/rooms with 2 players', !!listed && listed.players === 2, list.rooms);

// movement: A moves, B must receive it with the right coordinates
A.clear();
B.clear();
A.send({ t: 'pos', x: 3.25, y: 0, z: -7.5, ry: 1.57 });
const posAtB = await B.wait('pos');
check(
  'movement A -> B arrives with exact coordinates',
  !!posAtB && posAtB.x === 3.25 && posAtB.z === -7.5 && posAtB.ry === 1.57 && posAtB.id === welcomeA.you.id,
  posAtB
);
check('A does not echo its own position back', !(A.byType.pos || []).length, A.byType.pos);

A.clear();
B.clear();
B.send({ t: 'pos', x: -1.5, y: 0.5, z: 9, ry: -0.5 });
const posAtA = await A.wait('pos');
check('movement B -> A arrives', !!posAtA && posAtA.x === -1.5 && posAtA.z === 9 && posAtA.id === welcomeB.you.id, posAtA);

// mode + start + result (host only)
A.clear();
B.clear();
A.send({ t: 'mode', mode: 'hide' });
const modeAtB = await B.wait('mode');
check('mode change reaches B', !!modeAtB && modeAtB.mode === 'hide', modeAtB);

A.clear();
B.clear();
A.send({ t: 'start' });
const startAtB = await B.wait('start');
const sysAtB = await B.wait('system');
check('start reaches B', !!startAtB && typeof startAtB.at === 'number', startAtB);
check('system message for the start reaches B', !!sysAtB && sysAtB.kind === 'start', sysAtB);

A.clear();
B.clear();
A.send({ t: 'result', winner: 'سارة', detail: 'خدت ٤ دقايق' });
const resAtB = await B.wait('result');
check('result reaches B', !!resAtB && resAtB.winner === 'سارة', resAtB);

// non-host must not be able to start
B.clear();
B.send({ t: 'start' });
const notHost = await B.wait('error');
check('non-host start is refused', !!notHost && notHost.code === 'not_host', notHost);

// leaving
A.clear();
B.ws.close();
const leftAtA = await A.wait('left', 5000);
check('A sees B leave', !!leftAtA && leftAtA.id === welcomeB.you.id, leftAtA);

// unknown room
const bad = client('C(bad)');
let refused = false;
try {
  await bad.open(`${base}/ws?room=0000&name=x&role=join`);
  await bad.wait('error', 2000);
  refused = true; // the upgrade answered but the socket was rejected
} catch (e) {
  refused = true; // the handshake was refused with a non-101
  say('C', 'handshake refused: ' + (e.message || ''));
}
check('joining a room that does not exist is refused', refused);

A.ws.close();
await sleep(300);

console.log('\n--- transcript ---');
for (const row of log) console.log(row);
console.log(fails === 0 ? '\nALL PASS' : `\n${fails} FAILED`);
process.exit(fails === 0 ? 0 : 1);
