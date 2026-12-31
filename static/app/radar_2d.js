// Extracted from viewer/index.html (Wave 2-A ES-module split).
// Pure structural extraction: zero behavior change; explicit dependencies via `deps`.

const ALLY_BADGE_PRIORITY = {
  channeling: 60,
  flashed: 50,
  reloading: 40,
  low_ammo: 30,
  caller: 20,
  medic: 15,
  util_ready: 10,
};

/**
 * Convert `postureBoxes2D` entries (which `placePosturePill2D` pre-inflates by
 * `1.5 * dpr` per side) into `{ x, y, halfW, halfH }` obstacles for
 * `resolveNameplateLayout` without double-padding.
 */
export function postureBoxesToObstacles(boxes, count, dpr = 1) {
  const out = [];
  if (!Array.isArray(boxes) || !Number.isFinite(count) || count <= 0) return out;
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const inset = 1.5 * safeDpr;
  const limit = Math.min(boxes.length, Math.floor(count));
  for (let i = 0; i < limit; i++) {
    const b = boxes[i];
    if (!b) continue;
    const x0 = b.x0 + inset;
    const y0 = b.y0 + inset;
    const x1 = b.x1 - inset;
    const y1 = b.y1 - inset;
    out.push({
      x: (x0 + x1) * 0.5,
      y: (y0 + y1) * 0.5,
      halfW: Math.max(0.5, (x1 - x0) * 0.5),
      halfH: Math.max(0.5, (y1 - y0) * 0.5),
    });
  }
  return out;
}

const CALLOUT_CANDIDATE_OFFSETS = [
  [0, 0],
  [0, -1],
  [0, 1],
  [0, -2],
  [0, 2],
  [-1, 0],
  [1, 0],
  [-1, -1],
  [1, -1],
  [-1, 1],
  [1, 1],
  [0, -3],
  [0, 3],
  [-1.6, 0],
  [1.6, 0],
  [-1, -2],
  [1, -2],
  [-1, 2],
  [1, 2],
];

/**
 * Pure zero-allocation deterministic slot resolver for 2D floating combat callouts.
 * Searches ring-ordered vertical, lateral, and diagonal offsets around `(anchorX, anchorY)`,
 * clamps strictly inside `[minX, maxX] × [minY, maxY]`, enforces `maxDriftPx`, and rejects
 * any overlap with `obstacles[0..obstacleCount-1]` or `placed[0..placedCount-1]`.
 * Returns `{ visible: false }` (hard suppress) when no clear slot exists.
 */
export function resolveFloatingCalloutPos({
  anchorX,
  anchorY,
  tw,
  th,
  obstacles = [],
  obstacleCount = 0,
  placed = [],
  placedCount = 0,
  dpr = 1,
  minX = 0,
  maxX = Infinity,
  minY = 0,
  maxY = Infinity,
  maxDriftPx = null,
  out = null,
}) {
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const padX = 2 * safeDpr;
  const padY = 2 * safeDpr;
  const safeTw = Number.isFinite(tw) && tw > 0 ? tw : 0;
  const safeTh = Number.isFinite(th) && th > 0 ? th : 0;
  const halfW = safeTw * 0.5 + padX;
  const topOff = safeTh * 0.85 + padY;
  const botOff = safeTh * 0.25 + padY;
  const hasMinX = Number.isFinite(minX);
  const hasMaxX = Number.isFinite(maxX);
  const hasMinY = Number.isFinite(minY);
  const hasMaxY = Number.isFinite(maxY);
  const loX = hasMinX ? minX + halfW : -Infinity;
  const hiX = hasMaxX ? Math.max(loX, maxX - halfW) : Infinity;
  const loY = hasMinY ? minY + topOff : -Infinity;
  const hiY = hasMaxY ? Math.max(loY, maxY - botOff) : Infinity;
  const driftLimit = Number.isFinite(maxDriftPx) && maxDriftPx >= 0 ? maxDriftPx : 72 * safeDpr;
  const res = out && typeof out === "object" ? out : {
    visible: false, x: 0, y: 0, x0: 0, y0: 0, x1: 0, y1: 0, nudged: false,
  };
  const clampVal = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const baseX = clampVal(anchorX, loX, hiX);
  const baseY = clampVal(anchorY, loY, hiY);
  const stepY = safeTh + 3 * safeDpr;
  const stepX = Math.max(safeTw * 0.72, 22 * safeDpr);
  const obsLim = Math.max(0, Math.min(Array.isArray(obstacles) ? obstacles.length : 0, Math.floor(obstacleCount || 0)));
  const plLim = Math.max(0, Math.min(Array.isArray(placed) ? placed.length : 0, Math.floor(placedCount || 0)));

  for (let i = 0; i < CALLOUT_CANDIDATE_OFFSETS.length; i++) {
    const off = CALLOUT_CANDIDATE_OFFSETS[i];
    const dxMul = off[0];
    const dyMul = off[1];
    const fx = clampVal(baseX + dxMul * stepX, loX, hiX);
    const fy = clampVal(baseY + dyMul * stepY, loY, hiY);
    if (i > 0 && Math.hypot(fx - baseX, fy - baseY) > driftLimit) continue;
    const x0 = fx - halfW;
    const x1 = fx + halfW;
    const y0 = fy - topOff;
    const y1 = fy + botOff;
    let blocked = false;
    for (let j = 0; j < obsLim; j++) {
      const b = obstacles[j];
      if (b && x0 < b.x1 && x1 > b.x0 && y0 < b.y1 && y1 > b.y0) {
        blocked = true;
        break;
      }
    }
    if (!blocked) {
      for (let j = 0; j < plLim; j++) {
        const b = placed[j];
        if (b && x0 < b.x1 && x1 > b.x0 && y0 < b.y1 && y1 > b.y0) {
          blocked = true;
          break;
        }
      }
    }
    if (!blocked) {
      res.visible = true;
      res.x = fx;
      res.y = fy;
      res.x0 = x0;
      res.y0 = y0;
      res.x1 = x1;
      res.y1 = y1;
      res.nudged = i > 0;
      return res;
    }
  }
  res.visible = false;
  res.x = baseX;
  res.y = baseY;
  res.x0 = baseX - halfW;
  res.y0 = baseY - topOff;
  res.x1 = baseX + halfW;
  res.y1 = baseY + botOff;
  res.nudged = false;
  return res;
}

/**
 * Match a K3 `ally_statuses` entry to its rendered operator object.
 * Uses `agent_id` when present; in `honest_human` drop-in payloads where
 * `viewer/server.py` omits `agent_id` and rounds coords to 2 decimals, falls
 * back to the nearest alive non-downed teammate within `maxDistTiles`.
 */
export function matchAllyStatusAgent(st, agents, agentById, maxDistTiles = 0.75) {
  if (!st) return null;
  if (st.agent_id !== undefined && st.agent_id !== null && agentById && typeof agentById.get === "function") {
    const direct = agentById.get(st.agent_id);
    if (direct) return direct;
  }
  if (!Array.isArray(agents) || !Number.isFinite(st.x) || !Number.isFinite(st.y)) return null;
  let best = null;
  let bestDist = maxDistTiles;
  for (let i = 0; i < agents.length; i++) {
    const ag = agents[i];
    if (!ag || !ag.alive || ag.downed) continue;
    if (st.team !== undefined && st.team !== null && ag.team !== st.team) continue;
    if (!Number.isFinite(ag.x) || !Number.isFinite(ag.y)) continue;
    const d = Math.hypot(ag.x - st.x, ag.y - st.y);
    if (d < bestDist - 1e-6 || (Math.abs(d - bestDist) <= 1e-6 && best !== null && (ag.id ?? 0) < (best.id ?? 0))) {
      bestDist = d;
      best = ag;
    }
  }
  return best;
}

/**
 * Compute the ideal top-edge Y for a K3 ally status badge below an operator,
 * accounting for stacked `RLD` and `CRCH`/`PRNE` posture pills (exact height
 * parity with `drawOperator`) and `st.reloading` fallback when `ag` is missing.
 */
export function computeAllyBadgeAnchorY({
  stY,
  tile,
  dpr = 1,
  rad,
  ag = null,
  st = null,
  shieldDown = 0,
}) {
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const cy = stY * tile;
  let baseTopY = cy + Math.max(10 * safeDpr, tile * 0.72, rad * 1.22 + 2 * safeDpr, shieldDown);
  const isReloading = Boolean((ag && (ag.reload_prog || 0) > 0.005) || (st && st.reloading));
  const isCrouched = Boolean(ag && (ag.crouched || ag.prone));
  if (isReloading || isCrouched) {
    let pillBottomY = cy + rad + 4 * safeDpr;
    if (isReloading) {
      const rldFont = Math.max(7.5, Math.round(7.8 * safeDpr));
      pillBottomY += (rldFont + 3.5 * safeDpr) + 2 * safeDpr;
    }
    if (isCrouched) {
      const postFont = Math.max(7, Math.round(7.2 * safeDpr));
      pillBottomY += (postFont + 3 * safeDpr) + 2 * safeDpr;
    }
    if (pillBottomY > baseTopY) baseTopY = pillBottomY;
  }
  return baseTopY;
}

function rectsOverlap2D(ax0, ay0, ax1, ay1, bx0, by0, bx1, by1) {
  return ax0 < bx1 && ax1 > bx0 && ay0 < by1 && ay1 > by0;
}

function rectOverlapArea2D(ax0, ay0, ax1, ay1, bx0, by0, bx1, by1) {
  const ox = Math.min(ax1, bx1) - Math.max(ax0, bx0);
  const oy = Math.min(ay1, by1) - Math.max(ay0, by0);
  return ox > 0 && oy > 0 ? ox * oy : 0;
}

/**
 * Compute the screen-space layout box for the armed bomb fuse countdown pill.
 * Returns `null` when no bomb site is valid or `fuseRem <= 0`.
 * Scales the font floor by `dpr` so HiDPI mobile viewports stay readable and
 * clamps X/Y within canvas margins.
 */
export function computeSiteFusePillBox2D({
  siteArr,
  fuseRem,
  fuseTotal = 240,
  tile,
  dpr = 1,
  policyHz = 20,
  canvasW = Infinity,
  canvasH = Infinity,
  measureWidth = null,
}) {
  if (!Array.isArray(siteArr) || siteArr.length < 3) return null;
  if (!Number.isFinite(fuseRem) || fuseRem <= 0) return null;
  if (!Number.isFinite(tile) || tile <= 0) return null;
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const safeHz = Number.isFinite(policyHz) && policyHz > 0 ? policyHz : 20;
  const safeTotal = Number.isFinite(fuseTotal) && fuseTotal > 0 ? fuseTotal : 240;
  const cxRaw = siteArr[0] * tile;
  const cyRaw = siteArr[1] * tile;
  const r = Math.max(2.5, siteArr[2]) * tile;
  const secs = (fuseRem / safeHz).toFixed(1) + "s";
  const fontPx = Math.max(Math.round(9 * safeDpr), Math.round(r * 0.3));
  const fuseFrac = Math.max(0, Math.min(1, fuseRem / safeTotal));
  const textW = typeof measureWidth === "function"
    ? measureWidth(secs, fontPx)
    : secs.length * fontPx * 0.62;
  const padX = 6 * safeDpr;
  const padY = 2.5 * safeDpr;
  const pillW = textW + padX * 2;
  const pillH = fontPx + padY * 2;
  const margin = 4 * safeDpr;
  let cx = cxRaw;
  let pillYCenter = cyRaw + r * 0.3;
  if (Number.isFinite(canvasW) && canvasW > 0) {
    const minCx = Math.min(canvasW * 0.5, pillW * 0.5 + margin);
    const maxCx = Math.max(minCx, canvasW - pillW * 0.5 - margin);
    cx = Math.max(minCx, Math.min(maxCx, cx));
  }
  if (Number.isFinite(canvasH) && canvasH > 0) {
    const minCy = Math.min(canvasH * 0.5, pillH * 0.5 + margin);
    const maxCy = Math.max(minCy, canvasH - pillH * 0.5 - margin);
    pillYCenter = Math.max(minCy, Math.min(maxCy, pillYCenter));
  }
  return {
    secs,
    fuseFrac,
    cx,
    pillYCenter,
    pillW,
    pillH,
    fontPx,
    x0: cx - pillW * 0.5,
    y0: pillYCenter - pillH * 0.5,
    x1: cx + pillW * 0.5,
    y1: pillYCenter + pillH * 0.5,
  };
}

/**
 * Shared operator bar-stack & blind-icon geometry helper — single source of truth
 * called directly by `drawOperator`, `shouldShowDroppedWeaponTag`, `opKeepOutAll`,
 * and `drawAllyStatusBadges2D` so edge clamps and top-edge bar flips never drift.
 */
function computeOperatorHudMetrics(ag, rawAg, tile, dpr = 1, isHuman = false, canvasW = Infinity, canvasH = Infinity) {
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const edgeM = 2 * safeDpr;
  const hasW = Number.isFinite(canvasW) && canvasW > 0;
  const hasH = Number.isFinite(canvasH) && canvasH > 0;
  const cx = ag.x * tile;
  const cy = ag.y * tile;
  const isVaulting = Boolean(ag.vaulting);
  const isCrouched = Boolean(ag.crouched) && !isVaulting;
  const isProne = Boolean(ag.prone) && !isVaulting;
  const stanceScale = isVaulting ? 1.22 : isProne ? 0.78 : isCrouched ? 0.90 : 1.0;
  const baseRad = Math.max(4.5, tile * 0.58);
  const rad = baseRad * stanceScale;
  const maxArmor = (rawAg && Number.isFinite(rawAg.max_armor))
    ? Math.max(0, rawAg.max_armor)
    : (Number.isFinite(ag.max_armor) ? Math.max(0, ag.max_armor) : 0);
  const maxShieldHp = (rawAg && Number.isFinite(rawAg.max_shield_hp))
    ? Math.max(0, rawAg.max_shield_hp)
    : (Number.isFinite(ag.max_shield_hp) ? Math.max(0, ag.max_shield_hp) : 0);
  const shieldHp = (rawAg && Number.isFinite(rawAg.shield_hp))
    ? Math.max(0, rawAg.shield_hp)
    : (Number.isFinite(ag.shield_hp) ? Math.max(0, ag.shield_hp) : 0);
  const barW = Math.max(18, baseRad * 2.5);
  const barH = Math.max(3, safeDpr * 2.8);
  const armH = maxArmor > 0 ? Math.max(1.8, safeDpr * 1.6) : 0;
  const shdH = (maxShieldHp > 0 && shieldHp > 0) ? Math.max(1.8, safeDpr * 1.6) : 0;
  const stH = Math.max(1.6, safeDpr * 1.4);
  const numUtilityPips = (ag.smokes || 0) + (ag.he_charges || 0);
  const pipsW = numUtilityPips > 0 ? (numUtilityPips * 3.2 + 1.3) * safeDpr : 0;
  const stackH = barH
    + (maxArmor > 0 ? safeDpr * 1.1 + armH + safeDpr * 1.0 : safeDpr * 1.1)
    + (shdH > 0 ? shdH + safeDpr * 1.0 : 0)
    + stH;
  const bxRaw = cx - barW * 0.5;
  const byRaw = cy - rad - barH * 2.4 - (maxArmor > 0 ? armH + safeDpr * 1.2 : 0) - (shdH > 0 ? shdH + safeDpr * 1.1 : 0);
  const bx = hasW
    ? Math.max(edgeM + 1, Math.min(Math.max(edgeM + 1, canvasW - edgeM - barW - 1 - pipsW), bxRaw))
    : bxRaw;
  const barsFlipped = hasH && byRaw < edgeM + 2 * safeDpr;
  const byUnclamped = barsFlipped ? cy + rad + 3 * safeDpr : byRaw;
  const by = hasH
    ? Math.max(edgeM + 1, Math.min(Math.max(edgeM + 1, canvasH - edgeM - stackH), byUnclamped))
    : byUnclamped;
  const blindTicks = Math.max(0, ag.blind_ticks ?? 0);
  const er = Math.max(3.6, safeDpr * 3.8);
  const blindPadR = er * 1.25;
  const blindOffset = safeDpr * (isHuman ? 12.5 : 6.2);
  const blindXRaw = cx;
  const blindYRaw = barsFlipped ? (by + stackH + blindPadR + 2 * safeDpr) : (by - blindOffset);
  const blindX = hasW
    ? Math.max(edgeM + blindPadR, Math.min(Math.max(edgeM + blindPadR, canvasW - edgeM - blindPadR), blindXRaw))
    : blindXRaw;
  const blindY = hasH
    ? Math.max(edgeM + blindPadR, Math.min(Math.max(edgeM + blindPadR, canvasH - edgeM - blindPadR), blindYRaw))
    : blindYRaw;
  const blindClearTop = (!barsFlipped && blindTicks >= 4)
    ? blindOffset + blindPadR + 2 * safeDpr
    : 0;
  const youYRaw = barsFlipped ? (by + stackH + (blindTicks >= 4 ? blindPadR * 2 + 8 * safeDpr : 7 * safeDpr)) : (by - safeDpr * 4.5);
  const x0 = Math.min(cx - rad * 1.18, bx - 1, blindTicks >= 4 ? blindX - blindPadR : Infinity);
  const x1 = Math.max(cx + rad * 1.18, bx + barW + pipsW + 1, blindTicks >= 4 ? blindX + blindPadR : -Infinity);
  const y0 = Math.min(cy - rad * 1.15, by - 1, blindTicks >= 4 ? blindY - blindPadR : Infinity);
  const y1 = Math.max(cy + rad * 1.18, by + stackH + 1, blindTicks >= 4 ? blindY + blindPadR : -Infinity);
  return {
    cx,
    cy,
    edgeM,
    hasW,
    hasH,
    baseRad,
    rad,
    maxArmor,
    maxShieldHp,
    shieldHp,
    barW,
    barH,
    armH,
    shdH,
    stH,
    numUtilityPips,
    pipsW,
    stackH,
    bx,
    by,
    barsFlipped,
    blindTicks,
    er,
    blindPadR,
    blindX,
    blindY,
    blindClearTop,
    youYRaw,
    x0,
    y0,
    x1,
    y1,
  };
}

/**
 * Decide whether a dropped floor weapon's `SG`/`AR`/`DMR` text micro-tag should
 * render. Callers MUST pass only currently visible alive non-downed operators
 * (filtered through `isVisibleInView`) so unseen enemies can never suppress a
 * drop tag and leak Fog-of-War presence.
 */
export function shouldShowDroppedWeaponTag({
  dropX,
  dropY,
  tagBox,
  agents = [],
  fusePillBox = null,
  tile,
  dpr = 1,
  combatRadiusTiles = 2.0,
  combatMinOps = 2,
  standOnTiles = 0.85,
  canvasW = Infinity,
  canvasH = Infinity,
  rawAgentById = null,
  humanAgentId = null,
}) {
  if (!tagBox || !Number.isFinite(tile) || tile <= 0) return true;
  if (
    fusePillBox &&
    rectsOverlap2D(
      tagBox.x0, tagBox.y0, tagBox.x1, tagBox.y1,
      fusePillBox.x0, fusePillBox.y0, fusePillBox.x1, fusePillBox.y1
    )
  ) {
    return false;
  }
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  let nearbyOps = 0;
  if (Array.isArray(agents)) {
    for (let i = 0; i < agents.length; i++) {
      const ag = agents[i];
      if (!ag || !ag.alive || ag.downed) continue;
      if (!Number.isFinite(ag.x) || !Number.isFinite(ag.y)) continue;
      const distTiles = Math.hypot(ag.x - dropX, ag.y - dropY);
      if (distTiles <= standOnTiles) return false;
      if (distTiles <= combatRadiusTiles) {
        nearbyOps++;
        if (nearbyOps >= combatMinOps) return false;
      }
      const rawAg = rawAgentById && typeof rawAgentById.get === "function"
        ? (rawAgentById.get(ag.id) || ag)
        : ag;
      const isHum = humanAgentId !== null && ag.id === humanAgentId;
      const m = computeOperatorHudMetrics(ag, rawAg, tile, safeDpr, isHum, canvasW, canvasH);
      if (rectsOverlap2D(tagBox.x0, tagBox.y0, tagBox.x1, tagBox.y1, m.x0, m.y0, m.x1, m.y1)) {
        return false;
      }
    }
  }
  return true;
}

const DROP_TAG_PRIORITY = Object.freeze({ 2: 30, 0: 20, 1: 10, 3: 5, 4: 0 });
const DROP_TAG_DEFAULT_SHORTS = Object.freeze(["SG", "AR", "DMR", "PIS", "KNIFE"]);
const EMPTY_DASH_2D = Object.freeze([]);

/**
 * Pure deterministic collision-free layout solver for 2D dropped-weapon micro-tags.
 *
 * Callers MUST pass already Fog-of-War filtered `drops` (visible drops only) and
 * `agents` (visible alive non-downed operators only) so unseen drops or enemies
 * never collapse, nudge, or suppress a visible tag.
 *
 * Identical-weapon drops within `clusterRadiusTiles` collapse into `${short}×${n}`
 * (e.g. `SG×2`). Tags sort deterministically by weapon priority (`DMR > SG > AR`),
 * cluster count, finite `id`, and quantized coords, then pick the first clear slot
 * around the floor shimmer ring without overlapping operators, `keepOutBoxes`
 * (nameplates incl. dead callsigns, K3 badges, posture pills, fuse pill, site
 * letters), or already-placed tags. Unplaceable tags past `maxDriftPx` are
 * hard-suppressed (floor icon + shimmer stay visible).
 */
