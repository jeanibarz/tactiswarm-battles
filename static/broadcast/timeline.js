/**
 * Pure broadcast scrub-timeline helpers: priority-preserving event capping,
 * causal win-probability ribbon SVG path generation, spoiler-safe marker
 * merging/tiering, horizontal clustering, plain-text scrub tooltip formatting,
 * and viewport clamping.
 *
 * Runs identically in both browsers and Node.js with zero external
 * dependencies and zero DOM, markup-sink, or storage references.
 */

export const POLICY_HZ = 20;
export const DEFAULT_MAX_TIMELINE_MARKERS = 48;

export const TIMELINE_EVENT_PRIORITY = Object.freeze({
  round_end: 4,
  armed: 4,
  kill: 3,
  team_kill: 3,
  he_detonate: 2,
  door_breach: 1,
  flash_pop: 1,
});

const HIGHLIGHT_CONCEALED_COLOR = "#fbbf24";
const BLUE_COLOR = "#38bdf8";
const RED_COLOR = "#fb7185";
const ARMED_COLOR = "#f59e0b";
const SWING_HIGHLIGHT_THRESHOLD = 0.12;
const MOMENT_MATCH_MAX_TICKS = 2;
const MAX_RIBBON_POINTS = 240;
const MAX_EXTRA_LABELS = 4;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function finiteOr(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function roundTo(v, decimals) {
  const scale = 10 ** decimals;
  const r = Math.round(v * scale) / scale;
  return Math.abs(r) < 1e-12 ? 0 : r;
}

function fmtNum(v) {
  const r = roundTo(v, 2);
  return r.toFixed(2).replace(/\.?0+$/, "");
}

function sanitizeText(raw) {
  if (raw === null || raw === undefined) return "";
  return String(raw)
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e-\u200f\u202a-\u202e\u2066-\u2069]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function fmtTime(tick, sec = null) {
  const s =
    typeof sec === "number" && Number.isFinite(sec) && sec >= 0
      ? sec
      : Math.max(0, finiteOr(tick, 0)) / POLICY_HZ;
  return `T+${s < 10 ? "0" : ""}${s.toFixed(1)}s`;
}

function inferEventKind(marker) {
  if (marker && typeof marker.kind === "string") {
    const explicit = marker.kind.trim().toLowerCase();
    if (explicit) return explicit;
  }
  const text = String((marker && marker.label) || "").toLowerCase();
  // Check specific utility explosions and explicit round-end wording before
  // generic "detonated" or "eliminated" (e.g. "Blue wins (red eliminated)").
  if (text.includes("he frag") || text.includes("he_detonate") || text.includes("he detonate") || text.includes("frag detonat")) {
    return "he_detonate";
  }
  if (text.includes("flashbang") || text.includes("flash_pop") || text.includes("flash pop")) {
    return "flash_pop";
  }
  if (text.includes("door breached") || text.includes("door_breach")) {
    return "door_breach";
  }
  if (
    text.includes("site detonated") ||
    text.includes("spike defused") ||
    text.includes("blue wins") ||
    text.includes("red wins") ||
    text.includes("wins (") ||
    /\bdraw\b/.test(text) ||
    text.includes("time expired") ||
    text.includes("round_end")
  ) {
    return "round_end";
  }
  if (text.includes("team-killed") || text.includes("team killed") || text.includes("team_kill")) {
    return "team_kill";
  }
  if (text.includes("eliminated")) {
    return "kill";
  }
  if (text.includes("armed") || text.includes("planted")) {
    return "armed";
  }
  if (text.includes("detonated") || text.includes("defused")) {
    return "round_end";
  }
  return "other";
}

function eventPriority(kind) {
  return Object.prototype.hasOwnProperty.call(TIMELINE_EVENT_PRIORITY, kind)
    ? TIMELINE_EVENT_PRIORITY[kind]
    : 0;
}

function readWpPair(entry) {
  if (!entry || typeof entry !== "object") return null;
  let wpRed = null;
  if (typeof entry.wpRed === "number" && Number.isFinite(entry.wpRed)) {
    wpRed = entry.wpRed;
  } else if (typeof entry.wp_red === "number" && Number.isFinite(entry.wp_red)) {
    wpRed = entry.wp_red;
  } else if (typeof entry.red === "number" && Number.isFinite(entry.red)) {
    wpRed = entry.red;
  } else if (typeof entry.wpBlue === "number" && Number.isFinite(entry.wpBlue)) {
    wpRed = 1 - entry.wpBlue;
  } else if (typeof entry.wp_blue === "number" && Number.isFinite(entry.wp_blue)) {
    wpRed = 1 - entry.wp_blue;
  }
  if (wpRed === null || !Number.isFinite(wpRed)) return null;
  const clampedRed = roundTo(clamp(wpRed, 0, 1), 4);
  const clampedBlue = roundTo(clamp(1 - clampedRed, 0, 1), 4);
  return { wpBlue: clampedBlue, wpRed: clampedRed };
}

function normalizeCurrentTick(currentTick) {
  if (currentTick === undefined) return Infinity;
  const n = Number(currentTick);
  if (n === Infinity) return Infinity;
  return Number.isFinite(n) ? n : 0;
}

function rawTierForKind(kind) {
  if (kind === "armed" || kind === "round_end" || kind === "he_detonate") return 2;
  return 1;
}

function teamColor(team) {
  if (team === "blue") return BLUE_COLOR;
  if (team === "red") return RED_COLOR;
  return HIGHLIGHT_CONCEALED_COLOR;
}

/**
 * Priority-preserving marker cap for high-burst rounds (e.g. 8v8 Chaos Exhibition).
 * Drops lowest-priority entries first, and oldest `idx` within equal priority,
 * returning the surviving entries sorted chronologically by `(idx, tick)`.
 *
 * @param {Array<object>} markers
 * @param {number} [maxCount]
 * @returns {Array<object>}
 */
export function capTimelineMarkers(markers, maxCount = DEFAULT_MAX_TIMELINE_MARKERS) {
  if (!Array.isArray(markers) || markers.length === 0) return [];
  const limitRaw = Number(maxCount);
  const limit = Number.isFinite(limitRaw)
    ? Math.max(0, Math.floor(limitRaw))
    : DEFAULT_MAX_TIMELINE_MARKERS;
  if (limit === 0) return [];

  const decorated = [];
  for (let i = 0; i < markers.length; i++) {
    const marker = markers[i];
    if (!marker || typeof marker !== "object") continue;
    const idx = Number.isFinite(Number(marker.idx)) ? Number(marker.idx) : i;
    const tick = Number.isFinite(Number(marker.tick)) ? Number(marker.tick) : 0;
    const kind = inferEventKind(marker);
    decorated.push({
      marker,
      idx,
      tick,
      prio: eventPriority(kind),
      order: i,
    });
  }

  let kept = decorated;
  if (decorated.length > limit) {
    decorated.sort((a, b) => {
      if (b.prio !== a.prio) return b.prio - a.prio;
      if (b.idx !== a.idx) return b.idx - a.idx;
      if (b.tick !== a.tick) return b.tick - a.tick;
      return b.order - a.order;
    });
    kept = decorated.slice(0, limit);
  }

  kept.sort((a, b) => {
    if (a.idx !== b.idx) return a.idx - b.idx;
    if (a.tick !== b.tick) return a.tick - b.tick;
    return a.order - b.order;
  });
  return kept.map((entry) => entry.marker);
}

/**
 * Strictly causal step-hold win-probability lookup at `tick`.
 * Returns `null` when masked, when `tick > currentTick`, or when no valid
 * sample exists at or before `tick`.
 *
 * @param {Array<object>} points
 * @param {number} tick
 * @param {{ currentTick?: number, honestMasked?: boolean }} [opts]
 * @returns {{ wpBlue: number, wpRed: number } | null}
 */
export function lookupTimelineWpAtTick(
  points,
  tick,
  { currentTick = Infinity, honestMasked = false } = {}
) {
  if (honestMasked) return null;
  if (!Array.isArray(points) || points.length === 0) return null;
  const qTick = Number(tick);
  if (!Number.isFinite(qTick)) return null;
  const safeCurrent = normalizeCurrentTick(currentTick);
  if (qTick > safeCurrent) return null;

  let bestTick = -Infinity;
  let bestPair = null;
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    if (!pt || typeof pt !== "object") continue;
    const pTick = Number(pt.tick);
    if (!Number.isFinite(pTick) || pTick > qTick) continue;
    const pair = readWpPair(pt);
    if (!pair) continue;
    if (pTick >= bestTick) {
      bestTick = pTick;
      bestPair = pair;
    }
  }
  return bestPair;
}

