/* A4CHAND Chat V2 — feature test #2 (run: npm run test:v2b, server on :3000)
 * Covers the second batch of V2 requirements (server side):
 *  - search users by name (partial match) + exact username still works
 *  - Channels: admin creates + posts (text + image), users list + read;
 *    non-admin create/post -> 403
 *  - Settings sync: banner PATCH shows on GET me; username rename moves
 *    chats/groups/calls with it, old username stops logging in
 *  - video trim + compress: POST /api/media/process on a real ffmpeg-made
 *    clip returns a shorter, smaller file
 * NOTE: browser-only parts (SW notifications, call-answer from notification,
 * mobile 3-dot menu, composer pickers) are code-verified, not live-tested
 * here — they need a real browser. Fully-closed-phone push needs FCM keys
 * (not configured) — NOT claimed.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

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
const run = (cmd, args) => new Promise((res, rej) => execFile(cmd, args, { timeout: 60000 }, (e, so, se) => (e ? rej(new Error(se || e.message)) : res(so))));

(async () => {
  console.log('== A4CHAND Chat V2 features test ==', BASE);
  const suffix = String(Date.now()).slice(-6);
  const aliU = 'w2ali' + suffix, bobU = 'w2bob' + suffix;

  let r = await req('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: 'a4chand', password: 'a4chand-admin' }) });
  check('admin login', r.ok && r.data.user.role === 'admin');
  const adminTok = r.data.token;
  for (const [u, pw, disp] of [[aliU, 'ali1234', 'Ali V2'], [bobU, 'bob1234', 'Bob V2']]) {
    await req('/api/auth/register', { method: 'POST', body: JSON.stringify({ username: u, password: pw, displayName: disp }) });
    await req(`/api/admin/users/${u}/approve`, { method: 'POST', body: '{}' }, adminTok);
  }
  r = await req('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: aliU, password: 'ali1234' }) });
  const aliTok = r.data.token;
  r = await req('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: bobU, password: 'bob1234' }) });
  const bobTok = r.data.token;
  check('ali + bob logged in', !!aliTok && !!bobTok);

  // --- search by name ---
  r = await req('/api/users/search?q=' + aliU.slice(0, 5), {}, aliTok);
  check('search by partial username finds ali', r.ok && (r.data.users || []).some((u) => u.username === aliU), JSON.stringify(r.data));
  r = await req('/api/users/search?q=Bob%20V2', {}, aliTok);
  check('search by display name finds bob', r.ok && (r.data.users || []).some((u) => u.username === bobU), JSON.stringify(r.data));
  r = await req('/api/users/search?username=' + bobU, {}, aliTok);
  check('exact username search still works', r.ok && r.data.user && r.data.user.username === bobU);

  // --- channels ---
  r = await req('/api/channels', { method: 'POST', body: JSON.stringify({ name: 'V2 News ' + suffix, description: 'test channel' }) }, aliTok);
  check('non-admin cannot create channel (403)', r.status === 403, JSON.stringify(r.data));
  r = await req('/api/channels', { method: 'POST', body: JSON.stringify({ name: 'V2 News ' + suffix, description: 'test channel' }) }, adminTok);
  const chId = r.data && r.data.channel && r.data.channel.id;
  check('admin creates channel', r.status === 201 && !!chId, JSON.stringify(r.data));
  r = await req(`/api/channels/${chId}/messages`, { method: 'POST', body: JSON.stringify({ type: 'text', text: 'Hello channel 👋' }) }, aliTok);
  check('non-admin cannot post to channel (403)', r.status === 403);
  r = await req(`/api/channels/${chId}/messages`, { method: 'POST', body: JSON.stringify({ type: 'text', text: 'Hello channel 👋 from admin' }) }, adminTok);
  check('admin posts text to channel', r.status === 201, JSON.stringify(r.data));
  r = await req(`/api/channels/${chId}/messages`, {}, bobTok);
  check('normal user reads channel messages', r.ok && (r.data.messages || []).some((m) => m.text.includes('Hello channel')), JSON.stringify(r.data));
  r = await req('/api/channels', {}, bobTok);
  check('normal user lists channels', r.ok && (r.data.channels || []).some((c) => c.id === chId));

  // --- banner + username rename (Settings sync) ---
  r = await req('/api/users/' + aliU, { method: 'PATCH', body: JSON.stringify({ bannerUrl: '/uploads/banner-test.png' }) }, aliTok);
  check('banner PATCH accepted', r.ok && r.data.user.bannerUrl === '/uploads/banner-test.png', JSON.stringify(r.data));
  r = await req('/api/auth/me', {}, aliTok);
  check('banner shows on fresh profile (GET me)', r.ok && r.data.user.bannerUrl === '/uploads/banner-test.png');
  // ali sends bob a message first, so history exists before the rename
  r = await req('/api/messages', { method: 'POST', body: JSON.stringify({ to: bobU, type: 'text', text: 'before rename' }) }, aliTok);
  check('message sent before rename', r.status === 201);
  const newAli = aliU + 'x';
  r = await req('/api/users/me/username', { method: 'POST', body: JSON.stringify({ username: newAli }) }, aliTok);
  check('username rename succeeds', r.ok && r.data.user.username === newAli, JSON.stringify(r.data));
  r = await req('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: aliU, password: 'ali1234' }) });
  check('old username no longer logs in (404)', r.status === 404, JSON.stringify(r.data));
  r = await req('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: newAli, password: 'ali1234' }) });
  const aliTok2 = r.data.token;
  check('new username logs in with same password', r.ok && !!aliTok2, JSON.stringify(r.data));
  r = await req('/api/messages/' + encodeURIComponent([newAli, bobU].sort().join('|')), {}, aliTok2);
  check('chat history survived rename', r.ok && (r.data.messages || []).some((m) => m.text === 'before rename'), JSON.stringify(r.data));
  r = await req('/api/users/me/username', { method: 'POST', body: JSON.stringify({ username: bobU }) }, aliTok2);
  check('rename to a taken username -> 409', r.status === 409);
  r = await req('/api/users/me/username', { method: 'POST', body: JSON.stringify({ username: 'a4chand' }) }, aliTok2);
  check('rename to admin username -> 409', r.status === 409);

  // --- video trim + compress (ffmpeg) ---
  const upDir = path.join(__dirname, '..', 'uploads');
  const clip = path.join(upDir, 'v2test-clip.mp4');
  await run('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc=duration=6:size=640x360:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', clip]);
  const origSize = fs.statSync(clip).size;
  const fd = new FormData();
  fd.append('file', new Blob([fs.readFileSync(clip)], { type: 'video/mp4' }), 'v2test-clip.mp4');
  let up = await fetch(BASE + '/api/upload', { method: 'POST', headers: { Authorization: 'Bearer ' + aliTok2 }, body: fd });
  const upData = await up.json();
  check('test clip uploaded', up.ok && !!upData.url, JSON.stringify(upData));
  if (upData.url) {
    r = await req('/api/media/process', { method: 'POST', body: JSON.stringify({ url: upData.url, trimStart: 1, trimEnd: 3, quality: 'Compressed' }) }, aliTok2);
    check('trim 1-3s + compress returns a processed file', r.ok && r.data.processed === true && r.data.url !== upData.url, JSON.stringify(r.data));
    if (r.ok && r.data.url) {
      const outPath = path.join(upDir, path.basename(r.data.url));
      check('processed file exists on disk', fs.existsSync(outPath));
      if (fs.existsSync(outPath)) {
        const newSize = fs.statSync(outPath).size;
        check(`compressed file smaller (${origSize} -> ${newSize} bytes)`, newSize < origSize, String(newSize));
        const probe = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', outPath]);
        const dur = parseFloat(String(probe).trim());
        check('trimmed duration ~2s (got ' + dur + 's)', dur > 1.5 && dur < 2.8, String(probe));
      }
    }
    r = await req('/api/media/process', { method: 'POST', body: JSON.stringify({ url: '/uploads/does-not-exist.mp4', trimStart: 0, trimEnd: 2, quality: 'Compressed' }) }, aliTok2);
    check('process of missing file -> 404 (client keeps original)', r.status === 404);
  }

  console.log(`\nV2 features: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('V2 features test crashed:', e); process.exit(1); });
