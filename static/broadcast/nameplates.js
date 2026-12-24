/**
 * Operator call-sign nameplate data model, honest-view fog-of-war gating,
 * radio status-tag merging, kill-feed highlight pulses, and AABB collision
 * layout resolver shared by both 2D radar and 2.5D diorama renderers.
 *
 * Pure ES module with zero DOM dependencies so every rule (call-sign parity,
 * fog-of-war fail-closed gating, merged status tags, death-plate decay,
 * kill-feed pulsing, and overlap/obstacle avoidance) runs directly in Node.js
 * and browser environments.
 */

import { MAX_SEATS_PER_TEAM, ROLE_NAMES, ROLE_SHORTS, normalizeTeam } from "./callsigns.js?v=1";

export const POLICY_HZ = 20;
export const DEFAULT_DEATH_PLATE_TTL_TICKS = 70; // 3.5 s at 20 Hz
export const DEFAULT_DEATH_PLATE_FADE_TICKS = 24; // 1.2 s fade tail
export const DEFAULT_KILL_PULSE_TICKS = 44; // 2.2 s pulse on kill-feed arrival
export const DEFAULT_TAP_PULSE_MS = 2400; // 2.4 s pulse after tapping a kill-feed row

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function parseOptionalInt(val) {
  return typeof val === "number" && Number.isInteger(val) ? val : null;
}

function parseOptionalNonNegInt(val) {
  return typeof val === "number" && Number.isInteger(val) && val >= 0 ? val : null;
}

function safeNormalizeTeam(rawTeam, fallbackAgentId, teamSize) {
  try {
    if (rawTeam !== null && rawTeam !== undefined) {
      return normalizeTeam(rawTeam);
    }
  } catch (_) {
    // Fall through to agentId inference.
  }
  if (fallbackAgentId !== null && teamSize > 0 && fallbackAgentId < 2 * teamSize) {
    return fallbackAgentId < teamSize ? "red" : "blue";
  }
  return "unknown";
}

function teamCodeFromCanonical(canonicalTeam) {
  if (canonicalTeam === "red") return 0;
  if (canonicalTeam === "blue") return 1;
  return -1;
}

/**
 * Resolve the effective spectator camera mode: during Human Drop-In the player
 * is always locked to Red Honest view (engine team 0).
 *
 * @param {string | null | undefined} viewMode
 * @param {boolean} [humanActive]
 * @returns {"xray" | "blue" | "red"}
 */
export function resolveEffectiveViewMode(viewMode, humanActive = false) {
  if (humanActive) return "red";
  if (viewMode === "blue" || viewMode === "red") return viewMode;
  return "xray";
}

/**
 * Honest-view fog-of-war rule for operator nameplates (living and dead).
 *
 * - `"xray"` (when not Drop-In human): all operators are visible.
 * - `"blue"` (engine team 1): Blue teammates are always visible; Red enemies
 *   are visible ONLY when `isVisibleInView(x, y, teamCode)` explicitly returns
 *   `true`. Fails closed (`false`) if coordinates or the visibility callback
 *   are missing.
 * - `"red"` (engine team 0) or `humanActive === true`: Red teammates are
 *   always visible; Blue enemies are visible ONLY when `isVisibleInView`
 *   explicitly returns `true`. Fails closed otherwise.
 *
 * @param {object} params
 * @param {string} params.viewMode
 * @param {number | string | null | undefined} params.team
 * @param {number} params.x
 * @param {number} params.y
 * @param {((x: number, y: number, teamCode: number, target?: object | number | null) => boolean) | null | undefined} [params.isVisibleInView]
 * @param {object | number | null} [params.agent]
 * @param {boolean} [params.humanActive]
 * @returns {boolean}
 */
export function canShowNameplate({ viewMode, team, x, y, agent = null, isVisibleInView, humanActive = false }) {
  const mode = resolveEffectiveViewMode(viewMode, humanActive);
  if (mode === "xray") return true;

  let canonicalTeam = "unknown";
  try {
    if (team !== null && team !== undefined) canonicalTeam = normalizeTeam(team);
  } catch (_) {
    canonicalTeam = "unknown";
  }
  if (mode === "blue" && canonicalTeam === "blue") return true;
  if (mode === "red" && canonicalTeam === "red") return true;

  if (typeof isVisibleInView !== "function") return false;
  if (typeof x !== "number" || !Number.isFinite(x) || typeof y !== "number" || !Number.isFinite(y)) {
    return false;
  }
  const teamCode = teamCodeFromCanonical(canonicalTeam);
  return isVisibleInView(x, y, teamCode, agent) === true;
}