function downsampleRibbonPoints(points, maxCount = MAX_RIBBON_POINTS) {
  if (points.length <= maxCount) return points;
  const out = [points[0]];
  const step = (points.length - 2) / (maxCount - 2);
  let nextIdx = 1;
  for (let i = 1; i < points.length - 1; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    const crossedMid = (prev.wpRed - 0.5) * (curr.wpRed - 0.5) < 0 || curr.wpRed === 0.5;
    const bigMove = Math.abs(curr.wpRed - out[out.length - 1].wpRed) >= 0.04;
    if (crossedMid || bigMove || i >= Math.round(nextIdx)) {
      out.push(curr);
      while (Math.round(nextIdx) <= i) nextIdx += step;
    }
  }
  out.push(points[points.length - 1]);
  return out;
}

function buildSplitAreaPath(coords, midY, side) {
  const isBlue = side === "blue";
  const subpaths = [];
  let run = null;

  function flushRun() {
    if (!run || run.length < 2) {
      run = null;
      return;
    }
    let hasInterior = false;
    for (let i = 0; i < run.length; i++) {
      if (isBlue ? run[i].y < midY - 1e-6 : run[i].y > midY + 1e-6) {
        hasInterior = true;
        break;
      }
    }
    if (!hasInterior) {
      run = null;
      return;
    }
    const first = run[0];
    const last = run[run.length - 1];
    const cmds = [`M ${fmtNum(first.x)} ${fmtNum(midY)}`];
    for (let i = 0; i < run.length; i++) {
      if (i === 0 && Math.abs(run[i].y - midY) <= 1e-9) continue;
      cmds.push(`L ${fmtNum(run[i].x)} ${fmtNum(run[i].y)}`);
    }
    if (Math.abs(last.y - midY) > 1e-9) {
      cmds.push(`L ${fmtNum(last.x)} ${fmtNum(midY)}`);
    }
    cmds.push("Z");
    subpaths.push(cmds.join(" "));
    run = null;
  }

  for (let i = 0; i < coords.length - 1; i++) {
    const a = coords[i];
    const b = coords[i + 1];
    const aVal = isBlue ? midY - a.y : a.y - midY;
    const bVal = isBlue ? midY - b.y : b.y - midY;
    const aIn = aVal >= 0;
    const bIn = bVal >= 0;

    if (aIn && bIn) {
      if (aVal === 0 && bVal === 0) {
        flushRun();
      } else {
        if (!run) run = [{ x: a.x, y: aVal === 0 ? midY : a.y }];
        run.push({ x: b.x, y: bVal === 0 ? midY : b.y });
        if (bVal === 0) flushRun();
      }
    } else if (aIn && !bIn) {
      if (aVal > 0) {
        const t = (midY - a.y) / (b.y - a.y);
        const cx = a.x + t * (b.x - a.x);
        if (!run) run = [{ x: a.x, y: a.y }];
        run.push({ x: cx, y: midY });
      }
      flushRun();
    } else if (!aIn && bIn) {
      if (bVal > 0) {
        const t = (midY - a.y) / (b.y - a.y);
        const cx = a.x + t * (b.x - a.x);
        run = [{ x: cx, y: midY }, { x: b.x, y: b.y }];
      } else {
        flushRun();
      }
    } else {
      flushRun();
    }
  }
  flushRun();
  return subpaths.join(" ");
}

