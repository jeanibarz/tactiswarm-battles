/**
 * Broadcast commentary captions logic, local ratings store, JSONL flywheel
 * formatter, and XSS-safe DOM renderer.
 *
 * Pure functions (`normalizeCommentaryDoc`, `computeReplayClockSeconds`,
 * `selectActiveCaption`, `setLineRating`, `summarizeRatings`,
 * `formatRatingsJsonl`) run in both the browser and Node.js with zero external
 * dependencies.
 *
 * Security: all commentary text, speaker tags, and labels are rendered strictly
 * via `textContent` and SVG icons via `createElementNS` (zero HTML string sinks).
 * Local ratings are stored only in `localStorage` — no network writes on static sites.
 */

export const POLICY_HZ = 20;
export const WORDS_PER_SECOND = 2.6;
export const MIN_CAPTION_DURATION_S = 2.0;
export const CAPTION_HOLD_PAD_S = 0.65;
export const MAX_CAPTION_DURATION_S = 8.0;
export const MAX_EXPLICIT_CAPTION_DURATION_S = 18.0;

export const RATINGS_STORAGE_KEY = "tactiswarm.commentary_ratings.v1";
export const RATING_SCHEMA_ID = "tactiswarm.broadcast.rating.v1";

const SVG_NS = "http://www.w3.org/2000/svg";

export const SPEAKER_META = Object.freeze({
  pbp: Object.freeze({ id: "pbp", label: "PBP", title: "Play-by-Play" }),
  colour: Object.freeze({ id: "colour", label: "COLOUR", title: "Colour Analyst" }),
});

const VALID_EMOTIONS = new Set(["hype", "tense", "calm", "amused"]);

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Count spoken words in a caption string.
 *
 * @param {string} text
 * @returns {number}
 */
export function countWords(text) {
  if (typeof text !== "string") return 0;
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

/**
 * Normalize a speaker key to "pbp" or "colour".
 *
 * @param {unknown} raw
 * @returns {"pbp" | "colour"}
 */
export function normalizeSpeaker(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "colour" || s === "color" || s === "analyst") return "colour";
  return "pbp";
}

/**
 * Normalize an emotion tag.
 *
 * @param {unknown} raw
 * @returns {"hype" | "tense" | "calm" | "amused"}
 */
export function normalizeEmotion(raw) {
  const s = String(raw || "").trim().toLowerCase();
  return VALID_EMOTIONS.has(s) ? /** @type {"hype" | "tense" | "calm" | "amused"} */ (s) : "calm";
}

/**
 * Normalize a `commentary.json` document into a sorted, timed caption timeline.
 *
 * Each returned line has `[t_start, t_end]` in simulation seconds (non-overlapping).
 *
 * @param {object | null | undefined} doc
 * @param {{ battleId?: string, factsHash?: string }} [opts]
 * @returns {{ model: string, persona_version: string, battle_id: string, facts_hash: string, lines: Array<object> } | null}
 */
