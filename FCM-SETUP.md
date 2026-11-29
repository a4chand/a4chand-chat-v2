# FCM setup — true push when the phone / app is fully closed

Chat V2 already notifies while the app is open or backgrounded (service
worker + the APK's background polling service). Waking a **fully closed**
phone needs Firebase Cloud Messaging. The wiring is done — server
(`server.js`: `getFcm()` / `sendFcm()`) and token storage
(`POST /api/push/subscribe {fcmToken}`) — but Firebase keys can only be
created from the user's own Google account. **Do not invent keys.** Only
the user (Muhammad Ali / a4chand) can do these steps:

## Step 1 — Create the Firebase project (free, no card)
1. Open https://console.firebase.google.com and sign in with
   **aymen4chand@gmail.com** ("Continue with Google").
2. Add project → name it `a4chand-chat-v2` → Continue (Google Analytics:
   off is fine) → Create project.

## Step 2 — Add the Android app, get `google-services.json`
1. In the project: Project settings (⚙️) → Your apps → **Android** icon.
2. Android package name: **`com.a4chand.chatv2`** (exact — must match the APK).
3. App nickname: `A4CHAND Chat V2` → Register app.
4. Download **`google-services.json`**.
5. **Send that file to the agent** (the file itself, not pasted text). It
   is needed to rebuild the APK with the Firebase SDK so the app can get
   its FCM token. It contains a client API key — send it only to the agent,
   never post it publicly.

## Step 3 — Service-account key for the server (sends the pushes)
1. Project settings → **Service accounts** → Generate new private key →
   Generate key. A JSON file downloads.
2. In Railway, open the **a4chand-chat-v2** service → Variables → add:
   - Name: `FCM_SERVICE_ACCOUNT_JSON`
   - Value: the **entire contents** of that JSON file (one line is fine).
3. Save — Railway restarts the service. The server logs
   `[fcm] Firebase Cloud Messaging sender ready` when it picks the key up.
   (If the user prefers, he can send the JSON file to the agent instead
   and the agent/parent sets the variable — same value, same name.)

## Step 4 — Rebuild the APK with FCM
Once Step 2's `google-services.json` is in hand, the agent rebuilds
`a4chand-chat-v2.apk` with the Firebase Messaging SDK wired in: the app
registers its FCM token with the server on login, and the server sends a
push for every new message / incoming call to an offline user.

## Step 5 — Verify (do this on the phone)
1. Install the rebuilt APK, log in, allow notifications.
2. Fully close the app (swipe it away).
3. From another account, send a message to this user.
4. The notification must arrive on the closed phone. Tapping it opens
   the chat; Reply works from the notification.

## What works without FCM (today)
- App open: live socket notifications + in-app banners.
- App backgrounded (not swiped away): the APK's foreground service polls
  `/api/notifications/pending` every 45s and posts system notifications
  with Reply / Mark as read. The web/PWA version does the same polling
  while the browser runs.
- Net OFF → net ON: pending notifications are delivered automatically
  when the user comes back online (`GET /api/notifications/pending` on
  login / reconnect / tab visible / 20s poll).

## What does NOT work without FCM (honest)
- Phone off, app force-stopped / swiped away and the service killed by
  Android, or the APK not installed (plain website): no push can wake the
  phone. Nothing on free hosting can do that without FCM keys.
- A call invite to a fully-closed phone: the server sends an FCM heads-up
  once configured, but answering it live from the notification still needs
  the caller to be ringing when the callee opens the app (caller-side wait
  is not implemented yet).
