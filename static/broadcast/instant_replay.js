/**
 * Play-of-the-Round Instant Replay — pure selection, windowing, state machine,
 * and XSS-safe DOM overlay renderer (zero bundler, zero external deps).
 *
 * Designed for showcase mode (`data-mode="showcase"`): intercepts
 * `tactiswarm:showcase-battle-end` in capture phase, replays the peak moment
 * in smooth 0.5x interpolated slow motion (~4.2–4.8 s wall-clock, <= 3.6 s
 * for Tier 2+ mid-series BO3 rounds), and hands back cleanly to
 * `league_overlay.js` (`.lg-card`) or the next battle.
 *
 * All text flows strictly through `textContent` after control-character
 * stripping and length clamping; titles come solely from the fixed
 * `MOMENT_TITLES` allow-list via `moments.js`.
 */

import {
  POLICY_HZ,
  TITLE_PRIORITY,
  formatMomentDisplay,
  normalizeMoment,
} from "./moments.js?v=1";

export const DEFAULT_INSTANT_REPLAY_SPEED = 0.5;
export const DEFAULT_MAX_WALL_S = 4.8;
export const DEFAULT_MID_SERIES_MAX_WALL_S = 3.6;
export const DEFAULT_MIN_FRAMES = 20;
export const DEFAULT_TAIL_HOLD_FRAMES = 6;
export const DEFAULT_POLICY_HZ = POLICY_HZ || 20;
export const REPLAY_CAM_SIN_PITCH = Math.sin((48 * Math.PI) / 180);
export const REPLAY_CAM_COS_PITCH = Math.cos((48 * Math.PI) / 180);
export const REPLAY_CAM_COT_PITCH = REPLAY_CAM_COS_PITCH / REPLAY_CAM_SIN_PITCH;
export const REPLAY_CAM_BASE_HALF_EXTENT = 26.8;
const REPLAY_NAMEPLATE_HEIGHT = 2.95;
const REPLAY_TOP_PROJ_Z = REPLAY_NAMEPLATE_HEIGHT * REPLAY_CAM_COT_PITCH; // ~2.66m North shift at 48° pitch
const REPLAY_FEET_PAD_Z = 0.75; // operator hitbox/body radius slack past tracer impact point
// sim/tactiswarm_core.h:169-176 — enemy-contact tracers vs non-enemy geometry hits.
const ENEMY_HIT_KINDS = new Set([3, 4, 6, 7, 9, 10]); // FLESH, FLANK_FLESH, HELMET_DINK, SHIELD_CLANG, MELEE_SLASH, MELEE_BACKSTAB
const NON_ENEMY_HIT_KINDS = new Set([0, 1, 2, 5, 8, 11]); // MISS, WALL, THIN_COVER, RICOCHET_WALL, ALLY_BLOCK, MELEE_MISS

const SITE_CENTRIC_TITLES = new Set(["BUZZER DEFUSE", "NINJA DEFUSE"]);
const DEFUSE_TITLES = new Set(["BUZZER DEFUSE", "NINJA DEFUSE"]);
const CLUTCH_COMEBACK_TITLES = new Set([
  "CLUTCH",
  "IMPOSSIBLE CLUTCH",
  "CLUTCH ACE",
  "COMEBACK",
  "MIRACLE",
]);

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Strip ASCII control characters, collapse whitespace, and cap length.
 * @param {unknown} raw
 * @param {number} [maxLen]
 * @returns {string}
 */
export function sanitizeReplayText(raw, maxLen = 48) {
  if (raw === null || raw === undefined) return "";
  const cleaned = String(raw)
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e-\u200f\u202a-\u202e\u2066-\u2069]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  const cap = Number.isInteger(maxLen) && maxLen >= 4 ? maxLen : 48;
  return cleaned.length > cap ? `${cleaned.slice(0, cap - 1).trimEnd()}…` : cleaned;
}

/**
 * Locate the first frame index where `done === true` so exported end-of-round
 * hold frames (~1.5–2 s of frozen corpses repeating the final tick) are never
 * replayed as dead air.
 * @param {Array<{frame?: object}>} buffer
 * @returns {number}
 */
export function findEndHoldStartIdx(buffer) {
  if (!Array.isArray(buffer) || buffer.length === 0) return -1;
  for (let i = 0; i < buffer.length; i++) {
    const f = buffer[i] && buffer[i].frame ? buffer[i].frame : buffer[i];
    if (f && f.done === true) return i;
  }
  return buffer.length - 1;
}

/**
 * Count distinct frame ticks in a replay buffer (guards stub bundles where all
 * frames repeat the same tick).
 * @param {Array<{frame?: object}>} buffer
 * @returns {number}
 */
export function countUniqueTicks(buffer) {
  if (!Array.isArray(buffer) || buffer.length === 0) return 0;
  const seen = new Set();
  for (let i = 0; i < buffer.length; i++) {
    const f = buffer[i] && buffer[i].frame ? buffer[i].frame : buffer[i];
    const t = f && typeof f.tick === "number" && Number.isFinite(f.tick) ? Math.trunc(f.tick) : i;
    seen.add(t);
    if (seen.size >= 2) return seen.size;
  }
  return seen.size;
}

function compareReplayCandidates(a, b) {
  // Higher return value means `a` loses to `b` (standard Array.sort comparator: negative => `a` first).
  if (a.tier !== b.tier) return b.tier - a.tier;
  const pa = TITLE_PRIORITY[a.title] || 0;
  const pb = TITLE_PRIORITY[b.title] || 0;
  if (pa !== pb) return pb - pa;
  const opA = Array.isArray(a.operators) && a.operators.length > 0 ? 1 : 0;
  const opB = Array.isArray(b.operators) && b.operators.length > 0 ? 1 : 0;
  if (opA !== opB) return opB - opA;
  if (a.tick !== b.tick) return b.tick - a.tick;
  return a.id.localeCompare(b.id);
}

/**
 * Pick the single highest-impact qualifying moment deterministically.
 *
 * Qualification:
 * - Match-ending rounds & standalone showcase battles: `tier >= 2 || title === "PLAY OF THE ROUND"`.
 * - Mid-series non-last BO3 rounds (`minTier: 2, allowPlayOfRound: false`): `tier >= 2` only,
 *   avoiding replay fatigue on routine mid-match swings.
 *
 * @param {Array<object> | null | undefined} moments
 * @param {{ minTier?: number, allowPlayOfRound?: boolean }} [opts]
 * @returns {object | null}
 */
export function selectInstantReplayMoment(
  moments,
  { minTier = 1, allowPlayOfRound = true } = {}
) {
  if (!Array.isArray(moments) || moments.length === 0) return null;
  const requiredTier = Number.isFinite(minTier) ? Math.max(1, Math.trunc(minTier)) : 1;
  const candidates = [];
  for (let i = 0; i < moments.length; i++) {
    const m = normalizeMoment(moments[i], i);
    if (!m) continue;
    const isPotr = allowPlayOfRound && m.title === "PLAY OF THE ROUND";
    const qualifies = requiredTier >= 2
      ? m.tier >= requiredTier
      : m.tier >= 2 || isPotr;
    if (qualifies) candidates.push(m);
  }
  if (candidates.length === 0) return null;
  candidates.sort(compareReplayCandidates);
  return candidates[0];
}

function windowProfileForTitle(title) {
  if (DEFUSE_TITLES.has(title)) {
    // Tension is the countdown & final tick, not post-defuse stillness.
    return { leadInFrac: 0.86, maxWallS: 4.2 };
  }
  if (CLUTCH_COMEBACK_TITLES.has(title)) {
    return { leadInFrac: 0.78, maxWallS: 4.6 };
  }
  return { leadInFrac: 0.72, maxWallS: DEFAULT_MAX_WALL_S };
}

