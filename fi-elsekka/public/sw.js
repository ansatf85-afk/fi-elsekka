self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data.json(); } catch (_) { d = { title: 'في السكة', body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'في السكة', {
    body: d.body || '', tag: d.tag, renotify: true, icon: '/icon.png', badge: '/icon.png',
    dir: 'rtl', lang: 'ar', vibrate: [250, 120, 250, 120, 250], requireInteraction: true, data: { url: d.url || '/' }
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async list => {
    for (const c of list) if ('focus' in c) {
      await c.focus();
      if (url !== '/' && 'navigate' in c) { try { await c.navigate(url); } catch (_) {} }   // ينقل للصفحة المطلوبة (زي #admin)
      return;
    }
    return self.clients.openWindow(url);
  }));
});
