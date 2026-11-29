/* A4CHAND Chat V2 — channel-call signalling test (run: npm run test:v2c, server on :3000)
 * Covers the final Chat V2 requirement (server side):
 *  - admin starts a live voice/video call in a channel; online members get
 *    channel:call:incoming (not the admin, not offline users)
 *  - non-admin start -> channel:call:error
 *  - member join reaches the admin (channel:call:join); signals relay both
 *    ways (offer member->admin, answer admin->member, ICE both ways)
 *  - member leave reaches the admin; admin end broadcasts channel:call:ended
 * NOTE: actual audio/video media flow needs real browsers with mic/camera
 * (WebRTC PeerConnection) — NOT tested here; only the signalling relay that
 * the client code uses to build those connections is verified.
 */
'use strict';
const { io } = require('socket.io-client');

const BASE = process.env.BASE || 'http://localhost:3000';
let pass = 0, fail = 0;
function check(name, ok, extra) {
  if (ok) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra || ''); }
}
async function req(p, opts, token) {
  const res = await fetch(BASE + p, {
    ...(opts || {}),
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...((opts && opts.headers) || {}) },
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}
const waitFor = (sock, ev, timeout = 5000) => new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error('timeout waiting for ' + ev)), timeout);
  sock.once(ev, (d) => { clearTimeout(t); res(d); });
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  console.log('== A4CHAND Chat V2 channel-call test ==', BASE);
  const suffix = String(Date.now()).slice(-6);
  const bobU = 'w2cbob' + suffix;

  let r = await req('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: 'a4chand', password: 'a4chand-admin' }) });
  check('admin login', r.ok && r.data.user.role === 'admin');
  const adminTok = r.data.token;
  await req('/api/auth/register', { method: 'POST', body: JSON.stringify({ username: bobU, password: 'bob1234', displayName: 'Bob Calls' }) });
  await req(`/api/admin/users/${bobU}/approve`, { method: 'POST', body: '{}' }, adminTok);
  r = await req('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: bobU, password: 'bob1234' }) });
  const bobTok = r.data.token;
  check('bob logged in', !!bobTok);

  r = await req('/api/channels', { method: 'POST', body: JSON.stringify({ name: 'Call Channel ' + suffix, description: 'channel call test' }) }, adminTok);
  const chId = r.data && r.data.channel && r.data.channel.id;
  check('admin creates channel', r.status === 201 && !!chId, JSON.stringify(r.data));

  const adminSock = io(BASE, { transports: ['websocket'] });
  const bobSock = io(BASE, { transports: ['websocket'] });
  await Promise.all([
    new Promise((res) => adminSock.on('connect', res)),
    new Promise((res) => bobSock.on('connect', res)),
  ]);
  adminSock.emit('register', 'a4chand');
  bobSock.emit('register', bobU);
  await sleep(400); // let register + channel-room joins land

  // --- non-admin cannot start a channel call ---
  const errP = waitFor(bobSock, 'channel:call:error');
  bobSock.emit('channel:call:start', { channelId: chId, kind: 'voice' });
  const errD = await errP;
  check('non-admin start rejected', /Only the admin/.test(errD.error || ''), JSON.stringify(errD));

  // --- admin starts; member gets incoming, admin does not get its own ---
  let adminGotIncoming = false;
  adminSock.once('channel:call:incoming', () => { adminGotIncoming = true; });
  const incP = waitFor(bobSock, 'channel:call:incoming');
  adminSock.emit('channel:call:start', { channelId: chId, kind: 'video' });
  const inc = await incP;
  check('member receives channel:call:incoming', inc.channelId === chId && inc.kind === 'video' && inc.from === 'a4chand', JSON.stringify(inc));
  await sleep(300);
  check('admin does not receive own incoming', !adminGotIncoming);

  // --- member joins; admin sees the join ---
  const joinP = waitFor(adminSock, 'channel:call:join');
  bobSock.emit('channel:call:join', { channelId: chId });
  const join = await joinP;
  check('admin receives channel:call:join', join.channelId === chId && join.from === bobU, JSON.stringify(join));

  // --- signal relay both ways (offer + answer + ICE as opaque payloads) ---
  const sigToBobP = waitFor(bobSock, 'channel:call:signal');
  adminSock.emit('channel:call:signal', { channelId: chId, to: bobU, data: { offer: 'fake-offer-sdp' } });
  const sigBob = await sigToBobP;
  check('offer relayed admin -> member', sigBob.from === 'a4chand' && sigBob.data.offer === 'fake-offer-sdp', JSON.stringify(sigBob));
  const sigToAdminP = waitFor(adminSock, 'channel:call:signal');
  bobSock.emit('channel:call:signal', { channelId: chId, to: 'a4chand', data: { answer: 'fake-answer-sdp' } });
  const sigAdmin = await sigToAdminP;
  check('answer relayed member -> admin', sigAdmin.from === bobU && sigAdmin.data.answer === 'fake-answer-sdp', JSON.stringify(sigAdmin));
  const iceP = waitFor(adminSock, 'channel:call:signal');
  bobSock.emit('channel:call:signal', { channelId: chId, to: 'a4chand', data: { ice: { candidate: 'fake' } } });
  const ice = await iceP;
  check('ICE relayed member -> admin', ice.data && ice.data.ice && ice.data.ice.candidate === 'fake', JSON.stringify(ice));

  // --- member leaves; admin sees it ---
  const leaveP = waitFor(adminSock, 'channel:call:leave');
  bobSock.emit('channel:call:leave', { channelId: chId });
  const leave = await leaveP;
  check('admin receives channel:call:leave', leave.channelId === chId && leave.from === bobU, JSON.stringify(leave));

  // --- second round: member rejoins, admin ends, member gets ended ---
  bobSock.emit('channel:call:join', { channelId: chId });
  await sleep(200);
  const endedP = waitFor(bobSock, 'channel:call:ended');
  adminSock.emit('channel:call:end', { channelId: chId });
  const ended = await endedP;
  check('member receives channel:call:ended on admin end', ended.channelId === chId, JSON.stringify(ended));

  // --- join after end -> error ---
  const errP2 = waitFor(bobSock, 'channel:call:error');
  bobSock.emit('channel:call:join', { channelId: chId });
  const errD2 = await errP2;
  check('join after end rejected', /No live call/.test(errD2.error || ''), JSON.stringify(errD2));

  adminSock.disconnect();
  bobSock.disconnect();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('TEST ERROR', e); process.exit(1); });