/**
 * Build causally clipped SVG win-probability ribbon paths split cleanly at
 * `midY = height / 2` with interpolated midline crossings so Blue (`y <= midY`)
 * and Red (`y >= midY`) fills never bleed across the 50% baseline.
 *
 * @param {Array<object>} points
 * @param {{ maxTick?: number, currentTick?: number, width?: number, height?: number, honestMasked?: boolean }} [opts]
 * @returns {object}
 */
export function buildTimelineRibbonPath(
  points,
  {
    maxTick = 1,
    currentTick = 0,
    maxIdx = null,
    currentIdx = null,
    tickToIdx = null,
    width = 240,
    height = 24,
    honestMasked = false,
  } = {}
) {
  const safeW = Math.max(1, finiteOr(width, 240));
  const safeH = Math.max(1, finiteOr(height, 24));
  const midY = roundTo(safeH / 2, 4);

  if (honestMasked) {
    return {
      masked: true,
      width: safeW,
      height: safeH,
      midY,
      progressPct: 0,
      blueAreaD: "",
      redAreaD: "",
      lineD: "",
      dotX: null,
      dotY: null,
      lastWpBlue: null,
      lastWpRed: null,
    };
  }

  const safeCurrent = Math.max(0, normalizeCurrentTick(currentTick));
  const baseMaxTick = Math.max(1, finiteOr(maxTick, 1));
  const effectiveMaxTick = Number.isFinite(safeCurrent)
    ? Math.max(baseMaxTick, safeCurrent)
    : baseMaxTick;
  const useIdxSpace =
    maxIdx !== null && maxIdx !== undefined && Number.isFinite(Number(maxIdx)) && Number(maxIdx) > 0;
  const safeMaxIdx = useIdxSpace ? Number(maxIdx) : 0;
  const hasCurIdx =
    useIdxSpace &&
    currentIdx !== null &&
    currentIdx !== undefined &&
    Number.isFinite(Number(currentIdx)) &&
    Number(currentIdx) >= 0;
  const progressFrac = hasCurIdx
    ? clamp(Number(currentIdx) / safeMaxIdx, 0, 1)
    : Number.isFinite(safeCurrent)
      ? clamp(safeCurrent / effectiveMaxTick, 0, 1)
      : 1;
  const progressPct = roundTo(progressFrac * 100, 2);
  const progressX = roundTo(progressFrac * safeW, 3);

  const visibleRaw = [];
  if (Array.isArray(points)) {
    for (let i = 0; i < points.length; i++) {
      const pt = points[i];
      if (!pt || typeof pt !== "object") continue;
      const tick = Number(pt.tick);
      if (!Number.isFinite(tick) || tick < 0 || tick > safeCurrent) continue;
      const pair = readWpPair(pt);
      if (!pair) continue;
      visibleRaw.push({ tick, wpBlue: pair.wpBlue, wpRed: pair.wpRed, order: i });
    }
  }

  if (visibleRaw.length === 0) {
    return {
      masked: false,
      width: safeW,
      height: safeH,
      midY,
      progressPct,
      blueAreaD: "",
      redAreaD: "",
      lineD: "",
      dotX: null,
      dotY: null,
      lastWpBlue: null,
      lastWpRed: null,
    };
  }

  visibleRaw.sort((a, b) => (a.tick !== b.tick ? a.tick - b.tick : a.order - b.order));
  const deduped = [];
  for (let i = 0; i < visibleRaw.length; i++) {
    const cur = visibleRaw[i];
    if (deduped.length > 0 && deduped[deduped.length - 1].tick === cur.tick) {
      deduped[deduped.length - 1] = cur;
    } else {
      deduped.push(cur);
    }
  }

  const drawPts = downsampleRibbonPoints(deduped);
  const xForTick = (tick) => {
    if (useIdxSpace) {
      const idx = resolveTickToIdx(tick, null, tickToIdx, safeMaxIdx, effectiveMaxTick);
      return roundTo(clamp(idx / safeMaxIdx, 0, 1) * safeW, 3);
    }
    return roundTo(clamp(tick / effectiveMaxTick, 0, 1) * safeW, 3);
  };
  const coords = drawPts.map((pt) => ({
    x: xForTick(pt.tick),
    y: roundTo(clamp(pt.wpRed, 0, 1) * safeH, 3),
  }));
  // Keep ribbon vertices strictly inside [0, progressX] and extend cleanly across hold frames.
  if (hasCurIdx) {
    for (let i = 0; i < coords.length; i++) {
      if (coords[i].x > progressX) coords[i].x = progressX;
    }
    const last = coords[coords.length - 1];
    if (last && progressX > last.x + 0.05) {
      coords.push({ x: progressX, y: last.y });
    }
  }

  const lastPt = deduped[deduped.length - 1];
  const lastCoord = coords[coords.length - 1];

  let lineD = "";
  let blueAreaD = "";
  let redAreaD = "";
  if (coords.length >= 2) {
    const lineCmds = [`M ${fmtNum(coords[0].x)} ${fmtNum(coords[0].y)}`];
    for (let i = 1; i < coords.length; i++) {
      lineCmds.push(`L ${fmtNum(coords[i].x)} ${fmtNum(coords[i].y)}`);
    }
    lineD = lineCmds.join(" ");
    blueAreaD = buildSplitAreaPath(coords, midY, "blue");
    redAreaD = buildSplitAreaPath(coords, midY, "red");
  }

  return {
    masked: false,
    width: safeW,
    height: safeH,
    midY,
    progressPct,
    blueAreaD,
    redAreaD,
    lineD,
    dotX: roundTo(lastCoord.x, 2),
    dotY: roundTo(lastCoord.y, 2),
    lastWpBlue: lastPt.wpBlue,
    lastWpRed: lastPt.wpRed,
  };
}

