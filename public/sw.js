/* A4CHAND Chat V2 service worker — notifications with inline Reply +
   Mark as read, incoming-call notifications with Answer / Decline, and a
   push handler ready for when VAPID/FCM keys are configured. A FULLY
   closed phone still needs a push service + keys — see README Known limits. */
self.addEventListener('install', (e) => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

function show(d) {
  const chatId = d.chatId || (d.data && d.data.chatId) || null;
  // V2: incoming-call notification — Answer / Decline right on it.
  if (d.type === 'call' || (d.data && d.data.type === 'call')) {
    const from = d.callFrom || (d.data && d.data.callFrom) || '';
    const kind = d.kind || (d.data && d.data.kind) || 'voice';
    const channelId = d.channelId || (d.data && d.data.channelId) || null;
    const channelName = d.channelName || (d.data && d.data.channelName) || null;
    return self.registration.showNotification(d.title || ('📞 ' + (channelName ? '📢 ' + channelName : from) + ' is calling you'), {
      body: d.body || ('Incoming ' + kind + ' call — tap Answer to attend.'),
      icon: '/logo.svg', badge: '/logo.svg',
      tag: d.tag || ('call-' + (channelId || from)), renotify: true, vibrate: [200, 100, 200],
      data: { url: d.url || '/', type: 'call', callFrom: from, kind, channelId, channelName },
      actions: [
        { action: 'answer', title: '✅ Answer' },
        { action: 'decline', title: '❌ Decline' },
      ],
    });
  }
  return self.registration.showNotification(d.title || 'A4CHAND', {
    body: d.body || '', icon: '/logo.svg', badge: '/logo.svg',
    tag: d.tag || chatId || 'a4chand', renotify: true, vibrate: [200, 100, 200],
    data: { url: d.url || '/', chatId },
    // WhatsApp-style actions, shown right on the notification.
    actions: chatId
      ? [{ action: 'reply', title: '↩️ Reply', type: 'text', placeholder: 'Type a reply…' },
         { action: 'mark-read', title: '✅ Mark as read' }]
      : [],
  });
}
self.addEventListener('message', (e) => {
  const d = e.data || {};
  if (d.type === 'notify') e.waitUntil(show(d));
});
// Web Push (fires only once a push service + VAPID keys are wired up)
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(show({ title: d.title || 'A4CHAND', body: d.body || '', tag: d.tag, url: d.url, chatId: d.chatId }));
});
function postToClients(msg) {
  return self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
    clients.forEach((c) => { try { c.postMessage(msg); } catch (e) {} });
    return clients;
  });
}
self.addEventListener('notificationclick', (e) => {
  const data = e.notification.data || {};
  const chatId = data.chatId || null;
  const action = e.action;
  // V2: answer / decline the call straight from the notification.
  if (data.type === 'call' && (action === 'answer' || action === 'decline')) {
    e.notification.close();
    const msg = action === 'answer'
      ? { type: 'a4chand-call-answer', from: data.callFrom, kind: data.kind, channelId: data.channelId || null, channelName: data.channelName || null }
      : { type: 'a4chand-call-decline', from: data.callFrom, kind: data.kind, channelId: data.channelId || null, channelName: data.channelName || null };
    e.waitUntil(postToClients(msg).then(async (clients) => {
      if (!clients.length) {
        // No open tab yet (app was backgrounded) — open it, then the page
        // replays the pending call from the client side on load.
        await self.clients.openWindow(data.url || '/');
      }
    }));
    return;
  }
  if (action === 'mark-read' && chatId) {
    // Marking read marks the sender's ticks blue (seen) — same as opening the chat.
    e.notification.close();
    e.waitUntil(postToClients({ type: 'a4chand-mark-read', chatId }));
    return;
  }
  if (action === 'reply' && chatId) {
    e.notification.close();
    const text = (e.reply || '').trim();
    if (text) e.waitUntil(postToClients({ type: 'a4chand-reply', chatId, text }));
    return;
  }
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clients) => {
      for (const c of clients) {
        if ('focus' in c) {
          c.focus();
          if (chatId) c.postMessage({ type: 'a4chand-open-chat', chatId });
          return;
        }
      }
      return self.clients.openWindow(url);
    })
  );
});