/**
 * Honest-view team-encryption rule for tactical radio status tags
 * ("PUSHING", "SHIELD UP", "FLANK A", etc.).
 *
 * Radio callouts are strictly team-encrypted in Blue/Red Honest views and
 * during Human Drop-In, even if an enemy operator is currently in line of sight.
 * Only X-ray spectator view reveals both teams' radio tags.
 *
 * @param {object} params
 * @param {string} params.viewMode
 * @param {number | string | null | undefined} params.team
 * @param {boolean} [params.humanActive]
 * @returns {boolean}
 */
export function canShowRadioTag({ viewMode, team, humanActive = false }) {
  const mode = resolveEffectiveViewMode(viewMode, humanActive);
  if (mode === "xray") return true;
  let canonicalTeam = "unknown";
  try {
    if (team !== null && team !== undefined) canonicalTeam = normalizeTeam(team);
  } catch (_) {
    return false;
  }
  return canonicalTeam === mode;
}

/**
 * Resolve fixed call-sign + role badge for an operator using the exact same
 * mapping as `viewer/broadcast/killfeed.js` (`callsigns.js` registry with
 * `"Wildcard"` for a Drop-In human and deterministic slot fallback).
 *
 * @param {object} params
 * @returns {{ agentId: number | null, seat: number | null, team: string, teamCode: number, name: string, role: string, roleShort: string, isHuman: boolean }}
 */
export function resolveOperatorIdentity({
  agentId,
  team,
  role,
  teamSize,
  humanSeat = -1,
  humanAgentId = -1,
  registry = null,
}) {
  const safeId = parseOptionalNonNegInt(agentId);
  const safeTeamSize = Math.max(
    1,
    Math.min(MAX_SEATS_PER_TEAM, Number.isInteger(teamSize) && teamSize >= 1 ? teamSize : 5)
  );
  const canonicalTeam = safeNormalizeTeam(team, safeId, safeTeamSize);
  const teamCode = teamCodeFromCanonical(canonicalTeam);
  const seat = safeId !== null ? safeId % safeTeamSize : null;
  const isHumanById = safeId !== null && Number.isInteger(humanAgentId) && humanAgentId >= 0 && safeId === humanAgentId;
  const isHumanBySeat =
    canonicalTeam === "red" &&
    seat !== null &&
    Number.isInteger(humanSeat) &&
    humanSeat >= 0 &&
    seat === humanSeat;
  const isHuman = isHumanById || isHumanBySeat;

  if (
    registry &&
    typeof registry.callsignFor === "function" &&
    (canonicalTeam === "red" || canonicalTeam === "blue") &&
    seat !== null &&
    seat >= 0 &&
    seat < MAX_SEATS_PER_TEAM
  ) {
    try {
      const info = registry.callsignFor(canonicalTeam, seat, { isHuman });
      return {
        agentId: safeId,
        seat,
        team: info.team,
        teamCode: teamCodeFromCanonical(info.team),
        name: String(info.name),
        role: info.role,
        roleShort: info.role_short,
        isHuman,
      };
    } catch (_) {
      // Fall through to deterministic slot fallback.
    }
  }

  const roleIdx =
    Number.isInteger(role) && role >= 0 && role < ROLE_SHORTS.length
      ? role
      : seat !== null
        ? seat % 3
        : -1;
  const roleShort = roleIdx >= 0 ? ROLE_SHORTS[roleIdx] : "";
  const roleName = roleIdx >= 0 ? ROLE_NAMES[roleIdx] : "";
  const teamTag = canonicalTeam === "blue" ? "BLUE" : canonicalTeam === "red" ? "RED" : "UNIT";
  const name = isHuman
    ? "Wildcard"
    : seat !== null
      ? `${teamTag} #${seat + 1}`
      : roleName
        ? `${teamTag} ${roleName}`
        : teamTag;

  return {
    agentId: safeId,
    seat,
    team: canonicalTeam,
    teamCode,
    name,
    role: roleName,
    roleShort,
    isHuman,
  };
}

/**
 * Compute active highlight pulse strengths per `agentId` from:
 * 1. Recent kill-feed entries (`0 <= currentTick - entry.tick <= pulseWindowTicks`)
 * 2. Hovered kill-feed row/participant (`hoverAgentIds`)
 * 3. Tapped kill-feed row/participant (`tapPulses: Map<agentId, expiresMs>`)
 *
 * Pure & scrub-safe: seeking backward before a kill tick drops the pulse cleanly.
 *
 * @param {object} params
 * @returns {Map<number, { strength: number, reason: "hover" | "tap" | "kill" }>}
 */