function resolveTickToIdx(tick, explicitIdx, tickToIdx, safeMaxIdx, safeMaxTick) {
  if (explicitIdx !== null && explicitIdx !== undefined && Number.isFinite(Number(explicitIdx)) && Number(explicitIdx) >= 0) {
    return Number(explicitIdx);
  }
  if (tickToIdx instanceof Map && tickToIdx.has(tick)) {
    const mapped = Number(tickToIdx.get(tick));
    if (Number.isFinite(mapped) && mapped >= 0) return mapped;
  } else if (typeof tickToIdx === "function") {
    const mapped = Number(tickToIdx(tick));
    if (Number.isFinite(mapped) && mapped >= 0) return mapped;
  }
  return Math.round(clamp(tick / safeMaxTick, 0, 1) * safeMaxIdx);
}

function momentTierOf(mo) {
  const title = String((mo && (mo.title || mo.headline)) || "").trim().toUpperCase();
  const rawTier = Number(mo && mo.tier);
  if (title === "PLAY OF THE ROUND" || rawTier >= 3) return 3;
  if (rawTier === 2) return 2;
  return 1;
}

/**
 * Merge raw timeline markers with `selectCurveMomentMarkers` highlights and
 * `buildRoundAnalytics().swings`, applying causal spoiler concealment ahead of
 * `currentTick` and full highlight/WP masking under `honestMasked`.
 *
 * @param {Array<object>} rawMarkers
 * @param {Array<object>} momentMarkers
 * @param {Array<object>} swings
 * @param {object} [opts]
 * @returns {Array<object>}
 */
