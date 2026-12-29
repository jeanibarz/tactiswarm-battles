/**
 * Browser & Node.js evaluator for the heuristic TactiSwarm win-probability model.
 *
 * Evaluates the exact same `win_prob_model.json` coefficient file produced by
 * `tools/train_win_prob.py` and consumed by `src/broadcast/win_prob.py`.
 * Zero ML runtime in the browser.
 *
 * Team polarity follows broadcast / call-sign conventions:
 *   - engine team 0 -> "red" (T-Attack, plants bomb), target y = 1
 *   - engine team 1 -> "blue" (CT-Defend, defuses bomb), target y = 0
 *   - Output `wpRed` is P(Red wins | frame state) in [0, 1].
 */

export const WIN_PROB_SCHEMA_VERSION = 1;
export const WIN_PROB_SCHEMA_ID = "tactiswarm.broadcast.win_prob.v1";
export const TICK_HZ = 20;
export const DEFAULT_MAX_TICKS = 700;
export const DEFAULT_DEFUSE_TICKS = 180;
export const MAP_NORM_M = 64.0;
export const SUPPRESSION_THRESHOLD = 0.20;

export const FEATURE_NAMES = Object.freeze([
  "alive_diff",
  "eff_hp_ratio",
  "utility_diff",
  "armed",
  "fuse_defuse_margin",
  "defuse_no_time",
  "defuse_prog_armed",
  "nearest_def_dist",
  "blinded_diff",
  "suppressed_diff",
  "time_left_unarmed",
  "armed_x_alive_diff",
  "armed_x_eff_hp_ratio",
]);

export const DEFAULT_WIN_PROB_MODEL_URL = new URL("./win_prob_model.json", import.meta.url).href;

function clamp(val, lo, hi) {
  const n = Number(val);
  if (Number.isNaN(n) || n < lo) return lo;
  if (n > hi) return hi;
  return n;
}

function sigmoid(z) {
  if (z >= 0) {
    const ez = Math.exp(-z);
    return 1.0 / (1.0 + ez);
  }
  const ez = Math.exp(z);
  return ez / (1.0 + ez);
}