export function computePulsedAgents({
  killEntries = [],
  currentTick = 0,
  pulseWindowTicks = DEFAULT_KILL_PULSE_TICKS,
  hoverAgentIds = null,
  tapPulses = null,
  nowMs = 0,
  tapDurationMs = DEFAULT_TAP_PULSE_MS,
} = {}) {
  const pulses = new Map();
  const setPulse = (agentId, strength, reason) => {
    const id = parseOptionalNonNegInt(agentId);
    if (id === null || !(strength > 0)) return;
    const prev = pulses.get(id);
    if (!prev || strength > prev.strength) {
      pulses.set(id, { strength: clamp(strength, 0, 1), reason });
    }
  };

  const tick = typeof currentTick === "number" && Number.isFinite(currentTick) ? currentTick : 0;
  const win = Math.max(1, Number.isFinite(pulseWindowTicks) ? pulseWindowTicks : DEFAULT_KILL_PULSE_TICKS);

  if (Array.isArray(killEntries)) {
    for (let i = 0; i < killEntries.length; i++) {
      const entry = killEntries[i];
      if (!entry || typeof entry !== "object") continue;
      const age = tick - (typeof entry.tick === "number" ? entry.tick : -Infinity);
      if (age < 0 || age > win) continue;
      // Hold full brightness for the first 35%, then ease smoothly down to 0.
      const hold = win * 0.35;
      const strength = age <= hold ? 1.0 : clamp(1 - (age - hold) / Math.max(1, win - hold), 0, 1);
      if (entry.killer && entry.killer.agentId !== null && entry.killer.agentId !== undefined) {
        setPulse(entry.killer.agentId, strength, "kill");
      }
      if (entry.victim && entry.victim.agentId !== null && entry.victim.agentId !== undefined) {
        setPulse(entry.victim.agentId, strength, "kill");
      }
    }
  }

  if (tapPulses && typeof tapPulses.forEach === "function") {
    const dur = Math.max(1, tapDurationMs);
    tapPulses.forEach((expiresMs, agentId) => {
      const rem = expiresMs - nowMs;
      if (rem > 0) {
        const frac = clamp(rem / dur, 0, 1);
        const strength = frac > 0.35 ? 1.0 : clamp(frac / 0.35, 0, 1);
        setPulse(agentId, strength, "tap");
      }
    });
  }

  if (hoverAgentIds) {
    for (const agentId of hoverAgentIds) {
      setPulse(agentId, 1.0, "hover");
    }
  }

  return pulses;
}

/**
 * Build the list of visible map plates for the current frame, combining:
 * - Living operator call-sign nameplates (+ merged team-encrypted radio status tags)
 * - Standalone radio status pills when `showNameplates` is OFF and `showRadio` is ON
 * - Faded `"✕ Name"` death plates at the death spot for `deathTtlTicks` after death
 *   (or while that victim is actively hovered/tapped from the kill feed)
 *
 * Every entry strictly obeys `canShowNameplate` (Honest-View fog-of-war) and
 * `canShowRadioTag` (team-encrypted radio callouts).
 *
 * @param {object} params
 * @returns {Array<object>}
 */
