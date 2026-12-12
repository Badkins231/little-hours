// Offline support: try the network first (so updates show up), fall back to the cached copy.
// Unread count for the number on the Home Screen icon. The app sets it back to 0 when it's opened.
const BADGE_CACHE = 'ch-badge', badgeKey = () => new URL('__badge', self.registration.scope).href;
async function bumpBadge() {
  const c = await caches.open(BADGE_CACHE), r = await c.match(badgeKey());
  const n = (r ? (+(await r.text()) || 0) : 0) + 1;
  await c.put(badgeKey(), new Response(String(n)));
  if (self.navigator.setAppBadge) await self.navigator.setAppBadge(n);
}
const CACHE = 'couplehours-v59';
const ASSETS = ['./', './index.html', './manifest.webmanifest', './icon-192.png', './icon-512.png', './apple-touch-icon.png', './config.js', './qr.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)));
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE && k !== BADGE_CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(
    fetch(e.request.url, { cache: "no-cache", credentials: "same-origin" })   // always ask GitHub for the newest copy (skip the 10-minute browser cache)
      .then(res => {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(e.request, copy));
        return res;
      })
      .catch(() => caches.match(e.request).then(r => r || caches.match('./index.html')))
  );
});

// Notifications sent by the Couple Hours worker.
self.addEventListener('push', e => {
  let m = {};
  try { m = e.data ? e.data.json() : {}; } catch { m = { body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(m.title || "Couple Hours", {
    body: m.body || "", icon: "./icon-192.png", badge: "./icon-192.png", data: { url: m.url || "./" }
  }).then(bumpBadge)
    .catch(() => {}));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || './';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    const open = list.find(c => c.url.startsWith(self.registration.scope));
    if (open) { open.postMessage({ url }); return open.focus(); }   // the app jumps to the tab the notification is about
    return self.clients.openWindow(url);
  }));
});
