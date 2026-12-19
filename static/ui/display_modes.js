/**
 * Pure Display Mode Presets, Settings State Machine, Legacy Migration,
 * Auto-Density & Auto-PiP Hysteresis for TactiSwarm Viewer.
 *
 * Zero DOM dependencies so every rule runs directly in Node.js unit tests
 * and in the browser ES module shell (`viewer/ui/chrome.js`).
 */

export const DISPLAY_PREFS_KEY = "tactiswarm.ui.v2";
export const LEGACY_PREFS_KEY = "tactiswarm.ui.v1";

export const DISPLAY_MODE_ORDER = Object.freeze([
  "broadcast",
  "tactical",
  "focus",
  "cinema",
]);

export const DISPLAY_MODE_META = Object.freeze({
  broadcast: Object.freeze({
    id: "broadcast",
    label: "Broadcast",
    shortLabel: "Broadcast",
    hotkey: "⇧1",
    subtitle: "Clean esports HUD, zero center occlusion",
  }),
  tactical: Object.freeze({
    id: "tactical",
    label: "Tactical",
    shortLabel: "Tactical",
    hotkey: "⇧2",
    subtitle: "Full AI telemetry, ticker, radio & JEPA",
  }),
  focus: Object.freeze({
    id: "focus",
    label: "Focus",
    shortLabel: "Focus",
    hotkey: "⇧3 · H",
    subtitle: "Minimal HUD for pure firefight clarity",
  }),
  cinema: Object.freeze({
    id: "cinema",
    label: "Cinema",
    shortLabel: "Cinema",
    hotkey: "⇧4 · U",
    subtitle: "Full-bleed arena, auto-hiding chrome",
  }),
  custom: Object.freeze({
    id: "custom",
    label: "Custom",
    shortLabel: "Custom",
    hotkey: "",
    subtitle: "Customized overlay selection",
  }),
});

export const DISPLAY_PRESETS = Object.freeze({
  broadcast: Object.freeze({
    momentAlerts: "ribbon",
    roundSummary: "card",
    gauges: true,
    killFeed: true,
    killFeedMaxRows: 5,
    eventTicker: false,
    captions: true,
    captionRatings: false,
    pipMode: "auto",
    nameplates: "full",
    radioBubbles: false,
    deathMarkers: true,
    jepaGhosts: false,
    soundRings: false,
    cameraShake: true,
    autoCam: true,
    hudDensity: "auto",
    autoHideChrome: true,
    stepControls: "auto",
  }),
  tactical: Object.freeze({
    momentAlerts: "ribbon",
    roundSummary: "card",
    gauges: true,
    killFeed: true,
    killFeedMaxRows: 5,
    eventTicker: true,
    captions: true,
    captionRatings: false,
    pipMode: "auto",
    nameplates: "full",
    radioBubbles: true,
    deathMarkers: true,
    jepaGhosts: true,
    soundRings: true,
    cameraShake: true,
    autoCam: false,
    hudDensity: "auto",
    autoHideChrome: false,
    stepControls: "always",
  }),
  focus: Object.freeze({
    momentAlerts: "off",
    roundSummary: "strip",
    gauges: false,
    killFeed: true,
    killFeedMaxRows: 3,
    eventTicker: false,
    captions: false,
    captionRatings: false,
    pipMode: "off",
    nameplates: "compact",
    radioBubbles: false,
    deathMarkers: false,
    jepaGhosts: false,
    soundRings: false,
    cameraShake: true,
    autoCam: true,
    hudDensity: "compact",
    autoHideChrome: true,
    stepControls: "auto",
  }),
  cinema: Object.freeze({
    momentAlerts: "off",
    roundSummary: "off",
    gauges: false,
    killFeed: false,
    killFeedMaxRows: 3,
    eventTicker: false,
    captions: false,
    captionRatings: false,
    pipMode: "off",
    nameplates: "off",
    radioBubbles: false,
    deathMarkers: false,
    jepaGhosts: false,
    soundRings: false,
    cameraShake: true,
    autoCam: true,
    hudDensity: "compact",
    autoHideChrome: true,
    stepControls: "auto",
  }),
});

export const PRESET_SETTING_KEYS = Object.freeze(Object.keys(DISPLAY_PRESETS.broadcast));

