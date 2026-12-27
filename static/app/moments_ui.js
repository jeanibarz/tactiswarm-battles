// Extracted from viewer/index.html (Wave 2-A ES-module split).
// Pure structural extraction: zero behavior change; explicit dependencies via `deps`.
export function createMomentsUi(deps) {
  const {
    POLICY_HZ,
    ROLE_LABEL,
    abortInstantReplay,
    activeTracers,
    addShake,
    applyReplayFrame,
    brassCasings,
    bulletTrails,
    clamp,
    clearReplayAudioDedupe,
    computeReplayClockSeconds,
    deadMarkers,
    enterReplayMode,
    extractRoundMoments,
    flashShockwaves,
    floatingTexts,
    formatWinReason,
    getActiveGaugesAnalytics,
    getDisplayFrame,
    heExplosions,
    healParticles,
    hitSparks,
    humanState,
    impactRings,
    invalidateGaugesAnalytics,
    isKnifeTracer,
    liveEventCallsign,
    loadCallsigns,
    loadWinProbModel,
    muzzleFlashes,
    normalizeMoment,
    patchDisplay,
    planMomentBanners,
    pushLog,
    pushTicker,
    refreshBroadcastGauges,
    refreshKillFeed,
    renderMomentBanner,
    renderTitlesSummary,
    replayState,
    scorchDecals,
    selectActiveBanner,
    selectCurveMomentMarkers,
    summarizeOperatorTitles,
    syncRosterHighlights,
    triggerClutchSlowMo,
    ui,
    updateFollowChip,
    updateSquadRoster,
  } = deps;

  // ================= BROADCAST MOMENT BANNERS, STINGERS & TITLES =================
  deps.prebakedShowcaseMoments = null; // normalized array from static bundle (if pre-baked offline)
  let momentTimelineCache = null;
  let momentTimelineCacheKey = "";
  let lastTriggeredBannerKey = "";
  let lastBannerSimTimeS = -1;
  let previewMomentOverride = null; // optional debug/audit override for deterministic screenshots
  deps.activeMomentBanner = null; // active moment banner exposed to Squad Roster highlights
  let lastTitlesUiKey = "";
  const triggeredBannerKeysInRound = new Set();

  function invalidateMomentState(resetRound = false) {
    momentTimelineCache = null;
    momentTimelineCacheKey = "";
    lastTitlesUiKey = "";
    if (resetRound) {
      lastTriggeredBannerKey = "";
      lastBannerSimTimeS = -1;
      deps.activeMomentBanner = null;
      triggeredBannerKeysInRound.clear();
      if (ui.momentBanner) {
        renderMomentBanner(ui.momentBanner, null, { quiet: true });
      }
    }
  }

  function hydrateShowcaseMoments(rawMoments) {
    if (Array.isArray(rawMoments) && rawMoments.length > 0) {
      const cleaned = rawMoments.map((m, i) => normalizeMoment(m, i)).filter(Boolean);
      deps.prebakedShowcaseMoments = cleaned.length > 0 ? cleaned : null;
    } else {
      deps.prebakedShowcaseMoments = null;
    }
    invalidateMomentState(true);
    const cur = getDisplayFrame();
    if (cur) {
      refreshBroadcastGauges(cur);
      refreshMomentBanner(cur, performance.now());
    }
  }

  function getActiveMomentTimeline(analyticsOverride = null) {
    const analytics = analyticsOverride || getActiveGaugesAnalytics();
    const isReplay = replayState.active === true;
    const versionKey = isReplay ? replayState.frozenBuf.length : deps.liveGaugeVersion;
    const prebakedCount = Array.isArray(deps.prebakedShowcaseMoments) ? deps.prebakedShowcaseMoments.length : 0;
    const key = `${isReplay ? "R" : "L"}:${versionKey}:${prebakedCount}:${deps.callsignRegistry ? 1 : 0}:${deps.winProbModel ? 1 : 0}`;
    if (momentTimelineCache && momentTimelineCacheKey === key) {
      return momentTimelineCache;
    }

    const activeMap = isReplay ? deps.mapData : (deps.latestLiveMap || deps.mapData);
    const srcFrames = isReplay
      ? (replayState.frozenGaugeFrames && replayState.frozenGaugeFrames.length > 0
          ? replayState.frozenGaugeFrames
          : replayState.frozenBuf)
      : (deps.liveGaugeFrames.length > 0 ? deps.liveGaugeFrames : deps.liveReplayBuf);
    const wpPoints = analytics && Array.isArray(analytics.points) ? analytics.points : [];

    // Use pre-baked offline moments (from facts.py) when present on showcase bundles;
    // otherwise derive identical moments deterministically client-side.
    const moments =
      Array.isArray(deps.prebakedShowcaseMoments) && deps.prebakedShowcaseMoments.length > 0
        ? deps.prebakedShowcaseMoments
        : extractRoundMoments(srcFrames, {
            initMap: activeMap,
            registry: deps.callsignRegistry,
            wpPoints,
            progressiveMultikill: true,
          });

    const banners = planMomentBanners(moments);
    const curveMarkers = selectCurveMomentMarkers(moments, wpPoints);
    const titlesSummary = summarizeOperatorTitles(moments);
    momentTimelineCache = { moments, banners, curveMarkers, titlesSummary };
    momentTimelineCacheKey = key;
    return momentTimelineCache;
  }

  function jumpToHighlightTick(targetTick) {
    if (humanState.active || !Number.isFinite(targetTick)) return;
    if (replayState.isInstantReplay) abortInstantReplay();
    const buf = replayState.active ? replayState.frozenBuf : deps.liveReplayBuf;
    if (!Array.isArray(buf) || buf.length === 0) return;
    let bestIdx = 0;
    for (let i = 0; i < buf.length; i++) {
      const f = buf[i] && buf[i].frame;
      if (f && typeof f.tick === "number" && f.tick >= targetTick) {
        bestIdx = i;
        break;
      }
      bestIdx = i;
    }
    if (!replayState.active) {
      enterReplayMode(bestIdx);
    } else {
      replayState.playing = false;
      replayState.playAccum = 0;
      if (Math.abs(bestIdx - replayState.idx) > 1) {
        clearReplayAudioDedupe();
        deps.SFX.resetReplayTrackers();
      }
      replayState.idx = bestIdx;
      applyReplayFrame();
    }
  }

  function refreshBattleTitlesUi(bundleOverride = null, frameOverride = null) {
    if (!ui.titlesSummaryBody) return;
    const frame = frameOverride || getDisplayFrame();
    const effectiveHonest = humanState.active
      ? "red"
      : (deps.viewMode === "blue" || deps.viewMode === "red" ? deps.viewMode : null);
    const done = Boolean(frame && frame.done);

    if (effectiveHonest && !done) {
      const fogKey = `FOG:${effectiveHonest}`;
      if (fogKey === lastTitlesUiKey) return;
      lastTitlesUiKey = fogKey;
      if (ui.titlesCountBadge) ui.titlesCountBadge.textContent = "FOG";
      renderTitlesSummary(ui.titlesSummaryBody, null, {
        compact: false,
        emptyText: "Hidden in Honest View until round end.",
      });
      return;
    }

    const bundle = bundleOverride || getActiveMomentTimeline();
    const allMoments = bundle && Array.isArray(bundle.moments) ? bundle.moments : [];
    const curTick =
      frame && typeof frame.tick === "number" && Number.isFinite(frame.tick)
        ? Math.trunc(frame.tick)
        : 0;
    // Spoiler-free: only display titles earned up to the current playback tick (all once round done)
    const revealed = done ? allMoments : allMoments.filter((m) => (m.tick || 0) <= curTick);
    const sum = summarizeOperatorTitles(revealed);
    const uiKey = `${momentTimelineCacheKey}:${done ? "D" : curTick}:${sum.totalMoments}:${sum.operators.length}:${sum.teamTitles.length}`;
    if (uiKey === lastTitlesUiKey) return;
    lastTitlesUiKey = uiKey;
    if (ui.titlesCountBadge) {
      ui.titlesCountBadge.textContent = `${sum.totalMoments} EARNED`;
    }
    renderTitlesSummary(ui.titlesSummaryBody, sum, {
      compact: false,
      emptyText: "No titles earned yet.",
      onJumpTick: jumpToHighlightTick,
    });
  }

  function refreshMomentBanner(frame, nowMs) {
    if (!ui.momentBanner) return;
    const roundBannerVisible = Boolean(ui.roundBanner && ui.roundBanner.classList.contains("visible"));

    if (deps.quietMode) {
      deps.activeMomentBanner = null;
      renderMomentBanner(ui.momentBanner, null, { quiet: true, style: deps.momentStyle, reducedMotion: deps.prefersReducedMotion, roundBannerVisible });
      return;
    }

    if (previewMomentOverride) {
      deps.activeMomentBanner = previewMomentOverride;
      renderMomentBanner(ui.momentBanner, previewMomentOverride, {
        quiet: false,
        style: deps.momentStyle, reducedMotion: deps.prefersReducedMotion,
        roundBannerVisible,
      });
      return;
    }

    if (!frame || !Array.isArray(frame.agents)) {
      deps.activeMomentBanner = null;
      renderMomentBanner(ui.momentBanner, null, { quiet: false, style: deps.momentStyle, reducedMotion: deps.prefersReducedMotion, roundBannerVisible });
      return;
    }

    // Strict Fog-of-War isolation: suppress banners & stingers in Honest View / Human Drop-In
    // so enemy positions, ninja defuse distances, or hidden streaks never leak mid-round.
    const effectiveHonest = humanState.active
      ? "red"
      : (deps.viewMode === "blue" || deps.viewMode === "red" ? deps.viewMode : null);
    if (effectiveHonest && !frame.done) {
      deps.activeMomentBanner = null;
      renderMomentBanner(ui.momentBanner, null, { quiet: true, style: deps.momentStyle, reducedMotion: deps.prefersReducedMotion, roundBannerVisible });
      return;
    }

    const bundle = getActiveMomentTimeline();
    const banners = bundle ? bundle.banners : [];
    if (!banners || banners.length === 0) {
      deps.activeMomentBanner = null;
      renderMomentBanner(ui.momentBanner, null, { quiet: false, style: deps.momentStyle, reducedMotion: deps.prefersReducedMotion, roundBannerVisible });
      return;
    }

    const buf = replayState.active ? replayState.frozenBuf : deps.liveReplayBuf;
    const activeIdx = replayState.active
      ? replayState.idx
      : deps.showcasePrehydrated
        ? Math.min(Math.max(0, buf.length - 1), deps.liveDisplayIdx + deps.showcaseHoldOffset)
        : buf.length - 1;
    const paused = Boolean(replayState.active ? !replayState.playing : ((deps.serverState && deps.serverState.paused) || frame.paused));
    const interpAlpha = paused ? 0 : clamp((nowMs - deps.frameRecvMs) / Math.max(16, deps.tickMs), 0, 1);
    const simTimeS = computeReplayClockSeconds({
      frame,
      buffer: buf,
      activeIdx,
      interpAlpha,
      paused,
      policyHz: POLICY_HZ,
    });

    // Reset edge-trigger set on backward seek / new round
    if (lastBannerSimTimeS >= 0 && simTimeS < lastBannerSimTimeS - 0.5) {
      triggeredBannerKeysInRound.clear();
      lastTriggeredBannerKey = "";
    }
    const isAdvancing = !paused && (lastBannerSimTimeS < 0 || simTimeS >= lastBannerSimTimeS - 0.05);
    lastBannerSimTimeS = simTimeS;

    const active = selectActiveBanner(banners, simTimeS);
    deps.activeMomentBanner = active || null;
    renderMomentBanner(ui.momentBanner, active, {
      quiet: false,
      style: deps.momentStyle, reducedMotion: deps.prefersReducedMotion,
      roundBannerVisible,
    });

    if (active && active.stage && isAdvancing) {
      const trigKey = active.triggerKey;
      if (trigKey && trigKey !== lastTriggeredBannerKey && !triggeredBannerKeysInRound.has(trigKey)) {
        lastTriggeredBannerKey = trigKey;
        triggeredBannerKeysInRound.add(trigKey);
        if (!replayState.active) {
          deps.SFX.playMomentStinger(active.stage.tier, { upgraded: active.upgraded });
        }
        // Legendary moments (tier 3) may trigger existing spectator clutch slow-mo ONLY if user enabled it
        if (active.stage.tier === 3 && deps.clutchSlowMoEnabled && !humanState.active && !replayState.active) {
          triggerClutchSlowMo();
        }
      }
    } else if (!active) {
      lastTriggeredBannerKey = "";
    }
  }

  window.__broadcastMomentsDebug = {
    getState: () => {
      const bundle = getActiveMomentTimeline();
      return {
        quietMode: deps.quietMode,
        prefersReducedMotion: deps.prefersReducedMotion,
        clutchSlowMoEnabled: deps.clutchSlowMoEnabled,
        momentsCount: bundle ? bundle.moments.length : 0,
        bannersCount: bundle ? bundle.banners.length : 0,
        curveMarkersCount: bundle ? bundle.curveMarkers.length : 0,
        titlesSummary: bundle ? bundle.titlesSummary : null,
        bannerVisible: Boolean(ui.momentBanner && !ui.momentBanner.hidden),
        bannerTier: ui.momentBanner ? Number(ui.momentBanner.dataset.tier || 0) : 0,
        bannerTitle: ui.momentBanner ? ui.momentBanner.dataset.title || "" : "",
      };
    },
    previewMoment: (rawMoment, opts = {}) => {
      if (!rawMoment) {
        previewMomentOverride = null;
        const now = performance.now();
        const cur = getDisplayFrame();
        refreshMomentBanner(cur, now);
        syncRosterHighlights(cur, now);
        return null;
      }
      const norm = normalizeMoment(rawMoment, 0);
      if (!norm) return null;
      const sched = planMomentBanners([norm]);
      if (sched.length === 0) return null;
      const active = selectActiveBanner(sched, sched[0].startS);
      if (opts && opts.upgradeFrom && active && active.stage) {
        active.upgraded = true;
        active.stage.upgradeFrom = opts.upgradeFrom;
        active.stage.display.upgradeFrom = opts.upgradeFrom;
        active.stage.display.upgradeLabel = `${opts.upgradeFrom} → ${active.stage.display.headline}`;
        active.stage.display.kicker = active.stage.display.upgradeLabel;
        active.triggerKey = `${active.triggerKey}:up:${opts.upgradeFrom}`;
      }
      previewMomentOverride = active;
      const now = performance.now();
      const cur = getDisplayFrame();
      refreshMomentBanner(cur, now);
      syncRosterHighlights(cur, now);
      return active;
    },
    setQuiet: (val) => {
      patchDisplay({ momentAlerts: val ? "off" : (deps.displayState.lastActiveMoment || "ribbon") });
      const now = performance.now();
      const cur = getDisplayFrame();
      refreshMomentBanner(cur, now);
      syncRosterHighlights(cur, now);
    },
    playStinger: (tier = 1, opts = {}) => {
      if (deps.quietMode) return false;
      return deps.SFX.playMomentStinger(tier, opts);
    },
  };

  loadCallsigns()
    .then((reg) => {
      deps.callsignRegistry = reg;
      deps.liveKillEntriesCache = null;
      replayState.frozenKillEntries = null;
      invalidateGaugesAnalytics();
      const cur = getDisplayFrame();
      if (cur) {
        refreshKillFeed(cur);
        refreshBroadcastGauges(cur);
        updateSquadRoster(cur);
        if (deps.followAgentId !== null) updateFollowChip();
      }
    })
    .catch((err) => {
      console.warn("Broadcast callsigns unavailable; using slot fallback:", err);
    });

  loadWinProbModel()
    .then((mdl) => {
      deps.winProbModel = mdl;
      invalidateGaugesAnalytics();
      const cur = getDisplayFrame();
      if (cur) refreshBroadcastGauges(cur);
    })
    .catch((err) => {
      console.warn("Broadcast win-probability model unavailable; using neutral fallback:", err);
    });

  function clearRoundVfx() {
    deadMarkers.clear();
    bulletTrails.clear();
    floatingTexts.length = 0;
    activeTracers.length = 0;
    scorchDecals.length = 0;
    brassCasings.length = 0;
    impactRings.length = 0;
    flashShockwaves.length = 0;
    heExplosions.length = 0;
    healParticles.length = 0;
    hitSparks.length = 0;
    muzzleFlashes.length = 0;
  }

  function spawnSparkBurst(x, y, dirX, dirY, count, palette, speedBase, dur, shape) {
    const baseAng = (dirX !== 0 || dirY !== 0) ? Math.atan2(dirY, dirX) : 0;
    const spread = (dirX !== 0 || dirY !== 0) ? 1.55 : Math.PI * 2;
    for (let k = 0; k < count; k++) {
      const ang = (dirX !== 0 || dirY !== 0)
        ? baseAng + (Math.random() - 0.5) * spread
        : Math.random() * Math.PI * 2;
      const spd = speedBase * (0.45 + Math.random() * 0.95);
      hitSparks.push({
        x, y,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd,
        color: palette[k % palette.length],
        shape: shape || "spark",
        len: shape === "splinter" ? (0.34 + Math.random() * 0.28) : (0.22 + Math.random() * 0.25),
        born: performance.now(),
        dur: dur * (0.75 + Math.random() * 0.45),
      });
    }
    if (hitSparks.length > 260) hitSparks.splice(0, hitSparks.length - 260);
  }

  function processFrameEvents(frame) {
    if (!frame) return;
    const now = performance.now();

    if (frame.tick <= 2) {
      clearRoundVfx();
    }

    // Ensure fallen operators are always represented even if spectator joined mid-round.
    const curAgentsInit = frame.agents || [];
    for (let i = 0; i < curAgentsInit.length; i++) {
      const ag = curAgentsInit[i];
      if (!ag.alive && !deadMarkers.has(ag.id)) {
        deadMarkers.set(ag.id, {
          x: ag.x, y: ag.y, aim: ag.aim || 0,
          team: ag.team, role: ag.role ?? 1, weapon: ag.weapon ?? ag.role ?? 1,
        });
      }
    }

    // Sync Human Drop-In spatial listener & player-only cues before dispatching world SFX.
    const hasSeat = typeof frame.human_seat === "number";
    const dropInOnFrame = (humanState.active === true || (hasSeat && frame.human_seat >= 0))
      && !(replayState && replayState.active === true);
    if (dropInOnFrame) {
      deps.SFX.updateDropIn(frame, deps.mapData, {
        fireDown: humanState.fireDown === true,
        onPunch: (kind, sev) => {
          if (kind === "dink") addShake(0.32);
          else if (kind === "armor_break" || kind === "flesh") addShake(0.10 + 0.16 * sev);
          else addShake(0.06);
        },
      });
    } else if (hasSeat && frame.human_seat < 0) {
      deps.SFX.clearDropIn();
    }

    let followFocus = null;
    if (!dropInOnFrame && typeof deps.followAgentId === "number") {
      const fAg = curAgentsInit.find((a) => a && a.id === deps.followAgentId);
      if (fAg && Number.isFinite(fAg.x) && Number.isFinite(fAg.y)) {
        followFocus = { x: fAg.x, y: fAg.y };
      }
    }

    deps.SFX.maybeFuseBeep(frame);
    deps.SFX.trackShotgunReloads(frame);
    deps.SFX.trackFootsteps(frame, deps.mapData);
    deps.SFX.trackWeaponDraws(frame);
    deps.SFX.trackEvades(frame);
    deps.SFX.updateActionFocus(frame, followFocus);
    deps.SFX.trackGrenades(frame);
    deps.SFX.trackRoundAudio(frame);

    // Ingest supersonic hitscan tracers directly from snapshot (130 ms streak lifetime)
    const frameTracers = frame.tracers || [];
    for (let i = 0; i < frameTracers.length; i++) {
      const tr = frameTracers[i];
      const w = tr.weapon ?? 1;
      activeTracers.push({
        x0: tr.x0, y0: tr.y0, x1: tr.x1, y1: tr.y1,
        hit_kind: tr.hit_kind || 0,
        weapon: w,
        team: tr.team || 0,
        owner: tr.owner,
        born: now,
        dur: isKnifeTracer(tr) ? deps.KNIFE_SLASH_MS : w === 2 ? 150 : 130,
      });
    }
    if (activeTracers.length > 120) activeTracers.splice(0, activeTracers.length - 120);

    const curAgents = frame.agents || [];
    const curTick = (typeof frame.tick === "number" && Number.isFinite(frame.tick)) ? frame.tick : 0;
    if (typeof processFrameEvents._lastTick === "number" && curTick < processFrameEvents._lastTick) {
      floatingTexts.length = 0;
    }
    processFrameEvents._lastTick = curTick;

    // Cross-frame tick-based callout dedupe/coalescing & priority pool cap (keeps Human Drop-In feedback & 0.25x/4x parity)
    const maxCallouts = ((Number(frame.team_size) || 0) >= 6 || curAgents.length >= 12) ? 4 : 3;
    const maxDmgCallouts = 1;
    const pushOrCoalesceCallout = (entry) => {
      const { kind, priority, x, y, text, color, scale, dur, radius, cooldownTicks, dmgAmount } = entry;
      // Prune expired entries before dedupe/cap accounting
      for (let k = floatingTexts.length - 1; k >= 0; k--) {
        const ft = floatingTexts[k];
        if (!ft || (now - ft.born) >= ft.dur) floatingTexts.splice(k, 1);
      }
      // Match existing nearby entry of the same kind within tick cooldown window
      for (let k = floatingTexts.length - 1; k >= 0; k--) {
        const ft = floatingTexts[k];
        if (ft.kind !== kind) continue;
        const ftTick = Number.isFinite(ft.tick) ? ft.tick : curTick;
        if (curTick - ftTick > cooldownTicks) continue;
        if (Math.hypot((ft.x || 0) - x, (ft.y || 0) - y) > radius) continue;
        if (kind === "dmg") {
          const prevSum = Number.isFinite(ft.dmgSum) ? ft.dmgSum : 0;
          const nextSum = prevSum + Math.round(dmgAmount || 0);
          ft.dmgSum = nextSum;
          ft.text = `-${nextSum}`;
          ft.color = color;
        } else {
          ft.text = text;
          ft.color = color;
        }
        ft.x = x;
        ft.y = y;
        ft.born = now;
        ft.tick = curTick;
        ft.dur = dur;
        return;
      }
      // Enforce max P4 (-dmg) cap before global cap
      if (kind === "dmg") {
        let dmgCount = 0;
        let oldestDmgIdx = -1;
        for (let k = 0; k < floatingTexts.length; k++) {
          const ft = floatingTexts[k];
          if (ft.kind === "dmg") {
            dmgCount++;
            if (oldestDmgIdx < 0 || (ft.born || 0) < (floatingTexts[oldestDmgIdx].born || 0)) {
              oldestDmgIdx = k;
            }
          }
        }
        if (dmgCount >= maxDmgCallouts && oldestDmgIdx >= 0) {
          floatingTexts.splice(oldestDmgIdx, 1);
        }
      }
      // Evict lowest-priority (highest priority number), then oldest entry when pool is full
      while (floatingTexts.length >= maxCallouts) {
        let victimIdx = -1;
        let worstPri = priority;
        let oldestBorn = Infinity;
        for (let k = 0; k < floatingTexts.length; k++) {
          const ft = floatingTexts[k];
          const p = Number.isFinite(ft.priority) ? ft.priority : 4;
          const b = Number.isFinite(ft.born) ? ft.born : 0;
          if (p > worstPri || (p === worstPri && b < oldestBorn)) {
            worstPri = p;
            oldestBorn = b;
            victimIdx = k;
          }
        }
        if (victimIdx < 0) return; // all existing entries have strictly higher priority
        floatingTexts.splice(victimIdx, 1);
      }
      floatingTexts.push({
        x, y, text, color, scale, born: now, dur,
        kind, priority, tick: curTick,
        ...(kind === "dmg" ? { dmgSum: Math.round(dmgAmount || 0) } : {}),
      });
    };

    const flankCalloutsThisFrame = [];
    const hasNearbyFlankCallout = (x, y) =>
      flankCalloutsThisFrame.some((pt) => Math.hypot(pt.x - x, pt.y - y) < 2.2);
    const dinkCalloutsThisFrame = [];
    const hasNearbyDinkCallout = (x, y) =>
      dinkCalloutsThisFrame.some((pt) => Math.hypot(pt.x - x, pt.y - y) < 2.2);
    const shieldCalloutsThisFrame = [];
    const hasNearbyShieldCallout = (x, y) =>
      shieldCalloutsThisFrame.some((pt) => Math.hypot(pt.x - x, pt.y - y) < 2.2);

    const triggerDinkVfx = (x, y, dirX, dirY) => {
      if (hasNearbyDinkCallout(x, y)) return;
      dinkCalloutsThisFrame.push({ x, y });
      spawnSparkBurst(
        x, y, dirX || 0, dirY || 0, 11,
        ["#ffffff", "#f1f5f9", "#cbd5e1", "#7dd3fc"],
        0.21, 290, "spark",
      );
      impactRings.push({ x, y, flank: false, silver: true, born: now, dur: 290 });
      pushOrCoalesceCallout({
        kind: "dink", priority: 2, x, y: y - 1.1, text: "DINK!", color: "#f8fafc",
        scale: 1.02, dur: 680, radius: 2.5, cooldownTicks: 18,
      });
      deps.SFX.playDink(x, { y });
      pushLog("✦ Helmet deflected headshot", "dink", frame.tick);
      pushTicker("DINK!", "HELMET DEFLECT", "dink");
    };

    const triggerShieldClangVfx = (x, y, dirX, dirY) => {
      if (hasNearbyShieldCallout(x, y)) return;
      shieldCalloutsThisFrame.push({ x, y });
      spawnSparkBurst(
        x, y, dirX || 0, dirY || 0, 12,
        ["#38bdf8", "#7dd3fc", "#fde047", "#ffffff"],
        0.24, 300, "spark",
      );
      impactRings.push({ x, y, flank: false, silver: false, shield: true, born: now, dur: 280 });
      pushOrCoalesceCallout({
        kind: "block", priority: 2, x, y: y - 1.05, text: "BLOCK!", color: "#7dd3fc",
        scale: 1.00, dur: 650, radius: 2.5, cooldownTicks: 18,
      });
      deps.SFX.playShieldClang(x, { y });
      if (now - deps.lastShieldLogMs > 700) {
        deps.lastShieldLogMs = now;
        pushLog("⛨ Ballistic shield block", "shield", frame.tick);
      }
      if (now - deps.lastShieldTickerMs > 900) {
        deps.lastShieldTickerMs = now;
        pushTicker("SHIELD BLOCK", "FRONTAL DEFLECT", "shield");
      }
    };

    const forwardToDiorama = (evObj) => {
      if (deps.diorama && typeof deps.diorama.onEvent === "function") {
        try {
          deps.diorama.onEvent(evObj);
        } catch (_) {}
      }
    };

    // Note: Do NOT forward frame.sounds into diorama.onEvent({type:'sound'});
    // diorama3d.js renders frame.sounds directly via its bounded LineLoop pool.

    const events = frame.events || [];
    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      forwardToDiorama(ev);
      if (ev.kind === "shot") {
        const w = ev.weapon ?? 1;
        if (w === 0) addShake(0.12);
        muzzleFlashes.push({
          x: ev.x, y: ev.y, aim: ev.aim, team: ev.team, weapon: w,
          born: now, dur: w === 0 ? 72 : 52, seed: Math.random() * 10,
        });
        // Eject brass shell casing perpendicular to barrel (right-hand ejection port)
        const ejAng = ev.aim + Math.PI * 0.5 + (Math.random() - 0.5) * 0.42;
        const ejSpd = (w === 0 ? 0.14 : 0.11) * (0.7 + Math.random() * 0.6);
        const portX = ev.x + Math.cos(ev.aim) * 0.35;
        const portY = ev.y + Math.sin(ev.aim) * 0.35;
        brassCasings.push({
          x: portX, y: portY,
          vx: Math.cos(ejAng) * ejSpd,
          vy: Math.sin(ejAng) * ejSpd,
          ang: ev.aim + Math.random() * Math.PI,
          vang: (Math.random() - 0.5) * 0.55,
          weapon: w,
          born: now,
          dur: 2000,
        });
        if (brassCasings.length > 160) brassCasings.shift();
        deps.SFX.playShot(w, ev.team === 1, ev.x, { y: ev.y });
      } else if (ev.kind === "reload") {
        deps.SFX.playReload(ev.weapon, ev.x, { y: ev.y });
      } else if (ev.kind === "tracer") {
        const hk = ev.hit_kind || 0;
        if (ev.weapon === 4 || hk === 9 || hk === 10 || hk === 11) {
          // Quick-Knife: every slash whooshes. The sim codes a landed frontal cut 9, a backstab 10
          // and a slash that struck nobody 11 (TS_TRACER_MELEE_MISS), so only 9 and 10 land.
          deps.SFX.playKnifeSwing(ev.x0, { y: ev.y0 });
          if (hk === 9 || hk === 10) deps.SFX.playKnifeHit(hk === 10, ev.x1, { y: ev.y1 });
        }
        const tdx = ev.x1 - ev.x0;
        const tdy = ev.y1 - ev.y0;
        const tlen = Math.hypot(tdx, tdy) || 1;
        const bnx = -tdx / tlen; // bounce-back vector away from wall
        const bny = -tdy / tlen;
        if (hk === 1 || hk === 5) {
          // Concrete wall / ricochet: gold-white spark shower + persistent wall scorch decal
          const pal = hk === 5
            ? ["#ffffff", "#fef08a", "#38bdf8", "#f59e0b"]
            : ["#ffffff", "#fef08a", "#fbbf24", "#f97316"];
          spawnSparkBurst(ev.x1, ev.y1, bnx, bny, hk === 5 ? 10 : 7, pal, hk === 5 ? 0.22 : 0.16, 260, "spark");
          scorchDecals.push({
            x: ev.x1, y: ev.y1,
            r: ev.weapon === 0 ? 0.30 : hk === 5 ? 0.34 : 0.24,
            kind: hk, born: now,
          });
          if (scorchDecals.length > 180) scorchDecals.shift();
          if (hk === 5) deps.SFX.playRicochet(ev.x1, { y: ev.y1 });
          else deps.SFX.playSurfaceHit("wall", ev.x1, { y: ev.y1 });
        } else if (hk === 2) {
          // Thin cover: warm wood splinter sparks + subtle cover chip
          spawnSparkBurst(
            ev.x1, ev.y1, bnx, bny, 6,
            ["#f59e0b", "#d97706", "#fde68a", "#b45309"],
            0.14, 280, "splinter",
          );
          scorchDecals.push({ x: ev.x1, y: ev.y1, r: 0.20, kind: 2, born: now });
          if (scorchDecals.length > 180) scorchDecals.shift();
          deps.SFX.playSurfaceHit("wood", ev.x1, { y: ev.y1 });
        } else if (hk === 3 || hk === 4) {
          // Flesh / 2x Flank: crisp crimson impact ring + crimson hit sparks
          const isFlank = hk === 4;
          impactRings.push({
            x: ev.x1, y: ev.y1, flank: isFlank,
            born: now, dur: isFlank ? 320 : 220,
          });
          spawnSparkBurst(
            ev.x1, ev.y1, 0, 0, isFlank ? 9 : 5,
            isFlank ? ["#ef4444", "#fb7185", "#fbbf24"] : ["#ef4444", "#f43f5e", "#fda4af"],
            isFlank ? 0.17 : 0.11, 240, "dot",
          );
          if (isFlank && !hasNearbyFlankCallout(ev.x1, ev.y1)) {
            flankCalloutsThisFrame.push({ x: ev.x1, y: ev.y1 });
            pushOrCoalesceCallout({
              kind: "flank", priority: 3, x: ev.x1, y: ev.y1 - 1.05, text: "2× FLANK!", color: "#fbbf24",
              scale: 1.05, dur: 700, radius: 3.0, cooldownTicks: 24,
            });
            deps.SFX.playFlankHit(ev.x1, { y: ev.y1 });
            pushTicker("2× FLANK", "REAR CRIT", "flank");
          } else if (!isFlank) {
            deps.SFX.playHit(ev.x1, { y: ev.y1 });
          }
        } else if (hk === 6) {
          // Metallic helmet DINK!
          triggerDinkVfx(ev.x1, ev.y1, bnx, bny);
        } else if (hk === 7) {
          // Ballistic Shield frontal deflection clang!
          triggerShieldClangVfx(ev.x1, ev.y1, bnx, bny);
        }
      } else if (ev.kind === "dink") {
        triggerDinkVfx(ev.x, ev.y, 0, 0);
      } else if (ev.kind === "shield_clang") {
        triggerShieldClangVfx(ev.x, ev.y, 0, 0);
      } else if (ev.kind === "door_breach") {
        addShake(0.42);
        spawnSparkBurst(
          ev.x, ev.y, 0, 0, 16,
          ["#7c4a24", "#a16232", "#d97706", "#f59e0b", "#fde68a"],
          0.22, 420, "splinter",
        );
        scorchDecals.push({ x: ev.x, y: ev.y, r: 0.48, kind: 2, born: now });
        if (scorchDecals.length > 180) scorchDecals.shift();
        pushOrCoalesceCallout({
          kind: "breach", priority: 1, x: ev.x, y: ev.y - 0.85, text: "BREACH!", color: "#fdba74",
          scale: 0.98, dur: 650, radius: 2.5, cooldownTicks: 20,
        });
        deps.SFX.playDoorBreach(ev.x, { y: ev.y });
        pushLog("▣ Door breached", "breach", frame.tick);
        pushTicker("BREACH", "DOOR SHATTERED", "breach");
      } else if (ev.kind === "flash_pop") {
        addShake(0.25);
        flashShockwaves.push({ x: ev.x, y: ev.y, born: now, dur: 460 });
        if (flashShockwaves.length > 16) flashShockwaves.shift();
        spawnSparkBurst(
          ev.x, ev.y, 0, 0, 14,
          ["#ffffff", "#f8fafc", "#e0f2fe", "#fef9c3"],
          0.26, 260, "spark",
        );
        deps.SFX.playFlashPop(ev.x, { y: ev.y });
        pushLog("☀ Flashbang detonated", "flash", frame.tick);
        pushTicker("FLASH", "CONCUSSION POP", "flash");
      } else if (ev.kind === "he_detonate") {
        addShake(0.48);
        if (typeof heExplosions !== "undefined") {
          heExplosions.push({ x: ev.x, y: ev.y, born: now, dur: 620 });
          if (heExplosions.length > 16) heExplosions.shift();
        }
        scorchDecals.push({ x: ev.x, y: ev.y, r: 1.45, kind: 3, born: now });
        if (scorchDecals.length > 180) scorchDecals.shift();
        spawnSparkBurst(
          ev.x, ev.y, 0, 0, 22,
          ["#fff7ed", "#fbbf24", "#f97316", "#ef4444"],
          0.34, 420, "spark",
        );
        deps.SFX.playHeExplosion(ev.x, { y: ev.y });
        pushLog("✦ HE frag detonated", "breach", frame.tick);
        pushTicker("FRAG", "HE DETONATION", "breach");
      } else if (ev.kind === "heal") {
        deps.SFX.playHeal(ev.x, { y: ev.y });
        pushLog("✚ Buddy field-heal", "heal", frame.tick);
        pushTicker("HEAL", "FIELD MEDIC", "heal");
      } else if (ev.kind === "dmg") {
        if (ev.flank) {
          if (!hasNearbyFlankCallout(ev.x, ev.y)) {
            flankCalloutsThisFrame.push({ x: ev.x, y: ev.y });
            impactRings.push({ x: ev.x, y: ev.y, flank: true, born: now, dur: 320 });
            pushOrCoalesceCallout({
              kind: "flank", priority: 3, x: ev.x, y: ev.y - 1.05, text: "2× FLANK!", color: "#fbbf24",
              scale: 1.05, dur: 700, radius: 3.0, cooldownTicks: 24,
            });
            deps.SFX.playFlankHit(ev.x, { y: ev.y });
            pushTicker("2× FLANK", `-${Math.round(ev.amount)} HP`, "flank");
          }
          pushLog(`⚡ 2× flank hit (-${Math.round(ev.amount)} HP)`, "flank", frame.tick);
        } else {
          pushOrCoalesceCallout({
            kind: "dmg", priority: 4, x: ev.x, y: ev.y - 0.72,
            text: `-${Math.round(ev.amount)}`,
            color: ev.team === 1 ? "#7dd3fc" : "#fda4af",
            scale: 0.82, dur: 480, radius: 1.8, cooldownTicks: 10,
            dmgAmount: ev.amount,
          });
        }
      } else if (ev.kind === "kill" || ev.kind === "team_kill") {
        addShake(0.30);
        deps.SFX.playBodyFall(ev.x, { y: ev.y });
        const victimId = (typeof ev.victim === "number" && Number.isFinite(ev.victim)) ? ev.victim : ev.id;
        const victimTeam = (typeof ev.victim_team === "number" && Number.isFinite(ev.victim_team)) ? ev.victim_team : ev.team;
        deadMarkers.set(victimId, {
          x: ev.x, y: ev.y, aim: ev.aim ?? 0,
          team: victimTeam, role: ev.role ?? 1, weapon: typeof ev.weapon === "number" ? ev.weapon : (ev.role ?? 1),
        });
        // Suppress redundant ELIMINATED text when KillFeed is active; always keep TEAM KILL (P1) and Cinema mode kills
        if (ev.kind === "team_kill") {
          pushOrCoalesceCallout({
            kind: "team_kill", priority: 1, x: ev.x, y: ev.y - 1.3, text: "TEAM KILL",
            color: victimTeam === 1 ? "#38bdf8" : "#fb7185",
            scale: 0.96, dur: 750, radius: 2.0, cooldownTicks: 22,
          });
        } else if (!deps.showKillFeed) {
          pushOrCoalesceCallout({
            kind: "elim", priority: 3, x: ev.x, y: ev.y - 1.3, text: "ELIMINATED",
            color: victimTeam === 1 ? "#38bdf8" : "#fb7185",
            scale: 0.96, dur: 750, radius: 2.0, cooldownTicks: 22,
          });
        }
        const side = victimTeam === 1 ? "BLUE" : "RED";
        const role = ROLE_LABEL[ev.role] || "Op";
        const hasKiller = typeof ev.killer === "number" && Number.isFinite(ev.killer) && ev.killer >= 0;
        if (hasKiller) {
          const teamSize = Math.max(1, Number(frame.team_size) || Math.floor(curAgents.length / 2) || 5);
          const killerTeam = (typeof ev.killer_team === "number" && Number.isFinite(ev.killer_team))
            ? ev.killer_team
            : (ev.kind === "team_kill" ? victimTeam : (victimTeam === 1 ? 0 : 1));
          const kSeat = ev.killer % teamSize;
          const vSeat = (typeof victimId === "number" && Number.isFinite(victimId) && victimId >= 0)
            ? victimId % teamSize
            : null;
          // Same call-signs as the kill feed / captions (falls back to "BLUE #3" before callsigns load).
          const pairLabel = `${liveEventCallsign(killerTeam, kSeat, frame)} ▸ ${liveEventCallsign(victimTeam, vSeat, frame)}`;
          if (ev.kind === "team_kill") {
            pushLog(`✕ TK ${pairLabel}`, victimTeam === 1 ? "kill-blue" : "kill-red", frame.tick);
            pushTicker("TK", pairLabel, victimTeam === 1 ? "elim-blue" : "elim-red");
          } else {
            pushLog(`✕ ${pairLabel}`, victimTeam === 1 ? "kill-blue" : "kill-red", frame.tick);
            pushTicker("ELIM", pairLabel, victimTeam === 1 ? "elim-red" : "elim-blue");
          }
        } else {
          pushLog(`✕ ${side} ${role} eliminated`, victimTeam === 1 ? "kill-blue" : "kill-red", frame.tick);
          pushTicker(ev.kind === "team_kill" ? "TK" : "ELIM", `${side} ${role.toUpperCase()}`, victimTeam === 1 ? "elim-red" : "elim-blue");
        }

        // Spectator-only clutch slow-mo on final kill or true 1vX clutch kill (never 5v2->5v1 stomps)
        if (deps.clutchSlowMoEnabled && !humanState.active && curAgents.length > 0) {
          let aliveBlue = 0;
          let aliveRed = 0;
          for (let k = 0; k < curAgents.length; k++) {
            if (curAgents[k].alive) {
              if (curAgents[k].team === 1) aliveBlue++;
              else aliveRed++;
            }
          }
          const isFinalKill = aliveBlue === 0 || aliveRed === 0;
          const killerTeamForClutch = ev.kind === "kill"
            ? (typeof ev.killer_team === "number" && Number.isFinite(ev.killer_team)
                ? ev.killer_team
                : (hasKiller && (victimTeam === 0 || victimTeam === 1) ? (victimTeam === 1 ? 0 : 1) : null))
            : null;
          const isOneVxClutch =
            (killerTeamForClutch === 1 && aliveBlue === 1) ||
            (killerTeamForClutch === 0 && aliveRed === 1);
          if (isFinalKill || isOneVxClutch) {
            triggerClutchSlowMo();
          }
        }
      } else if (ev.kind === "smoke") {
        deps.SFX.playSmoke(ev.x, { y: ev.y });
      } else if (ev.kind === "ping") {
        deps.SFX.playPing();
      } else if (ev.kind === "armed") {
        const sName = ev.site === 1 ? "SITE A" : "SITE B";
        const sArr = ev.site === 1 ? frame.site_a : ev.site === 2 ? frame.site_b : null;
        const sPos = Array.isArray(sArr) ? { x: sArr[0], y: sArr[1] } : null;
        deps.SFX.playArmed(sPos);
        pushLog(`◉ ${sName} armed — fuse live`, "armed", frame.tick);
      } else if (ev.kind === "round_end") {
        const sArr = frame.armed_site === 1 ? frame.site_a : frame.armed_site === 2 ? frame.site_b : null;
        const sPos = Array.isArray(sArr) ? { x: sArr[0], y: sArr[1] } : null;
        // Reason 3 = charge detonated, 4 = defused: that sound first, then the sting.
        if (ev.win_reason === 3) deps.SFX.playExplosion(sPos);
        else if (ev.win_reason === 4) deps.SFX.playDefuse(sPos);
        const stingerDelay = ev.win_reason === 3 ? 1.1 : ev.win_reason === 4 ? 0.9 : 0;
        if (humanState && humanState.active === true) deps.SFX.playRoundStinger(ev.winner, stingerDelay, 0);
        else deps.SFX.playRoundStinger(ev.winner, stingerDelay);
        const wText = ev.winner === 1 ? "Blue wins" : ev.winner === 0 ? "Red wins" : "Round draw";
        const rText = formatWinReason(ev.win_reason, ev.win_reason_label);
        pushLog(`★ ${wText} (${rText})`, "armed", frame.tick);
        if (ev.win_reason === 3 || ev.win_reason === 4) {
          triggerClutchSlowMo();
        }
      }
    }

    // Maintain bullet tracer trails
    const activeBulletIds = new Set();
    const bullets = frame.bullets || [];
    for (let i = 0; i < bullets.length; i++) {
      const b = bullets[i];
      activeBulletIds.add(b.id);
      let tr = bulletTrails.get(b.id);
      if (!tr) {
        tr = [];
        bulletTrails.set(b.id, tr);
      } else if (tr.length > 0) {
        const last = tr[tr.length - 1];
        if (Math.hypot(b.x - last.x, b.y - last.y) > 14) tr.length = 0;
      }
      tr.push({ x: b.x, y: b.y });
      if (tr.length > 4) tr.shift();
    }
    for (const id of bulletTrails.keys()) {
      if (!activeBulletIds.has(id)) bulletTrails.delete(id);
    }
  }

  return {
    clearRoundVfx,
    getActiveMomentTimeline,
    hydrateShowcaseMoments,
    invalidateMomentState,
    processFrameEvents,
    refreshBattleTitlesUi,
    refreshMomentBanner,
  };
}
