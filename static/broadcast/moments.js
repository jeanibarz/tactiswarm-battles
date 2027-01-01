/**
 * Broadcast moment banners, pacing/merge scheduler, client-side moment
 * extraction fallback, operator Titles summary, and XSS-safe DOM renderers.
 *
 * Consumes the exact `moments` schema emitted by `src/broadcast/facts.py`
 * (shared with commentary Task 7 and offline battle exports). When pre-baked
 * moments are absent (e.g. live rounds in progress or legacy bundles),
 * `extractRoundMoments` derives the same schema deterministically from frames
 * and the win-probability timeline.
 *
 * Pure data functions run in both the browser and Node.js with zero external
 * dependencies. All text is written strictly via `textContent` and all SVG
 * accents via `createElementNS` (zero HTML string sinks).
 */

import { MAX_SEATS_PER_TEAM, normalizeTeam } from "./callsigns.js?v=1";
import { TICK_HZ, extractStateSummary } from "./win_prob.js?v=1";

const SVG_NS = "http://www.w3.org/2000/svg";

export const POLICY_HZ = TICK_HZ;

// Fixed allow-list of moment titles (1:1 with src/broadcast/facts.py; never free text)
export const MOMENT_TITLES = Object.freeze([
  "FIRST BLOOD",
  "TRADE",
  "DOUBLE",
  "TRIPLE",
  "QUAD",
  "ACE",
  "NADE MULTI-KILL",
  "CLUTCH",
  "IMPOSSIBLE CLUTCH",
  "CLUTCH ACE",
  "COMEBACK",
  "MIRACLE",
  "PLAY OF THE ROUND",
  "BUZZER DEFUSE",
  "NINJA DEFUSE",
  "UNTOUCHABLE",
  "BLINDSIDE",
  "SHIELD WALL",
  "ON FIRE",
  "UNSTOPPABLE",
  "TEAM RUN",
]);

export const MOMENT_TITLES_SET = new Set(MOMENT_TITLES);

export const MOMENT_DEFAULT_TIER = Object.freeze({
  "FIRST BLOOD": 1,
  TRADE: 1,
  DOUBLE: 1,
  TRIPLE: 2,
  QUAD: 2,
  ACE: 3,
  "NADE MULTI-KILL": 2,
  CLUTCH: 1,
  "IMPOSSIBLE CLUTCH": 3,
  "CLUTCH ACE": 3,
  COMEBACK: 2,
  MIRACLE: 3,
  "PLAY OF THE ROUND": 1,
  "BUZZER DEFUSE": 2,
  "NINJA DEFUSE": 2,
  UNTOUCHABLE: 2,
  BLINDSIDE: 1,
  "SHIELD WALL": 1,
  "ON FIRE": 2,
  UNSTOPPABLE: 3,
  "TEAM RUN": 1,
});

// Banner display durations per tier (1.5–2.5 s)
export const TIER_DURATION_S = Object.freeze({
  1: 1.6,
  2: 2.1,
  3: 2.5,
});

// Pacing defaults
export const DEFAULT_PACING_WINDOW_S = 3.0;
export const DEFAULT_COALESCE_WINDOW_S = 0.2;
export const DEFAULT_T1_MAX_QUEUE_DELAY_S = 1.5;

// Tunable rule thresholds (mirroring src/broadcast/facts.py)
const BLIND_ATTRIBUTION_MAX_S = 2.75;

export const THRESHOLDS = Object.freeze({
  TRADE_WINDOW_S: 3.0,
  RAPID_CHAIN_WINDOW_S: 4.0,
  MULTIKILL_DOUBLE_FRAC: 0.35,
  MULTIKILL_TRIPLE_FRAC: 0.55,
  MULTIKILL_QUAD_FRAC: 0.75,
  CLUTCH_T2_MIN_ENEMIES: 2,
  CLUTCH_T3_MIN_ENEMIES: 4,
  COMEBACK_WP_THRESHOLD: 0.10,
  MIRACLE_WP_THRESHOLD: 0.03,
  PLAY_OF_ROUND_MIN_SWING: 0.05,
  BUZZER_DEFUSE_MAX_FUSE_S: 1.0,
  NINJA_DEFUSE_MAX_DIST_M: 10.0,
  UNTOUCHABLE_MIN_KILLS: 3,
  BLINDSIDE_MIN_KILLS: 2,
  BLINDSIDE_WINDOW_S: 3.0,
  BLIND_ATTRIBUTION_MAX_S,
  BLIND_ATTRIBUTION_MAX_TICKS: Math.round(BLIND_ATTRIBUTION_MAX_S * POLICY_HZ),
  SHIELD_WALL_MIN_BLOCKS: 5,
  STREAK_ON_FIRE_ROUNDS: 3,
  STREAK_UNSTOPPABLE_ROUNDS: 5,
  TEAM_STREAK_MIN_ROUNDS: 3,
});

// Deterministic tie-breaker within equal tier (higher wins)
export const TITLE_PRIORITY = Object.freeze({
  "CLUTCH ACE": 100,
  "IMPOSSIBLE CLUTCH": 96,
  MIRACLE: 94,
  ACE: 92,
  UNSTOPPABLE: 88,
  CLUTCH: 84,
  QUAD: 80,
  "BUZZER DEFUSE": 78,
  "NINJA DEFUSE": 76,
  "NADE MULTI-KILL": 75,
  COMEBACK: 74,
  TRIPLE: 70,
  UNTOUCHABLE: 68,
  "ON FIRE": 64,
  "PLAY OF THE ROUND": 52,
  BLINDSIDE: 48,
  "SHIELD WALL": 46,
  DOUBLE: 44,
  "TEAM RUN": 40,
  "FIRST BLOOD": 34,
  TRADE: 30,
});

const MULTIKILL_RANK = Object.freeze({
  DOUBLE: 1,
  TRIPLE: 2,
  QUAD: 3,
  ACE: 4,
});

const CLUTCH_RANK = Object.freeze({
  CLUTCH: 1,
  "IMPOSSIBLE CLUTCH": 2,
  "CLUTCH ACE": 3,
});

const COMEBACK_RANK = Object.freeze({
  COMEBACK: 1,
  MIRACLE: 2,
});

const STREAK_RANK = Object.freeze({
  "ON FIRE": 1,
  UNSTOPPABLE: 2,
});

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function round3(v) {
  return Math.round(v * 1000) / 1000;
}

function safeNonNegInt(v) {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null;
}

function safeTeam(rawTeam, agentId = null, teamSize = 5) {
  if (rawTeam !== null && rawTeam !== undefined && rawTeam !== "") {
    try {
      const t = normalizeTeam(rawTeam);
      if (t === "red" || t === "blue") return t;
    } catch (_) {
      // Fallback below
    }
  }
  if (agentId !== null && teamSize > 0 && agentId < 2 * teamSize) {
    return agentId < teamSize ? "red" : "blue";
  }
  return null;
}

function resolveOperatorName(agentId, rawTeam, teamSize, humanSeat, registry) {
  const safeTs = Math.max(1, Math.min(MAX_SEATS_PER_TEAM, Number.isInteger(teamSize) ? teamSize : 5));
  const team = safeTeam(rawTeam, agentId, safeTs);
  const seat = agentId !== null ? agentId % safeTs : null;
  const isHuman =
    team === "red" &&
    seat !== null &&
    Number.isInteger(humanSeat) &&
    humanSeat >= 0 &&
    seat === humanSeat;

  if (
    registry &&
    typeof registry.callsignFor === "function" &&
    (team === "red" || team === "blue") &&
    seat !== null &&
    seat >= 0 &&
    seat < MAX_SEATS_PER_TEAM
  ) {
    try {
      const info = registry.callsignFor(team, seat, { isHuman });
      return {
        agentId,
        seat,
        team: info.team,
        name: String(info.name),
        role: info.role,
      };
    } catch (_) {
      // Fallback below
    }
  }
  const tag = team === "blue" ? "BLUE" : team === "red" ? "RED" : "UNIT";
  const name = isHuman ? "Wildcard" : seat !== null ? `${tag} #${seat + 1}` : tag;
  return { agentId, seat, team, name, role: seat !== null ? (seat % 3 === 0 ? "Breacher" : seat % 3 === 1 ? "Smoker" : "Scout") : "" };
}

function titlePriority(title) {
  return TITLE_PRIORITY[title] || 0;
}

export function tierDurationS(tier, tierDurations = TIER_DURATION_S) {
  const t = tier === 3 ? 3 : tier === 2 ? 2 : 1;
  const d = tierDurations && Number(tierDurations[t]);
  return Number.isFinite(d) && d > 0 ? d : TIER_DURATION_S[t];
}

/**
 * Validate and normalize a raw moment object (from facts.json or client extractor).
 * Rejects any title outside the fixed `MOMENT_TITLES` allow-list.
 *
 * @param {object | null | undefined} raw
 * @param {number} [fallbackIdx]
 * @returns {object | null}
 */
export function normalizeMoment(raw, fallbackIdx = 0) {
  if (!raw || typeof raw !== "object") return null;
  const title = typeof raw.title === "string" ? raw.title.trim().toUpperCase() : "";
  if (!MOMENT_TITLES_SET.has(title)) return null;

  const rawTier = Number(raw.tier);
  const defaultTier = MOMENT_DEFAULT_TIER[title] || 1;
  const tier = rawTier === 1 || rawTier === 2 || rawTier === 3 ? rawTier : defaultTier;

  const round = Number.isInteger(raw.round) && raw.round >= 1 ? raw.round : 1;
  const rawTick = Number(raw.tick);
  const tick = Number.isFinite(rawTick) && rawTick >= 0 ? Math.trunc(rawTick) : 0;
  const rawT = Number(raw.t);
  const t = Number.isFinite(rawT) && rawT >= 0 ? round3(rawT) : round3(tick / POLICY_HZ);

  const operators = Array.isArray(raw.operators)
    ? raw.operators
        .map((op) => (typeof op === "string" ? op.trim() : ""))
        .filter((op) => op.length > 0)
    : [];

  const team = safeTeam(raw.team);
  const modifiers = Array.isArray(raw.modifiers)
    ? raw.modifiers
        .map((m) => (typeof m === "string" ? m.trim().toUpperCase() : ""))
        .filter((m) => m === "RAPID")
    : [];

  const evidence = raw.evidence && typeof raw.evidence === "object" && !Array.isArray(raw.evidence)
    ? { ...raw.evidence }
    : {};

  const id =
    typeof raw.id === "string" && raw.id.trim().length > 0
      ? raw.id.trim()
      : `r${round}_m${String(fallbackIdx + 1).padStart(3, "0")}`;

  return {
    id,
    title,
    tier,
    operators,
    team,
    tick,
    t,
    round,
    modifiers,
    evidence,
  };
}

