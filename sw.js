// =======================================================================
// ⚡ MIRZAPUR MANDAL APP — SMART NETWORK-FIRST SERVICE WORKER
// Repo: Mirzapur-Mandal-App (Public) -> sw.js
// Hardened: Scope Lock + Query-Normalized Bounded Cache (Max 20 Entries) +
//           Redirect-Safe Navigate + HTTP 200/Public-Only Cache + waitUntil
// Auto-Wipes Old Caches | Zero Stale HTML/JS | Zero Phone Bloat | API-Bypass
// =======================================================================

const CACHE_NAME = "mirzapur-mandal-v4";
const SHELL_ASSETS = ["./", "./index.html", "./manifest.json"];
const MAX_CACHE_ENTRIES = 20;

function isWithinScope(urlHref) {
  const scope = (self.registration && self.registration.scope)
    ? self.registration.scope
    : `${self.location.origin}/`;
  return String(urlHref || "").startsWith(scope);
}

function normalizeCacheKey(url) {
  return `${url.origin}${url.pathname}`;
}

function isCacheableResponse(res) {
  if (!res || res.status !== 200 || res.type !== "basic" || res.redirected) return false;
  const cc = String(res.headers.get("Cache-Control") || "").toLowerCase();
  if (cc.includes("no-store") || cc.includes("private")) return false;
  return true;
}

async function putBoundedCache(cacheKey, resCopy) {
  try {
    const cache = await caches.open(CACHE_NAME);
    await cache.put(cacheKey, resCopy);
    const keys = await cache.keys();
    if (keys.length > MAX_CACHE_ENTRIES) {
      const excess = keys.length - MAX_CACHE_ENTRIES;
      for (let i = 0; i < excess; i++) {
        await cache.delete(keys[i]);
      }
    }
  } catch (_) {}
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

// 2. ACTIVATE: Delete ALL old caches (v1, v2, v3, etc.) & take immediate control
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

// 3. FETCH: Bypass APIs & POST | Network-First for HTML/JS/CSS | Bounded Cache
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

  // Never intercept non-HTTP(S), cross-origin, or out-of-scope requests
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.origin !== self.location.origin ||
    !isWithinScope(url.href)
  ) {
    return;
  }

  // Never cache API endpoints or the service worker file itself
  if (url.pathname.includes("/api/") || url.pathname.endsWith("/sw.js")) return;

  const cacheKey = normalizeCacheKey(url);

  const isDocOrCode =
    req.mode === "navigate" ||
    /\.(html|js|css|json)$/i.test(url.pathname) ||
    url.pathname.endsWith("/");

  if (isDocOrCode) {
    // Network-First: Always validate fresh GitHub Pages & Cloudflare UI updates (ETag-fast)
    event.respondWith(
      fetch(new Request(url.href, { cache: "no-cache", credentials: "same-origin", redirect: "follow" }))
        .then((res) => {
          if (res && res.redirected && req.mode === "navigate") {
            return Response.redirect(res.url, 302);
          }
          if (isCacheableResponse(res)) {
            const copy = res.clone();
            event.waitUntil(putBoundedCache(cacheKey, copy));
          }
          return res;
        })
        .catch(() =>
          caches.match(cacheKey).then((cached) => {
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

  // Static media (icons/images/fonts): Cache-First with bounded background refresh
  const isStaticMedia = /\.(png|jpe?g|webp|svg|ico|gif|woff2?)$/i.test(url.pathname);
  if (!isStaticMedia) return;

  event.respondWith(
    caches.match(cacheKey).then((cached) => {
      const networkFetch = fetch(new Request(url.href, { cache: "no-cache", credentials: "same-origin" }))
        .then((res) => {
          if (isCacheableResponse(res)) {
            const copy = res.clone();
            event.waitUntil(putBoundedCache(cacheKey, copy));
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
