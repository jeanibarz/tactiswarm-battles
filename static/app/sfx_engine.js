// Extracted from viewer/index.html (Wave 2-A ES-module split).
// Pure structural extraction: zero behavior change; explicit dependencies via `deps`.
export function createSfxEngine(deps) {
  const {
    MAP_H,
    MAP_W,
    loadVoiceMuted,
    muteMode,
    saveVoiceMuted,
    testMode,
    ui,
    urlParams,
  } = deps;

  // ================= PROCEDURAL WEBAUDIO SFX ENGINE =================
  const SFX = (() => {
    let ac = null;
    let noiseBuf = null;
    // Indexed by weapon: 0=Shotgun, 1=Carbine, 2=DMR, 3=Pistol (the Knife, 4, fires no shot).
    const lastShotMs = [0, 0, 0, 0];
    const lastOwnShotMs = [0, 0, 0, 0];
    let lastReloadMs = 0;
    let lastRicochetMs = 0;
    let lastDinkMs = 0;
    let lastShieldClangMs = 0;
    let lastBreachMs = 0;
    let lastFlashMs = 0;
    let lastHealMs = 0;
    let lastBodyFallMs = 0;
    let lastHitMs = 0;
    let lastHitConfirmMs = 0;
    let lastDryClickMs = 0;
    let lastKnifeSwingMs = 0;
    let lastKnifeHitMs = 0;
    let lastLocalDrawMs = 0;
    let lastHumanDrawCd = null;  // Drop-In player's draw_cd last frame (local draw cue)
    let lastHumanId = null;      // Drop-In player entity id last frame (aim-punch delta guard)
    let lastHumanHp = null;
    let lastHumanArmor = null;
    let lastHumanHelmet = null;
    let lastHumanTick = null;
    let punchTimer = null;
    let dinkConcussActive = false;
    let dinkConcussTimer = null;
    let worldFilterDinkDipped = false;
    let lastHeartbeatMs = 0;
    const lastSurfaceMs = { wall_impact: 0, wood_impact: 0 };
    let lastBeepTick = -1;

    // Master volume: every sound (recordings and synth) goes through one gain node.
    // The slider value v in [0, 1] maps to gain v^2, so it feels even to the ear.
    const VOLUME_KEY = "tactiswarm-sfx-volume";
    let volume = 1;
    try {
      const saved = parseFloat(localStorage.getItem(VOLUME_KEY));
      if (Number.isFinite(saved)) volume = Math.min(1, Math.max(0, saved));
    } catch (_) { /* storage unavailable: keep full volume */ }
    let master = null;        // Shared output mute gate (SFX + Radio + Casters)
    let sfxBus = null;        // Dedicated SFX bus GainNode (controlled independently by #sfxVolume)
    let sfxDuck = null;       // ducks tactical SFX under active broadcast caster speech
    let speechDuckActive = false;
    const SPEECH_DUCK_GAIN = 0.32;
    const SPEECH_DUCK_ATTACK_S = 0.045;
    const SPEECH_DUCK_RELEASE_S = 0.22;
    let worldFilter = null;   // lowpass on world mix; wide open (20 kHz) unless flash-blinded
    let flashRingOsc = null;
    let flashRingGain = null;
    let flashBlindActive = false;
    let listener = null;      // active Human Drop-In listener { x, y, aim, id, team, tiles, mapW, mapH } | null
    let spectatorCam = null;  // active broadcast camera { x, y, zoom, mapW, mapH, tiles } | null
    let timeScale = 1.0;      // effective playback speed for spectator slow-mo audio choreography
    let slowMoFilter = null;  // lazily spliced between worldFilter and sfxDuck when timeScale < 0.99
    let slowMoWired = false;
    let reverbPreHP = null;   // band-limited tactical room reverb send chain (allocated lazily)
    let reverbPreLP = null;
    let reverbConvolver = null;
    let reverbReturn = null;
    let reverbReturnOpen = false;
    let reverbInitFailed = false;
    let reverbLastWet = 0;
    let reverbLastIndoor = false;
    let lastDetentMs = 0;
    let onAudioUnlock = null;

    function setOnUnlock(fn) {
      onAudioUnlock = typeof fn === "function" ? fn : null;
    }

    function hasUrlFlag(key) {
      try {
        const v = new URLSearchParams(window.location.search).get(key);
        return v === "1" || v === "true";
      } catch (_) {
        return false;
      }
    }
    const forceAudioParam = hasUrlFlag("sfx");
    function detectAutomatedMute() {
      if (forceAudioParam) return false;
      if (hasUrlFlag("mute")) return true;
      try {
        if (window.__TACTISWARM_MUTE_AUDIO === true) return true;
        const ua = (typeof navigator !== "undefined" && navigator.userAgent) || "";
        const wd = typeof navigator !== "undefined" && navigator.webdriver === true;
        return wd || /\bHeadlessChrome\b/i.test(ua);
      } catch (_) {
        return false;
      }
    }
    let outputMuted = detectAutomatedMute();

    function effectiveGain() {
      return volume * volume;
    }

    function masterOutGain() {
      return outputMuted ? 0 : 1;
    }

    function setOutputMuted(flag) {
      outputMuted = forceAudioParam ? false : Boolean(flag);
      if (master && ac) {
        master.gain.cancelScheduledValues(ac.currentTime);
        master.gain.setValueAtTime(masterOutGain(), ac.currentTime);
      }
      if (outputMuted) {
        stopFlashRing();
        setFlashBlind(0);
        clearPunchFeedback();
        flushAcoustics();
        roomToneActive = false;
        if (roomToneLevel && ac && ac.state !== "closed") {
          roomToneLevel.gain.setTargetAtTime(0, ac.currentTime, 0.05);
        }
      }
      if (!outputMuted && ac) {
        loadSamples(ac);
        applySlowMoFilter(timeScale);
        if (!noiseBuf) {
          const len = Math.floor(ac.sampleRate * 0.45);
          noiseBuf = ac.createBuffer(1, len, ac.sampleRate);
          const ch = noiseBuf.getChannelData(0);
          for (let i = 0; i < len; i++) ch[i] = Math.random() * 2 - 1;
        }
      }
    }

    function isOutputMuted() {
      return outputMuted;
    }

    function setVolume(v) {
      volume = Math.min(1, Math.max(0, Number(v) || 0));
      try { localStorage.setItem(VOLUME_KEY, String(volume)); } catch (_) { /* not persisted */ }
      if (sfxBus && ac) sfxBus.gain.setTargetAtTime(effectiveGain(), ac.currentTime, 0.02);
    }

    function getVolume() {
      return volume;
    }

    function ensure() {
      if (!deps.sfxEnabled) return null;
      if (!forceAudioParam && ((typeof testMode !== "undefined" && testMode) || hasUrlFlag("test") || hasUrlFlag("mute"))) {
        return null;
      }
      if (!ac) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return null;
        ac = new AudioCtx();
        if (typeof ac.addEventListener === "function") {
          ac.addEventListener("statechange", () => {
            if (typeof onAudioUnlock === "function") onAudioUnlock();
          });
        }
        master = ac.createGain();
        master.gain.value = masterOutGain();
        master.connect(ac.destination);
        // Allocate sfxDuck right after master so gains[0] = master and gains[1] = sfxDuck.
        sfxDuck = ac.createGain();
        sfxDuck.gain.value = speechDuckActive ? SPEECH_DUCK_GAIN : 1;
        sfxBus = ac.createGain();
        sfxBus.gain.value = effectiveGain();
        if (typeof ac.createDynamicsCompressor === "function") {
          const sfxLimiter = ac.createDynamicsCompressor();
          sfxLimiter.threshold.value = -1.0;
          sfxLimiter.knee.value = 0;
          sfxLimiter.ratio.value = 20;
          sfxLimiter.attack.value = 0.001;
          sfxLimiter.release.value = 0.06;
          sfxBus.connect(sfxLimiter);
          sfxLimiter.connect(master);
        } else {
          sfxBus.connect(master);
        }
        sfxDuck.connect(sfxBus);
        worldFilter = ac.createBiquadFilter();
        worldFilter.type = "lowpass";
        worldFilter.frequency.value = 20000;
        worldFilter.Q.value = 0.7;
        worldFilter.connect(sfxDuck);
        if (!outputMuted) loadSamples(ac);
      }
      // "suspended" before the first gesture; Safari also uses "interrupted" (calls, other apps).
      if (ac.state !== "running" && ac.state !== "closed") {
        const p = ac.resume();
        if (p && typeof p.then === "function") {
          p.then(() => { if (typeof onAudioUnlock === "function") onAudioUnlock(); }, () => {});
        }
      }
      if (!outputMuted && !noiseBuf && ac) {
        const len = Math.floor(ac.sampleRate * 0.45);
        noiseBuf = ac.createBuffer(1, len, ac.sampleRate);
        const ch = noiseBuf.getChannelData(0);
        for (let i = 0; i < len; i++) ch[i] = Math.random() * 2 - 1;
      }
      return ac;
    }

    function ready() {
      if (!deps.sfxEnabled || outputMuted || !ac || ac.state === "closed") return null;
      return ac;
    }

    function unlock() {
      ensure();
    }

    // True once the browser actually lets us play sound (after a click or key press).
    function isRunning() {
      return !!ac && ac.state === "running";
    }

    function setSpeechDuck(active) {
      speechDuckActive = Boolean(active);
      const target = speechDuckActive ? SPEECH_DUCK_GAIN : 1;
      if (sfxDuck && ac && ac.state !== "closed") {
        const tc = speechDuckActive ? SPEECH_DUCK_ATTACK_S : SPEECH_DUCK_RELEASE_S;
        try {
          sfxDuck.gain.setTargetAtTime(target, ac.currentTime, tc);
        } catch (_) {
          sfxDuck.gain.value = target;
        }
      }
    }

    function getSpeechDuckState() {
      const targetGain = speechDuckActive ? SPEECH_DUCK_GAIN : 1;
      return {
        active: speechDuckActive,
        gain: sfxDuck ? sfxDuck.gain.value : targetGain,
        targetGain,
      };
    }

    function getAudioContext() {
      return ac;
    }

    function getMasterNode() {
      return master;
    }

    function isSupported() {
      return !!(window.AudioContext || window.webkitAudioContext);
    }

    // ---- Recorded one-shots (viewer/sfx/*.mp3, see viewer/sfx/CREDITS.md) ----
    // Each play* function below tries its recording first and falls back to its
    // procedural synth while the files are still loading or if one fails to load.
    // No sound carries a voice: one spoken line repeated by ten operators reads as a
    // stuck record, so weapon handling is mechanical only. Surface impacts sit well
    // under the shots that cause them; the detonation is the loudest sound in a round.
    const SAMPLE_GAIN = {
      shotgun: 0.43, shotgun_2: 0.53, shotgun_3: 0.30,
      carbine: 0.39, carbine_2: 0.33, carbine_3: 0.58,
      dmr: 0.52, dmr_2: 0.38, dmr_3: 0.33,
      reload: 0.44, ricochet: 0.33,
      shotgun_shell: 0.44, shotgun_pump: 0.45,
      bullet_impact: 0.42, wall_impact: 0.32, wood_impact: 0.24, body_fall: 0.40,
      helmet_dink: 0.53, shield_clang: 0.45, door_breach: 0.54,
      flashbang: 0.29, smoke_grenade: 0.45, grenade_pin: 0.39, grenade_bounce: 0.32,
      ping: 0.58, bomb_beep: 0.71, heal: 0.45,
      // explosion.mp3 is a dynamic recording (crest ~20 dB) normalised to a -1 dBFS peak, so it
      // needs gain > 1 to stay the loudest event; 1.33 preserves headroom without pumping shots.
      explosion: 1.33, defuse: 0.47,
      round_win: 0.53, round_loss: 0.45, round_draw: 0.46, round_start: 0.57,
      room_tone: 0.11,
      footstep_concrete_1: 0.18, footstep_concrete_2: 0.18,
      footstep_concrete_3: 0.19, footstep_concrete_4: 0.18,
      footstep_gravel_1: 0.10, footstep_gravel_2: 0.14,
      footstep_gravel_3: 0.26, footstep_gravel_4: 0.13,
      pistol: 0.32, pistol_2: 0.47, pistol_3: 0.33,
      weapon_draw: 0.38, knife_hit: 0.44, dry_click: 0.45,
    };
    const MAX_VOICES = 6;  // per sound, so a firefight cannot pile up dozens of tails
    const samples = new Map();
    const activeVoices = new Map();
    let samplesRequested = false;
    let sampleBus = null;

    // A recording that fails to load is retried quickly (150 ms) then backed off (1 s, 3 s,
    // 9 s). Without retry, a single aborted fetch leaves that sound on its synth fallback for
    // the session. In Chromium, when a webRequest extension activates (including Chrome's
    // built-in component extension nmmhkkegccagdldgiimedpiccmgmieda ~4-6 s after a fresh
    // profile starts without --disable-component-extensions-with-background-pages), Chromium
    // swaps the renderer's URLLoaderFactory for WebRequestProxyingURLLoaderFactory and aborts
    // in-flight fetches with net::ERR_ABORTED before they reach the server; the swap settles
    // in ~30 ms, so the 150 ms retry recovers immediately.
    const SAMPLE_RETRY_MS = [150, 1000, 3000, 9000];

    function loadSample(a, name, attempt) {
      if (a.state === "closed") return;
      const base = window.TACTISWARM_SFX_BASE || "static/sfx/";
      fetch(base + name + ".mp3")
        .then((r) => { if (!r.ok) throw new Error(String(r.status)); return r.arrayBuffer(); })
        .then((buf) => new Promise((res, rej) => {
          // Callback form for old Safari; newer browsers also return a promise that
          // rejects on bad data, so catch it to keep the console clean.
          const p = a.decodeAudioData(buf, res, rej);
          if (p && typeof p.catch === "function") p.catch(rej);
        }))
        .then((decoded) => {
          samples.set(name, decoded);
          if (name === "room_tone" && roomToneActive && !roomToneUsingSample) {
            ensureRoomToneSource();
          }
        })
        .catch(() => {
          // Until a retry succeeds, this sound keeps its procedural fallback.
          if (attempt < SAMPLE_RETRY_MS.length) {
            setTimeout(() => loadSample(a, name, attempt + 1), SAMPLE_RETRY_MS[attempt]);
          }
        });
    }

    function loadSamples(a) {
      if (samplesRequested || typeof fetch !== "function") return;
      samplesRequested = true;
      for (const name of Object.keys(SAMPLE_GAIN)) loadSample(a, name, 0);
    }

    function sampleOut(a) {
      if (!sampleBus) {
        // Gentle bus compressor: preserve rifle/explosion crack without pumping trailing shots.
        sampleBus = a.createDynamicsCompressor();
        sampleBus.threshold.value = -10;
        sampleBus.knee.value = 8;
        sampleBus.ratio.value = 2.5;
        sampleBus.attack.value = 0.015;
        sampleBus.release.value = 0.085;
        sampleBus.connect(worldFilter || master);
      }
      return sampleBus;
    }

    // ---- Broadcast spectator acoustics: camera-anchored stereo, procedural reverb & slow-mo ----
    const REVERB_IR_DURATION_S = 0.58;
    const REVERB_IR_TAU_S = 0.145;
    const REVERB_IR_SEED = 0x54534a50;
    const REVERB_IR_DENSITY = 2200;     // velvet impulses/sec per channel
    const REVERB_IR_LP_ALPHA = 0.52;    // gentle 1-pole air absorption inside IR
    const REVERB_IR_PEAK_SCALE = 0.18;  // explicit scale with normalize=false (keeps peak <= -1 dBFS)
    const REVERB_PRE_HP_HZ = 220;
    const REVERB_PRE_LP_HZ = 4200;
    const REVERB_RETURN_GAIN = 0.40;
    const REVERB_INDOOR_SCALE = 1.0;
    const REVERB_OUTDOOR_SCALE = 0.38;
    const REVERB_MAX_WET = 0.75;
    // Early reflections: [delayMs, gain, leftSign] — swapped sign + offset on R for stereo width.
    const REVERB_EARLY_TAPS = [
      [9, 0.36, -1],
      [14, 0.28, 1],
      [21, 0.22, -1],
      [29, 0.17, 1],
      [41, 0.12, -1],
    ];
    // Per-sample base wet send (zero for stingers, UI, room_tone, and player-only cues).
    const REVERB_SEND = {
      shotgun: 0.22, shotgun_2: 0.22, shotgun_3: 0.22,
      carbine: 0.22, carbine_2: 0.22, carbine_3: 0.22,
      dmr: 0.24, dmr_2: 0.24, dmr_3: 0.24,
      pistol: 0.20, pistol_2: 0.20, pistol_3: 0.20,
      explosion: 0.55, door_breach: 0.42, flashbang: 0.24,
      ricochet: 0.24, helmet_dink: 0.24, shield_clang: 0.24,
      wall_impact: 0.10, wood_impact: 0.08, bullet_impact: 0.18,
      body_fall: 0.16, knife_hit: 0.16,
      footstep_concrete_1: 0.16, footstep_concrete_2: 0.16,
      footstep_concrete_3: 0.16, footstep_concrete_4: 0.16,
      footstep_gravel_1: 0.10, footstep_gravel_2: 0.10,
      footstep_gravel_3: 0.10, footstep_gravel_4: 0.10,
      grenade_bounce: 0.18,
    };

    function mulberry32(seed) {
      let s = seed >>> 0;
      return () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }

    function buildTacticalReverbIR(a) {
      const sr = Number.isFinite(a.sampleRate) && a.sampleRate > 0 ? a.sampleRate : 44100;
      const len = Math.max(256, Math.floor(sr * REVERB_IR_DURATION_S));
      const ir = a.createBuffer(2, len, sr);
      const step = Math.max(1, sr / REVERB_IR_DENSITY);
      for (let ch = 0; ch < 2; ch++) {
        const data = ir.getChannelData(ch);
        const rng = mulberry32(REVERB_IR_SEED ^ (ch * 0x9e3779b9));
        // Sparse velvet-noise diffuse tail with exponential decay.
        let pos = rng() * step;
        while (pos < len) {
          const idx = Math.floor(pos);
          if (idx >= 0 && idx < len) {
            const t = idx / sr;
            const env = Math.exp(-t / REVERB_IR_TAU_S);
            data[idx] += (rng() < 0.5 ? -1 : 1) * env * 0.42;
          }
          pos += step * (0.55 + rng() * 0.9);
        }
        // Crisp concrete/warehouse early reflections with subtle L/R decorrelation.
        for (let k = 0; k < REVERB_EARLY_TAPS.length; k++) {
          const tap = REVERB_EARLY_TAPS[k];
          const delayMs = tap[0] + (ch === 1 ? (k % 2 === 0 ? 1.4 : -1.2) : 0);
          const idx = Math.floor(Math.max(0.001, delayMs * 0.001) * sr);
          if (idx < len) {
            const sign = ch === 0 ? tap[2] : -tap[2];
            data[idx] += sign * tap[1];
          }
        }
        // Gentle 1-pole low-pass absorption + explicit peak scaling (normalize=false).
        let lp = 0;
        let peak = 0;
        for (let i = 0; i < len; i++) {
          lp += REVERB_IR_LP_ALPHA * (data[i] - lp);
          data[i] = lp;
          const abs = Math.abs(lp);
          if (abs > peak) peak = abs;
        }
        const scale = peak > 1e-6 ? REVERB_IR_PEAK_SCALE / peak : 0;
        for (let i = 0; i < len; i++) {
          data[i] *= scale;
        }
      }
      return ir;
    }

    function ensureReverb(a) {
      if (reverbInitFailed || !a || a.state === "closed" || outputMuted || listener) return null;
      if (reverbPreHP && reverbReturn) {
        if (!reverbReturnOpen) {
          reverbReturnOpen = true;
          try {
            reverbReturn.gain.cancelScheduledValues(a.currentTime);
            reverbReturn.gain.setTargetAtTime(REVERB_RETURN_GAIN, a.currentTime, 0.012);
          } catch (_) {
            reverbReturn.gain.value = REVERB_RETURN_GAIN;
          }
        }
        return reverbPreHP;
      }
      if (typeof a.createConvolver !== "function" || typeof a.createBiquadFilter !== "function") {
        reverbInitFailed = true;
        return null;
      }
      try {
        const hp = a.createBiquadFilter();
        hp.type = "highpass";
        hp.frequency.value = REVERB_PRE_HP_HZ;
        hp.Q.value = 0.7;
        const lp = a.createBiquadFilter();
        lp.type = "lowpass";
        lp.frequency.value = REVERB_PRE_LP_HZ;
        lp.Q.value = 0.7;
        const conv = a.createConvolver();
        conv.normalize = false;
        conv.buffer = buildTacticalReverbIR(a);
        const ret = a.createGain();
        ret.gain.value = REVERB_RETURN_GAIN;
        hp.connect(lp);
        lp.connect(conv);
        conv.connect(ret);
        ret.connect(sfxDuck || sfxBus || master);
        reverbPreHP = hp;
        reverbPreLP = lp;
        reverbConvolver = conv;
        reverbReturn = ret;
        reverbReturnOpen = true;
        return reverbPreHP;
      } catch (_) {
        reverbInitFailed = true;
        return null;
      }
    }

    function isIndoorAt(x, y) {
      if (!spectatorCam || !spectatorCam.tiles || !spectatorCam.tiles.length) return false;
      const w = spectatorCam.mapW;
      const h = spectatorCam.mapH;
      const cx = Math.floor(Number.isFinite(x) ? x : spectatorCam.x);
      const cy = Math.floor(Number.isFinite(y) ? y : spectatorCam.y);
      let walls = 0;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          if (dx === 0 && dy === 0) continue;
          const mx = cx + dx;
          const my = cy + dy;
          if (mx < 0 || mx >= w || my < 0 || my >= h) continue;
          const t = spectatorCam.tiles[my * w + mx];
          if (t === 1 || t === 2 || t === 8) walls++;
          if (walls >= 3) return true;
        }
      }
      return false;
    }

    function computeReverbWet(name, opts = {}) {
      if (listener || !spectatorCam || opts.out || opts.noReverb) return 0;
      const base = Number.isFinite(opts.reverbWet) ? opts.reverbWet : (REVERB_SEND[name] || 0);
      if (!(base > 0)) return 0;
      const indoor = isIndoorAt(opts.x, opts.y);
      reverbLastIndoor = indoor;
      const scale = indoor ? REVERB_INDOOR_SCALE : REVERB_OUTDOOR_SCALE;
      const wet = Math.min(REVERB_MAX_WET, base * scale);
      reverbLastWet = wet;
      return wet;
    }

    function slowMoCutoffForScale(spd) {
      if (spd >= 0.99) return 20000;
      if (spd >= 0.5) return Math.round(4800 + (20000 - 4800) * Math.pow((spd - 0.5) / 0.49, 2.2));
      if (spd >= 0.35) return Math.round(3200 + (4800 - 3200) * ((spd - 0.35) / 0.15));
      return Math.round(Math.max(1800, 2200 + (3200 - 2200) * Math.max(0, (spd - 0.25) / 0.10)));
    }

    function effectiveAudioRate(baseRate, opts = {}) {
      const safeBase = Number.isFinite(baseRate) && baseRate > 0 ? baseRate : 1;
      if (listener || opts.noSlowMo || opts.out || timeScale >= 0.99) {
        return safeBase;
      }
      return safeBase * Math.max(0.58, Math.min(0.94, 0.54 + 0.36 * timeScale));
    }

    function ensureSlowMoFilter(a) {
      if (slowMoWired && slowMoFilter) return slowMoFilter;
      if (!a || !worldFilter || !sfxDuck || typeof a.createBiquadFilter !== "function") return null;
      if (typeof worldFilter.disconnect !== "function") return null;
      try {
        const f = a.createBiquadFilter();
        f.type = "lowpass";
        f.frequency.value = 20000;
        f.Q.value = 0.65;
        worldFilter.disconnect(sfxDuck);
        worldFilter.connect(f);
        f.connect(sfxDuck);
        slowMoFilter = f;
        slowMoWired = true;
        return slowMoFilter;
      } catch (_) {
        return null;
      }
    }

    function applySlowMoFilter(spd) {
      const targetSpd = listener ? 1.0 : spd;
      const cutoff = slowMoCutoffForScale(targetSpd);
      const a = ready();
      if (!a || a.state === "closed") return;
      if (targetSpd < 0.99 && !slowMoWired) {
        ensureSlowMoFilter(a);
      }
      if (!slowMoFilter) return;
      const tc = targetSpd < 0.99 ? 0.08 : 0.14;
      try {
        slowMoFilter.frequency.setTargetAtTime(cutoff, a.currentTime, tc);
      } catch (_) {
        slowMoFilter.frequency.value = cutoff;
      }
    }

    function setSpectatorCamera(x, y, zoom, mapW, mapH, tiles) {
      if (x === null || x === undefined || !Number.isFinite(x) || !Number.isFinite(y)) {
        spectatorCam = null;
        return;
      }
      const mw = Number.isFinite(mapW) && mapW > 0 ? mapW : (typeof MAP_W === "number" ? MAP_W : 64);
      const mh = Number.isFinite(mapH) && mapH > 0 ? mapH : (typeof MAP_H === "number" ? MAP_H : 64);
      const z = Number.isFinite(zoom) ? Math.max(1.0, Math.min(3.5, zoom)) : 1.0;
      if (!spectatorCam) {
        spectatorCam = { x, y, zoom: z, mapW: mw, mapH: mh, tiles: tiles || null };
      } else {
        spectatorCam.x = x;
        spectatorCam.y = y;
        spectatorCam.zoom = z;
        spectatorCam.mapW = mw;
        spectatorCam.mapH = mh;
        spectatorCam.tiles = tiles || null;
      }
    }

    function setTimeScale(rawSpeed) {
      const s = Number(rawSpeed);
      const next = !Number.isFinite(s) || s <= 0 ? 1.0 : (s >= 0.99 ? 1.0 : Math.max(0.2, s));
      if (Math.abs(next - timeScale) < 1e-3 && (next >= 0.99 || slowMoWired || listener)) return;
      timeScale = next;
      applySlowMoFilter(timeScale);
    }

    function flushAcoustics() {
      timeScale = 1.0;
      reverbLastWet = 0;
      reverbReturnOpen = false;
      if (reverbReturn && ac && ac.state !== "closed") {
        try {
          reverbReturn.gain.cancelScheduledValues(ac.currentTime);
          reverbReturn.gain.setTargetAtTime(0, ac.currentTime, 0.015);
        } catch (_) {
          reverbReturn.gain.value = 0;
        }
      }
      if (slowMoFilter && ac && ac.state !== "closed") {
        try {
          slowMoFilter.frequency.cancelScheduledValues(ac.currentTime);
          slowMoFilter.frequency.setTargetAtTime(20000, ac.currentTime, 0.02);
        } catch (_) {
          slowMoFilter.frequency.value = 20000;
        }
      }
    }

    function getAcousticsState() {
      const activeRate = effectiveAudioRate(1.0);
      return {
        spectatorActive: Boolean(!listener && spectatorCam),
        camX: spectatorCam ? +spectatorCam.x.toFixed(2) : null,
        camY: spectatorCam ? +spectatorCam.y.toFixed(2) : null,
        camZoom: spectatorCam ? +spectatorCam.zoom.toFixed(2) : null,
        reverbReady: Boolean(reverbConvolver),
        reverbReturnOpen,
        reverbReturnGain: reverbReturn ? reverbReturn.gain.value : 0,
        lastWet: +reverbLastWet.toFixed(3),
        lastIndoor: reverbLastIndoor,
        timeScale: +timeScale.toFixed(2),
        audioRate: +activeRate.toFixed(3),
        slowMoCutoffHz: slowMoFilter ? Math.round(slowMoFilter.frequency.value) : 20000,
      };
    }

    // Zero-byte procedural Instant Replay entry/exit whoosh stingers (routed to sfxDuck).
    function playReplayTransition(phase, opts = {}) {
      if (opts.reducedMotion) return false;
      const a = ready();
      if (!a || a.state === "closed" || !noiseBuf) return false;
      const dst = sfxDuck || sfxBus || master;
      if (!dst) return false;
      const t = a.currentTime;
      const entering = phase !== "exit";
      const src = a.createBufferSource();
      src.buffer = noiseBuf;
      let node = src;
      if (typeof a.createBiquadFilter === "function") {
        const bp = a.createBiquadFilter();
        bp.type = "bandpass";
        bp.Q.value = entering ? 1.6 : 1.4;
        bp.frequency.setValueAtTime(entering ? 2400 : 320, t);
        bp.frequency.exponentialRampToValueAtTime(entering ? 260 : 3100, t + (entering ? 0.34 : 0.26));
        node = node.connect(bp);
      }
      const g = a.createGain();
      if (entering) {
        g.gain.setValueAtTime(0.001, t);
        g.gain.exponentialRampToValueAtTime(0.11, t + 0.19);
        g.gain.exponentialRampToValueAtTime(0.001, t + 0.36);
      } else {
        g.gain.setValueAtTime(0.001, t);
        g.gain.exponentialRampToValueAtTime(0.09, t + 0.08);
        g.gain.exponentialRampToValueAtTime(0.001, t + 0.28);
      }
      node.connect(g).connect(dst);
      src.start(t);
      src.stop(t + (entering ? 0.38 : 0.30));

      const osc = a.createOscillator();
      osc.type = "sine";
      const og = a.createGain();
      if (entering) {
        osc.frequency.setValueAtTime(92, t);
        osc.frequency.exponentialRampToValueAtTime(36, t + 0.40);
        og.gain.setValueAtTime(0.001, t);
        og.gain.exponentialRampToValueAtTime(0.14, t + 0.05);
        og.gain.exponentialRampToValueAtTime(0.001, t + 0.42);
      } else {
        osc.frequency.setValueAtTime(440, t);
        osc.frequency.exponentialRampToValueAtTime(659, t + 0.18);
        og.gain.setValueAtTime(0.04, t);
        og.gain.exponentialRampToValueAtTime(0.001, t + 0.22);
      }
      osc.connect(og).connect(dst);
      osc.start(t);
      osc.stop(t + (entering ? 0.44 : 0.24));
      return true;
    }

    // Zero-byte tactile detent tick for discrete timeline marker clicks & Alt+Arrow jumps.
    // Routed directly to sfxDuck || sfxBus || master (no slow-mo filter, no reverb send).
    function playTimelineDetent(opts = {}) {
      const reduced = opts.reducedMotion !== undefined
        ? Boolean(opts.reducedMotion)
        : (typeof deps.prefersReducedMotion !== "undefined" && Boolean(deps.prefersReducedMotion));
      if (reduced) return false;
      if (typeof testMode !== "undefined" && testMode) return false;
      if (outputMuted) return false;
      const a = ready();
      if (!a || a.state === "closed") return false;
      const nowMs = typeof performance !== "undefined" && typeof performance.now === "function"
        ? performance.now()
        : Date.now();
      if (nowMs - lastDetentMs < 60) return false;
      const dst = sfxDuck || sfxBus || master;
      if (!dst) return false;
      lastDetentMs = nowMs;
      const t = a.currentTime;
      const osc = a.createOscillator();
      osc.type = "sine";
      osc.frequency.setValueAtTime(1180, t);
      osc.frequency.exponentialRampToValueAtTime(640, t + 0.018);
      const g = a.createGain();
      g.gain.setValueAtTime(0.001, t);
      g.gain.exponentialRampToValueAtTime(0.04, t + 0.003);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.018);
      osc.connect(g).connect(dst);
      osc.start(t);
      osc.stop(t + 0.022);
      return true;
    }

    // Stereo position of a map x coordinate: the camera never rotates, so the left
    // of the map is the left of the screen. Kept under full width (0.6) so a fight
    // at the map edge is still heard in both ears. No x: centred.
    const PAN_WIDTH = 0.6;
    function panForX(x) {
      if (!Number.isFinite(x)) return 0;
      const mw = (spectatorCam && Number.isFinite(spectatorCam.mapW) && spectatorCam.mapW > 0)
        ? spectatorCam.mapW
        : ((typeof deps !== "undefined" && deps.mapData && Number.isFinite(deps.mapData.w ?? deps.mapData.width))
          ? (deps.mapData.w ?? deps.mapData.width)
          : (typeof MAP_W === "number" ? MAP_W : 64));
      const half = mw / 2;
      return Math.max(-1, Math.min(1, (x - half) / half)) * PAN_WIDTH;
    }

    function resolveY(yOrPos) {
      if (typeof yOrPos === "number" && Number.isFinite(yOrPos)) return yOrPos;
      if (yOrPos && typeof yOrPos === "object" && Number.isFinite(yOrPos.y)) return yOrPos.y;
      return undefined;
    }

    function resolvePos(xOrPos, yOrPos) {
      if (xOrPos && typeof xOrPos === "object") {
        const x = Number.isFinite(xOrPos.x) ? xOrPos.x : undefined;
        const y = Number.isFinite(xOrPos.y) ? xOrPos.y : undefined;
        return { x, y };
      }
      return {
        x: Number.isFinite(xOrPos) ? xOrPos : undefined,
        y: resolveY(yOrPos),
      };
    }

    // Solid obstacles that muffle sound in Human Drop-In mode (matches sim tile_blocks_vision:
    // concrete wall=1, thin cover=2, closed door=8; waist-high low cover=7 is transparent).
    function tileOcclusionWeight(t) {
      if (t === 1) return 1.0;
      if (t === 8) return 0.7;
      if (t === 2) return 0.5;
      return 0;
    }

    // Canonical single-pass symmetric grid DDA with chord-smoothed barrier segments (matches C engine).
    // Orders endpoints lexicographically so measureOcclusion(A,B) === measureOcclusion(B,A) in 1 pass.
    // Stops 0.35 m short of the lexicographically larger endpoint (skipping the start cell).
    function traceOcclusionPass(x0, y0, x1, y1, dist, tiles, mapW, mapH) {
      const maxT = dist - 0.35;
      const ux = (x1 - x0) / dist;
      const uy = (y1 - y0) / dist;

      let mx = Math.floor(x0);
      let my = Math.floor(y0);
      if (mx < 0 || mx >= mapW || my < 0 || my >= mapH) {
        return 3.0;
      }
      const stepX = ux > 1e-7 ? 1 : ux < -1e-7 ? -1 : 0;
      const stepY = uy > 1e-7 ? 1 : uy < -1e-7 ? -1 : 0;
      const deltaX = Math.abs(ux) > 1e-7 ? Math.abs(1 / ux) : 1e30;
      const deltaY = Math.abs(uy) > 1e-7 ? Math.abs(1 / uy) : 1e30;
      let sideX = stepX > 0 ? (mx + 1 - x0) * deltaX : stepX < 0 ? (x0 - mx) * deltaX : 1e30;
      let sideY = stepY > 0 ? (my + 1 - y0) * deltaY : stepY < 0 ? (y0 - my) * deltaY : 1e30;

      let occ = 0;
      let runActive = false;
      let runMax = 0;
      let runStartT = 0;
      let curT = 0;
      const maxSteps = 140;
      for (let s = 0; s < maxSteps; s++) {
        let nextT;
        if (sideX < sideY) {
          nextT = sideX;
          sideX += deltaX;
          mx += stepX;
        } else {
          nextT = sideY;
          sideY += deltaY;
          my += stepY;
        }
        if (nextT >= maxT) {
          break;
        }
        curT = nextT;
        if (mx < 0 || mx >= mapW || my < 0 || my >= mapH) {
          return 3.0;
        }
        const w = tileOcclusionWeight(tiles[my * mapW + mx]);
        if (w > 0) {
          if (!runActive) {
            runActive = true;
            runMax = w;
            runStartT = curT;
          } else if (w > runMax) {
            runMax = w;
          }
        } else if (runActive) {
          const runLen = Math.max(0, curT - runStartT);
          occ += runMax * (1 + 0.25 * Math.max(0, runLen - 1));
          if (occ >= 3.0) return 3.0;
          runActive = false;
          runMax = 0;
        }
      }
      if (runActive) {
        const runLen = Math.max(0, maxT - runStartT);
        occ += runMax * (1 + 0.25 * Math.max(0, runLen - 1));
      }
      return occ >= 3.0 ? 3.0 : occ;
    }

    function measureOcclusion(x0, y0, x1, y1, tiles, mapW, mapH) {
      if (!tiles || !tiles.length) return 0;
      const dist = Math.hypot(x1 - x0, y1 - y0);
      if (!(dist > 0.5)) return 0;
      if (x1 < x0 || (x1 === x0 && y1 < y0)) {
        return traceOcclusionPass(x1, y1, x0, y0, dist, tiles, mapW, mapH);
      }
      return traceOcclusionPass(x0, y0, x1, y1, dist, tiles, mapW, mapH);
    }

    // Drop-In listener spatialization:
    // - Distance attenuation: full volume within distRef (4 m), smooth falloff with distance.
    // - Panning: screen-aligned relative X offset (since 2D & 2.5D cameras never rotate)
    //   using true horizontal azimuth with a 6 m near-field ramp, capped at ±0.85.
    // - Wall occlusion: low-pass filter + attenuation when walls/doors/cover block LOS.
    const DROPIN_PAN_MAX = 0.85;
    const DROPIN_PAN_NEAR = 6;
    function computeSpatial(x, y, opts = {}) {
      if (!listener) {
        if (!spectatorCam) {
          if (opts.spatialOnly) {
            return { active: false, gain: 1, pan: 0, occluded: false, cutoffHz: 20000, dist: 0, occlusion: 0 };
          }
          return {
            active: false,
            gain: 1,
            pan: opts.pan ?? panForX(x),
            occluded: false,
            cutoffHz: 20000,
            dist: 0,
            occlusion: 0,
          };
        }
        if (!Number.isFinite(x)) {
          return { active: false, gain: 1, pan: opts.pan ?? 0, occluded: false, cutoffHz: 20000, dist: 0, occlusion: 0 };
        }
        // Camera-anchored spectator broadcast mix: centered on active viewport, gentle depth & occlusion.
        const sy = Number.isFinite(y) ? y : spectatorCam.y;
        const dx = x - spectatorCam.x;
        const dy = sy - spectatorCam.y;
        const dist = Math.hypot(dx, dy);
        const z = spectatorCam.zoom;
        const zNorm = Math.max(0, Math.min(1, (z - 1.0) / 1.5));
        const halfSpanX = Math.max(8, (spectatorCam.mapW * 0.5) / z);
        const width = 0.55 + 0.30 * zNorm;
        const pan = Math.max(-1, Math.min(1, dx / halfSpanX)) * width;
        const sqrtZ = Math.sqrt(z);
        const distRef = opts.distRef ?? (14 / sqrtZ);
        const distHalf = opts.distHalf ?? (30 / sqrtZ);
        const distMin = Math.max(0.58, opts.minGain ?? 0.58);
        const distGain = dist <= distRef
          ? 1
          : Math.max(distMin, 1 / (1 + Math.pow((dist - distRef) / distHalf, 1.1)));
        const rawOcc = opts.noOcc
          ? 0
          : measureOcclusion(spectatorCam.x, spectatorCam.y, x, sy, spectatorCam.tiles, spectatorCam.mapW, spectatorCam.mapH);
        const occ = Math.min(1.5, rawOcc);
        const occluded = occ > 0;
        const cutoffHz = occluded ? Math.round(1800 + 6200 * Math.exp(-1.65 * occ)) : 20000;
        const occGain = occluded ? Math.max(0.76, Math.exp(-0.18 * occ)) : 1;
        return {
          active: true,
          gain: distGain * occGain,
          pan,
          occluded,
          cutoffHz,
          dist,
          occlusion: occ,
        };
      }
      if (!Number.isFinite(x)) {
        return { active: false, gain: 1, pan: opts.pan ?? 0, occluded: false, cutoffHz: 20000, dist: 0, occlusion: 0 };
      }
      const sy = Number.isFinite(y) ? y : listener.y;
      const dx = x - listener.x;
      const dy = sy - listener.y;
      const dist = Math.hypot(dx, dy);
      const refDist = opts.distRef ?? 4;
      const halfDist = opts.distHalf ?? 12;
      const minGain = opts.minGain ?? 0.06;
      const distGain = dist <= refDist
        ? 1
        : Math.max(minGain, 1 / (1 + Math.pow((dist - refDist) / halfDist, 1.35)));
      const pan = dist < 0.25
        ? 0
        : Math.max(-1, Math.min(1, dx / Math.max(dist, DROPIN_PAN_NEAR))) * DROPIN_PAN_MAX;
      const occlusion = measureOcclusion(
        listener.x, listener.y, x, sy, listener.tiles, listener.mapW, listener.mapH
      );
      const occluded = occlusion > 0;
      const cutoffHz = occluded ? Math.round(420 + 2380 * Math.exp(-1.5 * occlusion)) : 20000;
      const occGain = occluded ? Math.max(0.45, Math.exp(-0.38 * occlusion)) : 1;
      return {
        active: true,
        gain: distGain * occGain,
        pan,
        occluded,
        cutoffHz,
        dist,
        occlusion,
      };
    }

    function worldSynthDest(a, x, y, opts = {}) {
      const sp = computeSpatial(x, y, opts);
      let dst = worldFilter || master;
      if (!sp.active) return dst;
      if (sp.pan && a.createStereoPanner) {
        const pan = a.createStereoPanner();
        pan.pan.value = sp.pan;
        pan.connect(dst);
        dst = pan;
      }
      if (sp.gain < 0.999) {
        const g = a.createGain();
        g.gain.value = sp.gain;
        g.connect(dst);
        dst = g;
      }
      if (sp.occluded) {
        const lp = a.createBiquadFilter();
        lp.type = "lowpass";
        lp.frequency.value = sp.cutoffHz;
        lp.Q.value = 0.7;
        lp.connect(dst);
        dst = lp;
      }
      return dst;
    }

    // Returns true when the recording handled the sound (played, or dropped
    // because MAX_VOICES copies are already ringing); false means "use the synth".
    function playSample(name, opts = {}) {
      const a = ready();
      const buf = a && samples.get(name);
      if (!buf) return false;
      const voices = activeVoices.get(name) || 0;
      if (voices >= MAX_VOICES) return true;
      const sp = computeSpatial(opts.x, opts.y, opts);
      const src = a.createBufferSource();
      src.buffer = buf;
      const jitter = opts.jitter ?? 0.04;  // small pitch spread so repeats do not sound cloned
      const baseRate = (opts.rate || 1) * (1 + (Math.random() * 2 - 1) * jitter);
      src.playbackRate.value = effectiveAudioRate(baseRate, opts);
      const g = a.createGain();
      g.gain.value = (SAMPLE_GAIN[name] ?? 0.4) * (opts.gain ?? 1) * sp.gain;
      let node = src.connect(g);
      const hasDistLp = Number.isFinite(opts.lowpassHz) && opts.lowpassHz > 0;
      const lpCutoff = sp.occluded && hasDistLp
        ? Math.min(sp.cutoffHz, opts.lowpassHz)
        : sp.occluded
          ? sp.cutoffHz
          : hasDistLp
            ? opts.lowpassHz
            : 0;
      if (lpCutoff > 0 && a.createBiquadFilter) {
        const lp = a.createBiquadFilter();
        lp.type = "lowpass";
        lp.frequency.value = lpCutoff;
        lp.Q.value = opts.lowpassQ ?? 0.7;
        node = node.connect(lp);
      }
      if (sp.pan && a.createStereoPanner) {
        const pan = a.createStereoPanner();
        pan.pan.value = sp.pan;
        node = node.connect(pan);
      }
      // opts.out: player-only cues (dry click, own weapon draw) go straight to `master`,
      // bypassing the bus compressor and the flash-blind `worldFilter`.
      // Dry path connects FIRST so downstream[0] stays identical for graph-walk assertions.
      node.connect(opts.out || sampleOut(a));
      const wet = computeReverbWet(name, opts);
      if (wet > 0) {
        const revIn = ensureReverb(a);
        if (revIn) {
          const wetG = a.createGain();
          wetG.gain.value = wet;
          node.connect(wetG);
          wetG.connect(revIn);
        }
      }
      activeVoices.set(name, voices + 1);
      src.onended = () => activeVoices.set(name, Math.max(0, (activeVoices.get(name) || 1) - 1));
      src.start(a.currentTime + (opts.delay || 0));
      return true;
    }

    // ---- Rotating weapon takes & distant-shot processing (#94.5) ----
    const WEAPON_TAKES = [
      ["shotgun", "shotgun_2", "shotgun_3"],
      ["carbine", "carbine_2", "carbine_3"],
      ["dmr", "dmr_2", "dmr_3"],
      ["pistol", "pistol_2", "pistol_3"],
    ];
    const lastWeaponTake = ["", "", "", ""];
    const weaponBag = [[], [], [], []];

    function pickWeaponSample(w) {
      const takes = WEAPON_TAKES[w] || WEAPON_TAKES[1];
      const loaded = takes.filter((n) => samples.has(n));
      if (loaded.length === 0) return null;
      if (loaded.length === 1) {
        lastWeaponTake[w] = loaded[0];
        return loaded[0];
      }
      let bag = weaponBag[w].filter((n) => samples.has(n));
      if (bag.length === 0) {
        bag = loaded.slice();
        for (let i = bag.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          const tmp = bag[i];
          bag[i] = bag[j];
          bag[j] = tmp;
        }
        if (bag[bag.length - 1] === lastWeaponTake[w]) {
          const tmp = bag[bag.length - 1];
          bag[bag.length - 1] = bag[0];
          bag[0] = tmp;
        }
      }
      const chosen = bag.pop();
      weaponBag[w] = bag;
      lastWeaponTake[w] = chosen;
      return chosen;
    }

    const DISTANT_SHOT_NEAR = 14;       // tiles/m: full close-range shot within 14 m
    const DISTANT_SHOT_FAR = 42;        // tiles/m: max distant muffling and lag at >= 42 m
    const DISTANT_LP_NEAR_HZ = 5200;    // gentle low-pass roll-off just past near radius
    const DISTANT_LP_FAR_HZ = 1100;     // duller low-pass ceiling for far shots
    const DISTANT_MAX_DELAY_S = 0.085;  // slight propagation lag (~85 ms at max distance)
    const DISTANT_MIN_GAIN = 0.62;      // distant shots stay audible in spectator mix (~-4 dB)

    let explicitActionFocus = null;  // { x, y } from followed operator / setActionFocus
    let actionFocus = null;          // { x, y } tracked smoothly from active engagement
    let focusTick = null;

    function setActionFocus(x, y) {
      if (Number.isFinite(x) && Number.isFinite(y)) {
        explicitActionFocus = { x, y };
      } else {
        explicitActionFocus = null;
      }
    }

    function getActionFocus() {
      return listener || explicitActionFocus || actionFocus;
    }

    function updateActionFocus(frame, overridePos) {
      if (overridePos && Number.isFinite(overridePos.x) && Number.isFinite(overridePos.y)) {
        explicitActionFocus = { x: overridePos.x, y: overridePos.y };
        return;
      }
      if (overridePos === null) {
        explicitActionFocus = null;
      }
      if (!frame) return;
      const tick = frame.tick || 0;
      const reset = focusTick === null || tick < focusTick || tick - focusTick > 20;
      focusTick = tick;
      const agents = frame.agents || [];
      const blues = [];
      const reds = [];
      for (let i = 0; i < agents.length; i++) {
        const ag = agents[i];
        if (!ag || ag.alive === false || !Number.isFinite(ag.x) || !Number.isFinite(ag.y)) continue;
        if (ag.team === 1) blues.push(ag);
        else reds.push(ag);
      }
      let tx = null;
      let ty = null;
      if (blues.length && reds.length) {
        let bestD2 = Infinity;
        for (let i = 0; i < blues.length; i++) {
          for (let j = 0; j < reds.length; j++) {
            const dx = blues[i].x - reds[j].x;
            const dy = blues[i].y - reds[j].y;
            const d2 = dx * dx + dy * dy;
            if (d2 < bestD2) {
              bestD2 = d2;
              tx = (blues[i].x + reds[j].x) * 0.5;
              ty = (blues[i].y + reds[j].y) * 0.5;
            }
          }
        }
      } else if (blues.length || reds.length) {
        const all = blues.length ? blues : reds;
        let sx = 0;
        let sy = 0;
        for (let i = 0; i < all.length; i++) { sx += all[i].x; sy += all[i].y; }
        tx = sx / all.length;
        ty = sy / all.length;
      } else if (frame.armed_site === 1 && Array.isArray(frame.site_a)) {
        tx = frame.site_a[0]; ty = frame.site_a[1];
      } else if (frame.armed_site === 2 && Array.isArray(frame.site_b)) {
        tx = frame.site_b[0]; ty = frame.site_b[1];
      }
      if (tx === null || ty === null) return;
      if (!actionFocus || reset) {
        actionFocus = { x: tx, y: ty };
      } else {
        const alpha = 0.18;
        actionFocus = {
          x: actionFocus.x + (tx - actionFocus.x) * alpha,
          y: actionFocus.y + (ty - actionFocus.y) * alpha,
        };
      }
    }

    function distantShotParams(x, y) {
      const ref = listener || spectatorCam || explicitActionFocus || actionFocus;
      if (!ref || !Number.isFinite(x) || !Number.isFinite(y)) {
        return { distant: false, far: 0, delay: 0, gain: 1, lowpassHz: 0 };
      }
      const dist = Math.hypot(x - ref.x, y - ref.y);
      if (dist <= DISTANT_SHOT_NEAR) {
        return { distant: false, far: 0, delay: 0, gain: 1, lowpassHz: 0 };
      }
      const far = Math.min(1, (dist - DISTANT_SHOT_NEAR) / (DISTANT_SHOT_FAR - DISTANT_SHOT_NEAR));
      const lowpassHz = Math.round(DISTANT_LP_NEAR_HZ * Math.pow(DISTANT_LP_FAR_HZ / DISTANT_LP_NEAR_HZ, far));
      const delay = +(far * DISTANT_MAX_DELAY_S).toFixed(4);
      const gain = +(1 - (1 - DISTANT_MIN_GAIN) * far).toFixed(3);
      return { distant: true, far, delay, gain, lowpassHz };
    }

    function playShot(weapon, isBlue, x, yOrPos) {
      if (!ready()) return;
      const y = resolveY(yOrPos);
      if (weapon === 4) return;  // the Knife: its slash is a tracer (playKnifeSwing), never a gunshot
      const w = (weapon === 0 || weapon === 2 || weapon === 3) ? weapon : 1;
      const nowMs = performance.now();
      const minGap = w === 0 ? 75 : w === 2 ? 70 : w === 3 ? 60 : 48;
      const sp = computeSpatial(x, y);
      const isOwnShot = Boolean(listener) && sp.active && sp.dist < 1.5;
      const shotTimes = isOwnShot ? lastOwnShotMs : lastShotMs;
      if (nowMs - shotTimes[w] < minGap) return;
      shotTimes[w] = nowMs;
      const d = distantShotParams(x, y);
      duckRoomTone(d.distant ? ROOM_TONE_DUCK_SHOT_FAR : ROOM_TONE_DUCK_SHOT, ROOM_TONE_HOLD_SHOT_MS);
      // Panned by where the shooter stands; without a position, slightly by team.
      const fallbackPan = Number.isFinite(x) ? undefined : (isBlue ? -0.15 : 0.15);
      const take = pickWeaponSample(w);
      const sampleOpts = { x, y, pan: fallbackPan, jitter: 0.025, delay: d.delay };
      if (!listener && spectatorCam) {
        // Camera-coupled spectator mix owns gain/LP/pan; keep lag delay and bloom far reverb only.
        sampleOpts.reverbWet = 0.22 + 0.26 * d.far;
      } else {
        if (!sp.active) sampleOpts.gain = d.gain;
        if (d.lowpassHz > 0) sampleOpts.lowpassHz = d.lowpassHz;
      }
      if (take && playSample(take, sampleOpts)) return;
      const a = ready();
      if (!a || !noiseBuf) return;
      const t = a.currentTime + d.delay;
      let dst = worldSynthDest(a, x, y, { pan: fallbackPan });
      if (d.distant && a.createBiquadFilter && (listener || !spectatorCam)) {
        const distLp = a.createBiquadFilter();
        distLp.type = "lowpass";
        distLp.frequency.value = d.lowpassHz;
        if (!sp.active) {
          const distG = a.createGain();
          distG.gain.value = d.gain;
          distLp.connect(distG).connect(dst);
        } else {
          distLp.connect(dst);
        }
        dst = distLp;
      }

      if (w === 0) {
        // SHOTGUN: Deep booming blast + wide shell-burst transient
        const src = a.createBufferSource();
        src.buffer = noiseBuf;
        const lp = a.createBiquadFilter();
        lp.type = "lowpass";
        lp.frequency.setValueAtTime(1150, t);
        lp.frequency.exponentialRampToValueAtTime(240, t + 0.14);
        const g = a.createGain();
        g.gain.setValueAtTime(0.14, t);
        g.gain.exponentialRampToValueAtTime(0.001, t + 0.16);
        src.connect(lp).connect(g).connect(dst);
        src.start(t);
        src.stop(t + 0.17);

        const osc = a.createOscillator();
        osc.type = "sine";
        osc.frequency.setValueAtTime(isBlue ? 132 : 118, t);
        osc.frequency.exponentialRampToValueAtTime(30, t + 0.13);
        const og = a.createGain();
        og.gain.setValueAtTime(0.145, t);
        og.gain.exponentialRampToValueAtTime(0.001, t + 0.15);
        osc.connect(og).connect(dst);
        osc.start(t);
        osc.stop(t + 0.16);
      } else if (w === 2) {
        // DMR: Sharp supersonic rifle snap + high-velocity whip crack
        const src = a.createBufferSource();
        src.buffer = noiseBuf;
        const hp = a.createBiquadFilter();
        hp.type = "bandpass";
        hp.frequency.setValueAtTime(isBlue ? 3600 : 3200, t);
        hp.Q.value = 1.1;
        const g = a.createGain();
        g.gain.setValueAtTime(0.11, t);
        g.gain.exponentialRampToValueAtTime(0.001, t + 0.055);
        src.connect(hp).connect(g).connect(dst);
        src.start(t);
        src.stop(t + 0.06);

        const whip = a.createOscillator();
        whip.type = "sawtooth";
        whip.frequency.setValueAtTime(isBlue ? 2450 : 2150, t);
        whip.frequency.exponentialRampToValueAtTime(620, t + 0.085);
        const wbp = a.createBiquadFilter();
        wbp.type = "bandpass";
        wbp.frequency.value = 1900;
        wbp.Q.value = 2.0;
        const wg = a.createGain();
        wg.gain.setValueAtTime(0.055, t);
        wg.gain.exponentialRampToValueAtTime(0.001, t + 0.09);
        whip.connect(wbp).connect(wg).connect(dst);
        whip.start(t);
        whip.stop(t + 0.095);

        const punch = a.createOscillator();
        punch.type = "triangle";
        punch.frequency.setValueAtTime(160, t);
        punch.frequency.exponentialRampToValueAtTime(42, t + 0.075);
        const pg = a.createGain();
        pg.gain.setValueAtTime(0.085, t);
        pg.gain.exponentialRampToValueAtTime(0.001, t + 0.08);
        punch.connect(pg).connect(dst);
        punch.start(t);
        punch.stop(t + 0.085);
      } else if (w === 3) {
        // PISTOL: short, bright 9 mm snap with a small body thump (lighter than the carbine)
        const src = a.createBufferSource();
        src.buffer = noiseBuf;
        const bp = a.createBiquadFilter();
        bp.type = "bandpass";
        bp.frequency.setValueAtTime(isBlue ? 2900 : 2600, t);
        bp.Q.value = 1.6;
        const g = a.createGain();
        g.gain.setValueAtTime(0.07, t);
        g.gain.exponentialRampToValueAtTime(0.001, t + 0.04);
        src.connect(bp).connect(g).connect(dst);
        src.start(t);
        src.stop(t + 0.045);

        const osc = a.createOscillator();
        osc.type = "triangle";
        osc.frequency.setValueAtTime(isBlue ? 240 : 215, t);
        osc.frequency.exponentialRampToValueAtTime(70, t + 0.035);
        const og = a.createGain();
        og.gain.setValueAtTime(0.05, t);
        og.gain.exponentialRampToValueAtTime(0.001, t + 0.04);
        osc.connect(og).connect(dst);
        osc.start(t);
        osc.stop(t + 0.045);
      } else {
        // CARBINE: Crisp tight tactical crack
        const src = a.createBufferSource();
        src.buffer = noiseBuf;
        const bp = a.createBiquadFilter();
        bp.type = "bandpass";
        bp.frequency.setValueAtTime(isBlue ? 2150 : 1800, t);
        bp.Q.value = 1.4;
        const g = a.createGain();
        g.gain.setValueAtTime(0.085, t);
        g.gain.exponentialRampToValueAtTime(0.001, t + 0.052);
        src.connect(bp).connect(g).connect(dst);
        src.start(t);
        src.stop(t + 0.058);

        const osc = a.createOscillator();
        osc.type = "triangle";
        osc.frequency.setValueAtTime(isBlue ? 195 : 165, t);
        osc.frequency.exponentialRampToValueAtTime(50, t + 0.048);
        const og = a.createGain();
        og.gain.setValueAtTime(0.068, t);
        og.gain.exponentialRampToValueAtTime(0.001, t + 0.052);
        osc.connect(og).connect(dst);
        osc.start(t);
        osc.stop(t + 0.056);
      }
    }

    // The carbine, the DMR and the pistol swap a box magazine (the pistol reuses the
    // carbine recording sped up 1.25x: a smaller, quicker mag). Weapon 0, the Breacher's
    // pump shotgun, is loaded shell by shell instead: see trackShotgunReloads. The
    // Knife (weapon 4) never reloads.
    function playReload(weapon, x, yOrPos) {
      if (weapon === 0 || weapon === 4 || !ready()) return;
      const y = resolveY(yOrPos);
      const nowMs = performance.now();
      if (nowMs - lastReloadMs < 130) return;
      lastReloadMs = nowMs;
      if (playSample("reload", { x, y, rate: weapon === 3 ? 1.25 : 1 })) return;
      const a = ready();
      if (!a) return;
      const t = a.currentTime;
      const dst = worldSynthDest(a, x, y);
      // Metallic mag release click + latch snap
      const freqs = [1850, 2780];
      const offsets = [0, 0.068];
      for (let i = 0; i < 2; i++) {
        const osc = a.createOscillator();
        osc.type = "triangle";
        osc.frequency.setValueAtTime(freqs[i], t + offsets[i]);
        osc.frequency.exponentialRampToValueAtTime(freqs[i] * 0.55, t + offsets[i] + 0.028);
        const g = a.createGain();
        g.gain.setValueAtTime(0.055, t + offsets[i]);
        g.gain.exponentialRampToValueAtTime(0.001, t + offsets[i] + 0.032);
        osc.connect(g).connect(dst);
        osc.start(t + offsets[i]);
        osc.stop(t + offsets[i] + 0.036);
      }
    }

    function playRicochet(x, yOrPos) {
      if (!ready()) return;
      const y = resolveY(yOrPos);
      const nowMs = performance.now();
      if (nowMs - lastRicochetMs < 80) return;
      lastRicochetMs = nowMs;
      if (playSample("ricochet", { x, y })) return;
      const a = ready();
      if (!a) return;
      const t = a.currentTime;
      const dst = worldSynthDest(a, x, y);
      // Sharp concrete ricochet ping
      const osc = a.createOscillator();
      osc.type = "sine";
      osc.frequency.setValueAtTime(3050 + Math.random() * 450, t);
      osc.frequency.exponentialRampToValueAtTime(1180, t + 0.15);
      const g = a.createGain();
      g.gain.setValueAtTime(0.055, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.16);
      osc.connect(g).connect(dst);
      osc.start(t);
      osc.stop(t + 0.17);
    }

    function playFlankHit(x, yOrPos) {
      const y = resolveY(yOrPos);
      if (playSample("bullet_impact", { x, y })) return;
      const a = ready();
      if (!a) return;
      const t = a.currentTime;
      const dst = worldSynthDest(a, x, y);
      const osc = a.createOscillator();
      osc.type = "sine";
      osc.frequency.setValueAtTime(860, t);
      osc.frequency.setValueAtTime(1290, t + 0.045);
      const g = a.createGain();
      g.gain.setValueAtTime(0.08, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.14);
      osc.connect(g).connect(dst);
      osc.start(t);
      osc.stop(t + 0.15);
    }

    function playSmoke(x, yOrPos) {
      const y = resolveY(yOrPos);
      if (playSample("smoke_grenade", { x, y })) return;
      const a = ready();
      if (!a || !noiseBuf) return;
      const t = a.currentTime;
      const dst = worldSynthDest(a, x, y);
      const src = a.createBufferSource();
      src.buffer = noiseBuf;
      const bp = a.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.setValueAtTime(950, t);
      bp.frequency.exponentialRampToValueAtTime(2400, t + 0.35);
      bp.Q.value = 0.8;
      const g = a.createGain();
      g.gain.setValueAtTime(0.001, t);
      g.gain.linearRampToValueAtTime(0.07, t + 0.05);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.42);
      src.connect(bp).connect(g).connect(dst);
      src.start(t);
      src.stop(t + 0.44);
    }

    function playPing() {
      if (playSample("ping")) return;
      const a = ready();
      if (!a) return;
      const t = a.currentTime;
      const osc = a.createOscillator();
      osc.type = "sine";
      osc.frequency.setValueAtTime(1180, t);
      osc.frequency.exponentialRampToValueAtTime(1520, t + 0.09);
      const g = a.createGain();
      g.gain.setValueAtTime(0.06, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.24);
      osc.connect(g).connect(worldFilter || master);
      osc.start(t);
      osc.stop(t + 0.26);
    }

    // `pitch` (optional) plays the beep at an exact pitch ratio: the armed and
    // defused cues are short runs of the charge's own beep, rising or falling.
    function playBombBeep(urgent, delay = 0, pitch = 0, pos = null, opts = null) {
      const rate = pitch || (urgent ? 1.12 : 1);
      const p = pos ? resolvePos(pos) : { x: undefined, y: undefined };
      const extraGain = (opts && Number.isFinite(opts.gain)) ? opts.gain : 1;
      const noOcc = Boolean(opts && opts.noOcc);
      const sOpts = { rate, jitter: urgent || pitch ? 0 : 0.03, delay, x: p.x, y: p.y, spatialOnly: true, gain: extraGain, noOcc };
      if (playSample("bomb_beep", sOpts)) return;
      const a = ready();
      if (!a) return;
      const t = a.currentTime + delay;
      const dst = worldSynthDest(a, p.x, p.y, { spatialOnly: true, noOcc });
      const osc = a.createOscillator();
      osc.type = "square";
      osc.frequency.setValueAtTime(pitch ? 1380 * pitch : urgent ? 1760 : 1380, t);
      const g = a.createGain();
      g.gain.setValueAtTime(0.032 * extraGain, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.065);
      osc.connect(g).connect(dst);
      osc.start(t);
      osc.stop(t + 0.07);
    }

    function playRoundStinger(winner, delay = 0, perspectiveTeam = 1) {
      const outcome = (winner !== 0 && winner !== 1)
        ? "draw"
        : (winner === perspectiveTeam ? "win" : "loss");
      const sampleName = outcome === "win" ? "round_win" : outcome === "loss" ? "round_loss" : "round_draw";
      if (playSample(sampleName, { jitter: 0, delay })) return;
      const a = ready();
      if (!a) return;
      const t = a.currentTime + delay;
      const notes = outcome === "win"
        ? [523.25, 659.25, 783.99]
        : outcome === "loss"
          ? [392.0, 349.23, 293.66]
          : [440, 440];
      notes.forEach((freq, idx) => {
        const osc = a.createOscillator();
        osc.type = "triangle";
        osc.frequency.setValueAtTime(freq, t + idx * 0.09);
        const g = a.createGain();
        g.gain.setValueAtTime(0.065, t + idx * 0.09);
        g.gain.exponentialRampToValueAtTime(0.001, t + idx * 0.09 + 0.28);
        osc.connect(g).connect(sfxDuck || master);
        osc.start(t + idx * 0.09);
        osc.stop(t + idx * 0.09 + 0.3);
      });
    }

    let lastRoundStartMs = 0;
    function playRoundStart() {
      if (!ready()) return false;
      const nowMs = performance.now();
      if (nowMs - lastRoundStartMs < 500) return false;
      lastRoundStartMs = nowMs;
      if (playSample("round_start", { jitter: 0 })) return true;
      const a = ready();
      if (!a) return false;
      const t = a.currentTime;
      const notes = [587.33, 880.0];
      for (let i = 0; i < notes.length; i++) {
        const osc = a.createOscillator();
        osc.type = "triangle";
        osc.frequency.setValueAtTime(notes[i], t + i * 0.08);
        const g = a.createGain();
        g.gain.setValueAtTime(0.055, t + i * 0.08);
        g.gain.exponentialRampToValueAtTime(0.001, t + i * 0.08 + 0.16);
        osc.connect(g).connect(sfxDuck || master);
        osc.start(t + i * 0.08);
        osc.stop(t + i * 0.08 + 0.18);
      }
      return true;
    }

    // ---- Broadcast Moment Stingers (t1 subtle, t2 bold, t3 stadium fanfare + crowd swell) ----
    let lastMomentStingerMs = 0;
    let crowdNoiseBuf = null;
    function getCrowdNoiseBuffer(a) {
      if (crowdNoiseBuf) return crowdNoiseBuf;
      const sr = a.sampleRate || 44100;
      const len = Math.floor(sr * 2.2);
      const buf = a.createBuffer(1, len, sr);
      const ch = buf.getChannelData(0);
      // Warm pink-ish procedural noise (Paul Kellet 3-pole approximation) for organic crowd roar
      let b0 = 0;
      let b1 = 0;
      let b2 = 0;
      for (let i = 0; i < len; i++) {
        const white = Math.random() * 2 - 1;
        b0 = 0.997 * b0 + white * 0.029;
        b1 = 0.985 * b1 + white * 0.032;
        b2 = 0.950 * b2 + white * 0.048;
        ch[i] = Math.max(-1, Math.min(1, (b0 + b1 + b2 + white * 0.04) * 1.4));
      }
      crowdNoiseBuf = buf;
      return buf;
    }

    function playMomentStinger(tier = 1, opts = {}) {
      const a = ready();
      if (!a) return false;
      const lvl = tier === 3 ? 3 : tier === 2 ? 2 : 1;
      const upgraded = Boolean(opts && opts.upgraded);
      const nowMs = performance.now();
      if (!upgraded && nowMs - lastMomentStingerMs < 180) return false;
      lastMomentStingerMs = nowMs;
      const t = a.currentTime;
      const stingerDst = sfxDuck || sfxBus || master;

      if (lvl === 1) {
        // Tier 1: crisp subtle two-note tactical accent
        const notes = upgraded ? [659.25, 987.77] : [587.33, 880.0];
        for (let i = 0; i < notes.length; i++) {
          const osc = a.createOscillator();
          osc.type = i === 0 ? "sine" : "triangle";
          osc.frequency.setValueAtTime(notes[i], t + i * 0.065);
          const g = a.createGain();
          g.gain.setValueAtTime(0.042, t + i * 0.065);
          g.gain.exponentialRampToValueAtTime(0.001, t + i * 0.065 + 0.19);
          osc.connect(g).connect(stingerDst);
          osc.start(t + i * 0.065);
          osc.stop(t + i * 0.065 + 0.21);
        }
        return true;
      }

      if (lvl === 2) {
        // Tier 2: bold esports brass/chord stab + tight sub thump + shimmer
        duckRoomTone(ROOM_TONE_DUCK_SHOT, 600);
        const sub = a.createOscillator();
        sub.type = "sine";
        sub.frequency.setValueAtTime(118, t);
        sub.frequency.exponentialRampToValueAtTime(52, t + 0.17);
        const sg = a.createGain();
        sg.gain.setValueAtTime(0.11, t);
        sg.gain.exponentialRampToValueAtTime(0.001, t + 0.2);
        sub.connect(sg).connect(stingerDst);
        sub.start(t);
        sub.stop(t + 0.22);

        const filt = a.createBiquadFilter();
        filt.type = "lowpass";
        filt.frequency.setValueAtTime(950, t);
        filt.frequency.exponentialRampToValueAtTime(2800, t + 0.07);
        filt.frequency.exponentialRampToValueAtTime(1100, t + 0.45);
        filt.Q.value = 1.2;
        filt.connect(stingerDst);

        const chord = upgraded ? [329.63, 493.88, 659.25] : [293.66, 440.0, 587.33];
        for (let i = 0; i < chord.length; i++) {
          const osc = a.createOscillator();
          osc.type = i === 0 ? "sawtooth" : "triangle";
          osc.frequency.setValueAtTime(chord[i], t);
          const g = a.createGain();
          g.gain.setValueAtTime(0.001, t);
          g.gain.linearRampToValueAtTime(0.042, t + 0.035);
          g.gain.exponentialRampToValueAtTime(0.001, t + 0.48);
          osc.connect(g).connect(filt);
          osc.start(t);
          osc.stop(t + 0.5);
        }

        const ping = a.createOscillator();
        ping.type = "sine";
        ping.frequency.setValueAtTime(upgraded ? 1318.5 : 1174.66, t + 0.06);
        const pg = a.createGain();
        pg.gain.setValueAtTime(0.036, t + 0.06);
        pg.gain.exponentialRampToValueAtTime(0.001, t + 0.42);
        ping.connect(pg).connect(stingerDst);
        ping.start(t + 0.06);
        ping.stop(t + 0.44);
        return true;
      }

      // Tier 3: legendary stadium fanfare + sub impact + procedural crowd swell
      duckRoomTone(ROOM_TONE_DUCK_HEAVY, 1500);
      const sub = a.createOscillator();
      sub.type = "sine";
      sub.frequency.setValueAtTime(98, t);
      sub.frequency.exponentialRampToValueAtTime(36, t + 0.34);
      const sg = a.createGain();
      sg.gain.setValueAtTime(0.15, t);
      sg.gain.exponentialRampToValueAtTime(0.001, t + 0.42);
      sub.connect(sg).connect(stingerDst);
      sub.start(t);
      sub.stop(t + 0.45);

      const brassFilt = a.createBiquadFilter();
      brassFilt.type = "lowpass";
      brassFilt.frequency.setValueAtTime(1100, t);
      brassFilt.frequency.exponentialRampToValueAtTime(3600, t + 0.18);
      brassFilt.frequency.exponentialRampToValueAtTime(1400, t + 1.15);
      brassFilt.Q.value = 1.1;
      brassFilt.connect(stingerDst);

      const step1 = [293.66, 440.0, 587.33]; // D4-A4-D5
      const step2 = [329.63, 493.88, 659.25, 880.0]; // E4-B4-E5-A5 lift
      for (let i = 0; i < step1.length; i++) {
        const osc = a.createOscillator();
        osc.type = i === 0 ? "sawtooth" : "triangle";
        osc.frequency.setValueAtTime(step1[i], t);
        const g = a.createGain();
        g.gain.setValueAtTime(0.001, t);
        g.gain.linearRampToValueAtTime(0.044, t + 0.04);
        g.gain.exponentialRampToValueAtTime(0.001, t + 0.36);
        osc.connect(g).connect(brassFilt);
        osc.start(t);
        osc.stop(t + 0.38);
      }
      for (let i = 0; i < step2.length; i++) {
        const osc = a.createOscillator();
        osc.type = i % 2 === 0 ? "sawtooth" : "triangle";
        osc.frequency.setValueAtTime(step2[i], t + 0.17);
        const g = a.createGain();
        g.gain.setValueAtTime(0.001, t + 0.17);
        g.gain.linearRampToValueAtTime(0.042, t + 0.23);
        g.gain.exponentialRampToValueAtTime(0.001, t + 1.15);
        osc.connect(g).connect(brassFilt);
        osc.start(t + 0.17);
        osc.stop(t + 1.18);
      }

      // Procedural stadium crowd swell (dual formant bandpass-filtered pink noise)
      const cBuf = getCrowdNoiseBuffer(a);
      const bands = [
        { freq: 540, endFreq: 760, q: 1.1, peak: 0.075 },
        { freq: 1220, endFreq: 1680, q: 1.4, peak: 0.055 },
      ];
      for (let b = 0; b < bands.length; b++) {
        const bd = bands[b];
        const src = a.createBufferSource();
        src.buffer = cBuf;
        const bp = a.createBiquadFilter();
        bp.type = "bandpass";
        bp.frequency.setValueAtTime(bd.freq, t + 0.04);
        bp.frequency.exponentialRampToValueAtTime(bd.endFreq, t + 0.65);
        bp.frequency.exponentialRampToValueAtTime(bd.freq * 0.85, t + 2.05);
        bp.Q.value = bd.q;
        const cg = a.createGain();
        cg.gain.setValueAtTime(0.001, t + 0.04);
        cg.gain.linearRampToValueAtTime(bd.peak, t + 0.48);
        cg.gain.setValueAtTime(bd.peak * 0.92, t + 0.85);
        cg.gain.exponentialRampToValueAtTime(0.001, t + 2.1);
        src.connect(bp).connect(cg).connect(stingerDst);
        src.start(t + 0.04);
        src.stop(t + 2.15);
      }
      return true;
    }

    function sitePosForFrame(frame, siteNum) {
      const s = siteNum === 1 ? frame && frame.site_a : siteNum === 2 ? frame && frame.site_b : null;
      if (Array.isArray(s) && Number.isFinite(s[0]) && Number.isFinite(s[1])) {
        return { x: s[0], y: s[1] };
      }
      return null;
    }

    // While a site is being armed, key presses at uneven gaps: someone typing the timer.
    // Tracked per site: the sim never lowers a site's progress, so a half-armed
    // site A must not mask arming that starts from zero on site B.
    const lastPlantProg = [0, 0];
    let plantTick = null;
    let nextKeyMs = 0;
    function maybePlantKeys(frame) {
      if (!frame || frame.done || frame.paused) return;
      const tick = frame.tick || 0;
      const prog = [frame.site_a_prog || 0, frame.site_b_prog || 0];
      const wasReset = plantTick === null || tick < plantTick || tick - plantTick > 20;
      if (wasReset) {
        // Joining mid-round, wrapping, or scrubbing: seed progress silently without fake key bursts.
        lastPlantProg[0] = prog[0];
        lastPlantProg[1] = prog[1];
        plantTick = tick;
        return;
      }
      if (tick === plantTick) return;
      plantTick = tick;
      const risingA = prog[0] > lastPlantProg[0] + 1e-4;
      const risingB = prog[1] > lastPlantProg[1] + 1e-4;
      const rising = risingA || risingB;
      lastPlantProg[0] = prog[0];
      lastPlantProg[1] = prog[1];
      if (!rising || frame.armed_site) return;
      const nowMs = performance.now();
      if (nowMs < nextKeyMs) return;
      const pos = sitePosForFrame(frame, risingA ? 1 : 2);
      const presses = 1 + Math.floor(Math.random() * 3);
      let delay = 0;
      for (let i = 0; i < presses; i++) {
        playBombBeep(false, delay, 0, pos);
        delay += 0.07 + Math.random() * 0.16;
      }
      nextKeyMs = nowMs + delay * 1000 + 120 + Math.random() * 380;
    }

    const LEGACY_FUSE_TICKS = 240;
    function resolveFuseTotalTicks(frame) {
      if (frame && Number.isFinite(frame.plant_fuse_ticks) && frame.plant_fuse_ticks > 0) {
        return frame.plant_fuse_ticks;
      }
      // Frames without plant_fuse_ticks were recorded before the 22s/9s rule (#115)
      // and ran on the legacy 240-tick fuse; live & new recorded frames always emit it.
      return LEGACY_FUSE_TICKS;
    }

    function maybeFuseBeep(frame, opts) {
      if (!frame || frame.done || frame.paused) return;
      if (!(opts && opts.plantKeys === false)) maybePlantKeys(frame);
      if (!frame.armed_site) return;
      const rem = frame.fuse_remaining || 0;
      const total = resolveFuseTotalTicks(frame);
      const frac = total > 0 ? rem / total : 0;
      const urgent = frac <= 0.25;
      const cadence = urgent ? 5 : frac <= 0.5 ? 10 : 18;
      if (frame.tick !== lastBeepTick && frame.tick % cadence === 0) {
        lastBeepTick = frame.tick;
        const urgencyGain = urgent ? 1.35 : frac <= 0.5 ? 1.15 : 1.0;
        playBombBeep(urgent, 0, 0, sitePosForFrame(frame, frame.armed_site), { gain: urgencyGain, noOcc: !listener });
      }
    }

    function playDink(x, yOrPos) {
      if (!ready()) return;
      const y = resolveY(yOrPos);
      const nowMs = performance.now();
      if (nowMs - lastDinkMs < 75) return;
      lastDinkMs = nowMs;
      if (playSample("helmet_dink", { x, y })) return;
      const a = ready();
      if (!a) return;
      const t = a.currentTime;
      const dst = worldSynthDest(a, x, y);
      // Crisp metallic helmet clang (inharmonic steel partials + sharp transient)
      const partials = [2680, 4120, 5650];
      const gains = [0.095, 0.062, 0.032];
      for (let i = 0; i < partials.length; i++) {
        const osc = a.createOscillator();
        osc.type = i === 0 ? "triangle" : "sine";
        osc.frequency.setValueAtTime(partials[i] * (0.97 + Math.random() * 0.06), t);
        osc.frequency.exponentialRampToValueAtTime(partials[i] * 0.84, t + 0.16);
        const g = a.createGain();
        g.gain.setValueAtTime(gains[i], t);
        g.gain.exponentialRampToValueAtTime(0.0008, t + 0.17);
        osc.connect(g).connect(dst);
        osc.start(t);
        osc.stop(t + 0.18);
      }
    }

    function playDoorBreach(x, yOrPos) {
      if (!ready()) return;
      const y = resolveY(yOrPos);
      const nowMs = performance.now();
      if (nowMs - lastBreachMs < 90) return;
      lastBreachMs = nowMs;
      duckRoomTone(ROOM_TONE_DUCK_HEAVY, ROOM_TONE_HOLD_HEAVY_MS);
      if (playSample("door_breach", { x, y })) return;
      const a = ready();
      if (!a || !noiseBuf) return;
      const t = a.currentTime;
      const dst = worldSynthDest(a, x, y);
      // Deep hollow wooden thud
      const osc = a.createOscillator();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(148, t);
      osc.frequency.exponentialRampToValueAtTime(36, t + 0.18);
      const og = a.createGain();
      og.gain.setValueAtTime(0.16, t);
      og.gain.exponentialRampToValueAtTime(0.001, t + 0.2);
      osc.connect(og).connect(dst);
      osc.start(t);
      osc.stop(t + 0.21);
      // Wood splinter crackle burst
      const src = a.createBufferSource();
      src.buffer = noiseBuf;
      const bp = a.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.setValueAtTime(1350, t);
      bp.frequency.exponentialRampToValueAtTime(620, t + 0.22);
      bp.Q.value = 1.2;
      const ng = a.createGain();
      ng.gain.setValueAtTime(0.13, t);
      ng.gain.exponentialRampToValueAtTime(0.001, t + 0.24);
      src.connect(bp).connect(ng).connect(dst);
      src.start(t);
      src.stop(t + 0.25);
    }

    function playFlashPop(x, yOrPos) {
      if (!ready()) return;
      const y = resolveY(yOrPos);
      const nowMs = performance.now();
      if (nowMs - lastFlashMs < 110) return;
      lastFlashMs = nowMs;
      duckRoomTone(ROOM_TONE_DUCK_HEAVY, ROOM_TONE_HOLD_HEAVY_MS);
      if (playSample("flashbang", { x, y })) return;
      const a = ready();
      if (!a || !noiseBuf) return;
      const t = a.currentTime;
      const dst = worldSynthDest(a, x, y);
      // Sharp concussive flashbang snap
      const src = a.createBufferSource();
      src.buffer = noiseBuf;
      const hp = a.createBiquadFilter();
      hp.type = "highpass";
      hp.frequency.setValueAtTime(900, t);
      const ng = a.createGain();
      ng.gain.setValueAtTime(0.15, t);
      ng.gain.exponentialRampToValueAtTime(0.001, t + 0.14);
      src.connect(hp).connect(ng).connect(dst);
      src.start(t);
      src.stop(t + 0.15);
      // Subtle brief high tactical ring
      const ring = a.createOscillator();
      ring.type = "sine";
      ring.frequency.setValueAtTime(3780, t);
      const rg = a.createGain();
      rg.gain.setValueAtTime(0.022, t);
      rg.gain.exponentialRampToValueAtTime(0.0005, t + 0.36);
      ring.connect(rg).connect(dst);
      ring.start(t);
      ring.stop(t + 0.38);
    }

    function playHeal(x, yOrPos) {
      if (!ready()) return;
      const y = resolveY(yOrPos);
      const nowMs = performance.now();
      if (nowMs - lastHealMs < 450) return;
      lastHealMs = nowMs;
      if (playSample("heal", { x, y })) return;
      const a = ready();
      if (!a) return;
      const t = a.currentTime;
      const dst = worldSynthDest(a, x, y);
      // Soft warm rising emerald medical chime
      const notes = [587.33, 880.0];
      for (let i = 0; i < notes.length; i++) {
        const osc = a.createOscillator();
        osc.type = "sine";
        osc.frequency.setValueAtTime(notes[i], t + i * 0.085);
        const g = a.createGain();
        g.gain.setValueAtTime(0.001, t + i * 0.085);
        g.gain.linearRampToValueAtTime(0.042, t + i * 0.085 + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0008, t + i * 0.085 + 0.22);
        osc.connect(g).connect(dst);
        osc.start(t + i * 0.085);
        osc.stop(t + i * 0.085 + 0.24);
      }
    }

    function playShieldClang(x, yOrPos) {
      if (!ready()) return;
      const y = resolveY(yOrPos);
      const nowMs = performance.now();
      if (nowMs - lastShieldClangMs < 75) return;
      lastShieldClangMs = nowMs;
      if (playSample("shield_clang", { x, y })) return;
      const a = ready();
      if (!a) return;
      const t = a.currentTime;
      const dst = worldSynthDest(a, x, y);
      // Heavy metallic ballistic shield deflection clang (resonant steel-polycarbonate partials)
      const partials = [1420, 2240, 3520];
      const gains = [0.095, 0.068, 0.036];
      for (let i = 0; i < partials.length; i++) {
        const osc = a.createOscillator();
        osc.type = i === 0 ? "triangle" : "sine";
        osc.frequency.setValueAtTime(partials[i] * (0.96 + Math.random() * 0.08), t);
        osc.frequency.exponentialRampToValueAtTime(partials[i] * 0.78, t + 0.19);
        const g = a.createGain();
        g.gain.setValueAtTime(gains[i], t);
        g.gain.exponentialRampToValueAtTime(0.0008, t + 0.21);
        osc.connect(g).connect(dst);
        osc.start(t);
        osc.stop(t + 0.22);
      }
      // Subtle low armored thump behind polycarbonate plate
      const thump = a.createOscillator();
      thump.type = "sine";
      thump.frequency.setValueAtTime(210, t);
      thump.frequency.exponentialRampToValueAtTime(68, t + 0.08);
      const tg = a.createGain();
      tg.gain.setValueAtTime(0.08, t);
      tg.gain.exponentialRampToValueAtTime(0.001, t + 0.09);
      thump.connect(tg).connect(dst);
      thump.start(t);
      thump.stop(t + 0.095);
    }

    // Short filtered-noise burst: the shared synth fallback for impacts and thuds.
    function noiseBurst(a, t, { type = "bandpass", freq, endFreq, q = 1, gain, dur, dst = null }) {
      if (!noiseBuf) return;
      const src = a.createBufferSource();
      src.buffer = noiseBuf;
      const f = a.createBiquadFilter();
      f.type = type;
      f.frequency.setValueAtTime(freq, t);
      if (endFreq) f.frequency.exponentialRampToValueAtTime(endFreq, t + dur);
      f.Q.value = q;
      const g = a.createGain();
      g.gain.setValueAtTime(gain, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + dur);
      src.connect(f).connect(g).connect(dst || worldFilter || master);
      src.start(t);
      src.stop(t + dur + 0.01);
    }

    // ---- Pump shotgun reload, shell by shell ----
    function playShotgunShell(x, yOrPos) {
      const y = resolveY(yOrPos);
      if (playSample("shotgun_shell", { x, y, jitter: 0.06 })) return;
      const a = ready();
      if (!a) return;
      noiseBurst(a, a.currentTime, { freq: 2600, endFreq: 1400, q: 2.2, gain: 0.05, dur: 0.045, dst: worldSynthDest(a, x, y) });
    }

    function playShotgunRack(x, yOrPos) {
      const y = resolveY(yOrPos);
      if (playSample("shotgun_pump", { x, y })) return;
      const a = ready();
      if (!a) return;
      const dst = worldSynthDest(a, x, y);
      // Two clacks: pump back, pump forward.
      noiseBurst(a, a.currentTime, { freq: 1700, q: 1.4, gain: 0.07, dur: 0.06, dst });
      noiseBurst(a, a.currentTime + 0.17, { freq: 2300, q: 1.4, gain: 0.07, dur: 0.06, dst });
    }

    // A tube-fed shotgun is loaded one shell at a time: play one shell-insert sound
    // each time ammo rises while reloading, and rack the pump only after a reload
    // that started with an empty gun (empty chamber). Driven by each frame's state
    // instead of timers, so it follows playback speed and stops if the operator is
    // killed, interrupts to fire, or picks up another weapon.
    const shotgunReloads = new Map();  // agent id -> { ammo, startedEmpty, prog }
    let shotgunReloadTick = null;      // tick of the last frame seen
    function trackShotgunReloads(frame) {
      if (!frame) return;
      // A new round (the tick restarts) or a jump in time (entering or leaving a
      // replay): the reloads being followed are no longer the ones on screen.
      const tick = frame.tick || 0;
      if (shotgunReloadTick !== null && (tick < shotgunReloadTick || tick - shotgunReloadTick > 20)) {
        shotgunReloads.clear();
      } else if (tick === shotgunReloadTick) {
        return;
      }
      shotgunReloadTick = tick;
      const agents = frame.agents || [];
      for (let i = 0; i < agents.length; i++) {
        const ag = agents[i];
        const isShotgun = (ag.weapon ?? ag.role) === 0;
        const prog = ag.alive && isShotgun ? (ag.reload_prog || 0) : 0;
        const ammo = ag.ammo || 0;
        const full = ag.max_ammo || 1;
        let run = shotgunReloads.get(ag.id);
        // Back-to-back reload (e.g. fired the single chambered shell on the exact tick
        // an empty reload completed, or interrupted a 1-shell top-up by firing to empty,
        // starting a fresh empty reload in the same tick; ammo never drops mid-reload).
        if (prog > 0 && run && (prog < run.prog - 0.05 || ammo < run.ammo)) {
          if (run.startedEmpty && run.prog >= 0.85 && run.ammo >= 1) {
            playShotgunRack(ag.x, ag.y);
          }
          run = null;
        }
        if (prog > 0) {
          if (!run) {
            run = { ammo, startedEmpty: ammo === 0, prog };
            shotgunReloads.set(ag.id, run);
          } else {
            if (ammo > run.ammo) {
              // At fast playback more than one shell can load between frames: one sound.
              playShotgunShell(ag.x, ag.y);
            }
            run.ammo = ammo;
            run.prog = prog;
          }
        } else if (run) {
          shotgunReloads.delete(ag.id);
          if (ag.alive && isShotgun) {
            if (!run.startedEmpty) {
              // Top-up reload (no rack): the final shell finishes on the tick reload_cd hits 0.
              // If the operator fires on that same tick, ammo stays at full - 1 at high progress.
              const loadedLast = ammo > run.ammo && run.prog >= 0.85;
              const firedAfterLast = ammo === full - 1 && run.ammo === full - 1 && run.prog >= 0.85;
              if (loadedLast || firedAfterLast) playShotgunShell(ag.x, ag.y);
            } else {
              // Empty-start reload: shells load before the 8-tick rack; rack only if the
              // reload finished (full mag or interrupted empty reload completing its rack).
              const completed = run.prog >= 0.85 && (ammo >= full || (run.ammo >= 1 && ammo >= 1 && ammo >= run.ammo - 1));
              if (completed) playShotgunRack(ag.x, ag.y);
            }
          }
        }
      }
    }

    // A round stopped by a surface: "wall_impact" (concrete) or "wood_impact" (thin
    // cover). A shotgun blast lands five pellets in one tick, so each surface is
    // limited to one impact per 70 ms.
    function playSurfaceHit(surface, x, yOrPos) {
      const name = surface === "wood" ? "wood_impact" : "wall_impact";
      if (!ready()) return;
      const y = resolveY(yOrPos);
      const nowMs = performance.now();
      if (nowMs - lastSurfaceMs[name] < 70) return;
      lastSurfaceMs[name] = nowMs;
      const sOpts = (!listener && spectatorCam)
        ? { x, y, jitter: 0.09, gain: 0.65 }
        : { x, y, jitter: 0.09 };
      if (playSample(name, sOpts)) return;
      const a = ready();
      if (!a) return;
      const dst = worldSynthDest(a, x, y);
      if (name === "wood_impact") {
        noiseBurst(a, a.currentTime, { freq: 900, endFreq: 420, q: 1.6, gain: 0.05, dur: 0.07, dst });
      } else {
        noiseBurst(a, a.currentTime, { type: "highpass", freq: 2200, q: 0.7, gain: 0.04, dur: 0.045, dst });
      }
    }

    // A round landing on an operator from the front: the body-hit recording, quieter
    // and pitched up so the 2x flank hit (full level, natural pitch) stays the heavy one.
    function playHit(x, yOrPos) {
      if (!ready()) return;
      const y = resolveY(yOrPos);
      const nowMs = performance.now();
      if (nowMs - lastHitMs < 90) return;
      lastHitMs = nowMs;
      if (playSample("bullet_impact", { x, y, gain: 0.55, rate: 1.18, jitter: 0.07 })) return;
      const a = ready();
      if (!a) return;
      noiseBurst(a, a.currentTime, { type: "lowpass", freq: 700, endFreq: 260, gain: 0.05, dur: 0.06, dst: worldSynthDest(a, x, y) });
    }

    // An operator going down: a body dropping to the ground.
    function playBodyFall(x, yOrPos) {
      if (!ready()) return;
      const y = resolveY(yOrPos);
      const nowMs = performance.now();
      if (nowMs - lastBodyFallMs < 120) return;
      lastBodyFallMs = nowMs;
      if (playSample("body_fall", { x, y, jitter: 0.07 })) return;
      const a = ready();
      if (!a) return;
      const t = a.currentTime;
      const dst = worldSynthDest(a, x, y);
      const osc = a.createOscillator();
      osc.type = "sine";
      osc.frequency.setValueAtTime(96, t);
      osc.frequency.exponentialRampToValueAtTime(38, t + 0.16);
      const g = a.createGain();
      g.gain.setValueAtTime(0.13, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.2);
      osc.connect(g).connect(dst);
      osc.start(t);
      osc.stop(t + 0.21);
      noiseBurst(a, t, { type: "lowpass", freq: 520, endFreq: 160, gain: 0.07, dur: 0.14, dst });
    }

    // The planted charge going off (round won by detonation).
    function playExplosion(pos = null) {
      duckRoomTone(ROOM_TONE_DUCK_HEAVY, ROOM_TONE_HOLD_HEAVY_MS);
      const p = pos ? resolvePos(pos) : { x: undefined, y: undefined };
      const expOpts = { jitter: 0.02, x: p.x, y: p.y, spatialOnly: true, noOcc: true, distRef: 14, distHalf: 34, minGain: 0.35 };
      if (playSample("explosion", expOpts)) return;
      const a = ready();
      if (!a) return;
      const t = a.currentTime;
      const dst = worldSynthDest(a, p.x, p.y, expOpts);
      const osc = a.createOscillator();
      osc.type = "sine";
      osc.frequency.setValueAtTime(110, t);
      osc.frequency.exponentialRampToValueAtTime(26, t + 0.42);
      const g = a.createGain();
      g.gain.setValueAtTime(0.22, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.5);
      osc.connect(g).connect(dst);
      osc.start(t);
      osc.stop(t + 0.52);
      noiseBurst(a, t, { type: "lowpass", freq: 1800, endFreq: 140, gain: 0.2, dur: 0.42, dst });
    }

    // HE frag grenade detonation: reuses explosion.mp3 pitched tighter + WebAudio sub-bass fallback.
    function playHeExplosion(x, yOrPos) {
      if (!ready()) return;
      const y = resolveY(yOrPos);
      const expOpts = { rate: 1.25, gain: 0.72, jitter: 0.04, x, y, spatialOnly: true, noOcc: true, distRef: 12, distHalf: 28, minGain: 0.25 };
      if (playSample("explosion", expOpts)) return;
      const a = ready();
      if (!a) return;
      const t = a.currentTime;
      const dst = worldSynthDest(a, x, y, expOpts);
      const osc = a.createOscillator();
      osc.type = "sine";
      osc.frequency.setValueAtTime(135, t);
      osc.frequency.exponentialRampToValueAtTime(32, t + 0.30);
      const g = a.createGain();
      g.gain.setValueAtTime(0.18, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.36);
      osc.connect(g).connect(dst);
      osc.start(t);
      osc.stop(t + 0.38);
      noiseBurst(a, t, { type: "lowpass", freq: 2100, endFreq: 180, gain: 0.16, dur: 0.30, dst });
    }

    // The charge made safe (round won by defusal): a wire is cut, then the timer's
    // beep dies away in three falling steps.
    function playDefuse(pos = null) {
      const a = ready();
      if (!a) return;
      const p = pos ? resolvePos(pos) : { x: undefined, y: undefined };
      if (!playSample("defuse", { jitter: 0, x: p.x, y: p.y, spatialOnly: true })) {
        const dst = worldSynthDest(a, p.x, p.y, { spatialOnly: true });
        noiseBurst(a, a.currentTime, { type: "highpass", freq: 3200, q: 0.7, gain: 0.06, dur: 0.035, dst });
      }
      playBombBeep(false, 0.2, 0.84, pos);
      playBombBeep(false, 0.34, 0.67, pos);
      playBombBeep(false, 0.48, 0.5, pos);
    }

    // Site armed: three quick rising beeps, so arming is told apart from a single fuse tick.
    function playArmed(pos = null) {
      playBombBeep(true, 0, 1, pos);
      playBombBeep(true, 0.11, 1.12, pos);
      playBombBeep(true, 0.22, 1.26, pos);
    }

    // ---- Human Drop-In spatial listener & player-only procedural cues ----
    // Player-only cues connect directly to `master` (bypassing `worldFilter`) so
    // they stay centered, unoccluded, and audible over flashbang muffling.
    function stopFlashRing() {
      if (flashRingGain) {
        if (ac) {
          flashRingGain.gain.cancelScheduledValues(ac.currentTime);
          flashRingGain.gain.setValueAtTime(0, ac.currentTime);
        }
        try { if (typeof flashRingGain.disconnect === "function") flashRingGain.disconnect(); } catch (_) {}
      }
      if (flashRingOsc) {
        try { flashRingOsc.stop(); } catch (_) {}
        try { if (typeof flashRingOsc.disconnect === "function") flashRingOsc.disconnect(); } catch (_) {}
      }
      flashRingOsc = null;
      flashRingGain = null;
    }

    function setFlashBlind(blindTicks) {
      const ticks = listener ? Math.max(0, Number(blindTicks) || 0) : 0;
      const flashEl = (typeof document !== "undefined" && typeof document.getElementById === "function")
        ? document.getElementById("humanFlashOverlay")
        : null;
      if (ticks > 0) {
        dinkConcussActive = false;
        worldFilterDinkDipped = false;
        if (dinkConcussTimer !== null) {
          clearTimeout(dinkConcussTimer);
          dinkConcussTimer = null;
        }
        if (flashEl && flashEl.style) {
          const u = Math.max(0, Math.min(1, ticks / 40));
          const alpha = 0.90 * u * u * (3 - 2 * u);
          flashEl.style.display = "block";
          flashEl.style.opacity = alpha.toFixed(3);
        }
        const a = ready();
        if (!a) {
          stopFlashRing();
          return;
        }
        const intensity = Math.min(1, Math.max(0.15, ticks / 40));
        const cutoff = Math.round(380 + (1 - intensity) * 1800);
        if (worldFilter) {
          worldFilter.frequency.setTargetAtTime(cutoff, a.currentTime, 0.03);
        }
        if (!flashRingOsc) {
          flashRingOsc = a.createOscillator();
          flashRingOsc.type = "sine";
          flashRingOsc.frequency.setValueAtTime(3950, a.currentTime);
          flashRingGain = a.createGain();
          flashRingGain.gain.setValueAtTime(0.0001, a.currentTime);
          flashRingOsc.connect(flashRingGain).connect(sfxBus);
          flashRingOsc.start(a.currentTime);
        }
        flashRingGain.gain.setTargetAtTime(0.055 * intensity, a.currentTime, 0.04);
        flashBlindActive = true;
      } else {
        if (flashEl && flashEl.style) {
          flashEl.style.opacity = "0";
          flashEl.style.display = "none";
        }
        stopFlashRing();
        if (dinkConcussActive) {
          const a = ready();
          if (worldFilter && a && !worldFilterDinkDipped) {
            worldFilter.frequency.setTargetAtTime(1250, a.currentTime, 0.02);
            worldFilterDinkDipped = true;
          }
        } else if (worldFilter && ac && (flashBlindActive || worldFilterDinkDipped)) {
          worldFilter.frequency.cancelScheduledValues(ac.currentTime);
          worldFilter.frequency.setTargetAtTime(20000, ac.currentTime, 0.08);
          worldFilterDinkDipped = false;
        }
        flashBlindActive = false;
      }
    }

    const isTestUrl = () => typeof window !== "undefined" && Boolean(window.location) && /[?&]test=1(?:&|$)/.test(window.location.search || "");

    function clearPunchFeedback() {
      if (punchTimer !== null) {
        clearTimeout(punchTimer);
        punchTimer = null;
      }
      if (dinkConcussTimer !== null) {
        clearTimeout(dinkConcussTimer);
        dinkConcussTimer = null;
      }
      const punchEl = (typeof document !== "undefined" && typeof document.getElementById === "function")
        ? document.getElementById("humanPunchOverlay")
        : null;
      if (punchEl && punchEl.style) {
        punchEl.style.opacity = "0";
        punchEl.style.display = "none";
      }
      if (dinkConcussActive) {
        dinkConcussActive = false;
        if (!flashBlindActive) {
          setFlashBlind(0);
        }
      }
    }

    function triggerPunchFeedback(kind, severity = 0.5) {
      if (!listener || isTestUrl()) return false;
      const sev = Math.min(1, Math.max(0, Number.isFinite(Number(severity)) ? Number(severity) : 0.5));
      const punchEl = (typeof document !== "undefined" && typeof document.getElementById === "function")
        ? document.getElementById("humanPunchOverlay")
        : null;
      if (punchTimer !== null) {
        clearTimeout(punchTimer);
        punchTimer = null;
      }
      let holdMs = 220;
      if (kind === "dink") {
        holdMs = 360;
        if (punchEl && punchEl.style) {
          punchEl.style.transition = "none";
          punchEl.style.pointerEvents = "none";
          punchEl.style.background = "radial-gradient(circle, rgba(248,250,252,0) 46%, rgba(226,232,240,0.48) 100%)";
          punchEl.style.display = "block";
          punchEl.style.opacity = "0.850";
        }
        if (!flashBlindActive) {
          const a = ready();
          if (a && worldFilter) {
            dinkConcussActive = true;
            if (dinkConcussTimer !== null) {
              clearTimeout(dinkConcussTimer);
              dinkConcussTimer = null;
            }
            setFlashBlind(0);
            dinkConcussTimer = setTimeout(() => {
              dinkConcussTimer = null;
              if (dinkConcussActive && !flashBlindActive) {
                dinkConcussActive = false;
                setFlashBlind(0);
              }
            }, 340);
          }
        }
      } else if (kind === "flesh" || kind === "armor_break") {
        holdMs = 220;
        if (punchEl && punchEl.style) {
          const alpha = 0.28 + 0.57 * sev;
          punchEl.style.transition = "none";
          punchEl.style.pointerEvents = "none";
          punchEl.style.background = "radial-gradient(circle, rgba(220,38,38,0) 52%, rgba(185,28,28,0.42) 100%)";
          punchEl.style.display = "block";
          punchEl.style.opacity = alpha.toFixed(3);
        }
      } else if (kind === "armor") {
        holdMs = 140;
        if (punchEl && punchEl.style) {
          const alpha = 0.14 + 0.21 * sev;
          punchEl.style.transition = "none";
          punchEl.style.pointerEvents = "none";
          punchEl.style.background = "radial-gradient(circle, rgba(148,163,184,0) 56%, rgba(153,27,27,0.34) 100%)";
          punchEl.style.display = "block";
          punchEl.style.opacity = alpha.toFixed(3);
        }
      } else {
        return false;
      }
      punchTimer = setTimeout(() => {
        punchTimer = null;
        if (punchEl && punchEl.style) {
          punchEl.style.opacity = "0";
          punchEl.style.display = "none";
        }
      }, holdMs);
      return true;
    }

    function clearDropIn() {
      const wasListening = listener !== null;
      listener = null;
      clearPunchFeedback();
      setFlashBlind(0);
      setSmokeInterior(false);
      lastHeartbeatMs = 0;
      lastHumanDrawCd = null;
      lastHumanId = null;
      lastHumanHp = null;
      lastHumanArmor = null;
      lastHumanHelmet = null;
      lastHumanTick = null;
      if (wasListening) {
        const savedTimeScale = timeScale;
        flushAcoustics();
        timeScale = savedTimeScale;
        applySlowMoFilter(timeScale);
      }
    }

    function setListener(next) {
      if (!next || !Number.isFinite(next.x) || !Number.isFinite(next.y) || next.alive === false) {
        clearDropIn();
        return;
      }
      const entering = !listener;
      listener = {
        x: next.x,
        y: next.y,
        aim: Number.isFinite(next.aim) ? next.aim : 0,
        id: next.id ?? -1,
        team: next.team ?? 0,
        tiles: next.tiles || null,
        mapW: next.mapW || (typeof MAP_W === "number" ? MAP_W : 64),
        mapH: next.mapH || (typeof MAP_H === "number" ? MAP_H : 64),
      };
      if (entering) {
        const savedTimeScale = timeScale;
        flushAcoustics();
        timeScale = savedTimeScale;
      }
    }

    function getListener() {
      return listener;
    }

    function getDropInAudioState() {
      return {
        listenerActive: Boolean(listener),
        flashBlindActive,
        dinkConcussActive,
        flashRingActive: Boolean(flashRingOsc),
        worldFilterHz: worldFilter ? worldFilter.frequency.value : 20000,
      };
    }

    // Crisp tactical hitmarker tick heard only when the Drop-In player's own shot hits an enemy.
    function playHitConfirm(isCrit = false) {
      if (!listener) return false;
      const a = ready();
      if (!a) return false;
      const nowMs = performance.now();
      if (nowMs - lastHitConfirmMs < 65) return false;
      lastHitConfirmMs = nowMs;
      const t = a.currentTime;
      const osc = a.createOscillator();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(isCrit ? 1950 : 1650, t);
      osc.frequency.exponentialRampToValueAtTime(1120, t + 0.032);
      const g = a.createGain();
      g.gain.setValueAtTime(0.11, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.036);
      osc.connect(g).connect(sfxBus);
      osc.start(t);
      osc.stop(t + 0.04);
      noiseBurst(a, t, { type: "bandpass", freq: 2800, endFreq: 1600, q: 2.5, gain: 0.085, dur: 0.022, dst: sfxBus });
      if (isCrit) {
        const pip = a.createOscillator();
        pip.type = "triangle";
        pip.frequency.setValueAtTime(2350, t + 0.03);
        pip.frequency.exponentialRampToValueAtTime(1620, t + 0.066);
        const pg = a.createGain();
        pg.gain.setValueAtTime(0.095, t + 0.03);
        pg.gain.exponentialRampToValueAtTime(0.001, t + 0.07);
        pip.connect(pg).connect(sfxBus);
        pip.start(t + 0.03);
        pip.stop(t + 0.075);
      }
      return true;
    }

    // Metallic striker click when the Drop-In player tries to fire on an empty magazine.
    // Player-only: the recording (dry_click.mp3) and its synth fallback both go straight to
    // `master`. The Knife (weapon 4) has no trigger: callers skip it. `force` plays it
    // without a Drop-In listener (the audition page).
    function playDryClick(force = false) {
      if (!listener && force !== true) return false;
      const a = ready();
      if (!a) return false;
      const nowMs = performance.now();
      if (nowMs - lastDryClickMs < 240) return false;
      lastDryClickMs = nowMs;
      if (playSample("dry_click", { out: sfxBus, jitter: 0.03 })) return true;
      const t = a.currentTime;
      const osc = a.createOscillator();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(1850, t);
      osc.frequency.exponentialRampToValueAtTime(620, t + 0.018);
      const g = a.createGain();
      g.gain.setValueAtTime(0.08, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.022);
      osc.connect(g).connect(sfxBus);
      osc.start(t);
      osc.stop(t + 0.025);
      noiseBurst(a, t, { type: "bandpass", freq: 3200, endFreq: 1900, q: 3.2, gain: 0.1, dur: 0.018, dst: sfxBus });
      return true;
    }

    // ---- Quick-Knife & weapon switch (RFC #128 C5) ----
    // Knife air-swing: no recording; a 100 ms bandpass noise whoosh sweeping down.
    function playKnifeSwing(x, yOrPos) {
      const a = ready();
      if (!a) return false;
      const nowMs = performance.now();
      if (nowMs - lastKnifeSwingMs < 60) return false;
      lastKnifeSwingMs = nowMs;
      const y = resolveY(yOrPos);
      const dst = worldSynthDest(a, x, y);
      noiseBurst(a, a.currentTime, { type: "bandpass", freq: 3400, endFreq: 900, q: 1.3, gain: 0.07, dur: 0.1, dst });
      return true;
    }

    // Blade landing on an operator. A backstab adds a 65 Hz sub-punch under the recording.
    function playKnifeHit(backstab = false, x, yOrPos) {
      const a = ready();
      if (!a) return false;
      const nowMs = performance.now();
      if (nowMs - lastKnifeHitMs < 60) return false;
      lastKnifeHitMs = nowMs;
      const y = resolveY(yOrPos);
      duckRoomTone(ROOM_TONE_DUCK_SHOT, ROOM_TONE_HOLD_SHOT_MS);
      const t = a.currentTime;
      const dst = worldSynthDest(a, x, y);
      if (backstab === true) {
        const sub = a.createOscillator();
        sub.type = "sine";
        sub.frequency.setValueAtTime(65, t);
        sub.frequency.exponentialRampToValueAtTime(40, t + 0.16);
        const sg = a.createGain();
        sg.gain.setValueAtTime(0.001, t);
        sg.gain.linearRampToValueAtTime(0.2, t + 0.008);
        sg.gain.exponentialRampToValueAtTime(0.001, t + 0.18);
        sub.connect(sg).connect(dst);
        sub.start(t);
        sub.stop(t + 0.2);
      }
      if (playSample("knife_hit", { x, y, jitter: 0.05, gain: backstab === true ? 1.15 : 1 })) return true;
      // Synth fallback: a dull wet thud (low bandpass noise) with a short body knock.
      noiseBurst(a, t, { type: "bandpass", freq: 900, endFreq: 260, q: 1.1, gain: 0.11, dur: 0.09, dst });
      const knock = a.createOscillator();
      knock.type = "triangle";
      knock.frequency.setValueAtTime(140, t);
      knock.frequency.exponentialRampToValueAtTime(60, t + 0.06);
      const kg = a.createGain();
      kg.gain.setValueAtTime(0.08, t);
      kg.gain.exponentialRampToValueAtTime(0.001, t + 0.07);
      knock.connect(kg).connect(dst);
      knock.start(t);
      knock.stop(t + 0.075);
      return true;
    }

    // Holster leather and a metal latch when an operator switches weapon. In the world it is
    // spatialized (the sim's TS_SOUND_WEAPON_DRAW carries 6 m); opts.local plays the Drop-In
    // player's own switch straight to `master`, centred and unmuffled.
    function playWeaponDraw(x, yOrPos, opts = {}) {
      const a = ready();
      if (!a) return false;
      const local = opts.local === true;
      const y = resolveY(yOrPos);
      const sampleOpts = local ? { out: sfxBus, jitter: 0.05 } : { x, y, jitter: 0.05 };
      if (playSample("weapon_draw", sampleOpts)) return true;
      const t = a.currentTime;
      const dst = local ? sfxBus : worldSynthDest(a, x, y);
      noiseBurst(a, t, { type: "bandpass", freq: 1800, endFreq: 4200, q: 0.9, gain: 0.03, dur: 0.12, dst });
      const latch = a.createOscillator();
      latch.type = "triangle";
      latch.frequency.setValueAtTime(2600, t + 0.11);
      latch.frequency.exponentialRampToValueAtTime(1300, t + 0.13);
      const lg = a.createGain();
      lg.gain.setValueAtTime(0.001, t);
      lg.gain.setValueAtTime(0.045, t + 0.11);
      lg.gain.exponentialRampToValueAtTime(0.001, t + 0.14);
      latch.connect(lg).connect(dst);
      latch.start(t + 0.11);
      latch.stop(t + 0.15);
      return true;
    }

    // Low-health double-thump heartbeat heard only by the controlled Drop-In operator.
    const HEARTBEAT_HP_RATIO = 0.35;
    function playHeartbeat(severity = 0.5) {
      if (!listener) return false;
      const a = ready();
      if (!a) return false;
      const s = Math.min(1, Math.max(0, Number(severity) || 0));
      const g1 = 0.11 + s * 0.09;
      const g2 = g1 * 0.72;
      const t = a.currentTime;
      const beats = [
        { delay: 0, f0: 74, f1: 42, dur: 0.11, peak: g1 },
        { delay: 0.16, f0: 88, f1: 48, dur: 0.09, peak: g2 },
      ];
      for (let i = 0; i < beats.length; i++) {
        const b = beats[i];
        const osc = a.createOscillator();
        osc.type = "sine";
        osc.frequency.setValueAtTime(b.f0, t + b.delay);
        osc.frequency.exponentialRampToValueAtTime(b.f1, t + b.delay + b.dur);
        const g = a.createGain();
        g.gain.setValueAtTime(0.001, t + b.delay);
        g.gain.linearRampToValueAtTime(b.peak, t + b.delay + 0.012);
        g.gain.exponentialRampToValueAtTime(0.001, t + b.delay + b.dur + 0.02);
        osc.connect(g).connect(sfxBus);
        osc.start(t + b.delay);
        osc.stop(t + b.delay + b.dur + 0.03);
      }
      return true;
    }

    function maybeHeartbeat(hp, maxHp, alive) {
      if (!listener || !alive) {
        lastHeartbeatMs = 0;
        return false;
      }
      const ratio = (Number(hp) || 0) / Math.max(1, Number(maxHp) || 100);
      if (!(ratio > 0 && ratio <= HEARTBEAT_HP_RATIO)) return false;
      const severity = Math.min(1, Math.max(0, (HEARTBEAT_HP_RATIO - ratio) / 0.30));
      const intervalMs = 920 - severity * 360;
      const nowMs = performance.now();
      if (lastHeartbeatMs !== 0 && nowMs - lastHeartbeatMs < intervalMs) return false;
      lastHeartbeatMs = nowMs;
      return playHeartbeat(severity);
    }

    function updateDropIn(frame, map = null, opts = {}) {
      if (!frame) {
        clearDropIn();
        return null;
      }
      const seat = typeof frame.human_seat === "number" ? frame.human_seat : -1;
      if (seat < 0) {
        clearDropIn();
        return null;
      }
      const agents = frame.agents || [];
      const reds = [];
      for (let i = 0; i < agents.length; i++) {
        if (agents[i].team === 0) reds.push(agents[i]);
      }
      const hAg = reds[seat];
      if (!hAg || !hAg.alive) {
        clearDropIn();
        return null;
      }

      setListener({
        x: hAg.x,
        y: hAg.y,
        aim: hAg.aim,
        id: hAg.id,
        team: hAg.team,
        alive: true,
        tiles: (map && map.tiles) || (frame && frame.tiles) || null,
        mapW: (map && (map.w || map.width)) || (typeof MAP_W === "number" ? MAP_W : 64),
        mapH: (map && (map.h || map.height)) || (typeof MAP_H === "number" ? MAP_H : 64),
      });

      setFlashBlind(frame.done ? 0 : (hAg.blind_ticks || 0));
      setSmokeInterior(!frame.done && listenerInSmoke(frame.smokes, hAg.x, hAg.y));
      if (!frame.done) maybeHeartbeat(hAg.hp, hAg.max_hp, hAg.alive);

      if (frame.done) {
        clearPunchFeedback();
      } else if (
        hAg.id === lastHumanId &&
        (frame.tick === undefined || lastHumanTick === null || (Number.isFinite(frame.tick) && frame.tick > lastHumanTick))
      ) {
        const curHp = Number.isFinite(hAg.hp) ? hAg.hp : lastHumanHp;
        const curArmor = Number.isFinite(hAg.armor) ? hAg.armor : lastHumanArmor;
        const hpDrop = lastHumanHp !== null && curHp !== null ? Math.max(0, lastHumanHp - curHp) : 0;
        const arDrop = lastHumanArmor !== null && curArmor !== null ? Math.max(0, lastHumanArmor - curArmor) : 0;
        const lostHelmet = Boolean(lastHumanHelmet) && hAg.has_helmet === false;
        let punchKind = null;
        let punchSev = 0;
        if (lostHelmet) {
          punchKind = "dink";
          punchSev = 1.0;
        } else if (
          lastHumanArmor !== null &&
          lastHumanArmor > 0 &&
          (Number.isFinite(hAg.armor) ? hAg.armor : 0) <= 0 &&
          (arDrop > 0.5 || hpDrop > 0.5)
        ) {
          punchKind = "armor_break";
          punchSev = Math.min(1, (hpDrop + arDrop) / 45);
        } else if (hpDrop > 0.5 && (lastHumanArmor === null || lastHumanArmor <= 0)) {
          punchKind = "flesh";
          punchSev = Math.min(1, hpDrop / 40);
        } else if (hpDrop > 0.5 || arDrop > 0.5) {
          punchKind = "armor";
          punchSev = Math.min(1, (hpDrop + arDrop) / 40);
        }
        if (punchKind !== null) {
          const triggered = triggerPunchFeedback(punchKind, punchSev);
          if (triggered && opts && typeof opts.onPunch === "function") {
            opts.onPunch(punchKind, punchSev);
          }
        }
      }
      lastHumanId = hAg.id;
      lastHumanHp = Number.isFinite(hAg.hp) ? hAg.hp : null;
      lastHumanArmor = Number.isFinite(hAg.armor) ? hAg.armor : null;
      lastHumanHelmet = Boolean(hAg.has_helmet);
      lastHumanTick = Number.isFinite(frame.tick) ? frame.tick : null;

      // Own weapon switch (primary / pistol / knife) or weapon pickup: a local, centred draw
      // cue. Every switch and pickup in the sim restarts the draw lockout (draw_cd, 4-8 ticks),
      // so a rising draw_cd is the cue; frames without draw_cd (pre-C2) stay silent.
      const humanDrawCd = Number.isFinite(hAg.draw_cd) ? hAg.draw_cd : null;
      if (humanDrawCd !== null && lastHumanDrawCd !== null && humanDrawCd > lastHumanDrawCd && !frame.done) {
        const nowMs = performance.now();
        if (nowMs - lastLocalDrawMs > 120) {
          lastLocalDrawMs = nowMs;
          playWeaponDraw(hAg.x, { y: hAg.y }, { local: true });
        }
      }
      lastHumanDrawCd = humanDrawCd;

      const events = frame.events || [];
      const sameTeamShots = [];
      const killedIds = new Set();
      let firedThisTick = false;
      for (let i = 0; i < events.length; i++) {
        const ev = events[i];
        if (ev.kind === "shot" && ev.team === hAg.team) {
          sameTeamShots.push(ev);
          if (ev.id === hAg.id) firedThisTick = true;
        } else if ((ev.kind === "kill" || ev.kind === "team_kill") && (ev.victim !== undefined || ev.id !== undefined)) {
          killedIds.add(ev.victim !== undefined ? ev.victim : ev.id);
        }
      }

      // Dry click: player attempted to fire on an empty magazine (and no shot fired this tick).
      const attemptedFire = Boolean(opts.fireDown) || hAg.last_act === 2;
      if (attemptedFire && !firedThisTick && hAg.weapon !== 4 && (hAg.ammo ?? 0) <= 0) {
        playDryClick();
      }

      // Hit confirmation: player's own shot landed on an enemy (flesh=3, flank=4, helmet dink=6).
      const closestSameTeamShot = (x0, y0, weapon) => {
        let bestShot = null;
        let bestScore = Infinity;
        for (let s = 0; s < sameTeamShots.length; s++) {
          const sh = sameTeamShots[s];
          const d = Math.hypot(x0 - sh.x, y0 - sh.y);
          const weaponPenalty = (weapon !== undefined && sh.weapon !== undefined && weapon !== sh.weapon) ? 10 : 0;
          if (d + weaponPenalty < bestScore) {
            bestScore = d + weaponPenalty;
            bestShot = sh;
          }
        }
        return { shot: bestShot, score: bestScore };
      };

      const playerRicochetPts = [];
      if (firedThisTick) {
        for (let i = 0; i < events.length; i++) {
          const ev = events[i];
          if (ev.kind === "tracer" && ev.team === hAg.team && ev.hit_kind === 5) {
            const match = closestSameTeamShot(ev.x0, ev.y0, ev.weapon);
            if (match.shot && match.shot.id === hAg.id && match.score <= 2.2) {
              playerRicochetPts.push({ x: ev.x1, y: ev.y1 });
            }
          }
        }
      }

      const isPlayersTracer = (tr) => {
        if (tr.owner !== undefined && tr.owner !== null) return tr.owner === hAg.id;
        if (sameTeamShots.length > 0) {
          if (!firedThisTick) return false;
          for (let r = 0; r < playerRicochetPts.length; r++) {
            if (Math.hypot(tr.x0 - playerRicochetPts[r].x, tr.y0 - playerRicochetPts[r].y) <= 0.6) {
              return true;
            }
          }
          const match = closestSameTeamShot(tr.x0, tr.y0, tr.weapon);
          return Boolean(match.shot && match.shot.id === hAg.id && match.score <= 2.2);
        }
        // Fallback when synthetic frames emit tracers without paired shot events.
        const dHuman = Math.hypot(tr.x0 - hAg.x, tr.y0 - hAg.y);
        if (dHuman > 1.6) return false;
        for (let k = 0; k < reds.length; k++) {
          const ally = reds[k];
          if (!ally.alive || ally.id === hAg.id) continue;
          if (Math.hypot(tr.x0 - ally.x, tr.y0 - ally.y) + 0.05 < dHuman) return false;
        }
        return true;
      };

      const nearestVictimAt = (x1, y1) => {
        let nearest = null;
        let bestD = 1.6;
        for (let k = 0; k < agents.length; k++) {
          const ag = agents[k];
          if (ag.id === hAg.id) continue;
          if (!ag.alive && !killedIds.has(ag.id)) continue;
          const d = Math.hypot(ag.x - x1, ag.y - y1);
          if (d < bestD) {
            bestD = d;
            nearest = ag;
          }
        }
        return nearest;
      };

      // CS2-realistic hybrid hit-confirm parity (mirrors sim/core_ballistics.inc):
      // allow confirm ONLY on direct LOS OR close acoustic dink/kill (dist <= 12.0 m).
      // Minor residual gaps when frame omits fields: prone LOW_COVER z-height & B4 muzzle_reveal.
      const hcTiles = (map && map.tiles) || (frame && frame.tiles) || null;
      const hcMapW = (map && (map.w || map.width)) || (frame && (frame.map_w || frame.width)) || (typeof MAP_W === "number" ? MAP_W : 64);
      const hcMapH = (map && (map.h || map.height)) || (frame && (frame.map_h || frame.height)) || (typeof MAP_H === "number" ? MAP_H : 64);
      const hcRuleFlags = Number.isFinite(frame.rule_flags) ? (frame.rule_flags >>> 0) : 0;
      const hcSmokeCqb = (hcRuleFlags & (1 << 21)) !== 0;
      const hcLegacyFlash = (hcRuleFlags & (1 << 30)) !== 0;
      const hcBaseVr = Number.isFinite(frame.vision_range) ? frame.vision_range : 200.0;
      const hcBlind = hAg.blind_ticks || 0;
      const hcEffVr = hcBlind > 0
        ? (hcLegacyFlash || hcBlind >= 12
          ? 3.0
          : 3.0 + (Math.min(hcBaseVr, 26.0) - 3.0) * Math.pow((12 - hcBlind) / 12, 2))
        : hcBaseVr;
      const hcRoleBonus = hAg.role === 2 ? 20.0 : 0.0;
      const hcFovDeg = Math.max(10.0, Math.min(360.0, (Number.isFinite(frame.fov_deg) ? frame.fov_deg : 100.0) + hcRoleBonus));
      const hcCosHalfFov = Math.cos((hcFovDeg * 0.5) * Math.PI / 180.0);

      // Exact Amanatides-Woo integer DDA (mirrors raycast_tiles so <0.25m corner grazes match C99).
      const tileBlocksVisionForHc = (x0, y0, x1, y1) => {
        if (!hcTiles || !hcTiles.length) return false;
        const dx = x1 - x0;
        const dy = y1 - y0;
        const dist = Math.hypot(dx, dy);
        if (dist <= 1e-4) return false;
        const ux = dx / dist;
        const uy = dy / dist;
        let mapX = Math.floor(x0);
        let mapY = Math.floor(y0);
        const deltaX = Math.abs(ux) > 1e-7 ? Math.abs(1 / ux) : 1e30;
        const deltaY = Math.abs(uy) > 1e-7 ? Math.abs(1 / uy) : 1e30;
        const stepX = ux < 0 ? -1 : 1;
        const stepY = uy < 0 ? -1 : 1;
        let sideX = ux < 0 ? (x0 - mapX) * deltaX : (mapX + 1 - x0) * deltaX;
        let sideY = uy < 0 ? (y0 - mapY) * deltaY : (mapY + 1 - y0) * deltaY;
        const lim = Math.max(0, dist - 1e-3);
        for (let iter = 0; iter < 512; iter++) {
          let t;
          if (sideX < sideY) {
            t = sideX;
            sideX += deltaX;
            mapX += stepX;
          } else {
            t = sideY;
            sideY += deltaY;
            mapY += stepY;
          }
          if (t >= lim) break;
          if (mapX < 0 || mapY < 0 || mapX >= hcMapW || mapY >= hcMapH) return true;
          const tv = hcTiles[mapY * hcMapW + mapX] || 0;
          if (tv === T_WALL || tv === 2 || tv === T_DOOR) return true;
        }
        return false;
      };

      const smokeBlocksLosForHc = (x0, y0, x1, y1) => {
        const smokes = frame.smokes;
        if (!Array.isArray(smokes) || smokes.length === 0) return false;
        const dx = x1 - x0;
        const dy = y1 - y0;
        const len2 = dx * dx + dy * dy;
        if (len2 <= 1e-8) return false;
        const len = Math.sqrt(len2);
        const intervals = [];
        for (let i = 0; i < smokes.length; i++) {
          const sm = smokes[i];
          if (!sm || sm.active === false || !Number.isFinite(sm.x) || !Number.isFinite(sm.y)) continue;
          const r = Number.isFinite(sm.r) ? sm.r : (Number.isFinite(sm.radius) ? sm.radius : 0);
          if (r <= 0) continue;
          const ux = dx / len;
          const uy = dy / len;
          const ocx = x0 - sm.x;
          const ocy = y0 - sm.y;
          const b = ocx * ux + ocy * uy;
          const c = ocx * ocx + ocy * ocy - r * r;
          const disc = b * b - c;
          if (disc <= 0) continue;
          const sd = Math.sqrt(disc);
          const t0 = Math.max(0, -b - sd);
          const t1 = Math.min(len, -b + sd);
          if (t1 > t0) {
            if (!hcSmokeCqb) return true;
            intervals.push([t0, t1]);
          }
        }
        if (intervals.length === 0) return false;
        intervals.sort((a, b) => a[0] - b[0]);
        let chord = 0;
        let cur0 = intervals[0][0];
        let cur1 = intervals[0][1];
        for (let i = 1; i < intervals.length; i++) {
          if (intervals[i][0] <= cur1) {
            cur1 = Math.max(cur1, intervals[i][1]);
          } else {
            chord += cur1 - cur0;
            cur0 = intervals[i][0];
            cur1 = intervals[i][1];
          }
        }
        chord += cur1 - cur0;
        return chord > 2.20;
      };

      const hasDirectLosForHitConfirm = (x1, y1) => {
        const dx = x1 - hAg.x;
        const dy = y1 - hAg.y;
        const dist = Math.hypot(dx, dy);
        if (dist > hcEffVr) return false;
        if (dist >= 1e-4 && Number.isFinite(hAg.aim) && hcFovDeg < 360.0) {
          const dot = (Math.cos(hAg.aim) * dx + Math.sin(hAg.aim) * dy) / dist;
          if (dot < hcCosHalfFov) return false;
        }
        if (tileBlocksVisionForHc(hAg.x, hAg.y, x1, y1)) return false;
        if (smokeBlocksLosForHc(hAg.x, hAg.y, x1, y1)) return false;
        return true;
      };

      let hitEnemy = false;
      let hitCrit = false;
      for (let i = 0; i < events.length; i++) {
        const ev = events[i];
        if (ev.kind !== "tracer" || ev.team !== hAg.team) continue;
        const hk = ev.hit_kind || 0;
        if (hk !== 3 && hk !== 4 && hk !== 6) continue;
        if (!isPlayersTracer(ev)) continue;
        const victim = nearestVictimAt(ev.x1, ev.y1);
        if (victim && victim.team === hAg.team) continue;
        const dist = Math.hypot(ev.x1 - hAg.x, ev.y1 - hAg.y);
        const isVictimKill = Boolean(victim && killedIds.has(victim.id));
        const closeAcoustic = dist <= 12.0 && (hk === 6 || isVictimKill);
        if (!closeAcoustic && !hasDirectLosForHitConfirm(ev.x1, ev.y1)) continue;
        hitEnemy = true;
        if (hk === 4 || hk === 6) hitCrit = true;
      }
      if (hitEnemy) playHitConfirm(hitCrit);
      return hAg;
    }

    // ---- Sprinting footsteps (rotating takes per surface, per-operator rate limit) ----
    // Surfaces map to map geometry/tiles:
    // - "concrete": enclosed interior rooms (same wall/door flood-fill as diorama env_bake.js),
    //   door thresholds, bomb sites (A/B), and spawn pads.
    // - "gravel": open outdoor lanes and courtyards.
    const FOOTSTEP_TAKES = {
      concrete: [
        "footstep_concrete_1", "footstep_concrete_2",
        "footstep_concrete_3", "footstep_concrete_4",
      ],
      gravel: [
        "footstep_gravel_1", "footstep_gravel_2",
        "footstep_gravel_3", "footstep_gravel_4",
      ],
    };
    const T_WALL = 1;
    const T_SITE_A = 3;
    const T_SITE_B = 4;
    const T_SPAWN_B = 5;
    const T_SPAWN_R = 6;
    const T_DOOR = 8;
    const FOOTSTEP_OP_MIN_MS = 260;
    const FOOTSTEP_ANON_MIN_MS = 80;

    const lastFootstepTake = { concrete: "", gravel: "" };
    const footstepBag = { concrete: [], gravel: [] };
    const lastFootstepByOp = new Map();
    const prevSprintSlots = new Map();  // sound slot id -> { ttl, x, y }
    let footstepTick = null;
    let cachedTilesRef = null;
    let cachedMapVersion = null;
    let cachedMapId = null;
    let cachedMapSeed = null;
    let cachedIndoor = null;
    let cachedW = 64;
    let cachedH = 64;

    function computeIndoorMask(tiles, w, h) {
      const n = w * h;
      const indoor = new Uint8Array(n);
      if (!tiles || tiles.length < n) return indoor;
      const label = new Int32Array(n).fill(-1);
      const sizes = [];
      const stack = [];
      for (let s = 0; s < n; s++) {
        const ts = tiles[s] || 0;
        if (label[s] !== -1 || ts === T_WALL || ts === T_DOOR) continue;
        const id = sizes.length;
        let count = 0;
        label[s] = id;
        stack.push(s);
        while (stack.length) {
          const c = stack.pop();
          count++;
          const cx = c % w;
          const cy = (c / w) | 0;
          if (cx + 1 < w) {
            const ni = c + 1;
            if (label[ni] === -1 && tiles[ni] !== T_WALL && tiles[ni] !== T_DOOR) { label[ni] = id; stack.push(ni); }
          }
          if (cx > 0) {
            const ni = c - 1;
            if (label[ni] === -1 && tiles[ni] !== T_WALL && tiles[ni] !== T_DOOR) { label[ni] = id; stack.push(ni); }
          }
          if (cy + 1 < h) {
            const ni = c + w;
            if (label[ni] === -1 && tiles[ni] !== T_WALL && tiles[ni] !== T_DOOR) { label[ni] = id; stack.push(ni); }
          }
          if (cy > 0) {
            const ni = c - w;
            if (label[ni] === -1 && tiles[ni] !== T_WALL && tiles[ni] !== T_DOOR) { label[ni] = id; stack.push(ni); }
          }
        }
        sizes.push(count);
      }
      if (sizes.length <= 1) return indoor;
      let outside = 0;
      for (let i = 1; i < sizes.length; i++) if (sizes[i] > sizes[outside]) outside = i;
      for (let i = 0; i < n; i++) indoor[i] = label[i] >= 0 && label[i] !== outside ? 1 : 0;
      return indoor;
    }

    function getIndoorMask(map) {
      const tiles = map && map.tiles;
      if (!tiles || !tiles.length) return null;
      const w = map.w ?? map.width ?? (typeof MAP_W === "number" ? MAP_W : 64);
      const h = map.h ?? map.height ?? (typeof MAP_H === "number" ? MAP_H : 64);
      const mv = map.map_version ?? null;
      const mid = map.map_id ?? null;
      const mseed = map.map_seed ?? null;
      if (tiles === cachedTilesRef && w === cachedW && h === cachedH && mv === cachedMapVersion
          && mid === cachedMapId && mseed === cachedMapSeed && cachedIndoor) {
        return cachedIndoor;
      }
      // Breaching one or more doors opens enclosed rooms to the outside; preserve the room's indoor floor.
      if (map.reason === "door_breach" && cachedIndoor && w === cachedW && h === cachedH
          && mid === cachedMapId && mseed === cachedMapSeed
          && (mv === null || cachedMapVersion === null || mv > cachedMapVersion)) {
        cachedTilesRef = tiles;
        cachedMapVersion = mv;
        return cachedIndoor;
      }
      cachedTilesRef = tiles;
      cachedMapVersion = mv;
      cachedMapId = mid;
      cachedMapSeed = mseed;
      cachedW = w;
      cachedH = h;
      cachedIndoor = computeIndoorMask(tiles, w, h);
      return cachedIndoor;
    }

    function surfaceAt(x, y, map) {
      if (!map || !map.tiles || !map.tiles.length || !Number.isFinite(x) || !Number.isFinite(y)) {
        return "concrete";
      }
      // Always warm the indoor mask before site/spawn/door early returns so a later door breach
      // still has the pre-breach room geometry cached.
      const indoor = getIndoorMask(map);
      const w = map.w ?? map.width ?? (typeof MAP_W === "number" ? MAP_W : 64);
      const h = map.h ?? map.height ?? (typeof MAP_H === "number" ? MAP_H : 64);
      const tx = Math.max(0, Math.min(w - 1, Math.floor(x)));
      const ty = Math.max(0, Math.min(h - 1, Math.floor(y)));
      const idx = ty * w + tx;
      const t = map.tiles[idx] || 0;
      if (t === T_SITE_A || t === T_SITE_B || t === T_SPAWN_B || t === T_SPAWN_R || t === T_DOOR) {
        return "concrete";
      }
      if (indoor && indoor[idx] === 1) return "concrete";
      return "gravel";
    }

    function pickFootstepSample(surface) {
      const surf = surface === "gravel" ? "gravel" : "concrete";
      const takes = FOOTSTEP_TAKES[surf];
      const loaded = takes.filter((n) => samples.has(n));
      if (loaded.length === 0) return null;
      if (loaded.length === 1) {
        lastFootstepTake[surf] = loaded[0];
        return loaded[0];
      }
      let bag = footstepBag[surf].filter((n) => samples.has(n));
      if (bag.length === 0) {
        bag = loaded.slice();
        for (let i = bag.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          const tmp = bag[i];
          bag[i] = bag[j];
          bag[j] = tmp;
        }
        if (bag[bag.length - 1] === lastFootstepTake[surf]) {
          const tmp = bag[bag.length - 1];
          bag[bag.length - 1] = bag[0];
          bag[0] = tmp;
        }
      }
      const chosen = bag.pop();
      footstepBag[surf] = bag;
      lastFootstepTake[surf] = chosen;
      return chosen;
    }

    function playFootstep(surface, x, opId, yOrPos) {
      if (!ready()) return false;
      const y = resolveY(yOrPos);
      const surf = surface === "gravel" ? "gravel" : "concrete";
      const nowMs = performance.now();
      const hasOp = opId !== undefined && opId !== null;
      const key = hasOp ? opId : "_anon";
      const minGap = hasOp ? FOOTSTEP_OP_MIN_MS : FOOTSTEP_ANON_MIN_MS;
      const prevMs = lastFootstepByOp.get(key);
      if (prevMs !== undefined && nowMs - prevMs < minGap) return false;
      lastFootstepByOp.set(key, nowMs);
      const name = pickFootstepSample(surf);
      if (name && playSample(name, { x, y, jitter: 0.06 })) return true;
      const a = ready();
      if (!a) return false;
      const dst = worldSynthDest(a, x, y);
      if (surf === "gravel") {
        noiseBurst(a, a.currentTime, { type: "bandpass", freq: 2600, endFreq: 1400, q: 0.9, gain: 0.032, dur: 0.065, dst });
      } else {
        noiseBurst(a, a.currentTime, { type: "bandpass", freq: 950, endFreq: 380, q: 1.5, gain: 0.035, dur: 0.045, dst });
      }
      return true;
    }

    function resolveSprintOperator(s, agents) {
      if (s.owner !== undefined && s.owner !== null) return s.owner;
      if (Array.isArray(agents) && agents.length > 0 && Number.isFinite(s.x) && Number.isFinite(s.y)) {
        let bestId = null;
        let bestD2 = 4.0;
        for (let i = 0; i < agents.length; i++) {
          const ag = agents[i];
          if (!ag || ag.alive === false) continue;
          const dx = ag.x - s.x;
          const dy = ag.y - s.y;
          const d2 = dx * dx + dy * dy;
          if (d2 <= bestD2) {
            bestD2 = d2;
            bestId = ag.id;
          }
        }
        if (bestId !== null) return bestId;
      }
      if (s.id !== undefined && s.id !== null) return `slot:${s.id}`;
      return `pos:${Math.round((s.x || 0) / 2)}:${Math.round((s.y || 0) / 2)}`;
    }

    // World weapon-draw cues from the sim's sound slots (kind 10 = TS_SOUND_WEAPON_DRAW,
    // ttl 8). A slot is fresh when it appears or its ttl rises; slots are reused across
    // kinds, so the key includes the kind. The Drop-In player's own switch is skipped here:
    // updateDropIn plays it locally.
    const SOUND_KIND_WEAPON_DRAW = 10;
    const prevDrawSlots = new Map();  // "slot:kind" -> ttl
    let drawTick = null;
    function trackWeaponDraws(frame) {
      if (!frame) return;
      const tick = frame.tick || 0;
      const wasReset = drawTick === null || tick < drawTick || tick - drawTick > 20;
      if (wasReset) prevDrawSlots.clear();
      else if (tick === drawTick) return;
      drawTick = tick;
      const sounds = Array.isArray(frame.sounds) ? frame.sounds : [];
      const next = new Map();
      for (let i = 0; i < sounds.length; i++) {
        const s = sounds[i];
        if (!s || s.kind !== SOUND_KIND_WEAPON_DRAW) continue;
        const ttl = Number.isFinite(s.ttl) ? s.ttl : 8;
        const key = `${s.id ?? `${s.x}:${s.y}`}:${s.kind}`;
        const prevTtl = prevDrawSlots.get(key);
        next.set(key, ttl);
        // Joining mid-round or scrubbing a replay: skip already-decaying cues.
        const fresh = prevTtl === undefined ? !(wasReset && ttl < 7) : ttl > prevTtl;
        if (!fresh) continue;
        if (listener && Math.hypot(s.x - listener.x, s.y - listener.y) < 0.75) continue;
        playWeaponDraw(s.x, { y: s.y });
      }
      prevDrawSlots.clear();
      for (const [k, v] of next) prevDrawSlots.set(k, v);
    }

    // ---- RFC #188 context evade: an air whoosh as the move starts, a gravel scrape for a knee-slide,
    // a heavier scuff for the shield rush and a body thump when a dive lands. Reuses the shipped
    // samples (pitched) plus synth noise, so no new audio files are needed.
    const prevEvadeByOp = new Map();  // agent id -> { t: evade_ticks, k: evade_kind }
    let evadeTick = null;
    let lastEvadeMs = 0;

    function playEvade(kind, x, y, landing) {
      const a = ready();
      if (!a) return;
      const nowMs = performance.now();
      if (nowMs - lastEvadeMs < 35) return;
      lastEvadeMs = nowMs;
      if (landing) {
        if (!playSample("body_fall", { x, y, gain: kind === 6 ? 0.75 : 0.45, rate: 1.18, jitter: 0.08 })) {
          noiseBurst(a, a.currentTime, { type: "lowpass", freq: 420, q: 0.8, gain: 0.07, dur: 0.12, dst: worldSynthDest(a, x, y) });
        }
        return;
      }
      if (kind === 2) return;  // an evade vault has no cue of its own, like a plain vault
      const t = a.currentTime;
      const dst = worldSynthDest(a, x, y);
      noiseBurst(a, t, { type: "bandpass", freq: 900, endFreq: 2600, q: 0.9, gain: kind === 1 ? 0.05 : 0.035, dur: 0.16, dst });
      if (kind === 4) {
        playSample(`footstep_gravel_${1 + Math.floor(Math.random() * 4)}`, { x, y, gain: 1.6, rate: 0.62, jitter: 0.05 });
        noiseBurst(a, t + 0.03, { type: "highpass", freq: 2400, q: 0.7, gain: 0.03, dur: 0.32, dst });
      } else if (kind === 1) {
        playSample(`footstep_concrete_${1 + Math.floor(Math.random() * 4)}`, { x, y, gain: 1.8, rate: 0.8, jitter: 0.04 });
      }
    }

    function trackEvades(frame) {
      if (!frame) return;
      const tick = frame.tick || 0;
      const wasReset = evadeTick === null || tick < evadeTick || tick - evadeTick > 20;
      if (wasReset) prevEvadeByOp.clear();
      else if (tick === evadeTick) return;
      evadeTick = tick;
      const agents = frame.agents || [];
      for (let i = 0; i < agents.length; i++) {
        const ag = agents[i];
        if (!ag || ag.id === undefined) continue;
        const t = ag.alive ? (ag.evade_ticks | 0) : 0;
        const k = ag.evade_kind | 0;
        const prev = prevEvadeByOp.get(ag.id);
        prevEvadeByOp.set(ag.id, { t, k });
        // Joining mid-round or scrubbing a replay: no cue for a move already under way.
        if (!prev) continue;
        if (t > 0 && (prev.t === 0 || t > prev.t || k !== prev.k)) playEvade(k, ag.x, ag.y, false);
        else if (t === 0 && prev.t > 0 && ag.alive && (prev.k === 6 || prev.k === 3)) playEvade(prev.k, ag.x, ag.y, true);
      }
    }

    function trackFootsteps(frame, map) {
      if (!frame) return;
      if (map && map.tiles) getIndoorMask(map);
      const tick = frame.tick || 0;
      const wasReset = footstepTick === null || tick < footstepTick || tick - footstepTick > 20;
      if (wasReset) {
        prevSprintSlots.clear();
        lastFootstepByOp.clear();
      } else if (tick === footstepTick) {
        return;
      }
      footstepTick = tick;

      const sounds = frame.sounds;
      if (!Array.isArray(sounds) || sounds.length === 0) {
        prevSprintSlots.clear();
        return;
      }
      const agents = frame.agents || [];
      const nextSlots = new Map();
      for (let i = 0; i < sounds.length; i++) {
        const s = sounds[i];
        if (!s || s.kind !== 0) continue;
        const hasSlot = s.id !== undefined && s.id !== null;
        const hasTtl = Number.isFinite(s.ttl);
        const ttl = hasTtl ? s.ttl : 12;
        let isFresh = true;
        if (hasSlot) {
          const prev = prevSprintSlots.get(s.id);
          if (prev) {
            const ttlRose = ttl > prev.ttl;
            const movedAtSameTtl = ttl === prev.ttl && (s.x !== prev.x || s.y !== prev.y);
            isFresh = ttlRose || movedAtSameTtl;
          } else if (wasReset && hasTtl && ttl < 11) {
            // Joining mid-round or jumping in replay: skip already-decaying sprint rings.
            isFresh = false;
          }
          nextSlots.set(s.id, { ttl, x: s.x, y: s.y });
        }
        if (isFresh) {
          const opId = resolveSprintOperator(s, agents);
          const surface = surfaceAt(s.x, s.y, map);
          playFootstep(surface, s.x, opId, s.y);
        }
      }
      prevSprintSlots.clear();
      for (const [k, v] of nextSlots) prevSprintSlots.set(k, v);
    }

    // ---- Grenade lifecycle: pin-pull on throw + 1–2 bounces before pop (#94.6) ----
    let lastGrenadePinMs = 0;
    let lastGrenadeBounceMs = 0;
    const trackedGrenades = new Map();  // slot id -> { x, y, vx, vy, ttl, initialTtl, kind, bouncesPlayed, lastBounceTick, wallBounced }
    let grenadeTick = null;

    function playGrenadePin(x, yOrPos) {
      if (!ready()) return false;
      const y = resolveY(yOrPos);
      const nowMs = performance.now();
      if (nowMs - lastGrenadePinMs < 60) return false;
      lastGrenadePinMs = nowMs;
      if (playSample("grenade_pin", { x, y, jitter: 0.05 })) return true;
      const a = ready();
      if (!a) return false;
      const t = a.currentTime;
      const dst = worldSynthDest(a, x, y);
      noiseBurst(a, t, { type: "highpass", freq: 3400, q: 1.4, gain: 0.05, dur: 0.045, dst });
      const osc = a.createOscillator();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(2850, t + 0.035);
      osc.frequency.exponentialRampToValueAtTime(1650, t + 0.085);
      const g = a.createGain();
      g.gain.setValueAtTime(0.045, t + 0.035);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.09);
      osc.connect(g).connect(dst);
      osc.start(t + 0.035);
      osc.stop(t + 0.095);
      return true;
    }

    function playGrenadeBounce(x, bounceIdx = 0, yOrPos = undefined, kind = "flash") {
      if (!ready()) return false;
      const y = resolveY(yOrPos);
      const nowMs = performance.now();
      if (nowMs - lastGrenadeBounceMs < 45) return false;
      lastGrenadeBounceMs = nowMs;
      const gain = bounceIdx > 0 ? 0.65 : 1.0;
      const baseRate = kind === "he" ? 0.88 : 1.0;
      const rate = baseRate * (bounceIdx > 0 ? 1.1 : 1.0);
      if (playSample("grenade_bounce", { x, y, gain, rate, jitter: 0.06 })) return true;
      const a = ready();
      if (!a) return false;
      const t = a.currentTime;
      const dst = worldSynthDest(a, x, y);
      const baseFreq = (bounceIdx > 0 ? 1580 : 1280) * baseRate;
      const osc = a.createOscillator();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(baseFreq, t);
      osc.frequency.exponentialRampToValueAtTime(baseFreq * 0.58, t + 0.07);
      const g = a.createGain();
      g.gain.setValueAtTime(0.055 * gain, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.08);
      osc.connect(g).connect(dst);
      osc.start(t);
      osc.stop(t + 0.085);
      return true;
    }

    function trackGrenades(frame) {
      if (!frame) return;
      const tick = frame.tick || 0;
      const wasReset = grenadeTick === null || tick < grenadeTick || tick - grenadeTick > 20;
      if (wasReset) {
        trackedGrenades.clear();
      } else if (tick === grenadeTick) {
        return;
      }
      grenadeTick = tick;

      const flashes = frame.flashes;
      if (!Array.isArray(flashes) || flashes.length === 0) {
        trackedGrenades.clear();
        return;
      }
      const seenIds = new Set();
      for (let i = 0; i < flashes.length; i++) {
        const fl = flashes[i];
        if (!fl || fl.popped) continue;
        const id = fl.id !== undefined && fl.id !== null ? fl.id : i;
        seenIds.add(id);
        const x = fl.x;
        const y = fl.y;
        const ttl = Number.isFinite(fl.ttl) ? fl.ttl : 12;
        const kind = fl.kind === "smoke" ? "smoke" : (fl.kind === "he" ? "he" : "flash");
        const prev = trackedGrenades.get(id);
        const isNewThrow = !prev || ttl > prev.ttl || kind !== prev.kind;
        if (isNewThrow) {
          // Joining mid-round onto an about-to-pop canister: skip late pin-pull.
          if (!(wasReset && ttl <= 4)) {
            playGrenadePin(x, y);
          }
          trackedGrenades.set(id, {
            x, y, vx: null, vy: null, ttl,
            initialTtl: Math.max(ttl, 6),
            kind, bouncesPlayed: 0, lastBounceTick: tick, wallBounced: false,
          });
        } else {
          const dx = Number.isFinite(x) && Number.isFinite(prev.x) ? x - prev.x : 0;
          const dy = Number.isFinite(y) && Number.isFinite(prev.y) ? y - prev.y : 0;
          const speed = Math.hypot(dx, dy);
          let bouncedThisTick = false;
          if (prev.bouncesPlayed < 2 && tick - prev.lastBounceTick >= 2 && ttl >= 1) {
            if (!prev.wallBounced && prev.vx !== null && prev.vy !== null) {
              const prevSpeed = Math.hypot(prev.vx, prev.vy);
              const dot = dx * prev.vx + dy * prev.vy;
              const deflected = prevSpeed > 0.15 && speed > 0.08 && dot < 0.35 * prevSpeed * speed;
              const stopped = prevSpeed > 0.25 && speed < prevSpeed * 0.35;
              if (deflected || stopped) {
                playGrenadeBounce(x, prev.bouncesPlayed, y, prev.kind);
                prev.bouncesPlayed++;
                prev.lastBounceTick = tick;
                prev.wallBounced = true;
                bouncedThisTick = true;
              }
            }
            if (!bouncedThisTick && ttl >= 2) {
              const elapsed = prev.initialTtl - ttl;
              const firstAt = Math.max(3, Math.round(prev.initialTtl * 0.38));
              const secondAt = Math.max(6, Math.round(prev.initialTtl * 0.72));
              if (prev.bouncesPlayed === 0 && elapsed >= firstAt) {
                playGrenadeBounce(x, 0, y, prev.kind);
                prev.bouncesPlayed = 1;
                prev.lastBounceTick = tick;
              } else if (prev.bouncesPlayed === 1 && elapsed >= secondAt) {
                playGrenadeBounce(x, 1, y, prev.kind);
                prev.bouncesPlayed = 2;
                prev.lastBounceTick = tick;
              }
            }
          }
          prev.vx = dx;
          prev.vy = dy;
          prev.x = x;
          prev.y = y;
          prev.ttl = ttl;
        }
      }
      for (const id of trackedGrenades.keys()) {
        if (!seenIds.has(id)) trackedGrenades.delete(id);
      }
    }

    // ---- Quiet moments: subtle active-round room tone, ducked under gunfire (#94.7) ----
    const ROOM_TONE_FADE_S = 0.28;
    const ROOM_TONE_DUCK_SHOT = 0.25;
    const ROOM_TONE_DUCK_SHOT_FAR = 0.45;
    const ROOM_TONE_DUCK_HEAVY = 0.10;
    const ROOM_TONE_DUCK_ATTACK_S = 0.04;
    const ROOM_TONE_DUCK_RELEASE_S = 0.75;
    const ROOM_TONE_HOLD_SHOT_MS = 450;
    const ROOM_TONE_HOLD_HEAVY_MS = 950;

    let roomToneLevel = null;
    let roomToneDuck = null;
    let roomToneSrc = null;
    let roomToneFilter = null;
    let roomToneUsingSample = false;
    let roomToneActive = false;
    let roomToneDuckUntilMs = 0;
    let roomToneDuckGain = 1;
    let roomToneDuckTimer = null;
    // Smoke interior tint: inside a smoke cloud the Drop-In player hears the ambient bed
    // darker and closer. It is applied ONLY to room_tone (this filter + gain sit between
    // the duck and the level). Combat sounds, footsteps and the CQB rustle stay crisp:
    // muffling them would handicap a human against AIs that receive exact sound tokens,
    // and `worldFilter` belongs to setFlashBlind alone (flashbangs + !flashBlindActive helmet-dink dip).
    const SMOKE_TINT_LP_HZ = 650;
    const SMOKE_TINT_GAIN = 1.5;
    const SMOKE_TINT_TC_S = 0.25;
    let roomToneTint = null;      // lowpass, 20 kHz (open) outside smoke
    let roomToneTintGain = null;
    let smokeInterior = false;

    function ensureRoomToneNodes(a) {
      if (!roomToneLevel) {
        roomToneLevel = a.createGain();
        roomToneLevel.gain.value = 0;
        roomToneLevel.connect(worldFilter || master);
      }
      if (!roomToneTintGain) {
        roomToneTintGain = a.createGain();
        roomToneTintGain.gain.value = smokeInterior ? SMOKE_TINT_GAIN : 1;
        roomToneTintGain.connect(roomToneLevel);
      }
      if (!roomToneTint) {
        roomToneTint = a.createBiquadFilter();
        roomToneTint.type = "lowpass";
        roomToneTint.frequency.value = smokeInterior ? SMOKE_TINT_LP_HZ : 20000;
        roomToneTint.Q.value = 0.5;
        roomToneTint.connect(roomToneTintGain);
      }
      if (!roomToneDuck) {
        roomToneDuck = a.createGain();
        roomToneDuck.gain.value = roomToneDuckGain;
        roomToneDuck.connect(roomToneTint);
      }
    }

    function listenerInSmoke(smokes, x, y) {
      if (!Array.isArray(smokes) || !Number.isFinite(x) || !Number.isFinite(y)) return false;
      for (let i = 0; i < smokes.length; i++) {
        const sm = smokes[i];
        if (!sm || !Number.isFinite(sm.x) || !Number.isFinite(sm.y)) continue;
        const r = Number.isFinite(sm.r) ? sm.r : 0;
        if (r > 0 && Math.hypot(sm.x - x, sm.y - y) <= r) return true;
      }
      return false;
    }

    function setSmokeInterior(inside) {
      const want = Boolean(inside);
      if (want === smokeInterior) return;
      smokeInterior = want;
      const a = ready();
      if (!a) return;
      ensureRoomToneNodes(a);
      roomToneTint.frequency.setTargetAtTime(want ? SMOKE_TINT_LP_HZ : 20000, a.currentTime, SMOKE_TINT_TC_S);
      roomToneTintGain.gain.setTargetAtTime(want ? SMOKE_TINT_GAIN : 1, a.currentTime, SMOKE_TINT_TC_S);
    }

    function stopRoomToneSource() {
      if (roomToneSrc) {
        try { roomToneSrc.stop(); } catch (_) {}
        try { roomToneSrc.disconnect(); } catch (_) {}
        roomToneSrc = null;
      }
      if (roomToneFilter) {
        try { roomToneFilter.disconnect(); } catch (_) {}
        roomToneFilter = null;
      }
      roomToneUsingSample = false;
    }

    function ensureRoomToneSource() {
      const a = ready();
      if (!a) return false;
      ensureRoomToneNodes(a);
      const buf = samples.get("room_tone");
      if (buf) {
        if (roomToneSrc && roomToneUsingSample) return true;
        stopRoomToneSource();
        const src = a.createBufferSource();
        src.buffer = buf;
        src.loop = true;
        src.connect(roomToneDuck);
        src.start(a.currentTime);
        roomToneSrc = src;
        roomToneUsingSample = true;
        return true;
      }
      if (roomToneSrc) return true;
      if (!noiseBuf) return false;
      // Offline / synth fallback: warm low-pass filtered ambient bed through the same ducking chain.
      const src = a.createBufferSource();
      src.buffer = noiseBuf;
      src.loop = true;
      let node = src;
      if (a.createBiquadFilter) {
        const lp = a.createBiquadFilter();
        lp.type = "lowpass";
        lp.frequency.value = 260;
        lp.Q.value = 0.5;
        node = node.connect(lp);
        roomToneFilter = lp;
      }
      const bedScale = a.createGain();
      bedScale.gain.value = 0.14;
      node.connect(bedScale).connect(roomToneDuck);
      src.start(a.currentTime);
      roomToneSrc = src;
      roomToneUsingSample = false;
      return true;
    }

    function setRoomToneActive(active) {
      const want = Boolean(active);
      const a = ready();
      if (!want || !a) {
        roomToneActive = false;
        if (roomToneLevel && ac && ac.state !== "closed") {
          roomToneLevel.gain.setTargetAtTime(0, ac.currentTime, 0.12);
        }
        return false;
      }
      roomToneActive = true;
      ensureRoomToneSource();
      roomToneLevel.gain.setTargetAtTime(SAMPLE_GAIN.room_tone, a.currentTime, ROOM_TONE_FADE_S);
      maybeReleaseRoomToneDuck();
      return true;
    }

    function maybeReleaseRoomToneDuck() {
      if (roomToneDuckGain >= 1) return;
      if (performance.now() < roomToneDuckUntilMs) return;
      roomToneDuckGain = 1;
      if (roomToneDuck && ac && ac.state !== "closed") {
        roomToneDuck.gain.setTargetAtTime(1, ac.currentTime, ROOM_TONE_DUCK_RELEASE_S);
      }
    }

    function duckRoomTone(depth = ROOM_TONE_DUCK_SHOT, holdMs = ROOM_TONE_HOLD_SHOT_MS) {
      const a = ready();
      if (!a) return;
      ensureRoomToneNodes(a);
      const nowMs = performance.now();
      roomToneDuckUntilMs = Math.max(roomToneDuckUntilMs, nowMs + holdMs);
      roomToneDuckGain = Math.min(roomToneDuckGain, depth);
      roomToneDuck.gain.setTargetAtTime(roomToneDuckGain, a.currentTime, ROOM_TONE_DUCK_ATTACK_S);
      if (roomToneDuckTimer !== null) clearTimeout(roomToneDuckTimer);
      roomToneDuckTimer = setTimeout(() => {
        roomToneDuckTimer = null;
        maybeReleaseRoomToneDuck();
      }, Math.max(50, roomToneDuckUntilMs - nowMs + 20));
    }

    function previewRoomTone() {
      if (!ready()) return;
      setRoomToneActive(true);
      setTimeout(() => setRoomToneActive(false), 3000);
    }

    function getRoomToneState() {
      return {
        active: roomToneActive,
        ducked: roomToneDuckGain < 0.99,
        duckGain: roomToneDuckGain,
        targetLevel: roomToneActive ? SAMPLE_GAIN.room_tone : 0,
        usingSample: roomToneUsingSample,
        smokeInterior,
        smokeTintHz: roomToneTint ? roomToneTint.frequency.value : 20000,
        smokeTintGain: roomToneTintGain ? roomToneTintGain.gain.value : 1,
      };
    }

    // Track round start cues and active-round room tone from frame stream.
    let lastRoundTick = null;
    let lastRoundNum = null;
    let lastRoundDone = false;
    let roundStartPlayed = false;

    function trackRoundAudio(frame) {
      if (!frame) return;
      const tick = frame.tick || 0;
      const done = Boolean(frame.done);
      const paused = Boolean(frame.paused);
      const roundNum = frame.scoreboard && Number.isFinite(frame.scoreboard.round_num)
        ? frame.scoreboard.round_num
        : null;

      const roundChanged = roundNum !== null && lastRoundNum !== null && roundNum !== lastRoundNum;
      const tickWrapped = lastRoundTick !== null && tick < lastRoundTick && tick <= 3;
      const exitedDone = lastRoundDone && !done;
      const firstFreshRound = lastRoundTick === null && tick <= 2 && !done;

      if (roundChanged || tickWrapped || exitedDone) {
        roundStartPlayed = false;
      }
      if (!done && !paused && !roundStartPlayed && (roundChanged || tickWrapped || exitedDone || firstFreshRound)) {
        roundStartPlayed = true;
        playRoundStart();
      }

      lastRoundTick = tick;
      if (roundNum !== null) lastRoundNum = roundNum;
      lastRoundDone = done;

      setRoomToneActive(!done && !paused);
    }

    // Pure frame-state reset for replay entry/exit/seek/battle-switch (#469).
    // Preserves cachedIndoor (door-breach continuity), round-start tracking (prevents
    // spurious round_start on exit to live tick 0..2), and wall-clock clipping throttles.
    function resetReplayTrackers() {
      lastBeepTick = -1;
      lastPlantProg[0] = 0;
      lastPlantProg[1] = 0;
      plantTick = null;
      nextKeyMs = 0;
      shotgunReloads.clear();
      shotgunReloadTick = null;
      lastFootstepByOp.clear();
      prevSprintSlots.clear();
      footstepTick = null;
      prevDrawSlots.clear();
      drawTick = null;
      prevEvadeByOp.clear();
      evadeTick = null;
      trackedGrenades.clear();
      grenadeTick = null;
    }

    return {
      unlock, setOnUnlock, isRunning, isSupported, setVolume, getVolume, setOutputMuted, isOutputMuted,
      setSpeechDuck, getSpeechDuckState, getAudioContext, getMasterNode,
      setListener, getListener, clearDropIn, computeSpatial, getDropInAudioState,
      updateDropIn, setFlashBlind, stopFlashRing, triggerPunchFeedback, clearPunchFeedback, playHitConfirm, playDryClick, playHeartbeat, maybeHeartbeat,
      playShot, playReload, playShotgunShell, playShotgunRack, trackShotgunReloads,
      playFootstep, trackFootsteps, surfaceAt,
      playKnifeSwing, playKnifeHit, playWeaponDraw, trackWeaponDraws, trackEvades, setSmokeInterior,
      setActionFocus, getActionFocus, updateActionFocus, distantShotParams,
      setSpectatorCamera, setTimeScale, playReplayTransition, playTimelineDetent, flushAcoustics, resetReplayTrackers, getAcousticsState,
      playGrenadePin, playGrenadeBounce, trackGrenades,
      setRoomToneActive, duckRoomTone, previewRoomTone, getRoomToneState, trackRoundAudio,
      playRicochet, playFlankHit, playHit, playSurfaceHit, playBodyFall,
      playSmoke, playPing, playBombBeep, playArmed, playRoundStinger, playRoundStart, playMomentStinger, maybeFuseBeep,
      playDink, playShieldClang, playDoorBreach, playFlashPop, playHeal,
      playExplosion, playHeExplosion, playDefuse,
    };
  })();
  window.__viewerAudioDebug = () => ({
    isRunning: SFX.isRunning(),
    isOutputMuted: SFX.isOutputMuted(),
    sfxEnabled: deps.sfxEnabled,
    speechDuck: SFX.getSpeechDuckState(),
    dropIn: SFX.getDropInAudioState(),
    roomTone: SFX.getRoomToneState(),
    acoustics: SFX.getAcousticsState(),
  });

  // Every gesture retries the unlock until audio actually runs: on iOS Safari a
  // pointerdown alone may not count, and Safari can later "interrupt" audio.
  // Skip #sfxToggle & KeyM so the dedicated audio toggle deterministically sees
  // !SFX.isRunning() and unlocks without muting; ignore untrusted synthetic events
  // so record_match_video.py's sfx.click() never initializes AudioContext.
  for (const type of ["pointerdown", "click", "touchend", "keydown"]) {
    window.addEventListener(type, (e) => {
      if (!e.isTrusted || testMode || muteMode) return;
      if (type === "keydown" && e.code === "KeyM") return;
      if (e.target && typeof e.target.closest === "function" && (e.target.closest("#sfxToggle") || e.target.closest("#mobileAudioBtn") || e.target.closest("#audioPopoverMuteBtn"))) return;
      if (deps.sfxEnabled && !SFX.isRunning()) SFX.unlock();
    }, { passive: true });
  }

  // Persist explicit user mute preference (bypassed under ?test=1, ?mute=1, ?sfx=1).
  const MUTE_KEY = "tactiswarm-sfx-muted";
  const forceAudioParamEarly = urlParams && (urlParams.get("sfx") === "1" || urlParams.get("sfx") === "true");
  if (!testMode && !muteMode && !forceAudioParamEarly) {
    try {
      if (localStorage.getItem(MUTE_KEY) === "1") deps.sfxEnabled = false;
    } catch (_) { /* storage unavailable */ }
  }

  // Broadcast caster voice mute preference (persisted in localStorage, bypassed in ?test=1).
  const rawVoiceParam = urlParams.get("voice");
  const savedVoiceMuted = testMode ? null : loadVoiceMuted();
  deps.voiceMuted =
    rawVoiceParam === "0" || rawVoiceParam === "false"
      ? true
      : rawVoiceParam === "1" || rawVoiceParam === "true"
        ? false
        : savedVoiceMuted === true;
  deps.voiceScheduler = null;

  function refreshVoiceUI() {
    const vState = deps.voiceScheduler ? deps.voiceScheduler.getDebugState() : null;
    const hasVoice = Boolean(vState && vState.hasVoice);
    const voiceOn = !deps.voiceMuted;
    const running = SFX.isRunning();
    const suspended = deps.sfxEnabled && !muteMode && voiceOn && hasVoice && SFX.isSupported() && !running;
    if (ui.voiceToggle) {
      ui.voiceToggle.classList.toggle("on", voiceOn);
      ui.voiceToggle.setAttribute("aria-pressed", String(voiceOn));
      const st = ui.voiceToggle.querySelector("[data-state]");
      if (st) st.textContent = voiceOn ? "ON" : "MUTED";
      ui.voiceToggle.title = voiceOn
        ? "Caster voice on — click or press [Shift+M] to mute"
        : "Caster voice muted — click or press [Shift+M] to unmute";
    }
    if (ui.voiceStatusLine) {
      ui.voiceStatusLine.classList.toggle("muted", !voiceOn || !deps.sfxEnabled || muteMode);
      ui.voiceStatusLine.classList.toggle("suspended", suspended);
      if (!hasVoice) {
        ui.voiceStatusLine.textContent = "No voice track in this battle";
      } else if (!deps.sfxEnabled || muteMode) {
        ui.voiceStatusLine.textContent = "Voice silenced (master audio muted)";
      } else if (deps.voiceMuted) {
        ui.voiceStatusLine.textContent = "Caster voice muted";
      } else if (suspended) {
        ui.voiceStatusLine.textContent = "Voice ready — click anywhere to start";
      } else if (vState && vState.activeId) {
        ui.voiceStatusLine.textContent = "Caster speaking (SFX ducked)";
      } else {
        ui.voiceStatusLine.textContent = `Caster voice active (${vState.cueCount} cues)`;
      }
    }
    if (ui.soundHint) {
      const hasActiveVoice = hasVoice && voiceOn;
      const fullEl = ui.soundHint.querySelector(".sound-hint-full");
      const compactEl = ui.soundHint.querySelector(".sound-hint-compact");
      const fullTxt = hasActiveVoice ? "Enable Casters & SFX" : "Enable Tactical Audio";
      const compactTxt = hasActiveVoice ? "Tap for Casters & Audio" : "Tap for Sound";
      const ariaTxt = hasActiveVoice ? "Enable commentary and sound effects" : "Enable tactical sound effects";
      const titleTxt = hasActiveVoice
        ? "Click or press [M] to enable commentary & tactical SFX"
        : "Click or press [M] to enable tactical sound effects";
      if (fullEl && fullEl.textContent !== fullTxt) fullEl.textContent = fullTxt;
      if (compactEl && compactEl.textContent !== compactTxt) compactEl.textContent = compactTxt;
      if (ui.soundHint.getAttribute("aria-label") !== ariaTxt) ui.soundHint.setAttribute("aria-label", ariaTxt);
      if (ui.soundHint.getAttribute("title") !== titleTxt) ui.soundHint.setAttribute("title", titleTxt);
    }
  }

  function handleVoiceToggle({ isTrusted = false } = {}) {
    deps.voiceMuted = !deps.voiceMuted;
    if (deps.voiceScheduler) {
      deps.voiceScheduler.setMuted(deps.voiceMuted);
    }
    if (!testMode) {
      saveVoiceMuted(deps.voiceMuted);
    }
    if (!deps.voiceMuted && isTrusted && !testMode && !muteMode && deps.sfxEnabled && SFX.isSupported() && !SFX.isRunning()) {
      SFX.unlock();
      setTimeout(refreshAudioUI, 80);
    }
    refreshVoiceUI();
  }

  let audioPollTimer = null;
  function shouldPollAudioUI() {
    const ctx = SFX.getAudioContext();
    return (
      !(typeof document !== "undefined" && document.hidden) &&
      !testMode &&
      !muteMode &&
      deps.sfxEnabled &&
      SFX.isSupported() &&
      !SFX.isRunning() &&
      !(ctx && ctx.state === "closed")
    );
  }
  function syncAudioPollTimer() {
    if (shouldPollAudioUI()) {
      if (audioPollTimer === null) audioPollTimer = setInterval(refreshAudioUI, 500);
    } else if (audioPollTimer !== null) {
      clearInterval(audioPollTimer);
      audioPollTimer = null;
    }
  }

  // Unified Audio Control status & 0px-delta suspended indicator on #sfxToggle.
  function refreshAudioUI() {
    const supported = SFX.isSupported();
    const running = SFX.isRunning();
    const suspended = deps.sfxEnabled && !muteMode && supported && !running;
    const audioState = !deps.sfxEnabled ? "muted" : suspended ? "suspended" : "active";
    if (typeof document !== "undefined" && document && document.documentElement && document.documentElement.dataset) {
      document.documentElement.dataset.audioState = audioState;
    }
    if (ui.sfxToggle) {
      ui.sfxToggle.classList.toggle("sfx-on", deps.sfxEnabled);
      ui.sfxToggle.classList.toggle("sfx-suspended", suspended);
      ui.sfxToggle.setAttribute("aria-label", "Mute tactical audio (M)");
      ui.sfxToggle.setAttribute("aria-pressed", String(!deps.sfxEnabled));
      ui.sfxToggle.title = !deps.sfxEnabled
        ? "Audio muted — click or press [M] to unmute"
        : suspended
          ? "Click to enable sound [M]"
          : "Audio on — click or press [M] to mute";
    }
    if (ui.audioPopoverMuteBtn) {
      ui.audioPopoverMuteBtn.classList.toggle("on", deps.sfxEnabled);
      ui.audioPopoverMuteBtn.setAttribute("aria-pressed", String(deps.sfxEnabled));
      const st = ui.audioPopoverMuteBtn.querySelector("[data-state]");
      if (st) st.textContent = deps.sfxEnabled ? "ON" : "MUTED";
    }
    if (ui.audioCasterCue) {
      const vState = deps.voiceScheduler ? deps.voiceScheduler.getDebugState() : null;
      const showCue = Boolean(
        typeof document !== "undefined" &&
        document.documentElement &&
        document.documentElement.dataset &&
        document.documentElement.dataset.mode === "showcase" &&
        suspended &&
        vState &&
        vState.hasVoice &&
        !deps.voiceMuted
      );
      ui.audioCasterCue.hidden = !showCue;
    }
    if (ui.audioStatusLine) {
      ui.audioStatusLine.classList.toggle("suspended", suspended);
      ui.audioStatusLine.classList.toggle("muted", !deps.sfxEnabled);
      ui.audioStatusLine.textContent = !deps.sfxEnabled
        ? "Sound muted"
        : suspended
          ? "Sound ready — press M or toggle Master Audio"
          : "Audio active";
    }
    if (ui.mobileAudioBtn) {
      ui.mobileAudioBtn.classList.toggle("sfx-on", deps.sfxEnabled);
      ui.mobileAudioBtn.classList.toggle("sfx-off", !deps.sfxEnabled);
      ui.mobileAudioBtn.classList.toggle("sfx-suspended", suspended);
      ui.mobileAudioBtn.setAttribute(
        "aria-label",
        !deps.sfxEnabled ? "Audio mixer (muted)" : suspended ? "Audio mixer (tap to enable sound)" : "Audio mixer"
      );
      ui.mobileAudioBtn.title = !deps.sfxEnabled
        ? "Audio muted — tap for audio mixer"
        : suspended
          ? "Tap for audio mixer & to enable sound"
          : "Audio mixer";
    }
    const showSoundHint =
      document.documentElement.dataset.mode === "showcase" &&
      deps.sfxEnabled &&
      !testMode &&
      !muteMode &&
      supported &&
      !running;
    if (ui.soundHint) {
      ui.soundHint.hidden = !showSoundHint;
    }
    refreshVoiceUI();
    syncAudioPollTimer();
  }
  SFX.setOnUnlock(refreshAudioUI);
  refreshAudioUI();

  function handleAudioToggle({ isTrusted = false } = {}) {
    // Trusted click / [M] outside ?test=1 / ?mute=1 while WebAudio is suspended unlocks
    // audio cleanly without muting. Synthetic/non-trusted or ?test=1 / ?mute=1 clicks
    // toggle mute directly without creating an AudioContext or fetching samples.
    if (isTrusted && !testMode && deps.sfxEnabled && SFX.isSupported() && !SFX.isRunning()) {
      if (!muteMode) {
        SFX.unlock();
        refreshAudioUI();
        setTimeout(refreshAudioUI, 80);
        return;
      }
    }
    deps.sfxEnabled = !deps.sfxEnabled;
    if (!testMode && !muteMode && !forceAudioParamEarly) {
      try {
        if (!deps.sfxEnabled) localStorage.setItem(MUTE_KEY, "1");
        else localStorage.removeItem(MUTE_KEY);
      } catch (_) { /* storage unavailable */ }
    }
    if (!deps.sfxEnabled) {
      SFX.stopFlashRing();
      SFX.setRoomToneActive(false);
      if (deps.voiceScheduler) deps.voiceScheduler.stop();
      if (deps.commsAudio && typeof deps.commsAudio.reset === "function") deps.commsAudio.reset();
      SFX.setSpeechDuck(false);
    } else if (isTrusted && !testMode && !muteMode) {
      SFX.unlock();
      setTimeout(refreshAudioUI, 80);
    }
    refreshAudioUI();
  }
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        SFX.setRoomToneActive(false);
        syncAudioPollTimer();
      } else {
        deps.lastRenderMs = performance.now();
        refreshAudioUI();
      }
    });
  }

  return {
    SFX,
    handleAudioToggle,
    handleVoiceToggle,
    refreshAudioUI,
    refreshVoiceUI,
  };
}
