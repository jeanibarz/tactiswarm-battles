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
  // Opt-in client-side Live AI mode (`?live=1`): skip showcase bootstrap entirely
  // and lazy-load `live_client_shim.js` (+ Worker, sim.wasm, optional ORT/ONNX)
  // only when the visitor requests Live Mode. Default showcase load never fetches them.
  let wantLive = false;
  try {
    wantLive = new URLSearchParams(location.search).get("live") === "1";
  } catch (_) {
    wantLive = false;
  }
  if (wantLive) {
    document.documentElement.dataset.mode = "live-client";
    window.__TS_LIVE_VIA_SHIM = true;
    const savedFetch = window.fetch.bind(window);
    const savedEventSource = window.EventSource;
    window.__TS_REAL_FETCH = savedFetch;
    window.__TS_REAL_ES = savedEventSource;
    const liveBase = new URL("./", document.baseURI);
    let resolveShim = null;
    let rejectShim = null;
    const shimReady = new Promise((res, rej) => {
      resolveShim = res;
      rejectShim = rej;
    });
    shimReady.catch(() => {});
    window.fetch = (input, init) => {
      let parsed;
      try {
        parsed = new URL(typeof input === "string" ? input : input.url, location.href);
      } catch (_) {
        return savedFetch(input, init);
      }
      if (parsed.origin === location.origin && parsed.pathname.startsWith("/api/")) {
        return shimReady.then(() => window.fetch(input, init));
      }
      return savedFetch(input, init);
    };
    class DeferredLiveEventSource {
      constructor(url) {
        this.url = url;
        this.readyState = 0;
        this.isLiveClient = true;
        this.onopen = null;
        this.onmessage = null;
        this.onerror = null;
        this._listeners = [];
        this._inner = null;
        this._closed = false;
        shimReady.then(
          () => {
            if (this._closed) return;
            const RealCtor = window.EventSource;
            if (!RealCtor || RealCtor === DeferredLiveEventSource) {
              if (this.onerror) this.onerror(new Error("Live client shim unavailable"));
              return;
            }
            const inner = new RealCtor(this.url);
            this._inner = inner;
            inner.addEventListener("open", () => {
              this.readyState = inner.readyState;
            });
            inner.onopen = (ev) => {
              this.readyState = inner.readyState;
              if (this.onopen) this.onopen(ev);
            };
            inner.onmessage = (ev) => {
              this.readyState = inner.readyState;
              if (this.onmessage) this.onmessage(ev);
            };
            inner.onerror = (ev) => {
              this.readyState = inner.readyState;
              if (this.onerror) this.onerror(ev);
            };
            for (const [type, fn] of this._listeners) inner.addEventListener(type, fn);
          },
          (err) => {
            if (this.onerror) this.onerror(err);
          }
        );
      }
      addEventListener(type, fn) {
        if (this._inner) this._inner.addEventListener(type, fn);
        else this._listeners.push([type, fn]);
      }
      removeEventListener(type, fn) {
        if (this._inner) this._inner.removeEventListener(type, fn);
        else this._listeners = this._listeners.filter(([t, f]) => !(t === type && f === fn));
      }
      close() {
        this._closed = true;
        this.readyState = 2;
        if (this._inner) this._inner.close();
      }
    }
    window.EventSource = DeferredLiveEventSource;
    const showLiveFallbackBanner = (errMsg) => {
      document.documentElement.dataset.liveUnavailable = "1";
      const render = () => {
        if (document.documentElement.dataset.liveUnavailable !== "1") return;
        const banner = document.getElementById("engineBanner");
        if (!banner || typeof document.createElement !== "function") return;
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
    };
    const restoreGlobals = () => {
      window.fetch = savedFetch;
      window.EventSource = savedEventSource;
    };
    const loadOptionalLiveConfig = async () => {
      if (window.TACTISWARM_LIVE_CONFIG) return window.TACTISWARM_LIVE_CONFIG;
      const meta =
        typeof document.querySelector === "function"
          ? document.querySelector('meta[name="tactiswarm-live-config"]')
          : null;
      const raw = meta && typeof meta.getAttribute === "function" ? meta.getAttribute("content") : "";
      if (!raw) return undefined;
      let cfgUrl;
      try {
        cfgUrl = new URL(raw, liveBase);
      } catch (_) {
        return undefined;
      }
      if (cfgUrl.origin !== location.origin || (cfgUrl.protocol !== "http:" && cfgUrl.protocol !== "https:")) {
        return undefined;
      }
      try {
        const res = await savedFetch(cfgUrl.href);
        if (!res.ok) return undefined;
        const doc = await res.json();
        return doc && typeof doc === "object" ? doc : undefined;
      } catch (_) {
        return undefined;
      }
    };
    const readLiveShimVersion = () => {
      if (typeof document.querySelector !== "function") return "1";
      const meta = document.querySelector('meta[name="tactiswarm-live-v"]');
      const raw = meta && typeof meta.getAttribute === "function" ? meta.getAttribute("content") : "";
      if (!raw) return "1";
      for (const part of String(raw).split(",")) {
        const eq = part.indexOf("=");
        if (eq <= 0) continue;
        if (part.slice(0, eq).trim() !== "shim") continue;
        const v = part.slice(eq + 1).trim();
        return /^[A-Za-z0-9._-]{1,64}$/.test(v) ? v : "1";
      }
      return "1";
    };
    const s = document.createElement("script");
    const shimUrl = new URL("./static/live_client_shim.js", liveBase);
    shimUrl.searchParams.set("v", readLiveShimVersion());
    s.src = shimUrl.href;
    s.async = false;
    s.onload = () => {
      if (window.TactiSwarmLive && typeof window.TactiSwarmLive.start === "function") {
        loadOptionalLiveConfig()
          .then((liveCfg) => window.TactiSwarmLive.start(liveCfg))
          .then(
            () => resolveShim(),
            (err) => {
              const msg = String((err && err.message) || err);
              showLiveFallbackBanner(msg);
              restoreGlobals();
              rejectShim(err);
            }
          );
      } else {
        const err = new Error("live_client_shim.js loaded without TactiSwarmLive");
        showLiveFallbackBanner(err.message);
        restoreGlobals();
        rejectShim(err);
      }
    };
    s.onerror = () => {
      const err = new Error("Failed to load live_client_shim.js");
      showLiveFallbackBanner(err.message);
      restoreGlobals();
      rejectShim(err);
    };
    (document.head || document.documentElement).appendChild(s);
    return;
  }

  // Synchronous showcase mode marker (zero FOUC via [data-live-only]/[data-showcase-only] CSS).
  document.documentElement.dataset.mode = "showcase";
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
    shimMapVersionBase: 0,
    origInitMapVersion: 0,
    idx: 0,
    paused: false,
    held: false, // the page is still loading: see hold()
    heldFrameSent: false,
    pauseAt: NaN,
    keepMoment: false, // true when opened via a pinned ?t= link: preserve t=0 across battle switches
    keepByRound: false, // true when opened in ?match= mode on a league manifest: never drop back to K/N
    matchMissed: false, // true when ?match= was absent from manifest: stay in k/N indexing
    seekMap: null, // last map update skipped over by a ?t= start (sent to each new stream)
    activeTopPlay: null, // sanitized manifest.top_plays entry active on the current clip
    speed: 1,
    timer: null,
    sources: new Set(),
  };

  let lastErrorReceipt = null;
  let invalidMatchNotice = null;
  let bootGeneration = 0;
  let bootAbortController = null;
  let noticeToastTimer = null;

  function isTransientFetchError(err, status) {
    if (typeof status === "number") {
      return status === 429 || status >= 500;
    }
    return err instanceof TypeError || (err && err.name === "AbortError");
  }

  async function loadJson(path, opts = {}) {
    const isBoot = Boolean(opts.isBoot);
    const myBootGen = isBoot ? (opts.bootGen ?? bootGeneration) : null;
    const callerSignal = opts.signal || null;
    const maxRetries = opts.retries ?? 2;
    const url = new URL(path, BASE);
    let attempt = 0;
    while (true) {
      attempt += 1;
      let ac = null;
      let timer = null;
      let onCallerAbort = null;
      let timedOut = false;
      try {
        if (typeof AbortController === "function") {
          ac = new AbortController();
          if (callerSignal) {
            if (callerSignal.aborted) {
              const abortErr = new Error(`${path}: aborted`);
              abortErr.name = "AbortError";
              throw abortErr;
            }
            onCallerAbort = () => ac.abort();
            callerSignal.addEventListener("abort", onCallerAbort, { once: true });
          }
          timer = setTimeout(() => { timedOut = true; ac.abort(); }, 8000);
        }
        const res = await realFetch(url, ac ? { signal: ac.signal } : undefined);
        if (!res.ok) {
          const httpErr = new Error(`${path}: HTTP ${res.status}`);
          httpErr.httpStatus = res.status;
          throw httpErr;
        }
        let parsed;
        if (!path.endsWith(".gz")) {
          parsed = await res.json();
        } else {
          // Decompress in the browser so any static host works (no Content-Encoding needed).
          const stream = res.body.pipeThrough(new DecompressionStream("gzip"));
          parsed = await new Response(stream).json();
        }
        if (isBoot && myBootGen === bootGeneration) lastErrorReceipt = null;
        return parsed;
      } catch (err) {
        if (callerSignal && callerSignal.aborted) throw err;
        const status = err && typeof err.httpStatus === "number" ? err.httpStatus : null;
        const transient = isTransientFetchError(err, status);
        if (isBoot && myBootGen === bootGeneration) {
          lastErrorReceipt = {
            asset: path,
            errorClass: status ? `HTTP ${status}` : (timedOut ? "Timeout" : (err && err.name ? err.name : "Error")),
            status,
            attempts: attempt,
            transient,
          };
        }
        const attemptLimit = (timedOut || (err && err.name === "AbortError")) ? Math.min(1, maxRetries) : maxRetries;
        const staleBoot = isBoot && myBootGen !== bootGeneration;
        if (!transient || attempt > attemptLimit || staleBoot) {
          throw err;
        }
        const delayMs = 300 * 3 ** (attempt - 1);
        await new Promise((resolve, reject) => {
          let onAbort = null;
          const sleepTimer = setTimeout(() => {
            if (callerSignal && onAbort) {
              try { callerSignal.removeEventListener("abort", onAbort); } catch (_) {}
            }
            resolve();
          }, delayMs);
          if (callerSignal) {
            if (callerSignal.aborted) {
              clearTimeout(sleepTimer);
              const abortErr = new Error(`${path}: aborted`);
              abortErr.name = "AbortError";
              reject(abortErr);
              return;
            }
            onAbort = () => {
              clearTimeout(sleepTimer);
              const abortErr = new Error(`${path}: aborted`);
              abortErr.name = "AbortError";
              reject(abortErr);
            };
            callerSignal.addEventListener("abort", onAbort, { once: true });
          }
        });
      } finally {
        if (timer) clearTimeout(timer);
        if (callerSignal && onCallerAbort) {
          try { callerSignal.removeEventListener("abort", onCallerAbort); } catch (_) {}
        }
      }
    }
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

  function compactCheckpointName(label) {
    const s = String(label || "").replace(/\s*\([^)]*\)\s*$/, "").replace(/\.pt$/i, "").trim();
    if (!s) return "model";
    const stageMatch = s.match(/(?:^|[_\-\s])(s\d+)(?:[_\-\s]|$)/i);
    if (stageMatch) return stageMatch[1].toLowerCase();
    const compact = s.replace(/^aim[_\-\s]+/i, "").replace(/[_\-\s]+latest$/i, "");
    return compact.length > 14 ? compact.slice(0, 13) + "…" : compact;
  }

  function setStepNavLabels(byRound, followInfo) {
    let prevLabel = byRound ? "Previous round" : "Previous battle";
    let nextLabel = byRound ? "Next round" : "Next battle";
    if (!byRound && followInfo && followInfo.total > 0) {
      const tName = followInfo.teamName;
      if (followInfo.onTeam) {
        const nextIdx = ((followInfo.index + 1) % followInfo.total) + 1;
        const prevIdx = ((followInfo.index - 1 + followInfo.total) % followInfo.total) + 1;
        prevLabel = `Previous ${tName} match (${prevIdx}/${followInfo.total})`;
        nextLabel = `Next ${tName} match (${nextIdx}/${followInfo.total})`;
      } else {
        prevLabel = `Previous ${tName} match`;
        nextLabel = `Next ${tName} match (${followInfo.total} filmed)`;
      }
    }
    document.querySelectorAll("[data-showcase-prev], #replayShimBanner [data-k=prev]").forEach((btn) => {
      btn.title = prevLabel;
      btn.setAttribute("aria-label", prevLabel);
    });
    document.querySelectorAll("[data-showcase-next], #replayShimBanner [data-k=next]").forEach((btn) => {
      btn.title = nextLabel;
      btn.setAttribute("aria-label", nextLabel);
    });
  }

  function activeLeagueIdx() {
    if (!player.manifest || !player.manifest.league || !window.TactiSwarmLeague) return null;
    return window.TactiSwarmLeague.index(player.manifest);
  }

  function activeFollowRev(lgIdx) {
    if (!lgIdx || !window.TactiSwarmLeague) return null;
    return window.TactiSwarmLeague.revealed(lgIdx, window.TactiSwarmLeague.loadProgress(lgIdx.league));
  }

  function activeTeamBattles() {
    if (!player.followedTeam) return null;
    const lgIdx = activeLeagueIdx();
    if (!lgIdx) return null;
    return window.TactiSwarmLeague.teamBattles(lgIdx, player.followedTeam, activeFollowRev(lgIdx));
  }

  function activeFollowInfo(battle) {
    if (!player.followedTeam) return null;
    const lgIdx = activeLeagueIdx();
    if (!lgIdx) return null;
    const team = lgIdx.teams.get(player.followedTeam);
    if (!team) return null;
    const rev = activeFollowRev(lgIdx);
    const battles = window.TactiSwarmLeague.teamBattles(lgIdx, player.followedTeam, rev);
    const index = battles.indexOf(battle);
    return {
      teamId: player.followedTeam,
      teamName: team.name || player.followedTeam,
      battles,
      index,
      total: battles.length,
      onTeam: index >= 0,
    };
  }

  function setFollowedTeam(teamId) {
    const lgIdx = activeLeagueIdx();
    if (!lgIdx || !window.TactiSwarmLeague) {
      player.followedTeam = null;
      return null;
    }
    const clean = teamId == null || teamId === ""
      ? null
      : window.TactiSwarmLeague.normalizeTeamId(String(teamId), lgIdx);
    if (teamId != null && teamId !== "" && !clean) return player.followedTeam || null;
    window.TactiSwarmLeague.saveFollowedTeam(clean, lgIdx);
    player.followedTeam = clean;
    if (player.battle) {
      syncBattleUrl(player.order[player.pos]);
      refreshFollowChrome();
      schedulePrefetchNext();
    } else {
      window.TactiSwarmLeague.syncTeamUrl(clean);
    }
    window.dispatchEvent(new CustomEvent("tactiswarm:showcase-follow-change", {
      detail: { teamId: clean, followInfo: player.battle ? activeFollowInfo(player.order[player.pos]) : null },
    }));
    return clean;
  }

  function refreshFollowChrome() {
    if (!player.battle) return null;
    const m = player.battle.meta;
    const battle = player.order[player.pos];
    const hasLeague = Boolean(player.manifest && player.manifest.league);
    const byRound = hasLeague && !player.matchMissed && (player.keepByRound || byRoundMode());
    const exh = isExhibition(m);
    const exhList = exh ? exhibitionIndices(player.manifest) : [];
    const exhIdx = exh ? exhList.indexOf(battle) : -1;
    const exhPos = exhIdx >= 0 ? exhIdx + 1 : 0;
    const exhTotal = exhList.length;
    const named = byRound ? roundOf(player.manifest, battle) : null;
    const followInfo = activeFollowInfo(battle);
    const inTeamFilter = Boolean(followInfo && followInfo.onTeam && followInfo.total > 0 && !exh && !byRound);
    const pillText = exh
      ? (exhPos > 0 ? `EXH ${exhPos}/${exhTotal}` : "EXH")
      : byRound
        ? (named ? `R${named.round}` : "—")
        : inTeamFilter
          ? `${followInfo.index + 1}/${followInfo.total}`
          : `${player.pos + 1}/${player.order.length}`;
    const bannerIdxText = exh
      ? (exhPos > 0 ? `· ${exhPos}/${exhTotal}` : "")
      : byRound
        ? (named ? `· Round ${named.round}` : "")
        : pillText;
    const pillTitle = exh
      ? (exhPos > 0 ? `Exhibition ${exhPos} of ${exhTotal}` : "Exhibition battle")
      : byRound
        ? (named ? `Round ${named.round}` : "Exhibition battle")
        : inTeamFilter
          ? `${followInfo.teamName} match ${followInfo.index + 1} of ${followInfo.total} (battle ${player.pos + 1}/${player.order.length})`
          : `Battle ${player.pos + 1} of ${player.order.length}`;
    const pillAria = exh || byRound || inTeamFilter ? pillTitle : null;
    const bannerEl = document.getElementById("replayShimBanner");
    if (bannerEl) {
      const idxEl = bannerEl.querySelector("[data-k=idx]");
      if (idxEl) idxEl.textContent = bannerIdxText;
    }
    for (const id of ["showcaseIdx", "mobileShowcaseIdx"]) {
      const node = document.getElementById(id);
      if (!node) continue;
      node.textContent = pillText;
      node.title = pillTitle;
      if (pillAria) node.setAttribute("aria-label", pillAria);
      else node.removeAttribute("aria-label");
    }
    setStepNavLabels(byRound, followInfo);
    return { m, battle, exh, followInfo };
  }

  function isExhibition(meta) {
    return Boolean(meta && meta.exhibition === true);
  }

  function exhibitionIndices(manifest) {
    const battles = manifest && Array.isArray(manifest.battles) ? manifest.battles : [];
    const out = [];
    for (let i = 0; i < battles.length; i++) {
      if (isExhibition(battles[i])) out.push(i);
    }
    return out;
  }

  function shortPreset(meta) {
    const key = meta && typeof meta.preset_key === "string" ? meta.preset_key : "";
    if (key === "swarm_8v8") return "8v8";
    if (key === "ricochet_arena") return "Ricochet";
    if (key === "total_blackout") return "Blackout";
    const name = meta && typeof meta.preset_name === "string" ? meta.preset_name.trim() : "";
    return name || "Exhibition";
  }

  function updateBanner() {
    const info = refreshFollowChrome();
    if (!info) return;
    const { m, battle, exh, followInfo } = info;
    const el = document.getElementById("replayShimBanner");
    if (el) {
      const blueEl = el.querySelector("[data-k=blue]");
      const redEl = el.querySelector("[data-k=red]");
      if (blueEl) blueEl.textContent = m.blue_label;
      if (redEl) redEl.textContent = m.red_label;
      const blueMetaEl = el.querySelector("[data-k=blue-meta]");
      const redMetaEl = el.querySelector("[data-k=red-meta]");
      if (blueMetaEl) blueMetaEl.textContent = "";
      if (redMetaEl) redMetaEl.textContent = "";
    }
    const matchupBtn = document.getElementById("showcaseMatchupBtn");
    if (matchupBtn) {
      const pairing = `${compactCheckpointName(m.blue_label)} vs ${compactCheckpointName(m.red_label)}`;
      const shortMatch = exh
        ? shortPreset(m)
        : (m.map_name ? `${m.map_name} · ${pairing}` : pairing);
      const labelSpan = matchupBtn.querySelector("[data-k=matchup]");
      if (labelSpan) labelSpan.textContent = shortMatch;
      else matchupBtn.textContent = shortMatch;
      matchupBtn.title = exh
        ? `${m.preset_name || "Chaos Exhibition"} — ${m.blue_label} vs ${m.red_label}${m.map_name ? ` on ${m.map_name}` : ""} — Click for battle info`
        : `${m.map_name ? m.map_name + ": " : ""}${m.blue_label} vs ${m.red_label} — Click for battle info`;
    }
    window.dispatchEvent(
      new CustomEvent("tactiswarm:showcase-battle", {
        detail: {
          pos: player.pos,
          battle,
          total: player.order.length,
          meta: m,
          state: player.battle.state || null,
          // Full recorded timeline so the viewer can pre-hydrate its replay
          // buffer and let visitors scrub ahead of real-time playback.
          steps: player.battle.steps,
          initMap: currentInitMap(),
          mapVersionBase: player.shimMapVersionBase,
          origInitMapVersion: player.origInitMapVersion,
          schemaVersion: player.battle.schema_version || 1,
          commentary: player.battle.commentary || null,
          moments: Array.isArray(player.battle.moments) ? player.battle.moments : null,
          voice: player.battle.voice || null,
          winProbMc: player.battle.win_prob_mc || null,
          topPlay: player.activeTopPlay || null,
          followedTeam: player.followedTeam || null,
          followInfo,
          battleId: m && m.file ? String(m.file) : `battle_${player.pos}`,
        },
      })
    );
  }

  function remapMapVersion(origMv) {
    const delta = Math.max(0, (Number(origMv) || 0) - player.origInitMapVersion);
    return player.shimMapVersionBase + delta;
  }

  function currentInitMap() {
    const m = player.battle.init_map;
    return m ? { ...m, map_version: player.shimMapVersionBase } : m;
  }

  function isSafeRelativePath(rel) {
    if (typeof rel !== "string" || !rel || rel.startsWith("/") || rel.includes("\\")) return false;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rel)) return false;
    let decoded = rel;
    try {
      decoded = decodeURIComponent(rel);
    } catch (_) {
      return false;
    }
    return !decoded.startsWith("/") && !decoded.includes("\\") && !/(^|\/)\.\.(\/|$)/.test(decoded);
  }

  async function fetchVoiceCues(cuesRel) {
    const safeCuesRel = isSafeRelativePath(cuesRel) ? cuesRel : "";
    if (!safeCuesRel) return null;
    try {
      const init =
        typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
          ? { signal: AbortSignal.timeout(4000) }
          : undefined;
      const res = await realFetch(new URL(`battles/${safeCuesRel}`, BASE), init);
      if (res.ok) {
        const fetched = await res.json();
        if (fetched && typeof fetched === "object" && Array.isArray(fetched.cues)) {
          return fetched;
        }
      }
    } catch (_) {
      // Best-effort: missing, unreachable, or slow voice cue file never blocks battle playback.
    }
    return null;
  }

  function resolveVoiceDoc(meta, bundle, prefetchedCues, prefetchedRel) {
    const fallback = bundle && bundle.voice && typeof bundle.voice === "object" ? bundle.voice : null;
    const cuesRel =
      (meta && typeof meta.voice_cues === "string" && meta.voice_cues) ||
      (fallback && typeof fallback.cues_file === "string" && fallback.cues_file) ||
      "";
    const safeCuesRel = isSafeRelativePath(cuesRel) ? cuesRel : "";
    const doc = prefetchedCues || fallback;
    if (!doc || !Array.isArray(doc.cues) || doc.cues.length === 0) return null;
    const baseDir =
      (typeof doc.base_dir === "string" && isSafeRelativePath(doc.base_dir) && doc.base_dir) ||
      (prefetchedRel && prefetchedRel.includes("/") ? prefetchedRel.slice(0, prefetchedRel.lastIndexOf("/")) : "") ||
      (safeCuesRel.includes("/") ? safeCuesRel.slice(0, safeCuesRel.lastIndexOf("/")) : "");
    const baseUrl = baseDir ? new URL(`battles/${baseDir}/`, BASE).href : new URL("battles/", BASE).href;
    return { ...doc, baseUrl };
  }

  async function fetchBattleData(battleIdx, opts = {}) {
    const meta = player.manifest.battles[battleIdx];
    if (!meta || !isSafeRelativePath(meta.file)) {
      throw new Error(`Unsafe battle file path: ${meta ? meta.file : meta}`);
    }
    const metaCuesRel =
      meta && typeof meta.voice_cues === "string" && isSafeRelativePath(meta.voice_cues)
        ? meta.voice_cues
        : "";
    const bundlePromise = loadJson(`battles/${meta.file}`, opts);
    const cuesPromise = metaCuesRel ? fetchVoiceCues(metaCuesRel) : Promise.resolve(null);
    const [bundle, metaCuesDoc] = await Promise.all([bundlePromise, cuesPromise]);
    let cuesDoc = metaCuesDoc;
    let cuesRelUsed = metaCuesRel;
    if (!cuesDoc) {
      const fbRel =
        bundle && bundle.voice && typeof bundle.voice === "object" && typeof bundle.voice.cues_file === "string"
          ? bundle.voice.cues_file
          : "";
      if (fbRel && fbRel !== metaCuesRel && isSafeRelativePath(fbRel)) {
        cuesDoc = await fetchVoiceCues(fbRel);
        cuesRelUsed = fbRel;
      }
    }
    const voice = resolveVoiceDoc(meta, bundle, cuesDoc, cuesRelUsed);
    return { meta, bundle, voice };
  }

  // 1-slot background prefetch for the next battle in playback order so automatic
  // transitions and Next clicks skip network latency, gzip decompression, and JSON parsing.
  // Uses requestIdleCallback when available, with a short setTimeout fallback in browsers.
  let prefetched = null; // { battleIdx, promise }
  let prefetchHandle = null;
  let prefetchIsIdle = false;

  function cancelPrefetchSchedule() {
    if (prefetchHandle === null) return;
    if (prefetchIsIdle && typeof cancelIdleCallback === "function") {
      cancelIdleCallback(prefetchHandle);
    } else if (typeof clearTimeout === "function") {
      clearTimeout(prefetchHandle);
    }
    prefetchHandle = null;
  }

  function startPrefetchNext() {
    prefetchHandle = null;
    if (!player.manifest || !player.battle || player.order.length <= 1) return;
    if (!Array.isArray(player.battle.steps) || player.battle.steps.length === 0) return;
    if (Number.isFinite(player.pauseAt)) return;
    const lgIdx = activeLeagueIdx();
    const teamStep = player.followedTeam && lgIdx && window.TactiSwarmLeague
      ? window.TactiSwarmLeague.stepTeamBattle(player.manifest, player.order[player.pos], player.followedTeam, 1, activeFollowRev(lgIdx))
      : null;
    const nextIdx = teamStep && teamStep.battle !== null
      ? teamStep.battle
      : player.order[(player.pos + 1) % player.order.length];
    if (prefetched && prefetched.battleIdx === nextIdx) return;
    const promise = fetchBattleData(nextIdx);
    prefetched = { battleIdx: nextIdx, promise };
    promise.catch(() => {
      if (prefetched && prefetched.promise === promise) prefetched = null;
    });
  }

  function schedulePrefetchNext() {
    cancelPrefetchSchedule();
    if (!player.manifest || !player.battle || player.order.length <= 1) return;
    if (!Array.isArray(player.battle.steps) || player.battle.steps.length === 0) return;
    if (Number.isFinite(player.pauseAt)) return;
    if (typeof requestIdleCallback === "function") {
      prefetchIsIdle = true;
      prefetchHandle = requestIdleCallback(startPrefetchNext, { timeout: 3000 });
    } else if (typeof requestAnimationFrame === "function" && typeof setTimeout === "function") {
      prefetchIsIdle = false;
      prefetchHandle = setTimeout(startPrefetchNext, 600);
    }
  }

  async function loadBattle(pos, opts = {}) {
    const target = ((pos % player.order.length) + player.order.length) % player.order.length;
    const battleIdx = player.order[target];
    let dataPromise;
    if (prefetched && prefetched.battleIdx === battleIdx) {
      dataPromise = prefetched.promise;
      prefetched = null;
    } else {
      prefetched = null;
      dataPromise = fetchBattleData(battleIdx, opts);
    }
    const { meta, bundle, voice } = await dataPromise;
    // Move only once the battle has loaded: a failed load keeps the battle on screen, so a
    // retry of next() loads the same battle instead of skipping one.
    player.pos = target;
    player.shimMapVersionBase += 100;
    player.origInitMapVersion = Number(bundle.init_map && bundle.init_map.map_version) || 0;
    // Backward-compatible with unversioned v1 bundles (victim-only events) and v2+ shooter-aware bundles.
    const schemaVersion =
      Number(bundle.schema_version) || Number(player.manifest && player.manifest.schema_version) || 1;
    player.battle = { ...bundle, voice, schema_version: schemaVersion, meta };
    player.idx = 0;
    player.heldFrameSent = false;
    player.seekMap = null;
    // Sync the URL before painting the banner so an unknown ?match= fallback is already
    // canonical when updateBanner() checks byRoundMode().
    syncBattleUrl(player.order[player.pos]);
    updateBanner();
  }

  // Strict allow-list projection of a manifest.top_plays entry so no team/operator/score
  // field can ever leak into viewer UI overlays.
  function sanitizeTopPlay(tp) {
    if (!tp || !Number.isInteger(tp.battle) || typeof tp.title !== "string" || !tp.title.trim()) return null;
    if (!Number.isFinite(tp.t) || tp.t < 0) return null;
    return {
      battle: tp.battle,
      title: tp.title.trim().slice(0, 48),
      tier: Number.isInteger(tp.tier) ? tp.tier : 1,
      t: tp.t,
    };
  }

  // Match a manifest.top_plays entry ONLY when arriving via a Top Play link (?t=floor(p.t - 3)).
  // Manual share links at other timestamps return null so they seek verbatim.
  function matchTopPlayForStart(manifest, battleIdx, requestedT) {
    const plays = manifest && Array.isArray(manifest.top_plays) ? manifest.top_plays : [];
    if (!plays.length || !Number.isInteger(battleIdx) || !Number.isFinite(requestedT)) return null;
    let best = null;
    for (const raw of plays) {
      const tp = sanitizeTopPlay(raw);
      if (!tp || tp.battle !== battleIdx) continue;
      const linkT = Math.max(0, Math.floor(tp.t - 3));
      if (requestedT !== linkT) continue;
      if (!best || tp.tier > best.tier || (tp.tier === best.tier && tp.t > best.t)) {
        best = tp;
      }
    }
    return best;
  }

  // Compute an event-aware highlight start time (seconds) from the loaded battle bundle so
  // ACE / QUAD / CLUTCH / BUZZER DEFUSE / COMEBACK / UNTOUCHABLE links open right as the
  // action starts instead of the final 3 seconds. Pure & deterministic; safe fallback tp.t - 8.
  function resolveTopPlayStartSeconds(bundle, topPlay) {
    const tp = sanitizeTopPlay(topPlay);
    if (!tp) return 0;
    const steps = bundle && Array.isArray(bundle.steps) ? bundle.steps : [];
    if (!steps.length) return Math.max(0, tp.t - 8);
    let endIdx = steps.length - 1;
    for (let i = 0; i < steps.length; i++) {
      if (steps[i] && steps[i].frame && steps[i].frame.done) {
        endIdx = i;
        break;
      }
    }
    const endS = endIdx / POLICY_HZ;
    const tpT = Math.min(Math.max(0, tp.t), endS);
    const MAX_PRE_S = 14;
    const MIN_PRE_S = 4;
    const PRE_PAD_S = 2;
    const FALLBACK_LEAD_S = 8;

    const upperTitle = tp.title.toUpperCase();
    const moments = bundle && Array.isArray(bundle.moments) ? bundle.moments : [];
    let matchedMoment = null;
    let bestDist = Infinity;
    for (const mo of moments) {
      if (!mo || typeof mo.title !== "string" || mo.title.trim().toUpperCase() !== upperTitle) continue;
      const mt = Number.isFinite(mo.t) ? mo.t : (Number.isFinite(mo.tick) ? mo.tick / POLICY_HZ : NaN);
      if (!Number.isFinite(mt)) continue;
      const dist = Math.abs(mt - tpT);
      if (dist <= 0.5 && (dist < bestDist || (dist === bestDist && (mo.tier || 0) > (matchedMoment.tier || 0)))) {
        bestDist = dist;
        matchedMoment = mo;
      }
    }
    const ev = matchedMoment && matchedMoment.evidence && typeof matchedMoment.evidence === "object"
      ? matchedMoment.evidence
      : null;

    // Attribution: prefer operator/team kills when bundle.moments names them; gracefully degrade.
    const teamName = matchedMoment && (matchedMoment.team === "blue" || matchedMoment.team === "red")
      ? matchedMoment.team
      : null;
    const teamInt = teamName === "blue" ? 1 : (teamName === "red" ? 0 : null);
    const targetOps = matchedMoment && Array.isArray(matchedMoment.operators) && matchedMoment.operators.length > 0
      ? new Set(matchedMoment.operators.filter((s) => typeof s === "string" && s.trim()).map((s) => s.trim().toUpperCase()))
      : null;
    const killerIds = new Set();
    if (targetOps && targetOps.size > 0) {
      for (let i = 0; i <= endIdx; i++) {
        const agents = steps[i] && steps[i].frame && Array.isArray(steps[i].frame.agents) ? steps[i].frame.agents : [];
        for (const a of agents) {
          if (!a || !Number.isInteger(a.id)) continue;
          const label = String(a.callsign || a.name || "").trim().toUpperCase();
          if (label && targetOps.has(label)) killerIds.add(a.id);
        }
        if (killerIds.size >= targetOps.size) break;
      }
    }

    const scanEndIdx = Math.min(endIdx, Math.ceil((tpT + 0.5) * POLICY_HZ));
    const attributedKills = [];
    const allKills = [];
    for (let i = 0; i <= scanEndIdx; i++) {
      const frame = steps[i] && steps[i].frame;
      const events = frame && Array.isArray(frame.events) ? frame.events : [];
      for (const e of events) {
        if (!e || e.kind !== "kill") continue;
        if (e.killer_team != null && e.victim_team != null && e.killer_team === e.victim_team) continue;
        const kt = i / POLICY_HZ;
        allKills.push(kt);
        if (killerIds.size > 0) {
          if (killerIds.has(e.killer)) attributedKills.push(kt);
        } else if (teamInt !== null) {
          if (e.killer_team === teamInt) attributedKills.push(kt);
        } else {
          attributedKills.push(kt);
        }
      }
    }

    let startS = tpT - FALLBACK_LEAD_S;
    if (upperTitle.includes("DEFUSE")) {
      // Walk back through the active defuse hold (plus retake lead-in).
      let defStartS = NaN;
      const climaxIdx = Math.min(endIdx, Math.round(tpT * POLICY_HZ));
      for (let i = climaxIdx; i >= 0; i--) {
        const prog = steps[i] && steps[i].frame ? Number(steps[i].frame.defuse_prog) : 0;
        if (Number.isFinite(prog) && prog > 0) defStartS = i / POLICY_HZ;
        else if (Number.isFinite(defStartS)) break;
      }
      startS = Number.isFinite(defStartS) ? defStartS - 2.5 : tpT - 8.5;
    } else if (upperTitle === "ACE" || upperTitle === "CLUTCH ACE") {
      if (ev && Number.isFinite(ev.span_s) && ev.span_s > 0) {
        startS = tpT - ev.span_s - PRE_PAD_S;
      } else {
        const chain = attributedKills.length >= 5 ? attributedKills : allKills;
        const firstIdx = Math.max(0, chain.length - 5);
        startS = chain.length ? chain[firstIdx] - PRE_PAD_S : tpT - 12;
      }
    } else if (upperTitle === "QUAD" || upperTitle === "TRIPLE" || upperTitle === "DOUBLE" || upperTitle.includes("MULTI")) {
      const want = upperTitle === "QUAD" ? 4 : (upperTitle === "TRIPLE" ? 3 : 2);
      if (ev && Number.isFinite(ev.span_s) && ev.span_s > 0) {
        startS = tpT - ev.span_s - PRE_PAD_S;
      } else {
        const chain = attributedKills.length >= want ? attributedKills : allKills;
        const firstIdx = Math.max(0, chain.length - want);
        startS = chain.length ? chain[firstIdx] - PRE_PAD_S : tpT - 10;
      }
    } else if (upperTitle === "UNTOUCHABLE") {
      const chain = attributedKills.length >= 2 ? attributedKills : allKills;
      if (chain.length > 0) {
        let clusterStart = chain[chain.length - 1];
        for (let i = chain.length - 2; i >= 0; i--) {
          if (chain[i + 1] - chain[i] <= 6.5) clusterStart = chain[i];
          else break;
        }
        startS = clusterStart - PRE_PAD_S;
      } else {
        startS = tpT - 8;
      }
    } else if (upperTitle.includes("CLUTCH") || upperTitle === "MIRACLE") {
      const hasKills = ev && Number.isFinite(ev.kills_during_clutch) ? ev.kills_during_clutch > 0 : null;
      const evStartT = ev && Number.isFinite(ev.start_t)
        ? ev.start_t
        : (ev && Number.isFinite(ev.start_tick) ? ev.start_tick / POLICY_HZ : NaN);
      if (hasKills === false) {
        startS = tpT - 10;
      } else if (Number.isFinite(evStartT)) {
        startS = evStartT - 1.5;
      } else if (allKills.length > 0) {
        startS = allKills[allKills.length - 1] - PRE_PAD_S;
      } else {
        startS = tpT - 10;
      }
    } else if (upperTitle === "COMEBACK") {
      const minWpT = ev && Number.isFinite(ev.min_wp_t)
        ? ev.min_wp_t
        : (ev && Number.isFinite(ev.min_wp_tick) ? ev.min_wp_tick / POLICY_HZ : NaN);
      if (Number.isFinite(minWpT)) {
        startS = minWpT - 1.5;
      } else {
        startS = tpT - 12;
      }
    }

    // Clamp cleanly: never start after the climax lead-in, never exceed 14s pre-climax (~16s clip).
    startS = Math.min(startS, Math.max(0, tpT - MIN_PRE_S));
    startS = Math.max(startS, Math.max(0, tpT - MAX_PRE_S));
    return Math.max(0, Math.round(startS * POLICY_HZ) / POLICY_HZ);
  }

  function emitTopPlayEvent(startS) {
    if (!player.activeTopPlay) return;
    window.dispatchEvent(
      new CustomEvent("tactiswarm:showcase-topplay", {
        detail: {
          pos: player.pos,
          battle: player.order[player.pos],
          topPlay: player.activeTopPlay,
          startS,
        },
      })
    );
  }

  // ?t=<seconds>: start the battle at that moment instead of tick 0, so a link can
  // share a clutch moment. Clamped to the last step (past the end would skip the
  // round). Doors broken in the skipped steps must still show broken, so the last
  // map update before the start step is kept and sent right after the init map.
  function seekTo(seconds) {
    const steps = player.battle.steps;
    if (!Array.isArray(steps) || steps.length === 0) return;
    const start = Math.min(Math.round(seconds * POLICY_HZ), steps.length - 1);
    player.idx = start;
    player.seekMap = null;
    for (let i = start - 1; i >= 0; i--) {
      const map = steps[i].map;
      if (map) {
        player.seekMap = { ...map, map_version: remapMapVersion(map.map_version) };
        break;
      }
    }
    // A ?pause_at= tick before the start would pause before any frame is drawn:
    // show the start frame, then pause.
    if (Number.isFinite(player.pauseAt) && player.pauseAt < start) player.pauseAt = start;
  }

  // Seconds from ?t=, or NaN when absent, empty, non-numeric or negative.
  function startSeconds(q) {
    const raw = q.get("t");
    if (raw === null || raw.trim() === "") return NaN;
    const t = Number(raw);
    return Number.isFinite(t) && t >= 0 ? t : NaN;
  }

  // ?match=<id>&round=<n> (a league hub Top Play, issue #418): the manifest index of that
  // round's battle, or NaN when the manifest has no such filmed round. The hub links an
  // unwatched match this way because battle indexes run in season order: a ?battle=K
  // would tell how many battles the matches before it used. ?battle= wins when both are set.
  function linkedBattle(q, manifest) {
    const id = q.get("match");
    const raw = q.get("round");
    const n = raw === null || raw.trim() === "" ? NaN : Number(raw);
    const matches = manifest && manifest.league && manifest.league.matches;
    if (!id || !Number.isInteger(n) || n < 1 || !Array.isArray(matches)) return NaN;
    const match = matches.find((m) => m && m.id === id);
    const round = match && Array.isArray(match.rounds) ? match.rounds.find((r) => r && r.n === n) : null;
    return round && Number.isInteger(round.battle) ? round.battle : NaN;
  }

  // The ?match=&round= pair naming league battle `battle`, or null outside a league.
  function roundOf(manifest, battle) {
    const matches = manifest && manifest.league && manifest.league.matches;
    for (const m of Array.isArray(matches) ? matches : []) {
      const r = m && Array.isArray(m.rounds) ? m.rounds.find((x) => x && x.battle === battle) : null;
      if (r && typeof m.id === "string" && Number.isInteger(r.n) && r.n >= 1) return { match: m.id, round: r.n };
    }
    return null;
  }

  // True when the current address identifies battles by ?match=&round= rather than ?battle=.
  function byRoundMode(params) {
    try {
      const q = params || new URLSearchParams(location.search);
      return !q.has("battle") && q.has("match");
    } catch (_) {
      return false;
    }
  }

  // Keep ?battle= on the battle on screen, so a copied address bar shares this match.
  // It is the manifest index (not player.pos, which differs in a shuffled order).
  // replaceState, not pushState: Back still leaves the viewer. Other parameters stay.
  // A ?match=&round= link stays as it is while its own battle is on screen: writing
  // ?battle=K there would show the index it hides, and dropping ?t= would make a reload
  // count the season as watched up to K (league_common.js `openedAtMoment`). The battles
  // played after it keep that form (the next round of the match, say), not ?battle=.
  // On any pinned moment page (?t= with ?battle= or ?match=), moving to another battle
  // replaces ?t= with ?t=0 so reloading after auto-advance keeps `openedAtMoment` true
  // while still starting the next battle at 0:00 (issue #422).
  function syncBattleUrl(battle) {
    try {
      if (!window.history || typeof window.history.replaceState !== "function") return;
      const url = new URL(location.href);
      const wantTeam = player.followedTeam || null;
      const teamMatchesUrl = (url.searchParams.get("team") || null) === wantTeam;
      const hasLeague = Boolean(player.manifest && player.manifest.league);
      const byRound = hasLeague && !player.matchMissed ? (player.keepByRound || byRoundMode(url.searchParams)) : false;
      const sameBattle = byRound
        ? linkedBattle(url.searchParams, player.manifest) === battle
        : url.searchParams.get("battle") === String(battle);
      if (sameBattle && teamMatchesUrl) return;
      if (sameBattle) {
        // Only the followed team changed/normalized: never clobber ?t=, ?battle=, or ?match=.
        if (wantTeam) url.searchParams.set("team", wantTeam);
        else url.searchParams.delete("team");
        window.history.replaceState(window.history.state, "", url.href);
        return;
      }
      const named = byRound ? roundOf(player.manifest, battle) : null;
      if (named) {
        url.searchParams.set("match", named.match);
        url.searchParams.set("round", String(named.round));
        url.searchParams.delete("battle");
      } else {
        url.searchParams.set("battle", String(battle));
        url.searchParams.delete("match");
        url.searchParams.delete("round");
      }
      if (wantTeam) url.searchParams.set("team", wantTeam);
      else url.searchParams.delete("team");
      // ?t= is the start moment of the battle it was shared with, not of this one.
      // Leaving a league match for a non-league battle in ?match= mode also keeps t=0
      // so reloading never clears `openedAtMoment` (issue #422).
      if (player.keepMoment || (byRound && !named)) url.searchParams.set("t", "0");
      else url.searchParams.delete("t");
      window.history.replaceState(window.history.state, "", url.href);
    } catch (_) {
      // Best-effort: a sandboxed or file:// page that refuses replaceState still plays.
    }
  }

  function tick() {
    if (!player.battle || player.paused) return;
    // Held by the loading screen: the opening frame goes out (the 3D scene is built from it), the rest waits.
    if (player.held && player.heldFrameSent) return;
    const steps = player.battle.steps;
    // Pause before the end-of-battle check, so a ?pause_at= on the last step (e.g. a
    // ?t= past the round, clamped there) pauses on it instead of loading the next battle.
    if (steps.length > 0 && Number.isFinite(player.pauseAt) && player.idx > player.pauseAt) {
      player.paused = true;
      emit("state", { type: "state", state: currentState() });
      return;
    }
    if (player.idx >= steps.length) {
      stopTimer();
      // A listener (the league overlay) may hold the next battle back, e.g. to show a
      // match result first; it then calls window.TactiSwarmShowcase.next() itself.
      const proceed = window.dispatchEvent(
        new CustomEvent("tactiswarm:showcase-battle-end", {
          cancelable: true,
          detail: { pos: player.pos, battle: player.order[player.pos], meta: player.battle.meta },
        })
      );
      if (!proceed) return;
      advanceAfterBattleEnd(0);
      return;
    }
    const step = steps[player.idx++];
    player.heldFrameSent = player.held;
    if (step.map) emit("map", { ...step.map, map_version: remapMapVersion(step.map.map_version) });
    emit("frame", {
      ...step.frame,
      map_version: remapMapVersion(step.frame.map_version),
      speed: player.speed,
    });
  }

  function startTimer() {
    stopTimer();
    player.timer = setInterval(tick, 1000 / (POLICY_HZ * player.speed));
    schedulePrefetchNext();
  }

  function stopTimer() {
    if (player.timer) clearInterval(player.timer);
    player.timer = null;
  }

  // The next battle failing to load at the end of a battle (a network blip) is retried
  // until it loads: 3 s, doubling, at most 30 s. Any later navigation (Next, Prev, or
  // another battle end) cancels the pending retry, and a load that fails after such a
  // navigation started schedules none, so the retry never pulls the player elsewhere.
  let nextRetryTimer = null;
  let navGeneration = 0;
  let navAbortController = null;
  function abortNavFetch() {
    if (navAbortController) {
      try { navAbortController.abort(); } catch (_) {}
      navAbortController = null;
    }
  }
  function cancelNextRetry() {
    if (nextRetryTimer) clearTimeout(nextRetryTimer);
    nextRetryTimer = null;
  }
  function advanceAfterBattleEnd(attempt) {
    // Non-final rounds of a match advance directly to the next filmed round of the same match
    // (never wrapping backward via stepTeamBattle on a directly opened hidden playoff match).
    const load = nextBattle(1, { retries: 0, ignoreFollow: true });
    const generation = navGeneration;
    load.catch((err) => {
      if (generation !== navGeneration) return;
      console.error("Next battle failed to load:", err);
      const delay = Math.min(30000, 3000 * 2 ** Math.min(attempt, 4));
      nextRetryTimer = setTimeout(() => {
        nextRetryTimer = null;
        advanceAfterBattleEnd(attempt + 1);
      }, delay);
    });
  }

  async function nextBattle(delta = 1, opts = {}) {
    const gen = ++navGeneration;
    cancelNextRetry();
    abortNavFetch();
    cancelPrefetchSchedule();
    await ready;
    if (gen !== navGeneration) return;
    stopTimer();
    player.paused = false;
    player.pauseAt = NaN;
    player.activeTopPlay = null;
    const ac = typeof AbortController === "function" ? new AbortController() : null;
    navAbortController = ac;
    const loadOpts = ac ? { ...opts, signal: ac.signal } : { ...opts };
    let targetPos = player.pos + delta;
    let followStepDetail = null;
    if (delta !== 0 && !opts.ignoreFollow && player.followedTeam && window.TactiSwarmLeague) {
      const lgIdx = activeLeagueIdx();
      const step = window.TactiSwarmLeague.stepTeamBattle(
        player.manifest,
        player.order[player.pos],
        player.followedTeam,
        delta,
        activeFollowRev(lgIdx)
      );
      if (step && step.battle !== null) {
        const idxInOrder = player.order.indexOf(step.battle);
        if (idxInOrder >= 0) {
          targetPos = idxInOrder;
          followStepDetail = { teamId: player.followedTeam, ...step };
        }
      }
    }
    try {
      await loadBattle(targetPos, loadOpts);
    } finally {
      if (navAbortController === ac) navAbortController = null;
    }
    if (gen !== navGeneration) return;
    if (followStepDetail) {
      window.dispatchEvent(new CustomEvent("tactiswarm:showcase-follow-step", { detail: followStepDetail }));
    }
    emit("map", { ...currentInitMap(), reason: "init" });
    emit("state", { type: "state", state: currentState() });
    startTimer();
  }

  async function jumpToBattle(battleIdx, seconds, opts = {}) {
    const gen = ++navGeneration;
    cancelNextRetry();
    abortNavFetch();
    cancelPrefetchSchedule();
    await ready;
    if (gen !== navGeneration) return false;
    const pos = player.order.indexOf(battleIdx);
    if (pos < 0) return false;
    stopTimer();
    player.paused = false;
    player.pauseAt = NaN;
    const tp = opts && opts.topPlay ? sanitizeTopPlay(opts.topPlay) : null;
    if (pos !== player.pos) {
      await loadBattle(pos);
      if (gen !== navGeneration) return false;
    } else {
      player.shimMapVersionBase += 100;
    }
    player.activeTopPlay = tp;
    const targetS = tp ? resolveTopPlayStartSeconds(player.battle, tp) : (Number.isFinite(seconds) && seconds >= 0 ? seconds : 0);
    seekTo(targetS);
    if (pos === player.pos) updateBanner();
    emit("map", { ...currentInitMap(), reason: "init" });
    if (player.seekMap) emit("map", { ...player.seekMap });
    emit("state", { type: "state", state: currentState() });
    emitTopPlayEvent(targetS);
    startTimer();
    return true;
  }

  async function initShowcaseBoot() {
    if (bootAbortController) {
      try { bootAbortController.abort(); } catch (_) {}
    }
    const myGen = ++bootGeneration;
    const ac = typeof AbortController === "function" ? new AbortController() : null;
    bootAbortController = ac;
    const bootOpts = { isBoot: true, bootGen: myGen, signal: ac ? ac.signal : null };
    player.manifest = await loadJson("battles/manifest.json", bootOpts);
    if (myGen !== bootGeneration) return;
    if (!player.manifest.battles || player.manifest.battles.length === 0) {
      throw new Error("No recorded battles in manifest");
    }
    // ?battle=K pins the start battle (no shuffle) and ?pause_at=T pauses at tick T,
    // so screenshots of the renderer can be compared run to run. ?match=<id>&round=<n>
    // pins that league round's battle the same way (see linkedBattle). With a pinned battle,
    // ?t=S starts that first battle S seconds in (later battles start at 0). A league season is
    // always played in season order: its battles are matches that follow each other.
    // loadBattle writes ?battle= back as battles change, so a reload stays on the
    // battle on screen (and, being pinned, plays in manifest order from there).
    const q = new URLSearchParams(location.search);
    const byIndex = parseInt(q.get("battle"), 10);
    const rawMatch = q.get("match");
    const pinned = q.has("battle") ? byIndex : linkedBattle(q, player.manifest);
    const matchMissed = !q.has("battle") && Boolean(rawMatch) && !Number.isFinite(pinned);
    player.matchMissed = matchMissed;
    invalidMatchNotice = matchMissed ? `Match "${String(rawMatch).slice(0, 48)}" not found — showing available battle.` : null;
    player.keepMoment = Number.isFinite(pinned) && q.has("t");
    // Preserve k/N indexing (never flip to R1/—) when ?match= missed!
    player.keepByRound = Boolean(player.manifest.league) && byRoundMode(q) && !matchMissed;
    player.pauseAt = parseInt(q.get("pause_at"), 10);
    const inOrder = Number.isFinite(pinned) || Boolean(player.manifest.league);
    player.order = inOrder
      ? Array.from({ length: player.manifest.battles.length }, (_, i) => i)
      : shuffled(player.manifest.battles.length);
    player.followedTeam = null;
    if (player.manifest.league && window.TactiSwarmLeague) {
      player.followedTeam = window.TactiSwarmLeague.resolveFollowedTeam(
        window.TactiSwarmLeague.index(player.manifest),
        location.search
      );
    }
    if (Number.isFinite(pinned)) player.pos = Math.min(Math.max(pinned, 0), player.order.length - 1);
    else if (player.manifest.league && window.TactiSwarmLeague) {
      if (player.followedTeam) {
        const lgIdx = window.TactiSwarmLeague.index(player.manifest);
        const fBattles = window.TactiSwarmLeague.teamBattles(
          lgIdx,
          player.followedTeam,
          activeFollowRev(lgIdx)
        );
        if (fBattles.length > 0) {
          const done = window.TactiSwarmLeague.loadProgress(player.manifest.league).done;
          const nextForTeam = fBattles.find((b) => b > done);
          const pick = nextForTeam !== undefined ? nextForTeam : fBattles[0];
          const posInOrder = player.order.indexOf(pick);
          player.pos = posInOrder >= 0 ? posInOrder : window.TactiSwarmLeague.resumePos(player.manifest);
        } else {
          player.pos = window.TactiSwarmLeague.resumePos(player.manifest);
        }
      } else {
        // Pick the season up where this visitor stopped watching.
        player.pos = window.TactiSwarmLeague.resumePos(player.manifest);
      }
    }
    await loadBattle(player.pos, bootOpts);
    if (myGen !== bootGeneration) return;
    if (invalidMatchNotice) {
      const toast = document.getElementById("viewerToast");
      if (toast) {
        toast.textContent = invalidMatchNotice;
        toast.classList.add("visible");
        if (noticeToastTimer) clearTimeout(noticeToastTimer);
        noticeToastTimer = setTimeout(() => {
          toast.classList.remove("visible");
          noticeToastTimer = null;
        }, 6000);
      }
      window.dispatchEvent(new CustomEvent("tactiswarm:showcase-notice", { detail: { message: invalidMatchNotice } }));
    }
    const t = startSeconds(q);
    if (Number.isFinite(pinned) && Number.isFinite(t)) {
      const canSmart = !Number.isFinite(player.pauseAt);
      const matchedTp = canSmart ? matchTopPlayForStart(player.manifest, player.order[player.pos], t) : null;
      player.activeTopPlay = matchedTp;
      const effectiveT = matchedTp ? resolveTopPlayStartSeconds(player.battle, matchedTp) : t;
      seekTo(effectiveT);
      if (matchedTp) emitTopPlayEvent(effectiveT);
    }
  }

  let ready = initShowcaseBoot();

  // A link that opens this battle at this moment: the current address with ?battle=
  // set to the manifest index on screen and ?t= to whole seconds (rounded down, so
  // the link never starts after the moment). Other parameters and the hash stay.
  // `seconds` is the moment the viewer shows (it can differ from the shim's
  // playback position after a scrub); without it, the shim's position is used.
  // Returns null before the first battle has loaded.
  function shareUrl(seconds) {
    if (!player.battle) return null;
    const steps = player.battle.steps;
    const last = Array.isArray(steps) && steps.length > 0 ? steps.length - 1 : 0;
    const blank = seconds === undefined || seconds === null || (typeof seconds === "string" && seconds.trim() === "");
    let s = Number(seconds);
    if (blank || !Number.isFinite(s)) s = Math.min(player.idx, last) / POLICY_HZ;
    const url = new URL(location.href);
    const battle = player.order[player.pos];
    const hasLeague = Boolean(player.manifest && player.manifest.league);
    const byRound = hasLeague && !player.matchMissed && (player.keepByRound || byRoundMode(url.searchParams));
    const named = byRound ? roundOf(player.manifest, battle) : null;
    if (named) {
      url.searchParams.set("match", named.match);
      url.searchParams.set("round", String(named.round));
      url.searchParams.delete("battle");
    } else {
      url.searchParams.set("battle", String(battle));
      url.searchParams.delete("match");
      url.searchParams.delete("round");
    }
    url.searchParams.set("t", String(Math.max(0, Math.floor(s))));
    return url.href;
  }

  // Hand the share link to the visitor in the first way this browser allows: the
  // clipboard, then the share sheet, then a prompt whose text field holds the link
  // (file:// previews and refused clipboard writes). Resolves to { url, t, how } with
  // how = "copied", "shared", "cancelled" (share sheet closed) or "prompted", or to
  // null before the first battle has loaded.
  async function copyShareUrl(seconds) {
    const url = shareUrl(seconds);
    if (!url) return null;
    const t = Number(new URL(url).searchParams.get("t"));
    const nav = window.navigator || {};
    try {
      await nav.clipboard.writeText(url);
      return { url, t, how: "copied" };
    } catch (_) {
      // No clipboard API, or the write was refused: try the next way.
    }
    if (typeof nav.share === "function") {
      try {
        await nav.share({ title: document.title, url });
        return { url, t, how: "shared" };
      } catch (err) {
        if (err && err.name === "AbortError") return { url, t, how: "cancelled" };
      }
    }
    window.prompt(`Copy this link to ${formatClock(t)}:`, url);
    return { url, t, how: "prompted" };
  }

  // 42 -> "0:42", 75 -> "1:15".
  function formatClock(seconds) {
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  }

  // Small control surface for page scripts (the league overlay, the share button).
  window.TactiSwarmShowcase = {
    get ready() { return ready; },
    lastError: () => lastErrorReceipt,
    invalidMatchNotice: () => invalidMatchNotice,
    fallbackLinks: () => [
      { label: "Season Hub", href: window.TactiSwarmLeague && player.followedTeam ? window.TactiSwarmLeague.withTeamParam("./league.html", player.followedTeam) : "./league.html" },
      { label: "AI Ladder", href: "./rankings.html" },
    ],
    retryBoot: () => {
      ready = initShowcaseBoot();
      return ready;
    },
    manifest: () => player.manifest,
    pos: () => player.pos,
    activeTopPlay: () => player.activeTopPlay,
    followedTeam: () => player.followedTeam || null,
    setFollowedTeam,
    teamBattles: activeTeamBattles,
    next: (delta = 1, opts = {}) => nextBattle(delta, opts),
    jumpToBattle,
    // Keep the match on its opening frame while the page is still loading (true), then let it play (false).
    hold: (on) => {
      player.held = Boolean(on);
      player.heldFrameSent = false;
    },
    shareUrl,
    copyShareUrl,
    formatClock,
    _matchTopPlayForStart: matchTopPlayForStart,
    _resolveTopPlayStartSeconds: resolveTopPlayStartSeconds,
  };

  function jsonResponse(obj) {
    return new Response(JSON.stringify(obj), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  async function handleApi(path, init) {
    await ready;
    if (path === "/api/state") return jsonResponse(currentState());
    if (path === "/api/map") return jsonResponse(currentInitMap());
    if (path === "/api/control") {
      let body = {};
      try { body = JSON.parse((init && init.body) || "{}"); } catch (_) {}
      if (typeof body.paused === "boolean") {
        player.paused = body.paused;
        if (!body.paused) {
          player.pauseAt = NaN;
          if (!player.timer) startTimer();
        }
      }
      if (typeof body.speed === "number" && body.speed > 0) {
        player.speed = body.speed;
        if (player.timer) startTimer();
      }
      if (body.reset) {
        player.idx = 0;
        player.heldFrameSent = false;
        player.seekMap = null;
        player.paused = false;
        player.pauseAt = NaN;
        player.shimMapVersionBase += 100;
        // Re-announce the battle: the restart bumps the map-version generation,
        // so the viewer's pre-hydrated timeline must be rebuilt against it.
        updateBanner();
        emit("map", { ...currentInitMap(), reason: "init" });
        if (!player.timer) startTimer();
      }
      if (body.map_seed !== undefined || body.map_id !== undefined) await nextBattle(1);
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
      this.isStaticReplay = true;
      this.onerror = null;
      this._listeners = {};
      player.sources.add(this);
      ready.then(
        () => {
          this.readyState = 1;
          this._dispatch("open", "");
          const chip = document.getElementById("connChip");
          if (chip) {
            chip.textContent = "RECORDED REPLAY";
            chip.title = "RECORDED REPLAY";
          }
          this._dispatch("map", JSON.stringify(currentInitMap()));
          if (player.seekMap) this._dispatch("map", JSON.stringify(player.seekMap));
          startTimer();
        },
        (err) => {
          // Keep readyState at 0 for cache-skew safety: an older cached network.js
          // without the isStaticReplay check retries on readyState === 2.
          player.sources.delete(this);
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
    if (seedBtn) {
      seedBtn.textContent = "⏭";
      seedBtn.title = "Next recorded battle";
      seedBtn.setAttribute("aria-label", "Next recorded battle");
    }
    const resetBtn = document.getElementById("resetBtn");
    if (resetBtn) {
      resetBtn.textContent = "↺";
      resetBtn.title = "Restart battle";
      resetBtn.setAttribute("aria-label", "Restart battle");
    }
    const panelLbl = document.getElementById("panelToggleLabel");
    if (panelLbl) panelLbl.textContent = "Info";
    const tabLabLbl = document.getElementById("tabLabLabel");
    if (tabLabLbl) tabLabLbl.textContent = "Stats";
    const mobSheetLbl = document.getElementById("mobileSheetLabel");
    if (mobSheetLbl) mobSheetLbl.textContent = "Info";
    for (const id of ["blueSelect", "redSelect"]) {
      const el = document.getElementById(id);
      if (el) el.disabled = true;
    }
    document.querySelectorAll("[data-showcase-prev], #replayShimBanner [data-k=prev]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        if (e.detail > 0) btn.blur();
        nextBattle(-1).catch(console.error);
      });
    });
    document.querySelectorAll("[data-showcase-next], #replayShimBanner [data-k=next]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        if (e.detail > 0) btn.blur();
        nextBattle(1).catch(console.error);
      });
    });
    if (byRoundMode()) {
      for (const id of ["showcaseIdx", "mobileShowcaseIdx"]) {
        const node = document.getElementById(id);
        if (node) node.textContent = "…";
      }
      setStepNavLabels(true);
    }
    // Lazy "Play Live (Beta)" entry point: shown ONLY when the export includes sim.wasm
    // (`<meta name="tactiswarm-live" content="1">`), as a pure link to `?live=1` so default
    // showcase pages fetch zero live JS, WASM, ORT, or ONNX bytes until clicked.
    const liveAvailable =
      window.TACTISWARM_LIVE_AVAILABLE === true ||
      Boolean(
        typeof document.querySelector === "function" &&
          document.querySelector('meta[name="tactiswarm-live"][content="1"]')
      );
    if (liveAvailable && typeof document.createElement === "function") {
      const liveUrl = new URL("./", document.baseURI);
      liveUrl.searchParams.set("live", "1");
      try {
        const curView = new URLSearchParams(location.search).get("view");
        if (curView === "2d" || curView === "2.5d") liveUrl.searchParams.set("view", curView);
      } catch (_) {}
      const liveHref = "./" + liveUrl.search;
      const introLinks = document.getElementById("showcaseIntroLinks");
      if (introLinks && !document.getElementById("playLiveBtn")) {
        const a = document.createElement("a");
        a.id = "playLiveBtn";
        a.className = "sib-link sib-live";
        a.href = liveHref;
        a.title = "Play live 5v5 AI or Human Drop-In in your browser (WASM Beta)";
        a.setAttribute("aria-label", "Play Live Beta in browser");
        const full = document.createElement("span");
        full.className = "sib-full";
        full.textContent = "Play Live (Beta)";
        const compact = document.createElement("span");
        compact.className = "sib-compact";
        compact.textContent = "Live";
        a.append(full, compact);
        const dismissBtn = introLinks.querySelector ? introLinks.querySelector("#showcaseIntroDismiss") : null;
        if (dismissBtn && typeof introLinks.insertBefore === "function") {
          introLinks.insertBefore(a, dismissBtn);
        } else if (typeof introLinks.appendChild === "function") {
          introLinks.appendChild(a);
        }
      }
      const shimLinks = typeof document.querySelector === "function"
        ? document.querySelector("#replayShimBanner .shim-links")
        : null;
      if (shimLinks && !shimLinks.querySelector("#playLiveDrawerBtn")) {
        const a2 = document.createElement("a");
        a2.id = "playLiveDrawerBtn";
        a2.href = liveHref;
        a2.textContent = "Play Live (Beta) ↗";
        shimLinks.prepend(a2);
      }
    }
    updateBanner();
  });
})();
