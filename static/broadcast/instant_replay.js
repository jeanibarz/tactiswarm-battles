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
} from "./moments.js";

export const DEFAULT_INSTANT_REPLAY_SPEED = 0.5;
export const DEFAULT_MAX_WALL_S = 4.8;
export const DEFAULT_MID_SERIES_MAX_WALL_S = 3.6;
export const DEFAULT_MIN_FRAMES = 20;
export const DEFAULT_TAIL_HOLD_FRAMES = 6;
export const DEFAULT_POLICY_HZ = POLICY_HZ || 20;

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