export function normalizeCommentaryDoc(doc, { battleId = "", factsHash = "" } = {}) {
  if (!doc || typeof doc !== "object") return null;
  const rawLines = Array.isArray(doc.lines) ? doc.lines : [];
  const model = typeof doc.model === "string" ? doc.model : "";
  const personaVersion =
    doc.persona_version !== undefined && doc.persona_version !== null ? String(doc.persona_version) : "";
  const resolvedFactsHash =
    typeof doc.facts_hash === "string" && doc.facts_hash ? doc.facts_hash : String(factsHash || "");
  const resolvedBattleId = String(battleId || "");

  const parsed = [];
  for (let i = 0; i < rawLines.length; i++) {
    const item = rawLines[i];
    if (!item || typeof item !== "object") continue;
    const text = typeof item.text === "string" ? item.text.trim() : "";
    if (!text) continue;
    const tStartRaw = Number(item.t_start);
    if (!Number.isFinite(tStartRaw) || tStartRaw < 0) continue;
    const roundNum = Number.isInteger(item.round) && item.round > 0 ? item.round : 1;
    const id =
      typeof item.id === "string" && item.id.trim()
        ? item.id.trim()
        : `r${roundNum}_l${String(i + 1).padStart(3, "0")}`;
    const explicitDur = Number(item.duration_s);
    const words = countWords(text);
    const rawDur =
      Number.isFinite(explicitDur) && explicitDur > 0
        ? clamp(explicitDur, 0.5, MAX_EXPLICIT_CAPTION_DURATION_S)
        : clamp(words / WORDS_PER_SECOND + CAPTION_HOLD_PAD_S, MIN_CAPTION_DURATION_S, MAX_CAPTION_DURATION_S);

    parsed.push({
      id,
      round: roundNum,
      t_start: Math.round(tStartRaw * 1000) / 1000,
      duration_s: Math.round(rawDur * 1000) / 1000,
      t_end: Math.round((tStartRaw + rawDur) * 1000) / 1000,
      speaker: normalizeSpeaker(item.speaker),
      emotion: normalizeEmotion(item.emotion),
      text,
      model,
      persona_version: personaVersion,
      battle_id: resolvedBattleId,
      facts_hash: resolvedFactsHash,
      _ord: i,
    });
  }

  parsed.sort((a, b) => a.round - b.round || a.t_start - b.t_start || a._ord - b._ord);

  const lines = parsed.map((entry, idx) => {
    const next = idx + 1 < parsed.length && parsed[idx + 1].round === entry.round ? parsed[idx + 1] : null;
    let tEnd = entry.t_start + entry.duration_s;
    if (next && next.t_start < tEnd) {
      tEnd = Math.max(entry.t_start + 0.15, next.t_start);
    }
    const clean = {
      id: entry.id,
      round: entry.round,
      t_start: entry.t_start,
      t_end: Math.round(tEnd * 1000) / 1000,
      duration_s: Math.round((tEnd - entry.t_start) * 1000) / 1000,
      speaker: entry.speaker,
      emotion: entry.emotion,
      text: entry.text,
      model: entry.model,
      persona_version: entry.persona_version,
      battle_id: entry.battle_id,
      facts_hash: entry.facts_hash,
    };
    return clean;
  });

  return {
    model,
    persona_version: personaVersion,
    battle_id: resolvedBattleId,
    facts_hash: resolvedFactsHash,
    lines,
  };
}

/**
 * Compute exact replay clock time (in simulation seconds) for the active frame.
 *
 * Accounts for:
 * - End-of-round quiet hold frames where `frame.tick` freezes at the final tick
 *   while `activeIdx` advances, so post-round wrap lines appear on cue.
 * - Smooth intra-tick interpolation (`interpAlpha` in `[0, 1]`), which
 *   automatically slows down during 0.25x/0.5x playback and 0.35x clutch slow-mo.
 *
 * @param {{
 *   frame: object | null | undefined,
 *   buffer?: Array<{ frame?: object }> | null,
 *   activeIdx?: number,
 *   interpAlpha?: number,
 *   paused?: boolean,
 *   policyHz?: number,
 * }} params
 * @returns {number}
 */
export function computeReplayClockSeconds({
  frame,
  buffer = null,
  activeIdx = -1,
  interpAlpha = 0,
  paused = false,
  policyHz = POLICY_HZ,
} = {}) {
  const hz = Number.isFinite(policyHz) && policyHz > 0 ? policyHz : POLICY_HZ;
  const rawTick = frame && typeof frame.tick === "number" && Number.isFinite(frame.tick) ? frame.tick : 0;
  let holdOffsetTicks = 0;

  if (Array.isArray(buffer) && buffer.length > 0 && Number.isInteger(activeIdx) && activeIdx >= 0 && activeIdx < buffer.length) {
    // Walk backwards across consecutive frames sharing `rawTick` to measure hold-frame elapsed ticks.
    let firstSame = activeIdx;
    while (firstSame > 0) {
      const prevFrame = buffer[firstSame - 1] && buffer[firstSame - 1].frame;
      const prevTick = prevFrame && typeof prevFrame.tick === "number" ? prevFrame.tick : -1;
      if (prevTick !== rawTick) break;
      firstSame--;
    }
    holdOffsetTicks = activeIdx - firstSame;
  }

  const frac = paused ? 0 : clamp(Number.isFinite(interpAlpha) ? interpAlpha : 0, 0, 1);
  return Math.max(0, (rawTick + holdOffsetTicks + frac) / hz);
}

/**
 * Select the currently active caption at simulation time `simTimeS`.
 *
 * Slow-mo aware: captions are keyed directly to the replay clock (`simTimeS`), so
 * slowing playback to 0.5x or 0.35x clutch slow-mo proportionally extends wall-clock
 * display time while staying locked to the action. At >1.25x fast-forward, a tiny
 * readability tail is granted without overlapping the next line.
 *
 * @param {{ lines?: Array<object> } | null | undefined} timeline
 * @param {number} simTimeS
 * @param {{ speed?: number, round?: number | null, activeVoiceId?: string | null, activeVoiceProgress?: number | null }} [opts]
 * @returns {{ line: object, progress: number, remainingS: number, isSlowMo: boolean, effectiveSpeed: number } | null}
 */
