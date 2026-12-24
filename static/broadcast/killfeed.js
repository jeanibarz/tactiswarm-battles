/**
 * CS-style broadcast kill-feed logic and inline-SVG DOM renderer.
 *
 * Pure data functions (`decodeKillFlags`, `buildKillFeedEntries`,
 * `selectVisibleKillFeed`, `buildKillFeedFromFrames`) run in both the browser
 * and Node.js with zero external assets.
 *
 * Security: all operator names, role badges, and labels are rendered strictly
 * via `textContent` and SVG primitives via `createElementNS` (no HTML string sinks).
 */

import { MAX_SEATS_PER_TEAM, ROLE_NAMES, ROLE_SHORTS, normalizeTeam } from "./callsigns.js?v=1";

export const POLICY_HZ = 20;
export const DEFAULT_MAX_LINES = 5;
export const DEFAULT_TTL_TICKS = 120; // 6.0 s at 20 Hz
export const DEFAULT_FADE_TICKS = 24; // 1.2 s fade-out tail
export const DEFAULT_TRADE_WINDOW_TICKS = 60; // 3.0 s at 20 Hz

export const WEAPON_CODES = Object.freeze(["SG", "AR", "DMR", "HE"]);

export const KILL_FLAG_BITS = Object.freeze({
  flank: 1 << 0,
  crossfire: 1 << 1,
  victim_reloading: 1 << 2,
  victim_blinded: 1 << 3,
  victim_suppressed: 1 << 4,
});

export const KILL_FLAG_ORDER = Object.freeze([
  "flank",
  "crossfire",
  "victim_blinded",
  "victim_reloading",
  "victim_suppressed",
  "self_kill",
]);

export const MODIFIER_ORDER = Object.freeze([
  "flank",
  "crossfire",
  "victim_blinded",
  "victim_reloading",
  "victim_suppressed",
  "helmet_break",
  "trade",
  "team_kill",
  "self_kill",
]);

const MODIFIER_META = Object.freeze({
  flank: Object.freeze({ label: "Flank kill", short: "FLK" }),
  crossfire: Object.freeze({ label: "Crossfire kill", short: "XFR" }),
  victim_blinded: Object.freeze({ label: "Victim blinded", short: "BLD" }),
  victim_reloading: Object.freeze({ label: "Victim reloading", short: "RLD" }),
  victim_suppressed: Object.freeze({ label: "Victim suppressed", short: "SUP" }),
  helmet_break: Object.freeze({ label: "Helmet broken then killed", short: "HLM" }),
  trade: Object.freeze({ label: "Trade kill (within 3s)", short: "TRD" }),
  team_kill: Object.freeze({ label: "Team kill", short: "TK" }),
  self_kill: Object.freeze({ label: "Self-elimination", short: "SLF" }),
});

const WEAPON_LABELS = Object.freeze({
  SG: "Shotgun (SG)",
  AR: "Carbine (AR)",
  DMR: "Marksman Rifle (DMR)",
  HE: "HE Grenade (HE)",
});

const KNOWN_KILL_FLAGS = new Set(KILL_FLAG_ORDER);
const SVG_NS = "http://www.w3.org/2000/svg";

/**
 * Decode kill modifier flags from either a simulator bitmask or a string array.
 *
 * @param {number | string[] | null | undefined} rawFlags
 * @returns {string[]}
 */
export function decodeKillFlags(rawFlags) {
  if (typeof rawFlags === "number" && Number.isFinite(rawFlags) && rawFlags > 0) {
    const mask = rawFlags | 0;
    const out = [];
    for (const flag of KILL_FLAG_ORDER) {
      const bit = KILL_FLAG_BITS[flag];
      if (bit && (mask & bit)) out.push(flag);
    }
    return out;
  }
  if (Array.isArray(rawFlags)) {
    const present = new Set();
    for (const item of rawFlags) {
      if (typeof item === "string" && KNOWN_KILL_FLAGS.has(item)) {
        present.add(item);
      }
    }
    return KILL_FLAG_ORDER.filter((flag) => present.has(flag));
  }
  return [];
}

/**
 * Normalize a weapon identifier (0/1/2/3 or "SG"/"AR"/"DMR"/"HE") to a short weapon code.
 *
 * @param {number | string | null | undefined} rawWeapon
 * @returns {"SG" | "AR" | "DMR" | "HE" | null}
 */
export function normalizeWeaponCode(rawWeapon) {
  if (typeof rawWeapon === "number" && Number.isInteger(rawWeapon)) {
    return WEAPON_CODES[rawWeapon] || null;
  }
  if (typeof rawWeapon === "string") {
    const upper = rawWeapon.trim().toUpperCase();
    if (upper === "SG" || upper === "AR" || upper === "DMR" || upper === "HE") return upper;
  }
  return null;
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

function resolveParticipant({ agentId, team, role, teamSize, humanSeat, registry }) {
  const safeTeamSize = Math.max(1, Math.min(MAX_SEATS_PER_TEAM, Number.isInteger(teamSize) ? teamSize : 5));
  const canonicalTeam = safeNormalizeTeam(team, agentId, safeTeamSize);
  const seat = agentId !== null ? agentId % safeTeamSize : null;
  const isHuman =
    canonicalTeam === "red" &&
    seat !== null &&
    Number.isInteger(humanSeat) &&
    humanSeat >= 0 &&
    seat === humanSeat;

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
        agentId,
        seat,
        team: info.team,
        name: String(info.name),
        role: info.role,
        roleShort: info.role_short,
        isHuman,
      };
    } catch (_) {
      // Fall back to deterministic slot labels below.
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
    agentId,
    seat,
    team: canonicalTeam,
    name,
    role: roleName,
    roleShort,
    isHuman,
  };
}

