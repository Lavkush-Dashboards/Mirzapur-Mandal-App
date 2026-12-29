// =======================================================================
// ⚡ MIRZAPUR MANDAL APP — SMART NETWORK-FIRST SERVICE WORKER
// Repo: Mirzapur-Mandal-App (Public) -> sw.js
// Auto-Wipes Old Caches | Zero Stale HTML/JS | API-Bypass | PWA Safe
// =======================================================================

const CACHE_NAME = "mirzapur-mandal-v2";
const SHELL_ASSETS = ["./", "./index.html", "./manifest.json"];

// 1. INSTALL: Cache minimal shell safely & activate immediately
self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.allSettled(
        SHELL_ASSETS.map((asset) =>
          fetch(new Request(asset, { cache: "no-cache" }))
            .then((res) => (res && res.ok ? cache.put(asset, res) : null))
            .catch(() => null)
        )
      )
    )
  );
});

// 2. ACTIVATE: Delete ALL old caches (including mirzapur-mandal-v1) & take control
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.map((key) => (key !== CACHE_NAME ? caches.delete(key) : null))
        )
      )
      .then(() => self.clients.claim())
  );
});

// 3. FETCH: Bypass APIs & POST | Network-First for HTML/JS/CSS | Offline Fallback
self.addEventListener("fetch", (event) => {
  const req = event.request;

  // Never intercept POST/PUT/DELETE or non-GET requests (Cloudflare /api/rpc etc.)
  if (req.method !== "GET") return;

  const url = new URL(req.url);

  // Never intercept cross-origin requests (Cloudflare Workers, Apps Script, CDNs)
  if (url.origin !== self.location.origin) return;

  // Never cache API endpoints or the service worker file itself
  if (url.pathname.includes("/api/") || url.pathname.endsWith("/sw.js")) return;

  const isDocOrCode =
    req.mode === "navigate" ||
    /\.(html|js|css|json)$/i.test(url.pathname) ||
    url.pathname.endsWith("/");

  if (isDocOrCode) {
    // Network-First: Always pick up fresh GitHub Pages & Cloudflare router updates
    event.respondWith(
      fetch(new Request(url.href, { cache: "no-cache", credentials: "same-origin" }))
        .then((res) => {
          if (res && res.ok && res.type === "basic") {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() =>
          caches.match(req).then((cached) => {
            if (cached) return cached;
            if (req.mode === "navigate") return caches.match("./index.html") || caches.match("./");
            return new Response("Offline", { status: 503, statusText: "Offline" });
          })
        )
    );
    return;
  }

  // Static media (icons/images): Cache-First with background refresh
  event.respondWith(
    caches.match(req).then((cached) => {
      const networkFetch = fetch(req)
        .then((res) => {
          if (res && res.ok && res.type === "basic") {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => cached);
      return cached || networkFetch;
    })
  );
});
