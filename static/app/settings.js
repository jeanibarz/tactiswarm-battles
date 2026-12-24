// Extracted from viewer/index.html (Wave 2-A ES-module split).
// Pure structural extraction: zero behavior change; explicit dependencies via `deps`.
export function createSettingsController(deps) {
  const {
    CALLOUT_CATALOG,
    DEFAULT_INSTANT_REPLAY_SPEED,
    MAP_H,
    MAP_W,
    POLICY_HZ,
    applyPreset,
    applySettingPatch,
    arenaStage,
    buildCallsignToAgentIdMap,
    canvasFrame,
    chrome,
    clamp,
    clearReplayAudioDedupe,
    computeAutoPipVisible,
    computeReplayClockSeconds,
    countUniqueTicks,
    createCommsAudio,
    createCommsState,
    createVoiceScheduler,
    enterReplayMode,
    exitReplayMode,
    findEndHoldStartIdx,
    formatRatingsJsonl,
    getActiveMomentTimeline,
    getDisplayFrame,
    humanState,
    instantReplayMachine,
    loadRadioVoiceEnabled,
    loadRadioVolume,
    loadRatings,
    loadVoiceVolume,
    mergeVoiceDurationsIntoCommentary,
    muteMode,
    normalizeCommentaryDoc,
    playReplayFrameAudio,
    ratingKey,
    refreshBroadcastGauges,
    refreshKillFeed,
    refreshMomentBanner,
    refreshVoiceUI,
    renderCaptionOverlay,
    renderGaugesHud,
    renderInstantReplayOverlay,
    replayState,
    resizeArena,
    resolveInitialDisplayState,
    resolveInstantReplayCameraFrame,
    resolveInstantReplayFixedCamera,
    saveRatings,
    selectActiveCaption,
    sendHumanInput,
    setFollowTarget,
    setLineRating,
    showToast,
    showcaseTickToIdx,
    summarizeRatings,
    teamIdentity,
    testMode,
    ui,
    updateHudFromFrame,
    updateReplayBarUI,
    updateRoundEndUi,
    urlParams,
    viewDefaults,
  } = deps;

  // ================= DISPLAY MODES & HUD SETTINGS (`tactiswarm.ui.v2`) =================
  // Precedence: explicit URL params > ?test=1 (bypasses storage) > localStorage v2 (or migrated v1)
  // > Broadcast preset. Every overlay flag below is derived from `displayState` in applyDisplayVars().
  const isShowcaseBoot = document.documentElement.dataset.mode === "showcase";
  const savedUiPrefs = chrome.getUiPrefs();
  deps.clutchSlowMoEnabled = testMode
    ? false
    : typeof savedUiPrefs.clutchEnabled === "boolean"
      ? savedUiPrefs.clutchEnabled
      : isShowcaseBoot;
  if (ui.clutchToggle) ui.clutchToggle.classList.toggle("active", deps.clutchSlowMoEnabled);
  const displayStorage = chrome.getStorageSnapshots();
  deps.displayState = resolveInitialDisplayState({
    urlParams,
    storageV2: displayStorage.v2,
    storageV1: displayStorage.v1,
    testMode,
    viewDefaults,
  });
  if (deps.displayState.perfHud) deps.showPerfHud = true;
  let displayStateBeforeToggle = null; // restored when H / U toggles Focus / Cinema back off
  deps.roundCardDismissedKey = "";

  function applyDisplayVars() {
    const ds = deps.displayState.settings;
    deps.showNameplates = ds.nameplates !== "off";
    deps.compactNameplates = ds.nameplates === "compact";
    deps.showCaptions = ds.captions;
    deps.showGhosts = ds.jepaGhosts;
    deps.showSoundRings = ds.soundRings;
    deps.showRadio = ds.radioBubbles;
    deps.showGauges = ds.gauges;
    deps.quietMode = ds.momentAlerts === "off";
    deps.momentStyle = ds.momentAlerts === "pill" ? "pill" : "ribbon";
    deps.shakeEnabled = ds.cameraShake && !deps.prefersReducedMotion;
    deps.autoCamEnabled = Boolean(ds.autoCam) && !deps.prefersReducedMotion;
    deps.showDeathMarkers = ds.deathMarkers;
    deps.showTicker = ds.eventTicker;
    deps.showKillFeed = ds.killFeed;
    deps.pipMode = ds.pipMode;
    const rootDs = document.documentElement.dataset;
    rootDs.hudKillfeed = ds.killFeed ? "1" : "0";
    rootDs.hudTicker = ds.eventTicker ? "1" : "0";
    rootDs.kfRows = String(ds.killFeedMaxRows);
    rootDs.stepControls = ds.stepControls;
    rootDs.roundSummary = ds.roundSummary;
    if (!deps.showTicker && ui.eventTicker) ui.eventTicker.replaceChildren();
  }
  applyDisplayVars();

  // Play-of-the-Round Instant Replay (#430): stored alongside clutchEnabled outside PRESET_SETTING_KEYS
  deps.instantReplayEnabled = testMode
    ? false
    : typeof savedUiPrefs.instantReplayEnabled === "boolean"
      ? savedUiPrefs.instantReplayEnabled
      : isShowcaseBoot;
  function syncInstantReplayToggleUI() {
    if (!ui.instantReplayToggle) return;
    ui.instantReplayToggle.classList.toggle("on", deps.instantReplayEnabled);
    ui.instantReplayToggle.setAttribute("aria-pressed", String(deps.instantReplayEnabled));
    const st = ui.instantReplayToggle.querySelector("[data-state]");
    if (st) st.textContent = deps.instantReplayEnabled ? "ON" : "OFF";
  }
  syncInstantReplayToggleUI();

  function syncInstantReplayUi() {
    const st = instantReplayMachine.getState();
    const active = Boolean(st.active && replayState.isInstantReplay);
    if (canvasFrame) canvasFrame.classList.toggle("is-instant-replay", active);
    if (arenaStage && arenaStage !== canvasFrame) arenaStage.classList.toggle("is-instant-replay", active);
    renderInstantReplayOverlay(
      ui.instantReplayOverlay,
      active ? st : { phase: st.phase, active: false },
      { onSkip: skipInstantReplay }
    );
  }

  function isMidSeriesShowcaseRound(detail) {
    const ptr = detail && detail.meta && detail.meta.league;
    const S = window.TactiSwarmShowcase;
    const L = window.TactiSwarmLeague;
    if (!ptr || !S || !L || typeof S.manifest !== "function" || typeof L.filmedBattles !== "function") {
      return false;
    }
    const manifest = S.manifest();
    const matches = manifest && manifest.league && Array.isArray(manifest.league.matches)
      ? manifest.league.matches
      : null;
    if (!matches) return false;
    const match = matches.find((m) => m && m.id === ptr.match);
    if (!match) return false;
    const filmed = L.filmedBattles(match);
    if (!Array.isArray(filmed) || filmed.length <= 1) return false;
    return filmed[filmed.length - 1] !== detail.battle;
  }

  function handoffInstantReplayEnd(saved) {
    if (!saved || !saved.detail) return;
    const S = window.TactiSwarmShowcase;
    if (!S) return;
    if (typeof S.pos === "function" && saved.pos !== undefined && S.pos() !== saved.pos) return;
    if (saved.battleKey && deps.instantReplayBattleKey && saved.battleKey !== deps.instantReplayBattleKey) return;
    const proceed = window.dispatchEvent(
      new CustomEvent("tactiswarm:showcase-battle-end", {
        cancelable: true,
        detail: { ...saved.detail, instantReplayDone: true },
      })
    );
    if (proceed && typeof S.next === "function") {
      S.next(1).catch((err) => {
        console.error("Next battle failed to load:", err);
        setTimeout(() => {
          if (typeof S.pos === "function" && saved.pos !== undefined && S.pos() !== saved.pos) return;
          if (saved.battleKey && deps.instantReplayBattleKey && saved.battleKey !== deps.instantReplayBattleKey) return;
          S.next(1).catch(() => {});
        }, 3000);
      });
    }
  }

  function computeInstantReplayCamForIdx(idx) {
    const irSt = instantReplayMachine.getState();
    if (!irSt.active || !irSt.moment || !irSt.window) return null;
    const buf = replayState.frozenBuf;
    if (!Array.isArray(buf) || buf.length === 0) return null;
    const safeIdx = clamp(idx, 0, buf.length - 1);
    const aspect = deps.frameW3D / Math.max(1, deps.frameH3D);
    const soundHintVisible = Boolean(ui.soundHint && !ui.soundHint.hidden);
    const isVisibleInView = (deps.renderMode === "2.5d" && deps.diorama && typeof deps.diorama.isPointVisible === "function")
      ? (x, y, team, ag) => deps.diorama.isPointVisible(x, y, team, ag)
      : null;
    // Full-visibility (X-Ray) short highlight clips hold one fixed max-zoom camera
    // across the clip (zero movement). Honest Blue/Red FoW keeps per-frame tracking
    // so future positions never leak through fog of war.
    if (deps.viewMode === "xray" && typeof resolveInstantReplayFixedCamera === "function") {
      const mw = (deps.mapData && deps.mapData.w) || MAP_W;
      const mh = (deps.mapData && deps.mapData.h) || MAP_H;
      const fixedKey = `${irSt.moment.id || ""}:${irSt.window.startIdx}-${irSt.window.endIdx}:${Math.round(aspect * 20)}:${soundHintVisible ? 1 : 0}:${mw}x${mh}`;
      if (deps.instantReplayFixedCamKey === fixedKey && deps.instantReplayFixedCam !== undefined) {
        return deps.instantReplayFixedCam;
      }
      const fixed = resolveInstantReplayFixedCamera(irSt.moment, buf, irSt.window, {
        callsignRegistry: deps.callsignRegistry,
        callsignMap: deps.instantReplayCallsignMap,
        mapMeta: deps.mapData || { w: MAP_W, h: MAP_H },
        viewportAspect: aspect,
        soundHintVisible,
      });
      deps.instantReplayFixedCamKey = fixedKey;
      deps.instantReplayFixedCam = fixed;
      return fixed;
    }
    return resolveInstantReplayCameraFrame(irSt.moment, buf, safeIdx, {
      callsignRegistry: deps.callsignRegistry,
      callsignMap: deps.instantReplayCallsignMap,
      mapMeta: deps.mapData || { w: MAP_W, h: MAP_H },
      viewportAspect: aspect,
      isVisibleInView,
      soundHintVisible,
      lastAnchor: deps.instantReplayLastCam,
    });
  }

  function syncSpectatorCamFromDiorama() {
    if (deps.renderMode === "2.5d" && !humanState.active && deps.diorama && typeof deps.diorama.getCameraState === "function" && deps.mapData) {
      try {
        const acam = deps.diorama.getCameraState();
        if (acam && Number.isFinite(acam.targetX) && Number.isFinite(acam.targetZ)) {
          deps.SFX.setSpectatorCamera(acam.targetX, acam.targetZ, acam.zoom, deps.mapData.w || MAP_W, deps.mapData.h || MAP_H, deps.mapData.tiles || null);
          return true;
        }
      } catch (_) {}
    }
    deps.SFX.setSpectatorCamera(null);
    return false;
  }

  function unlockInstantReplayCamera() {
    if (deps.instantReplayCamUnlocked) return;
    deps.instantReplayCamUnlocked = true;
    deps.instantReplayNeedSnap = false;
    deps.instantReplayLastCam = null;
    deps.instantReplayFixedCam = undefined;
    deps.instantReplayFixedCamKey = "";
    if (deps.renderMode === "2.5d" && deps.diorama && typeof deps.diorama.clearCameraTarget === "function") {
      try { deps.diorama.clearCameraTarget(); } catch (_) {}
    }
  }

  function resetReplayCameraState({ restoreOverview = false, instant = false } = {}) {
    const wasUnlocked = deps.instantReplayCamUnlocked;
    deps.instantReplayLastCam = null;
    deps.instantReplayFixedCam = undefined;
    deps.instantReplayFixedCamKey = "";
    deps.instantReplayCallsignMap = null;
    deps.instantReplayNeedSnap = false;
    deps.instantReplayCamUnlocked = false;
    if (deps.renderMode === "2.5d" && deps.diorama) {
      if (typeof deps.diorama.clearCameraTarget === "function") {
        try { deps.diorama.clearCameraTarget(); } catch (_) {}
      }
      if (restoreOverview && !wasUnlocked && typeof deps.diorama.resetCamera === "function") {
        try { deps.diorama.resetCamera(instant); } catch (_) {}
      }
    }
  }

  function abortInstantReplay({ resetBattleKey = null } = {}) {
    const wasActive = replayState.isInstantReplay || instantReplayMachine.getState().active;
    // Preserve pending battle-end on manual inspect (step/scrub/marker) so leaving replay
    // (LIVE / KeyL / reaching end) still delivers markWatched/.lg-card/autoplay (B1).
    instantReplayMachine.abort({ clearPending: resetBattleKey !== null });
    if (resetBattleKey !== null) {
      deps.instantReplayBattleKey = resetBattleKey;
      instantReplayMachine.reset(resetBattleKey);
    }
    replayState.isInstantReplay = false;
    replayState.speedOverride = null;
    if (wasActive || resetBattleKey !== null) {
      clearReplayAudioDedupe();
      deps.SFX.resetReplayTrackers();
    }
    resetReplayCameraState({ restoreOverview: resetBattleKey !== null, instant: true });
    if (wasActive || ui.instantReplayOverlay?.classList.contains("is-active")) {
      deps.SFX.flushAcoustics();
      if (wasActive) deps.SFX.playReplayTransition("exit", { reducedMotion: deps.prefersReducedMotion });
      deps.SFX.setTimeScale(1.0);
      syncInstantReplayUi();
    }
  }

  function skipInstantReplay() {
    const res = instantReplayMachine.skip();
    if (!res.shouldHandoff) return;
    replayState.isInstantReplay = false;
    replayState.speedOverride = null;
    clearReplayAudioDedupe();
    deps.SFX.resetReplayTrackers();
    resetReplayCameraState({ restoreOverview: true, instant: deps.prefersReducedMotion || testMode });
    deps.SFX.flushAcoustics();
    deps.SFX.playReplayTransition("exit", { reducedMotion: deps.prefersReducedMotion });
    deps.SFX.setTimeScale(1.0);
    exitReplayMode({ flushPendingEnd: false });
    syncInstantReplayUi();
    handoffInstantReplayEnd(res.pendingEnd);
  }

  function completeInstantReplay() {
    const saved = instantReplayMachine.takePendingEnd();
    replayState.isInstantReplay = false;
    replayState.speedOverride = null;
    clearReplayAudioDedupe();
    deps.SFX.resetReplayTrackers();
    resetReplayCameraState({ restoreOverview: true, instant: deps.prefersReducedMotion || testMode });
    deps.SFX.flushAcoustics();
    deps.SFX.playReplayTransition("exit", { reducedMotion: deps.prefersReducedMotion });
    deps.SFX.setTimeScale(1.0);
    exitReplayMode({ flushPendingEnd: false });
    syncInstantReplayUi();
    handoffInstantReplayEnd(saved);
  }

  function startInstantReplayForEvent(ev, opts = {}) {
    if (!isShowcaseBoot && !opts.force) return false;
    const detail = (ev && ev.detail) || {};
    const buf = deps.liveReplayBuf;
    const totalFrames = Array.isArray(buf) ? buf.length : 0;
    const timeline = typeof getActiveMomentTimeline === "function" ? getActiveMomentTimeline() : null;
    const moments = timeline && Array.isArray(timeline.moments) ? timeline.moments : [];
    const endHoldStartIdx = findEndHoldStartIdx(buf);
    const uniqueTicks = countUniqueTicks(buf);
    const battleKey =
      (detail.meta && detail.meta.file ? String(detail.meta.file) : "") ||
      deps.instantReplayBattleKey ||
      `battle_${detail.pos ?? 0}`;
    if (opts.force) instantReplayMachine.reset(battleKey);

    const pendingEnd = opts.force ? null : { detail, battleKey, pos: detail.pos };
    const startRes = instantReplayMachine.tryStart({
      battleKey,
      pendingEnd,
      enabled: opts.force ? true : deps.instantReplayEnabled,
      testMode: opts.force ? false : testMode,
      reducedMotion: opts.force ? false : deps.prefersReducedMotion,
      humanActive: humanState.active,
      replayActive: opts.force ? false : replayState.active,
      moments,
      totalFrames,
      endHoldStartIdx,
      uniqueTicks,
      isMidSeriesRound: opts.force ? false : isMidSeriesShowcaseRound(detail),
      tickToIdx: showcaseTickToIdx,
      frames: buf,
      policyHz: POLICY_HZ,
      speed: DEFAULT_INSTANT_REPLAY_SPEED,
    });
    if (!startRes.started) return false;

    deps.instantReplayBattleKey = battleKey;
    deps.instantReplayCamUnlocked = false;
    deps.instantReplayNeedSnap = true;
    deps.instantReplayLastCam = null;
    deps.instantReplayCallsignMap = buildCallsignToAgentIdMap(
      buf.slice(startRes.window.startIdx, startRes.window.endIdx + 1),
      deps.callsignRegistry
    );
    if (deps.followAgentId !== null) setFollowTarget(null);
    clearReplayAudioDedupe();
    deps.SFX.resetReplayTrackers();

    deps.instantReplayEntering = true;
    try {
      replayState.isInstantReplay = true;
      replayState.speedOverride = startRes.speed;
      enterReplayMode(startRes.window.startIdx);
      replayState.playing = true;
      replayState.playAccum = 0;
    } finally {
      deps.instantReplayEntering = false;
    }

    // Lock the replay camera after enterReplayMode() updates mapData.tiles, and sync
    // spectatorCam BEFORE firing frame-0 audio so opening SFX match tight framing (#463/#465).
    // In honest-view FoW (blue/red), wait 1 rAF so diorama.render() refreshes honestObsBuf for startIdx.
    if (deps.renderMode === "2.5d" && !humanState.active && deps.diorama) {
      if (deps.viewMode === "xray") {
        const camGoal = computeInstantReplayCamForIdx(replayState.idx);
        if (camGoal && typeof deps.diorama.setCameraTarget === "function") {
          deps.diorama.setCameraTarget(camGoal.x, camGoal.z, camGoal.zoom, true);
          deps.instantReplayLastCam = camGoal;
        } else if (typeof deps.diorama.resetCamera === "function") {
          try { deps.diorama.resetCamera(true); } catch (_) {}
        }
        deps.instantReplayNeedSnap = false;
      } else {
        if (typeof deps.diorama.resetCamera === "function") {
          try { deps.diorama.resetCamera(true); } catch (_) {}
        }
        deps.instantReplayNeedSnap = true;
      }
      syncSpectatorCamFromDiorama();
    } else {
      deps.SFX.setSpectatorCamera(null);
    }

    deps.SFX.setTimeScale(startRes.speed);
    if (deps.voiceScheduler && typeof deps.voiceScheduler.stop === "function") {
      deps.voiceScheduler.stop();
    }
    commsAudio.reset();
    deps.SFX.playReplayTransition("enter", { reducedMotion: deps.prefersReducedMotion });
    // Dispatch the opening instant-replay frame audio after playing=true and timeScale are set.
    const openingEntry = replayState.frozenBuf[replayState.idx];
    if (openingEntry && openingEntry.frame) playReplayFrameAudio(openingEntry.frame);
    updateReplayBarUI();
    syncInstantReplayUi();
    return true;
  }

  function onShowcaseBattleEndCapture(ev) {
    if (ev && ev.detail && ev.detail.instantReplayDone === true) return;
    if (!startInstantReplayForEvent(ev)) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
  }
  window.addEventListener("tactiswarm:showcase-battle-end", onShowcaseBattleEndCapture, { capture: true });

  window.__instantReplayDebug = {
    getState: () => {
      let camera = null;
      if (deps.renderMode === "2.5d" && deps.diorama && typeof deps.diorama.getCameraState === "function") {
        try {
          const cs = deps.diorama.getCameraState();
          camera = {
            targetX: cs.targetX,
            targetZ: cs.targetZ,
            zoom: cs.zoom,
            goalZoom: cs.goalZoom,
            replayLockActive: Boolean(cs.replayLockActive),
            autoCamActive: Boolean(cs.autoCamActive),
            anchorKind: deps.instantReplayLastCam ? deps.instantReplayLastCam.anchorKind : null,
            unlocked: deps.instantReplayCamUnlocked,
          };
        } catch (_) {}
      }
      return {
        enabled: deps.instantReplayEnabled,
        testMode,
        prefersReducedMotion: deps.prefersReducedMotion,
        speedOverride: replayState.speedOverride,
        isInstantReplay: replayState.isInstantReplay,
        camera,
        ...instantReplayMachine.getState(),
      };
    },
    previewCurrent: () => startInstantReplayForEvent({ detail: { pos: window.TactiSwarmShowcase?.pos?.() ?? 0 } }, { force: true }),
    skip: () => skipInstantReplay(),
    abort: () => {
      abortInstantReplay();
      exitReplayMode();
    },
  };

  function persistDisplayState() {
    chrome.saveUiPrefs({
      settings: deps.displayState.settings,
      lastPreset: deps.displayState.lastPreset,
      lastActiveMoment: deps.displayState.lastActiveMoment,
      lastActiveNameplates: deps.displayState.lastActiveNameplates,
      perfHud: deps.showPerfHud,
    });
  }

  function refreshAfterDisplayChange() {
    syncChrome();
    deps.lastGaugesRenderKey = "";
    deps.lastRoundEndCardKey = "";
    const df = getDisplayFrame();
    const now = performance.now();
    if (df) {
      refreshBroadcastGauges(df);
      refreshKillFeed(df);
      updateRoundEndUi(df);
    } else if (ui.gauges) {
      renderGaugesHud(ui.gauges, { visible: false });
    }
    refreshMomentBanner(df, now);
    refreshCaptionOverlay(df, now);
    deps.pipForceRedraw = true;
  }

  function commitDisplayState(next, { persist = true } = {}) {
    const prevMode = deps.displayState.mode;
    deps.autoCamPaused = false;
    deps.displayState = next;
    applyDisplayVars();
    if (persist) persistDisplayState();
    const enteringMinimal = (next.mode === "focus" || next.mode === "cinema") && prevMode !== next.mode;
    if (enteringMinimal && chrome.isDrawerOpen() && !humanState.active) {
      chrome.setDrawerOpen(false);
    }
    refreshAfterDisplayChange();
    if ((prevMode === "cinema") !== (next.mode === "cinema") && deps.isBooted) {
      requestAnimationFrame(() => resizeArena());
    }
  }

  function setDisplayMode(mode, { fromToggle = false } = {}) {
    if (!fromToggle) {
      // Entering Focus / Cinema from the menu, Settings or Shift+3/4 remembers the full display state
      // so Esc / U / H / the exit pill return to it (not to bare Broadcast); any other pick forgets it.
      const isMinimal = (m) => m === "focus" || m === "cinema";
      if (!isMinimal(mode)) displayStateBeforeToggle = null;
      else if (!isMinimal(deps.displayState.mode) || !displayStateBeforeToggle) displayStateBeforeToggle = deps.displayState;
    }
    const prevMode = deps.displayState.mode;
    commitDisplayState(applyPreset(deps.displayState, mode));
    if (mode === "cinema" && prevMode !== "cinema") {
      showToast("Cinema mode · move to the screen edges for controls · U or Esc to exit", 2600);
    }
  }

  // [H] / [U]: toggle Focus / Cinema and return to the exact previous display state.
  function toggleModeShortcut(mode) {
    if (deps.displayState.mode === mode) {
      const restore = displayStateBeforeToggle;
      displayStateBeforeToggle = null;
      if (restore) commitDisplayState(restore);
      else setDisplayMode("broadcast");
      return;
    }
    if (!displayStateBeforeToggle) displayStateBeforeToggle = deps.displayState;
    setDisplayMode(mode, { fromToggle: true });
  }

  function exitCinemaMode() {
    if (deps.displayState.mode !== "cinema") return false;
    toggleModeShortcut("cinema");
    return true;
  }

  function patchDisplay(patch) {
    displayStateBeforeToggle = null;
    commitDisplayState(applySettingPatch(deps.displayState, patch));
  }

  const SETTING_CYCLES = {
    momentAlerts: ["ribbon", "pill", "off"],
    roundSummary: ["card", "strip", "off"],
    nameplates: ["full", "compact", "off"],
    pipMode: ["auto", "always", "off"],
    hudDensity: ["auto", "standard", "compact"],
    killFeedMaxRows: [5, 3],
  };
  function cycleSetting(key) {
    if (key === "autoCam") {
      toggleAutoCam();
      return;
    }
    const cur = deps.displayState.settings[key];
    const cycle = SETTING_CYCLES[key];
    if (cycle) {
      const idx = cycle.indexOf(cur);
      patchDisplay({ [key]: cycle[(idx + 1) % cycle.length] });
    } else if (typeof cur === "boolean") {
      patchDisplay({ [key]: !cur });
    }
  }

  function toggleAutoCam() {
    if (humanState.active) return;
    if (deps.autoCamEnabled && deps.autoCamPaused) {
      deps.autoCamPaused = false;
      if (deps.followAgentId !== null) setFollowTarget(null);
      syncChrome();
      showToast("Auto-Cam Focus ON (2.5D)", 2000);
      return;
    }
    const next = !deps.autoCamEnabled;
    deps.autoCamPaused = false;
    if (next && deps.followAgentId !== null) setFollowTarget(null);
    patchDisplay({ autoCam: next });
    if (!next && deps.renderMode === "2.5d" && deps.diorama && typeof deps.diorama.resetCamera === "function") {
      try { deps.diorama.resetCamera(); } catch (_) {}
    }
    showToast(next ? "Auto-Cam Focus ON (2.5D)" : "Auto-Cam Focus OFF — overview camera", 2000);
  }

  function yieldAutoCam() {
    if (!deps.autoCamEnabled || deps.autoCamPaused) return;
    deps.autoCamPaused = true;
    syncChrome();
    showToast("Auto-Cam paused · press A to re-enable", 2200);
  }

  function parseControllerFallback(rawCtrl, rawLabel, defaultName) {
    const labelStr = String(rawLabel || "").trim();
    const ctrlStr = String(rawCtrl || "").trim();
    const src = labelStr || ctrlStr;
    if (!src) {
      return { name: defaultName, model: "", modelFull: "", kind: "", elo: null, winOddsPct: null, seriesScore: null, custom: false };
    }
    const low = src.toLowerCase();
    const botNames = { tactical: "Tacticians", hold: "Bunker", rush: "Blitz" };
    if (low in botNames) {
      return {
        name: botNames[low],
        model: `BOT · ${low}`,
        modelFull: `Scripted ${low} bot`,
        kind: "scripted",
        elo: 1400,
        winOddsPct: null,
        seriesScore: null,
        custom: true,
      };
    }
    const cleanLabel = src.replace(/\s*\([^)]*\)\s*$/, "").trim();
    const wrMatch = src.match(/(\d+(?:\.\d+)?)\s*%\s*WR/i);
    const wrPct = wrMatch ? parseFloat(wrMatch[1]) : null;
    let elo = null;
    if (wrPct !== null && Number.isFinite(wrPct)) {
      const p = Math.max(0.01, Math.min(0.99, wrPct / 100));
      elo = Math.round(1400 + 400 * Math.log10(p / (1 - p)));
    }
    const isPt = /\.pt$/i.test(cleanLabel) || /\.pt$/i.test(ctrlStr);
    const baseName = cleanLabel
      .replace(/^.*\//, "")
      .replace(/(_latest|_best)?\.pt$/i, "")
      .trim() || defaultName;
    const ctrlFile = ctrlStr ? ctrlStr.replace(/^.*\//, "") : cleanLabel;
    let model = "";
    if (ctrlStr && ctrlStr.toLowerCase() in botNames) {
      model = `BOT · ${ctrlStr.toLowerCase()}`;
      if (elo === null) elo = 1400;
    } else if (isPt) {
      const lineage = baseName.replace(/_s\d+$/i, "") || baseName;
      model = `JEPA · ${lineage}`;
    } else if (ctrlFile && ctrlFile.toLowerCase() !== baseName.toLowerCase()) {
      model = ctrlFile.replace(/(_latest)?\.pt$/i, "");
    }
    return {
      name: baseName,
      model,
      modelFull: ctrlStr && ctrlStr !== baseName ? `${ctrlFile}${wrPct !== null ? ` · ${wrPct.toFixed(1)}% WR` : ""}` : src,
      kind: isPt ? "learned" : "scripted",
      elo,
      winOddsPct: null,
      seriesScore: null,
      custom: baseName.toUpperCase() !== defaultName,
    };
  }

  function renderTeamIdentityUi() {
    const b = teamIdentity.blue;
    const r = teamIdentity.red;
    const blueName = b.name || "BLUE";
    const redName = r.name || "RED";

    if (ui.blueTeamName) ui.blueTeamName.textContent = blueName;
    if (ui.redTeamName) ui.redTeamName.textContent = redName;

    if (ui.blueTeamElo) {
      const hasElo = Number.isFinite(b.elo);
      ui.blueTeamElo.hidden = !hasElo;
      if (hasElo) ui.blueTeamElo.textContent = String(Math.round(b.elo));
    }
    if (ui.redTeamElo) {
      const hasElo = Number.isFinite(r.elo);
      ui.redTeamElo.hidden = !hasElo;
      if (hasElo) ui.redTeamElo.textContent = String(Math.round(r.elo));
    }

    if (ui.blueTeamModel) {
      const hasModel = Boolean(b.model);
      ui.blueTeamModel.hidden = !hasModel;
      if (hasModel) ui.blueTeamModel.textContent = b.model;
    }
    if (ui.redTeamModel) {
      const hasModel = Boolean(r.model);
      ui.redTeamModel.hidden = !hasModel;
      if (hasModel) ui.redTeamModel.textContent = r.model;
    }

    const fmtTip = (side, sideLabel) => {
      const parts = [`${sideLabel}: ${side.name}`];
      if (side.modelFull || side.model) parts.push(`AI: ${side.modelFull || side.model}`);
      if (Number.isFinite(side.elo)) {
        parts.push(`ELO ${Math.round(side.elo)}${Number.isFinite(side.winOddsPct) ? ` (${side.winOddsPct}% pre-match)` : ""}`);
      }
      parts.push(document.documentElement.dataset.mode === "showcase" ? "Click for battle & roster info" : "Click to switch AI controller");
      return parts.join(" · ");
    };
    if (ui.blueTeamBlock) ui.blueTeamBlock.title = fmtTip(b, "BLUE (CT · Defend)");
    if (ui.redTeamBlock) ui.redTeamBlock.title = fmtTip(r, "RED (T · Attack)");

    const setBgTeamTag = (el, prefix, teamName, elo, suffix, tip) => {
      const nodes = [];
      if (prefix) nodes.push(document.createTextNode(prefix));
      nodes.push(document.createTextNode(teamName));
      if (Number.isFinite(elo)) {
        const eloSpan = document.createElement("span");
        eloSpan.className = "bg-tag-elo";
        eloSpan.textContent = ` · ${Math.round(elo)}`;
        nodes.push(eloSpan);
      }
      if (suffix) nodes.push(document.createTextNode(suffix));
      el.replaceChildren(...nodes);
      el.title = tip;
    };
    if (ui.bgBlueTeamTag) {
      setBgTeamTag(ui.bgBlueTeamTag, "CT · ", blueName, b.elo, "", fmtTip(b, "BLUE (CT · Defend)"));
    }
    if (ui.bgRedTeamTag) {
      setBgTeamTag(ui.bgRedTeamTag, "", redName, r.elo, " · T", fmtTip(r, "RED (T · Attack)"));
    }

    if (ui.rosterBlueName) ui.rosterBlueName.textContent = `CT · ${blueName}`;
    if (ui.rosterRedName) ui.rosterRedName.textContent = `T · ${redName}`;
    if (ui.rosterBlueElo) ui.rosterBlueElo.textContent = Number.isFinite(b.elo) ? `${Math.round(b.elo)}` : "";
    if (ui.rosterRedElo) ui.rosterRedElo.textContent = Number.isFinite(r.elo) ? `${Math.round(r.elo)}` : "";
    if (ui.rosterBlueHdr) ui.rosterBlueHdr.title = fmtTip(b, "BLUE (CT · Defend)");
    if (ui.rosterRedHdr) ui.rosterRedHdr.title = fmtTip(r, "RED (T · Attack)");
  }

  function exhibitionInfoFromMeta(meta) {
    const m = meta && typeof meta === "object" ? meta : {};
    const key = String(m.preset_key || "").trim().toLowerCase();
    const rawName = String(m.preset_name || m.preset_key || "Exhibition").trim() || "Exhibition";
    const nameLow = rawName.toLowerCase();
    if (key === "swarm_8v8" || nameLow.includes("8v8")) {
      return {
        preset_id: 7,
        preset_key: "swarm_8v8",
        preset_name: "Swarm 8v8",
        shortLabel: "8v8",
        chipLabel: "SWARM 8V8",
      };
    }
    if (key === "ricochet_arena" || nameLow.includes("ricochet")) {
      return {
        preset_id: 4,
        preset_key: "ricochet_arena",
        preset_name: "Ricochet Breach",
        shortLabel: "Ricochet",
        chipLabel: "RICOCHET",
      };
    }
    if (key === "total_blackout" || nameLow.includes("blackout")) {
      return {
        preset_id: 1,
        preset_key: "total_blackout",
        preset_name: "Total Blackout",
        shortLabel: "Blackout",
        chipLabel: "TOTAL BLACKOUT",
      };
    }
    const cleanName = rawName.replace(/[^\w\s+&-]/g, "").trim() || "Exhibition";
    const presetIdRaw = m.preset_id;
    const presetId =
      presetIdRaw !== null && presetIdRaw !== undefined && presetIdRaw !== "" && Number.isFinite(Number(presetIdRaw))
        ? Number(presetIdRaw)
        : null;
    return {
      preset_id: presetId,
      preset_key: key || "exhibition",
      preset_name: cleanName,
      shortLabel: cleanName.slice(0, 12).trim() || "Exhibition",
      chipLabel: cleanName.toUpperCase().slice(0, 18).trim() || "EXHIBITION",
    };
  }

  function setTeamIdentity(payload) {
    if (!payload || typeof payload !== "object") return;
    const src = payload.source || "live";
    // Keep richer league, exhibition, or showcase manifest identity intact when /api/state fires for the same battle.
    if (
      src === "live" &&
      (teamIdentity.source === "league" || teamIdentity.source === "showcase" || teamIdentity.source === "exhibition") &&
      document.documentElement.dataset.mode === "showcase"
    ) {
      return;
    }
    const normSide = (raw, role, fallbackName) => {
      if (!raw || typeof raw !== "object") {
        return { name: fallbackName, role, model: "", modelFull: "", kind: "", elo: null, winOddsPct: null, seriesScore: null, custom: false };
      }
      const name = String(raw.name || fallbackName).trim() || fallbackName;
      return {
        name,
        role,
        model: String(raw.model || "").trim(),
        modelFull: String(raw.modelFull || raw.model_full || raw.model || "").trim(),
        kind: String(raw.kind || "").trim(),
        elo: Number.isFinite(Number(raw.elo)) && raw.elo !== null ? Math.round(Number(raw.elo)) : null,
        winOddsPct: Number.isFinite(Number(raw.winOddsPct)) && raw.winOddsPct !== null ? Math.round(Number(raw.winOddsPct)) : null,
        seriesScore: Number.isFinite(Number(raw.seriesScore)) && raw.seriesScore !== null ? Number(raw.seriesScore) : null,
        custom: name.toUpperCase() !== fallbackName,
      };
    };
    teamIdentity.source = src;
    teamIdentity.blue = normSide(payload.blue, "CT", "BLUE");
    teamIdentity.red = normSide(payload.red, "T", "RED");
    teamIdentity.league = payload.league || null;
    teamIdentity.exhibition = payload.exhibition && typeof payload.exhibition === "object" ? payload.exhibition : null;
    deps.exhibitionFromMetaFallback = false;
    renderTeamIdentityUi();
    deps.lastRoundEndCardKey = "";
    const df = getDisplayFrame();
    if (df) updateHudFromFrame(df);
  }
  window.addEventListener("tactiswarm:team-identity", (e) => {
    setTeamIdentity(e ? e.detail : null);
  });

  function resetDisplaySettings() {
    displayStateBeforeToggle = null;
    deps.autoCamPaused = false;
    deps.showPerfHud = false;
    commitDisplayState(applyPreset(deps.displayState, "broadcast"));
    showToast("Display settings reset to Broadcast defaults", 2200);
  }

  // Broadcast commentary captions & locally stored thumbs up/down ratings
  deps.commentaryTimeline = null;
  deps.activeCaptionId = null;
  deps.showcaseHoldOffset = 0;
  deps.commentaryRatings = testMode ? {} : loadRatings();

  const savedVoiceVol = testMode ? null : loadVoiceVolume();
  const savedRadioVol = testMode ? null : loadRadioVolume();
  const savedRadioVoice = testMode ? null : loadRadioVoiceEnabled();
  const commsState = createCommsState({ maxLog: 40, markerTtlTicks: 70 });
  deps.commsWheelOpen = false;
  deps.lastCommsMask = null;
  deps.lastCommsEnabled = false;
  deps.lastCommsCaller = false;
  deps.lastCommsCallerOptin = false;
  deps.lastCommsFilterTeam = undefined;
  deps.lastCommsLogEnabled = false;
  const commsAudio = createCommsAudio({
    getAudioContext: () => deps.SFX.getAudioContext(),
    getDestination: () => deps.SFX.getMasterNode(),
    isMasterEnabled: () => deps.sfxEnabled && !muteMode,
    isOutputMuted: () => deps.SFX.isOutputMuted(),
    initialVolume: savedRadioVol !== null ? savedRadioVol : 0.85,
    initialVoiceEnabled: savedRadioVoice !== null ? savedRadioVoice : true,
  });
  deps.commsAudio = commsAudio;

  deps.voiceScheduler = createVoiceScheduler({
    getAudioContext: () => deps.SFX.getAudioContext(),
    getDestination: () => deps.SFX.getMasterNode(),
    isAudioUnlocked: () => deps.SFX.isRunning(),
    isMasterEnabled: () => deps.sfxEnabled && !muteMode,
    onDuckChange: (ducked) => {
      deps.SFX.setSpeechDuck(ducked);
      commsAudio.setCasterDuck(ducked);
      refreshVoiceUI();
    },
    onStateChange: () => {
      refreshVoiceUI();
    },
    openingGraceS: document.documentElement.dataset.mode === "showcase" ? 3.0 : 0,
    initialMuted: deps.voiceMuted,
    initialVolume: savedVoiceVol !== null ? savedVoiceVol : 1.0,
  });
  window.__viewerVoiceDebug = () => ({
    ...deps.voiceScheduler.getDebugState(),
    sfxDuck: deps.SFX.getSpeechDuckState(),
    sfxVolume: deps.SFX.getVolume(),
    commsAudio: commsAudio.getDebugState(),
    activeCaptionId: deps.activeCaptionId,
  });
  refreshVoiceUI();

  function emitHumanCallout(kind) {
    const k = Number(kind) | 0;
    if (!humanState.active || k <= 0 || k >= CALLOUT_CATALOG.length) return false;
    if (Array.isArray(deps.lastCommsMask) && deps.lastCommsMask.length > k && !deps.lastCommsMask[k]) return false;
    sendHumanInput({ callout: k }, true);
    if (deps.commsWheelOpen) setCommsWheelOpen(false);
    return true;
  }

  function setCommsWheelOpen(open) {
    deps.commsWheelOpen = Boolean(open) && humanState.active && deps.lastCommsEnabled;
    if (ui.commsWheel) ui.commsWheel.hidden = !deps.commsWheelOpen;
    if (ui.commsWheelBtn) {
      ui.commsWheelBtn.classList.toggle("active", deps.commsWheelOpen);
      ui.commsWheelBtn.setAttribute("aria-expanded", String(deps.commsWheelOpen));
    }
  }

  function buildCommsWheelButtons() {
    if (!ui.commsWheelGrid) return;
    ui.commsWheelGrid.replaceChildren();
    for (let i = 1; i < CALLOUT_CATALOG.length; i++) {
      const def = CALLOUT_CATALOG[i];
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `comms-call-btn cat-${def.cat}`;
      btn.dataset.calloutId = String(def.id);
      btn.title = `${def.label}${def.hotkey ? ` [${def.hotkey}]` : ""}`;
      const ico = document.createElement("span");
      ico.className = "cc-ico";
      ico.textContent = def.icon || "•";
      ico.style.color = def.color;
      const lbl = document.createElement("span");
      lbl.className = "cc-lbl";
      lbl.textContent = def.short || def.label;
      btn.appendChild(ico);
      btn.appendChild(lbl);
      if (def.hotkey) {
        const kbd = document.createElement("span");
        kbd.className = "cc-key";
        kbd.textContent = def.hotkey;
        btn.appendChild(kbd);
      }
      btn.addEventListener("click", () => emitHumanCallout(def.id));
      ui.commsWheelGrid.appendChild(btn);
    }
  }
  buildCommsWheelButtons();

  function refreshTeamCommsUI(f) {
    const comms = f && f.comms && typeof f.comms === "object" ? f.comms : null;
    const enabled = Boolean(comms && comms.enabled);
    deps.lastCommsEnabled = enabled;
    const sb = (f && f.scoreboard) || {};
    const roundKey = `${f && f.map_seed ? f.map_seed : 0}:${sb.round_num || 1}`;
    const freshEvents = commsState.ingest(comms, f ? f.tick : 0, roundKey);

    const isHumanDropIn = Boolean(humanState.active || (f && typeof f.human_seat === "number" && f.human_seat >= 0));
    // Honest-view team scope for radio audio, standing command, net-busy badge, and comms log:
    // team 1 = Blue (CT), team 0 = Red (T), null = X-Ray (both teams).
    const focusedTeam = (isHumanDropIn && comms && comms.human)
      ? Number(comms.human.team)
      : (deps.viewMode === "blue" ? 1 : (deps.viewMode === "red" ? 0 : null));
    const isReplayPaused = Boolean(replayState && replayState.active && !replayState.playing);
    // Play operator radio audio on newly observed comms events (skip paused playback & rapid scrubbing).
    if (enabled && freshEvents.length > 0 && !f.paused && !isReplayPaused) {
      const spd = Number(
        (replayState && replayState.active && replayState.speedOverride)
          ? replayState.speedOverride
          : (f.speed || 1.0)
      );
      for (let i = 0; i < freshEvents.length; i++) {
        commsAudio.playCommsEvent(freshEvents[i], { teamFilter: focusedTeam, speed: spd });
      }
    }

    // Standing command banner (scoped strictly to focused team in drop-in or honest view).
    if (ui.standingCmdPill && ui.standingCmdText) {
      let sc = null;
      if (enabled) {
        if (focusedTeam !== null) {
          sc = commsState.getStanding(focusedTeam);
        } else {
          sc = commsState.getStanding(1) || commsState.getStanding(0);
        }
      }
      if (sc && sc.text) {
        ui.standingCmdPill.hidden = false;
        ui.standingCmdText.textContent = sc.text;
        ui.standingCmdPill.style.borderColor = sc.color || "";
      } else {
        ui.standingCmdPill.hidden = true;
      }
    }

    // Human comms bar & mask-gated wheel.
    if (ui.humanCommsWrap) {
      const showHumanComms = Boolean(enabled && isHumanDropIn && comms && comms.human);
      ui.humanCommsWrap.hidden = !showHumanComms;
      if (!showHumanComms && deps.commsWheelOpen) setCommsWheelOpen(false);
      if (showHumanComms && comms.human) {
        const hm = comms.human;
        deps.lastCommsMask = Array.isArray(hm.callout_mask) ? hm.callout_mask : null;
        deps.lastCommsCaller = Boolean(hm.is_caller);
        deps.lastCommsCallerOptin = Boolean(hm.caller_optin);
        const busy = Boolean(hm.net_busy);
        if (ui.commsNetPill) ui.commsNetPill.classList.toggle("busy", busy);
        if (ui.commsNetLed) ui.commsNetLed.classList.toggle("busy", busy);
        if (ui.commsNetLabel) {
          const txSt = String(hm.tx_status || "idle");
          ui.commsNetLabel.textContent = txSt === "tx"
            ? "TX · YOU"
            : (txSt === "queued" ? "QUEUED" : (busy ? "NET BUSY" : "NET CLEAR"));
        }
        if (ui.commsCallerBtn) {
          ui.commsCallerBtn.classList.toggle("active", deps.lastCommsCaller || deps.lastCommsCallerOptin);
          ui.commsCallerBtn.setAttribute("aria-pressed", String(deps.lastCommsCallerOptin));
          ui.commsCallerBtn.textContent = deps.lastCommsCaller ? "IGL ★" : (deps.lastCommsCallerOptin ? "IGL REQ" : "IGL");
        }
        if (ui.commsWheelGrid && Array.isArray(deps.lastCommsMask)) {
          const btns = ui.commsWheelGrid.querySelectorAll(".comms-call-btn");
          for (let i = 0; i < btns.length; i++) {
            const b = btns[i];
            const cid = Number(b.dataset.calloutId || 0);
            const allowed = Boolean(deps.lastCommsMask[cid]);
            b.disabled = !allowed;
            b.classList.toggle("masked-out", !allowed);
          }
        }
      } else {
        deps.lastCommsMask = null;
      }
    }

    // Inspector Team Comms Radio Log panel.
    if (ui.commsLogSection) {
      ui.commsLogSection.hidden = !enabled;
      const filterChanged = deps.lastCommsFilterTeam !== focusedTeam || deps.lastCommsLogEnabled !== enabled;
      if (enabled && ui.commsLogNetBadge) {
        const n0 = comms.nets && comms.nets["0"];
        const n1 = comms.nets && comms.nets["1"];
        const anyBusy = focusedTeam === 1
          ? Boolean(n1 && n1.net_busy)
          : (focusedTeam === 0
            ? Boolean(n0 && n0.net_busy)
            : Boolean((n0 && n0.net_busy) || (n1 && n1.net_busy)));
        ui.commsLogNetBadge.textContent = anyBusy ? "TX BUSY" : "CLEAR";
        ui.commsLogNetBadge.classList.toggle("busy", anyBusy);
      }
      if (enabled && ui.commsLog && (freshEvents.length > 0 || filterChanged)) {
        const allEntries = commsState.getLog();
        const entries = (focusedTeam === null ? allEntries : allEntries.filter((ev) => ev.team === focusedTeam)).slice(0, 18);
        const frag = document.createDocumentFragment();
        for (let i = 0; i < entries.length; i++) {
          const ev = entries[i];
          const row = document.createElement("div");
          row.className = `comms-log-row team-${ev.team === 1 ? "blue" : "red"} status-${ev.status}`;
          const sp = document.createElement("span");
          sp.className = "cl-speaker";
          sp.textContent = `${ev.team === 1 ? "B" : "R"}${(ev.speaker >= 0 ? (ev.speaker % 12) + 1 : "?")}`;
          const tx = document.createElement("span");
          tx.className = "cl-text";
          tx.textContent = ev.text;
          const bd = document.createElement("span");
          bd.className = `cl-badge st-${ev.status}`;
          bd.textContent = ev.badge;
          row.appendChild(sp);
          row.appendChild(tx);
          row.appendChild(bd);
          frag.appendChild(row);
        }
        ui.commsLog.replaceChildren(frag);
      } else if (enabled && ui.commsLog && commsState.getLog().length === 0 && ui.commsLog.childElementCount > 0) {
        ui.commsLog.replaceChildren();
      }
      deps.lastCommsFilterTeam = focusedTeam;
      deps.lastCommsLogEnabled = enabled;
    }
  }

  function updateCommentaryRatingsUI() {
    if (ui.commentaryLinesBadge) {
      const nLines = deps.commentaryTimeline && Array.isArray(deps.commentaryTimeline.lines) ? deps.commentaryTimeline.lines.length : 0;
      ui.commentaryLinesBadge.textContent = `${nLines} ${nLines === 1 ? "LINE" : "LINES"}`;
    }
    const sum = summarizeRatings(deps.commentaryRatings);
    if (ui.commentaryRatingsSummary) {
      ui.commentaryRatingsSummary.textContent = `${sum.total} rated · ${sum.up} up · ${sum.down} down`;
    }
    if (ui.exportRatingsBtn) {
      ui.exportRatingsBtn.disabled = sum.total === 0;
    }
    if (ui.clearRatingsBtn) {
      ui.clearRatingsBtn.disabled = sum.total === 0;
    }
  }

  function handleRateCaptionLine(line, vote) {
    if (!line || !line.id) return;
    const mode = document.documentElement.dataset.mode === "showcase" ? "showcase" : "live";
    const { ratings } = setLineRating(deps.commentaryRatings, { line, vote, mode });
    deps.commentaryRatings = ratings;
    if (!testMode) {
      saveRatings(deps.commentaryRatings);
    }
    updateCommentaryRatingsUI();
    refreshCaptionOverlay(getDisplayFrame(), performance.now());
  }

  function hydrateCommentary(doc, { battleId = "", factsHash = "", voice = null } = {}) {
    const mergedDoc = doc ? mergeVoiceDurationsIntoCommentary(doc, voice) : null;
    deps.commentaryTimeline = mergedDoc ? normalizeCommentaryDoc(mergedDoc, { battleId, factsHash }) : null;
    deps.activeCaptionId = null;
    commsAudio.reset();
    if (deps.voiceScheduler) {
      deps.voiceScheduler.loadCues(voice || null, deps.commentaryTimeline);
    }
    updateCommentaryRatingsUI();
    refreshVoiceUI();
    refreshCaptionOverlay(getDisplayFrame(), performance.now());
  }

  function refreshCaptionOverlay(frame, nowMs) {
    if (!frame) {
      deps.activeCaptionId = null;
      if (deps.voiceScheduler) deps.voiceScheduler.update({ simTimeS: -1, paused: true, speed: 1.0 });
      if (ui.captionOverlay) {
        ui.captionOverlay.dataset.speaking = "false";
        renderCaptionOverlay(ui.captionOverlay, null, { enabled: false });
      }
      return;
    }
    const buf = replayState.active ? replayState.frozenBuf : deps.liveReplayBuf;
    const activeIdx = replayState.active
      ? replayState.idx
      : deps.showcasePrehydrated
        ? Math.min(Math.max(0, buf.length - 1), deps.liveDisplayIdx + deps.showcaseHoldOffset)
        : buf.length - 1;
    const isReplay = Boolean(replayState.active);
    const effSpeed =
      isReplay && typeof replayState.speedOverride === "number" && Number.isFinite(replayState.speedOverride) && replayState.speedOverride > 0
        ? replayState.speedOverride
        : deps.serverState && typeof deps.serverState.speed === "number" && Number.isFinite(deps.serverState.speed) && deps.serverState.speed > 0
          ? deps.serverState.speed
          : typeof frame.speed === "number" && Number.isFinite(frame.speed) && frame.speed > 0
            ? frame.speed
            : 1.0;
    const paused = isReplay
      ? !replayState.playing
      : Boolean((deps.serverState && deps.serverState.paused) || frame.paused);
    const voicePaused = isReplay
      ? (!replayState.playing || Boolean(replayState.isInstantReplay))
      : paused;
    const interpAlpha = paused
      ? 0
      : isReplay
        ? clamp(Number.isFinite(replayState.playAccum) ? replayState.playAccum : 0, 0, 1)
        : clamp((nowMs - deps.frameRecvMs) / Math.max(16, deps.tickMs), 0, 1);
    const simTimeS = computeReplayClockSeconds({
      frame,
      buffer: buf,
      activeIdx,
      interpAlpha,
      paused,
      policyHz: POLICY_HZ,
    });

    // Drive WebAudio voice scheduler on the exact replay clock even when visual captions are hidden.
    // Keep Play-of-the-Round Instant Replay voice-silent so 0.5x climax SFX stay unducked.
    if (deps.voiceScheduler) {
      deps.voiceScheduler.update({ simTimeS, paused: voicePaused, speed: effSpeed });
    }
    const activeSpeech = deps.voiceScheduler ? deps.voiceScheduler.getActiveSpeech() : null;

    if (!ui.captionOverlay) return;
    if (!deps.showCaptions || !deps.commentaryTimeline || !deps.commentaryTimeline.lines.length) {
      deps.activeCaptionId = null;
      ui.captionOverlay.dataset.speaking = activeSpeech ? "true" : "false";
      renderCaptionOverlay(ui.captionOverlay, null, { enabled: false });
      return;
    }
    const active = selectActiveCaption(deps.commentaryTimeline, simTimeS, {
      speed: effSpeed,
      activeVoiceId: activeSpeech ? activeSpeech.id : null,
      activeVoiceProgress: activeSpeech ? activeSpeech.progress : null,
    });
    deps.activeCaptionId = active && active.line ? active.line.id : null;
    ui.captionOverlay.dataset.speaking =
      activeSpeech && active && active.line && activeSpeech.id === active.line.id ? "true" : "false";
    const activeVote =
      active && active.line
        ? (deps.commentaryRatings[ratingKey(active.line.battle_id, active.line.id)]?.vote ?? null)
        : null;
    renderCaptionOverlay(ui.captionOverlay, active, {
      enabled: deps.showCaptions,
      showRatings: deps.displayState.settings.captionRatings,
      activeVote,
      onRate: handleRateCaptionLine,
    });
  }

  function downloadTextFile(filename, content, mime = "application/x-ndjson;charset=utf-8") {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function exportCommentaryRatingsJsonl() {
    // Strictly live-local viewer only (static site has no backend; never write over network there).
    const isShowcase = document.documentElement.dataset.mode === "showcase";
    const jsonl = formatRatingsJsonl(deps.commentaryRatings);
    if (!jsonl) {
      if (ui.commentaryRatingsStatus) ui.commentaryRatingsStatus.textContent = "No ratings to export yet.";
      return;
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const filename = `tactiswarm_commentary_ratings_${stamp}.jsonl`;
    downloadTextFile(filename, jsonl);

    if (isShowcase) {
      if (ui.commentaryRatingsStatus) ui.commentaryRatingsStatus.textContent = `Downloaded ${filename}`;
      return;
    }
    try {
      const records = jsonl.trim().split("\n").map((line) => JSON.parse(line));
      const res = await fetch("/api/commentary/ratings/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ratings: records }),
      });
      if (res.ok) {
        const data = await res.json();
        if (ui.commentaryRatingsStatus) {
          ui.commentaryRatingsStatus.textContent = `Saved ${data.count} ratings (${data.filename}) & downloaded`;
        }
        return;
      }
    } catch (_) {
      // Browser download already succeeded even if server endpoint unavailable
    }
    if (ui.commentaryRatingsStatus) {
      ui.commentaryRatingsStatus.textContent = `Downloaded ${filename}`;
    }
  }
  updateCommentaryRatingsUI();

  function updateLayerButtonState(btn, on, cls = "on") {
    if (!btn) return;
    btn.classList.toggle(cls, on);
    btn.setAttribute("aria-pressed", String(on));
    const st = btn.querySelector("[data-state]");
    if (st) st.textContent = on ? "ON" : "OFF";
  }

  const SETTING_STATE_LABELS = {
    ribbon: "RIBBON", pill: "PILL", off: "OFF", card: "CARD", strip: "STRIP",
    full: "FULL", compact: "COMPACT", auto: "AUTO", always: "ALWAYS", standard: "STD",
  };
  function updateValueButtonState(btn, value, on) {
    if (!btn) return;
    btn.classList.toggle("on", on);
    btn.setAttribute("aria-pressed", String(on));
    const st = btn.querySelector("[data-state]");
    if (st) st.textContent = SETTING_STATE_LABELS[value] || String(value).toUpperCase();
  }

  // 2D PiP minimap visibility: Auto shows it only when zoomed in / following (hysteresis), or
  // during Human Drop-In; Always / Off are explicit.
  function updateAutoPip(force = false) {
    let zoom = 1;
    let follow = deps.followAgentId;
    if (deps.renderMode === "2.5d" && deps.diorama && typeof deps.diorama.getCameraState === "function") {
      try {
        const cam = deps.diorama.getCameraState();
        zoom = cam.zoom;
        if (cam.followAgentId !== null && cam.followAgentId !== undefined) follow = cam.followAgentId;
      } catch (_) {}
    }
    const effectivePipMode = humanState.active && deps.pipMode === "auto" ? "always" : deps.pipMode;
    // Suppress auto-PiP during Instant Replay so the bottom-left radar never overlaps .ir-footer.
    const vis = (replayState.isInstantReplay && effectivePipMode === "auto")
      ? false
      : computeAutoPipVisible({
          pipMode: effectivePipMode,
          renderMode: "2.5d",
          zoom,
          followAgentId: follow ?? null,
          prevVisible: Boolean(deps.pipAutoVisible),
        });
    if (force || vis !== deps.pipAutoVisible) {
      deps.pipAutoVisible = vis;
      canvasFrame.classList.toggle("pip-hidden", !vis);
      deps.pipForceRedraw = true;
    }
  }

  function syncChrome() {
    const ds = deps.displayState.settings;
    updateValueButtonState(ui.nameplatesToggle, ds.nameplates, ds.nameplates !== "off");
    updateLayerButtonState(ui.captionsToggle, deps.showCaptions, "on");
    updateLayerButtonState(ui.captionRatingsToggle, ds.captionRatings, "on");
    if (ui.captionRatingsToggle) ui.captionRatingsToggle.classList.toggle("is-disabled", !deps.showCaptions);
    updateLayerButtonState(ui.ghostToggle, deps.showGhosts, "on");
    updateLayerButtonState(ui.ringsToggle, deps.showSoundRings, "on");
    updateLayerButtonState(ui.radioToggle, deps.showRadio, "on");
    updateLayerButtonState(ui.gaugesToggle, deps.showGauges, "on");
    updateValueButtonState(ui.quietModeToggle, ds.momentAlerts, ds.momentAlerts !== "off");
    updateValueButtonState(ui.roundSummaryToggle, ds.roundSummary, ds.roundSummary !== "off");
    updateLayerButtonState(ui.killFeedToggle, ds.killFeed, "on");
    updateValueButtonState(ui.killFeedRowsToggle, ds.killFeedMaxRows, false);
    if (ui.killFeedRowsToggle) ui.killFeedRowsToggle.classList.toggle("is-disabled", !ds.killFeed);
    updateLayerButtonState(ui.tickerToggle, ds.eventTicker, "on");
    updateLayerButtonState(ui.deathMarkersToggle, ds.deathMarkers, "on");
    const autoCamLive = deps.autoCamEnabled && !deps.autoCamPaused;
    updateLayerButtonState(ui.shakeToggle, deps.shakeEnabled, "shake-on");
    updateLayerButtonState(ui.autoCamToggle, autoCamLive, "on");
    if (ui.autoCamBtn) {
      ui.autoCamBtn.classList.toggle("active", autoCamLive);
      ui.autoCamBtn.setAttribute("aria-pressed", String(autoCamLive));
      ui.autoCamBtn.title = autoCamLive
        ? "Auto-Cam Focus ON (2.5D) — click or press [A] for overview"
        : deps.autoCamPaused
          ? "Auto-Cam Focus paused — click or press [A] to resume"
          : "Auto-Cam Focus OFF — click or press [A] to auto-follow action";
    }
    updateValueButtonState(ui.pipToggle, ds.pipMode, ds.pipMode !== "off");
    updateValueButtonState(ui.densityToggle, ds.hudDensity, ds.hudDensity !== "auto");
    updateLayerButtonState(ui.autoHideToggle, ds.autoHideChrome, "on");
    updateLayerButtonState(ui.perfHudToggle, deps.showPerfHud, "on");
    if (ui.perfHud) ui.perfHud.hidden = !deps.showPerfHud;
    if (ui.qualitySeg) {
      ui.qualitySeg.querySelectorAll(".quality-btn").forEach((btn) => {
        btn.classList.toggle("active", btn.dataset.quality === deps.qualityChoice);
      });
    }
    updateAutoPip(true);
    chrome.sync({
      viewMode: deps.viewMode,
      displayMode: deps.displayState.mode,
      autoHideChrome: ds.autoHideChrome,
      hudDensity: ds.hudDensity,
      mapName: deps.serverState?.map?.name || "Outpost",
      presetName: deps.serverState?.preset?.name || "Classic 5v5",
      mapSeed: deps.serverState?.map_seed,
    });
  }
  syncChrome();

  return {
    abortInstantReplay,
    applyDisplayVars,
    commsAudio,
    commsState,
    completeInstantReplay,
    computeInstantReplayCamForIdx,
    cycleSetting,
    emitHumanCallout,
    exhibitionInfoFromMeta,
    exitCinemaMode,
    exportCommentaryRatingsJsonl,
    handoffInstantReplayEnd,
    hydrateCommentary,
    parseControllerFallback,
    patchDisplay,
    persistDisplayState,
    refreshCaptionOverlay,
    refreshTeamCommsUI,
    resetDisplaySettings,
    setCommsWheelOpen,
    setDisplayMode,
    setTeamIdentity,
    skipInstantReplay,
    syncChrome,
    syncInstantReplayToggleUI,
    syncInstantReplayUi,
    toggleAutoCam,
    toggleModeShortcut,
    unlockInstantReplayCamera,
    updateAutoPip,
    updateCommentaryRatingsUI,
    yieldAutoCam,
  };
}
