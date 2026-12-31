/**
 * Broadcast gauges HUD engine, round win-probability curve, defuse-margin pill,
 * and end-of-round summary card (pure logic + inline-SVG DOM renderers).
 *
 * Pure data functions run in both the browser and Node.js with zero external
 * dependencies. All text is written strictly via `textContent` and all SVG
 * primitives via `createElementNS` (no HTML string sinks).
 */

import { MAX_SEATS_PER_TEAM, ROLE_NAMES, ROLE_SHORTS, normalizeTeam } from "./callsigns.js?v=1";
import { renderTitlesSummary } from "./moments.js?v=1";
import {
  TICK_HZ,
  extractStateSummary,
  predictFrameWinProb,
} from "./win_prob.js?v=1";

const SVG_NS = "http://www.w3.org/2000/svg";
let _svgClipSeq = 0;

export const SWING_THRESHOLD = 0.12;
export const SWING_COALESCE_TICKS = 10;
export const COMEBACK_CARD_THRESHOLD = 0.15;

function clamp(v, lo, hi) {
  const n = Number(v);
  if (Number.isNaN(n) || n < lo) return lo;
  if (n > hi) return hi;
  return n;
}

function safeInt(v, fallback = null) {
  return typeof v === "number" && Number.isInteger(v) ? v : fallback;
}

function safeNonNegInt(v) {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null;
}

function safeTeam(rawTeam, agentId, teamSize) {
  try {
    if (rawTeam !== null && rawTeam !== undefined) return normalizeTeam(rawTeam);
  } catch (_) {
    // Fallback to agentId.
  }
  if (agentId !== null && teamSize > 0 && agentId < 2 * teamSize) {
    return agentId < teamSize ? "red" : "blue";
  }
  return "unknown";
}

function resolveOperator(agentId, rawTeam, teamSize, humanSeat, registry) {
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
        roleShort: info.role_short,
      };
    } catch (_) {
      // Fallback below.
    }
  }
  const roleIdx = seat !== null ? seat % 3 : -1;
  const roleShort = roleIdx >= 0 ? ROLE_SHORTS[roleIdx] : "";
  const role = roleIdx >= 0 ? ROLE_NAMES[roleIdx] : "";
  const tag = team === "blue" ? "BLUE" : team === "red" ? "RED" : "UNIT";
  const name = isHuman ? "Wildcard" : seat !== null ? `${tag} #${seat + 1}` : tag;
  return { agentId, seat, team, name, role, roleShort };
}

/**
 * Compute defuse-margin pill state from an `extractStateSummary` object.
 *
 * When `options.maskDefuseProg` is true (Red Honest-View / Human Drop-In),
 * live CT defuse progress and nearest CT distance are masked so hidden
 * defuse activity never leaks through fog of war.
 *
 * @param {object} summary
 * @param {object} [options]
 * @returns {object}
 */
export function computeDefuseMarginState(summary, options = {}) {
  if (!summary || !summary.armed) {
    return { visible: false };
  }
  const maskDefuseProg = Boolean(options && options.maskDefuseProg);
  const siteLabel = summary.armed_site === 1 ? "SITE A" : "SITE B";
  const fuseS = Math.max(0, Number(summary.fuse_remaining_s) || 0);
  const defuseTotalS = Math.max(0, Number(summary.defuse_total_s) || 9.0);
  const defuseProg = maskDefuseProg ? 0 : clamp(Number(summary.defuse_prog) || 0, 0, 1);
  const defuseRemS = maskDefuseProg
    ? defuseTotalS
    : Math.max(0, Number(summary.defuse_remaining_s) || 0);
  const marginS = fuseS - defuseRemS;
  const nearestDistM =
    !maskDefuseProg &&
    summary.nearest_def_dist_m !== null &&
    summary.nearest_def_dist_m !== undefined &&
    Number.isFinite(Number(summary.nearest_def_dist_m))
      ? Number(summary.nearest_def_dist_m)
      : null;

  let status = "SAFE";
  let tone = "safe";
  if (!maskDefuseProg && defuseProg > 0.01 && marginS >= -0.05) {
    status = "DEFUSING";
    tone = "defusing";
  } else if (marginS < 0) {
    status = "NO TIME";
    tone = "impossible";
  } else if (marginS < 2.5) {
    status = "TIGHT";
    tone = "tight";
  }

  return {
    visible: true,
    siteLabel,
    fuseS,
    defuseRemS,
    marginS,
    defuseProg,
    nearestDistM,
    status,
    tone,
  };
}

/**
 * Format win-reason integer / raw label into a concise broadcast label.
 */
export function formatBroadcastReason(winReason, rawLabel) {
  if (winReason === 1) return "BLUE ELIMINATED";
  if (winReason === 2) return "RED ELIMINATED";
  if (winReason === 3) return "DETONATION";
  if (winReason === 4) return "DEFUSED";
  if (winReason === 5) return "TIME EXPIRED";
  const s = String(rawLabel || "").replace(/_/g, " ").trim().toUpperCase();
  return s || "ROUND COMPLETE";
}

function unwrapFrame(item) {
  if (!item || typeof item !== "object") return null;
  if (item.frame && typeof item.frame === "object") return item.frame;
  return item;
}

function agentEffHp(ag) {
  if (!ag || !ag.alive) return 0;
  return (
    Math.max(0, Number(ag.hp) || 0) +
    Math.max(0, Number(ag.armor) || 0) +
    Math.max(0, Number(ag.shield_hp) || 0)
  );
}

/**
 * Resolve a Monte Carlo win probability at `tick` via causal step-hold from
 * either a `win_prob_mc` metadata block (`{ samples: [...] }`) or a raw sample array.
 */