export function buildVisibleNameplates({
  agents = [],
  radioCallouts = [],
  killEntries = [],
  deadMarkers = null,
  currentTick = 0,
  teamSize,
  humanSeat = -1,
  humanAgentId = -1,
  humanActive = false,
  viewMode = "xray",
  isVisibleInView = null,
  registry = null,
  showNameplates = true,
  showRadio = true,
  showDeathMarkers = true,
  pulsedAgents = null,
  includePostureTags = false,
  deathTtlTicks = DEFAULT_DEATH_PLATE_TTL_TICKS,
  deathFadeTicks = DEFAULT_DEATH_PLATE_FADE_TICKS,
} = {}) {
  if (!showNameplates && !showRadio) return [];

  const safeAgents = Array.isArray(agents) ? agents : [];
  const inferredTeamSize =
    Number.isInteger(teamSize) && teamSize >= 1
      ? teamSize
      : safeAgents.length >= 2
        ? Math.floor(safeAgents.length / 2)
        : 5;

  const agentById = new Map();
  for (let i = 0; i < safeAgents.length; i++) {
    const ag = safeAgents[i];
    if (!ag || typeof ag !== "object") continue;
    const aid = parseOptionalNonNegInt(ag.id !== undefined ? ag.id : i);
    if (aid !== null) agentById.set(aid, ag);
  }

  // Index allowed active radio callouts by agentId (highest ttl wins).
  const radioByAgent = new Map();
  if (showRadio && Array.isArray(radioCallouts)) {
    for (let i = 0; i < radioCallouts.length; i++) {
      const co = radioCallouts[i];
      if (!co || !(co.ttl > 0)) continue;
      if (!canShowRadioTag({ viewMode, team: co.team, humanActive })) continue;
      const aid = parseOptionalNonNegInt(co.agent_id);
      if (aid === null) continue;
      const prev = radioByAgent.get(aid);
      if (!prev || co.ttl > prev.ttl) {
        const label =
          co.label !== undefined && co.label !== null && String(co.label).trim()
            ? String(co.label).trim()
            : `C${co.code ?? 0}`;
        radioByAgent.set(aid, {
          label,
          category: typeof co.category === "string" ? co.category : "move",
          emergent: Boolean(co.emergent),
          ttl: co.ttl,
          alpha: clamp(co.ttl / 8, 0, 1),
        });
      }
    }
  }

  const plates = [];
  const tick = typeof currentTick === "number" && Number.isFinite(currentTick) ? currentTick : 0;

  // 1. Living operators (merged nameplate + radio status tag, or radio-only when nameplates OFF)
  for (let i = 0; i < safeAgents.length; i++) {
    const ag = safeAgents[i];
    if (!ag || !ag.alive || ag.downed) continue;
    const aid = parseOptionalNonNegInt(ag.id !== undefined ? ag.id : i);
    if (aid === null) continue;
    if (!canShowNameplate({ viewMode, team: ag.team, x: ag.x, y: ag.y, agent: ag, isVisibleInView, humanActive })) {
      continue;
    }

    const radio = radioByAgent.get(aid) || null;
    if (!showNameplates && !radio) continue;

    const ident = resolveOperatorIdentity({
      agentId: aid,
      team: ag.team,
      role: ag.role,
      teamSize: inferredTeamSize,
      humanSeat,
      humanAgentId,
      registry,
    });
    const pulse = pulsedAgents && typeof pulsedAgents.get === "function" ? pulsedAgents.get(aid) || null : null;
    // #269 Item 12: optional posture concealment/reveal cue for 2.5D nameplates.
    // Strict fail-closed FOW: `prone_revealed` is visible whenever the operator passed
    // `canShowNameplate` above; `prone_concealed` (stationary non-firing prone, 0.45x spot
    // range) is strictly limited to X-Ray or own team (`canShowRadioTag` semantics) so
    // spotted enemies never leak their cooldown/speed state.
    let concealState = "";
    if (includePostureTags) {
      if (ag.prone_revealed) {
        concealState = "revealed";
      } else if (ag.prone_concealed && canShowRadioTag({ viewMode, team: ag.team, humanActive })) {
        concealState = "concealed";
      }
    }

    if (showNameplates) {
      plates.push({
        id: aid,
        agentId: aid,
        kind: "living",
        x: ag.x,
        y: ag.y,
        agent: ag,
        team: ident.team,
        teamCode: ident.teamCode,
        name: ident.name,
        role: ident.role,
        roleShort: ident.roleShort,
        isHuman: ident.isHuman,
        statusTag: radio ? radio.label : "",
        statusCategory: radio ? radio.category : "",
        statusEmergent: radio ? radio.emergent : false,
        concealState,
        opacity: 1.0,
        pulseStrength: pulse ? pulse.strength : 0,
        pulseReason: pulse ? pulse.reason : "",
        priority: (pulse ? 40 : 0) + (ident.isHuman ? 25 : 0) + (radio ? 12 : 0) + 10,
      });
    } else if (radio) {
      plates.push({
        id: aid,
        agentId: aid,
        kind: "radio-only",
        x: ag.x,
        y: ag.y,
        agent: ag,
        team: ident.team,
        teamCode: ident.teamCode,
        name: "",
        role: ident.role,
        roleShort: "",
        isHuman: ident.isHuman,
        statusTag: radio.label,
        statusCategory: radio.category,
        statusEmergent: radio.emergent,
        opacity: radio.alpha,
        pulseStrength: 0,
        pulseReason: "",
        priority: 8,
      });
    }
  }

  // 2. Recently fallen operators ("✕ Name" faded at death spot, strictly fog-gated)
  if (showNameplates && showDeathMarkers && Array.isArray(killEntries) && killEntries.length > 0) {
    const latestDeathByVictim = new Map();
    for (let i = 0; i < killEntries.length; i++) {
      const entry = killEntries[i];
      if (!entry || !entry.victim) continue;
      const vid = parseOptionalNonNegInt(entry.victim.agentId);
      if (vid === null) continue;
      const entryTick = typeof entry.tick === "number" && Number.isFinite(entry.tick) ? entry.tick : null;
      if (entryTick === null || entryTick > tick) continue;
      const prev = latestDeathByVictim.get(vid);
      if (!prev || entryTick >= prev.tick) {
        latestDeathByVictim.set(vid, entry);
      }
    }

    const ttl = Math.max(1, deathTtlTicks);
    const fade = Math.max(1, Math.min(ttl, deathFadeTicks));

    latestDeathByVictim.forEach((entry, vid) => {
      const ag = agentById.get(vid) || null;
      // Never draw a death plate if the operator is alive at this tick.
      if (ag && ag.alive && !ag.downed) return;

      const ageTicks = tick - entry.tick;
      const pulse = pulsedAgents && typeof pulsedAgents.get === "function" ? pulsedAgents.get(vid) || null : null;
      const hoverOrTap = pulse && (pulse.reason === "hover" || pulse.reason === "tap");
      if (ageTicks > ttl && !hoverOrTap) return;

      const dm = deadMarkers && typeof deadMarkers.get === "function" ? deadMarkers.get(vid) : null;
      const dx =
        ag && typeof ag.x === "number" && Number.isFinite(ag.x)
          ? ag.x
          : dm && typeof dm.x === "number" && Number.isFinite(dm.x)
            ? dm.x
            : null;
      const dy =
        ag && typeof ag.y === "number" && Number.isFinite(ag.y)
          ? ag.y
          : dm && typeof dm.y === "number" && Number.isFinite(dm.y)
            ? dm.y
            : null;
      if (dx === null || dy === null) return;

      const victimTeam = entry.victim.team !== "unknown" ? entry.victim.team : ag ? ag.team : dm ? dm.team : null;
      if (!canShowNameplate({ viewMode, team: victimTeam, x: dx, y: dy, isVisibleInView, humanActive })) {
        return;
      }

      let opacity;
      if (hoverOrTap) {
        opacity = 0.92;
      } else if (ageTicks <= ttl - fade) {
        opacity = 0.82;
      } else {
        opacity = 0.82 * clamp((ttl - ageTicks) / fade, 0, 1);
      }
      if (opacity <= 0.02) return;

      const ident = resolveOperatorIdentity({
        agentId: vid,
        team: victimTeam,
        role: ag ? ag.role : dm ? dm.role : undefined,
        teamSize: inferredTeamSize,
        humanSeat,
        humanAgentId,
        registry,
      });

      plates.push({
        id: vid,
        agentId: vid,
        kind: "dead",
        x: dx,
        y: dy,
        agent: ag,
        team: ident.team,
        teamCode: ident.teamCode,
        name: entry.victim.name || ident.name,
        role: ident.role,
        roleShort: ident.roleShort,
        isHuman: Boolean(entry.victim.isHuman || ident.isHuman),
        statusTag: "",
        statusCategory: "",
        statusEmergent: false,
        opacity,
        pulseStrength: pulse ? pulse.strength : 0,
        pulseReason: pulse ? pulse.reason : "",
        priority: (pulse ? 30 : 0) + 2,
      });
    });
  }

  return plates;
}

