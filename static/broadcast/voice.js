/**
 * Broadcast commentary WebAudio voice scheduler & local mute persistence.
 *
 * Pure ES module (zero bundler, runs in browsers and Node.js with injectable
 * WebAudio / fetch / Storage stubs).
 *
 * Responsibilities:
 * - Normalize and merge exported `cues.json` entries with the commentary timeline.
 * - Prefetch and decode upcoming voice audio clips ahead of their cue times.
 * - Schedule `AudioBufferSourceNode` playback locked to the replay clock
 *   (`simTimeS`), respecting pause/resume, playback speed, clutch slow-mo,
 *   scrubbing, and stale-line skipping.
 * - Notify the SFX engine to duck game audio while caster speech is active.
 * - Persist the user's voice mute preference in `localStorage` (bypassed in `?test=1`).
 * - Respect browser autoplay policy (never plays a stale backlog when unlocked).
 */

export const VOICE_MUTED_STORAGE_KEY = "tactiswarm.voice_muted.v1";
export const VOICE_VOLUME_STORAGE_KEY = "tactiswarm.commentary_volume.v1";

export const DEFAULT_STALE_THRESHOLD_S = 0.75;
// Fade-out of a line interrupted by a cut-in line (seconds of brief overlap).
export const CUT_IN_FADE_S = 0.25;
export const DEFAULT_LOOKAHEAD_S = 0.14;
export const DEFAULT_PREFETCH_LOOKAHEAD_S = 8.0;
export const DEFAULT_MAX_SPEED_FOR_VOICE = 2.5;
// Lowered ~3.0 dB from 1.66 (+4.4 dB -> +1.4 dB over unity; -2.96 dB) so commentators balance with shots.
export const VOICE_CLIP_VOLUME = 1.18;
export const DEFAULT_VOICE_VOLUME = 1.0;
export const VOICE_TARGET_ACTIVE_RMS_DB = -20.5;
export const VOICE_LEVEL_MAX_DB = 4.0;
export const VOICE_LEVEL_GATE_DB = -45.0;
// Defensive ceiling against Qwen3-TTS 12.5 Hz runaway loops (e.g. 30.64 s for a 6-word line).
export const VOICE_DURATION_CAP_MIN_S = 4.5;
export const VOICE_DURATION_CAP_PER_WORD_S = 0.55;
export const VOICE_DURATION_CAP_PAD_S = 1.8;
export const VOICE_DURATION_CAP_FALLBACK_S = 12.0;
export const VOICE_CAP_FADE_S = 0.08;
// Bounded post-round outro grace so finishing/concluding caster cues play before
// match-end cards, next-game prompts, or Instant Replay cut in.
export const DEFAULT_OUTRO_MAX_GRACE_S = 12.0;
export const DEFAULT_OUTRO_CUE_GAP_S = 6.0;
export const DEFAULT_OUTRO_SETTLE_S = 0.25;