/**
 * Format a normalized moment into structured display text using strictly fixed
 * titles and evidence fields (never free-text hallucination).
 *
 * @param {object} moment
 * @param {{ upgradeFrom?: string | null, upgradeChain?: string[] }} [opts]
 * @returns {object}
 */
export function formatMomentDisplay(moment, { upgradeFrom = null, upgradeChain = null } = {}) {
  const m = moment && MOMENT_TITLES_SET.has(moment.title) ? moment : normalizeMoment(moment);
  if (!m) {
    return {
      headline: "",
      kicker: "",
      detail: "",
      tier: 1,
      team: null,
      operators: [],
      isTeamMoment: false,
      upgradeFrom: null,
      upgradeLabel: null,
    };
  }

  const ev = m.evidence || {};
  const title = m.title;
  const isRapid = Array.isArray(m.modifiers) && m.modifiers.includes("RAPID");
  let headline = title;
  let kicker = m.tier === 3 ? "LEGENDARY MOMENT" : m.tier === 2 ? "HIGHLIGHT" : "TACTICAL PLAY";
  let detail = "";

  if (title === "CLUTCH") {
    const lbl = typeof ev.label === "string" && /^1v\d+$/i.test(ev.label)
      ? ev.label
      : Number.isInteger(ev.versus) && ev.versus >= 1
        ? `1v${ev.versus}`
        : "";
    headline = lbl ? `CLUTCH ${lbl}` : "CLUTCH";
    kicker = m.tier === 3 ? "LEGENDARY CLUTCH" : m.tier === 2 ? "CLUTCH VICTORY" : "CLUTCH";
    const parts = [];
    if (Number.isInteger(ev.kills_during_clutch) && ev.kills_during_clutch > 0) {
      parts.push(`${ev.kills_during_clutch} ${ev.kills_during_clutch === 1 ? "KILL" : "KILLS"}`);
    }
    if (typeof ev.win_reason === "string" && ev.win_reason) {
      parts.push(ev.win_reason.replace(/_/g, " ").toUpperCase());
    }
    detail = parts.join(" · ");
  } else if (title === "IMPOSSIBLE CLUTCH") {
    const lbl = typeof ev.label === "string" && /^1v\d+$/i.test(ev.label) ? ev.label : "";
    headline = lbl ? `IMPOSSIBLE CLUTCH ${lbl}` : "IMPOSSIBLE CLUTCH";
    kicker = "LEGENDARY CLUTCH";
    detail = typeof ev.win_reason === "string" && ev.win_reason
      ? `LAST OPERATOR STANDING · ${ev.win_reason.replace(/_/g, " ").toUpperCase()}`
      : "LAST OPERATOR STANDING";
  } else if (title === "CLUTCH ACE") {
    const lbl = typeof ev.label === "string" && /^1v\d+$/i.test(ev.label) ? ev.label : "";
    headline = "CLUTCH ACE";
    kicker = lbl ? `LEGENDARY ${lbl} ACE` : "LEGENDARY CLUTCH ACE";
    detail = Number.isInteger(ev.round_kills) ? `${ev.round_kills} KILLS · WHOLE SQUAD` : "WHOLE ENEMY SQUAD";
  } else if (title === "COMEBACK" || title === "MIRACLE") {
    kicker = title === "MIRACLE" ? "AGAINST ALL ODDS" : "AGAINST THE ODDS";
    if (typeof ev.label === "string" && ev.label.trim()) {
      detail = ev.label.trim().toUpperCase();
    } else if (Number.isFinite(Number(ev.min_wp_pct))) {
      detail = `WON FROM ${Math.max(1, Math.round(Number(ev.min_wp_pct)))}%`;
    }
  } else if (title === "DOUBLE" || title === "TRIPLE" || title === "QUAD" || title === "ACE") {
    kicker = title === "ACE" ? "SQUAD WIPE" : isRapid ? "RAPID MULTI-KILL" : "MULTI-KILL";
    if (isRapid && typeof ev.rapid_label === "string" && ev.rapid_label.trim()) {
      detail = ev.rapid_label.trim();
    } else if (isRapid && Number.isFinite(Number(ev.span_s))) {
      const cap = title.charAt(0) + title.slice(1).toLowerCase();
      detail = `${cap} in ${Number(ev.span_s).toFixed(1)} s`;
    } else if (title === "ACE") {
      detail = Number.isInteger(ev.kills) ? `${ev.kills} ELIMINATIONS · ENTIRE TEAM` : "ENTIRE ENEMY TEAM";
    } else if (Number.isInteger(ev.kills)) {
      detail = `${ev.kills} ELIMINATIONS`;
    }
  } else if (title === "NADE MULTI-KILL") {
    kicker = "EXPLOSIVE MULTI-KILL";
    detail = Number.isInteger(ev.kills) ? `${ev.kills} HE ELIMINATIONS` : "HE GRENADE MULTI-KILL";
  } else if (title === "BUZZER DEFUSE") {
    kicker = "LAST SECOND";
    if (Number.isFinite(Number(ev.fuse_left_s))) {
      detail = `${Number(ev.fuse_left_s).toFixed(1)}s FUSE LEFT`;
    }
  } else if (title === "NINJA DEFUSE") {
    kicker = "STEALTH DEFUSE";
    if (Number.isFinite(Number(ev.nearest_enemy_m))) {
      detail = `ENEMY ${Number(ev.nearest_enemy_m).toFixed(1)}m AWAY`;
    }
  } else if (title === "UNTOUCHABLE") {
    kicker = "FLAWLESS ROUND";
    detail = Number.isInteger(ev.kills) ? `${ev.kills} KILLS · 0 DMG TAKEN` : "0 DMG TAKEN";
  } else if (title === "BLINDSIDE") {
    kicker = "FLASH COMBO";
    detail = Number.isInteger(ev.kills) ? `${ev.kills} BLINDED ELIMINATIONS` : "FLASH-ASSISTED KILLS";
  } else if (title === "SHIELD WALL") {
    kicker = "BREACHER ANCHOR";
    detail = Number.isInteger(ev.blocks) ? `${ev.blocks} SHOTS BLOCKED` : "SHIELD DEFENSE";
  } else if (title === "PLAY OF THE ROUND") {
    kicker = "BIGGEST SWING";
    if (Number.isFinite(Number(ev.wp_swing_pct))) {
      detail = `+${Math.round(Number(ev.wp_swing_pct))}% WIN PROB`;
    }
  } else if (title === "FIRST BLOOD") {
    kicker = "OPENING PICK";
    if (typeof ev.victim === "string" && ev.victim) {
      detail = `ELIMINATED ${ev.victim.toUpperCase()}`;
    }
  } else if (title === "TRADE") {
    kicker = "INSTANT REVENGE";
    if (typeof ev.traded_for === "string" && ev.traded_for) {
      const dtStr = Number.isFinite(Number(ev.dt_s)) ? ` · ${Number(ev.dt_s).toFixed(1)}s` : "";
      detail = `AVENGED ${ev.traded_for.toUpperCase()}${dtStr}`;
    }
  } else if (title === "ON FIRE" || title === "UNSTOPPABLE") {
    kicker = title === "UNSTOPPABLE" ? "LEGENDARY STREAK" : "HOT STREAK";
    if (Number.isInteger(ev.streak_rounds)) {
      detail = `${ev.streak_rounds} CONSECUTIVE ROUNDS`;
    }
  } else if (title === "TEAM RUN") {
    const rawLbl = typeof ev.label === "string" ? ev.label.trim().toUpperCase() : "";
    const lbl = /^RUN OF \d+$/.test(rawLbl)
      ? rawLbl
      : Number.isInteger(ev.streak) && ev.streak >= 1
        ? `RUN OF ${ev.streak}`
        : "TEAM RUN";
    headline = lbl;
    kicker = "MOMENTUM STREAK";
    detail = m.team ? `${m.team.toUpperCase()} ROUND STREAK` : "ROUND STREAK";
  }

  let upgradeLabel = null;
  if (typeof upgradeFrom === "string" && upgradeFrom && upgradeFrom !== title) {
    upgradeLabel = `${upgradeFrom} → ${headline}`;
    kicker = upgradeLabel;
  } else if (Array.isArray(upgradeChain) && upgradeChain.length >= 2) {
    const prev = upgradeChain[upgradeChain.length - 2];
    if (prev && prev !== title) {
      upgradeLabel = `${prev} → ${headline}`;
      kicker = upgradeLabel;
    }
  }

  const isTeamMoment = m.operators.length === 0;
  return {
    headline,
    kicker,
    detail,
    tier: m.tier,
    team: m.team,
    operators: m.operators.slice(),
    isTeamMoment,
    upgradeFrom: upgradeFrom || null,
    upgradeLabel,
  };
}

// ---------------------------------------------------------------------------
// Pure pacing & merge scheduler (at most 1 banner per 3 s, highest tier wins,
// queued/active multi-kill chains upgrade in place instead of stacking).
// ---------------------------------------------------------------------------

