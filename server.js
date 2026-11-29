/**
 * A4CHAND — original-branded 1:1 + group chat web app.
 * Auth: username + password (bcrypt-hashed). No phone numbers.
 * New accounts are PENDING until admin A4CHAND approves them.
 * Data: Postgres (Neon free tier in production, local Postgres 16 for dev).
 * Media: stored server-side in uploads/ and served by the server.
 * Cross-device: the server DB is the single source of truth — login from
 * any device loads everything fresh; nothing important lives in localStorage.
 */
'use strict';
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const { pool, init: initDb, ADMIN_USERNAME, ADMIN_TEMP_PASSWORD } = require('./db');

const PORT = process.env.PORT || 3000;
const UPLOAD_DIR = path.join(__dirname, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const uid = () => crypto.randomUUID();
const now = () => Date.now();
const norm = (u) => String(u || '').trim().toLowerCase();
const validUsername = (u) => /^[a-z0-9_.]{3,20}$/.test(norm(u));
const chatIdFor = (a, b) => [norm(a), norm(b)].sort().join('|');
const otherParty = (chatId, me) => { const [a, b] = chatId.split('|'); return a === norm(me) ? b : a; };

function deleteMediaFile(url) {
  if (!url || !url.startsWith('/uploads/')) return;
  fs.unlink(path.join(__dirname, url), () => {});
}

// ---------- row mappers ----------
const mapUser = (r) => r ? {
  username: r.username, displayName: r.display_name, bio: r.bio || '',
  avatarUrl: r.avatar_url || '', role: r.role, verified: !!r.verified,
  approved: !!r.approved, banned: !!r.banned,
  bannerUrl: r.banner_url || '',
  themePref: r.theme_pref || 'system',
  createdAt: Number(r.created_at), lastSeen: Number(r.last_seen),
} : null;
const mapMsg = (r) => r ? {
  id: r.id, chatId: r.chat_id, from: r.sender, type: r.type, text: r.text || '',
  mediaUrl: r.media_url || '', gift: r.gift || '', viewOnce: !!r.view_once,
  autoReply: !!r.auto_reply, deletedForEveryone: !!r.deleted_for_everyone,
  viewedBy: r.viewed_by || [], readBy: r.read_by || [], deliveredTo: r.delivered_to || [],
  deletedFor: r.deleted_for || [], quality: r.quality || '', muted: !!r.muted,
  replyTo: r.reply_to || '', replyFrom: r.reply_from || '', replyText: r.reply_text || '',
  reactions: (() => { try { return JSON.parse(r.reactions || '{}'); } catch (e) { return {}; } })(),
  edited: !!r.edited,
  createdAt: Number(r.created_at),
} : null;
const mapStatus = (r) => r ? {
  id: r.id, user: r.username, type: r.type, text: r.text || '',
  mediaUrl: r.media_url || '', createdAt: Number(r.created_at),
  expiresAt: Number(r.expires_at), viewers: r.viewers || [],
} : null;

async function getUser(username) {
  const { rows } = await pool.query('SELECT * FROM users WHERE username=$1', [norm(username)]);
  return mapUser(rows[0]);
}
async function getGroup(id) {
  const { rows } = await pool.query('SELECT * FROM groups WHERE id=$1', [id]);
  if (!rows[0]) return null;
  const m = await pool.query('SELECT username, is_admin FROM group_members WHERE group_id=$1', [id]);
  return {
    id: rows[0].id, name: rows[0].name, description: rows[0].description || '',
    avatarUrl: rows[0].avatar_url || '', createdBy: rows[0].created_by,
    communityId: rows[0].community_id, createdAt: Number(rows[0].created_at),
    members: m.rows.map((x) => x.username), admins: m.rows.filter((x) => x.is_admin).map((x) => x.username),
  };
}
async function getSettings() {
  const { rows } = await pool.query('SELECT key, value FROM app_settings');
  const s = { autoReply: '', welcomeMessage: '' };
  rows.forEach((r) => { if (r.key in s) s[r.key] = r.value; });
  return s;
}

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });
const onlineUsers = {}; // username -> socket.id (presence only, not data)
const activeChannelCalls = {}; // channelId -> { admin, kind, startedAt }

app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(UPLOAD_DIR));

const storage = multer.diskStorage({
  destination: UPLOAD_DIR,
  filename: (req, file, cb) => cb(null, uid() + (path.extname(file.originalname || '').toLowerCase() || '.bin')),
});
const mediaUpload = multer({
  storage, limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (req, file, cb) => /^(image|video|audio)\//.test(file.mimetype) ? cb(null, true) : cb(new Error('Only images, videos and voice notes are allowed')),
});
const avatarUpload = multer({
  storage, limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => /^image\//.test(file.mimetype) ? cb(null, true) : cb(new Error('Only images are allowed for avatars')),
});

// ---------- auth middleware ----------
async function auth(req, res, next) {
  const t = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!t) return res.status(401).json({ error: 'Not logged in' });
  try {
    const { rows } = await pool.query(
      'SELECT u.* FROM sessions s JOIN users u ON u.username = s.username WHERE s.token=$1', [t]);
    const u = mapUser(rows[0]);
    if (!u) return res.status(401).json({ error: 'Session expired — please log in again' });
    if (u.banned) return res.status(403).json({ error: 'This account has been banned by the admin' });
    if (!u.approved) return res.status(403).json({ error: 'Waiting for admin approval', code: 'pending_approval' });
    req.user = u;
    next();
  } catch (e) { next(e); }
}
function adminOnly(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  next();
}
async function issueToken(username) {
  const t = crypto.randomBytes(32).toString('hex');
  await pool.query('INSERT INTO sessions (token, username, created_at) VALUES ($1,$2,$3)', [t, username, now()]);
  return t;
}

// ---------- health ----------
app.get('/api/healthz', async (req, res) => {
  const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM users');
  res.json({ status: 'ok', app: 'A4CHAND Chat V2', users: rows[0].n });
});

// ---------- push subscription scaffolding + FCM ----------
// True push to a FULLY CLOSED phone needs Firebase Cloud Messaging keys.
// Wiring is in place; the sender activates only when the user supplies his
// own Firebase service-account key as env FCM_SERVICE_ACCOUNT_JSON (the
// JSON itself, or a path to the JSON file). Until then the client uses SW
// notifications + background polling (see README / FCM-SETUP.md).
// The APK registers its FCM token via POST /api/push/subscribe {fcmToken}.
let fcmApp = null, fcmTried = false;
function getFcm() {
  if (fcmTried) return fcmApp;
  fcmTried = true;
  const raw = process.env.FCM_SERVICE_ACCOUNT_JSON;
  if (!raw) return null;
  try {
    const admin = require('firebase-admin');
    const cred = JSON.parse(raw.trim().startsWith('{') ? raw : fs.readFileSync(raw, 'utf8'));
    fcmApp = admin.initializeApp({ credential: admin.credential.cert(cred) });
    console.log('[fcm] Firebase Cloud Messaging sender ready');
    return fcmApp;
  } catch (e) { console.error('[fcm] init failed (check FCM_SERVICE_ACCOUNT_JSON):', e.message); return null; }
}
// Send a push to one user's registered FCM tokens. Returns true if at least
// one send was attempted. Invalid tokens are pruned automatically.
async function sendFcm(username, { title, body, data }) {
  const app = getFcm();
  if (!app) return false;
  let rows = [];
  try { ({ rows } = await pool.query('SELECT token FROM fcm_tokens WHERE username=$1', [username])); } catch (e) { return false; }
  if (!rows.length) return false;
  const admin = require('firebase-admin');
  let attempted = false;
  for (const r of rows) {
    attempted = true;
    try {
      await admin.messaging().send({
        token: r.token,
        notification: title ? { title, body: body || '' } : undefined,
        data: Object.fromEntries(Object.entries(data || {}).map(([k, v]) => [k, String(v)])),
        android: { priority: 'high' },
      });
    } catch (e) {
      if (e && e.code === 'messaging/registration-token-not-registered') {
        await pool.query('DELETE FROM fcm_tokens WHERE token=$1', [r.token]).catch(() => {});
      } else console.error('[fcm] send failed:', e.message);
    }
  }
  return attempted;
}
// ---------- notification fan-out (persisted, deduped, actor never notified) ----------
// One row per recipient per event. dedupeKey is the event id (e.g. a message
// id); the stored dedupe_key is `<eventKey>:<recipient>`, UNIQUE, so a retry
// or a double-send can never notify the same recipient twice. Rows persist
// until the recipient fetches them, so net-OFF -> net-ON delivery works via
// /api/notifications/pending and /api/notifications. Online recipients get a
// live socket event; offline recipients get FCM only when it is configured
// (sendFcm() no-ops without FCM_SERVICE_ACCOUNT_JSON — see FCM-SETUP.md).
const mapNotification = (r) => r ? {
  id: r.id, recipient: r.recipient, actor: r.actor, actorName: r.actor_name || '',
  section: r.section, kind: r.kind, title: r.title, body: r.body || '',
  itemName: r.item_name || '', refId: r.ref_id || '',
  isRead: !!r.is_read, createdAt: Number(r.created_at),
} : null;
async function createNotifications(recipients, { actor, actorName, section, kind, title, body, itemName, refId, dedupeKey }) {
  const list = [...new Set((recipients || []).map(norm))].filter((u) => u && u !== norm(actor));
  if (!list.length) return [];
  const created = [];
  for (const r of list) {
    const key = `${dedupeKey || (kind + ':' + (refId || uid()))}:${r}`;
    try {
      const { rows } = await pool.query(
        `INSERT INTO notifications (id, recipient, actor, actor_name, section, kind, title, body, item_name, ref_id, dedupe_key, is_read, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,FALSE,$12)
         ON CONFLICT (dedupe_key) DO NOTHING RETURNING *`,
        [uid(), r, norm(actor), String(actorName || actor || '').slice(0, 80),
         String(section || 'chat').slice(0, 40), String(kind || 'message').slice(0, 40),
         String(title || '').slice(0, 200), String(body || '').slice(0, 500),
         String(itemName || '').slice(0, 200), String(refId || '').slice(0, 100), key, now()]);
      if (!rows[0]) continue; // duplicate event for this recipient — skip
      const n = mapNotification(rows[0]);
      created.push(n);
      io.to(r).emit('notification:new', { notification: n });
      if (!onlineUsers[r]) {
        sendFcm(r, { title: n.title, body: n.body, data: { type: 'notification', section: n.section, kind: n.kind, refId: n.refId } }).catch(() => {});
      }
    } catch (e) { console.error('[notify] fan-out failed for', r, ':', e.message); }
  }
  return created;
}
app.post('/api/push/subscribe', auth, async (req, res, next) => {
  try {
    // FCM token (native APK) — stored for server-side push when configured.
    if (req.body && req.body.fcmToken) {
      const tok = String(req.body.fcmToken).slice(0, 1000);
      await pool.query(
        `INSERT INTO fcm_tokens (token, username, platform, updated_at) VALUES ($1,$2,$3,$4)
         ON CONFLICT (token) DO UPDATE SET username=EXCLUDED.username, updated_at=EXCLUDED.updated_at`,
        [tok, req.user.username, String(req.body.platform || 'android').slice(0, 20), now()]);
      return res.json({ ok: true, fcmConfigured: !!getFcm(), note: getFcm() ? 'FCM token stored — server push is live.' : 'FCM token stored. Server push activates once FCM_SERVICE_ACCOUNT_JSON is set (see FCM-SETUP.md).' });
    }
    const sub = req.body && req.body.subscription;
    if (!sub || !sub.endpoint) return res.status(400).json({ error: 'No subscription or fcmToken' });
    await pool.query(
      `INSERT INTO push_subscriptions (username, endpoint, subscription, created_at) VALUES ($1,$2,$3,$4)
       ON CONFLICT (endpoint) DO UPDATE SET username=EXCLUDED.username, subscription=EXCLUDED.subscription`,
      [req.user.username, String(sub.endpoint).slice(0, 1000), JSON.stringify(sub).slice(0, 4000), now()]);
    res.json({ ok: true, pushConfigured: false, note: 'Subscription stored. Server-side push sender not configured (no VAPID/FCM keys); notifications use service-worker + polling while the app is installed/backgrounded.' });
  } catch (e) { next(e); }
});
app.get('/api/push/status', auth, async (req, res) => {
  const fcm = !!getFcm();
  res.json({ pushConfigured: fcm, fcmConfigured: fcm, mode: fcm ? 'FCM push + service-worker + background polling' : 'service-worker + background polling', note: fcm ? 'FCM push is live for registered APK tokens.' : 'Fully-closed-phone push needs FCM_SERVICE_ACCOUNT_JSON (see FCM-SETUP.md).' });
});
// Unread count for background polling (lightweight)
app.get('/api/notifications/unread', auth, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM messages WHERE sender <> $1 AND NOT ($1 = ANY(read_by)) AND NOT ($1 = ANY(deleted_for))`, [req.user.username]);
    res.json({ unread: rows[0].n });
  } catch (e) { next(e); }
});

// ---------- V2: pending notifications ----------
// Latest unread messages for the logged-in user. The client calls this on
// login, on socket reconnect, on `online` and when the tab becomes visible,
// so a message sent while the recipient's net was OFF surfaces as a
// notification the moment their net comes back ON. Nothing is sent while
// they are offline — the rows just wait here until they reconnect.
app.get('/api/notifications/pending', auth, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT m.id, m.chat_id, m.sender, m.type, m.text, m.created_at, u.display_name AS sender_name
       FROM messages m LEFT JOIN users u ON u.username = m.sender
       WHERE m.sender <> $1 AND NOT ($1 = ANY(m.read_by)) AND NOT ($1 = ANY(m.deleted_for))
         AND NOT m.deleted_for_everyone
       ORDER BY m.created_at DESC LIMIT 10`,
      [req.user.username]);
    // Persisted fan-out notifications (unread) ride along, so a recipient
    // whose net was OFF sees them the moment they reconnect — same poll.
    const { rows: nrows } = await pool.query(
      `SELECT * FROM notifications WHERE recipient=$1 AND is_read=FALSE
       ORDER BY created_at DESC LIMIT 20`, [req.user.username]);
    res.json({ pending: rows.map((r) => ({
      id: r.id, chatId: r.chat_id, from: r.sender,
      senderName: r.sender_name || r.sender, type: r.type,
      text: String(r.text || '').slice(0, 200), createdAt: Number(r.created_at),
    })), notifications: nrows.map(mapNotification) });
  } catch (e) { next(e); }
});