const SAFE_AUDIO_FILE_RE = /^[A-Za-z0-9._-]+\.(?:mp3|ogg|wav)$/;
const MAX_HISTORY_ENTRIES = 120;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function countWords(text) {
  if (typeof text !== "string") return 0;
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

/**
 * Compute the maximum plausible spoken duration (seconds) for a commentary line.
 *
 * Uses word count when line text is available (`max(4.5, words * 0.55 + 1.8)`)
 * and falls back to `VOICE_DURATION_CAP_FALLBACK_S` (12.0 s) when text is absent.
 *
 * @param {unknown} text
 * @returns {number}
 */
export function computeMaxCueDurationS(text) {
  const words = countWords(text);
  if (words <= 0) return VOICE_DURATION_CAP_FALLBACK_S;
  const raw = Math.max(
    VOICE_DURATION_CAP_MIN_S,
    words * VOICE_DURATION_CAP_PER_WORD_S + VOICE_DURATION_CAP_PAD_S
  );
  return Math.round(raw * 1000) / 1000;
}

/**
 * Compute a safe per-clip loudness-leveling gain using gated active RMS on channel 0.
 *
 * Returns `1.0` for mock/empty/silent/non-finite buffers so stubs without PCM data
 * remain unaffected.
 *
 * @param {AudioBuffer | null | undefined} buffer
 * @returns {number}
 */
export function computeVoiceClipGain(buffer) {
  if (!buffer || typeof buffer.getChannelData !== "function" || !(Number(buffer.numberOfChannels) > 0)) {
    return 1.0;
  }
  let ch;
  try {
    ch = buffer.getChannelData(0);
  } catch (_) {
    return 1.0;
  }
  const len = ch && Number(ch.length);
  if (!(len > 0)) return 1.0;

  const stride = len < 4 ? 1 : 4;
  const gateAmp = Math.pow(10, VOICE_LEVEL_GATE_DB / 20);
  let peak = 0;
  let activeSumSq = 0;
  let activeCount = 0;
  for (let i = 0; i < len; i += stride) {
    const s = ch[i];
    if (!Number.isFinite(s)) return 1.0;
    const a = s < 0 ? -s : s;
    if (a > peak) peak = a;
    if (a >= gateAmp) {
      activeSumSq += s * s;
      activeCount += 1;
    }
  }
  if (activeCount === 0 || !(peak >= 1e-5) || !Number.isFinite(peak)) return 1.0;
  const activeRms = Math.sqrt(activeSumSq / activeCount);
  if (!(activeRms > 0) || !Number.isFinite(activeRms)) return 1.0;

  const targetAmp = Math.pow(10, VOICE_TARGET_ACTIVE_RMS_DB / 20);
  const maxGain = Math.pow(10, VOICE_LEVEL_MAX_DB / 20);
  const minGain = Math.pow(10, -VOICE_LEVEL_MAX_DB / 20);
  const rawGain = targetAmp / activeRms;
  if (!Number.isFinite(rawGain) || rawGain <= 0) return 1.0;

  const gain = Math.min(clamp(rawGain, minGain, maxGain), 0.98 / peak);
  return Number.isFinite(gain) && gain > 0 ? gain : 1.0;
}

function defaultStorage() {
  try {
    return typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : null;
  } catch (_) {
    return null;
  }
}

/**
 * Load persisted voice mute preference from Web Storage.
 *
 * @param {Storage | null | undefined} [storage]
 * @returns {boolean | null} true = muted, false = unmuted, null = unset
 */
export function loadVoiceMuted(storage) {
  const store = storage !== undefined ? storage : defaultStorage();
  if (!store || typeof store.getItem !== "function") return null;
  try {
    const raw = store.getItem(VOICE_MUTED_STORAGE_KEY);
    if (raw === "1" || raw === "true") return true;
    if (raw === "0" || raw === "false") return false;
    return null;
  } catch (_) {
    return null;
  }
}

/**
 * Persist voice mute preference in Web Storage.
 *
 * @param {boolean} muted
 * @param {Storage | null | undefined} [storage]
 * @returns {boolean}
 */
export function saveVoiceMuted(muted, storage) {
  const store = storage !== undefined ? storage : defaultStorage();
  if (!store || typeof store.setItem !== "function") return false;
  try {
    store.setItem(VOICE_MUTED_STORAGE_KEY, muted ? "true" : "false");
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Load persisted commentary volume (0..1) from Web Storage.
 *
 * @param {Storage | null | undefined} [storage]
 * @returns {number | null}
 */
export function loadVoiceVolume(storage) {
  const store = storage !== undefined ? storage : defaultStorage();
  if (!store || typeof store.getItem !== "function") return null;
  try {
    const raw = store.getItem(VOICE_VOLUME_STORAGE_KEY);
    if (raw === null || raw === "") return null;
    const v = parseFloat(raw);
    return Number.isFinite(v) ? clamp(v, 0, 1) : null;
  } catch (_) {
    return null;
  }
}

/**
 * Persist commentary volume (0..1) in Web Storage.
 *
 * @param {number} volume
 * @param {Storage | null | undefined} [storage]
 * @returns {boolean}
 */
export function saveVoiceVolume(volume, storage) {
  const store = storage !== undefined ? storage : defaultStorage();
  if (!store || typeof store.setItem !== "function") return false;
  const v = clamp(Number.isFinite(Number(volume)) ? Number(volume) : DEFAULT_VOICE_VOLUME, 0, 1);
  try {
    store.setItem(VOICE_VOLUME_STORAGE_KEY, String(v));
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Merge rendered audio durations from `voiceDoc` into a commentary document
 * so caption display windows match the actual spoken clip lengths.
 *
 * @param {object | null | undefined} commentaryDoc
 * @param {object | null | undefined} voiceDoc
 * @returns {object | null}
 */
export function mergeVoiceDurationsIntoCommentary(commentaryDoc, voiceDoc) {
  if (!commentaryDoc || typeof commentaryDoc !== "object") return null;
  const rawCues = voiceDoc && Array.isArray(voiceDoc.cues) ? voiceDoc.cues : [];
  if (!rawCues.length || !Array.isArray(commentaryDoc.lines)) return commentaryDoc;

  const durById = new Map();
  for (const cue of rawCues) {
    if (!cue || typeof cue !== "object") continue;
    const id = typeof cue.id === "string" ? cue.id.trim() : "";
    const dur = Number(cue.duration_s);
    if (id && Number.isFinite(dur) && dur > 0) {
      durById.set(id, dur);
    }
  }
  if (durById.size === 0) return commentaryDoc;

  return {
    ...commentaryDoc,
    lines: commentaryDoc.lines.map((line) => {
      if (!line || typeof line !== "object") return line;
      const id = typeof line.id === "string" ? line.id.trim() : "";
      const dur = id ? durById.get(id) : undefined;
      if (dur === undefined) return line;
      return { ...line, duration_s: Math.min(dur, computeMaxCueDurationS(line.text)) };
    }),
  };
}

/**
 * Resolve a safe same-origin / relative cue URL from `baseUrl` and a validated audio filename.
 *
 * Rejects cross-origin, protocol-relative (`//`), or traversal-containing bases.
 *
 * @param {string} baseUrl
 * @param {string} filename
 * @returns {string}
 */
export function resolveCueUrl(baseUrl, filename) {
  if (!filename || !SAFE_AUDIO_FILE_RE.test(filename)) return "";
  const base = typeof baseUrl === "string" ? baseUrl.trim() : "";
  if (!base) return filename;
  if (base.startsWith("//") || /[\r\n\0\\]/.test(base)) return "";
  let decodedBase = base;
  try {
    decodedBase = decodeURIComponent(base);
  } catch (_) {
    return "";
  }
  if (/(^|\/)\.\.(\/|$)/.test(decodedBase)) return "";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(base)) {
    try {
      const parsed = new URL(base);
      const loc = typeof globalThis.location !== "undefined" ? globalThis.location : null;
      if (!loc || !loc.origin || parsed.origin !== loc.origin) return "";
    } catch (_) {
      return "";
    }
  }
  if (base.endsWith("/")) return `${base}${filename}`;
  return `${base}/${filename}`;
}

/**
 * Normalize a `voiceDoc` (`cues.json`) against an optional normalized commentary timeline.
 *
 * @param {object | null | undefined} voiceDoc
 * @param {{ lines?: Array<object> } | null | undefined} [commentaryTimeline]
 * @returns {Array<object>}
 */
export function normalizeVoiceCues(voiceDoc, commentaryTimeline = null) {
  if (!voiceDoc || typeof voiceDoc !== "object") return [];
  const rawCues = Array.isArray(voiceDoc.cues) ? voiceDoc.cues : [];
  if (rawCues.length === 0) return [];

  const lineById = new Map();
  if (commentaryTimeline && Array.isArray(commentaryTimeline.lines)) {
    for (const line of commentaryTimeline.lines) {
      const lineId = line && typeof line.id === "string" ? line.id.trim() : "";
      if (lineId) {
        lineById.set(lineId, line);
      }
    }
  }

  const baseUrl =
    typeof voiceDoc.baseUrl === "string"
      ? voiceDoc.baseUrl
      : typeof voiceDoc.base_url === "string"
        ? voiceDoc.base_url
        : "";

  const normalized = [];
  const seen = new Set();
  for (let i = 0; i < rawCues.length; i++) {
    const raw = rawCues[i];
    if (!raw || typeof raw !== "object") continue;
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    const file = typeof raw.file === "string" ? raw.file.trim() : "";
    if (!id || seen.has(id) || !SAFE_AUDIO_FILE_RE.test(file)) continue;
    const url = resolveCueUrl(baseUrl, file);
    if (!url) continue;

    const matchedLine = lineById.get(id) || null;
    const tStartRaw =
      matchedLine && Number.isFinite(Number(matchedLine.t_start))
        ? Number(matchedLine.t_start)
        : Number(raw.t_start);
    if (!Number.isFinite(tStartRaw) || tStartRaw < 0) continue;

    const durRaw = Number(raw.duration_s);
    const maxDurationS = computeMaxCueDurationS(matchedLine && matchedLine.text);
    const uncappedDurationS =
      Number.isFinite(durRaw) && durRaw > 0
        ? Math.round(durRaw * 1000) / 1000
        : matchedLine && Number.isFinite(Number(matchedLine.duration_s)) && matchedLine.duration_s > 0
          ? Math.round(Number(matchedLine.duration_s) * 1000) / 1000
          : 2.5;
    const durationS = Math.min(uncappedDurationS, maxDurationS);

    seen.add(id);
    const tStart = Math.round(tStartRaw * 1000) / 1000;
    normalized.push({
      id,
      file,
      url,
      t_start: tStart,
      duration_s: durationS,
      t_end: Math.round((tStart + durationS) * 1000) / 1000,
      speaker: (matchedLine && matchedLine.speaker) || String(raw.speaker || "pbp"),
      emotion: (matchedLine && matchedLine.emotion) || String(raw.emotion || "calm"),
      round: (matchedLine && matchedLine.round) || (Number.isInteger(raw.round) ? raw.round : 1),
      // A cut-in line starts on time even while a caster is speaking: it interrupts a colleague,
      // or the same caster breaks off mid-sentence for something more urgent.
      cut_in: Boolean((matchedLine && matchedLine.cut_in) || raw.cut_in),
      _ord: i,
    });
  }

  normalized.sort((a, b) => a.round - b.round || a.t_start - b.t_start || a._ord - b._ord);
  return normalized.map(({ _ord, ...rest }) => rest);
}

/**
 * Compute natural voice playbackRate for a given replay speed.
 *
 * Slow-mo (`< 1.0x`) keeps natural `1.0x` pitch so casters never sound
 * distorted; modest fast-forward (`1.15x–2.0x`) applies a subtle brisk cadence
 * capped at `1.25x`.
 *
 * @param {number} speed
 * @returns {number}
 */
export function computeVoicePlaybackRate(speed) {
  const s = Number.isFinite(speed) && speed > 0 ? speed : 1.0;
  if (s <= 1.15) return 1.0;
  if (s <= 1.75) return Math.round(clamp(1.0 + (s - 1.0) * 0.25, 1.0, 1.2) * 1000) / 1000;
  return 1.25;
}

/**
 * Create a WebAudio broadcast voice scheduler instance.
 *
 * @param {{
 *   getAudioContext?: () => AudioContext | null,
 *   getDestination?: () => AudioNode | null,
 *   isAudioUnlocked?: () => boolean,
 *   isMasterEnabled?: () => boolean,
 *   fetchFn?: typeof fetch,
 *   onDuckChange?: (ducked: boolean) => void,
 *   onStateChange?: (snapshot: object) => void,
 *   initialMuted?: boolean,
 *   staleThresholdS?: number,
 *   openingGraceS?: number,
 *   lookaheadS?: number,
 *   prefetchLookaheadS?: number,
 *   maxSpeedForVoice?: number,
 * }} [opts]
 */
export function createVoiceScheduler({
  getAudioContext = () => null,
  getDestination = () => null,
  isAudioUnlocked = () => {
    const ac = getAudioContext();
    return Boolean(ac && ac.state === "running");
  },
  isMasterEnabled = () => true,
  fetchFn = typeof globalThis.fetch === "function" ? (...args) => globalThis.fetch(...args) : null,
  onDuckChange = () => {},
  onStateChange = () => {},
  initialMuted = false,
  initialVolume = DEFAULT_VOICE_VOLUME,
  staleThresholdS = DEFAULT_STALE_THRESHOLD_S,
  openingGraceS = 0,
  lookaheadS = DEFAULT_LOOKAHEAD_S,
  prefetchLookaheadS = DEFAULT_PREFETCH_LOOKAHEAD_S,
  maxSpeedForVoice = DEFAULT_MAX_SPEED_FOR_VOICE,
} = {}) {
  const effOpeningGraceS =
    Number.isFinite(openingGraceS) && openingGraceS > 0 ? openingGraceS : 0;
  const cueStaleThreshold = (idx) =>
    idx === 0 && effOpeningGraceS > 0
      ? Math.max(staleThresholdS, effOpeningGraceS)
      : staleThresholdS;

  let cues = [];
  let muted = Boolean(initialMuted);
  let volume = clamp(Number.isFinite(Number(initialVolume)) ? Number(initialVolume) : DEFAULT_VOICE_VOLUME, 0, 1);
  let battleGen = 0;
  let lastSimTimeS = null;
  let lastSpeed = 1.0;
  let highestStartedIdx = -1;
  let rewindAccumS = 0;
  let ducked = false;
  let voiceBus = null;
  let voiceBusAc = null;
  let lastClipGain = 1.0;

  /** @type {Map<string, AudioBuffer>} */
  const buffers = new Map();
  /** @type {Map<string, number>} */
  const clipGains = new Map();
  /** @type {Map<string, number>} */
  const cueMaxDurs = new Map();
  /** @type {Map<string, Promise<AudioBuffer | null>>} */
  const pendingFetches = new Map();
  /** @type {Map<string, string>} */
  const handled = new Map();
  /** @type {Set<string>} */
  const deferredBehindActive = new Set();
  /** @type {Array<object>} */
  const history = [];

  /** @type {{ cue: object, source: AudioBufferSourceNode, clipGain: GainNode, resolvedClipGain: number, startedAtAcTime: number, startedAtSimTime: number, clipOffsetS: number, playbackRate: number, ac: AudioContext, isCapped: boolean, capClipDurS: number, stopAtAc: number | null } | null} */
  let active = null;
  /** @type {{ cue: object, offsetS: number, pausedAtSimTime: number } | null} */
  let pausedClip = null;

  function recordEvent(ev) {
    history.push(ev);
    if (history.length > MAX_HISTORY_ENTRIES) {
      history.shift();
    }
  }

  function setDuck(nextDucked) {
    const flag = Boolean(nextDucked);
    if (flag === ducked) return;
    ducked = flag;
    try {
      onDuckChange(ducked);
    } catch (_) {
      // Never let a listener error break scheduling.
    }
  }

  function effectiveBusGain() {
    return VOICE_CLIP_VOLUME * volume * volume;
  }

  function applyBusGain(bus, ac) {
    if (!bus || !bus.gain) return;
    const target = effectiveBusGain();
    if (ac && typeof bus.gain.setTargetAtTime === "function" && Number.isFinite(ac.currentTime)) {
      try {
        bus.gain.setTargetAtTime(target, ac.currentTime, 0.02);
        return;
      } catch (_) {}
    }
    bus.gain.value = target;
  }

  function setVolume(v) {
    volume = clamp(Number.isFinite(Number(v)) ? Number(v) : DEFAULT_VOICE_VOLUME, 0, 1);
    applyBusGain(voiceBus, voiceBusAc);
  }

  function getVolume() {
    return volume;
  }

  function ensureVoiceBus(ac) {
    if (!ac) return null;
    if (voiceBus && voiceBusAc === ac) return voiceBus;
    const dst = getDestination();
    if (!dst || typeof ac.createGain !== "function") return null;
    const bus = ac.createGain();
    bus.gain.value = effectiveBusGain();
    if (typeof ac.createDynamicsCompressor === "function") {
      try {
        const comp = ac.createDynamicsCompressor();
        comp.threshold.value = -2;
        comp.knee.value = 6;
        comp.ratio.value = 12;
        comp.attack.value = 0.003;
        comp.release.value = 0.08;
        bus.connect(comp);
        comp.connect(dst);
      } catch (_) {
        bus.connect(dst);
      }
    } else {
      bus.connect(dst);
    }
    voiceBus = bus;
    voiceBusAc = ac;
    return voiceBus;
  }

  function stopActiveSource({ fadeOutS = 0, releaseDuck = true } = {}) {
    if (!active) {
      if (releaseDuck) setDuck(false);
      return;
    }
    const cur = active;
    active = null;
    try {
      cur.source.onended = null;
    } catch (_) {}
    try {
      if (fadeOutS > 0 && cur.clipGain && cur.clipGain.gain && cur.ac) {
        const now = Number(cur.ac.currentTime) || 0;
        if (typeof cur.clipGain.gain.cancelScheduledValues === "function") {
          cur.clipGain.gain.cancelScheduledValues(now);
        }
        if (typeof cur.clipGain.gain.setValueAtTime === "function") {
          cur.clipGain.gain.setValueAtTime(cur.clipGain.gain.value ?? 1, now);
        }
        if (typeof cur.clipGain.gain.linearRampToValueAtTime === "function") {
          cur.clipGain.gain.linearRampToValueAtTime(0.0001, now + fadeOutS);
        }
        cur.source.stop(now + fadeOutS + 0.005);
      } else {
        cur.source.stop();
      }
    } catch (_) {
      // Already stopped or never started.
    }
    if (releaseDuck) setDuck(false);
  }

  function prefetchCue(cue) {
    if (!cue || !cue.url || !fetchFn) return null;
    if (buffers.has(cue.url)) return Promise.resolve(buffers.get(cue.url));
    if (pendingFetches.has(cue.url)) return pendingFetches.get(cue.url);
    const ac = getAudioContext();
    if (!ac || typeof ac.decodeAudioData !== "function") return null;

    const myGen = battleGen;
    const fetchAndDecodeOnce = () =>
      Promise.resolve()
        .then(() => fetchFn(cue.url))
        .then((res) => {
          if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : "ERR"}`);
          return res.arrayBuffer();
        })
        .then((arrBuf) => {
          if (myGen !== battleGen) return null;
          const activeAc = getAudioContext();
          if (!activeAc || activeAc.state === "closed") return null;
          return new Promise((resolve, reject) => {
            try {
              const ret = activeAc.decodeAudioData(
                arrBuf.slice ? arrBuf.slice(0) : arrBuf,
                (decoded) => resolve(decoded),
                (err) => reject(err || new Error("decodeAudioData failed"))
              );
              if (ret && typeof ret.then === "function") {
                ret.then(resolve, reject);
              }
            } catch (err) {
              reject(err);
            }
          });
        });

    // Keep the entry in `pendingFetches` across the single 150 ms retry delay so
    // concurrent animation-frame updates never spawn duplicate fetch loops.
    const p = fetchAndDecodeOnce()
      .catch(() => {
        if (myGen !== battleGen) return null;
        return new Promise((resolve, reject) => {
          setTimeout(() => {
            if (myGen !== battleGen) {
              resolve(null);
              return;
            }
            fetchAndDecodeOnce().then(resolve, reject);
          }, 150);
        });
      })
      .then((decoded) => {
        if (myGen !== battleGen || !decoded) return null;
        buffers.set(cue.url, decoded);
        clipGains.set(cue.url, computeVoiceClipGain(decoded));
        return decoded;
      })
      .catch((err) => {
        if (myGen === battleGen) {
          handled.set(cue.id, "decode_error");
          recordEvent({
            type: "decode_error",
            id: cue.id,
            url: cue.url,
            error: String(err && err.message ? err.message : err),
          });
        }
        return null;
      })
      .finally(() => {
        if (pendingFetches.get(cue.url) === p) {
          pendingFetches.delete(cue.url);
        }
      });

    pendingFetches.set(cue.url, p);
    return p;
  }

  function scheduleCapFade(entry, anchorAc, remainingWallS, { reschedule = false } = {}) {
    if (!entry || !entry.isCapped || !entry.clipGain || !entry.clipGain.gain) return;
    const gainParam = entry.clipGain.gain;
    const stopAtAc = anchorAc + remainingWallS;
    const fadeS = Math.min(VOICE_CAP_FADE_S, remainingWallS * 0.5);
    const fadeStartAc = Math.max(anchorAc, stopAtAc - fadeS);
    try {
      if (reschedule) {
        if (remainingWallS <= VOICE_CAP_FADE_S && typeof gainParam.cancelAndHoldAtTime === "function") {
          gainParam.cancelAndHoldAtTime(anchorAc);
        } else {
          if (typeof gainParam.cancelScheduledValues === "function") {
            gainParam.cancelScheduledValues(anchorAc);
          }
          if (typeof gainParam.setValueAtTime === "function") {
            gainParam.setValueAtTime(
              entry.resolvedClipGain,
              remainingWallS <= VOICE_CAP_FADE_S ? anchorAc : fadeStartAc
            );
          }
        }
      } else if (typeof gainParam.setValueAtTime === "function") {
        gainParam.setValueAtTime(entry.resolvedClipGain, fadeStartAc);
      }
      if (typeof gainParam.linearRampToValueAtTime === "function") {
        gainParam.linearRampToValueAtTime(0.0001, stopAtAc);
      }
    } catch (_) {
      // Never let gain automation errors break playback capping.
    }
  }

  function expireActiveIfPastCap(nowAc) {
    if (!active || !active.isCapped || !Number.isFinite(active.stopAtAc)) return false;
    if (!(nowAc + 1e-6 >= active.stopAtAc)) return false;
    const cur = active;
    active = null;
    try {
      cur.source.onended = null;
    } catch (_) {}
    handled.set(cur.cue.id, "played");
    setDuck(false);
    recordEvent({
      type: "ended",
      id: cur.cue.id,
      capped: true,
      simTimeS: lastSimTimeS,
      acTime: nowAc,
    });
    onStateChange(getDebugState());
    return true;
  }

  function startCuePlayback(cue, buffer, { simTimeS, speed, offsetS = 0, delayWallS = 0, resumed = false }) {
    const ac = getAudioContext();
    if (!ac || ac.state === "closed") return false;
    const bus = ensureVoiceBus(ac);
    if (!bus) return false;

    const rawBufDur =
      Number.isFinite(buffer.duration) && buffer.duration > 0 ? buffer.duration : cue.duration_s;
    const maxClipDurS = cueMaxDurs.has(cue.id) ? cueMaxDurs.get(cue.id) : VOICE_DURATION_CAP_FALLBACK_S;
    const isCapped = rawBufDur > maxClipDurS + 1e-6;
    const capClipDurS = isCapped ? Math.min(cue.duration_s, maxClipDurS) : rawBufDur;
    const clipDur = capClipDurS;
    const safeOffset = clamp(offsetS, 0, Math.max(0, clipDur - 0.05));
    if (clipDur - safeOffset < 0.05) {
      handled.set(cue.id, "played");
      return false;
    }

    // Two caster utterances never play together. A cut-in line fades the interrupted one out over
    // CUT_IN_FADE_S, so the voices overlap briefly as in a real interruption; otherwise the
    // hand-over is a quick 30 ms fade. SFX stay ducked across back-to-back lines.
    if (active) {
      stopActiveSource({ fadeOutS: cue.cut_in ? CUT_IN_FADE_S : 0.03, releaseDuck: false });
    }

    const source = ac.createBufferSource();
    source.buffer = buffer;
    const rate = computeVoicePlaybackRate(speed);
    if (source.playbackRate && typeof source.playbackRate.value === "number") {
      source.playbackRate.value = rate;
    }

    const clipGain = ac.createGain();
    const resolvedClipGain = clipGains.has(cue.url) ? clipGains.get(cue.url) : 1.0;
    clipGain.gain.value = resolvedClipGain;
    lastClipGain = resolvedClipGain;
    source.connect(clipGain);
    clipGain.connect(bus);

    const nowAc = Number(ac.currentTime) || 0;
    const startAtAc = nowAc + Math.max(0, delayWallS);
    const remainingWallS = isCapped ? Math.max(0.05, capClipDurS - safeOffset) / rate : null;
    const stopAtAc = isCapped ? startAtAc + remainingWallS : null;

    const entry = {
      cue,
      source,
      clipGain,
      resolvedClipGain,
      startedAtAcTime: startAtAc,
      startedAtSimTime: simTimeS,
      clipOffsetS: safeOffset,
      playbackRate: rate,
      ac,
      isCapped,
      capClipDurS,
      stopAtAc,
    };
    active = entry;
    handled.set(cue.id, "scheduled");
    setDuck(true);

    source.onended = () => {
      if (active !== entry) return;
      active = null;
      handled.set(cue.id, "played");
      setDuck(false);
      recordEvent({
        type: "ended",
        id: cue.id,
        ...(entry.isCapped ? { capped: true } : {}),
        simTimeS: lastSimTimeS,
        acTime: Number(ac.currentTime) || 0,
      });
      onStateChange(getDebugState());
    };

    try {
      if (isCapped) {
        scheduleCapFade(entry, startAtAc, remainingWallS);
      }
      source.start(startAtAc, safeOffset);
      if (isCapped) {
        source.stop(stopAtAc);
      }
    } catch (err) {
      try {
        source.stop();
      } catch (_) {}
      if (active === entry) {
        active = null;
        setDuck(false);
      }
      handled.set(cue.id, "decode_error");
      recordEvent({
        type: "start_error",
        id: cue.id,
        error: String(err && err.message ? err.message : err),
      });
      return false;
    }

    recordEvent({
      type: resumed ? "resumed" : "scheduled",
      id: cue.id,
      simTimeS: Math.round(simTimeS * 1000) / 1000,
      cueStartS: cue.t_start,
      acTime: Math.round(startAtAc * 1000) / 1000,
      delayWallS: Math.round(Math.max(0, delayWallS) * 1000) / 1000,
      offsetS: Math.round(safeOffset * 1000) / 1000,
      playbackRate: rate,
      speed,
      ...(isCapped ? { cappedDurationS: capClipDurS } : {}),
    });
    onStateChange(getDebugState());
    return true;
  }

  function loadCues(voiceDoc, commentaryTimeline = null) {
    battleGen += 1;
    stopActiveSource({ fadeOutS: 0 });
    pausedClip = null;
    buffers.clear();
    clipGains.clear();
    cueMaxDurs.clear();
    pendingFetches.clear();
    handled.clear();
    deferredBehindActive.clear();
    history.length = 0;
    lastSimTimeS = null;
    highestStartedIdx = -1;
    rewindAccumS = 0;
    lastClipGain = 1.0;
    if (commentaryTimeline && Array.isArray(commentaryTimeline.lines)) {
      for (const line of commentaryTimeline.lines) {
        const lineId = line && typeof line.id === "string" ? line.id.trim() : "";
        if (lineId) {
          cueMaxDurs.set(lineId, computeMaxCueDurationS(line.text));
        }
      }
    }
    cues = normalizeVoiceCues(voiceDoc, commentaryTimeline);
    onStateChange(getDebugState());
    return cues.length;
  }

  function resetPlayback() {
    stopActiveSource({ fadeOutS: 0 });
    pausedClip = null;
    handled.clear();
    deferredBehindActive.clear();
    lastSimTimeS = null;
    highestStartedIdx = -1;
    rewindAccumS = 0;
    onStateChange(getDebugState());
  }

  function setMuted(flag) {
    const next = Boolean(flag);
    if (next === muted) return muted;
    muted = next;
    if (muted) {
      stopActiveSource({ fadeOutS: 0.02 });
      pausedClip = null;
    }
    onStateChange(getDebugState());
    return muted;
  }

  function isMuted() {
    return muted;
  }

  function getActiveSpeech() {
    if (!active) return null;
    const ac = active.ac || getAudioContext();
    const nowAc = ac && Number.isFinite(ac.currentTime) ? ac.currentTime : active.startedAtAcTime;
    if (expireActiveIfPastCap(nowAc)) return null;
    const elapsedWall = Math.max(0, nowAc - active.startedAtAcTime);
    const clipPos = active.clipOffsetS + elapsedWall * active.playbackRate;
    const dur = Math.max(0.1, active.cue.duration_s);
    // Keep caption lock intact while an uncapped `active` cue is still playing (until onended/stop releases duck).
    return {
      id: active.cue.id,
      cue: active.cue,
      positionS: Math.min(dur, clipPos),
      progress: clamp(clipPos / dur, 0, 1),
      remainingS: Math.max(0, dur - clipPos),
    };
  }

  function update({ simTimeS, paused = false, speed = 1.0 } = {}) {
    if (!cues.length || typeof simTimeS !== "number" || !Number.isFinite(simTimeS) || simTimeS < 0) {
      if (active) stopActiveSource({ fadeOutS: 0 });
      return;
    }

    if (active) {
      const ac = active.ac || getAudioContext();
      const nowAc = ac && Number.isFinite(ac.currentTime) ? ac.currentTime : active.startedAtAcTime;
      expireActiveIfPastCap(nowAc);
    }

    const effSpeed = Number.isFinite(speed) && speed > 0 ? speed : 1.0;

    // Detect backwards scrub (including slow multi-frame drags) or battle loop restart.
    if (lastSimTimeS !== null && simTimeS < lastSimTimeS) {
      rewindAccumS += lastSimTimeS - simTimeS;
    } else if (lastSimTimeS !== null && simTimeS > lastSimTimeS) {
      rewindAccumS = 0;
    }
    if (lastSimTimeS !== null && rewindAccumS >= 0.08) {
      rewindAccumS = 0;
      stopActiveSource({ fadeOutS: 0 });
      pausedClip = null;
      highestStartedIdx = -1;
      deferredBehindActive.clear();
      for (const cue of cues) {
        if (cue.t_start >= simTimeS - 0.1) {
          handled.delete(cue.id);
        }
      }
      recordEvent({
        type: "seek_back",
        fromSimTimeS: Math.round(lastSimTimeS * 1000) / 1000,
        toSimTimeS: Math.round(simTimeS * 1000) / 1000,
      });
    } else if (lastSimTimeS !== null && simTimeS > lastSimTimeS + 1.5) {
      // Forward scrub: stop any speech that belongs to an earlier timestamp.
      if (active && (simTimeS > active.cue.t_end + 0.25 || simTimeS < active.cue.t_start - 0.1)) {
        stopActiveSource({ fadeOutS: 0.02 });
      }
      pausedClip = null;
      recordEvent({
        type: "seek_forward",
        fromSimTimeS: Math.round(lastSimTimeS * 1000) / 1000,
        toSimTimeS: Math.round(simTimeS * 1000) / 1000,
      });
    }

    lastSimTimeS = simTimeS;
    lastSpeed = effSpeed;

    // Global audio mute or voice mute stops active speech cleanly.
    const masterOn = Boolean(isMasterEnabled());
    if (!masterOn || muted) {
      if (active) stopActiveSource({ fadeOutS: 0.02 });
      pausedClip = null;
      // Mark lines that have already passed as skipped so unmuting later never blasts stale lines.
      for (const cue of cues) {
        if (handled.has(cue.id)) continue;
        if (simTimeS - cue.t_start > staleThresholdS) {
          handled.set(cue.id, "muted_skipped");
          recordEvent({
            type: "skipped",
            id: cue.id,
            reason: !masterOn ? "master_muted" : "voice_muted",
            simTimeS: Math.round(simTimeS * 1000) / 1000,
            cueStartS: cue.t_start,
          });
        }
      }
      return;
    }

    // Pause / replay-scrub freeze: pause active clip and remember exact offset.
    if (paused) {
      if (active) {
        const ac = active.ac || getAudioContext();
        const nowAc = ac && Number.isFinite(ac.currentTime) ? ac.currentTime : active.startedAtAcTime;
        const elapsedWall = Math.max(0, nowAc - active.startedAtAcTime);
        const pausedOffset = active.clipOffsetS + elapsedWall * active.playbackRate;
        const pausedCue = active.cue;
        stopActiveSource({ fadeOutS: 0 });
        if (pausedOffset < Math.max(0, pausedCue.duration_s - 0.12)) {
          pausedClip = { cue: pausedCue, offsetS: pausedOffset, pausedAtSimTime: simTimeS };
          recordEvent({
            type: "paused",
            id: pausedCue.id,
            simTimeS: Math.round(simTimeS * 1000) / 1000,
            offsetS: Math.round(pausedOffset * 1000) / 1000,
          });
        }
      }
      return;
    }

    // Autoplay policy gate: until user interacts and AudioContext runs, skip passing lines
    // so unlocking mid-battle starts cleanly on the next live cue instead of a stale burst.
    if (!isAudioUnlocked()) {
      for (let i = 0; i < cues.length; i++) {
        const cue = cues[i];
        if (handled.has(cue.id)) continue;
        if (simTimeS - cue.t_start > cueStaleThreshold(i)) {
          handled.set(cue.id, "gesture_skipped");
          recordEvent({
            type: "skipped",
            id: cue.id,
            reason: "waiting_for_gesture",
            simTimeS: Math.round(simTimeS * 1000) / 1000,
            cueStartS: cue.t_start,
          });
        }
      }
      return;
    }

    // Update active playbackRate if speed changed mid-utterance.
    if (active) {
      const desiredRate = computeVoicePlaybackRate(effSpeed);
      if (Math.abs(desiredRate - active.playbackRate) > 1e-3) {
        const ac = active.ac || getAudioContext();
        const nowAc = ac && Number.isFinite(ac.currentTime) ? ac.currentTime : active.startedAtAcTime;
        if (nowAc > active.startedAtAcTime) {
          active.clipOffsetS += (nowAc - active.startedAtAcTime) * active.playbackRate;
          active.startedAtAcTime = nowAc;
        }
        active.playbackRate = desiredRate;
        try {
          if (active.source.playbackRate) {
            if (typeof active.source.playbackRate.setValueAtTime === "function") {
              active.source.playbackRate.setValueAtTime(desiredRate, nowAc);
            } else {
              active.source.playbackRate.value = desiredRate;
            }
          }
        } catch (_) {}
        if (active.isCapped) {
          const anchorAc = Math.max(nowAc, active.startedAtAcTime);
          const remainingWallS = Math.max(0, active.capClipDurS - active.clipOffsetS) / desiredRate;
          if (remainingWallS <= 1e-4) {
            expireActiveIfPastCap(active.stopAtAc);
          } else {
            active.stopAtAc = anchorAc + remainingWallS;
            scheduleCapFade(active, anchorAc, remainingWallS, { reschedule: true });
            try {
              active.source.stop(active.stopAtAc);
            } catch (_) {}
          }
        }
      }
    }

    // Resume a paused clip if playback resumed near where it paused.
    if (pausedClip) {
      const pc = pausedClip;
      pausedClip = null;
      if (Math.abs(simTimeS - pc.pausedAtSimTime) <= 0.75 && effSpeed <= maxSpeedForVoice) {
        const buf = buffers.get(pc.cue.url);
        if (buf) {
          startCuePlayback(pc.cue, buf, {
            simTimeS,
            speed: effSpeed,
            offsetS: pc.offsetS,
            delayWallS: 0,
            resumed: true,
          });
        }
      }
    }

    // Skip lines cleanly BEFORE prefetching when fast-forwarding faster than intelligible speech.
    if (effSpeed > maxSpeedForVoice) {
      if (active) stopActiveSource({ fadeOutS: 0.02 });
      for (const cue of cues) {
        if (handled.has(cue.id)) continue;
        if (simTimeS >= cue.t_start) {
          handled.set(cue.id, "speed_skipped");
          recordEvent({
            type: "skipped",
            id: cue.id,
            reason: "speed_too_high",
            speed: effSpeed,
            simTimeS: Math.round(simTimeS * 1000) / 1000,
            cueStartS: cue.t_start,
          });
        }
      }
      return;
    }

    // Prefetch upcoming clips ahead of cue time so buffers are decoded before playback.
    const prefetchHorizon = simTimeS + prefetchLookaheadS * Math.max(1, effSpeed);
    for (let i = 0; i < cues.length; i++) {
      const cue = cues[i];
      if (handled.has(cue.id) || i <= highestStartedIdx) continue;
      if (cue.t_start >= simTimeS - cueStaleThreshold(i) && cue.t_start <= prefetchHorizon) {
        prefetchCue(cue);
      }
    }

    // Walk unhandled cues in chronological order: skip stale/superseded lines; never cut off
    // an active utterance mid-sentence (let it finish, then play the next non-stale cue).
    const effectiveLookahead = lookaheadS * Math.max(1, effSpeed);
    for (let i = 0; i < cues.length; i++) {
      const cue = cues[i];
      if (handled.has(cue.id)) continue;
      if (i <= highestStartedIdx) {
        handled.set(cue.id, "stale_skipped");
        recordEvent({
          type: "skipped",
          id: cue.id,
          reason: "superseded",
          simTimeS: Math.round(simTimeS * 1000) / 1000,
          cueStartS: cue.t_start,
        });
        continue;
      }
      const ageS = simTimeS - cue.t_start;
      if (ageS > cueStaleThreshold(i)) {
        handled.set(cue.id, "stale_skipped");
        recordEvent({
          type: "skipped",
          id: cue.id,
          reason: "stale",
          simTimeS: Math.round(simTimeS * 1000) / 1000,
          cueStartS: cue.t_start,
        });
        continue;
      }
      if (cue.t_start > simTimeS + effectiveLookahead) {
        // Cues are sorted by t_start; later cues are even further in the future.
        break;
      }
      // Do not interrupt an actively speaking caster mid-sentence unless the cue is a cut-in;
      // hold the due cue so when the active line ends it starts cleanly from offset 0.
      if (active && !cue.cut_in) {
        deferredBehindActive.add(cue.id);
        // Keep scanning: a later cut-in cue that is already due may still interrupt.
        continue;
      }

      const buf = buffers.get(cue.url);
      if (!buf) {
        prefetchCue(cue);
        continue;
      }

      const wasDeferred = deferredBehindActive.has(cue.id);
      const withinOpeningGrace = i === 0 && effOpeningGraceS > 0 && ageS > 0;
      const deltaSimS = cue.t_start - simTimeS;
      const delayWallS = deltaSimS > 0 ? deltaSimS / Math.max(0.1, effSpeed) : 0;
      const offsetS =
        wasDeferred || withinOpeningGrace
          ? 0
          : ageS > 0.15
            ? Math.min(ageS, Math.max(0, cue.duration_s - 0.25))
            : 0;
      if (
        startCuePlayback(cue, buf, {
          simTimeS,
          speed: effSpeed,
          offsetS,
          delayWallS,
          resumed: false,
        })
      ) {
        deferredBehindActive.delete(cue.id);
        highestStartedIdx = Math.max(highestStartedIdx, i);
      }
      // Schedule at most one cue per tick so overlapping timestamps don't stomp each other.
      break;
    }
  }

  function getDebugState() {
    const scheduledIds = [];
    const playedIds = [];
    const skippedIds = [];
    for (const [id, status] of handled.entries()) {
      if (status === "scheduled") scheduledIds.push(id);
      else if (status === "played") playedIds.push(id);
      else skippedIds.push({ id, reason: status });
    }
    return {
      hasVoice: cues.length > 0,
      cueCount: cues.length,
      decodedCount: buffers.size,
      muted,
      volume,
      busGain: voiceBus && voiceBus.gain ? voiceBus.gain.value : effectiveBusGain(),
      lastClipGain,
      ducked,
      unlocked: Boolean(isAudioUnlocked()),
      masterEnabled: Boolean(isMasterEnabled()),
      openingGraceS: effOpeningGraceS,
      activeId: active ? active.cue.id : null,
      pausedId: pausedClip ? pausedClip.cue.id : null,
      lastSimTimeS,
      lastSpeed,
      scheduledIds,
      playedIds,
      skippedIds,
      history: history.slice(),
    };
  }

  function getOutroStatus({
    simTimeS = lastSimTimeS,
    baseEndTimeS = simTimeS,
    speed = lastSpeed,
    maxGraceS = DEFAULT_OUTRO_MAX_GRACE_S,
    maxCueGapS = DEFAULT_OUTRO_CUE_GAP_S,
  } = {}) {
    const empty = (reason) => ({
      shouldHold: false,
      reason,
      activeId: null,
      pendingCueId: null,
      remainingS: 0,
      targetEndSimTimeS: Number.isFinite(simTimeS) && simTimeS >= 0 ? simTimeS : 0,
    });
    if (!cues.length) return empty("no_cues");
    if (!Boolean(isMasterEnabled())) return empty("master_muted");
    if (muted) return empty("voice_muted");
    if (!Boolean(isAudioUnlocked())) return empty("locked");
    const effSpeed = Number.isFinite(speed) && speed > 0 ? speed : 1.0;
    if (effSpeed > maxSpeedForVoice) return empty("speed_too_high");

    if (simTimeS === null || simTimeS === undefined || (typeof simTimeS === "string" && simTimeS.trim() === "")) {
      return empty("invalid_time");
    }
    const curSimS = Number(simTimeS);
    const rawBase = baseEndTimeS === undefined ? curSimS : baseEndTimeS;
    if (rawBase === null || (typeof rawBase === "string" && rawBase.trim() === "")) {
      return empty("invalid_time");
    }
    const baseS = Number(rawBase);
    if (!Number.isFinite(curSimS) || curSimS < 0 || !Number.isFinite(baseS) || baseS < 0) {
      return empty("invalid_time");
    }

    const effGraceS = Number.isFinite(maxGraceS) && maxGraceS > 0 ? maxGraceS : DEFAULT_OUTRO_MAX_GRACE_S;
    const effGapS = Number.isFinite(maxCueGapS) && maxCueGapS >= 0 ? maxCueGapS : DEFAULT_OUTRO_CUE_GAP_S;
    const graceEndS = baseS + effGraceS;
    const rate = computeVoicePlaybackRate(effSpeed);

    const speech = getActiveSpeech();
    let cursorEndS = curSimS;
    let activeId = null;
    if (speech) {
      activeId = speech.id;
      const cueEnd = Number.isFinite(speech.cue && speech.cue.t_end) ? speech.cue.t_end : curSimS;
      cursorEndS = Math.max(curSimS, curSimS + Math.max(0, speech.remainingS), cueEnd);
    }

    let pendingCueId = null;
    for (let i = 0; i < cues.length; i++) {
      const cue = cues[i];
      if (handled.has(cue.id) || i <= highestStartedIdx) continue;
      const ageS = curSimS - cue.t_start;
      if (!speech && ageS > cueStaleThreshold(i)) continue;
      if (cue.t_start > graceEndS + 1e-6) break;
      if (cue.t_start > cursorEndS + effGapS + 1e-6) break;
      if (pendingCueId === null) pendingCueId = cue.id;
      const cueEnd = Number.isFinite(cue.t_end) ? cue.t_end : cue.t_start + (Number(cue.duration_s) || 0);
      if (cueEnd > cursorEndS) cursorEndS = cueEnd;
    }

    if (!activeId && pendingCueId === null) {
      return empty("done");
    }
    const targetEndSimTimeS = Math.min(graceEndS, Math.max(curSimS, cursorEndS));
    const remainingS = Math.max(0, (targetEndSimTimeS - curSimS) / rate);
    return {
      shouldHold: true,
      reason: activeId ? "active" : "pending_cue",
      activeId,
      pendingCueId,
      remainingS: Math.round(remainingS * 1000) / 1000,
      targetEndSimTimeS: Math.round(targetEndSimTimeS * 1000) / 1000,
    };
  }

  return {
    loadCues,
    resetPlayback,
    setMuted,
    isMuted,
    setVolume,
    getVolume,
    update,
    getActiveSpeech,
    getOutroStatus,
    getDebugState,
    stop: () => {
      const hadState = Boolean(active || pausedClip);
      stopActiveSource({ fadeOutS: 0 });
      pausedClip = null;
      if (hadState) onStateChange(getDebugState());
    },
  };
}

const OUTRO_IMMEDIATE_BYPASS_REASONS = new Set([
  "no_cues",
  "master_muted",
  "voice_muted",
  "locked",
  "speed_too_high",
  "invalid_time",
]);

/**
 * Pure post-round commentary outro grace controller (zero DOM).
 *
 * Holds post-match transitions (end-of-round card, next-game dialog, Instant Replay)
 * while active or concluding voice cues finish within a bounded grace window.
 *
 * @param {{
 *   getScheduler?: () => object | null,
 *   maxGraceS?: number,
 *   maxCueGapS?: number,
 *   settleS?: number,
 * }} [opts]
 */
export function createVoiceOutroController({
  getScheduler = () => null,
  maxGraceS = DEFAULT_OUTRO_MAX_GRACE_S,
  maxCueGapS = DEFAULT_OUTRO_CUE_GAP_S,
  settleS = DEFAULT_OUTRO_SETTLE_S,
} = {}) {
  const effMaxGraceS = Number.isFinite(maxGraceS) && maxGraceS > 0 ? maxGraceS : DEFAULT_OUTRO_MAX_GRACE_S;
  const effMaxCueGapS = Number.isFinite(maxCueGapS) && maxCueGapS >= 0 ? maxCueGapS : DEFAULT_OUTRO_CUE_GAP_S;
  const effDefaultSettleS = Number.isFinite(settleS) && settleS >= 0 ? settleS : DEFAULT_OUTRO_SETTLE_S;

  let active = false;
  let battleKey = "";
  let completedBattleKey = "";
  let pendingEnd = null;
  let baseEndTimeS = 0;
  let simTimeS = 0;
  let pausedSimTimeS = null;
  let pausedBattleKey = "";
  let wallElapsedS = 0;
  let settleAccumS = 0;
  let speed = 1.0;
  let status = null;

  function takePendingEnd() {
    const saved = pendingEnd;
    pendingEnd = null;
    return saved;
  }

  function reset(nextBattleKey = "") {
    active = false;
    battleKey = typeof nextBattleKey === "string" ? nextBattleKey : String(nextBattleKey ?? "");
    completedBattleKey = "";
    pendingEnd = null;
    baseEndTimeS = 0;
    simTimeS = 0;
    pausedSimTimeS = null;
    pausedBattleKey = "";
    wallElapsedS = 0;
    settleAccumS = 0;
    speed = 1.0;
    status = null;
  }

  function tryStart({
    battleKey: key = "",
    pendingEnd: nextPending = null,
    simTimeS: startSimTimeS = 0,
    speed: startSpeed = 1.0,
    paused = false,
    humanActive = false,
    replayActive = false,
    instantReplayActive = false,
  } = {}) {
    const sched = typeof getScheduler === "function" ? getScheduler() : null;
    const normKey = typeof key === "string" ? key : String(key ?? "");
    if (!sched || typeof sched.getOutroStatus !== "function") {
      return { started: false, reason: "no_scheduler" };
    }
    if (active) return { started: false, reason: "already_active" };
    if (normKey && completedBattleKey === normKey) return { started: false, reason: "already_done" };
    if (paused) return { started: false, reason: "paused" };
    if (humanActive) return { started: false, reason: "human_active" };
    if (replayActive || instantReplayActive) return { started: false, reason: "replay_active" };

    if (startSimTimeS === null || startSimTimeS === undefined || (typeof startSimTimeS === "string" && startSimTimeS.trim() === "")) {
      return { started: false, reason: "invalid_time" };
    }
    const rawStart = Number(startSimTimeS);
    if (!Number.isFinite(rawStart) || rawStart < 0) {
      return { started: false, reason: "invalid_time" };
    }
    const resumedSimS =
      pausedSimTimeS !== null && normKey && pausedBattleKey === normKey
        ? Math.max(rawStart, pausedSimTimeS)
        : rawStart;
    const effSpeed = Number.isFinite(startSpeed) && startSpeed > 0 ? startSpeed : 1.0;

    if (typeof sched.update === "function") {
      sched.update({ simTimeS: resumedSimS, paused: false, speed: effSpeed });
    }
    const st = sched.getOutroStatus({
      simTimeS: resumedSimS,
      baseEndTimeS: resumedSimS,
      speed: effSpeed,
      maxGraceS: effMaxGraceS,
      maxCueGapS: effMaxCueGapS,
    });
    if (!st || !st.shouldHold) {
      pausedSimTimeS = null;
      pausedBattleKey = "";
      return { started: false, reason: st && st.reason ? st.reason : "done" };
    }

    active = true;
    battleKey = normKey;
    pendingEnd = nextPending ?? null;
    baseEndTimeS = resumedSimS;
    simTimeS = resumedSimS;
    pausedSimTimeS = null;
    pausedBattleKey = "";
    wallElapsedS = 0;
    settleAccumS = 0;
    speed = effSpeed;
    status = st;
    return { started: true, ...st, simTimeS };
  }

  function tick({
    dt = 0,
    paused = false,
    speed: nextSpeed = speed,
    settleS: settleOverride,
  } = {}) {
    if (!active) return { active: false, action: "none", pendingEnd: null };
    const sched = typeof getScheduler === "function" ? getScheduler() : null;
    const effSpeed = Number.isFinite(nextSpeed) && nextSpeed > 0 ? nextSpeed : 1.0;
    speed = effSpeed;

    if (paused) {
      if (sched && typeof sched.update === "function") {
        sched.update({ simTimeS, paused: true, speed: effSpeed });
      }
      pausedSimTimeS = simTimeS;
      pausedBattleKey = battleKey;
      active = false;
      pendingEnd = null;
      status = null;
      return { active: false, action: "paused", pendingEnd: null, pausedSimTimeS };
    }

    const safeDt = Number.isFinite(dt) && dt > 0 ? dt : 0;
    wallElapsedS += safeDt;
    const rate = computeVoicePlaybackRate(effSpeed);
    simTimeS += safeDt * rate;

    if (wallElapsedS >= effMaxGraceS) {
      if (sched && typeof sched.stop === "function") {
        sched.stop();
      }
      completedBattleKey = battleKey;
      pausedSimTimeS = null;
      pausedBattleKey = "";
      active = false;
      status = null;
      return { active: false, action: "timeout", pendingEnd: takePendingEnd() };
    }

    if (sched && typeof sched.update === "function") {
      sched.update({ simTimeS, paused: false, speed: effSpeed });
    }

    if (!sched || typeof sched.getOutroStatus !== "function") {
      completedBattleKey = battleKey;
      active = false;
      status = null;
      return { active: false, action: "bypass", reason: "no_scheduler", pendingEnd: takePendingEnd() };
    }

    const st = sched.getOutroStatus({
      simTimeS,
      baseEndTimeS,
      speed: effSpeed,
      maxGraceS: effMaxGraceS,
      maxCueGapS: effMaxCueGapS,
    });
    if (OUTRO_IMMEDIATE_BYPASS_REASONS.has(st.reason)) {
      completedBattleKey = battleKey;
      pausedSimTimeS = null;
      pausedBattleKey = "";
      active = false;
      status = null;
      return { active: false, action: "bypass", reason: st.reason, pendingEnd: takePendingEnd() };
    }

    if (st.shouldHold) {
      settleAccumS = 0;
      status = st;
      return { active: true, action: "hold", simTimeS, status: st };
    }

    const effSettleS =
      settleOverride !== undefined && Number.isFinite(Number(settleOverride)) && Number(settleOverride) >= 0
        ? Number(settleOverride)
        : effDefaultSettleS;
    settleAccumS += safeDt;
    status = st;
    if (settleAccumS >= effSettleS) {
      completedBattleKey = battleKey;
      pausedSimTimeS = null;
      pausedBattleKey = "";
      active = false;
      status = null;
      return { active: false, action: "complete", pendingEnd: takePendingEnd() };
    }
    return { active: true, action: "settle", simTimeS, status: st };
  }

  function skip() {
    if (!active) return { active: false, shouldHandoff: false, action: "none", pendingEnd: null };
    const sched = typeof getScheduler === "function" ? getScheduler() : null;
    if (sched && typeof sched.stop === "function") {
      sched.stop();
    }
    completedBattleKey = battleKey;
    pausedSimTimeS = null;
    pausedBattleKey = "";
    active = false;
    status = null;
    return { active: false, shouldHandoff: true, action: "skipped", pendingEnd: takePendingEnd() };
  }

  function abort({ keepPending = false } = {}) {
    const hadPaused = pausedSimTimeS !== null || pausedBattleKey !== "";
    if (!active && !hadPaused && (!pendingEnd || keepPending)) {
      return { active: false, hasPendingEnd: pendingEnd !== null };
    }
    if (keepPending) {
      if (battleKey && (active || hadPaused)) completedBattleKey = battleKey;
      active = false;
      pausedSimTimeS = null;
      pausedBattleKey = "";
      status = null;
      return { active: false, hasPendingEnd: pendingEnd !== null };
    }
    active = false;
    pendingEnd = null;
    pausedSimTimeS = null;
    pausedBattleKey = "";
    status = null;
    return { active: false, hasPendingEnd: false };
  }

  function shouldDeferEndCard({
    battleKey: key = "",
    simTimeS: curSimS = 0,
    speed: curSpeed = 1.0,
    paused = false,
    humanActive = false,
    replayActive = false,
    instantReplayActive = false,
  } = {}) {
    if (active) return true;
    if (paused || humanActive || replayActive || instantReplayActive) return false;
    const normKey = typeof key === "string" ? key : String(key ?? "");
    if (normKey && completedBattleKey === normKey) return false;
    const sched = typeof getScheduler === "function" ? getScheduler() : null;
    if (!sched || typeof sched.getOutroStatus !== "function") return false;
    const st = sched.getOutroStatus({
      simTimeS: curSimS,
      baseEndTimeS: curSimS,
      speed: curSpeed,
      maxGraceS: effMaxGraceS,
      maxCueGapS: effMaxCueGapS,
    });
    return Boolean(st && st.shouldHold);
  }

  function getState() {
    return {
      active,
      battleKey,
      completedBattleKey,
      hasPendingEnd: pendingEnd !== null,
      baseEndTimeS,
      simTimeS,
      pausedSimTimeS,
      pausedBattleKey,
      wallElapsedS,
      settleAccumS,
      speed,
      status: status ? { ...status } : null,
    };
  }

  return {
    reset,
    tryStart,
    tick,
    skip,
    abort,
    takePendingEnd,
    shouldDeferEndCard,
    getState,
  };
}
