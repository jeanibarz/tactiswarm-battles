// Opt-in client-side Live AI shim for TactiSwarm (RFC Slice S2).
//
// Loaded ONLY when Live Mode is activated (e.g. `?live=1` or an explicit
// `window.TactiSwarmLive.start(opts)` call). Default static showcase pages
// never load this file, sim.wasm, onnxruntime-web, or any .onnx weights.
//
// Transparently intercepts `/api/state`, `/api/map`, `/api/control`,
// `/api/human_input`, `/api/coach`, and EventSource `/api/stream` on the
// main thread and bridges them to the dedicated `live_worker.js` Web Worker.
(() => {
  "use strict";

  const BASE = new URL("./", document.baseURI);
  const realFetch = (window.__TS_REAL_FETCH || window.fetch).bind(window);
  const RealEventSource = window.__TS_REAL_ES || window.EventSource;
  const ALLOWED_BOT_LABELS = new Set(["tactical", "rush", "hold"]);
  const DEFAULT_LIVE_ASSETS = {
    worker: "./static/live_worker.js?v=d75f1450e320",
    frameBuilder: "./static/live_frame_builder.js?v=8747f6432420",
    simJs: "./static/wasm/sim.js?v=099f00656dc0",
    simWasm: "./static/wasm/sim.wasm?v=f93afa7ec7be",
  };
  const LIVE_VERSION_META_NAME = "tactiswarm-live-v";
  const SAFE_VERSION_TOKEN_RE = /^[A-Za-z0-9._-]{1,64}$/;

  function readLiveAssetVersions() {
    const out = {};
    if (typeof document.querySelector !== "function") return out;
    const meta = document.querySelector(`meta[name="${LIVE_VERSION_META_NAME}"]`);
    const raw = meta && typeof meta.getAttribute === "function" ? meta.getAttribute("content") : "";
    if (!raw) return out;
    for (const part of String(raw).split(",")) {
      const eq = part.indexOf("=");
      if (eq <= 0) continue;
      const k = part.slice(0, eq).trim();
      const v = part.slice(eq + 1).trim();
      if (!Object.prototype.hasOwnProperty.call(DEFAULT_LIVE_ASSETS, k)) continue;
      if (!SAFE_VERSION_TOKEN_RE.test(v)) continue;
      out[k] = v;
    }
    return out;
  }

  function defaultAssetUrl(key, metaVersions) {
    const u = new URL(DEFAULT_LIVE_ASSETS[key], BASE);
    const v = metaVersions && metaVersions[key];
    if (v) u.searchParams.set("v", v);
    return u.href;
  }

  function sanitizeBotLabel(raw, fallback = "tactical") {
    const s = typeof raw === "string" ? raw : "";
    return ALLOWED_BOT_LABELS.has(s) ? s : fallback;
  }

  const state = {
    active: false,
    worker: null,
    workerUrl: defaultAssetUrl("worker", readLiveAssetVersions()),
    readyPromise: null,
    readyResolve: null,
    readyReject: null,
    lastState: null,
    lastMap: null,
    lastFrame: null,
    lastMetrics: null,
    lastError: null,
    nextReqId: 1,
    pending: new Map(),
    sources: new Set(),
    prevFetch: null,
    prevEventSource: null,
    hooksInstalled: false,
  };

  function jsonResponse(obj, status = 200) {
    return new Response(JSON.stringify(obj), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }

  function dispatchSse(type, payload) {
    const data = JSON.stringify(payload);
    for (const src of state.sources) {
      src._dispatch(type, data);
    }
  }

  function rpc(msg) {
    return new Promise((resolve, reject) => {
      if (!state.worker) {
        reject(new Error("Live worker is not running"));
        return;
      }
      const id = state.nextReqId++;
      state.pending.set(id, { resolve, reject });
      state.worker.postMessage({ ...msg, id });
    });
  }

  function handleWorkerMessage(ev) {
    const msg = ev.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "reply" && state.pending.has(msg.id)) {
      const entry = state.pending.get(msg.id);
      state.pending.delete(msg.id);
      if (msg.ok) {
        if (msg.result && msg.result.ok) state.lastError = null;
        entry.resolve(msg.result);
      } else {
        entry.reject(new Error(msg.error || "Worker request failed"));
      }
      return;
    }
    if (msg.type === "map" && msg.payload) {
      state.lastMap = msg.payload;
      dispatchSse("map", msg.payload);
    } else if (msg.type === "frame" && msg.payload) {
      state.lastFrame = msg.payload;
      dispatchSse("frame", msg.payload);
    } else if (msg.type === "state" && msg.payload) {
      state.lastState = msg.payload.state || msg.payload;
      if (state.lastState && !state.lastState.engine_error) state.lastError = null;
      dispatchSse("state", msg.payload);
    } else if (msg.type === "coach" && msg.payload) {
      dispatchSse("coach", msg.payload);
    } else if (msg.type === "metrics" && msg.payload) {
      state.lastMetrics = msg.payload;
      window.dispatchEvent(new CustomEvent("tactiswarm:live-metrics", { detail: msg.payload }));
    } else if (msg.type === "error") {
      state.lastError = String(msg.error || "Unknown live worker error");
      console.error("TactiSwarm Live Worker error:", state.lastError);
      window.dispatchEvent(new CustomEvent("tactiswarm:live-error", { detail: state.lastError }));
    }
  }

  class LiveClientEventSource {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.isStaticReplay = false;
      this.isLiveClient = true;
      this.onerror = null;
      this._listeners = {};
      state.sources.add(this);
      const wait = state.readyPromise || Promise.reject(new Error("Live client not started"));
      wait.then(
        () => {
          if (this.readyState === 2) return;
          this.readyState = 1;
          this._dispatch("open", "");
          const chip = document.getElementById("connChip");
          if (chip) {
            chip.textContent = "LIVE · WASM";
            chip.title = "LIVE · CLIENT WASM";
            chip.classList.remove("offline");
          }
          if (state.lastMap) this._dispatch("map", JSON.stringify(state.lastMap));
          if (state.lastFrame) this._dispatch("frame", JSON.stringify(state.lastFrame));
        },
        (err) => {
          state.sources.delete(this);
          this.readyState = 0;
          console.error("Live client load failed:", err);
          if (this.onerror) this.onerror(err);
        }
      );
    }
    addEventListener(type, fn) {
      (this._listeners[type] = this._listeners[type] || []).push(fn);
    }
    removeEventListener(type, fn) {
      this._listeners[type] = (this._listeners[type] || []).filter((f) => f !== fn);
    }
    _dispatch(type, data) {
      const ev = { type, data };
      for (const fn of this._listeners[type] || []) fn(ev);
      const handler = this["on" + type];
      if (typeof handler === "function") handler(ev);
    }
    close() {
      this.readyState = 2;
      state.sources.delete(this);
    }
  }

  async function handleApi(path, init) {
    if (path === "/api/commentary") {
      return jsonResponse({ commentary: null, battle_id: "live_wasm", voice: null });
    }
    await state.readyPromise;
    if (path === "/api/state") {
      return jsonResponse(state.lastState || {});
    }
    if (path === "/api/map") {
      return jsonResponse(state.lastMap || {});
    }
    let body = {};
    try {
      body = JSON.parse((init && init.body) || "{}");
    } catch (_) {
      body = {};
    }
    if (path === "/api/control") {
      const res = await rpc({ type: "control", body });
      if (res && res.state) state.lastState = res.state;
      if (res && res.map) state.lastMap = res.map;
      return jsonResponse(res);
    }
    if (path === "/api/human_input") {
      if (state.worker) state.worker.postMessage({ type: "human_input", body });
      return jsonResponse({ ok: true });
    }
    if (path === "/api/coach") {
      const res = await rpc({ type: "coach", body });
      if (res && res.state) state.lastState = res.state;
      return jsonResponse(res);
    }
    return jsonResponse({ ok: true, state: state.lastState || {} });
  }

  function installHooks() {
    if (state.hooksInstalled) return;
    state.hooksInstalled = true;
    state.prevFetch = window.fetch;
    state.prevEventSource = window.EventSource;
    window.fetch = (input, init) => {
      let url;
      try {
        url = new URL(typeof input === "string" ? input : input.url, location.href);
      } catch (_) {
        return realFetch(input, init);
      }
      if (url.origin === location.origin && url.pathname.startsWith("/api/")) {
        return handleApi(url.pathname, init);
      }
      return realFetch(input, init);
    };
    window.EventSource = LiveClientEventSource;
  }

  function uninstallHooks() {
    if (!state.hooksInstalled) return;
    state.hooksInstalled = false;
    window.fetch = window.__TS_REAL_FETCH || state.prevFetch || realFetch;
    window.EventSource = window.__TS_REAL_ES || state.prevEventSource || RealEventSource;
  }

  function resolveAssetUrl(raw) {
    if (!raw) return "";
    try {
      return new URL(String(raw), BASE).href;
    } catch (_) {
      return String(raw);
    }
  }

  function resolveWasmPaths(raw) {
    if (!raw) return "";
    if (typeof raw === "string") return resolveAssetUrl(raw);
    if (typeof raw === "object") {
      const out = {};
      for (const [k, v] of Object.entries(raw)) out[k] = resolveAssetUrl(v);
      return out;
    }
    return "";
  }

  function resolvePolicyConfig(pCfg) {
    if (!pCfg || typeof pCfg !== "object") return null;
    const out = { ...pCfg };
    if (out.onnxUrl) out.onnxUrl = resolveAssetUrl(out.onnxUrl);
    if (out.metaUrl) out.metaUrl = resolveAssetUrl(out.metaUrl);
    if (out.ortScriptUrl) out.ortScriptUrl = resolveAssetUrl(out.ortScriptUrl);
    if (out.ortWasmPaths) out.ortWasmPaths = resolveWasmPaths(out.ortWasmPaths);
    return out;
  }

  function resolveConfig(opts) {
    const q = new URLSearchParams(location.search);
    const o = opts && typeof opts === "object" ? opts : {};
    // Security: never accept script/WASM URLs from the untrusted URL query string;
    // asset paths come only from caller `opts` (or same-origin defaults).
    const metaVersions = readLiveAssetVersions();
    const workerUrl = o.workerUrl ? resolveAssetUrl(o.workerUrl) : defaultAssetUrl("worker", metaVersions);
    const frameBuilderUrl = o.frameBuilderUrl
      ? resolveAssetUrl(o.frameBuilderUrl)
      : defaultAssetUrl("frameBuilder", metaVersions);
    const simJsUrl = o.simJsUrl ? resolveAssetUrl(o.simJsUrl) : defaultAssetUrl("simJs", metaVersions);
    const simWasmUrl = o.simWasmUrl
      ? resolveAssetUrl(o.simWasmUrl)
      : o.simJsUrl
        ? ""
        : defaultAssetUrl("simWasm", metaVersions);
    const presetRaw = o.presetId !== undefined ? o.presetId : parseInt(q.get("preset") || "0", 10);
    const mapRaw = o.mapId !== undefined ? o.mapId : parseInt(q.get("map") || "0", 10);
    const seedRaw = o.mapSeed !== undefined ? o.mapSeed : parseInt(q.get("seed") || "42", 10);
    return {
      workerUrl,
      workerConfig: {
        frameBuilderUrl,
        simJsUrl,
        simWasmUrl,
        presetId: Number.isFinite(presetRaw) ? presetRaw : 0,
        mapId: Number.isFinite(mapRaw) ? mapRaw : 0,
        mapSeed: Number.isFinite(seedRaw) ? seedRaw : 42,
        blueCtrl: sanitizeBotLabel(o.blueCtrl !== undefined ? o.blueCtrl : q.get("blue"), "tactical"),
        redCtrl: sanitizeBotLabel(o.redCtrl !== undefined ? o.redCtrl : q.get("red"), "tactical"),
        paused: Boolean(o.paused),
        autoPlay: o.autoPlay !== false,
        deterministicPolicy: Boolean(o.deterministicPolicy),
        humanContAim: o.humanContAim !== false,
        ortScriptUrl: o.ortScriptUrl ? resolveAssetUrl(o.ortScriptUrl) : "",
        ortWasmPaths: resolveWasmPaths(o.ortWasmPaths),
        ortEp: o.ortEp === "webgpu" ? "webgpu" : "wasm",
        bluePolicy: resolvePolicyConfig(o.bluePolicy),
        redPolicy: resolvePolicyConfig(o.redPolicy),
      },
    };
  }

  function cleanupFailedStart(worker) {
    if (state.worker === worker) {
      try {
        worker.terminate();
      } catch (_) {}
      state.worker = null;
    }
    for (const [, entry] of state.pending) entry.reject(new Error("Live client init failed"));
    state.pending.clear();
    state.active = false;
    state.readyPromise = null;
    uninstallHooks();
  }

  function injectExitLiveLink() {
    let isStaticLive = false;
    try {
      isStaticLive = new URLSearchParams(location.search).get("live") === "1" && Boolean(window.__TS_LIVE_VIA_SHIM);
    } catch (_) {
      isStaticLive = false;
    }
    if (!isStaticLive) return;
    const ensure = () => {
      if (document.getElementById("exitLiveBtn")) return;
      const topLeft = document.querySelector(".topbar-left");
      if (!topLeft) return;
      const a = document.createElement("a");
      a.id = "exitLiveBtn";
      a.className = "live-exit-link";
      a.href = "./";
      a.title = "Return to recorded AI league replays";
      a.setAttribute("aria-label", "Back to recorded replay");
      const full = document.createElement("span");
      full.className = "sib-full";
      full.textContent = "← Replay";
      const compact = document.createElement("span");
      compact.className = "sib-compact";
      compact.textContent = "Replay";
      a.append(full, compact);
      topLeft.appendChild(a);
    };
    if (document.readyState === "loading") {
      window.addEventListener("DOMContentLoaded", ensure, { once: true });
    } else {
      ensure();
    }
  }

  function showLiveUnavailableBanner(errMsg) {
    document.documentElement.dataset.liveUnavailable = "1";
    const render = () => {
      if (document.documentElement.dataset.liveUnavailable !== "1") return;
      const banner = document.getElementById("engineBanner");
      if (!banner) return;
      const msg = document.createElement("span");
      msg.textContent = `Live WASM mode is unavailable on this build (${errMsg}). `;
      const back = document.createElement("a");
      back.href = "./";
      back.className = "engine-banner-link";
      back.textContent = "← Return to Recorded Replay";
      banner.replaceChildren(msg, back);
      banner.classList.add("visible");
    };
    if (document.readyState === "loading") {
      window.addEventListener("DOMContentLoaded", render, { once: true });
    } else {
      render();
    }
  }

  function start(opts) {
    if (state.active && state.readyPromise) return state.readyPromise;
    if (document.documentElement.dataset.liveUnavailable === "1") {
      delete document.documentElement.dataset.liveUnavailable;
      const existingBanner =
        typeof document.getElementById === "function" ? document.getElementById("engineBanner") : null;
      if (existingBanner) {
        existingBanner.classList.remove("visible");
        existingBanner.replaceChildren();
      }
    }
    document.documentElement.dataset.mode = "live-client";
    injectExitLiveLink();
    const resolved = resolveConfig(opts);
    state.workerUrl = resolved.workerUrl;
    state.active = true;
    state.lastError = null;
    installHooks();
    state.readyPromise = new Promise((resolve, reject) => {
      state.readyResolve = resolve;
      state.readyReject = reject;
    });
    let worker;
    try {
      worker = new Worker(resolved.workerUrl);
    } catch (err) {
      const errMsg = String((err && err.message) || err || "Failed to start live worker");
      state.lastError = errMsg;
      const errObj = new Error(errMsg);
      const p = state.readyPromise;
      const rej = state.readyReject;
      state.readyReject = null;
      state.readyResolve = null;
      showLiveUnavailableBanner(errMsg);
      cleanupFailedStart(null);
      if (rej) rej(errObj);
      return p;
    }
    state.worker = worker;
    worker.onmessage = handleWorkerMessage;
    worker.onerror = (ev) => {
      const errMsg = ev && ev.message ? ev.message : "Live worker error";
      state.lastError = errMsg;
      for (const [, entry] of state.pending) entry.reject(new Error(errMsg));
      state.pending.clear();
      const rej = state.readyReject;
      state.readyReject = null;
      state.readyResolve = null;
      if (rej) {
        showLiveUnavailableBanner(state.lastError);
        cleanupFailedStart(worker);
        rej(new Error(errMsg));
      }
    };
    rpc({ type: "init", config: resolved.workerConfig }).then(
      (res) => {
        if (res.state) state.lastState = res.state;
        if (res.map) state.lastMap = res.map;
        if (res.frame) state.lastFrame = res.frame;
        if (res.metrics) state.lastMetrics = res.metrics;
        if (state.readyResolve) {
          const r = state.readyResolve;
          state.readyResolve = null;
          state.readyReject = null;
          r(res);
        }
      },
      (err) => {
        const rej = state.readyReject;
        state.readyReject = null;
        state.readyResolve = null;
        state.lastError = String((err && err.message) || err);
        showLiveUnavailableBanner(state.lastError);
        cleanupFailedStart(worker);
        if (rej) rej(err);
      }
    );
    return state.readyPromise;
  }

  function stop() {
    if (state.worker) {
      try {
        state.worker.postMessage({ type: "stop" });
      } catch (_) {}
      try {
        state.worker.terminate();
      } catch (_) {}
      state.worker = null;
    }
    for (const [, entry] of state.pending) entry.reject(new Error("Live client stopped"));
    state.pending.clear();
    for (const src of Array.from(state.sources)) src.close();
    state.active = false;
    state.readyPromise = null;
    uninstallHooks();
  }

  window.TactiSwarmLive = {
    start,
    stop,
    isActive: () => state.active,
    ready: () => state.readyPromise,
    getState: () => state.lastState,
    getMap: () => state.lastMap,
    getFrame: () => state.lastFrame,
    getMetrics: () => (state.worker ? rpc({ type: "metrics" }) : Promise.resolve(state.lastMetrics)),
    getLastMetrics: () => state.lastMetrics,
    getLastError: () => state.lastError,
    setControl: (body) => rpc({ type: "control", body }),
    sendHumanInput: (body) => {
      if (state.worker) state.worker.postMessage({ type: "human_input", body });
    },
    setPolicy: (team, config) => rpc({ type: "set_policy", team, config }),
    step: (count = 1) => rpc({ type: "step", count }),
  };

  // Auto-activate only when `?live=1` is explicitly present in the query string
  // (and not already orchestrated by `static_replay_shim.js`), or when a host page
  // explicitly sets `window.TACTISWARM_AUTO_LIVE = true`.
  try {
    const params = new URLSearchParams(location.search);
    if (
      window.TACTISWARM_AUTO_LIVE === true ||
      (params.get("live") === "1" && !window.__TS_LIVE_VIA_SHIM)
    ) {
      start(window.TACTISWARM_LIVE_CONFIG || undefined).catch((err) => {
        console.error("Failed to start TactiSwarm Live Client:", err);
      });
    }
  } catch (err) {
    console.error("Failed to inspect Live Client launch flags:", err);
  }
})();
