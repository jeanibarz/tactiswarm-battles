/**
 * Broadcast Squad Roster label and activity-highlight helpers.
 *
 * Pure ES module with zero DOM dependencies so every rule (call-sign parity
 * with `callsigns.js` / `nameplates.js` / `killfeed.js` / `moments.js`,
 * Drop-In `"Wildcard"` handling, Fog-of-War role/weapon masking, and
 * kill-feed / moment-banner highlight precedence) runs directly in Node.js
 * and browser environments.
 */

import { MAX_SEATS_PER_TEAM, ROLE_NAMES, ROLE_SHORTS, normalizeTeam } from "./callsigns.js?v=1";
import { resolveOperatorIdentity } from "./nameplates.js?v=1";

export const ROSTER_ROLE_GLYPHS = Object.freeze(["B", "S", "R"]); // Breacher, Smoker, Scout (Recon)
export const ROSTER_WEAPON_SHORTS = Object.freeze(["SG", "AR", "DMR"]);

function parseOptionalNonNegInt(val) {
  return typeof val === "number" && Number.isInteger(val) && val >= 0 ? val : null;
}

function safeCanonicalTeam(rawTeam) {
  try {
    if (rawTeam !== null && rawTeam !== undefined) {
      return normalizeTeam(rawTeam);
    }
  } catch (_) {
    // Fall through to unknown.
  }
  return "unknown";
}

function normalizeRosterWeapon(weapon, fallbackRoleIdx) {
  if (typeof weapon === "number" && Number.isInteger(weapon)) {
    if (weapon >= 0 && weapon < ROSTER_WEAPON_SHORTS.length) {
      return ROSTER_WEAPON_SHORTS[weapon];
    }
  }
  if (typeof weapon === "string") {
    const upper = weapon.trim().toUpperCase();
    if (upper === "SG" || upper === "AR" || upper === "DMR") {
      return upper;
    }
  }
  if (Number.isInteger(fallbackRoleIdx) && fallbackRoleIdx >= 0 && fallbackRoleIdx < ROSTER_WEAPON_SHORTS.length) {
    return ROSTER_WEAPON_SHORTS[fallbackRoleIdx];
  }
  return "AR";
}

/**
 * Resolve the display label fields for a single Squad Roster row.
 *
 * Returns plain text strings only (callers write via `textContent` / `title`).
 * - Fixed call-signs always match `callsigns.js` / `nameplates.js` / `killfeed.js`.
 * - Drop-In human operator resolves to `"Wildcard"`.
 * - Under Fog of War (`hiddenByFog: true`), role and weapon badges are masked
 *   to `"?"` and `"---"` so hidden enemy loadouts/scavenged weapons never leak.
 *
 * @param {object} [params]
 * @param {number | null | undefined} [params.agentId]
 * @param {number | null | undefined} [params.seat]
 * @param {number | string | null | undefined} [params.team]
 * @param {number | null | undefined} [params.role]
 * @param {number | string | null | undefined} [params.weapon]
 * @param {number} [params.teamSize]
 * @param {number} [params.humanSeat]
 * @param {number} [params.humanAgentId]
 * @param {boolean} [params.isHuman]
 * @param {boolean} [params.hiddenByFog]
 * @param {object | null | undefined} [params.registry]
 * @returns {{
 *   callsign: string,
 *   team: "red" | "blue" | "unknown",
 *   teamCode: number,
 *   seat: number | null,
 *   slotNumber: number | null,
 *   roleBadge: string,
 *   roleShort: string,
 *   roleName: string,
 *   weaponBadge: string,
 *   isHuman: boolean,
 *   hiddenByFog: boolean,
 *   tooltip: string,
 *   compactLabel: string,
 * }}
 */
