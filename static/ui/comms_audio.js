/**
 * Operator Team Communication Radio Audio Engine (WebAudio VHF synth + optional spoken callouts).
 *
 * Pure ES module (zero bundler, runs in browsers and Node.js with injectable stubs).
 *
 * Signal chain:
 *   PTT click / per-class radio earcon / squelch noise burst
 *     -> VHF bandpass filter (1250 Hz, Q=1.35)
 *     -> radioDuck (ducks smoothly when broadcast casters are speaking)
 *     -> radioBus (independent Operator Radio volume slider, persisted in localStorage)
 *     -> master destination (shared mute switch [M]; SFX and voice buses are peak-limited upstream)
 */

export const RADIO_VOLUME_STORAGE_KEY = "tactiswarm.radio_volume.v1";
export const RADIO_VOICE_STORAGE_KEY = "tactiswarm.radio_voice.v1";

export const DEFAULT_RADIO_VOLUME = 0.85;
export const RADIO_CASTER_DUCK_GAIN = 0.45;
export const DEFAULT_MIN_EVENT_GAP_MS = 220;
export const DEFAULT_MIN_SPEECH_GAP_MS = 1800;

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
 * Create an operator radio WebAudio & tactical voice controller.
 *
 * @param {{
 *   getAudioContext?: () => AudioContext | null,
 *   getDestination?: () => AudioNode | null,
 *   isMasterEnabled?: () => boolean,
 *   isOutputMuted?: () => boolean,
 *   getSpeechSynthesis?: () => SpeechSynthesis | null,
 *   SpeechUtteranceCtor?: typeof SpeechSynthesisUtterance | null,
 *   nowFn?: () => number,
 *   initialVolume?: number,
 *   initialVoiceEnabled?: boolean,
 *   minEventGapMs?: number,
 *   minSpeechGapMs?: number,
 * }} [opts]
 */
