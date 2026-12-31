// Extracted from viewer/index.html (Wave 2-A ES-module split).
// Pure structural extraction: zero behavior change; explicit dependencies via `deps`.
export function createReplayEngine(deps) {
  const {
    MAP_H,
    MAP_W,
    MAX_REPLAY_FRAMES,
    MAX_REPLAY_TICKS,
    POLICY_HZ,
    ROLE_LABEL,
    abortInstantReplay,
    bakeStaticMap,
    buildTimelineRibbonPath,
    cancelClutchSlowMo,
    capTimelineMarkers,
    clamp,
    clampTooltipX,
    clearRoundVfx,
    clusterMarkers,
    deadMarkers,
    displayedTimelineMarkers,
    formatScrubTooltip,
    getActiveGaugesAnalytics,
    getActiveMomentTimeline,
    handoffInstantReplayEnd,
    humanState,
    instantReplayMachine,
    invalidateGaugesAnalytics,
    lookupTimelineWpAtTick,
    mapTilesByVersion,
    mergeAndTierMarkers,
    postControl,
    recordLiveGaugeFrame,
    recordLiveKillEventsFromFrame,
    replayState,
    replayTickEls,
    resetDropInCues,
    resetLiveKillFeed,
    shakeState,
    showcaseTickToIdx,
    syncDioramaMap,
    ui,
    updateHudFromFrame,
  } = deps;

  // ================= CLIENT REPLAY RING BUFFER & SCRUB ENGINE =================
  // ==== REPLAY EVENT MARKER HELPERS (pure; extracted & executed by tests/test_viewer.py) ====
  function fmtEventTime(tick) {
    const s = Math.max(0, Number(tick) || 0) / POLICY_HZ;
    return `T+${s < 10 ? "0" : ""}${s.toFixed(1)}s`;
  }

  // Returns { color, label } for timeline-worthy events, else null.
  // Team colors follow the scoreboard mapping: team 1 = BLUE (#38bdf8), team 0 = RED (#fb7185).
  function buildEventMarkerMeta(ev, tick) {
    let color = null;
    let what = null;
    if (ev.kind === "kill" || ev.kind === "team_kill") {
      const vTeam = (typeof ev.victim_team === "number" && Number.isFinite(ev.victim_team)) ? ev.victim_team : ev.team;
      color = vTeam === 1 ? "#38bdf8" : "#fb7185";
      const side = vTeam === 1 ? "BLUE" : "RED";
      what = ev.kind === "team_kill"
        ? `${side} ${ROLE_LABEL[ev.role] || "Op"} team-killed`
        : `${side} ${ROLE_LABEL[ev.role] || "Op"} eliminated`;
    } else if (ev.kind === "armed") {
      color = "#f59e0b";
      what = `${ev.site === 1 ? "Site A" : "Site B"} armed`;
    } else if (ev.kind === "round_end") {
      if (ev.win_reason === 3) color = "#f59e0b";
      else if (ev.win_reason === 4) color = "#34d399";
      if (color) {
        const wText = ev.winner === 1 ? "Blue wins" : ev.winner === 0 ? "Red wins" : "Draw";
        const fallback = ev.win_reason === 3 ? "site detonated" : "spike defused";
        const rText = String(ev.win_reason_label || fallback).replace(/_/g, " ");
        what = `${wText} (${rText})`;
      }
    } else if (ev.kind === "door_breach") {
      color = "#f97316";
      what = "Door breached";
    } else if (ev.kind === "flash_pop") {
      color = "#f8fafc";
      what = "Flashbang detonated";
    } else if (ev.kind === "he_detonate") {
      color = "#f97316";
      what = "HE frag detonated";
    }
    if (!color) return null;
    return { color, label: `${fmtEventTime(tick)} · ${what}` };
  }

  // Strictly-previous / strictly-next marker relative to curIdx (markers sorted by idx).
  function findAdjacentMarker(markers, curIdx, dir) {
    if (dir < 0) {
      for (let i = markers.length - 1; i >= 0; i--) {
        if (markers[i].idx < curIdx) return markers[i];
      }
    } else {
      for (let i = 0; i < markers.length; i++) {
        if (markers[i].idx > curIdx) return markers[i];
      }
    }
    return null;
  }
  // ==== END REPLAY EVENT MARKER HELPERS ====

  function getDisplayFrame() {
    if (replayState.active && replayState.frozenBuf.length > 0) {
      const idx = clamp(replayState.idx, 0, replayState.frozenBuf.length - 1);
      return replayState.frozenBuf[idx].frame;
    }
    return deps.currFrame;
  }

  function recordMapPayload(mp) {
    if (!mp || !mp.tiles) return;
    const mv = mp.map_version ?? 0;
    const mid = mp.map_id ?? 0;
    const mseed = mp.map_seed ?? 0;
    const mreason = mp.reason ?? "";
    if (deps.latestLiveMap && mreason !== "init") {
      // Drop stale out-of-order map broadcasts from earlier rapid clicks
      if (mv < (deps.latestLiveMap.map_version ?? 0)) return;
      if (
        !replayState.active &&
        deps.currentDisplayedMapVersion === mv &&
        deps.latestLiveMap.map_version === mv &&
        (deps.latestLiveMap.map_id ?? 0) === mid &&
        (deps.latestLiveMap.map_seed ?? 0) === mseed &&
        (deps.latestLiveMap.reason ?? "") === mreason
      ) {
        return;
      }
    }
    const tilesCopy = Array.isArray(mp.tiles) ? mp.tiles.slice() : Array.from(mp.tiles);

    if (mp.reason !== "door_breach" && !deps.showcasePrehydrated) {
      // Fresh round or seed/preset change: reset live ring buffer & map cache
      // (frozen replay snapshot stays untouched!). Pre-hydrated showcase
      // timelines are owned by prehydrateShowcaseTimeline, never reset here.
      deps.liveReplayBuf = [];
      deps.liveReplayMarkers = [];
      mapTilesByVersion.clear();
      deps.lastLiveTick = -1;
      resetLiveKillFeed();
      invalidateGaugesAnalytics(true);
      if (!replayState.active) {
        displayedTimelineMarkers.length = 0;
        refreshReplayTicks();
      }
    }
    mapTilesByVersion.set(mv, tilesCopy);
    deps.latestLiveMap = { ...mp, tiles: tilesCopy, map_version: mv };

    if (!replayState.active) {
      deps.mapData = deps.latestLiveMap;
      deps.currentDisplayedMapVersion = mv;
      deps.bakedMapVersion = -1;
      if (mp.reason !== "door_breach") {
        clearRoundVfx();
      }
      bakeStaticMap();
      if (deps.diorama) {
        if (mp.reason === "door_breach" && typeof deps.diorama.syncDoorTiles === "function") {
          try {
            deps.diorama.syncDoorTiles(tilesCopy);
            deps.lastDioramaMapVersion = mv;
          } catch (_) {
            syncDioramaMap(deps.mapData);
          }
        } else {
          syncDioramaMap(deps.mapData);
        }
      }
      deps.pipForceRedraw = true;
    }
  }

  function recordLiveFrame(msg) {
    if (!msg) return;
    const tick = msg.tick ?? 0;
    if (deps.showcasePrehydrated) {
      // The full battle is already in liveReplayBuf: playback frames only move
      // the live position pointer instead of appending duplicates.
      const idx = showcaseTickToIdx.get(tick);
      if (idx !== undefined) {
        if (tick === deps.lastLiveTick) {
          deps.showcaseHoldOffset++;
        } else {
          deps.showcaseHoldOffset = 0;
        }
        deps.liveDisplayIdx = idx;
        deps.lastLiveTick = tick;
        if (!replayState.active) updateReplayBarUI();
      }
      return;
    }
    if (tick <= 1 && deps.lastLiveTick > 5) {
      // Round auto-reset without map tile change
      deps.liveReplayBuf = [];
      deps.liveReplayMarkers = [];
      resetLiveKillFeed();
      invalidateGaugesAnalytics(true);
      if (deps.latestLiveMap) {
        const curMv = deps.latestLiveMap.map_version ?? 0;
        const curTiles = mapTilesByVersion.get(curMv) || deps.latestLiveMap.tiles;
        mapTilesByVersion.clear();
        if (curTiles) mapTilesByVersion.set(curMv, curTiles);
      }
    }
    deps.lastLiveTick = tick;

    const mv = msg.map_version ?? (deps.latestLiveMap ? deps.latestLiveMap.map_version : 0);
    if (deps.liveReplayBuf.length >= MAX_REPLAY_FRAMES) {
      deps.liveReplayBuf.shift();
      for (let i = 0; i < deps.liveReplayMarkers.length; i++) {
        deps.liveReplayMarkers[i].idx--;
      }
      while (deps.liveReplayMarkers.length > 0 && deps.liveReplayMarkers[0].idx < 0) {
        deps.liveReplayMarkers.shift();
      }
    }
    const idx = deps.liveReplayBuf.length;
    const evs = msg.events || [];
    deps.liveReplayBuf.push({ frame: msg, mapVersion: mv, events: evs });
    recordLiveKillEventsFromFrame(msg);
    recordLiveGaugeFrame(msg);

    let addedMarker = false;
    for (let i = 0; i < evs.length; i++) {
      const meta = buildEventMarkerMeta(evs[i], tick);
      if (meta) {
        deps.liveReplayMarkers.push({ idx, tick, color: meta.color, label: meta.label });
        if (deps.liveReplayMarkers.length > MAX_REPLAY_TICKS) {
          if (typeof capTimelineMarkers === "function") {
            deps.liveReplayMarkers = capTimelineMarkers(deps.liveReplayMarkers, MAX_REPLAY_TICKS);
          } else {
            deps.liveReplayMarkers.shift();
          }
        }
        addedMarker = true;
      }
    }

    if (!replayState.active) {
      replayState.idx = Math.max(0, deps.liveReplayBuf.length - 1);
      updateReplayBarUI();
      deps.replayTickDirtyCounter++;
      if (addedMarker || (deps.liveReplayMarkers.length > 0 && deps.replayTickDirtyCounter % 5 === 0) || deps.liveReplayBuf.length <= 2) {
        refreshReplayTicks();
      }
    }
  }

  function getTimelineContext() {
    const isReplay = replayState.active === true;
    const buf = isReplay ? replayState.frozenBuf : deps.liveReplayBuf;
    const rawMarkers = isReplay ? replayState.frozenMarkers : deps.liveReplayMarkers;
    const maxIdx = Math.max(0, buf.length - 1);
    const curIdx = isReplay
      ? clamp(replayState.idx, 0, maxIdx)
      : deps.showcasePrehydrated ? clamp(deps.liveDisplayIdx, 0, maxIdx) : maxIdx;
    const currentTick = buf.length > 0 ? (buf[curIdx]?.frame?.tick ?? curIdx) : 0;
    const maxTick = buf.length > 0 ? Math.max(1, buf[maxIdx]?.frame?.tick ?? maxIdx) : 1;
    const effectiveHonest = humanState.active
      ? "red"
      : (deps.viewMode === "blue" || deps.viewMode === "red" ? deps.viewMode : null);
    const honestMasked = Boolean(effectiveHonest);
    const compact = typeof window !== "undefined" && window.innerWidth < 900;
    const versionKey = isReplay ? buf.length : deps.liveGaugeVersion;
    const prebakedCount = Array.isArray(deps.prebakedShowcaseMoments) ? deps.prebakedShowcaseMoments.length : 0;
    let analytics = null;
    try {
      if (buf.length > 0 && typeof getActiveGaugesAnalytics === "function") {
        analytics = getActiveGaugesAnalytics();
      }
    } catch (_) {
      analytics = null;
    }
    const wpPoints = analytics && Array.isArray(analytics.points) ? analytics.points : [];
    const swings = analytics && Array.isArray(analytics.swings) ? analytics.swings : [];
    let momentTimeline = null;
    try {
      if (buf.length > 0 && typeof getActiveMomentTimeline === "function") {
        momentTimeline = getActiveMomentTimeline(analytics);
      }
    } catch (_) {
      momentTimeline = null;
    }
    const momentMarkers = momentTimeline && Array.isArray(momentTimeline.curveMarkers)
      ? momentTimeline.curveMarkers
      : [];
    return {
      isReplay,
      buf,
      rawMarkers,
      maxIdx,
      curIdx,
      currentTick,
      maxTick,
      effectiveHonest,
      honestMasked,
      compact,
      versionKey,
      prebakedCount,
      wpPoints,
      swings,
      momentMarkers,
    };
  }

  function makeTimelineTicksKey(ctx) {
    return `${ctx.isReplay ? "R" : "L"}:${ctx.buf.length}:${ctx.rawMarkers.length}:${ctx.maxTick}:${ctx.versionKey}:${ctx.prebakedCount}:${ctx.effectiveHonest || "X"}:${ctx.compact ? 1 : 0}:${deps.winProbModel ? 1 : 0}`;
  }

  function hasTimelineBoundaryCrossing(ctx, prevTick, nextTick) {
    if (prevTick === nextTick) return false;
    const lo = Math.min(prevTick, nextTick);
    const hi = Math.max(prevTick, nextTick);
    for (let i = 0; i < ctx.momentMarkers.length; i++) {
      const t = ctx.momentMarkers[i].tick ?? 0;
      if (t > lo && t <= hi) return true;
    }
    for (let i = 0; i < ctx.swings.length; i++) {
      const t = ctx.swings[i].tick ?? 0;
      if (t > lo && t <= hi) return true;
    }
    if (ctx.honestMasked) {
      for (let i = 0; i < ctx.rawMarkers.length; i++) {
        const t = ctx.rawMarkers[i].tick ?? 0;
        if (t > lo && t <= hi) return true;
      }
    }
    return false;
  }

  function syncReplayNavButtons(markerCount) {
    const disabled = humanState.active || markerCount === 0;
    if (ui.replayPrevEventBtn) ui.replayPrevEventBtn.disabled = disabled;
    if (ui.replayNextEventBtn) ui.replayNextEventBtn.disabled = disabled;
  }

  function refreshTimelineRibbon(ctxOverride = null) {
    if (!ui.replayRibbon && !ui.replayProgressFill) return;
    if (typeof buildTimelineRibbonPath !== "function") return;
    const ctx = ctxOverride || getTimelineContext();
    const {
      isReplay, buf, curIdx, maxIdx, currentTick, maxTick,
      effectiveHonest, honestMasked, versionKey, wpPoints,
    } = ctx;
    const ribbonKey = `${isReplay ? "R" : "L"}:${curIdx}:${currentTick}:${buf.length}:${maxTick}:${versionKey}:${effectiveHonest || "X"}:${deps.winProbModel ? 1 : 0}`;
    if (ribbonKey === deps.lastTimelineRibbonKey) return;
    deps.lastTimelineRibbonKey = ribbonKey;

    const pathData = buildTimelineRibbonPath(wpPoints, {
      maxTick: Math.max(1, maxTick),
      currentTick,
      maxIdx: Math.max(1, maxIdx),
      currentIdx: curIdx,
      tickToIdx: deps.showcasePrehydrated ? showcaseTickToIdx : null,
      width: 240,
      height: 24,
      honestMasked,
    });

    if (ui.replayRibbonBlue) ui.replayRibbonBlue.setAttribute("d", pathData.blueAreaD || "");
    if (ui.replayRibbonRed) ui.replayRibbonRed.setAttribute("d", pathData.redAreaD || "");
    if (ui.replayRibbonLine) ui.replayRibbonLine.setAttribute("d", pathData.lineD || "");
    if (ui.replayRibbonDot) {
      const hideDot = pathData.masked || pathData.dotX === null || pathData.dotY === null;
      if (hideDot) {
        ui.replayRibbonDot.setAttribute("hidden", "");
        ui.replayRibbonDot.style.display = "none";
      } else {
        ui.replayRibbonDot.removeAttribute("hidden");
        ui.replayRibbonDot.style.display = "";
        ui.replayRibbonDot.setAttribute("cx", String(pathData.dotX));
        ui.replayRibbonDot.setAttribute("cy", String(pathData.dotY));
      }
    }
    if (ui.replayRibbon) {
      ui.replayRibbon.dataset.masked = pathData.masked ? "true" : "false";
    }
    if (ui.replayProgressFill) {
      const idxPct = clamp((curIdx / Math.max(1, maxIdx)) * 100, 0, 100);
      const pct = buf.length > 1
        ? (pathData.masked
            ? idxPct
            : clamp(Number.isFinite(pathData.progressPct) ? pathData.progressPct : idxPct, 0, 100))
        : 0;
      ui.replayProgressFill.style.width = pct.toFixed(2) + "%";
    }
  }

  function hideReplayTooltip() {
    const tip = ui.replayTooltip;
    if (!tip) return;
    tip.hidden = true;
    tip.setAttribute("hidden", "");
  }

  function showReplayTooltip(anchorClientX, text, tier = 1) {
    const tip = ui.replayTooltip;
    if (!tip || !ui.replayBar || humanState.active || !text) {
      hideReplayTooltip();
      return;
    }
    tip.textContent = text;
    tip.dataset.tier = String(tier);
    tip.hidden = false;
    tip.removeAttribute("hidden");
    const tipW = tip.offsetWidth || 120;
    const rawLeft = anchorClientX - tipW / 2;
    const left = typeof clampTooltipX === "function"
      ? clampTooltipX(rawLeft, tipW, window.innerWidth, 8)
      : clamp(rawLeft, 8, Math.max(8, window.innerWidth - tipW - 8));
    const rect = ui.replayBar.getBoundingClientRect();
    const capEl = ui.captionOverlay;
    let bottomGap = 6;
    if (capEl && !capEl.hidden) {
      const capRect = capEl.getBoundingClientRect();
      if (capRect.width > 0 && capRect.height > 0 && left < capRect.right && left + tipW > capRect.left) {
        const avail = rect.top - capRect.bottom;
        if (avail >= 16 && avail < 30) bottomGap = 2;
      }
    }
    tip.style.left = Math.round(left) + "px";
    tip.style.bottom = Math.round(Math.max(2, window.innerHeight - rect.top + bottomGap)) + "px";
  }

  function previewMarkerTooltip(tk, slotIdx) {
    if (humanState.active || !tk || tk.style.display === "none") return;
    const m = displayedTimelineMarkers[slotIdx];
    if (!m) return;
    const ctx = getTimelineContext();
    const mTick = m.tick ?? 0;
    const wp = typeof lookupTimelineWpAtTick === "function"
      ? lookupTimelineWpAtTick(ctx.wpPoints, mTick, {
          currentTick: ctx.currentTick,
          honestMasked: ctx.honestMasked,
        })
      : null;
    const text = typeof formatScrubTooltip === "function"
      ? formatScrubTooltip({
          tick: mTick,
          sec: mTick / POLICY_HZ,
          marker: m,
          wpBlue: wp ? wp.wpBlue : m.wpBlue,
          wpRed: wp ? wp.wpRed : m.wpRed,
          swingDelta: m.swingDelta,
          honestMasked: ctx.honestMasked,
          currentTick: ctx.currentTick,
        })
      : (m.label || "");
    const r = tk.getBoundingClientRect();
    showReplayTooltip(r.left + r.width / 2, text, m.tier ?? 1);
  }

  function previewFrameTooltipAtIdx(idx, anchorClientX) {
    if (humanState.active) {
      hideReplayTooltip();
      return;
    }
    const ctx = getTimelineContext();
    if (ctx.buf.length === 0) {
      hideReplayTooltip();
      return;
    }
    const clampedIdx = clamp(idx, 0, Math.max(0, ctx.buf.length - 1));
    const tick = ctx.buf[clampedIdx]?.frame?.tick ?? clampedIdx;
    const wp = typeof lookupTimelineWpAtTick === "function"
      ? lookupTimelineWpAtTick(ctx.wpPoints, tick, {
          currentTick: ctx.currentTick,
          honestMasked: ctx.honestMasked,
        })
      : null;
    const text = typeof formatScrubTooltip === "function"
      ? formatScrubTooltip({
          tick,
          sec: tick / POLICY_HZ,
          marker: null,
          wpBlue: wp ? wp.wpBlue : null,
          wpRed: wp ? wp.wpRed : null,
          swingDelta: null,
          honestMasked: ctx.honestMasked,
          currentTick: ctx.currentTick,
        })
      : fmtEventTime(tick);
    showReplayTooltip(anchorClientX, text, 1);
  }

  function refreshReplayTicks(ctxOverride = null) {
    if (replayTickEls.length === 0) return;
    const ctx = ctxOverride || getTimelineContext();
    const {
      buf, rawMarkers, maxIdx, currentTick, maxTick,
      honestMasked, compact, wpPoints, swings, momentMarkers,
    } = ctx;

    let displayMarkers = [];
    if (buf.length > 1) {
      if (typeof mergeAndTierMarkers === "function" && typeof clusterMarkers === "function") {
        const tiered = mergeAndTierMarkers(rawMarkers, momentMarkers, swings, {
          maxIdx: Math.max(1, maxIdx),
          maxTick,
          currentTick,
          honestMasked,
          tickToIdx: deps.showcasePrehydrated ? showcaseTickToIdx : null,
          points: wpPoints,
        });
        displayMarkers = clusterMarkers(tiered, compact ? 7.5 : 2.2);
      } else {
        displayMarkers = rawMarkers;
      }
    }

    displayedTimelineMarkers.length = 0;
    const n = Math.min(displayMarkers.length, replayTickEls.length);
    for (let i = 0; i < replayTickEls.length; i++) {
      const el = replayTickEls[i];
      if (i < n && buf.length > 1) {
        const m = displayMarkers[i];
        displayedTimelineMarkers[i] = m;
        const pct = Number.isFinite(m.pct)
          ? clamp(m.pct, 0, 100)
          : clamp((m.idx / Math.max(1, maxIdx)) * 100, 0, 100);
        const tier = m.tier ?? 1;
        const extraCount = m.extraCount ?? 0;
        el.style.display = "block";
        el.style.left = pct.toFixed(2) + "%";
        el.style.backgroundColor = m.color || "#94a3b8";
        el.title = m.label || "";
        el.setAttribute("aria-label", m.label || "Replay event");
        el.dataset.seekIdx = String(m.idx);
        el.dataset.tier = String(tier);
        el.dataset.clustered = extraCount > 0 ? "true" : "false";
        if (m.concealed) el.dataset.concealed = "true";
        else delete el.dataset.concealed;
      } else {
        el.style.display = "none";
        el.title = "";
        delete el.dataset.seekIdx;
        delete el.dataset.tier;
        delete el.dataset.clustered;
        delete el.dataset.concealed;
      }
    }
    syncReplayNavButtons(n);
    deps.lastTimelineRibbonKey = "";
    deps.lastTicksMarkersKey = makeTimelineTicksKey(ctx);
    deps.lastTicksHonest = ctx.effectiveHonest;
    deps.lastTicksCompact = compact;
    deps.lastTicksTick = currentTick;
    refreshTimelineRibbon(ctx);
  }

  let forcedControlsLocked = false;
  function syncReplayControlsDisabled(forceLock) {
    if (typeof forceLock === "boolean") forcedControlsLocked = forceLock;
    const locked = humanState.active || forcedControlsLocked;
    if (ui.replayBar) {
      ui.replayBar.classList.toggle("human-locked", locked);
      ui.replayBar.classList.toggle("replay-active", !locked && replayState.active);
    }
    const btns = [
      ui.replayStepBackSec,
      ui.replayStepBack,
      ui.replayStepFwd,
      ui.replayStepFwdSec,
      ui.replaySlider,
      ui.replayLiveBtn,
    ];
    for (let i = 0; i < btns.length; i++) {
      if (btns[i]) btns[i].disabled = locked;
    }
    syncReplayNavButtons(displayedTimelineMarkers.length);
    if (ui.replayPlayBtn) {
      const noSource = replayState.active ? replayState.frozenBuf.length === 0 : deps.serverState === null;
      ui.replayPlayBtn.disabled = locked || noSource;
    }
    if (ui.replayModeBadge) {
      ui.replayModeBadge.classList.remove("replay", "human", "paused");
      if (humanState.active) {
        ui.replayModeBadge.textContent = "LIVE · HUMAN";
        ui.replayModeBadge.classList.add("human");
      } else if (forcedControlsLocked && document.documentElement.dataset.mode === "showcase") {
        ui.replayModeBadge.textContent = "REPLAY";
        ui.replayModeBadge.classList.add("paused");
      } else if (replayState.active) {
        ui.replayModeBadge.textContent = "REPLAY";
        ui.replayModeBadge.classList.add("replay");
      } else if (deps.serverState && deps.serverState.paused) {
        ui.replayModeBadge.textContent = "PAUSED";
        ui.replayModeBadge.classList.add("paused");
      } else {
        ui.replayModeBadge.textContent = document.documentElement.dataset.mode === "showcase" ? "REPLAY" : "LIVE";
      }
    }
  }

  function togglePlayPause() {
    if (humanState.active) return;
    if (!replayState.active) {
      if (deps.serverState === null) return;
      postControl({ paused: !deps.serverState.paused });
      return;
    }
    if (replayState.frozenBuf.length === 0) return;
    if (replayState.isInstantReplay) {
      // Exiting Instant Replay cleanly restores 1.0x audio and hides the REPLAY
      // overlay while preserving pending battle-end handoff for when the user
      // leaves replay (same contract as stepReplay / jumpToEventMarker).
      abortInstantReplay();
      replayState.playing = false;
      replayState.playAccum = 0;
      updateReplayBarUI();
      return;
    }
    replayState.speedOverride = null;
    if (replayState.idx >= replayState.frozenBuf.length - 1) {
      clearReplayAudioDedupe();
      deps.SFX.resetReplayTrackers();
      replayState.idx = 0;
      replayState.playing = true;
      replayState.playAccum = 0;
      applyReplayFrame();
    } else {
      replayState.playing = !replayState.playing;
      replayState.playAccum = 0;
      updateReplayBarUI();
    }
  }

  function updateReplayBarUI() {
    syncReplayControlsDisabled();
    const buf = replayState.active ? replayState.frozenBuf : deps.liveReplayBuf;
    const maxIdx = Math.max(0, buf.length - 1);
    const curIdx = replayState.active
      ? clamp(replayState.idx, 0, maxIdx)
      : deps.showcasePrehydrated ? clamp(deps.liveDisplayIdx, 0, maxIdx) : maxIdx;
    if (ui.replaySlider) {
      ui.replaySlider.max = String(maxIdx);
      ui.replaySlider.value = String(curIdx);
    }
    const curTick = buf.length > 0 ? (buf[curIdx].frame.tick ?? curIdx) : 0;
    const endTick = buf.length > 0 ? (buf[maxIdx].frame.tick ?? maxIdx) : 0;
    const curSec = (curTick / POLICY_HZ).toFixed(1);
    const endSec = (endTick / POLICY_HZ).toFixed(1);
    if (ui.replayTime) {
      ui.replayTime.textContent = `${curSec}/${endSec}s`;
    }
    if (ui.replayPlayBtn) {
      const isPlaying = replayState.active
        ? replayState.playing
        : Boolean(deps.serverState && !deps.serverState.paused);
      ui.replayPlayBtn.textContent = isPlaying ? "⏸" : "▶";
      ui.replayPlayBtn.classList.toggle("active", replayState.active && replayState.playing);
      ui.replayPlayBtn.setAttribute("aria-label", isPlaying ? "Pause" : "Play");
      if (ui.replayBarEl) ui.replayBarEl.classList.toggle("is-paused", !isPlaying);
    }
    if (ui.replayLiveBtn) {
      const isShowcase =
        typeof document !== "undefined" &&
        Boolean(document && document.documentElement && document.documentElement.dataset && document.documentElement.dataset.mode === "showcase");
      ui.replayLiveBtn.classList.toggle("pulse", replayState.active);
      ui.replayLiveBtn.classList.toggle("is-showcase", isShowcase);
      const nextText = isShowcase ? "RESUME ⏭" : "LIVE ⏭";
      const nextTitle = isShowcase ? "Return to Broadcast Playhead [L]" : "Jump to Live [L]";
      const nextAria = isShowcase ? "Resume showcase playback" : "Jump to live broadcast";
      if (ui.replayLiveBtn.textContent !== nextText) ui.replayLiveBtn.textContent = nextText;
      if (ui.replayLiveBtn.title !== nextTitle) ui.replayLiveBtn.title = nextTitle;
      if (typeof ui.replayLiveBtn.setAttribute === "function") {
        ui.replayLiveBtn.setAttribute("aria-label", nextAria);
      }
    }
    if (ui.replayRibbon || ui.replayProgressFill || replayTickEls.length > 0) {
      const ctx = getTimelineContext();
      const ticksKey = makeTimelineTicksKey(ctx);
      if (
        ticksKey !== deps.lastTicksMarkersKey ||
        ctx.effectiveHonest !== deps.lastTicksHonest ||
        ctx.compact !== deps.lastTicksCompact ||
        hasTimelineBoundaryCrossing(ctx, deps.lastTicksTick, ctx.currentTick)
      ) {
        refreshReplayTicks(ctx);
      } else {
        refreshTimelineRibbon(ctx);
      }
    }
  }

  function buildReplayStepMap(entry) {
    if (!entry) return null;
    const base = typeof deps.mapData !== "undefined" ? deps.mapData : null;
    const mv = entry.mapVersion;
    const tiles = (typeof replayState !== "undefined" && replayState.frozenMaps && mv !== undefined)
      ? (replayState.frozenMaps.get(mv) || (base ? base.tiles : null))
      : (base ? base.tiles : null);
    if (!tiles) return base;
    const evs = entry.frame && Array.isArray(entry.frame.events) ? entry.frame.events : [];
    const hasBreach = evs.some((ev) => ev && ev.kind === "door_breach")
      || Boolean(base && Number.isFinite(mv) && Number.isFinite(base.map_version) && mv > base.map_version);
    return {
      w: (base && (base.w ?? base.width)) || (typeof MAP_W === "number" ? MAP_W : 64),
      h: (base && (base.h ?? base.height)) || (typeof MAP_H === "number" ? MAP_H : 64),
      map_version: mv ?? (base ? base.map_version : null),
      map_id: base ? (base.map_id ?? null) : null,
      map_seed: base ? (base.map_seed ?? null) : null,
      map_name: base ? (base.map_name ?? null) : null,
      theme: base ? (base.theme ?? null) : null,
      callouts: base ? (base.callouts ?? null) : null,
      site_a: base ? (base.site_a ?? null) : null,
      site_b: base ? (base.site_b ?? null) : null,
      tiles,
      reason: hasBreach ? "door_breach" : "",
    };
  }

  // Audio-only event dispatch for Instant Replay slow-mo (zero log/ticker/tracer/diorama mutation).
  let lastReplayAudioFrame = null;
  let lastReplayAudioTick = null;
  let lastReplayAudioRound = null;
  function clearReplayAudioDedupe() {
    lastReplayAudioFrame = null;
    lastReplayAudioTick = null;
    lastReplayAudioRound = null;
  }
  function playReplayFrameAudio(frame, opts = {}) {
    if (!frame || frame.paused) return;
    const tick = Number.isFinite(frame.tick) ? Math.trunc(frame.tick) : null;
    const roundNum = frame.scoreboard && Number.isFinite(frame.scoreboard.round_num)
      ? frame.scoreboard.round_num
      : null;
    if (frame === lastReplayAudioFrame) return;
    if (tick !== null && tick === lastReplayAudioTick && roundNum === lastReplayAudioRound) return;
    lastReplayAudioFrame = frame;
    lastReplayAudioTick = tick;
    lastReplayAudioRound = roundNum;
    const mapArg = (opts && opts.map !== undefined)
      ? opts.map
      : (typeof deps.mapData !== "undefined" ? deps.mapData : null);
    deps.SFX.maybeFuseBeep(frame, { plantKeys: false });
    deps.SFX.trackShotgunReloads(frame);
    deps.SFX.trackFootsteps(frame, mapArg);
    deps.SFX.trackWeaponDraws(frame);
    deps.SFX.trackEvades(frame);
    deps.SFX.trackGrenades(frame);
    const evs = frame.events;
    if (!Array.isArray(evs) || evs.length === 0) return;
    const seenFlank = [];
    const seenDink = [];
    const seenShield = [];
    const nearby = (arr, x, y) => arr.some((p) => Math.hypot(p.x - x, p.y - y) < 2.2);
    for (let i = 0; i < evs.length; i++) {
      const ev = evs[i];
      if (!ev || !ev.kind) continue;
      const k = ev.kind;
      if (k === "shot") {
        deps.SFX.playShot(ev.weapon ?? 1, ev.team === 1, ev.x, { y: ev.y });
      } else if (k === "reload") {
        deps.SFX.playReload(ev.weapon, ev.x, { y: ev.y });
      } else if (k === "tracer") {
        const hk = ev.hit_kind || 0;
        if (ev.weapon === 4 || hk === 9 || hk === 10 || hk === 11) {
          deps.SFX.playKnifeSwing(ev.x0, { y: ev.y0 });
          if (hk === 9 || hk === 10) deps.SFX.playKnifeHit(hk === 10, ev.x1, { y: ev.y1 });
        }
        if (hk === 5) deps.SFX.playRicochet(ev.x1, { y: ev.y1 });
        else if (hk === 1) deps.SFX.playSurfaceHit("wall", ev.x1, { y: ev.y1 });
        else if (hk === 2) deps.SFX.playSurfaceHit("wood", ev.x1, { y: ev.y1 });
        else if (hk === 4) {
          if (!nearby(seenFlank, ev.x1, ev.y1)) {
            seenFlank.push({ x: ev.x1, y: ev.y1 });
            deps.SFX.playFlankHit(ev.x1, { y: ev.y1 });
          }
        } else if (hk === 3) deps.SFX.playHit(ev.x1, { y: ev.y1 });
        else if (hk === 6) {
          if (!nearby(seenDink, ev.x1, ev.y1)) {
            seenDink.push({ x: ev.x1, y: ev.y1 });
            deps.SFX.playDink(ev.x1, { y: ev.y1 });
          }
        } else if (hk === 7) {
          if (!nearby(seenShield, ev.x1, ev.y1)) {
            seenShield.push({ x: ev.x1, y: ev.y1 });
            deps.SFX.playShieldClang(ev.x1, { y: ev.y1 });
          }
        }
      } else if (k === "dink") {
        if (!nearby(seenDink, ev.x, ev.y)) {
          seenDink.push({ x: ev.x, y: ev.y });
          deps.SFX.playDink(ev.x, { y: ev.y });
        }
      } else if (k === "shield_clang") {
        if (!nearby(seenShield, ev.x, ev.y)) {
          seenShield.push({ x: ev.x, y: ev.y });
          deps.SFX.playShieldClang(ev.x, { y: ev.y });
        }
      } else if (k === "dmg" && ev.flank) {
        if (!nearby(seenFlank, ev.x, ev.y)) {
          seenFlank.push({ x: ev.x, y: ev.y });
          deps.SFX.playFlankHit(ev.x, { y: ev.y });
        }
      } else if (k === "door_breach") {
        deps.SFX.playDoorBreach(ev.x, { y: ev.y });
      } else if (k === "flash_pop") {
        deps.SFX.playFlashPop(ev.x, { y: ev.y });
      } else if (k === "he_detonate") {
        deps.SFX.playHeExplosion(ev.x, { y: ev.y });
      } else if (k === "heal") {
        deps.SFX.playHeal(ev.x, { y: ev.y });
      } else if (k === "kill" || k === "team_kill") {
        deps.SFX.playBodyFall(ev.x, { y: ev.y });
      } else if (k === "smoke") {
        deps.SFX.playSmoke(ev.x, { y: ev.y });
      } else if (k === "armed") {
        const sArr = ev.site === 1 ? frame.site_a : ev.site === 2 ? frame.site_b : null;
        deps.SFX.playArmed(Array.isArray(sArr) ? { x: sArr[0], y: sArr[1] } : null);
      } else if (k === "round_end") {
        const sArr = frame.armed_site === 1 ? frame.site_a : frame.armed_site === 2 ? frame.site_b : null;
        const sPos = Array.isArray(sArr) ? { x: sArr[0], y: sArr[1] } : null;
        if (ev.win_reason === 3) deps.SFX.playExplosion(sPos);
        else if (ev.win_reason === 4) deps.SFX.playDefuse(sPos);
      }
    }
  }

  function applyReplayFrame() {
    if (!replayState.active || replayState.frozenBuf.length === 0) return;
    replayState.idx = clamp(replayState.idx, 0, replayState.frozenBuf.length - 1);
    replayState.lastShownIdx = replayState.idx;
    const entry = replayState.frozenBuf[replayState.idx];
    if (!entry || !entry.frame) return;

    // Sync doors & map tiles whenever the scrubbed frame's mapVersion differs
    if (entry.mapVersion !== deps.currentDisplayedMapVersion) {
      const tiles = replayState.frozenMaps.get(entry.mapVersion);
      if (tiles) {
        deps.mapData = {
          ...(deps.mapData || deps.latestLiveMap || { w: MAP_W, h: MAP_H }),
          tiles,
          map_version: entry.mapVersion,
        };
        deps.currentDisplayedMapVersion = entry.mapVersion;
        deps.bakedMapVersion = -1;
        bakeStaticMap();
        if (deps.diorama) {
          if (typeof deps.diorama.syncDoorTiles === "function") {
            try {
              deps.diorama.syncDoorTiles(tiles);
              deps.lastDioramaMapVersion = entry.mapVersion;
            } catch (_) {
              syncDioramaMap(deps.mapData);
            }
          } else {
            syncDioramaMap(deps.mapData);
          }
        }
      }
    }

    updateHudFromFrame(entry.frame);
    if (replayState.isInstantReplay && replayState.playing) {
      playReplayFrameAudio(entry.frame);
    }
    updateReplayBarUI();
    deps.pipForceRedraw = true;
  }

  function enterReplayMode(targetIdx) {
    if (humanState.active) return;
    if (!deps.instantReplayEntering && typeof deps.abortVoiceOutro === "function") {
      deps.abortVoiceOutro({ keepPending: true });
    }
    if (!deps.instantReplayEntering && replayState.isInstantReplay) abortInstantReplay();
    if (!replayState.active) {
      if (deps.liveReplayBuf.length === 0) return;
      replayState.active = true;
      deps.SFX.clearDropIn();
      deps.SFX.stopFlashRing();
      resetDropInCues();
      replayState.frozenBuf = deps.liveReplayBuf.slice();
      if (deps.diorama && typeof deps.diorama.setReplayAutoCamSource === "function") {
        deps.diorama.setReplayAutoCamSource(replayState.frozenBuf.length >= 2 ? replayState.frozenBuf : null);
      }
      replayState.frozenMaps = new Map(mapTilesByVersion);
      replayState.frozenMarkers = deps.liveReplayMarkers.slice();
      replayState.frozenKillEvents = deps.liveKillEvents.slice();
      replayState.frozenKillFirstBloodTaken = deps.liveKillFirstBloodTaken;
      replayState.frozenKillEntries = null;
      replayState.frozenGaugeFrames = deps.liveGaugeFrames.slice();
      replayState.frozenGaugesAnalytics = null;
      deps.lastGaugesRenderKey = "";
      deps.lastTimelineRibbonKey = "";
      deps.lastTicksMarkersKey = "";
      replayState.playing = false;
      replayState.playAccum = 0;
      replayState.lastShownIdx = -1;
      cancelClutchSlowMo(true);
      clearRoundVfx();
      deps.SFX.setRoomToneActive(false);
      deps.SFX.flushAcoustics();
      deps.SFX.resetReplayTrackers();
      clearReplayAudioDedupe();
      shakeState.amp = 0;
      shakeState.x3d = 0;
      shakeState.y3d = 0;
      shakeState.x2d = 0;
      shakeState.y2d = 0;
      refreshReplayTicks();
    }
    const maxIdx = Math.max(0, replayState.frozenBuf.length - 1);
    const nextIdx = clamp(targetIdx, 0, maxIdx);
    if (Math.abs(nextIdx - replayState.idx) > 1) {
      clearReplayAudioDedupe();
      deps.SFX.resetReplayTrackers();
    }
    replayState.idx = nextIdx;
    applyReplayFrame();
  }

  function exitReplayMode({ unpause = false, flushPendingEnd = false } = {}) {
    if (replayState.isInstantReplay || instantReplayMachine.getState().active) {
      abortInstantReplay();
    }
    const deferredEnd = flushPendingEnd ? instantReplayMachine.takePendingEnd() : null;
    if (flushPendingEnd && !deferredEnd && typeof deps.isVoiceOutroActive === "function" && deps.isVoiceOutroActive()) {
      if (typeof deps.abortVoiceOutro === "function") {
        deps.abortVoiceOutro({ keepPending: true, stopAudio: true });
      }
    }
    const deferredOutroEnd =
      flushPendingEnd && !deferredEnd && typeof deps.takePendingVoiceOutroEnd === "function"
        ? deps.takePendingVoiceOutroEnd()
        : null;
    replayState.speedOverride = null;
    if (!replayState.active) {
      if (unpause && deps.serverState && deps.serverState.paused) {
        postControl({ paused: false });
      }
      updateReplayBarUI();
      if (deferredEnd) handoffInstantReplayEnd(deferredEnd);
      else if (deferredOutroEnd && typeof deps.handoffVoiceOutroEnd === "function") {
        deps.handoffVoiceOutroEnd(deferredOutroEnd);
      }
      return;
    }
    replayState.active = false;
    replayState.playing = false;
    replayState.playAccum = 0;
    replayState.lastShownIdx = -1;
    replayState.frozenBuf = [];
    if (deps.diorama && typeof deps.diorama.setReplayAutoCamSource === "function") {
      deps.diorama.setReplayAutoCamSource(
        deps.showcasePrehydrated && Array.isArray(deps.liveReplayBuf) && deps.liveReplayBuf.length >= 2
          ? deps.liveReplayBuf
          : null,
      );
    }
    replayState.frozenMaps = new Map();
    replayState.frozenMarkers = [];
    replayState.frozenKillEvents = [];
    replayState.frozenKillFirstBloodTaken = false;
    replayState.frozenKillEntries = null;
    replayState.frozenGaugeFrames = [];
    replayState.frozenGaugesAnalytics = null;
    deps.lastGaugesRenderKey = "";
    deps.lastTimelineRibbonKey = "";
    deps.lastTicksMarkersKey = "";
    hideReplayTooltip();
    replayState.idx = Math.max(0, deps.liveReplayBuf.length - 1);

    // Restore live map tiles & diorama state
    if (deps.latestLiveMap) {
      deps.mapData = deps.latestLiveMap;
      deps.currentDisplayedMapVersion = deps.latestLiveMap.map_version ?? 0;
      deps.bakedMapVersion = -1;
      bakeStaticMap();
      if (deps.diorama) {
        syncDioramaMap(deps.latestLiveMap);
      }
    }
    clearRoundVfx();
    clearReplayAudioDedupe();
    deps.SFX.flushAcoustics();
    deps.SFX.resetReplayTrackers();
    if (deps.currFrame) {
      const curAgents = deps.currFrame.agents || [];
      for (let i = 0; i < curAgents.length; i++) {
        const ag = curAgents[i];
        if (!ag.alive) {
          deadMarkers.set(ag.id, {
            x: ag.x, y: ag.y, aim: ag.aim || 0,
            team: ag.team, role: ag.role ?? 1, weapon: ag.weapon ?? ag.role ?? 1,
          });
        }
      }
      updateHudFromFrame(deps.currFrame);
    }
    refreshReplayTicks();
    updateReplayBarUI();
    if (unpause && deps.serverState && deps.serverState.paused) {
      postControl({ paused: false });
    }
    deps.pipForceRedraw = true;
    if (deferredEnd) handoffInstantReplayEnd(deferredEnd);
    else if (deferredOutroEnd && typeof deps.handoffVoiceOutroEnd === "function") {
      deps.handoffVoiceOutroEnd(deferredOutroEnd);
    }
  }

  function stepReplay(delta) {
    if (humanState.active) return;
    if (replayState.isInstantReplay) abortInstantReplay();
    if (!replayState.active) {
      if (deps.liveReplayBuf.length === 0) return;
      // Pre-hydrated showcase timelines hold the whole round, so stepping
      // forward from the live playhead is meaningful there.
      if (delta >= 0 && !deps.showcasePrehydrated) return;
      const liveIdx = deps.showcasePrehydrated ? deps.liveDisplayIdx : deps.liveReplayBuf.length - 1;
      enterReplayMode(liveIdx + delta);
    } else {
      replayState.playing = false;
      replayState.playAccum = 0;
      replayState.idx = clamp(replayState.idx + delta, 0, Math.max(0, replayState.frozenBuf.length - 1));
      applyReplayFrame();
    }
  }

  // Alt+ArrowLeft / Alt+ArrowRight: jump to the previous/next recorded event marker.
  function jumpToEventMarker(dir) {
    if (humanState.active) return;
    if (replayState.isInstantReplay) abortInstantReplay();
    const raw = replayState.active ? replayState.frozenMarkers : deps.liveReplayMarkers;
    const markers = raw.filter((m) => m && !m.concealed);
    if (markers.length === 0) return;
    const cur = replayState.active
      ? replayState.idx
      : deps.showcasePrehydrated ? deps.liveDisplayIdx : Math.max(0, deps.liveReplayBuf.length - 1);
    const target = findAdjacentMarker(markers, cur, dir);
    if (target) {
      if (replayState.active) {
        replayState.playing = false;
        replayState.playAccum = 0;
      }
      enterReplayMode(target.idx);
      deps.SFX.playTimelineDetent({ reducedMotion: deps.prefersReducedMotion });
    }
  }

  return {
    applyReplayFrame,
    buildEventMarkerMeta,
    buildReplayStepMap,
    clearReplayAudioDedupe,
    enterReplayMode,
    exitReplayMode,
    getDisplayFrame,
    getTimelineContext,
    hideReplayTooltip,
    jumpToEventMarker,
    playReplayFrameAudio,
    previewFrameTooltipAtIdx,
    previewMarkerTooltip,
    recordLiveFrame,
    recordMapPayload,
    refreshReplayTicks,
    stepReplay,
    syncReplayControlsDisabled,
    togglePlayPause,
    updateReplayBarUI,
  };
}
