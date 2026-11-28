// Shows "It's Your Turn!" notifications, and opens the right game when one is tapped.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) {}
  e.waitUntil((async () => {
    await self.registration.showNotification(d.title || 'It’s Your Turn!', {
      body: d.body || 'Your opponent has played. Tap to take your turn.',
      tag: d.tag || 'turn',
      icon: 'icon-192.png',
      data: { url: d.url || './' },
    });
    // the icon badge counts the games with a notification waiting (one notification per game)
    try { const notes = await self.registration.getNotifications(); await self.navigator.setAppBadge?.(new Set(notes.map(n => n.tag)).size || 1); } catch (err) {}
    for (const c of await self.clients.matchAll({ type: 'window', includeUncontrolled: true })) c.postMessage({ push: d.tag || '' });
  })());
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = e.notification.data?.url || './';
  let code = null; try { code = new URL(url, self.location.href).searchParams.get('g'); } catch (err) {}
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) if ('focus' in c) { if (code) c.postMessage({ open: code }); return c.focus(); }
    return self.clients.openWindow(url);
  }));
});
