const scope = self.registration.scope;
const config = new URL('config.js', scope).href;
const cacheName = 'baba-club-shell-v23-' + scope;
const assets = ['./','./index.html','./app.js','./trip-push.js','./manifest.json','./baba-logo-192.png','./baba-logo-512.png','./team-baba-header-logo.jpg'];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    await cache.addAll(assets.map(path => new Request(new URL(path, scope), {cache:'reload'})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for(const key of await caches.keys()) if((key.startsWith('baba-test-shell-') || key.startsWith('baba-club-shell-')) && key.endsWith(scope) && key !== cacheName) await caches.delete(key);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || !url.href.startsWith(scope) || url.search || url.pathname.includes('/share/')) return;
  event.respondWith((async () => {
    const cache = await caches.open(cacheName);
    if (url.href === config || event.request.mode === 'navigate' || url.href === scope || url.href === new URL('index.html', scope).href) {
      const controller = new AbortController();
      const saved = await cache.match(event.request);
      const timer = saved && setTimeout(() => controller.abort(), 3000);
      try {
        const response = await fetch(event.request, {cache:'no-store',signal:controller.signal});
        if (!response.ok) throw new Error('App resource unavailable');
        await cache.put(event.request, response.clone());
        return response;
      } catch (error) {
        if (saved) return saved;
        throw error;
      } finally {clearTimeout(timer);}
    }
    return await cache.match(event.request) || fetch(event.request);
  })());
});

self.addEventListener('push', event => {
  if (!event.data) return;
  const change = event.data.json();
  if (change.kind!=='membership' && !/^[a-f0-9-]{36}$/i.test(change.trip)) return;
  event.waitUntil(self.registration.showNotification(change.title || '팀바바 출조', {
    body: change.body, icon: new URL('baba-logo-192.png', scope).href,
    tag: 'baba-event-' + change.id, data: {trip: change.trip,kind:change.kind}
  }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const trip = event.notification.data?.trip;
  const target = new URL('./', scope);
  if(event.notification.data?.kind==='membership')target.searchParams.set('view','membership');
  else if(/^[a-f0-9-]{36}$/i.test(trip))target.searchParams.set('trip',trip);
  else return;
  event.waitUntil(self.clients.openWindow(target.href));
});
