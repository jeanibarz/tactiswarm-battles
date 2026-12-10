// Static replay shim for the public TactiSwarm battle site.
//
// The live viewer (index.html) talks to a Python server: it GETs /api/state and
// /api/map, POSTs /api/control, and reads frames from an EventSource on
// /api/stream. This script is loaded before the viewer and answers all of that
// from pre-recorded battles (battles/manifest.json + gzipped round bundles), so
// the unmodified viewer plays real checkpoint-vs-checkpoint rounds from plain
// static hosting. Battles autoplay and loop; "Next battle" skips ahead.
(() => {
  "use strict";
  const POLICY_HZ = 20;
  // Visitor defaults: open in the 2.5D diorama with belief ghosts and sound rings
  // hidden (header buttons, [V], or ?view=2d&ghosts=1&rings=1 change them).
  window.TACTISWARM_VIEW_DEFAULTS = { view: "2.5d", ghosts: false, soundRings: false };
  const BASE = new URL("./", document.baseURI);
  const realFetch = window.fetch.bind(window);

  const player = {
    manifest: null,
    order: [],
    pos: 0,
    battle: null, // { state, init_map, steps, meta }
    idx: 0,
    paused: false,
    speed: 1,
    timer: null,
    sources: new Set(),
  };

  async function loadJson(path) {
    const res = await realFetch(new URL(path, BASE));
    if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
    if (!path.endsWith(".gz")) return res.json();
    // Decompress in the browser so any static host works (no Content-Encoding needed).
    const stream = res.body.pipeThrough(new DecompressionStream("gzip"));
    return new Response(stream).json();
  }

  function shuffled(n) {
    const a = Array.from({ length: n }, (_, i) => i);
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function currentState() {
    const st = { ...player.battle.state };
    st.paused = player.paused;
    st.speed = player.speed;
    st.ws_available = false;
    st.human_seat = -1;
    return st;
  }

  function emit(type, payload) {
    const data = JSON.stringify(payload);
    for (const src of player.sources) src._dispatch(type, data);
  }

  function updateBanner() {
    const el = document.getElementById("replayShimBanner");
    if (!el || !player.battle) return;
    const m = player.battle.meta;
    el.querySelector("[data-k=idx]").textContent = `${player.pos + 1}/${player.order.length}`;
    el.querySelector("[data-k=blue]").textContent = m.blue_label;
    el.querySelector("[data-k=red]").textContent = m.red_label;
  }

  async function loadBattle(pos) {
    player.pos = ((pos % player.order.length) + player.order.length) % player.order.length;
    const meta = player.manifest.battles[player.order[player.pos]];
    const bundle = await loadJson(`battles/${meta.file}`);
    player.battle = { ...bundle, meta };
    player.idx = 0;
    updateBanner();
  }

  function tick() {
    if (!player.battle || player.paused) return;
    const steps = player.battle.steps;
    if (player.idx >= steps.length) {
      stopTimer();
      nextBattle().catch((err) => {
        console.error("Next battle failed to load:", err);
        setTimeout(() => nextBattle().catch(() => {}), 3000);
      });
      return;
    }
    const step = steps[player.idx++];
    if (step.map) emit("map", step.map);
    emit("frame", { ...step.frame, speed: player.speed });
  }

  function startTimer() {
    stopTimer();
    player.timer = setInterval(tick, 1000 / (POLICY_HZ * player.speed));
  }

  function stopTimer() {
    if (player.timer) clearInterval(player.timer);
    player.timer = null;
  }

  async function nextBattle(delta = 1) {
    await ready;
    stopTimer();
    await loadBattle(player.pos + delta);
    emit("map", { ...player.battle.init_map, reason: "init" });
    startTimer();
  }

  const ready = (async () => {
    player.manifest = await loadJson("battles/manifest.json");
    if (!player.manifest.battles || player.manifest.battles.length === 0) {
      throw new Error("No recorded battles in manifest");
    }
    player.order = shuffled(player.manifest.battles.length);
    await loadBattle(0);
  })();

  function jsonResponse(obj) {
    return new Response(JSON.stringify(obj), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  async function handleApi(path, init) {
    await ready;
    if (path === "/api/state") return jsonResponse(currentState());
    if (path === "/api/map") return jsonResponse(player.battle.init_map);
    if (path === "/api/control") {
      let body = {};
      try { body = JSON.parse((init && init.body) || "{}"); } catch (_) {}
      if (typeof body.paused === "boolean") player.paused = body.paused;
      if (typeof body.speed === "number" && body.speed > 0) {
        player.speed = body.speed;
        if (player.timer) startTimer();
      }
      if (body.reset) {
        player.idx = 0;
        emit("map", { ...player.battle.init_map, reason: "init" });
      }
      if (body.map_seed !== undefined) await nextBattle(1);
      return jsonResponse({ ok: true, state: currentState(), map_changed: false });
    }
    // human_input, coach and anything else: accepted and ignored in replay mode.
    return jsonResponse({ ok: true, state: currentState() });
  }

  window.fetch = (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.url, location.href);
    if (url.origin === location.origin && url.pathname.startsWith("/api/")) {
      return handleApi(url.pathname, init);
    }
    return realFetch(input, init);
  };

  class ReplayEventSource {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.onerror = null;
      this._listeners = {};
      player.sources.add(this);
      ready.then(
        () => {
          this.readyState = 1;
          this._dispatch("open", "");
          const chip = document.getElementById("connChip");
          if (chip) chip.textContent = "RECORDED REPLAY";
          this._dispatch("map", JSON.stringify(player.battle.init_map));
          startTimer();
        },
        (err) => {
          console.error("Replay load failed:", err);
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
      for (const fn of this._listeners[type] || []) fn({ type, data });
    }
    close() {
      this.readyState = 2;
      player.sources.delete(this);
    }
  }
  window.EventSource = ReplayEventSource;

  window.addEventListener("DOMContentLoaded", () => {
    const seedBtn = document.getElementById("newSeedBtn");
    if (seedBtn) seedBtn.textContent = "⏭ Next battle";
    const resetBtn = document.getElementById("resetBtn");
    if (resetBtn) resetBtn.textContent = "↺ Restart";
    for (const id of ["blueSelect", "redSelect"]) {
      const el = document.getElementById(id);
      if (el) el.disabled = true;
    }
    const banner = document.getElementById("replayShimBanner");
    if (banner) {
      banner.querySelector("[data-k=prev]").addEventListener("click", () => nextBattle(-1).catch(console.error));
      banner.querySelector("[data-k=next]").addEventListener("click", () => nextBattle(1).catch(console.error));
    }
    updateBanner();
  });
})();