function compareMomentPriority(a, b) {
  if (a.tier !== b.tier) return a.tier - b.tier;
  const pa = titlePriority(a.title);
  const pb = titlePriority(b.title);
  if (pa !== pb) return pa - pb;
  return 0;
}

function samePrimaryOperator(a, b) {
  const opA = Array.isArray(a.operators) && a.operators.length > 0 ? a.operators[0] : null;
  const opB = Array.isArray(b.operators) && b.operators.length > 0 ? b.operators[0] : null;
  return Boolean(opA && opB && opA === opB);
}

/**
 * Determine whether `candidate` should merge/upgrade `current` in place
 * (e.g. DOUBLE -> TRIPLE -> QUAD -> ACE, or CLUTCH -> CLUTCH ACE) instead of
 * queuing a stacked banner.
 */
export function canUpgradeInPlace(current, candidate) {
  if (!current || !candidate) return false;
  if (current.round !== candidate.round) return false;
  if (current.title === candidate.title) return false;

  if (samePrimaryOperator(current, candidate)) {
    const mkA = MULTIKILL_RANK[current.title] || 0;
    const mkB = MULTIKILL_RANK[candidate.title] || 0;
    if (mkA > 0 && mkB > mkA) return true;
    if (mkA > 0 && candidate.title === "CLUTCH ACE") return true;

    const clA = CLUTCH_RANK[current.title] || 0;
    const clB = CLUTCH_RANK[candidate.title] || 0;
    if (clA > 0 && clB > clA) return true;

    const stA = STREAK_RANK[current.title] || 0;
    const stB = STREAK_RANK[candidate.title] || 0;
    if (stA > 0 && stB > stA) return true;
  }

  if (current.team && candidate.team && current.team === candidate.team) {
    const cbA = COMEBACK_RANK[current.title] || 0;
    const cbB = COMEBACK_RANK[candidate.title] || 0;
    if (cbA > 0 && cbB > cbA) return true;
  }

  return false;
}

/**
 * Pure pacing & merge function for broadcast moment banners.
 *
 * Guarantees:
 * - At most one distinct banner starts within any `minIntervalS` (default 3.0 s) window.
 * - Simultaneous/near-simultaneous bursts and queued candidates pick the highest tier.
 * - Upgradeable chains (e.g. TRIPLE -> QUAD -> ACE for the same operator) upgrade
 *   the active banner in place instead of stacking a second banner.
 * - Stale tier-1 chatter delayed beyond `maxT1QueueDelayS` expires cleanly.
 *
 * @param {Array<object>} rawMoments
 * @param {object} [options]
 * @returns {Array<object>} Scheduled banner windows
 */
export function planMomentBanners(rawMoments, options = {}) {
  const minIntervalS =
    typeof options.minIntervalS === "number" && Number.isFinite(options.minIntervalS) && options.minIntervalS > 0
      ? options.minIntervalS
      : DEFAULT_PACING_WINDOW_S;
  const coalesceWindowS =
    typeof options.coalesceWindowS === "number" && Number.isFinite(options.coalesceWindowS) && options.coalesceWindowS >= 0
      ? options.coalesceWindowS
      : DEFAULT_COALESCE_WINDOW_S;
  const maxT1QueueDelayS =
    typeof options.maxT1QueueDelayS === "number" && Number.isFinite(options.maxT1QueueDelayS) && options.maxT1QueueDelayS >= 0
      ? options.maxT1QueueDelayS
      : DEFAULT_T1_MAX_QUEUE_DELAY_S;
  const tierDurations = options.tierDurations || TIER_DURATION_S;
  const suppressTitles = options.suppressTitles instanceof Set ? options.suppressTitles : null;

  const normalized = [];
  const src = Array.isArray(rawMoments) ? rawMoments : [];
  for (let i = 0; i < src.length; i++) {
    const m = normalizeMoment(src[i], i);
    if (!m) continue;
    if (suppressTitles && suppressTitles.has(m.title)) continue;
    normalized.push(m);
  }
  if (normalized.length === 0) return [];

  // Deterministic sort: round, time, highest tier first, title priority, id
  normalized.sort((a, b) => {
    if (a.round !== b.round) return a.round - b.round;
    if (Math.abs(a.t - b.t) > 1e-6) return a.t - b.t;
    const cmp = compareMomentPriority(b, a);
    if (cmp !== 0) return cmp;
    return a.id.localeCompare(b.id);
  });

  // Group into simultaneous bursts (same round & within coalesceWindowS)
  const bursts = [];
  for (let i = 0; i < normalized.length; i++) {
    const mo = normalized[i];
    const last = bursts.length > 0 ? bursts[bursts.length - 1] : null;
    if (last && last.round === mo.round && mo.t - last.t <= coalesceWindowS + 1e-6) {
      last.items.push(mo);
      if (compareMomentPriority(mo, last.primary) > 0) {
        last.primary = mo;
      }
    } else {
      bursts.push({
        round: mo.round,
        t: mo.t,
        primary: mo,
        items: [mo],
      });
    }
  }

  for (const b of bursts) {
    const seen = new Set([b.primary.title]);
    b.secondaryTitles = [];
    for (const item of b.items) {
      if (!seen.has(item.title)) {
        seen.add(item.title);
        b.secondaryTitles.push(item.title);
      }
    }
  }

  const banners = [];
  let active = null;
  let pending = null;

  function makeBanner(burst, startS) {
    const primary = burst.primary;
    const dur = tierDurationS(primary.tier, tierDurations);
    const endS = round3(startS + dur);
    const display = formatMomentDisplay(primary);
    const banner = {
      id: primary.id,
      round: primary.round,
      startS: round3(startS),
      endS,
      peakTier: primary.tier,
      currentMoment: primary,
      secondaryTitles: burst.secondaryTitles.slice(),
      stages: [
        {
          atS: round3(startS),
          endS,
          moment: primary,
          title: primary.title,
          tier: primary.tier,
          upgradeFrom: null,
          upgradeChain: [primary.title],
          display,
        },
      ],
    };
    banners.push(banner);
    return banner;
  }

  function applyInPlaceUpgrade(banner, nextMoment, atS, secondaryTitles = []) {
    const prevStage = banner.stages[banner.stages.length - 1];
    const safeAtS = round3(Math.max(prevStage.atS + 0.01, atS));
    prevStage.endS = safeAtS;
    const upgradeChain = [...prevStage.upgradeChain, nextMoment.title];
    const dur = tierDurationS(nextMoment.tier, tierDurations);
    const newEndS = round3(Math.max(banner.endS, safeAtS + dur));
    const display = formatMomentDisplay(nextMoment, {
      upgradeFrom: prevStage.title,
      upgradeChain,
    });
    banner.stages.push({
      atS: safeAtS,
      endS: newEndS,
      moment: nextMoment,
      title: nextMoment.title,
      tier: nextMoment.tier,
      upgradeFrom: prevStage.title,
      upgradeChain,
      display,
    });
    banner.currentMoment = nextMoment;
    banner.endS = newEndS;
    banner.peakTier = Math.max(banner.peakTier, nextMoment.tier);
    for (const st of secondaryTitles) {
      if (st !== nextMoment.title && !banner.secondaryTitles.includes(st)) {
        banner.secondaryTitles.push(st);
      }
    }
  }

  function isPendingEligibleAt(cand, slotS) {
    if (!cand) return false;
    if (cand.primary.tier >= 2) return true;
    return slotS - cand.t <= maxT1QueueDelayS + 1e-6;
  }

  function nextSlotFor(banner) {
    return round3(Math.max(banner.startS + minIntervalS, banner.endS));
  }

  function flushPendingUpTo(limitRound, limitT) {
    while (pending && active) {
      if (pending.round !== active.round) {
        pending = null;
        break;
      }
      const nextSlotS = nextSlotFor(active);
      const reachedSlot =
        limitRound === null ||
        pending.round < limitRound ||
        (pending.round === limitRound && limitT + 1e-6 >= nextSlotS);
      if (!reachedSlot) break;

      const cand = pending;
      pending = null;
      if (isPendingEligibleAt(cand, nextSlotS)) {
        active = makeBanner(cand, nextSlotS);
      }
    }
  }

  for (let i = 0; i < bursts.length; i++) {
    const burst = bursts[i];

    // New round resets pacing window cleanly (flush any pending from prior round first)
    if (active && active.round !== burst.round) {
      flushPendingUpTo(burst.round, burst.t);
      active = null;
      pending = null;
    }

    // If `active` is still on screen and this burst upgrades it in place (e.g. TRIPLE -> QUAD -> ACE),
    // upgrade BEFORE flushing pending or starting a new banner so chains never collide or split!
    if (
      active &&
      active.round === burst.round &&
      burst.t <= active.endS + 1e-6 &&
      canUpgradeInPlace(active.currentMoment, burst.primary)
    ) {
      applyInPlaceUpgrade(active, burst.primary, burst.t, burst.secondaryTitles);
      continue;
    }

    // Flush any queued banner whose non-overlapping pacing slot has arrived
    flushPendingUpTo(burst.round, burst.t);

    if (!active) {
      active = makeBanner(burst, burst.t);
      continue;
    }

    const nextAllowedS = nextSlotFor(active);
    if (burst.t + 1e-6 >= nextAllowedS) {
      active = makeBanner(burst, burst.t);
      continue;
    }

    // Inside the 3 s pacing window of `active` (and not an in-place upgrade of an on-screen banner):
    // compete for the single pending queue slot (highest tier wins, or upgrade pending in place).
    if (!pending) {
      pending = burst;
    } else if (canUpgradeInPlace(pending.primary, burst.primary)) {
      const mergedSecondary = [...pending.secondaryTitles];
      for (const st of burst.secondaryTitles) {
        if (!mergedSecondary.includes(st) && st !== burst.primary.title) {
          mergedSecondary.push(st);
        }
      }
      pending = {
        round: burst.round,
        t: burst.t,
        primary: burst.primary,
        items: [...pending.items, ...burst.items],
        secondaryTitles: mergedSecondary,
      };
    } else if (compareMomentPriority(burst.primary, pending.primary) > 0) {
      pending = burst;
    }
  }

  // Flush final queued moment (e.g. round-end CLUTCH / MIRACLE queued after a mid-round kill)
  flushPendingUpTo(null, Infinity);

  // Strip internal scratch field `currentMoment` from public objects
  return banners.map((b) => ({
    id: b.id,
    round: b.round,
    startS: b.startS,
    endS: b.endS,
    peakTier: b.peakTier,
    stages: b.stages,
    secondaryTitles: b.secondaryTitles,
  }));
}