export function selectActiveCaption(
  timeline,
  simTimeS,
  { speed = 1.0, round = null, activeVoiceId = null, activeVoiceProgress = null } = {}
) {
  if (!timeline || !Array.isArray(timeline.lines) || timeline.lines.length === 0) return null;
  if (typeof simTimeS !== "number" || !Number.isFinite(simTimeS) || simTimeS < 0) return null;

  const effSpeed = typeof speed === "number" && Number.isFinite(speed) && speed > 0 ? speed : 1.0;
  const isSlowMo = effSpeed < 0.99;
  const fastPadS = effSpeed > 1.25 ? Math.min(0.6, 0.35 * (effSpeed - 1.0)) : 0;

  const lines =
    Number.isInteger(round) && round > 0
      ? timeline.lines.filter((l) => l.round === round)
      : timeline.lines;
  if (lines.length === 0) return null;

  // Keep captions locked to active caster speech when WebAudio voice is speaking.
  if (typeof activeVoiceId === "string" && activeVoiceId) {
    const speaking = lines.find((l) => l.id === activeVoiceId);
    if (speaking) {
      const span = Math.max(0.05, speaking.t_end - speaking.t_start);
      const prog =
        typeof activeVoiceProgress === "number" && Number.isFinite(activeVoiceProgress)
          ? clamp(activeVoiceProgress, 0, 1)
          : clamp((simTimeS - speaking.t_start) / span, 0, 1);
      return {
        line: speaking,
        progress: prog,
        remainingS: Math.max(0, (1 - prog) * span),
        isSlowMo,
        effectiveSpeed: effSpeed,
      };
    }
  }

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (simTimeS + 1e-6 < line.t_start) continue;
    const next = i + 1 < lines.length ? lines[i + 1] : null;
    const maxEnd = next ? Math.min(line.t_end + fastPadS, next.t_start) : line.t_end + fastPadS;
    if (simTimeS <= maxEnd + 1e-6) {
      const span = Math.max(0.05, maxEnd - line.t_start);
      const progress = clamp((simTimeS - line.t_start) / span, 0, 1);
      return {
        line,
        progress,
        remainingS: Math.max(0, maxEnd - simTimeS),
        isSlowMo,
        effectiveSpeed: effSpeed,
      };
    }
    // Sorted by t_start: once past an earlier line's end without matching, no earlier line can be active.
    break;
  }
  return null;
}

/**
 * Deterministic storage key for a rated commentary line.
 *
 * @param {string} battleId
 * @param {string} lineId
 * @returns {string}
 */
export function ratingKey(battleId, lineId) {
  return `${String(battleId || "local")}::${String(lineId || "")}`;
}

/**
 * Load locally stored commentary ratings from a Web Storage-like object.
 *
 * @param {Storage | null | undefined} [storage]
 * @returns {Record<string, object>}
 */
export function loadRatings(storage = typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : null) {
  if (!storage || typeof storage.getItem !== "function") return {};
  try {
    const raw = storage.getItem(RATINGS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const clean = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (
        v &&
        typeof v === "object" &&
        (v.vote === "up" || v.vote === "down") &&
        typeof v.line_id === "string" &&
        v.line_id
      ) {
        clean[k] = v;
      }
    }
    return clean;
  } catch (_) {
    return {};
  }
}

/**
 * Persist locally stored commentary ratings to a Web Storage-like object.
 * Never performs any network request.
 *
 * @param {Record<string, object>} ratingsMap
 * @param {Storage | null | undefined} [storage]
 * @returns {boolean}
 */
