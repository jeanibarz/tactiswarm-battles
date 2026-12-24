/**
 * Client-side WebGPU Tactical Commentary Controller & Mode Router.
 *
 * Routing policy (zero server inference cost for self-watched matches):
 *   1. Official league / showcase streams -> "official_server"
 *      Every viewer hears the exact same synchronized server-side / pre-rendered broadcast.
 *   2. Local desktop server with llama-omni-server running (GGUF <= 10 GB VRAM) -> "local_gguf_omni"
 *      Streams real-time 24 kHz speech audio + transcript directly from the user's GPU.
 *   3. Personal / self-watched browser sessions with WebGPU -> "browser_webgpu"
 *      Runs a compact multimodal vision model locally inside a Web Worker (IndexedDB cached)
 *      on live tactical canvas frames and speaks locally via Web Speech / client TTS.
 *   4. Otherwise -> "disabled" (clean capability fallback, never sends user frames to a paid API).
 */

export const COMMENTARY_MODES = Object.freeze({
  OFFICIAL_SERVER: "official_server",
  LOCAL_GGUF_OMNI: "local_gguf_omni",
  BROWSER_WEBGPU: "browser_webgpu",
  DISABLED: "disabled",
});

export const DEFAULT_WEBGPU_MODEL_ID = "onnx-community/SmolVLM2-500M-Video-Instruct";

export const WEBGPU_TACTICAL_SYSTEM_PROMPT =
  "You are a live esports commentator calling TactiSwarm, a 5v5 top-down tactical shooter. " +
  "Red attacks Site A or Site B; Blue defends and defuses. Read the tactical map at a high " +
  "level: call site stacks, lane pushes (west/east/north/south), splits, flanks, rotations, " +
  "and tactical retreats rather than just reciting kills. One crisp sentence (8-16 words).";

/**
 * Determine which commentary backend should handle the current match.
 *
 * Official league streams ALWAYS prefer the synchronized official/server track so all
 * spectators hear the exact same commentary. Self-watched matches run locally on the user's
 * machine (local GGUF omni server if present, else browser WebGPU) to keep server cost at $0.
 */
export function selectCommentaryMode({
  isOfficialLeague = false,
  hasPreRenderedVoice = false,
  localOmniAvailable = false,
  webgpuSupported = false,
  allowBrowserWebGPU = true,
} = {}) {
  if (isOfficialLeague || hasPreRenderedVoice) {
    return COMMENTARY_MODES.OFFICIAL_SERVER;
  }
  if (localOmniAvailable) {
    return COMMENTARY_MODES.LOCAL_GGUF_OMNI;
  }
  if (allowBrowserWebGPU && webgpuSupported) {
    return COMMENTARY_MODES.BROWSER_WEBGPU;
  }
  return COMMENTARY_MODES.DISABLED;
}

/**
 * Safely probe browser WebGPU availability (returns { supported, adapterInfo }).
 * Never throws in headless/Node/legacy browsers.
 */
export async function detectWebGPUSupport(nav = typeof navigator !== "undefined" ? navigator : null) {
  if (!nav || !nav.gpu || typeof nav.gpu.requestAdapter !== "function") {
    return { supported: false, reason: "navigator.gpu unavailable" };
  }
  try {
    const adapter = await nav.gpu.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) {
      return { supported: false, reason: "no WebGPU adapter" };
    }
    const limits = adapter.limits || {};
    const maxBufferMB = typeof limits.maxBufferSize === "number"
      ? Math.round(limits.maxBufferSize / (1024 * 1024))
      : null;
    return {
      supported: true,
      maxBufferMB,
      isFallbackAdapter: Boolean(adapter.isFallbackAdapter),
    };
  } catch (err) {
    return { supported: false, reason: String((err && err.message) || err) };
  }
}

/**
 * Build a compact spatial + event summary string from a live viewer frame for the WebGPU worker.
 */
export function buildTacticalFrameHint(frame, initMap = null) {
  if (!frame || typeof frame !== "object") return "";
  const agents = Array.isArray(frame.agents) ? frame.agents : [];
  const callouts = (initMap && Array.isArray(initMap.callouts) && initMap.callouts) ||
    (initMap && initMap.map_meta && Array.isArray(initMap.map_meta.callouts) && initMap.map_meta.callouts) ||
    [];

  const nearestZone = (x, y) => {
    if (!callouts.length) return null;
    let best = null;
    let bestD = Infinity;
    for (const c of callouts) {
      const d = Math.hypot(x - Number(c.x || 0), y - Number(c.y || 0));
      if (d < bestD) {
        bestD = d;
        best = String(c.label || "");
      }
    }
    return best;
  };

  let redAlive = 0;
  let blueAlive = 0;
  const redZones = {};
  const blueZones = {};
  for (const ag of agents) {
    if (!ag || !ag.alive) continue;
    const isRed = Number(ag.team) === 0;
    if (isRed) redAlive += 1;
    else blueAlive += 1;
    const z = nearestZone(Number(ag.x || 0), Number(ag.y || 0));
    if (z) {
      const bag = isRed ? redZones : blueZones;
      bag[z] = (bag[z] || 0) + 1;
    }
  }
  const fmtZones = (bag) =>
    Object.entries(bag)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([z, c]) => `${c} ${z}`)
      .join(", ");

  const tick = Number(frame.tick || 0);
  const tSec = (tick / 20).toFixed(1);
  const mapName = (initMap && initMap.map_name) || "Map";
  const armed = frame.armed_site === 1 ? " | Planted Site A" : (frame.armed_site === 2 ? " | Planted Site B" : "");
  const rTxt = fmtZones(redZones);
  const bTxt = fmtZones(blueZones);
  return (
    `${mapName} t=${tSec}s | Red ${redAlive}${rTxt ? ` (${rTxt})` : ""} vs ` +
    `Blue ${blueAlive}${bTxt ? ` (${bTxt})` : ""}${armed}`
  );
}