function aabbOverlaps(ax0, ay0, ax1, ay1, bx0, by0, bx1, by1) {
  return ax0 < bx1 && ax1 > bx0 && ay0 < by1 && ay1 > by0;
}

/**
 * Deterministic 2D AABB collision nudge for operator nameplates.
 *
 * Works in both 2D radar canvas coordinates (`upDir = -1`, screen Y grows down)
 * and 2.5D diorama projected screen-Y coordinates (`upDir = +1`, screen Y grows up).
 *
 * Guarantees:
 * - Resolves pairwise plate overlaps by stacking cleanly away from operator
 *   bodies (`upDir`) and, when crowded or near the top edge, trying small
 *   horizontal sidesteps before escalating further up.
 * - Avoids operator keep-out `obstacles` (`{ x, y, halfW, halfH }`) so a
 *   nudged plate never covers an operator body.
 * - Clamps all plates inside `[minX, maxX] x [minY, maxY]` when finite bounds
 *   are given.
 *
 * @param {Array<{ id: number | string, anchorX: number, anchorY: number, width: number, height: number, priority?: number }>} items
 * @param {object} [options]
 * @returns {Array<{ id: number | string, x: number, y: number, width: number, height: number, anchorX: number, anchorY: number, nudged: boolean }>}
 */