export function saveRatings(
  ratingsMap,
  storage = typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : null
) {
  if (!storage || typeof storage.setItem !== "function") return false;
  try {
    storage.setItem(RATINGS_STORAGE_KEY, JSON.stringify(ratingsMap || {}));
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Toggle or set a thumbs-up / thumbs-down rating for a commentary line.
 * Clicking the same vote again clears the rating.
 *
 * @param {Record<string, object>} ratingsMap
 * @param {{ line: object, vote: "up" | "down" | null, mode?: string, nowIso?: string }} opts
 * @returns {{ ratings: Record<string, object>, activeVote: "up" | "down" | null }}
 */
export function setLineRating(ratingsMap, { line, vote, mode = "live", nowIso = new Date().toISOString() }) {
  const next = { ...(ratingsMap || {}) };
  if (!line || typeof line !== "object" || !line.id) {
    return { ratings: next, activeVote: null };
  }
  const key = ratingKey(line.battle_id, line.id);
  const existing = next[key];
  if (vote !== "up" && vote !== "down") {
    delete next[key];
    return { ratings: next, activeVote: null };
  }
  if (existing && existing.vote === vote) {
    delete next[key];
    return { ratings: next, activeVote: null };
  }
  next[key] = {
    schema: RATING_SCHEMA_ID,
    vote,
    rating: vote === "up" ? 1 : -1,
    line_id: String(line.id),
    round: Number.isInteger(line.round) ? line.round : 1,
    t_start: Number.isFinite(Number(line.t_start)) ? Number(line.t_start) : 0,
    speaker: normalizeSpeaker(line.speaker),
    emotion: normalizeEmotion(line.emotion),
    text: String(line.text || ""),
    model: String(line.model || ""),
    persona_version: String(line.persona_version || ""),
    battle_id: String(line.battle_id || ""),
    facts_hash: String(line.facts_hash || ""),
    mode: String(mode || "live"),
    rated_at: String(nowIso),
  };
  return { ratings: next, activeVote: vote };
}

/**
 * Summarize stored rating counts.
 *
 * @param {Record<string, object>} ratingsMap
 * @returns {{ total: number, up: number, down: number }}
 */
export function summarizeRatings(ratingsMap) {
  let up = 0;
  let down = 0;
  if (ratingsMap && typeof ratingsMap === "object") {
    for (const rec of Object.values(ratingsMap)) {
      if (!rec || typeof rec !== "object") continue;
      if (rec.vote === "up") up++;
      else if (rec.vote === "down") down++;
    }
  }
  return { total: up + down, up, down };
}

/**
 * Format stored ratings as deterministic JSONL for the training flywheel.
 *
 * @param {Record<string, object>} ratingsMap
 * @returns {string}
 */
export function formatRatingsJsonl(ratingsMap) {
  if (!ratingsMap || typeof ratingsMap !== "object") return "";
  const records = Object.values(ratingsMap).filter(
    (r) => r && typeof r === "object" && (r.vote === "up" || r.vote === "down") && typeof r.line_id === "string"
  );
  if (records.length === 0) return "";
  records.sort(
    (a, b) =>
      String(a.rated_at || "").localeCompare(String(b.rated_at || "")) ||
      String(a.battle_id || "").localeCompare(String(b.battle_id || "")) ||
      String(a.line_id || "").localeCompare(String(b.line_id || ""))
  );
  return records.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

function createThumbSvg(direction) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", "13");
  svg.setAttribute("height", "13");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2.1");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NS, "path");
  if (direction === "up") {
    path.setAttribute(
      "d",
      "M7 10v12M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"
    );
  } else {
    path.setAttribute(
      "d",
      "M17 14V2M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z"
    );
  }
  svg.appendChild(path);
  return svg;
}

function ensureCaptionDom(overlayEl, onRate) {
  if (overlayEl._captionParts) return overlayEl._captionParts;
  while (overlayEl.firstChild) overlayEl.removeChild(overlayEl.firstChild);

  const card = document.createElement("div");
  card.className = "caption-card";

  const speakerBadge = document.createElement("span");
  speakerBadge.className = "caption-speaker";

  const slowMoBadge = document.createElement("span");
  slowMoBadge.className = "caption-slowmo-tag";
  slowMoBadge.hidden = true;

  const textEl = document.createElement("span");
  textEl.className = "caption-text";
  textEl.id = "captionText";

  const actions = document.createElement("div");
  actions.className = "caption-actions";
  actions.setAttribute("role", "group");
  actions.setAttribute("aria-label", "Rate commentary line");

  const upBtn = document.createElement("button");
  upBtn.type = "button";
  upBtn.className = "caption-rate-btn caption-rate-up";
  upBtn.dataset.vote = "up";
  upBtn.setAttribute("aria-label", "Thumbs up this commentary line");
  upBtn.setAttribute("aria-pressed", "false");
  upBtn.title = "Good commentary line (stored locally)";
  upBtn.appendChild(createThumbSvg("up"));

  const downBtn = document.createElement("button");
  downBtn.type = "button";
  downBtn.className = "caption-rate-btn caption-rate-down";
  downBtn.dataset.vote = "down";
  downBtn.setAttribute("aria-label", "Thumbs down this commentary line");
  downBtn.setAttribute("aria-pressed", "false");
  downBtn.title = "Bad or inaccurate commentary line (stored locally)";
  downBtn.appendChild(createThumbSvg("down"));

  const handleClick = (vote) => (e) => {
    e.stopPropagation();
    if (e.detail > 0 && e.currentTarget && typeof e.currentTarget.blur === "function") {
      e.currentTarget.blur();
    }
    const line = overlayEl._captionParts && overlayEl._captionParts.currentLine;
    if (line && typeof onRate === "function") {
      onRate(line, vote);
    }
  };
  upBtn.addEventListener("click", handleClick("up"));
  downBtn.addEventListener("click", handleClick("down"));

  actions.appendChild(upBtn);
  actions.appendChild(downBtn);

  card.appendChild(speakerBadge);
  card.appendChild(slowMoBadge);
  card.appendChild(textEl);
  card.appendChild(actions);
  overlayEl.appendChild(card);

  const parts = {
    card,
    speakerBadge,
    slowMoBadge,
    textEl,
    actions,
    upBtn,
    downBtn,
    currentLine: null,
    lastKey: "",
  };
  overlayEl._captionParts = parts;
  return parts;
}

/**
 * Render (or hide) the broadcast subtitle overlay strictly via `textContent`.
 *
 * @param {HTMLElement | null} overlayEl
 * @param {{ line: object, progress: number, remainingS: number, isSlowMo: boolean, effectiveSpeed: number } | null} activeState
 * @param {{ enabled?: boolean, showRatings?: boolean, activeVote?: "up" | "down" | null, onRate?: (line: object, vote: "up" | "down") => void }} [opts]
 */
export function renderCaptionOverlay(
  overlayEl,
  activeState,
  { enabled = true, showRatings = true, activeVote = null, onRate = null } = {}
) {
  if (!overlayEl) return;
  if (!enabled || !activeState || !activeState.line) {
    if (!overlayEl.hidden) overlayEl.hidden = true;
    if (overlayEl._captionParts) {
      overlayEl._captionParts.currentLine = null;
      overlayEl._captionParts.lastKey = "";
    }
    return;
  }

  const parts = ensureCaptionDom(overlayEl, onRate);
  if (parts.actions) {
    parts.actions.hidden = !showRatings;
  }
  const { line, isSlowMo, effectiveSpeed } = activeState;
  const voteKey = activeVote === "up" || activeVote === "down" ? activeVote : "";
  const speedTag = isSlowMo ? `${Math.round(effectiveSpeed * 100) / 100}x` : "";
  const renderKey = `${line.id}|${line.speaker}|${line.emotion}|${line.text}|${voteKey}|${speedTag}|${showRatings ? 1 : 0}`;

  parts.currentLine = line;
  if (overlayEl.hidden) overlayEl.hidden = false;
  if (parts.lastKey === renderKey) return;
  parts.lastKey = renderKey;

  const meta = SPEAKER_META[line.speaker] || SPEAKER_META.pbp;
  parts.card.dataset.speaker = meta.id;
  parts.card.dataset.emotion = line.emotion;
  parts.card.dataset.lineId = line.id;
  parts.card.dataset.slowmo = isSlowMo ? "true" : "false";
  const transMs = Math.round(160 / clamp(effectiveSpeed, 0.25, 1.0));
  parts.card.style.setProperty("--caption-transition-ms", `${transMs}ms`);

  // Security invariant: caption text & badges use textContent ONLY (never HTML sinks).
  parts.speakerBadge.textContent = meta.label;
  parts.speakerBadge.title = meta.title;
  parts.textEl.textContent = line.text;

  if (isSlowMo) {
    parts.slowMoBadge.textContent = `${speedTag} SLOW-MO`;
    parts.slowMoBadge.hidden = false;
  } else {
    parts.slowMoBadge.textContent = "";
    parts.slowMoBadge.hidden = true;
  }

  const isUp = activeVote === "up";
  const isDown = activeVote === "down";
  parts.upBtn.classList.toggle("active", isUp);
  parts.upBtn.setAttribute("aria-pressed", String(isUp));
  parts.downBtn.classList.toggle("active", isDown);
  parts.downBtn.setAttribute("aria-pressed", String(isDown));
}