export function lookupWinProbMc(winProbMc, tick) {
  const samples = Array.isArray(winProbMc)
    ? winProbMc
    : winProbMc && Array.isArray(winProbMc.samples)
      ? winProbMc.samples
      : null;
  if (!samples || samples.length === 0) return null;
  let best = null;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    if (!s || typeof s !== "object") continue;
    const st = Number(s.tick);
    if (!Number.isFinite(st)) continue;
    if (st <= tick) {
      best = s;
    } else {
      break;
    }
  }
  const chosen = best || samples[0];
  if (!chosen || typeof chosen !== "object") return null;
  const val =
    typeof chosen.wp_mc === "number" && Number.isFinite(chosen.wp_mc)
      ? chosen.wp_mc
      : typeof chosen.wp_mc_raw === "number" && Number.isFinite(chosen.wp_mc_raw)
        ? chosen.wp_mc_raw
        : null;
  return val === null ? null : clamp(val, 0, 1);
}

/**
 * Build a full per-round win-probability timeline, swing markers, and
 * end-of-round summary (MVP by WPA, team damage/kills, curve).
 *
 * Works identically on live accumulated frames, pre-hydrated v2 bundles, and
 * legacy v1 bundles (degrading gracefully when shooter attribution is absent).
 *
 * @param {Array<object>} rawFrames  Array of frames or `{ frame, map }` steps.
 * @param {object} [options]
 * @returns {object}
 */