/**
 * Create a live client-side WebGPU commentary controller for self-watched matches.
 * Runs vision inference in a dedicated Web Worker so the 60 FPS diorama stays smooth,
 * and emits standard commentary line objects to ``onLine`` plus optional browser speech.
 */
export function createWebGPUCaster({
  modelId = DEFAULT_WEBGPU_MODEL_ID,
  minIntervalMs = 2500,
  speakInBrowser = true,
  workerUrl = new URL("./webgpu_caster_worker.js?v=1", import.meta.url),
  onStatus = () => {},
  onLine = () => {},
  WorkerCtor = typeof Worker !== "undefined" ? Worker : null,
  navigatorObj = typeof navigator !== "undefined" ? navigator : null,
  speechSynth = typeof window !== "undefined" && window.speechSynthesis ? window.speechSynthesis : null,
} = {}) {
  let worker = null;
  let ready = false;
  let busy = false;
  let enabled = false;
  let lastSubmitMs = 0;
  let lineSeq = 0;
  let lastRound = 1;

  function speakText(text) {
    if (!speakInBrowser || !speechSynth || !text) return;
    try {
      if (typeof SpeechSynthesisUtterance === "undefined") return;
      if (speechSynth.speaking) speechSynth.cancel();
      const utt = new SpeechSynthesisUtterance(text);
      utt.rate = 1.12;
      utt.pitch = 1.0;
      speechSynth.speak(utt);
    } catch (_) {
      // Ignore browser autoplay / speech restrictions cleanly
    }
  }

  async function start() {
    if (enabled && worker) return true;
    const cap = await detectWebGPUSupport(navigatorObj);
    if (!cap.supported || !WorkerCtor) {
      onStatus({ state: "unsupported", reason: cap.reason || "Web Worker unavailable" });
      return false;
    }
    enabled = true;
    ready = false;
    busy = false;
    onStatus({ state: "loading", modelId });
    worker = new WorkerCtor(workerUrl, { type: "module" });
    worker.onmessage = (ev) => {
      const msg = ev && ev.data ? ev.data : {};
      if (msg.type === "status") {
        if (msg.state === "ready") ready = true;
        onStatus(msg);
      } else if (msg.type === "commentary") {
        busy = false;
        const text = String(msg.text || "").trim();
        if (!text) return;
        lineSeq += 1;
        const line = {
          id: `webgpu_r${lastRound}_l${String(lineSeq).padStart(3, "0")}`,
          round: lastRound,
          t_start: Number(msg.t_start || 0),
          speaker: "pbp",
          emotion: "calm",
          text,
          source: COMMENTARY_MODES.BROWSER_WEBGPU,
        };
        onLine(line);
        speakText(text);
      } else if (msg.type === "error") {
        busy = false;
        onStatus({ state: "error", reason: msg.error || "WebGPU worker error" });
      }
    };
    worker.postMessage({
      type: "init",
      modelId,
      systemPrompt: WEBGPU_TACTICAL_SYSTEM_PROMPT,
    });
    return true;
  }

  function submitFrame({ canvas = null, imageDataUrl = null, frame = null, initMap = null, round = 1 } = {}) {
    if (!enabled || !ready || busy || !worker) return false;
    const now = Date.now();
    if (now - lastSubmitMs < minIntervalMs) return false;
    let dataUrl = imageDataUrl;
    if (!dataUrl && canvas && typeof canvas.toDataURL === "function") {
      try {
        dataUrl = canvas.toDataURL("image/jpeg", 0.72);
      } catch (_) {
        return false;
      }
    }
    if (!dataUrl) return false;
    lastSubmitMs = now;
    lastRound = Number(round || 1);
    busy = true;
    const hint = buildTacticalFrameHint(frame, initMap);
    const tStart = frame && typeof frame.tick === "number" ? Number((frame.tick / 20).toFixed(2)) : 0;
    worker.postMessage({
      type: "frame",
      imageDataUrl: dataUrl,
      hint,
      t_start: tStart,
    });
    return true;
  }

  function stop() {
    enabled = false;
    ready = false;
    busy = false;
    if (worker) {
      try {
        worker.terminate();
      } catch (_) {}
      worker = null;
    }
    if (speechSynth && speechSynth.speaking) {
      try {
        speechSynth.cancel();
      } catch (_) {}
    }
    onStatus({ state: "stopped" });
  }

  return {
    start,
    submitFrame,
    stop,
    isReady: () => ready,
    isEnabled: () => enabled,
  };
}