// ---------- notification list (in-app bell) ----------
// The caller's own persisted notifications, newest first. Mark-as-read is
// per notification (or all at once); a user can only read their own.
app.get('/api/notifications', auth, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT * FROM notifications WHERE recipient=$1 ORDER BY created_at DESC LIMIT 50`,
      [req.user.username]);
    const { rows: urows } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM notifications WHERE recipient=$1 AND is_read=FALSE`,
      [req.user.username]);
    res.json({ notifications: rows.map(mapNotification), unreadCount: urows[0].n });
  } catch (e) { next(e); }
});
app.post('/api/notifications/:id/read', auth, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `UPDATE notifications SET is_read=TRUE WHERE id=$1 AND recipient=$2 RETURNING *`,
      [req.params.id, req.user.username]);
    if (!rows[0]) return res.status(404).json({ error: 'Notification not found' });
    res.json({ notification: mapNotification(rows[0]) });
  } catch (e) { next(e); }
});
app.post('/api/notifications/read-all', auth, async (req, res, next) => {
  try {
    await pool.query(
      `UPDATE notifications SET is_read=TRUE WHERE recipient=$1 AND is_read=FALSE`,
      [req.user.username]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ---------- auth routes (signup is PENDING until admin approves) ----------
app.post('/api/auth/register', async (req, res, next) => {
  try {
    const username = norm(req.body.username);
    const { password, displayName } = req.body || {};
    if (!validUsername(username)) return res.status(400).json({ error: 'Username must be 3-20 chars: letters, numbers, _ or .' });
    if (!password || String(password).length < 4) return res.status(400).json({ error: 'Password must be at least 4 characters' });
    const exists = await getUser(username);
    if (exists) return res.status(409).json({ error: 'Username already taken' });
    await pool.query(
      `INSERT INTO users (username, display_name, password_hash, bio, avatar_url, role, verified, approved, banned, created_at, last_seen)
       VALUES ($1,$2,$3,'','', 'user', FALSE, FALSE, FALSE, $4, $4)`,
      [username, (displayName || username).trim().slice(0, 40), bcrypt.hashSync(String(password), 10), now()]);
    res.status(201).json({
      pending: true, username,
      message: 'Account created! It is waiting for admin (A4CHAND) approval. You can log in after the admin approves you.',
    });
  } catch (e) { next(e); }
});

app.post('/api/auth/login', async (req, res, next) => {
  try {
    const username = norm(req.body.username);
    const { rows } = await pool.query('SELECT * FROM users WHERE username=$1', [username]);
    const u = mapUser(rows[0]);
    if (!u) return res.status(404).json({ error: 'No account with that username' });
    if (u.banned) return res.status(403).json({ error: 'This account has been banned by the admin' });
    if (!u.approved) {
      return res.status(403).json({ error: 'Your account is waiting for admin approval. Please wait for A4CHAND to approve it.', code: 'pending_approval' });
    }
    if (!bcrypt.compareSync(String(req.body.password || ''), rows[0].password_hash)) {
      return res.status(401).json({ error: 'Wrong password' });
    }
    await pool.query('UPDATE users SET last_seen=$1 WHERE username=$2', [now(), username]);
    res.json({ token: await issueToken(username), user: { ...u, online: !!onlineUsers[username] } });
  } catch (e) { next(e); }
});

app.post('/api/auth/change-password', auth, async (req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT password_hash FROM users WHERE username=$1', [req.user.username]);
    if (!bcrypt.compareSync(String(req.body.oldPassword || ''), rows[0].password_hash)) {
      return res.status(401).json({ error: 'Current password is wrong' });
    }
    if (!req.body.newPassword || String(req.body.newPassword).length < 4) {
      return res.status(400).json({ error: 'New password must be at least 4 characters' });
    }
    await pool.query('UPDATE users SET password_hash=$1 WHERE username=$2',
      [bcrypt.hashSync(String(req.body.newPassword), 10), req.user.username]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

app.post('/api/auth/logout', auth, async (req, res, next) => {
  try {
    const t = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    await pool.query('DELETE FROM sessions WHERE token=$1', [t]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// who am I — fresh profile from the DB (used on every login/boot, any device)
app.get('/api/auth/me', auth, (req, res) => {
  res.json({ user: { ...req.user, online: true } });
});

// ---------- users / profile ----------
app.get('/api/users/search', auth, async (req, res, next) => {
  try {
    // V2: ?q= searches by name OR username (partial match, approved users only).
    if (req.query.q !== undefined) {
      const q = String(req.query.q || '').trim();
      if (!q) return res.json({ users: [] });
      const { rows } = await pool.query(
        `SELECT * FROM users WHERE approved=TRUE AND banned=FALSE
         AND (username ILIKE $1 OR display_name ILIKE $1)
         ORDER BY CASE WHEN username = $2 THEN 0 WHEN username ILIKE $2 THEN 1 ELSE 2 END,
         display_name ASC LIMIT 10`,
        ['%' + q + '%', q + '%']);
      return res.json({ users: rows.map((r) => ({ ...mapUser(r), online: !!onlineUsers[r.username] })) });
    }
    const u = await getUser(req.query.username);
    if (!u) return res.status(404).json({ error: 'No user found with that exact username' });
    res.json({ user: { ...u, online: !!onlineUsers[u.username] } });
  } catch (e) { next(e); }
});
app.get('/api/users/:username', auth, async (req, res, next) => {
  try {
    const u = await getUser(req.params.username);
    if (!u) return res.status(404).json({ error: 'User not found' });
    res.json({ user: { ...u, online: !!onlineUsers[u.username] } });
  } catch (e) { next(e); }
});
app.patch('/api/users/:username', auth, async (req, res, next) => {
  try {
    const target = norm(req.params.username);
    const u = await getUser(target);
    if (!u) return res.status(404).json({ error: 'User not found' });
    if (req.user.username !== target && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'You can only edit your own profile' });
    }
    const { displayName, bio, avatarUrl, bannerUrl, themePref } = req.body || {};
    const theme = ['light', 'dark', 'system'].includes(themePref) ? themePref : null;
    await pool.query(
      `UPDATE users SET display_name = COALESCE(NULLIF($1,''), display_name),
        bio = COALESCE($2, bio), avatar_url = COALESCE($3, avatar_url),
        banner_url = COALESCE($6, banner_url),
        theme_pref = COALESCE($5, theme_pref)
        WHERE username=$4`,
      [displayName !== undefined ? String(displayName).trim().slice(0, 40) : null,
       bio !== undefined ? String(bio).slice(0, 200) : null,
       avatarUrl !== undefined ? String(avatarUrl).slice(0, 500) : null, target,
       theme,
       bannerUrl !== undefined ? String(bannerUrl).slice(0, 500) : null]);
    res.json({ user: await getUser(target) });
  } catch (e) { next(e); }
});

// ---------- V2: change your own username ----------
// Usernames are the key everywhere (chat_id 'a|b', read/delivered arrays,
// contacts, groups, statuses, calls), so a rename rewrites all of them in
// one transaction. The session token stays valid (sessions.username is
// updated too). V1 and V2 share the same users table, so a rename in V2
// shows in V1 as well, and vice versa. Admin + bot accounts cannot rename.
app.post('/api/users/me/username', auth, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const oldU = req.user.username;
    const newU = norm(req.body && req.body.username);
    if (oldU === ADMIN_USERNAME || oldU === 'a4chand-ai') {
      return res.status(403).json({ error: 'This account cannot change its username' });
    }
    if (!validUsername(newU)) return res.status(400).json({ error: 'Username must be 3-20 chars: letters, numbers, _ or .' });
    if (newU === oldU) return res.json({ user: req.user });
    const taken = await client.query('SELECT 1 FROM users WHERE username=$1', [newU]);
    if (taken.rows.length) return res.status(409).json({ error: 'Username already taken' });
    await client.query('BEGIN');
    try {
      // FKs point at users(username) with NO ACTION, so neither "users first"
      // nor "references first" works alone. Copy the user row to the new
      // name first, re-point every reference, then delete the old row.
      await client.query(
        `INSERT INTO users (username, display_name, password_hash, bio, avatar_url, banner_url, role, verified, approved, banned, created_at, last_seen, theme_pref)
         SELECT $1, display_name, password_hash, bio, avatar_url, banner_url, role, verified, approved, banned, created_at, last_seen, theme_pref
         FROM users WHERE username=$2`,
        [newU, oldU]);
      // chat_id 'a|b' -> replace + re-sort, so DM threads survive the rename.
      const { rows: chats } = await client.query(
        `SELECT id, chat_id FROM messages WHERE chat_id LIKE $1 OR chat_id LIKE $2`,
        ['%' + oldU + '%', '%' + oldU + '%']);
      for (const row of chats) {
        if (row.chat_id.startsWith('group:')) continue;
        const parts = row.chat_id.split('|').map((p) => (p === oldU ? newU : p)).sort();
        await client.query('UPDATE messages SET chat_id=$1 WHERE id=$2', [parts.join('|'), row.id]);
      }
      const arrCols = ['read_by', 'delivered_to', 'viewed_by', 'deleted_for'];
      for (const col of arrCols) {
        await client.query(`UPDATE messages SET ${col} = array_replace(${col}, $1, $2) WHERE $1 = ANY(${col})`, [oldU, newU]);
      }
      await client.query('UPDATE messages SET sender=$1 WHERE sender=$2', [newU, oldU]);
      await client.query('UPDATE sessions SET username=$1 WHERE username=$2', [newU, oldU]);
      await client.query('UPDATE contacts SET owner=$1 WHERE owner=$2', [newU, oldU]);
      await client.query('UPDATE contacts SET username=$1 WHERE username=$2', [newU, oldU]);
      await client.query('UPDATE groups SET created_by=$1 WHERE created_by=$2', [newU, oldU]);
      await client.query('UPDATE group_members SET username=$1 WHERE username=$2', [newU, oldU]);
      await client.query('UPDATE communities SET created_by=$1 WHERE created_by=$2', [newU, oldU]);
      await client.query('UPDATE community_members SET username=$1 WHERE username=$2', [newU, oldU]);
      await client.query(`UPDATE statuses SET username=$1 WHERE username=$2`, [newU, oldU]);
      await client.query(`UPDATE statuses SET viewers = array_replace(viewers, $1, $2) WHERE $1 = ANY(viewers)`, [oldU, newU]);
      await client.query('UPDATE calls SET username=$1 WHERE username=$2', [newU, oldU]);
      await client.query('UPDATE calls SET peer=$1 WHERE peer=$2', [newU, oldU]);
      await client.query('UPDATE push_subscriptions SET username=$1 WHERE username=$2', [newU, oldU]);
      await client.query('UPDATE channel_messages SET sender=$1 WHERE sender=$2', [newU, oldU]);
      await client.query('UPDATE channels SET created_by=$1 WHERE created_by=$2', [newU, oldU]);
      await client.query('DELETE FROM users WHERE username=$1', [oldU]);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; }
    if (onlineUsers[oldU]) { onlineUsers[newU] = onlineUsers[oldU]; delete onlineUsers[oldU]; }
    res.json({ user: await getUser(newU) });
  } catch (e) { next(e); } finally { client.release(); }
});

// ---------- uploads (server-side storage) ----------
app.post('/api/upload', auth, mediaUpload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file received' });
  const kind = req.file.mimetype.startsWith('image/') ? 'image' : 'video';
  res.json({ url: '/uploads/' + req.file.filename, kind, size: req.file.size });
});
app.post('/api/upload/avatar', auth, avatarUpload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file received' });
  res.json({ url: '/uploads/' + req.file.filename });
});

// ---------- V2: video trim + compress (ffmpeg) ----------
// POST { url, trimStart?, trimEnd?, quality? } — quality 'Compressed' makes a
// smaller-MB file (720p, CRF 28); 'Full HD' keeps the original untouched.
// Trim cuts the video to [trimStart, trimEnd] seconds. Runs ffmpeg on the
// server; on any failure the client keeps the original file (never a
// broken send). Only files this server stored under /uploads/ are accepted.
app.post('/api/media/process', auth, async (req, res, next) => {
  try {
    const { url, trimStart, trimEnd, quality } = req.body || {};
    if (!url || typeof url !== 'string' || !url.startsWith('/uploads/')) {
      return res.status(400).json({ error: 'Only uploaded /uploads/ files can be processed' });
    }
    const name = path.basename(url);
    if (name.includes('..') || !/^[\w\-.]+$/.test(name)) return res.status(400).json({ error: 'Bad file name' });
    const src = path.join(UPLOAD_DIR, name);
    if (!fs.existsSync(src)) return res.status(404).json({ error: 'File not found' });
    const start = Math.max(0, Number(trimStart) || 0);
    const end = Number(trimEnd) || 0;
    const compressed = quality === 'Compressed';
    if (!compressed && (!end || end <= start)) return res.json({ url, processed: false });
    const outName = uid() + path.extname(name).toLowerCase();
    const out = path.join(UPLOAD_DIR, outName);
    const args = ['-y'];
    if (start > 0) args.push('-ss', String(start));
    args.push('-i', src);
    if (end > start) args.push('-to', String(end - start));
    if (compressed) args.push('-vf', 'scale=-2:720', '-c:v', 'libx264', '-crf', '28', '-preset', 'veryfast', '-c:a', 'aac', '-b:a', '96k');
    else args.push('-c', 'copy');
    args.push(out);
    await new Promise((resolve, reject) => {
      const child = execFile('ffmpeg', args, { timeout: 120000 }, (err) => (err ? reject(err) : resolve()));
      child.on('error', reject);
    });
    const st = fs.statSync(out);
    res.json({ url: '/uploads/' + outName, processed: true, size: st.size });
  } catch (e) {
    // Never break the send: tell the client to keep the original.
    res.status(500).json({ error: 'Video processing failed — original kept', detail: String((e && e.message) || e).slice(0, 200) });
  }
});

// ---------- admin ----------
app.get('/api/admin/users', auth, adminOnly, async (req, res, next) => {
  try {
    const filter = req.query.status; // pending | approved | banned | all
    let where = '';
    if (filter === 'pending') where = "WHERE approved=FALSE AND banned=FALSE";
    else if (filter === 'approved') where = 'WHERE approved=TRUE';
    else if (filter === 'banned') where = 'WHERE banned=TRUE';
    const { rows } = await pool.query(`SELECT * FROM users ${where} ORDER BY created_at DESC`);
    res.json({ users: rows.map((r) => ({ ...mapUser(r), online: !!onlineUsers[r.username] })) });
  } catch (e) { next(e); }
});
app.post('/api/admin/users/:username/approve', auth, adminOnly, async (req, res, next) => {
  try {
    const u = await getUser(req.params.username);
    if (!u) return res.status(404).json({ error: 'User not found' });
    await pool.query('UPDATE users SET approved=TRUE WHERE username=$1', [u.username]);
    // automatic welcome message from the admin (customisable in the admin panel)
    const s = await getSettings();
    if (s.welcomeMessage) {
      const chatId = chatIdFor(ADMIN_USERNAME, u.username);
      const wid = uid();
      await pool.query(
        `INSERT INTO messages (id, chat_id, sender, type, text, media_url, gift, view_once, auto_reply, deleted_for_everyone, viewed_by, read_by, delivered_to, deleted_for, quality, muted, created_at)
         VALUES ($1,$2,$3,'text',$4,'','',FALSE,TRUE,FALSE,'{}',$5,'{}','{}','',FALSE,$6)`,
        [wid, chatId, ADMIN_USERNAME, String(s.welcomeMessage).slice(0, 1000), [ADMIN_USERNAME], now()]);
      io.to(u.username).emit('message:new', { message: {
        id: wid, chatId, from: ADMIN_USERNAME, type: 'text', text: String(s.welcomeMessage).slice(0, 1000),
        mediaUrl: '', gift: '', viewOnce: false, autoReply: true, deletedForEveryone: false,
        viewedBy: [], readBy: [ADMIN_USERNAME], deletedFor: [], createdAt: now(),
      } });
    }
    io.to(u.username).emit('approved', { by: req.user.username });
    res.json({ ok: true, user: { ...(await getUser(u.username)) } });
  } catch (e) { next(e); }
});
app.post('/api/admin/users/:username/ban', auth, adminOnly, async (req, res, next) => {
  try {
    const u = await getUser(req.params.username);
    if (!u) return res.status(404).json({ error: 'User not found' });
    if (u.role === 'admin') return res.status(400).json({ error: 'Cannot ban an admin' });
    await pool.query('UPDATE users SET banned=TRUE WHERE username=$1', [u.username]);
    await pool.query('DELETE FROM sessions WHERE username=$1', [u.username]);
    io.to(u.username).emit('banned', { by: req.user.username });
    res.json({ ok: true, user: await getUser(u.username) });
  } catch (e) { next(e); }
});
app.post('/api/admin/users/:username/unban', auth, adminOnly, async (req, res, next) => {
  try {
    const u = await getUser(req.params.username);
    if (!u) return res.status(404).json({ error: 'User not found' });
    await pool.query('UPDATE users SET banned=FALSE WHERE username=$1', [u.username]);
    res.json({ ok: true, user: await getUser(u.username) });
  } catch (e) { next(e); }
});
app.delete('/api/admin/users/:username', auth, adminOnly, async (req, res, next) => {
  try {
    const target = norm(req.params.username);
    const u = await getUser(target);
    if (!u) return res.status(404).json({ error: 'User not found' });
    if (u.role === 'admin') return res.status(400).json({ error: 'Cannot remove an admin' });
    await pool.query('DELETE FROM users WHERE username=$1', [target]);
    io.to(target).emit('removed', { by: req.user.username });
    res.json({ ok: true });
  } catch (e) { next(e); }
});
app.get('/api/admin/settings', auth, adminOnly, async (req, res, next) => {
  try {
    const s = await getSettings();
    const g = await getGeminiStatus();
    // The key itself is NEVER returned — only whether one is configured.
    res.json({ settings: { ...s, geminiConfigured: g.configured, geminiSource: g.source } });
  } catch (e) { next(e); }
});
app.post('/api/admin/settings', auth, adminOnly, async (req, res, next) => {
  try {
    if (typeof req.body.autoReply === 'string') {
      await pool.query(
        `INSERT INTO app_settings (key, value) VALUES ('autoReply', $1)
         ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`,
        [req.body.autoReply.slice(0, 1000)]);
    }
    if (typeof req.body.welcomeMessage === 'string') {
      await pool.query(
        `INSERT INTO app_settings (key, value) VALUES ('welcomeMessage', $1)
         ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`,
        [req.body.welcomeMessage.slice(0, 1000)]);
    }
    if (req.body.geminiApiKey !== undefined) await saveGeminiKey(req.body.geminiApiKey);
    const s = await getSettings();
    const g = await getGeminiStatus();
    res.json({ settings: { ...s, geminiConfigured: g.configured, geminiSource: g.source } });
  } catch (e) { next(e); }
});

// ---------- A4CHAND AI — admin-only key management (server-side only) ----------
// Any logged-in user may ask whether real AI is on (masked boolean only).
app.get('/api/ai/status', auth, async (req, res, next) => {
  try {
    const g = await getGeminiStatus();
    res.json({ configured: g.configured, model: g.model, lastError: g.lastError });
  } catch (e) { next(e); }
});
app.get('/api/admin/ai/status', auth, adminOnly, async (req, res, next) => {
  try { res.json(await getGeminiStatus()); } catch (e) { next(e); }
});
app.post('/api/admin/ai/key', auth, adminOnly, async (req, res, next) => {
  try {
    if (typeof req.body.geminiApiKey !== 'string') return res.status(400).json({ error: 'No key provided' });
    const saved = await saveGeminiKey(req.body.geminiApiKey);
    res.json({ ok: true, configured: saved.configured });
  } catch (e) { next(e); }
});
app.post('/api/admin/ai/test', auth, adminOnly, async (req, res, next) => {
  try {
    const g = await getGeminiStatus();
    if (!g.configured) return res.status(400).json({ ok: false, error: 'No Gemini API key configured yet. Paste a free key from Google AI Studio first.' });
    const reply = await callGemini('Reply with exactly this one word: ok',
      'You are a connectivity test. Reply with exactly the word the user asked for, nothing else.');
    res.json({ ok: true, reply });
  } catch (e) {
    // Never include the key or provider internals in the error — but DO
    // return the real reason + fix, so the admin can act on it.
    res.status(502).json({
      ok: false,
      error: 'Gemini test failed: ' + (e.message || 'request failed'),
      status: e.status != null ? e.status : null,
      reason: e.reason || null,
      detail: e.detail || null,
      fix: e.fix || 'Check the key in Google AI Studio — it may be wrong, revoked, or out of free quota.',
    });
  }
});

// ---------- contacts ----------
app.get('/api/contacts', auth, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT c.*, u.display_name, u.bio, u.avatar_url, u.role, u.verified, u.approved, u.banned, u.created_at, u.last_seen
       FROM contacts c LEFT JOIN users u ON u.username = c.username WHERE c.owner=$1 ORDER BY c.added_at DESC`,
      [req.user.username]);
    res.json({ contacts: rows.map((r) => ({
      owner: r.owner, username: r.username, displayName: r.display_name, addedAt: Number(r.added_at),
      user: r.username ? { ...mapUser({ ...r, display_name: r.display_name }), online: !!onlineUsers[r.username] } : null,
    })) });
  } catch (e) { next(e); }
});
app.post('/api/contacts', auth, async (req, res, next) => {
  try {
    const username = norm(req.body.username);
    const displayName = String(req.body.displayName || '').trim().slice(0, 40);
    const target = await getUser(username);
    if (!target) return res.status(404).json({ error: 'No user with that username' });
    if (username === req.user.username) return res.status(400).json({ error: 'You cannot add yourself' });
    const { rows } = await pool.query('SELECT * FROM contacts WHERE owner=$1 AND username=$2', [req.user.username, username]);
    if (rows[0]) {
      if (displayName) await pool.query('UPDATE contacts SET display_name=$1 WHERE owner=$2 AND username=$3', [displayName, req.user.username, username]);
      return res.json({ contact: { owner: req.user.username, username, displayName: displayName || rows[0].display_name }, already: true });
    }
    const name = displayName || target.displayName;
    await pool.query('INSERT INTO contacts (owner, username, display_name, added_at) VALUES ($1,$2,$3,$4)',
      [req.user.username, username, name, now()]);
    res.status(201).json({ contact: { owner: req.user.username, username, displayName: name } });
  } catch (e) { next(e); }
});
app.patch('/api/contacts/:username', auth, async (req, res, next) => {
  try {
    const name = String(req.body.displayName || '').trim().slice(0, 40);
    const { rowCount } = await pool.query('UPDATE contacts SET display_name=$1 WHERE owner=$2 AND username=$3',
      [name, req.user.username, norm(req.params.username)]);
    if (!rowCount) return res.status(404).json({ error: 'Contact not found' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});
app.delete('/api/contacts/:username', auth, async (req, res, next) => {
  try {
    const { rowCount } = await pool.query('DELETE FROM contacts WHERE owner=$1 AND username=$2',
      [req.user.username, norm(req.params.username)]);
    if (!rowCount) return res.status(404).json({ error: 'Contact not found' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ---------- A4CHAND AI — built-in assistant (no external key needed) ----------
const AI_USERNAME = 'a4chand-ai';
function aiReplyFor(rawText, fromName) {
  const text = String(rawText || '').trim();
  const t = text.toLowerCase();
  const urdu = /[\u0600-\u06FF]/.test(text) || /\b(kya|likho|batao|mujhe|meri|mera|kaise|karo|chahiye|shukriya|salam)\b/.test(t);
  const name = fromName ? ' ' + fromName : '';
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
  if (/(^|\b)(salam|aoa|assalam|hello|hi+|hey|good morning|good evening)\b/.test(t) || t.length < 6) {
    return urdu
      ? `Salam${name}! 👋 Main A4CHAND AI hoon — aapka built-in assistant.\n\nMain ye kar sakta hoon:\n✍️ Kisi message ka reply draft karna\n💬 Koi message likhna (birthday, sorry, thanks…)\n💡 Bio / status ke ideas\n😄 Joke sunana\n\nKoi message paste karo aur bolo “reply draft karo”, ya bas batao kya likhwana hai!`
      : `Hi${name}! 👋 I'm A4CHAND AI — your built-in assistant.\n\nI can:\n✍️ Draft a reply to any message\n💬 Write a message (birthday, sorry, thanks…)\n💡 Suggest bio / status ideas\n😄 Tell a joke\n\nPaste a message and say “draft a reply”, or just tell me what to write!`;
  }
  if (/\b(help|madad|kya kar sakte|what can you do|capabilit)/.test(t)) {
    return urdu
      ? `Ye sab kar sakta hoon:\n• “reply draft karo: [message]” — 3 reply options dunga\n• “birthday wish likho” / “sorry likho” / “thanks likho”\n• “bio ideas” ya “status ideas”\n• “joke sunao”\n• “time batao”\n\nBas likh do kya chahiye! ✨`
      : `Here's what I can do:\n• “draft a reply: [message]” — I'll give you 3 reply options\n• “write a birthday wish” / “write a sorry” / “write a thanks”\n• “bio ideas” or “status ideas”\n• “tell me a joke”\n• “what's the time?”\n\nJust tell me what you need! ✨`;
  }
  if (/\b(birthday|janam din|sal girah)\b/.test(t)) {
    return urdu
      ? `🎂 Birthday wishes — koi ek pick kar lo:\n\n1. “Happy Birthday! 🎉 Allah aapko lambi zindagi aur har khushi de. Have a great day!”\n2. “Janam din mubarak! 🎂 Aapka saal khushiyon se bhara ho!”\n3. “Happy Birthday! 🥳 Cake khao, enjoy karo — aaj aapka din hai!”`
      : `🎂 Birthday wishes — pick one:\n\n1. “Happy Birthday! 🎉 Wishing you health, happiness and a year full of good moments!”\n2. “Happy Birthday! 🥳 Eat cake, enjoy your day — it's all yours!”\n3. “Happy Birthday! 🎂 May this year bring you everything you're hoping for!”`;
  }
  if (/\b(sorry|maafi|maaf|apolog)/.test(t)) {
    return urdu
      ? `🙏 Sorry messages:\n\n1. “Sorry yaar, meri ghalti thi. Aap naraaz na hon — main theek kar dunga.”\n2. “I’m really sorry. Mujhe aapki baat samajhni chahiye thi.”\n3. “Maaf kar do, dil se sorry. Agli dafa aisa nahi hoga.”`
      : `🙏 Sorry messages:\n\n1. “I'm really sorry — that was my mistake, and I'll make it right.”\n2. “I owe you an apology. I should have listened better.”\n3. “Sorry about that. I value you, and it won't happen again.”`;
  }
  if (/\b(thanks|thank you|shukriya)\b/.test(t)) {
    return urdu
      ? `💛 Thanks messages:\n\n1. “Bohat shukriya! Aapki madad ka main hamesha shukr-guzar rahunga.”\n2. “Thank you so much! Aap ke baghair ye mumkin nahi tha.”\n3. “Shukriya! Aap hamesha mere liye hote ho. 🙏”`
      : `💛 Thanks messages:\n\n1. “Thank you so much — I really appreciate your help!”\n2. “Thanks a lot! I couldn't have done it without you.”\n3. “Thank you! You always come through. 🙏”`;
  }
  if (/\b(congrat|mubarak|congratulations)\b/.test(t)) {
    return `🎉 “Congratulations! So happy for you — you truly deserve this. Wishing you even more success ahead!”\n\nYa chhota sa: “Mubarak! 🎉 Bohat khushi hui — well done!”`;
  }
  if (/\bbio\b/.test(t)) {
    return `💡 Bio ideas — pick one:\n\n• “Chasing dreams, one day at a time. ✨”\n• “Simple living, big thinking. 🌙”\n• “Here to create, connect and grow. 🚀”\n• “Less talk, more action. 💪”\n• “Smile more, worry less. 😊”`;
  }
  if (/\bstatus\b/.test(t)) {
    return `💡 Status ideas:\n\n• “Good vibes only. ✨”\n• “Busy making memories. 📸”\n• “Today is a good day to have a good day. ☀️”\n• “Working on something big. Stay tuned. 🚀”\n• “Alhamdulillah for everything. 🤲”`;
  }
  if (/\bjoke\b/.test(t)) {
    return pick([
      `😄 Why did the phone go to school? Because it wanted to be smarter! 📱`,
      `😄 I told my computer I needed a break… now it won't stop sending me KitKat ads! 💻`,
      `😄 Why don't scientists trust atoms? Because they make up everything! ⚛️`,
    ]);
  }
  if (/\btime\b/.test(t) || /time batao/.test(t)) {
    const now = new Date();
    const pkt = now.toLocaleTimeString('en-GB', { timeZone: 'Asia/Karachi', hour: '2-digit', minute: '2-digit' });
    return `🕐 Abhi Pakistan time: ${pkt} (PKT).`;
  }
  if (/\b(who are you|tum kaun|tum kon|what are you)\b/.test(t)) {
    return `Main A4CHAND AI hoon ✨ — A4CHAND app ka built-in assistant. Main replies draft karta hoon, messages likhta hoon, bio/status ideas deta hoon — aur sab kuch app ke andar hi, bina kisi key ke.`;
  }
  const draftMatch = text.match(/draft[^:]*:?\s*(.+)/i) || text.match(/reply[^:]*:?\s*(.+)/i);
  if (/\b(draft|reply)\b/.test(t) && draftMatch && draftMatch[1].length > 2) {
    const q = draftMatch[1].trim().slice(0, 200);
    return urdu
      ? `✍️ “${q}” ke liye reply drafts:\n\n1. Short: “Theek hai, samajh gaya. 👍”\n2. Friendly: “Haan bilkul! Aap sahi keh rahe ho. 😊”\n3. Polite: “Shukriya batane ke liye, main dekh leta hoon.”\n\nKoi aur style chahiye to bolo — funny, formal ya short?`
      : `✍️ Reply drafts for “${q}”:\n\n1. Short: “Got it, thanks! 👍”\n2. Friendly: “Haha, totally agree! 😊”\n3. Polite: “Thanks for letting me know — I'll look into it.”\n\nWant another style? Say funny, formal or shorter.`;
  }
  const writeMatch = text.match(/(write|likho)\s+(a\s+)?(.+)/i);
  if (writeMatch && writeMatch[3].length > 2) {
    const topic = writeMatch[3].trim().slice(0, 120);
    return urdu
      ? `✍️ “${topic}” par message draft:\n\n“Salam! Main ${topic} ke baare mein baat karna chahta hoon. Aapka kya khayal hai? 😊”\n\nAur detail do (kis ko bhejna hai, kya kehna hai) to main behtar draft likh dunga!`
      : `✍️ Draft about “${topic}”:\n\n“Hi! I wanted to talk about ${topic}. What do you think? 😊”\n\nGive me a bit more detail (who it's for, what you want to say) and I'll write a better one!`;
  }
  return urdu
    ? `Samajh gaya! ✨ Main is mein madad kar sakta hoon:\n\n• Kisi message ka reply chahiye? Message paste karo + “reply draft karo” likho.\n• Koi message likhwana hai? “likho: [topic]” likho.\n• “bio ideas”, “status ideas” ya “joke sunao” bhi try karo!\n\nKya likhwana hai?`
    : `Got it! ✨ Here's how I can help:\n\n• Need a reply? Paste the message + write “draft a reply”.\n• Want me to write something? Write “write: [topic]”.\n• Try “bio ideas”, “status ideas” or “tell me a joke”!\n\nWhat would you like me to write?`;
}
// ---------- A4CHAND AI — real AI (Google Gemini, server-side only) ----------
// The Gemini key lives ONLY on the server: env GEMINI_API_KEY, or the
// admin-only app_settings row 'geminiApiKey'. It is NEVER sent to any
// client, NEVER written into public/*.js, and NEVER logged. Clients only
// ever see { configured: true/false }.
// GEMINI_API_BASE_URL exists so tests can point at a local mock instead of
// Google; in production it defaults to the real Gemini endpoint.
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
const GEMINI_API_BASE_URL = process.env.GEMINI_API_BASE_URL
  || `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
const AI_SYSTEM_PROMPT = `You are A4CHAND AI, the helpful built-in assistant inside the A4CHAND chat app.
Reply in the SAME language the user writes in (Roman Urdu, Urdu script, or English) and keep replies concise and useful.
You draft message replies, write birthday / sorry / thanks messages, suggest bio and status ideas, and help plan video edits.
If the user shares a file name/type or a Google Drive link, you CANNOT open, download, play or edit that file, and you CANNOT render or edit video yourself — say so plainly in one line, then give a concrete plan instead: a cut list with timestamps, caption options, and hashtags.
Never claim you opened a link, watched a video, or edited a file. Never ask the user for passwords or API keys.`;

async function getGeminiKey() {
  if (process.env.GEMINI_API_KEY) return { key: process.env.GEMINI_API_KEY, source: 'env' };
  try {
    const { rows } = await pool.query("SELECT value FROM app_settings WHERE key='geminiApiKey'");
    if (rows[0] && rows[0].value) return { key: rows[0].value, source: 'settings' };
  } catch (e) { /* no key stored yet */ }
  return { key: null, source: 'none' };
}
async function getGeminiStatus() {
  const { source } = await getGeminiKey();
  // lastError is safe to show (status + Google's message + fix, never the key).
  return { configured: source !== 'none', source, model: GEMINI_MODEL, lastError: lastGeminiError };
}
async function saveGeminiKey(key) {
  const k = String(key || '').trim().slice(0, 200);
  if (!k) {
    await pool.query("DELETE FROM app_settings WHERE key='geminiApiKey'");
    return { configured: false };
  }
  await pool.query(
    `INSERT INTO app_settings (key, value) VALUES ('geminiApiKey', $1)
     ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [k]);
  return { configured: true };
}
// Last Gemini failure, kept in memory so the app can SHOW the real reason
// instead of failing silently. Safe to expose: HTTP status + Google's
// message + the fix — never the key.
let lastGeminiError = null; // { at, status, reason, message, fix } | null
async function safeJsonBody(res) {
  try {
    const t = await res.text();
    if (!t) return null;
    try { return JSON.parse(t); } catch (e) { return { error: { message: t.slice(0, 300) } }; }
  } catch (e) { return null; }
}
// Turn a Gemini HTTP error into a plain-language diagnosis + the fix.
// Google's most common 403 is SERVICE_DISABLED: the key is fine, but the
// Generative Language API was never enabled in that Cloud project.
function diagnoseGeminiError(status, errBody) {
  const gerr = (errBody && errBody.error) || {};
  const message = String(gerr.message || '').slice(0, 300);
  const details = Array.isArray(gerr.details) ? gerr.details : [];
  const reason = (details[0] && details[0].reason) || gerr.status || '';
  const lower = message.toLowerCase();
  if (reason === 'SERVICE_DISABLED' || /has not been used.*before or it is disabled|is disabled/.test(lower)) {
    return { reason: 'SERVICE_DISABLED', message,
      fix: 'Generative Language API is OFF in this Google Cloud project. Enable it: open console.cloud.google.com/apis/library/generativelanguage.googleapis.com, click Enable, wait a minute, then tap Test key again.' };
  }
  if (status === 400 || reason === 'API_KEY_INVALID' || /api key not valid|api_key_invalid/.test(lower)) {
    return { reason: reason || 'API_KEY_INVALID', message,
      fix: 'This API key is wrong, deleted or revoked. In Google AI Studio create a NEW key (Create API key) and paste it in the Admin panel → Save key.' };
  }
  if (status === 403) {
    if (/ip address|ip restriction|referer|referrer|restriction/.test(lower)) {
      return { reason: 'KEY_RESTRICTED', message,
        fix: 'This key has IP / website restrictions that block the server. In Google Cloud Console → APIs & Services → Credentials, open the key and remove the restrictions — or make a fresh unrestricted key in AI Studio.' };
    }
    return { reason: 'PERMISSION_DENIED', message,
      fix: 'Gemini refused this key (403). Check in AI Studio that the key belongs to a project with the Generative Language API enabled and that the key has no restrictions. If unsure, create a fresh key in AI Studio.' };
  }
  if (status === 429) {
    return { reason: 'QUOTA_EXCEEDED', message,
      fix: 'Free Gemini quota is used up for now. Wait a while and try again, or enable billing on the Google Cloud project.' };
  }
  if (status === 404) {
    return { reason: 'MODEL_NOT_FOUND', message,
      fix: 'This Gemini model is not available for this key/project. The app already retries with gemini-1.5-flash — if that also fails, create a fresh key in AI Studio.' };
  }
  return { reason: reason || null, message: message || ('Gemini request failed (' + status + ')'),
    fix: 'Gemini returned HTTP ' + status + '. Tap Test key again; if it keeps failing, create a fresh key in AI Studio.' };
}
// One Gemini call. Returns the reply text, or null when no key is configured.
// Throws on API failure — the error carries status + reason + detail + fix
// (never the key), and the failure is recorded in lastGeminiError so the
// app can show it in Settings / Admin instead of failing silently.
async function callGemini(userText, systemInstruction) {
  const { key } = await getGeminiKey();
  if (!key) return null;
  const payload = {
    systemInstruction: { parts: [{ text: systemInstruction || AI_SYSTEM_PROMPT }] },
    contents: [{ role: 'user', parts: [{ text: userText }] }],
    generationConfig: { temperature: 0.7, maxOutputTokens: 1024 },
  };
  // Candidate endpoints: the configured model first, then gemini-1.5-flash
  // once if the first model answers 404 (model not available for this key).
  const urls = [GEMINI_API_BASE_URL];
  const fallbackUrl = GEMINI_API_BASE_URL.replace('gemini-2.0-flash', 'gemini-1.5-flash');
  if (fallbackUrl !== GEMINI_API_BASE_URL) urls.push(fallbackUrl);
  let lastErr = null;
  for (let i = 0; i < urls.length; i++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      const res = await fetch(urls[i] + '?key=' + encodeURIComponent(key), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!res.ok) {
        const diag = diagnoseGeminiError(res.status, await safeJsonBody(res));
        const err = new Error('Gemini request failed (' + res.status + ')');
        err.status = res.status; err.reason = diag.reason; err.detail = diag.message; err.fix = diag.fix;
        lastErr = err;
        if (res.status === 404 && i === 0 && urls.length > 1) continue; // try the older model
        throw err;
      }
      const data = await res.json();
      const text = (data && data.candidates && data.candidates[0] && data.candidates[0].content
        && data.candidates[0].content.parts || [])
        .map((p) => p.text || '').join('').trim();
      if (!text) {
        const e2 = new Error('Gemini returned an empty reply');
        e2.status = 200; e2.fix = 'Gemini answered but with no text. Try again or rephrase the message.';
        throw e2;
      }
      lastGeminiError = null;
      return text;
    } catch (e) {
      if (e.name === 'AbortError') {
        lastErr = Object.assign(new Error('Gemini request timed out (30s)'),
          { status: 0, fix: 'The Gemini service was slow or unreachable. Check the network and tap Test key again.' });
        break;
      }
      lastErr = e;
      if (e.status === 404 && i === 0 && urls.length > 1) continue;
      break;
    } finally { clearTimeout(timer); }
  }
  if (lastErr) {
    lastGeminiError = {
      at: now(), status: lastErr.status != null ? lastErr.status : null,
      reason: lastErr.reason || null,
      message: String(lastErr.detail || lastErr.message || 'request failed').slice(0, 300),
      fix: lastErr.fix || null,
    };
    throw lastErr;
  }
  throw new Error('Gemini request failed');
}
// Build the user prompt for an AI-chat message, with attachment / Drive-link
// context. Files are described by name + type only — the model never receives
// file bytes and cannot open links, so the prompt says so up front.
function buildAiChatPrompt({ text, type, mediaUrl, from, historyText }) {
  const parts = [];
  if (historyText) parts.push('Recent chat (oldest first):\n' + historyText);
  const driveLinks = String(text || '').match(/https?:\/\/[^\s]*(drive\.google\.com|docs\.google\.com)[^\s]*/gi) || [];
  if (type && type !== 'text') {
    const fileName = String(mediaUrl || '').split('/').pop() || type;
    parts.push(`[Attachment: a ${type} file named "${fileName}". You cannot open, play or edit this file — describe what you would need, then give a plan for it.]`);
  }
  if (driveLinks.length) {
    parts.push(`[The user shared this Google Drive link: ${driveLinks[0]}. You cannot open or download it. Give a concrete plan for what they want done with it instead of claiming you opened it.]`);
  }
  parts.push(`${from || 'User'}: ${text || '(sent an attachment with no caption)'}`);
  return parts.join('\n\n');
}
async function callGeminiForChat({ text, type, mediaUrl, from, historyText }) {
  const { key } = await getGeminiKey();
  if (!key) return null;
  return callGemini(buildAiChatPrompt({ text, type, mediaUrl, from, historyText }), AI_SYSTEM_PROMPT);
}
async function maybeAiReply(chatId, from, recipients, message) {
  if (groupIdUnused(chatId) || !recipients.includes(AI_USERNAME) || from === AI_USERNAME) return;
  const msg = typeof message === 'string' ? { text: message, type: 'text', mediaUrl: '' } : (message || {});
  const text = String(msg.text || '').trim();
  // Recent chat history so the real AI can answer in context (last 8 messages).
  let historyText = '';
  try {
    const { rows } = await pool.query(
      'SELECT sender, text, type FROM messages WHERE chat_id=$1 ORDER BY created_at DESC LIMIT 8', [chatId]);
    historyText = rows.reverse()
      .filter((r) => r.text)
      .map((r) => `${r.sender === AI_USERNAME ? 'A4CHAND AI' : r.sender}: ${String(r.text).slice(0, 300)}`)
      .join('\n');
  } catch (e) { /* history is best-effort; the reply still works without it */ }
  let replyText = null;
  try {
    replyText = await callGeminiForChat({ text, type: msg.type || 'text', mediaUrl: msg.mediaUrl || '', from, historyText });
  } catch (e) {
    // Real AI failed (bad key, quota, network) — fall back to built-in replies.
    // err.message carries only an HTTP status, never the key.
    console.error('[ai] Gemini failed, using built-in fallback:', e.message);
    replyText = null;
  }
  if (!replyText) replyText = aiReplyFor(text, from);
  const auto = {
    id: uid(), chatId, from: AI_USERNAME, type: 'text', text: replyText,
    mediaUrl: '', gift: '', viewOnce: false, autoReply: false,
    deletedForEveryone: false, viewedBy: [], readBy: [AI_USERNAME], deletedFor: [],
    quality: '', muted: false, createdAt: now(),
    replyTo: '', replyFrom: '', replyText: '', reactions: {}, edited: false,
  };
  await pool.query(
    `INSERT INTO messages (id, chat_id, sender, type, text, media_url, gift, view_once, auto_reply, deleted_for_everyone, viewed_by, read_by, delivered_to, deleted_for, quality, muted, created_at, reply_to, reply_from, reply_text, reactions, edited)
     VALUES ($1,$2,$3,'text',$4,'','',FALSE,FALSE,FALSE,'{}',$5,$6,'{}','',FALSE,$7,'','','','{}',FALSE)`,
    [auto.id, auto.chatId, AI_USERNAME, auto.text, [AI_USERNAME], [from], auto.createdAt]);
  io.to(from).emit('message:new', { message: auto });
}
function groupIdUnused(chatId) { return chatId.startsWith('group:'); }

// ---------- messages ----------
async function canAccessChat(chatId, me) {
  if (chatId.startsWith('group:')) {
    const { rows } = await pool.query('SELECT 1 FROM group_members WHERE group_id=$1 AND username=$2', [chatId.slice(6), me]);
    return !!rows[0];
  }
  const [a, b] = chatId.split('|');
  return a === me || b === me;
}
app.get('/api/messages/:chatId', auth, async (req, res, next) => {
  try {
    const chatId = decodeURIComponent(req.params.chatId);
    if (!(await canAccessChat(chatId, req.user.username))) return res.status(403).json({ error: 'No access to this chat' });
    // mark as DELIVERED (I am online now) + READ, then tell senders live
    const { rows: newly } = await pool.query(
      `SELECT id, sender FROM messages WHERE chat_id=$1 AND sender <> $2
       AND (NOT ($2 = ANY(delivered_to)) OR NOT ($2 = ANY(read_by)))`,
      [chatId, req.user.username]);
    await pool.query(
      `UPDATE messages SET delivered_to = array_append(delivered_to, $2)
       WHERE chat_id=$1 AND sender <> $2 AND NOT ($2 = ANY(delivered_to))`,
      [chatId, req.user.username]);
    await pool.query(
      `UPDATE messages SET read_by = array_append(read_by, $2)
       WHERE chat_id=$1 AND sender <> $2 AND NOT ($2 = ANY(read_by))`,
      [chatId, req.user.username]);
    const senders = [...new Set(newly.map((r) => r.sender).filter(Boolean))];
    senders.forEach((snd) => {
      io.to(snd).emit('message:delivered', { chatId, by: req.user.username });
      io.to(snd).emit('message:read', { chatId, by: req.user.username });
    });
    const { rows } = await pool.query(
      'SELECT * FROM messages WHERE chat_id=$1 AND NOT ($2 = ANY(deleted_for)) ORDER BY created_at ASC',
      [chatId, req.user.username]);
    res.json({ messages: rows.map(mapMsg) });
  } catch (e) { next(e); }
});

app.post('/api/messages', auth, async (req, res, next) => {
  try {
    const { to, groupId, type, text, mediaUrl, gift, viewOnce, quality, muted, replyTo, replyFrom, replyText } = req.body || {};
    const from = req.user.username;
    let chatId, recipients = [];
    if (groupId) {
      const g = await getGroup(groupId);
      if (!g) return res.status(404).json({ error: 'Group not found' });
      if (!g.members.includes(from)) return res.status(403).json({ error: 'You are not a member of this group' });
      chatId = 'group:' + g.id;
      recipients = g.members.filter((m) => m !== from);
    } else {
      const peer = norm(to);
      const peerUser = await getUser(peer);
      if (!peerUser) return res.status(404).json({ error: 'Recipient not found' });
      if (peer === from) return res.status(400).json({ error: 'You cannot message yourself' });
      chatId = chatIdFor(from, peer);
      recipients = [peer];
    }
    const mtype = ['text', 'image', 'video', 'gift', 'audio'].includes(type) ? type : 'text';
    if (mtype === 'text' && !String(text || '').trim()) return res.status(400).json({ error: 'Message text is empty' });
    if ((mtype === 'image' || mtype === 'video' || mtype === 'audio') && !mediaUrl) return res.status(400).json({ error: 'No media attached' });
    // Ticks: delivered at send-time ONLY if the recipient is online right now.
    // Offline recipient => single grey tick until they come online / open the chat.
    const deliveredTo = recipients.filter((r) => onlineUsers[r]);
    const m = {
      id: uid(), chatId, from, type: mtype,
      text: mtype === 'text' ? String(text).slice(0, 4000) : String(text || '').slice(0, 500),
      mediaUrl: mediaUrl || '', gift: gift || '',
      viewOnce: !!viewOnce && (mtype === 'image' || mtype === 'video'),
      autoReply: false, deletedForEveryone: false,
      viewedBy: [], readBy: [from], deliveredTo, deletedFor: [],
      quality: ['Full HD', 'Standard', 'Data saver'].includes(quality) ? quality : '',
      muted: !!muted, createdAt: now(),
      replyTo: replyTo || '', replyFrom: replyFrom || '', replyText: String(replyText || '').slice(0, 500),
      reactions: {}, edited: false,
    };
    await pool.query(
      `INSERT INTO messages (id, chat_id, sender, type, text, media_url, gift, view_once, auto_reply, deleted_for_everyone, viewed_by, read_by, delivered_to, deleted_for, quality, muted, created_at, reply_to, reply_from, reply_text, reactions, edited)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,'{}',FALSE)`,
      [m.id, m.chatId, m.from, m.type, m.text, m.mediaUrl, m.gift, m.viewOnce, false, false, [], [from], deliveredTo, [], m.quality, m.muted, m.createdAt, m.replyTo, m.replyFrom, m.replyText]);
    recipients.forEach((r) => io.to(r).emit('message:new', { message: m }));
    // Notification fan-out: 1:1 -> ONLY the recipient; group -> ONLY the
    // group members (sender excluded, actor never notified). Persisted, so
    // an offline recipient gets it from /api/notifications/pending when
    // their net comes back. Admin sending to a user / group follows the
    // same rule (recipient(s) only).
    await createNotifications(recipients, {
      actor: from, actorName: req.user.displayName || from,
      section: groupId ? 'group' : 'chat', kind: 'message',
      title: req.user.displayName || from,
      body: mtype === 'text' ? m.text.slice(0, 200)
        : (mtype === 'image' ? '📷 Photo' : mtype === 'video' ? '🎥 Video' : mtype === 'audio' ? '🎤 Voice message' : '🎁 Gift'),
      itemName: groupId ? ((await getGroup(groupId)) || {}).name || '' : (req.user.displayName || from),
      refId: m.id, dedupeKey: 'msg:' + m.id,
    });
    // V2: offline recipient + FCM configured -> push now (even with the app fully closed).
    recipients.filter((r) => !onlineUsers[r]).forEach((r) => {
      sendFcm(r, {
        title: req.user.displayName || from,
        body: mtype === 'text' ? m.text.slice(0, 200) : (mtype === 'image' ? '📷 Photo' : mtype === 'video' ? '🎥 Video' : mtype === 'audio' ? '🎤 Voice message' : '🎁 Gift'),
        data: { type: 'message', chatId, from },
      }).catch(() => {});
    });
    if (deliveredTo.length) io.to(from).emit('message:delivered', { chatId, by: deliveredTo[0], messageId: m.id });
    io.to(from).emit('message:sent', { message: m });
    // ---- admin auto-reply: anyone messaging A4CHAND gets an instant reply ----
    if (!groupId && recipients[0] === ADMIN_USERNAME && from !== ADMIN_USERNAME) {
      const s = await getSettings();
      if (s.autoReply) {
        const auto = {
          id: uid(), chatId, from: ADMIN_USERNAME, type: 'text',
          text: String(s.autoReply).slice(0, 1000),
          mediaUrl: '', gift: '', viewOnce: false, autoReply: true,
          deletedForEveryone: false, viewedBy: [], readBy: [ADMIN_USERNAME], deletedFor: [], createdAt: now(),
        };
        await pool.query(
          `INSERT INTO messages (id, chat_id, sender, type, text, media_url, gift, view_once, auto_reply, deleted_for_everyone, viewed_by, read_by, delivered_to, deleted_for, quality, muted, created_at)
           VALUES ($1,$2,$3,'text',$4,'','',FALSE,TRUE,FALSE,'{}',$5,'{}','{}','',FALSE,$6)`,
          [auto.id, auto.chatId, ADMIN_USERNAME, auto.text, [ADMIN_USERNAME], auto.createdAt]);
        io.to(from).emit('message:new', { message: auto });
      }
    }
    // ---- A4CHAND AI: anyone messaging the bot gets an instant reply ----
    // Pass the whole message (text + attachment type/url) so the AI can
    // plan around files and Drive links. Falls back to built-in replies.
    if (!groupId) await maybeAiReply(chatId, from, recipients, m);
    res.status(201).json({ message: m });
  } catch (e) { next(e); }
});

// view-once: recipient opens it -> file deleted from the server, sender notified
app.post('/api/messages/:id/viewed', auth, async (req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT * FROM messages WHERE id=$1', [req.params.id]);
    const m = mapMsg(rows[0]);
    if (!m) return res.status(404).json({ error: 'Message not found' });
    if (!m.viewOnce) return res.status(400).json({ error: 'Not a view-once message' });
    if (m.from === req.user.username) return res.status(400).json({ error: 'Sender cannot open their own view-once message' });
    if (!m.viewedBy.includes(req.user.username)) {
      deleteMediaFile(m.mediaUrl);
      await pool.query(
        `UPDATE messages SET viewed_by = array_append(viewed_by, $2), media_url='' WHERE id=$1`,
        [m.id, req.user.username]);
      io.to(m.from).emit('message:viewed', { id: m.id, by: req.user.username });
    }
    const fresh = await pool.query('SELECT * FROM messages WHERE id=$1', [req.params.id]);
    res.json({ ok: true, message: mapMsg(fresh.rows[0]) });
  } catch (e) { next(e); }
});

