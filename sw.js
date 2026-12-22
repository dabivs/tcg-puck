// Offline cache for the app shell. Firmware files always come from the network
// first so an update is never stale.
const CACHE = "tcg-puck-v7";
const SHELL = ["./", "index.html", "style.css", "app.js", "manifest.webmanifest", "icons/puck-192.png", "icons/puck-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  const firmware = url.pathname.includes("/firmware/");
  if (firmware || url.origin === location.origin) {
    // network first, cache as fallback (so it still opens offline)
    e.respondWith(
      fetch(e.request).then((r) => {
        if (r.ok) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
        return r;
      }).catch(() => caches.match(e.request))
    );
  } else {
    // CDN files (esptool-js, fonts): cache first
    e.respondWith(caches.match(e.request).then((hit) => hit || fetch(e.request).then((r) => {
      const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); return r;
    })));
  }
});