/**
 * Build chronological kill-feed entries from round events.
 *
 * Pure function: computes call-signs, role badges, weapon codes, decoded
 * modifier flags, same-shooter helmet-break-then-kill, first blood,
 * multi-kills, trades (within `tradeWindowTicks`), gold framing, and
 * legacy victim-only fallback when `killer` is absent.
 *
 * `options.firstBloodTaken: true` means the opening kill happened before the
 * first event in `events` (a live client that joined mid-round), so no entry
 * is marked First Blood.
 *
 * @param {Array<object>} events
 * @param {object} [options]
 * @returns {Array<object>}
 */
export function buildKillFeedEntries(events, options = {}) {
  if (!Array.isArray(events) || events.length === 0) return [];

  const registry = options.registry || null;
  const defaultTeamSize = Number.isInteger(options.teamSize) && options.teamSize >= 1 ? options.teamSize : 5;
  const defaultHumanSeat = Number.isInteger(options.humanSeat) ? options.humanSeat : -1;
  const tradeWindowTicks =
    typeof options.tradeWindowTicks === "number" && Number.isFinite(options.tradeWindowTicks) && options.tradeWindowTicks >= 0
      ? options.tradeWindowTicks
      : DEFAULT_TRADE_WINDOW_TICKS;
  const upToTick =
    typeof options.upToTick === "number" && Number.isFinite(options.upToTick) ? options.upToTick : Infinity;
  // A live client that joined mid-round never saw the round's opening kill;
  // the caller sets this so a later kill is not mislabelled First Blood.
  const firstBloodTaken = options.firstBloodTaken === true;

  // Collect relevant events and ensure helmet_break precedes kills at the same tick
  // (viewer/server.py emits diff-derived kills before core helmet_break events).
  const indexed = [];
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (!ev || typeof ev !== "object") continue;
    const kind = ev.kind;
    if (kind !== "kill" && kind !== "team_kill" && kind !== "helmet_break") continue;
    const tick = typeof ev.tick === "number" && Number.isFinite(ev.tick) ? ev.tick : 0;
    if (tick > upToTick) continue;
    indexed.push({ ev, tick, order: i, priority: kind === "helmet_break" ? 0 : 1 });
  }
  indexed.sort((a, b) => a.tick - b.tick || a.priority - b.priority || a.order - b.order);

  // Pre-collect attributed enemy kills so same-tick teammate trades are order-independent.
  const allEnemyKills = [];
  for (const item of indexed) {
    const { ev, tick } = item;
    if (ev.kind !== "kill" && ev.kind !== "team_kill") continue;
    const killerId = parseOptionalNonNegInt(ev.killer);
    const victimId = parseOptionalNonNegInt(ev.victim !== undefined ? ev.victim : ev.id);
    if (killerId === null || victimId === null) continue;
    const teamSize = parseOptionalNonNegInt(ev.team_size) || defaultTeamSize;
    const killerTeam = safeNormalizeTeam(ev.killer_team, killerId, teamSize);
    const rawVictimTeam = ev.victim_team !== undefined ? ev.victim_team : ev.team;
    const victimTeam = safeNormalizeTeam(rawVictimTeam, victimId, teamSize);
    const preFlags = decodeKillFlags(ev.flags);
    const isSelfKill = killerId === victimId || preFlags.includes("self_kill");
    const isTeamKill =
      ev.kind === "team_kill" ||
      (killerTeam !== "unknown" && victimTeam !== "unknown" && killerTeam === victimTeam);
    if (!isTeamKill && !isSelfKill && killerTeam !== "unknown" && victimTeam !== "unknown") {
      allEnemyKills.push({ tick, killerId, victimId, killerTeam, victimTeam });
    }
  }

  const helmetBrokenByVictim = new Map(); // victimId -> Set<shooterId>
  const enemyKillsByKiller = new Map(); // killerId -> count
  let firstBloodAwarded = firstBloodTaken;
  let seq = 0;
  const entries = [];

  for (const item of indexed) {
    const { ev, tick } = item;
    if (ev.kind === "helmet_break") {
      const shooterId = parseOptionalNonNegInt(ev.shooter);
      const victimId = parseOptionalNonNegInt(ev.victim);
      if (shooterId !== null && victimId !== null) {
        let shooters = helmetBrokenByVictim.get(victimId);
        if (!shooters) {
          shooters = new Set();
          helmetBrokenByVictim.set(victimId, shooters);
        }
        shooters.add(shooterId);
      }
      continue;
    }

    const teamSize = parseOptionalNonNegInt(ev.team_size) || defaultTeamSize;
    const humanSeat = parseOptionalInt(ev.human_seat) !== null ? ev.human_seat : defaultHumanSeat;
    const killerId = parseOptionalNonNegInt(ev.killer);
    const victimId = parseOptionalNonNegInt(ev.victim !== undefined ? ev.victim : ev.id);
    const hasKiller = killerId !== null;
    const isLegacy = !hasKiller;

    const rawVictimTeam = ev.victim_team !== undefined ? ev.victim_team : ev.team;
    const victimTeam = safeNormalizeTeam(rawVictimTeam, victimId, teamSize);
    const killerTeam = hasKiller
      ? safeNormalizeTeam(
          ev.killer_team !== undefined && ev.killer_team !== null
            ? ev.killer_team
            : ev.kind === "team_kill"
              ? victimTeam
              : victimTeam === "blue"
                ? "red"
                : victimTeam === "red"
                  ? "blue"
                  : null,
          killerId,
          teamSize
        )
      : "unknown";

    const isTeamKill =
      ev.kind === "team_kill" ||
      (hasKiller && killerTeam !== "unknown" && victimTeam !== "unknown" && killerTeam === victimTeam);

    const killer = hasKiller
      ? resolveParticipant({
          agentId: killerId,
          team: killerTeam,
          role: null,
          teamSize,
          humanSeat,
          registry,
        })
      : null;

    const victim = resolveParticipant({
      agentId: victimId,
      team: victimTeam,
      role: parseOptionalInt(ev.role),
      teamSize,
      humanSeat,
      registry,
    });

    const flags = hasKiller ? decodeKillFlags(ev.flags) : [];
    const isSelfKill = (hasKiller && killerId === victimId) || flags.includes("self_kill");
    const helmetBreakKill =
      hasKiller &&
      victimId !== null &&
      helmetBrokenByVictim.has(victimId) &&
      helmetBrokenByVictim.get(victimId).has(killerId);

    let isFirstBlood = false;
    let killerKillCount = 0;
    let isMultiKill = false;
    let isTrade = false;

    if (hasKiller && !isTeamKill && !isSelfKill) {
      if (!firstBloodAwarded) {
        firstBloodAwarded = true;
        isFirstBlood = true;
      }
      killerKillCount = (enemyKillsByKiller.get(killerId) || 0) + 1;
      enemyKillsByKiller.set(killerId, killerKillCount);
      isMultiKill = killerKillCount >= 2;

      if (victimId !== null && killerTeam !== "unknown") {
        // Trade: killer avenges a teammate killed by this victim within 3 s.
        for (let k = 0; k < allEnemyKills.length; k++) {
          const prior = allEnemyKills[k];
          if (prior.tick > tick) break;
          const dt = tick - prior.tick;
          if (
            dt >= 0 &&
            dt <= tradeWindowTicks &&
            prior.killerId === victimId &&
            prior.victimTeam === killerTeam &&
            prior.victimId !== killerId
          ) {
            isTrade = true;
            break;
          }
        }
      }
    }

    const goldFrame = isFirstBlood || isMultiKill;
    const weapon = hasKiller
      ? normalizeWeaponCode(ev.weapon) || (killer && killer.seat !== null ? WEAPON_CODES[killer.seat % 3] : null)
      : null;

    const modSet = new Set(flags);
    if (isSelfKill) modSet.add("self_kill");
    if (helmetBreakKill) modSet.add("helmet_break");
    if (isTrade) modSet.add("trade");
    if (isTeamKill && !isSelfKill) modSet.add("team_kill");
    const modifiers = MODIFIER_ORDER.filter((m) => modSet.has(m));

    entries.push({
      id: `${tick}:${seq++}`,
      tick,
      kind: isTeamKill || isSelfKill ? "team_kill" : "kill",
      isLegacy,
      isTeamKill,
      isSelfKill,
      killer,
      victim,
      weapon,
      flags,
      helmetBreakKill,
      isTrade,
      isFirstBlood,
      isMultiKill,
      killerKillCount,
      goldFrame,
      modifiers,
    });
  }

  return entries;
}