/**
 * Select the currently active banner stage at simulation time `simTimeS`.
 *
 * @param {Array<object>} banners  Output of `planMomentBanners`
 * @param {number} simTimeS
 * @param {{ round?: number | null }} [opts]
 * @returns {object | null}
 */
export function selectActiveBanner(banners, simTimeS, { round = null } = {}) {
  if (!Array.isArray(banners) || banners.length === 0) return null;
  if (typeof simTimeS !== "number" || !Number.isFinite(simTimeS) || simTimeS < 0) return null;

  for (let i = banners.length - 1; i >= 0; i--) {
    const b = banners[i];
    if (!b || !Array.isArray(b.stages) || b.stages.length === 0) continue;
    if (Number.isInteger(round) && round > 0 && b.round !== round) continue;
    if (simTimeS + 1e-6 < b.startS || simTimeS > b.endS + 1e-6) continue;

    let stageIdx = 0;
    for (let s = b.stages.length - 1; s >= 0; s--) {
      if (simTimeS + 1e-6 >= b.stages[s].atS) {
        stageIdx = s;
        break;
      }
    }
    const stage = b.stages[stageIdx];
    const span = Math.max(0.05, stage.endS - stage.atS);
    const elapsedS = Math.max(0, simTimeS - stage.atS);
    const remainingS = Math.max(0, b.endS - simTimeS);
    const progress = clamp(elapsedS / span, 0, 1);

    return {
      banner: b,
      stage,
      stageIndex: stageIdx,
      triggerKey: `${b.id}:${stageIdx}:${stage.title}`,
      elapsedS: round3(elapsedS),
      remainingS: round3(remainingS),
      progress,
      upgraded: stageIdx > 0,
      upgradeLabel: stage.display.upgradeLabel,
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Client-side moments extractor (live / fallback when bundle lacks facts.moments)
// ---------------------------------------------------------------------------

function unwrapFrame(item) {
  if (!item || typeof item !== "object") return null;
  if (item.frame && typeof item.frame === "object") return item.frame;
  return item;
}

function classifyMultiKill(kills, enemyTeamSize) {
  const ts = Math.max(1, enemyTeamSize | 0);
  if (ts >= 2 && kills >= ts) return ["ACE", 3];
  if (ts <= 5) {
    if (kills >= 4) return ["QUAD", 2];
    if (kills === 3) return ["TRIPLE", 2];
    if (kills === 2) return ["DOUBLE", 1];
    return null;
  }
  const frac = kills / ts;
  if (kills >= 4 && frac >= THRESHOLDS.MULTIKILL_QUAD_FRAC) return ["QUAD", 2];
  if (kills >= 3 && frac >= THRESHOLDS.MULTIKILL_TRIPLE_FRAC) return ["TRIPLE", 2];
  if (kills >= 2 && frac >= THRESHOLDS.MULTIKILL_DOUBLE_FRAC) return ["DOUBLE", 1];
  return null;
}

function wpForTeam(wpRed, team) {
  return team === "red" ? wpRed : 1.0 - wpRed;
}

function lookupWpAtOrBefore(points, tick) {
  let lo = 0;
  let hi = points.length - 1;
  let ans = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].tick <= tick) {
      ans = points[mid];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

function lookupWpAtOrAfter(points, tick) {
  let lo = 0;
  let hi = points.length - 1;
  let ans = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].tick >= tick) {
      ans = points[mid];
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return ans;
}

/**
 * Derive broadcast moments from raw frames + win-probability timeline (matching
 * `src/broadcast/facts.py` schema & rules).
 *
 * When `progressiveMultikill` is true (default), emits intermediate DOUBLE /
 * TRIPLE / QUAD steps as kills land so the banner upgrades in place ("TRIPLE → QUAD").
 *
 * @param {Array<object>} rawFrames
 * @param {object} [options]
 * @returns {Array<object>}
 */
export function extractRoundMoments(rawFrames, options = {}) {
  const list = Array.isArray(rawFrames) ? rawFrames : [];
  if (list.length === 0) return [];

  const initMap = options.initMap || null;
  const registry = options.registry || null;
  const roundNum = Number.isInteger(options.roundNum) && options.roundNum >= 1 ? options.roundNum : 1;
  const progressiveMultikill = options.progressiveMultikill !== false;
  const wpPoints = Array.isArray(options.wpPoints) ? options.wpPoints : [];
  const opStreaksIn = options.opStreaks || null;
  const teamStreaksIn = options.teamStreaks || null;

  const tradeWindowTicks = Math.round(THRESHOLDS.TRADE_WINDOW_S * POLICY_HZ);
  const rapidWindowTicks = Math.round(THRESHOLDS.RAPID_CHAIN_WINDOW_S * POLICY_HZ);
  const blindsideWindowTicks = Math.round(THRESHOLDS.BLINDSIDE_WINDOW_S * POLICY_HZ);
  const blindAttributionMaxTicks = Math.round(THRESHOLDS.BLIND_ATTRIBUTION_MAX_S * POLICY_HZ);

  let teamSize = 5;
  let humanSeat = -1;
  let lastFrame = null;
  let lastTick = 0;
  let armedSite = null;
  let armedSitePos = null;
  let lastArmedFuseLeftS = null;
  let defuseTick = null;
  let defuseActorName = null;
  let defuseFuseLeftS = null;
  let defuseNearestEnemyM = null;
  let defused = false;
  let prevArmed = false;

  const opState = new Map(); // agentId -> tracking state
  const enemyKills = [];
  const blindByVictim = new Map(); // victimId -> { tick, flasherId, flasherTeam, flasherName }
  const blindsideKills = [];
  const clutchByTeam = { red: null, blue: null };
  const attributedEvents = []; // for PLAY OF THE ROUND
  const prevHpById = new Map();

  function ensureOp(agentId, rawTeam) {
    if (agentId === null) return null;
    if (!opState.has(agentId)) {
      const info = resolveOperatorName(agentId, rawTeam, teamSize, humanSeat, registry);
      opState.set(agentId, {
        ...info,
        kills: 0,
        killTicks: [],
        victims: [],
        heKillsByTick: new Map(),
        lastMkTitle: null,
        shieldBlocks: 0,
        lastShieldBlockTick: 0,
        tookDamage: false,
        survived: true,
        deathTick: null,
      });
    }
    return opState.get(agentId);
  }

  const moments = [];
  let seq = 1;
  const pushMoment = (m) => {
    moments.push({
      id: `r${roundNum}_m${String(seq++).padStart(3, "0")}`,
      round: roundNum,
      ...m,
      t: round3((m.tick || 0) / POLICY_HZ),
    });
  };

  let firstBloodEmitted = false;
  const tradedKillIndices = new Set();

  for (let i = 0; i < list.length; i++) {
    const fr = unwrapFrame(list[i]);
    if (!fr || !Array.isArray(fr.agents)) continue;
    const tick = typeof fr.tick === "number" && Number.isFinite(fr.tick) ? Math.trunc(fr.tick) : i;
    if (lastFrame && lastFrame.done && tick === lastTick) continue;
    lastFrame = fr;
    if (tick > lastTick) lastTick = tick;

    const summary = extractStateSummary(fr, initMap);
    teamSize = summary.team_size;
    if (Number.isInteger(fr.human_seat)) humanSeat = fr.human_seat;

    // Track alive, damage taken, and clutch entry
    const aliveRed = [];
    const aliveBlue = [];
    for (let a = 0; a < fr.agents.length; a++) {
      const ag = fr.agents[a];
      if (!ag || typeof ag !== "object") continue;
      const aid = safeNonNegInt(ag.id !== undefined ? ag.id : a);
      if (aid === null) continue;
      const op = ensureOp(aid, ag.team);
      const effHp = (Number(ag.hp) || 0) + (Number(ag.armor) || 0);
      if (prevHpById.has(aid) && effHp < prevHpById.get(aid) - 0.01) {
        op.tookDamage = true;
      }
      prevHpById.set(aid, effHp);
      if (ag.alive) {
        if (op.team === "red") aliveRed.push(op);
        else if (op.team === "blue") aliveBlue.push(op);
      } else if (op.survived) {
        op.survived = false;
        op.deathTick = tick;
      }
    }

    if (summary.armed) {
      if (!prevArmed) {
        armedSite = summary.armed_site === 2 ? "B" : "A";
      }
      const sp = summary.armed_site === 2 ? fr.site_b : fr.site_a;
      if (Array.isArray(sp) && sp.length >= 2 && Number.isFinite(Number(sp[0])) && Number.isFinite(Number(sp[1]))) {
        armedSitePos = [Number(sp[0]), Number(sp[1])];
      }
      if (!summary.done && Number.isFinite(summary.fuse_remaining_s)) {
        lastArmedFuseLeftS = round3(summary.fuse_remaining_s);
      }
    }
    prevArmed = summary.armed;

    function recordDefuseAt(frameObj, sumObj, explicitActorId) {
      if (defused) return;
      defused = true;
      defuseTick = tick;
      const sitePos =
        armedSitePos ||
        (sumObj.armed_site === 2 ? frameObj.site_b : frameObj.site_a) ||
        frameObj.site_a ||
        frameObj.site_b;
      let resolvedActorId = explicitActorId;
      if (resolvedActorId === null && Array.isArray(sitePos) && sitePos.length >= 2) {
        // Mirror src/broadcast/facts.py:1547 — attribute defuse to nearest alive Blue (CT) defender
        let bestDist = Infinity;
        for (const ag of frameObj.agents || []) {
          if (!ag || !ag.alive) continue;
          const aid = safeNonNegInt(ag.id);
          if (aid === null || safeTeam(ag.team, aid, teamSize) !== "blue") continue;
          const d = Math.hypot((Number(ag.x) || 0) - Number(sitePos[0]), (Number(ag.y) || 0) - Number(sitePos[1]));
          if (d < bestDist) {
            bestDist = d;
            resolvedActorId = aid;
          }
        }
      }
      const op = resolvedActorId !== null ? ensureOp(resolvedActorId, "blue") : null;
      defuseActorName = op ? op.name : null;
      if (op) attributedEvents.push({ tick, kind: "defuse", opName: op.name, team: "blue" });
      if (
        sumObj.armed &&
        typeof frameObj.fuse_remaining === "number" &&
        Number.isFinite(frameObj.fuse_remaining)
      ) {
        defuseFuseLeftS = round3(Math.max(0, frameObj.fuse_remaining) / POLICY_HZ);
      } else if (lastArmedFuseLeftS !== null) {
        defuseFuseLeftS = lastArmedFuseLeftS;
      }
      if (Array.isArray(sitePos) && sitePos.length >= 2) {
        let minDist = Infinity;
        for (const ag of frameObj.agents || []) {
          if (!ag || !ag.alive || safeTeam(ag.team, safeNonNegInt(ag.id), teamSize) !== "red") continue;
          const d = Math.hypot((Number(ag.x) || 0) - Number(sitePos[0]), (Number(ag.y) || 0) - Number(sitePos[1]));
          if (d < minDist) minDist = d;
        }
        if (Number.isFinite(minDist)) defuseNearestEnemyM = Math.round(minDist * 10) / 10;
      }
    }

    // Events on this tick
    const events = Array.isArray(fr.events) ? fr.events : [];
    const heKillsThisTick = new Map(); // killerId -> { killer, victims }
    const progressiveCandidatesThisTick = [];
    for (let e = 0; e < events.length; e++) {
      const ev = events[e];
      if (!ev || typeof ev !== "object") continue;
      const kind = ev.kind;

      if (kind === "flash_enemy_blind" || kind === "flash" || kind === "flash_blind") {
        const actorId = safeNonNegInt(ev.actor);
        const targetId = safeNonNegInt(ev.target !== undefined ? ev.target : ev.victim);
        if (actorId !== null && targetId !== null) {
          const actor = ensureOp(actorId, ev.actor_team);
          const target = ensureOp(targetId, ev.target_team);
          if (actor && target && actor.team && target.team && actor.team !== target.team) {
            blindByVictim.set(targetId, {
              tick,
              flasherId: actorId,
              flasherTeam: actor.team,
              flasherName: actor.name,
            });
          }
        }
      } else if (kind === "shield_block") {
        const actorId = safeNonNegInt(ev.actor !== undefined ? ev.actor : ev.victim);
        if (actorId !== null) {
          const op = ensureOp(actorId, ev.team);
          if (op) {
            op.shieldBlocks += 1;
            op.lastShieldBlockTick = tick;
          }
        }
      } else if (kind === "armed") {
        const actorId = safeNonNegInt(ev.actor);
        if (actorId !== null) {
          const op = ensureOp(actorId, "red");
          if (op) attributedEvents.push({ tick, kind: "armed", opName: op.name, team: "red" });
        }
      } else if (kind === "defuse") {
        recordDefuseAt(fr, summary, safeNonNegInt(ev.actor));
      } else if (kind === "round_end" && (ev.win_reason === 4 || ev.reason === "defuse")) {
        recordDefuseAt(fr, summary, safeNonNegInt(ev.actor));
      } else if (kind === "kill") {
        const killerId = safeNonNegInt(ev.killer);
        const victimId = safeNonNegInt(ev.victim !== undefined ? ev.victim : ev.id);
        const victimTeam = safeTeam(ev.victim_team !== undefined ? ev.victim_team : ev.team, victimId, teamSize);
        const killerTeam = killerId !== null ? safeTeam(ev.killer_team, killerId, teamSize) : null;
        if (killerId === null || !killerTeam || killerTeam === victimTeam) continue;

        const killer = ensureOp(killerId, killerTeam);
        const victim = victimId !== null ? ensureOp(victimId, victimTeam) : null;
        if (!killer) continue;

        killer.kills += 1;
        killer.killTicks.push(tick);
        if (victim) killer.victims.push(victim.name);
        const isHeKill =
          ev.weapon === "HE" ||
          ev.weapon === 3 ||
          (typeof ev.weapon === "string" && ev.weapon.trim().toUpperCase() === "HE");
        if (isHeKill) {
          if (!heKillsThisTick.has(killerId)) {
            heKillsThisTick.set(killerId, { killer, victims: [] });
          }
          heKillsThisTick.get(killerId).victims.push(victim ? victim.name : "");
          killer.heKillsByTick.set(tick, (killer.heKillsByTick.get(tick) || 0) + 1);
        }

        const killIdx = enemyKills.length;
        enemyKills.push({
          tick,
          killerId,
          killerName: killer.name,
          killerTeam,
          victimId,
          victimName: victim ? victim.name : "",
          victimTeam,
        });
        attributedEvents.push({ tick, kind: "kill", opName: killer.name, team: killerTeam });

        // 1. FIRST BLOOD
        if (!firstBloodEmitted) {
          firstBloodEmitted = true;
          pushMoment({
            title: "FIRST BLOOD",
            tier: 1,
            operators: [killer.name],
            team: killerTeam,
            tick,
            evidence: {
              killer: killer.name,
              victim: victim ? victim.name : "",
            },
          });
        }

        // 2. TRADE (<= 3.0 s)
        if (victimId !== null) {
          for (let k = killIdx - 1; k >= 0; k--) {
            if (tradedKillIndices.has(k)) continue;
            const prev = enemyKills[k];
            const dt = tick - prev.tick;
            if (dt > tradeWindowTicks) break;
            if (
              prev.killerId === victimId &&
              prev.victimTeam === killerTeam &&
              prev.victimId !== killerId
            ) {
              tradedKillIndices.add(k);
              pushMoment({
                title: "TRADE",
                tier: 1,
                operators: [killer.name],
                team: killerTeam,
                tick,
                evidence: {
                  trader: killer.name,
                  traded_for: prev.victimName,
                  victim: victim ? victim.name : "",
                  dt_s: Math.round((dt / POLICY_HZ) * 100) / 100,
                },
              });
              break;
            }
          }
        }

        // 3. Defer progressive multi-kill emission until end of tick so single-nade clusters
        // match facts.py:2104-2110 (emit NADE MULTI-KILL instead of double-crediting DOUBLE/TRIPLE)
        if (progressiveMultikill) {
          progressiveCandidatesThisTick.push({ killer, killerId, killerTeam });
        }

        // 4. Blindside kill candidate (victim blinded by teammate's flash)
        const blindRec = victimId !== null ? blindByVictim.get(victimId) : null;
        if (
          blindRec &&
          blindRec.flasherTeam === killerTeam &&
          blindRec.flasherId !== killerId &&
          tick - blindRec.tick <= blindAttributionMaxTicks
        ) {
          blindsideKills.push({
            tick,
            team: killerTeam,
            flasher: blindRec.flasherName,
            killer: killer.name,
            victim: victim ? victim.name : "",
          });
        }
      }
    }

    // Handle real viewer/server.py defuse win without an explicit `kind: "defuse"` event
    if (
      summary.done &&
      !defused &&
      (fr.win_reason === 4 || String(fr.win_reason_label || "").toLowerCase() === "defuse")
    ) {
      recordDefuseAt(fr, summary, null);
    }

    // Emit NADE MULTI-KILL (same-tick >= 2 enemy HE kills by one operator)
    for (const rec of heKillsThisTick.values()) {
      if (rec.victims.length >= 2) {
        pushMoment({
          title: "NADE MULTI-KILL",
          tier: 2,
          operators: [rec.killer.name],
          team: rec.killer.team,
          tick,
          evidence: { kills: rec.victims.length, weapon: "HE", victims: rec.victims.slice() },
        });
      }
    }

    // Emit progressive multi-kills after tick events (suppressing generic DOUBLE/TRIPLE when
    // all kills so far came from one HE nade cluster, matching src/broadcast/facts.py:2104-2110)
    if (progressiveMultikill && progressiveCandidatesThisTick.length > 0) {
      const seenKillers = new Set();
      for (const item of progressiveCandidatesThisTick) {
        if (seenKillers.has(item.killerId)) continue;
        seenKillers.add(item.killerId);
        const killer = item.killer;
        const heCountThisTick = killer.heKillsByTick.get(tick) || 0;
        const singleNadeOnly = heCountThisTick >= 2 && heCountThisTick === killer.kills;
        const mk = classifyMultiKill(killer.kills, teamSize);
        if (mk && mk[0] !== killer.lastMkTitle && !(singleNadeOnly && (mk[0] === "DOUBLE" || mk[0] === "TRIPLE"))) {
          killer.lastMkTitle = mk[0];
          const [mkTitle, mkTier] = mk;
          const spanS = Math.round(((tick - killer.killTicks[0]) / POLICY_HZ) * 100) / 100;
          let isRapid = killer.killTicks.length >= 2;
          for (let g = 1; g < killer.killTicks.length; g++) {
            if (killer.killTicks[g] - killer.killTicks[g - 1] > rapidWindowTicks) {
              isRapid = false;
              break;
            }
          }
          const cap = mkTitle.charAt(0) + mkTitle.slice(1).toLowerCase();
          const mkEv = {
            kills: killer.kills,
            enemy_team_size: teamSize,
            span_s: spanS,
            rapid: isRapid,
            victims: killer.victims.slice(),
          };
          if (isRapid) mkEv.rapid_label = `${cap} in ${spanS.toFixed(1)} s`;
          const mom = {
            title: mkTitle,
            tier: mkTier,
            operators: [killer.name],
            team: item.killerTeam,
            tick,
            evidence: mkEv,
          };
          if (isRapid) mom.modifiers = ["RAPID"];
          pushMoment(mom);
        }
      }
    }

    // Track 1vN clutch entry after tick deaths (mirror facts.py:1586: skip done tick & 1v1 rounds)
    if (!summary.done && teamSize >= 2) {
      if (aliveRed.length === 1 && aliveBlue.length >= 1 && !clutchByTeam.red) {
        clutchByTeam.red = {
          agentId: aliveRed[0].agentId,
          initialEnemies: aliveBlue.length,
          killsAtStart: aliveRed[0].kills,
          startTick: tick,
        };
      }
      if (aliveBlue.length === 1 && aliveRed.length >= 1 && !clutchByTeam.blue) {
        clutchByTeam.blue = {
          agentId: aliveBlue[0].agentId,
          initialEnemies: aliveRed.length,
          killsAtStart: aliveBlue[0].kills,
          startTick: tick,
        };
      }
    }
  }

  // Finalize round-level moments
  const lastSummary = lastFrame ? extractStateSummary(lastFrame, initMap) : null;
  const done = Boolean(lastSummary && lastSummary.done);
  const winner =
    lastSummary && lastSummary.winner === 0
      ? "red"
      : lastSummary && lastSummary.winner === 1
        ? "blue"
        : "draw";
  const winReasonLabel = lastFrame && lastFrame.win_reason_label ? String(lastFrame.win_reason_label) : "";

  // Non-progressive multi-kill & UNTOUCHABLE & SHIELD WALL
  for (const op of opState.values()) {
    if (!progressiveMultikill) {
      const mk = classifyMultiKill(op.kills, teamSize);
      const singleNadeCluster =
        op.heKillsByTick.size === 1 &&
        Array.from(op.heKillsByTick.values())[0] === op.kills &&
        op.kills >= 2;
      if (mk && !(singleNadeCluster && (mk[0] === "DOUBLE" || mk[0] === "TRIPLE"))) {
        const [mkTitle, mkTier] = mk;
        const lastKTick = op.killTicks[op.killTicks.length - 1] || lastTick;
        const spanS = Math.round(((lastKTick - op.killTicks[0]) / POLICY_HZ) * 100) / 100;
        let isRapid = op.killTicks.length >= 2;
        for (let g = 1; g < op.killTicks.length; g++) {
          if (op.killTicks[g] - op.killTicks[g - 1] > rapidWindowTicks) {
            isRapid = false;
            break;
          }
        }
        const cap = mkTitle.charAt(0) + mkTitle.slice(1).toLowerCase();
        const mkEv = {
          kills: op.kills,
          enemy_team_size: teamSize,
          span_s: spanS,
          rapid: isRapid,
          victims: op.victims.slice(),
        };
        if (isRapid) mkEv.rapid_label = `${cap} in ${spanS.toFixed(1)} s`;
        const mom = {
          title: mkTitle,
          tier: mkTier,
          operators: [op.name],
          team: op.team,
          tick: lastKTick,
          evidence: mkEv,
        };
        if (isRapid) mom.modifiers = ["RAPID"];
        pushMoment(mom);
      }
    }

    if (done && op.kills >= THRESHOLDS.UNTOUCHABLE_MIN_KILLS && !op.tookDamage && op.survived) {
      const lastKTick = op.killTicks[op.killTicks.length - 1] || lastTick;
      pushMoment({
        title: "UNTOUCHABLE",
        tier: 2,
        operators: [op.name],
        team: op.team,
        tick: lastKTick,
        evidence: { kills: op.kills, damage_taken: 0 },
      });
    }

    if (
      done &&
      op.role === "Breacher" &&
      op.shieldBlocks >= THRESHOLDS.SHIELD_WALL_MIN_BLOCKS &&
      op.team === winner
    ) {
      pushMoment({
        title: "SHIELD WALL",
        tier: 1,
        operators: [op.name],
        team: op.team,
        tick: op.lastShieldBlockTick || lastTick,
        evidence: { blocks: op.shieldBlocks, team_won: true },
      });
    }
  }

  // CLUTCH / IMPOSSIBLE CLUTCH / CLUTCH ACE
  if (done && (winner === "red" || winner === "blue")) {
    const cs = clutchByTeam[winner];
    if (cs) {
      const op = opState.get(cs.agentId);
      if (op) {
        const killsDuring = Math.max(0, op.kills - cs.killsAtStart);
        const nEnemies = cs.initialEnemies;
        let cTitle = null;
        let cTier = 0;
        if (teamSize >= 2 && op.kills >= teamSize) {
          cTitle = "CLUTCH ACE";
          cTier = 3;
        } else if (teamSize >= 2 && nEnemies >= teamSize) {
          // Match src/broadcast/facts/storylines.py (#1598): never award IMPOSSIBLE CLUTCH
          // to a dead player or a 0-kill detonation; preserve CLUTCH for surviving 1vN defuses
          // and multi-kill dead-on-detonate plays.
          if (op.survived && killsDuring >= 1) {
            cTitle = "IMPOSSIBLE CLUTCH";
            cTier = 3;
          } else if ((op.survived && winReasonLabel.toLowerCase() === "defuse") || killsDuring >= 1) {
            cTitle = "CLUTCH";
            cTier = 3;
          }
        } else if (!op.survived && killsDuring === 0) {
          cTitle = null;
        } else if (nEnemies >= THRESHOLDS.CLUTCH_T3_MIN_ENEMIES) {
          cTitle = "CLUTCH";
          cTier = 3;
        } else if (nEnemies >= THRESHOLDS.CLUTCH_T2_MIN_ENEMIES) {
          cTitle = "CLUTCH";
          cTier = 2;
        } else {
          cTitle = "CLUTCH";
          cTier = 1;
        }
        if (cTitle !== null) {
          pushMoment({
            title: cTitle,
            tier: cTier,
            operators: [op.name],
            team: winner,
            tick: lastTick,
            evidence: {
              versus: nEnemies,
              label: `1v${nEnemies}`,
              kills_during_clutch: killsDuring,
              round_kills: op.kills,
              survived: op.survived,
              win_reason: winReasonLabel,
            },
          });
        }
      }
    }
  }

  // BUZZER DEFUSE & NINJA DEFUSE
  if (defused && defuseTick !== null) {
    const ops = defuseActorName ? [defuseActorName] : [];
    if (defuseFuseLeftS !== null && defuseFuseLeftS <= THRESHOLDS.BUZZER_DEFUSE_MAX_FUSE_S + 1e-9) {
      pushMoment({
        title: "BUZZER DEFUSE",
        tier: 2,
        operators: ops,
        team: "blue",
        tick: defuseTick,
        evidence: { site: armedSite || "A", fuse_left_s: defuseFuseLeftS },
      });
    }
    if (defuseNearestEnemyM !== null && defuseNearestEnemyM <= THRESHOLDS.NINJA_DEFUSE_MAX_DIST_M + 1e-6) {
      pushMoment({
        title: "NINJA DEFUSE",
        tier: 2,
        operators: ops,
        team: "blue",
        tick: defuseTick,
        evidence: { site: armedSite || "A", nearest_enemy_m: defuseNearestEnemyM },
      });
    }
  }

  // BLINDSIDE
  if (blindsideKills.length >= THRESHOLDS.BLINDSIDE_MIN_KILLS) {
    const byTeam = { red: [], blue: [] };
    for (const bk of blindsideKills) {
      if (byTeam[bk.team]) byTeam[bk.team].push(bk);
    }
    for (const tname of ["red", "blue"]) {
      const bks = byTeam[tname];
      bks.sort((a, b) => a.tick - b.tick);
      let idx = 0;
      while (idx < bks.length) {
        let j = idx;
        while (j + 1 < bks.length && bks[j + 1].tick - bks[idx].tick <= blindsideWindowTicks) {
          j++;
        }
        const cluster = bks.slice(idx, j + 1);
        if (cluster.length >= THRESHOLDS.BLINDSIDE_MIN_KILLS) {
          const ops = [];
          for (const item of cluster) {
            if (!ops.includes(item.flasher)) ops.push(item.flasher);
            if (!ops.includes(item.killer)) ops.push(item.killer);
          }
          pushMoment({
            title: "BLINDSIDE",
            tier: 1,
            operators: ops,
            team: tname,
            tick: cluster[cluster.length - 1].tick,
            evidence: { kills: cluster.length },
          });
          idx = j + 1;
        } else {
          idx++;
        }
      }
    }
  }

  // WP-dependent moments: COMEBACK / MIRACLE & PLAY OF THE ROUND
  if (done && wpPoints.length >= 2) {
    if (winner === "red" || winner === "blue") {
      const preEnd = wpPoints.filter((p) => p.tick < lastTick);
      const scan = preEnd.length > 0 ? preEnd : wpPoints;
      let minWp = 1.0;
      let minPt = scan[0];
      for (const pt of scan) {
        const w = wpForTeam(pt.wpRed, winner);
        if (w < minWp) {
          minWp = w;
          minPt = pt;
        }
      }
      if (minWp < THRESHOLDS.COMEBACK_WP_THRESHOLD - 1e-9) {
        const isMiracle = minWp < THRESHOLDS.MIRACLE_WP_THRESHOLD - 1e-9;
        const pct = Math.max(0, Math.round(minWp * 100));
        pushMoment({
          title: isMiracle ? "MIRACLE" : "COMEBACK",
          tier: isMiracle ? 3 : 2,
          operators: [],
          team: winner,
          tick: lastTick,
          evidence: {
            winner,
            min_wp: Math.round(minWp * 10000) / 10000,
            min_wp_pct: Math.round(minWp * 1000) / 10,
            min_wp_tick: minPt.tick,
            wp_source: minPt.source || "heuristic",
            label: `won from ${pct}%`,
          },
        });
      }
    }

    // PLAY OF THE ROUND
    let bestSwing = null;
    for (const act of attributedEvents) {
      const before = lookupWpAtOrBefore(wpPoints, act.tick - 1);
      const after = lookupWpAtOrAfter(wpPoints, act.tick);
      if (!before || !after || after.tick <= before.tick) continue;
      const wpBefore = wpForTeam(before.wpRed, act.team);
      const wpAfter = wpForTeam(after.wpRed, act.team);
      const swing = Math.round((wpAfter - wpBefore) * 10000) / 10000;
      if (swing < THRESHOLDS.PLAY_OF_ROUND_MIN_SWING) continue;
      if (!bestSwing || swing > bestSwing.swing + 1e-6) {
        bestSwing = { ...act, swing, wpBefore, wpAfter, source: after.source || "heuristic" };
      }
    }
    if (bestSwing) {
      pushMoment({
        title: "PLAY OF THE ROUND",
        tier: 1,
        operators: [bestSwing.opName],
        team: bestSwing.team,
        tick: bestSwing.tick,
        evidence: {
          event_kind: bestSwing.kind,
          wp_swing: bestSwing.swing,
          wp_swing_pct: Math.round(bestSwing.swing * 1000) / 10,
          wp_source: bestSwing.source,
        },
      });
    }
  }

  // Optional cross-round streaks (ON FIRE / UNSTOPPABLE / TEAM RUN)
  if (done && opStreaksIn) {
    for (const op of opState.values()) {
      const prev = Number(opStreaksIn[op.name]) || 0;
      const next = op.kills >= 1 && op.survived ? prev + 1 : 0;
      if (next >= THRESHOLDS.STREAK_ON_FIRE_ROUNDS) {
        const isUnstoppable = next >= THRESHOLDS.STREAK_UNSTOPPABLE_ROUNDS;
        pushMoment({
          title: isUnstoppable ? "UNSTOPPABLE" : "ON FIRE",
          tier: isUnstoppable ? 3 : 2,
          operators: [op.name],
          team: op.team,
          tick: lastTick,
          evidence: { streak_rounds: next, kills_this_round: op.kills },
        });
      }
    }
  }
  if (done && teamStreaksIn && (winner === "red" || winner === "blue")) {
    const nextRun = (Number(teamStreaksIn[winner]) || 0) + 1;
    if (nextRun >= THRESHOLDS.TEAM_STREAK_MIN_ROUNDS) {
      pushMoment({
        title: "TEAM RUN",
        tier: nextRun >= 5 ? 2 : 1,
        operators: [],
        team: winner,
        tick: lastTick,
        evidence: { team: winner, streak: nextRun, label: `RUN OF ${nextRun}` },
      });
    }
  }

  // Deterministic sort matching facts.py
  moments.sort((a, b) => {
    if (a.tick !== b.tick) return a.tick - b.tick;
    if (b.tier !== a.tier) return b.tier - a.tier;
    return a.title.localeCompare(b.title);
  });

  return moments;
}

// ---------------------------------------------------------------------------
// Post-battle operator Titles summary & WP-curve moment markers
// ---------------------------------------------------------------------------

/**
 * Collapse progressive multi-kill steps per `(round, operator)` so summaries and
 * curve markers credit the highest achieved multi-kill (e.g. ACE, not DOUBLE+TRIPLE+QUAD+ACE).
 */
export function collapseProgressiveMultikills(moments) {
  const normalized = [];
  const src = Array.isArray(moments) ? moments : [];
  for (let i = 0; i < src.length; i++) {
    const m = normalizeMoment(src[i], i);
    if (m) normalized.push(m);
  }
  const bestMk = new Map(); // `${round}:${op}` -> max rank
  for (const m of normalized) {
    const rank = MULTIKILL_RANK[m.title] || 0;
    if (rank > 0 && m.operators.length > 0) {
      const key = `${m.round}:${m.operators[0]}`;
      bestMk.set(key, Math.max(bestMk.get(key) || 0, rank));
    }
  }
  return normalized.filter((m) => {
    const rank = MULTIKILL_RANK[m.title] || 0;
    if (rank > 0 && m.operators.length > 0) {
      const key = `${m.round}:${m.operators[0]}`;
      return rank === bestMk.get(key);
    }
    return true;
  });
}

/**
 * Build a post-battle / per-round "Titles" summary grouped by operator (plus
 * team-level titles like COMEBACK, MIRACLE, TEAM RUN).
 *
 * @param {Array<object>} rawMoments
 * @param {{ collapseMultikills?: boolean }} [opts]
 * @returns {{ operators: Array<object>, teamTitles: Array<object>, totalMoments: number }}
 */
export function summarizeOperatorTitles(rawMoments, { collapseMultikills = true } = {}) {
  const moments = collapseMultikills
    ? collapseProgressiveMultikills(rawMoments)
    : (Array.isArray(rawMoments) ? rawMoments.map((m, i) => normalizeMoment(m, i)).filter(Boolean) : []);

  const byOp = new Map(); // name -> { name, team, maxTier, totalCount, titleMap }
  const teamTitleMap = new Map(); // `${team}:${title}:${headline}` -> record

  for (const m of moments) {
    const disp = formatMomentDisplay(m);
    if (m.operators.length === 0) {
      const tKey = `${m.team || "neutral"}:${m.title}:${disp.headline}`;
      if (!teamTitleMap.has(tKey)) {
        teamTitleMap.set(tKey, {
          team: m.team || "neutral",
          title: m.title,
          label: disp.headline,
          detail: disp.detail,
          tier: m.tier,
          count: 1,
          tick: m.tick,
          t: m.t,
          round: m.round,
        });
      } else {
        const rec = teamTitleMap.get(tKey);
        rec.count += 1;
        if (m.tier > rec.tier) rec.tier = m.tier;
      }
      continue;
    }

    for (const opName of m.operators) {
      if (!byOp.has(opName)) {
        byOp.set(opName, {
          name: opName,
          team: m.team || "neutral",
          maxTier: m.tier,
          totalCount: 0,
          titleMap: new Map(),
        });
      }
      const entry = byOp.get(opName);
      entry.totalCount += 1;
      if (m.tier > entry.maxTier) entry.maxTier = m.tier;
      if (entry.team === "neutral" && m.team) entry.team = m.team;

      const badgeKey = `${m.title}:${disp.headline}`;
      if (!entry.titleMap.has(badgeKey)) {
        entry.titleMap.set(badgeKey, {
          title: m.title,
          label: disp.headline,
          detail: disp.detail,
          tier: m.tier,
          count: 1,
          tick: m.tick,
          t: m.t,
          round: m.round,
        });
      } else {
        const badge = entry.titleMap.get(badgeKey);
        badge.count += 1;
        if (m.tier > badge.tier) badge.tier = m.tier;
      }
    }
  }

  const operators = Array.from(byOp.values()).map((entry) => {
    const titles = Array.from(entry.titleMap.values()).sort(
      (a, b) => b.tier - a.tier || titlePriority(b.title) - titlePriority(a.title) || a.tick - b.tick
    );
    return {
      name: entry.name,
      team: entry.team,
      maxTier: entry.maxTier,
      totalCount: entry.totalCount,
      titles,
    };
  });

  operators.sort(
    (a, b) =>
      b.maxTier - a.maxTier ||
      b.totalCount - a.totalCount ||
      a.name.localeCompare(b.name)
  );

  const teamTitles = Array.from(teamTitleMap.values()).sort(
    (a, b) => b.tier - a.tier || titlePriority(b.title) - titlePriority(a.title) || a.tick - b.tick
  );

  return {
    operators,
    teamTitles,
    totalMoments: moments.length,
  };
}

/**
 * Select deduplicated moment markers positioned onto the round WP curve for
 * highlights navigation.
 *
 * @param {Array<object>} rawMoments
 * @param {Array<{ tick: number, wpRed: number }>} points
 * @param {{ collapseMultikills?: boolean }} [opts]
 * @returns {Array<object>}
 */
export function selectCurveMomentMarkers(rawMoments, points = [], { collapseMultikills = true } = {}) {
  const moments = collapseMultikills
    ? collapseProgressiveMultikills(rawMoments)
    : (Array.isArray(rawMoments) ? rawMoments.map((m, i) => normalizeMoment(m, i)).filter(Boolean) : []);
  if (moments.length === 0) return [];

  // Coalesce same-tick moments to highest tier so SVG markers don't pile on top of each other
  const byTick = new Map();
  for (const m of moments) {
    const prev = byTick.get(m.tick);
    if (!prev || compareMomentPriority(m, prev) > 0) {
      byTick.set(m.tick, m);
    }
  }

  const out = [];
  for (const m of Array.from(byTick.values()).sort((a, b) => a.tick - b.tick)) {
    const pt = Array.isArray(points) && points.length > 0
      ? lookupWpAtOrBefore(points, m.tick) || lookupWpAtOrAfter(points, m.tick)
      : null;
    const wpRed = pt && Number.isFinite(pt.wpRed) ? pt.wpRed : 0.5;
    const disp = formatMomentDisplay(m);
    const who = m.operators.length > 0 ? m.operators.join(", ") : m.team ? m.team.toUpperCase() : "";
    out.push({
      id: m.id,
      tick: m.tick,
      t: m.t,
      wpRed,
      title: m.title,
      headline: disp.headline,
      tier: m.tier,
      team: m.team || "neutral",
      operators: m.operators.slice(),
      label: who ? `${m.t.toFixed(1)}s · ${disp.headline} · ${who}` : `${m.t.toFixed(1)}s · ${disp.headline}`,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// XSS-safe DOM Renderers (100% textContent + createElementNS; zero HTML sinks)
// ---------------------------------------------------------------------------

function createSvgEl(doc, tag, attrs = {}) {
  const el = doc.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

function buildTierEmblemSvg(doc, tier) {
  const svg = createSvgEl(doc, "svg", {
    class: `mb-emblem mb-emblem-t${tier}`,
    viewBox: "0 0 20 20",
    width: tier === 3 ? "18" : "14",
    height: tier === 3 ? "18" : "14",
    "aria-hidden": "true",
  });
  if (tier === 3) {
    // 4-point stadium star emblem
    svg.appendChild(
      createSvgEl(doc, "polygon", {
        points: "10,1 12.6,7.4 19,10 12.6,12.6 10,19 7.4,12.6 1,10 7.4,7.4",
        fill: "currentColor",
      })
    );
  } else if (tier === 2) {
    // Bold chevron diamond
    svg.appendChild(
      createSvgEl(doc, "polygon", {
        points: "10,2 18,10 10,18 2,10",
        fill: "currentColor",
      })
    );
  } else {
    // Subtle tactical dot/ring
    svg.appendChild(
      createSvgEl(doc, "circle", {
        cx: "10",
        cy: "10",
        r: "5",
        fill: "currentColor",
      })
    );
  }
  return svg;
}

/**
 * Render the top-edge broadcast moment ribbon into `container`.
 * Strictly `textContent` + `createElementNS` (zero HTML string sinks).
 *
 * @param {HTMLElement | null} container
 * @param {object | null} active  Output of `selectActiveBanner`
 * @param {{ quiet?: boolean, style?: "ribbon" | "pill", reducedMotion?: boolean, roundBannerVisible?: boolean }} [opts]
 */
export function renderMomentBanner(
  container,
  active,
  { quiet = false, style = "ribbon", reducedMotion = false, roundBannerVisible = false } = {}
) {
  if (!container) return;
  if (quiet || !active || !active.stage || !active.stage.display) {
    container.hidden = true;
    container.className = "moment-banner";
    container.dataset.triggerKey = "";
    container.dataset.tier = "0";
    container.dataset.title = "";
    return;
  }

  const stage = active.stage;
  const disp = stage.display;
  const tier = disp.tier === 3 ? 3 : disp.tier === 2 ? 2 : 1;
  const teamCls = disp.team === "red" ? "team-red" : disp.team === "blue" ? "team-blue" : "team-neutral";

  const classes = ["moment-banner", "visible", `tier-${tier}`, teamCls];
  if (style === "pill") classes.push("mb-style-pill");
  if (active.upgraded) classes.push("is-upgraded");
  if (reducedMotion) classes.push("reduced-motion");
  if (roundBannerVisible) classes.push("above-round-end");
  container.className = classes.join(" ");
  container.hidden = false;

  const key = active.triggerKey || `${active.banner.id}:${active.stageIndex}:${stage.title}`;
  if (container.dataset.triggerKey === key) return;
  container.dataset.triggerKey = key;
  container.dataset.tier = String(tier);
  container.dataset.title = stage.title;

  const doc = container.ownerDocument;
  const frag = doc.createDocumentFragment();

  const inner = doc.createElement("div");
  inner.className = "mb-inner";

  // Kicker row (tier badge / upgrade indicator e.g. "TRIPLE → QUAD")
  const kickerRow = doc.createElement("div");
  kickerRow.className = "mb-kicker-row";
  kickerRow.appendChild(buildTierEmblemSvg(doc, tier));

  const kickerEl = doc.createElement("span");
  kickerEl.className = active.upgraded ? "mb-kicker mb-kicker-upgrade" : "mb-kicker";
  kickerEl.textContent = disp.kicker;
  kickerRow.appendChild(kickerEl);

  if (tier === 3) {
    kickerRow.appendChild(buildTierEmblemSvg(doc, tier));
  }
  inner.appendChild(kickerRow);

  // Main headline (e.g. "ACE", "CLUTCH 1v4", "MIRACLE", "BUZZER DEFUSE")
  const titleEl = doc.createElement("div");
  titleEl.className = "mb-title";
  titleEl.textContent = disp.headline;
  inner.appendChild(titleEl);

  // Meta row: operator call-sign(s) in team colour + detail pill
  const metaRow = doc.createElement("div");
  metaRow.className = "mb-meta-row";

  if (disp.operators.length > 0) {
    const opsWrap = doc.createElement("span");
    opsWrap.className = "mb-operators";
    for (let i = 0; i < disp.operators.length; i++) {
      if (i > 0) {
        const sep = doc.createElement("span");
        sep.className = "mb-op-sep";
        sep.textContent = "·";
        opsWrap.appendChild(sep);
      }
      const opEl = doc.createElement("span");
      opEl.className = `mb-operator ${teamCls}`;
      opEl.textContent = disp.operators[i];
      opsWrap.appendChild(opEl);
    }
    metaRow.appendChild(opsWrap);
  } else if (disp.team === "red" || disp.team === "blue") {
    const teamEl = doc.createElement("span");
    teamEl.className = `mb-operator ${teamCls}`;
    teamEl.textContent = disp.team === "red" ? "RED (ATTACK)" : "BLUE (DEFEND)";
    metaRow.appendChild(teamEl);
  }

  if (disp.detail) {
    const detailEl = doc.createElement("span");
    detailEl.className = "mb-detail";
    detailEl.textContent = disp.detail;
    metaRow.appendChild(detailEl);
  }

  inner.appendChild(metaRow);

  // Tier 3 shine sweep layer (pure CSS animation; hidden under prefers-reduced-motion)
  if (tier === 3 && !reducedMotion) {
    const sweep = doc.createElement("span");
    sweep.className = "mb-shine-sweep";
    sweep.setAttribute("aria-hidden", "true");
    inner.appendChild(sweep);
  }

  frag.appendChild(inner);
  container.replaceChildren(frag);
}

/**
 * Render the post-battle / end-of-round "Titles" summary per operator.
 * Strictly `textContent` (zero HTML string sinks).
 *
 * @param {HTMLElement | null} container
 * @param {{ operators: Array<object>, teamTitles: Array<object>, totalMoments: number } | null} summary
 * @param {{ compact?: boolean, emptyText?: string, onJumpTick?: ((tick: number) => void) | null }} [opts]
 */
export function renderTitlesSummary(
  container,
  summary,
  { compact = false, emptyText = "No titles earned yet.", onJumpTick = null } = {}
) {
  if (!container) return;
  const doc = container.ownerDocument;
  const ops = summary && Array.isArray(summary.operators) ? summary.operators : [];
  const teamTitles = summary && Array.isArray(summary.teamTitles) ? summary.teamTitles : [];

  if (ops.length === 0 && teamTitles.length === 0) {
    if (compact) {
      container.hidden = true;
      container.replaceChildren();
      return;
    }
    container.hidden = false;
    const emptyEl = doc.createElement("div");
    emptyEl.className = "titles-empty";
    emptyEl.textContent = emptyText;
    container.replaceChildren(emptyEl);
    return;
  }

  container.hidden = false;
  const frag = doc.createDocumentFragment();

  if (teamTitles.length > 0) {
    const teamWrap = doc.createElement("div");
    teamWrap.className = compact ? "titles-team-row compact" : "titles-team-row";
    for (const tt of teamTitles) {
      const chip = doc.createElement(onJumpTick ? "button" : "span");
      if (onJumpTick) chip.type = "button";
      chip.className = `title-pill tier-${tt.tier} team-${tt.team}`;
      const countStr = tt.count > 1 ? ` ×${tt.count}` : "";
      const detailStr = tt.detail && !compact ? ` · ${tt.detail}` : "";
      chip.textContent = `${tt.team === "red" ? "RED" : tt.team === "blue" ? "BLUE" : "TEAM"} · ${tt.label}${countStr}${detailStr}`;
      if (onJumpTick && Number.isInteger(tt.tick)) {
        chip.title = `Jump to ${(tt.tick / POLICY_HZ).toFixed(1)}s`;
        chip.addEventListener("click", () => onJumpTick(tt.tick));
      }
      teamWrap.appendChild(chip);
    }
    frag.appendChild(teamWrap);
  }

  const maxOps = compact ? 4 : ops.length;
  const listEl = doc.createElement("div");
  listEl.className = compact ? "titles-op-list compact" : "titles-op-list";

  for (let i = 0; i < Math.min(maxOps, ops.length); i++) {
    const op = ops[i];
    const row = doc.createElement("div");
    row.className = `titles-op-row team-${op.team}`;

    const nameEl = doc.createElement("span");
    nameEl.className = `titles-op-name team-${op.team}`;
    nameEl.textContent = op.name;
    row.appendChild(nameEl);

    const badgesEl = doc.createElement("div");
    badgesEl.className = "titles-op-badges";
    const maxBadges = compact ? 3 : op.titles.length;
    for (let j = 0; j < Math.min(maxBadges, op.titles.length); j++) {
      const tb = op.titles[j];
      const pill = doc.createElement(onJumpTick ? "button" : "span");
      if (onJumpTick) pill.type = "button";
      pill.className = `title-pill tier-${tb.tier}`;
      const countStr = tb.count > 1 ? ` ×${tb.count}` : "";
      pill.textContent = `${tb.label}${countStr}`;
      if (tb.detail) {
        pill.title = onJumpTick
          ? `${tb.detail} (${(tb.tick / POLICY_HZ).toFixed(1)}s — click to jump)`
          : tb.detail;
      }
      if (onJumpTick && Number.isInteger(tb.tick)) {
        pill.addEventListener("click", () => onJumpTick(tb.tick));
      }
      badgesEl.appendChild(pill);
    }
    row.appendChild(badgesEl);
    listEl.appendChild(row);
  }

  frag.appendChild(listEl);
  container.replaceChildren(frag);
}
