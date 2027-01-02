// =======================================================================
// 🌉 CLOUDFLARE PAGES RPC BRIDGE (Hardened Turbo Cached google.script.run)
// Repo: Mirzapur-Mandal-App (Public) -> cloudflare-ui/core/rpc-bridge.js
// Hardened: Version Kill-Switch Sync (v4 + HTTP 426 Auto-Upgrade) +
//           Token-Exact Read/Write Classifier (Zero False Cache Wipes) +
//           Epoch Race Guard + Error/Status Cache Rejection + Smart forceFresh/_ts +
//           Role/Owner User Signature + Vision OCR 90s Timeout + Prototype-Safe Proxy
// Zero Query-Param Override (Prevents Credential Redirect / Phishing)
// =======================================================================

(function initMzpCloudflareBridge(global) {
  "use strict";

  // 🔒 Real Cloudflare Pages Backend URL (no trailing slash)
  const CF_API_BASE = "https://mzp-mndl-app.pages.dev".replace(/\/+$/, "");

  // 🔒 Synced with backend MIN_CLIENT_VERSION in src/index.js & wrangler.toml
  const CLIENT_VERSION = 4;
  const CLIENT_HEADER_VALUE = "mzp-cf-ui-v" + CLIENT_VERSION;
  const RELOAD_GUARD_KEY = "mzp_ver_reload_ts";
  const ALLOWED_PARENT_ORIGINS = [
    "https://lavkush-dashboards.github.io",
    global.location ? global.location.origin : ""
  ];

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
  let _cacheEpoch = 0;
  let _upgradeTriggered = false;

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

  function frozenNullMap(obj) {
    return Object.freeze(Object.assign(Object.create(null), obj));
  }

  // Heavy operations that scan multiple sheets, run OCR, or generate PDFs
  const HEAVY_ACTION_HINTS = [
    "sync",
    "ocr",
    "vision",
    "pdf",
    "export",
    "report",
    "migrate",
    "filter",
    "getallrecords",
    "getsocialmediareportdata"
  ];

  const UI_LOADER_FNS = frozenNullMap({
    getAdminPanelUI: UI_CACHE_TTL_MS,
    getUsersPanelUI: UI_CACHE_TTL_MS,
    getSatsangUI: UI_CACHE_TTL_MS,
    getSocialMediaUI: UI_CACHE_TTL_MS,
    getPanelMenuHtml: UI_CACHE_TTL_MS,
    loadDynamicPluginUI: UI_CACHE_TTL_MS
  });

  const FULL_RESET_FNS = frozenNullMap({
    processLoginWithTracking: true,
    verifyLoginChallengeOtp: true,
    verifyAndReset: true,
    logoutSession: true,
    setServerModeStatus: true,
    refreshSystemConfigCache: true
  });

  const PANEL_DISPATCHERS = frozenNullMap({
    dispatchAdminRpc: true,
    dispatchSangatRpc: true,
    dispatchNonLocalRpc: true,
    dispatchSocialMediaRpc: true,
    dispatchSatsangRpc: true
  });

  const PROXY_RESERVED_PROPS = frozenNullMap({
    then: true,
    toJSON: true,
    toString: true,
    valueOf: true,
    constructor: true,
    __proto__: true,
    prototype: true
  });

  const READ_FIRST_VERBS = frozenNullMap({
    get: true, fetch: true, list: true, load: true, search: true, filter: true,
    read: true, stats: true, report: true, view: true, check: true, find: true,
    count: true, summary: true, dashboard: true, preview: true, inspect: true
  });

  const MUTATING_FIRST_VERBS = frozenNullMap({
    save: true, add: true, create: true, insert: true, update: true, edit: true,
    delete: true, del: true, remove: true, rem: true, reset: true, clear: true,
    block: true, unblock: true, sync: true, send: true, verify: true, migrate: true,
    set: true, toggle: true, submit: true, mark: true, approve: true, reject: true,
    transfer: true, move: true, write: true, log: true, logout: true, login: true,
    ping: true, heartbeat: true, kill: true, revoke: true, rename: true, reorder: true,
    lock: true, unlock: true, enable: true, disable: true, start: true, run: true,
    execute: true, apply: true, push: true, put: true, post: true, patch: true,
    restore: true, archive: true, import: true
  });

  // Unambiguous write verbs that force mutating even inside compound read-prefixed names
  const HARD_WRITE_TOKENS = frozenNullMap({
    save: true, update: true, delete: true, insert: true, create: true,
    remove: true, reset: true, clear: true, write: true, submit: true,
    kill: true, revoke: true, migrate: true, unblock: true
  });

  const NO_CACHE_SIDE_EFFECT_RE = /(upload|export|pdf|ocr|vision|download|print)/i;

  function tokenizeActionName(act) {
    return String(act || "")
      .trim()
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
  }

  // Token-exact classification: prevents getSettings / getBlockMap / getActivityLogs from wiping caches
  function isReadOnlyActionName(act) {
    const tokens = tokenizeActionName(act);
    if (tokens.length === 0) return false;
    const first = tokens[0];
    if (MUTATING_FIRST_VERBS[first]) return false;
    if (!READ_FIRST_VERBS[first]) return false;
    for (let i = 1; i < tokens.length; i++) {
      if (HARD_WRITE_TOKENS[tokens[i]]) return false;
    }
    return true;
  }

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
      if (typeof global.structuredClone === "function") return global.structuredClone(val);
    } catch (_) {}
    try {
      return JSON.parse(JSON.stringify(val));
    } catch (_) {
      return val;
    }
  }

  // Tracks mobile + session token + active role + privilege flags so role/owner changes always clear stale cache
  function getActiveUserSignature() {
    try {
      if (!global.localStorage) return "";
      const m = String(global.localStorage.getItem("uM") || "").trim();
      const p = String(global.localStorage.getItem("uP") || "").trim();
      const r = String(global.localStorage.getItem("activeRole") || "").trim();
      const sa = String(global.localStorage.getItem("isSysAdmin") || "").trim();
      const ow = String(global.localStorage.getItem("isOwnerOrDev") || "").trim();
      if (!m && !p) return "";
      return fastHash(`${m}|${p}|${r}|${sa}|${ow}`);
    } catch (_) {
      return "";
    }
  }

  function clearClientCache(scopeOpt) {
    _cacheEpoch++;
    if (!scopeOpt || scopeOpt === "ALL") {
      _rpcCache.clear();
      _inFlightRpcs.clear();
      return;
    }
    const scopes = Array.isArray(scopeOpt) ? scopeOpt : [scopeOpt];
    for (const [k, entry] of _rpcCache.entries()) {
      if (entry && scopes.includes(entry.scope)) {
        _rpcCache.delete(k);
      }
    }
  }

  // 🔒 One-shot auto-upgrade when server rejects old client with HTTP 426 (prevents infinite reload loops)
  function triggerOutdatedClientUpgrade(minVersion) {
    clearClientCache("ALL");
    if (_upgradeTriggered) return;
    _upgradeTriggered = true;

    try {
      const lastTs = Number(global.sessionStorage && global.sessionStorage.getItem(RELOAD_GUARD_KEY)) || 0;
      const now = Date.now();
      if (now - lastTs < 15000) return;
      if (global.sessionStorage) global.sessionStorage.setItem(RELOAD_GUARD_KEY, String(now));
    } catch (_) {}

    const doReload = function () {
      try {
        if (global.parent && global.parent !== global) {
          const payload = { type: "mzp_force_reload_outdated", minVersion: Number(minVersion) || (CLIENT_VERSION + 1) };
          ALLOWED_PARENT_ORIGINS.forEach(function (orig, idx) {
            if (orig && ALLOWED_PARENT_ORIGINS.indexOf(orig) === idx) {
              try { global.parent.postMessage(payload, orig); } catch (_) {}
            }
          });
          setTimeout(function () {
            try { global.location.reload(); } catch (_) {}
          }, 700);
          return;
        }
        global.location.reload();
      } catch (_) {}
    };

    const cleanupTasks = [];
    try {
      if (global.caches && typeof global.caches.keys === "function") {
        cleanupTasks.push(
          global.caches.keys().then(function (keys) {
            return Promise.all(keys.map(function (k) { return global.caches.delete(k); }));
          }).catch(function () {})
        );
      }
    } catch (_) {}

    try {
      if (global.navigator && global.navigator.serviceWorker && typeof global.navigator.serviceWorker.getRegistrations === "function") {
        cleanupTasks.push(
          global.navigator.serviceWorker.getRegistrations().then(function (regs) {
            return Promise.all(regs.map(function (reg) { return reg.update().catch(function () {}); }));
          }).catch(function () {})
        );
      }
    } catch (_) {}

    if (cleanupTasks.length > 0) {
      Promise.all(cleanupTasks).finally(function () { setTimeout(doReload, 150); });
    } else {
      setTimeout(doReload, 150);
    }
  }

  function setBoundedCache(key, entry) {
    if (_rpcCache.has(key)) _rpcCache.delete(key);
    else if (_rpcCache.size >= MAX_CLIENT_CACHE_ENTRIES) {
      const oldestKey = _rpcCache.keys().next().value;
      if (oldestKey !== undefined) _rpcCache.delete(oldestKey);
    }
    _rpcCache.set(key, entry);
  }

  function inspectFreshnessFlags(fnName, args) {
    const list = Array.isArray(args) ? args : [];
    const payloadIdx = fnName === "dispatchPanelExt" ? 4 : (PANEL_DISPATCHERS[fnName] ? 1 : -1);
    if (payloadIdx < 0) return { bypassHit: false, keyArgs: list };

    const p = list[payloadIdx];
    if (!p || typeof p !== "object" || Array.isArray(p)) return { bypassHit: false, keyArgs: list };

    const hasTs = Object.prototype.hasOwnProperty.call(p, "_ts") && !!p._ts;
    const hasFresh = p.forceFresh === true;
    if (!hasTs && !hasFresh) return { bypassHit: false, keyArgs: list };

    // Normalize cache key by omitting transient _ts / forceFresh so fresh response replaces old cache cleanly
    const cleanPayload = {};
    Object.keys(p).forEach(function (k) {
      if (k !== "_ts" && k !== "forceFresh") cleanPayload[k] = p[k];
    });
    const normArgs = list.slice();
    normArgs[payloadIdx] = cleanPayload;
    return { bypassHit: true, keyArgs: normArgs };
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
      if (NO_CACHE_SIDE_EFFECT_RE.test(act)) {
        return { cacheable: false, ttlMs: 0, scope: "ext", invalidates: null };
      }
      if (act && isReadOnlyActionName(act)) {
        return { cacheable: true, ttlMs: READ_RPC_CACHE_TTL_MS, scope: "ext", invalidates: null };
      }
      return { cacheable: false, ttlMs: 0, scope: "ext", invalidates: "ALL" };
    }

    if (PANEL_DISPATCHERS[fn]) {
      const act = String(list[0] || "").trim();
      if (NO_CACHE_SIDE_EFFECT_RE.test(act)) {
        return { cacheable: false, ttlMs: 0, scope: fn, invalidates: null };
      }
      if (act && isReadOnlyActionName(act)) {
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

  function isSecurityViolationResult(result) {
    if (typeof result === "string") return result.indexOf("Security Violation") !== -1;
    if (result && typeof result === "object") {
      if (typeof result.msg === "string" && result.msg.indexOf("Security Violation") !== -1) return true;
      if (typeof result.error === "string" && result.error.indexOf("Security Violation") !== -1) return true;
    }
    return false;
  }

  function isCacheableResult(result) {
    if (result === null || result === undefined || result === "") return false;
    if (isSecurityViolationResult(result)) return false;

    if (typeof result === "string") {
      const s = result.trim();
      if (!s) return false;
      if (s.indexOf("Error:") === 0 || s.indexOf("Error loading") === 0) return false;
      // Do not cache transient HTML error / rate-limit banners returned by fetch endpoints
      if (s.indexOf("color:#dc3545") !== -1 && (s.indexOf("Error:") !== -1 || s.indexOf("बहुत अधिक अनुरोध") !== -1)) return false;
      return true;
    }

    if (typeof result === "object") {
      if (result.success === false || result.ok === false || result.error || result.configError === true) return false;
      if (typeof result.status === "string" && result.status.toLowerCase() === "error") return false;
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
        referrerPolicy: "no-referrer",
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

      // 🔒 Old-Version Kill Switch handler (HTTP 426 Upgrade Required)
      if (resp.status === 426 || (parsed && parsed.code === "VERSION_OUTDATED")) {
        triggerOutdatedClientUpgrade(parsed && parsed.minVersion);
        throw new Error((parsed && parsed.error) ? String(parsed.error) : "ऐप का नया वर्ज़न उपलब्ध है। कृपया रिफ्रेश करें।");
      }

      if (resp.status === 403 && parsed && String(parsed.msg || parsed.error || "").indexOf("Security Violation") !== -1) {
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

    // Clear cache automatically if active logged-in account, token, role, or privilege changed
    const curUser = getActiveUserSignature();
    if (_lastActiveUser && curUser !== _lastActiveUser) {
      clearClientCache("ALL");
    }
    _lastActiveUser = curUser;

    const meta = classifyRpc(cleanFn, callArgs);
    const freshInfo = inspectFreshnessFlags(cleanFn, callArgs);
    const bypassReadHit = !!o.bypassCache || freshInfo.bypassHit;
    const canWriteCache = meta.cacheable && !o.bypassCache;
    const cacheKey = meta.cacheable ? buildRpcCacheKey(cleanFn, freshInfo.keyArgs, curUser) : "";

    if (meta.cacheable && cacheKey && !bypassReadHit) {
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

    const startEpoch = _cacheEpoch;
    const reqPromise = executeNetworkRpc(cleanFn, callArgs, o);
    const trackInFlight = meta.cacheable && cacheKey && !bypassReadHit;
    if (trackInFlight) _inFlightRpcs.set(cacheKey, reqPromise);

    try {
      const result = await reqPromise;

      if (isSecurityViolationResult(result)) {
        clearClientCache("ALL");
        return result;
      }

      if (meta.invalidates) {
        clearClientCache(meta.invalidates);
      } else if (canWriteCache && cacheKey && startEpoch === _cacheEpoch && isCacheableResult(result)) {
        setBoundedCache(cacheKey, {
          scope: meta.scope,
          expMs: Date.now() + meta.ttlMs,
          value: safeClone(result)
        });
      }

      return safeClone(result);
    } finally {
      if (trackInFlight && _inFlightRpcs.get(cacheKey) === reqPromise) {
        _inFlightRpcs.delete(cacheKey);
      }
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
        referrerPolicy: "no-referrer",
        headers: { "X-MZP-Client": CLIENT_HEADER_VALUE },
        signal: controller ? controller.signal : undefined
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      if (!data || data.ok !== true) throw new Error("Invalid mode response");
      if (Number(data.minClientVersion) > CLIENT_VERSION) {
        triggerOutdatedClientUpgrade(data.minClientVersion);
      }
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
        if (typeof prop === "symbol" || PROXY_RESERVED_PROPS[prop]) return undefined;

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
    clientVersion: CLIENT_VERSION,
    getClientHeader: function () { return CLIENT_HEADER_VALUE; },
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