function safeNum(val, fallback = 0.0) {
  if (typeof val === "boolean" || val === null || val === undefined) return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function safeInt(val, fallback = 0) {
  if (typeof val === "boolean" || val === null || val === undefined) return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function safePosNum(val) {
  if (typeof val === "boolean" || val === null || val === undefined) return null;
  const n = Number(val);
  return Number.isFinite(n) && n > 0.0 ? n : null;
}

function siteCoords(armedSite, frame, initMap) {
  const key = armedSite === 1 ? "site_a" : armedSite === 2 ? "site_b" : null;
  if (!key) return null;
  let raw = frame && Array.isArray(frame[key]) && frame[key].length >= 2 ? frame[key] : null;
  if (!raw && initMap && Array.isArray(initMap[key]) && initMap[key].length >= 2) {
    raw = initMap[key];
  }
  if (!raw) return null;
  const sx = safeNum(raw[0], NaN);
  const sy = safeNum(raw[1], NaN);
  const sr = raw.length >= 3 ? safeNum(raw[2], 5.0) : 5.0;
  if (!Number.isFinite(sx) || !Number.isFinite(sy)) return null;
  return [sx, sy, Math.max(0.0, sr)];
}

/**
 * Extract raw team & objective aggregates from a viewer/replay frame object.
 * Matches `src/broadcast/win_prob.py:extract_state_summary` identically.
 */
export function extractStateSummary(frame, initMap = null, tickHz = null) {
  const f = frame && typeof frame === "object" ? frame : {};
  const agents = Array.isArray(f.agents) ? f.agents : [];
  const rawTs = safeInt(f.team_size, 0);
  const teamSize = rawTs > 0 ? rawTs : Math.max(1, Math.floor(agents.length / 2));

  let redAlive = 0;
  let blueAlive = 0;
  let redEffHp = 0.0;
  let blueEffHp = 0.0;
  let redMaxEffHp = 0.0;
  let blueMaxEffHp = 0.0;
  let redAmmo = 0;
  let blueAmmo = 0;
  let redMaxAmmo = 0;
  let blueMaxAmmo = 0;
  let redUtil = 0;
  let blueUtil = 0;
  let redBlinded = 0;
  let blueBlinded = 0;
  let redSuppressed = 0;
  let blueSuppressed = 0;

  const armedSite = safeInt(f.armed_site, 0);
  const armed = armedSite === 1 || armedSite === 2;
  const siteXyz = armed ? siteCoords(armedSite, f, initMap) : null;
  let nearestDefDistM = null;

  for (let i = 0; i < agents.length; i++) {
    const ag = agents[i];
    if (!ag || typeof ag !== "object") continue;
    const team = safeInt(ag.team, -1);
    if (team !== 0 && team !== 1) continue;

    const maxHp = Math.max(0.0, safeNum(ag.max_hp, 100.0));
    const maxArmor = Math.max(0.0, safeNum(ag.max_armor, 0.0));
    const maxShield = Math.max(0.0, safeNum(ag.max_shield_hp, 0.0));
    const maxAmmo = Math.max(0, safeInt(ag.max_ammo, 0));
    if (team === 0) {
      redMaxEffHp += maxHp + maxArmor + maxShield;
      redMaxAmmo += maxAmmo;
    } else {
      blueMaxEffHp += maxHp + maxArmor + maxShield;
      blueMaxAmmo += maxAmmo;
    }

    if (!ag.alive) continue;

    const hp = Math.max(0.0, safeNum(ag.hp, 0.0));
    const armor = Math.max(0.0, safeNum(ag.armor, 0.0));
    const shield = Math.max(0.0, safeNum(ag.shield_hp, 0.0));
    const effHp = hp + armor + shield;
    const ammo = Math.max(0, safeInt(ag.ammo, 0));
    const util = Math.max(0, safeInt(ag.smokes, 0));
    const blinded = safeInt(ag.blind_ticks, 0) > 0;
    const suppressed = safeNum(ag.suppression, 0.0) >= SUPPRESSION_THRESHOLD;

    if (team === 0) {
      redAlive += 1;
      redEffHp += effHp;
      redAmmo += ammo;
      redUtil += util;
      if (blinded) redBlinded += 1;
      if (suppressed) redSuppressed += 1;
    } else {
      blueAlive += 1;
      blueEffHp += effHp;
      blueAmmo += ammo;
      blueUtil += util;
      if (blinded) blueBlinded += 1;
      if (suppressed) blueSuppressed += 1;
      if (siteXyz) {
        const ax = safeNum(ag.x, 0.0);
        const ay = safeNum(ag.y, 0.0);
        const dist = Math.hypot(ax - siteXyz[0], ay - siteXyz[1]);
        if (nearestDefDistM === null || dist < nearestDefDistM) {
          nearestDefDistM = dist;
        }
      }
    }
  }

  const tick = Math.max(0, safeInt(f.tick, 0));
  const maxTicks = Math.max(1, safeInt(f.max_ticks, DEFAULT_MAX_TICKS));
  const defuseTicks = Math.max(1, safeInt(f.defuse_ticks, DEFAULT_DEFUSE_TICKS));
  const defuseProg = clamp(safeNum(f.defuse_prog, 0.0), 0.0, 1.0);
  const fuseRemaining = Math.max(0, safeInt(f.fuse_remaining, 0));

  const effHz =
    safePosNum(tickHz) ??
    safePosNum(f.tick_hz) ??
    (initMap && typeof initMap === "object" ? safePosNum(initMap.tick_hz) : null) ??
    TICK_HZ;
  const fuseRemainingS = fuseRemaining / effHz;
  const defuseTotalS = defuseTicks / effHz;
  const defuseRemainingS = Math.max(0.0, (1.0 - defuseProg) * defuseTotalS);
  const defuseMarginS = armed ? fuseRemainingS - defuseRemainingS : null;

  const done = Boolean(f.done);
  const winner = f.winner !== null && f.winner !== undefined ? safeInt(f.winner, -1) : -1;

  return {
    tick,
    max_ticks: maxTicks,
    team_size: teamSize,
    done,
    winner,
    armed_site: armed ? armedSite : 0,
    armed,
    fuse_remaining_s: fuseRemainingS,
    defuse_total_s: defuseTotalS,
    defuse_prog: defuseProg,
    defuse_remaining_s: defuseRemainingS,
    defuse_margin_s: defuseMarginS,
    nearest_def_dist_m: nearestDefDistM,
    red_alive: redAlive,
    blue_alive: blueAlive,
    red_eff_hp: redEffHp,
    blue_eff_hp: blueEffHp,
    red_max_eff_hp: redMaxEffHp,
    blue_max_eff_hp: blueMaxEffHp,
    red_ammo: redAmmo,
    blue_ammo: blueAmmo,
    red_max_ammo: redMaxAmmo,
    blue_max_ammo: blueMaxAmmo,
    red_util: redUtil,
    blue_util: blueUtil,
    red_blinded: redBlinded,
    blue_blinded: blueBlinded,
    red_suppressed: redSuppressed,
    blue_suppressed: blueSuppressed,
  };
}

/**
 * Convert a state summary into the fixed ordered 13-feature vector.
 * Matches `src/broadcast/win_prob.py:extract_features_from_summary` identically.
 */
export function extractFeaturesFromSummary(summary) {
  const ts = Math.max(1, Number(summary.team_size) || 1);
  const aliveDiff = (Number(summary.red_alive) - Number(summary.blue_alive)) / ts;

  const redHp = Number(summary.red_eff_hp) || 0.0;
  const blueHp = Number(summary.blue_eff_hp) || 0.0;
  const totHp = redHp + blueHp;
  const effHpRatio = totHp > 0.0 ? redHp / totHp - 0.5 : 0.0;

  const utilityDiff = (Number(summary.red_util) - Number(summary.blue_util)) / (2.0 * ts);

  const armed = summary.armed ? 1.0 : 0.0;
  let fuseDefuseMargin = 0.0;
  let defuseNoTime = 0.0;
  let defuseProgArmed = 0.0;
  let nearestDefDist = 0.0;

  if (armed > 0.5) {
    const defuseTotalS = Math.max(1.0, Number(summary.defuse_total_s) || 1.0);
    const fuseS = Number(summary.fuse_remaining_s) || 0.0;
    const defRemS = Number(summary.defuse_remaining_s) || 0.0;
    fuseDefuseMargin = clamp((fuseS - defRemS) / defuseTotalS, -2.0, 2.0);
    defuseNoTime = fuseS < defRemS ? 1.0 : 0.0;
    defuseProgArmed = clamp(Number(summary.defuse_prog) || 0.0, 0.0, 1.0);
    const nd = summary.nearest_def_dist_m;
    if (nd !== null && nd !== undefined && Number.isFinite(Number(nd))) {
      nearestDefDist = clamp(Number(nd) / MAP_NORM_M, 0.0, 1.5);
    } else {
      nearestDefDist = 1.0;
    }
  }

  const blindedDiff = (Number(summary.blue_blinded) - Number(summary.red_blinded)) / ts;
  const suppressedDiff = (Number(summary.blue_suppressed) - Number(summary.red_suppressed)) / ts;

  const tick = Number(summary.tick) || 0.0;
  const maxTicks = Math.max(1.0, Number(summary.max_ticks) || DEFAULT_MAX_TICKS);
  const timeLeft = clamp((maxTicks - tick) / maxTicks, 0.0, 1.0);
  const timeLeftUnarmed = (1.0 - armed) * timeLeft;

  const armedXAliveDiff = armed * aliveDiff;
  const armedXEffHpRatio = armed * effHpRatio;

  return [
    aliveDiff,
    effHpRatio,
    utilityDiff,
    armed,
    fuseDefuseMargin,
    defuseNoTime,
    defuseProgArmed,
    nearestDefDist,
    blindedDiff,
    suppressedDiff,
    timeLeftUnarmed,
    armedXAliveDiff,
    armedXEffHpRatio,
  ];
}

export function extractFeaturesFromFrame(frame, initMap = null, tickHz = null) {
  return extractFeaturesFromSummary(extractStateSummary(frame, initMap, tickHz));
}

export function validateModelSpec(model) {
  if (!model || typeof model !== "object" || Array.isArray(model)) {
    throw new TypeError("win-probability model must be an object");
  }
  if (model.schema_version !== WIN_PROB_SCHEMA_VERSION) {
    throw new RangeError(`unsupported win_prob schema_version: ${String(model.schema_version)}`);
  }
  if (model.schema_id !== WIN_PROB_SCHEMA_ID) {
    throw new RangeError(`unexpected win_prob schema_id: ${String(model.schema_id)}`);
  }
  if (
    !Array.isArray(model.feature_names) ||
    model.feature_names.length !== FEATURE_NAMES.length ||
    !model.feature_names.every((n, idx) => n === FEATURE_NAMES[idx])
  ) {
    throw new RangeError("win_prob feature_names mismatch");
  }
  if (!Array.isArray(model.weights) || model.weights.length !== FEATURE_NAMES.length) {
    throw new RangeError("win_prob weights length mismatch");
  }
  for (const w of model.weights) {
    if (typeof w !== "number" || !Number.isFinite(w)) {
      throw new RangeError(`non-finite weight: ${String(w)}`);
    }
  }
  if (typeof model.intercept !== "number" || !Number.isFinite(model.intercept)) {
    throw new RangeError(`non-finite intercept: ${String(model.intercept)}`);
  }
  if (model.calibration !== undefined && model.calibration !== null) {
    const cal = model.calibration;
    if (typeof cal !== "object" || Array.isArray(cal)) {
      throw new TypeError("win_prob calibration must be an object");
    }
    const method = cal.method || "none";
    if (method !== "none" && method !== "platt" && method !== "isotonic") {
      throw new RangeError(`unsupported calibration method: ${String(method)}`);
    }
    if (method === "platt") {
      for (const k of ["a", "b"]) {
        if (Object.prototype.hasOwnProperty.call(cal, k) && (typeof cal[k] !== "number" || !Number.isFinite(cal[k]))) {
          throw new RangeError(`non-finite platt calibration ${k}: ${String(cal[k])}`);
        }
      }
    }
    if (method === "isotonic") {
      if (
        !Array.isArray(cal.knots_x) ||
        !Array.isArray(cal.knots_y) ||
        cal.knots_x.length < 2 ||
        cal.knots_x.length !== cal.knots_y.length
      ) {
        throw new RangeError("isotonic calibration requires matching knots_x/knots_y arrays");
      }
      for (const v of cal.knots_x) {
        if (typeof v !== "number" || !Number.isFinite(v)) {
          throw new RangeError(`non-finite isotonic knots_x value: ${String(v)}`);
        }
      }
      for (const v of cal.knots_y) {
        if (typeof v !== "number" || !Number.isFinite(v)) {
          throw new RangeError(`non-finite isotonic knots_y value: ${String(v)}`);
        }
      }
    }
  }
  if (model.prob_clip !== undefined && model.prob_clip !== null) {
    if (!Array.isArray(model.prob_clip) || model.prob_clip.length !== 2) {
      throw new RangeError("win_prob prob_clip must be a 2-element [lo, hi] array");
    }
    const [lo, hi] = model.prob_clip;
    if (
      typeof lo !== "number" ||
      typeof hi !== "number" ||
      !Number.isFinite(lo) ||
      !Number.isFinite(hi) ||
      lo < 0.0 ||
      hi > 1.0 ||
      lo > hi
    ) {
      throw new RangeError(`invalid win_prob prob_clip: ${String(model.prob_clip)}`);
    }
  }
  return model;
}

function applyIsotonic(p, knotsX, knotsY) {
  if (p <= knotsX[0]) return knotsY[0];
  const last = knotsX.length - 1;
  if (p >= knotsX[last]) return knotsY[last];
  let lo = 0;
  let hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (knotsX[mid] <= p) lo = mid;
    else hi = mid;
  }
  const x0 = knotsX[lo];
  const x1 = knotsX[hi];
  const y0 = knotsY[lo];
  const y1 = knotsY[hi];
  if (x1 <= x0) return 0.5 * (y0 + y1);
  const t = (p - x0) / (x1 - x0);
  return y0 + t * (y1 - y0);
}

/**
 * Evaluate P(Red wins) on a raw 13-feature vector.
 * Matches `src/broadcast/win_prob.py:predict_from_features` identically.
 */
export function predictFromFeatures(features, model) {
  if (!model || !Array.isArray(model.weights)) {
    throw new TypeError("predictFromFeatures requires a validated model");
  }
  if (!Array.isArray(features) || features.length !== model.weights.length) {
    throw new RangeError(`expected ${model.weights.length} features`);
  }
  let z = Number(model.intercept);
  for (let i = 0; i < model.weights.length; i++) {
    z += Number(model.weights[i]) * Number(features[i]);
  }
  const cal = model.calibration || {};
  const method = cal.method || "none";
  let p;
  if (method === "platt") {
    const a = Number.isFinite(Number(cal.a)) ? Number(cal.a) : 1.0;
    const b = Number.isFinite(Number(cal.b)) ? Number(cal.b) : 0.0;
    p = sigmoid(a * z + b);
  } else if (method === "isotonic") {
    p = applyIsotonic(sigmoid(z), cal.knots_x, cal.knots_y);
  } else {
    p = sigmoid(z);
  }
  const clip = Array.isArray(model.prob_clip) && model.prob_clip.length === 2 ? model.prob_clip : [0.005, 0.995];
  return clamp(p, Number(clip[0]), Number(clip[1]));
}

/**
 * Evaluate heuristic P(Red wins) for a single simulation/replay frame.
 */
export function predictFrameWinProb(frame, { initMap = null, model = null, tickHz = null } = {}) {
  const summary = extractStateSummary(frame, initMap, tickHz);
  if (summary.done) {
    if (summary.winner === 0) return 1.0;
    if (summary.winner === 1) return 0.0;
    return 0.5;
  }
  if (summary.red_alive === 0 && summary.blue_alive === 0) return summary.armed ? 1.0 : 0.5;
  if (summary.blue_alive === 0 && summary.red_alive > 0) return 1.0;
  if (summary.red_alive === 0 && summary.blue_alive > 0 && !summary.armed) return 0.0;
  if (!model) return 0.5;
  const feats = extractFeaturesFromSummary(summary);
  return predictFromFeatures(feats, model);
}

/**
 * Compute sorted `[{ tick, wp_heur }]` series for a round's frames.
 */
export function evaluateFramesWinProb(frames, { initMap = null, model = null, tickHz = null } = {}) {
  if (!Array.isArray(frames) || frames.length === 0) return [];
  const out = [];
  for (let i = 0; i < frames.length; i++) {
    const raw = frames[i];
    const fr = raw && typeof raw === "object" && raw.frame ? raw.frame : raw;
    if (!fr || typeof fr !== "object") continue;
    const tick = safeInt(fr.tick, 0);
    const wp = Math.round(predictFrameWinProb(fr, { initMap, model, tickHz }) * 1e6) / 1e6;
    if (out.length > 0 && out[out.length - 1].tick === tick) {
      out[out.length - 1] = { tick, wp_heur: wp };
    } else {
      out.push({ tick, wp_heur: wp });
    }
  }
  return out;
}

/**
 * Fetch and validate `win_prob_model.json` sitting alongside this module.
 */
export async function loadWinProbModel(url = DEFAULT_WIN_PROB_MODEL_URL, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== "function") {
    throw new TypeError("fetch implementation is required to load win_prob_model.json");
  }
  const res = await fetchImpl(url, { cache: "no-cache" });
  if (!res.ok) {
    throw new Error(`Failed to load win_prob_model.json (${res.status})`);
  }
  const data = await res.json();
  return validateModelSpec(data);
}