function resolveAnchorIdx(moment, totalFrames, effectiveEnd, opts) {
  const tickToIdx = opts && opts.tickToIdx;
  if (tickToIdx && typeof tickToIdx.get === "function" && tickToIdx.has(moment.tick)) {
    const mapped = tickToIdx.get(moment.tick);
    if (Number.isInteger(mapped)) return clamp(mapped, 0, effectiveEnd);
  }
  const frames = opts && Array.isArray(opts.frames) ? opts.frames : null;
  if (frames && frames.length > 0) {
    for (let i = 0; i < Math.min(frames.length, totalFrames); i++) {
      const f = frames[i] && frames[i].frame ? frames[i].frame : frames[i];
      if (f && typeof f.tick === "number" && Number.isFinite(f.tick) && f.tick >= moment.tick) {
        return clamp(i, 0, effectiveEnd);
      }
    }
    return effectiveEnd;
  }
  return clamp(Math.round(moment.tick), 0, effectiveEnd);
}

/**
 * Compute an inclusive `[startIdx, endIdx]` frame window centered around
 * `moment.tick` (never `min_wp_tick`), shifting unused post-climax frames into
 * lead-in and capping dead end-of-round hold frames.
 *
 * @param {object | null | undefined} moment
 * @param {number} totalFrames
 * @param {number | null | undefined} endHoldStartIdx
 * @param {object} [opts]
 * @returns {{ startIdx: number, endIdx: number, anchorIdx: number, speed: number, maxFrames: number, durationWallS: number } | null}
 */
export function computeInstantReplayWindow(moment, totalFrames, endHoldStartIdx, opts = {}) {
  if (!moment || !Number.isInteger(totalFrames) || totalFrames <= 0) return null;
  const minFrames = Number.isInteger(opts.minFrames) && opts.minFrames >= 2
    ? opts.minFrames
    : DEFAULT_MIN_FRAMES;
  if (totalFrames < minFrames) return null;

  const policyHz = Number.isFinite(opts.policyHz) && opts.policyHz > 0
    ? opts.policyHz
    : DEFAULT_POLICY_HZ;
  const speed = Number.isFinite(opts.speed) && opts.speed > 0
    ? opts.speed
    : DEFAULT_INSTANT_REPLAY_SPEED;
  const tailHoldFrames = Number.isInteger(opts.tailHoldFrames) && opts.tailHoldFrames >= 0
    ? opts.tailHoldFrames
    : DEFAULT_TAIL_HOLD_FRAMES;

  const profile = windowProfileForTitle(moment.title);
  let maxWallS = Number.isFinite(opts.maxWallS) && opts.maxWallS > 0
    ? opts.maxWallS
    : profile.maxWallS;
  if (Number.isFinite(opts.maxWallSCap) && opts.maxWallSCap > 0) {
    maxWallS = Math.min(maxWallS, opts.maxWallSCap);
  }
  const leadInFrac = Number.isFinite(opts.leadInFrac) && opts.leadInFrac > 0 && opts.leadInFrac < 1
    ? opts.leadInFrac
    : profile.leadInFrac;

  const effectiveEnd = clamp(
    Number.isInteger(endHoldStartIdx) ? endHoldStartIdx : totalFrames - 1,
    0,
    totalFrames - 1
  );
  const hardMaxEnd = Math.min(totalFrames - 1, effectiveEnd + tailHoldFrames);
  const anchorIdx = resolveAnchorIdx(moment, totalFrames, effectiveEnd, opts);

  const maxFrames = Math.max(2, Math.floor(maxWallS * policyHz * speed));
  const span = maxFrames - 1;
  const payoffFrames = Math.max(0, Math.floor(span * (1 - leadInFrac)));

  const endIdx = Math.min(hardMaxEnd, anchorIdx + payoffFrames);
  const startIdx = Math.max(0, endIdx - span);
  if (endIdx <= startIdx) return null;

  const frameCount = endIdx - startIdx + 1;
  const durationWallS = Math.round((frameCount / (policyHz * speed)) * 1000) / 1000;
  return {
    startIdx,
    endIdx,
    anchorIdx,
    speed,
    maxFrames,
    durationWallS,
  };
}

/**
 * Format strictly sanitized display strings for the replay header.
 * @param {object} moment
 * @returns {{ kicker: string, headline: string, operators: string[], detail: string, tier: number, team: string, isTeamMoment: boolean }}
 */
export function formatInstantReplayMeta(moment) {
  const disp = formatMomentDisplay(moment);
  const ops = [];
  if (Array.isArray(disp.operators)) {
    for (let i = 0; i < disp.operators.length && ops.length < 2; i++) {
      const s = sanitizeReplayText(disp.operators[i], 20);
      if (s) ops.push(s);
    }
  }
  const team = disp.team === "red" || disp.team === "blue" ? disp.team : "neutral";
  return {
    kicker: sanitizeReplayText(disp.kicker || "PLAY OF THE ROUND", 28),
    headline: sanitizeReplayText(disp.headline || "HIGHLIGHT", 28),
    operators: ops,
    detail: sanitizeReplayText(disp.detail || "", 44),
    tier: disp.tier === 3 ? 3 : disp.tier === 2 ? 2 : 1,
    team,
    isTeamMoment: ops.length === 0,
  };
}

/**
 * Deterministic instant-replay state machine.
 * Phases: `idle -> playing -> completed | skipped | aborted`.
 * Only `reset(battleKey)` returns a terminal state to `idle`.
 * Only `completed` and `skipped` signal `shouldHandoff: true`.
 */
export function createInstantReplayMachine() {
  let phase = "idle";
  let battleKey = "";
  let alreadyDone = false;
  let moment = null;
  let windowSpec = null;
  let meta = null;
  let speed = DEFAULT_INSTANT_REPLAY_SPEED;
  let progress = 0;
  let pendingEnd = null;

  function reset(nextBattleKey = "") {
    phase = "idle";
    battleKey = typeof nextBattleKey === "string" ? nextBattleKey : String(nextBattleKey ?? "");
    alreadyDone = false;
    moment = null;
    windowSpec = null;
    meta = null;
    speed = DEFAULT_INSTANT_REPLAY_SPEED;
    progress = 0;
    pendingEnd = null;
  }

  function tryStart(ctx = {}) {
    if (phase !== "idle") return { started: false, reason: `phase:${phase}` };
    if (alreadyDone) return { started: false, reason: "already_done" };
    if (!ctx.enabled) return { started: false, reason: "disabled" };
    if (ctx.testMode) return { started: false, reason: "test_mode" };
    if (ctx.reducedMotion) return { started: false, reason: "reduced_motion" };
    if (ctx.humanActive) return { started: false, reason: "human_active" };
    if (ctx.replayActive) return { started: false, reason: "replay_active" };

    const minFrames = Number.isInteger(ctx.minFrames) && ctx.minFrames >= 2
      ? ctx.minFrames
      : DEFAULT_MIN_FRAMES;
    const totalFrames = Number.isInteger(ctx.totalFrames) ? ctx.totalFrames : 0;
    if (totalFrames < minFrames) return { started: false, reason: "too_short" };

    const uniqueTicks = Number.isInteger(ctx.uniqueTicks) ? ctx.uniqueTicks : 2;
    if (uniqueTicks < 2) return { started: false, reason: "single_tick" };

    const isMidSeriesRound = Boolean(ctx.isMidSeriesRound);
    const chosen = selectInstantReplayMoment(ctx.moments, {
      minTier: isMidSeriesRound ? 2 : 1,
      allowPlayOfRound: !isMidSeriesRound,
    });
    if (!chosen) return { started: false, reason: "no_moment" };

    const win = computeInstantReplayWindow(chosen, totalFrames, ctx.endHoldStartIdx, {
      tickToIdx: ctx.tickToIdx,
      frames: ctx.frames,
      policyHz: ctx.policyHz,
      speed: ctx.speed,
      minFrames,
      tailHoldFrames: ctx.tailHoldFrames,
      maxWallSCap: isMidSeriesRound ? DEFAULT_MID_SERIES_MAX_WALL_S : undefined,
    });
    if (!win) return { started: false, reason: "no_window" };

    alreadyDone = true;
    phase = "playing";
    if (ctx.battleKey !== undefined) {
      battleKey = typeof ctx.battleKey === "string" ? ctx.battleKey : String(ctx.battleKey ?? "");
    }
    moment = chosen;
    windowSpec = win;
    meta = formatInstantReplayMeta(chosen);
    speed = win.speed;
    progress = 0;
    pendingEnd = ctx.pendingEnd ?? null;

    return {
      started: true,
      reason: "started",
      battleKey,
      moment,
      window: win,
      meta,
      speed,
    };
  }

  function advance(curIdx) {
    if (phase !== "playing" || !windowSpec) {
      return { phase, progress, shouldHandoff: false, completed: false };
    }
    const span = Math.max(1, windowSpec.endIdx - windowSpec.startIdx);
    const numIdx = Number.isFinite(curIdx) ? curIdx : windowSpec.startIdx;
    progress = clamp((numIdx - windowSpec.startIdx) / span, 0, 1);
    if (numIdx >= windowSpec.endIdx) {
      phase = "completed";
      progress = 1;
      return { phase, progress, shouldHandoff: true, completed: true };
    }
    return { phase, progress, shouldHandoff: false, completed: false };
  }

  function takePendingEnd() {
    const saved = pendingEnd;
    pendingEnd = null;
    return saved;
  }

  function skip() {
    if (phase !== "playing") return { phase, shouldHandoff: false, pendingEnd: null };
    phase = "skipped";
    progress = 1;
    return { phase, shouldHandoff: true, pendingEnd: takePendingEnd() };
  }

  function abort({ clearPending = false } = {}) {
    if (clearPending) pendingEnd = null;
    if (phase !== "playing") return { phase, shouldHandoff: false, hasPendingEnd: pendingEnd !== null };
    phase = "aborted";
    return { phase, shouldHandoff: false, hasPendingEnd: pendingEnd !== null };
  }

  function getState() {
    return {
      phase,
      active: phase === "playing",
      battleKey,
      alreadyDone,
      hasPendingEnd: pendingEnd !== null,
      moment,
      window: windowSpec,
      meta,
      speed,
      progress,
    };
  }

  return {
    reset,
    tryStart,
    advance,
    skip,
    abort,
    takePendingEnd,
    getState,
  };
}

