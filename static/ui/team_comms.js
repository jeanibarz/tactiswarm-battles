/**
 * Team Communication (RFC v7 Slice K8): Pure state, callout catalog, formatting,
 * K2 shared-contact marker helpers, and K3 ally-status text voicing.
 *
 * Pure ES module (zero bundler, runs in browsers and Node.js unit tests).
 */

export const NUM_CALLOUT_ACTS = 20;

export const COMMS_EV_QUEUED = 0;
export const COMMS_EV_DELIVERED = 1;
export const COMMS_EV_COVERED = 2;
export const COMMS_EV_DROPPED = 3;
export const COMMS_EV_COLLISION_LOST = 4;
export const COMMS_EV_DIRECT = 5;
export const COMMS_EV_MASK_FAILED = 6;

export const CONTRACT_CALLOUT_DEFS = Object.freeze([
  { id: 0, code: "SILENT", label: "Silent", short: "", icon: "", cat: "none", hotkey: "", color: "#94a3b8" },
  { id: 1, code: "CONTACT", label: "Contact", short: "CONTACT", icon: "!", cat: "alert", hotkey: "3", color: "#f97316" },
  { id: 2, code: "HEARD", label: "Heard Enemy", short: "HEARD", icon: "≈", cat: "alert", hotkey: "", color: "#fbbf24" },
  { id: 3, code: "ENEMY_DOWN", label: "Enemy Down", short: "DOWN", icon: "×", cat: "alert", hotkey: "", color: "#22c55e" },
  { id: 4, code: "CLEAR", label: "Area Clear", short: "CLEAR", icon: "✓", cat: "status", hotkey: "0", color: "#34d399" },
  { id: 5, code: "BOMB", label: "Bomb Spotted", short: "BOMB", icon: "◈", cat: "alert", hotkey: "4", color: "#ef4444" },
  { id: 6, code: "NOT_HERE", label: "Site Clear / Not Here", short: "NOT HERE", icon: "∅", cat: "alert", hotkey: "4", color: "#38bdf8" },
  { id: 7, code: "GO", label: "Go / Execute", short: "GO!", icon: "▶", cat: "command", hotkey: "8", color: "#38bdf8" },
  { id: 8, code: "HOLD", label: "Hold Position", short: "HOLD", icon: "■", cat: "command", hotkey: "9", color: "#f59e0b" },
  { id: 9, code: "FALL_BACK", label: "Fall Back", short: "FALL BACK", icon: "◀", cat: "command", hotkey: "9", color: "#f43f5e" },
  { id: 10, code: "ROTATE", label: "Rotate", short: "ROTATE", icon: "⟳", cat: "command", hotkey: "0", color: "#c084fc" },
  { id: 11, code: "REGROUP", label: "Regroup", short: "REGROUP", icon: "◎", cat: "command", hotkey: "", color: "#60a5fa" },
  { id: 12, code: "NEED_HEAL", label: "Need Heal", short: "HEAL ME", icon: "+", cat: "request", hotkey: "6", color: "#4ade80" },
  { id: 13, code: "NEED_SMOKE", label: "Need Smoke", short: "SMOKE", icon: "☁", cat: "request", hotkey: "5", color: "#cbd5e1" },
  { id: 14, code: "NEED_FLASH", label: "Need Flash", short: "FLASH", icon: "☀", cat: "request", hotkey: "5", color: "#fde047" },
  { id: 15, code: "COVER_ME", label: "Cover Me", short: "COVER ME", icon: "⛨", cat: "request", hotkey: "7", color: "#fb923c" },
  { id: 16, code: "UTIL_OUT", label: "Utility Out", short: "UTIL OUT", icon: "◉", cat: "alert", hotkey: "", color: "#a78bfa" },
  { id: 17, code: "I_TAKE", label: "I Take / On Me", short: "I TAKE", icon: "⚑", cat: "status", hotkey: "", color: "#38bdf8" },
  { id: 18, code: "YES", label: "Roger / Yes", short: "ROGER", icon: "✓", cat: "reply", hotkey: "8", color: "#4ade80" },
  { id: 19, code: "NO", label: "Negative / No", short: "NEGATIVE", icon: "✕", cat: "reply", hotkey: "9", color: "#f87171" },
]);

