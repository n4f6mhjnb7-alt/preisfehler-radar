// Service Worker: App offline startfähig machen, Daten immer frisch laden
const CACHE = "pf-v2";
const SHELL = ["./", "index.html", "style.css", "app.js", "icons/logo.svg", "icons/icon-192.png", "manifest.webmanifest"];
self.addEventListener("install", e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;
  // Netzwerk zuerst, Cache als Rückfall (offline)
  e.respondWith(fetch(e.request).then(r => {
    if (r.ok && e.request.method === "GET") { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
    return r;
  }).catch(() => caches.match(e.request, { ignoreSearch: true })));
});
self.addEventListener("notificationclick", e => {
  e.notification.close();
  if (e.notification.data) e.waitUntil(clients.openWindow(e.notification.data));
});