export function resolveDroppedWeaponTagLayout({
  drops = [],
  agents = [],
  smokes = [],
  keepOutBoxes = [],
  keepOutCount = null,
  tile,
  dpr = 1,
  canvasW = Infinity,
  canvasH = Infinity,
  rawAgentById = null,
  humanAgentId = null,
  weaponShort = DROP_TAG_DEFAULT_SHORTS,
  measureWidth = null,
  clusterRadiusTiles = 0.95,
  combatRadiusTiles = 2.0,
  combatMinOps = 2,
  standOnTiles = 0.85,
  maxDriftPx = null,
  out = null,
}) {
  const results = Array.isArray(out) ? out : [];
  results.length = 0;
  if (!Array.isArray(drops) || drops.length === 0 || !Number.isFinite(tile) || tile <= 0) {
    return results;
  }

  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const shorts = Array.isArray(weaponShort) && weaponShort.length > 0 ? weaponShort : DROP_TAG_DEFAULT_SHORTS;
  const shimmerR = Math.max(6.5, tile * 0.92);
  const fontSz = Math.max(7.5, Math.round(7.6 * safeDpr));
  const th = fontSz + 3 * safeDpr;
  const edgeMargin = 2 * safeDpr;
  const tagPad = 1.5 * safeDpr;
  const driftLimit = Number.isFinite(maxDriftPx) && maxDriftPx >= 0
    ? maxDriftPx
    : Math.max(shimmerR * 2.1 + th * 0.5, 32 * safeDpr);
  const hasW = Number.isFinite(canvasW) && canvasW > 0;
  const hasH = Number.isFinite(canvasH) && canvasH > 0;
  const safeKeepLim = Array.isArray(keepOutBoxes)
    ? Math.max(0, Math.min(keepOutBoxes.length, keepOutCount !== null && Number.isFinite(keepOutCount) ? Math.floor(keepOutCount) : keepOutBoxes.length))
    : 0;

  // Precompute visible alive operator HUD AABBs ONCE per call (never per drop × op)
  const opBoxes = [];
  const opCoords = [];
  if (Array.isArray(agents)) {
    for (let i = 0; i < agents.length; i++) {
      const ag = agents[i];
      if (!ag || !ag.alive || ag.downed) continue;
      if (!Number.isFinite(ag.x) || !Number.isFinite(ag.y)) continue;
      opCoords.push(ag.x, ag.y);
      const rawAg = rawAgentById && typeof rawAgentById.get === "function"
        ? (rawAgentById.get(ag.id) || ag)
        : ag;
      const isHum = humanAgentId !== null && ag.id === humanAgentId;
      opBoxes.push(computeOperatorHudMetrics(ag, rawAg, tile, safeDpr, isHum, canvasW, canvasH));
    }
  }

  // 1. Normalize & pre-filter per drop BEFORE clustering (smoke, stand-on, combat knot)
  const surviving = [];
  for (let i = 0; i < drops.length; i++) {
    const dr = drops[i];
    if (!dr || !Number.isFinite(dr.x) || !Number.isFinite(dr.y)) continue;

    // Suppress drop tags inside active opaque smoke clouds (deferred pass renders after smoke)
    let inSmoke = false;
    if (Array.isArray(smokes)) {
      for (let s = 0; s < smokes.length; s++) {
        const sm = smokes[s];
        if (!sm || !Number.isFinite(sm.x) || !Number.isFinite(sm.y) || !Number.isFinite(sm.r) || sm.r <= 0) continue;
        if (sm.ttl !== undefined && Number.isFinite(sm.ttl) && sm.ttl <= 12) continue;
        if (Math.hypot(dr.x - sm.x, dr.y - sm.y) <= sm.r * 0.92) {
          inSmoke = true;
          break;
        }
      }
    }
    if (inSmoke) continue;

    let suppressedByOps = false;
    let nearbyOps = 0;
    for (let j = 0; j < opCoords.length; j += 2) {
      const distTiles = Math.hypot(opCoords[j] - dr.x, opCoords[j + 1] - dr.y);
      if (distTiles <= standOnTiles) {
        suppressedByOps = true;
        break;
      }
      if (distTiles <= combatRadiusTiles) {
        nearbyOps++;
        if (nearbyOps >= combatMinOps) {
          suppressedByOps = true;
          break;
        }
      }
    }
    if (suppressedByOps) continue;

    const wIdx = Number.isInteger(dr.weapon) && dr.weapon >= 0 && dr.weapon < shorts.length ? dr.weapon : 1;
    const sortId = Number.isFinite(dr.id) ? Math.trunc(dr.id) : 1000000000;
    surviving.push({
      id: Number.isFinite(dr.id) ? Math.trunc(dr.id) : null,
      sortId,
      weapon: wIdx,
      x: dr.x,
      y: dr.y,
      qx: Math.round(dr.x * 100),
      qy: Math.round(dr.y * 100),
      origIdx: i,
    });
  }
  if (surviving.length === 0) return results;

  // Deterministic order before clustering so input permutation never alters grouping
  surviving.sort((a, b) =>
    (a.weapon - b.weapon) ||
    (a.sortId - b.sortId) ||
    (a.qy - b.qy) ||
    (a.qx - b.qx) ||
    (a.origIdx - b.origIdx)
  );

  // 2. Greedy cluster same-weapon drops within clusterRadiusTiles
  const clusters = [];
  for (let i = 0; i < surviving.length; i++) {
    const d = surviving[i];
    let merged = null;
    for (let c = 0; c < clusters.length; c++) {
      const cl = clusters[c];
      if (cl.weapon !== d.weapon) continue;
      let within = false;
      for (let m = 0; m < cl.members.length; m++) {
        const mem = cl.members[m];
        if (Math.hypot(d.x - mem.x, d.y - mem.y) <= clusterRadiusTiles) {
          within = true;
          break;
        }
      }
      if (within) {
        merged = cl;
        break;
      }
    }
    if (merged) {
      merged.members.push(d);
      merged.sumX += d.x;
      merged.sumY += d.y;
      merged.count++;
      if (d.sortId < merged.minId) merged.minId = d.sortId;
    } else {
      clusters.push({
        weapon: d.weapon,
        minId: d.sortId,
        id: d.id,
        sumX: d.x,
        sumY: d.y,
        count: 1,
        members: [d],
        anchorX: 0,
        anchorY: 0,
        qax: 0,
        qay: 0,
      });
    }
  }

  for (let c = 0; c < clusters.length; c++) {
    const cl = clusters[c];
    cl.anchorX = (cl.sumX / cl.count) * tile;
    cl.anchorY = (cl.sumY / cl.count) * tile;
    cl.qax = Math.round(cl.anchorX * 10);
    cl.qay = Math.round(cl.anchorY * 10);
  }

  // Priority: rare/impactful weapon (DMR > SG > AR) -> larger cluster -> smallest id -> quantized coords
  clusters.sort((a, b) => {
    const pa = DROP_TAG_PRIORITY[a.weapon] ?? 0;
    const pb = DROP_TAG_PRIORITY[b.weapon] ?? 0;
    return (pb - pa) || (b.count - a.count) || (a.minId - b.minId) || (a.qay - b.qay) || (a.qax - b.qax);
  });

  const placed = [];
  const collidesAny = (x0, y0, x1, y1) => {
    for (let j = 0; j < opBoxes.length; j++) {
      const b = opBoxes[j];
      if (rectsOverlap2D(x0, y0, x1, y1, b.x0, b.y0, b.x1, b.y1)) return true;
    }
    for (let j = 0; j < safeKeepLim; j++) {
      const b = keepOutBoxes[j];
      if (b && rectsOverlap2D(x0, y0, x1, y1, b.x0, b.y0, b.x1, b.y1)) return true;
    }
    for (let j = 0; j < placed.length; j++) {
      const b = placed[j];
      if (rectsOverlap2D(x0, y0, x1, y1, b.x0 - tagPad, b.y0 - tagPad, b.x1 + tagPad, b.y1 + tagPad)) return true;
    }
    return false;
  };

  // 3. Deterministic slot search around each cluster centroid
  const rimR = shimmerR * 0.85;
  for (let c = 0; c < clusters.length; c++) {
    const cl = clusters[c];
    const short = shorts[cl.weapon] || "AR";
    const label = cl.count >= 2 ? `${short}×${cl.count}` : short;
    const textW = typeof measureWidth === "function"
      ? measureWidth(label, fontSz)
      : label.length * fontSz * 0.62;
    const tw = textW + 5 * safeDpr;
    const cx = cl.anchorX;
    const cy = cl.anchorY;

    // Tiny-canvas safety guard: suppress instead of overflowing viewport
    if ((hasW && canvasW < 2 * edgeMargin + tw) || (hasH && canvasH < 2 * edgeMargin + th)) {
      results.push({
        id: cl.id,
        weapon: cl.weapon,
        count: cl.count,
        label,
        anchorX: cx,
        anchorY: cy,
        x0: cx - tw * 0.5,
        y0: cy - shimmerR * 1.08 - th * 0.5,
        x1: cx + tw * 0.5,
        y1: cy - shimmerR * 1.08 + th * 0.5,
        w: tw,
        h: th,
        shimmerR,
        fontSz,
        nudged: false,
        leaderSeg: null,
        visible: false,
      });
      continue;
    }

    const inwardDir = (hasW && cx < canvasW * 0.5) ? 1 : -1;
    const offV = shimmerR * 1.08;
    const offH = shimmerR * 1.05 + tw * 0.5 + 2 * safeDpr;
    const offDiagX = shimmerR * 0.95 + tw * 0.38;
    const rowStep = th + 3 * safeDpr;

    const cands = [
      cx, cy - offV,                                // 0: primary above (exact uncontested default)
      cx, cy + offV,                                // 1: below icon (clears top nameplates like ×Kestrel)
      cx + inwardDir * offH, cy,                    // 2: lateral inward
      cx - inwardDir * offH, cy,                    // 3: lateral outward
      cx + inwardDir * offDiagX, cy - offV,         // 4: upper diagonal inward
      cx - inwardDir * offDiagX, cy - offV,         // 5: upper diagonal outward
      cx + inwardDir * offDiagX, cy + offV,         // 6: lower diagonal inward
      cx - inwardDir * offDiagX, cy + offV,         // 7: lower diagonal outward
      cx, cy - offV - rowStep,                      // 8: 2nd row above
      cx, cy + offV + rowStep,                      // 9: 2nd row below
      cx + inwardDir * offDiagX, cy - offV - rowStep, // 10: 2nd row upper inward
      cx - inwardDir * offDiagX, cy - offV - rowStep, // 11: 2nd row upper outward
      cx + inwardDir * offDiagX, cy + offV + rowStep, // 12: 2nd row lower inward
      cx - inwardDir * offDiagX, cy + offV + rowStep, // 13: 2nd row lower outward
    ];

    let chosen = null;
    for (let k = 0; k < cands.length; k += 2) {
      const rawTx = cands[k] - tw * 0.5;
      const rawTy = cands[k + 1] - th * 0.5;
      const tx = hasW ? Math.max(edgeMargin, Math.min(canvasW - edgeMargin - tw, rawTx)) : rawTx;
      const ty = hasH ? Math.max(edgeMargin, Math.min(canvasH - edgeMargin - th, rawTy)) : rawTy;
      const x0 = tx;
      const y0 = ty;
      const x1 = tx + tw;
      const y1 = ty + th;
      const candCx = x0 + tw * 0.5;
      const candCy = y0 + th * 0.5;
      if (k > 0 && Math.hypot(candCx - cx, candCy - cy) > driftLimit) continue;
      if (!collidesAny(x0, y0, x1, y1)) {
        chosen = { x0, y0, x1, y1, candCx, candCy, nudged: k > 0 };
        break;
      }
    }

    if (!chosen) {
      results.push({
        id: cl.id,
        weapon: cl.weapon,
        count: cl.count,
        label,
        anchorX: cx,
        anchorY: cy,
        x0: cx - tw * 0.5,
        y0: cy - offV - th * 0.5,
        x1: cx + tw * 0.5,
        y1: cy - offV + th * 0.5,
        w: tw,
        h: th,
        shimmerR,
        fontSz,
        nudged: false,
        leaderSeg: null,
        visible: false,
      });
      continue;
    }

    placed.push(chosen);
    let leaderSeg = null;
    if (chosen.nudged) {
      const nx = Math.max(chosen.x0, Math.min(chosen.x1, cx));
      const ny = Math.max(chosen.y0, Math.min(chosen.y1, cy));
      const dx = cx - nx;
      const dy = cy - ny;
      const dist = Math.hypot(dx, dy);
      if (dist > rimR + 3 * safeDpr) {
        const inv = 1 / dist;
        leaderSeg = {
          x0: nx,
          y0: ny,
          x1: cx - dx * inv * rimR,
          y1: cy - dy * inv * rimR,
        };
      }
    }
    results.push({
      id: cl.id,
      weapon: cl.weapon,
      count: cl.count,
      label,
      anchorX: cx,
      anchorY: cy,
      x0: chosen.x0,
      y0: chosen.y0,
      x1: chosen.x1,
      y1: chosen.y1,
      w: tw,
      h: th,
      shimmerR,
      fontSz,
      nudged: chosen.nudged,
      leaderSeg,
      visible: true,
    });
  }

  return results;
}

/**
 * Pure non-mutating X/Y resolver for `RLD`/`CRCH`/`PRNE` posture pills.
 * Tests vertical slots below and above the operator against `existingBoxes`
 * (pre-inflated `postureBoxes2D`) and `keepOutBoxes` (raw/un-inflated rects
 * such as the armed bomb fuse pill or neighboring operator body/HP bars),
 * clamps strictly within `[minX, maxX - tw] × [minY, maxY - th]`, tries
 * deterministically ordered lateral nudges when all vertical slots collide,
 * and picks the minimum-overlap candidate (preferring vertical slots on ties).
 */