export const CALLOUT_CATALOG = CONTRACT_CALLOUT_DEFS;

const DEF_BY_CODE = new Map(CONTRACT_CALLOUT_DEFS.map((d) => [d.code, d]));

/**
 * Resolve callout metadata by integer kind ID and optional server-provided name.
 *
 * @param {number} kind
 * @param {string} [kindName]
 */
export function getCalloutDef(kind, kindName = "") {
  const cleanName = typeof kindName === "string" ? kindName.trim().toUpperCase() : "";
  if (cleanName && DEF_BY_CODE.has(cleanName)) {
    return { ...DEF_BY_CODE.get(cleanName), id: Number(kind) || DEF_BY_CODE.get(cleanName).id };
  }
  const id = Number(kind) | 0;
  if (id >= 0 && id < CONTRACT_CALLOUT_DEFS.length) {
    return CONTRACT_CALLOUT_DEFS[id];
  }
  return {
    id,
    code: cleanName || `CALL_${id}`,
    label: cleanName || `Call ${id}`,
    short: cleanName || `CALL ${id}`,
    icon: "•",
    cat: "status",
    hotkey: "",
    color: "#94a3b8",
  };
}

/**
 * Decode event delivery status from C99 `TS_COMMS_EV_*` outcome enum (`0..6`).
 *
 * @param {number} outcome
 */
export function decodeCommsOutcome(outcome) {
  const oc = Number(outcome) | 0;
  if (oc === COMMS_EV_COLLISION_LOST) return { status: "collision", badge: "COLLISION", delivered: false };
  if (oc === COMMS_EV_DROPPED) return { status: "dropped", badge: "DROPPED", delivered: false };
  if (oc === COMMS_EV_MASK_FAILED) return { status: "dropped", badge: "BLOCKED", delivered: false };
  if (oc === COMMS_EV_QUEUED) return { status: "queued", badge: "QUEUED", delivered: false };
  if (oc === COMMS_EV_COVERED) return { status: "covered", badge: "COVERED", delivered: true };
  if (oc === COMMS_EV_DIRECT) return { status: "direct", badge: "DIRECT", delivered: true };
  return { status: "live", badge: "RADIO", delivered: true };
}

/**
 * Format a callout event into display text and concise spoken operator phrase.
 *
 * @param {object} ev
 */
