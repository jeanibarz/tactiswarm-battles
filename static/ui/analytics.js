/* Cookieless, zero-CMP, fail-closed telemetry helper for TactiSwarm public pages.
 *
 * Configuration (opt-in; defaults to unconfigured no-op so zero fake tokens or
 * dead third-party requests are ever emitted):
 *   - window.TACTISWARM_ANALYTICS = { endpoint: "https://..." }
 *   - <meta name="ts-analytics-endpoint" content="https://..." />
 *
 * Hard privacy & test-isolation guarantees:
 *   - Never reads or writes document.cookie, localStorage, or sessionStorage.
 *   - Never injects third-party <script> tags or DOM elements.
 *   - Fails closed (complete no-op) on ?test=1, ?mute=1, ?notrack=1, DNT=1,
 *     navigator.webdriver, HeadlessChrome, non-https: origins, loopback/local
 *     hosts (localhost, 127.x.x.x, [::1], 0.0.0.0, *.local), or invalid endpoints.
 */
(function initTactiSwarmAnalytics(root) {
  "use strict";

  const BLOCKED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  const MAX_STRING_LEN = 160;
  const MAX_EVENT_NAME_LEN = 64;
  const MAX_PROPS = 16;

  function isTruthyParam(params, key) {
    try {
      const val = params.get(key);
      return val === "1" || val === "true";
    } catch (_err) {
      return true;
    }
  }

  function isLocalHostname(hostname) {
    if (!hostname || typeof hostname !== "string") return true;
    const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
    if (!h) return true;
    if (h === "localhost" || h === "::1" || h === "0.0.0.0") return true;
    if (h.endsWith(".localhost") || h.endsWith(".local")) return true;
    if (/^127(?:\.\d{1,3}){3}$/.test(h)) return true;
    return false;
  }

  function readEndpoint(win) {
    try {
      const cfg = win && win.TACTISWARM_ANALYTICS;
      if (cfg && typeof cfg.endpoint === "string" && cfg.endpoint.trim()) {
        return cfg.endpoint.trim();
      }
      const doc = win && win.document;
      if (doc && typeof doc.querySelector === "function") {
        const meta = doc.querySelector('meta[name="ts-analytics-endpoint"]');
        const content = meta && typeof meta.getAttribute === "function"
          ? meta.getAttribute("content")
          : "";
        if (typeof content === "string" && content.trim()) {
          return content.trim();
        }
      }
    } catch (_err) {
      return "";
    }
    return "";
  }

  function validateEndpoint(raw) {
    if (!raw || typeof raw !== "string") return "";
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== "https:") return "";
      if (parsed.username || parsed.password) return "";
      if (isLocalHostname(parsed.hostname)) return "";
      return parsed.href;
    } catch (_err) {
      return "";
    }
  }

  function isAllowed(win) {
    try {
      if (!win || !win.location) return false;
      if (win.location.protocol !== "https:") return false;
      if (isLocalHostname(win.location.hostname)) return false;

      const params = new URLSearchParams(win.location.search || "");
      if (
        isTruthyParam(params, "test") ||
        isTruthyParam(params, "mute") ||
        isTruthyParam(params, "notrack")
      ) {
        return false;
      }

      const nav = win.navigator;
      if (nav) {
        if (nav.doNotTrack === "1" || win.doNotTrack === "1") return false;
        if (nav.webdriver === true) return false;
        if (typeof nav.userAgent === "string" && /\bHeadlessChrome\b/i.test(nav.userAgent)) {
          return false;
        }
      }

      return validateEndpoint(readEndpoint(win)) !== "";
    } catch (_err) {
      return false;
    }
  }

  function sanitizeProps(raw) {
    const clean = Object.create(null);
    if (!raw || typeof raw !== "object") return clean;
    try {
      const keys = Object.keys(raw);
      let count = 0;
      for (let i = 0; i < keys.length && count < MAX_PROPS; i += 1) {
        const key = keys[i];
        if (!key || BLOCKED_KEYS.has(key) || key.length > 48) continue;
        const val = raw[key];
        if (typeof val === "string") {
          clean[key] = val.slice(0, MAX_STRING_LEN);
          count += 1;
        } else if (typeof val === "number" && Number.isFinite(val)) {
          clean[key] = val;
          count += 1;
        } else if (typeof val === "boolean") {
          clean[key] = val;
          count += 1;
        }
      }
    } catch (_err) {
      return Object.create(null);
    }
    return clean;
  }

  function sanitizePath(win) {
    try {
      return String((win.location && win.location.pathname) || "/").slice(0, MAX_STRING_LEN);
    } catch (_err) {
      return "/";
    }
  }

  function sendPayload(win, endpoint, payload) {
    try {
      const body = JSON.stringify(payload);
      const nav = win && win.navigator;
      if (nav && typeof nav.sendBeacon === "function") {
        const ok = nav.sendBeacon(endpoint, body);
        if (ok) return true;
      }
      if (win && typeof win.fetch === "function") {
        const req = win.fetch(endpoint, {
          method: "POST",
          body,
          credentials: "omit",
          keepalive: true,
          mode: "cors",
          headers: { "Content-Type": "text/plain;charset=UTF-8" },
        });
        if (req && typeof req.catch === "function") {
          req.catch(() => {});
        }
        return true;
      }
    } catch (_err) {
      return false;
    }
    return false;
  }

  function createApi(win) {
    function track(eventName, props) {
      try {
        if (!isAllowed(win)) return false;
        const endpoint = validateEndpoint(readEndpoint(win));
        if (!endpoint) return false;
        if (typeof eventName !== "string") return false;
        const name = eventName.trim().slice(0, MAX_EVENT_NAME_LEN);
        if (!name || !/^[a-zA-Z0-9_.:-]+$/.test(name)) return false;

        const payload = Object.create(null);
        payload.event = name;
        payload.path = sanitizePath(win);
        payload.props = sanitizeProps(props);
        return sendPayload(win, endpoint, payload);
      } catch (_err) {
        return false;
      }
    }

    function pageView(extra) {
      const props = Object.create(null);
      try {
        const params = new URLSearchParams((win && win.location && win.location.search) || "");
        if (params.has("t")) props.has_timestamp = true;
        if (params.has("match")) props.has_match = true;
        if (params.has("battle")) props.has_battle = true;
        if (extra && typeof extra === "object") {
          const sanitized = sanitizeProps(extra);
          const keys = Object.keys(sanitized);
          for (let i = 0; i < keys.length; i += 1) {
            props[keys[i]] = sanitized[keys[i]];
          }
        }
      } catch (_err) {
        /* ignore malformed query strings */
      }
      return track("page_view", props);
    }

    return {
      isAllowed: () => isAllowed(win),
      validateEndpoint,
      isLocalHostname,
      track,
      pageView,
    };
  }

  const api = createApi(root);
  if (root && typeof root === "object") {
    root.TactiSwarmAnalytics = api;
  }
  api.pageView();
})(typeof window !== "undefined" ? window : globalThis);
