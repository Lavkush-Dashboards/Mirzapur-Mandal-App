// =======================================================================
// ⚡ MIRZAPUR MANDAL APP — SMART SPEED + VERSION-SAFE SERVICE WORKER
// Repo: Mirzapur-Mandal-App (Public) -> sw.js
// Hardened: Scope Lock + Strict Versioned Cache Key (?v=N) +
//           SWR for Versioned Cloudflare UI + Bounded-Timeout Network-First
//           + Redirect-Safe Navigate + HTTP 200/Public-Only Cache + waitUntil
// Auto-Wipes Old Caches | Zero Stale HTML/JS | Zero Phone Bloat | API-Bypass
// =======================================================================

const CACHE_NAME = "mirzapur-mandal-v5";
const SHELL_ASSETS = ["./", "./index.html", "./manifest.json"];
const MAX_CACHE_ENTRIES = 20;
const DOC_NET_RACE_MS = 2200;
const DOC_NET_HARD_TIMEOUT_MS = 8000;
const DOC_COLD_TIMEOUT_MS = 12000;

function isWithinScope(urlHref) {
  const scope = (self.registration && self.registration.scope)
    ? self.registration.scope
    : `${self.location.origin}/`;
  return String(urlHref || "").startsWith(scope);
}

function normalizeCacheKey(url) {
  return `${url.origin}${url.pathname}`;
}

function getVersionedUiCacheKey(url) {
  if (!url.pathname.includes("/cloudflare-ui/")) return "";
  if (!/\.(html|js|css|json)$/i.test(url.pathname)) return "";
  const v = url.searchParams.get("v");
  if (!v || !/^[a-zA-Z0-9._-]{1,32}$/.test(v)) return "";
  return `${url.origin}${url.pathname}?v=${v}`;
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

// 2. ACTIVATE: Delete ALL old caches (v1, v2, v3, v4, etc.) & take immediate control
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

// 3. FETCH: Bypass APIs & POST | SWR for Versioned UI | Fast Bounded Network-First for Shell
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

  // Versioned Cloudflare UI (?v=N): Instant Stale-While-Revalidate + Background Refresh
  // Cache key includes ?v=N so new deployments (e.g. ?v=5) bypass old cache immediately.
  const versionedUiKey = getVersionedUiCacheKey(url);
  if (versionedUiKey) {
    let settleBg = null;
    const bgDone = new Promise((resolve) => { settleBg = resolve; });
    event.waitUntil(bgDone);

    event.respondWith(
      caches.match(versionedUiKey).then((cached) => {
        let cacheWrite = Promise.resolve();
        const networkFetch = fetch(
          new Request(url.href, { cache: "no-cache", credentials: "same-origin", redirect: "follow" })
        )
          .then((res) => {
            if (res && res.redirected && req.mode === "navigate") {
              return Response.redirect(res.url, 302);
            }
            if (res && res.status >= 500 && cached) {
              return cached;
            }
            if (isCacheableResponse(res)) {
              cacheWrite = putBoundedCache(versionedUiKey, res.clone());
            }
            return res;
          })
          .catch(() => cached || offlineResponse(req.mode === "navigate"))
          .finally(() =>
            Promise.resolve(cacheWrite)
              .catch(() => {})
              .finally(() => { if (settleBg) settleBg(); })
          );

        if (cached) {
          return cached;
        }
        return networkFetch;
      }).catch(() => {
        if (settleBg) settleBg();
        return offlineResponse(req.mode === "navigate");
      })
    );
    return;
  }

  const cacheKey = normalizeCacheKey(url);
  const isDocOrCode =
    req.mode === "navigate" ||
    /\.(html|js|css|json)$/i.test(url.pathname) ||
    url.pathname.endsWith("/");

  if (isDocOrCode) {
    // Bounded-Timeout Network-First: Fresh GitHub Pages shell when fast; instant cache fallback on slow/offline networks
    let settleBg = null;
    const bgDone = new Promise((resolve) => { settleBg = resolve; });
    event.waitUntil(bgDone);

    const findCachedDoc = () =>
      caches.match(cacheKey).then((directHit) => {
        if (directHit) return directHit;
        if (req.mode === "navigate") {
          return caches.match("./index.html").then((idx) => idx || caches.match("./"));
        }
        return null;
      });

    event.respondWith(
      findCachedDoc()
        .then((cached) => {
          const timeoutMs = cached ? DOC_NET_HARD_TIMEOUT_MS : DOC_COLD_TIMEOUT_MS;
          const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
          const abortTimer = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, timeoutMs) : null;
          let cacheWrite = Promise.resolve();

          const netPromise = fetch(
            new Request(url.href, {
              cache: "no-cache",
              credentials: "same-origin",
              redirect: "follow",
              signal: ctrl ? ctrl.signal : undefined
            })
          )
            .then((res) => {
              if (res && res.redirected && req.mode === "navigate") {
                return Response.redirect(res.url, 302);
              }
              if (res && res.status >= 500 && cached) {
                return cached;
              }
              if (isCacheableResponse(res)) {
                cacheWrite = putBoundedCache(cacheKey, res.clone());
              }
              return res;
            })
            .catch(() => cached || offlineResponse(req.mode === "navigate"))
            .finally(() => {
              if (abortTimer) clearTimeout(abortTimer);
              return Promise.resolve(cacheWrite)
                .catch(() => {})
                .finally(() => { if (settleBg) settleBg(); });
            });

          if (!cached) {
            return netPromise;
          }

          let raceTimer = null;
          return Promise.race([
            netPromise.then((res) => {
              if (raceTimer) clearTimeout(raceTimer);
              return res;
            }),
            new Promise((resolve) => {
              raceTimer = setTimeout(() => resolve(cached), DOC_NET_RACE_MS);
            })
          ]);
        })
        .catch(() => {
          if (settleBg) settleBg();
          return offlineResponse(req.mode === "navigate");
        })
    );
    return;
  }

  // Static media (icons/images/fonts): Cache-First with bounded background refresh
  const isStaticMedia = /\.(png|jpe?g|webp|svg|ico|gif|woff2?)$/i.test(url.pathname);
  if (!isStaticMedia) return;

  let settleMediaBg = null;
  const mediaBgDone = new Promise((resolve) => { settleMediaBg = resolve; });
  event.waitUntil(mediaBgDone);

  event.respondWith(
    caches.match(cacheKey).then((cached) => {
      let cacheWrite = Promise.resolve();
      const networkFetch = fetch(new Request(url.href, { cache: "no-cache", credentials: "same-origin" }))
        .then((res) => {
          if (isCacheableResponse(res)) {
            cacheWrite = putBoundedCache(cacheKey, res.clone());
          }
          return res;
        })
        .catch(() => cached || offlineResponse(false))
        .finally(() =>
          Promise.resolve(cacheWrite)
            .catch(() => {})
            .finally(() => { if (settleMediaBg) settleMediaBg(); })
        );

      if (cached) {
        return cached;
      }
      return networkFetch;
    }).catch(() => {
      if (settleMediaBg) settleMediaBg();
      return offlineResponse(false);
    })
  );
});
