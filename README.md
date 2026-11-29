# A4CHAND Chat V2 — Chat, Call & Share

Original-branded 1:1 + group chat web app. **Not a WhatsApp copy** — own name,
own logo (`public/logo.svg`: bold "A4" + gold crescent moon on violet), own UI.

## Chat V2 (2026-11-28) — what is new vs V1 (Chat)
Fork of the V1 codebase (`~/workspace/chat-app/`); V1 is untouched and keeps
running at its own URL. V2 shares the same features (1:1 + group chat, emoji,
voice messages, gifts, voice/video calls, delete for me/everyone, edit,
groups, status, light/dark themes) plus:
- **Username-only contact** — search an exact username (＋) and add/contact them.
- **Last seen with seconds** — `last seen 28 Nov 2026, 07:04:26 PM`; live via
  socket presence, no manual refresh. Online shows instantly while the app is open.
- **Mobile 3-dot menu → Panel Dashboard** — the topbar ⋮ (and the chat-header ⋮)
  has "🏠 Panel Dashboard", which opens the SMM panel
  (https://money-is-everything.up.railway.app/) — from inside the panel iframe
  it navigates the whole panel. Mobile opens phone-size (full-bleed); on a
  laptop/desktop the app is a centred column (max 1180px).
- **Pending notifications** — if the recipient's net is OFF, no notification is
  sent then; the message waits on the server (`GET /api/notifications/pending`).
  The moment their net comes back ON (login / socket reconnect / `online` event /
  tab visible / 20s background poll) each pending message fires a real system
  notification with inline Reply + Mark as read. Opening the app also surfaces
  pending messages immediately.
- **Notification permission** — after login a banner asks to enable
  notifications (Enable / Not now); Settings has the same toggle + Test button.
- **Incoming-call notifications** — when the app is in the background, an
  incoming voice/video call fires a system notification ("X is calling you")
  with **Answer / Decline** actions, handled by the service worker.
- **Ticks** — ✓ sent (net off), ✓✓ delivered (net on / device reached),
  ✓✓ blue = seen/read.

## Chat V2 — second batch (2026-11-28)
- **Composer** — 😀 emoji button (picker + native keyboard emoji), text field,
  🎥 camera, 🎙️ voice-message mic, ＋ attach sheet: Gallery, Camera, Location
  (shares a Google Maps link), Contact (shares a contact card), Documents (any
  file, sent as a link message), Audio (sent as a voice/audio message).
- **Media send** — view-once checkbox for photos/videos; video sheet has
  trim From/To (seconds) + quality Full HD (original) / Standard / Compressed
  (smaller MB). Trim + compress run on the server with ffmpeg
  (`POST /api/media/process`); if processing fails the original is sent.
- **Header** — "A4CHAND Chat V2" title; search box searches users by name OR
  username (partial match, `GET /api/users/search?q=`); filters All / Unread /
  Favorites / Groups (Favorites: star/unstar any user from search results or
  contacts — `toggleFavUser`).
- **Bottom tabs** — Chats / Updates / Communities / Calls (Communities as-is).
  Updates: My Status first, then recent updates from people you contacted
  (2–3 shown, "View more" for the rest), then Channels below.
- **Channels** — broadcast channels, admin-only create (button visible only to
  admin) and admin-only posts (text, emoji, photo, video, audio/voice). Every
  user lists channels and reads their messages (`/api/channels*`).
- **Calls tab** — history with date + time; missed = red, answered = green.
- **Header right** — camera icon + three-dot menu: New Group, Read All (marks
  every unread message read, so senders see blue ticks), Settings, Panel
  Dashboard. Linked Devices is deliberately NOT in V2.
- **Settings sync** — change banner (cover photo), DP, display name and
  username. All live on the shared `users` row, so a change in V2 shows in
  Chat V1 too (same account, same DB) and vice versa. Username rename
  (`POST /api/users/me/username`) rewrites chats, groups, statuses, calls and
  contacts in one transaction; history survives the rename.
- **Mobile 3-dot (top-left)** — opens the same menu, with Panel Dashboard
  back to the SMM panel (works inside the panel iframe via `window.top`).
- **Channel calls** — admin starts a live voice/video call in a channel
  (📞/📹 buttons in the channel view); every online member gets an
  incoming-call notification (answerable from it) and joins 1:1 to the
  admin's device, which relays audio/video. Non-admin start is rejected.
- **Native APK** — `~/workspace/your_files/a4chand-chat-v2.apk`
  (`com.a4chand.chatv2`, "A4CHAND Chat V2"): asks for notifications,
  camera, mic and media/storage on first run; a foreground service polls
  for pending messages while backgrounded and posts system notifications
  with Reply / Mark as read. FCM server wiring is in place (see
  `FCM-SETUP.md` — the user must create the Firebase project + keys).
- Tests: `npm test` (V1 suite, 86 checks), `npm run test:v2` (pending
  notifications, ticks, calls, 24 checks), `npm run test:v2b` (search,
  channels, banner/rename, ffmpeg trim+compress, 26 checks),
  `npm run test:v2c` (channel-call signalling, 13 checks) — all passing
  locally against Postgres 16 (2026-11-29).

### Known limits (honest)
- A **fully closed phone / phone off** still needs a real push service
  (FCM keys), which only the user can create from his own Google account
  — see `FCM-SETUP.md` for the exact steps. The server side is wired
  (`GET /api/push/status` reports `fcmConfigured`, `POST
  /api/push/subscribe {fcmToken}` stores tokens, `sendFcm()` fires on
  messages/calls to offline users) and activates the moment
  `FCM_SERVICE_ACCOUNT_JSON` is set. What works today: notifications while
  the app is open, backgrounded (APK foreground service polls every 45s),
  or installed as a PWA with the browser running.
- Incoming-call notifications likewise need the browser/PWA running in the
  background (or the APK service alive); a phone with the browser fully
  killed cannot be woken without FCM. Answering a call from a fully-closed
  phone also needs the caller to still be ringing when the callee opens
  the app — not implemented yet.
- The APK points at the expected live URL
  `https://a4chand-chat-v2-production.up.railway.app` — confirm it once the
  Railway service exists; if the deployed address differs, change one line
  (`BACKEND_URL` in `MainActivity.java`) and rebuild.
- Deploy V2 with the **same Neon `DATABASE_URL` as V1** so both share users,
  contacts, chats and groups (schema init is idempotent, safe to re-run).

## Features

- **Auth — username + password only** (bcrypt-hashed). No phone number anywhere.
- **Admin approval flow** — a new account is created as **PENDING** and cannot
  log in until the admin approves it. Pending logins show "waiting for admin
  approval". The admin account **A4CHAND** is pre-approved.
- **Admin (A4CHAND)** — blue verified tick ✔ next to the name everywhere,
  sees ALL users, can message any user directly, approve / reject / ban /
  unban / remove users, and edit two automatic texts:
  - **Auto-reply** — sent instantly when anyone messages the admin.
  - **Welcome message** — sent automatically when the admin approves a new user.
- **1:1 chat** — text + emoji, full history, typing indicator, online/last-seen.
- **Images & videos** — upload, stored **server-side** in `uploads/` and served
  by the server (never only on the phone).
- **View-once media** — photo/video that disappears after the recipient opens
  it; the file is **deleted from the server** on first open.
- **Voice & video calls 1:1** — WebRTC with Socket.IO signalling (free Google
  STUN server, no paid service).
- **Gifts / stickers** — send virtual gifts (🌹 🎁 💎 🍫 ☕ 🎂 ❤️ ⭐ 🧸 👑 💐 🍓).
- **Delete for me / Delete for everyone** — sender-only for everyone.
- **Contacts** — search an exact username (＋ icon) → "Add person" → save a
  display name for them.
- **Status** — text/photo/video, visible to contacts, **expires after 24 hours**,
  with view counts.
- **Groups** — create, add/remove members, group chat with the same features.
- **Communities** — create a community that holds multiple groups.
- **Profile** — display name, bio/about, profile photo (upload), username.
- **Notifications** — in-app toasts + browser Notification API when a message
  arrives while the tab is in the background (service worker registered).
- **Animations + sounds** — every tap/click animates and plays a subtle
  built-in WebAudio tone (no audio files). Mute toggle in Settings.
- **Online database (Postgres)** — users, passwords, contacts, chats, messages,
  media records, groups, communities, status all live in Postgres, so data
  survives restarts and redeploys.
- **Cross-device sync** — the server DB is the single source of truth. Log in
  with the same username + password on mobile, then on the laptop website, and
  all chats, photos, videos, contacts, groups and status are there. The client
  always loads everything fresh from the server on login; only the session
  token and the sound on/off preference live in `localStorage`.

## V3 (2026-11-28) — screenshot-matched redesign
Layout now follows the user's WhatsApp reference screenshots, with A4CHAND
original branding kept (name, own logo/DP, teal/navy palette — no WhatsApp
name/logo/icon):
- **Home header** — A4CHAND + camera icon + 3-dot menu: New group, New
  community, Broadcast lists, Linked devices, Starred, Read all, Settings,
  Admin panel (admin only), Log out.
- **Bottom navigation (mobile)** — Chats | Updates | Communities | Calls;
  desktop keeps the sidebar tabs. Chat list has All / Unread / Favorites /
  Groups filter chips and a ＋ new-chat button.
- **Updates** — status (24h) feed. **Communities** — joined communities.
  **Calls** — full call history (who, voice/video, time, missed/outgoing/
  incoming) plus a people list to call from.
- **Chat header** — back arrow, DP, name, last seen / online, video-call
  icon, voice-call icon, 3-dot (contact info, star chat, mute, search).
- **Composer order** — gift, typing field, ＋ attach (photo/video, camera,
  emoji, view-once), camera, voice-note mic (send button appears when text
  is typed). Voice notes send as `audio` messages.
- **Messages** — Today / Yesterday / date separators, quoted replies,
  quick reactions (👍 ❤️ 😂 😮 😢 🙏 😎 ＋), long-press (or right-click)
  selection bar: reply, edit (own text), info (sent/delivered/seen time),
  delete for me / everyone, forward, ⋮ more (star, copy).
- **Call history API** — `GET/POST /api/calls` (per-user, server-side).
- **Message API** — `POST /api/messages/:id/react` (toggle),
  `POST /api/messages/:id/edit` (sender only), reply fields
  (`replyTo`/`replyFrom`/`replyText`) on send.

## V3.2 (2026-11-28) — real AI (Google Gemini, server-side only)
- **A4CHAND AI is now a real AI** when a Gemini key is connected, and keeps
  the built-in replies as a fallback when there is no key or Gemini is down.
  Model: `gemini-2.0-flash` (Google's free tier).
- **Key safety:** the key lives ONLY on the server — env `GEMINI_API_KEY`,
  or the admin-only `app_settings` row set from the Admin panel
  (Admin → “A4CHAND AI — Real AI (Google Gemini)” → paste key → Test).
  It is never sent to any client, never in `public/*.js`, never logged, and
  every status endpoint returns only `{ configured: true/false }`.
  No key is in this repo, in any env file, or in any client response.
- **What the AI can do with files:** when you send A4CHAND AI a photo/video
  or a Google Drive link, the server passes the file name/type and the link
  text to Gemini as context. The AI **cannot open, download, play or edit**
  the file, and cannot render/edit video itself — it says so, then gives a
  concrete plan (cut list, captions, hashtags). Replies stay in the language
  you write in (Roman Urdu / Urdu / English).
- **Voice call with A4CHAND AI:** tap 🎙️ in the AI chat header. The browser's
  speech recognition turns your voice into a text message to the AI, and the
  browser reads the AI's reply back out loud. No server voice pipeline, no
  extra keys. Normal user-to-user voice/video calls are untouched.
- **Get a free key:** Google AI Studio (aistudio.google.com) → Create API
  key → paste it in the Admin panel → Test (the test calls Gemini with “hi”).

### AI troubleshooting — Gemini 403 (2026-11-28 fix)
- **Symptom seen live:** `/api/ai/status` said `configured: true`, but Admin
  → Test key returned 502 “Gemini request failed (403)” and AI chats fell
  back to the built-in replies. The old code threw away Google's error body,
  so only the bare `403` was visible — and the Admin panel used one
  `Promise.all`, so a single failing call could blank the whole panel.
- **What the fix does:** the server now reads Google's error JSON and returns
  the real reason + the fix (`reason` / `fix` on the Test endpoint, and
  `lastError` on `/api/ai/status` + `/api/admin/ai/status`, shown in Settings
  and in the Admin panel). The AI chat now always opens — even if the bot
  profile lookup fails, it opens with a built-in profile — and the Admin
  panel renders every section that loaded (`Promise.allSettled`). If the
  model answers 404, the server retries once with `gemini-1.5-flash`.
- **Most likely cause of a 403:** `SERVICE_DISABLED` — the key is fine, but
  the **Generative Language API is OFF** in that Google Cloud project.
  One-click fix: open
  `console.cloud.google.com/apis/library/generativelanguage.googleapis.com`,
  click **Enable**, wait a minute, then Admin → Test key again.
  Other 403s: a restricted key (remove IP/website restrictions in Cloud
  Console → Credentials) or a wrong/revoked key (make a fresh one in AI
  Studio). A Gemini **Pro subscription does not give API access** — the API
  key is separate, from AI Studio.

## V3.1 (2026-11-28) — theme, A4CHAND AI, notification actions, sigma logo
- **Theme** — proper Light (white, as in the screenshots) and Dark modes, plus
  System default. Pick in Settings or the 3-dot menu; the choice is stored
  per account on the server (`users.theme_pref`) and follows the user across
  devices. No dark-blue-everything palette.
- **A4CHAND AI** — built-in assistant contact (verified ✔, sigma logo DP).
  Message it like any contact; the server answers instantly with a built-in
  assistant (draft replies, write birthday/sorry/thanks messages, bio/status
  ideas, jokes, time). No external API key needed; an optional key field in
  Settings is stored server-side and never returned by the API.
- **Notifications** — service-worker notifications carry **Reply** (inline
  text) and **Mark as read** actions; marking read marks the sender's ticks
  blue, exactly like opening the chat. (A fully-closed phone still needs
  FCM/VAPID keys — see Known limits.)
- **Logo** — new clean minimal sigma (Σ) mark, teal→navy tile with a small
  gold crescent; used as app icon, header logo, admin DP and A4CHAND AI DP.
  Android launcher icons regenerated from it.
- **Edit** — pencil ✏️ on your own sent text messages (tap to edit, shows
  “(edited)”), plus long-press → Delete for me / Delete for everyone.
- **Pin / archive** — pin chats to the top, archive chats (3-dot menu →
  Archived chats), live chat-list search filter, favourites/star, mute.
- **Sounds + animations** — softer WebAudio tones with glide envelopes,
  message pop animation, smooth tap transitions everywhere, mute toggle.

## Run locally

```bash
# 1. Postgres (local). Create the database once:
#    CREATE USER a4chand WITH PASSWORD 'a4chand-local';
#    CREATE DATABASE a4chand OWNER a4chand;
#    (Ubuntu: apt-get install -y postgresql, then start it)

# 2. Install + start
cd ~/workspace/chat-app
npm install
node server.js          # or: npm start
# → http://localhost:3000   (PORT env var overrides the port)
```

Environment variables:

| Var | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `DATABASE_URL` | `postgres://a4chand:a4chand-local@localhost:5432/a4chand` | Postgres (Neon in production) |
| `ADMIN_TEMP_PASSWORD` | `a4chand-admin` | Temp password for the seeded admin |
| `GEMINI_API_KEY` | *(none)* | Optional: Google Gemini key for real A4CHAND AI answers. If unset, the admin can paste one in the Admin panel instead; with no key the AI uses built-in replies. Never commit a real key. |
| `GEMINI_MODEL` | `gemini-2.0-flash` | Gemini model used for A4CHAND AI. |
| `GEMINI_API_BASE_URL` | *(Gemini endpoint)* | Override only for tests (points at a local mock). |

On first start the server creates all tables from `schema.sql` and seeds the
admin account.

### Admin login (change the password immediately!)

- **Username:** `A4CHAND` — **Temp password:** `a4chand-admin`
- After logging in: Settings → Change password. The admin panel (🛡 Admin tab)
  is where pending accounts are approved and the auto-reply / welcome texts
  are edited.

### Test

```bash
npm test      # node test/smoke.js — needs the server running on :3000
npm run test:ai  # node test/ai-smoke.js — starts its own server on :3101 + a LOCAL mock Gemini (never Google, no real key)
```

The smoke test registers two users (ali, ahmed), walks the whole
pending → approve → login flow, sends text/emoji/image/view-once/gift,
checks the admin auto-reply + welcome message (default and custom), both
delete modes, a group, a community, a status, a second-session (cross-device)
login, and a call-signalling handshake, plus the v3.2 Gemini admin guards,
masked AI status, no-key-leak checks and built-in fallback. Last run:
**86/86 passed** (plus **29/29** in the mock-Gemini AI suite, `npm run test:ai`).
It uses a throwaway local database state — reset with:
`TRUNCATE users, sessions, contacts, messages, groups, group_members,
communities, community_members, community_groups, statuses, app_settings CASCADE;`
then restart the server (admin is re-seeded automatically).

## Deploy (free, no card) — Railway + Neon

Same approach as the A4CHAND SMM panel (already live on Railway + Neon):

1. **Neon (free tier):** create a free Postgres database at
   https://neon.tech → copy the connection string.
2. **Railway:** create a project from this repo (or push this folder to
   GitHub and connect it). Set the environment variable:
   - `DATABASE_URL` = the Neon connection string (Neon needs SSL — the app
     enables SSL automatically for non-localhost URLs).
   - Optional: `ADMIN_TEMP_PASSWORD` = a temp admin password of your choice.
3. Deploy. The start command is `node server.js`; the port comes from
   Railway's `PORT`. The schema is created automatically on first boot and
   the A4CHAND admin is seeded.
4. **Media persistence:** attach a Railway **Volume** mounted at
   `/app/uploads` so uploaded photos/videos survive redeploys. Without a
   volume, uploads are lost when the service redeploys (the database rows
   survive, the files don't).
5. The public site URL from Railway is the website link. **HTTPS is
   required** for camera/microphone calls and for installable PWA behaviour —
   Railway gives HTTPS by default.

## APK (after the live URL exists)

Same method as the A4CHAND SMM panel APK (`a4chand-jaanji-money.apk`):

- A small native Android WebView wrapper app whose single `BACKEND_URL`
  constant points at the live Railway URL. Built manually with Android
  build-tools 34 (`aapt2`/`d8`/`zipalign`/`apksigner`, debug keystore) —
  Gradle was unusable in this VM. Previous build intermediates:
  `~/workspace/zip-to-app/apk/a4chand-app/build/manual-money/`.
- Do **not** build the APK until the live URL is final — the URL is baked
  into the APK, and changing it means rebuilding. No APK is built yet.

## Known limits (honest notes)

- **Push to a FULLY CLOSED phone is not built.** v2 added: service-worker
  notifications, a 20s background-polling fallback while the app is
  backgrounded (not fully closed), Web Push subscription storage
  (`POST /api/push/subscribe`, `GET /api/push/status` reports
  `pushConfigured:false`), and a proper notification icon. Notifying a fully
  closed phone needs a push service (Firebase Cloud Messaging + VAPID keys)
  — not included, and no real phone can verify it until those keys exist.
- **Calls (v2):** offer is now sent only after the callee accepts (v1 sent it
  before a PeerConnection existed, so audio never flowed); mic uses echo
  cancellation / noise suppression / auto gain; voice calls use a dedicated
  `<audio>` element with speaker control. Still 1:1, both online, needs
  mic/camera permission + HTTPS; strict networks may need a TURN server.
- **Ticks (v2):** 1 grey = sent (recipient offline), 2 grey = delivered
  (recipient online), 2 blue = seen — persisted in `delivered_to`/`read_by`.
- **Video quality (v2):** Full HD sends the original file unchanged; there is
  no server-side transcoding on this free host, so Standard/Data saver are
  stored choices shown on the message, not re-encodes.
- **Calls need both people online in the app** and a working camera/mic
  permission; they are 1:1 only (no group calls). WebRTC uses a free public
  STUN server; on very strict networks a TURN server would be needed.
- **No end-to-end encryption.** Messages are stored on the server (needed
  for cross-device sync and the admin's view) — like a normal hosted chat.
- **Admin approval is required for every new account** by design — if the
  admin never approves, that user can never log in.
- Uploads are capped at 50 MB per file (5 MB for avatars).
- The admin temp password `a4chand-admin` must be changed after first login.