const VALID_MOMENT_ALERTS = new Set(["ribbon", "pill", "off"]);
const VALID_ROUND_SUMMARY = new Set(["card", "strip", "off"]);
const VALID_PIP_MODE = new Set(["auto", "always", "off"]);
const VALID_NAMEPLATES = new Set(["full", "compact", "off"]);
const VALID_DENSITY = new Set(["auto", "standard", "compact"]);
const VALID_STEP_CONTROLS = new Set(["auto", "always"]);

export function getPresetSettings(mode) {
  const key = DISPLAY_PRESETS[mode] ? mode : "broadcast";
  return { ...DISPLAY_PRESETS[key] };
}

function parseBoolParam(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim().toLowerCase();
  if (["1", "true", "on", "yes"].includes(s)) return true;
  if (["0", "false", "off", "no"].includes(s)) return false;
  return null;
}

export function sanitizeDisplaySettings(raw = {}, base = DISPLAY_PRESETS.broadcast) {
  const src = raw && typeof raw === "object" ? raw : {};
  const out = { ...base };

  if (VALID_MOMENT_ALERTS.has(src.momentAlerts)) out.momentAlerts = src.momentAlerts;
  if (VALID_ROUND_SUMMARY.has(src.roundSummary)) out.roundSummary = src.roundSummary;
  if (typeof src.gauges === "boolean") out.gauges = src.gauges;
  if (typeof src.killFeed === "boolean") out.killFeed = src.killFeed;
  if (src.killFeedMaxRows === 3 || src.killFeedMaxRows === 5) out.killFeedMaxRows = src.killFeedMaxRows;
  if (typeof src.eventTicker === "boolean") out.eventTicker = src.eventTicker;
  if (typeof src.captions === "boolean") out.captions = src.captions;
  if (typeof src.captionRatings === "boolean") out.captionRatings = src.captionRatings;
  if (VALID_PIP_MODE.has(src.pipMode)) out.pipMode = src.pipMode;
  if (VALID_NAMEPLATES.has(src.nameplates)) out.nameplates = src.nameplates;
  if (typeof src.radioBubbles === "boolean") out.radioBubbles = src.radioBubbles;
  if (typeof src.deathMarkers === "boolean") out.deathMarkers = src.deathMarkers;
  if (typeof src.jepaGhosts === "boolean") out.jepaGhosts = src.jepaGhosts;
  if (typeof src.soundRings === "boolean") out.soundRings = src.soundRings;
  if (typeof src.cameraShake === "boolean") out.cameraShake = src.cameraShake;
  if (typeof src.autoCam === "boolean") out.autoCam = src.autoCam;
  if (VALID_DENSITY.has(src.hudDensity)) out.hudDensity = src.hudDensity;
  if (typeof src.autoHideChrome === "boolean") out.autoHideChrome = src.autoHideChrome;
  if (VALID_STEP_CONTROLS.has(src.stepControls)) out.stepControls = src.stepControls;

  return out;
}

export function inferDisplayMode(settings) {
  for (const modeId of DISPLAY_MODE_ORDER) {
    const preset = DISPLAY_PRESETS[modeId];
    let matches = true;
    for (const k of PRESET_SETTING_KEYS) {
      if (settings[k] !== preset[k]) {
        matches = false;
        break;
      }
    }
    if (matches) return modeId;
  }
  return "custom";
}

/**
 * Migrate legacy `tactiswarm.ui.v1` storage objects into the v2 display settings shape.
 */
export function migrateLegacyPrefs(v1) {
  if (!v1 || typeof v1 !== "object") return {};
  const patch = {};
  if (typeof v1.quietMode === "boolean") {
    patch.momentAlerts = v1.quietMode ? "off" : "ribbon";
  }
  if (typeof v1.showGauges === "boolean") patch.gauges = v1.showGauges;
  if (typeof v1.showCaptions === "boolean") patch.captions = v1.showCaptions;
  if (typeof v1.showNameplates === "boolean") {
    patch.nameplates = v1.showNameplates ? "full" : "off";
  }
  if (typeof v1.showRadio === "boolean") patch.radioBubbles = v1.showRadio;
  if (typeof v1.showPip === "boolean") {
    patch.pipMode = v1.showPip ? "auto" : "off";
  }
  if (typeof v1.shakeEnabled === "boolean") patch.cameraShake = v1.shakeEnabled;
  if (typeof v1.drawerOpen === "boolean") patch.drawerOpen = v1.drawerOpen;
  if (typeof v1.activeTab === "string") patch.activeTab = v1.activeTab;
  return patch;
}