export function resolveNameplateLayout(items, options = {}) {
  if (!Array.isArray(items) || items.length === 0) return [];

  const upDir = options.upDir === 1 ? 1 : -1;
  const padX = Number.isFinite(options.padX) ? Math.max(0, options.padX) : 3;
  const padY = Number.isFinite(options.padY) ? Math.max(0, options.padY) : 2.5;
  const minX = Number.isFinite(options.minX) ? options.minX : -Infinity;
  const maxX = Number.isFinite(options.maxX) ? options.maxX : Infinity;
  const minY = Number.isFinite(options.minY) ? options.minY : -Infinity;
  const maxY = Number.isFinite(options.maxY) ? options.maxY : Infinity;
  const maxStackSteps = Number.isInteger(options.maxStackSteps) && options.maxStackSteps >= 1 ? options.maxStackSteps : 10;
  const obstacles = Array.isArray(options.obstacles) ? options.obstacles : [];

  const clampCenterX = (cx, halfW) => {
    const lo = minX + halfW;
    const hi = maxX - halfW;
    if (lo > hi) return (minX + maxX) * 0.5;
    return clamp(cx, lo, hi);
  };
  const clampCenterY = (cy, halfH) => {
    const lo = minY + halfH;
    const hi = maxY - halfH;
    if (lo > hi) return (minY + maxY) * 0.5;
    return clamp(cy, lo, hi);
  };

  // Deterministic placement order: higher priority claims its anchor first;
  // ties prefer plates lower on screen (so higher plates nudge cleanly upward).
  const order = items.map((item, index) => ({
    index,
    item,
    priority: Number.isFinite(item.priority) ? item.priority : 0,
  }));
  order.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    const yCmp = (b.item.anchorY - a.item.anchorY) * (-upDir);
    if (Math.abs(yCmp) > 1e-6) return yCmp;
    if (Math.abs(a.item.anchorX - b.item.anchorX) > 1e-6) return a.item.anchorX - b.item.anchorX;
    const sa = String(a.item.id);
    const sb = String(b.item.id);
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  });

  const placed = [];

  const collidesPlaced = (cx, cy, halfW, halfH) => {
    const ax0 = cx - halfW - padX * 0.5;
    const ax1 = cx + halfW + padX * 0.5;
    const ay0 = cy - halfH - padY * 0.5;
    const ay1 = cy + halfH + padY * 0.5;
    for (let k = 0; k < placed.length; k++) {
      const p = placed[k];
      const bx0 = p.x - p.halfW - padX * 0.5;
      const bx1 = p.x + p.halfW + padX * 0.5;
      const by0 = p.y - p.halfH - padY * 0.5;
      const by1 = p.y + p.halfH + padY * 0.5;
      if (aabbOverlaps(ax0, ay0, ax1, ay1, bx0, by0, bx1, by1)) return true;
    }
    return false;
  };

  const collidesObstacle = (cx, cy, halfW, halfH) => {
    const ax0 = cx - halfW;
    const ax1 = cx + halfW;
    const ay0 = cy - halfH;
    const ay1 = cy + halfH;
    for (let k = 0; k < obstacles.length; k++) {
      const ob = obstacles[k];
      if (!ob) continue;
      if (aabbOverlaps(ax0, ay0, ax1, ay1, ob.x - ob.halfW, ob.y - ob.halfH, ob.x + ob.halfW, ob.y + ob.halfH)) {
        return true;
      }
    }
    return false;
  };

  const overlapAreaWithPlaced = (cx, cy, halfW, halfH) => {
    let area = 0;
    const ax0 = cx - halfW - padX * 0.5;
    const ax1 = cx + halfW + padX * 0.5;
    const ay0 = cy - halfH - padY * 0.5;
    const ay1 = cy + halfH + padY * 0.5;
    for (let k = 0; k < placed.length; k++) {
      const p = placed[k];
      const ox = Math.min(ax1, p.x + p.halfW + padX * 0.5) - Math.max(ax0, p.x - p.halfW - padX * 0.5);
      const oy = Math.min(ay1, p.y + p.halfH + padY * 0.5) - Math.max(ay0, p.y - p.halfH - padY * 0.5);
      if (ox > 0 && oy > 0) area += ox * oy;
    }
    for (let k = 0; k < obstacles.length; k++) {
      const ob = obstacles[k];
      if (!ob) continue;
      const ox = Math.min(cx + halfW, ob.x + ob.halfW) - Math.max(cx - halfW, ob.x - ob.halfW);
      const oy = Math.min(cy + halfH, ob.y + ob.halfH) - Math.max(cy - halfH, ob.y - ob.halfH);
      if (ox > 0 && oy > 0) area += ox * oy * 10; // Heavy penalty for covering an operator
    }
    return area;
  };

  const results = new Array(items.length);

  for (let i = 0; i < order.length; i++) {
    const { index, item } = order[i];
    const width = Math.max(1e-3, Number.isFinite(item.width) ? item.width : 1);
    const height = Math.max(1e-3, Number.isFinite(item.height) ? item.height : 1);
    const halfW = width * 0.5;
    const halfH = height * 0.5;
    const baseX = clampCenterX(item.anchorX, halfW);
    const baseY = clampCenterY(item.anchorY, halfH);

    let chosenX = baseX;
    let chosenY = baseY;

    if (collidesPlaced(baseX, baseY, halfW, halfH) || collidesObstacle(baseX, baseY, halfW, halfH)) {
      const stepY = height + padY;
      const stepX = width * 0.58 + padX;
      let bestFree = null;
      let bestFreeCost = Infinity;
      let bestFallback = { x: baseX, y: baseY };
      let bestFallbackScore = Infinity;

      const consider = (rawX, rawY, extraPenalty = 0) => {
        const cx = clampCenterX(rawX, halfW);
        const cy = clampCenterY(rawY, halfH);
        const dx = cx - baseX;
        const dy = cy - baseY;
        // Prefer staying horizontally close and nudging upward rather than downward.
        const downPenalty = dy * upDir < -1e-4 ? Math.abs(dy) * 3.5 : 0;
        const distCost = Math.hypot(dx * 0.85, dy) + downPenalty + extraPenalty;
        const hitPlaced = collidesPlaced(cx, cy, halfW, halfH);
        const hitObs = collidesObstacle(cx, cy, halfW, halfH);
        if (!hitPlaced && !hitObs) {
          if (distCost < bestFreeCost) {
            bestFreeCost = distCost;
            bestFree = { x: cx, y: cy };
          }
        } else {
          const score = overlapAreaWithPlaced(cx, cy, halfW, halfH) * 1000 + distCost;
          if (score < bestFallbackScore) {
            bestFallbackScore = score;
            bestFallback = { x: cx, y: cy };
          }
        }
      };

      // 1. Explore upward stack rows + lateral sidesteps at each row.
      for (let row = 0; row <= maxStackSteps; row++) {
        const cy = baseY + upDir * row * stepY;
        if (row > 0) consider(baseX, cy, 0);
        const maxCols = row <= 2 ? 3 : 2;
        for (let col = 1; col <= maxCols; col++) {
          const shift = col * stepX;
          consider(baseX - shift, cy, col * stepY * 0.12);
          consider(baseX + shift, cy, col * stepY * 0.12);
        }
        // Tight-fit candidates hugging existing blockers' edges directly.
        if (row === 0) {
          for (let k = 0; k < placed.length; k++) {
            const p = placed[k];
            const hugUp = p.y + upDir * (p.halfH + halfH + padY);
            consider(baseX, hugUp, 0);
            const hugLeft = p.x - (p.halfW + halfW + padX);
            const hugRight = p.x + (p.halfW + halfW + padX);
            consider(hugLeft, baseY, stepY * 0.08);
            consider(hugRight, baseY, stepY * 0.08);
            consider(hugLeft, hugUp, stepY * 0.15);
            consider(hugRight, hugUp, stepY * 0.15);
          }
        }
        if (bestFree && bestFreeCost <= (row + 1) * stepY) break;
      }

      // 2. If the top edge prevented upward placement, try downward only when obstacle-free.
      if (!bestFree) {
        for (let row = 1; row <= 3; row++) {
          const cy = baseY - upDir * row * stepY;
          consider(baseX, cy, stepY * 0.8);
          consider(baseX - stepX, cy, stepY * 0.9);
          consider(baseX + stepX, cy, stepY * 0.9);
        }
      }

      const pick = bestFree || bestFallback;
      chosenX = pick.x;
      chosenY = pick.y;
    }

    placed.push({ x: chosenX, y: chosenY, halfW, halfH });
    const nudgeEps = Math.max(1e-3, height * 0.15);
    const nudged = Math.hypot(chosenX - item.anchorX, chosenY - item.anchorY) > nudgeEps;
    results[index] = {
      id: item.id,
      x: chosenX,
      y: chosenY,
      width,
      height,
      anchorX: item.anchorX,
      anchorY: item.anchorY,
      nudged,
    };
  }

  return results;
}