/**
 * Select up to `maxLines` entries still visible at `currentTick` with fade opacity.
 *
 * @param {Array<object>} entries
 * @param {number} currentTick
 * @param {object} [options]
 * @returns {Array<object>}
 */
export function selectVisibleKillFeed(entries, currentTick, options = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  if (typeof currentTick !== "number" || !Number.isFinite(currentTick)) return [];

  const maxLines =
    Number.isInteger(options.maxLines) && options.maxLines > 0 ? options.maxLines : DEFAULT_MAX_LINES;
  const ttlTicks =
    typeof options.ttlTicks === "number" && Number.isFinite(options.ttlTicks) && options.ttlTicks > 0
      ? options.ttlTicks
      : DEFAULT_TTL_TICKS;
  const fadeTicks =
    typeof options.fadeTicks === "number" && Number.isFinite(options.fadeTicks) && options.fadeTicks >= 0
      ? Math.min(options.fadeTicks, ttlTicks)
      : Math.min(DEFAULT_FADE_TICKS, ttlTicks);

  const active = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || typeof entry.tick !== "number") continue;
    const ageTicks = currentTick - entry.tick;
    if (ageTicks < 0 || ageTicks >= ttlTicks) continue;
    const remaining = ttlTicks - ageTicks;
    const opacity = fadeTicks > 0 ? Math.max(0, Math.min(1, remaining / fadeTicks)) : 1;
    active.push({
      ...entry,
      ageTicks,
      opacity: Number(opacity.toFixed(3)),
      fading: fadeTicks > 0 && remaining <= fadeTicks,
    });
  }

  return active.length > maxLines ? active.slice(active.length - maxLines) : active;
}

