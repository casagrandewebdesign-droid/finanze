// Il vecchio service worker si disinstalla da solo: cancella la sua cache e porta le pagine aperte alla nuova app.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    const k = await caches.keys();
    await Promise.all(k.filter(x => x.startsWith('finanze-')).map(x => caches.delete(x)));
    await self.registration.unregister();
    const pagine = await self.clients.matchAll({ type: 'window' });
    pagine.forEach(c => { if (!c.url.includes('/nuova/')) c.navigate(new URL('nuova/', self.registration.scope).href); });
  })());
});
