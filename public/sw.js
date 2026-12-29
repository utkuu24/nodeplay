const CACHE = "nodeplay-shell-v1";
const PRECACHE = ["/manifest.json", "/icons/icon-192.png", "/icons/apple-touch-icon.png"];
const MAX_ENTRIES = 120;

const OFFLINE_HTML = `<!doctype html>
<html lang="tr"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>NodePlay — Çevrimdışı</title>
<style>
html,body{margin:0;height:100%;background:#0B0C0E;color:#F5F2EB;font-family:system-ui,-apple-system,sans-serif}
body{display:flex;align-items:center;justify-content:center;text-align:center;padding:24px}
p{color:#9CA3AF;line-height:1.6;max-width:28ch;margin:12px auto 24px}
button{font:inherit;border:0;border-radius:999px;padding:12px 24px;background:#F5F2EB;color:#0B0C0E;font-weight:600}
</style></head><body><main>
<h1>Bağlantı yok</h1>
<p>Sunucuya ulaşılamıyor. Ağ bağlantını kontrol edip tekrar dene.</p>
<button onclick="location.reload()">Tekrar dene</button>
</main></body></html>`;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(PRECACHE))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(request);
  if (hit) return hit;
  const response = await fetch(request);
  if (response.status === 200) {
    await cache.put(request, response.clone());
    const keys = await cache.keys();
    await Promise.all(keys.slice(0, Math.max(0, keys.length - MAX_ENTRIES)).map((k) => cache.delete(k)));
  }
  return response;
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET" || request.headers.has("range")) return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).catch(
        () => new Response(OFFLINE_HTML, { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } }),
      ),
    );
    return;
  }

  if (url.pathname.startsWith("/_next/static/") || url.pathname.startsWith("/icons/")) {
    event.respondWith(cacheFirst(request));
  }
});
