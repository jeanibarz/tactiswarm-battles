// Dedicated Web Worker running TactiSwarm sim.wasm + optional onnxruntime-web
// WASM SIMD policy inference off the main browser thread (RFC Slice S2).
//
// Zero SharedArrayBuffer / COOP-COEP required: single-threaded sim.wasm and
// single-threaded ORT WASM SIMD (env.wasm.numThreads = 1).
//
// Messages accepted from main thread:
//   { type: "init", id, config }
//   { type: "control", id, body }
//   { type: "human_input", body }
//   { type: "coach", id, body }
//   { type: "set_policy", id, team, config }
//   { type: "step", id, count }      // deterministic manual step(s) for tests
//   { type: "metrics", id }
//   { type: "pause", paused }
//   { type: "stop" }
/* global importScripts, createTactiSwarmSim, TSLiveFrameBuilder, ort */
"use strict";

// Contract dims & action codes come from TSLiveFrameBuilder (META) once loaded.
const ROUND_END_HOLD_MS = 2200;
const DEFAULT_ORT_BATCH = 5;
const HUMAN_FIRE_BUFFER_TICKS = 2;
const HUMAN_SLOT_REQUEST_TICKS = 20;
// Token type indices, role, and rule flags mirroring sim/contract.py (sim/tactiswarm_core.h).
const TOK_ALLY = 0;
const TOK_ENEMY_MEM = 2;
const TOK_PING = 5;
const ROLE_SMOKER = 1;
const RULE_SYMMETRIC_SITES = 1 << 6;
const ALLY_MATCH_R2 = 0.65 * 0.65;

let F = null; // TSLiveFrameBuilder
let simMod = null;
let wasmLoadedUrl = "";
let simPtrs = null; // { move, aim, stance, callout }

let ortScriptLoadedUrl = "";
const teamPolicies = {
  0: null, // { session, meta, onnxUrl, ep, state, rngSeed }
  1: null,
};

let cfg = {
  frameBuilderUrl: "./live_frame_builder.js",
  simJsUrl: "./wasm/sim.js",
  simWasmUrl: "",
  presetId: 0,
  mapId: 0,
  mapSeed: 42,
  ruleFlagsOverride: null,
  humanContAim: true,
  blueCtrl: "tactical",
  redCtrl: "tactical",
  autoPlay: true,
  ortScriptUrl: "",
  ortWasmPaths: "",
  ortEp: "wasm",
  deterministicPolicy: false,
  roundEndHoldMs: ROUND_END_HOLD_MS,
  seedOffset: 0,
};

const session = {
  ready: false,
  engineError: null,
  presetId: 0,
  mapId: 0,
  mapDim: 64,
  mapSeed: 42,
  mapVersion: 1,
  ruleFlags: 0,
  paused: false,
  speed: 1,
  humanSeat: -1,
  humanCallerOptin: false,
  humanPostureId: -1,
  humanPosturePrev: -1,
  humanPosturePending: false,
  blueBotLabel: "tactical",
  redBotLabel: "tactical",
  teamCommsOverride: null,
  commsVoiceOnly: false,
  blueRounds: 0,
  redRounds: 0,
  draws: 0,
  roundNum: 1,
  tiles: [],
  prevSnap: null,
  latestFrame: null,
  ghostTracker: null,
  commsCalloutTracker: null,
  lastRawComms: null,
  roundEndWallMs: null,
  blueDirective: "",
  redDirective: "",
  blueTacticAxes: { aggression: 0, flank_b: 0, flash_safety: 0, cohesion: 0 },
  redTacticAxes: { aggression: 0, flank_b: 0, flash_safety: 0, cohesion: 0 },
  roundComplaints: [],
  human: {
    moveDir: 0,
    mouseX: 32,
    mouseY: 32,
    hasAim: false,
    sprint: false,
    crouch: false,
    prone: false,
    fire: false,
    fireQueued: false,
    fireBufferTicks: 0,
    slotRequest: -1,
    slotRequestTicks: 0,
    smokeQueued: false,
    pingQueued: false,
    reloadQueued: false,
    vaultQueued: false,
    evadeQueued: false,
    swapWeaponQueued: false,
    meleeQueued: false,
    calloutQueued: 0,
  },
  timer: null,
  inTick: false,
  tickQueued: false,
  epoch: 0,
  opQueue: Promise.resolve(),
  lastTickWallMs: 0,
  metrics: {
    ticks: 0,
    resets: 0,
    simMsLast: 0,
    inferMsLast: 0,
    buildMsLast: 0,
    tickMsLast: 0,
    simMsSum: 0,
    inferMsSum: 0,
    buildMsSum: 0,
    tickMsSum: 0,
    policyErrors: 0,
  },
  lastPolicyError: null,
  radioSeq: 0,
  radioCallouts: { 0: [], 1: [] },
};

function post(msg) {
  self.postMessage(msg);
}

