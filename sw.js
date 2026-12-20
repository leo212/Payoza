// Payoza service worker: shows push notifications for new expenses.
// Deliberately no fetch handler / offline cache, so the app itself always
// loads fresh from Firebase Hosting; this worker only handles push.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data?.json() || {}; } catch { /* fall through to defaults */ }
  // Always show a notification: iOS revokes push permission for silent pushes.
  e.waitUntil(self.registration.showNotification(d.title || 'Payoza', {
    body: d.body || 'הוצאה חדשה נוספה לארנק',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    tag: d.tag || 'payoza',
    lang: 'he',
    dir: 'rtl',
    data: { url: d.url || '/' },
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = e.notification.data?.url || '/';
  e.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      if (new URL(client.url).origin === self.location.origin) {
        await client.navigate(url).catch(() => {});
        return client.focus();
      }
    }
    return self.clients.openWindow(url);
  })());
});