export function mergeAndTierMarkers(
  rawMarkers,
  momentMarkers,
  swings,
  {
    maxIdx = 1,
    maxTick = 1,
    currentTick = Infinity,
    honestMasked = false,
    tickToIdx = null,
    points = null,
  } = {}
) {
  const safeMaxIdx = Math.max(1, finiteOr(maxIdx, 1));
  const safeMaxTick = Math.max(1, finiteOr(maxTick, 1));
  const safeCurrent = normalizeCurrentTick(currentTick);

  const pctFor = (idx, tick) => {
    const rawPct = safeMaxIdx > 0 ? (idx / safeMaxIdx) * 100 : (tick / safeMaxTick) * 100;
    return roundTo(clamp(rawPct, 0, 100), 3);
  };

  const entries = [];
  if (Array.isArray(rawMarkers)) {
    for (let i = 0; i < rawMarkers.length; i++) {
      const rm = rawMarkers[i];
      if (!rm || typeof rm !== "object") continue;
      const tick = Math.max(0, finiteOr(rm.tick, 0));
      const idx = resolveTickToIdx(tick, rm.idx, tickToIdx, safeMaxIdx, safeMaxTick);
      const kind = inferEventKind(rm);
      entries.push({
        idx,
        tick,
        pct: pctFor(idx, tick),
        tier: rawTierForKind(kind),
        kind,
        color: typeof rm.color === "string" && rm.color.trim() ? rm.color.trim() : HIGHLIGHT_CONCEALED_COLOR,
        label: rm.label !== undefined && rm.label !== null ? String(rm.label) : fmtTime(tick),
        detail: "",
        count: 1,
        extraCount: 0,
        extraLabels: [],
        isMoment: false,
        peak: false,
        concealed: false,
        wpBlue: null,
        wpRed: null,
        swingDelta: null,
        _momentTier: 0,
        _prio: eventPriority(kind),
      });
    }
  }

  if (!honestMasked) {
    // 1. Merge moment markers, upgrading nearby raw markers (<= 2 ticks) in place.
    const validMoments = [];
    if (Array.isArray(momentMarkers)) {
      for (let i = 0; i < momentMarkers.length; i++) {
        const mo = momentMarkers[i];
        if (!mo || typeof mo !== "object") continue;
        const tick = Number(mo.tick);
        if (!Number.isFinite(tick) || tick < 0) continue;
        validMoments.push({ mo, tick, mTier: momentTierOf(mo), order: i });
      }
    }
    validMoments.sort((a, b) => {
      if (b.mTier !== a.mTier) return b.mTier - a.mTier;
      if (a.tick !== b.tick) return a.tick - b.tick;
      return a.order - b.order;
    });

    for (let i = 0; i < validMoments.length; i++) {
      const { mo, tick, mTier } = validMoments[i];
      const isFuture = tick > safeCurrent;
      const momentDetail = sanitizeText(mo.headline || mo.title || "Highlight");
      const ops = Array.isArray(mo.operators)
        ? mo.operators.map((op) => sanitizeText(op)).filter(Boolean)
        : [];
      const who = ops.length > 0 ? ops.join(", ") : typeof mo.team === "string" && mo.team ? mo.team.toUpperCase() : "";
      const standaloneLabel = isFuture
        ? `${fmtTime(tick)} · Highlight`
        : who
          ? `${fmtTime(tick)} · ${momentDetail} · ${who}`
          : `${fmtTime(tick)} · ${momentDetail}`;

      let bestMatch = null;
      let bestDist = Infinity;
      for (let j = 0; j < entries.length; j++) {
        const cand = entries[j];
        const dist = Math.abs(cand.tick - tick);
        if (dist > MOMENT_MATCH_MAX_TICKS) continue;
        if (
          !bestMatch ||
          dist < bestDist ||
          (dist === bestDist && cand._prio > bestMatch._prio) ||
          (dist === bestDist && cand._prio === bestMatch._prio && cand.idx < bestMatch.idx)
        ) {
          bestMatch = cand;
          bestDist = dist;
        }
      }

      const wpPair = !isFuture
        ? lookupTimelineWpAtTick(points, tick, { currentTick: safeCurrent, honestMasked: false }) || readWpPair(mo)
        : null;

      if (bestMatch) {
        const nextTier = Math.max(bestMatch.tier, mTier);
        if (mTier > bestMatch._momentTier) {
          bestMatch._momentTier = mTier;
          bestMatch.isMoment = true;
          if (isFuture || bestMatch.tick > safeCurrent) {
            bestMatch.tier = Math.min(bestMatch.tier, 2);
            bestMatch.peak = false;
            bestMatch.concealed = true;
            bestMatch.color = HIGHLIGHT_CONCEALED_COLOR;
            bestMatch.label = `${fmtTime(tick)} · Highlight`;
            bestMatch.detail = "";
            bestMatch.wpBlue = null;
            bestMatch.wpRed = null;
            bestMatch.swingDelta = null;
          } else {
            bestMatch.tier = nextTier;
            bestMatch.peak = nextTier >= 3;
            bestMatch.concealed = false;
            bestMatch.color = mTier >= 3 ? HIGHLIGHT_CONCEALED_COLOR : teamColor(mo.team);
            bestMatch.detail = momentDetail;
            if (wpPair) {
              bestMatch.wpBlue = wpPair.wpBlue;
              bestMatch.wpRed = wpPair.wpRed;
            }
          }
        }
      } else {
        const idx = resolveTickToIdx(tick, mo.idx, tickToIdx, safeMaxIdx, safeMaxTick);
        entries.push({
          idx,
          tick,
          pct: pctFor(idx, tick),
          tier: isFuture ? 1 : mTier,
          kind: "moment",
          color: isFuture || mTier >= 3 ? HIGHLIGHT_CONCEALED_COLOR : teamColor(mo.team),
          label: standaloneLabel,
          detail: isFuture ? "" : momentDetail,
          count: 1,
          extraCount: 0,
          extraLabels: [],
          isMoment: true,
          peak: isFuture ? false : mTier >= 3,
          concealed: isFuture,
          wpBlue: !isFuture && wpPair ? wpPair.wpBlue : null,
          wpRed: !isFuture && wpPair ? wpPair.wpRed : null,
          swingDelta: null,
          _momentTier: mTier,
          _prio: 3,
        });
      }
    }

    // 2. Attach or emit revealed WP swings (strictly tick <= currentTick).
    if (Array.isArray(swings)) {
      for (let i = 0; i < swings.length; i++) {
        const sw = swings[i];
        if (!sw || typeof sw !== "object") continue;
        const tick = Number(sw.tick);
        const deltaRed = Number(sw.deltaRed);
        if (!Number.isFinite(tick) || tick < 0 || tick > safeCurrent) continue;
        if (!Number.isFinite(deltaRed)) continue;
        const absDelta = Math.abs(deltaRed);
        const isBigSwing = absDelta >= SWING_HIGHLIGHT_THRESHOLD;

        let bestMatch = null;
        let bestDist = Infinity;
        for (let j = 0; j < entries.length; j++) {
          const cand = entries[j];
          if (cand.tick > safeCurrent || cand.concealed) continue;
          const dist = Math.abs(cand.tick - tick);
          if (dist > MOMENT_MATCH_MAX_TICKS) continue;
          if (!bestMatch || dist < bestDist || (dist === bestDist && cand.tier > bestMatch.tier)) {
            bestMatch = cand;
            bestDist = dist;
          }
        }

        const wpPair =
          lookupTimelineWpAtTick(points, tick, { currentTick: safeCurrent, honestMasked: false }) ||
          readWpPair(sw);

        if (bestMatch) {
          if (bestMatch.swingDelta === null || absDelta > Math.abs(bestMatch.swingDelta)) {
            bestMatch.swingDelta = roundTo(deltaRed, 3);
          }
          if (isBigSwing && bestMatch.tier < 2) {
            bestMatch.tier = 2;
          }
          if (bestMatch.wpBlue === null && wpPair) {
            bestMatch.wpBlue = wpPair.wpBlue;
            bestMatch.wpRed = wpPair.wpRed;
          }
        } else if (isBigSwing) {
          const idx = resolveTickToIdx(tick, sw.idx, tickToIdx, safeMaxIdx, safeMaxTick);
          const swKind = typeof sw.kind === "string" && sw.kind.trim() ? sw.kind.trim().toLowerCase() : "swing";
          const swLabel = sanitizeText(sw.label || `${sw.team === "blue" ? "BLUE" : "RED"} SWING`);
          entries.push({
            idx,
            tick,
            pct: pctFor(idx, tick),
            tier: 2,
            kind: swKind,
            color: swKind === "armed" ? ARMED_COLOR : teamColor(sw.team),
            label: `${fmtTime(tick)} · ${swLabel}`,
            detail: swLabel,
            count: 1,
            extraCount: 0,
            extraLabels: [],
            isMoment: false,
            peak: false,
            concealed: false,
            wpBlue: wpPair ? wpPair.wpBlue : null,
            wpRed: wpPair ? wpPair.wpRed : null,
            swingDelta: roundTo(deltaRed, 3),
            _momentTier: 0,
            _prio: eventPriority(swKind),
          });
        }
      }
    }

    // 3. Populate causal WP values on remaining revealed markers.
    if (Array.isArray(points) && points.length > 0) {
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (entry.concealed || entry.tick > safeCurrent || entry.wpBlue !== null) continue;
        const pair = lookupTimelineWpAtTick(points, entry.tick, {
          currentTick: safeCurrent,
          honestMasked: false,
        });
        if (pair) {
          entry.wpBlue = pair.wpBlue;
          entry.wpRed = pair.wpRed;
        }
      }
    }
  }

  entries.sort((a, b) => {
    if (a.pct !== b.pct) return a.pct - b.pct;
    if (b.tier !== a.tier) return b.tier - a.tier;
    return a.idx - b.idx;
  });

  return entries.map((entry) => ({
    idx: entry.idx,
    tick: entry.tick,
    pct: entry.pct,
    tier: entry.tier,
    kind: entry.kind,
    color: entry.color,
    label: entry.label,
    detail: entry.detail,
    count: entry.count,
    extraCount: entry.extraCount,
    extraLabels: entry.extraLabels,
    isMoment: entry.isMoment,
    peak: entry.peak,
    concealed: entry.concealed,
    wpBlue: entry.wpBlue,
    wpRed: entry.wpRed,
    swingDelta: entry.swingDelta,
  }));
}