export function formatCommsCall(ev) {
  const def = getCalloutDef(ev?.kind ?? 0, ev?.kind_name ?? "");
  const payload = Number(ev?.payload ?? 0) | 0;
  const rawOutcome = ev && ev.outcome !== undefined ? ev.outcome : COMMS_EV_DELIVERED;
  const outcome = decodeCommsOutcome(rawOutcome);
  const code = def.code;

  let text = def.short || def.label;
  let spoken = def.label;

  if (code === "CONTACT") {
    text = payload > 1 ? `CONTACT ×${payload}` : "CONTACT";
    spoken = payload > 1 ? `Contact, ${payload} hostiles!` : "Contact!";
  } else if (code === "HEARD") {
    text = "HEARD ENEMY";
    spoken = "Movement heard!";
  } else if (code === "BOMB") {
    const site = payload === 1 ? "A" : payload === 2 ? "B" : "";
    text = site ? `BOMB SITE ${site}` : "BOMB";
    spoken = site ? `Bomb at ${site}!` : "Bomb spotted!";
  } else if (code === "NOT_HERE") {
    const site = payload === 1 ? "A" : payload === 2 ? "B" : "";
    text = site ? `NOT AT ${site}` : "NOT HERE";
    spoken = site ? `Not at ${site}!` : "Not here!";
  } else if (code === "ROTATE") {
    const site = payload === 1 ? "A" : payload === 2 ? "B" : "";
    text = site ? `ROTATE → ${site}` : "ROTATE";
    spoken = site ? `Rotate ${site}!` : "Rotate!";
  } else if (code === "REGROUP") {
    text = "REGROUP";
    spoken = "Regroup on me!";
  } else if (code === "GO") {
    text = "GO · EXECUTE";
    spoken = "Go, go!";
  } else if (code === "HOLD") {
    text = "HOLD";
    spoken = "Hold!";
  } else if (code === "FALL_BACK") {
    text = "FALL BACK";
    spoken = "Fall back!";
  } else if (code === "UTIL_OUT") {
    text = "UTIL OUT";
    spoken = "Grenade out!";
  } else if (code === "I_TAKE") {
    text = "I TAKE";
    spoken = "I've got it!";
  } else if (code === "ENEMY_DOWN") {
    text = "ENEMY DOWN";
    spoken = "Enemy down!";
  } else if (code === "CLEAR") {
    text = "CLEAR";
    spoken = "Area clear!";
  } else if (code === "NEED_HEAL") {
    text = "NEED HEAL";
    spoken = "Need heal!";
  } else if (code === "NEED_SMOKE") {
    text = "NEED SMOKE";
    spoken = "Need smoke!";
  } else if (code === "NEED_FLASH") {
    text = "NEED FLASH";
    spoken = "Need flash!";
  } else if (code === "COVER_ME") {
    text = "COVER ME";
    spoken = "Cover me!";
  } else if (code === "YES") {
    text = "ROGER";
    spoken = "Roger!";
  } else if (code === "NO") {
    text = "NEGATIVE";
    spoken = "Negative!";
  }

  return {
    def,
    code,
    text,
    spoken,
    ...outcome,
  };
}

/**
 * Voice K3 ally status fields as compact, readable text badges.
 *
 * @param {object} st
 * @returns {Array<{ key: string, text: string, tone: string }>}
 */
export function formatAllyStatusBadges(st) {
  if (!st || typeof st !== "object") return [];
  const out = [];
  if (st.channeling) out.push({ key: "channeling", text: "OBJ", tone: "warn" });
  if (st.flashed) out.push({ key: "flashed", text: "BLIND", tone: "danger" });
  if (st.reloading) out.push({ key: "reloading", text: "RLD", tone: "muted" });
  if (st.low_ammo) out.push({ key: "low_ammo", text: "LOW AMMO", tone: "warn" });
  if (st.is_caller) out.push({ key: "caller", text: "IGL", tone: "accent" });
  if (st.is_medic) out.push({ key: "medic", text: "MED", tone: "good" });
  if (st.util_ready) out.push({ key: "util_ready", text: "UTIL", tone: "info" });
  return out;
}

/**
 * Stateful tracker for live/replay team comms markers, standing commands, and transcript log.
 *
 * @param {{ maxLog?: number, markerTtlTicks?: number }} [opts]
 */
