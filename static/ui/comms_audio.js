/**
 * Operator Team Communication Radio Audio Engine (WebAudio VHF synth + prerecorded operator callouts).
 *
 * Pure ES module (zero bundler, runs in browsers and Node.js with injectable stubs).
 *
 * Signal chain:
 *   PTT click / per-class radio earcon / squelch noise burst
 *     -> VHF bandpass filter (1250 Hz, Q=1.35)
 *     -> radioDuck (ducks smoothly when broadcast casters are speaking)
 *   Prerecorded operator voice clips (static/sfx/radio/v{0..3}_{clip}.mp3)
 *     -> radio: HPF 320 Hz -> LPF 3600 Hz -> presence +2.5 dB @ 2.1 kHz -> radioDuck
 *     -> direct (close-range shout): HPF 140 Hz -> radioDuck
 *   radioDuck
 *     -> radioBus (independent Operator Radio volume slider, persisted in localStorage)
 *     -> peak limiter -> master destination (shared mute switch [M])
 */

export const RADIO_VOLUME_STORAGE_KEY = "tactiswarm.radio_volume.v1";
export const RADIO_VOICE_STORAGE_KEY = "tactiswarm.radio_voice.v1";
export const RADIO_AUDIO_BASE = "static/sfx/radio/";
export const RADIO_VOICE_COUNT = 4;

export const DEFAULT_RADIO_VOLUME = 0.72;
export const RADIO_CASTER_DUCK_GAIN = 0.25;
export const DEFAULT_MIN_EVENT_GAP_MS = 220;
export const DEFAULT_MIN_SPEECH_GAP_MS = 1800;
export const DEFAULT_MAX_SPEECH_WAIT_MS = 450;

export const RADIO_CLIP_IDS = Object.freeze([
  "contact_1",
  "contact_2",
  "contact_3",
  "heard",
  "enemy_down",
  "clear",
  "bomb",
  "bomb_a",
  "bomb_b",
  "not_here",
  "not_here_a",
  "not_here_b",
  "go",
  "hold",
  "fall_back",
  "rotate",
  "rotate_a",
  "rotate_b",
  "regroup",
  "need_heal",
  "need_smoke",
  "need_flash",
  "cover_me",
  "util_out",
  "i_take",
  "yes",
  "no",
]);

const VALID_CLIP_SET = new Set(RADIO_CLIP_IDS);

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function defaultStorage() {
  try {
    return typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : null;
  } catch (_) {
    return null;
  }
}

export function loadRadioVolume(storage) {
  const store = storage !== undefined ? storage : defaultStorage();
  if (!store || typeof store.getItem !== "function") return null;
  try {
    const raw = store.getItem(RADIO_VOLUME_STORAGE_KEY);
    if (raw === null || raw === "") return null;
    const v = parseFloat(raw);
    return Number.isFinite(v) ? clamp(v, 0, 1) : null;
  } catch (_) {
    return null;
  }
}

export function saveRadioVolume(volume, storage) {
  const store = storage !== undefined ? storage : defaultStorage();
  if (!store || typeof store.setItem !== "function") return false;
  const v = clamp(Number.isFinite(Number(volume)) ? Number(volume) : DEFAULT_RADIO_VOLUME, 0, 1);
  try {
    store.setItem(RADIO_VOLUME_STORAGE_KEY, String(v));
    return true;
  } catch (_) {
    return false;
  }
}

export function loadRadioVoiceEnabled(storage) {
  const store = storage !== undefined ? storage : defaultStorage();
  if (!store || typeof store.getItem !== "function") return null;
  try {
    const raw = store.getItem(RADIO_VOICE_STORAGE_KEY);
    if (raw === "1" || raw === "true") return true;
    if (raw === "0" || raw === "false") return false;
    return null;
  } catch (_) {
    return null;
  }
}