/**
 * Extract kill-feed relevant events from frame objects (`{ tick, team_size, human_seat, agents, events }`).
 *
 * @param {Array<object>} frames
 * @returns {Array<object>}
 */
export function extractKillFeedEventsFromFrames(frames) {
  if (!Array.isArray(frames) || frames.length === 0) return [];
  const out = [];
  for (let i = 0; i < frames.length; i++) {
    const item = frames[i];
    const frame = item && item.frame ? item.frame : item;
    if (!frame || !Array.isArray(frame.events) || frame.events.length === 0) continue;
    const tick = typeof frame.tick === "number" && Number.isFinite(frame.tick) ? frame.tick : i;
    const teamSize = frameTeamSize(frame);
    const humanSeat = Number.isInteger(frame.human_seat) ? frame.human_seat : undefined;
    for (let k = 0; k < frame.events.length; k++) {
      const ev = frame.events[k];
      if (!ev || (ev.kind !== "kill" && ev.kind !== "team_kill" && ev.kind !== "helmet_break")) continue;
      out.push({
        ...ev,
        tick,
        ...(teamSize !== undefined ? { team_size: teamSize } : {}),
        ...(humanSeat !== undefined ? { human_seat: humanSeat } : {}),
      });
    }
  }
  return out;
}

function frameTeamSize(frame) {
  return Number.isInteger(frame.team_size) && frame.team_size > 0
    ? frame.team_size
    : Array.isArray(frame.agents) && frame.agents.length >= 2
      ? Math.floor(frame.agents.length / 2)
      : undefined;
}

/**
 * Count agents already dead in `frame` whose death is not explained by a
 * kill/team_kill event carried by that same frame.
 *
 * Every agent spawns alive, so a positive count on the first frame a live
 * client observes means it joined (or reloaded) mid-round and missed kills.
 *
 * @param {object} frame `{ agents: [{ id, alive }], events }`
 * @returns {number}
 */
export function countPriorCasualties(frame) {
  if (!frame || !Array.isArray(frame.agents)) return 0;
  const killedNow = new Set();
  if (Array.isArray(frame.events)) {
    for (const ev of frame.events) {
      if (!ev || (ev.kind !== "kill" && ev.kind !== "team_kill")) continue;
      const victimId = parseOptionalNonNegInt(ev.victim !== undefined ? ev.victim : ev.id);
      if (victimId !== null) killedNow.add(victimId);
    }
  }
  let count = 0;
  for (let i = 0; i < frame.agents.length; i++) {
    const ag = frame.agents[i];
    if (!ag || ag.alive !== false) continue;
    const id = parseOptionalNonNegInt(ag.id) ?? i;
    if (!killedNow.has(id)) count++;
  }
  return count;
}

/**
 * Pick the kill-feed events a mid-round joiner missed out of a
 * `/api/replay/meta` payload: kill, team_kill and helmet_break records with
 * `tick < beforeTick`, tagged with the live frame's team size and human seat
 * so they resolve the same way as live events.
 *
 * `priorKills` counts the kill/team_kill records returned; when it is lower
 * than the casualties seen on the first live frame, the server's replay
 * window no longer reaches round start and the history stays incomplete.
 *
 * @param {object} meta `{ events: [...] }` as served by /api/replay/meta
 * @param {number} beforeTick first tick the live client observed
 * @param {object} [options] `{ teamSize, humanSeat }`
 * @returns {{ events: Array<object>, priorKills: number }}
 */
export function selectPriorKillEventsFromReplayMeta(meta, beforeTick, options = {}) {
  const events = [];
  let priorKills = 0;
  if (!meta || !Array.isArray(meta.events)) return { events, priorKills };
  if (typeof beforeTick !== "number" || !Number.isFinite(beforeTick)) return { events, priorKills };
  const teamSize = Number.isInteger(options.teamSize) && options.teamSize > 0 ? options.teamSize : undefined;
  const humanSeat = Number.isInteger(options.humanSeat) ? options.humanSeat : undefined;
  for (const ev of meta.events) {
    if (!ev || typeof ev !== "object") continue;
    if (ev.kind !== "kill" && ev.kind !== "team_kill" && ev.kind !== "helmet_break") continue;
    if (typeof ev.tick !== "number" || !Number.isFinite(ev.tick) || ev.tick >= beforeTick) continue;
    events.push({
      ...ev,
      ...(teamSize !== undefined ? { team_size: teamSize } : {}),
      ...(humanSeat !== undefined ? { human_seat: humanSeat } : {}),
    });
    if (ev.kind !== "helmet_break") priorKills++;
  }
  events.sort((a, b) => a.tick - b.tick);
  return { events, priorKills };
}