export function createCommsState({ maxLog = 40, markerTtlTicks = 70 } = {}) {
  let lastRoundKey = "";
  let seenEventKeys = new Set();
  /** @type {Array<object>} */
  let log = [];
  /** @type {Array<object>} */
  let markers = [];
  /** @type {{ 0: object | null, 1: object | null }} */
  let standing = { 0: null, 1: null };
  let lastTick = -1;

  function reset() {
    seenEventKeys = new Set();
    log = [];
    markers = [];
    standing = { 0: null, 1: null };
    lastTick = -1;
  }

  /**
   * Ingest a frame's `comms` payload. Returns newly seen comms events for audio dispatch.
   *
   * @param {object | null | undefined} comms
   * @param {number} tick
   * @param {string} [roundKey]
   * @returns {Array<object>} newly observed events this tick
   */
  function ingest(comms, tick, roundKey = "") {
    const t = Number.isFinite(Number(tick)) ? Number(tick) : 0;
    if ((roundKey && roundKey !== lastRoundKey) || (lastTick >= 0 && t < lastTick - 2)) {
      reset();
      lastRoundKey = roundKey;
    } else if (roundKey) {
      lastRoundKey = roundKey;
    }
    lastTick = t;

    // Expire old map callout markers.
    markers = markers.filter((m) => t - m.tick <= markerTtlTicks && t >= m.tick);

    if (!comms || !comms.enabled) {
      return [];
    }

    // Update standing command snapshot from nets if present.
    if (comms.nets && typeof comms.nets === "object") {
      for (const teamId of [0, 1]) {
        const net = comms.nets[String(teamId)] || comms.nets[teamId];
        if (!net) continue;
        const sk = Number(net.standing_kind || 0) | 0;
        if (sk > 0) {
          const fmt = formatCommsCall({ kind: sk, kind_name: net.standing_name || "", payload: net.standing_payload || 0 });
          standing[teamId] = { kind: sk, code: fmt.code, text: fmt.text, color: fmt.def.color, team: teamId };
        } else {
          standing[teamId] = null;
        }
      }
    }

    const rawEvents = Array.isArray(comms.events) ? comms.events : [];
    const fresh = [];
    for (let i = 0; i < rawEvents.length; i++) {
      const ev = rawEvents[i];
      if (!ev || typeof ev !== "object") continue;
      const evTick = Number.isFinite(Number(ev.tick)) ? Number(ev.tick) : t;
      const evOutcome = ev.outcome !== undefined ? Number(ev.outcome) : COMMS_EV_DELIVERED;
      const key = `${evTick}:${ev.speaker ?? -1}:${ev.kind ?? 0}:${evOutcome}:${ev.payload ?? 0}:${ev.id ?? i}`;
      if (seenEventKeys.has(key)) continue;
      seenEventKeys.add(key);

      const formatted = formatCommsCall(ev);
      const entry = {
        key,
        tick: evTick,
        team: Number(ev.team ?? 0) | 0,
        speaker: Number(ev.speaker ?? -1) | 0,
        kind: Number(ev.kind ?? 0) | 0,
        kind_name: formatted.code,
        outcome: evOutcome,
        x: Number(ev.x ?? 0),
        y: Number(ev.y ?? 0),
        payload: Number(ev.payload ?? 0) | 0,
        flags: Number(ev.flags ?? 0) | 0,
        text: formatted.text,
        spoken: formatted.spoken,
        icon: formatted.def.icon,
        color: formatted.def.color,
        cat: formatted.def.cat,
        status: formatted.status,
        badge: formatted.badge,
        delivered: formatted.delivered,
      };
      fresh.push(entry);
      log.unshift(entry);
      if (log.length > maxLog) log.length = maxLog;

      if (entry.delivered && Number.isFinite(entry.x) && Number.isFinite(entry.y) && (entry.x > 0 || entry.y > 0)) {
        markers.push(entry);
        if (markers.length > 18) markers.shift();
      }
      if (entry.delivered && formatted.def.cat === "command") {
        standing[entry.team] = {
          kind: entry.kind,
          code: entry.kind_name,
          text: entry.text,
          color: entry.color,
          team: entry.team,
        };
      }
    }
    if (seenEventKeys.size > 400) {
      // Bound memory across long rounds by keeping the latest 250 keys.
      seenEventKeys = new Set(Array.from(seenEventKeys).slice(-250));
    }
    return fresh;
  }

  return {
    reset,
    ingest,
    getLog: () => log.slice(),
    getMarkers: (tick) => {
      const t = Number.isFinite(Number(tick)) ? Number(tick) : lastTick;
      return markers.map((m) => ({
        ...m,
        ageNorm: Math.max(0, Math.min(1, (t - m.tick) / Math.max(1, markerTtlTicks))),
      }));
    },
    getStanding: (teamId) => standing[teamId] || null,
  };
}