// ---------------------------------------------------------------------------
// XSS-safe pre-allocated DOM renderer (zero innerHTML, zero per-frame alloc)
// ---------------------------------------------------------------------------

const overlayPartsMap = new WeakMap();

function ensureOverlayParts(el) {
  let parts = overlayPartsMap.get(el);
  if (parts) return parts;

  const mk = (tag, cls) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    return node;
  };

  el.replaceChildren();

  const corners = ["tl", "tr", "bl", "br"].map((pos) => {
    const c = mk("span", `ir-corner ${pos}`);
    c.setAttribute("aria-hidden", "true");
    el.appendChild(c);
    return c;
  });

  const header = mk("div", "ir-header");
  const badge = mk("span", "ir-badge");
  const dot = mk("span", "ir-dot");
  dot.setAttribute("aria-hidden", "true");
  const badgeText = mk("span", "ir-badge-text");
  badgeText.textContent = "REPLAY";
  const speedTag = mk("span", "ir-speed");
  speedTag.textContent = "0.5×";
  badge.appendChild(dot);
  badge.appendChild(badgeText);
  badge.appendChild(speedTag);

  const copy = mk("div", "ir-copy");
  const topLine = mk("div", "ir-top-line");
  const kicker = mk("span", "ir-kicker");
  const title = mk("span", "ir-title");
  topLine.appendChild(kicker);
  topLine.appendChild(title);

  const metaLine = mk("div", "ir-meta-line");
  const ops = mk("span", "ir-ops");
  const detail = mk("span", "ir-detail");
  metaLine.appendChild(ops);
  metaLine.appendChild(detail);

  copy.appendChild(topLine);
  copy.appendChild(metaLine);
  header.appendChild(badge);
  header.appendChild(copy);

  const footer = mk("div", "ir-footer");
  const track = mk("div", "ir-progress-track");
  track.setAttribute("aria-hidden", "true");
  const fill = mk("div", "ir-progress-fill");
  track.appendChild(fill);

  const skipBtn = mk("button", "ir-skip-btn");
  skipBtn.type = "button";
  skipBtn.setAttribute("aria-label", "Skip instant replay");
  skipBtn.setAttribute("title", "Skip instant replay [Space / Enter / → / Esc]");
  const skipLbl = mk("span", "ir-skip-lbl");
  skipLbl.textContent = "Skip Replay";
  const skipKbd = mk("kbd", "ir-skip-kbd");
  skipKbd.textContent = "Space";
  skipBtn.appendChild(skipLbl);
  skipBtn.appendChild(skipKbd);

  footer.appendChild(track);
  footer.appendChild(skipBtn);

  el.appendChild(header);
  el.appendChild(footer);

  parts = {
    corners,
    header,
    speedTag,
    kicker,
    title,
    metaLine,
    ops,
    detail,
    fill,
    skipBtn,
    onSkip: null,
    lastMetaKey: "",
  };
  skipBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (e.detail > 0) skipBtn.blur();
    if (typeof parts.onSkip === "function") parts.onSkip();
  });

  overlayPartsMap.set(el, parts);
  return parts;
}

/**
 * Render or hide the `#instantReplayOverlay` element using pre-allocated DOM nodes.
 * @param {HTMLElement | null} el
 * @param {object | null} state
 * @param {{ onSkip?: () => void }} [opts]
 */
export function renderInstantReplayOverlay(el, state, { onSkip = null } = {}) {
  if (!el) return;
  const active = Boolean(state && state.active && state.meta);
  el.dataset.phase = state && state.phase ? state.phase : "idle";
  if (!active) {
    el.classList.remove("is-active");
    el.hidden = true;
    const prev = overlayPartsMap.get(el);
    if (prev) {
      prev.onSkip = null;
      prev.lastMetaKey = "";
    }
    return;
  }

  const parts = ensureOverlayParts(el);
  parts.onSkip = typeof onSkip === "function" ? onSkip : null;

  const meta = state.meta;
  const speed = Number.isFinite(state.speed) && state.speed > 0 ? state.speed : DEFAULT_INSTANT_REPLAY_SPEED;
  const metaKey = `${meta.tier}|${meta.team}|${meta.kicker}|${meta.headline}|${meta.operators.join(",")}|${meta.detail}|${speed}`;
  if (metaKey !== parts.lastMetaKey) {
    parts.lastMetaKey = metaKey;
    el.dataset.tier = String(meta.tier);
    el.dataset.team = meta.team;
    parts.speedTag.textContent = `${speed}×`;
    parts.kicker.textContent = meta.kicker || "PLAY OF THE ROUND";
    parts.title.textContent = meta.headline || "HIGHLIGHT";

    const opsText = meta.operators.length > 0 ? meta.operators.join(" · ") : "";
    parts.ops.textContent = opsText;
    parts.ops.hidden = !opsText;
    parts.ops.className = `ir-ops team-${meta.team}`;

    const detailText = meta.detail || "";
    parts.detail.textContent = detailText;
    parts.detail.hidden = !detailText;
    parts.metaLine.hidden = !opsText && !detailText;
  }

  const pct = clamp(Number.isFinite(state.progress) ? state.progress : 0, 0, 1);
  parts.fill.style.transform = `scaleX(${pct.toFixed(4)})`;

  if (el.hidden) el.hidden = false;
  el.classList.add("is-active");
}

// ---------------------------------------------------------------------------
// Broadcast Replay Camera Lock — pure target resolver (Node-testable, zero DOM)
// ---------------------------------------------------------------------------