/**
 * Resolve initial display state with strict precedence:
 * 1. Explicit URL query params
 * 2. ?test=1 (bypasses localStorage -> deterministic Broadcast defaults + URL overrides)
 * 3. localStorage v2 (or migrated v1)
 * 4. Broadcast preset defaults
 */
export function resolveInitialDisplayState({
  urlParams = new URLSearchParams(),
  storageV2 = null,
  storageV1 = null,
  testMode = false,
  viewDefaults = {},
} = {}) {
  const getParam = (k) => (typeof urlParams.get === "function" ? urlParams.get(k) : null);

  let settings = getPresetSettings("broadcast");
  let lastPreset = "broadcast";
  let lastActiveMoment = "ribbon";
  let lastActiveNameplates = "full";
  let perfHud = false;

  // Apply showcase / viewDefaults overrides if explicitly false/true
  if (viewDefaults && typeof viewDefaults === "object") {
    if (typeof viewDefaults.ghosts === "boolean") settings.jepaGhosts = viewDefaults.ghosts;
    if (typeof viewDefaults.soundRings === "boolean") settings.soundRings = viewDefaults.soundRings;
    if (viewDefaults.nameplates === false) settings.nameplates = "off";
    if (viewDefaults.captions === false) settings.captions = false;
    if (viewDefaults.quiet === true) settings.momentAlerts = "off";
    if (typeof viewDefaults.autoCam === "boolean") settings.autoCam = viewDefaults.autoCam;
  }

  // Persisted state (bypassed in ?test=1)
  if (!testMode) {
    if (storageV2 && typeof storageV2 === "object") {
      const storedSettings = storageV2.settings && typeof storageV2.settings === "object"
        ? storageV2.settings
        : storageV2;
      settings = sanitizeDisplaySettings(storedSettings, settings);
      if (DISPLAY_PRESETS[storageV2.lastPreset]) lastPreset = storageV2.lastPreset;
      if (storageV2.lastActiveMoment === "ribbon" || storageV2.lastActiveMoment === "pill") {
        lastActiveMoment = storageV2.lastActiveMoment;
      }
      if (storageV2.lastActiveNameplates === "full" || storageV2.lastActiveNameplates === "compact") {
        lastActiveNameplates = storageV2.lastActiveNameplates;
      }
      if (typeof storageV2.perfHud === "boolean") perfHud = storageV2.perfHud;
    } else if (storageV1 && typeof storageV1 === "object") {
      settings = sanitizeDisplaySettings(migrateLegacyPrefs(storageV1), settings);
    }
  }

  // Explicit ?mode= preset override
  const rawMode = (getParam("mode") || "").trim().toLowerCase();
  if (DISPLAY_PRESETS[rawMode]) {
    settings = getPresetSettings(rawMode);
    lastPreset = rawMode;
  }

  // Explicit per-setting URL overrides (highest precedence)
  const pGhosts = parseBoolParam(getParam("ghosts"));
  if (pGhosts !== null) settings.jepaGhosts = pGhosts;

  const pRings = parseBoolParam(getParam("rings"));
  if (pRings !== null) settings.soundRings = pRings;

  const pRadio = parseBoolParam(getParam("radio"));
  if (pRadio !== null) settings.radioBubbles = pRadio;

  const pGauges = parseBoolParam(getParam("gauges"));
  if (pGauges !== null) settings.gauges = pGauges;

  const pCaptions = parseBoolParam(getParam("captions"));
  if (pCaptions !== null) settings.captions = pCaptions;

  const pRate = parseBoolParam(getParam("rate"));
  if (pRate !== null) settings.captionRatings = pRate;

  const pKillfeed = parseBoolParam(getParam("killfeed"));
  if (pKillfeed !== null) settings.killFeed = pKillfeed;

  const pTicker = parseBoolParam(getParam("ticker"));
  if (pTicker !== null) settings.eventTicker = pTicker;

  const pQuiet = parseBoolParam(getParam("quiet"));
  if (pQuiet !== null) {
    settings.momentAlerts = pQuiet ? "off" : "ribbon";
  }
  const rawMoments = (getParam("moments") || "").trim().toLowerCase();
  if (VALID_MOMENT_ALERTS.has(rawMoments)) settings.momentAlerts = rawMoments;

  const rawNameplates = (getParam("nameplates") || "").trim().toLowerCase();
  if (VALID_NAMEPLATES.has(rawNameplates)) {
    settings.nameplates = rawNameplates;
  } else {
    const pNp = parseBoolParam(rawNameplates || null);
    if (pNp !== null) settings.nameplates = pNp ? "full" : "off";
  }

  const rawPip = (getParam("pip") || "").trim().toLowerCase();
  if (VALID_PIP_MODE.has(rawPip)) {
    settings.pipMode = rawPip;
  } else {
    const pPip = parseBoolParam(rawPip || null);
    if (pPip !== null) settings.pipMode = pPip ? "always" : "off";
  }

  const pPerf = parseBoolParam(getParam("perf"));
  if (pPerf !== null) perfHud = pPerf;

  const pAutoCam = parseBoolParam(getParam("autocam"));
  if (pAutoCam !== null) settings.autoCam = pAutoCam;

  if (settings.momentAlerts !== "off") lastActiveMoment = settings.momentAlerts;
  if (settings.nameplates !== "off") lastActiveNameplates = settings.nameplates;

  const mode = inferDisplayMode(settings);
  if (mode !== "custom") lastPreset = mode;

  return {
    mode,
    lastPreset,
    lastActiveMoment,
    lastActiveNameplates,
    perfHud,
    settings,
  };
}