export function saveRadioVoiceEnabled(enabled, storage) {
  const store = storage !== undefined ? storage : defaultStorage();
  if (!store || typeof store.setItem !== "function") return false;
  try {
    store.setItem(RADIO_VOICE_STORAGE_KEY, enabled ? "true" : "false");
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Map a comms callout event to its prerecorded clip ID (`viewer/sfx/radio/v{n}_{id}.mp3`).
 *
 * @param {object | null | undefined} ev
 * @returns {string | null}
 */
export function getRadioClipId(ev) {
  if (!ev || typeof ev !== "object" || ev.earconOnly) return null;
  const code = String(ev.kind_name || ev.code || "").trim().toUpperCase();
  const payload = Number(ev.payload ?? 0) | 0;

  if (!code || code === "SILENT") return null;
  if (code === "CONTACT") {
    if (payload >= 3) return "contact_3";
    if (payload === 2) return "contact_2";
    return "contact_1";
  }
  if (code === "BOMB") {
    if (payload === 1) return "bomb_a";
    if (payload === 2) return "bomb_b";
    return "bomb";
  }
  if (code === "NOT_HERE") {
    if (payload === 1) return "not_here_a";
    if (payload === 2) return "not_here_b";
    return "not_here";
  }
  if (code === "ROTATE") {
    if (payload === 1) return "rotate_a";
    if (payload === 2) return "rotate_b";
    return "rotate";
  }
  const lower = code.toLowerCase();
  return VALID_CLIP_SET.has(lower) ? lower : null;
}

/**
 * Deterministic voice variant index (`0..voiceCount-1`) for an operator speaker slot.
 *
 * @param {object | null | undefined} ev
 * @param {number} [voiceCount]
 * @returns {number}
 */
export function getRadioVoiceIndex(ev, voiceCount = RADIO_VOICE_COUNT) {
  const n = Math.max(1, Number(voiceCount) | 0);
  const slot = Math.abs(Number(ev && ev.speaker) || 0) | 0;
  return slot % n;
}

/**
 * Create an operator radio WebAudio & prerecorded tactical voice controller.
 *
 * Uses prerecorded multi-voice MP3 callouts (lazy-fetched on demand and cached
 * as decoded AudioBuffers) instead of browser SpeechSynthesis.
 *
 * @param {{
 *   getAudioContext?: () => AudioContext | null,
 *   getDestination?: () => AudioNode | null,
 *   isMasterEnabled?: () => boolean,
 *   isOutputMuted?: () => boolean,
 *   fetchFn?: ((url: string) => Promise<Response>) | null,
 *   audioBaseUrl?: string | null,
 *   voiceCount?: number,
 *   nowFn?: () => number,
 *   initialVolume?: number,
 *   initialVoiceEnabled?: boolean,
 *   minEventGapMs?: number,
 *   minSpeechGapMs?: number,
 *   maxSpeechWaitMs?: number,
 * }} [opts]
 */
export function createCommsAudio({
  getAudioContext = () => null,
  getDestination = () => null,
  isMasterEnabled = () => true,
  isOutputMuted = () => false,
  fetchFn = null,
  audioBaseUrl = null,
  voiceCount = RADIO_VOICE_COUNT,
  nowFn = () => (typeof performance !== "undefined" ? performance.now() : Date.now()),
  initialVolume = DEFAULT_RADIO_VOLUME,
  initialVoiceEnabled = true,
  minEventGapMs = DEFAULT_MIN_EVENT_GAP_MS,
  minSpeechGapMs = DEFAULT_MIN_SPEECH_GAP_MS,
  maxSpeechWaitMs = DEFAULT_MAX_SPEECH_WAIT_MS,
} = {}) {
  let volume = clamp(Number.isFinite(Number(initialVolume)) ? Number(initialVolume) : DEFAULT_RADIO_VOLUME, 0, 1);
  let voiceEnabled = Boolean(initialVoiceEnabled);
  let casterDucked = false;
  let busAc = null;
  let radioBus = null;
  let radioDuck = null;
  let radioFilter = null;
  let voiceRadioFilter = null;
  let voiceDirectFilter = null;
  let noiseBuf = null;
  let lastEventMs = -1e9;
  let lastEventPriority = -1;
  let lastSpeechMs = -1e9;
  let lastSpeechPriority = -1;
  let playedCount = 0;
  let spokenCount = 0;
  let lastClipKey = "";
  let playbackEpoch = 0;
  let activeVoiceSrc = null;
  let activeVoiceEndS = 0;
  let activeTailSrc = null;

  const clipCache = new Map();
  const inflightClips = new Map();
  const retryState = new Map(); // key -> { attempts, nextRetryMs }
  const RETRY_DELAYS_MS = [150, 1000, 3000, 9000];

  function resolveBaseUrl() {
    if (typeof audioBaseUrl === "string" && audioBaseUrl.length > 0) {
      return audioBaseUrl.endsWith("/") ? audioBaseUrl : `${audioBaseUrl}/`;
    }
    const winRadioBase =
      typeof globalThis.window !== "undefined" && typeof globalThis.window.TACTISWARM_RADIO_BASE === "string"
        ? globalThis.window.TACTISWARM_RADIO_BASE
        : "";
    const winSfxBase =
      typeof globalThis.window !== "undefined" && typeof globalThis.window.TACTISWARM_SFX_BASE === "string"
        ? globalThis.window.TACTISWARM_SFX_BASE
        : "";
    const base = winRadioBase || (winSfxBase ? `${winSfxBase.replace(/\/+$/, "")}/radio/` : RADIO_AUDIO_BASE);
    return base.endsWith("/") ? base : `${base}/`;
  }

  function resolveFetch() {
    if (typeof fetchFn === "function") return fetchFn;
    if (typeof globalThis.fetch === "function") return globalThis.fetch.bind(globalThis);
    return null;
  }

  function busGainValue() {
    return volume * volume;
  }

  function makeBiquad(ac, type, freq, Q, gainDb = 0) {
    if (typeof ac.createBiquadFilter !== "function") return null;
    const f = ac.createBiquadFilter();
    f.type = type;
    if (f.frequency) f.frequency.value = freq;
    if (f.Q) f.Q.value = Q;
    if (f.gain && gainDb !== 0) f.gain.value = gainDb;
    return f;
  }

  function ensureChain(ac) {
    if (!ac || ac.state === "closed") return null;
    if (radioFilter && busAc === ac) {
      return {
        cue: radioFilter,
        voiceRadio: voiceRadioFilter || radioDuck,
        voiceDirect: voiceDirectFilter || radioDuck,
      };
    }
    const dst = getDestination();
    if (!dst || typeof ac.createGain !== "function") return null;

    // AudioContext changed: cached AudioBuffers remain valid for WebAudio, clear inflight state.
    if (busAc && busAc !== ac) {
      stopActiveVoice();
      inflightClips.clear();
      noiseBuf = null;
    }
    const bus = ac.createGain();
    bus.gain.value = busGainValue();
    if (typeof ac.createDynamicsCompressor === "function") {
      const lim = ac.createDynamicsCompressor();
      if (lim.threshold) lim.threshold.value = -2;
      if (lim.knee) lim.knee.value = 6;
      if (lim.ratio) lim.ratio.value = 12;
      if (lim.attack) lim.attack.value = 0.003;
      if (lim.release) lim.release.value = 0.1;
      bus.connect(lim);
      lim.connect(dst);
    } else {
      bus.connect(dst);
    }

    const duck = ac.createGain();
    duck.gain.value = casterDucked ? RADIO_CASTER_DUCK_GAIN : 1.0;
    duck.connect(bus);

    // Narrow VHF bandpass for PTT clicks, earcons, and squelch bursts.
    let cueIn = duck;
    const bp = makeBiquad(ac, "bandpass", 1250, 1.35);
    if (bp) {
      bp.connect(duck);
      cueIn = bp;
    }

    // Crisp tactical headset radio band (320-3600 Hz + mild 2.1 kHz presence) for spoken callouts.
    let vrIn = duck;
    const rHp = makeBiquad(ac, "highpass", 320, 0.71);
    const rLp = makeBiquad(ac, "lowpass", 3600, 0.71);
    const rPeak = makeBiquad(ac, "peaking", 2100, 1.0, 2.5);
    if (rHp && rLp) {
      rHp.connect(rLp);
      if (rPeak) {
        rLp.connect(rPeak);
        rPeak.connect(duck);
      } else {
        rLp.connect(duck);
      }
      vrIn = rHp;
    }

    // Direct close-range shout: gentle rumble roll-off only so proximity voice stays natural.
    let vdIn = duck;
    const dHp = makeBiquad(ac, "highpass", 140, 0.71);
    if (dHp) {
      dHp.connect(duck);
      vdIn = dHp;
    }

    if (!noiseBuf && typeof ac.createBuffer === "function") {
      try {
        const sr = Number(ac.sampleRate) || 44100;
        const len = Math.max(256, Math.floor(sr * 0.14));
        const buf = ac.createBuffer(1, len, sr);
        const ch = buf.getChannelData(0);
        for (let i = 0; i < len; i++) ch[i] = (Math.random() * 2 - 1) * 0.8;
        noiseBuf = buf;
      } catch (_) {
        noiseBuf = null;
      }
    }

    busAc = ac;
    radioBus = bus;
    radioDuck = duck;
    radioFilter = cueIn;
    voiceRadioFilter = vrIn;
    voiceDirectFilter = vdIn;
    return { cue: cueIn, voiceRadio: vrIn, voiceDirect: vdIn };
  }

  function stopActiveVoice() {
    if (activeTailSrc) {
      const tail = activeTailSrc;
      activeTailSrc = null;
      try {
        if (typeof tail.stop === "function") tail.stop();
      } catch (_) {}
      try {
        if (typeof tail.disconnect === "function") tail.disconnect();
      } catch (_) {}
    }
    if (!activeVoiceSrc) return;
    const src = activeVoiceSrc;
    activeVoiceSrc = null;
    activeVoiceEndS = 0;
    try {
      if (typeof src.stop === "function") src.stop();
    } catch (_) {}
    try {
      if (typeof src.disconnect === "function") src.disconnect();
    } catch (_) {}
  }

  function setVolume(v) {
    volume = clamp(Number.isFinite(Number(v)) ? Number(v) : DEFAULT_RADIO_VOLUME, 0, 1);
    if (radioBus && radioBus.gain) {
      const target = busGainValue();
      if (busAc && typeof radioBus.gain.setTargetAtTime === "function" && Number.isFinite(busAc.currentTime)) {
        try {
          radioBus.gain.setTargetAtTime(target, busAc.currentTime, 0.02);
          return;
        } catch (_) {}
      }
      radioBus.gain.value = target;
    }
  }

  function getVolume() {
    return volume;
  }

  function setVoiceEnabled(on) {
    voiceEnabled = Boolean(on);
    if (!voiceEnabled) {
      playbackEpoch += 1;
      stopActiveVoice();
    }
  }

  function isVoiceEnabled() {
    return voiceEnabled;
  }

  function setCasterDuck(ducked) {
    casterDucked = Boolean(ducked);
    if (radioDuck && radioDuck.gain) {
      const target = casterDucked ? RADIO_CASTER_DUCK_GAIN : 1.0;
      if (busAc && typeof radioDuck.gain.setTargetAtTime === "function" && Number.isFinite(busAc.currentTime)) {
        try {
          radioDuck.gain.setTargetAtTime(target, busAc.currentTime, casterDucked ? 0.04 : 0.18);
          return;
        } catch (_) {}
      }
      radioDuck.gain.value = target;
    }
  }

  function scheduleTone(ac, dest, freq, startTime, durS, gainPeak, type = "triangle") {
    if (typeof ac.createOscillator !== "function" || typeof ac.createGain !== "function") return;
    const osc = ac.createOscillator();
    const g = ac.createGain();
    osc.type = type;
    if (osc.frequency && typeof osc.frequency.setValueAtTime === "function") {
      osc.frequency.setValueAtTime(freq, startTime);
    } else if (osc.frequency) {
      osc.frequency.value = freq;
    }
    if (g.gain && typeof g.gain.setValueAtTime === "function") {
      g.gain.setValueAtTime(0.0001, startTime);
      g.gain.linearRampToValueAtTime(gainPeak, startTime + Math.min(0.008, durS * 0.25));
      g.gain.exponentialRampToValueAtTime(0.0001, startTime + durS);
    } else if (g.gain) {
      g.gain.value = gainPeak;
    }
    osc.connect(g);
    g.connect(dest);
    osc.start(startTime);
    osc.stop(startTime + durS + 0.01);
  }

  function scheduleSquelch(ac, dest, startTime, durS, gainPeak) {
    if (!noiseBuf || typeof ac.createBufferSource !== "function" || typeof ac.createGain !== "function") return null;
    const src = ac.createBufferSource();
    src.buffer = noiseBuf;
    const g = ac.createGain();
    if (g.gain && typeof g.gain.setValueAtTime === "function") {
      g.gain.setValueAtTime(0.0001, startTime);
      g.gain.linearRampToValueAtTime(gainPeak, startTime + 0.006);
      g.gain.exponentialRampToValueAtTime(0.0001, startTime + durS);
    } else if (g.gain) {
      g.gain.value = gainPeak;
    }
    src.connect(g);
    g.connect(dest);
    src.start(startTime);
    src.stop(startTime + durS + 0.01);
    return src;
  }

  function decodeBufferCompat(ac, ab) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ok = (buf) => {
        if (!settled) {
          settled = true;
          resolve(buf);
        }
      };
      const fail = (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };
      try {
        const maybe = ac.decodeAudioData(ab, ok, fail);
        if (maybe && typeof maybe.then === "function") maybe.then(ok, fail);
      } catch (err) {
        fail(err);
      }
    });
  }

  function startVoiceBuffer(ac, chain, buffer, key, { direct = false, startTime = null, addTailSquelch = false } = {}) {
    if (!buffer || typeof ac.createBufferSource !== "function" || typeof ac.createGain !== "function") {
      return false;
    }
    const nowS = Number(ac.currentTime) || 0;
    const tStart = startTime !== null && Number.isFinite(startTime) ? Math.max(nowS, startTime) : nowS;
    const durS = Math.max(0.12, Math.min(3.0, Number(buffer.duration) || 0.7));

    stopActiveVoice();

    let src = null;
    let g = null;
    try {
      src = ac.createBufferSource();
      src.buffer = buffer;
      g = ac.createGain();
      if (g.gain) g.gain.value = direct ? 1.0 : 0.94;
      src.connect(g);
      g.connect(direct ? chain.voiceDirect : chain.voiceRadio);
      src.onended = () => {
        if (activeVoiceSrc === src) {
          activeVoiceSrc = null;
          activeVoiceEndS = 0;
        }
        try {
          g.disconnect();
        } catch (_) {}
      };
      activeVoiceSrc = src;
      activeVoiceEndS = tStart + durS;
      src.start(tStart);
    } catch (_) {
      activeVoiceSrc = null;
      activeVoiceEndS = 0;
      try {
        if (src && typeof src.disconnect === "function") src.disconnect();
      } catch (_) {}
      try {
        if (g && typeof g.disconnect === "function") g.disconnect();
      } catch (_) {}
      return false;
    }

    if (addTailSquelch && !direct) {
      const tail = scheduleSquelch(ac, chain.cue, tStart + Math.max(0.08, durS - 0.015), 0.055, 0.13);
      activeTailSrc = tail;
      if (tail) {
        tail.onended = () => {
          if (activeTailSrc === tail) activeTailSrc = null;
        };
      }
    }

    lastSpeechMs = nowFn();
    spokenCount += 1;
    lastClipKey = key;
    return true;
  }

  function ensureClipBuffer(ac, key) {
    if (clipCache.has(key)) return Promise.resolve(clipCache.get(key));
    if (inflightClips.has(key)) return inflightClips.get(key);
    const rs = retryState.get(key);
    if (rs && nowFn() < rs.nextRetryMs) return Promise.resolve(null);
    const f = resolveFetch();
    if (!f || typeof ac.decodeAudioData !== "function") return Promise.resolve(null);

    const url = `${resolveBaseUrl()}${key}.mp3`;
    const p = Promise.resolve()
      .then(() => f(url))
      .then((res) => {
        if (!res || !res.ok || typeof res.arrayBuffer !== "function") {
          throw new Error(`HTTP ${res ? res.status : "ERR"} for ${url}`);
        }
        return res.arrayBuffer();
      })
      .then((ab) => decodeBufferCompat(ac, ab))
      .then((buf) => {
        clipCache.set(key, buf);
        retryState.delete(key);
        inflightClips.delete(key);
        return buf;
      })
      .catch(() => {
        inflightClips.delete(key);
        const attempts = rs ? rs.attempts + 1 : 1;
        const delayMs = RETRY_DELAYS_MS[Math.min(attempts - 1, RETRY_DELAYS_MS.length - 1)];
        retryState.set(key, { attempts, nextRetryMs: nowFn() + delayMs });
        return null;
      });
    inflightClips.set(key, p);
    return p;
  }

  /**
   * Play a tactical VHF radio cue (PTT key-up, per-class earcon, prerecorded
   * operator callout, and squelch tail) for a team comms event.
   *
   * @param {object} ev
   * @param {{ teamFilter?: number | null, speed?: number }} [opts]
   * @returns {boolean} true if sound was dispatched
   */
  function playCommsEvent(ev, { teamFilter = null, speed = 1.0 } = {}) {
    if (!ev || volume <= 0.001) return false;
    if (!isMasterEnabled() || isOutputMuted()) return false;
    if (Number.isFinite(speed) && speed > 2.5) return false;
    if (teamFilter !== null && teamFilter !== undefined && Number(ev.team) !== Number(teamFilter)) {
      return false;
    }

    const hasExplicitPriority =
      ev.priority !== undefined && ev.priority !== null && Number.isFinite(Number(ev.priority));
    const priority = hasExplicitPriority ? Number(ev.priority) : 1;
    const nowMs = nowFn();
    const canPreemptEvent = priority >= 3 && priority > lastEventPriority;
    if (nowMs - lastEventMs < minEventGapMs && !canPreemptEvent) return false;
    if (casterDucked && hasExplicitPriority && priority < 2) return false;

    const ac = getAudioContext();
    if (!ac || ac.state !== "running") return false;
    const chain = ensureChain(ac);
    if (!chain) return false;
    const dest = chain.cue;

    lastEventMs = nowMs;
    lastEventPriority = priority;
    playedCount += 1;

    const t0 = Number(ac.currentTime) || 0;
    const status = String(ev.status || (ev.delivered === false ? "dropped" : "live"));
    const cat = String(ev.cat || "status");
    const code = String(ev.kind_name || "");
    const direct = status === "direct";

    // Collision / queued / dropped -> authentic short net-busy double-pip (no full radio squelch).
    if (status === "collision" || status === "queued" || status === "dropped") {
      scheduleTone(ac, dest, 460, t0, 0.045, 0.22, "square");
      scheduleTone(ac, dest, 390, t0 + 0.06, 0.055, 0.18, "square");
      scheduleSquelch(ac, dest, t0 + 0.01, 0.035, 0.09);
      return true;
    }

    const clipId = getRadioClipId(ev);
    const voiceIdx = getRadioVoiceIndex(ev, voiceCount);
    const clipKey = clipId ? `v${voiceIdx}_${clipId}` : "";
    const isVoiceBusy = Boolean(activeVoiceSrc && t0 < activeVoiceEndS - 0.05);
    const canPreemptSpeech = priority >= 3 && priority > lastSpeechPriority && nowMs - lastSpeechMs >= 600;
    const wantsVoice = Boolean(
      voiceEnabled &&
        !casterDucked &&
        clipKey &&
        !isVoiceBusy &&
        (nowMs - lastSpeechMs >= minSpeechGapMs || canPreemptSpeech)
    );
    const cachedBuf = wantsVoice ? clipCache.get(clipKey) || null : null;
    const earconScale = cachedBuf ? 0.65 : (ev.earconOnly ? 0.72 : 1.0);

    // 1. PTT Key-Up click + subtle static burst (skipped for close-range direct shout).
    if (!direct) {
      scheduleSquelch(ac, dest, t0, 0.028, 0.15);
      scheduleTone(ac, dest, 1850, t0, 0.018, 0.14 * earconScale, "sine");
    }

    // 2. Per-class tactical earcon.
    const tCue = t0 + (direct ? 0.0 : 0.024);
    if (code === "BOMB" || code === "PLANTING" || code === "DEFUSING") {
      scheduleTone(ac, dest, 1620, tCue, 0.055, 0.24 * earconScale, "sawtooth");
      scheduleTone(ac, dest, 1280, tCue + 0.06, 0.065, 0.22 * earconScale, "sawtooth");
    } else if (cat === "alert") {
      scheduleTone(ac, dest, 1180, tCue, 0.045, 0.22 * earconScale, "triangle");
      scheduleTone(ac, dest, 1520, tCue + 0.05, 0.055, 0.20 * earconScale, "triangle");
    } else if (cat === "command") {
      if (code === "FALL_BACK" || code === "HOLD") {
        scheduleTone(ac, dest, 820, tCue, 0.055, 0.22 * earconScale, "triangle");
        scheduleTone(ac, dest, 690, tCue + 0.06, 0.065, 0.20 * earconScale, "triangle");
      } else {
        scheduleTone(ac, dest, 920, tCue, 0.04, 0.20 * earconScale, "triangle");
        scheduleTone(ac, dest, 1180, tCue + 0.045, 0.04, 0.20 * earconScale, "triangle");
        scheduleTone(ac, dest, 1440, tCue + 0.09, 0.055, 0.22 * earconScale, "triangle");
      }
    } else if (cat === "request") {
      scheduleTone(ac, dest, 1320, tCue, 0.045, 0.21 * earconScale, "sine");
      scheduleTone(ac, dest, 1320, tCue + 0.06, 0.05, 0.21 * earconScale, "sine");
    } else if (code === "NO") {
      scheduleTone(ac, dest, 760, tCue, 0.05, 0.18 * earconScale, "sine");
    } else {
      // Roger beep / status confirmation.
      scheduleTone(ac, dest, 1080, tCue, 0.045, 0.18 * earconScale, "sine");
    }

    // 3. Prerecorded operator voice callout (zero browser SpeechSynthesis).
    if (cachedBuf) {
      const voiceStart = direct ? t0 : tCue + 0.085;
      const started = startVoiceBuffer(ac, chain, cachedBuf, clipKey, {
        direct,
        startTime: voiceStart,
        addTailSquelch: true,
      });
      if (started) {
        lastSpeechPriority = priority;
      } else if (!direct) {
        scheduleSquelch(ac, dest, tCue + 0.13, 0.055, 0.13);
      }
    } else {
      // VHF Squelch Tail closing burst ("ksshh") immediately after earcon when no cached voice plays.
      if (!direct) {
        scheduleSquelch(ac, dest, tCue + 0.13, 0.055, 0.13);
      }
      if (wantsVoice) {
        const reqEpoch = playbackEpoch;
        const reqMs = nowMs;
        ensureClipBuffer(ac, clipKey)
          .then((buf) => {
            if (!buf) return;
            if (reqEpoch !== playbackEpoch) return;
            if (!voiceEnabled || casterDucked || volume <= 0.001) return;
            if (!isMasterEnabled() || isOutputMuted()) return;
            if (ac.state !== "running") return;
            const lateMs = nowFn() - reqMs;
            if (lateMs > maxSpeechWaitMs) return;
            const allowAsyncSpeech =
              nowFn() - lastSpeechMs >= minSpeechGapMs ||
              (priority >= 3 && priority > lastSpeechPriority && nowFn() - lastSpeechMs >= 600);
            if (!allowAsyncSpeech) return;
            if (activeVoiceSrc && (Number(ac.currentTime) || 0) < activeVoiceEndS - 0.05) return;
            const curChain = ensureChain(ac);
            if (!curChain) return;
            const started = startVoiceBuffer(ac, curChain, buf, clipKey, {
              direct,
              startTime: Math.max(Number(ac.currentTime) || 0, direct ? t0 : tCue + 0.085),
              addTailSquelch: !direct,
            });
            if (started) lastSpeechPriority = priority;
          })
          .catch(() => {});
      }
    }

    return true;
  }

  function reset() {
    playbackEpoch += 1;
    lastEventMs = -1e9;
    lastEventPriority = -1;
    lastSpeechMs = -1e9;
    lastSpeechPriority = -1;
    stopActiveVoice();
  }

  function getDebugState() {
    return {
      volume,
      busGain: radioBus && radioBus.gain ? radioBus.gain.value : busGainValue(),
      voiceEnabled,
      casterDucked,
      playedCount,
      spokenCount,
      cachedClips: clipCache.size,
      lastClipKey,
      voicePlaying: Boolean(activeVoiceSrc),
    };
  }

  return {
    playCommsEvent,
    setVolume,
    getVolume,
    setVoiceEnabled,
    isVoiceEnabled,
    setCasterDuck,
    reset,
    getDebugState,
  };
}