app.post('/api/messages/:id/delete', auth, async (req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT * FROM messages WHERE id=$1', [req.params.id]);
    const m = mapMsg(rows[0]);
    if (!m) return res.status(404).json({ error: 'Message not found' });
    const mode = req.body.mode; // 'me' | 'everyone'
    const me = req.user.username;
    if (mode === 'everyone') {
      if (m.from !== me) return res.status(403).json({ error: 'Only the sender can delete for everyone' });
      deleteMediaFile(m.mediaUrl);
      await pool.query(
        `UPDATE messages SET deleted_for_everyone=TRUE, text='', gift='', media_url='' WHERE id=$1`, [m.id]);
      let targets;
      if (m.chatId.startsWith('group:')) {
        const g = await getGroup(m.chatId.slice(6));
        targets = g ? g.members : [];
      } else targets = [otherParty(m.chatId, me)];
      targets.forEach((t) => io.to(t).emit('message:deleted', { id: m.id, mode: 'everyone' }));
      const fresh = await pool.query('SELECT * FROM messages WHERE id=$1', [req.params.id]);
      return res.json({ ok: true, message: mapMsg(fresh.rows[0]) });
    }
    await pool.query(
      `UPDATE messages SET deleted_for = array_append(deleted_for, $2) WHERE id=$1 AND NOT ($2 = ANY(deleted_for))`,
      [m.id, me]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ---------- reactions / edit (v3) ----------
app.post('/api/messages/:id/react', auth, async (req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT * FROM messages WHERE id=$1', [req.params.id]);
    const m = mapMsg(rows[0]);
    if (!m) return res.status(404).json({ error: 'Message not found' });
    if (!(await canAccessChat(m.chatId, req.user.username))) return res.status(403).json({ error: 'No access to this chat' });
    const emoji = String((req.body || {}).emoji || '').slice(0, 8);
    if (!emoji) return res.status(400).json({ error: 'No emoji' });
    const reactions = { ...(m.reactions || {}) };
    if (reactions[req.user.username] === emoji) delete reactions[req.user.username];
    else reactions[req.user.username] = emoji;
    await pool.query('UPDATE messages SET reactions=$2 WHERE id=$1', [m.id, JSON.stringify(reactions)]);
    const fresh = await pool.query('SELECT * FROM messages WHERE id=$1', [req.params.id]);
    const out = mapMsg(fresh.rows[0]);
    const targets = m.chatId.startsWith('group:')
      ? (await getGroup(m.chatId.slice(6)) || { members: [] }).members
      : [otherParty(m.chatId, req.user.username), req.user.username];
    targets.forEach((t) => io.to(t).emit('message:reacted', { message: out }));
    res.json({ ok: true, message: out });
  } catch (e) { next(e); }
});

app.post('/api/messages/:id/edit', auth, async (req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT * FROM messages WHERE id=$1', [req.params.id]);
    const m = mapMsg(rows[0]);
    if (!m) return res.status(404).json({ error: 'Message not found' });
    if (m.from !== req.user.username) return res.status(403).json({ error: 'Only the sender can edit' });
    if (m.type !== 'text' || m.deletedForEveryone) return res.status(400).json({ error: 'Only your own text messages can be edited' });
    const text = String((req.body || {}).text || '').trim().slice(0, 4000);
    if (!text) return res.status(400).json({ error: 'Message text is empty' });
    await pool.query('UPDATE messages SET text=$2, edited=TRUE WHERE id=$1', [m.id, text]);
    const fresh = await pool.query('SELECT * FROM messages WHERE id=$1', [req.params.id]);
    const out = mapMsg(fresh.rows[0]);
    const targets = m.chatId.startsWith('group:')
      ? (await getGroup(m.chatId.slice(6)) || { members: [] }).members
      : [otherParty(m.chatId, req.user.username), req.user.username];
    targets.forEach((t) => io.to(t).emit('message:edited', { message: out }));
    res.json({ ok: true, message: out });
  } catch (e) { next(e); }
});

// ---------- call history (v3) ----------
app.get('/api/calls', auth, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      'SELECT * FROM calls WHERE username=$1 ORDER BY created_at DESC LIMIT 100', [req.user.username]);
    res.json({ calls: rows.map((r) => ({
      id: r.id, peer: r.peer, kind: r.kind, direction: r.direction, status: r.status,
      durationSec: r.duration_sec, createdAt: Number(r.created_at),
    })) });
  } catch (e) { next(e); }
});
app.post('/api/calls', auth, async (req, res, next) => {
  try {
    const b = req.body || {};
    const peer = norm(b.peer);
    if (!peer || peer === req.user.username) return res.status(400).json({ error: 'Invalid peer' });
    if (!(await getUser(peer))) return res.status(404).json({ error: 'User not found' });
    const kind = b.kind === 'video' ? 'video' : 'voice';
    const direction = b.direction === 'incoming' ? 'incoming' : 'outgoing';
    const status = ['completed', 'missed', 'declined'].includes(b.status) ? b.status : 'completed';
    const durationSec = Math.max(0, parseInt(b.durationSec, 10) || 0);
    const id = uid();
    await pool.query(
      'INSERT INTO calls (id, username, peer, kind, direction, status, duration_sec, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [id, req.user.username, peer, kind, direction, status, durationSec, now()]);
    res.status(201).json({ ok: true, id });
  } catch (e) { next(e); }
});

// ---------- chat list (1:1 + groups) — always fresh from the DB ----------
app.get('/api/chats', auth, async (req, res, next) => {
  try {
    const me = req.user.username;
    const out = [];
    const dmRows = await pool.query(
      `SELECT DISTINCT chat_id FROM messages
       WHERE chat_id NOT LIKE 'group:%' AND (split_part(chat_id,'|',1)=$1 OR split_part(chat_id,'|',2)=$1)`,
      [me]);
    for (const { chat_id } of dmRows.rows) {
      const peer = otherParty(chat_id, me);
      const peerUser = await getUser(peer);
      out.push({ kind: 'dm', chatId: chat_id, peer, user: peerUser ? { ...peerUser, online: !!onlineUsers[peer] } : null });
    }
    const { rows: contactRows } = await pool.query('SELECT username FROM contacts WHERE owner=$1', [me]);
    for (const c of contactRows) {
      const cid = chatIdFor(me, c.username);
      if (!out.some((o) => o.chatId === cid)) {
        const u = await getUser(c.username);
        out.push({ kind: 'dm', chatId: cid, peer: c.username, user: u ? { ...u, online: !!onlineUsers[c.username] } : null });
      }
    }
    const { rows: gRows } = await pool.query(
      `SELECT g.* FROM groups g JOIN group_members gm ON gm.group_id=g.id WHERE gm.username=$1`, [me]);
    for (const g of gRows) {
      const full = await getGroup(g.id);
      out.push({ kind: 'group', chatId: 'group:' + g.id, group: { id: g.id, name: g.name, avatarUrl: g.avatar_url || '', members: full.members, communityId: g.community_id } });
    }
    for (const c of out) {
      const { rows } = await pool.query(
        `SELECT * FROM messages WHERE chat_id=$1 AND NOT ($2 = ANY(deleted_for)) ORDER BY created_at DESC LIMIT 1`,
        [c.chatId, me]);
      const last = mapMsg(rows[0]);
      const unread = await pool.query(
        `SELECT COUNT(*)::int AS n FROM messages WHERE chat_id=$1 AND sender <> $2 AND NOT ($2 = ANY(read_by)) AND NOT ($2 = ANY(deleted_for))`,
        [c.chatId, me]);
      c.lastMessage = last || null;
      c.unread = unread.rows[0].n;
      c.updatedAt = last ? last.createdAt : 0;
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    res.json({ chats: out });
  } catch (e) { next(e); }
});

// ---------- groups ----------
app.post('/api/groups', auth, async (req, res, next) => {
  try {
    const { name, description, members, communityId } = req.body || {};
    if (!String(name || '').trim()) return res.status(400).json({ error: 'Group name is required' });
    const memberSet = new Set([req.user.username]);
    (Array.isArray(members) ? members : []).forEach((m) => { const u = norm(m); if (u) memberSet.add(u); });
    const valid = [];
    for (const u of memberSet) { const usr = await getUser(u); if (usr && !usr.banned) valid.push(u); }
    const id = uid();
    await pool.query(
      `INSERT INTO groups (id, name, description, avatar_url, created_by, community_id, created_at)
       VALUES ($1,$2,$3,'',$4,$5,$6)`,
      [id, String(name).trim().slice(0, 60), String(description || '').slice(0, 200), req.user.username, communityId || null, now()]);
    for (const u of valid) {
      await pool.query('INSERT INTO group_members (group_id, username, is_admin) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
        [id, u, u === req.user.username]);
    }
    if (communityId) {
      await pool.query('INSERT INTO community_groups (community_id, group_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [communityId, id]);
      await pool.query('INSERT INTO community_members (community_id, username) VALUES ($1,$2) ON CONFLICT DO NOTHING', [communityId, req.user.username]);
    }
    const g = await getGroup(id);
    g.members.forEach((m) => io.to(m).emit('group:updated', { group: g }));
    res.status(201).json({ group: g });
  } catch (e) { next(e); }
});
app.get('/api/groups', auth, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT g.* FROM groups g JOIN group_members gm ON gm.group_id=g.id WHERE gm.username=$1`, [req.user.username]);
    const list = [];
    for (const r of rows) list.push(await getGroup(r.id));
    res.json({ groups: list });
  } catch (e) { next(e); }
});
app.get('/api/groups/:id', auth, async (req, res, next) => {
  try {
    const g = await getGroup(req.params.id);
    if (!g) return res.status(404).json({ error: 'Group not found' });
    if (!g.members.includes(req.user.username) && req.user.role !== 'admin') return res.status(403).json({ error: 'Not a member' });
    res.json({ group: g });
  } catch (e) { next(e); }
});
app.patch('/api/groups/:id', auth, async (req, res, next) => {
  try {
    const g = await getGroup(req.params.id);
    if (!g) return res.status(404).json({ error: 'Group not found' });
    if (!g.admins.includes(req.user.username) && req.user.role !== 'admin') return res.status(403).json({ error: 'Only group admins can edit' });
    await pool.query(
      `UPDATE groups SET name = COALESCE(NULLIF($1,''), name), description = COALESCE($2, description), avatar_url = COALESCE($3, avatar_url) WHERE id=$4`,
      [req.body.name ? String(req.body.name).trim().slice(0, 60) : null,
       req.body.description !== undefined ? String(req.body.description).slice(0, 200) : null,
       req.body.avatarUrl !== undefined ? String(req.body.avatarUrl).slice(0, 500) : null, g.id]);
    const fresh = await getGroup(g.id);
    fresh.members.forEach((m) => io.to(m).emit('group:updated', { group: fresh }));
    res.json({ group: fresh });
  } catch (e) { next(e); }
});
app.post('/api/groups/:id/members', auth, async (req, res, next) => {
  try {
    const g = await getGroup(req.params.id);
    if (!g) return res.status(404).json({ error: 'Group not found' });
    if (!g.admins.includes(req.user.username) && req.user.role !== 'admin') return res.status(403).json({ error: 'Only group admins can add members' });
    const u = norm(req.body.username);
    const usr = await getUser(u);
    if (!usr) return res.status(404).json({ error: 'User not found' });
    await pool.query('INSERT INTO group_members (group_id, username, is_admin) VALUES ($1,$2,FALSE) ON CONFLICT DO NOTHING', [g.id, u]);
    const fresh = await getGroup(g.id);
    io.to(u).emit('group:updated', { group: fresh });
    res.json({ group: fresh });
  } catch (e) { next(e); }
});
app.delete('/api/groups/:id/members/:username', auth, async (req, res, next) => {
  try {
    const g = await getGroup(req.params.id);
    if (!g) return res.status(404).json({ error: 'Group not found' });
    const target = norm(req.params.username);
    const selfLeave = target === req.user.username;
    if (!selfLeave && !g.admins.includes(req.user.username) && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Only group admins can remove members' });
    }
    await pool.query('DELETE FROM group_members WHERE group_id=$1 AND username=$2', [g.id, target]);
    res.json({ group: await getGroup(g.id) });
  } catch (e) { next(e); }
});

// ---------- V2: Channels (broadcast) ----------
// Only the admin creates a channel and only the admin posts in it; every
// approved user can list channels and read their messages. The create
// option is shown only to the admin in the client.
app.get('/api/channels', auth, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT c.*, (SELECT COUNT(*)::int FROM channel_messages WHERE channel_id=c.id) AS msg_count,
        (SELECT text FROM channel_messages WHERE channel_id=c.id ORDER BY created_at DESC LIMIT 1) AS last_text,
        (SELECT created_at FROM channel_messages WHERE channel_id=c.id ORDER BY created_at DESC LIMIT 1) AS last_at
       FROM channels c ORDER BY c.created_at DESC`);
    res.json({ channels: rows.map((r) => ({
      id: r.id, name: r.name, description: r.description || '', avatarUrl: r.avatar_url || '',
      createdBy: r.created_by, createdAt: Number(r.created_at),
      msgCount: r.msg_count, lastText: r.last_text || '', lastAt: r.last_at ? Number(r.last_at) : 0,
    })) });
  } catch (e) { next(e); }
});
app.post('/api/channels', auth, adminOnly, async (req, res, next) => {
  try {
    const { name, description, avatarUrl } = req.body || {};
    if (!String(name || '').trim()) return res.status(400).json({ error: 'Channel name is required' });
    const id = uid();
    await pool.query(
      `INSERT INTO channels (id, name, description, avatar_url, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6)`,
      [id, String(name).trim().slice(0, 60), String(description || '').slice(0, 200),
       String(avatarUrl || '').slice(0, 500), req.user.username, now()]);
    res.status(201).json({ channel: { id, name: String(name).trim(), description: String(description || ''), avatarUrl: String(avatarUrl || ''), createdBy: req.user.username, createdAt: now(), msgCount: 0, lastText: '', lastAt: 0 } });
  } catch (e) { next(e); }
});
app.get('/api/channels/:id/messages', auth, async (req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT * FROM channels WHERE id=$1', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Channel not found' });
    const { rows: msgs } = await pool.query(
      `SELECT cm.*, u.display_name AS sender_name FROM channel_messages cm
       LEFT JOIN users u ON u.username = cm.sender
       WHERE cm.channel_id=$1 ORDER BY cm.created_at ASC LIMIT 200`, [req.params.id]);
    res.json({ messages: msgs.map((r) => ({
      id: r.id, channelId: r.channel_id, sender: r.sender, senderName: r.sender_name || r.sender,
      type: r.type, text: r.text || '', mediaUrl: r.media_url || '', createdAt: Number(r.created_at),
    })) });
  } catch (e) { next(e); }
});
app.post('/api/channels/:id/messages', auth, adminOnly, async (req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT * FROM channels WHERE id=$1', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Channel not found' });
    const { type, text, mediaUrl } = req.body || {};
    const mtype = ['text', 'image', 'video', 'audio'].includes(type) ? type : 'text';
    if (mtype === 'text' && !String(text || '').trim()) return res.status(400).json({ error: 'Message text is empty' });
    if ((mtype === 'image' || mtype === 'video' || mtype === 'audio') && !mediaUrl) return res.status(400).json({ error: 'No media attached' });
    const id = uid();
    await pool.query(
      `INSERT INTO channel_messages (id, channel_id, sender, type, text, media_url, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [id, req.params.id, req.user.username, mtype, String(text || '').slice(0, 4000), String(mediaUrl || '').slice(0, 500), now()]);
    res.status(201).json({ message: { id, channelId: req.params.id, sender: req.user.username, senderName: req.user.displayName, type: mtype, text: String(text || ''), mediaUrl: String(mediaUrl || ''), createdAt: now() } });
  } catch (e) { next(e); }
});
app.delete('/api/channels/:id', auth, adminOnly, async (req, res, next) => {
  try {
    const { rowCount } = await pool.query('DELETE FROM channels WHERE id=$1', [req.params.id]);
    if (!rowCount) return res.status(404).json({ error: 'Channel not found' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ---------- communities ----------
app.post('/api/communities', auth, async (req, res, next) => {
  try {
    const { name, description } = req.body || {};
    if (!String(name || '').trim()) return res.status(400).json({ error: 'Community name is required' });
    const id = uid();
    await pool.query(
      `INSERT INTO communities (id, name, description, created_by, created_at) VALUES ($1,$2,$3,$4,$5)`,
      [id, String(name).trim().slice(0, 60), String(description || '').slice(0, 200), req.user.username, now()]);
    await pool.query('INSERT INTO community_members (community_id, username) VALUES ($1,$2) ON CONFLICT DO NOTHING', [id, req.user.username]);
    res.status(201).json({ community: { id, name: String(name).trim(), description: String(description || ''), createdBy: req.user.username, members: [req.user.username], groups: [] } });
  } catch (e) { next(e); }
});
app.get('/api/communities', auth, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT c.* FROM communities c JOIN community_members cm ON cm.community_id=c.id WHERE cm.username=$1`, [req.user.username]);
    const list = [];
    for (const r of rows) {
      const members = await pool.query('SELECT username FROM community_members WHERE community_id=$1', [r.id]);
      const gids = await pool.query('SELECT group_id FROM community_groups WHERE community_id=$1', [r.id]);
      const glist = [];
      for (const g of gids.rows) { const full = await getGroup(g.group_id); if (full) glist.push(full); }
      list.push({ id: r.id, name: r.name, description: r.description || '', createdBy: r.created_by, members: members.rows.map((x) => x.username), groups: glist });
    }
    res.json({ communities: list });
  } catch (e) { next(e); }
});
app.post('/api/communities/:id/members', auth, async (req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT * FROM communities WHERE id=$1', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Community not found' });
    if (rows[0].created_by !== req.user.username && req.user.role !== 'admin') return res.status(403).json({ error: 'Only the community creator can add members' });
    const u = norm(req.body.username);
    const usr = await getUser(u);
    if (!usr) return res.status(404).json({ error: 'User not found' });
    await pool.query('INSERT INTO community_members (community_id, username) VALUES ($1,$2) ON CONFLICT DO NOTHING', [rows[0].id, u]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});