// ---------------------------------------------------------------------------
// Quiet label plan: boxless call-sign text whose detail follows zoom, with
// full names brought forward only when something happens to that operator.
// ---------------------------------------------------------------------------

/** Below this many CSS pixels per map tile, idle operators get no label (dot only). */
export const LABEL_TIER_DOT_MAX_PX = 10;
/** Below this many CSS pixels per map tile, idle operators get 3-letter initials. */
export const LABEL_TIER_INITIALS_MAX_PX = 18;

/**
 * Pick how much text an idle (non-highlighted) operator label carries at the
 * current zoom, from the on-screen size of one map tile in CSS pixels.
 *
 * @param {number} pxPerTile
 * @returns {"dot" | "initials" | "full"}
 */
export function resolveLabelTier(pxPerTile) {
  if (typeof pxPerTile !== "number" || !Number.isFinite(pxPerTile)) return "initials";
  if (pxPerTile < LABEL_TIER_DOT_MAX_PX) return "dot";
  if (pxPerTile < LABEL_TIER_INITIALS_MAX_PX) return "initials";
  return "full";
}

/**
 * Three-letter upper-case tag for a call-sign ("Torque" -> "TOR"). Multi-word
 * fallback names such as "RED #2" keep their digits ("R2").
 *
 * @param {string} name
 * @returns {string}
 */
