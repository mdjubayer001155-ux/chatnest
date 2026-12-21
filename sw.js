/* ChatNest service worker v3.
   - Installable PWA shell + offline fallback.
   - Updates: cache name is versioned; old caches are deleted on activate,
     skipWaiting + clients.claim take over immediately, and navigations are
     network-first with cache:'no-store' so GitHub Pages' HTTP cache
     (max-age=600) can never serve a stale index.html. The page reloads
     itself once when a new worker takes control (see index.html).
   - Handles Web Push payloads IF a push sender is configured later.
   - Never caches Firebase/API traffic or user data. */
const CACHE = 'chatnest-shell-v87';
const SHELL = ['./', './index.html', './manifest.webmanifest', './icon-192.png', './icon-512.png','./icon-maskable-512.png', './badge-192.png', './logo.jpg', './nest-ghost.jpg', './bird-logo.png','./j-logo.png','./login-bg2.jpg','./notify.mp3','./ringtone.mp3'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => Promise.all(SHELL.map((u) =>
        fetch(u, { cache: 'no-store' })
          .then((res) => { if (res.ok) return cache.put(u, res); })
          .catch(() => {})
      )))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  /* Never intercept blob:/data: URLs (photo previews and file reads);
     fetching them from the worker fails and breaks image sending. */
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  /* v87 speed: Firebase SDK (versioned, immutable) cache-first, so repeat
     opens do not re-download ~174KB of SDK over slow net. */
  if (url.origin === 'https://www.gstatic.com' && url.pathname.startsWith('/firebasejs/')) {
    event.respondWith(
      caches.match(req).then((hit) => hit || fetch(req).then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {}); }
        return res;
      }))
    );
    return;
  }
  if (url.origin !== self.location.origin) return;

  const isPage = req.mode === 'navigate' || /\/(?:index\.html)?$/.test(url.pathname);
  const isCode = /\.(?:js|webmanifest)$/.test(url.pathname) || /\/version\.json$/.test(url.pathname); /* v68: version.json কখনো cache নয়, auto update যাচাই */
  if (isPage) {
    /* Fast start: serve the cached shell instantly, refresh it in the
       background. A new service worker still takes over immediately
       (skipWaiting + controllerchange reload), so updates are not stuck. */
    event.respondWith(
      caches.match('./index.html', { ignoreSearch: true }).then((hit) => {
        const net = fetch(req, { cache: 'no-store' })
          .then((res) => {
            if (res.ok) {
              const copy = res.clone();
              caches.open(CACHE).then((cache) => cache.put('./index.html', copy)).catch(() => {});
            }
            return res;
          })
          .catch(() => hit);
        return hit || net;
      })
    );
    return;
  }
  if (isCode) {
    event.respondWith(
      fetch(req, { cache: 'no-store' })
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match(req, { ignoreSearch: true }))
    );
    return;
  }

  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then((hit) => {
      const net = fetch(req).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return res;
      }).catch(() => hit);
      return hit || net;
    })
  );
});

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) {
    data = { title: 'ChatNest', body: event.data ? event.data.text() : '' };
  }
  /* FCM পেলোডে title/body থাকে data.data বা data.notification-এ */
  const d = data.data || {}, n = data.notification || {};
  const title = String(d.title || n.title || data.title || 'ChatNest').slice(0, 80);
  const isCall = (d.kind || data.kind) === 'call';
  const senderIcon = String(d.icon || data.icon || '');
  const options = {
    body: String(d.body || n.body || data.body || 'নতুন মেসেজ এসেছে').slice(0, 160),
    vibrate: isCall ? [500, 200, 500, 200, 500, 200, 500] : [80, 40, 80],
    renotify: true,
    silent: false,
    requireInteraction: isCall,
    icon: /^https:\/\//.test(senderIcon) ? senderIcon : new URL('./icon-192.png', self.registration.scope).href,
    badge: new URL('./badge-192.png', self.registration.scope).href,
    tag: 'chatnest-' + title.slice(0, 40),
    data: { url: d.url || data.url || './index.html' }
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || './index.html';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          try { client.postMessage({ type: 'cn-open-chat', url: target }); } catch (e) {}
          return client.focus();
        }
      }
      return self.clients.openWindow(target);
    })
  );
});