export function applyPreset(state, modeId) {
  const target = DISPLAY_PRESETS[modeId] ? modeId : "broadcast";
  const nextSettings = getPresetSettings(target);
  return {
    ...state,
    mode: target,
    lastPreset: target,
    lastActiveMoment: nextSettings.momentAlerts !== "off" ? nextSettings.momentAlerts : state.lastActiveMoment,
    lastActiveNameplates: nextSettings.nameplates !== "off" ? nextSettings.nameplates : state.lastActiveNameplates,
    settings: nextSettings,
  };
}

export function applySettingPatch(state, patch) {
  const nextSettings = sanitizeDisplaySettings(patch, state.settings);
  const mode = inferDisplayMode(nextSettings);
  return {
    ...state,
    mode,
    lastPreset: mode !== "custom" ? mode : state.lastPreset,
    lastActiveMoment: nextSettings.momentAlerts !== "off" ? nextSettings.momentAlerts : state.lastActiveMoment,
    lastActiveNameplates: nextSettings.nameplates !== "off" ? nextSettings.nameplates : state.lastActiveNameplates,
    settings: nextSettings,
  };
}

export function computeEffectiveDensity(hudDensity, stageWidth) {
  if (hudDensity === "compact") return "compact";
  if (hudDensity === "standard") return "standard";
  return Number(stageWidth) > 0 && Number(stageWidth) < 1120 ? "compact" : "standard";
}

/**
 * Auto-PiP hysteresis rule:
 * - "always" -> true (in 2.5D)
 * - "off"    -> false
 * - "auto"   -> show when zoom > 1.15 or following; hide when zoom <= 1.08 and not following
 */
export function computeAutoPipVisible({
  pipMode = "auto",
  renderMode = "2.5d",
  zoom = 1.0,
  followAgentId = null,
  prevVisible = false,
} = {}) {
  if (renderMode !== "2.5d") return false;
  if (pipMode === "always") return true;
  if (pipMode === "off") return false;
  if (followAgentId !== null && followAgentId !== undefined) return true;
  const z = Number(zoom) || 1.0;
  if (z > 1.15) return true;
  if (z <= 1.08) return false;
  return Boolean(prevVisible);
}

/**
 * Shorten checkpoint matchup labels for the compact top-bar pill.
 * e.g. "aim_clb_s42_latest.pt (70.8% WR)" -> "s42"
 */
export function compactCheckpointTag(label) {
  const clean = String(label || "")
    .replace(/\s*\([^)]*\)\s*$/, "")
    .replace(/\.pt$/i, "")
    .trim();
  if (!clean) return "model";
  const stageMatch = clean.match(/(?:^|[_\-\s])(s\d+)(?:[_\-\s]|$)/i);
  if (stageMatch) return stageMatch[1].toLowerCase();
  const compact = clean.replace(/^aim[_\-\s]+/i, "").replace(/[_\-\s]+latest$/i, "");
  return compact.length > 14 ? compact.slice(0, 13) + "…" : compact;
}

export function compactMatchupLabel(blueLabel, redLabel) {
  return `${compactCheckpointTag(blueLabel)} vs ${compactCheckpointTag(redLabel)}`;
}