function finiteNum(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function getFrameObj(entry) {
  if (!entry || typeof entry !== "object") return null;
  return entry.frame && typeof entry.frame === "object" ? entry.frame : entry;
}

/**
 * Build a case-insensitive callsign -> agent.id lookup across replay frames.
 * Handles 5v5, 8v8, sparse IDs, human drop-in seats, and legacy "RED #k" /
 * "BLUE #k" labels when `callsignRegistry` is absent.
 *
 * @param {Array<object>} frames
 * @param {{ callsignFor?: Function } | null | undefined} callsignRegistry
 * @returns {Map<string, number>}
 */
export function buildCallsignToAgentIdMap(frames, callsignRegistry = null) {
  const byName = new Map();
  if (!Array.isArray(frames) || frames.length === 0) return byName;

  const teamAgents = {
    0: new Map(), // agent.id -> explicit seat or null
    1: new Map(),
  };
  let humanSeat = -1;

  for (let i = 0; i < frames.length; i++) {
    const f = getFrameObj(frames[i]);
    if (!f) continue;
    if (humanSeat < 0 && Number.isInteger(f.human_seat) && f.human_seat >= 0) {
      humanSeat = f.human_seat;
    }
    const agents = Array.isArray(f.agents) ? f.agents : [];
    for (let j = 0; j < agents.length; j++) {
      const ag = agents[j];
      if (!ag || typeof ag !== "object") continue;
      const aid = Number.isInteger(ag.id) ? ag.id : null;
      const team = ag.team === 1 ? 1 : ag.team === 0 ? 0 : null;
      if (aid === null || team === null) continue;
      const seat = Number.isInteger(ag.seat) && ag.seat >= 0 ? ag.seat : null;
      if (!teamAgents[team].has(aid) || (teamAgents[team].get(aid) === null && seat !== null)) {
        teamAgents[team].set(aid, seat);
      }
    }
  }

  for (const team of [0, 1]) {
    const teamStr = team === 1 ? "blue" : "red";
    const teamTag = team === 1 ? "BLUE" : "RED";
    const ids = Array.from(teamAgents[team].keys()).sort((a, b) => a - b);
    for (let idx = 0; idx < ids.length; idx++) {
      const aid = ids[idx];
      const explicitSeat = teamAgents[team].get(aid);
      const seat = explicitSeat !== null ? explicitSeat : idx;
      const isHuman = team === 0 && humanSeat >= 0 && seat === humanSeat;
      byName.set(`${teamTag.toLowerCase()} #${seat + 1}`, aid);
      byName.set(`${teamStr[0]}${seat + 1}`, aid);
      if (callsignRegistry && typeof callsignRegistry.callsignFor === "function") {
        try {
          const info = callsignRegistry.callsignFor(teamStr, seat, { isHuman });
          if (info && typeof info.name === "string" && info.name.trim()) {
            byName.set(info.name.trim().toLowerCase(), aid);
          }
        } catch (_) {
          // Guard RangeError for seat >= MAX_SEATS_PER_TEAM
        }
      }
    }
  }

  return byName;
}

function findAgentById(frame, agentId) {
  if (!frame || !Array.isArray(frame.agents) || agentId === null) return null;
  for (let i = 0; i < frame.agents.length; i++) {
    const ag = frame.agents[i];
    if (ag && ag.id === agentId) return ag;
  }
  return null;
}

function isAliveAgent(ag) {
  return Boolean(ag && ag.alive && !ag.downed && finiteNum(ag.x) !== null && finiteNum(ag.y) !== null);
}

function siteCoordFrom(raw) {
  if (!Array.isArray(raw) || raw.length < 2) return null;
  const x = finiteNum(raw[0]);
  const y = finiteNum(raw[1]);
  if (x === null || y === null) return null;
  return { x, y };
}

function collectMomentVictimIds(ev, csMap) {
  const ids = new Set();
  if (!ev || typeof ev !== "object" || !(csMap instanceof Map)) return ids;
  const addName = (raw) => {
    const vn = typeof raw === "string" ? raw.trim().toLowerCase() : "";
    if (vn && csMap.has(vn)) ids.add(csMap.get(vn));
  };
  if (Array.isArray(ev.victims)) {
    for (let i = 0; i < ev.victims.length; i++) addName(ev.victims[i]);
  }
  if (typeof ev.victim === "string") addName(ev.victim);
  return ids;
}

function isActorShotTracer(tr, actor) {
  if (!tr || !actor) return false;
  if (tr.owner === actor.id) return true;
  if (tr.owner !== undefined && tr.owner !== null) return false;
  if (tr.team !== undefined && tr.team !== null && tr.team !== actor.team) return false;
  const x0 = finiteNum(tr.x0);
  const y0 = finiteNum(tr.y0);
  if (x0 === null || y0 === null) return false;
  return Math.hypot(x0 - actor.x, y0 - actor.y) <= 1.5;
}

function isEnemyHitTracer(tr) {
  const hk = tr ? tr.hit_kind : undefined;
  return hk === undefined || hk === null || ENEMY_HIT_KINDS.has(hk);
}

function isNonEnemyHitTracer(tr) {
  const hk = tr ? tr.hit_kind : undefined;
  return hk !== undefined && hk !== null && NON_ENEMY_HIT_KINDS.has(hk);
}

function computeReplayZoomAndTarget(anchorX, anchorZ, spanX, spanZ, mapW, mapH, aspect, soundHintVisible, lastAnchor, anchorKind, zoomOpts = null) {
  const safeAspect = Number.isFinite(aspect) && aspect > 0.2 ? aspect : 1.6;
  const isPortrait = safeAspect < 1.0;
  // Always match diorama3d.js curBaseHalfExtent() (scales with map size >= 64) unless explicitly overridden.
  const useMapScale = !(zoomOpts && zoomOpts.scaleHalfByMap === false);
  const mapScale = useMapScale
    ? Math.max(1, Math.max(mapW, mapH) / 64)
    : 1.0;
  const baseHalf = REPLAY_CAM_BASE_HALF_EXTENT * mapScale;
  const halfW0 = isPortrait
    ? Math.max(baseHalf, mapW * 0.5 + 2.4)
    : baseHalf * safeAspect;
  const halfH0 = isPortrait
    ? halfW0 / Math.max(0.2, safeAspect)
    : baseHalf;
  const halfZ0 = halfH0 / REPLAY_CAM_SIN_PITCH;

  // Vertical safe bands leave clear breathing room for .ir-header, .ir-footer, and .sound-hint
  // (on mobile .sound-hint docks above .ir-footer at the bottom; on desktop above .ir-header at top).
  const topFrac = isPortrait ? 0.14 : (soundHintVisible ? 0.14 : 0.10);
  const botFrac = isPortrait ? (soundHintVisible ? 0.24 : 0.14) : 0.09;
  const safeFracY = Math.max(0.45, 1.0 - topFrac - botFrac);

  const fitX = (2 * halfW0) / Math.max(8, spanX);
  const fitZ = (2 * halfZ0 * safeFracY) / Math.max(8, spanZ);
  // Allow zoom down to 1.0x when wide duels (up to ~50m) require overview framing to keep both operators visible.
  const minZoom = zoomOpts && Number.isFinite(zoomOpts.minZoom) ? zoomOpts.minZoom : 1.0;
  const maxZoom = zoomOpts && Number.isFinite(zoomOpts.maxZoom) ? zoomOpts.maxZoom : (isPortrait ? 2.65 : 2.35);
  let zoom = clamp(Math.min(fitX, fitZ), minZoom, maxZoom);
  zoom = clamp(zoom, 1.0, 3.5);

  // Small zoom deadzone keeps continuous tracking rock steady without breathing jitter.
  if (
    lastAnchor &&
    lastAnchor.anchorKind === anchorKind &&
    Number.isFinite(lastAnchor.zoom) &&
    Math.abs(zoom - lastAnchor.zoom) < 0.05
  ) {
    zoom = lastAnchor.zoom;
  }

  const halfW = halfW0 / zoom;
  const halfZ = halfZ0 / zoom;
  // Positive (topFrac - botFrac) shifts camera North (-Z) so subject drops clear of top header.
  // Negative (mobile w/ bottom .sound-hint) shifts camera South (+Z) so subject rises clear of bottom pills.
  const targetZ = anchorZ - (topFrac - botFrac) * halfZ;
  // Match diorama3d.js setCameraTarget hard clamp bounds ([padX, mapW - padX], [padZ, mapH - padZ])
  // so the renderer never silently re-clamps away from the safe framing we computed.
  const hardPadX = Math.min(4, mapW * 0.5);
  const hardPadZ = Math.min(4, mapH * 0.5);
  const rim = 1.0;

  const loX = Math.max(hardPadX, halfW - rim);
  const hiX = Math.min(mapW - hardPadX, mapW - halfW + rim);
  let x = loX > hiX ? mapW * 0.5 : clamp(anchorX, loX, hiX);

  const loZ = Math.max(hardPadZ, halfZ - rim);
  const hiZ = Math.min(mapH - hardPadZ, mapH - halfZ + rim);
  let z = loZ > hiZ ? mapH * 0.5 : clamp(targetZ, loZ, hiZ);

  // If the rim clamp pushed an edge action/nameplate into .ir-header / .ir-footer, relax toward hardPadZ.
  if (zoomOpts && Number.isFinite(zoomOpts.visMinZ) && Number.isFinite(zoomOpts.visMaxZ)) {
    const safeTopZ = z - (1 - 2 * topFrac) * halfZ;
    const safeBotZ = z + (1 - 2 * botFrac) * halfZ;
    if (zoomOpts.visMaxZ > safeBotZ && zoomOpts.visMinZ >= safeTopZ) {
      z = clamp(zoomOpts.visMaxZ - (1 - 2 * botFrac) * halfZ, hardPadZ, mapH - hardPadZ);
    } else if (zoomOpts.visMinZ < safeTopZ && zoomOpts.visMaxZ <= safeBotZ) {
      z = clamp(zoomOpts.visMinZ + (1 - 2 * topFrac) * halfZ, hardPadZ, mapH - hardPadZ);
    } else if (zoomOpts.visMaxZ > safeBotZ || zoomOpts.visMinZ < safeTopZ) {
      z = clamp(anchorZ - (topFrac - botFrac) * halfZ, hardPadZ, mapH - hardPadZ);
    }
  }
  if (zoomOpts && Number.isFinite(zoomOpts.visMinX) && Number.isFinite(zoomOpts.visMaxX)) {
    const safeLeftX = x - halfW;
    const safeRightX = x + halfW;
    if (zoomOpts.visMaxX > safeRightX && zoomOpts.visMinX >= safeLeftX) {
      x = clamp(zoomOpts.visMaxX - halfW, hardPadX, mapW - hardPadX);
    } else if (zoomOpts.visMinX < safeLeftX && zoomOpts.visMaxX <= safeRightX) {
      x = clamp(zoomOpts.visMinX + halfW, hardPadX, mapW - hardPadX);
    }
  }

  if (!Number.isFinite(x) || !Number.isFinite(z) || !Number.isFinite(zoom)) return null;
  return { x, z, zoom, anchorKind };
}

/**
 * Pure Broadcast Replay Camera Lock resolver for a single frame inside the
 * instant-replay window. Strictly honest-view Fog-of-War gated via
 * `opts.isVisibleInView(x, y, team, agent)` and NaN-/small-map-safe.
 *
 * Anchor priority:
 *   1. Site-centric titles (BUZZER DEFUSE / NINJA DEFUSE / armed POTR) -> actor + site blend or armed/visible site
 *   2. Actor-centric titles (TRIPLE / QUAD / kill POTR / live CLUTCH) -> actor + duel target or aim-lead
 *   3. Post-death CLUTCH / missing actor -> armed site (catches bomb detonation!)
 *   4. Combat cluster / ghosts -> weighted visible firefight (covers COMEBACK ops=[])
 *   5. null -> caller falls back cleanly to 1.0x overview
 *
 * @param {object | null | undefined} moment
 * @param {Array<object>} frames
 * @param {number} frameIdx
 * @param {object} [opts]
 * @returns {{ x: number, z: number, zoom: number, anchorKind: "actor" | "actor_duel" | "site" | "cluster" } | null}
 */
export function resolveInstantReplayCameraFrame(moment, frames, frameIdx, opts = {}) {
  if (!moment || !Array.isArray(frames) || frames.length === 0) return null;
  const idx = clamp(Number.isInteger(frameIdx) ? frameIdx : 0, 0, frames.length - 1);
  const frame = getFrameObj(frames[idx]);
  if (!frame) return null;

  const mapMeta = opts.mapMeta || null;
  const mapW = finiteNum(mapMeta && mapMeta.w) > 0 ? mapMeta.w : (finiteNum(frame.map_w) > 0 ? frame.map_w : 64);
  const mapH = finiteNum(mapMeta && mapMeta.h) > 0 ? mapMeta.h : (finiteNum(frame.map_h) > 0 ? frame.map_h : 64);
  const aspect = finiteNum(opts.viewportAspect) > 0.2 ? opts.viewportAspect : 1.6;
  const soundHintVisible = Boolean(opts.soundHintVisible);
  const lastAnchor = opts.lastAnchor || null;
  const isVisFn = typeof opts.isVisibleInView === "function" ? opts.isVisibleInView : null;
  const safeVis = (x, y, team, ag = null) => {
    if (finiteNum(x) === null || finiteNum(y) === null) return false;
    if (!isVisFn) return true;
    try {
      return Boolean(isVisFn(x, y, team, ag));
    } catch (_) {
      return false;
    }
  };

  const csMap = opts.callsignMap instanceof Map
    ? opts.callsignMap
    : buildCallsignToAgentIdMap(frames, opts.callsignRegistry || null);

  const ops = Array.isArray(moment.operators) ? moment.operators : [];
  const ev = moment.evidence && typeof moment.evidence === "object" ? moment.evidence : {};
  const title = typeof moment.title === "string" ? moment.title.toUpperCase() : "";
  const isSiteCentric = SITE_CENTRIC_TITLES.has(title) || ev.event_kind === "armed";

  const actorName = ops.length > 0 && typeof ops[0] === "string" ? ops[0].trim().toLowerCase() : "";
  const actorId = actorName && csMap.has(actorName) ? csMap.get(actorName) : null;
  const actor = findAgentById(frame, actorId);
  const actorVisibleAlive = isAliveAgent(actor) && safeVis(actor.x, actor.y, actor.team, actor);

  // Resolve objective site (armed site is public even under honest FoW, matching diorama3d.js).
  const sa = siteCoordFrom(frame.site_a) || siteCoordFrom(mapMeta && mapMeta.site_a);
  const sb = siteCoordFrom(frame.site_b) || siteCoordFrom(mapMeta && mapMeta.site_b);
  const siteAArmed = Boolean(frame.site_a_armed) || frame.armed_site === 1;
  const siteBArmed = Boolean(frame.site_b_armed) || frame.armed_site === 2;
  let sitePt = null;
  if (ev.site === "A" && sa && (siteAArmed || safeVis(sa.x, sa.y, -1, null))) sitePt = sa;
  else if (ev.site === "B" && sb && (siteBArmed || safeVis(sb.x, sb.y, -1, null))) sitePt = sb;
  else if (siteAArmed && sa) sitePt = sa;
  else if (siteBArmed && sb) sitePt = sb;
  else if (sa && (finiteNum(frame.site_a_prog) || 0) > 0.04 && safeVis(sa.x, sa.y, -1, null)) sitePt = sa;
  else if (sb && (finiteNum(frame.site_b_prog) || 0) > 0.04 && safeVis(sb.x, sb.y, -1, null)) sitePt = sb;

  const mapScale = Math.max(1, Math.max(mapW, mapH) / 64);
  const mapDiag = Math.hypot(mapW, mapH);
  const isPortrait = aspect < 1.0;
  const victimIds = collectMomentVictimIds(ev, csMap);

  // Helper: collect recent visible death locations inside [idx - 40, idx] (2.0s at 20Hz)
  const recentDeaths = [];
  const winStart = Math.max(1, idx - 40);
  for (let k = winStart; k <= idx; k++) {
    const prev = getFrameObj(frames[k - 1]);
    const curr = getFrameObj(frames[k]);
    if (!prev || !curr || !Array.isArray(prev.agents) || !Array.isArray(curr.agents)) continue;
    for (let j = 0; j < curr.agents.length; j++) {
      const ca = curr.agents[j];
      if (!ca || ca.alive || ca.downed) continue;
      const pa = findAgentById(prev, ca.id);
      if (isAliveAgent(pa) && safeVis(ca.x, ca.y, ca.team, ca)) {
        recentDeaths.push({ id: ca.id, x: finiteNum(ca.x) ?? pa.x, y: finiteNum(ca.y) ?? pa.y, team: ca.team, age: idx - k });
      }
    }
  }

  // 1. Site-centric moments (BUZZER DEFUSE, NINJA DEFUSE, PLAY OF THE ROUND:armed)
  if (isSiteCentric && sitePt) {
    if (actorVisibleAlive) {
      const dist = Math.hypot(actor.x - sitePt.x, actor.y - sitePt.y);
      if (dist <= Math.max(24, 18 * mapScale)) {
        const mnX = Math.min(actor.x, sitePt.x);
        const mxX = Math.max(actor.x, sitePt.x);
        const mnZ = Math.min(actor.y, sitePt.y);
        const mxZ = Math.max(actor.y, sitePt.y);
        const visMinZ = mnZ - REPLAY_TOP_PROJ_Z;
        const visMaxZ = mxZ + REPLAY_FEET_PAD_Z;
        const ax = 0.5 * (mnX + mxX);
        const az = 0.5 * (visMinZ + visMaxZ);
        const spanX = Math.max(20, (mxX - mnX) + 12);
        const spanZ = Math.max(18, (visMaxZ - visMinZ) + 12);
        return computeReplayZoomAndTarget(ax, az, spanX, spanZ, mapW, mapH, aspect, soundHintVisible, lastAnchor, "site", {
          visMinX: mnX, visMaxX: mxX, visMinZ, visMaxZ,
        });
      }
    }
    const visMinZ = sitePt.y - REPLAY_TOP_PROJ_Z;
    return computeReplayZoomAndTarget(sitePt.x, 0.5 * (visMinZ + sitePt.y), 22, 20, mapW, mapH, aspect, soundHintVisible, lastAnchor, "site", {
      visMinX: sitePt.x, visMaxX: sitePt.x, visMinZ, visMaxZ: sitePt.y,
    });
  }

  // 2. Actor-centric duel / solo lock (TRIPLE, QUAD, ACE, kill POTR, live CLUTCH)
  if (actorVisibleAlive) {
    const ax = actor.x;
    const ay = actor.y;
    let targetX = null;
    let targetY = null;

    // 2a. Active enemy-hit tracer fired by the hero (current frame first, then backward-only [idx-2, idx-1]; never future frames)
    let fallbackTracerPt = null;
    const tStart = Math.max(0, idx - 2);
    for (let k = idx; k >= tStart && targetX === null; k--) {
      const kf = getFrameObj(frames[k]);
      const tracers = kf && Array.isArray(kf.tracers) ? kf.tracers : [];
      for (let i = 0; i < tracers.length; i++) {
        const tr = tracers[i];
        if (!tr || typeof tr !== "object" || !isActorShotTracer(tr, actor)) continue;
        const x0 = finiteNum(tr.x0);
        const y0 = finiteNum(tr.y0);
        const x1 = finiteNum(tr.x1);
        const y1 = finiteNum(tr.y1);
        if (x0 === null || y0 === null || x1 === null || y1 === null) continue;
        if (!safeVis(x1, y1, -1, null)) continue;
        const dist = Math.hypot(x1 - ax, y1 - ay);
        if (dist > mapDiag) continue;
        if (isEnemyHitTracer(tr)) {
          targetX = x1;
          targetY = y1;
          break;
        }
        if (fallbackTracerPt === null && !isNonEnemyHitTracer(tr) && dist <= 22) {
          fallbackTracerPt = { x: x1, y: y1 };
        } else if (fallbackTracerPt === null && k === idx && dist <= 22) {
          fallbackTracerPt = { x: x1, y: y1 };
        }
      }
    }

    // 2b. Recently killed enemy (prioritize named victims, then recency, then distance)
    if (targetX === null) {
      let bestNamed = false;
      let bestAge = Infinity;
      let bestD = Infinity;
      const genericMaxD = Math.max(40, mapDiag * 0.65);
      for (let i = 0; i < recentDeaths.length; i++) {
        const d = recentDeaths[i];
        if (d.team === actor.team) continue;
        const dist = Math.hypot(d.x - ax, d.y - ay);
        const isNamed = victimIds.has(d.id);
        const cap = isNamed ? mapDiag : genericMaxD;
        if (dist > cap) continue;
        const better =
          (isNamed && !bestNamed) ||
          (isNamed === bestNamed && (d.age < bestAge || (d.age === bestAge && dist < bestD)));
        if (better) {
          bestNamed = isNamed;
          bestAge = d.age;
          bestD = dist;
          targetX = d.x;
          targetY = d.y;
        }
      }
    }

    // 2c. Named moment victims (ev.victims array OR singular ev.victim), alive or already dead if visible
    if (targetX === null && victimIds.size > 0 && Array.isArray(frame.agents)) {
      let bestAlive = false;
      let bestD = Infinity;
      for (let i = 0; i < frame.agents.length; i++) {
        const vag = frame.agents[i];
        if (!vag || !victimIds.has(vag.id) || vag.team === actor.team) continue;
        if (finiteNum(vag.x) === null || finiteNum(vag.y) === null) continue;
        if (!safeVis(vag.x, vag.y, vag.team, vag)) continue;
        const dist = Math.hypot(vag.x - ax, vag.y - ay);
        if (dist > mapDiag) continue;
        const aliveNow = isAliveAgent(vag);
        const better = (aliveNow && !bestAlive) || (aliveNow === bestAlive && dist < bestD);
        if (better) {
          bestAlive = aliveNow;
          bestD = dist;
          targetX = vag.x;
          targetY = vag.y;
        }
      }
    }

    // 2d. Nearest visible alive enemy (fallback radius scales with map size)
    if (targetX === null && Array.isArray(frame.agents)) {
      let bestD = Math.max(36, 28 * mapScale);
      for (let i = 0; i < frame.agents.length; i++) {
        const en = frame.agents[i];
        if (!isAliveAgent(en) || en.team === actor.team || !safeVis(en.x, en.y, en.team, en)) continue;
        const dist = Math.hypot(en.x - ax, en.y - ay);
        if (dist <= bestD) {
          bestD = dist;
          targetX = en.x;
          targetY = en.y;
        }
      }
    }

    // 2e. Final fallback: non-enemy-hit visible tracer from current frame (<=22m)
    if (targetX === null && fallbackTracerPt !== null) {
      targetX = fallbackTracerPt.x;
      targetY = fallbackTracerPt.y;
    }

    if (targetX !== null && targetY !== null) {
      const mnX = Math.min(ax, targetX);
      const mxX = Math.max(ax, targetX);
      const mnZ = Math.min(ay, targetY);
      const mxZ = Math.max(ay, targetY);
      const visMinZ = mnZ - REPLAY_TOP_PROJ_Z;
      const visMaxZ = mxZ + REPLAY_FEET_PAD_Z;
      // Exact 50/50 projected midpoint so neither killer nor victim is clipped off-screen.
      const anchorX = 0.5 * (mnX + mxX);
      const anchorZ = 0.5 * (visMinZ + visMaxZ);
      const padX = 9.0;
      const padZ = isPortrait ? 10.0 : 9.0;
      const spanX = Math.max(20, (mxX - mnX) + padX);
      const spanZ = Math.max(18, (visMaxZ - visMinZ) + padZ);
      return computeReplayZoomAndTarget(anchorX, anchorZ, spanX, spanZ, mapW, mapH, aspect, soundHintVisible, lastAnchor, "actor_duel", {
        visMinX: mnX, visMaxX: mxX, visMinZ, visMaxZ,
      });
    }

    const aim = finiteNum(actor.aim);
    const lead = 1.0;
    const anchorX = aim !== null ? ax + Math.cos(aim) * lead : ax;
    const visMinZ = ay - REPLAY_TOP_PROJ_Z;
    return computeReplayZoomAndTarget(anchorX, 0.5 * (visMinZ + ay), 20, 18, mapW, mapH, aspect, soundHintVisible, lastAnchor, "actor", {
      visMinX: ax, visMaxX: ax, visMinZ, visMaxZ: ay,
    });
  }

  // 3. Dead/absent actor with an armed objective (catches CLUTCH detonation climax!)
  if (sitePt && (siteAArmed || siteBArmed)) {
    const visMinZ = sitePt.y - REPLAY_TOP_PROJ_Z;
    return computeReplayZoomAndTarget(sitePt.x, 0.5 * (visMinZ + sitePt.y), 22, 20, mapW, mapH, aspect, soundHintVisible, lastAnchor, "site", {
      visMinX: sitePt.x, visMaxX: sitePt.x, visMinZ, visMaxZ: sitePt.y,
    });
  }

  // 4. Combat cluster / ghosts fallback (covers COMEBACK ops=[] and post-death kill endings)
  let wSum = 0;
  let wxSum = 0;
  let wySum = 0;
  let mnX = Infinity;
  let mxX = -Infinity;
  let mnY = Infinity;
  let mxY = -Infinity;
  const addPt = (x, y, w) => {
    if (finiteNum(x) === null || finiteNum(y) === null || !(w > 0)) return;
    wSum += w;
    wxSum += x * w;
    wySum += y * w;
    if (x < mnX) mnX = x;
    if (x > mxX) mxX = x;
    if (y < mnY) mnY = y;
    if (y > mxY) mxY = y;
  };

  const tracers = Array.isArray(frame.tracers) ? frame.tracers : [];
  for (let i = 0; i < tracers.length; i++) {
    const tr = tracers[i];
    if (!tr || typeof tr !== "object") continue;
    const ownerAg = Number.isInteger(tr.owner) ? findAgentById(frame, tr.owner) : null;
    if (safeVis(tr.x0, tr.y0, tr.team ?? -1, ownerAg)) addPt(tr.x0, tr.y0, 1.5);
    if (safeVis(tr.x1, tr.y1, -1, null)) addPt(tr.x1, tr.y1, 2.0);
  }
  for (let i = 0; i < recentDeaths.length; i++) {
    const d = recentDeaths[i];
    addPt(d.x, d.y, 2.5);
  }
  if (sitePt) addPt(sitePt.x, sitePt.y, 2.0);

  const agents = Array.isArray(frame.agents) ? frame.agents : [];
  if (wSum === 0) {
    const prefTeam = moment.team === "blue" ? 1 : moment.team === "red" ? 0 : -1;
    for (let i = 0; i < agents.length; i++) {
      const ag = agents[i];
      if (!isAliveAgent(ag) || !safeVis(ag.x, ag.y, ag.team, ag)) continue;
      if (prefTeam < 0 || ag.team === prefTeam) addPt(ag.x, ag.y, 1.5);
    }
  }
  const ghosts = Array.isArray(frame.ghosts) ? frame.ghosts : [];
  for (let i = 0; i < ghosts.length; i++) {
    const g = ghosts[i];
    if (!g || (g.source === "jepa" && (g.post_contact === false || (g.belief_share ?? g.conf ?? 0) < 0.25))) continue;
    if (safeVis(g.x, g.y, -1, null)) addPt(g.x, g.y, 1.0);
  }

  if (wSum <= 0 || !Number.isFinite(mnX)) return null;
  const visMinZ = mnY - REPLAY_TOP_PROJ_Z;
  const visMaxZ = mxY + REPLAY_FEET_PAD_Z;
  const cx = 0.5 * (mnX + mxX);
  const cz = 0.5 * (visMinZ + visMaxZ);
  const spanX = Math.max(22, (mxX - mnX) + 12);
  const spanZ = Math.max(20, (visMaxZ - visMinZ) + 12);
  return computeReplayZoomAndTarget(cx, cz, spanX, spanZ, mapW, mapH, aspect, soundHintVisible, lastAnchor, "cluster", {
    visMinX: mnX, visMaxX: mxX, visMinZ, visMaxZ,
  });
}

/**
 * Fixed max-zoom Broadcast Replay Camera Lock for short best-action clips
 * (zero pan, zero zoom movement for the entire clip). Computes the union
 * bounding box of the key action across `[window.startIdx, window.endIdx]`
 * and locks onto it as tightly as safely keeps every involved actor/target
 * inside the HUD-safe viewport band (up to 2.95x desktop / 3.25x portrait).
 *
 * Intended for full-visibility (X-Ray) instant replays; callers in honest team
 * FoW should keep using per-frame `resolveInstantReplayCameraFrame`.
 */
export function resolveInstantReplayFixedCamera(moment, frames, windowBounds, opts = {}) {
  if (!moment || !Array.isArray(frames) || frames.length === 0) return null;
  const startIdx = clamp(
    windowBounds && Number.isInteger(windowBounds.startIdx) ? windowBounds.startIdx : 0,
    0,
    frames.length - 1,
  );
  const endIdx = clamp(
    windowBounds && Number.isInteger(windowBounds.endIdx) ? windowBounds.endIdx : frames.length - 1,
    startIdx,
    frames.length - 1,
  );
  const mapMeta = opts.mapMeta || null;
  const firstFrame = getFrameObj(frames[startIdx]) || {};
  const mapW = finiteNum(mapMeta && mapMeta.w) > 0 ? mapMeta.w : (finiteNum(firstFrame.map_w) > 0 ? firstFrame.map_w : 64);
  const mapH = finiteNum(mapMeta && mapMeta.h) > 0 ? mapMeta.h : (finiteNum(firstFrame.map_h) > 0 ? firstFrame.map_h : 64);
  const aspect = finiteNum(opts.viewportAspect) > 0.2 ? opts.viewportAspect : 1.6;
  const isPortrait = aspect < 1.0;
  const soundHintVisible = Boolean(opts.soundHintVisible);
  const isVisFn = typeof opts.isVisibleInView === "function" ? opts.isVisibleInView : null;
  const safeVis = (x, y, team, ag = null) => {
    if (finiteNum(x) === null || finiteNum(y) === null) return false;
    if (!isVisFn) return true;
    try {
      return Boolean(isVisFn(x, y, team, ag));
    } catch (_) {
      return false;
    }
  };
  const csMap = opts.callsignMap instanceof Map
    ? opts.callsignMap
    : buildCallsignToAgentIdMap(frames, opts.callsignRegistry || null);
  const ops = Array.isArray(moment.operators) ? moment.operators : [];
  const ev = moment.evidence && typeof moment.evidence === "object" ? moment.evidence : {};
  const title = typeof moment.title === "string" ? moment.title.toUpperCase() : "";
  const isSiteCentric = SITE_CENTRIC_TITLES.has(title) || ev.event_kind === "armed";
  const actorName = ops.length > 0 && typeof ops[0] === "string" ? ops[0].trim().toLowerCase() : "";
  const actorId = actorName && csMap.has(actorName) ? csMap.get(actorName) : null;
  const mapDiag = Math.hypot(mapW, mapH);
  const victimIds = collectMomentVictimIds(ev, csMap);

  let mnX = Infinity;
  let mxX = -Infinity;
  let mnZ = Infinity;
  let mxZ = -Infinity;
  let count = 0;
  const addPt = (x, y) => {
    if (finiteNum(x) === null || finiteNum(y) === null) return;
    if (x < mnX) mnX = x;
    if (x > mxX) mxX = x;
    if (y < mnZ) mnZ = y;
    if (y > mxZ) mxZ = y;
    count++;
  };

  let anchorKind = "cluster";
  const siteFallback = (f) => {
    const sa = siteCoordFrom(f.site_a) || siteCoordFrom(mapMeta && mapMeta.site_a);
    const sb = siteCoordFrom(f.site_b) || siteCoordFrom(mapMeta && mapMeta.site_b);
    const siteAArmed = Boolean(f.site_a_armed) || f.armed_site === 1;
    const siteBArmed = Boolean(f.site_b_armed) || f.armed_site === 2;
    if (ev.site === "A" && sa && (siteAArmed || safeVis(sa.x, sa.y, -1, null))) return sa;
    if (ev.site === "B" && sb && (siteBArmed || safeVis(sb.x, sb.y, -1, null))) return sb;
    if (siteAArmed && sa) return sa;
    if (siteBArmed && sb) return sb;
    if (sa && (finiteNum(f.site_a_prog) || 0) > 0.04 && safeVis(sa.x, sa.y, -1, null)) return sa;
    if (sb && (finiteNum(f.site_b_prog) || 0) > 0.04 && safeVis(sb.x, sb.y, -1, null)) return sb;
    return null;
  };

  if (isSiteCentric) {
    for (let k = startIdx; k <= endIdx; k++) {
      const f = getFrameObj(frames[k]);
      if (!f) continue;
      const sp = siteFallback(f);
      if (sp) addPt(sp.x, sp.y);
      const actor = findAgentById(f, actorId);
      if (isAliveAgent(actor) && safeVis(actor.x, actor.y, actor.team, actor) && sp) {
        if (Math.hypot(actor.x - sp.x, actor.y - sp.y) <= 18) addPt(actor.x, actor.y);
      }
    }
    if (count > 0) anchorKind = "site";
  }

  if (count === 0 && actorId !== null) {
    let sawDuel = false;
    // Track each named victim's death frame so dead corpses don't pin zoom out after the hero walks away.
    const victimDeathIdx = new Map();
    if (victimIds.size > 0) {
      for (let k = startIdx; k <= endIdx; k++) {
        const f = getFrameObj(frames[k]);
        if (!f || !Array.isArray(f.agents)) continue;
        for (let i = 0; i < f.agents.length; i++) {
          const ag = f.agents[i];
          if (!ag || !victimIds.has(ag.id) || victimDeathIdx.has(ag.id)) continue;
          if (!ag.alive || ag.downed) victimDeathIdx.set(ag.id, k);
        }
      }
    }
    let prevFrameObj = startIdx > 0 ? getFrameObj(frames[startIdx - 1]) : null;
    for (let k = startIdx; k <= endIdx; k++) {
      const f = getFrameObj(frames[k]);
      if (!f) continue;
      const actor = findAgentById(f, actorId);
      if (!isAliveAgent(actor) || !safeVis(actor.x, actor.y, actor.team, actor)) {
        // Post-death clutch climax: include the armed site once the actor dies/disappears
        // so the locked frame still captures the detonation (matching per-frame step 3).
        const sp = siteFallback(f);
        if (sp && (f.site_a_armed || f.site_b_armed || f.armed_site === 1 || f.armed_site === 2)) {
          addPt(sp.x, sp.y);
          sawDuel = true;
        }
        prevFrameObj = f;
        continue;
      }
      addPt(actor.x, actor.y);
      const tracers = Array.isArray(f.tracers) ? f.tracers : [];
      for (let i = 0; i < tracers.length; i++) {
        const tr = tracers[i];
        if (!tr || typeof tr !== "object" || !isActorShotTracer(tr, actor)) continue;
        const x1 = finiteNum(tr.x1);
        const y1 = finiteNum(tr.y1);
        if (x1 === null || y1 === null) continue;
        const dist = Math.hypot(x1 - actor.x, y1 - actor.y);
        if (dist > mapDiag || !safeVis(x1, y1, -1, null)) continue;
        if (isEnemyHitTracer(tr) || (!isNonEnemyHitTracer(tr) && dist <= 22)) {
          addPt(x1, y1);
          sawDuel = true;
        }
      }
      if (victimIds.size > 0 && Array.isArray(f.agents)) {
        for (let i = 0; i < f.agents.length; i++) {
          const ag = f.agents[i];
          if (!ag || !victimIds.has(ag.id) || ag.team === actor.team) continue;
          const dIdx = victimDeathIdx.get(ag.id);
          // Skip corpses after their death frame and skip far-earlier pre-engagement rotations.
          if (dIdx !== undefined && (k > dIdx || k < Math.max(startIdx, dIdx - 12))) continue;
          if (!safeVis(ag.x, ag.y, ag.team, ag)) continue;
          if (Math.hypot(ag.x - actor.x, ag.y - actor.y) <= mapDiag) {
            addPt(ag.x, ag.y);
            sawDuel = true;
          }
        }
      }
      // Capture enemy death transitions (covers HE/grenade/untraced kills with empty ev.victims).
      // Restrict to named victims (or close deaths when ev.victims is empty) so simultaneous cross-map
      // teammate kills in 5v5/8v8 don't collapse the clip to overview zoom.
      if (prevFrameObj && Array.isArray(prevFrameObj.agents) && Array.isArray(f.agents)) {
        const deathCap = Math.max(40, 28 * Math.max(1, Math.max(mapW, mapH) / 64));
        for (let i = 0; i < f.agents.length; i++) {
          const ca = f.agents[i];
          if (!ca || ca.alive || ca.downed || ca.team === actor.team) continue;
          const isNamed = victimIds.has(ca.id);
          if (!isNamed && victimIds.size > 0) continue;
          const pa = findAgentById(prevFrameObj, ca.id);
          if (isAliveAgent(pa) && safeVis(ca.x, ca.y, ca.team, ca)) {
            const dx = finiteNum(ca.x) ?? pa.x;
            const dy = finiteNum(ca.y) ?? pa.y;
            if (Math.hypot(dx - actor.x, dy - actor.y) <= (isNamed ? mapDiag : deathCap)) {
              addPt(dx, dy);
              sawDuel = true;
            }
          }
        }
      }
      prevFrameObj = f;
    }
    if (count > 0) anchorKind = sawDuel ? "actor_duel" : "actor";
  }

  // Fallback for post-death clutch detonation / armed comeback / team cluster
  if (count === 0) {
    for (let k = startIdx; k <= endIdx; k++) {
      const f = getFrameObj(frames[k]);
      if (!f) continue;
      const sp = siteFallback(f);
      if (sp && (f.site_a_armed || f.site_b_armed || f.armed_site === 1 || f.armed_site === 2)) {
        addPt(sp.x, sp.y);
      }
    }
    if (count > 0) anchorKind = "site";
  }

  if (count === 0) {
    for (let k = startIdx; k <= endIdx; k++) {
      const f = getFrameObj(frames[k]);
      if (!f) continue;
      const tracers = Array.isArray(f.tracers) ? f.tracers : [];
      for (let i = 0; i < tracers.length; i++) {
        const tr = tracers[i];
        if (!tr || typeof tr !== "object") continue;
        const ownerAg = Number.isInteger(tr.owner) ? findAgentById(f, tr.owner) : null;
        if (safeVis(tr.x0, tr.y0, tr.team ?? -1, ownerAg)) addPt(tr.x0, tr.y0);
        if (safeVis(tr.x1, tr.y1, -1, null)) addPt(tr.x1, tr.y1);
      }
      const ghosts = Array.isArray(f.ghosts) ? f.ghosts : [];
      for (let i = 0; i < ghosts.length; i++) {
        const g = ghosts[i];
        if (!g || (g.source === "jepa" && (g.post_contact === false || (g.belief_share ?? g.conf ?? 0) < 0.25))) continue;
        if (safeVis(g.x, g.y, -1, null)) addPt(g.x, g.y);
      }
      const sp = siteFallback(f);
      if (sp) addPt(sp.x, sp.y);
    }
  }

  if (count === 0) {
    const prefTeam = moment.team === "blue" ? 1 : moment.team === "red" ? 0 : -1;
    for (let k = startIdx; k <= endIdx; k++) {
      const f = getFrameObj(frames[k]);
      if (!f || !Array.isArray(f.agents)) continue;
      for (let i = 0; i < f.agents.length; i++) {
        const ag = f.agents[i];
        if (!isAliveAgent(ag) || !safeVis(ag.x, ag.y, ag.team, ag)) continue;
        if (prefTeam < 0 || ag.team === prefTeam) addPt(ag.x, ag.y);
      }
    }
  }

  if (count === 0 || !Number.isFinite(mnX)) return null;
  const visMinZ = mnZ - REPLAY_TOP_PROJ_Z;
  const visMaxZ = mxZ + REPLAY_FEET_PAD_Z;
  const cx = 0.5 * (mnX + mxX);
  const cz = 0.5 * (visMinZ + visMaxZ);
  // Tight framing padding including 48°-projected operator/nameplate height so northern labels clear .ir-header.
  const padX = isPortrait ? 10.0 : 9.0;
  const padZ = isPortrait ? 10.0 : 9.0;
  const spanX = Math.max(8, (mxX - mnX) + padX);
  const spanZ = Math.max(8, (visMaxZ - visMinZ) + padZ);
  return computeReplayZoomAndTarget(
    cx,
    cz,
    spanX,
    spanZ,
    mapW,
    mapH,
    aspect,
    soundHintVisible,
    null,
    anchorKind,
    {
      minZoom: 1.0,
      maxZoom: isPortrait ? 3.25 : 2.95,
      scaleHalfByMap: true,
      visMinX: mnX,
      visMaxX: mxX,
      visMinZ,
      visMaxZ,
    },
  );
}