function compareRepresentative(a, b) {
  if (b.tier !== a.tier) return b.tier - a.tier;
  const aMom = a.isMoment ? 1 : 0;
  const bMom = b.isMoment ? 1 : 0;
  if (bMom !== aMom) return bMom - aMom;
  const aPeak = a.peak ? 1 : 0;
  const bPeak = b.peak ? 1 : 0;
  if (bPeak !== aPeak) return bPeak - aPeak;
  return a.idx - b.idx;
}

/**
 * Greedily cluster horizontally adjacent markers within `minGapPct` of each
 * cluster's anchor `pct`, selecting the highest-tier representative and
 * preserving up to 4 secondary summary labels.
 *
 * @param {Array<object>} markers
 * @param {number} [minGapPct]
 * @returns {Array<object>}
 */
export function clusterMarkers(markers, minGapPct = 2.2) {
  if (!Array.isArray(markers) || markers.length === 0) return [];
  const gapRaw = Number(minGapPct);
  const gap = Number.isFinite(gapRaw) ? Math.max(0, gapRaw) : 2.2;

  const sorted = markers
    .filter((m) => m && typeof m === "object")
    .slice()
    .sort((a, b) => {
      const aPct = finiteOr(a.pct, 0);
      const bPct = finiteOr(b.pct, 0);
      if (aPct !== bPct) return aPct - bPct;
      return finiteOr(a.idx, 0) - finiteOr(b.idx, 0);
    });

  if (sorted.length === 0) return [];

  const clusters = [];
  let current = [sorted[0]];
  let anchorPct = finiteOr(sorted[0].pct, 0);

  for (let i = 1; i < sorted.length; i++) {
    const item = sorted[i];
    const itemPct = finiteOr(item.pct, 0);
    if (itemPct - anchorPct <= gap + 1e-9) {
      current.push(item);
    } else {
      clusters.push(current);
      current = [item];
      anchorPct = itemPct;
    }
  }
  clusters.push(current);

  const out = [];
  for (let i = 0; i < clusters.length; i++) {
    const group = clusters[i];
    let rep = group[0];
    for (let j = 1; j < group.length; j++) {
      if (compareRepresentative(group[j], rep) < 0) {
        rep = group[j];
      }
    }

    let totalCount = 0;
    const extraLabels = [];
    for (let j = 0; j < group.length; j++) {
      const item = group[j];
      const itemCount =
        Number.isFinite(Number(item.count)) && Number(item.count) >= 1
          ? Math.trunc(Number(item.count))
          : 1;
      totalCount += itemCount;
      if (item !== rep && extraLabels.length < MAX_EXTRA_LABELS) {
        const lbl = sanitizeText(item.label);
        if (lbl) extraLabels.push(lbl);
      }
    }

    out.push({
      ...rep,
      count: totalCount,
      extraCount: Math.max(0, totalCount - 1),
      extraLabels,
    });
  }

  out.sort((a, b) => {
    const aPct = finiteOr(a.pct, 0);
    const bPct = finiteOr(b.pct, 0);
    if (aPct !== bPct) return aPct - bPct;
    return finiteOr(a.idx, 0) - finiteOr(b.idx, 0);
  });
  return out;
}

