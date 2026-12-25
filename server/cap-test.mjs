const base = (process.argv[2] || '').replace(/\/+$/, '');
const wsBase = base.replace(/^http/, 'ws');
const made = await fetch(base + '/api/newroom').then(r => r.json());
const code = made.code;
const socks = [];
const open = (i) => new Promise((resolve) => {
  const ws = new WebSocket(`${wsBase}/ws?room=${code}&name=p${i}&role=${i===0?'host':'join'}`);
  ws.addEventListener('open', () => resolve({ ok: true, ws }));
  ws.addEventListener('error', () => resolve({ ok: false, ws }));
  ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.t === 'error') resolve({ ok: false, err: m }); });
});
for (let i = 0; i < 20; i++) {
  const r = await open(i);
  if (r.ok) socks.push(r.ws); else console.log('unexpected failure at', i, r.err);
}
console.log('connected:', socks.length);
const twentyFirst = await open(99);
console.log('21st client ->', twentyFirst.ok ? 'CONNECTED (bad)' : 'refused: ' + JSON.stringify(twentyFirst.err || 'handshake error'));
const list = await fetch(base + '/api/rooms').then(r => r.json());
const room = list.rooms.find(r => r.code === code);
console.log('room in list:', JSON.stringify(room));
for (const s of socks) s.close();
process.exit(socks.length === 20 && !twentyFirst.ok ? 0 : 1);
