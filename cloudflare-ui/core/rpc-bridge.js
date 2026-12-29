// =======================================================================
// 🌉 CLOUDFLARE PAGES RPC BRIDGE (Turbo Cached google.script.run Emulator)
// Repo: Mirzapur-Mandal-App (Public) -> cloudflare-ui/core/rpc-bridge.js
// Connects GitHub Pages UI securely to Private Cloudflare Pages (*.pages.dev)
// Zero Query-Param Override (Prevents Credential Redirect / Phishing)
// =======================================================================

(function initMzpCloudflareBridge(global) {
  "use strict";

  // 🔒 Real Cloudflare Pages Backend URL (no trailing slash)
  const CF_API_BASE = "https://mzp-mndl-app.pages.dev".replace(/\/+$/, "");

  const CLIENT_HEADER_VALUE = "mzp-cf-ui-v1";
  const DEFAULT_TIMEOUT_MS = 35000;
  const HEAVY_TIMEOUT_MS = 90000;

  // Client-side memory cache settings (instant panel switches + safe auto-clear)
  const UI_CACHE_TTL_MS = 300000;        // 5 min for Panel HTML & Sidebar Menus
  const EXT_UI_CACHE_TTL_MS = 180000;    // 3 min for Panel Extensions list/UI
  const READ_RPC_CACHE_TTL_MS = 50000;   // 50 sec for read-only stats/search/report RPCs
  const MAX_CLIENT_CACHE_ENTRIES = 60;

  const _rpcCache = new Map();           // cacheKey -> { scope, expMs, value }
  const _inFlightRpcs = new Map();       // cacheKey -> Promise
  let _lastActiveUser = "";

  // Warm up DNS + TLS handshake before user even clicks Login
  (function preconnectBackend() {
    try {
      if (!global.document || !global.document.head) return;
      if (global.document.querySelector('link[data-mzp-preconnect="1"]')) return;
      const link = global.document.createElement("link");
      link.rel = "preconnect";
      link.href = CF_API_BASE;
      link.crossOrigin = "anonymous";
      link.setAttribute("data-mzp-preconnect", "1");
      global.document.head.appendChild(link);
    } catch (_) {}
  })();

  // Heavy operations that scan multiple sheets, run OCR, or generate PDFs
  const HEAVY_ACTION_HINTS = [
    "sync",
    "ocr",
    "pdf",
    "export",
    "report",
    "migrate",
    "filter",
    "getallrecords",
    "getsocialmediareportdata"
  ];

  const UI_LOADER_FNS = {
    getAdminPanelUI: UI_CACHE_TTL_MS,
    getUsersPanelUI: UI_CACHE_TTL_MS,
    getSatsangUI: UI_CACHE_TTL_MS,
    getSocialMediaUI: UI_CACHE_TTL_MS,
    getPanelMenuHtml: UI_CACHE_TTL_MS,
    loadDynamicPluginUI: UI_CACHE_TTL_MS
  };

  const FULL_RESET_FNS = {
    processLoginWithTracking: true,
    verifyLoginChallengeOtp: true,
    verifyAndReset: true,
    logoutSession: true,
    setServerModeStatus: true,
    refreshSystemConfigCache: true
  };

  const PANEL_DISPATCHERS = {
    dispatchAdminRpc: true,
    dispatchSangatRpc: true,
    dispatchNonLocalRpc: true,
    dispatchSocialMediaRpc: true,
    dispatchSatsangRpc: true
  };

  const READ_ONLY_ACTION_RE = /^(get|fetch|list|load|search|filter|read|stats|report|view|check|find|count|summary|dashboard)/i;
  const MUTATING_ACTION_RE = /(save|add|create|insert|update|edit|delete|del|remove|rem|reset|clear|block|unblock|sync|send|verify|migrate|set|toggle|submit|mark|approve|reject|transfer|move|write|log|logout|login|ping|heartbeat)/i;
  const NO_CACHE_SIDE_EFFECT_RE = /(upload|export|pdf|ocr|download|print)/i;

  function fastHash(str) {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    const s = String(str || "");
    for (let i = 0; i < s.length; i++) {
      const ch = s.charCodeAt(i);
      h1 ^= ch;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= ch + i;
      h2 = Math.imul(h2, 0x85ebca6b);
    }
    return (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36);
  }

  function safeClone(val) {
    if (val === null || val === undefined || typeof val !== "object") return val;
    try {
      return JSON.parse(JSON.stringify(val));
    } catch (_) {
      return val;
    }
  }

  function getActiveUserSignature() {
    try {
      return String((global.localStorage && global.localStorage.getItem("uM")) || "").trim();
    } catch (_) {
      return "";
    }
  }

  function clearClientCache(scopeOpt) {
    if (!scopeOpt || scopeOpt === "ALL") {
      _rpcCache.clear();
      return;
    }
    const scopes = Array.isArray(scopeOpt) ? scopeOpt : [scopeOpt];
    for (const [k, entry] of _rpcCache.entries()) {
      if (entry && scopes.includes(entry.scope)) {
        _rpcCache.delete(k);
      }
    }
  }

  function setBoundedCache(key, entry) {
    if (_rpcCache.size >= MAX_CLIENT_CACHE_ENTRIES && !_rpcCache.has(key)) {
      const oldestKey = _rpcCache.keys().next().value;
      if (oldestKey !== undefined) _rpcCache.delete(oldestKey);
    }
    _rpcCache.set(key, entry);
  }

  function classifyRpc(fnName, args) {
    const fn = String(fnName || "").trim();
    const list = Array.isArray(args) ? args : [];

    if (FULL_RESET_FNS[fn]) {
      return { cacheable: false, ttlMs: 0, scope: "sys", invalidates: "ALL" };
    }

    if (UI_LOADER_FNS[fn]) {
      return { cacheable: true, ttlMs: UI_LOADER_FNS[fn], scope: "ui", invalidates: null };
    }

    if (fn === "dispatchPanelExt") {
      const op = String(list[0] || "").trim().toLowerCase();
      if (op === "list" || op === "ui") {
        return { cacheable: true, ttlMs: EXT_UI_CACHE_TTL_MS, scope: "ext", invalidates: null };
      }
      const act = String(list[3] || "").trim();
      if (act && READ_ONLY_ACTION_RE.test(act) && !MUTATING_ACTION_RE.test(act) && !NO_CACHE_SIDE_EFFECT_RE.test(act)) {
        return { cacheable: true, ttlMs: READ_RPC_CACHE_TTL_MS, scope: "ext", invalidates: null };
      }
      if (NO_CACHE_SIDE_EFFECT_RE.test(act)) {
        return { cacheable: false, ttlMs: 0, scope: "ext", invalidates: null };
      }
      return { cacheable: false, ttlMs: 0, scope: "ext", invalidates: "ALL" };
    }

    if (PANEL_DISPATCHERS[fn]) {
      const act = String(list[0] || "").trim();
      if (NO_CACHE_SIDE_EFFECT_RE.test(act)) {
        return { cacheable: false, ttlMs: 0, scope: fn, invalidates: null };
      }
      if (act && READ_ONLY_ACTION_RE.test(act) && !MUTATING_ACTION_RE.test(act)) {
        return { cacheable: true, ttlMs: READ_RPC_CACHE_TTL_MS, scope: fn, invalidates: null };
      }
      // Mutating action: clear relevant panel caches immediately
      if (fn === "dispatchAdminRpc") {
        return { cacheable: false, ttlMs: 0, scope: fn, invalidates: "ALL" };
      }
      if (fn === "dispatchSangatRpc" || fn === "dispatchNonLocalRpc") {
        return { cacheable: false, ttlMs: 0, scope: fn, invalidates: ["dispatchSangatRpc", "dispatchNonLocalRpc"] };
      }
      return { cacheable: false, ttlMs: 0, scope: fn, invalidates: [fn] };
    }

    return { cacheable: false, ttlMs: 0, scope: "misc", invalidates: null };
  }

  function isCacheableResult(result) {
    if (result === null || result === undefined || result === "") return false;
    if (result === "Security Violation") return false;
    if (typeof result === "object") {
      if (result.success === false || result.ok === false || result.error) return false;
    }
    return true;
  }

  function buildRpcCacheKey(fnName, args, userSig) {
    let serialized = "";
    try {
      serialized = JSON.stringify(args || []);
    } catch (_) {
      return "";
    }
    return `${fnName}:${fastHash(`${userSig}|${serialized}`)}`;
  }

  function resolveTimeoutMs(fnName, args) {
    const fnLow = String(fnName || "").toLowerCase();
    const actLow = (Array.isArray(args) && typeof args[0] === "string") ? args[0].toLowerCase() : "";
    const subActLow = (Array.isArray(args) && typeof args[3] === "string") ? args[3].toLowerCase() : "";
    const combined = `${fnLow} ${actLow} ${subActLow}`;
    for (let i = 0; i < HEAVY_ACTION_HINTS.length; i++) {
      if (combined.includes(HEAVY_ACTION_HINTS[i])) return HEAVY_TIMEOUT_MS;
    }
    return DEFAULT_TIMEOUT_MS;
  }

  function buildFriendlyNetworkError(err, isTimeout) {
    if (isTimeout) {
      return new Error("सर्वर से जवाब मिलने में अधिक समय लग रहा है (Timeout)। कृपया नेटवर्क जांच कर पुनः प्रयास करें।");
    }
    if (err && err.message && /failed to fetch|networkerror|load failed/i.test(err.message)) {
      return new Error("इंटरनेट या Cloudflare सर्वर से संपर्क नहीं हो सका। कृपया कनेक्शन जांचें।");
    }
    return err instanceof Error ? err : new Error(String(err || "अज्ञात सर्वर त्रुटि"));
  }

  async function executeNetworkRpc(fnName, args, opts) {
    const o = opts || {};
    const timeoutMs = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : resolveTimeoutMs(fnName, args);
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    let timedOut = false;
    const timerId = controller
      ? setTimeout(function () {
          timedOut = true;
          try { controller.abort(); } catch (_) {}
        }, timeoutMs)
      : null;

    try {
      const resp = await fetch(`${CF_API_BASE}/api/rpc`, {
        method: "POST",
        mode: "cors",
        credentials: "omit",
        cache: "no-store",
        headers: {
          "Content-Type": "application/json",
          "X-MZP-Client": CLIENT_HEADER_VALUE
        },
        body: JSON.stringify({
          fn: String(fnName || "").trim(),
          args: Array.isArray(args) ? args : []
        }),
        signal: controller ? controller.signal : undefined
      });

      const rawText = await resp.text();
      let parsed = null;
      try { parsed = rawText ? JSON.parse(rawText) : null; } catch (_) {}

      if (resp.status === 403 && parsed && parsed.msg === "Security Violation") {
        clearClientCache("ALL");
        return "Security Violation";
      }

      if (!resp.ok || !parsed || parsed.ok !== true) {
        const msg = (parsed && (parsed.error || parsed.msg))
          ? String(parsed.error || parsed.msg)
          : `सर्वर त्रुटि (HTTP ${resp.status})`;
        throw new Error(msg);
      }

      return parsed.result;
    } catch (err) {
      throw buildFriendlyNetworkError(err, timedOut);
    } finally {
      if (timerId) clearTimeout(timerId);
    }
  }

  async function invokeRpc(fnName, args, opts) {
    const cleanFn = String(fnName || "").trim();
    const callArgs = Array.isArray(args) ? args : [];
    const o = opts || {};

    // Clear cache automatically if active logged-in account changed
    const curUser = getActiveUserSignature();
    if (_lastActiveUser && curUser !== _lastActiveUser) {
      clearClientCache("ALL");
    }
    _lastActiveUser = curUser;

    const meta = classifyRpc(cleanFn, callArgs);
    const canCache = meta.cacheable && !o.bypassCache;
    const cacheKey = canCache ? buildRpcCacheKey(cleanFn, callArgs, curUser) : "";

    if (canCache && cacheKey) {
      const hit = _rpcCache.get(cacheKey);
      if (hit && hit.expMs > Date.now()) {
        return safeClone(hit.value);
      }
      if (hit) _rpcCache.delete(cacheKey);

      if (_inFlightRpcs.has(cacheKey)) {
        const shared = await _inFlightRpcs.get(cacheKey);
        return safeClone(shared);
      }
    }

    const reqPromise = executeNetworkRpc(cleanFn, callArgs, o);
    if (canCache && cacheKey) _inFlightRpcs.set(cacheKey, reqPromise);

    try {
      const result = await reqPromise;

      if (result === "Security Violation") {
        clearClientCache("ALL");
        return result;
      }

      if (meta.invalidates) {
        clearClientCache(meta.invalidates);
      } else if (canCache && cacheKey && isCacheableResult(result)) {
        setBoundedCache(cacheKey, {
          scope: meta.scope,
          expMs: Date.now() + meta.ttlMs,
          value: safeClone(result)
        });
      }

      return safeClone(result);
    } finally {
      if (canCache && cacheKey) _inFlightRpcs.delete(cacheKey);
    }
  }

  async function fetchServerMode(timeoutMs) {
    const ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : 2500;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timerId = controller
      ? setTimeout(function () {
          try { controller.abort(); } catch (_) {}
        }, ms)
      : null;

    try {
      const resp = await fetch(`${CF_API_BASE}/api/server-mode`, {
        method: "GET",
        mode: "cors",
        credentials: "omit",
        cache: "no-store",
        headers: { "X-MZP-Client": CLIENT_HEADER_VALUE },
        signal: controller ? controller.signal : undefined
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      if (!data || data.ok !== true) throw new Error("Invalid mode response");
      return data;
    } finally {
      if (timerId) clearTimeout(timerId);
    }
  }

  // Immutable chainable builder mirroring google.script.run semantics exactly
  function createRunner(state) {
    const cur = {
      successHandler: state && state.successHandler ? state.successHandler : null,
      failureHandler: state && state.failureHandler ? state.failureHandler : null,
      userObject: state ? state.userObject : undefined
    };

    return new Proxy({}, {
      get: function (_target, prop) {
        if (prop === "__mzpBridge") return true;
        if (prop === "then" || typeof prop === "symbol") return undefined;

        if (prop === "withSuccessHandler") {
          return function (fn) {
            return createRunner({
              successHandler: typeof fn === "function" ? fn : null,
              failureHandler: cur.failureHandler,
              userObject: cur.userObject
            });
          };
        }

        if (prop === "withFailureHandler") {
          return function (fn) {
            return createRunner({
              successHandler: cur.successHandler,
              failureHandler: typeof fn === "function" ? fn : null,
              userObject: cur.userObject
            });
          };
        }

        if (prop === "withUserObject") {
          return function (obj) {
            return createRunner({
              successHandler: cur.successHandler,
              failureHandler: cur.failureHandler,
              userObject: obj
            });
          };
        }

        // Any other property is treated as a whitelisted backend RPC function name
        return function () {
          const callArgs = Array.prototype.slice.call(arguments);
          invokeRpc(String(prop), callArgs)
            .then(function (result) {
              if (typeof cur.successHandler === "function") {
                cur.successHandler(result, cur.userObject);
              }
            })
            .catch(function (err) {
              if (typeof cur.failureHandler === "function") {
                cur.failureHandler(err, cur.userObject);
              } else {
                console.error("[MZP CF RPC Error]", prop, err);
              }
            });
        };
      }
    });
  }

  // Expose reusable Cloudflare API helpers
  global.mzpCfApi = Object.freeze({
    isCloudflareRuntime: true,
    getBaseUrl: function () { return CF_API_BASE; },
    callRpc: invokeRpc,
    clearCache: clearClientCache,
    getServerMode: fetchServerMode,
    switchServerMode: function (newMode, mob, pin, dId) {
      return invokeRpc("setServerModeStatus", [newMode, mob, pin, dId]);
    }
  });

  // Install drop-in google.script.run Proxy (only if native Apps Script runtime is not present)
  const hasNativeGas = !!(
    global.google &&
    global.google.script &&
    global.google.script.run &&
    !global.google.script.run.__mzpBridge
  );

  if (!hasNativeGas) {
    global.google = global.google || {};
    global.google.script = global.google.script || {};
    global.google.script.run = createRunner(null);
    global.google.script.host = global.google.script.host || {
      close: function () {},
      origin: global.location ? global.location.origin : ""
    };
  }
})(window);