app.post('/api/communities/:id/groups', auth, async (req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT * FROM communities WHERE id=$1', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Community not found' });
    if (rows[0].created_by !== req.user.username && req.user.role !== 'admin') return res.status(403).json({ error: 'Only the community creator can add groups' });
    const g = await getGroup(req.body.groupId);
    if (!g) return res.status(404).json({ error: 'Group not found' });
    await pool.query('INSERT INTO community_groups (community_id, group_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [rows[0].id, g.id]);
    await pool.query('UPDATE groups SET community_id=$1 WHERE id=$2', [rows[0].id, g.id]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ---------- status (24h expiry) ----------
app.post('/api/status', auth, async (req, res, next) => {
  try {
    const { type, text, mediaUrl } = req.body || {};
    const stype = ['text', 'image', 'video'].includes(type) ? type : 'text';
    if (stype === 'text' && !String(text || '').trim()) return res.status(400).json({ error: 'Status text is empty' });
    if (stype !== 'text' && !mediaUrl) return res.status(400).json({ error: 'No media attached' });
    const id = uid();
    const createdAt = now();
    await pool.query(
      `INSERT INTO statuses (id, username, type, text, media_url, created_at, expires_at, viewers)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'{}')`,
      [id, req.user.username, stype, String(text || '').slice(0, 500), mediaUrl || '', createdAt, createdAt + 24 * 60 * 60 * 1000]);
    const s = { id, user: req.user.username, type: stype, text: String(text || '').slice(0, 500), mediaUrl: mediaUrl || '', createdAt, expiresAt: createdAt + 24 * 60 * 60 * 1000, viewers: [] };
    // notify my contacts (both directions)
    const { rows } = await pool.query(
      `SELECT username AS peer FROM contacts WHERE owner=$1
       UNION SELECT owner AS peer FROM contacts WHERE username=$1`, [req.user.username]);
    rows.forEach((r) => io.to(r.peer).emit('status:new', { status: s }));
    io.to(req.user.username).emit('status:new', { status: s });
    res.status(201).json({ status: s });
  } catch (e) { next(e); }
});
app.get('/api/status/feed', auth, async (req, res, next) => {
  try {
    await pool.query('DELETE FROM statuses WHERE expires_at <= $1', [now()]);
    const me = req.user.username;
    const { rows } = await pool.query(
      `SELECT * FROM statuses WHERE username=$1
       OR username IN (SELECT username FROM contacts WHERE owner=$1)
       OR username IN (SELECT owner FROM contacts WHERE username=$1)
       ORDER BY created_at DESC`, [me]);
    res.json({ statuses: rows.map(mapStatus) });
  } catch (e) { next(e); }
});
app.post('/api/status/:id/view', auth, async (req, res, next) => {
  try {
    const { rowCount } = await pool.query(
      `UPDATE statuses SET viewers = array_append(viewers, $2) WHERE id=$1 AND NOT ($2 = ANY(viewers))`,
      [req.params.id, req.user.username]);
    if (!rowCount) {
      const { rows } = await pool.query('SELECT * FROM statuses WHERE id=$1', [req.params.id]);
      if (!rows[0]) return res.status(404).json({ error: 'Status not found' });
    }
    const { rows } = await pool.query('SELECT viewers FROM statuses WHERE id=$1', [req.params.id]);
    res.json({ ok: true, viewers: rows[0] ? rows[0].viewers : [] });
  } catch (e) { next(e); }
});
app.delete('/api/status/:id', auth, async (req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT * FROM statuses WHERE id=$1', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Status not found' });
    if (rows[0].username !== req.user.username && req.user.role !== 'admin') return res.status(403).json({ error: 'Not your status' });
    deleteMediaFile(rows[0].media_url);
    await pool.query('DELETE FROM statuses WHERE id=$1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ---------- realtime (Socket.IO) ----------
io.on('connection', (socket) => {
  let me = null;
  socket.on('register', async (username) => {
    me = norm(username);
    const u = await getUser(me).catch(() => null);
    if (!u) return;
    socket.join(me);
    onlineUsers[me] = socket.id;
    // Join every channel room so a live channel call reaches all online users.
    try {
      const { rows: chs } = await pool.query('SELECT id FROM channels');
      chs.forEach((c) => socket.join('channel:' + c.id));
    } catch (e) {}
    await pool.query('UPDATE users SET last_seen=$1 WHERE username=$2', [now(), me]).catch(() => {});
    // I just came online: everything unread addressed to me is now DELIVERED.
    try {
      const { rows: und } = await pool.query(
        `SELECT DISTINCT chat_id, sender FROM messages WHERE sender <> $1 AND NOT ($1 = ANY(delivered_to)) AND NOT ($1 = ANY(deleted_for))`, [me]);
      await pool.query(
        `UPDATE messages SET delivered_to = array_append(delivered_to, $1) WHERE sender <> $1 AND NOT ($1 = ANY(delivered_to))`, [me]);
      [...new Set(und.map((r) => r.sender).filter(Boolean))].forEach((snd) =>
        io.to(snd).emit('message:delivered', { chatId: und.find((r) => r.sender === snd).chat_id, by: me }));
    } catch (e) {}
    socket.broadcast.emit('presence', { username: me, online: true, lastSeen: now() });
  });
  socket.on('typing', ({ to, isTyping }) => {
    if (me && to) io.to(norm(to)).emit('typing', { from: me, isTyping: !!isTyping });
  });
  // ---- call signalling (WebRTC) ----
  // Invite first, offer ONLY after accept (v1 sent the offer before the
  // callee had a PeerConnection, so it was dropped and audio never flowed).
  socket.on('call:invite', ({ to, kind }) => {
    if (!me) return;
    if (!onlineUsers[norm(to)]) {
      socket.emit('call:unavailable', { to: norm(to) });
      // Offline callee: FCM heads-up (if configured) so the APK can ring/show it.
      sendFcm(norm(to), { title: me + ' is calling you', body: 'Incoming ' + (kind === 'video' ? 'video' : 'voice') + ' call — open A4CHAND Chat V2 to answer.', data: { type: 'call', from: me, kind: kind === 'video' ? 'video' : 'voice' } }).catch(() => {});
      return;
    }
    io.to(norm(to)).emit('call:incoming', { from: me, kind: kind === 'video' ? 'video' : 'voice' });
  });
  socket.on('call:ringing', ({ to }) => { if (me) io.to(norm(to)).emit('call:ringing', { from: me }); });
  socket.on('call:accept', ({ to }) => { if (me) io.to(norm(to)).emit('call:accepted', { from: me }); });
  socket.on('call:decline', ({ to }) => { if (me) io.to(norm(to)).emit('call:declined', { from: me }); });
  socket.on('call:end', ({ to }) => { if (me) io.to(norm(to)).emit('call:ended', { from: me }); });
  socket.on('call:signal', ({ to, data }) => {
    if (me && to) io.to(norm(to)).emit('call:signal', { from: me, data });
  });
  // ---- channel calls (admin broadcasts a voice/video call to a channel;
  // members answer and connect 1:1 to the admin hub, which relays audio/video) ----
  socket.on('channel:call:start', async ({ channelId, kind }) => {
    if (!me) return;
    const u = await getUser(me).catch(() => null);
    if (!u || u.role !== 'admin') { socket.emit('channel:call:error', { error: 'Only the admin can start a channel call' }); return; }
    const ch = await pool.query('SELECT * FROM channels WHERE id=$1', [channelId]).catch(() => null);
    if (!ch || !ch.rows[0]) { socket.emit('channel:call:error', { error: 'Channel not found' }); return; }
    activeChannelCalls[channelId] = { admin: me, kind: kind === 'video' ? 'video' : 'voice', startedAt: now() };
    socket.join('channel:' + channelId);
    socket.to('channel:' + channelId).emit('channel:call:incoming', { channelId, channelName: ch.rows[0].name, from: me, kind: activeChannelCalls[channelId].kind });
  });
  socket.on('channel:call:join', ({ channelId }) => {
    if (!me) return;
    const call = activeChannelCalls[channelId];
    if (!call) { socket.emit('channel:call:error', { error: 'No live call in this channel' }); return; }
    socket.join('channel:' + channelId);
    io.to(call.admin).emit('channel:call:join', { channelId, from: me });
  });
  socket.on('channel:call:signal', ({ channelId, to, data }) => {
    if (!me || !to) return;
    if (!activeChannelCalls[channelId]) return;
    io.to(norm(to)).emit('channel:call:signal', { channelId, from: me, data });
  });
  socket.on('channel:call:leave', ({ channelId }) => {
    if (!me) return;
    const call = activeChannelCalls[channelId];
    if (call) io.to(call.admin).emit('channel:call:leave', { channelId, from: me });
    socket.leave('channel:' + channelId);
  });
  socket.on('channel:call:end', ({ channelId }) => {
    if (!me) return;
    const call = activeChannelCalls[channelId];
    if (!call || call.admin !== me) return;
    delete activeChannelCalls[channelId];
    io.to('channel:' + channelId).emit('channel:call:ended', { channelId });
  });
  socket.on('disconnect', async () => {
    if (me) {
      // If I was hosting channel calls, end them for everyone.
      Object.keys(activeChannelCalls).forEach((cid) => {
        if (activeChannelCalls[cid].admin === me) {
          delete activeChannelCalls[cid];
          socket.broadcast.to('channel:' + cid).emit('channel:call:ended', { channelId: cid });
        }
      });
    }
    if (me && onlineUsers[me] === socket.id) {
      delete onlineUsers[me];
      const ts = now();
      await pool.query('UPDATE users SET last_seen=$1 WHERE username=$2', [ts, me]).catch(() => {});
      socket.broadcast.emit('presence', { username: me, online: false, lastSeen: ts });
    }
  });
});

// ---------- errors / SPA fallback ----------
app.use((err, req, res, next) => {
  console.error('[error]', err.message);
  if (err && err.message) return res.status(400).json({ error: err.message });
  res.status(500).json({ error: 'Server error' });
});
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// ---------- start ----------
(async () => {
  await initDb();
  server.listen(PORT, () => {
    console.log(`A4CHAND running on http://localhost:${PORT}`);
    console.log(`Admin: A4CHAND (temp password: ${ADMIN_TEMP_PASSWORD}) — change it from Settings > Change password`);
    console.log('New accounts are PENDING until the admin approves them.');
  });
})().catch((e) => {
  console.error('Failed to start:', e);
  process.exit(1);
});