function resolveTooltipWp(wpBlue, wpRed, marker, allowed) {
  if (!allowed) return null;
  if (typeof wpBlue === "number" && Number.isFinite(wpBlue)) {
    const blue = clamp(wpBlue, 0, 1);
    return { wpBlue: blue, wpRed: clamp(1 - blue, 0, 1) };
  }
  if (typeof wpRed === "number" && Number.isFinite(wpRed)) {
    const red = clamp(wpRed, 0, 1);
    return { wpBlue: clamp(1 - red, 0, 1), wpRed: red };
  }
  return marker ? readWpPair(marker) : null;
}

/**
 * Format a plain-text scrub tooltip (zero markup tags, control and bidi chars
 * stripped) with strict spoiler protection ahead of `currentTick` and under
 * `honestMasked`.
 *
 * @param {object} [opts]
 * @returns {string}
 */
export function formatScrubTooltip({
  tick = 0,
  sec = null,
  marker = null,
  wpBlue = null,
  wpRed = null,
  swingDelta = null,
  honestMasked = false,
  currentTick = Infinity,
} = {}) {
  const safeTick = Math.max(0, finiteOr(tick, 0));
  const safeCurrent = normalizeCurrentTick(currentTick);

  if (marker && typeof marker === "object") {
    const markerTick = Number.isFinite(Number(marker.tick)) ? Math.max(0, Number(marker.tick)) : safeTick;
    const timeStr = fmtTime(markerTick, sec);
    const extra =
      Number.isFinite(Number(marker.extraCount)) && Number(marker.extraCount) > 0
        ? Math.trunc(Number(marker.extraCount))
        : 0;
    const extraSuffix = extra > 0 ? ` (+${extra})` : "";
    const isFutureMoment = Boolean(marker.isMoment && markerTick > safeCurrent);

    if (marker.concealed || isFutureMoment) {
      if (marker.concealed && marker.label) {
        return sanitizeText(marker.label);
      }
      return `${timeStr} · Highlight`;
    }

    const revealed = !honestMasked && markerTick <= safeCurrent;
    const pair = resolveTooltipWp(wpBlue, wpRed, marker, revealed);
    const bluePct = pair ? Math.round(pair.wpBlue * 100) : null;

    if (marker.isMoment && revealed) {
      const title = sanitizeText(marker.detail || marker.title || marker.headline || "Highlight");
      const parts = [`★ ${timeStr}`, title];
      if (bluePct !== null) {
        parts.push(`BLUE ${bluePct}%`);
      }
      const rawSwing =
        typeof swingDelta === "number" && Number.isFinite(swingDelta)
          ? swingDelta
          : typeof marker.swingDelta === "number" && Number.isFinite(marker.swingDelta)
            ? marker.swingDelta
            : null;
      if (rawSwing !== null && Math.abs(rawSwing) >= 0.005) {
        const swingPct = Math.round(Math.abs(rawSwing) * 100);
        // swingDelta is signed deltaRed (>0 favors Red, <0 favors Blue).
        parts.push(rawSwing >= 0 ? `RED +${swingPct}%` : `BLUE +${swingPct}%`);
      }
      return `${parts.join(" · ")}${extraSuffix}`;
    }

    const base = sanitizeText(marker.label || timeStr);
    const wpSuffix = bluePct !== null ? ` · BLUE ${bluePct}%` : "";
    return `${base}${wpSuffix}${extraSuffix}`;
  }

  const timeStr = fmtTime(safeTick, sec);
  const revealed = !honestMasked && safeTick <= safeCurrent;
  const pair = resolveTooltipWp(wpBlue, wpRed, null, revealed);
  if (pair) {
    const bluePct = Math.round(pair.wpBlue * 100);
    const redPct = 100 - bluePct;
    return `${timeStr} · BLUE ${bluePct}% / RED ${redPct}%`;
  }
  return timeStr;
}

/**
 * Clamp a tooltip's left offset (px) cleanly inside `[margin, max(margin, vw - tipW - margin)]`.
 *
 * @param {number} anchorPx
 * @param {number} tipW
 * @param {number} vw
 * @param {number} [margin]
 * @returns {number}
 */
export function clampTooltipX(anchorPx, tipW, vw, margin = 8) {
  const safeMargin = Number.isFinite(Number(margin)) ? Math.max(0, Number(margin)) : 8;
  const safeVw = Number.isFinite(Number(vw)) ? Math.max(0, Number(vw)) : 0;
  const safeTipW = Number.isFinite(Number(tipW)) ? Math.max(0, Number(tipW)) : 0;
  const lo = safeMargin;
  const hi = Math.max(lo, safeVw - safeTipW - safeMargin);
  const safeAnchor = Number.isFinite(Number(anchorPx)) ? Number(anchorPx) : lo;
  return clamp(safeAnchor, lo, hi);
}