export function initialsFor(name) {
  const s = String(name ?? "").trim();
  if (!s) return "";
  const words = s.split(/[\s#]+/).filter(Boolean);
  if (words.length > 1) return words.map((w) => (/^\d+$/.test(w) ? w : w[0])).join("").toUpperCase().slice(0, 4);
  return s.slice(0, 3).toUpperCase();
}

/**
 * Decide what a plate from `buildVisibleNameplates` shows in the quiet style.
 *
 * - Emphasized plates (kill-feed pulse, kill-feed hover/tap, or a living
 *   operator making a radio callout) always show the full call-sign, plus the
 *   callout text, at any zoom.
 * - Other plates follow `tier`: nothing at "dot", initials at "initials", the
 *   full call-sign at "full". Death plates read "✕ <label>" and are dimmer.
 * - Radio-only plates (call-signs layer off, radio layer on) show the callout.
 *
 * @param {object} plate
 * @param {"dot" | "initials" | "full"} tier
 * @returns {{ visible: boolean, text: string, statusText: string, alpha: number, emphasized: boolean }}
 */
export function planQuietLabel(plate, tier) {
  const hidden = { visible: false, text: "", statusText: "", alpha: 0, emphasized: false };
  if (!plate) return hidden;
  const opacity = clamp(Number.isFinite(plate.opacity) ? plate.opacity : 1, 0, 1);
  const pulsed = plate.pulseStrength > 0.02;
  if (plate.kind === "radio-only") {
    if (!plate.statusTag) return hidden;
    return { visible: true, text: "", statusText: String(plate.statusTag), alpha: opacity, emphasized: true };
  }
  const name = String(plate.name ?? "");
  if (plate.kind === "dead") {
    if (pulsed) return { visible: true, text: `✕ ${name}`, statusText: "", alpha: opacity, emphasized: true };
    if (tier === "dot") return hidden;
    const label = tier === "initials" ? initialsFor(name) : name;
    return { visible: true, text: `✕ ${label}`, statusText: "", alpha: opacity * 0.55, emphasized: false };
  }
  const conceal = plate.concealState || "";
  const emphasized = pulsed || Boolean(plate.statusTag) || Boolean(plate.isHuman) || conceal === "revealed";
  if (emphasized) {
    const statusText = plate.statusTag
      ? String(plate.statusTag)
      : conceal === "revealed"
        ? "REVEALED"
        : conceal === "concealed"
          ? "CONCEALED"
          : "";
    return { visible: true, text: name, statusText, alpha: opacity, emphasized: true };
  }
  if (tier === "dot") return hidden;
  if (tier === "initials") {
    return {
      visible: true,
      text: initialsFor(name),
      statusText: conceal === "concealed" ? "CNCL" : "",
      alpha: opacity * (conceal === "concealed" ? 0.8 : 0.72),
      emphasized: false,
    };
  }
  return {
    visible: true,
    text: name,
    statusText: conceal === "concealed" ? "CONCEALED" : "",
    alpha: opacity * (conceal === "concealed" ? 0.88 : 0.82),
    emphasized: false,
  };
}