export function resolvePosturePillY({
  cx,
  ty,
  tw,
  th,
  flipY,
  existingBoxes = [],
  existingCount = 0,
  keepOutBoxes = [],
  dpr = 1,
  minY = 0,
  maxY = Infinity,
  minX = -Infinity,
  maxX = Infinity,
}) {
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const pad = 1.5 * safeDpr;
  const step = th + 2 * safeDpr;
  const safeMinY = Number.isFinite(minY) ? minY : 0;
  const safeMaxTop = Number.isFinite(maxY) ? Math.max(safeMinY, maxY - th) : Infinity;
  const clampY = (y) => {
    const lo = y < safeMinY ? safeMinY : y;
    return lo > safeMaxTop ? safeMaxTop : lo;
  };
  const safeMinX = Number.isFinite(minX) ? minX : -Infinity;
  const safeMaxLeft = Number.isFinite(maxX) ? Math.max(safeMinX, maxX - tw) : Infinity;
  const clampX = (l) => {
    const lo = l < safeMinX ? safeMinX : l;
    return lo > safeMaxLeft ? safeMaxLeft : lo;
  };
  const baseLeft = clampX(cx - tw * 0.5);
  const verticalYs = [
    clampY(ty),
    clampY(ty + step),
    clampY(ty + 2 * step),
    clampY(flipY),
    clampY(flipY - step),
    clampY(ty + 3 * step),
  ];
  const candidates = [];
  const seen = new Set();
  const pushCand = (left, top, isLateral = false) => {
    const key = `${Math.round(left * 10)},${Math.round(top * 10)}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push([left, top, isLateral]);
  };
  for (let a = 0; a < verticalYs.length; a++) {
    pushCand(baseLeft, verticalYs[a], false);
  }
  const nExisting = Math.min(
    Array.isArray(existingBoxes) ? existingBoxes.length : 0,
    Math.max(0, Math.floor(existingCount || 0))
  );
  const nKeepOut = Array.isArray(keepOutBoxes) ? keepOutBoxes.length : 0;
  const hasHorizontalBounds = Number.isFinite(minX) && Number.isFinite(maxX);
  const maxLateral = tw * 2.2;
  if (hasHorizontalBounds) {
    // Gather all lateral + flush-snap candidates and sort deterministically by
    // distance from baseLeft so placement never depends on keepOutBoxes order.
    const lateralCands = [];
    const shiftYs = [clampY(ty), clampY(flipY)];
    const shifts = [-tw * 0.65, tw * 0.65, -tw * 1.15, tw * 1.15];
    for (let s = 0; s < shifts.length; s++) {
      const candLeft = clampX(baseLeft + shifts[s]);
      for (let yIdx = 0; yIdx < shiftYs.length; yIdx++) {
        lateralCands.push([candLeft, shiftYs[yIdx], yIdx]);
      }
    }
    for (let i = 0; i < nKeepOut; i++) {
      const b = keepOutBoxes[i];
      if (!b) continue;
      for (let yIdx = 0; yIdx < shiftYs.length; yIdx++) {
        const sy = shiftYs[yIdx];
        if (sy - pad >= b.y1 || sy + th + pad <= b.y0) continue;
        const leftClear = clampX(b.x0 - tw - pad);
        const rightClear = clampX(b.x1 + pad);
        if (Math.abs(leftClear - baseLeft) <= maxLateral) lateralCands.push([leftClear, sy, yIdx]);
        if (Math.abs(rightClear - baseLeft) <= maxLateral) lateralCands.push([rightClear, sy, yIdx]);
      }
    }
    lateralCands.sort((a, b) => {
      const da = Math.abs(a[0] - baseLeft);
      const db = Math.abs(b[0] - baseLeft);
      if (Math.abs(da - db) > 1e-6) return da - db;
      if (Math.abs(a[0] - b[0]) > 1e-6) return a[0] - b[0];
      if (a[2] !== b[2]) return a[2] - b[2];
      return a[1] - b[1];
    });
    for (let k = 0; k < lateralCands.length; k++) {
      pushCand(lateralCands[k][0], lateralCands[k][1], true);
    }
  }

  let bestLeft = candidates[0][0];
  let bestY = candidates[0][1];
  let bestScore = Infinity;
  let foundClean = false;

  for (let a = 0; a < candidates.length; a++) {
    const candLeft = candidates[a][0];
    const candY = candidates[a][1];
    const isLateral = candidates[a][2];
    const x0 = candLeft - pad;
    const x1 = candLeft + tw + pad;
    const y0 = candY - pad;
    const y1 = candY + th + pad;
    let overlapArea = 0;
    for (let i = 0; i < nExisting; i++) {
      const b = existingBoxes[i];
      if (!b) continue;
      overlapArea += rectOverlapArea2D(x0, y0, x1, y1, b.x0, b.y0, b.x1, b.y1);
    }
    for (let i = 0; i < nKeepOut; i++) {
      const b = keepOutBoxes[i];
      if (!b) continue;
      overlapArea += rectOverlapArea2D(x0, y0, x1, y1, b.x0, b.y0, b.x1, b.y1);
    }
    if (overlapArea === 0) {
      bestLeft = candLeft;
      bestY = candY;
      bestScore = 0;
      foundClean = true;
      break;
    }
    // Slight tie-break penalty on sideways displacement so crowded fallback stays near its owner
    const score = overlapArea + (isLateral ? Math.abs(candLeft - baseLeft) * 0.5 : 0);
    if (score < bestScore) {
      bestScore = score;
      bestLeft = candLeft;
      bestY = candY;
    }
  }

  return {
    x: bestLeft + tw * 0.5,
    left: bestLeft,
    y: bestY,
    box: {
      x0: bestLeft - pad,
      y0: bestY - pad,
      x1: bestLeft + tw + pad,
      y1: bestY + th + pad,
    },
    collided: !foundClean,
  };
}

/**
 * Compute a K3 badge leader-line segment connecting the outer edge of the
 * operator dot (`agentRad * 1.15`) to the nearest point on the badge box.
 * Returns `null` when the badge is within `leaderThresh` or overlaps the dot.
 */
export function computeBadgeLeaderSegment({
  posX,
  posY,
  width,
  height,
  agentX,
  agentY,
  agentRad,
  anchorX,
  anchorY,
  leaderThresh,
}) {
  if (Math.hypot(posX - anchorX, posY - anchorY) <= leaderThresh) return null;
  const halfW = width * 0.5;
  const halfH = height * 0.5;
  const bx = Math.max(posX - halfW, Math.min(posX + halfW, agentX));
  const by = Math.max(posY - halfH, Math.min(posY + halfH, agentY));
  const dx = bx - agentX;
  const dy = by - agentY;
  const dist = Math.hypot(dx, dy);
  const startR = Math.max(0, agentRad * 1.15);
  if (!Number.isFinite(dist) || dist <= startR + 1e-3) return null;
  const inv = 1 / dist;
  return {
    x0: agentX + dx * inv * startR,
    y0: agentY + dy * inv * startR,
    x1: bx,
    y1: by,
  };
}

/**
 * Pure per-frame layout pass for K3 ally status badges on the 2D radar.
 * Collapses secondary `·TAG` suffixes when zoomed out or when allied badge
 * owners are stacked closer than `stackDistPx` CSS pixels, then delegates
 * downward/outward collision avoidance to `resolveLayout` with `upDir: 1`.
 */
export function layoutAllyStatusBadges(items, resolveLayout, options = {}) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const dpr = Number.isFinite(options.dpr) && options.dpr > 0 ? options.dpr : 1;
  const pxPerTile = Number.isFinite(options.pxPerTile) ? options.pxPerTile : 12;
  const stackDistPx = Number.isFinite(options.stackDistPx) ? options.stackDistPx : 18;
  const zoomCollapsePx = Number.isFinite(options.zoomCollapsePx) ? options.zoomCollapsePx : 10;
  const stackDistDev = stackDistPx * dpr;
  const zoomedOut = pxPerTile < zoomCollapsePx;

  const layoutInputs = new Array(items.length);
  const chosen = new Array(items.length);
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    let stacked = false;
    if (!zoomedOut && it.hasSecondary) {
      for (let j = 0; j < items.length; j++) {
        if (i === j) continue;
        const other = items[j];
        if (Math.hypot(it.agentX - other.agentX, it.agentY - other.agentY) < stackDistDev) {
          stacked = true;
          break;
        }
      }
    }
    const collapsed = Boolean(it.hasSecondary && (zoomedOut || stacked));
    const text = collapsed ? it.primaryText : it.fullText;
    const width = collapsed ? it.primaryW : it.fullW;
    chosen[i] = { text, width, collapsed };
    layoutInputs[i] = {
      id: it.id,
      anchorX: it.anchorX,
      anchorY: it.anchorY,
      width,
      height: it.height,
      priority: Number.isFinite(it.priority) ? it.priority : 0,
    };
  }

  const placed = resolveLayout(layoutInputs, {
    upDir: 1,
    padX: Number.isFinite(options.padX) ? options.padX : 2.5 * dpr,
    padY: Number.isFinite(options.padY) ? options.padY : 1.5 * dpr,
    minX: options.minX,
    maxX: options.maxX,
    minY: options.minY,
    maxY: options.maxY,
    obstacles: Array.isArray(options.obstacles) ? options.obstacles : [],
  });

  const out = new Array(items.length);
  for (let i = 0; i < items.length; i++) {
    const p = placed[i];
    const c = chosen[i];
    out[i] = {
      id: items[i].id,
      text: c.text,
      collapsed: c.collapsed,
      x: p.x,
      y: p.y,
      width: c.width,
      height: items[i].height,
      anchorX: p.anchorX,
      anchorY: p.anchorY,
      nudged: p.nudged,
    };
  }
  return out;
}

export function createRadar2D(deps) {
  const {
    EMPTY_DASH,
    FLASH_BURST_Z,
    LEGACY_FUSE_TICKS,
    MAP_H,
    MAP_W,
    PIP_DASH,
    POLICY_HZ,
    PRONE_MUZZLE_FLASH_Z,
    ROLE_GLYPH,
    RULE_HE_GRENADES,
    RULE_LEGACY_FLASH,
    RULE_LEGACY_LOADOUT,
    RULE_PAPER_WALLS,
    SIGHT_Z_STAND,
    TIGHT_SPREAD_RAD,
    TILE_THIN_COVER,
    TS_HE_WARN_TICKS,
    WEAPON_BARREL_M,
    WEAPON_SHORT,
    activeTracers,
    agentBoreZ,
    bakeStaticMap,
    boxesOverlap2D,
    brassCasings,
    buildVisibleNameplates,
    bulletTrails,
    canShowConcealTag,
    canvas,
    clamp,
    ctx,
    deadMarkers,
    flashShockwaves,
    floatingTexts,
    fogCanvas,
    fogCtx,
    formatAllyStatusBadges,
    getActiveKillEntries,
    getActivePulsedAgents,
    heExplosions,
    healParticles,
    hitSparks,
    humanState,
    impactRings,
    isPointVisibleToSquad,
    lowCoverOccludesZ,
    mapCanvas,
    muzzleFlashes,
    placePosturePill2D,
    placedBoxes2D,
    planQuietLabel,
    pushPlacedBox2D,
    replayState,
    resolveLabelTier,
    resolveNameplateLayout,
    scorchDecals,
    shakeState,
    shouldRenderGhost,
  } = deps;

  const beliefCanvases = {
    0: { canvas: null, ctx: null, lastKey: "" },
    1: { canvas: null, ctx: null, lastKey: "" },
  };
  const MAX_CALLOUT_OBSTACLES_2D = 192;
  const calloutObstacles2D = Array.from({ length: MAX_CALLOUT_OBSTACLES_2D }, () => ({ x0: 0, y0: 0, x1: 0, y1: 0 }));
  let calloutObstacleCount2D = 0;
  const MAX_PLACED_CALLOUTS_2D = 32;
  const placedCallouts2D = Array.from({ length: MAX_PLACED_CALLOUTS_2D }, () => ({ x0: 0, y0: 0, x1: 0, y1: 0 }));
  const calloutSortBuf2D = [];
  const calloutSlotScratch2D = { visible: false, x: 0, y: 0, x0: 0, y0: 0, x1: 0, y1: 0, nudged: false };
  const visibleDropsBuf2D = [];
  const dropKeepOutBuf2D = [];
  const dropTagLayoutBuf2D = [];
  const dropTagWidthCache2D = new Map();
  let dropTagWidthFontSz2D = -1;
  function measureDropTagWidth2D(label, fontPx) {
    if (dropTagWidthFontSz2D !== fontPx) {
      dropTagWidthCache2D.clear();
      dropTagWidthFontSz2D = fontPx;
    }
    const hit = dropTagWidthCache2D.get(label);
    if (hit !== undefined) return hit;
    ctx.font = `900 ${fontPx}px ui-monospace, monospace`;
    const mw = ctx.measureText(label).width;
    dropTagWidthCache2D.set(label, mw);
    return mw;
  }
  function pushCalloutObstacle2D(x0, y0, x1, y1) {
    if (calloutObstacleCount2D >= MAX_CALLOUT_OBSTACLES_2D) return;
    const b = calloutObstacles2D[calloutObstacleCount2D++];
    b.x0 = x0;
    b.y0 = y0;
    b.x1 = x1;
    b.y1 = y1;
  }
  function defaultCalloutPriority(ft) {
    if (ft && Number.isFinite(ft.priority)) return ft.priority;
    const t = ft && typeof ft.text === "string" ? ft.text : "";
    if (t === "TEAM KILL" || t === "BREACH!") return 1;
    if (t === "DINK!" || t === "BLOCK!") return 2;
    if (t.includes("FLANK") || t === "ELIMINATED") return 3;
    return 4;
  }

  function decodeBeliefB64(b64) {
    try {
      const bin = atob(b64);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    } catch (_) {
      return null;
    }
  }

  function drawBeliefHeatmaps2D(c, frame, effectiveHonestTeam, mapW, mapH, tile) {
    const grids = frame && frame.belief_grids;
    if (!grids || typeof grids !== "object") return;
    const metas = (frame && frame.belief_meta) || {};
    for (let obsTeam = 0; obsTeam <= 1; obsTeam++) {
      if (effectiveHonestTeam >= 0 && obsTeam !== effectiveHonestTeam) continue;
      const gKey = String(obsTeam);
      const grid = grids[gKey];
      if (!grid || !grid.data || !grid.cols || !grid.rows || !grid.cell_m) continue;
      const cols = grid.cols | 0;
      const rows = grid.rows | 0;
      if (cols <= 0 || rows <= 0) continue;
      const meta = metas[gKey] || {};
      const slot = beliefCanvases[obsTeam];
      const cacheKey = `${meta.tick ?? ""}|${cols}|${rows}|${grid.data}`;
      if (!slot.canvas || slot.canvas.width !== cols || slot.canvas.height !== rows) {
        slot.canvas = document.createElement("canvas");
        slot.canvas.width = cols;
        slot.canvas.height = rows;
        slot.ctx = slot.canvas.getContext("2d");
        slot.lastKey = "";
      }
      if (cacheKey !== slot.lastKey && slot.ctx) {
        const u8 = decodeBeliefB64(grid.data);
        if (!u8) {
          slot.lastKey = "";
          continue;
        }
        slot.lastKey = cacheKey;
        const img = slot.ctx.createImageData(cols, rows);
        const d = img.data;
        // obsTeam 0 (displayed Red) predicts enemy team 1 (displayed Blue) and vice versa.
        const cr = obsTeam === 0 ? 56 : 251;
        const cg = obsTeam === 0 ? 189 : 113;
        const cb = obsTeam === 0 ? 248 : 133;
        const n = Math.min(u8.length, cols * rows);
        for (let i = 0; i < n; i++) {
          const p = i * 4;
          d[p] = cr;
          d[p + 1] = cg;
          d[p + 2] = cb;
          // Fixed sqrt(p) scale from u8_sqrt_b64 (never per-frame max-normalized), capped ~0.38.
          d[p + 3] = Math.round(u8[i] * 0.38);
        }
        slot.ctx.putImageData(img, 0, 0);
      }
      if (slot.canvas) {
        const drawW = cols * Number(grid.cell_m) * tile;
        const drawH = rows * Number(grid.cell_m) * tile;
        c.save();
        c.beginPath();
        c.rect(0, 0, mapW * tile, mapH * tile);
        c.clip();
        c.imageSmoothingEnabled = true;
        c.drawImage(slot.canvas, 0, 0, drawW, drawH);
        c.restore();
      }
    }
  }

  function indexRawAgents(displayFrame) {
    const rawById = new Map();
    const rawAgents = displayFrame && Array.isArray(displayFrame.agents) ? displayFrame.agents : null;
    if (!rawAgents) return rawById;
    const limit = Number.isFinite(displayFrame.n_agents)
      ? Math.min(Math.max(0, Math.floor(displayFrame.n_agents)), rawAgents.length)
      : rawAgents.length;
    for (let i = 0; i < limit; i++) {
      const ra = rawAgents[i];
      if (!ra || ra.id === undefined || ra.id === null) continue;
      rawById.set(ra.id, ra);
    }
    return rawById;
  }

  function rawAgentFor(rawAgentById, ag) {
    if (ag && ag.id !== undefined && ag.id !== null && rawAgentById && rawAgentById.has(ag.id)) {
      const ra = rawAgentById.get(ag.id);
      if (ra && (ra.team === undefined || ag.team === undefined || ra.team === ag.team)) return ra;
    }
    return ag;
  }

  function finiteDefenseValue(rawAg, ag, key) {
    if (rawAg && Number.isFinite(rawAg[key])) return Math.max(0, rawAg[key]);
    if (ag && Number.isFinite(ag[key])) return Math.max(0, ag[key]);
    return 0;
  }

  function render2DCanvas(now, displayFrame, agents, blueAgents, redAgents, humanAgentId, isPiP) {
    const mapW = Number(deps.mapData && (deps.mapData.w ?? deps.mapData.width)) || MAP_W;
    const mapH = Number(deps.mapData && (deps.mapData.h ?? deps.mapData.height)) || MAP_H;
    const w = canvas.width;
    const h = canvas.height;
    const tile = w / mapW;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = "#070c14";
    ctx.fillRect(0, 0, w, h);

    ctx.save();
    if (!isPiP && !replayState.active && (shakeState.x2d !== 0 || shakeState.y2d !== 0)) {
      ctx.translate(shakeState.x2d, shakeState.y2d);
    }

    if (deps.mapData && deps.bakedMapVersion !== deps.mapData.map_version) {
      bakeStaticMap();
    }
    if (deps.mapData) {
      ctx.drawImage(mapCanvas, 0, 0);
    } else {
      ctx.fillStyle = "#080e18";
      ctx.fillRect(0, 0, w, h);
    }

    if (!displayFrame) {
      ctx.restore();
      return;
    }

    const fovDeg = displayFrame.fov_deg || 100;
    const visRange = displayFrame.vision_range || 200;
    const ruleFlags = displayFrame.rule_flags || 0;
    const isHumanLive = Boolean(humanState && humanState.active && !(replayState && replayState.active));
    const effectiveHonestTeam = isHumanLive ? 0 : (deps.viewMode === "blue" ? 1 : deps.viewMode === "red" ? 0 : -1);
    const honestObservers = deps.viewMode === "blue" ? blueAgents : deps.viewMode === "red" ? redAgents : null;
    const ghostObservers = effectiveHonestTeam === 1 ? blueAgents : effectiveHonestTeam === 0 ? redAgents : null;
    const isGhostEnemyVisible = (x, y, team, targetOrZ = null) => {
      if (!ghostObservers) return false;
      if (team === effectiveHonestTeam) return true;
      return isPointVisibleToSquad(x, y, ghostObservers, fovDeg, visRange, targetOrZ, Boolean(ruleFlags & RULE_LEGACY_FLASH));
    };
    const isVisibleInView = (x, y, team, targetOrZ = null) => {
      if (!honestObservers) return true;
      if ((deps.viewMode === "blue" && team === 1) || (deps.viewMode === "red" && team === 0)) return true;
      return isPointVisibleToSquad(x, y, honestObservers, fovDeg, visRange, targetOrZ, Boolean(ruleFlags & RULE_LEGACY_FLASH));
    };

    // 1. Paper Walls animated pulse on THIN_COVER
    if ((ruleFlags & RULE_PAPER_WALLS) && deps.mapData && deps.mapData.tiles) {
      const pulse = 0.25 + 0.25 * Math.sin(now * 0.008);
      ctx.fillStyle = `rgba(251, 146, 60, ${pulse.toFixed(3)})`;
      ctx.strokeStyle = `rgba(253, 186, 116, ${(pulse + 0.3).toFixed(3)})`;
      ctx.lineWidth = Math.max(1, deps.dpr * 0.8);
      const tiles = deps.mapData.tiles;
      for (let y = 0; y < mapH; y++) {
        for (let x = 0; x < mapW; x++) {
          if (tiles[y * mapW + x] === TILE_THIN_COVER) {
            ctx.fillRect(x * tile, y * tile, tile, tile);
            ctx.strokeRect(x * tile + 0.5, y * tile + 0.5, tile - 1, tile - 1);
          }
        }
      }
    }

    // ================ CRISP PiP TACTICAL RADAR MODE (210x210 MINIMAP) ================
    if (isPiP) {
      // Clean Site A/B circles + simple letter + armed pulse
      drawSitePiP(ctx, displayFrame.site_a, "A", displayFrame.site_a_prog || 0,
        displayFrame.armed_site === 1, displayFrame.defuse_prog || 0, tile, now);
      drawSitePiP(ctx, displayFrame.site_b, "B", displayFrame.site_b_prog || 0,
        displayFrame.armed_site === 2, displayFrame.defuse_prog || 0, tile, now);

      // Subtle vision cones (0.08 alpha)
      const coneObservers = deps.viewMode === "blue" ? blueAgents : deps.viewMode === "red" ? redAgents : agents;
      for (let i = 0; i < coneObservers.length; i++) {
        const ag = coneObservers[i];
        if (!ag.alive || !ag.rays || ag.rays.length < 2) continue;
        drawVisionConePiP(ctx, ag, tile);
      }

      // Compact X KIA markers
      if (replayState.active) {
        for (let i = 0; i < agents.length; i++) {
          const ag = agents[i];
          if (!ag.alive) drawKiaPiP(ctx, ag.x, ag.y, ag.team, tile);
        }
      } else {
        for (const dm of deadMarkers.values()) {
          drawKiaPiP(ctx, dm.x, dm.y, dm.team, tile);
        }
      }

      // Thin 1.5px tracers
      const pipTracers = replayState.active ? (displayFrame.tracers || []) : activeTracers;
      ctx.save();
      ctx.lineWidth = Math.max(1.2, 1.5 * deps.dpr);
      ctx.lineCap = "round";
      for (let i = 0; i < pipTracers.length; i++) {
        const tr = pipTracers[i];
        let alphaTr = 0.88;
        if (!replayState.active) {
          const p = (now - tr.born) / tr.dur;
          if (p >= 1) continue;
          alphaTr = clamp(1 - p, 0, 1) * 0.92;
        }
        if (!isVisibleInView(tr.x0, tr.y0, tr.team, PRONE_MUZZLE_FLASH_Z) && !isVisibleInView(tr.x1, tr.y1, tr.team, SIGHT_Z_STAND)) continue;
        const wCls = tr.weapon ?? 1;
        if (isKnifeTracer(tr)) continue; // a knife slash is a 2 m crescent: too small for the minimap
        ctx.strokeStyle = wCls === 2
          ? `rgba(125, 211, 252, ${alphaTr.toFixed(2)})`
          : wCls === 0
            ? `rgba(251, 146, 60, ${alphaTr.toFixed(2)})`
            : `rgba(253, 224, 71, ${alphaTr.toFixed(2)})`;
        ctx.beginPath();
        ctx.moveTo(tr.x0 * tile, tr.y0 * tile);
        ctx.lineTo(tr.x1 * tile, tr.y1 * tile);
        ctx.stroke();
      }
      ctx.restore();

      // Honest Fog-of-War
      if (honestObservers) {
        drawFogOfWar(ctx, fogCtx, fogCanvas, honestObservers, tile);
      }

      // Clean translucent smokes
      const smokes = displayFrame.smokes || [];
      for (let i = 0; i < smokes.length; i++) {
        drawSmokePiP(ctx, smokes[i], tile);
      }

      // Coarse JEPA belief heatmap + soft uncertainty rings / hollow dashed MEM diamonds
      if (deps.showGhosts) {
        drawBeliefHeatmaps2D(ctx, displayFrame, effectiveHonestTeam, mapW, mapH, tile);
        if (displayFrame.ghosts && displayFrame.ghosts.length > 0) {
          for (let i = 0; i < displayFrame.ghosts.length; i++) {
            const gh = displayFrame.ghosts[i];
            if (!shouldRenderGhost(gh, agents, { isVisibleInView: isGhostEnemyVisible })) continue;
            drawBeliefGhostPiP(ctx, gh, tile);
          }
        }
      }

      // Oversized crisp operator dots
      const opRad = Math.max(4.2 * deps.dpr, tile * 1.15);
      for (let i = 0; i < agents.length; i++) {
        const ag = agents[i];
        if (!ag.alive) continue;
        if (!isVisibleInView(ag.x, ag.y, ag.team, ag)) continue;
        const isGold = (humanState.active && ag.id === humanAgentId) || (deps.followAgentId !== null && ag.id === deps.followAgentId);
        drawOperatorPiP(ctx, ag, opRad, isGold, tile);
      }

      // 2.5D Viewport Framing Rect
      if (deps.diorama && typeof deps.diorama.getCameraBounds === "function") {
        try {
          const b = deps.diorama.getCameraBounds();
          if (b) {
            const zoom = b.zoom ?? 1.0;
            const minX = b.minX ?? b.x0 ?? 0;
            const maxX = b.maxX ?? b.x1 ?? mapW;
            const minY = b.minY ?? b.minZ ?? b.y0 ?? 0;
            const maxY = b.maxY ?? b.maxZ ?? b.y1 ?? mapH;
            const cx = (minX + maxX) * 0.5;
            const cy = (minY + maxY) * 0.5;
            const isPanned = Math.hypot(cx - mapW * 0.5, cy - mapH * 0.5) > 1.2;
            const isFollowing = deps.followAgentId !== null || (b.followAgentId !== null && b.followAgentId !== undefined);
            const rx0 = clamp(minX, 0.2, mapW - 0.2) * tile;
            const ry0 = clamp(minY, 0.2, mapH - 0.2) * tile;
            const rx1 = clamp(maxX, 0.2, mapW - 0.2) * tile;
            const ry1 = clamp(maxY, 0.2, mapH - 0.2) * tile;
            const rw = rx1 - rx0;
            const rh = ry1 - ry0;
            if ((zoom > 1.04 || isPanned || isFollowing || rw < w - 4 * deps.dpr || rh < h - 4 * deps.dpr) && rw > 2 && rh > 2) {
              ctx.save();
              // 4 subtle exterior dim strips so active camera region pops clearly on PiP
              ctx.fillStyle = "rgba(4, 7, 13, 0.34)";
              if (ry0 > 0) ctx.fillRect(0, 0, w, ry0);
              if (ry1 < h) ctx.fillRect(0, ry1, w, h - ry1);
              if (rx0 > 0) ctx.fillRect(0, ry0, rx0, rh);
              if (rx1 < w) ctx.fillRect(rx1, ry0, w - rx1, rh);

              // Subtle interior tint + crisp dashed inner frame (zero per-frame dash allocs)
              ctx.fillStyle = "rgba(125, 211, 252, 0.05)";
              ctx.fillRect(rx0, ry0, rw, rh);
              ctx.strokeStyle = "rgba(125, 211, 252, 0.62)";
              ctx.lineWidth = Math.max(1.0, deps.dpr * 1.0);
              PIP_DASH[0] = 4 * deps.dpr;
              PIP_DASH[1] = 3 * deps.dpr;
              ctx.setLineDash(PIP_DASH);
              ctx.strokeRect(rx0, ry0, rw, rh);
              ctx.setLineDash(EMPTY_DASH);

              // 4 bold solid corner L-brackets
              const len = clamp(Math.min(rw, rh) * 0.22, 5 * deps.dpr, 11 * deps.dpr);
              ctx.strokeStyle = isFollowing ? "#fde047" : "#bae6fd";
              ctx.lineWidth = Math.max(1.6, deps.dpr * 1.6);
              ctx.lineCap = "square";
              ctx.beginPath();
              ctx.moveTo(rx0, ry0 + len); ctx.lineTo(rx0, ry0); ctx.lineTo(rx0 + len, ry0);
              ctx.moveTo(rx1 - len, ry0); ctx.lineTo(rx1, ry0); ctx.lineTo(rx1, ry0 + len);
              ctx.moveTo(rx1, ry1 - len); ctx.lineTo(rx1, ry1); ctx.lineTo(rx1 - len, ry1);
              ctx.moveTo(rx0 + len, ry1); ctx.lineTo(rx0, ry1); ctx.lineTo(rx0, ry1 - len);
              ctx.stroke();

              // Compact dark-backed zoom pill when zoomed in (> 1.04x)
              if (zoom > 1.04) {
                const zTxt = `${zoom.toFixed(1)}×`;
                const zFont = Math.max(8, Math.round(8.5 * deps.dpr));
                ctx.font = `800 ${zFont}px ui-monospace, monospace`;
                const zW = ctx.measureText(zTxt).width + 7 * deps.dpr;
                const zH = zFont + 4 * deps.dpr;
                const closeZoneX = w - 28 * deps.dpr;
                const closeZoneY = 28 * deps.dpr;
                const badgeZoneX = 52 * deps.dpr;
                const badgeZoneY = h - 24 * deps.dpr;
                let zx = clamp(rx0 + 2 * deps.dpr, 3 * deps.dpr, w - zW - 3 * deps.dpr);
                let zy = clamp(ry0 + 2 * deps.dpr, 3 * deps.dpr, h - zH - 3 * deps.dpr);
                if (zx + zW > closeZoneX && zy < closeZoneY) {
                  if (closeZoneX - zW - 3 * deps.dpr >= 3 * deps.dpr) {
                    zx = closeZoneX - zW - 3 * deps.dpr;
                  } else {
                    zy = closeZoneY + 2 * deps.dpr;
                  }
                }
                if (zx < badgeZoneX && zy + zH > badgeZoneY) {
                  zy = Math.max(3 * deps.dpr, badgeZoneY - zH - 2 * deps.dpr);
                }
                ctx.fillStyle = "rgba(6, 10, 18, 0.88)";
                ctx.fillRect(zx, zy, zW, zH);
                ctx.strokeStyle = isFollowing ? "rgba(253, 224, 71, 0.72)" : "rgba(186, 230, 253, 0.58)";
                ctx.lineWidth = Math.max(0.9, deps.dpr * 0.9);
                ctx.strokeRect(zx, zy, zW, zH);
                ctx.fillStyle = isFollowing ? "#fde047" : "#e0f2fe";
                ctx.textAlign = "center";
                ctx.textBaseline = "middle";
                ctx.fillText(zTxt, zx + zW * 0.5, zy + zH * 0.52);
              }
              ctx.restore();
            }
          }
        } catch (_) {}
      }

      ctx.restore();
      return;
    }

    // ================ FULL 2D TACTICAL ARENA MODE ================
    // 2. Glowing Sites A & B with radial Arm/Defuse Progress Rings & Armed Fuse Countdown
    // Absent plant_fuse_ticks indicates a pre-#115 recording that ran on the legacy 240t fuse.
    const frameFuseTotal = (Number.isFinite(displayFrame.plant_fuse_ticks) && displayFrame.plant_fuse_ticks > 0)
      ? displayFrame.plant_fuse_ticks
      : LEGACY_FUSE_TICKS;
    drawSite(ctx, displayFrame.site_a, "A", displayFrame.site_a_prog || 0,
      displayFrame.armed_site === 1, displayFrame.defuse_prog || 0,
      displayFrame.fuse_remaining || 0, tile, now, frameFuseTotal);
    drawSite(ctx, displayFrame.site_b, "B", displayFrame.site_b_prog || 0,
      displayFrame.armed_site === 2, displayFrame.defuse_prog || 0,
      displayFrame.fuse_remaining || 0, tile, now, frameFuseTotal);

    // Pre-compute the armed bomb fuse pill box once so dropped-weapon tags,
    // posture pills, nameplates, K3 badges, and floating callouts all dodge it,
    // and paint the pill itself in the late high-priority HUD pass (step 13d).
    const armedSiteArr = displayFrame.armed_site === 1
      ? displayFrame.site_a
      : (displayFrame.armed_site === 2 ? displayFrame.site_b : null);
    const fusePillBox = (!isPiP && armedSiteArr)
      ? computeSiteFusePillBox2D({
          siteArr: armedSiteArr,
          fuseRem: displayFrame.fuse_remaining || 0,
          fuseTotal: frameFuseTotal,
          tile,
          dpr: deps.dpr,
          policyHz: POLICY_HZ,
          canvasW: w,
          canvasH: h,
          measureWidth: (txt, fontPx) => {
            ctx.save();
            ctx.font = `900 ${fontPx}px ui-monospace, monospace`;
            const mw = ctx.measureText(txt).width;
            ctx.restore();
            return mw;
          },
        })
      : null;
    const fuseKeepOut = fusePillBox ? [fusePillBox] : null;

    // 3. Persistent Wall Scorch Decals & Brass Shell Casings (live only)
    if (!replayState.active) {
      for (let i = 0; i < scorchDecals.length; i++) {
        const sc = scorchDecals[i];
        const sx = sc.x * tile;
        const sy = sc.y * tile;
        const sr = sc.r * tile;
        ctx.save();
        ctx.fillStyle = sc.kind === 2 ? "rgba(28, 16, 8, 0.55)" : "rgba(4, 7, 13, 0.72)";
        ctx.beginPath();
        ctx.arc(sx, sy, sr, 0, Math.PI * 2);
        ctx.fill();
        const age = now - sc.born;
        if (age < 550) {
          const ember = (1 - age / 550) * 0.7;
          ctx.strokeStyle = sc.kind === 5
            ? `rgba(125, 211, 252, ${ember.toFixed(3)})`
            : `rgba(251, 146, 60, ${ember.toFixed(3)})`;
          ctx.lineWidth = Math.max(1, deps.dpr * 1.1);
          ctx.beginPath();
          ctx.arc(sx, sy, sr * 0.78, 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.restore();
      }

      for (let i = brassCasings.length - 1; i >= 0; i--) {
        const bc = brassCasings[i];
        const p = (now - bc.born) / bc.dur;
        if (p >= 1) { brassCasings.splice(i, 1); continue; }
        bc.x += bc.vx;
        bc.y += bc.vy;
        bc.vx *= 0.84;
        bc.vy *= 0.84;
        bc.ang += bc.vang;
        bc.vang *= 0.86;
        const alphaFade = p < 0.65 ? 0.9 : (1 - p) / 0.35 * 0.9;
        const bx = bc.x * tile;
        const by = bc.y * tile;
        ctx.save();
        ctx.translate(bx, by);
        ctx.rotate(bc.ang);
        ctx.globalAlpha = clamp(alphaFade, 0, 1);
        if (bc.weapon === 0) {
          // Shotgun red hull + golden brass base
          const cl = Math.max(3.6, tile * 0.24);
          const cw = Math.max(1.8, tile * 0.11);
          ctx.fillStyle = "#dc2626";
          ctx.fillRect(-cl * 0.5, -cw * 0.5, cl * 0.68, cw);
          ctx.fillStyle = "#fbbf24";
          ctx.fillRect(cl * 0.18, -cw * 0.5, cl * 0.32, cw);
        } else {
          // Golden brass rifle casing
          const cl = Math.max(2.2, tile * (bc.weapon === 2 ? 0.24 : bc.weapon === 3 ? 0.13 : 0.19));
          const cw = Math.max(1.2, tile * 0.08);
          ctx.fillStyle = "#fcd34d";
          ctx.fillRect(-cl * 0.5, -cw * 0.5, cl, cw);
        }
        ctx.restore();
      }
    }

    // 4. Real-Time Raycasted Vision Cones (24-ray polygon per alive operator)
    const coneObservers = deps.viewMode === "blue" ? blueAgents : deps.viewMode === "red" ? redAgents : agents;
    for (let i = 0; i < coneObservers.length; i++) {
      const ag = coneObservers[i];
      if (!ag.alive || !ag.rays || ag.rays.length < 2) continue;
      drawVisionCone(ctx, ag, visRange, tile, deps.viewMode === "xray");
    }

    // 5. Downed Operator Silhouettes + Tactical X
    if (replayState.active) {
      for (let i = 0; i < agents.length; i++) {
        const ag = agents[i];
        if (!ag.alive) {
          drawDownedOperator(ctx, {
            x: ag.x, y: ag.y, aim: ag.aim || 0,
            team: ag.team, role: ag.role ?? 1, weapon: ag.weapon ?? ag.role ?? 1,
          }, tile);
        }
      }
    } else {
      for (const dm of deadMarkers.values()) {
        drawDownedOperator(ctx, dm, tile);
      }
    }

    // 6a. Dropped Floor Weapons (scavengable SG / AR / DMR with subtle amber shimmer)
    // Filter visible alive operators ONCE so drop-tag suppression never leaks FOW presence.
    const rawAgentById = indexRawAgents(displayFrame);
    const drops = displayFrame.drops || [];
    let visibleAliveOpsForDrops = null;
    if (drops.length > 0) {
      visibleAliveOpsForDrops = [];
      for (let i = 0; i < agents.length; i++) {
        const ag = agents[i];
        if (!ag || !ag.alive || ag.downed) continue;
        if (!isVisibleInView(ag.x, ag.y, ag.team, ag)) continue;
        visibleAliveOpsForDrops.push(ag);
      }
    }
    const dropHumanId = (!replayState.active && humanState.active) ? humanAgentId : null;
    visibleDropsBuf2D.length = 0;
    for (let i = 0; i < drops.length; i++) {
      const dr = drops[i];
      if (!dr || !Number.isFinite(dr.x) || !Number.isFinite(dr.y)) continue;
      if (!honestObservers || isPointVisibleToSquad(dr.x, dr.y, honestObservers, fovDeg, visRange)) {
        drawDroppedWeapon(ctx, dr, tile, now);
        visibleDropsBuf2D.push(dr);
      }
    }

    // 6b. Active Buddy Field-Heal Tethers (emerald medical beam + rising + particles)
    const agentById = new Map();
    for (let i = 0; i < agents.length; i++) agentById.set(agents[i].id, agents[i]);
    for (let i = 0; i < agents.length; i++) {
      const healer = agents[i];
      if (!healer.alive || (healer.healing_target ?? -1) < 0) continue;
      const target = agentById.get(healer.healing_target);
      if (!target || !target.alive) continue;
      if (!isVisibleInView(healer.x, healer.y, healer.team, healer) && !isVisibleInView(target.x, target.y, target.team, target)) continue;
      drawHealTether(ctx, healer, target, tile, now);
      if (!replayState.active && Math.random() < 0.22) {
        healParticles.push({
          x: target.x + (Math.random() - 0.5) * 0.9,
          y: target.y + (Math.random() - 0.5) * 0.6,
          vx: (Math.random() - 0.5) * 0.012,
          vy: -0.025 - Math.random() * 0.02,
          born: now,
          dur: 680 + Math.random() * 240,
        });
        if (healParticles.length > 60) healParticles.shift();
      }
    }

    // 7. Directional Muzzle-Flash Floor Illumination (live only)
    if (!replayState.active) {
      for (let i = muzzleFlashes.length - 1; i >= 0; i--) {
        const mf = muzzleFlashes[i];
        const p = Math.max(0, (now - mf.born) / mf.dur);
        if (p >= 1) { muzzleFlashes.splice(i, 1); continue; }
        if (!isVisibleInView(mf.x, mf.y, mf.team, PRONE_MUZZLE_FLASH_Z)) continue;
        const bm = WEAPON_BARREL_M[mf.weapon] ?? 0.96;
        const fx = (mf.x + Math.cos(mf.aim) * (bm + 0.35)) * tile;
        const fy = (mf.y + Math.sin(mf.aim) * (bm + 0.35)) * tile;
        const glowR = tile * (mf.weapon === 0 ? 4.4 : mf.weapon === 2 ? 3.8 : mf.weapon === 3 ? 2.0 : 3.0);
        const fade = 1 - p;
        const glowCol = mf.weapon === 2
          ? `rgba(125, 211, 252, ${(0.28 * fade).toFixed(3)})`
          : mf.weapon === 0
            ? `rgba(251, 146, 60, ${(0.38 * fade).toFixed(3)})`
            : `rgba(251, 191, 36, ${(0.28 * fade).toFixed(3)})`;
        ctx.save();
        const lg = ctx.createRadialGradient(fx, fy, 0, fx, fy, glowR);
        lg.addColorStop(0, glowCol);
        lg.addColorStop(1, "rgba(251, 191, 36, 0)");
        ctx.fillStyle = lg;
        ctx.beginPath();
        ctx.arc(fx, fy, glowR, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    }

    // 8. Tactical Operators (Red Attack vs Blue Defend) with Weapon Silhouettes, Spread Wedge & Reload Arc
    // Reuse rawAgentById so armor/shield bars and nameplate clearance never flicker on alpha overshoot.
    const opKeepOutAll = [];
    const visibleOpsForStep8 = [];
    calloutObstacleCount2D = 0;
    for (let i = 0; i < agents.length; i++) {
      const ag = agents[i];
      if (!ag.alive) continue;
      if (!isVisibleInView(ag.x, ag.y, ag.team, ag)) continue;
      const rawAg = rawAgentFor(rawAgentById, ag);
      const isHum = !replayState.active && humanState.active && ag.id === humanAgentId;
      visibleOpsForStep8.push({ ag, rawAg, isHum });
      if (!ag.downed) {
        const hm = computeOperatorHudMetrics(ag, rawAg, tile, deps.dpr, isHum, w, h);
        opKeepOutAll.push({ agentId: ag.id, x0: hm.x0, y0: hm.y0, x1: hm.x1, y1: hm.y1 });
        pushCalloutObstacle2D(hm.x0, hm.y0, hm.x1, hm.y1);
      }
    }
    deps.postureBoxes2DCount = 0;
    for (let i = 0; i < visibleOpsForStep8.length; i++) {
      const { ag, rawAg, isHum } = visibleOpsForStep8[i];
      const pillKeepOut = fuseKeepOut ? fuseKeepOut.slice() : [];
      for (let j = 0; j < opKeepOutAll.length; j++) {
        if (opKeepOutAll[j].agentId !== ag.id) pillKeepOut.push(opKeepOutAll[j]);
      }
      drawOperator(ctx, ag, isHum, tile, now, deps.followAgentId !== null && ag.id === deps.followAgentId, ruleFlags, rawAg, pillKeepOut, w, h);
    }

    // 9. Incandescent Supersonic Hitscan Tracers
    const isTracerVisible2D = (tr) => {
      if (!isKnifeTracer(tr)) {
        return (
          isVisibleInView(tr.x0, tr.y0, tr.team, PRONE_MUZZLE_FLASH_Z) ||
          isVisibleInView(tr.x1, tr.y1, tr.team, SIGHT_Z_STAND)
        );
      }
      // Knife slashes never set prone_reveal_ticks: resolve attacker & (if hit) victim posture
      // so a hidden prone enemy swinging behind LOW_COVER stays hidden in 2D Honest View.
      let attAg = Number.isInteger(tr.owner) ? agentById.get(tr.owner) || null : null;
      if (!attAg) {
        let bestAttD2 = 1.25 * 1.25;
        for (let k = 0; k < agents.length; k++) {
          const ag = agents[k];
          if (!ag || !ag.alive || ag.team !== tr.team) continue;
          const dx = ag.x - tr.x0;
          const dy = ag.y - tr.y0;
          const d2 = dx * dx + dy * dy;
          if (d2 <= bestAttD2) { bestAttD2 = d2; attAg = ag; }
        }
      }
      if (isVisibleInView(tr.x0, tr.y0, tr.team, attAg || SIGHT_Z_STAND)) return true;
      const hk = tr.hit_kind || 0;
      if (hk !== 9 && hk !== 10 && hk !== 7) return false;
      let vicAg = null;
      let bestVicD2 = 0.75 * 0.75;
      for (let k = 0; k < agents.length; k++) {
        const ag = agents[k];
        if (!ag || ag.team === tr.team) continue;
        const dx = ag.x - tr.x1;
        const dy = ag.y - tr.y1;
        const d2 = dx * dx + dy * dy;
        if (d2 <= bestVicD2) { bestVicD2 = d2; vicAg = ag; }
      }
      return isVisibleInView(tr.x1, tr.y1, 1 - tr.team, vicAg || attAg || SIGHT_Z_STAND);
    };
    if (replayState.active) {
      const fTracers = displayFrame.tracers || [];
      for (let i = 0; i < fTracers.length; i++) {
        const tr = fTracers[i];
        if (!isTracerVisible2D(tr)) continue;
        drawSupersonicTracer(ctx, tr, isKnifeTracer(tr) ? 0.45 : 0.22, tile); // a frozen slash shows its whole arc
      }
    } else {
      for (let i = activeTracers.length - 1; i >= 0; i--) {
        const tr = activeTracers[i];
        const p = (now - tr.born) / tr.dur;
        if (p >= 1) { activeTracers.splice(i, 1); continue; }
        if (!isTracerVisible2D(tr)) continue;
        drawSupersonicTracer(ctx, tr, p, tile);
      }
    }

    // Legacy slow-bullet trails (backward compatibility if bullets array is non-empty)
    const bullets = displayFrame.bullets || [];
    for (let i = 0; i < bullets.length; i++) {
      const b = bullets[i];
      if (!isVisibleInView(b.x, b.y, b.team)) continue;
      const tr = !replayState.active ? bulletTrails.get(b.id) : null;
      const bx = b.x * tile;
      const by = b.y * tile;
      ctx.save();
      if (tr && tr.length >= 2) {
        const p0 = tr[0];
        const grad = ctx.createLinearGradient(p0.x * tile, p0.y * tile, bx, by);
        const col = b.team === 1 ? "56,189,248" : "251,113,133";
        grad.addColorStop(0, `rgba(${col}, 0)`);
        grad.addColorStop(1, "rgba(254, 240, 138, 0.95)");
        ctx.strokeStyle = grad;
        ctx.lineWidth = Math.max(1.8, tile * 0.18);
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(p0.x * tile, p0.y * tile);
        for (let k = 1; k < tr.length; k++) ctx.lineTo(tr[k].x * tile, tr[k].y * tile);
        ctx.stroke();
      }
      ctx.fillStyle = "#fef9c3";
      ctx.beginPath();
      ctx.arc(bx, by, Math.max(1.8, tile * 0.14), 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // 10. Jagged 2-Frame Muzzle-Flash Cones, Crimson Impact Rings, Heal Particles & Sparks (live only)
    if (!replayState.active) {
      for (let i = 0; i < muzzleFlashes.length; i++) {
        const mf = muzzleFlashes[i];
        const p = (now - mf.born) / mf.dur;
        if (p >= 1) continue;
        if (!isVisibleInView(mf.x, mf.y, mf.team, PRONE_MUZZLE_FLASH_Z)) continue;
        drawMuzzleFlashCone(ctx, mf, p, tile);
      }

      for (let i = impactRings.length - 1; i >= 0; i--) {
        const ir = impactRings[i];
        const p = Math.max(0, (now - ir.born) / ir.dur);
        if (p >= 1) { impactRings.splice(i, 1); continue; }
        const ease = 1 - Math.pow(1 - p, 2);
        const ix = ir.x * tile;
        const iy = ir.y * tile;
        const maxR = tile * (ir.flank ? 1.55 : ir.shield ? 1.35 : ir.silver ? 1.25 : 0.95);
        const curR = tile * 0.22 + maxR * ease;
        ctx.save();
        ctx.strokeStyle = ir.shield
          ? `rgba(56, 189, 248, ${((1 - p) * 0.96).toFixed(3)})`
          : ir.silver
            ? `rgba(226, 232, 240, ${((1 - p) * 0.95).toFixed(3)})`
            : `rgba(239, 68, 68, ${((1 - p) * 0.92).toFixed(3)})`;
        ctx.lineWidth = Math.max(1.8, deps.dpr * (ir.flank ? 2.6 : ir.shield ? 2.4 : ir.silver ? 2.2 : 1.8));
        ctx.beginPath();
        ctx.arc(ix, iy, curR, 0, Math.PI * 2);
        ctx.stroke();
        if (ir.flank) {
          ctx.strokeStyle = `rgba(251, 191, 36, ${((1 - p) * 0.85).toFixed(3)})`;
          ctx.lineWidth = Math.max(1.4, deps.dpr * 1.6);
          ctx.beginPath();
          ctx.arc(ix, iy, curR * 1.25, 0, Math.PI * 2);
          ctx.stroke();
        } else if (ir.shield) {
          ctx.strokeStyle = `rgba(253, 224, 71, ${((1 - p) * 0.84).toFixed(3)})`;
          ctx.lineWidth = Math.max(1.3, deps.dpr * 1.45);
          ctx.beginPath();
          ctx.arc(ix, iy, curR * 1.28, 0, Math.PI * 2);
          ctx.stroke();
        } else if (ir.silver) {
          ctx.strokeStyle = `rgba(125, 211, 252, ${((1 - p) * 0.78).toFixed(3)})`;
          ctx.lineWidth = Math.max(1.2, deps.dpr * 1.3);
          ctx.beginPath();
          ctx.arc(ix, iy, curR * 1.32, 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.restore();
      }

      // 10b. Floating Emerald '+' Heal Particles
      for (let i = healParticles.length - 1; i >= 0; i--) {
        const hpP = healParticles[i];
        const p = (now - hpP.born) / hpP.dur;
        if (p >= 1) { healParticles.splice(i, 1); continue; }
        hpP.x += hpP.vx;
        hpP.y += hpP.vy;
        const hx = hpP.x * tile;
        const hy = hpP.y * tile;
        const hs = Math.max(3.2, tile * 0.28);
        ctx.save();
        ctx.globalAlpha = clamp((1 - p) * 0.95, 0, 1);
        ctx.strokeStyle = "#34d399";
        ctx.lineWidth = Math.max(1.6, deps.dpr * 1.7);
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(hx - hs, hy); ctx.lineTo(hx + hs, hy);
        ctx.moveTo(hx, hy - hs); ctx.lineTo(hx, hy + hs);
        ctx.stroke();
        ctx.restore();
      }
    }

    // 10c. Active Bouncing Flashbang Canisters
    const flashes = displayFrame.flashes || [];
    for (let i = 0; i < flashes.length; i++) {
      const fl = flashes[i];
      if (fl.popped) continue;
      if (!isVisibleInView(fl.x, fl.y, fl.team, FLASH_BURST_Z)) continue;
      drawFlashCanister(ctx, fl, tile, now);
    }

    if (!replayState.active) {
      for (let i = hitSparks.length - 1; i >= 0; i--) {
        const sp = hitSparks[i];
        const p = (now - sp.born) / sp.dur;
        if (p >= 1) { hitSparks.splice(i, 1); continue; }
        sp.x += sp.vx;
        sp.y += sp.vy;
        sp.vx *= 0.88;
        sp.vy *= 0.88;
        const sx = sp.x * tile;
        const sy = sp.y * tile;
        ctx.save();
        ctx.globalAlpha = clamp(1 - p, 0, 1);
        if (sp.shape === "spark" || sp.shape === "splinter") {
          const ang = Math.atan2(sp.vy, sp.vx);
          const sl = sp.len * tile * (1 - p * 0.35);
          ctx.strokeStyle = sp.color;
          ctx.lineWidth = Math.max(1.4, deps.dpr * (sp.shape === "splinter" ? 1.8 : 1.35));
          ctx.lineCap = "round";
          ctx.beginPath();
          ctx.moveTo(sx - Math.cos(ang) * sl, sy - Math.sin(ang) * sl);
          ctx.lineTo(sx + Math.cos(ang) * sl * 0.4, sy + Math.sin(ang) * sl * 0.4);
          ctx.stroke();
        } else {
          ctx.fillStyle = sp.color;
          const sz = Math.max(2, deps.dpr * 1.9);
          ctx.fillRect(sx - sz * 0.5, sy - sz * 0.5, sz, sz);
        }
        ctx.restore();
      }
    }

    // 11. Honest Fog-of-War Darkening Overlay (Blue Honest / Red Honest)
    if (honestObservers) {
      drawFogOfWar(ctx, fogCtx, fogCanvas, honestObservers, tile);
    }

    // 10. Volumetric Drifting Smoke Clouds (rendered over fog so smokes visually occlude!)
    const smokes = displayFrame.smokes || [];
    for (let i = 0; i < smokes.length; i++) {
      drawVolumetricSmoke(ctx, smokes[i], tile, now);
    }

    // 10b. Blinding Radial Flashbang Whiteout Shockwaves & HE Frag Blasts (live only)
    if (!replayState.active) {
      for (let i = flashShockwaves.length - 1; i >= 0; i--) {
        const sw = flashShockwaves[i];
        const p = Math.max(0, (now - sw.born) / sw.dur);
        if (p >= 1) { flashShockwaves.splice(i, 1); continue; }
        drawFlashShockwave(ctx, sw, p, tile);
      }
      for (let i = heExplosions.length - 1; i >= 0; i--) {
        const ex = heExplosions[i];
        const p = Math.max(0, (now - ex.born) / ex.dur);
        if (p >= 1) { heExplosions.splice(i, 1); continue; }
        drawHeExplosion(ctx, ex, p, tile);
      }
    }

    // 11. Pulsing Acoustic Sound Rings (visible through walls & fog!)
    const sounds = deps.showSoundRings ? (displayFrame.sounds || []) : [];
    for (let i = 0; i < sounds.length; i++) {
      drawSoundRing(ctx, sounds[i], tile, now);
    }

    // 12. Tactical Squad Pings
    const pings = displayFrame.pings || [];
    for (let i = 0; i < pings.length; i++) {
      const pg = pings[i];
      if (deps.viewMode === "blue" && pg.team !== 1) continue;
      if (deps.viewMode === "red" && pg.team !== 0) continue;
      drawPing(ctx, pg, tile, now);
    }

    // 13. JEPA Belief Heatmap + Uncertainty Rings & Independent Memory Markers
    if (deps.showGhosts) {
      drawBeliefHeatmaps2D(ctx, displayFrame, effectiveHonestTeam, mapW, mapH, tile);
      if (displayFrame.ghosts && displayFrame.ghosts.length > 0) {
        for (let i = 0; i < displayFrame.ghosts.length; i++) {
          const gh = displayFrame.ghosts[i];
          if (!shouldRenderGhost(gh, agents, { isVisibleInView: isGhostEnemyVisible })) continue;
          drawBeliefGhost(ctx, gh, tile, now);
        }
      }
    }

    // 13a. Team Communication Overlays (K2 shared contacts w/ age ring, K8 map callout icons)
    if (!isPiP && displayFrame.comms && displayFrame.comms.enabled) {
      drawTeamComms2D(ctx, displayFrame, tile, now);
    }

    // 13b. Unified Operator Call-Sign Nameplates + Radio Status Tags (Honest-View & Fog-Gated)
    deps.placedBoxCount2D = 0;
    if (!isPiP && (deps.showNameplates || deps.showRadio)) {
      deps.last2DNameplateCount = drawNameplatesAndRadio2D(
        ctx,
        displayFrame,
        agents,
        tile,
        w,
        h,
        now,
        isVisibleInView,
        humanAgentId,
        rawAgentById,
        fusePillBox
      );
    } else if (!isPiP) {
      deps.last2DNameplateCount = 0;
    }

    // 13c. K3 Ally Status Badges (collision-avoidant against operator dots, callsigns, and each other)
    if (!isPiP && displayFrame.comms && displayFrame.comms.enabled) {
      drawAllyStatusBadges2D(ctx, displayFrame, agents, tile, w, h, isVisibleInView, rawAgentById, fusePillBox, humanAgentId);
    }

    // 13e. Dropped-Weapon Micro-Tags (collision-free vs operators, nameplates incl. dead callsigns, K3 badges, posture pills, fuse pill, site letters, smoke & each other)
    if (!isPiP && visibleDropsBuf2D.length > 0) {
      drawDroppedWeaponTags2D(
        ctx,
        visibleDropsBuf2D,
        visibleAliveOpsForDrops,
        displayFrame.smokes,
        displayFrame,
        fusePillBox,
        tile,
        w,
        h,
        rawAgentById,
        dropHumanId
      );
    }

    // 13d. Armed Bomb Fuse Countdown Pill (late high-priority HUD pass above operators/drops/smoke/fog)
    if (!isPiP && fusePillBox) {
      pushPlacedBox2D(fusePillBox.x0, fusePillBox.y0, fusePillBox.x1, fusePillBox.y1);
      drawSiteFusePill2D(ctx, fusePillBox, deps.dpr);
    }

    // 14. Dramatic Floating Callouts (live only; priority-sorted, collision-free vs operators/pills/nameplates/each other, hard-dropped past maxDriftPx)
    if (!replayState.active && !isPiP) {
      // Register posture pills (un-padded to match resolveNameplateLayout) and Step 13b/13c/13d placed boxes
      const pInset = 1.5 * deps.dpr;
      const pCount = Math.min(Array.isArray(deps.postureBoxes2D) ? deps.postureBoxes2D.length : 0, Math.max(0, Math.floor(deps.postureBoxes2DCount || 0)));
      for (let i = 0; i < pCount; i++) {
        const pb = deps.postureBoxes2D[i];
        if (pb) pushCalloutObstacle2D(pb.x0 + pInset, pb.y0 + pInset, pb.x1 - pInset, pb.y1 - pInset);
      }
      const plCount = Math.min(Array.isArray(placedBoxes2D) ? placedBoxes2D.length : 0, Math.max(0, Math.floor(deps.placedBoxCount2D || 0)));
      for (let i = 0; i < plCount; i++) {
        const pb = placedBoxes2D[i];
        if (pb) pushCalloutObstacle2D(pb.x0, pb.y0, pb.x1, pb.y1);
      }

      calloutSortBuf2D.length = 0;
      for (let i = floatingTexts.length - 1; i >= 0; i--) {
        const ft = floatingTexts[i];
        const p = (now - ft.born) / ft.dur;
        if (!Number.isFinite(p) || p >= 1) { floatingTexts.splice(i, 1); continue; }
        calloutSortBuf2D.push(ft);
      }
      calloutSortBuf2D.sort((a, b) => (defaultCalloutPriority(a) - defaultCalloutPriority(b)) || ((b.born || 0) - (a.born || 0)));

      let placedCalloutCount = 0;
      const padEdge = 4 * deps.dpr;
      const maxDrift = 72 * deps.dpr;
      for (let i = 0; i < calloutSortBuf2D.length; i++) {
        const ft = calloutSortBuf2D[i];
        const p = clamp((now - ft.born) / ft.dur, 0, 1);
        const ease = 1 - Math.pow(1 - p, 3);
        const alphaTxt = p < 0.7 ? 1 : (1 - p) / 0.3;
        const sz = Math.max(10, Math.round(12 * deps.dpr * (ft.scale || 1)));
        ctx.save();
        ctx.globalAlpha = clamp(alphaTxt, 0, 1);
        ctx.font = `900 ${sz}px ui-monospace, monospace`;
        ctx.textAlign = "center";
        const tw = ctx.measureText(ft.text).width;
        const th = sz * 1.15;
        const slot = resolveFloatingCalloutPos({
          anchorX: ft.x * tile,
          anchorY: (ft.y - ease * 1.6) * tile,
          tw,
          th,
          obstacles: calloutObstacles2D,
          obstacleCount: calloutObstacleCount2D,
          placed: placedCallouts2D,
          placedCount: placedCalloutCount,
          dpr: deps.dpr,
          minX: padEdge,
          maxX: w - padEdge,
          minY: padEdge,
          maxY: h - padEdge,
          maxDriftPx: maxDrift,
          out: calloutSlotScratch2D,
        });
        if (!slot.visible) {
          ctx.restore();
          continue;
        }
        if (placedCalloutCount < MAX_PLACED_CALLOUTS_2D) {
          const pc = placedCallouts2D[placedCalloutCount++];
          pc.x0 = slot.x0;
          pc.y0 = slot.y0;
          pc.x1 = slot.x1;
          pc.y1 = slot.y1;
        }
        ctx.lineWidth = Math.max(2.5, deps.dpr * 2.2);
        ctx.strokeStyle = "rgba(4, 7, 13, 0.92)";
        ctx.strokeText(ft.text, slot.x, slot.y);
        ctx.fillStyle = ft.color;
        ctx.fillText(ft.text, slot.x, slot.y);
        ctx.restore();
      }
    }

    // 15. Custom Tactical Aim Reticle & Aim Line when Human Drop-In is Active
    if (!replayState.active && humanState.active && humanState.hasMouse) {
      const hAg = agents.find((a) => a.id === humanAgentId && a.alive);
      const mx = humanState.mouseX * tile;
      const my = humanState.mouseY * tile;
      if (hAg) {
        const tiles2d = deps.mapData && deps.mapData.tiles ? deps.mapData.tiles : null;
        const mw2d = (deps.mapData && (deps.mapData.w ?? deps.mapData.width)) || MAP_W;
        const mh2d = (deps.mapData && (deps.mapData.h ?? deps.mapData.height)) || MAP_H;
        const boreBlocked2d = Boolean(
          tiles2d &&
          lowCoverOccludesZ(tiles2d, mw2d, mh2d, hAg.x, hAg.y, agentBoreZ(hAg), humanState.mouseX, humanState.mouseY, SIGHT_Z_STAND)
        );
        ctx.save();
        ctx.strokeStyle = boreBlocked2d ? "rgba(251, 146, 60, 0.78)" : "rgba(56, 189, 248, 0.28)";
        ctx.setLineDash([4 * deps.dpr, 4 * deps.dpr]);
        ctx.lineWidth = Math.max(1, boreBlocked2d ? deps.dpr * 1.45 : deps.dpr);
        ctx.beginPath();
        ctx.moveTo(hAg.x * tile, hAg.y * tile);
        ctx.lineTo(mx, my);
        ctx.stroke();
        if (boreBlocked2d) {
          const cf = Math.max(7.5, Math.round(7.8 * deps.dpr));
          ctx.font = `900 ${cf}px ui-monospace, monospace`;
          const ctw = ctx.measureText("COVER").width + 6 * deps.dpr;
          const cth = cf + 3.5 * deps.dpr;
          const cty = my - 14 * deps.dpr - cth;
          ctx.setLineDash([]);
          ctx.fillStyle = "rgba(15, 23, 42, 0.9)";
          ctx.fillRect(mx - ctw * 0.5, cty, ctw, cth);
          ctx.strokeStyle = "rgba(251, 146, 60, 0.85)";
          ctx.lineWidth = Math.max(0.8, deps.dpr * 0.8);
          ctx.strokeRect(mx - ctw * 0.5, cty, ctw, cth);
          ctx.fillStyle = "#fdba74";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText("COVER", mx, cty + cth * 0.52);
        }
        ctx.restore();
      }
      drawReticle(ctx, mx, my, deps.dpr);
    }
    ctx.restore();
  }

  // ================= CRISP PiP TACTICAL RADAR PRIMITIVES =================
  function drawSitePiP(c, siteArr, label, prog, isArmed, defuseProg, tile, now) {
    if (!siteArr || siteArr.length < 3) return;
    const cx = siteArr[0] * tile;
    const cy = siteArr[1] * tile;
    const r = Math.max(2.5, siteArr[2]) * tile;

    c.save();
    c.fillStyle = isArmed ? "rgba(239, 68, 68, 0.22)" : "rgba(245, 158, 11, 0.12)";
    c.beginPath();
    c.arc(cx, cy, r, 0, Math.PI * 2);
    c.fill();

    c.strokeStyle = isArmed ? "#ef4444" : "rgba(245, 158, 11, 0.72)";
    c.lineWidth = Math.max(1.2, deps.dpr * 1.2);
    c.beginPath();
    c.arc(cx, cy, r, 0, Math.PI * 2);
    c.stroke();

    if (isArmed) {
      const wave = (now * 0.0014) % 1;
      c.strokeStyle = `rgba(239, 68, 68, ${((1 - wave) * 0.85).toFixed(2)})`;
      c.lineWidth = Math.max(1.2, deps.dpr * 1.2);
      c.beginPath();
      c.arc(cx, cy, r * (0.7 + wave * 0.85), 0, Math.PI * 2);
      c.stroke();
    }
    if (prog > 0.01 && !isArmed) {
      c.strokeStyle = "#38bdf8";
      c.lineWidth = Math.max(1.8, deps.dpr * 1.8);
      c.beginPath();
      c.arc(cx, cy, r * 0.84, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * clamp(prog, 0, 1));
      c.stroke();
    }
    if (isArmed && defuseProg > 0.01) {
      c.strokeStyle = "#34d399";
      c.lineWidth = Math.max(2.0, deps.dpr * 2.0);
      c.beginPath();
      c.arc(cx, cy, r * 0.80, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * clamp(defuseProg, 0, 1));
      c.stroke();
    }

    c.textAlign = "center";
    c.textBaseline = "middle";
    c.font = `900 ${Math.max(8, Math.round(r * 0.72))}px ui-monospace, monospace`;
    c.fillStyle = isArmed ? "#fca5a5" : "rgba(251, 191, 36, 0.82)";
    c.fillText(label, cx, cy + 0.5);
    c.restore();
  }

  function drawVisionConePiP(c, ag, tile) {
    const ox = ag.x * tile;
    const oy = ag.y * tile;
    const rays = ag.rays;
    c.save();
    c.fillStyle = ag.team === 1 ? "rgba(56, 189, 248, 0.08)" : "rgba(251, 113, 133, 0.08)";
    c.beginPath();
    c.moveTo(ox, oy);
    for (let r = 0; r < rays.length; r++) {
      c.lineTo(rays[r][0] * tile, rays[r][1] * tile);
    }
    c.closePath();
    c.fill();
    c.restore();
  }

  function drawKiaPiP(c, x, y, team, tile) {
    const cx = x * tile;
    const cy = y * tile;
    const s = Math.max(2.6 * deps.dpr, tile * 0.75);
    c.save();
    c.strokeStyle = team === 1 ? "rgba(56, 189, 248, 0.55)" : "rgba(251, 113, 133, 0.55)";
    c.lineWidth = Math.max(1.2, deps.dpr * 1.25);
    c.lineCap = "round";
    c.beginPath();
    c.moveTo(cx - s, cy - s); c.lineTo(cx + s, cy + s);
    c.moveTo(cx + s, cy - s); c.lineTo(cx - s, cy + s);
    c.stroke();
    c.restore();
  }

  function drawSmokePiP(c, sm, tile) {
    const cx = sm.x * tile;
    const cy = sm.y * tile;
    const r = sm.r * tile;
    const frac = clamp((sm.ttl || 80) / 160, 0, 1);
    const fade = frac < 0.15 ? frac / 0.15 : 1.0;
    c.save();
    c.fillStyle = `rgba(186, 202, 224, ${(0.34 * fade).toFixed(2)})`;
    c.strokeStyle = `rgba(226, 232, 240, ${(0.52 * fade).toFixed(2)})`;
    c.lineWidth = Math.max(1, deps.dpr * 0.9);
    c.beginPath();
    c.arc(cx, cy, r * 0.95, 0, Math.PI * 2);
    c.fill();
    c.stroke();
    c.restore();
  }

  function drawBeliefGhostPiP(c, gh, tile) {
    const cx = gh.x * tile;
    const cy = gh.y * tile;
    const isJepa = gh.source === "jepa";
    const conf = clamp(gh.belief_share ?? gh.conf ?? 0.5, 0, 1.0);
    const isBlueTarget = gh.team === 1;
    const rgb = isBlueTarget ? "56, 189, 248" : "251, 113, 133";
    const memRgb = isBlueTarget ? "125, 194, 224" : "224, 148, 162";
    c.save();
    if (isJepa) {
      if (gh.belief_source === "spatial_wm" && gh.post_contact === false) { c.restore(); return; }
      const spreadR = Math.max(4 * deps.dpr, (Number(gh.spread_m) || 5.2) * tile);
      const aRing = clamp(0.18 + 0.42 * Math.sqrt(conf), 0.14, 0.62);
      c.strokeStyle = `rgba(${rgb}, ${aRing.toFixed(2)})`;
      c.lineWidth = Math.max(1.1, deps.dpr * 1.15);
      c.beginPath();
      c.arc(cx, cy, spreadR, 0, Math.PI * 2);
      c.stroke();
    } else {
      const sz = Math.max(3.8 * deps.dpr, tile * 0.98);
      const aMem = clamp(0.32 + 0.52 * conf, 0.24, 0.84);
      c.save();
      c.translate(cx, cy);
      c.rotate(Math.PI / 4);
      c.strokeStyle = `rgba(${memRgb}, ${aMem.toFixed(2)})`;
      c.lineWidth = Math.max(1.1, deps.dpr * 1.1);
      c.setLineDash([2.5 * deps.dpr, 2 * deps.dpr]);
      c.strokeRect(-sz * 0.5, -sz * 0.5, sz, sz);
      c.restore();
      if (Number.isFinite(gh.age_s)) {
        const label = `MEM ${gh.age_s.toFixed(1)}s`;
        c.font = `700 ${Math.max(7, Math.round(7.5 * deps.dpr))}px ui-monospace, monospace`;
        c.textAlign = "center";
        c.fillStyle = `rgba(${memRgb}, ${Math.max(0.55, aMem).toFixed(2)})`;
        c.fillText(label, cx, cy - sz * 0.95 - 2 * deps.dpr);
      }
    }
    c.restore();
  }

  function drawOperatorPiP(c, ag, rad, isGold, tile) {
    const cx = ag.x * tile;
    const cy = ag.y * tile;
    const fillCol = ag.team === 1 ? "#38bdf8" : "#fb7185";
    const aim = ag.aim || 0;

    c.save();
    // Gold highlight ring on Human or Followed operator
    if (isGold) {
      c.strokeStyle = "#fde047";
      c.lineWidth = Math.max(1.6, deps.dpr * 1.7);
      c.beginPath();
      c.arc(cx, cy, rad * 1.52, 0, Math.PI * 2);
      c.stroke();
    }

    // Bright directional facing pip on circumference
    const tipX = cx + Math.cos(aim) * (rad * 1.48);
    const tipY = cy + Math.sin(aim) * (rad * 1.48);
    c.strokeStyle = "#f8fafc";
    c.lineWidth = Math.max(1.5, deps.dpr * 1.5);
    c.lineCap = "round";
    c.beginPath();
    c.moveTo(cx + Math.cos(aim) * (rad * 0.35), cy + Math.sin(aim) * (rad * 0.35));
    c.lineTo(tipX, tipY);
    c.stroke();

    // Oversized operator dot + crisp dark outline
    c.fillStyle = fillCol;
    c.strokeStyle = "#060a10";
    c.lineWidth = Math.max(1.4, deps.dpr * 1.45);
    c.beginPath();
    c.arc(cx, cy, rad, 0, Math.PI * 2);
    c.fill();
    c.stroke();

    // Crisp white inner dot if flash-blinded
    const pipBlind = ag.blind_ticks ?? 0;
    if (pipBlind >= 4) {
      c.save();
      c.globalAlpha *= Math.max(0.25, Math.min(1, pipBlind / 40));
      c.fillStyle = "#ffffff";
      c.beginPath();
      c.arc(cx, cy, rad * 0.44, 0, Math.PI * 2);
      c.fill();
      c.restore();
    }
    c.restore();
  }

  function drawSite(c, siteArr, label, prog, isArmed, defuseProg, fuseRem, tile, now, fuseTotal = LEGACY_FUSE_TICKS) {
    if (!siteArr || siteArr.length < 3) return;
    const cx = siteArr[0] * tile;
    const cy = siteArr[1] * tile;
    const r = Math.max(2.5, siteArr[2]) * tile;

    c.save();
    const urgent = isArmed && Math.sin(now * 0.014) > 0;
    const baseCol = isArmed ? (urgent ? "#ef4444" : "#f97316") : "#f59e0b";

    // Soft radial floor glow
    const grad = c.createRadialGradient(cx, cy, r * 0.1, cx, cy, r * 1.15);
    grad.addColorStop(0, isArmed ? "rgba(239,68,68,0.28)" : "rgba(245,158,11,0.16)");
    grad.addColorStop(1, "rgba(245,158,11,0)");
    c.fillStyle = grad;
    c.beginPath();
    c.arc(cx, cy, r * 1.15, 0, Math.PI * 2);
    c.fill();

    // Rotating dashed tactical zone perimeter
    c.save();
    c.translate(cx, cy);
    c.rotate((now * 0.00025) * (isArmed ? 4 : 1));
    c.strokeStyle = isArmed ? "rgba(239,68,68,0.85)" : "rgba(245,158,11,0.52)";
    c.lineWidth = Math.max(1.5, deps.dpr * 1.4);
    c.setLineDash([7 * deps.dpr, 5 * deps.dpr]);
    c.beginPath();
    c.arc(0, 0, r, 0, Math.PI * 2);
    c.stroke();
    c.restore();

    // Expanding urgent shockwave when armed
    if (isArmed) {
      const wave = ((now * 0.0014) % 1);
      c.strokeStyle = `rgba(239, 68, 68, ${(1 - wave) * 0.65})`;
      c.lineWidth = Math.max(1.5, deps.dpr * 1.5);
      c.beginPath();
      c.arc(cx, cy, r * (0.5 + wave * 0.9), 0, Math.PI * 2);
      c.stroke();
    }

    // Radial Arm Progress Ring
    if (prog > 0.01 && !isArmed) {
      c.strokeStyle = "#38bdf8";
      c.lineWidth = Math.max(3, deps.dpr * 3.2);
      c.lineCap = "round";
      c.beginPath();
      c.arc(cx, cy, r * 0.84, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * clamp(prog, 0, 1));
      c.stroke();
    }

    // Radial Fuse Remaining Ring (when armed, scaled by actual per-episode fuse length)
    if (isArmed && fuseRem > 0) {
      const fuseFrac = clamp(fuseRem / Math.max(1, fuseTotal || LEGACY_FUSE_TICKS), 0, 1);
      c.strokeStyle = fuseFrac <= 0.25 ? "#ef4444" : "#f97316";
      c.lineWidth = Math.max(2.5, deps.dpr * 2.6);
      c.lineCap = "round";
      c.beginPath();
      c.arc(cx, cy, r * 0.90, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * fuseFrac);
      c.stroke();
    }

    // Radial Defuse Progress Ring (when armed and being defused)
    if (isArmed && defuseProg > 0.01) {
      c.strokeStyle = "#34d399";
      c.lineWidth = Math.max(3.5, deps.dpr * 3.6);
      c.lineCap = "round";
      c.beginPath();
      c.arc(cx, cy, r * 0.78, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * clamp(defuseProg, 0, 1));
      c.stroke();
    }

    // Stencil Site Letter (armed fuse countdown pill is painted in late HUD pass step 13d)
    c.textAlign = "center";
    c.textBaseline = "middle";
    c.font = `900 ${Math.round(r * 0.52)}px ui-monospace, monospace`;
    c.fillStyle = isArmed ? baseCol : "rgba(245, 158, 11, 0.45)";
    c.fillText(label, cx, isArmed ? cy - r * 0.16 : cy);
    c.restore();
  }

  function drawSiteFusePill2D(c, pill, dpr = 1) {
    if (!pill) return;
    const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
    c.save();
    c.textAlign = "center";
    c.textBaseline = "middle";
    c.font = `900 ${pill.fontPx}px ui-monospace, monospace`;
    traceRoundedRect2D(c, pill.x0, pill.y0, pill.pillW, pill.pillH, 4 * safeDpr);
    c.shadowColor = "rgba(0, 0, 0, 0.55)";
    c.shadowBlur = 5 * safeDpr;
    c.fillStyle = "rgba(6, 10, 18, 0.92)";
    c.fill();
    c.shadowBlur = 0;
    c.strokeStyle = pill.fuseFrac <= 0.25 ? "#ef4444" : "rgba(249, 115, 22, 0.88)";
    c.lineWidth = Math.max(1.1, safeDpr * 1.15);
    c.stroke();
    c.fillStyle = "#fef2f2";
    c.fillText(pill.secs, pill.cx, pill.pillYCenter);
    c.restore();
  }

  function drawVisionCone(c, ag, visRange, tile, isXray) {
    const ox = ag.x * tile;
    const oy = ag.y * tile;
    const rays = ag.rays;
    const grad = c.createRadialGradient(ox, oy, tile * 0.5, ox, oy, visRange * tile);
    const col = ag.team === 1 ? "56, 189, 248" : "251, 113, 133";
    const peak = isXray ? 0.11 : 0.18;
    grad.addColorStop(0, `rgba(${col}, ${peak})`);
    grad.addColorStop(0.65, `rgba(${col}, ${peak * 0.42})`);
    grad.addColorStop(1, `rgba(${col}, 0.01)`);

    c.save();
    c.fillStyle = grad;
    c.beginPath();
    c.moveTo(ox, oy);
    for (let r = 0; r < rays.length; r++) {
      c.lineTo(rays[r][0] * tile, rays[r][1] * tile);
    }
    c.closePath();
    c.fill();

    // Subtle cone edge beams
    c.strokeStyle = `rgba(${col}, ${isXray ? 0.14 : 0.24})`;
    c.lineWidth = Math.max(0.8, deps.dpr * 0.7);
    c.beginPath();
    c.moveTo(ox, oy);
    c.lineTo(rays[0][0] * tile, rays[0][1] * tile);
    c.moveTo(ox, oy);
    c.lineTo(rays[rays.length - 1][0] * tile, rays[rays.length - 1][1] * tile);
    c.stroke();
    c.restore();
  }

  function drawFogOfWar(mainCtx, fCtx, fCanvas, observers, tile) {
    fCtx.setTransform(1, 0, 0, 1, 0, 0);
    fCtx.globalCompositeOperation = "source-over";
    fCtx.clearRect(0, 0, fCanvas.width, fCanvas.height);
    fCtx.fillStyle = "rgba(4, 7, 13, 0.80)";
    fCtx.fillRect(0, 0, fCanvas.width, fCanvas.height);

    fCtx.globalCompositeOperation = "destination-out";
    fCtx.fillStyle = "rgba(0, 0, 0, 1)";
    for (let i = 0; i < observers.length; i++) {
      const ag = observers[i];
      if (!ag.alive) continue;
      const ox = ag.x * tile;
      const oy = ag.y * tile;

      // Personal close-awareness halo
      fCtx.beginPath();
      fCtx.arc(ox, oy, tile * 2.2, 0, Math.PI * 2);
      fCtx.fill();

      // Exact 24-ray visibility polygon cutout
      if (ag.rays && ag.rays.length >= 2) {
        fCtx.beginPath();
        fCtx.moveTo(ox, oy);
        for (let r = 0; r < ag.rays.length; r++) {
          fCtx.lineTo(ag.rays[r][0] * tile, ag.rays[r][1] * tile);
        }
        fCtx.closePath();
        fCtx.fill();
      }
    }
    fCtx.globalCompositeOperation = "source-over";
    mainCtx.drawImage(fCanvas, 0, 0);
  }

  function drawVolumetricSmoke(c, sm, tile, now) {
    const cx = sm.x * tile;
    const cy = sm.y * tile;
    const r = sm.r * tile;
    const maxTtl = 160; // default 8s @ 20Hz
    const frac = clamp((sm.ttl || 80) / maxTtl, 0, 1);
    const fade = frac < 0.15 ? frac / 0.15 : 1.0;

    c.save();
    // Soft ambient shadow base beneath the cloud
    const baseG = c.createRadialGradient(cx + r * 0.08, cy + r * 0.1, r * 0.12, cx, cy, r * 1.06);
    baseG.addColorStop(0, `rgba(15, 23, 38, ${(0.34 * fade).toFixed(3)})`);
    baseG.addColorStop(0.75, `rgba(15, 23, 38, ${(0.18 * fade).toFixed(3)})`);
    baseG.addColorStop(1, "rgba(15, 23, 38, 0)");
    c.fillStyle = baseG;
    c.beginPath();
    c.arc(cx, cy, r * 1.06, 0, Math.PI * 2);
    c.fill();

    // 8 organic drifting lobes with soft warm-cool shading (no harsh flat bubble look)
    for (let k = 0; k < 8; k++) {
      const seed = (sm.id || 1) * 1.618 + k * 2.39996;
      const dir = k % 2 === 0 ? 1 : -1;
      const ang = seed + now * (0.00018 + (k % 3) * 0.00007) * dir;
      const off = r * (k === 0 ? 0.05 : (k < 4 ? 0.28 : 0.46));
      const px = cx + Math.cos(ang) * off;
      const py = cy + Math.sin(ang) * off;
      const pr = r * (k === 0 ? 0.72 : (k < 4 ? 0.56 : 0.42));
      const lightShift = k % 2 === 0 ? 1 : 0;
      const g = c.createRadialGradient(px - pr * 0.22, py - pr * 0.22, pr * 0.06, px, py, pr);
      g.addColorStop(0, lightShift
        ? `rgba(210, 222, 236, ${(0.32 * fade).toFixed(3)})`
        : `rgba(168, 184, 204, ${(0.30 * fade).toFixed(3)})`);
      g.addColorStop(0.52, `rgba(116, 134, 158, ${(0.22 * fade).toFixed(3)})`);
      g.addColorStop(1, "rgba(74, 88, 110, 0)");
      c.fillStyle = g;
      c.beginPath();
      c.arc(px, py, pr, 0, Math.PI * 2);
      c.fill();
    }

    // Subtle tactical 4-tick occlusion markers (no hard outer circular ring) + compact TTL arc
    const tickIn = r * 0.84;
    const tickOut = r * 0.96;
    c.strokeStyle = `rgba(203, 213, 225, ${(0.28 * fade).toFixed(3)})`;
    c.lineWidth = Math.max(1.0, deps.dpr * 0.9);
    c.lineCap = "round";
    c.beginPath();
    for (let t = 0; t < 4; t++) {
      const ang = t * (Math.PI * 0.5);
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      c.moveTo(cx + ca * tickIn, cy + sa * tickIn);
      c.lineTo(cx + ca * tickOut, cy + sa * tickOut);
    }
    c.stroke();

    const ttlR = Math.max(4.5, Math.min(r * 0.34, tile * 0.95));
    c.strokeStyle = `rgba(226, 232, 240, ${(0.48 * fade).toFixed(3)})`;
    c.lineWidth = Math.max(1.25, deps.dpr * 1.25);
    c.beginPath();
    c.arc(cx, cy, ttlR, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * frac);
    c.stroke();
    c.restore();
  }

  function drawSoundRing(c, snd, tile, now) {
    const cx = snd.x * tile;
    const cy = snd.y * tile;
    const maxR = Math.max(2.0, snd.r) * tile;
    const life = clamp((snd.ttl || 1) / (snd.kind === 12 ? 16 : 14), 0, 1);
    const expand = 1 - life;
    const curR = maxR * (0.28 + expand * 0.72);

    let rgb = "56, 189, 248"; // 0 = sprint footsteps (cyan)
    if (snd.kind === 1) rgb = "249, 115, 22"; // 1 = gunfire (amber-red)
    else if (snd.kind === 2) rgb = "226, 232, 240"; // 2 = smoke pop (white)
    else if (snd.kind === 3) rgb = "251, 191, 36"; // 3 = reload click (amber-gold)
    else if (snd.kind === 4) rgb = "217, 119, 6"; // 4 = door breach (warm oak-amber)
    else if (snd.kind === 5) rgb = "248, 250, 252"; // 5 = flashbang pop (blinding white)
    else if (snd.kind === 6) rgb = "167, 139, 250"; // 6 = radio callout (soft comms violet)
    else if (snd.kind === 7) rgb = "16, 185, 129"; // 7 = objective channeling keypad pulse (emerald)
    else if (snd.kind === 12) rgb = "245, 158, 11"; // 12 = HE frag blast (amber shockwave)

    c.save();
    if (snd.kind === 3 || snd.kind === 6 || snd.kind === 7) {
      c.setLineDash([4 * deps.dpr, 3 * deps.dpr]);
    }
    c.strokeStyle = `rgba(${rgb}, ${(life * (snd.kind === 5 ? 0.92 : snd.kind === 12 ? 0.90 : snd.kind === 6 ? 0.58 : 0.78)).toFixed(3)})`;
    c.lineWidth = Math.max(1.5, deps.dpr * (snd.kind === 12 ? 2.6 : (snd.kind === 1 || snd.kind === 4 || snd.kind === 5 ? 2.2 : 1.5)));
    c.beginPath();
    c.arc(cx, cy, curR, 0, Math.PI * 2);
    c.stroke();

    // Inner secondary acoustic ripple
    c.strokeStyle = `rgba(${rgb}, ${(life * 0.38).toFixed(3)})`;
    c.lineWidth = Math.max(1, deps.dpr);
    c.beginPath();
    c.arc(cx, cy, curR * 0.62, 0, Math.PI * 2);
    c.stroke();
    c.restore();
  }

  function drawPing(c, pg, tile, now) {
    const cx = pg.x * tile;
    const cy = pg.y * tile;
    const col = pg.team === 1 ? "#38bdf8" : "#fb7185";
    const pulse = (now * 0.0025) % 1;
    const sz = tile * 0.65;

    c.save();
    c.strokeStyle = col;
    c.globalAlpha = 1 - pulse;
    c.lineWidth = Math.max(1.4, deps.dpr * 1.4);
    c.beginPath();
    c.arc(cx, cy, tile * (0.6 + pulse * 2.2), 0, Math.PI * 2);
    c.stroke();

    c.globalAlpha = 0.95;
    c.translate(cx, cy);
    c.rotate(Math.PI / 4);
    c.fillStyle = "rgba(8, 14, 24, 0.85)";
    c.fillRect(-sz * 0.5, -sz * 0.5, sz, sz);
    c.strokeRect(-sz * 0.5, -sz * 0.5, sz, sz);
    c.restore();

    c.save();
    c.font = `800 ${Math.max(8, Math.round(8.5 * deps.dpr))}px ui-monospace, monospace`;
    c.textAlign = "center";
    c.fillStyle = col;
    c.fillText("PING", cx, cy - tile * 0.95);
    c.restore();
  }

  // RFC #128: a quick-knife slash is drawn as a crescent, never as a bullet streak. The sim codes a
  // landed frontal cut 9, a backstab 10 and a slash that struck nobody 11 (TS_TRACER_MELEE_MISS).
  const KNIFE_SLASH_MS = 260;
  function isKnifeTracer(tr) {
    const hk = tr.hit_kind || 0;
    return tr.weapon === 4 || hk === 9 || hk === 10 || hk === 11;
  }

  // Crescent swept by the blade tip around the attacker: +-45 deg either side of the cut, at the
  // tracer's reach. The head crosses the arc in the first 45% of the life and the trail fades after.
  // Silver-white for a frontal cut, crimson for a backstab, dim steel for a miss.
  function drawKnifeSlash(c, tr, p, tile) {
    const hk = tr.hit_kind || 0;
    const ax = tr.x0 * tile;
    const ay = tr.y0 * tile;
    const dx = tr.x1 - tr.x0;
    const dy = tr.y1 - tr.y0;
    const reach = Math.max(0.9, Math.min(2.4, Math.hypot(dx, dy) || 1.6)) * tile;
    const mid = Math.atan2(dy, dx);
    const half = Math.PI / 4;
    const sweep = clamp(p / 0.45, 0, 1);
    const a0 = mid - half;
    const a1 = mid - half + 2 * half * sweep;
    const fade = p < 0.45 ? 1 : clamp(1 - (p - 0.45) / 0.55, 0, 1);
    const rgb = hk === 10 ? "239, 68, 68" : hk === 11 ? "148, 163, 184" : "241, 245, 249";
    const width = Math.max(2.2, tile * (hk === 11 ? 0.12 : 0.2));

    c.save();
    c.lineCap = "round";
    // Crescent body: a wide faint band under a crisp edge
    c.strokeStyle = `rgba(${rgb}, ${(fade * (hk === 11 ? 0.22 : 0.32)).toFixed(3)})`;
    c.lineWidth = width * 2.2;
    c.beginPath();
    c.arc(ax, ay, reach * 0.86, a0, a1);
    c.stroke();
    c.strokeStyle = `rgba(${rgb}, ${(fade * (hk === 11 ? 0.55 : 0.95)).toFixed(3)})`;
    c.lineWidth = width;
    c.beginPath();
    c.arc(ax, ay, reach, a0, a1);
    c.stroke();
    // Blade-tip glint while the head is still sweeping
    if (sweep < 1) {
      c.fillStyle = `rgba(255, 255, 255, ${(0.9 * fade).toFixed(3)})`;
      c.beginPath();
      c.arc(ax + Math.cos(a1) * reach, ay + Math.sin(a1) * reach, width * 0.8, 0, Math.PI * 2);
      c.fill();
    }
    c.restore();
  }

  function drawSupersonicTracer(c, tr, p, tile) {
    if (isKnifeTracer(tr)) {
      drawKnifeSlash(c, tr, p, tile);
      return;
    }
    const x0 = tr.x0 * tile;
    const y0 = tr.y0 * tile;
    const x1 = tr.x1 * tile;
    const y1 = tr.y1 * tile;
    const fade = Math.pow(clamp(1 - p, 0, 1), 1.35);
    const w = tr.weapon ?? 1;

    // Weapon-tinted outer glow & white-hot core
    let outerRgb = "245, 158, 11"; // 1 = Carbine warm amber-gold
    let coreCol = `rgba(255, 251, 235, ${(fade * 0.98).toFixed(3)})`;
    let outerW = Math.max(2.6, tile * 0.24);
    let coreW = Math.max(1.1, tile * 0.085);

    if (w === 0) {
      // Shotgun: blazing orange pellet burst
      outerRgb = "249, 115, 22";
      coreCol = `rgba(254, 243, 199, ${(fade * 0.95).toFixed(3)})`;
      outerW = Math.max(2.4, tile * 0.22);
      coreW = Math.max(1.0, tile * 0.08);
    } else if (w === 2) {
      // DMR: razor electric cyan-white supersonic streak
      outerRgb = "56, 189, 248";
      coreCol = `rgba(240, 249, 255, ${(fade * 1.0).toFixed(3)})`;
      outerW = Math.max(3.2, tile * 0.28);
      coreW = Math.max(1.3, tile * 0.095);
    } else if (w === 3) {
      // Pistol: slim pale-gold subsonic streak, thinner than the carbine
      outerRgb = "253, 230, 138";
      coreCol = `rgba(255, 251, 235, ${(fade * 0.9).toFixed(3)})`;
      outerW = Math.max(1.6, tile * 0.13);
      coreW = Math.max(0.8, tile * 0.055);
    }

    c.save();
    c.lineCap = "round";
    // Outer incandescent bloom gradient (faded tail -> bright tip)
    const grad = c.createLinearGradient(x0, y0, x1, y1);
    grad.addColorStop(0, `rgba(${outerRgb}, ${(fade * 0.06).toFixed(3)})`);
    grad.addColorStop(0.28, `rgba(${outerRgb}, ${(fade * 0.42).toFixed(3)})`);
    grad.addColorStop(1, `rgba(${outerRgb}, ${(fade * 0.88).toFixed(3)})`);
    c.strokeStyle = grad;
    c.lineWidth = outerW;
    c.beginPath();
    c.moveTo(x0, y0);
    c.lineTo(x1, y1);
    c.stroke();

    // Crisp white-hot core streak
    const cGrad = c.createLinearGradient(x0, y0, x1, y1);
    cGrad.addColorStop(0, "rgba(255,255,255,0)");
    cGrad.addColorStop(0.2, coreCol);
    cGrad.addColorStop(1, coreCol);
    c.strokeStyle = cGrad;
    c.lineWidth = coreW;
    c.beginPath();
    c.moveTo(x0, y0);
    c.lineTo(x1, y1);
    c.stroke();

    // Bright impact tip flare on first half of tracer lifetime (muted for ally_block kind=8)
    if (p < 0.5 && (tr.hit_kind || 0) > 0) {
      const tipAlpha = (1 - p * 2) * (tr.hit_kind === 8 ? 0.42 : 0.92);
      c.fillStyle = tr.hit_kind === 8
        ? `rgba(148, 163, 184, ${tipAlpha.toFixed(3)})`
        : tr.hit_kind === 7
        ? `rgba(125, 211, 252, ${tipAlpha.toFixed(3)})`
        : tr.hit_kind === 3 || tr.hit_kind === 4
          ? `rgba(254, 202, 202, ${tipAlpha.toFixed(3)})`
          : `rgba(254, 249, 195, ${tipAlpha.toFixed(3)})`;
      c.beginPath();
      c.arc(x1, y1, Math.max(2.0, tile * (tr.hit_kind === 8 ? 0.12 : tr.hit_kind === 7 ? 0.24 : w === 2 ? 0.20 : 0.15)), 0, Math.PI * 2);
      c.fill();
    }
    c.restore();
  }

  function drawMuzzleFlashCone(c, mf, p, tile) {
    const w = mf.weapon ?? 1;
    const bm = WEAPON_BARREL_M[w] ?? 0.96;
    const fx = (mf.x + Math.cos(mf.aim) * bm) * tile;
    const fy = (mf.y + Math.sin(mf.aim) * bm) * tile;
    const fade = 1 - p;
    const len = tile * (w === 0 ? 1.45 : w === 2 ? 1.55 : w === 3 ? 0.62 : 1.05) * (1 - p * 0.25);
    const spread = tile * (w === 0 ? 0.62 : w === 2 ? 0.26 : w === 3 ? 0.24 : 0.36);

    c.save();
    c.translate(fx, fy);
    c.rotate(mf.aim);

    // Outer jagged flash cone
    c.fillStyle = w === 2
      ? `rgba(125, 211, 252, ${(fade * 0.85).toFixed(3)})`
      : w === 0
        ? `rgba(249, 115, 22, ${(fade * 0.92).toFixed(3)})`
        : `rgba(251, 191, 36, ${(fade * 0.88).toFixed(3)})`;
    c.beginPath();
    c.moveTo(0, 0);
    c.lineTo(len * 0.72, -spread);
    c.lineTo(len * 0.48, -spread * 0.36);
    c.lineTo(len * 1.12, -spread * 0.14);
    c.lineTo(len * 0.88, 0);
    c.lineTo(len * 1.12, spread * 0.14);
    c.lineTo(len * 0.48, spread * 0.36);
    c.lineTo(len * 0.72, spread);
    c.closePath();
    c.fill();

    // White-hot inner flash core
    c.fillStyle = `rgba(255, 255, 255, ${(fade * 0.96).toFixed(3)})`;
    c.beginPath();
    c.moveTo(0, 0);
    c.lineTo(len * 0.55, -spread * 0.36);
    c.lineTo(len * 0.78, 0);
    c.lineTo(len * 0.55, spread * 0.36);
    c.closePath();
    c.fill();
    c.restore();
  }

  function drawDownedOperator(c, dm, tile) {
    const cx = dm.x * tile;
    const cy = dm.y * tile;
    const rad = Math.max(4.5, tile * 0.58);
    const isBlue = dm.team === 1;
    const rgb = isBlue ? "56, 189, 248" : "251, 113, 133";
    const fallAng = (dm.aim || 0) + Math.PI;
    const seed = (((dm.id || 0) + 1) * 2654435761 ^ Math.round((dm.x || 0) * 19) * 374761393 ^ Math.round((dm.y || 0) * 19) * 668265263) >>> 0;
    const h0 = ((seed & 0xff) / 255);
    const h1 = (((seed >>> 8) & 0xff) / 255);
    const h2 = (((seed >>> 16) & 0xff) / 255);

    c.save();
    // Organic multi-lobe dark crimson floor blood pool + trailing smear & back-spatter behind downed operator
    c.save();
    c.translate(cx, cy);
    c.rotate(fallAng);
    const trailGrad = c.createLinearGradient(-rad * 1.45, 0, rad * 1.7, 0);
    trailGrad.addColorStop(0, "rgba(74, 8, 12, 0)");
    trailGrad.addColorStop(0.35, "rgba(96, 12, 18, 0.42)");
    trailGrad.addColorStop(0.68, "rgba(118, 16, 22, 0.52)");
    trailGrad.addColorStop(1, "rgba(88, 10, 14, 0)");
    c.fillStyle = trailGrad;
    c.beginPath();
    c.ellipse(rad * 0.15, (h0 - 0.5) * rad * 0.2, rad * 1.65, rad * 0.46, (h1 - 0.5) * 0.25, 0, Math.PI * 2);
    c.fill();

    // Irregular pooled blood lobes around torso
    const pool = c.createRadialGradient(rad * 0.22, 0, rad * 0.12, rad * 0.22, 0, rad * 1.58);
    pool.addColorStop(0, "rgba(78, 8, 13, 0.62)");
    pool.addColorStop(0.55, "rgba(116, 15, 22, 0.46)");
    pool.addColorStop(1, "rgba(116, 15, 22, 0)");
    c.fillStyle = pool;
    c.beginPath();
    c.ellipse(rad * 0.22, 0, rad * (1.35 + h0 * 0.25), rad * (1.05 + h1 * 0.25), (h2 - 0.5) * 0.6, 0, Math.PI * 2);
    c.fill();
    c.fillStyle = "rgba(98, 11, 17, 0.44)";
    c.beginPath();
    c.ellipse(rad * 0.68, (h1 - 0.5) * rad * 0.55, rad * 0.68, rad * 0.52, h0 * 1.4, 0, Math.PI * 2);
    c.fill();

    // Satellite arterial droplets spattered behind the corpse
    c.fillStyle = "rgba(122, 16, 24, 0.55)";
    for (let k = 0; k < 5; k++) {
      const a = ((k / 4) - 0.5) * 1.2 + (h0 - 0.5) * 0.4;
      const d = rad * (1.15 + ((seed >>> (k * 4)) & 15) / 15 * 0.85);
      const dr = Math.max(1.0, rad * (0.09 + ((k * 37 + seed) & 7) / 7 * 0.1));
      c.beginPath();
      c.arc(Math.cos(a) * d, Math.sin(a) * d, dr, 0, Math.PI * 2);
      c.fill();
    }
    c.restore();

    // Low-opacity fallen tactical silhouette (elongated supine torso + dropped rifle)
    c.save();
    c.translate(cx, cy);
    c.rotate((dm.aim || 0) + 0.55);
    c.fillStyle = `rgba(${rgb}, 0.16)`;
    c.strokeStyle = `rgba(${rgb}, 0.32)`;
    c.lineWidth = Math.max(1, deps.dpr);
    c.beginPath();
    c.ellipse(0, 0, rad * 1.15, rad * 0.68, 0, 0, Math.PI * 2);
    c.fill();
    c.stroke();
    // Dropped firearm silhouette beside body
    c.fillStyle = "rgba(148, 163, 184, 0.24)";
    c.fillRect(rad * 0.1, rad * 0.52, rad * 1.05, rad * 0.22);
    c.restore();

    // Crisp low-opacity tactical X marker
    const s = rad * 0.62;
    c.strokeStyle = `rgba(${rgb}, 0.52)`;
    c.lineWidth = Math.max(1.5, deps.dpr * 1.45);
    c.lineCap = "round";
    c.beginPath();
    c.moveTo(cx - s, cy - s); c.lineTo(cx + s, cy + s);
    c.moveTo(cx + s, cy - s); c.lineTo(cx - s, cy + s);
    c.stroke();
    c.restore();
  }

  function drawDroppedWeapon(c, dr, tile, now) {
    if (!dr || !Number.isFinite(dr.x) || !Number.isFinite(dr.y)) return;
    const cx = dr.x * tile;
    const cy = dr.y * tile;
    const w = dr.weapon ?? 1;
    const pulse = 0.55 + 0.45 * Math.sin(now * 0.006 + (Number.isFinite(dr.id) ? dr.id : 0) * 1.3);
    const shimmerR = Math.max(6.5, tile * 0.92);

    c.save();
    // Subtle pulsing amber pickup floor shimmer
    const grad = c.createRadialGradient(cx, cy, shimmerR * 0.12, cx, cy, shimmerR * 1.45);
    grad.addColorStop(0, `rgba(245, 158, 11, ${(0.28 * pulse).toFixed(3)})`);
    grad.addColorStop(1, "rgba(245, 158, 11, 0)");
    c.fillStyle = grad;
    c.beginPath();
    c.arc(cx, cy, shimmerR * 1.45, 0, Math.PI * 2);
    c.fill();

    c.strokeStyle = `rgba(251, 191, 36, ${(0.45 + 0.35 * pulse).toFixed(3)})`;
    c.lineWidth = Math.max(1, deps.dpr * 1.0);
    c.beginPath();
    c.arc(cx, cy, shimmerR * 0.85, 0, Math.PI * 2);
    c.stroke();

    // Miniature weapon silhouette icon
    c.save();
    c.translate(cx, cy);
    c.rotate(-0.35);
    const s = Math.max(4.5, tile * 0.52);
    if (w === 0) {
      // SG: compact wide barrel + amber pump
      c.fillStyle = "#e2e8f0";
      c.fillRect(-s * 0.75, -s * 0.22, s * 1.5, s * 0.44);
      c.fillStyle = "#d97706";
      c.fillRect(-s * 0.15, -s * 0.27, s * 0.62, s * 0.54);
    } else if (w === 2) {
      // DMR: long sleek precision barrel + cyan scope glint
      c.fillStyle = "#cbd5e1";
      c.fillRect(-s * 0.95, -s * 0.13, s * 1.9, s * 0.26);
      c.fillStyle = "#38bdf8";
      c.fillRect(-s * 0.35, -s * 0.22, s * 0.5, s * 0.18);
    } else {
      // AR: balanced carbine silhouette
      c.fillStyle = "#e2e8f0";
      c.fillRect(-s * 0.82, -s * 0.17, s * 1.64, s * 0.34);
      c.fillStyle = "#475569";
      c.fillRect(-s * 0.25, -s * 0.12, s * 0.52, s * 0.24);
    }
    c.restore();
    c.restore();
  }

  function drawDroppedWeaponTags2D(c, visibleDrops, visibleAliveOps, smokes, displayFrame, fusePillBox, tile, canvasW, canvasH, rawAgentById = null, humanAgentId = null) {
    const dpr = Math.max(1, deps.dpr);
    dropKeepOutBuf2D.length = 0;

    // 1. Step 13b nameplates (incl. dead callsigns like ×Kestrel) + Step 13c K3 badges
    const plCount = Math.min(Array.isArray(placedBoxes2D) ? placedBoxes2D.length : 0, Math.max(0, Math.floor(deps.placedBoxCount2D || 0)));
    for (let i = 0; i < plCount; i++) {
      const b = placedBoxes2D[i];
      if (b) dropKeepOutBuf2D.push(b);
    }

    // 2. Step 8 posture pills (strip 1.5*dpr pre-inflation inline to avoid double padding)
    const pInset = 1.5 * dpr;
    const pCount = Math.min(Array.isArray(deps.postureBoxes2D) ? deps.postureBoxes2D.length : 0, Math.max(0, Math.floor(deps.postureBoxes2DCount || 0)));
    for (let i = 0; i < pCount; i++) {
      const pb = deps.postureBoxes2D[i];
      if (pb) dropKeepOutBuf2D.push({ x0: pb.x0 + pInset, y0: pb.y0 + pInset, x1: pb.x1 - pInset, y1: pb.y1 - pInset });
    }

    // 3. Armed bomb fuse countdown pill
    if (fusePillBox) dropKeepOutBuf2D.push(fusePillBox);

    // 4. Site stencil letters ("A" / "B") — especially urgent when armed
    const sites = [
      [displayFrame && displayFrame.site_a, displayFrame && displayFrame.armed_site === 1],
      [displayFrame && displayFrame.site_b, displayFrame && displayFrame.armed_site === 2],
    ];
    for (let i = 0; i < sites.length; i++) {
      const sArr = sites[i][0];
      const armed = sites[i][1];
      if (!sArr || sArr.length < 3 || !Number.isFinite(sArr[0]) || !Number.isFinite(sArr[1])) continue;
      const sx = sArr[0] * tile;
      const sr = Math.max(2.5, sArr[2]) * tile;
      const sy = armed ? (sArr[1] * tile - sr * 0.16) : (sArr[1] * tile);
      const hw = sr * 0.22;
      const hh = sr * 0.26;
      dropKeepOutBuf2D.push({ x0: sx - hw, y0: sy - hh, x1: sx + hw, y1: sy + hh });
    }

    c.save();
    c.globalAlpha = 1;
    c.shadowBlur = 0;
    c.setLineDash(EMPTY_DASH_2D);
    c.textAlign = "center";
    c.textBaseline = "middle";
    const fontSz = Math.max(7.5, Math.round(7.6 * dpr));
    c.font = `900 ${fontSz}px ui-monospace, monospace`;

    const tags = resolveDroppedWeaponTagLayout({
      drops: visibleDrops,
      agents: visibleAliveOps || [],
      smokes: Array.isArray(smokes) ? smokes : [],
      keepOutBoxes: dropKeepOutBuf2D,
      tile,
      dpr,
      canvasW,
      canvasH,
      rawAgentById,
      humanAgentId,
      weaponShort: WEAPON_SHORT,
      measureWidth: measureDropTagWidth2D,
      out: dropTagLayoutBuf2D,
    });

    // Pass 1: register placed tag boxes for Step 14 callouts & draw subtle leader ticks underneath
    c.strokeStyle = "rgba(251, 191, 36, 0.55)";
    c.lineWidth = Math.max(0.8, dpr * 0.85);
    for (let i = 0; i < tags.length; i++) {
      const t = tags[i];
      if (!t.visible) continue;
      pushPlacedBox2D(t.x0, t.y0, t.x1, t.y1);
      if (t.leaderSeg) {
        c.beginPath();
        c.moveTo(t.leaderSeg.x0, t.leaderSeg.y0);
        c.lineTo(t.leaderSeg.x1, t.leaderSeg.y1);
        c.stroke();
      }
    }

    // Pass 2: draw tag pills + borders + crisp amber labels above leader ticks
    c.font = `900 ${fontSz}px ui-monospace, monospace`;
    const borderW = Math.max(0.8, dpr * 0.8);
    for (let i = 0; i < tags.length; i++) {
      const t = tags[i];
      if (!t.visible) continue;
      c.fillStyle = "rgba(8, 14, 24, 0.90)";
      c.fillRect(t.x0, t.y0, t.w, t.h);
      c.strokeStyle = t.count >= 2 ? "rgba(251, 191, 36, 0.92)" : "rgba(251, 191, 36, 0.76)";
      c.lineWidth = t.count >= 2 ? Math.max(1.0, dpr * 1.0) : borderW;
      c.strokeRect(t.x0, t.y0, t.w, t.h);
      c.fillStyle = "#fde68a";
      c.fillText(t.label, t.x0 + t.w * 0.5, t.y0 + t.h * 0.5 + dpr * 0.3);
    }
    c.restore();
  }

  function drawHealTether(c, healer, target, tile, now) {
    const x0 = healer.x * tile;
    const y0 = healer.y * tile;
    const x1 = target.x * tile;
    const y1 = target.y * tile;
    const pulse = 0.65 + 0.35 * Math.sin(now * 0.012);

    c.save();
    c.lineCap = "round";
    // Soft glowing emerald aura beam
    c.strokeStyle = `rgba(52, 211, 153, ${(0.34 * pulse).toFixed(3)})`;
    c.lineWidth = Math.max(4.5, tile * 0.42);
    c.beginPath();
    c.moveTo(x0, y0);
    c.lineTo(x1, y1);
    c.stroke();

    // Animated flowing medical dashes from medic to wounded ally
    c.strokeStyle = `rgba(167, 243, 208, ${(0.88 * pulse).toFixed(3)})`;
    c.lineWidth = Math.max(1.8, deps.dpr * 1.9);
    c.setLineDash([5 * deps.dpr, 4 * deps.dpr]);
    c.lineDashOffset = -(now * 0.032);
    c.beginPath();
    c.moveTo(x0, y0);
    c.lineTo(x1, y1);
    c.stroke();
    c.setLineDash([]);

    // Soft emerald ring around healed ally
    const r = Math.max(5.5, tile * 0.84);
    c.strokeStyle = `rgba(52, 211, 153, ${(0.55 * pulse).toFixed(3)})`;
    c.lineWidth = Math.max(1.4, deps.dpr * 1.5);
    c.beginPath();
    c.arc(x1, y1, r, 0, Math.PI * 2);
    c.stroke();
    c.restore();
  }

  function drawFlashCanister(c, fl, tile, now) {
    const cx = fl.x * tile;
    const cy = fl.y * tile;
    const spin = now * 0.018 + (fl.id || 0) * 2.1;
    const len = Math.max(5.2, tile * 0.46);
    const wid = Math.max(2.6, tile * 0.23);
    const isSmokeCan = fl.kind === "smoke";
    const isHeCan = fl.kind === "he";

    c.save();
    // Subtle dashed 5.5 m danger radius ring during final TS_HE_WARN_TICKS (15 ticks)
    if (isHeCan && (fl.ttl ?? 22) <= TS_HE_WARN_TICKS) {
      const warnR = 5.5 * tile;
      const urgency = clamp(1 - (fl.ttl ?? 0) / TS_HE_WARN_TICKS, 0, 1);
      const warnPulse = 0.55 + 0.45 * Math.sin(now * (0.018 + urgency * 0.02));
      c.save();
      c.strokeStyle = `rgba(239, 68, 68, ${(0.22 + 0.34 * urgency * warnPulse).toFixed(3)})`;
      c.lineWidth = Math.max(1.1, deps.dpr * (1.1 + 0.6 * urgency));
      c.setLineDash([5 * deps.dpr, 4 * deps.dpr]);
      c.beginPath();
      c.arc(cx, cy, warnR, 0, Math.PI * 2);
      c.stroke();
      c.setLineDash([]);
      c.restore();
    }

    // Subtle ground shadow
    c.fillStyle = "rgba(0, 0, 0, 0.45)";
    c.beginPath();
    c.arc(cx + deps.dpr * 1.4, cy + deps.dpr * 1.8, len * 0.55, 0, Math.PI * 2);
    c.fill();

    // Spinning canister body: olive for HE frag, silver for flash/smoke
    c.translate(cx, cy);
    c.rotate(spin);
    c.fillStyle = isHeCan ? "#4d7c0f" : "#e2e8f0";
    c.strokeStyle = isHeCan ? "#365314" : "#475569";
    c.lineWidth = Math.max(0.9, deps.dpr * 0.85);
    c.fillRect(-len * 0.5, -wid * 0.5, len, wid);
    c.strokeRect(-len * 0.5, -wid * 0.5, len, wid);
    // Tactical band: crimson for HE frag, emerald for smoke canister, sky-blue for flashbang
    c.fillStyle = isHeCan ? "#ef4444" : (isSmokeCan ? "#10b981" : "#38bdf8");
    c.fillRect(-len * 0.16, -wid * 0.5, len * 0.32, wid);

    // Trailing puff (smoke), pulsing crimson spark (HE frag), or crackling fuse spark (flashbang)
    const spPulse = 0.65 + 0.35 * Math.sin(now * (isHeCan ? 0.08 : 0.06));
    const fx = len * 0.58;
    const sparkGrad = c.createRadialGradient(fx, 0, 0, fx, 0, len * 0.72);
    if (isHeCan) {
      sparkGrad.addColorStop(0, `rgba(254, 226, 226, ${spPulse.toFixed(2)})`);
      sparkGrad.addColorStop(0.5, `rgba(239, 68, 68, ${(0.9 * spPulse).toFixed(2)})`);
      sparkGrad.addColorStop(1, "rgba(239, 68, 68, 0)");
    } else if (isSmokeCan) {
      sparkGrad.addColorStop(0, `rgba(226, 232, 240, ${(0.85 * spPulse).toFixed(2)})`);
      sparkGrad.addColorStop(0.55, `rgba(16, 185, 129, ${(0.55 * spPulse).toFixed(2)})`);
      sparkGrad.addColorStop(1, "rgba(148, 163, 184, 0)");
    } else {
      sparkGrad.addColorStop(0, `rgba(255, 255, 255, ${spPulse.toFixed(2)})`);
      sparkGrad.addColorStop(0.5, `rgba(254, 240, 138, ${(0.8 * spPulse).toFixed(2)})`);
      sparkGrad.addColorStop(1, "rgba(251, 146, 60, 0)");
    }
    c.fillStyle = sparkGrad;
    c.beginPath();
    c.arc(fx, 0, len * 0.72, 0, Math.PI * 2);
    c.fill();
    c.restore();
  }

  function drawHeExplosion(c, ex, p, tile) {
    const pClamped = clamp(p, 0, 1);
    const cx = ex.x * tile;
    const cy = ex.y * tile;
    const ease = 1 - Math.pow(1 - pClamped, 2.4);
    const maxR = tile * 5.5;
    const curR = Math.max(1.2, tile * 0.55 + maxR * ease);
    const fade = Math.pow(clamp(1 - pClamped, 0, 1), 1.3);

    c.save();
    // Brief charred blast scorch mark at center
    const scorchR = tile * (1.2 + 0.65 * ease);
    const scorchGrad = c.createRadialGradient(cx, cy, 0, cx, cy, scorchR);
    scorchGrad.addColorStop(0, `rgba(15, 10, 8, ${(0.62 * fade).toFixed(3)})`);
    scorchGrad.addColorStop(0.65, `rgba(41, 20, 10, ${(0.28 * fade).toFixed(3)})`);
    scorchGrad.addColorStop(1, "rgba(15, 10, 8, 0)");
    c.fillStyle = scorchGrad;
    c.beginPath();
    c.arc(cx, cy, scorchR, 0, Math.PI * 2);
    c.fill();

    // Amber-orange fiery blast bloom (distinct from white flashbang)
    const grad = c.createRadialGradient(cx, cy, 0, cx, cy, curR);
    grad.addColorStop(0, `rgba(255, 247, 237, ${(0.82 * fade).toFixed(3)})`);
    grad.addColorStop(0.28, `rgba(251, 146, 60, ${(0.66 * fade).toFixed(3)})`);
    grad.addColorStop(0.66, `rgba(239, 68, 68, ${(0.30 * fade).toFixed(3)})`);
    grad.addColorStop(1, "rgba(239, 68, 68, 0)");
    c.fillStyle = grad;
    c.beginPath();
    c.arc(cx, cy, curR, 0, Math.PI * 2);
    c.fill();

    // Crisp amber-orange outer shockwave ring
    c.strokeStyle = `rgba(251, 146, 60, ${(0.72 * fade).toFixed(3)})`;
    c.lineWidth = Math.max(1.6, deps.dpr * 2.4 * (1 - pClamped * 0.45));
    c.beginPath();
    c.arc(cx, cy, curR * 0.94, 0, Math.PI * 2);
    c.stroke();
    c.restore();
  }

  function drawFlashShockwave(c, sw, p, tile) {
    const pClamped = clamp(p, 0, 1);
    const cx = sw.x * tile;
    const cy = sw.y * tile;
    const ease = 1 - Math.pow(1 - pClamped, 2.6);
    const maxR = tile * 7.8;
    const curR = Math.max(1.0, tile * 0.6 + maxR * ease);
    const fade = Math.pow(clamp(1 - pClamped, 0, 1), 1.4);

    c.save();
    // Soft radial flashbang whiteout bloom
    const grad = c.createRadialGradient(cx, cy, 0, cx, cy, curR);
    grad.addColorStop(0, `rgba(255, 255, 255, ${(0.76 * fade).toFixed(3)})`);
    grad.addColorStop(0.38, `rgba(240, 249, 255, ${(0.48 * fade).toFixed(3)})`);
    grad.addColorStop(0.76, `rgba(186, 230, 253, ${(0.16 * fade).toFixed(3)})`);
    grad.addColorStop(1, "rgba(255, 255, 255, 0)");
    c.fillStyle = grad;
    c.beginPath();
    c.arc(cx, cy, curR, 0, Math.PI * 2);
    c.fill();

    // Softened shockwave ring (alpha <= 0.45)
    c.strokeStyle = `rgba(255, 255, 255, ${(0.42 * fade).toFixed(3)})`;
    c.lineWidth = Math.max(1.4, deps.dpr * 1.8 * (1 - pClamped * 0.5));
    c.beginPath();
    c.arc(cx, cy, curR * 0.92, 0, Math.PI * 2);
    c.stroke();
    c.restore();
  }

  function drawOperator(c, ag, isHuman, tile, now, isFollowed, ruleFlags = 0, rawAg = ag, fuseKeepOut = null, canvasW = Infinity, canvasH = Infinity) {
    const cx = ag.x * tile;
    const cy = ag.y * tile;
    const isVaulting = Boolean(ag.vaulting);
    const isCrouched = Boolean(ag.crouched) && !isVaulting;
    const isProne = Boolean(ag.prone) && !isVaulting;
    const stanceScale = isVaulting ? 1.22 : isProne ? 0.78 : isCrouched ? 0.90 : 1.0;
    const baseRad = Math.max(4.5, tile * 0.58);
    const rad = baseRad * stanceScale;
    const isBlue = ag.team === 1;
    const fillCol = isBlue ? "#0284c7" : "#e11d48";
    const rimCol = isBlue ? "#7dd3fc" : "#fda4af";
    const weapon = ag.weapon ?? ag.role ?? 1;
    const spreadRad = clamp(ag.spread_rad ?? 0.045, 0.005, 0.45);
    const reloadProg = clamp(ag.reload_prog ?? 0, 0, 1);
    const suppression = clamp(ag.suppression ?? 0, 0, 1);
    const inCover = Boolean(ag.in_cover);
    const hasHelmet = Boolean(ag.has_helmet);
    const armor = finiteDefenseValue(rawAg, ag, "armor");
    const maxArmor = finiteDefenseValue(rawAg, ag, "max_armor");
    const shieldHp = finiteDefenseValue(rawAg, ag, "shield_hp");
    const maxShieldHp = finiteDefenseValue(rawAg, ag, "max_shield_hp");
    const shieldUp = Boolean(ag.shield_up);
    const blindTicks = Math.max(0, ag.blind_ticks ?? 0);

    c.save();

    // Diegetic Suppression Halo: pulsing amber-red jagged arc + subtle jittery recoil aura
    if (suppression > 0.15) {
      const sNorm = clamp((suppression - 0.15) / 0.85, 0, 1);
      const pulse = 0.62 + 0.38 * Math.sin(now * 0.024 + ag.id * 1.7);
      const jitterX = Math.sin(now * 0.075 + ag.id * 3.1) * deps.dpr * 1.15 * sNorm;
      const jitterY = Math.cos(now * 0.088 + ag.id * 2.3) * deps.dpr * 1.15 * sNorm;
      const haloR = rad * (1.58 + 0.28 * sNorm);

      // Soft pulsing recoil aura under operator
      const auraGrad = c.createRadialGradient(
        cx + jitterX, cy + jitterY, rad * 0.7,
        cx + jitterX, cy + jitterY, haloR * 1.25,
      );
      const auraRgb = suppression > 0.55 ? "239, 68, 68" : "245, 158, 11";
      auraGrad.addColorStop(0, `rgba(${auraRgb}, ${(0.34 * sNorm * pulse).toFixed(3)})`);
      auraGrad.addColorStop(1, `rgba(${auraRgb}, 0)`);
      c.fillStyle = auraGrad;
      c.beginPath();
      c.arc(cx + jitterX, cy + jitterY, haloR * 1.25, 0, Math.PI * 2);
      c.fill();

      // Jagged pulsing amber-red suppression arc around operator
      const nSpikes = 14;
      const span = Math.PI * (0.95 + 1.05 * sNorm);
      const startAng = ag.aim - span * 0.5 + Math.sin(now * 0.015 + ag.id) * 0.08;
      c.strokeStyle = suppression > 0.55
        ? `rgba(239, 68, 68, ${(0.72 + 0.25 * pulse).toFixed(3)})`
        : `rgba(249, 115, 22, ${(0.65 + 0.28 * pulse).toFixed(3)})`;
      c.lineWidth = Math.max(1.5, deps.dpr * (1.45 + 0.75 * sNorm));
      c.lineJoin = "miter";
      c.beginPath();
      for (let k = 0; k <= nSpikes; k++) {
        const u = k / nSpikes;
        const a = startAng + u * span;
        const jag = (k % 2 === 0 ? 1 : -1) * (rad * (0.14 + 0.12 * sNorm));
        const rr = haloR + jag * (0.7 + 0.3 * Math.sin(now * 0.04 + k));
        const px = cx + jitterX + Math.cos(a) * rr;
        const py = cy + jitterY + Math.sin(a) * rr;
        if (k === 0) c.moveTo(px, py);
        else c.lineTo(px, py);
      }
      c.stroke();
    }

    // Ground contact shadow (elevated soft drop shadow when vaulting over barriers!)
    if (isVaulting) {
      c.fillStyle = "rgba(0, 0, 0, 0.34)";
      c.beginPath();
      c.arc(cx + deps.dpr * 4.4, cy + deps.dpr * 5.6, rad * 1.12, 0, Math.PI * 2);
      c.fill();
    } else {
      c.fillStyle = "rgba(0, 0, 0, 0.52)";
      c.beginPath();
      c.arc(cx + deps.dpr * 1.5, cy + deps.dpr * 2, rad * 1.05, 0, Math.PI * 2);
      c.fill();
    }

    // RFC #188 context evade: a short motion streak trailing the operator while the maneuver runs
    if ((ag.evade_ticks | 0) > 0) {
      const sp2 = Math.hypot(ag.step_dx || 0, ag.step_dy || 0);
      const dirA = sp2 > 0.02 ? Math.atan2(ag.step_dy, ag.step_dx) : (ag.aim || 0);
      const len = rad * 2.6;
      const sGrad = c.createLinearGradient(cx, cy, cx - Math.cos(dirA) * len, cy - Math.sin(dirA) * len);
      sGrad.addColorStop(0, "rgba(255, 255, 255, 0.42)");
      sGrad.addColorStop(1, "rgba(255, 255, 255, 0)");
      c.strokeStyle = sGrad;
      c.lineWidth = rad * 1.3;
      c.lineCap = "round";
      c.beginPath();
      c.moveTo(cx, cy);
      c.lineTo(cx - Math.cos(dirA) * len, cy - Math.sin(dirA) * len);
      c.stroke();
    }

    // Glowing White Blind Halo around flash-blinded operators (blind_ticks > 0)
    if (blindTicks > 0) {
      const bSev = Math.max(0.25, Math.min(1, blindTicks / 40));
      const bPulse = (0.72 + 0.28 * Math.sin(now * 0.032 + ag.id)) * bSev;
      const bR = rad * 1.72;
      const bGrad = c.createRadialGradient(cx, cy, rad * 0.65, cx, cy, bR * 1.2);
      bGrad.addColorStop(0, `rgba(255, 255, 255, ${(0.52 * bPulse).toFixed(3)})`);
      bGrad.addColorStop(0.6, `rgba(224, 242, 254, ${(0.28 * bPulse).toFixed(3)})`);
      bGrad.addColorStop(1, "rgba(255, 255, 255, 0)");
      c.fillStyle = bGrad;
      c.beginPath();
      c.arc(cx, cy, bR * 1.2, 0, Math.PI * 2);
      c.fill();

      c.strokeStyle = `rgba(255, 255, 255, ${(0.88 * bPulse).toFixed(3)})`;
      c.lineWidth = Math.max(1.5, deps.dpr * 1.6);
      c.beginPath();
      c.arc(cx, cy, rad * 1.46, 0, Math.PI * 2);
      c.stroke();
    }

    // Diegetic Barrel Aim-Dispersion Wedge (±spread_rad)
    // Tight green/cyan laser (< 3 deg) when counter-strafed; flares warm amber when moving/bloomed!
    if (reloadProg <= 0.01) {
      const bm = (WEAPON_BARREL_M[weapon] ?? 0.96) * tile;
      const wedgeLen = tile * (weapon === 2 ? 5.6 : weapon === 0 ? 3.2 : weapon === 3 ? 3.0 : weapon === 4 ? 1.6 : 4.2);
      const steady = spreadRad < TIGHT_SPREAD_RAD;
      const bloomT = clamp((spreadRad - TIGHT_SPREAD_RAD) / (0.14 - TIGHT_SPREAD_RAD), 0, 1);
      const tickRgb = steady
        ? "52, 211, 153" // crisp emerald-cyan laser
        : bloomT < 0.45
          ? "56, 189, 248"
          : "245, 158, 11"; // flaring amber
      const tickAlpha = steady ? 0.58 : (0.34 + 0.22 * bloomT);

      c.save();
      c.translate(cx, cy);
      c.rotate(ag.aim);
      // Faint translucent dispersion fan near muzzle
      const fanGrad = c.createLinearGradient(bm, 0, bm + wedgeLen, 0);
      fanGrad.addColorStop(0, `rgba(${tickRgb}, ${(steady ? 0.14 : 0.10).toFixed(3)})`);
      fanGrad.addColorStop(1, `rgba(${tickRgb}, 0)`);
      c.fillStyle = fanGrad;
      c.beginPath();
      c.moveTo(bm, 0);
      c.lineTo(bm + Math.cos(-spreadRad) * wedgeLen, Math.sin(-spreadRad) * wedgeLen);
      c.lineTo(bm + Math.cos(spreadRad) * wedgeLen, Math.sin(spreadRad) * wedgeLen);
      c.closePath();
      c.fill();

      // Two razor-thin translucent ticks at ±spread_rad
      c.strokeStyle = `rgba(${tickRgb}, ${tickAlpha.toFixed(3)})`;
      c.lineWidth = Math.max(0.9, deps.dpr * (steady ? 1.05 : 0.9));
      c.beginPath();
      c.moveTo(bm, 0);
      c.lineTo(bm + Math.cos(-spreadRad) * wedgeLen, Math.sin(-spreadRad) * wedgeLen);
      c.moveTo(bm, 0);
      c.lineTo(bm + Math.cos(spreadRad) * wedgeLen, Math.sin(spreadRad) * wedgeLen);
      c.stroke();
      c.restore();
    }

    // Gold glowing aura around Human-controlled or Followed operator
    if (isHuman || isFollowed) {
      const pulse = 0.65 + 0.35 * Math.sin(now * 0.008);
      c.strokeStyle = `rgba(250, 204, 21, ${pulse.toFixed(2)})`;
      c.lineWidth = Math.max(2, deps.dpr * 2.2);
      c.beginPath();
      c.arc(cx, cy, rad * 1.56, 0, Math.PI * 2);
      c.stroke();
    }

    // Distinct Top-Down Weapon Silhouette per weapon class (0=Shotgun, 1=Carbine, 2=DMR)
    c.save();
    c.translate(cx, cy);
    c.rotate(ag.aim);
    if (weapon === 0) {
      // SHOTGUN: Stubby wide tactical barrel + dark receiver + tan pump forend
      c.fillStyle = "#cbd5e1";
      c.fillRect(rad * 0.25, -rad * 0.30, rad * 1.02, rad * 0.60);
      c.fillStyle = "#b45309";
      c.fillRect(rad * 0.56, -rad * 0.34, rad * 0.42, rad * 0.68);
      c.fillStyle = "#0f172a";
      c.fillRect(rad * 1.15, -rad * 0.24, rad * 0.20, rad * 0.48);
    } else if (weapon === 2) {
      // DMR: Long thin precision rifle barrel + scope housing + suppressor tip
      c.fillStyle = "#94a3b8";
      c.fillRect(rad * 0.25, -rad * 0.16, rad * 0.68, rad * 0.32);
      c.fillStyle = "#e2e8f0";
      c.fillRect(rad * 0.85, -rad * 0.11, rad * 1.18, rad * 0.22);
      c.fillStyle = "#38bdf8";
      c.fillRect(rad * 0.42, -rad * 0.09, rad * 0.32, rad * 0.18);
      c.fillStyle = "#0f172a";
      c.fillRect(rad * 1.88, -rad * 0.13, rad * 0.24, rad * 0.26);
    } else if (weapon === 3) {
      // PISTOL (RFC #128 sidearm): a short slide held out in both hands, the shortest gun past the body disc
      c.fillStyle = "#cbd5e1";
      c.fillRect(rad * 0.55, -rad * 0.16, rad * 0.62, rad * 0.32);
      c.fillStyle = "#0f172a";
      c.fillRect(rad * 1.13, -rad * 0.11, rad * 0.15, rad * 0.22);
    } else if (weapon === 4) {
      // KNIFE (dry cascade): a dark grip at the hand, a thin steel blade out past the body disc
      c.fillStyle = "#1e293b";
      c.fillRect(rad * 0.62, -rad * 0.11, rad * 0.38, rad * 0.22);
      c.fillStyle = "#e2e8f0";
      c.beginPath();
      c.moveTo(rad * 1.00, -rad * 0.10);
      c.lineTo(rad * 1.48, -rad * 0.03);
      c.lineTo(rad * 1.56, rad * 0.02);
      c.lineTo(rad * 1.00, rad * 0.10);
      c.closePath();
      c.fill();
    } else {
      // CARBINE: Medium balanced tactical rifle + muzzle brake
      c.fillStyle = "#e2e8f0";
      c.fillRect(rad * 0.28, -rad * 0.20, rad * 1.24, rad * 0.40);
      c.fillStyle = "#475569";
      c.fillRect(rad * 0.40, -rad * 0.14, rad * 0.42, rad * 0.28);
      c.fillStyle = "#0f172a";
      c.fillRect(rad * 1.38, -rad * 0.15, rad * 0.26, rad * 0.30);
    }
    c.restore();

    // Operator Chassis Circle
    c.fillStyle = fillCol;
    c.beginPath();
    c.arc(cx, cy, rad, 0, Math.PI * 2);
    c.fill();

    c.strokeStyle = isHuman ? "#fde047" : rimCol;
    c.lineWidth = Math.max(1.5, deps.dpr * 1.6);
    c.stroke();

    // Crouched Brace compact inner stance ring
    if (isCrouched) {
      c.strokeStyle = "rgba(226, 232, 240, 0.62)";
      c.lineWidth = Math.max(1.0, deps.dpr * 1.05);
      c.setLineDash([2.5 * deps.dpr, 2 * deps.dpr]);
      c.beginPath();
      c.arc(cx, cy, rad * 1.22, 0, Math.PI * 2);
      c.stroke();
      c.setLineDash([]);
    }

    // Crisp Metallic Silver Helmet Dome Arc on forward crown when has_helmet === true
    if (hasHelmet) {
      c.save();
      c.translate(cx, cy);
      c.rotate(ag.aim);
      // Outer steel helmet arc
      c.strokeStyle = "#f1f5f9";
      c.lineWidth = Math.max(2.1, rad * 0.34);
      c.lineCap = "round";
      c.beginPath();
      c.arc(0, 0, rad * 0.86, -Math.PI * 0.52, Math.PI * 0.52);
      c.stroke();
      // Subtle specular glint along upper rim
      c.strokeStyle = "#ffffff";
      c.lineWidth = Math.max(0.9, rad * 0.12);
      c.beginPath();
      c.arc(0, 0, rad * 0.90, -Math.PI * 0.34, Math.PI * 0.14);
      c.stroke();
      c.restore();
    }

    // Centered Role Glyph (B / S / R)
    c.fillStyle = "#ffffff";
    c.font = `900 ${Math.max(8, Math.round(rad * 1.15))}px ui-monospace, monospace`;
    c.textAlign = "center";
    c.textBaseline = "middle";
    c.fillText(ROLE_GLYPH[ag.role] || "?", cx, cy + deps.dpr * 0.4);

    // Curved Translucent Polycarbonate Ballistic Shield in front of operator when shield_up
    if (shieldUp) {
      const shieldFrac = maxShieldHp > 0 ? clamp(shieldHp / maxShieldHp, 0, 1) : 1.0;
      const shR = rad * 1.48;
      const shSpan = Math.PI * 0.44;
      c.save();
      c.translate(cx, cy);
      c.rotate(ag.aim);
      c.lineCap = "round";
      // Soft cyan tactical glow behind curved shield plate
      c.strokeStyle = shieldFrac < 0.30
        ? "rgba(251, 191, 36, 0.34)"
        : "rgba(56, 189, 248, 0.26)";
      c.lineWidth = Math.max(5.5, rad * 0.62);
      c.beginPath();
      c.arc(0, 0, shR, -shSpan, shSpan);
      c.stroke();
      // Main curved translucent polycarbonate body
      c.strokeStyle = "rgba(56, 189, 248, 0.45)";
      c.lineWidth = Math.max(3.6, rad * 0.44);
      c.beginPath();
      c.arc(0, 0, shR, -shSpan, shSpan);
      c.stroke();
      // Steel-trim outer armored arc
      c.strokeStyle = "#cbd5e1";
      c.lineWidth = Math.max(1.3, deps.dpr * 1.35);
      c.beginPath();
      c.arc(0, 0, shR + rad * 0.16, -shSpan * 1.02, shSpan * 1.02);
      c.stroke();
      // Dark inner steel frame lip
      c.strokeStyle = "rgba(30, 41, 59, 0.85)";
      c.lineWidth = Math.max(1.0, deps.dpr * 1.0);
      c.beginPath();
      c.arc(0, 0, shR - rad * 0.16, -shSpan * 0.98, shSpan * 0.98);
      c.stroke();
      // Crisp armored polycarbonate visor slit across center
      c.strokeStyle = "rgba(224, 242, 254, 0.92)";
      c.lineWidth = Math.max(1.6, rad * 0.16);
      c.beginPath();
      c.arc(0, 0, shR, -0.22, 0.22);
      c.stroke();
      c.restore();
    }

    // Reuse shared HUD metrics (single source of truth with opKeepOutAll & drop-tag & K3 obstacles)
    const hm = computeOperatorHudMetrics(ag, rawAg, tile, deps.dpr, isHuman, canvasW, canvasH);
    const {
      edgeM, hasW, hasH, barW, barH, armH, shdH, stH,
      numUtilityPips, pipsW, stackH, bx, by, barsFlipped,
      er, blindPadR, blindX, blindY, blindClearTop, youYRaw,
    } = hm;
    const pillFlipTop = barsFlipped ? cy - rad - 3 * deps.dpr : by - blindClearTop - 3 * deps.dpr;
    const pillClampPad = 1.5 * deps.dpr;
    const resolvePillPos = (tyRaw, tw, th) => {
      const placed = placePosturePill2D(cx, tyRaw, tw, th, pillFlipTop - th, fuseKeepOut);
      if (placed && typeof placed === "object" && Number.isFinite(placed.y)) {
        const left = Number.isFinite(placed.left)
          ? placed.left
          : (hasW ? clamp((Number.isFinite(placed.x) ? placed.x : cx) - tw * 0.5, pillClampPad, Math.max(pillClampPad, canvasW - pillClampPad - tw)) : cx - tw * 0.5);
        return { left, y: placed.y };
      }
      const py = Number.isFinite(placed) ? placed : tyRaw;
      const left = hasW
        ? clamp(cx - tw * 0.5, pillClampPad, Math.max(pillClampPad, canvasW - pillClampPad - tw))
        : cx - tw * 0.5;
      return { left, y: py };
    };

    // Track bottom micro-tag offset so RLD, CRCH, and flipped top-edge blind icon stack cleanly
    let bottomTagY = barsFlipped
      ? (blindTicks >= 4 ? blindY + blindPadR + 2 * deps.dpr : by + stackH + 3 * deps.dpr)
      : cy + rad + 4 * deps.dpr;

    // 360° Draining Amber Reload Progress Ring + crisp RLD micro-tag
    if (reloadProg > 0.005) {
      const rem = clamp(1 - reloadProg, 0, 1);
      const rRing = rad * 1.38;
      // Dark track
      c.strokeStyle = "rgba(15, 23, 42, 0.8)";
      c.lineWidth = Math.max(2.2, deps.dpr * 2.4);
      c.beginPath();
      c.arc(cx, cy, rRing, 0, Math.PI * 2);
      c.stroke();
      // Draining amber arc
      c.strokeStyle = "#fbbf24";
      c.lineWidth = Math.max(2.2, deps.dpr * 2.4);
      c.lineCap = "round";
      c.beginPath();
      c.arc(cx, cy, rRing, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * rem);
      c.stroke();

      // Crisp RLD micro-tag below operator (edge-clamped & anti-overlap against neighboring posture pills/ops)
      const tagFont = Math.max(7.5, Math.round(7.8 * deps.dpr));
      c.font = `900 ${tagFont}px ui-monospace, monospace`;
      const tw = c.measureText("RLD").width + 5 * deps.dpr;
      const th = tagFont + 3.5 * deps.dpr;
      const pPos = resolvePillPos(bottomTagY, tw, th);
      if (pPos.y >= bottomTagY) bottomTagY = pPos.y + th + 2 * deps.dpr;
      c.fillStyle = "rgba(12, 18, 30, 0.9)";
      c.fillRect(pPos.left, pPos.y, tw, th);
      c.strokeStyle = "rgba(251, 191, 36, 0.75)";
      c.lineWidth = Math.max(0.8, deps.dpr * 0.8);
      c.strokeRect(pPos.left, pPos.y, tw, th);
      c.fillStyle = "#fde047";
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.fillText("RLD", pPos.left + tw * 0.5, pPos.y + th * 0.52);
    }

    // Crisp CRCH / PRNE / CNCL / RVLD micro-indicator below a crouched or prone operator (edge-clamped & anti-overlap)
    if (isCrouched) {
      const canShowConceal2d = canShowConcealTag(deps.viewMode, ag.team, !replayState.active && humanState.active);
      const isRvld = isProne && Boolean(ag.prone_revealed);
      const isCncl = isProne && !isRvld && Boolean(ag.prone_concealed) && canShowConceal2d;
      const postureTag = isRvld ? "PRNE · RVLD" : (isCncl ? "PRNE · CNCL" : (isProne ? "PRNE" : "CRCH"));
      const tagFont = Math.max(7, Math.round(7.2 * deps.dpr));
      c.font = `900 ${tagFont}px ui-monospace, monospace`;
      const tw = c.measureText(postureTag).width + 5 * deps.dpr;
      const th = tagFont + 3 * deps.dpr;
      const pPos = resolvePillPos(bottomTagY, tw, th);
      c.fillStyle = "rgba(12, 18, 30, 0.88)";
      c.fillRect(pPos.left, pPos.y, tw, th);
      c.strokeStyle = isRvld
        ? "rgba(251, 191, 36, 0.85)"
        : (isCncl ? "rgba(52, 211, 153, 0.82)" : "rgba(148, 163, 184, 0.65)");
      c.lineWidth = Math.max(0.8, deps.dpr * 0.75);
      c.strokeRect(pPos.left, pPos.y, tw, th);
      c.fillStyle = isRvld ? "#fde047" : (isCncl ? "#6ee7b7" : "#cbd5e1");
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.fillText(postureTag, pPos.left + tw * 0.5, pPos.y + th * 0.52);
    }

    // Floating Mini HP + Kevlar Armor + Ballistic Shield + Stamina Bars above operator
    const hpFrac = clamp((ag.hp || 0) / Math.max(1, ag.max_hp || 100), 0, 1);
    const hpCol = hpFrac > 0.55 ? "#34d399" : hpFrac > 0.28 ? "#fbbf24" : "#ef4444";

    c.fillStyle = "rgba(4, 7, 13, 0.85)";
    c.fillRect(bx - 1, by - 1, barW + 2, barH + 2);
    c.fillStyle = hpCol;
    c.fillRect(bx, by, barW * hpFrac, barH);

    // Razor-thin steel-blue Kevlar Armor sub-bar right below HP
    let nextBarY = by + barH + deps.dpr * 1.1;
    if (maxArmor > 0) {
      const armFrac = clamp(armor / maxArmor, 0, 1);
      c.fillStyle = "rgba(4, 7, 13, 0.82)";
      c.fillRect(bx - 0.5, nextBarY - 0.5, barW + 1, armH + 1);
      c.fillStyle = "#3b82f6";
      c.fillRect(bx, nextBarY, barW * armFrac, armH);
      if (armFrac > 0.02) {
        c.fillStyle = "#93c5fd";
        c.fillRect(bx, nextBarY, barW * armFrac, Math.max(0.7, armH * 0.35));
      }
      nextBarY += armH + deps.dpr * 1.0;
    }

    // Compact glowing cyan Ballistic Shield durability bar (Breacher)
    if (shdH > 0) {
      const shdFrac = clamp(shieldHp / maxShieldHp, 0, 1);
      c.fillStyle = "rgba(4, 7, 13, 0.85)";
      c.fillRect(bx - 0.5, nextBarY - 0.5, barW + 1, shdH + 1);
      c.fillStyle = shieldUp ? "#38bdf8" : "rgba(56, 189, 248, 0.48)";
      c.fillRect(bx, nextBarY, barW * shdFrac, shdH);
      if (shdFrac > 0.02 && shieldUp) {
        c.fillStyle = "#e0f2fe";
        c.fillRect(bx, nextBarY, barW * shdFrac, Math.max(0.6, shdH * 0.35));
      }
      nextBarY += shdH + deps.dpr * 1.0;
    }

    // Thin stamina bar underneath Armor/HP
    c.fillStyle = "rgba(4, 7, 13, 0.72)";
    c.fillRect(bx, nextBarY, barW, stH);
    c.fillStyle = "rgba(56, 189, 248, 0.85)";
    c.fillRect(bx, nextBarY, barW * clamp(ag.stamina || 0, 0, 1), stH);

    // Crisp White Eye-Slash Blind Icon (above bars, or below flipped top-edge bars; canvas-edge clamped)
    if (blindTicks >= 4) {
      c.save();
      c.fillStyle = "rgba(8, 14, 24, 0.82)";
      c.beginPath();
      c.arc(blindX, blindY, blindPadR, 0, Math.PI * 2);
      c.fill();
      // Stylized eye outline
      c.strokeStyle = "#ffffff";
      c.lineWidth = Math.max(1.1, deps.dpr * 1.15);
      c.beginPath();
      c.ellipse(blindX, blindY, er * 0.95, er * 0.52, 0, 0, Math.PI * 2);
      c.stroke();
      // Diagonal slash across eye
      c.strokeStyle = "#f8fafc";
      c.lineWidth = Math.max(1.4, deps.dpr * 1.4);
      c.beginPath();
      c.moveTo(blindX - er * 0.9, blindY + er * 0.75);
      c.lineTo(blindX + er * 0.9, blindY - er * 0.75);
      c.stroke();
      c.restore();
    }

    // Tiny utility charge pips beside HP bar (crimson for HE: Breacher under Era-7, Scout under LEGACY_LOADOUT)
    const legacyScoutHe = ((ruleFlags & RULE_HE_GRENADES) !== 0) && ((ruleFlags & RULE_LEGACY_LOADOUT) !== 0) && ag.role === 2;
    const utilCount = ag.smokes || 0;
    const heCount = ag.he_charges || 0;
    const pipR = deps.dpr * 1.3;
    for (let s = 0; s < utilCount + heCount; s++) {
      const pipXRaw = bx + barW + (s + 1) * deps.dpr * 3.2;
      const pipX = hasW
        ? clamp(pipXRaw, edgeM + pipR, Math.max(edgeM + pipR, canvasW - edgeM - pipR))
        : pipXRaw;
      c.fillStyle = (legacyScoutHe || s >= utilCount) ? "#ef4444" : "#cbd5e1";
      c.beginPath();
      c.arc(pipX, by + barH * 0.5, pipR, 0, Math.PI * 2);
      c.fill();
    }

    // Diegetic Cover Shield Pip: crisp tiny cyan shield chevron badge beside operator (flipped/clamped near edges)
    if (inCover) {
      const sw = Math.max(4.6, rad * 0.62);
      const sh = Math.max(5.4, rad * 0.74);
      const sxRight = cx + rad * 1.24;
      const sxRaw = (hasW && sxRight + sw * 0.6 > canvasW - edgeM) ? cx - rad * 1.24 : sxRight;
      const sx = hasW ? clamp(sxRaw, edgeM + sw * 0.6, Math.max(edgeM + sw * 0.6, canvasW - edgeM - sw * 0.6)) : sxRaw;
      const syRaw = cy - rad * 0.55;
      const sy = hasH ? clamp(syRaw, edgeM + sh * 0.6, Math.max(edgeM + sh * 0.6, canvasH - edgeM - sh * 0.6)) : syRaw;
      c.save();
      c.translate(sx, sy);
      // Dark tactical shield silhouette
      c.fillStyle = "rgba(6, 14, 26, 0.92)";
      c.strokeStyle = "#38bdf8";
      c.lineWidth = Math.max(1.1, deps.dpr * 1.15);
      c.lineJoin = "round";
      c.beginPath();
      c.moveTo(0, -sh * 0.56);
      c.lineTo(sw * 0.54, -sh * 0.28);
      c.lineTo(sw * 0.46, sh * 0.18);
      c.lineTo(0, sh * 0.58);
      c.lineTo(-sw * 0.46, sh * 0.18);
      c.lineTo(-sw * 0.54, -sh * 0.28);
      c.closePath();
      c.fill();
      c.stroke();
      // Crisp inner cyan chevron
      c.strokeStyle = "#bae6fd";
      c.lineWidth = Math.max(1.0, deps.dpr * 1.0);
      c.lineCap = "round";
      c.beginPath();
      c.moveTo(-sw * 0.24, sh * 0.05);
      c.lineTo(0, -sh * 0.18);
      c.lineTo(sw * 0.24, sh * 0.05);
      c.stroke();
      c.restore();
    }

    if (isHuman && !deps.showNameplates) {
      const youFont = Math.max(8, Math.round(8.5 * deps.dpr));
      c.fillStyle = "#fde047";
      c.font = `900 ${youFont}px ui-monospace, monospace`;
      const youW = c.measureText("YOU").width;
      const yx = hasW ? clamp(cx, edgeM + youW * 0.5, Math.max(edgeM + youW * 0.5, canvasW - edgeM - youW * 0.5)) : cx;
      const yy = hasH ? clamp(youYRaw, edgeM + youFont * 0.5, Math.max(edgeM + youFont * 0.5, canvasH - edgeM - youFont * 0.5)) : youYRaw;
      c.fillText("YOU", yx, yy);
    }

    c.restore();
  }

  function drawBeliefGhost(c, gh, tile, now) {
    const cx = gh.x * tile;
    const cy = gh.y * tile;
    const isJepa = gh.source === "jepa";
    const conf = clamp(gh.belief_share ?? gh.conf ?? 0.5, 0, 1.0);
    const isBlueTarget = gh.team === 1;
    const rgb = isBlueTarget ? "56, 189, 248" : "251, 113, 133";
    const memRgb = isBlueTarget ? "125, 194, 224" : "224, 148, 162";

    c.save();
    if (isJepa) {
      if (gh.belief_source === "spatial_wm" && gh.post_contact === false) {
        c.restore();
        return;
      }
      // Soft translucent uncertainty ring sized to spread_m (no pinpoint dot, no fake "XX%" pill).
      const spreadR = Math.max(8 * deps.dpr, (Number(gh.spread_m) || 5.2) * tile);
      const aFill = clamp(0.06 + 0.14 * Math.sqrt(conf), 0.04, 0.22);
      const aStroke = clamp(0.20 + 0.44 * Math.sqrt(conf), 0.16, 0.64);
      const grad = c.createRadialGradient(cx, cy, spreadR * 0.12, cx, cy, spreadR);
      grad.addColorStop(0, `rgba(${rgb}, ${aFill.toFixed(3)})`);
      grad.addColorStop(0.75, `rgba(${rgb}, ${(aFill * 0.45).toFixed(3)})`);
      grad.addColorStop(1, `rgba(${rgb}, 0)`);
      c.fillStyle = grad;
      c.beginPath();
      c.arc(cx, cy, spreadR, 0, Math.PI * 2);
      c.fill();

      c.save();
      c.translate(cx, cy);
      c.rotate(-now * 0.0008);
      c.strokeStyle = `rgba(${rgb}, ${aStroke.toFixed(3)})`;
      c.lineWidth = Math.max(1.3, deps.dpr * 1.45);
      c.setLineDash([5 * deps.dpr, 4 * deps.dpr]);
      c.beginPath();
      c.arc(0, 0, spreadR, 0, Math.PI * 2);
      c.stroke();
      c.restore();
    } else {
      // Independent MEM last-seen marker: hollow dashed diamond + "MEM 2.4s" age badge.
      const sz = Math.max(7 * deps.dpr, tile * 1.15);
      const aMem = clamp(0.32 + 0.56 * conf, 0.25, 0.88);
      c.save();
      c.translate(cx, cy);
      c.rotate(Math.PI / 4);
      c.strokeStyle = `rgba(${memRgb}, ${aMem.toFixed(3)})`;
      c.lineWidth = Math.max(1.4, deps.dpr * 1.45);
      c.setLineDash([3.5 * deps.dpr, 2.5 * deps.dpr]);
      c.strokeRect(-sz * 0.5, -sz * 0.5, sz, sz);
      c.restore();

      const ageLabel = Number.isFinite(gh.age_s) ? `MEM ${gh.age_s.toFixed(1)}s` : "MEM";
      c.font = `800 ${Math.max(8, Math.round(8.5 * deps.dpr))}px ui-monospace, monospace`;
      c.textAlign = "center";
      const tw = c.measureText(ageLabel).width + 6 * deps.dpr;
      const th = 12 * deps.dpr;
      const ly = cy - sz * 0.78 - th - 2 * deps.dpr;
      c.fillStyle = "rgba(6, 10, 18, 0.76)";
      c.fillRect(cx - tw / 2, ly, tw, th);
      c.fillStyle = `rgba(${memRgb}, 0.94)`;
      c.fillText(ageLabel, cx, ly + th - 3 * deps.dpr);
    }
    c.restore();
  }

  const RADIO_CAT_COLORS = {
    combat: "#fb7185",
    utility: "#f59e0b",
    medical: "#34d399",
    move: "#38bdf8",
    emergent: "#a78bfa",
  };

  function traceRoundedRect2D(c, x, y, w, h, r) {
    const rad = Math.min(r, w * 0.5, h * 0.5);
    c.beginPath();
    c.moveTo(x + rad, y);
    c.arcTo(x + w, y, x + w, y + h, rad);
    c.arcTo(x + w, y + h, x, y + h, rad);
    c.arcTo(x, y + h, x, y, rad);
    c.arcTo(x, y, x + w, y, rad);
    c.closePath();
  }

  function drawNameplatesAndRadio2D(c, displayFrame, agents, tile, canvasW, canvasH, now, isVisibleInView, humanAgentId, rawAgentById = null, fusePillBox = null) {
    const killEntries = getActiveKillEntries();
    const pulsedAgents = getActivePulsedAgents(displayFrame, now);
    const humanActiveNow = !replayState.active && humanState.active;
    const plates = buildVisibleNameplates({
      agents,
      radioCallouts: displayFrame.radio_callouts || [],
      killEntries,
      deadMarkers: replayState.active ? null : deadMarkers,
      currentTick: displayFrame.tick || 0,
      teamSize: displayFrame.team_size,
      humanSeat: displayFrame.human_seat ?? -1,
      humanAgentId,
      humanActive: humanActiveNow,
      viewMode: deps.viewMode,
      isVisibleInView,
      registry: deps.callsignRegistry,
      showNameplates: deps.showNameplates,
      showRadio: deps.showRadio,
      showDeathMarkers: deps.showDeathMarkers,
      pulsedAgents,
    });
    if (plates.length === 0) return 0;

    // Quiet style: boxless outlined call-sign text. Idle detail follows zoom
    // (dot -> initials -> full name); events bring the full name forward.
    const pxPerTile = tile / Math.max(1, deps.dpr);
    const rawTier2D = resolveLabelTier(pxPerTile);
    const tier = deps.compactNameplates && rawTier2D === "full" ? "initials" : rawTier2D;
    deps.last2DLabelTier = tier;
    const zoomScale = clamp(pxPerTile / 13.5, 0.85, 1.2);
    const nameFontPx = Math.max(8, Math.round(8.8 * deps.dpr * zoomScale));
    const statusFontPx = Math.max(7, Math.round(7.2 * deps.dpr * zoomScale));
    const nameFont = `700 ${nameFontPx}px Inter, system-ui, -apple-system, "Segoe UI", sans-serif`;
    const initialsFont = `800 ${Math.max(7, Math.round(7.8 * deps.dpr * zoomScale))}px ui-monospace, "JetBrains Mono", Menlo, monospace`;
    const statusFont = `800 ${statusFontPx}px ui-monospace, "JetBrains Mono", Menlo, monospace`;
    const marginX = 4 * deps.dpr;
    const marginTop = 4 * deps.dpr;
    const baseRad = Math.max(4.5, tile * 0.58);
    const barH = Math.max(3, deps.dpr * 2.8);
    const haloW = Math.max(2, 2.6 * deps.dpr);

    // Operator body + full HP/armor/shield/stamina stack + flipped posture-pill keep-out obstacles so nudging never covers them
    const obstacles = [];
    for (let i = 0; i < agents.length; i++) {
      const ag = agents[i];
      if (!ag || !ag.alive || ag.downed) continue;
      if (!isVisibleInView(ag.x, ag.y, ag.team, ag)) continue;
      const rawAg = rawAgentFor(rawAgentById, ag);
      const isHum = humanActiveNow && ag.id === humanAgentId;
      const hm = computeOperatorHudMetrics(ag, rawAg, tile, deps.dpr, isHum, canvasW, canvasH);
      obstacles.push({
        x: (hm.x0 + hm.x1) * 0.5,
        y: (hm.y0 + hm.y1) * 0.5,
        halfW: Math.max(0.5, (hm.x1 - hm.x0) * 0.5),
        halfH: Math.max(0.5, (hm.y1 - hm.y0) * 0.5),
      });
    }
    const postureObs = postureBoxesToObstacles(deps.postureBoxes2D, deps.postureBoxes2DCount, deps.dpr);
    for (let i = 0; i < postureObs.length; i++) obstacles.push(postureObs[i]);
    if (fusePillBox) {
      obstacles.push({
        x: fusePillBox.cx,
        y: fusePillBox.pillYCenter,
        halfW: fusePillBox.pillW * 0.5,
        halfH: fusePillBox.pillH * 0.5,
      });
    }

    c.save();
    const shown = [];
    const layoutInputs = [];
    for (let i = 0; i < plates.length; i++) {
      const plate = plates[i];
      const label = planQuietLabel(plate, tier);
      if (!label.visible || label.alpha <= 0.005) continue;
      const font = label.emphasized || tier === "full" ? nameFont : initialsFont;
      c.font = font;
      const nameW = label.text ? c.measureText(label.text).width : 0;
      c.font = statusFont;
      const statusW = label.statusText ? c.measureText(label.statusText).width : 0;
      const lineH = nameFontPx * 1.15;
      const textH = (label.text ? lineH : 0) + (label.statusText ? statusFontPx * 1.2 : 0);
      const boxW = Math.max(nameW, statusW) + haloW * 2;
      const boxH = textH + haloW;

      const ag = plate.agent;
      let anchorY;
      if (plate.kind === "dead") {
        anchorY = plate.y * tile - Math.max(5.5, tile * 0.56) - boxH * 0.5 - 1.5 * deps.dpr;
      } else {
        const rawAg = rawAgentFor(rawAgentById, ag);
        const isHum = humanActiveNow && ag && ag.id === humanAgentId;
        const hm = ag
          ? computeOperatorHudMetrics(ag, rawAg, tile, deps.dpr, isHum, canvasW, canvasH)
          : null;
        if (hm && hm.barsFlipped) {
          // Top-edge operator: HP/armor/shield/blind stack flipped below disc, so anchor callsign below it (never clamped onto y=marginTop over the bar!)
          anchorY = hm.y1 + boxH * 0.5 + 1.5 * deps.dpr;
        } else if (hm) {
          anchorY = hm.y0 - boxH * 0.5 - 1.5 * deps.dpr;
        } else {
          const stanceScale = ag && ag.vaulting ? 1.22 : (ag && ag.prone ? 0.78 : (ag && ag.crouched ? 0.90 : 1.0));
          const rad = baseRad * stanceScale;
          anchorY = plate.y * tile - rad - barH * 2.4 - boxH * 0.5 - 1.5 * deps.dpr;
        }
      }
      shown.push({ plate, label, font, boxW, boxH, lineH });
      layoutInputs.push({
        id: `${plate.kind}:${plate.id}`,
        anchorX: plate.x * tile,
        anchorY,
        width: boxW,
        height: boxH,
        priority: plate.priority,
      });
    }

    const placed = resolveNameplateLayout(layoutInputs, {
      upDir: -1,
      padX: 2.0 * deps.dpr,
      padY: 1.5 * deps.dpr,
      minX: marginX,
      maxX: Math.max(marginX + 1, canvasW - marginX),
      minY: marginTop,
      maxY: Math.max(marginTop + 1, canvasH - marginTop),
      obstacles,
    });

    c.textAlign = "center";
    c.textBaseline = "middle";
    c.lineJoin = "round";
    for (let i = 0; i < shown.length; i++) {
      const { plate, label, font, boxW, boxH, lineH } = shown[i];
      const pos = placed[i];
      const pulsed = plate.pulseStrength > 0.02;
      const isBlue = plate.team === "blue";
      const isHuman = Boolean(plate.isHuman);
      const nameCol = pulsed ? "#fef08a" : (isHuman ? "#fef08a" : (isBlue ? "#7dd3fc" : "#fda4af"));
      const top = pos.y - boxH * 0.5;
      pushPlacedBox2D(pos.x - boxW * 0.5, top, pos.x + boxW * 0.5, top + boxH);

      c.save();
      c.globalAlpha = label.alpha;
      if (pos.nudged) {
        c.globalAlpha = label.alpha * 0.45;
        c.strokeStyle = isBlue ? "rgba(56, 189, 248, 0.8)" : "rgba(251, 113, 133, 0.8)";
        c.lineWidth = Math.max(0.8, 0.9 * deps.dpr);
        c.beginPath();
        c.moveTo(pos.x, top + boxH);
        c.lineTo(pos.anchorX, pos.anchorY + boxH * 0.5);
        c.stroke();
        c.globalAlpha = label.alpha;
      }
      c.lineWidth = haloW;
      c.strokeStyle = "rgba(6, 10, 16, 0.88)";
      let y = top + haloW * 0.5;
      if (label.statusText) {
        const sy = y + statusFontPx * 0.6;
        c.font = statusFont;
        c.strokeText(label.statusText, pos.x, sy);
        c.fillStyle = plate.statusEmergent ? "#ddd6fe" : (RADIO_CAT_COLORS[plate.statusCategory] || "#c4b5fd");
        c.fillText(label.statusText, pos.x, sy);
        y += statusFontPx * 1.2;
      }
      if (label.text) {
        const ny = y + lineH * 0.5;
        c.font = font;
        if (pulsed) {
          c.shadowColor = "rgba(250, 204, 21, 0.6)";
          c.shadowBlur = 6 * deps.dpr;
        }
        c.strokeText(label.text, pos.x, ny);
        c.shadowBlur = 0;
        c.fillStyle = plate.kind === "dead" && !pulsed ? (isBlue ? "#bae6fd" : "#fecdd3") : nameCol;
        c.fillText(label.text, pos.x, ny);
      }
      c.restore();
    }

    c.restore();
    return shown.length;
  }

  function drawTeamComms2D(c, displayFrame, tile, now) {
    const comms = displayFrame && displayFrame.comms;
    if (!comms || !comms.enabled) return;

    // 1. K2 Shared Contact Memory Markers (fading diamond + freshness age ring)
    const contacts = Array.isArray(comms.shared_contacts) ? comms.shared_contacts : [];
    for (let i = 0; i < contacts.length; i++) {
      const sc = contacts[i];
      if (deps.viewMode === "blue" && sc.team !== 1) continue;
      if (deps.viewMode === "red" && sc.team !== 0) continue;
      const age = Math.max(0, Math.min(1, Number(sc.age_norm || 0)));
      const fresh = 1 - age;
      const alpha = Math.max(0.18, fresh * 0.9);
      const px = sc.x * tile;
      const py = sc.y * tile;
      const r = Math.max(5.5 * deps.dpr, tile * 0.56);
      const col = sc.shared ? "#f97316" : "#fbbf24";

      c.save();
      c.globalAlpha = alpha;
      // Outer age ring (sweeps clockwise from 12 o'clock proportional to remaining freshness)
      c.strokeStyle = col;
      c.lineWidth = Math.max(1.5, 1.8 * deps.dpr);
      c.beginPath();
      c.arc(px, py, r, -Math.PI * 0.5, -Math.PI * 0.5 + Math.PI * 2 * Math.max(0.08, fresh));
      c.stroke();

      // Inner contact diamond
      const dr = r * 0.48;
      c.fillStyle = sc.shared ? "rgba(249, 115, 22, 0.35)" : "rgba(251, 191, 36, 0.25)";
      c.beginPath();
      c.moveTo(px, py - dr);
      c.lineTo(px + dr, py);
      c.lineTo(px, py + dr);
      c.lineTo(px - dr, py);
      c.closePath();
      c.fill();
      c.stroke();

      if (sc.shared) {
        c.font = `700 ${Math.round(8.5 * deps.dpr)}px ui-monospace, monospace`;
        c.textAlign = "center";
        c.textBaseline = "bottom";
        c.lineJoin = "round";
        c.strokeStyle = "rgba(4, 7, 13, 0.9)";
        c.lineWidth = Math.max(2, 2.8 * deps.dpr);
        c.strokeText("SHARED", px, py - r - 2 * deps.dpr);
        c.fillStyle = "#fed7aa";
        c.fillText("SHARED", px, py - r - 2 * deps.dpr);
      }
      c.restore();
    }

    // 2. K8 Map Callout Icons at 4m quantized anchor positions
    const markers = deps.commsState.getMarkers(displayFrame.tick || 0);
    for (let i = 0; i < markers.length; i++) {
      const mk = markers[i];
      if (deps.viewMode === "blue" && mk.team !== 1) continue;
      if (deps.viewMode === "red" && mk.team !== 0) continue;
      const fresh = Math.max(0, 1 - Number(mk.ageNorm || 0));
      if (fresh <= 0.02) continue;
      const px = mk.x * tile;
      const py = mk.y * tile;
      const pulse = 1 + 0.14 * Math.sin(now * 0.012 + i);
      const r = Math.max(7.5 * deps.dpr, tile * 0.65) * pulse;
      const col = mk.color || "#38bdf8";

      c.save();
      c.globalAlpha = Math.min(1, fresh * 1.15);
      c.fillStyle = "rgba(8, 12, 20, 0.86)";
      c.strokeStyle = col;
      c.lineWidth = Math.max(1.5, 1.8 * deps.dpr);
      c.beginPath();
      c.arc(px, py, r, 0, Math.PI * 2);
      c.fill();
      c.stroke();

      c.fillStyle = col;
      c.font = `800 ${Math.round(9.5 * deps.dpr)}px ui-monospace, monospace`;
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.fillText(mk.icon || "!", px, py + 0.5 * deps.dpr);

      if (mk.text) {
        c.font = `700 ${Math.round(8.5 * deps.dpr)}px ui-monospace, monospace`;
        c.textBaseline = "top";
        c.strokeStyle = "rgba(4, 7, 13, 0.92)";
        c.lineWidth = 3 * deps.dpr;
        c.strokeText(mk.text, px, py + r + 2 * deps.dpr);
        c.fillStyle = "#f8fafc";
        c.fillText(mk.text, px, py + r + 2 * deps.dpr);
      }
      c.restore();
    }
  }

  function drawAllyStatusBadges2D(c, displayFrame, agents, tile, canvasW, canvasH, isVisibleInView, rawAgentById = null, fusePillBox = null, humanAgentId = -1) {
    const comms = displayFrame && displayFrame.comms;
    if (!comms || !comms.enabled) return;
    const statuses = Array.isArray(comms.ally_statuses) ? comms.ally_statuses : [];
    if (statuses.length === 0) return;

    const dpr = Math.max(1, deps.dpr);
    const pxPerTile = tile / dpr;
    const fontPx = Math.max(7, Math.round(8 * dpr));
    const haloW = Math.max(2, 2.8 * dpr);
    const boxH = fontPx * 1.15 + haloW;
    const baseRad = Math.max(4.5, tile * 0.58);
    const marginX = 4 * dpr;
    const marginY = 4 * dpr;

    const agentById = new Map();
    const obstacles = [];
    for (let i = 0; i < agents.length; i++) {
      const ag = agents[i];
      if (!ag) continue;
      agentById.set(ag.id, ag);
      if (!ag.alive || ag.downed) continue;
      if (!isVisibleInView(ag.x, ag.y, ag.team, ag)) continue;
      const rawAg = rawAgentFor(rawAgentById, ag);
      const isHum = !replayState.active && humanState.active && ag.id === humanAgentId;
      const hm = computeOperatorHudMetrics(ag, rawAg, tile, dpr, isHum, canvasW, canvasH);
      obstacles.push({
        x: (hm.x0 + hm.x1) * 0.5,
        y: (hm.y0 + hm.y1) * 0.5,
        halfW: Math.max(0.5, (hm.x1 - hm.x0) * 0.5),
        halfH: Math.max(0.5, (hm.y1 - hm.y0) * 0.5),
      });
    }

    // Also keep clear of already-placed callsign/nameplate boxes (step 13b) and posture pills (step 8).
    for (let i = 0; i < deps.placedBoxCount2D; i++) {
      const b = placedBoxes2D[i];
      obstacles.push({
        x: (b.x0 + b.x1) * 0.5,
        y: (b.y0 + b.y1) * 0.5,
        halfW: Math.max(0.5, (b.x1 - b.x0) * 0.5),
        halfH: Math.max(0.5, (b.y1 - b.y0) * 0.5),
      });
    }
    const postureObs = postureBoxesToObstacles(deps.postureBoxes2D, deps.postureBoxes2DCount, dpr);
    for (let i = 0; i < postureObs.length; i++) obstacles.push(postureObs[i]);
    if (fusePillBox) {
      obstacles.push({
        x: fusePillBox.cx,
        y: fusePillBox.pillYCenter,
        halfW: fusePillBox.pillW * 0.5,
        halfH: fusePillBox.pillH * 0.5,
      });
    }

    c.save();
    c.font = `700 ${fontPx}px ui-monospace, monospace`;
    c.textAlign = "center";
    c.textBaseline = "middle";
    c.lineJoin = "round";

    const items = [];
    const meta = [];
    for (let i = 0; i < statuses.length; i++) {
      const st = statuses[i];
      if (deps.viewMode === "blue" && st.team !== 1) continue;
      if (deps.viewMode === "red" && st.team !== 0) continue;
      const badges = formatAllyStatusBadges(st);
      if (badges.length === 0) continue;
      const primaryText = badges[0].text;
      const hasSecondary = badges.length > 1;
      const fullText = badges.slice(0, 2).map((b) => b.text).join("·");
      const primaryW = c.measureText(primaryText).width + haloW * 1.8;
      const fullW = hasSecondary ? c.measureText(fullText).width + haloW * 1.8 : primaryW;

      const ag = matchAllyStatusAgent(st, agents, agentById);
      const stanceScale = ag && ag.vaulting ? 1.22 : (ag && ag.prone ? 0.78 : (ag && ag.crouched ? 0.90 : 1.0));
      const rad = baseRad * stanceScale;
      const shieldDown = ag && ag.shield_up && Math.sin(ag.aim || 0) > 0.3 ? rad * 1.48 + 2 * dpr : 0;
      const baseTopY = computeAllyBadgeAnchorY({ stY: st.y, tile, dpr, rad, ag, st, shieldDown });
      const tone = badges[0].tone;
      const fill = tone === "danger" ? "#fca5a5" : (tone === "warn" ? "#fde047" : (tone === "good" ? "#86efac" : "#bae6fd"));

      items.push({
        id: ag ? ag.id : (st.agent_id ?? i),
        anchorX: st.x * tile,
        anchorY: baseTopY + boxH * 0.5,
        agentX: st.x * tile,
        agentY: st.y * tile,
        agentRad: rad,
        primaryText,
        fullText,
        hasSecondary,
        primaryW,
        fullW,
        height: boxH,
        priority: ALLY_BADGE_PRIORITY[badges[0].key] || 0,
      });
      meta.push({ fill, tone });
    }

    if (items.length === 0) {
      c.restore();
      return;
    }

    const placed = layoutAllyStatusBadges(items, resolveNameplateLayout, {
      dpr,
      pxPerTile,
      stackDistPx: 18,
      zoomCollapsePx: 10,
      padX: 2.5 * dpr,
      padY: 1.5 * dpr,
      minX: marginX,
      maxX: Math.max(marginX + 1, canvasW - marginX),
      minY: marginY,
      maxY: Math.max(marginY + 1, canvasH - marginY),
      obstacles,
    });

    const leaderThresh = Math.max(6 * dpr, boxH * 0.65);
    // Pass 1: register placed boxes and draw all leader lines underneath badge text.
    for (let i = 0; i < placed.length; i++) {
      const pos = placed[i];
      const { fill } = meta[i];
      const it = items[i];
      pushPlacedBox2D(pos.x - pos.width * 0.5, pos.y - pos.height * 0.5, pos.x + pos.width * 0.5, pos.y + pos.height * 0.5);

      if (!pos.nudged) continue;
      const seg = computeBadgeLeaderSegment({
        posX: pos.x,
        posY: pos.y,
        width: pos.width,
        height: pos.height,
        agentX: it.agentX,
        agentY: it.agentY,
        agentRad: it.agentRad,
        anchorX: pos.anchorX,
        anchorY: pos.anchorY,
        leaderThresh,
      });
      if (!seg) continue;
      c.save();
      c.globalAlpha = 0.4;
      c.strokeStyle = fill;
      c.lineWidth = Math.max(0.8, 0.85 * dpr);
      c.beginPath();
      c.moveTo(seg.x0, seg.y0);
      c.lineTo(seg.x1, seg.y1);
      c.stroke();
      c.restore();
    }

    // Pass 2: draw all haloed badge labels above leader lines.
    c.strokeStyle = "rgba(4, 7, 13, 0.9)";
    c.lineWidth = haloW;
    for (let i = 0; i < placed.length; i++) {
      const pos = placed[i];
      const { fill } = meta[i];
      c.strokeText(pos.text, pos.x, pos.y);
      c.fillStyle = fill;
      c.fillText(pos.text, pos.x, pos.y);
    }
    c.restore();
  }

  function drawReticle(c, x, y, scale) {
    const r = 9 * scale;
    c.save();
    c.strokeStyle = "#38bdf8";
    c.lineWidth = Math.max(1.4, 1.5 * scale);
    c.beginPath();
    c.arc(x, y, r, 0, Math.PI * 2);
    c.moveTo(x - r * 1.5, y); c.lineTo(x - r * 0.55, y);
    c.moveTo(x + r * 0.55, y); c.lineTo(x + r * 1.5, y);
    c.moveTo(x, y - r * 1.5); c.lineTo(x, y - r * 0.55);
    c.moveTo(x, y + r * 0.55); c.lineTo(x, y + r * 1.5);
    c.stroke();
    c.fillStyle = "#fde047";
    c.beginPath();
    c.arc(x, y, 1.8 * scale, 0, Math.PI * 2);
    c.fill();
    c.restore();
  }

  return {
    KNIFE_SLASH_MS,
    isKnifeTracer,
    render2DCanvas,
  };
}
