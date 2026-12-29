// =======================================================================
// ⚡ MIRZAPUR MANDAL APP — SMART NETWORK-FIRST SERVICE WORKER
// Repo: Mirzapur-Mandal-App (Public) -> sw.js
// Hardened: Safe Offline Promise Fallback + HTTP 200-Only Cache + waitUntil
// Auto-Wipes Old Caches | Zero Stale HTML/JS | API-Bypass | PWA Safe
// =======================================================================

const CACHE_NAME = "mirzapur-mandal-v3";
const SHELL_ASSETS = ["./", "./index.html", "./manifest.json"];

function isCacheableResponse(res) {
  return !!(res && res.status === 200 && res.type === "basic");
}

function offlineResponse(isNavigate) {
  if (isNavigate) {
    return new Response(
      "<!DOCTYPE html><html lang='hi'><head><meta charset='UTF-8'><meta name='viewport' content='width=device-width,initial-scale=1'><title>Offline</title></head><body style='font-family:sans-serif;text-align:center;padding:40px 20px;color:#334155;'><h3>इंटरनेट कनेक्शन नहीं है</h3><p>कृपया नेटवर्क जांच कर पुनः प्रयास करें।</p></body></html>",
      { status: 503, statusText: "Offline", headers: { "Content-Type": "text/html; charset=utf-8" } }
    );
  }
  return new Response("Offline", { status: 503, statusText: "Offline" });
}

// 1. INSTALL: Cache minimal shell safely & activate immediately
self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.allSettled(
        SHELL_ASSETS.map((asset) =>
          fetch(new Request(asset, { cache: "no-cache", credentials: "same-origin" }))
            .then((res) => (isCacheableResponse(res) ? cache.put(asset, res) : null))
            .catch(() => null)
        )
      )
    )
  );
});

// 2. ACTIVATE: Delete ALL old caches (v1, v2, etc.) & take immediate control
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

// 3. FETCH: Bypass APIs & POST | Network-First for HTML/JS/CSS | Safe Offline Fallback
self.addEventListener("fetch", (event) => {
  const req = event.request;

  // Never intercept POST/PUT/DELETE or non-GET requests (Cloudflare /api/rpc etc.)
  if (req.method !== "GET") return;

  let url;
  try {
    url = new URL(req.url);
  } catch (_) {
    return;
  }

  // Never intercept non-HTTP(S) or cross-origin requests (Cloudflare, Apps Script, CDNs)
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.origin !== self.location.origin) {
    return;
  }

  // Never cache API endpoints or the service worker file itself
  if (url.pathname.includes("/api/") || url.pathname.endsWith("/sw.js")) return;

  const isDocOrCode =
    req.mode === "navigate" ||
    /\.(html|js|css|json)$/i.test(url.pathname) ||
    url.pathname.endsWith("/");

  if (isDocOrCode) {
    // Network-First: Always pick up fresh GitHub Pages & Cloudflare router updates
    event.respondWith(
      fetch(new Request(url.href, { cache: "no-cache", credentials: "same-origin", redirect: "follow" }))
        .then((res) => {
          if (isCacheableResponse(res)) {
            const copy = res.clone();
            event.waitUntil(
              caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {})
            );
          }
          return res;
        })
        .catch(() =>
          caches.match(req).then((cached) => {
            if (cached) return cached;
            if (req.mode === "navigate") {
              return caches.match("./index.html").then((idx) =>
                idx || caches.match("./").then((root) => root || offlineResponse(true))
              );
            }
            return offlineResponse(false);
          })
        )
    );
    return;
  }

  // Static media (icons/images): Cache-First with safe background refresh
  event.respondWith(
    caches.match(req).then((cached) => {
      const networkFetch = fetch(req)
        .then((res) => {
          if (isCacheableResponse(res)) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => cached || offlineResponse(false));

      if (cached) {
        event.waitUntil(networkFetch.catch(() => {}));
        return cached;
      }
      return networkFetch;
    })
  );
});