export function createCommsAudio({
  getAudioContext = () => null,
  getDestination = () => null,
  isMasterEnabled = () => true,
  isOutputMuted = () => false,
  getSpeechSynthesis = () =>
    typeof globalThis.speechSynthesis !== "undefined" ? globalThis.speechSynthesis : null,
  SpeechUtteranceCtor =
    typeof globalThis.SpeechSynthesisUtterance !== "undefined" ? globalThis.SpeechSynthesisUtterance : null,
  nowFn = () => (typeof performance !== "undefined" ? performance.now() : Date.now()),
  initialVolume = DEFAULT_RADIO_VOLUME,
  initialVoiceEnabled = true,
  minEventGapMs = DEFAULT_MIN_EVENT_GAP_MS,
  minSpeechGapMs = DEFAULT_MIN_SPEECH_GAP_MS,
} = {}) {
  let volume = clamp(Number.isFinite(Number(initialVolume)) ? Number(initialVolume) : DEFAULT_RADIO_VOLUME, 0, 1);
  let voiceEnabled = Boolean(initialVoiceEnabled);
  let casterDucked = false;
  let busAc = null;
  let radioBus = null;
  let radioDuck = null;
  let radioFilter = null;
  let noiseBuf = null;
  let lastEventMs = -1e9;
  let lastSpeechMs = -1e9;
  let playedCount = 0;
  let spokenCount = 0;

  function busGainValue() {
    return volume * volume;
  }

  function ensureChain(ac) {
    if (!ac || ac.state === "closed") return null;
    if (radioFilter && busAc === ac) return radioFilter;
    const dst = getDestination();
    if (!dst || typeof ac.createGain !== "function") return null;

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

    let inputNode = duck;
    if (typeof ac.createBiquadFilter === "function") {
      const bp = ac.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.value = 1250;
      bp.Q.value = 1.35;
      bp.connect(duck);
      inputNode = bp;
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
    radioFilter = inputNode;
    return radioFilter;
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
      const synth = getSpeechSynthesis();
      try {
        if (synth && typeof synth.cancel === "function") synth.cancel();
      } catch (_) {}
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
    if (!noiseBuf || typeof ac.createBufferSource !== "function" || typeof ac.createGain !== "function") return;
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
  }

  /**
   * Play a tactical VHF radio cue (PTT key-up, per-class earcon, squelch tail,
   * and optional short spoken callout) for a team comms event.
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

    const nowMs = nowFn();
    if (nowMs - lastEventMs < minEventGapMs) return false;

    const ac = getAudioContext();
    if (!ac || ac.state !== "running") return false;
    const dest = ensureChain(ac);
    if (!dest) return false;

    lastEventMs = nowMs;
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

    // 1. PTT Key-Up click + subtle static burst (skipped for close-range direct shout).
    if (!direct) {
      scheduleSquelch(ac, dest, t0, 0.028, 0.15);
      scheduleTone(ac, dest, 1850, t0, 0.018, 0.14, "sine");
    }

    // 2. Per-class tactical earcon.
    const tCue = t0 + (direct ? 0.0 : 0.024);
    if (code === "BOMB") {
      scheduleTone(ac, dest, 1620, tCue, 0.06, 0.24, "sawtooth");
      scheduleTone(ac, dest, 1280, tCue + 0.065, 0.07, 0.22, "sawtooth");
    } else if (cat === "alert") {
      scheduleTone(ac, dest, 1180, tCue, 0.05, 0.22, "triangle");
      scheduleTone(ac, dest, 1520, tCue + 0.055, 0.06, 0.20, "triangle");
    } else if (cat === "command") {
      if (code === "FALL_BACK" || code === "HOLD") {
        scheduleTone(ac, dest, 820, tCue, 0.06, 0.22, "triangle");
        scheduleTone(ac, dest, 690, tCue + 0.065, 0.075, 0.20, "triangle");
      } else {
        scheduleTone(ac, dest, 920, tCue, 0.045, 0.20, "triangle");
        scheduleTone(ac, dest, 1180, tCue + 0.05, 0.045, 0.20, "triangle");
        scheduleTone(ac, dest, 1440, tCue + 0.10, 0.065, 0.22, "triangle");
      }
    } else if (cat === "request") {
      scheduleTone(ac, dest, 1320, tCue, 0.048, 0.21, "sine");
      scheduleTone(ac, dest, 1320, tCue + 0.065, 0.055, 0.21, "sine");
    } else if (code === "NO") {
      scheduleTone(ac, dest, 760, tCue, 0.055, 0.18, "sine");
    } else {
      // Roger beep / status confirmation.
      scheduleTone(ac, dest, 1080, tCue, 0.045, 0.18, "sine");
    }

    // 3. VHF Squelch Tail closing burst ("ksshh").
    if (!direct) {
      scheduleSquelch(ac, dest, tCue + 0.13, 0.055, 0.13);
    }

    // 4. Optional crisp spoken operator callout (throttled & never talks over active casters).
    if (voiceEnabled && !casterDucked && ev.spoken && nowMs - lastSpeechMs >= minSpeechGapMs) {
      const synth = getSpeechSynthesis();
      if (synth && SpeechUtteranceCtor && typeof synth.speak === "function" && !synth.speaking) {
        try {
          const utt = new SpeechUtteranceCtor(String(ev.spoken));
          const slot = Math.abs(Number(ev.speaker) || 0) % 6;
          utt.volume = clamp(volume * 0.78, 0.05, 1.0);
          utt.rate = 1.24;
          utt.pitch = 0.88 + slot * 0.06;
          synth.speak(utt);
          lastSpeechMs = nowMs;
          spokenCount += 1;
        } catch (_) {
          // SpeechSynthesis may be blocked or unsupported; WebAudio radio cue already played.
        }
      }
    }

    return true;
  }

  function reset() {
    lastEventMs = -1e9;
    lastSpeechMs = -1e9;
    const synth = getSpeechSynthesis();
    try {
      if (synth && typeof synth.cancel === "function") synth.cancel();
    } catch (_) {}
  }

  function getDebugState() {
    return {
      volume,
      busGain: radioBus && radioBus.gain ? radioBus.gain.value : busGainValue(),
      voiceEnabled,
      casterDucked,
      playedCount,
      spokenCount,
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