function nowMs() {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function resolveUrl(relOrAbs, baseHref) {
  try {
    return new URL(relOrAbs, baseHref || self.location.href).href;
  } catch (_) {
    return String(relOrAbs || "");
  }
}

function assertSameOriginUrl(rawUrl, label) {
  const base = self.location && self.location.href ? self.location.href : "http://127.0.0.1/";
  const parsed = new URL(String(rawUrl || ""), base);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label} must use http(s): protocol (got ${parsed.protocol})`);
  }
  const selfOrigin = new URL(base).origin;
  if (parsed.origin !== selfOrigin) {
    throw new Error(`${label} must be same-origin (${selfOrigin}, got ${parsed.origin})`);
  }
  return parsed.href;
}

function enqueueOp(fn) {
  const run = session.opQueue.then(fn, fn);
  session.opQueue = run.catch(() => {});
  return run;
}

function ensureFrameBuilder(url) {
  if (F) return;
  if (typeof TSLiveFrameBuilder === "undefined") {
    importScripts(assertSameOriginUrl(url || cfg.frameBuilderUrl, "frameBuilderUrl"));
  }
  F = globalThis.TSLiveFrameBuilder;
  if (!F) throw new Error("TSLiveFrameBuilder failed to load");
  session.ghostTracker = new F.MemoryGhostTracker();
  session.commsCalloutTracker = typeof F.CommsCalloutTracker === "function" ? new F.CommsCalloutTracker() : null;
}

async function ensureSimWasm() {
  const jsUrl = assertSameOriginUrl(cfg.simJsUrl, "simJsUrl");
  if (!simMod) {
    if (typeof createTactiSwarmSim === "undefined") {
      importScripts(jsUrl);
      wasmLoadedUrl = jsUrl;
    }
    const wasmDir = jsUrl.slice(0, jsUrl.lastIndexOf("/") + 1);
    const explicitWasm = cfg.simWasmUrl ? assertSameOriginUrl(cfg.simWasmUrl, "simWasmUrl") : "";
    simMod = await createTactiSwarmSim({
      locateFile(filename) {
        if (explicitWasm && filename.endsWith(".wasm")) return explicitWasm;
        return wasmDir + filename;
      },
    });
    const abi = simMod._ts_wasm_abi_version();
    if (abi !== F.ABI_VERSION) {
      throw new Error(`sim.wasm ABI mismatch: got ${abi}, expected ${F.ABI_VERSION}`);
    }
    const snapSz = simMod._ts_wasm_sizeof_snapshot();
    const evSz = simMod._ts_wasm_sizeof_event();
    const stSz = simMod._ts_wasm_sizeof_stats();
    if (snapSz !== F.SIZEOF_SNAPSHOT || evSz !== F.SIZEOF_EVENT || stSz !== F.SIZEOF_STATS) {
      throw new Error(
        `sim.wasm struct size mismatch: snap=${snapSz}/${F.SIZEOF_SNAPSHOT} ev=${evSz}/${F.SIZEOF_EVENT} stats=${stSz}/${F.SIZEOF_STATS}`
      );
    }
    if (
      typeof simMod._ts_wasm_sizeof_comms_event === "function" &&
      typeof simMod._ts_wasm_sizeof_comms_stats === "function"
    ) {
      const cevSz = simMod._ts_wasm_sizeof_comms_event();
      const cstSz = simMod._ts_wasm_sizeof_comms_stats();
      if (cevSz !== F.SIZEOF_COMMS_EVENT || cstSz !== F.SIZEOF_COMMS_STATS) {
        throw new Error(
          `sim.wasm comms struct size mismatch: cev=${cevSz}/${F.SIZEOF_COMMS_EVENT} cst=${cstSz}/${F.SIZEOF_COMMS_STATS}`
        );
      }
    }
    simPtrs = {
      move: simMod._malloc(F.MAX_AGENTS * 4),
      aim: simMod._malloc(F.MAX_AGENTS * 4),
      stance: simMod._malloc(F.MAX_AGENTS * 4),
      callout: simMod._malloc(F.MAX_AGENTS * 4),
    };
  }
}

function desiredRuleFlags(presetId) {
  let rf;
  const pol0 = teamPolicies[0];
  const pol1 = teamPolicies[1];
  const polMeta = pol0 ? pol0.meta : pol1 ? pol1.meta : null;
  if (cfg.ruleFlagsOverride !== null && cfg.ruleFlagsOverride !== undefined) {
    rf = cfg.ruleFlagsOverride >>> 0;
  } else if (polMeta && Number.isFinite(Number(polMeta.rule_flags))) {
    rf = Number(polMeta.rule_flags) >>> 0;
  } else {
    rf = (F.PRESET_RULE_FLAGS[presetId] ?? F.DEFAULT_RULE_FLAGS) >>> 0;
  }
  if (cfg.humanContAim || session.humanSeat >= 0) {
    rf = (rf | F.RULES.HUMAN_CONT_AIM) >>> 0;
  }
  if (session.teamCommsOverride === true) rf = (rf | F.RULES.TEAM_COMMS) >>> 0;
  else if (session.teamCommsOverride === false) rf = (rf & ~F.RULES.TEAM_COMMS) >>> 0;
  if (session.commsVoiceOnly && (rf & F.RULES.TEAM_COMMS) !== 0) {
    rf = (rf | F.RULES.COMMS_VOICE_ONLY) >>> 0;
  }
  return rf >>> 0;
}

function makePolicyRecurrentState(meta, batchOverride) {
  const b = Number(batchOverride || meta.batch_size) || DEFAULT_ORT_BATCH;
  const c = meta.config || {};
  const spatialCells = Number(c.spatial_mem_cells) || 0;
  const spatialDim = Number(c.spatial_mem_dim) || 0;
  const radioDim = Number(c.radio_code_dim) || 0;
  const inputsByName = {};
  for (const spec of meta.inputs || []) {
    inputsByName[spec.name] = spec;
  }
  const physDim = inputsByName.h_phys ? Number(inputsByName.h_phys.shape[1]) : 32;
  const socialDim = inputsByName.h_social ? Number(inputsByName.h_social.shape[1]) : 48;
  const prevHDim = inputsByName.prev_h ? Number(inputsByName.prev_h.shape[1]) : 128;
  const actDim = Number(c.action_oh_dim) || 21;
  const macroDim = inputsByName.h_macro ? Number(inputsByName.h_macro.shape[1]) : (Number(c.macro_dim) || 0);
  const hasMacroManager = Boolean(inputsByName.macro_option || c.use_macro_manager);
  const revisitCells = inputsByName.h_revisit_mem
    ? Number(inputsByName.h_revisit_mem.shape[1])
    : (Number(c.revisit_mem_cells) || 0);
  const revisitDim = inputsByName.h_revisit_mem
    ? Number(inputsByName.h_revisit_mem.shape[2])
    : (Number(c.revisit_mem_dim) || 0);
  const gpClrCells = inputsByName.h_gp_clr
    ? Number(inputsByName.h_gp_clr.shape[1])
    : (Number(c.gp_clr_cells) || 0);
  const hasPrevXy = Boolean(inputsByName.prev_xy || c.use_proprio_slip || c.use_revisit_mem);
  const slamGrid = inputsByName.slam_obs
    ? Number(inputsByName.slam_obs.shape[1])
    : (Number(c.slam_grid) || 0);
  const slamChannels = inputsByName.slam_obs
    ? Number(inputsByName.slam_obs.shape[3])
    : (Number(c.slam_channels) || 0);
  const hasSlamObs = Boolean(inputsByName.slam_obs || (slamGrid > 0 && slamChannels > 0));
  const hasEnvDims = Boolean(inputsByName.env_dims);
  return {
    batchSize: b,
    physDim,
    socialDim,
    prevHDim,
    actDim,
    spatialCells,
    spatialDim,
    radioDim,
    macroDim,
    hasMacroManager,
    revisitCells,
    revisitDim,
    gpClrCells,
    hasPrevXy,
    hasSlamObs,
    slamGrid: slamGrid || F.SLAM_GRID,
    slamChannels: slamChannels || F.SLAM_CHANNELS,
    hasEnvDims,
    hPhys: new Float32Array(b * physDim),
    hSocial: new Float32Array(b * socialDim),
    prevH: new Float32Array(b * prevHDim),
    prevAct: new Float32Array(b * actDim),
    hasPrev: new Uint8Array(b),
    hMacro: macroDim > 0 ? new Float32Array(b * macroDim) : null,
    macroOption: hasMacroManager ? new BigInt64Array(b) : null,
    macroTimer: hasMacroManager ? new BigInt64Array(b) : null,
    macroPrevArmed: hasMacroManager ? new BigInt64Array(b) : null,
    macroPrevAlive: hasMacroManager ? new BigInt64Array(b) : null,
    hSpatialMem: spatialCells * spatialDim > 0 ? new Float32Array(b * spatialCells * spatialDim) : null,
    hRevisitMem: revisitCells * revisitDim > 0 ? new Float32Array(b * revisitCells * revisitDim) : null,
    hGpClr: gpClrCells > 0 ? new Float32Array(b * gpClrCells) : null,
    prevXy: hasPrevXy ? new Float32Array(b * 2) : null,
    radioPrevEmb: radioDim > 0 ? new Float32Array(b * radioDim) : null,
    radioPrevId: new Int32Array(b),
    radioPrevXy: new Float32Array(b * 2),
    radioPrevAlive: new Uint8Array(b),
    radioPrevTeam: new Int32Array(b),
    radioHasPrev: false,
  };
}

function resetPolicyState(pol, agentIdxMask) {
  if (!pol || !pol.state) return;
  const s = pol.state;
  const resetAll = !agentIdxMask;
  for (let i = 0; i < s.batchSize; i++) {
    if (!resetAll && !agentIdxMask[i]) continue;
    s.hPhys.fill(0, i * s.physDim, (i + 1) * s.physDim);
    s.hSocial.fill(0, i * s.socialDim, (i + 1) * s.socialDim);
    s.prevH.fill(0, i * s.prevHDim, (i + 1) * s.prevHDim);
    s.prevAct.fill(0, i * s.actDim, (i + 1) * s.actDim);
    if (resetAll) {
      // has_prev and team-level macro_* are read from slot 0 by MacroManager
      // (src/model.py:6409-6428) and only reset on episode end, never per death.
      s.hasPrev[i] = 0;
      if (s.hasMacroManager) {
        s.macroOption[i] = 0n;
        s.macroTimer[i] = 0n;
        s.macroPrevArmed[i] = 0n;
        s.macroPrevAlive[i] = 0n;
      }
    }
    if (s.hMacro) {
      s.hMacro.fill(0, i * s.macroDim, (i + 1) * s.macroDim);
    }
    if (s.hSpatialMem) {
      const stride = s.spatialCells * s.spatialDim;
      s.hSpatialMem.fill(0, i * stride, (i + 1) * stride);
    }
    if (s.hRevisitMem) {
      const stride = s.revisitCells * s.revisitDim;
      s.hRevisitMem.fill(0, i * stride, (i + 1) * stride);
    }
    if (s.hGpClr) {
      s.hGpClr.fill(0, i * s.gpClrCells, (i + 1) * s.gpClrCells);
    }
    if (s.prevXy) {
      s.prevXy[i * 2] = 0;
      s.prevXy[i * 2 + 1] = 0;
    }
    if (s.radioPrevEmb) {
      s.radioPrevEmb.fill(0, i * s.radioDim, (i + 1) * s.radioDim);
    }
    s.radioPrevId[i] = 0;
    s.radioPrevAlive[i] = 0;
    s.radioPrevXy[i * 2] = 0;
    s.radioPrevXy[i * 2 + 1] = 0;
  }
  if (resetAll) {
    s.radioHasPrev = false;
  }
}

function needsSlamObs() {
  return Boolean(
    (teamPolicies[0] && teamPolicies[0].state && teamPolicies[0].state.hasSlamObs) ||
    (teamPolicies[1] && teamPolicies[1].state && teamPolicies[1].state.hasSlamObs)
  );
}

function syncSlamEnabledInWasm() {
  if (!simMod || typeof simMod._ts_wasm_enable_slam_obs !== "function") return;
  simMod._ts_wasm_enable_slam_obs(needsSlamObs() ? 1 : 0);
}

function applyOrtWasmPaths(ortWasmPaths) {
  if (!ortWasmPaths || !ort || !ort.env || !ort.env.wasm) return;
  if (typeof ortWasmPaths === "string") {
    ort.env.wasm.wasmPaths = assertSameOriginUrl(ortWasmPaths, "ortWasmPaths");
  } else if (typeof ortWasmPaths === "object") {
    const safePaths = {};
    for (const [k, v] of Object.entries(ortWasmPaths)) {
      safePaths[k] = assertSameOriginUrl(v, `ortWasmPaths.${k}`);
    }
    ort.env.wasm.wasmPaths = safePaths;
  }
}

async function ensureOrtLoaded(ortScriptUrl, ortWasmPaths) {
  if (
    typeof ort !== "undefined" &&
    ort &&
    ort.InferenceSession &&
    typeof ort.InferenceSession.create === "function"
  ) {
    applyOrtWasmPaths(ortWasmPaths);
    return;
  }
  if (!ortScriptUrl) {
    throw new Error("ortScriptUrl is required to load onnxruntime-web");
  }
  const abs = assertSameOriginUrl(ortScriptUrl, "ortScriptUrl");
  if (ortScriptLoadedUrl !== abs) {
    importScripts(abs);
    ortScriptLoadedUrl = abs;
  }
  if (typeof ort === "undefined" || !ort.InferenceSession) {
    throw new Error("onnxruntime-web loaded but global `ort` is unavailable");
  }
  if (ort.env && ort.env.wasm) {
    // Single-threaded WASM SIMD: zero SharedArrayBuffer / COOP-COEP needed.
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.simd = true;
    ort.env.wasm.proxy = false;
    applyOrtWasmPaths(ortWasmPaths);
  }
}

function validBotLabel(raw, fallback) {
  const s = typeof raw === "string" ? raw : "";
  if (F && F.BOT_META && Object.prototype.hasOwnProperty.call(F.BOT_META, s)) return s;
  return fallback;
}

async function releasePolicy(pol) {
  if (pol && pol.session && typeof pol.session.release === "function") {
    try {
      await pol.session.release();
    } catch (_) {}
  }
}

async function loadTeamPolicy(team, pCfg) {
  const prevPol = teamPolicies[team];
  if (!pCfg || !pCfg.onnxUrl) {
    teamPolicies[team] = null;
    await releasePolicy(prevPol);
    const fallbackBot = team === 0 ? session.blueBotLabel : session.redBotLabel;
    const requested = pCfg && pCfg.label ? validBotLabel(String(pCfg.label), fallbackBot) : fallbackBot;
    if (team === 0) {
      session.blueBotLabel = requested;
      cfg.blueCtrl = requested;
    } else {
      session.redBotLabel = requested;
      cfg.redCtrl = requested;
    }
    return null;
  }
  const scriptUrl = pCfg.ortScriptUrl || cfg.ortScriptUrl;
  const wasmPaths = pCfg.ortWasmPaths || cfg.ortWasmPaths;
  await ensureOrtLoaded(scriptUrl, wasmPaths);
  const metaUrl = pCfg.metaUrl || pCfg.onnxUrl.replace(/\.onnx(\?.*)?$/i, ".meta.json$1");
  const metaRes = await fetch(assertSameOriginUrl(metaUrl, "metaUrl"));
  if (!metaRes.ok) throw new Error(`Policy meta fetch failed: HTTP ${metaRes.status}`);
  const meta = await metaRes.json();
  const ep = pCfg.ep || cfg.ortEp || "wasm";
  const providers = ep === "webgpu" ? ["webgpu", "wasm"] : ["wasm"];
  const onnxRes = await fetch(assertSameOriginUrl(pCfg.onnxUrl, "onnxUrl"));
  if (!onnxRes.ok) throw new Error(`Policy ONNX fetch failed: HTTP ${onnxRes.status}`);
  const onnxBuf = new Uint8Array(await onnxRes.arrayBuffer());
  let ortSession;
  let effectiveEp = providers[0];
  try {
    ortSession = await ort.InferenceSession.create(onnxBuf, {
      executionProviders: providers,
      graphOptimizationLevel: "all",
    });
  } catch (err) {
    if (ep !== "webgpu") throw err;
    // Some ops (e.g. Cast to float64 in era3_comms) fail ORT-web WebGPU session creation
    // even when ["webgpu", "wasm"] is requested; retry cleanly on WASM SIMD.
    effectiveEp = "wasm";
    ortSession = await ort.InferenceSession.create(onnxBuf.slice(), {
      executionProviders: ["wasm"],
      graphOptimizationLevel: "all",
    });
  }
  const label = pCfg.label || (meta.onnx_file ? meta.onnx_file.replace(/\.onnx$/i, "") : "onnx_policy");
  const policyObj = {
    session: ortSession,
    meta,
    onnxUrl: pCfg.onnxUrl,
    label,
    ep: effectiveEp,
    state: makePolicyRecurrentState(meta),
    rng: (0x9e3779b9 ^ ((team + 1) * 1013904223)) >>> 0,
  };
  teamPolicies[team] = policyObj;
  await releasePolicy(prevPol);
  session.engineError = null;
  session.lastPolicyError = null;
  if (team === 0) cfg.blueCtrl = label;
  else cfg.redCtrl = label;
  return {
    team,
    label,
    batchSize: policyObj.state.batchSize,
    inputs: ortSession.inputNames,
    outputs: ortSession.outputNames,
    ep: policyObj.ep,
    ruleFlags: meta.rule_flags,
  };
}

function nextRand(pol) {
  let x = pol.rng >>> 0;
  x ^= x << 13;
  x ^= x >>> 17;
  x ^= x << 5;
  pol.rng = x >>> 0;
  return (pol.rng >>> 0) / 4294967296;
}

function pickAction(logitsData, offset, n, deterministic, pol, temperature) {
  if (deterministic || temperature <= 0) {
    let bestI = 0;
    let bestV = logitsData[offset];
    for (let k = 1; k < n; k++) {
      const v = logitsData[offset + k];
      if (v > bestV) {
        bestV = v;
        bestI = k;
      }
    }
    return bestI;
  }
  let maxL = -Infinity;
  for (let k = 0; k < n; k++) {
    const v = logitsData[offset + k] / temperature;
    if (v > maxL) maxL = v;
  }
  if (!Number.isFinite(maxL)) return 0;
  let sum = 0;
  const probs = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    const e = Math.exp(logitsData[offset + k] / temperature - maxL);
    probs[k] = e;
    sum += e;
  }
  if (!(sum > 0) || !Number.isFinite(sum)) return 0;
  let r = nextRand(pol) * sum;
  for (let k = 0; k < n; k++) {
    r -= probs[k];
    if (r <= 0) return k;
  }
  return n - 1;
}

function readObsViews() {
  const f32 = simMod.HEAPF32;
  const u8 = simMod.HEAPU8;
  const slamPtr =
    typeof simMod._ts_wasm_get_slam_obs === "function" ? simMod._ts_wasm_get_slam_obs() : 0;
  const slamGrid = F.SLAM_GRID;
  const slamCells = F.SLAM_CELLS;
  const slamChannels = F.SLAM_CHANNELS;
  return {
    selfObs: f32.subarray(simMod._ts_wasm_get_self_obs() >> 2, (simMod._ts_wasm_get_self_obs() >> 2) + F.MAX_AGENTS * F.SELF_OBS_DIM),
    rayObs: f32.subarray(simMod._ts_wasm_get_ray_obs() >> 2, (simMod._ts_wasm_get_ray_obs() >> 2) + F.MAX_AGENTS * F.NUM_RAYS * F.RAY_FEAT_DIM),
    tokens: f32.subarray(simMod._ts_wasm_get_tokens() >> 2, (simMod._ts_wasm_get_tokens() >> 2) + F.MAX_AGENTS * F.MAX_TOKENS * F.TOKEN_DIM),
    tokenMask: u8.subarray(simMod._ts_wasm_get_token_mask(), simMod._ts_wasm_get_token_mask() + F.MAX_AGENTS * F.MAX_TOKENS),
    navObs: f32.subarray(simMod._ts_wasm_get_nav_obs() >> 2, (simMod._ts_wasm_get_nav_obs() >> 2) + F.MAX_AGENTS * F.NAV_OBS_DIM),
    ruleCard: f32.subarray(simMod._ts_wasm_get_rule_card() >> 2, (simMod._ts_wasm_get_rule_card() >> 2) + F.RULE_CARD_DIM),
    calloutMask: u8.subarray(simMod._ts_wasm_get_callout_mask(), simMod._ts_wasm_get_callout_mask() + F.MAX_AGENTS * F.NUM_CALLOUT_ACTS),
    slamObs: slamPtr
      ? f32.subarray(slamPtr >> 2, (slamPtr >> 2) + F.MAX_AGENTS * slamCells * slamChannels)
      : null,
    slamGrid,
    slamCells,
    slamChannels,
  };
}

async function runOnnxTeam(pol, teamIdx, teamAgentIds, snap, obs, moveOut, aimOut, stanceOut, calloutOut, expectedEpoch) {
  let st = pol.state;
  if (teamAgentIds.length !== st.batchSize) {
    if (pol.meta && pol.meta.dynamic_batch && teamAgentIds.length > 0) {
      pol.state = makePolicyRecurrentState(pol.meta, teamAgentIds.length);
      st = pol.state;
    } else {
      throw new Error(`ONNX policy batch mismatch for team ${teamIdx}: policy B=${st.batchSize}, team size=${teamAgentIds.length}`);
    }
  }
  const b = st.batchSize;
  const c = pol.meta.config || {};
  const maxTok = Number(pol.meta.max_tokens) || F.MAX_TOKENS;
  const selfDim = Number(c.self_obs_dim) || F.SELF_OBS_DIM;
  const numRays = Number(c.num_rays) || F.NUM_RAYS;
  const rayFeatDim = Number(c.ray_feat_dim) || F.RAY_FEAT_DIM;
  const tokDim = Number(c.token_dim) || F.TOKEN_DIM;
  const rcDim = Number(c.rule_card_dim) || F.RULE_CARD_DIM;
  const navDim = Number(c.nav_obs_dim) || 0;
  const calloutDim = Number(c.num_callout_acts) || 0;

  // Defensive browser-side zeroing of dead agents' carried recurrent & radio slots between ticks.
  const rxXy = new Float32Array(b * 2);
  const rxAlive = new Uint8Array(b);
  const rxTeam = new Int32Array(b);
  const deadMask = new Uint8Array(b);
  let anyDead = false;
  for (let i = 0; i < b; i++) {
    const ag = snap.agents[teamAgentIds[i]];
    rxXy[i * 2] = ag ? ag.x : 0;
    rxXy[i * 2 + 1] = ag ? ag.y : 0;
    rxAlive[i] = ag && ag.alive ? 1 : 0;
    rxTeam[i] = ag ? ag.team : teamIdx;
    if (!rxAlive[i]) {
      deadMask[i] = 1;
      anyDead = true;
    }
  }
  if (anyDead) resetPolicyState(pol, deadMask);

  const selfArr = new Float32Array(b * selfDim);
  const rayArr = new Float32Array(b * numRays * rayFeatDim);
  const tokArr = new Float32Array(b * maxTok * tokDim);
  const tokMaskArr = new Uint8Array(b * maxTok);
  const rcArr = new Float32Array(b * rcDim);
  const navArr = navDim > 0 ? new Float32Array(b * navDim) : null;
  const coMaskArr = calloutDim > 0 ? new Uint8Array(b * calloutDim) : null;

  for (let i = 0; i < b; i++) {
    const aid = teamAgentIds[i];
    selfArr.set(obs.selfObs.subarray(aid * F.SELF_OBS_DIM, aid * F.SELF_OBS_DIM + selfDim), i * selfDim);
    rayArr.set(
      obs.rayObs.subarray(aid * F.NUM_RAYS * F.RAY_FEAT_DIM, aid * F.NUM_RAYS * F.RAY_FEAT_DIM + numRays * rayFeatDim),
      i * numRays * rayFeatDim
    );
    for (let k = 0; k < maxTok; k++) {
      const srcBase = (aid * F.MAX_TOKENS + k) * F.TOKEN_DIM;
      tokArr.set(obs.tokens.subarray(srcBase, srcBase + tokDim), (i * maxTok + k) * tokDim);
      tokMaskArr[i * maxTok + k] = obs.tokenMask[aid * F.MAX_TOKENS + k] ? 1 : 0;
    }
    rcArr.set(obs.ruleCard.subarray(0, rcDim), i * rcDim);
    if (navArr) {
      navArr.set(obs.navObs.subarray(aid * F.NAV_OBS_DIM, aid * F.NAV_OBS_DIM + navDim), i * navDim);
    }
    if (coMaskArr) {
      for (let k = 0; k < calloutDim; k++) {
        coMaskArr[i * calloutDim + k] = obs.calloutMask[aid * F.NUM_CALLOUT_ACTS + k] ? 1 : 0;
      }
    }
  }

  const feeds = {};
  const inSet = new Set(pol.session.inputNames);
  const putBool = (name, u8arr, dims) => {
    if (!inSet.has(name)) return;
    feeds[name] = new ort.Tensor("bool", u8arr, dims);
  };
  if (inSet.has("self_obs")) feeds.self_obs = new ort.Tensor("float32", selfArr, [b, selfDim]);
  if (inSet.has("ray_obs")) feeds.ray_obs = new ort.Tensor("float32", rayArr, [b, numRays, rayFeatDim]);
  if (inSet.has("tokens")) feeds.tokens = new ort.Tensor("float32", tokArr, [b, maxTok, tokDim]);
  putBool("token_mask", tokMaskArr, [b, maxTok]);
  if (inSet.has("rule_card")) feeds.rule_card = new ort.Tensor("float32", rcArr, [b, rcDim]);
  if (navArr && inSet.has("nav_obs")) feeds.nav_obs = new ort.Tensor("float32", navArr, [b, navDim]);
  if (inSet.has("slam_obs")) {
    if (!obs.slamObs) {
      throw new Error("ONNX policy requires slam_obs, but sim.wasm SLAM ledger is unavailable/disabled");
    }
    const sGrid = st.slamGrid || obs.slamGrid || F.SLAM_GRID;
    const sCh = st.slamChannels || obs.slamChannels || F.SLAM_CHANNELS;
    const sStride = sGrid * sGrid * sCh;
    const obsStride = obs.slamCells * obs.slamChannels;
    if (sStride !== obsStride) {
      throw new Error(`SLAM shape mismatch: policy expects ${sStride} floats/agent, sim provides ${obsStride}`);
    }
    const slamArr = new Float32Array(b * sStride);
    for (let i = 0; i < b; i++) {
      const aid = teamAgentIds[i];
      slamArr.set(obs.slamObs.subarray(aid * obsStride, (aid + 1) * obsStride), i * sStride);
    }
    feeds.slam_obs = new ort.Tensor("float32", slamArr, [b, sGrid, sGrid, sCh]);
  }
  if (inSet.has("env_dims")) {
    const mapDimF = Number(session.mapDim) || F.OBS_POS_SCALE;
    const envDimsArr = new Float32Array(b);
    envDimsArr.fill(mapDimF);
    feeds.env_dims = new ort.Tensor("float32", envDimsArr, [b]);
  }
  if (st.radioPrevEmb && inSet.has("radio_prev_emb")) {
    feeds.radio_prev_emb = new ort.Tensor("float32", st.radioPrevEmb, [b, st.radioDim]);
  }
  if (inSet.has("radio_mask")) {
    const rmask = F.computeRadioMask(rxXy, rxAlive, rxTeam, st, snap.rule_flags, 14.0, obs.ruleCard);
    putBool("radio_mask", rmask, [b, b]);
  }
  if (coMaskArr) putBool("callout_mask", coMaskArr, [b, calloutDim]);
  if (inSet.has("h_phys")) feeds.h_phys = new ort.Tensor("float32", st.hPhys, [b, st.physDim]);
  if (inSet.has("h_social")) feeds.h_social = new ort.Tensor("float32", st.hSocial, [b, st.socialDim]);
  if (inSet.has("prev_h")) feeds.prev_h = new ort.Tensor("float32", st.prevH, [b, st.prevHDim]);
  if (inSet.has("prev_act")) feeds.prev_act = new ort.Tensor("float32", st.prevAct, [b, st.actDim]);
  putBool("has_prev", st.hasPrev, [b]);
  if (st.hMacro && inSet.has("h_macro")) {
    feeds.h_macro = new ort.Tensor("float32", st.hMacro, [b, st.macroDim]);
  }
  if (st.hasMacroManager) {
    if (inSet.has("macro_option")) feeds.macro_option = new ort.Tensor("int64", st.macroOption, [b]);
    if (inSet.has("macro_timer")) feeds.macro_timer = new ort.Tensor("int64", st.macroTimer, [b]);
    if (inSet.has("macro_prev_armed")) feeds.macro_prev_armed = new ort.Tensor("int64", st.macroPrevArmed, [b]);
    if (inSet.has("macro_prev_alive")) feeds.macro_prev_alive = new ort.Tensor("int64", st.macroPrevAlive, [b]);
  }
  if (st.hSpatialMem && inSet.has("h_spatial_mem")) {
    feeds.h_spatial_mem = new ort.Tensor("float32", st.hSpatialMem, [b, st.spatialCells, st.spatialDim]);
  }
  if (st.hRevisitMem && inSet.has("h_revisit_mem")) {
    feeds.h_revisit_mem = new ort.Tensor("float32", st.hRevisitMem, [b, st.revisitCells, st.revisitDim]);
  }
  if (st.hGpClr && inSet.has("h_gp_clr")) {
    feeds.h_gp_clr = new ort.Tensor("float32", st.hGpClr, [b, st.gpClrCells]);
  }
  if (st.prevXy && inSet.has("prev_xy")) {
    feeds.prev_xy = new ort.Tensor("float32", st.prevXy, [b, 2]);
  }

  const out = await pol.session.run(feeds);
  try {
    // Abort stale inference if an init/reset/set_policy changed the episode while suspended.
    if (expectedEpoch !== session.epoch || teamPolicies[teamIdx] !== pol) {
      return false;
    }
    const moveLogits = out.move_logits;
    const aimLogits = out.aim_logits;
    const stanceLogits = out.stance_logits;
    const calloutLogits = out.callout_logits || null;
    const nMove = moveLogits.dims[1];
    const nAim = aimLogits.dims[1];
    const nStance = stanceLogits.dims[1];
    const nCallout = calloutLogits ? calloutLogits.dims[1] : 0;

    const rawMoves = new Int32Array(b);
    const rawAims = new Int32Array(b);
    const rawStances = new Int32Array(b);
    const egoMove = Boolean(c.ego_move_frame);
    const det = Boolean(cfg.deterministicPolicy);
    const temp = 0.65;

    for (let i = 0; i < b; i++) {
      const aid = teamAgentIds[i];
      const m = pickAction(moveLogits.data, i * nMove, nMove, det, pol, temp);
      const a = pickAction(aimLogits.data, i * nAim, nAim, det, pol, temp);
      const s = pickAction(stanceLogits.data, i * nStance, nStance, det, pol, temp);
      rawMoves[i] = m & 0x7f;
      rawAims[i] = a;
      rawStances[i] = s;
      moveOut[aid] = F.encodeSimMoveDir(m, egoMove);
      aimOut[aid] = a;
      stanceOut[aid] = s;
      if (calloutLogits && calloutOut) {
        calloutOut[aid] = pickAction(calloutLogits.data, i * nCallout, nCallout, det, pol, temp);
      }
    }

    // Advance carried recurrent state + exact 21-D prev_act.
    st.prevAct = F.encodePrevAct(rawMoves, rawAims, rawStances, {
      numAimDeltas: Number(c.num_aim_deltas) || nAim,
      numStanceActs: Number(c.num_stance_acts) || nStance,
    });
    // Match src/model.py:5074: has_prev stays true for all slots after tick 0
    // until a full episode reset (resetAll); per-death clearing breaks slot-0 MacroManager.
    st.hasPrev.fill(1);
    if (out.next_h_phys) st.hPhys = new Float32Array(out.next_h_phys.data);
    if (out.next_h_social) st.hSocial = new Float32Array(out.next_h_social.data);
    if (out.next_prev_h) st.prevH = new Float32Array(out.next_prev_h.data);
    if (st.hMacro && out.next_h_macro) {
      st.hMacro = new Float32Array(out.next_h_macro.data);
    }
    if (st.hasMacroManager) {
      if (out.next_macro_option) {
        st.macroOption = BigInt64Array.from(out.next_macro_option.data, (v) => BigInt(v));
      }
      if (out.next_macro_timer) {
        st.macroTimer = BigInt64Array.from(out.next_macro_timer.data, (v) => BigInt(v));
      }
      if (out.next_macro_prev_armed) {
        st.macroPrevArmed = BigInt64Array.from(out.next_macro_prev_armed.data, (v) => BigInt(v));
      }
      if (out.next_macro_prev_alive) {
        st.macroPrevAlive = BigInt64Array.from(out.next_macro_prev_alive.data, (v) => BigInt(v));
      }
    }
    if (st.hSpatialMem && out.next_h_spatial_mem) {
      st.hSpatialMem = new Float32Array(out.next_h_spatial_mem.data);
    }
    if (st.hRevisitMem && out.next_h_revisit_mem) {
      st.hRevisitMem = new Float32Array(out.next_h_revisit_mem.data);
    }
    if (st.hGpClr && out.next_h_gp_clr) {
      st.hGpClr = new Float32Array(out.next_h_gp_clr.data);
    }
    if (st.prevXy) {
      if (out.next_prev_xy) {
        st.prevXy = new Float32Array(out.next_prev_xy.data);
      } else {
        for (let i = 0; i < b; i++) {
          st.prevXy[i * 2] = selfArr[i * selfDim] * F.OBS_POS_SCALE;
          st.prevXy[i * 2 + 1] = selfArr[i * selfDim + 1] * F.OBS_POS_SCALE;
        }
      }
    }
    if (st.radioPrevEmb && out.radio_z_q) {
      const zData = out.radio_z_q.data;
      const codeData = out.radio_code_ids ? out.radio_code_ids.data : null;
      for (let i = 0; i < b; i++) {
        const alive = rxAlive[i] !== 0;
        const base = i * st.radioDim;
        if (alive) {
          for (let d = 0; d < st.radioDim; d++) st.radioPrevEmb[base + d] = zData[base + d];
        } else {
          st.radioPrevEmb.fill(0, base, base + st.radioDim);
        }
        st.radioPrevId[i] = alive && codeData ? Number(codeData[i]) : 0;
        st.radioPrevXy[i * 2] = rxXy[i * 2];
        st.radioPrevXy[i * 2 + 1] = rxXy[i * 2 + 1];
        st.radioPrevAlive[i] = alive ? 1 : 0;
        st.radioPrevTeam[i] = rxTeam[i];
      }
      st.radioHasPrev = true;
    }
    if (anyDead) resetPolicyState(pol, deadMask);
    return true;
  } finally {
    for (const tensor of Object.values(out)) {
      if (tensor && typeof tensor.dispose === "function") tensor.dispose();
    }
  }
}

function readSnapshotFromWasm() {
  const ptr = simMod._ts_wasm_get_snapshot();
  if (!ptr) return null;
  const buf = simMod.HEAPU8.subarray(ptr, ptr + F.SIZEOF_SNAPSHOT);
  return F.parseSnapshot(buf, 0, {
    defaultFuseTicks: 440,
    defaultDefuseTicks: 180,
  });
}

function readEventsFromWasm() {
  const cnt = simMod._ts_wasm_get_event_count();
  if (cnt <= 0) return [];
  const ptr = simMod._ts_wasm_get_events();
  if (!ptr) return [];
  return F.parseEvents(simMod.HEAPU8.subarray(ptr, ptr + cnt * F.SIZEOF_EVENT), 0, cnt);
}

function isCommsSupported() {
  return Boolean(
    simMod &&
    typeof simMod._ts_wasm_get_comms_events === "function" &&
    typeof simMod._ts_wasm_get_comms_event_count === "function" &&
    typeof simMod._ts_wasm_get_comms_stats === "function"
  );
}

function readCommsEventsFromWasm() {
  if (!isCommsSupported()) return [];
  const cnt = simMod._ts_wasm_get_comms_event_count();
  if (cnt <= 0) return [];
  const ptr = simMod._ts_wasm_get_comms_events();
  if (!ptr) return [];
  return F.parseCommsEvents(simMod.HEAPU8.subarray(ptr, ptr + cnt * F.SIZEOF_COMMS_EVENT), 0, cnt);
}

function readCommsStatsFromWasm() {
  if (!isCommsSupported()) return null;
  const ptr = simMod._ts_wasm_get_comms_stats();
  if (!ptr) return null;
  return F.parseCommsStats(simMod.HEAPU8.subarray(ptr, ptr + F.SIZEOF_COMMS_STATS), 0);
}

function readTilesFromWasm(mapDim) {
  const ptr = simMod._ts_wasm_get_map_tiles();
  if (!ptr) return [];
  return F.extractMapTiles(simMod.HEAPU8.subarray(ptr, ptr + F.TS_MAP_CELLS), 0, mapDim);
}

function getCoachPayload() {
  return {
    blue_directive: session.blueDirective,
    red_directive: session.redDirective,
    blue_tactic_axes: { ...session.blueTacticAxes },
    red_tactic_axes: { ...session.redTacticAxes },
    round_complaints: [...session.roundComplaints],
    presets: [],
    blue_voice: F.defaultVoiceStatus(),
    red_voice: F.defaultVoiceStatus(),
  };
}

function getStatePayload() {
  return F.buildStatePayload({
    presetId: session.presetId,
    mapId: session.mapId,
    mapSeed: session.mapSeed,
    mapVersion: session.mapVersion,
    blueCtrl: cfg.blueCtrl,
    redCtrl: cfg.redCtrl,
    blueKind: teamPolicies[0] ? "onnx" : "bot",
    redKind: teamPolicies[1] ? "onnx" : "bot",
    blueError: teamPolicies[0] ? null : session.lastPolicyError,
    redError: null,
    humanSeat: session.humanSeat,
    humanCallerOptin: session.humanCallerOptin,
    teamCommsOverride: session.teamCommsOverride,
    teamCommsActive: (session.ruleFlags & F.RULES.TEAM_COMMS) !== 0,
    commsVoiceOnly: session.commsVoiceOnly,
    paused: session.paused,
    speed: session.speed,
    scoreboard: {
      blue_rounds: session.blueRounds,
      red_rounds: session.redRounds,
      draws: session.draws,
      round_num: session.roundNum,
    },
    coach: getCoachPayload(),
    engineReady: session.ready,
    engineError: session.engineError,
    wsAvailable: false,
  });
}

function getMapPayload(reason) {
  const snap = session.prevSnap || {};
  return F.buildMapPayload({
    mapVersion: session.mapVersion,
    mapId: session.mapId,
    width: session.mapDim,
    height: session.mapDim,
    tiles: session.tiles,
    siteA: snap.site_a || [16.0, 16.0, 4.5],
    siteB: snap.site_b || [48.0, 48.0, 4.5],
    mapSeed: session.mapSeed,
    presetId: session.presetId,
    ruleFlags: snap.rule_flags ?? session.ruleFlags,
    reason,
  });
}

function roundN(x, n) {
  const v = Number(x);
  if (!Number.isFinite(v)) return 0;
  const f = Math.pow(10, n);
  return Math.round(v * f) / f;
}

function clamp01(x) {
  const v = Number(x);
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function hasSelfObs(obs, agentIdx) {
  if (!obs || !obs.selfObs || F.SELF_OBS_DIM < 69 || agentIdx < 0 || agentIdx >= F.MAX_AGENTS) {
    return false;
  }
  return (agentIdx + 1) * F.SELF_OBS_DIM <= obs.selfObs.length;
}

function hasTokenRow(obs, agentIdx) {
  if (!obs || !obs.tokens || !obs.tokenMask || agentIdx < 0 || agentIdx >= F.MAX_AGENTS) {
    return false;
  }
  const maskBase = agentIdx * F.MAX_TOKENS;
  const tokBase = maskBase * F.TOKEN_DIM;
  return (
    maskBase + F.MAX_TOKENS <= obs.tokenMask.length &&
    tokBase + F.MAX_TOKENS * F.TOKEN_DIM <= obs.tokens.length
  );
}

function readCommsObsIfReady() {
  if (
    !simMod ||
    typeof simMod._ts_wasm_get_self_obs !== "function" ||
    typeof simMod._ts_wasm_get_ray_obs !== "function" ||
    typeof simMod._ts_wasm_get_tokens !== "function" ||
    typeof simMod._ts_wasm_get_token_mask !== "function" ||
    typeof simMod._ts_wasm_get_nav_obs !== "function" ||
    typeof simMod._ts_wasm_get_rule_card !== "function" ||
    typeof simMod._ts_wasm_get_callout_mask !== "function"
  ) {
    return null;
  }
  if (
    !simMod._ts_wasm_get_self_obs() ||
    !simMod._ts_wasm_get_tokens() ||
    !simMod._ts_wasm_get_token_mask() ||
    !simMod._ts_wasm_get_callout_mask()
  ) {
    return null;
  }
  return readObsViews();
}

function extractStandingFromTokens(obs, agentIdx) {
  if (!hasTokenRow(obs, agentIdx)) return [0, "", 0];
  const maxTok = F.MAX_TOKENS;
  const tDim = F.TOKEN_DIM;
  const maskBase = agentIdx * maxTok;
  const tokRowBase = maskBase * tDim;
  const tokens = obs.tokens;
  const tokenMask = obs.tokenMask;
  const calloutNames = F.CALLOUT_NAMES || [];
  for (let k = 0; k < maxTok; k++) {
    if (!tokenMask[maskBase + k]) continue;
    const b = tokRowBase + k * tDim;
    if (tokens[b + TOK_PING] > 0.5 && tokens[b + 11] > 0.25 && tokens[b + 11] < 0.75) {
      const kd = Math.round(tokens[b + 12] * 19.0);
      const isStanding =
        (kd === 7 || kd === 8 || kd === 9 || kd === 10 || kd === 11) && tokens[b + 15] >= 0.99;
      if (isStanding && (tDim <= 19 || tokens[b + 19] > 0.5)) {
        const pay = kd === 10 ? Math.round(tokens[b + 13] * 2.0) : 0;
        const name = kd >= 0 && kd < calloutNames.length ? calloutNames[kd] : "";
        return [kd, name, pay];
      }
    }
  }
  return [0, "", 0];
}

function deriveChannelingAgentIds(snap, prevSnap, obs) {
  const out = new Set();
  if (!snap || !prevSnap) return out;
  const curTick = snap.tick | 0;
  const prevTick = prevSnap.tick | 0;
  if (curTick !== prevTick + 1) return out;
  const rf = (snap.rule_flags !== undefined ? snap.rule_flags : session.ruleFlags) >>> 0;
  const realismOn = (rf & F.RULES.TACTICAL_REALISM) !== 0;
  const symSitesOn = (rf & RULE_SYMMETRIC_SITES) !== 0;
  const prevArmed = prevSnap.armed_site | 0;
  const curArmed = snap.armed_site | 0;
  const saInc =
    prevArmed === 0 &&
    (curArmed === 1 || Number(snap.site_a_prog || 0) > Number(prevSnap.site_a_prog || 0) + 1e-6);
  const sbInc =
    prevArmed === 0 &&
    curArmed !== 1 &&
    (curArmed === 2 || Number(snap.site_b_prog || 0) > Number(prevSnap.site_b_prog || 0) + 1e-6);
  const defInc =
    prevArmed !== 0 &&
    curArmed === prevArmed &&
    Number(snap.defuse_prog || 0) > Number(prevSnap.defuse_prog || 0) + 1e-6;
  const symInc =
    prevArmed === 0 &&
    curArmed === 0 &&
    symSitesOn &&
    Number(snap.defuse_prog || 0) > Number(prevSnap.defuse_prog || 0) + 1e-6;
  if (!saInc && !sbInc && !defInc && !symInc) return out;

  const siteA = Array.isArray(snap.site_a) ? snap.site_a : [];
  const siteB = Array.isArray(snap.site_b) ? snap.site_b : [];
  const inSite = (ag, site) => {
    if (site.length < 3) return false;
    const dx = (Number(ag.x) || 0) - Number(site[0]);
    const dy = (Number(ag.y) || 0) - Number(site[1]);
    // site_* is rounded to 2 decimals and agent x/y to 3 (~0.012 m max combined error).
    const r = Number(site[2]) + 0.015;
    return dx * dx + dy * dy <= r * r;
  };
  const canChan = (ag) => {
    // Note: snapshot does not expose pending posture_request == PRONE (ts_posture_locked).
    if (ag.prone || ag.posture_shift) return false;
    if (!realismOn) return true;
    const lastAct = ag.last_act | 0;
    if (ag.vaulting || lastAct === 1 || lastAct === 2 || lastAct === 5 || lastAct === 6) {
      return false;
    }
    const aid = ag.id | 0;
    if (hasSelfObs(obs, aid)) {
      const base = aid * F.SELF_OBS_DIM;
      const vxS = obs.selfObs[base + 2];
      const vyS = obs.selfObs[base + 3];
      if (vxS * vxS + vyS * vyS > 0.0401) return false;
    }
    return true;
  };

  const agents = (snap && snap.agents) || [];
  const blueA = [];
  const redA = [];
  const blueB = [];
  const redB = [];
  for (let i = 0; i < agents.length; i++) {
    const ag = agents[i];
    if (!ag || !ag.alive) continue;
    const team = ag.team | 0;
    if (inSite(ag, siteA)) {
      if (team === 0) blueA.push(ag);
      else if (team === 1) redA.push(ag);
    }
    if (inSite(ag, siteB)) {
      if (team === 0) blueB.push(ag);
      else if (team === 1) redB.push(ag);
    }
  }
  const markEligible = (list) => {
    for (let i = 0; i < list.length; i++) {
      if (canChan(list[i])) out.add(list[i].id | 0);
    }
  };
  if (saInc && redA.length === 0) markEligible(blueA);
  if (sbInc && redB.length === 0) markEligible(blueB);
  if (symInc) {
    if (blueA.length === 0) markEligible(redA);
    if (blueB.length === 0) markEligible(redB);
  }
  if (defInc) {
    if (prevArmed === 1 && blueA.length === 0) markEligible(redA);
    else if (prevArmed === 2 && blueB.length === 0) markEligible(redB);
  }
  return out;
}

function spectatorLowAmmo(ag, rf, magMultQ4 = 16) {
  // Match sim/core_obs.inc:ts_fill_k3_ally_extras tok[21] (scaled primary reserve threshold).
  if ((rf & F.RULES.AMMO_CQB) === 0) return false;
  const rawPw = ag && ag.primary_weapon !== undefined ? (ag.primary_weapon | 0) : 0;
  const pw = rawPw >= 0 && rawPw < 3 ? rawPw : 0;
  const defaultMag = F && F.DEFAULT_WEAPON_MAG ? Number(F.DEFAULT_WEAPON_MAG[pw]) : NaN;
  const baseMag = Number.isFinite(defaultMag) && defaultMag > 0 ? defaultMag : 8;
  const mq4 = magMultQ4 > 0 ? (magMultQ4 | 0) : 16;
  const pmagCap = Math.max(1, Math.min(255, Math.floor((baseMag * mq4 + 8) / 16)));
  const primaryReserve = ag && ag.primary_reserve !== undefined ? (ag.primary_reserve | 0) : 0;
  return primaryReserve < pmagCap;
}

function projectCommsPayload(snap, rawEvents, rawStats, rawCallouts, obs, prevSnap = null) {
  const rf = (snap && snap.rule_flags !== undefined ? snap.rule_flags : session.ruleFlags) >>> 0;
  const agents = (snap && snap.agents) || [];
  const humanId = resolveHumanAgentId(session.humanSeat, snap);
  const hAgent = humanId >= 0 ? agents.find((a) => a && a.id === humanId) : null;
  const honestHuman = Boolean(hAgent && hAgent.alive);
  const humanTeam = honestHuman ? (hAgent.team | 0) : -1;
  const visEvents = honestHuman
    ? rawEvents.filter((ev) => (ev.team | 0) === humanTeam)
    : rawEvents;
  const visCallouts = honestHuman
    ? rawCallouts.filter((c) => (c.team | 0) === humanTeam)
    : rawCallouts;

  // Mirror viewer/server.py:_build_comms_payload_locked with strict Honest-View gating.
  let humanInfo = null;
  if (honestHuman && hasSelfObs(obs, humanId)) {
    const soBase = humanId * F.SELF_OBS_DIM;
    const so = obs.selfObs;
    const [standingKind, standingName, standingPayload] = extractStandingFromTokens(obs, humanId);
    const numCallouts = F.NUM_CALLOUT_ACTS;
    const maskList = new Array(numCallouts);
    const cmBase = humanId * numCallouts;
    if (obs.calloutMask && cmBase + numCallouts <= obs.calloutMask.length) {
      for (let c = 0; c < numCallouts; c++) {
        maskList[c] = obs.calloutMask[cmBase + c] > 0 ? 1 : 0;
      }
    } else {
      maskList.fill(0);
      maskList[0] = 1;
    }
    const txVal = Number(so[soBase + 63]);
    const txStatus = txVal >= 0.9 ? "tx" : txVal >= 0.4 ? "queued" : "idle";
    humanInfo = {
      agent_id: humanId | 0,
      team: humanTeam,
      net_busy: so[soBase + 62] > 0.001,
      net_busy_frac: roundN(clamp01(so[soBase + 62]), 3),
      tx_status: txStatus,
      last_outcome: roundN(so[soBase + 64], 2),
      is_caller: so[soBase + 65] > 0.5,
      caller_optin: Boolean(session.humanCallerOptin),
      standing_kind: standingKind,
      standing_name: standingName,
      standing_payload: standingPayload,
      since_last_call_norm: roundN(clamp01(so[soBase + 67]), 3),
      bomb_armed_anywhere: so[soBase + 68] > 0.5,
      callout_mask: maskList,
    };
  }

  const sharedContacts = [];
  const allyStatuses = [];
  const nets = {};
  const maxTok = F.MAX_TOKENS;
  const tDim = F.TOKEN_DIM;

  if (honestHuman && hAgent) {
    const hx = Number(hAgent.x) || 0;
    const hy = Number(hAgent.y) || 0;
    if (hasTokenRow(obs, humanId)) {
      const maskBase = humanId * maxTok;
      const tokRowBase = maskBase * tDim;
      const tokens = obs.tokens;
      const tokenMask = obs.tokenMask;
      for (let k = 0; k < maxTok; k++) {
        if (!tokenMask[maskBase + k]) continue;
        const b = tokRowBase + k * tDim;
        if (tokens[b + TOK_ENEMY_MEM] > 0.5) {
          sharedContacts.push({
            x: roundN(hx + tokens[b + 6] * 32.0, 2),
            y: roundN(hy + tokens[b + 7] * 32.0, 2),
            team: humanTeam,
            age_norm: roundN(clamp01(tokens[b + 15]), 3),
            shared: tokens[b + 13] > 0.5,
          });
        } else if (tokens[b + TOK_ALLY] > 0.5 && tDim >= 24) {
          const hasUtil =
            tokens[b + 18] > 0.5 || tokens[b + 19] > 0.5 || tokens[b + 20] > 0.5;
          allyStatuses.push({
            x: roundN(hx + tokens[b + 6] * 32.0, 2),
            y: roundN(hy + tokens[b + 7] * 32.0, 2),
            team: humanTeam,
            hp_norm: roundN(clamp01(tokens[b + 11]), 3),
            reloading: tokens[b + 16] > 0.5,
            flashed: tokens[b + 17] > 0.5,
            low_ammo: tokens[b + 21] > 0.5,
            util_ready: hasUtil,
            is_medic: tokens[b + 23] > 0.5,
            channeling: tokens[b + 22] > 0.5,
            is_caller: false,
            has_utility: hasUtil,
          });
        }
      }
    }
    if (humanInfo !== null) {
      nets[String(humanTeam)] = {
        net_busy: humanInfo.net_busy,
        tx_status: humanInfo.tx_status,
        standing_kind: humanInfo.standing_kind,
        standing_name: humanInfo.standing_name,
        standing_payload: humanInfo.standing_payload,
      };
    }
  } else {
    const derivedChanneling = deriveChannelingAgentIds(snap, prevSnap, obs);
    const magMultQ4 = 16; // ts_wasm_init uses ts_preset_mutator, which fixes mag_mult_q4 = 16.
    const seenMem = new Set();
    for (const teamId of [0, 1]) {
      const teamAlive = [];
      for (let i = 0; i < agents.length; i++) {
        const ag = agents[i];
        if (ag && ag.alive && (ag.team | 0) === teamId) teamAlive.push(ag);
      }
      // Recover live K3 channeling flag (tok[22]) from teammates' TOK_ALLY tokens when available.
      // Because visible tokens use leaned eye offsets (up to 0.70 m opposing lean) and radio tokens
      // lag up to 10 ticks (ally->radio_x/y), validate live K3 fields (hp_norm, reloading, flashed,
      // has_utility, low_ammo, is_medic), skip ambiguous multi-candidate matches, and drop
      // conflicting votes.
      const tok22ById = new Map();
      if (tDim >= 24) {
        for (let oi = 0; oi < teamAlive.length; oi++) {
          const obsAg = teamAlive[oi];
          const obsId = obsAg.id | 0;
          if (!hasTokenRow(obs, obsId)) continue;
          const ox = Number(obsAg.x) || 0;
          const oy = Number(obsAg.y) || 0;
          const maskBase = obsId * maxTok;
          const tokRowBase = maskBase * tDim;
          const tokens = obs.tokens;
          const tokenMask = obs.tokenMask;
          for (let k = 0; k < maxTok; k++) {
            if (!tokenMask[maskBase + k]) continue;
            const b = tokRowBase + k * tDim;
            if (tokens[b + TOK_ALLY] <= 0.5) continue;
            const tx = ox + tokens[b + 6] * 32.0;
            const ty = oy + tokens[b + 7] * 32.0;
            const tkHp = tokens[b + 11];
            const tkRld = tokens[b + 16] > 0.5;
            const tkFl = tokens[b + 17] > 0.5;
            const tkUtil = tokens[b + 18] > 0.5 || tokens[b + 19] > 0.5 || tokens[b + 20] > 0.5;
            const tkLowAmmo = tokens[b + 21] > 0.5;
            const tkMed = tokens[b + 23] > 0.5;
            let matchedId = -1;
            let ambiguous = false;
            for (let ci = 0; ci < teamAlive.length; ci++) {
              const cand = teamAlive[ci];
              const cid = cand.id | 0;
              if (cid === obsId) continue;
              const dx = tx - (Number(cand.x) || 0);
              const dy = ty - (Number(cand.y) || 0);
              if (dx * dx + dy * dy > ALLY_MATCH_R2) continue;
              const cHp = clamp01(
                (cand.hp !== undefined ? Number(cand.hp) : 100.0) /
                  Math.max(1.0, cand.max_hp !== undefined ? Number(cand.max_hp) : 100.0)
              );
              const cRld = Number(cand.reload_prog || 0) > 0;
              const cFl = (cand.blind_ticks | 0) > 0;
              const cUtil = ((cand.smokes !== undefined ? cand.smokes : 0) | 0) > 0;
              const cLowAmmo = spectatorLowAmmo(cand, rf, magMultQ4);
              const cMed = (cand.role | 0) === ROLE_SMOKER;
              if (
                Math.abs(tkHp - cHp) > 0.02 ||
                tkRld !== cRld ||
                tkFl !== cFl ||
                tkUtil !== cUtil ||
                tkLowAmmo !== cLowAmmo ||
                tkMed !== cMed
              ) {
                continue;
              }
              if (matchedId >= 0) {
                ambiguous = true;
                break;
              }
              matchedId = cid;
            }
            if (matchedId >= 0 && !ambiguous) {
              const ch = tokens[b + 22] > 0.5;
              if (!tok22ById.has(matchedId)) {
                tok22ById.set(matchedId, ch);
              } else {
                const prevVote = tok22ById.get(matchedId);
                if (prevVote !== null && prevVote !== ch) {
                  // Real observers agree on live comms_flags; conflict signals a radio-lag collision.
                  tok22ById.set(matchedId, null);
                }
              }
            }
          }
        }
      }

      for (let i = 0; i < teamAlive.length; i++) {
        const ag = teamAlive[i];
        const aid = ag.id | 0;
        const ax = Number(ag.x) || 0;
        const ay = Number(ag.y) || 0;
        const netKey = String(teamId);
        if (!Object.prototype.hasOwnProperty.call(nets, netKey) && hasSelfObs(obs, aid)) {
          const [sk, sn, spay] = extractStandingFromTokens(obs, aid);
          nets[netKey] = {
            net_busy: obs.selfObs[aid * F.SELF_OBS_DIM + 62] > 0.001,
            standing_kind: sk,
            standing_name: sn,
            standing_payload: spay,
          };
        }
        const isCaller = hasSelfObs(obs, aid) && obs.selfObs[aid * F.SELF_OBS_DIM + 65] > 0.5;
        const hp = ag.hp !== undefined ? Number(ag.hp) : 100.0;
        const maxHp = Math.max(1.0, ag.max_hp !== undefined ? Number(ag.max_hp) : 100.0);
        const smokes = (ag.smokes !== undefined ? ag.smokes : 0) | 0;
        const hasUtility = smokes > 0;
        const smokeReady = hasSelfObs(obs, aid)
          ? obs.selfObs[aid * F.SELF_OBS_DIM + 15] <= 0.0
          : true;
        const tokVote = tok22ById.get(aid);
        const channeling = tokVote !== undefined && tokVote !== null
          ? tokVote
          : derivedChanneling.has(aid);
        allyStatuses.push({
          agent_id: aid,
          x: roundN(ax, 2),
          y: roundN(ay, 2),
          team: teamId,
          hp_norm: roundN(clamp01(hp / maxHp), 3),
          reloading: Number(ag.reload_prog || 0) > 0,
          flashed: ((ag.blind_ticks | 0) > 0),
          low_ammo: spectatorLowAmmo(ag, rf, magMultQ4),
          util_ready: hasUtility && smokeReady,
          is_medic: ((ag.role | 0) === ROLE_SMOKER),
          channeling,
          is_caller: isCaller,
          has_utility: hasUtility,
        });
        if (hasTokenRow(obs, aid)) {
          const maskBase = aid * maxTok;
          const tokRowBase = maskBase * tDim;
          const tokens = obs.tokens;
          const tokenMask = obs.tokenMask;
          for (let k = 0; k < maxTok; k++) {
            if (!tokenMask[maskBase + k] || tokens[tokRowBase + k * tDim + TOK_ENEMY_MEM] <= 0.5) {
              continue;
            }
            const b = tokRowBase + k * tDim;
            const cx = roundN(ax + tokens[b + 6] * 32.0, 2);
            const cy = roundN(ay + tokens[b + 7] * 32.0, 2);
            const cellKey = `${teamId}:${Math.round(cx * 0.5)}:${Math.round(cy * 0.5)}`;
            if (seenMem.has(cellKey)) continue;
            seenMem.add(cellKey);
            sharedContacts.push({
              x: cx,
              y: cy,
              team: teamId,
              age_norm: roundN(clamp01(tokens[b + 15]), 3),
              shared: tokens[b + 13] > 0.5,
            });
          }
        }
      }
    }
  }

  return {
    comms: {
      enabled: true,
      supported: true,
      voice_only: (rf & F.RULES.COMMS_VOICE_ONLY) !== 0,
      honest_human_view: honestHuman,
      events: visEvents,
      stats: honestHuman ? null : (rawStats || null),
      human: humanInfo,
      shared_contacts: sharedContacts,
      ally_statuses: allyStatuses,
      nets,
    },
    radioCallouts: visCallouts,
  };
}

function composeFrame(snap, events, ghosts, commsEvents, commsStats, radioCallouts, obs, prevSnap = null) {
  const supported = isCommsSupported();
  const rf = (snap && snap.rule_flags !== undefined ? snap.rule_flags : session.ruleFlags) >>> 0;
  const commsOn = (rf & F.RULES.TEAM_COMMS) !== 0;
  let commsPayload;
  let outCallouts = [];
  if (!supported) {
    session.lastRawComms = null;
    commsPayload = { enabled: false, supported: false };
  } else if (!commsOn) {
    session.lastRawComms = null;
    commsPayload = { enabled: false, supported: true };
  } else {
    const rawEvents = commsEvents !== undefined
      ? (Array.isArray(commsEvents) ? commsEvents : [])
      : readCommsEventsFromWasm();
    const rawStats = commsStats !== undefined ? commsStats : readCommsStatsFromWasm();
    let rawCallouts;
    if (radioCallouts !== undefined) {
      rawCallouts = Array.isArray(radioCallouts) ? radioCallouts : [];
    } else {
      if (!session.commsCalloutTracker && F && typeof F.CommsCalloutTracker === "function") {
        session.commsCalloutTracker = new F.CommsCalloutTracker();
      }
      rawCallouts = session.commsCalloutTracker
        ? session.commsCalloutTracker.update(snap, rawEvents)
        : [];
    }
    const obsView = obs !== undefined ? obs : readCommsObsIfReady();
    session.lastRawComms = { events: rawEvents, stats: rawStats, callouts: rawCallouts };
    const projected = projectCommsPayload(snap, rawEvents, rawStats, rawCallouts, obsView, prevSnap);
    commsPayload = projected.comms;
    outCallouts = projected.radioCallouts;
  }
  return F.buildFramePayload({
    snap,
    events,
    ghosts,
    radioCallouts: outCallouts,
    comms: commsPayload,
    serverTs: Math.round((nowMs() / 1000) * 10000) / 10000,
    mapVersion: session.mapVersion,
    presetId: session.presetId,
    mapId: session.mapId,
    mapSeed: session.mapSeed,
    humanSeat: session.humanSeat,
    paused: session.paused,
    speed: session.speed,
    blueCtrl: cfg.blueCtrl,
    redCtrl: cfg.redCtrl,
    scoreboard: {
      blue_rounds: session.blueRounds,
      red_rounds: session.redRounds,
      draws: session.draws,
      round_num: session.roundNum,
    },
    coach: getCoachPayload(),
  });
}

function resolveBlueAgentIds(snap) {
  const ids = [];
  const agents = (snap && snap.agents) || [];
  for (let i = 0; i < agents.length; i++) {
    if (agents[i].team === 0) ids.push(agents[i].id);
  }
  return ids;
}

function resolveHumanAgentId(seat, snap) {
  if (!Number.isInteger(seat) || seat < 0) return -1;
  const blueIds = resolveBlueAgentIds(snap || session.prevSnap);
  return seat < blueIds.length ? blueIds[seat] : -1;
}

function clampHumanSeat(seat, snap) {
  // Out-of-range seats return -1 (spectator) to match test_live_client.py contracts
  // while keeping session.humanSeat consistent with resolveHumanAgentId().
  if (!Number.isInteger(seat) || seat < 0) return -1;
  const refSnap = snap || session.prevSnap;
  if (!refSnap || !Array.isArray(refSnap.agents)) return Math.min(11, seat);
  const blueIds = resolveBlueAgentIds(refSnap);
  if (blueIds.length <= 0 || seat >= blueIds.length) return -1;
  return seat;
}

function resetHumanQueues() {
  const h = session.human;
  h.crouch = false;
  h.prone = false;
  h.fireQueued = false;
  h.fireBufferTicks = 0;
  h.slotRequest = -1;
  h.slotRequestTicks = 0;
  h.smokeQueued = false;
  h.pingQueued = false;
  h.reloadQueued = false;
  h.vaultQueued = false;
  h.evadeQueued = false;
  h.swapWeaponQueued = false;
  h.meleeQueued = false;
  h.calloutQueued = 0;
  session.humanPosturePrev = -1;
  session.humanPosturePending = false;
}

function syncHumanSeatInWasm(prevAgentId, nextAgentId) {
  if (!simMod) return;
  let changed = false;
  if (prevAgentId >= 0 && prevAgentId !== nextAgentId) {
    simMod._ts_wasm_set_manual_posture(prevAgentId, 0);
    simMod._ts_wasm_set_human_seat(prevAgentId, 0, 0);
    changed = true;
  }
  if (nextAgentId >= 0 && (session.ruleFlags & F.RULES.TEAM_COMMS) !== 0) {
    simMod._ts_wasm_set_human_seat(nextAgentId, 1, session.humanCallerOptin ? 1 : 0);
    changed = true;
  }
  if (changed && (session.ruleFlags & F.RULES.TEAM_COMMS) !== 0 && typeof simMod._ts_wasm_observe === "function") {
    simMod._ts_wasm_observe();
  }
  session.humanPostureId = nextAgentId;
}

function initSim(presetId, mapId, mapSeed, bumpMap) {
  session.epoch += 1;
  session.presetId = presetId;
  session.mapId = mapId;
  session.mapSeed = mapSeed >>> 0;
  session.ruleFlags = desiredRuleFlags(presetId);
  const rc = simMod._ts_wasm_init(presetId | 0, mapId | 0, session.mapSeed >>> 0, session.ruleFlags >>> 0);
  if (rc !== 0) throw new Error(`ts_wasm_init(${presetId}, ${mapId}, ${mapSeed}) returned ${rc}`);
  syncSlamEnabledInWasm();
  session.mapDim = simMod._ts_wasm_get_map_dim();
  if (bumpMap) session.mapVersion += 1;
  session.tiles = readTilesFromWasm(session.mapDim);
  if (session.ghostTracker) session.ghostTracker.reset();
  if (session.commsCalloutTracker) session.commsCalloutTracker.reset();
  session.lastRawComms = null;
  resetPolicyState(teamPolicies[0], null);
  resetPolicyState(teamPolicies[1], null);
  session.roundEndWallMs = null;
  resetHumanQueues();
  const snap = readSnapshotFromWasm();
  const snapPtr = simMod._ts_wasm_get_snapshot();
  if (snapPtr) {
    session.mapId = F.readSnapMapId(simMod.HEAPU8.subarray(snapPtr, snapPtr + F.SIZEOF_SNAPSHOT), 0);
  }
  session.prevSnap = snap;
  if (session.humanSeat >= 0) {
    session.humanSeat = clampHumanSeat(session.humanSeat, snap);
  }
  syncHumanSeatInWasm(-1, resolveHumanAgentId(session.humanSeat, snap));
  const initCommsStats =
    ((snap.rule_flags & F.RULES.TEAM_COMMS) !== 0 && isCommsSupported())
      ? readCommsStatsFromWasm()
      : null;
  const frame = composeFrame(snap, [], [], [], initCommsStats, []);
  session.latestFrame = frame;
  session.ready = true;
  session.engineError = null;
  session.lastPolicyError = null;
  session.metrics.resets += 1;
  return { snap, frame };
}

function resetRound(newSeed, bumpMap) {
  session.epoch += 1;
  if (newSeed !== undefined) session.mapSeed = newSeed >>> 0;
  // Note: ts_wasm_reset(map_seed) currently re-seeds both map generation and RNG from one seed.
  const rc = simMod._ts_wasm_reset(session.mapSeed >>> 0);
  if (rc !== 0) throw new Error(`ts_wasm_reset returned ${rc}`);
  session.mapDim = simMod._ts_wasm_get_map_dim();
  if (bumpMap) session.mapVersion += 1;
  session.tiles = readTilesFromWasm(session.mapDim);
  if (session.ghostTracker) session.ghostTracker.reset();
  if (session.commsCalloutTracker) session.commsCalloutTracker.reset();
  session.lastRawComms = null;
  resetPolicyState(teamPolicies[0], null);
  resetPolicyState(teamPolicies[1], null);
  session.roundEndWallMs = null;
  resetHumanQueues();
  const snap = readSnapshotFromWasm();
  session.prevSnap = snap;
  if (session.humanSeat >= 0) {
    session.humanSeat = clampHumanSeat(session.humanSeat, snap);
  }
  session.humanPostureId = resolveHumanAgentId(session.humanSeat, snap);
  const resetCommsStats =
    ((snap.rule_flags & F.RULES.TEAM_COMMS) !== 0 && isCommsSupported())
      ? readCommsStatsFromWasm()
      : null;
  const frame = composeFrame(snap, [], [], [], resetCommsStats, []);
  session.latestFrame = frame;
  session.engineError = null;
  session.metrics.resets += 1;
  return { snap, frame };
}

function humanFireBufferSteps(gunReadyCd) {
  const c = gunReadyCd | 0;
  if (c <= 1 || c - 1 > HUMAN_FIRE_BUFFER_TICKS) return 0;
  return c;
}

function humanWantsSlotSwitch(hAgent, ammoCqb) {
  const h = session.human;
  if (h.slotRequest < 0) return false;
  const roundsLeft =
    h.slotRequest === F.SLOT_PRIMARY
      ? (hAgent.primary_mag | 0) + (hAgent.primary_reserve | 0)
      : (hAgent.pistol_mag | 0) + (hAgent.pistol_reserve | 0);
  if (!ammoCqb || h.slotRequestTicks <= 0 || (hAgent.active_slot | 0) === h.slotRequest || roundsLeft <= 0) {
    h.slotRequest = -1;
    h.slotRequestTicks = 0;
    return false;
  }
  h.slotRequestTicks -= 1;
  return (
    (hAgent.draw_cd | 0) === 0 &&
    !hAgent.vaulting &&
    (hAgent.gun_ready_cd | 0) === 0 &&
    (hAgent.evade_ticks | 0) === 0
  );
}

function applyHumanInputToActions(snap, blueIdx, moveArr, aimArr, stanceArr, calloutArr) {
  if (session.humanSeat < 0 || session.humanSeat >= blueIdx.length) return;
  const hId = blueIdx[session.humanSeat];
  const hAgent = snap.agents[hId];
  const h = session.human;
  if (hAgent && hAgent.alive) {
    const desiredPosture = h.prone ? 2 : h.crouch ? 1 : 0;
    if (hId !== session.humanPostureId) {
      session.humanPosturePrev = -1;
      session.humanPostureId = hId;
    }
    const chose = desiredPosture !== session.humanPosturePrev;
    session.humanPosturePrev = desiredPosture;
    if ((hAgent.evade_ticks | 0) > 0) {
      session.humanPosturePending = session.humanPosturePending || chose;
    } else if (hAgent.temp_posture && !(chose || session.humanPosturePending)) {
      // Keep sim-owned post-evade crouch/prone until player explicitly changes posture.
    } else {
      simMod._ts_wasm_set_manual_posture(hId, desiredPosture);
      session.humanPosturePending = false;
    }
    const dynRules = (snap.rule_flags & F.RULES.DYNAMIC_MOVEMENT) !== 0;
    if (h.reloadQueued) simMod._ts_wasm_request_manual_reload(hId);
    if (h.vaultQueued || (h.evadeQueued && !dynRules)) simMod._ts_wasm_request_vault(hId);
    if (h.swapWeaponQueued) simMod._ts_wasm_request_weapon_swap(hId);
    moveArr[hId] = F.clampHumanMoveDir(h.moveDir);
    if (h.hasAim) {
      const targetAim = Math.atan2(h.mouseY - hAgent.y, h.mouseX - hAgent.x);
      aimArr[hId] = F.encodeHumanAimIdx(hAgent.aim, targetAim, snap.rule_flags);
    } else {
      aimArr[hId] = F.AIM_IDX_ZERO;
    }
    if (h.fireQueued && h.fireBufferTicks <= 0) {
      h.fireBufferTicks = humanFireBufferSteps(hAgent.gun_ready_cd | 0);
    }
    const fireBuffered = h.fireBufferTicks > 0;
    if (fireBuffered) h.fireBufferTicks -= 1;
    const ammoCqb = (snap.rule_flags & F.RULES.AMMO_CQB) !== 0;
    const wantSwitch = humanWantsSlotSwitch(hAgent, ammoCqb);
    if (h.evadeQueued && dynRules) stanceArr[hId] = F.ACT_EVADE;
    else if (h.meleeQueued && ammoCqb) stanceArr[hId] = F.ACT_MELEE;
    else if (wantSwitch) stanceArr[hId] = F.ACT_SWITCH_SIDEARM;
    else if (h.smokeQueued) stanceArr[hId] = 3;
    else if (h.pingQueued) stanceArr[hId] = 4;
    else if (h.fire || h.fireQueued || fireBuffered) stanceArr[hId] = 2;
    else if (h.sprint) stanceArr[hId] = 1;
    else stanceArr[hId] = 0;
    if (calloutArr) calloutArr[hId] = h.calloutQueued | 0;
  } else {
    h.fireBufferTicks = 0;
    h.slotRequest = -1;
    h.slotRequestTicks = 0;
  }
  h.smokeQueued = false;
  h.pingQueued = false;
  h.fireQueued = false;
  h.reloadQueued = false;
  h.vaultQueued = false;
  h.evadeQueued = false;
  h.swapWeaponQueued = false;
  h.meleeQueued = false;
  h.calloutQueued = 0;
}

async function stepOnce() {
  if (!session.ready || !simMod || session.inTick) return null;
  session.inTick = true;
  try {
    const tTick0 = nowMs();
    // Hold briefly after round end; NEVER call ts_wasm_step while done == 1
    // (step_env clears event_count/tracer_count/map_dirty/rewards before returning).
    if (session.roundEndWallMs !== null) {
      if (tTick0 - session.roundEndWallMs < cfg.roundEndHoldMs) {
        return null;
      }
      session.roundNum += 1;
      const oldTiles = session.tiles;
      const { frame } = resetRound((session.mapSeed + 1) >>> 0, false);
      let changed = oldTiles.length !== session.tiles.length;
      if (!changed) {
        for (let i = 0; i < oldTiles.length; i++) {
          if (oldTiles[i] !== session.tiles[i]) {
            changed = true;
            break;
          }
        }
      }
      if (changed) {
        session.mapVersion += 1;
        frame.map_version = session.mapVersion;
        post({ type: "map", payload: getMapPayload("round_reset") });
      }
      post({ type: "frame", payload: frame });
      return frame;
    }

    const snapNow = session.prevSnap || readSnapshotFromWasm();
    if (!snapNow || snapNow.done) {
      session.roundEndWallMs = tTick0;
      return null;
    }

    const obs = readObsViews();
    const nAgents = snapNow.n_agents;
    const blueIdx = [];
    const redIdx = [];
    for (let i = 0; i < snapNow.agents.length; i++) {
      if (snapNow.agents[i].team === 0) blueIdx.push(i);
      else redIdx.push(i);
    }

    const moveArr = new Int32Array(F.MAX_AGENTS);
    const aimArr = new Int32Array(F.MAX_AGENTS).fill(F.AIM_IDX_ZERO);
    const stanceArr = new Int32Array(F.MAX_AGENTS);
    const commsOn = (snapNow.rule_flags & F.RULES.TEAM_COMMS) !== 0;
    const calloutArr = commsOn ? new Int32Array(F.MAX_AGENTS) : null;

    const tInfer0 = nowMs();
    // Scripted fallback runs for any team without an ONNX policy.
    if (!teamPolicies[0] || !teamPolicies[1]) {
      const botOut = F.stepFallbackBots(snapNow, obs.navObs, obs.tokens, obs.tokenMask, {
        0: teamPolicies[0] ? null : cfg.blueCtrl,
        1: teamPolicies[1] ? null : cfg.redCtrl,
        maxTokens: F.MAX_TOKENS,
        tokenDim: F.TOKEN_DIM,
        navObsDim: F.NAV_OBS_DIM,
      });
      for (let i = 0; i < nAgents; i++) {
        const team = snapNow.agents[i].team;
        if (!teamPolicies[team]) {
          moveArr[i] = botOut.move[i];
          aimArr[i] = botOut.aim[i];
          stanceArr[i] = botOut.stance[i];
        }
      }
    }
    const tickEpoch = session.epoch;
    if (teamPolicies[0] && blueIdx.length > 0) {
      const ok0 = await runOnnxTeam(teamPolicies[0], 0, blueIdx, snapNow, obs, moveArr, aimArr, stanceArr, calloutArr, tickEpoch);
      if (!ok0 || tickEpoch !== session.epoch) return null;
    }
    if (teamPolicies[1] && redIdx.length > 0) {
      const ok1 = await runOnnxTeam(teamPolicies[1], 1, redIdx, snapNow, obs, moveArr, aimArr, stanceArr, calloutArr, tickEpoch);
      if (!ok1 || tickEpoch !== session.epoch) return null;
    }
    const inferMs = nowMs() - tInfer0;

    applyHumanInputToActions(snapNow, blueIdx, moveArr, aimArr, stanceArr, calloutArr);
    // Keep team-0 ONNX policy's carried prev_act aligned with realized human action:
    // clamp move_dir to 0..8 (without MOVE_EGO_FLAG) and bin 64..244 continuous aim.
    if (teamPolicies[0] && session.humanSeat >= 0 && session.humanSeat < blueIdx.length) {
      const hId = blueIdx[session.humanSeat];
      const pol0 = teamPolicies[0];
      const c0 = pol0.meta.config || {};
      const numAim0 = Number(c0.num_aim_deltas) || 11;
      const numStance0 = Number(c0.num_stance_acts) || 7;
      const hMoveRaw = Math.max(0, Math.min(F.NUM_MOVE_DIRS - 1, moveArr[hId] & 0x7f));
      const hAimBin = F.decodeAimCodeToPolicyIdx(aimArr[hId], numAim0);
      const hStanceBin = Math.max(0, Math.min(numStance0 - 1, stanceArr[hId] | 0));
      const hRow = F.encodePrevAct([hMoveRaw], [hAimBin], [hStanceBin], {
        numAimDeltas: numAim0,
        numStanceActs: numStance0,
      });
      pol0.state.prevAct.set(hRow, session.humanSeat * pol0.state.actDim);
    }

    const tSim0 = nowMs();
    simMod.HEAP32.set(moveArr, simPtrs.move >> 2);
    simMod.HEAP32.set(aimArr, simPtrs.aim >> 2);
    simMod.HEAP32.set(stanceArr, simPtrs.stance >> 2);
    if (calloutArr) simMod.HEAP32.set(calloutArr, simPtrs.callout >> 2);
    const doneFlag = simMod._ts_wasm_step(
      simPtrs.move,
      simPtrs.aim,
      simPtrs.stance,
      calloutArr ? simPtrs.callout : 0
    );
    const curSnap = readSnapshotFromWasm();
    const coreEvents = readEventsFromWasm();
    const simMs = nowMs() - tSim0;

    const tBuild0 = nowMs();
    const prevDoors = snapNow.stats ? snapNow.stats.doors_breached : 0;
    const curDoors = curSnap.stats ? curSnap.stats.doors_breached : 0;
    const doorTileSync = Boolean(curSnap.map_dirty || curDoors > prevDoors);
    const events = F.diffEvents(snapNow, curSnap, coreEvents, {
      includeCoreDoorBreach: !doorTileSync,
    });
    let mapPayload = null;
    if (doorTileSync) {
      const oldTiles = session.tiles;
      const newTiles = readTilesFromWasm(session.mapDim);
      session.tiles = newTiles;
      session.mapVersion += 1;
      for (let idx = 0; idx < Math.min(oldTiles.length, newTiles.length); idx++) {
        if (oldTiles[idx] === 8 && newTiles[idx] !== 8) {
          events.push({
            kind: "door_breach",
            x: (idx % session.mapDim) + 0.5,
            y: Math.floor(idx / session.mapDim) + 0.5,
          });
        }
      }
      mapPayload = getMapPayload("door_breach");
    }
    if ((doneFlag || curSnap.done) && session.roundEndWallMs === null) {
      // Engine-keyed winner (0=team 0/displayed Red, 1=team 1/displayed Blue);
      // matches viewer/server.py:6936-6941 so hud_state.js cross-pairing displays the right side.
      if (curSnap.winner === 0) session.blueRounds += 1;
      else if (curSnap.winner === 1) session.redRounds += 1;
      else session.draws += 1;
      session.roundEndWallMs = nowMs();
    }
    const ghosts = session.ghostTracker
      ? session.ghostTracker.update(curSnap, session.tiles, { 0: true, 1: true }, session.mapDim, session.mapDim)
      : [];
    const commsReady = ((curSnap.rule_flags & F.RULES.TEAM_COMMS) !== 0) && isCommsSupported();
    const commsEvents = commsReady ? readCommsEventsFromWasm() : [];
    const commsStats = commsReady ? readCommsStatsFromWasm() : null;
    const radioCallouts = commsReady && session.commsCalloutTracker
      ? session.commsCalloutTracker.update(curSnap, commsEvents)
      : [];
    const postObs = commsReady ? readCommsObsIfReady() : undefined;
    const frame = composeFrame(curSnap, events, ghosts, commsEvents, commsStats, radioCallouts, postObs, session.prevSnap);
    session.prevSnap = curSnap;
    session.latestFrame = frame;
    const buildMs = nowMs() - tBuild0;
    const tickMs = nowMs() - tTick0;

    const m = session.metrics;
    m.ticks += 1;
    m.simMsLast = simMs;
    m.inferMsLast = inferMs;
    m.buildMsLast = buildMs;
    m.tickMsLast = tickMs;
    m.simMsSum += simMs;
    m.inferMsSum += inferMs;
    m.buildMsSum += buildMs;
    m.tickMsSum += tickMs;
    session.lastTickWallMs = nowMs();

    if (mapPayload) post({ type: "map", payload: mapPayload });
    post({ type: "frame", payload: frame });
    if (m.ticks % 20 === 0) {
      post({ type: "metrics", payload: getMetricsPayload() });
    }
    return frame;
  } finally {
    session.inTick = false;
  }
}

function getMetricsPayload() {
  const m = session.metrics;
  const n = Math.max(1, m.ticks);
  return {
    ticks: m.ticks,
    resets: m.resets,
    wasmLoadedUrl,
    policyBackend: {
      0: teamPolicies[0] ? `onnx:${teamPolicies[0].ep}` : "bot",
      1: teamPolicies[1] ? `onnx:${teamPolicies[1].ep}` : "bot",
    },
    simMsMean: m.simMsSum / n,
    inferMsMean: m.inferMsSum / n,
    buildMsMean: m.buildMsSum / n,
    tickMsMean: m.tickMsSum / n,
    simMsLast: m.simMsLast,
    inferMsLast: m.inferMsLast,
    buildMsLast: m.buildMsLast,
    tickMsLast: m.tickMsLast,
    effectiveHz: m.tickMsSum > 0 ? (m.ticks * 1000) / m.tickMsSum : 0,
    policyErrors: m.policyErrors,
    lastPolicyError: session.lastPolicyError,
  };
}

function startLoop() {
  stopLoop();
  if (session.paused || !session.ready) return;
  const intervalMs = Math.max(5, Math.round(1000 / Math.max(1, F.POLICY_HZ * session.speed)));
  session.timer = setInterval(() => {
    if (session.paused || session.inTick || session.tickQueued) return;
    session.tickQueued = true;
    enqueueOp(() => {
      if (session.paused || session.inTick) return null;
      return stepOnce();
    })
      .catch((err) => {
        session.metrics.policyErrors += 1;
        session.lastPolicyError = String((err && err.message) || err);
        post({ type: "error", error: session.lastPolicyError });
        stopLoop();
      })
      .finally(() => {
        session.tickQueued = false;
      });
  }, intervalMs);
}

function stopLoop() {
  if (session.timer !== null) {
    clearInterval(session.timer);
    session.timer = null;
  }
}

function applyControl(body) {
  let mapChanged = false;
  let needReinit = false;
  let needReset = false;
  if (body.reset_scores) {
    session.blueRounds = 0;
    session.redRounds = 0;
    session.draws = 0;
    session.roundNum = 1;
  }
  if (typeof body.paused === "boolean") {
    session.paused = body.paused;
    if (session.paused) stopLoop();
    else if (cfg.autoPlay) startLoop();
  }
  if (typeof body.speed === "number" && Number.isFinite(body.speed)) {
    session.speed = Math.max(0.25, Math.min(2.0, body.speed));
    if (!session.paused && cfg.autoPlay) startLoop();
  }
  if (Number.isInteger(body.preset_id) && F.PRESETS[body.preset_id] && body.preset_id !== session.presetId) {
    session.presetId = body.preset_id;
    needReinit = true;
    mapChanged = true;
  }
  if (Number.isInteger(body.map_id)) {
    let mid = body.map_id;
    const totalMaps = Object.keys(F.MAPS).length || 20;
    if (mid === -1) mid = (session.mapId + 1) % totalMaps;
    if (F.MAPS[mid] && mid !== session.mapId) {
      session.mapId = mid;
      needReinit = true;
      mapChanged = true;
    }
  }
  if (Number.isInteger(body.map_seed)) {
    let seed = body.map_seed;
    if (seed < 0) seed = Math.floor(Math.random() * 999999) + 1;
    seed = seed >>> 0;
    if (seed !== session.mapSeed) {
      session.mapSeed = seed;
      needReinit = true;
      mapChanged = true;
    }
  }
  if (typeof body.blue_ctrl === "string" && validBotLabel(body.blue_ctrl, "") && !teamPolicies[0]) {
    session.blueBotLabel = body.blue_ctrl;
    cfg.blueCtrl = body.blue_ctrl;
  }
  if (typeof body.red_ctrl === "string" && validBotLabel(body.red_ctrl, "") && !teamPolicies[1]) {
    session.redBotLabel = body.red_ctrl;
    cfg.redCtrl = body.red_ctrl;
  }
  if (typeof body.team_comms === "boolean") {
    session.teamCommsOverride = body.team_comms;
    needReinit = true;
  }
  if (typeof body.comms_voice_only === "boolean") {
    session.commsVoiceOnly = body.comms_voice_only;
    needReinit = true;
  }
  let humanSeatChanged = false;
  let humanOptinChanged = false;
  if (typeof body.human_caller_optin === "boolean" && body.human_caller_optin !== session.humanCallerOptin) {
    session.humanCallerOptin = body.human_caller_optin;
    humanOptinChanged = true;
  }
  if (Number.isInteger(body.human_seat)) {
    const prevSeat = session.humanSeat;
    const prevAgentId = resolveHumanAgentId(prevSeat, session.prevSnap);
    session.humanSeat = clampHumanSeat(body.human_seat, session.prevSnap);
    if (prevSeat !== session.humanSeat) {
      humanSeatChanged = true;
      resetHumanQueues();
    }
    const nextAgentId = resolveHumanAgentId(session.humanSeat, session.prevSnap);
    if (session.humanSeat >= 0 && (session.ruleFlags & F.RULES.HUMAN_CONT_AIM) === 0) {
      needReinit = true;
    } else if (humanSeatChanged || humanOptinChanged) {
      syncHumanSeatInWasm(prevAgentId, nextAgentId);
    }
    if (humanSeatChanged && session.humanSeat >= 0 && session.paused) {
      session.paused = false;
      if (cfg.autoPlay) startLoop();
    }
  } else if (humanOptinChanged && session.humanSeat >= 0) {
    const curAgentId = resolveHumanAgentId(session.humanSeat, session.prevSnap);
    syncHumanSeatInWasm(-1, curAgentId);
  }
  if (body.reset) needReset = true;

  if (needReinit) {
    initSim(session.presetId, session.mapId, session.mapSeed, true);
  } else if (needReset) {
    resetRound(session.mapSeed, true);
    mapChanged = true;
  }
  const st = getStatePayload();
  const mp = mapChanged ? getMapPayload(needReinit ? "control" : "reset") : null;
  if (mp) post({ type: "map", payload: mp });
  post({ type: "state", payload: { type: "state", state: st } });
  const humanViewChanged = humanSeatChanged || (humanOptinChanged && session.humanSeat >= 0);
  if ((needReinit || needReset || humanViewChanged) && session.latestFrame) {
    if (humanViewChanged && !needReinit && !needReset) {
      const prevF = session.latestFrame;
      let nextComms = prevF.comms;
      let nextCallouts = prevF.radio_callouts;
      if (isCommsSupported() && prevF.comms && prevF.comms.enabled && session.lastRawComms) {
        const projected = projectCommsPayload(
          session.prevSnap,
          session.lastRawComms.events,
          session.lastRawComms.stats,
          session.lastRawComms.callouts,
          readCommsObsIfReady()
        );
        nextComms = projected.comms;
        nextCallouts = projected.radioCallouts;
      }
      session.latestFrame = {
        ...prevF,
        human_seat: session.humanSeat,
        paused: session.paused,
        comms: nextComms,
        radio_callouts: nextCallouts,
      };
    }
    post({ type: "frame", payload: session.latestFrame });
  }
  return { ok: true, type: "state", state: st, map_changed: mapChanged, map: mp || undefined };
}

function applyHumanInput(body) {
  if (!body || typeof body !== "object") return;
  const h = session.human;
  if (Number.isInteger(body.move_dir)) {
    h.moveDir = F ? F.clampHumanMoveDir(body.move_dir) : (() => {
      if (body.move_dir < 0 || body.move_dir > 0xff) return 0;
      const egoBit = (body.move_dir & 0x80) !== 0 ? 0x80 : 0;
      const d = Math.max(0, Math.min(8, body.move_dir & 0x7f));
      return d > 0 ? (d | egoBit) : 0;
    })();
  }
  if (typeof body.mouse_x === "number" && Number.isFinite(body.mouse_x)) {
    h.mouseX = body.mouse_x;
    h.hasAim = true;
  }
  if (typeof body.mouse_y === "number" && Number.isFinite(body.mouse_y)) {
    h.mouseY = body.mouse_y;
    h.hasAim = true;
  }
  if (typeof body.sprint === "boolean") h.sprint = body.sprint;
  if (typeof body.crouch === "boolean") h.crouch = body.crouch;
  if (typeof body.prone === "boolean") h.prone = body.prone;
  if (typeof body.fire === "boolean") h.fire = body.fire;
  if (body.fire_tap) h.fireQueued = true;
  if (body.smoke) h.smokeQueued = true;
  if (body.ping) h.pingQueued = true;
  if (body.reload) h.reloadQueued = true;
  if (body.vault) h.vaultQueued = true;
  if (body.evade) h.evadeQueued = true;
  if (body.swap_weapon) h.swapWeaponQueued = true;
  if (body.melee) h.meleeQueued = true;
  if (F && (body.slot === F.SLOT_PRIMARY || body.slot === F.SLOT_PISTOL)) {
    h.slotRequest = body.slot;
    h.slotRequestTicks = HUMAN_SLOT_REQUEST_TICKS;
  }
  if (typeof body.caller_optin === "boolean" && body.caller_optin !== session.humanCallerOptin) {
    session.humanCallerOptin = body.caller_optin;
    if (session.humanSeat >= 0) {
      syncHumanSeatInWasm(-1, resolveHumanAgentId(session.humanSeat, session.prevSnap));
    }
  }
  if (F && Number.isInteger(body.callout) && body.callout >= 0 && body.callout < F.NUM_CALLOUT_ACTS) {
    h.calloutQueued = body.callout;
  }
}

self.onmessage = (ev) => {
  const msg = ev.data;
  if (!msg || typeof msg !== "object") return;
  const id = msg.id;
  // Fast-path input/metrics messages bypass the serialized op queue.
  if (msg.type === "human_input") {
    applyHumanInput(msg.body || {});
    if (id !== undefined) post({ type: "reply", id, ok: true, result: { ok: true } });
    return;
  }
  if (msg.type === "metrics") {
    post({ type: "reply", id, ok: true, result: getMetricsPayload() });
    return;
  }
  enqueueOp(async () => {
    try {
      if (msg.type === "init") {
        cfg = { ...cfg, ...(msg.config || {}) };
        ensureFrameBuilder(cfg.frameBuilderUrl);
        session.blueBotLabel = validBotLabel(cfg.blueCtrl, "tactical");
        session.redBotLabel = validBotLabel(cfg.redCtrl, "tactical");
        cfg.blueCtrl = session.blueBotLabel;
        cfg.redCtrl = session.redBotLabel;
        await ensureSimWasm();
        const initPolicyErrors = [];
        for (const [teamIdx, pCfg] of [[0, msg.config && msg.config.bluePolicy], [1, msg.config && msg.config.redPolicy]]) {
          if (!pCfg) continue;
          try {
            await loadTeamPolicy(teamIdx, pCfg);
          } catch (err) {
            teamPolicies[teamIdx] = null;
            const errMsg = `Team ${teamIdx} policy load failed (falling back to scripted bot): ${String((err && err.message) || err)}`;
            initPolicyErrors.push(errMsg);
            post({ type: "error", error: errMsg });
          }
        }
        session.paused = Boolean(msg.config && msg.config.paused);
        initSim(cfg.presetId, cfg.mapId, cfg.mapSeed, false);
        if (initPolicyErrors.length > 0) {
          // Restore after initSim() (which resets lastPolicyError) so the UI still surfaces the fallback reason.
          session.lastPolicyError = initPolicyErrors.join("; ");
        }
        const state = getStatePayload();
        const map = getMapPayload("init");
        post({ type: "map", payload: map });
        post({ type: "state", payload: { type: "state", state } });
        post({ type: "frame", payload: session.latestFrame });
        post({ type: "reply", id, ok: true, result: { state, map, frame: session.latestFrame, metrics: getMetricsPayload() } });
        if (cfg.autoPlay && !session.paused) startLoop();
      } else if (msg.type === "control") {
        const result = applyControl(msg.body || {});
        post({ type: "reply", id, ok: true, result });
      } else if (msg.type === "coach") {
        const body = msg.body || {};
        const team = body.team === 1 ? 1 : 0;
        const clean = body.reset ? "" : String(body.directive || "").trim().slice(0, 256);
        if (team === 0) session.blueDirective = clean;
        else session.redDirective = clean;
        const coach = getCoachPayload();
        post({ type: "coach", payload: { type: "coach", coach } });
        post({ type: "reply", id, ok: true, result: { ok: true, coach, state: getStatePayload() } });
      } else if (msg.type === "set_policy") {
        const team = msg.team === 1 ? 1 : 0;
        const info = await loadTeamPolicy(team, msg.config || null);
        // Re-init so policy checkpoint's exact rule_flags apply (preserves human_seat).
        initSim(session.presetId, session.mapId, session.mapSeed, true);
        const state = getStatePayload();
        const map = getMapPayload("policy");
        post({ type: "map", payload: map });
        post({ type: "state", payload: { type: "state", state } });
        post({ type: "frame", payload: session.latestFrame });
        if (cfg.autoPlay && !session.paused && session.timer === null) startLoop();
        post({ type: "reply", id, ok: true, result: { ok: true, policy: info, state, map } });
      } else if (msg.type === "step") {
        const count = Math.max(1, Math.min(2000, Number(msg.count) || 1));
        let lastFrame = null;
        for (let i = 0; i < count; i++) {
          lastFrame = await stepOnce();
        }
        post({ type: "reply", id, ok: true, result: { frame: lastFrame, metrics: getMetricsPayload() } });
      } else if (msg.type === "pause") {
        session.paused = Boolean(msg.paused);
        if (session.paused) stopLoop();
        else if (cfg.autoPlay) startLoop();
        post({ type: "state", payload: { type: "state", state: getStatePayload() } });
        if (id !== undefined) post({ type: "reply", id, ok: true, result: getStatePayload() });
      } else if (msg.type === "stop") {
        stopLoop();
        if (id !== undefined) post({ type: "reply", id, ok: true, result: { ok: true } });
      }
    } catch (err) {
      const errMsg = String((err && err.message) || err);
      session.engineError = errMsg;
      session.metrics.policyErrors += 1;
      session.lastPolicyError = errMsg;
      post({ type: "error", error: errMsg });
      if (id !== undefined) post({ type: "reply", id, ok: false, error: errMsg });
    }
  });
};