export function buildRoundAnalytics(rawFrames, options = {}) {
  const model = options.model || null;
  const initMap = options.initMap || null;
  const registry = options.registry || null;
  const winProbMc = options.winProbMc || null;
  const hasValidWinProbMc = lookupWinProbMc(winProbMc, 0) !== null;
  const wpMcK =
    hasValidWinProbMc &&
    winProbMc &&
    typeof winProbMc === "object" &&
    Number.isInteger(winProbMc.k_rollouts) &&
    winProbMc.k_rollouts > 0
      ? winProbMc.k_rollouts
      : null;
  const swingThreshold =
    typeof options.swingThreshold === "number" && options.swingThreshold > 0
      ? options.swingThreshold
      : SWING_THRESHOLD;

  const points = []; // [{ tick, wpRed, source, armed }]
  const swings = []; // [{ tick, wpRed, deltaRed, team, kind, label }]
  const opStats = new Map(); // agentId -> { info, wpa, kills, damage, objectives }
  let usedMc = false;

  let teamSize = 5;
  let humanSeat = -1;
  let blueDamageDealt = 0; // damage taken by Red (team 0)
  let redDamageDealt = 0; // damage taken by Blue (team 1)
  let blueKills = 0;
  let redKills = 0;
  let attributionCount = 0;

  let prevEffHpById = new Map();
  let prevWpRed = null;
  let prevArmed = false;
  let lastFrame = null;
  let maxTickSeen = 0;

  function ensureOp(agentId, rawTeam) {
    if (agentId === null) return null;
    if (!opStats.has(agentId)) {
      const info = resolveOperator(agentId, rawTeam, teamSize, humanSeat, registry);
      opStats.set(agentId, {
        ...info,
        wpa: 0,
        kills: 0,
        damage: 0,
        objectives: 0,
      });
    }
    return opStats.get(agentId);
  }

  const list = Array.isArray(rawFrames) ? rawFrames : [];
  for (let i = 0; i < list.length; i++) {
    const fr = unwrapFrame(list[i]);
    if (!fr) continue;
    const tick = typeof fr.tick === "number" && Number.isFinite(fr.tick) ? Math.trunc(fr.tick) : i;
    if (points.length > 0 && tick === points[points.length - 1].tick) {
      // Skip trailing quiet hold frames repeating the final done tick; allow a
      // same-tick transition into `done: true` to update the terminal point.
      if (lastFrame && lastFrame.done) continue;
      if (!fr.done && (!Array.isArray(fr.events) || fr.events.length === 0)) continue;
    }

    const summary = extractStateSummary(fr, initMap);
    teamSize = summary.team_size;
    if (Number.isInteger(fr.human_seat)) humanSeat = fr.human_seat;
    lastFrame = fr;
    if (tick > maxTickSeen) maxTickSeen = tick;

    // Prefer Monte Carlo wp_mc if present on frame or bundle winProbMc; otherwise heuristic model.
    let wpRed;
    let source = "heuristic";
    if (typeof fr.wp_mc === "number" && Number.isFinite(fr.wp_mc)) {
      wpRed = clamp(fr.wp_mc, 0, 1);
      source = "mc";
      usedMc = true;
    } else if (hasValidWinProbMc) {
      if (summary.done) {
        wpRed = summary.winner === 0 ? 1.0 : summary.winner === 1 ? 0.0 : 0.5;
        source = "mc";
        usedMc = true;
      } else {
        const mcVal = lookupWinProbMc(winProbMc, tick);
        if (mcVal !== null) {
          wpRed = mcVal;
          source = "mc";
          usedMc = true;
        } else if (typeof fr.wp_heur === "number" && Number.isFinite(fr.wp_heur)) {
          wpRed = clamp(fr.wp_heur, 0, 1);
        } else {
          wpRed = predictFrameWinProb(fr, { initMap, model });
        }
      }
    } else if (typeof fr.wp_heur === "number" && Number.isFinite(fr.wp_heur)) {
      wpRed = clamp(fr.wp_heur, 0, 1);
    } else {
      wpRed = predictFrameWinProb(fr, { initMap, model });
    }
    points.push({ tick, wpRed, source, armed: summary.armed });

    // Frame-to-frame effective HP drop -> exact team damage dealt (works on v1 & v2!)
    const curEffHpById = new Map();
    const agents = Array.isArray(fr.agents) ? fr.agents : [];
    const victimDropsThisTick = new Map();
    for (let a = 0; a < agents.length; a++) {
      const ag = agents[a];
      if (!ag || typeof ag !== "object") continue;
      const aid = safeNonNegInt(ag.id !== undefined ? ag.id : a);
      if (aid === null) continue;
      const curHp = agentEffHp(ag);
      curEffHpById.set(aid, curHp);
      if (prevEffHpById.has(aid)) {
        const drop = prevEffHpById.get(aid) - curHp;
        if (drop > 0.01) {
          victimDropsThisTick.set(aid, drop);
          if (ag.team === 0) blueDamageDealt += drop;
          else if (ag.team === 1) redDamageDealt += drop;
        }
      }
    }
    prevEffHpById = curEffHpById;

    const deltaRed = prevWpRed !== null ? wpRed - prevWpRed : 0;

    // Inspect events on this frame for kills, objective events, and WPA attribution.
    const events = Array.isArray(fr.events) ? fr.events : [];
    const frameAttributedActions = []; // [{ agentId, team, kind, label }]
    const explicitDamageShooters = new Set();
    for (let e = 0; e < events.length; e++) {
      const ev = events[e];
      if (!ev || typeof ev !== "object") continue;
      if (ev.kind === "damage" || ev.kind === "hit") {
        const shooterId = safeNonNegInt(ev.shooter !== undefined ? ev.shooter : ev.attacker);
        const dmgVal = Number(ev.dmg !== undefined ? ev.dmg : ev.damage);
        if (shooterId !== null && Number.isFinite(dmgVal) && dmgVal > 0) {
          explicitDamageShooters.add(shooterId);
          const rec = ensureOp(shooterId, ev.shooter_team);
          if (rec) rec.damage += dmgVal;
        }
      }
    }
    for (let e = 0; e < events.length; e++) {
      const ev = events[e];
      if (!ev || typeof ev !== "object") continue;
      const kind = ev.kind;
      if (kind === "kill" || kind === "team_kill") {
        const killerId = safeNonNegInt(ev.killer);
        const victimId = safeNonNegInt(ev.victim !== undefined ? ev.victim : ev.id);
        const victimTeam = safeTeam(
          ev.victim_team !== undefined ? ev.victim_team : ev.team,
          victimId,
          teamSize
        );
        const killerTeam = killerId !== null ? safeTeam(ev.killer_team, killerId, teamSize) : "unknown";
        const isTk = kind === "team_kill" || (killerTeam !== "unknown" && killerTeam === victimTeam);

        if (!isTk) {
          if (victimTeam === "red") blueKills += 1;
          else if (victimTeam === "blue") redKills += 1;
        }

        if (killerId !== null && !isTk && (killerTeam === "red" || killerTeam === "blue")) {
          attributionCount += 1;
          const rec = ensureOp(killerId, killerTeam);
          if (rec) {
            rec.kills += 1;
            if (
              !explicitDamageShooters.has(killerId) &&
              victimId !== null &&
              victimDropsThisTick.has(victimId)
            ) {
              rec.damage += victimDropsThisTick.get(victimId);
            }
          }
          frameAttributedActions.push({
            agentId: killerId,
            team: killerTeam,
            kind: "kill",
            label: `${rec ? rec.name : "KILL"} ELIM`,
          });
        }
      } else if (kind === "armed") {
        const actorId = safeNonNegInt(ev.actor);
        if (actorId !== null) {
          attributionCount += 1;
          const rec = ensureOp(actorId, "red");
          if (rec) rec.objectives += 1;
          frameAttributedActions.push({
            agentId: actorId,
            team: "red",
            kind: "armed",
            label: `PLANT ${summary.armed_site === 2 ? "B" : "A"}`,
          });
        }
      } else if (kind === "defuse") {
        const actorId = safeNonNegInt(ev.actor);
        if (actorId !== null) {
          attributionCount += 1;
          const rec = ensureOp(actorId, "blue");
          if (rec) rec.objectives += 1;
          frameAttributedActions.push({
            agentId: actorId,
            team: "blue",
            kind: "defuse",
            label: "DEFUSE",
          });
        }
      }
    }

    // Split same-tick WPA evenly among same-team attributed actions on that tick.
    if (frameAttributedActions.length > 0 && prevWpRed !== null) {
      const byTeam = { red: [], blue: [] };
      for (const act of frameAttributedActions) {
        if (act.team === "red" || act.team === "blue") byTeam[act.team].push(act);
      }
      for (const tKey of ["red", "blue"]) {
        const acts = byTeam[tKey];
        if (acts.length === 0) continue;
        const teamDelta = tKey === "red" ? deltaRed : -deltaRed;
        const share = teamDelta / acts.length;
        for (const act of acts) {
          const rec = opStats.get(act.agentId);
          if (rec) rec.wpa += share;
        }
      }
    }

    // Record swing marker on large WP shift or bomb plant/defuse transition.
    const justArmed = summary.armed && !prevArmed;
    const isBigSwing = prevWpRed !== null && Math.abs(deltaRed) >= swingThreshold;
    if (justArmed || isBigSwing) {
      const swingTeam = justArmed ? "red" : deltaRed >= 0 ? "red" : "blue";
      const primaryAct = frameAttributedActions[0] || null;
      const label = justArmed
        ? `PLANT ${summary.armed_site === 2 ? "B" : "A"}`
        : primaryAct
          ? primaryAct.label
          : `${swingTeam === "red" ? "RED" : "BLUE"} SWING`;
      const prevSwing = swings.length > 0 ? swings[swings.length - 1] : null;
      if (
        prevSwing &&
        tick - prevSwing.tick <= SWING_COALESCE_TICKS &&
        !justArmed &&
        prevSwing.kind !== "armed"
      ) {
        if (Math.abs(deltaRed) > Math.abs(prevSwing.deltaRed)) {
          swings[swings.length - 1] = {
            tick,
            wpRed,
            deltaRed: Math.round(deltaRed * 1000) / 1000,
            team: swingTeam,
            kind: primaryAct ? primaryAct.kind : "swing",
            label,
          };
        }
      } else {
        swings.push({
          tick,
          wpRed,
          deltaRed: Math.round(deltaRed * 1000) / 1000,
          team: swingTeam,
          kind: justArmed ? "armed" : primaryAct ? primaryAct.kind : "swing",
          label,
        });
      }
    }

    prevWpRed = wpRed;
    prevArmed = summary.armed;
  }

  // Build end-of-round summary if we have at least one frame.
  const lastSummary = lastFrame ? extractStateSummary(lastFrame, initMap) : null;
  const done = Boolean(lastSummary && lastSummary.done);
  const winner =
    lastSummary && lastSummary.winner === 0
      ? "red"
      : lastSummary && lastSummary.winner === 1
        ? "blue"
        : "draw";

  // Pick Round MVP strictly by Win-Probability Added (tie-break: kills, damage, seat).
  let mvp = null;
  const attributionAvailable = attributionCount > 0;
  if (attributionAvailable && opStats.size > 0) {
    const candidates = Array.from(opStats.values());
    candidates.sort((a, b) => {
      if (Math.abs(b.wpa - a.wpa) > 1e-6) return b.wpa - a.wpa;
      if (b.kills !== a.kills) return b.kills - a.kills;
      if (Math.abs(b.damage - a.damage) > 0.5) return b.damage - a.damage;
      return (a.agentId ?? 99) - (b.agentId ?? 99);
    });
    const top = candidates[0];
    if (top) {
      mvp = {
        agentId: top.agentId,
        name: top.name,
        team: top.team,
        roleShort: top.roleShort,
        wpa: Math.round(top.wpa * 10000) / 10000,
        wpaPct: Math.round(top.wpa * 1000) / 10,
        kills: top.kills,
        damage: Math.round(top.damage),
        objectives: top.objectives,
      };
    }
  }

  // Detect comeback (winner had <= COMEBACK_CARD_THRESHOLD before final tick)
  let comeback = null;
  if (done && (winner === "red" || winner === "blue") && points.length >= 2) {
    let minWinnerWp = 1.0;
    for (let i = 0; i < points.length - 1; i++) {
      const wWp = winner === "red" ? points[i].wpRed : 1.0 - points[i].wpRed;
      if (wWp < minWinnerWp) minWinnerWp = wWp;
    }
    if (minWinnerWp <= COMEBACK_CARD_THRESHOLD) {
      comeback = {
        team: winner,
        minWpPct: Math.max(1, Math.round(minWinnerWp * 100)),
      };
    }
  }

  const endSummary = lastSummary
    ? {
        done,
        winner,
        winReason: formatBroadcastReason(lastFrame.win_reason, lastFrame.win_reason_label),
        ticks: maxTickSeen,
        durationS: Math.round((maxTickSeen / TICK_HZ) * 10) / 10,
        attributionAvailable,
        mvp,
        comeback,
        teams: {
          blue: {
            kills: blueKills,
            damage: Math.round(blueDamageDealt),
            survived: lastSummary.blue_alive,
            teamSize,
          },
          red: {
            kills: redKills,
            damage: Math.round(redDamageDealt),
            survived: lastSummary.red_alive,
            teamSize,
          },
        },
        curve: points,
        swings,
        maxTick: Math.max(1, maxTickSeen),
        wpSource: usedMc ? "mc" : "heuristic",
        wpMcK,
      }
    : null;

  return {
    points,
    swings,
    endSummary,
    maxTick: Math.max(1, maxTickSeen),
    wpSource: usedMc ? "mc" : "heuristic",
    wpMcK,
  };
}

