// Extracted from viewer/index.html (Wave 2-A ES-module split).
// Pure structural extraction: zero behavior change; explicit dependencies via `deps`.
export function createNetworkController(deps) {
  const {
    POLICY_HZ,
    applyStateUI,
    humanState,
    ingestDropInCues,
    patchDisplay,
    processFrameEvents,
    recordLiveFrame,
    recordMapPayload,
    replayState,
    setHumanPosture,
    showToast,
    ui,
    updateCoachUI,
    updateHudFromFrame,
  } = deps;

  function notifyError(msg) {
    if (typeof showToast === "function") showToast(msg);
  }

  // ================= NETWORKING (WS + SSE FALLBACK) =================
  async function postCoachDirective(team, directive, reset = false) {
    try {
      const body = { team, directive: String(directive || "") };
      if (reset) body.reset = true;
      const res = await fetch("/api/coach", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        notifyError(`Coach directive failed (HTTP ${res.status})`);
        return;
      }
      const data = await res.json();
      if (data && data.state) applyStateUI(data.state);
      if (data && data.coach) {
        updateCoachUI(data.coach);
      } else if (data && ("blue_directive" in data || "red_directive" in data)) {
        updateCoachUI(data);
      }
    } catch (err) {
      console.error("Coach error:", err);
      notifyError("Coach directive failed — server unreachable");
    }
  }

  function toggleNameplates() {
    const cur = deps.displayState.settings.nameplates;
    patchDisplay({ nameplates: cur === "off" ? (deps.displayState.lastActiveNameplates || "full") : "off" });
  }

  function toggleCaptions() {
    patchDisplay({ captions: !deps.showCaptions });
  }

  function toggleRadio() {
    patchDisplay({ radioBubbles: !deps.showRadio });
  }
  function toggleGauges() {
    patchDisplay({ gauges: !deps.showGauges });
  }
  // [Q] Moment alerts on/off (restores the last active Ribbon / Pill style).
  function toggleQuietMode() {
    patchDisplay({ momentAlerts: deps.quietMode ? (deps.displayState.lastActiveMoment || "ribbon") : "off" });
  }
  async function postControl(body) {
    try {
      const res = await fetch("/api/control", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        notifyError(`Control update failed (HTTP ${res.status})`);
        return;
      }
      const data = await res.json();
      if (data.state) applyStateUI(data.state);
      if (data.map) {
        recordMapPayload(data.map);
      }
    } catch (err) {
      console.error("Control error:", err);
      notifyError("Control update failed — server unreachable");
    }
  }

  function handleIncomingMessage(msg) {
    if (!msg || !msg.type) return;
    if (msg.type === "map") {
      recordMapPayload(msg);
      if (msg.reason !== "door_breach") {
        fetch("/api/state").then((r) => r.json()).then(applyStateUI).catch(() => {});
      }
    } else if (msg.type === "frame") {
      // The tick restarts when a new round spawns everyone standing: drop the posture toggles with it,
      // or the next input would send the old "prone" again and dive the operator at spawn.
      if (deps.currFrame && Number(msg.tick) < Number(deps.currFrame.tick) && (humanState.crouch || humanState.prone)) {
        humanState.altHold = null;
        setHumanPosture(false, false);
      }
      deps.prevFrame = deps.currFrame;
      deps.currFrame = msg;
      deps.frameRecvMs = performance.now();
      deps.tickMs = 1000 / Math.max(1, POLICY_HZ * (msg.speed || 1));
      recordLiveFrame(msg);
      if (!replayState.active) {
        processFrameEvents(msg);
        updateHudFromFrame(msg);
        ingestDropInCues(msg, deps.prevFrame);
      }
    } else if (msg.type === "state" && msg.state) {
      applyStateUI(msg.state);
    } else if (msg.type === "coach" && msg.coach) {
      updateCoachUI(msg.coach);
    }
  }

  function setConnStatus(label, ok) {
    if (!ui.connChip) return;
    // Strip redundant "LIVE · " prefix since #replayModeBadge already renders LIVE right beside it.
    const compact = String(label || "").replace(/^LIVE\s*·\s*/i, "");
    ui.connChip.textContent = compact || label;
    ui.connChip.title = label;
    ui.connChip.classList.toggle("offline", !ok);
  }

  // ==== LIVE STREAM RECONNECT ====
  // EventSource retries by itself only while CONNECTING. A stream the server refused
  // (503 at the subscriber cap) or dropped mid-restart ends CLOSED and never comes back,
  // so the viewer reopens it: 1 s, doubling, at most 30 s, and back to 1 s once open.
  let sseRetryTimer = null;
  let sseRetryAttempt = 0;
  let wsRetryTimer = null;
  let wsRetryAttempt = 0;
  function sseRetryDelayMs(attempt) {
    return Math.min(30000, 1000 * 2 ** Math.min(attempt, 5));
  }
  function safeParseAndHandle(raw) {
    try { handleIncomingMessage(JSON.parse(raw)); } catch (_) {}
  }

  function connectSSE() {
    if (wsRetryTimer) { clearTimeout(wsRetryTimer); wsRetryTimer = null; }
    if (deps.ws) {
      const prevWs = deps.ws;
      deps.ws = null;
      try { prevWs.close(); } catch (_) {}
    }
    if (sseRetryTimer) { clearTimeout(sseRetryTimer); sseRetryTimer = null; }
    if (deps.sse) { try { deps.sse.close(); } catch (_) {} }
    deps.transportMode = "sse";
    const source = new EventSource("/api/stream");
    deps.sse = source;
    source.addEventListener("open", () => {
      sseRetryAttempt = 0;
      setConnStatus("LIVE · SSE", true);
    });
    source.addEventListener("map", (e) => safeParseAndHandle(e.data));
    source.addEventListener("frame", (e) => safeParseAndHandle(e.data));
    source.addEventListener("state", (e) => safeParseAndHandle(e.data));
    source.addEventListener("coach", (e) => safeParseAndHandle(e.data));
    source.onerror = () => {
      deps.SFX.stopFlashRing();
      if (source.isStaticReplay) {
        setConnStatus("REPLAY FAILED", false);
        return;
      }
      setConnStatus("RECONNECTING", false);
      // 2 is EventSource.CLOSED. The recorded-replay stand-in (static_replay_shim.js)
      // reports a failed load while still at 0, so it never loops here.
      if (source === deps.sse && source.readyState === 2 && !sseRetryTimer) {
        sseRetryTimer = setTimeout(() => {
          sseRetryTimer = null;
          if (source === deps.sse) connectSSE();
        }, sseRetryDelayMs(sseRetryAttempt++));
      }
    };
  }

  function connectTransport(wsAvailable) {
    if (wsRetryTimer) { clearTimeout(wsRetryTimer); wsRetryTimer = null; }
    if (sseRetryTimer) { clearTimeout(sseRetryTimer); sseRetryTimer = null; }
    if (deps.ws) {
      const prevWs = deps.ws;
      deps.ws = null;
      try { prevWs.close(); } catch (_) {}
    }
    if (!wsAvailable) {
      connectSSE();
      return;
    }
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${proto}//${location.host}/ws/live`;
    let opened = false;
    let fellBack = false;
    let ws;
    function fallbackToSSE() {
      if (ws !== deps.ws || opened || fellBack) return;
      fellBack = true;
      deps.ws = null;
      connectSSE();
    }
    try {
      ws = new WebSocket(url);
      deps.ws = ws;
      ws.onopen = () => {
        if (ws !== deps.ws) return;
        opened = true;
        wsRetryAttempt = 0;
        sseRetryAttempt = 0;
        if (sseRetryTimer) { clearTimeout(sseRetryTimer); sseRetryTimer = null; }
        if (deps.sse) {
          const prevSse = deps.sse;
          deps.sse = null;
          try { prevSse.close(); } catch (_) {}
        }
        deps.transportMode = "ws";
        setConnStatus("LIVE · WS", true);
      };
      ws.onmessage = (ev) => {
        if (ws !== deps.ws) return;
        safeParseAndHandle(ev.data);
      };
      ws.onerror = () => {
        fallbackToSSE();
      };
      ws.onclose = () => {
        if (ws !== deps.ws) return;
        deps.SFX.stopFlashRing();
        if (!opened) {
          fallbackToSSE();
        } else {
          deps.ws = null;
          setConnStatus("RECONNECTING", false);
          if (!wsRetryTimer) {
            wsRetryTimer = setTimeout(() => {
              wsRetryTimer = null;
              connectTransport(true);
            }, sseRetryDelayMs(wsRetryAttempt++));
          }
        }
      };
    } catch (_) {
      deps.ws = null;
      connectSSE();
    }
  }

  return {
    connectTransport,
    postCoachDirective,
    postControl,
    setConnStatus,
    toggleCaptions,
    toggleGauges,
    toggleNameplates,
    toggleQuietMode,
    toggleRadio,
  };
}
