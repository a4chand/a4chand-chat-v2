/* A4CHAND Chat V2 test — run: npm run test:v2   (server must be running)
 * Covers the V2 deltas only (the full V1 suite is npm test):
 *  - healthz reports Chat V2
 *  - lastSeenStr shows date + time WITH seconds
 *  - offline recipient: single tick, message waits in /api/notifications/pending
 *  - recipient comes online (socket connect): message becomes delivered,
 *    pending still lists it until read; opening the chat marks it read
 *    (blue tick) and clears pending
 *  - call signalling: callee socket receives call:incoming (the Answer /
 *    Decline notification UI itself is client-side, verified by inspection)
 *  - group create + group message
 * NOTE: real system notifications and SW reply/answer actions need a real
 * browser; this suite tests the server side they depend on. Fully-closed
 * phone push needs FCM/VAPID keys (not configured) — NOT claimed here.
 */
'use strict';
const { io } = require('socket.io-client');
const fs = require('fs');
const path = require('path');

const BASE = process.env.BASE || 'http://localhost:3000';
let pass = 0, fail = 0;
function check(name, ok, extra) {
  if (ok) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra || ''); }
}
async function req(path, opts, token) {
  const res = await fetch(BASE + path, {
    ...(opts || {}),
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...((opts && opts.headers) || {}) },
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  console.log('== A4CHAND Chat V2 test ==', BASE);

  // 1. healthz = V2
  let r = await req('/api/healthz');
  check('healthz ok, app=A4CHAND Chat V2', r.ok && r.data.app === 'A4CHAND Chat V2', JSON.stringify(r.data));

  // 2. lastSeenStr format (extracted from public/app.js, evaluated as-is)
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const m = appJs.match(/const lastSeenStr = \(ts\) => ([\s\S]*?);\n/);
  check('lastSeenStr defined in app.js', !!m);
  if (m) {
    const lastSeenStr = eval('(' + m[0].replace(/^const lastSeenStr = /, '').replace(/;\n?$/, '') + ')');
    const out = lastSeenStr(Date.UTC(2026, 10, 28, 19, 4, 26));
    check('last seen shows date + time + seconds: ' + out, /\d{2}:\d{2}:\d{2}/.test(out) && /2026/.test(out), out);
  }
  check('presence UI uses lastSeenStr (not dateStr)', /last seen ' \+ lastSeenStr\(/.test(appJs));
  check('Panel Dashboard menu action exists', /openPanelDashboard\(\)/.test(appJs) && /money-is-everything\.up\.railway\.app/.test(appJs));
  const swJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
  check('SW handles call Answer/Decline actions', /a4chand-call-answer/.test(swJs) && /a4chand-call-decline/.test(swJs));
  check('SW handles message Reply / Mark as read', /a4chand-reply/.test(swJs) && /a4chand-mark-read/.test(swJs));

  // 3. users: admin + v2ali + v2bob (fresh names each run)
  const suffix = String(Date.now()).slice(-6);
  const aliU = 'v2ali' + suffix, bobU = 'v2bob' + suffix;
  r = await req('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: 'a4chand', password: 'a4chand-admin' }) });
  check('admin login', r.ok && r.data.user.role === 'admin', JSON.stringify(r.data));
  const adminTok = r.data.token;
  for (const [u, pw] of [[aliU, 'ali1234'], [bobU, 'bob1234']]) {
    r = await req('/api/auth/register', { method: 'POST', body: JSON.stringify({ username: u, password: pw, displayName: u }) });
    check('register ' + u + ' -> pending', r.status === 201 && r.data.pending === true, JSON.stringify(r.data));
    r = await req(`/api/admin/users/${u}/approve`, { method: 'POST', body: '{}' }, adminTok);
    check('admin approves ' + u, r.ok, JSON.stringify(r.data));
  }
  r = await req('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: aliU, password: 'ali1234' }) });
  const aliTok = r.data.token;
  check('ali login', r.ok && !!aliTok);
  r = await req('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: bobU, password: 'bob1234' }) });
  const bobTok = r.data.token;
  check('bob login', r.ok && !!bobTok);

  // 4. ali sends bob a message while bob is OFFLINE (no socket connected)
  r = await req('/api/messages', { method: 'POST', body: JSON.stringify({ to: bobU, type: 'text', text: 'V2 pending test 👋' }) }, aliTok);
  const msgId = r.data && r.data.message && r.data.message.id;
  check('offline recipient -> single tick (deliveredTo empty)', r.status === 201 && Array.isArray(r.data.message.deliveredTo) && r.data.message.deliveredTo.length === 0, JSON.stringify(r.data.message));
  // net OFF => no notification is pushed; the message waits in pending
  r = await req('/api/notifications/pending', {}, bobTok);
  check('pending lists the offline message for bob', r.ok && (r.data.pending || []).some((p) => p.id === msgId), JSON.stringify(r.data));
  r = await req('/api/notifications/unread', {}, bobTok);
  check('unread count = 1 for bob', r.ok && r.data.unread >= 1, JSON.stringify(r.data));

  // 5. bob comes online (socket connect) -> server marks delivered
  const bobSock = io(BASE, { transports: ['websocket'] });
  await new Promise((res) => { bobSock.on('connect', res); bobSock.emit('register', bobU); });
  await sleep(600);
  r = await req('/api/messages/' + encodeURIComponent([aliU, bobU].sort().join('|')), {}, aliTok);
  // NOTE: opening the chat as ali does not mark bob read; check deliveredTo only
  const seen = (r.data.messages || []).find((x) => x.id === msgId) || {};
  check('bob online -> delivered (2 grey ticks)', (seen.deliveredTo || []).includes(bobU), JSON.stringify(seen));
  // pending still lists it until bob actually opens/reads it
  r = await req('/api/notifications/pending', {}, bobTok);
  check('pending still lists it until read', r.ok && (r.data.pending || []).some((p) => p.id === msgId));
  // bob opens the chat -> read (blue tick) + pending clears
  r = await req('/api/messages/' + encodeURIComponent([aliU, bobU].sort().join('|')), {}, bobTok);
  const read = (r.data.messages || []).find((x) => x.id === msgId) || {};
  check('bob opens chat -> readBy includes bob (blue tick)', (read.readBy || []).includes(bobU), JSON.stringify(read));
  r = await req('/api/notifications/pending', {}, bobTok);
  check('pending empty after read', r.ok && !(r.data.pending || []).some((p) => p.id === msgId), JSON.stringify(r.data));

  // 6. call signalling: ali invites, bob's socket gets call:incoming
  const aliSock = io(BASE, { transports: ['websocket'] });
  await new Promise((res) => { aliSock.on('connect', res); aliSock.emit('register', aliU); });
  const incoming = new Promise((res) => { bobSock.once('call:incoming', res); setTimeout(() => res(null), 5000); });
  aliSock.emit('call:invite', { to: bobU, kind: 'voice' });
  const inc = await incoming;
  check('call:incoming reaches bob (voice)', !!inc && inc.from === aliU && inc.kind === 'voice', JSON.stringify(inc));
  if (inc) bobSock.emit('call:decline', { to: aliU });
  await sleep(300);

  // 7. group: ali creates, bob is a member, group message works
  r = await req('/api/groups', { method: 'POST', body: JSON.stringify({ name: 'V2 Group ' + suffix, members: [bobU] }) }, aliTok);
  const gid = r.data && (r.data.group || {}).id;
  check('group created with bob as member', r.ok && !!gid, JSON.stringify(r.data));
  if (gid) {
    r = await req('/api/messages', { method: 'POST', body: JSON.stringify({ groupId: gid, type: 'text', text: 'Hello V2 group' }) }, aliTok);
    check('group message sent', r.status === 201, JSON.stringify(r.data));
  }

  aliSock.disconnect(); bobSock.disconnect();
  console.log(`\nV2: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('V2 test crashed:', e); process.exit(1); });