/**
 * Convenience pipeline: frames + currentTick → visible kill-feed lines.
 *
 * @param {Array<object>} frames
 * @param {number} currentTick
 * @param {object} [options]
 * @returns {Array<object>}
 */
export function buildKillFeedFromFrames(frames, currentTick, options = {}) {
  const events = extractKillFeedEventsFromFrames(frames);
  const allEntries = buildKillFeedEntries(events, { ...options, upToTick: currentTick });
  return selectVisibleKillFeed(allEntries, currentTick, options);
}

// ================= INLINE SVG ICON BUILDERS (ZERO EXTERNAL ASSETS, TEXT-SAFE) =================

function svgEl(doc, tag, attrs = {}) {
  const el = doc.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

function buildSvgFromSpecs(doc, viewBox, width, height, className, shapes) {
  const svg = svgEl(doc, "svg", {
    viewBox,
    width,
    height,
    class: className,
    "aria-hidden": "true",
    focusable: "false",
  });
  for (const [tag, attrs] of shapes) {
    svg.appendChild(svgEl(doc, tag, attrs));
  }
  return svg;
}

const WEAPON_SVG_SPECS = Object.freeze({
  // Compact pump shotgun silhouette (short stock, pump forend, wide barrel)
  SG: Object.freeze({
    viewBox: "0 0 34 14",
    width: 28,
    height: 12,
    shapes: [
      ["path", { d: "M1 8.5 L7.5 6.8 L11 6.5 L12.5 5.2 L32 5.2 L32 7.2 L24 7.2 L24 8.8 L15.5 8.8 L14 7.6 L11.2 8.2 L9.8 11.4 L7.6 11.4 L8.4 8.6 L1 11 Z", fill: "currentColor" }],
      ["rect", { x: 16, y: 7.4, width: 7.5, height: 1.7, rx: 0.6, fill: "currentColor", opacity: "0.75" }],
    ],
  }),
  // Tactical carbine silhouette (stock, receiver, curved magazine, handguard)
  AR: Object.freeze({
    viewBox: "0 0 38 14",
    width: 31,
    height: 12,
    shapes: [
      ["path", { d: "M1 5.2 L6.5 5.2 L8.2 4.4 L18.5 4.4 L19.5 3.6 L21.5 3.6 L21.5 4.6 L36.5 4.6 L36.5 6.1 L28.5 6.1 L27.5 7.4 L21 7.4 L22.2 12.2 L19.8 12.4 L18.2 7.4 L13.8 7.4 L12.6 11.2 L10.6 11.2 L11.3 7.6 L8.2 7.6 L6.5 9.6 L1 9.6 Z", fill: "currentColor" }],
      ["rect", { x: 12, y: 3.1, width: 5.5, height: 1.1, rx: 0.4, fill: "currentColor" }],
    ],
  }),
  // Long-barrel scoped marksman rifle silhouette (DMR)
  DMR: Object.freeze({
    viewBox: "0 0 42 14",
    width: 34,
    height: 12,
    shapes: [
      ["path", { d: "M1 6.2 L7.8 5.6 L10.2 5.1 L24 5.1 L25 5.6 L41 5.6 L41 6.8 L30.5 6.8 L29.5 7.8 L22 7.8 L22.6 11.2 L20.5 11.2 L19.8 7.8 L14.2 7.8 L13 11 L11.2 11 L11.9 8.1 L8.5 8.1 L6.4 10.2 L1 10.2 Z", fill: "currentColor" }],
      // Top scope optic
      ["path", { d: "M11.5 2.4 L21.8 2.4 L22.6 1.9 L24.2 1.9 L24.2 4.1 L22.6 4.1 L21.8 3.6 L11.5 3.6 L10.8 4.1 L9.6 4.1 L9.6 1.9 L10.8 1.9 Z", fill: "currentColor" }],
      ["rect", { x: 13.5, y: 3.6, width: 1.4, height: 1.5, fill: "currentColor" }],
      ["rect", { x: 19.2, y: 3.6, width: 1.4, height: 1.5, fill: "currentColor" }],
    ],
  }),
  // Compact frag grenade silhouette (oval body, fuse collar, striker spoon, pull ring)
  HE: Object.freeze({
    viewBox: "0 0 18 14",
    width: 16,
    height: 12,
    shapes: [
      ["ellipse", { cx: 8.2, cy: 8.6, rx: 4.1, ry: 4.6, fill: "currentColor" }],
      ["rect", { x: 6.4, y: 2.2, width: 3.6, height: 2.2, rx: 0.5, fill: "currentColor" }],
      ["path", { d: "M10.0 2.5 L12.4 2.8 L13.8 5.2 L13.1 8.8 L11.9 8.5 L12.4 5.5 L11.4 3.8 L10.0 3.6 Z", fill: "currentColor" }],
      ["circle", { cx: 4.4, cy: 3.1, r: 1.4, fill: "none", stroke: "currentColor", "stroke-width": "1.2" }],
      ["line", { x1: 5.0, y1: 8.6, x2: 11.4, y2: 8.6, stroke: "#ef4444", "stroke-width": "1.25", "stroke-linecap": "round" }],
    ],
  }),
});

const MODIFIER_SVG_SPECS = Object.freeze({
  // Flank: curved rear-attack arrow hitting target back
  flank: Object.freeze({
    viewBox: "0 0 16 16",
    shapes: [
      ["path", { d: "M3 12 C3 6.5, 6 4, 11.5 4", fill: "none", stroke: "currentColor", "stroke-width": "1.9", "stroke-linecap": "round" }],
      ["path", { d: "M8.8 1.8 L12.8 4 L9.2 6.6", fill: "none", stroke: "currentColor", "stroke-width": "1.9", "stroke-linecap": "round", "stroke-linejoin": "round" }],
      ["path", { d: "M11.5 9 L14 11.5 L11.5 14", fill: "none", stroke: "currentColor", "stroke-width": "1.6", "stroke-linecap": "round", "stroke-linejoin": "round", opacity: "0.8" }],
    ],
  }),
  // Crossfire: two converging arrows onto a center mark
  crossfire: Object.freeze({
    viewBox: "0 0 16 16",
    shapes: [
      ["path", { d: "M1.8 3.2 L6.5 7.9 M6.5 4.4 L6.5 7.9 L3 7.9", fill: "none", stroke: "currentColor", "stroke-width": "1.7", "stroke-linecap": "round", "stroke-linejoin": "round" }],
      ["path", { d: "M14.2 3.2 L9.5 7.9 M9.5 4.4 L9.5 7.9 L13 7.9", fill: "none", stroke: "currentColor", "stroke-width": "1.7", "stroke-linecap": "round", "stroke-linejoin": "round" }],
      ["polygon", { points: "8,9.8 10.4,12.2 8,14.6 5.6,12.2", fill: "currentColor" }],
    ],
  }),
  // Victim blinded: flashbang starburst
  victim_blinded: Object.freeze({
    viewBox: "0 0 16 16",
    shapes: [
      ["circle", { cx: 8, cy: 8, r: 2.6, fill: "currentColor" }],
      ["path", { d: "M8 1.2 L8 3.6 M8 12.4 L8 14.8 M1.2 8 L3.6 8 M12.4 8 L14.8 8 M3.2 3.2 L5 5 M11 11 L12.8 12.8 M12.8 3.2 L11 5 M5 11 L3.2 12.8", stroke: "currentColor", "stroke-width": "1.7", "stroke-linecap": "round" }],
    ],
  }),
  // Victim reloading: circular reload arrows
  victim_reloading: Object.freeze({
    viewBox: "0 0 16 16",
    shapes: [
      ["path", { d: "M12.8 7.5 A4.8 4.8 0 1 0 11.4 11.5", fill: "none", stroke: "currentColor", "stroke-width": "1.8", "stroke-linecap": "round" }],
      ["path", { d: "M10.4 7.5 L13.1 7.8 L13.4 5", fill: "none", stroke: "currentColor", "stroke-width": "1.7", "stroke-linecap": "round", "stroke-linejoin": "round" }],
    ],
  }),
  // Victim suppressed: downward pressure chevrons
  victim_suppressed: Object.freeze({
    viewBox: "0 0 16 16",
    shapes: [
      ["path", { d: "M3 3.5 L8 7.2 L13 3.5", fill: "none", stroke: "currentColor", "stroke-width": "1.8", "stroke-linecap": "round", "stroke-linejoin": "round" }],
      ["path", { d: "M3 8.2 L8 11.9 L13 8.2", fill: "none", stroke: "currentColor", "stroke-width": "1.8", "stroke-linecap": "round", "stroke-linejoin": "round" }],
      ["line", { x1: 3.5, y1: 14, x2: 12.5, y2: 14, stroke: "currentColor", "stroke-width": "1.8", "stroke-linecap": "round" }],
    ],
  }),
  // Helmet broken then killed: cracked tactical helmet dome (armor-break mechanic)
  helmet_break: Object.freeze({
    viewBox: "0 0 16 16",
    shapes: [
      ["path", { d: "M2.2 10.6 C2.2 6.2 4.8 3.2 8 3.2 C11.2 3.2 13.8 6.2 13.8 10.6 L14.6 11.8 L1.4 11.8 Z", fill: "none", stroke: "currentColor", "stroke-width": "1.6", "stroke-linejoin": "round" }],
      ["path", { d: "M8.8 3.4 L7.3 6.6 L9.3 7.8 L7.2 11.6", fill: "none", stroke: "#fbbf24", "stroke-width": "1.7", "stroke-linecap": "round", "stroke-linejoin": "round" }],
    ],
  }),
  // Trade: opposing exchange arrows
  trade: Object.freeze({
    viewBox: "0 0 16 16",
    shapes: [
      ["path", { d: "M2.5 5.2 L13 5.2 M10.2 2.6 L13.2 5.2 L10.2 7.8", fill: "none", stroke: "currentColor", "stroke-width": "1.7", "stroke-linecap": "round", "stroke-linejoin": "round" }],
      ["path", { d: "M13.5 10.8 L3 10.8 M5.8 8.2 L2.8 10.8 L5.8 13.4", fill: "none", stroke: "currentColor", "stroke-width": "1.7", "stroke-linecap": "round", "stroke-linejoin": "round" }],
    ],
  }),
  // Team kill: warning triangle
  team_kill: Object.freeze({
    viewBox: "0 0 16 16",
    shapes: [
      ["path", { d: "M8 2 L14.4 13.4 L1.6 13.4 Z", fill: "none", stroke: "currentColor", "stroke-width": "1.6", "stroke-linejoin": "round" }],
      ["line", { x1: 8, y1: 5.8, x2: 8, y2: 9.6, stroke: "currentColor", "stroke-width": "1.7", "stroke-linecap": "round" }],
      ["circle", { cx: 8, cy: 11.6, r: 0.9, fill: "currentColor" }],
    ],
  }),
  // Self-elimination: inward loop-back burst mark
  self_kill: Object.freeze({
    viewBox: "0 0 16 16",
    shapes: [
      ["path", { d: "M12.6 8.2 A4.6 4.6 0 1 1 8.0 3.4", fill: "none", stroke: "currentColor", "stroke-width": "1.7", "stroke-linecap": "round" }],
      ["path", { d: "M8.0 1.4 L10.8 3.6 L7.8 5.6", fill: "none", stroke: "currentColor", "stroke-width": "1.6", "stroke-linecap": "round", "stroke-linejoin": "round" }],
      ["circle", { cx: 8, cy: 8.2, r: 1.5, fill: "currentColor" }],
    ],
  }),
});

/**
 * Build an inline SVG weapon icon element (`SG` | `AR` | `DMR` | `HE`).
 */
export function createWeaponSvg(weapon, doc = globalThis.document) {
  const code = normalizeWeaponCode(weapon) || "AR";
  const spec = WEAPON_SVG_SPECS[code];
  return buildSvgFromSpecs(doc, spec.viewBox, spec.width, spec.height, `kf-svg kf-svg-weapon kf-svg-${code.toLowerCase()}`, spec.shapes);
}

export const createWeaponIconSvg = createWeaponSvg;

/**
 * Build an inline SVG modifier icon element.
 */
export function createModifierSvg(mod, doc = globalThis.document) {
  const spec = MODIFIER_SVG_SPECS[mod];
  if (!spec) return null;
  return buildSvgFromSpecs(doc, spec.viewBox, 13, 13, `kf-svg kf-svg-mod kf-svg-${mod}`, spec.shapes);
}

/**
 * Build an inline SVG elimination mark for legacy victim-only bundles.
 */
export function createLegacyElimSvg(doc = globalThis.document) {
  return buildSvgFromSpecs(doc, "0 0 14 14", 12, 12, "kf-svg kf-svg-elim", [
    ["line", { x1: 3, y1: 3, x2: 11, y2: 11, stroke: "currentColor", "stroke-width": "2.1", "stroke-linecap": "round" }],
    ["line", { x1: 11, y1: 3, x2: 3, y2: 11, stroke: "currentColor", "stroke-width": "2.1", "stroke-linecap": "round" }],
  ]);
}

function buildParticipantEl(doc, actor, roleClass) {
  const wrap = doc.createElement("span");
  const teamCls = actor.team === "blue" ? "kf-team-blue" : actor.team === "red" ? "kf-team-red" : "kf-team-unknown";
  wrap.className = `${roleClass} ${teamCls}`;
  if (Number.isInteger(actor.agentId) && actor.agentId >= 0) {
    wrap.dataset.agentId = String(actor.agentId);
  }

  const nameEl = doc.createElement("span");
  nameEl.className = "kf-name";
  nameEl.textContent = actor.name;
  wrap.appendChild(nameEl);

  if (actor.roleShort) {
    const roleEl = doc.createElement("span");
    roleEl.className = "kf-role";
    roleEl.textContent = actor.roleShort;
    wrap.appendChild(roleEl);
  }
  return wrap;
}

/**
 * Render visible kill-feed entries into `container` using `textContent` and
 * `createElementNS` exclusively (no HTML string sinks).
 *
 * Returns `true` if the DOM was updated, `false` if skipped as unchanged.
 *
 * @param {HTMLElement | null} container
 * @param {Array<object>} visibleEntries
 * @param {Document} [doc]
 * @returns {boolean}
 */
export function renderKillFeed(container, visibleEntries, doc = globalThis.document) {
  if (!container || !doc) return false;
  const rows = Array.isArray(visibleEntries) ? visibleEntries : [];

  const sig = rows
    .map(
      (e) =>
        `${e.id}@${Math.round((e.opacity ?? 1) * 20)}:${e.killer ? e.killer.name : ""}:${e.victim ? e.victim.name : ""}:${e.weapon || ""}:${(e.modifiers || []).join(",")}:${e.goldFrame ? 1 : 0}`
    )
    .join("|");
  if (container.dataset && container.dataset.kfSig === sig) {
    return false;
  }

  const frag = doc.createDocumentFragment();
  for (let i = 0; i < rows.length; i++) {
    const entry = rows[i];
    const row = doc.createElement("div");
    const cls = ["kf-row"];
    if (entry.goldFrame) cls.push("kf-gold");
    if (entry.isTeamKill) cls.push("kf-tk");
    if (entry.isLegacy) cls.push("kf-legacy");
    if (entry.fading) cls.push("kf-fading");
    row.className = cls.join(" ");
    row.dataset.killId = String(entry.id);
    row.dataset.tick = String(entry.tick);
    if (entry.killer && Number.isInteger(entry.killer.agentId) && entry.killer.agentId >= 0) {
      row.dataset.killerId = String(entry.killer.agentId);
    }
    if (entry.victim && Number.isInteger(entry.victim.agentId) && entry.victim.agentId >= 0) {
      row.dataset.victimId = String(entry.victim.agentId);
    }
    row.dataset.gold = entry.goldFrame ? "1" : "0";
    row.dataset.legacy = entry.isLegacy ? "1" : "0";
    row.dataset.firstBlood = entry.isFirstBlood ? "1" : "0";
    row.dataset.trade = entry.isTrade ? "1" : "0";
    row.dataset.multikill = String(entry.killerKillCount || 0);
    if (typeof entry.opacity === "number" && entry.opacity < 0.999) {
      row.style.opacity = String(entry.opacity);
    }

    if (entry.goldFrame) {
      const badge = doc.createElement("span");
      badge.className = "kf-gold-badge";
      if (entry.isMultiKill) {
        badge.textContent = `${entry.killerKillCount}K`;
        badge.title = entry.isFirstBlood
          ? `First Blood · ${entry.killerKillCount}K multi-kill`
          : `${entry.killerKillCount}K multi-kill`;
      } else {
        badge.textContent = "FB";
        badge.title = "First Blood";
      }
      row.appendChild(badge);
    }

    if (!entry.isLegacy && entry.killer) {
      row.appendChild(buildParticipantEl(doc, entry.killer, "kf-killer"));

      const mid = doc.createElement("span");
      mid.className = "kf-mid";

      if (entry.weapon) {
        const wWrap = doc.createElement("span");
        wWrap.className = `kf-weapon kf-weapon-${entry.weapon.toLowerCase()}`;
        wWrap.dataset.weapon = entry.weapon;
        wWrap.title = WEAPON_LABELS[entry.weapon] || entry.weapon;
        wWrap.appendChild(createWeaponSvg(entry.weapon, doc));
        mid.appendChild(wWrap);
      }

      if (Array.isArray(entry.modifiers) && entry.modifiers.length > 0) {
        const modsWrap = doc.createElement("span");
        modsWrap.className = "kf-mods";
        for (let m = 0; m < entry.modifiers.length; m++) {
          const modKey = entry.modifiers[m];
          const svg = createModifierSvg(modKey, doc);
          if (!svg) continue;
          const mWrap = doc.createElement("span");
          mWrap.className = `kf-mod kf-mod-${modKey}`;
          mWrap.dataset.mod = modKey;
          const meta = MODIFIER_META[modKey];
          mWrap.title = meta ? meta.label : modKey;
          mWrap.appendChild(svg);
          modsWrap.appendChild(mWrap);
        }
        if (modsWrap.childNodes.length > 0) {
          mid.appendChild(modsWrap);
        }
      }

      row.appendChild(mid);
    } else {
      const mid = doc.createElement("span");
      mid.className = "kf-mid kf-mid-legacy";
      const elimWrap = doc.createElement("span");
      elimWrap.className = "kf-elim-icon";
      elimWrap.title = "Eliminated";
      elimWrap.appendChild(createLegacyElimSvg(doc));
      mid.appendChild(elimWrap);
      row.appendChild(mid);
    }

    if (entry.victim) {
      row.appendChild(buildParticipantEl(doc, entry.victim, "kf-victim"));
    }

    frag.appendChild(row);
  }

  container.replaceChildren(frag);
  if (container.dataset) {
    container.dataset.kfSig = sig;
    container.dataset.kfCount = String(rows.length);
  }
  return true;
}

/**
 * Resolve which operator agentId(s) a hovered or tapped kill-feed DOM node
 * refers to. Hovering/tapping a specific `.kf-killer` or `.kf-victim` span
 * targets that participant; hovering/tapping elsewhere on `.kf-row` targets
 * both participants (deduplicated).
 *
 * @param {HTMLElement | null} rowEl
 * @param {HTMLElement | null} [targetEl]
 * @returns {number[]}
 */
export function resolveKillFeedTargetAgentIds(rowEl, targetEl = null) {
  const parseId = (raw) => {
    if (raw === undefined || raw === null || raw === "") return null;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 0 ? n : null;
  };
  if (targetEl && typeof targetEl.closest === "function") {
    const partEl = targetEl.closest(".kf-killer, .kf-victim");
    if (partEl && partEl.dataset) {
      const pid = parseId(partEl.dataset.agentId);
      if (pid !== null) return [pid];
    }
  }
  if (!rowEl || !rowEl.dataset) return [];
  const ids = [];
  const kId = parseId(rowEl.dataset.killerId);
  const vId = parseId(rowEl.dataset.victimId);
  if (kId !== null) ids.push(kId);
  if (vId !== null && vId !== kId) ids.push(vId);
  return ids;
}
