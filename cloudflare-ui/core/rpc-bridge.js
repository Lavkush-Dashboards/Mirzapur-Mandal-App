// =======================================================================
// 🌉 CLOUDFLARE PAGES RPC BRIDGE (100% Drop-In google.script.run Emulator)
// Repo: Mirzapur-Mandal-App (Public) -> cloudflare-ui/core/rpc-bridge.js
// Connects GitHub Pages UI securely to Private Cloudflare Pages (*.pages.dev)
// Zero Query-Param Override (Prevents Credential Redirect / Phishing)
// =======================================================================

(function initMzpCloudflareBridge(global) {
  "use strict";

  // 🔒 Live karte samay apna real Cloudflare Pages URL yahan replace karein (no trailing slash)
  const CF_API_BASE = "https://REPLACE-WITH-YOUR-PAGES-PROJECT.pages.dev".replace(/\/+$/, "");

  const CLIENT_HEADER_VALUE = "mzp-cf-ui-v1";
  const DEFAULT_TIMEOUT_MS = 35000;
  const HEAVY_TIMEOUT_MS = 90000;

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

  async function invokeRpc(fnName, args, opts) {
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