/**
 * Downsample a timeline for clean SVG curve rendering (keeps first, last, and local extrema).
 */
export function downsampleCurve(points, maxPoints = 120) {
  if (!Array.isArray(points) || points.length <= maxPoints) return points || [];
  const out = [points[0]];
  const step = (points.length - 2) / (maxPoints - 2);
  for (let i = 1; i < maxPoints - 1; i++) {
    out.push(points[Math.round(i * step)]);
  }
  out.push(points[points.length - 1]);
  return out;
}

// ---------------------------------------------------------------------------
// Inline-SVG curve builder & DOM renderers (100% textContent + createElementNS)
// ---------------------------------------------------------------------------

function createSvgEl(doc, tag, attrs = {}) {
  const el = doc.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

/**
 * Build an inline SVG win-probability curve with Blue (top) vs Red (bottom)
 * split fills, 50% midline, optional playhead, and swing markers.
 *
 * Y-mapping: top (y=padY) = 100% Blue (wpRed=0), bottom (y=H-padY) = 100% Red (wpRed=1),
 * midline (y=H/2) = 50/50. Matches Blue-left / Red-right visual theme cleanly.
 */
export function buildWinProbCurveSvg(
  doc,
  {
    points = [],
    swings = [],
    moments = [],
    currentTick = null,
    maxTick = 1,
    width = 240,
    height = 38,
    showPlayhead = true,
    masked = false,
  } = {}
) {
  const svg = createSvgEl(doc, "svg", {
    class: "wp-curve-svg",
    viewBox: `0 0 ${width} ${height}`,
    width,
    height,
    role: "img",
    "aria-label": masked ? "Win probability hidden in honest view" : "Round win probability curve",
  });

  const padX = 4;
  const padY = 4;
  const plotW = Math.max(10, width - padX * 2);
  const plotH = Math.max(8, height - padY * 2);
  const midY = padY + plotH / 2;

  // 50% baseline dashed line
  svg.appendChild(
    createSvgEl(doc, "line", {
      x1: padX,
      y1: midY.toFixed(1),
      x2: (padX + plotW).toFixed(1),
      y2: midY.toFixed(1),
      class: "wp-curve-midline",
    })
  );

  if (masked || !Array.isArray(points) || points.length === 0) {
    return svg;
  }

  const effectiveMaxTick = Math.max(
    1,
    Number(maxTick) || 1,
    points[points.length - 1].tick || 1,
    typeof currentTick === "number" ? currentTick : 1
  );

  const visiblePoints =
    typeof currentTick === "number" && Number.isFinite(currentTick)
      ? points.filter((p) => p.tick <= currentTick)
      : points;
  const drawPts = downsampleCurve(visiblePoints.length > 0 ? visiblePoints : [points[0]], 110);

  const xOf = (t) => padX + clamp(t / effectiveMaxTick, 0, 1) * plotW;
  const yOf = (wpRed) => padY + clamp(wpRed, 0, 1) * plotH;

  if (drawPts.length >= 2) {
    const lineCoords = drawPts.map((p) => `${xOf(p.tick).toFixed(1)},${yOf(p.wpRed).toFixed(1)}`);
    const xFirst = xOf(drawPts[0].tick).toFixed(1);
    const xLast = xOf(drawPts[drawPts.length - 1].tick).toFixed(1);

    // Blue-favored area (above midline, wpRed < 0.5) & Red-favored area (below midline, wpRed > 0.5)
    const uid = `wpclip_${++_svgClipSeq}`;
    const defs = createSvgEl(doc, "defs");

    const clipBlue = createSvgEl(doc, "clipPath", { id: `${uid}_b` });
    clipBlue.appendChild(
      createSvgEl(doc, "rect", { x: padX, y: padY, width: plotW, height: plotH / 2 })
    );
    defs.appendChild(clipBlue);

    const clipRed = createSvgEl(doc, "clipPath", { id: `${uid}_r` });
    clipRed.appendChild(
      createSvgEl(doc, "rect", { x: padX, y: midY, width: plotW, height: plotH / 2 })
    );
    defs.appendChild(clipRed);
    svg.appendChild(defs);

    const areaD = `M ${xFirst} ${midY.toFixed(1)} L ${lineCoords.join(" L ")} L ${xLast} ${midY.toFixed(1)} Z`;
    svg.appendChild(
      createSvgEl(doc, "path", {
        d: areaD,
        class: "wp-curve-area-blue",
        "clip-path": `url(#${uid}_b)`,
      })
    );
    svg.appendChild(
      createSvgEl(doc, "path", {
        d: areaD,
        class: "wp-curve-area-red",
        "clip-path": `url(#${uid}_r)`,
      })
    );

    svg.appendChild(
      createSvgEl(doc, "polyline", {
        points: lineCoords.join(" "),
        class: "wp-curve-line",
      })
    );
  }

  // Swing markers (dots/diamonds)
  if (Array.isArray(swings)) {
    for (let i = 0; i < swings.length; i++) {
      const sw = swings[i];
      if (typeof currentTick === "number" && sw.tick > currentTick) continue;
      const cx = xOf(sw.tick);
      const cy = yOf(sw.wpRed);
      const cls =
        sw.kind === "armed"
          ? "wp-swing-dot wp-swing-armed"
          : sw.team === "red"
            ? "wp-swing-dot wp-swing-red"
            : "wp-swing-dot wp-swing-blue";
      const marker = createSvgEl(doc, "circle", {
        cx: cx.toFixed(1),
        cy: cy.toFixed(1),
        r: sw.kind === "armed" ? "3.2" : "2.6",
        class: cls,
      });
      if (sw.label) {
        const title = createSvgEl(doc, "title");
        title.textContent = sw.label;
        marker.appendChild(title);
      }
      svg.appendChild(marker);
    }
  }

  // Moment markers on the WP curve (for highlights navigation & visual payoff)
  if (Array.isArray(moments) && moments.length > 0) {
    for (let i = 0; i < moments.length; i++) {
      const mo = moments[i];
      if (!mo || typeof mo.tick !== "number") continue;
      if (typeof currentTick === "number" && mo.tick > currentTick) continue;
      const tier = mo.tier === 3 ? 3 : mo.tier === 2 ? 2 : 1;
      const teamCls = mo.team === "red" ? "team-red" : mo.team === "blue" ? "team-blue" : "team-neutral";
      const cx = xOf(mo.tick);
      const cy = yOf(typeof mo.wpRed === "number" && Number.isFinite(mo.wpRed) ? mo.wpRed : 0.5);
      const g = createSvgEl(doc, "g", {
        class: `wp-moment-marker tier-${tier} ${teamCls}`,
        "data-moment-id": mo.id || "",
        "data-moment-tick": String(mo.tick),
        "data-moment-tier": String(tier),
        "data-moment-title": mo.title || "",
      });
      if (tier === 3) {
        g.appendChild(
          createSvgEl(doc, "circle", {
            cx: cx.toFixed(1),
            cy: cy.toFixed(1),
            r: "6.0",
            class: "wp-moment-halo",
          })
        );
        const rO = 4.6;
        const rI = 1.9;
        const starPts = [
          `${cx.toFixed(1)},${(cy - rO).toFixed(1)}`,
          `${(cx + rI).toFixed(1)},${(cy - rI).toFixed(1)}`,
          `${(cx + rO).toFixed(1)},${cy.toFixed(1)}`,
          `${(cx + rI).toFixed(1)},${(cy + rI).toFixed(1)}`,
          `${cx.toFixed(1)},${(cy + rO).toFixed(1)}`,
          `${(cx - rI).toFixed(1)},${(cy + rI).toFixed(1)}`,
          `${(cx - rO).toFixed(1)},${cy.toFixed(1)}`,
          `${(cx - rI).toFixed(1)},${(cy - rI).toFixed(1)}`,
        ].join(" ");
        g.appendChild(
          createSvgEl(doc, "polygon", {
            points: starPts,
            class: "wp-moment-shape",
          })
        );
      } else {
        const r = tier === 2 ? 3.8 : 2.7;
        const diaPts = [
          `${cx.toFixed(1)},${(cy - r).toFixed(1)}`,
          `${(cx + r).toFixed(1)},${cy.toFixed(1)}`,
          `${cx.toFixed(1)},${(cy + r).toFixed(1)}`,
          `${(cx - r).toFixed(1)},${cy.toFixed(1)}`,
        ].join(" ");
        g.appendChild(
          createSvgEl(doc, "polygon", {
            points: diaPts,
            class: "wp-moment-shape",
          })
        );
      }
      if (mo.label || mo.title) {
        const titleEl = createSvgEl(doc, "title");
        titleEl.textContent = mo.label || mo.title;
        g.appendChild(titleEl);
      }
      svg.appendChild(g);
    }
  }

  // Playhead cursor at current tick
  if (showPlayhead && drawPts.length > 0) {
    const last = drawPts[drawPts.length - 1];
    const px = xOf(last.tick);
    const py = yOf(last.wpRed);
    svg.appendChild(
      createSvgEl(doc, "line", {
        x1: px.toFixed(1),
        y1: padY,
        x2: px.toFixed(1),
        y2: (padY + plotH).toFixed(1),
        class: "wp-curve-playhead",
      })
    );
    svg.appendChild(
      createSvgEl(doc, "circle", {
        cx: px.toFixed(1),
        cy: py.toFixed(1),
        r: "3.0",
        class: last.wpRed >= 0.5 ? "wp-curve-head-red" : "wp-curve-head-blue",
      })
    );
  }

  return svg;
}

/**
 * Render live gauges HUD elements from current frame summary, WP, and curve timeline.
 * All writes use strictly `textContent` / `style` / `createElementNS`.
 */
export function renderGaugesHud(els, state) {
  if (!els || !els.root) return;
  if (!state || !state.visible || !state.summary) {
    els.root.hidden = true;
    if (els.defusePill) els.defusePill.hidden = true;
    return;
  }
  els.root.hidden = false;

  const s = state.summary;
  const masked = Boolean(state.honestMasked);
  const rawWp = Number(state.wpRed ?? 0.5);
  const wpRed = masked || !Number.isFinite(rawWp) ? 0.5 : clamp(rawWp, 0, 1);
  const bluePct = Math.round((1 - wpRed) * 100);
  const redPct = 100 - bluePct;

  if (els.wpBluePct) els.wpBluePct.textContent = masked ? "FOG" : `${bluePct}%`;
  if (els.wpRedPct) els.wpRedPct.textContent = masked ? "FOG" : `${redPct}%`;
  if (els.wpBlueFill) els.wpBlueFill.style.width = `${masked ? 50 : bluePct}%`;
  if (els.wpRedFill) els.wpRedFill.style.width = `${masked ? 50 : redPct}%`;
  if (els.wpBar && typeof els.wpBar.setAttribute === "function") {
    els.wpBar.setAttribute("aria-valuenow", String(masked ? 50 : bluePct));
    els.wpBar.setAttribute("aria-valuetext", masked ? "Fog of war" : `Blue ${bluePct}%, Red ${redPct}%`);
  }
  if (els.wpSource) {
    els.wpSource.textContent = masked ? "FOG" : state.wpSource === "mc" ? "MC" : "WP";
  }

  // Alive pips inside gauges strip (mirrors exact alive counts, scales 1..12)
  const renderPips = (el, alive, total, teamCls) => {
    if (!el) return;
    const doc = el.ownerDocument;
    const safeTotal = Math.max(1, Math.min(MAX_SEATS_PER_TEAM, total || 5));
    if (el.childElementCount !== safeTotal) {
      el.replaceChildren();
      for (let i = 0; i < safeTotal; i++) {
        const pip = doc.createElement("span");
        pip.className = `bg-pip ${teamCls}`;
        el.appendChild(pip);
      }
    }
    for (let i = 0; i < safeTotal; i++) {
      el.children[i].classList.toggle("dead", i >= alive);
    }
  };
  const maskBlue = state.honestSide === "red";
  const maskRed = state.honestSide === "blue";

  renderPips(els.bluePips, maskBlue ? s.team_size : s.blue_alive, s.team_size, "blue");
  renderPips(els.redPips, maskRed ? s.team_size : s.red_alive, s.team_size, "red");

  // Team effective HP, ammo, utility bars
  const blueHpFrac = s.blue_max_eff_hp > 0 ? clamp(s.blue_eff_hp / s.blue_max_eff_hp, 0, 1) : 0;
  const redHpFrac = s.red_max_eff_hp > 0 ? clamp(s.red_eff_hp / s.red_max_eff_hp, 0, 1) : 0;
  const blueAmmoFrac = s.blue_max_ammo > 0 ? clamp(s.blue_ammo / s.blue_max_ammo, 0, 1) : 0;
  const redAmmoFrac = s.red_max_ammo > 0 ? clamp(s.red_ammo / s.red_max_ammo, 0, 1) : 0;
  const maxUtil = Math.max(1, 2 * s.team_size);
  const blueUtilFrac = clamp(s.blue_util / maxUtil, 0, 1);
  const redUtilFrac = clamp(s.red_util / maxUtil, 0, 1);

  const blueEffHp = Number.isFinite(Number(s.blue_eff_hp)) ? Number(s.blue_eff_hp) : 0;
  const redEffHp = Number.isFinite(Number(s.red_eff_hp)) ? Number(s.red_eff_hp) : 0;
  const blueUtil = Number.isFinite(Number(s.blue_util)) ? Number(s.blue_util) : 0;
  const redUtil = Number.isFinite(Number(s.red_util)) ? Number(s.red_util) : 0;
  if (els.blueHpVal) els.blueHpVal.textContent = maskBlue ? "FOG" : `${Math.round(blueEffHp)}`;
  if (els.blueHpFill) els.blueHpFill.style.width = `${maskBlue ? 0 : Math.round(blueHpFrac * 100)}%`;
  if (els.blueAmmoVal) els.blueAmmoVal.textContent = maskBlue ? "--" : `${Math.round(blueAmmoFrac * 100)}%`;
  if (els.blueAmmoFill) els.blueAmmoFill.style.width = `${maskBlue ? 0 : Math.round(blueAmmoFrac * 100)}%`;
  if (els.blueUtilVal) els.blueUtilVal.textContent = maskBlue ? "--" : `${blueUtil}`;
  if (els.blueUtilFill) els.blueUtilFill.style.width = `${maskBlue ? 0 : Math.round(blueUtilFrac * 100)}%`;

  if (els.redHpVal) els.redHpVal.textContent = maskRed ? "FOG" : `${Math.round(redEffHp)}`;
  if (els.redHpFill) els.redHpFill.style.width = `${maskRed ? 0 : Math.round(redHpFrac * 100)}%`;
  if (els.redAmmoVal) els.redAmmoVal.textContent = maskRed ? "--" : `${Math.round(redAmmoFrac * 100)}%`;
  if (els.redAmmoFill) els.redAmmoFill.style.width = `${maskRed ? 0 : Math.round(redAmmoFrac * 100)}%`;
  if (els.redUtilVal) els.redUtilVal.textContent = maskRed ? "--" : `${redUtil}`;
  if (els.redUtilFill) els.redUtilFill.style.width = `${maskRed ? 0 : Math.round(redUtilFrac * 100)}%`;

  // Blinded / suppressed micro-status chips
  if (els.blueStatus) {
    const parts = [];
    if (!maskBlue && s.blue_blinded > 0) parts.push(`BLD ${s.blue_blinded}`);
    if (!maskBlue && s.blue_suppressed > 0) parts.push(`SUP ${s.blue_suppressed}`);
    els.blueStatus.textContent = parts.join(" · ");
    els.blueStatus.hidden = parts.length === 0;
  }
  if (els.redStatus) {
    const parts = [];
    if (!maskRed && s.red_blinded > 0) parts.push(`BLD ${s.red_blinded}`);
    if (!maskRed && s.red_suppressed > 0) parts.push(`SUP ${s.red_suppressed}`);
    els.redStatus.textContent = parts.join(" · ");
    els.redStatus.hidden = parts.length === 0;
  }

  // Round WP curve sparkline
  if (els.curveWrap) {
    const svg = buildWinProbCurveSvg(els.curveWrap.ownerDocument, {
      points: state.points || [],
      swings: state.swings || [],
      moments: state.momentMarkers || [],
      currentTick: s.tick,
      maxTick: Math.max(s.max_ticks || 700, state.maxTick || 1, s.tick || 1),
      width: 240,
      height: 36,
      showPlayhead: true,
      masked,
    });
    els.curveWrap.replaceChildren(svg);
  }

  // Defuse-margin pill (visible only when site is armed; masks CT defuse progress in Red Honest-View)
  if (els.defusePill) {
    const dm = computeDefuseMarginState(s, { maskDefuseProg: maskBlue });
    if (!dm.visible) {
      els.defusePill.hidden = true;
    } else {
      els.defusePill.hidden = false;
      els.defusePill.className = `defuse-margin-pill tone-${dm.tone}`;
      const sign = dm.marginS >= 0 ? "+" : "";
      if (els.defuseSite) els.defuseSite.textContent = dm.siteLabel;
      if (els.defuseStatus) els.defuseStatus.textContent = dm.status;
      if (els.defuseTimes) {
        const distPart =
          !maskBlue && dm.nearestDistM !== null ? ` · ${dm.nearestDistM.toFixed(0)}m` : "";
        els.defuseTimes.textContent = `${dm.fuseS.toFixed(1)}s/${dm.defuseRemS.toFixed(1)}s (${sign}${dm.marginS.toFixed(1)}s)${distPart}`;
      }
    }
  }
}

/**
 * Render the end-of-round broadcast card body inside `container`.
 * Uses strictly `textContent` and `createElementNS`.
 */
export function renderEndOfRoundCard(container, summary) {
  if (!container) return;
  const doc = container.ownerDocument;
  if (!summary || !summary.done) {
    container.hidden = true;
    container.replaceChildren();
    return;
  }
  container.hidden = false;

  const frag = doc.createDocumentFragment();

  // 1. MVP Row (or graceful legacy v1 fallback)
  const mvpBox = doc.createElement("div");
  mvpBox.className = "eor-mvp";
  const mvpLabel = doc.createElement("span");
  mvpLabel.className = "eor-tag";
  mvpLabel.textContent = "ROUND MVP";
  mvpBox.appendChild(mvpLabel);

  if (summary.mvp) {
    const nameEl = doc.createElement("span");
    nameEl.className = `eor-mvp-name team-${summary.mvp.team}`;
    nameEl.textContent = summary.mvp.name;
    mvpBox.appendChild(nameEl);

    if (summary.mvp.roleShort) {
      const roleEl = doc.createElement("span");
      roleEl.className = `eor-role team-${summary.mvp.team}`;
      roleEl.textContent = summary.mvp.roleShort;
      mvpBox.appendChild(roleEl);
    }

    const wpaEl = doc.createElement("span");
    wpaEl.className = "eor-wpa";
    const sign = summary.mvp.wpaPct >= 0 ? "+" : "";
    wpaEl.textContent = `${sign}${summary.mvp.wpaPct.toFixed(1)}% WPA`;
    mvpBox.appendChild(wpaEl);

    const kEl = doc.createElement("span");
    kEl.className = "eor-mvp-stat";
    const dmgSuffix = summary.mvp.damage > 0 ? ` · ${summary.mvp.damage} DMG` : "";
    kEl.textContent = `${summary.mvp.kills}K${dmgSuffix}`;
    mvpBox.appendChild(kEl);
  } else {
    const legacyEl = doc.createElement("span");
    legacyEl.className = "eor-legacy-note";
    legacyEl.textContent = summary.attributionAvailable
      ? "No decisive attributed plays"
      : "Shooter MVP unavailable (legacy v1 replay)";
    mvpBox.appendChild(legacyEl);
  }
  frag.appendChild(mvpBox);

  // 2. Comeback badge if applicable
  if (summary.comeback) {
    const cb = doc.createElement("div");
    cb.className = `eor-comeback team-${summary.comeback.team}`;
    cb.textContent = `COMEBACK · WON FROM ${summary.comeback.minWpPct}% WP`;
    frag.appendChild(cb);
  }

  // 3. Team Stats Grid (Blue CT vs Red T: Kills, Damage, Alive)
  const statsGrid = doc.createElement("div");
  statsGrid.className = "eor-teams";

  const makeTeamCol = (teamKey, label, data) => {
    const col = doc.createElement("div");
    col.className = `eor-team-col team-${teamKey}`;
    const hdr = doc.createElement("div");
    hdr.className = "eor-team-hdr";
    hdr.textContent = label;
    const vals = doc.createElement("div");
    vals.className = "eor-team-vals";
    vals.textContent = `${data.kills} K · ${data.damage} DMG · ${data.survived}/${data.teamSize} UP`;
    col.appendChild(hdr);
    col.appendChild(vals);
    return col;
  };
  const tn = summary.teamNames && typeof summary.teamNames === "object" ? summary.teamNames : null;
  const blueColLabel = tn && tn.blue ? `${tn.blue.toUpperCase()} · BLUE (CT)` : "BLUE (CT)";
  const redColLabel = tn && tn.red ? `${tn.red.toUpperCase()} · RED (T)` : "RED (T)";
  statsGrid.appendChild(makeTeamCol("blue", blueColLabel, summary.teams.blue));
  statsGrid.appendChild(makeTeamCol("red", redColLabel, summary.teams.red));
  frag.appendChild(statsGrid);

  // 4. Full Round Win-Probability Curve with Swing & Moment Markers
  const curveBox = doc.createElement("div");
  curveBox.className = "eor-curve-box";
  const curveHdr = doc.createElement("div");
  curveHdr.className = "eor-curve-hdr";
  const lblL = doc.createElement("span");
  lblL.textContent =
    summary.wpSource === "mc"
      ? summary.wpMcK
        ? `WIN PROBABILITY · MC (K=${summary.wpMcK})`
        : "WIN PROBABILITY · MC"
      : "WIN PROBABILITY CURVE";
  const lblR = doc.createElement("span");
  const momentMarkers = Array.isArray(summary.momentMarkers) ? summary.momentMarkers : [];
  const momentPart =
    momentMarkers.length > 0
      ? ` · ${momentMarkers.length} MOMENT${momentMarkers.length === 1 ? "" : "S"}`
      : "";
  lblR.textContent = `${summary.durationS.toFixed(1)}s · ${summary.swings.length} SWING${summary.swings.length === 1 ? "" : "S"}${momentPart}`;
  curveHdr.appendChild(lblL);
  curveHdr.appendChild(lblR);
  curveBox.appendChild(curveHdr);

  const svg = buildWinProbCurveSvg(doc, {
    points: summary.curve || [],
    swings: summary.swings || [],
    moments: momentMarkers,
    currentTick: null,
    maxTick: summary.maxTick || 1,
    width: 300,
    height: 64,
    showPlayhead: false,
    masked: false,
  });
  curveBox.appendChild(svg);
  frag.appendChild(curveBox);

  // 5. Round Titles Summary per Operator (if any moments earned)
  if (
    summary.titlesSummary &&
    ((Array.isArray(summary.titlesSummary.operators) && summary.titlesSummary.operators.length > 0) ||
      (Array.isArray(summary.titlesSummary.teamTitles) && summary.titlesSummary.teamTitles.length > 0))
  ) {
    const titlesBox = doc.createElement("div");
    titlesBox.className = "eor-titles-box";
    const titlesHdr = doc.createElement("div");
    titlesHdr.className = "eor-titles-hdr";
    titlesHdr.textContent = "TITLES EARNED";
    titlesBox.appendChild(titlesHdr);

    const titlesBody = doc.createElement("div");
    titlesBody.className = "eor-titles-body";
    renderTitlesSummary(titlesBody, summary.titlesSummary, { compact: true });
    titlesBox.appendChild(titlesBody);
    frag.appendChild(titlesBox);
  }

  container.replaceChildren(frag);
}