export function formatRosterRowLabel({
  agentId = null,
  seat = null,
  team = null,
  role = null,
  weapon = null,
  teamSize = 5,
  humanSeat = -1,
  humanAgentId = -1,
  isHuman = false,
  hiddenByFog = false,
  registry = null,
} = {}) {
  const safeSeat = parseOptionalNonNegInt(seat);
  const clampedSeat = safeSeat !== null && safeSeat < MAX_SEATS_PER_TEAM ? safeSeat : null;
  const rawTeamSize = Number.isInteger(teamSize) && teamSize >= 1 ? teamSize : 5;
  const safeTeamSize = Math.min(
    MAX_SEATS_PER_TEAM,
    clampedSeat !== null ? Math.max(rawTeamSize, clampedSeat + 1) : rawTeamSize
  );

  const canonicalHint = safeCanonicalTeam(team);
  let effectiveAgentId = parseOptionalNonNegInt(agentId);
  if (effectiveAgentId === null && clampedSeat !== null) {
    if (canonicalHint === "blue") {
      effectiveAgentId = safeTeamSize + clampedSeat;
    } else if (canonicalHint === "red") {
      effectiveAgentId = clampedSeat;
    }
  }

  const effectiveHumanAgentId =
    isHuman === true && effectiveAgentId !== null
      ? effectiveAgentId
      : Number.isInteger(humanAgentId)
        ? humanAgentId
        : -1;

  const ident = resolveOperatorIdentity({
    agentId: effectiveAgentId,
    team,
    role,
    teamSize: safeTeamSize,
    humanSeat: Number.isInteger(humanSeat) ? humanSeat : -1,
    humanAgentId: effectiveHumanAgentId,
    registry,
  });

  const resolvedIsHuman = Boolean(isHuman) || ident.isHuman;
  const callsign = resolvedIsHuman
    ? String(registry && typeof registry.humanDropIn === "string" ? registry.humanDropIn : "Wildcard")
    : String(ident.name);

  const masked = Boolean(hiddenByFog);
  const roleIdx =
    Number.isInteger(role) && role >= 0 && role < ROSTER_ROLE_GLYPHS.length
      ? role
      : ident.seat !== null
        ? ident.seat % ROSTER_ROLE_GLYPHS.length
        : -1;

  const roleBadge = masked ? "?" : roleIdx >= 0 ? ROSTER_ROLE_GLYPHS[roleIdx] : "?";
  const roleShort = masked ? "?" : roleIdx >= 0 ? ROLE_SHORTS[roleIdx] : ident.roleShort || "";
  const roleName = masked ? "" : roleIdx >= 0 ? ROLE_NAMES[roleIdx] : ident.role || "";
  const weaponBadge = masked ? "---" : normalizeRosterWeapon(weapon, roleIdx);
  const slotNumber = ident.seat !== null ? ident.seat + 1 : clampedSeat !== null ? clampedSeat + 1 : null;

  const nameWithTag = resolvedIsHuman ? `${callsign} (You)` : callsign;
  const tooltip = masked
    ? `${nameWithTag} · Hidden (Fog of War)`
    : roleName
      ? `${nameWithTag} · ${roleName} (${weaponBadge})`
      : `${nameWithTag} (${weaponBadge})`;

  return {
    callsign,
    team: ident.team,
    teamCode: ident.teamCode,
    seat: ident.seat !== null ? ident.seat : clampedSeat,
    slotNumber,
    roleBadge,
    roleShort,
    roleName,
    weaponBadge,
    isHuman: resolvedIsHuman,
    hiddenByFog: masked,
    tooltip,
    compactLabel: `${callsign} ${roleBadge} ${weaponBadge}`,
  };
}

/**
 * Resolve the transient activity highlight for a Squad Roster row.
 *
 * Priority:
 * 1. Fog-of-War masked enemies never highlight (`null`).
 * 2. Active moment banner naming this operator -> `{ kind: "banner", tier }`.
 * 3. Active kill-feed pulse (recent kill / hover / tap) -> `{ kind: "kill", reason, strength }`.
 * 4. Otherwise `null`.
 *
 * @param {object} [params]
 * @param {number | null | undefined} [params.agentId]
 * @param {string | null | undefined} [params.callsign]
 * @param {number | string | null | undefined} [params.team]
 * @param {boolean} [params.hiddenByFog]
 * @param {Map<number, { strength: number, reason?: string }> | null | undefined} [params.pulsedAgents]
 * @param {object | null | undefined} [params.activeBanner]
 * @returns {{ kind: "banner", tier: number } | { kind: "kill", reason: string, strength: number } | null}
 */
export function resolveRosterRowHighlight({
  agentId = null,
  callsign = "",
  team = null,
  hiddenByFog = false,
  pulsedAgents = null,
  activeBanner = null,
} = {}) {
  if (hiddenByFog) return null;

  const rowTeam = safeCanonicalTeam(team);
  if (activeBanner && typeof activeBanner === "object") {
    const stage = activeBanner.stage && typeof activeBanner.stage === "object" ? activeBanner.stage : null;
    const moment = stage && stage.moment && typeof stage.moment === "object"
      ? stage.moment
      : activeBanner.moment && typeof activeBanner.moment === "object"
        ? activeBanner.moment
        : null;
    const operators = moment && Array.isArray(moment.operators) ? moment.operators : null;
    if (typeof callsign === "string" && callsign.length > 0 && operators && operators.includes(callsign)) {
      const bannerTeam = safeCanonicalTeam(moment.team);
      if (bannerTeam === "unknown" || rowTeam === "unknown" || bannerTeam === rowTeam) {
        const rawTier = stage && Number.isInteger(stage.tier) ? stage.tier : moment.tier;
        const tier = rawTier === 2 || rawTier === 3 ? rawTier : 1;
        return { kind: "banner", tier };
      }
    }
  }

  const safeId = parseOptionalNonNegInt(agentId);
  if (safeId !== null && pulsedAgents && typeof pulsedAgents.get === "function") {
    const pulse = pulsedAgents.get(safeId);
    if (pulse && typeof pulse.strength === "number" && pulse.strength > 0) {
      return {
        kind: "kill",
        reason: typeof pulse.reason === "string" ? pulse.reason : "kill",
        strength: pulse.strength,
      };
    }
  }

  return null;
}
