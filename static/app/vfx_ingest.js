// Extracted from viewer/index.html (Wave 2-A ES-module split).
// Pure structural extraction: zero behavior change; explicit dependencies via `deps`.
export function createVfxIngest(deps) {
  const {
    DEFAULT_TAP_PULSE_MS,
    POLICY_HZ,
    buildKillFeedEntries,
    buildRoundAnalytics,
    chrome,
    clamp,
    computePulsedAgents,
    countPriorCasualties,
    extractKillFeedEventsFromFrames,
    extractStateSummary,
    getActiveMomentTimeline,
    getDisplayFrame,
    humanState,
    invalidateMomentState,
    kfHoverAgentIds,
    kfTapPulses,
    lastTickerMsByTag,
    logLines,
    lookupWinProbMc,
    postControl,
    predictFrameWinProb,
    renderEndOfRoundCard,
    renderGaugesHud,
    renderKillFeed,
    replayState,
    resolveKillFeedTargetAgentIds,
    selectPriorKillEventsFromReplayMeta,
    selectVisibleKillFeed,
    shakeState,
    syncRosterHighlights,
    teamIdentity,
    ui,
  } = deps;

  // ================= EVENT LOG & VFX INGESTION =================
  const EVENT_LOG_TAG_MAP = {
    "kill-blue": "ELIM",
    "kill-red": "ELIM",
    flank: "FLNK",
    dink: "DINK",
    shield: "SHLD",
    breach: "BRCH",
    flash: "FLSH",
    heal: "HEAL",
    armed: "ARM",
  };

  function formatEventLogTime(tick) {
    const secs = Math.max(0, Number(tick) || 0) / POLICY_HZ;
    return `T+${secs.toFixed(1)}s`;
  }

  function pushLog(text, cls, tick = deps.currFrame?.tick) {
    const raw = String(text ?? "");
    const cleanText = raw.replace(/^(?:[✦⛨▣☀✚⚡✕◉★*x+]\s+)/, "");
    let tag = EVENT_LOG_TAG_MAP[cls] || "INFO";
    if (cls === "armed" && (raw.startsWith("★") || /\b(?:wins|draw)\b/i.test(cleanText))) {
      tag = "RND";
    }
    const safeTick = (tick !== null && tick !== undefined && Number.isFinite(Number(tick)))
      ? Number(tick)
      : null;
    logLines.unshift({ text: cleanText, cls, tag, tick: safeTick });
    if (logLines.length > 18) logLines.pop();
    // DOM-safe: event text (incl. server-supplied labels) renders as inert text.
    const frag = document.createDocumentFragment();
    for (const l of logLines) {
      const line = document.createElement("div");
      line.className = l.cls ? `log-line ${l.cls}` : "log-line";
      line.textContent = l.text;
      line.title = l.text;
      if (l.tag) {
        const tagEl = document.createElement("span");
        tagEl.className = "ev-tag";
        tagEl.textContent = l.tag;
        line.prepend(tagEl);
      }
      if (l.tick !== null && l.tick !== undefined) {
        const timeEl = document.createElement("span");
        timeEl.className = "ev-time";
        timeEl.textContent = formatEventLogTime(l.tick);
        line.prepend(timeEl);
      }
      frag.appendChild(line);
    }
    ui.eventLog.replaceChildren(frag);
  }

  function liveEventCallsign(teamCode, seat, frame) {
    const tag = teamCode === 1 ? "BLUE" : "RED";
    if (seat === null || seat === undefined) return tag;
    if (deps.callsignRegistry && typeof deps.callsignRegistry.callsignFor === "function") {
      try {
        const isHuman = teamCode === 0 && Number.isInteger(frame && frame.human_seat) && frame.human_seat === seat;
        const info = deps.callsignRegistry.callsignFor(teamCode === 1 ? "blue" : "red", seat, { isHuman });
        if (info && info.name) return String(info.name);
      } catch (_) {
        // Fall back to the slot label below.
      }
    }
    return `${tag} #${seat + 1}`;
  }

  // Live Broadcast Event Ticker (top-right, max 3 glassmorphic pills, 3.2s fade).
  // Off by default in Broadcast; identical live pills coalesce into a "×N" multiplier.
  function pushTicker(tag, detail, cls) {
    if (!ui.eventTicker || !deps.showTicker) return;
    // Kill lines render in the dedicated CS-style #killFeed overlay above #eventTicker.
    if (ui.killFeed && (tag === "ELIM" || tag === "TK")) return;
    const now = performance.now();
    const dedupKey = `${tag}:${detail || ""}`;
    if (now - (lastTickerMsByTag.get(dedupKey) || 0) < 220) return;
    lastTickerMsByTag.set(dedupKey, now);

    const removePill = (pill) => {
      if (pill.parentNode === ui.eventTicker) ui.eventTicker.removeChild(pill);
    };
    for (const existing of ui.eventTicker.children) {
      if (existing.dataset.tickerKey !== dedupKey) continue;
      const n = (Number(existing.dataset.count) || 1) + 1;
      existing.dataset.count = String(n);
      let mult = existing.querySelector(".ticker-mult");
      if (!mult) {
        mult = document.createElement("span");
        mult.className = "ticker-mult";
        existing.appendChild(mult);
      }
      mult.textContent = `×${n}`;
      existing.style.animation = "none";
      void existing.offsetWidth;
      existing.style.animation = "";
      clearTimeout(existing._tickerTimer);
      existing._tickerTimer = setTimeout(() => removePill(existing), 3250);
      return;
    }

    const pill = document.createElement("div");
    pill.className = `ticker-pill ${cls || ""}`;
    pill.dataset.tickerKey = dedupKey;
    const tagSpan = document.createElement("span");
    tagSpan.className = "ticker-tag";
    tagSpan.textContent = tag;
    pill.appendChild(tagSpan);
    if (detail) {
      const txt = document.createElement("span");
      txt.textContent = detail;
      pill.appendChild(txt);
    }
    ui.eventTicker.appendChild(pill);
    while (ui.eventTicker.children.length > 3) {
      ui.eventTicker.removeChild(ui.eventTicker.firstChild);
    }
    pill._tickerTimer = setTimeout(() => removePill(pill), 3250);
  }

  // Damped Micro-Shake (e^(-14*dt) decay, capped +-0.22m in 3D / +-3px in 2D)
  function addShake(impulse) {
    if (!deps.shakeEnabled || impulse <= 0) return;
    shakeState.amp = Math.min(1.0, Math.max(shakeState.amp, impulse) + impulse * 0.22);
    shakeState.seed = (shakeState.seed + 1.37) % 100;
  }

  function updateShake(dt, now) {
    if (!deps.shakeEnabled || shakeState.amp < 0.002) {
      shakeState.amp = 0;
      shakeState.x3d = 0;
      shakeState.y3d = 0;
      shakeState.x2d = 0;
      shakeState.y2d = 0;
      return;
    }
    shakeState.amp *= Math.exp(-14 * dt);
    const t = now * 0.062;
    const nx = Math.sin(t * 1.7 + shakeState.seed) * 0.65 + Math.cos(t * 3.1) * 0.35;
    const ny = Math.cos(t * 2.1 - shakeState.seed) * 0.65 + Math.sin(t * 3.7) * 0.35;
    shakeState.x3d = clamp(nx * shakeState.amp * 0.22, -0.22, 0.22);
    shakeState.y3d = clamp(ny * shakeState.amp * 0.22, -0.22, 0.22);
    const max2d = 3 * deps.dpr;
    shakeState.x2d = clamp(nx * shakeState.amp * max2d, -max2d, max2d);
    shakeState.y2d = clamp(ny * shakeState.amp * max2d, -max2d, max2d);
  }

  // Spectator-Only Optional Clutch Slow-Mo (650ms 0.35x beat, then restores previous speed)
  function cancelClutchSlowMo(restoreNow) {
    if (deps.clutchTimer !== null) {
      clearTimeout(deps.clutchTimer);
      deps.clutchTimer = null;
    }
    if (ui.clutchToggle) ui.clutchToggle.classList.remove("triggered");
    if (ui.speedBtn) ui.speedBtn.classList.remove("triggered");
    const restore = deps.clutchRestoreSpeed;
    deps.clutchRestoreSpeed = null;
    deps.SFX.setTimeScale(restoreNow && restore !== null ? restore : ((deps.serverState && deps.serverState.speed) || 1.0));
    if (restoreNow && restore !== null) {
      postControl({ speed: restore });
    }
  }

  function triggerClutchSlowMo() {
    if (!deps.clutchSlowMoEnabled || humanState.active) return;
    if (deps.serverState && deps.serverState.paused) return;
    if (deps.clutchRestoreSpeed === null) {
      const curSpeed = (deps.serverState && deps.serverState.speed) || (deps.currFrame && deps.currFrame.speed) || 1.0;
      deps.clutchRestoreSpeed = curSpeed;
      postControl({ speed: 0.35 });
    }
    deps.SFX.setTimeScale(0.35);
    if (ui.clutchToggle) ui.clutchToggle.classList.add("triggered");
    if (ui.speedBtn) ui.speedBtn.classList.add("triggered");
    if (deps.clutchTimer !== null) clearTimeout(deps.clutchTimer);
    deps.clutchTimer = setTimeout(() => {
      deps.clutchTimer = null;
      if (ui.clutchToggle) ui.clutchToggle.classList.remove("triggered");
      if (ui.speedBtn) ui.speedBtn.classList.remove("triggered");
      const restore = deps.clutchRestoreSpeed;
      deps.clutchRestoreSpeed = null;
      deps.SFX.setTimeScale(restore !== null ? restore : 1.0);
      if (restore !== null) {
        postControl({ speed: restore });
      }
    }, 650);
  }

  function resetLiveKillFeed() {
    deps.liveKillEvents = [];
    deps.liveKillEntriesCache = null;
    deps.lastLiveKillTickRecorded = -1;
    deps.liveKillFirstObservedTick = -1;
    deps.liveKillFirstBloodTaken = false;
    deps.liveKillHistoryGen++;
    kfHoverAgentIds.clear();
    kfTapPulses.clear();
    if (!replayState.active && ui.killFeed) {
      renderKillFeed(ui.killFeed, []);
    }
  }

  function hydrateShowcaseKillFeed(steps) {
    deps.liveKillEvents = extractKillFeedEventsFromFrames(steps);
    deps.liveKillEntriesCache = null;
    deps.lastLiveKillTickRecorded = -1;
    // The showcase timeline is complete from round start.
    deps.liveKillFirstObservedTick = 0;
    deps.liveKillFirstBloodTaken = false;
    deps.liveKillHistoryGen++;
    kfHoverAgentIds.clear();
    kfTapPulses.clear();
    if (!replayState.active && ui.killFeed) {
      renderKillFeed(ui.killFeed, []);
    }
  }

  function recordLiveKillEventsFromFrame(msg) {
    if (!msg) return;
    const tick = typeof msg.tick === "number" && Number.isFinite(msg.tick) ? msg.tick : 0;
    if (deps.lastLiveKillTickRecorded >= 0 && tick < deps.lastLiveKillTickRecorded) {
      resetLiveKillFeed();
      invalidateGaugesAnalytics(true);
    }
    const teamSize =
      Number.isInteger(msg.team_size) && msg.team_size > 0
        ? msg.team_size
        : Array.isArray(msg.agents) && msg.agents.length >= 2
          ? Math.floor(msg.agents.length / 2)
          : undefined;
    const humanSeat = Number.isInteger(msg.human_seat) ? msg.human_seat : undefined;
    if (deps.liveKillFirstObservedTick < 0) {
      deps.liveKillFirstObservedTick = tick;
      const priorCasualties = countPriorCasualties(msg);
      if (priorCasualties > 0) {
        // Joined mid-round: the opening kill already happened off-screen.
        deps.liveKillFirstBloodTaken = true;
        deps.liveKillEntriesCache = null;
        const roundNum =
          msg.scoreboard && Number.isInteger(msg.scoreboard.round_num) ? msg.scoreboard.round_num : null;
        backfillLiveKillHistory(tick, priorCasualties, teamSize, humanSeat, roundNum);
      }
    }
    if (!Array.isArray(msg.events) || msg.events.length === 0) return;
    if (tick === deps.lastLiveKillTickRecorded) return;
    let added = false;
    for (let i = 0; i < msg.events.length; i++) {
      const ev = msg.events[i];
      if (!ev || (ev.kind !== "kill" && ev.kind !== "team_kill" && ev.kind !== "helmet_break")) continue;
      deps.liveKillEvents.push({
        ...ev,
        tick,
        ...(teamSize !== undefined ? { team_size: teamSize } : {}),
        ...(humanSeat !== undefined ? { human_seat: humanSeat } : {}),
      });
      added = true;
    }
    if (added) {
      deps.lastLiveKillTickRecorded = tick;
      deps.liveKillEntriesCache = null;
    }
  }

  // Fetch the kills a mid-round joiner missed from the server's replay buffer
  // so First Blood and multi-kill counts match the full round. Best effort:
  // on failure the feed keeps First Blood suppressed and counts from join.
  function backfillLiveKillHistory(firstTick, priorCasualties, teamSize, humanSeat, roundNum) {
    const gen = deps.liveKillHistoryGen;
    fetch("/api/replay/meta?round=current")
      .then((r) => (r.ok ? r.json() : null))
      .then((meta) => {
        if (!meta || gen !== deps.liveKillHistoryGen) return;
        // The server may have started a new round before this response arrived.
        if (roundNum !== null && Number.isInteger(meta.round_num) && meta.round_num !== roundNum) return;
        if (typeof meta.tick_end !== "number" || meta.tick_end < firstTick) return;
        const { events, priorKills } = selectPriorKillEventsFromReplayMeta(meta, firstTick, {
          teamSize,
          humanSeat,
        });
        if (events.length === 0) return;
        deps.liveKillEvents = events.concat(deps.liveKillEvents);
        // The replay window may no longer reach round start (long rounds).
        if (priorKills >= priorCasualties) deps.liveKillFirstBloodTaken = false;
        deps.liveKillEntriesCache = null;
      })
      .catch(() => {});
  }

  function getActiveKillEntries() {
    if (replayState.active) {
      if (!replayState.frozenKillEntries) {
        replayState.frozenKillEntries = buildKillFeedEntries(replayState.frozenKillEvents, {
          registry: deps.callsignRegistry,
          firstBloodTaken: replayState.frozenKillFirstBloodTaken,
        });
      }
      return replayState.frozenKillEntries;
    }
    if (!deps.liveKillEntriesCache) {
      deps.liveKillEntriesCache = buildKillFeedEntries(deps.liveKillEvents, {
        registry: deps.callsignRegistry,
        firstBloodTaken: deps.liveKillFirstBloodTaken,
      });
    }
    return deps.liveKillEntriesCache;
  }

  function getActivePulsedAgents(frame, nowMs) {
    kfTapPulses.forEach((exp, aid) => {
      if (exp <= nowMs) kfTapPulses.delete(aid);
    });
    const tick = frame && typeof frame.tick === "number" && Number.isFinite(frame.tick) ? frame.tick : 0;
    return computePulsedAgents({
      killEntries: getActiveKillEntries(),
      currentTick: tick,
      hoverAgentIds: kfHoverAgentIds,
      tapPulses: kfTapPulses,
      nowMs,
      tapDurationMs: DEFAULT_TAP_PULSE_MS,
    });
  }

  function refreshKillFeed(frame) {
    if (!ui.killFeed) return;
    if (!frame || typeof frame.tick !== "number" || !Number.isFinite(frame.tick)) {
      renderKillFeed(ui.killFeed, []);
      return;
    }
    if (!deps.showKillFeed) {
      renderKillFeed(ui.killFeed, []);
      return;
    }
    const entries = getActiveKillEntries();
    const maxRows = chrome.getEffectiveDensity() === "compact"
      ? Math.min(3, deps.displayState.settings.killFeedMaxRows)
      : deps.displayState.settings.killFeedMaxRows;
    const visible = selectVisibleKillFeed(entries, frame.tick, { maxLines: maxRows });
    renderKillFeed(ui.killFeed, visible);
  }

  if (ui.killFeed) {
    ui.killFeed.addEventListener("pointerover", (e) => {
      if (humanState.active) return;
      const target = e.target && e.target.closest ? e.target : null;
      const row = target ? target.closest(".kf-row") : null;
      kfHoverAgentIds.clear();
      if (!row) {
        syncRosterHighlights(getDisplayFrame(), performance.now());
        return;
      }
      const ids = resolveKillFeedTargetAgentIds(row, target);
      for (let i = 0; i < ids.length; i++) kfHoverAgentIds.add(ids[i]);
      syncRosterHighlights(getDisplayFrame(), performance.now());
    });
    ui.killFeed.addEventListener("pointerleave", () => {
      kfHoverAgentIds.clear();
      syncRosterHighlights(getDisplayFrame(), performance.now());
    });
    ui.killFeed.addEventListener("click", (e) => {
      if (humanState.active) return;
      const target = e.target && e.target.closest ? e.target : null;
      const row = target ? target.closest(".kf-row") : null;
      if (!row) return;
      e.stopPropagation();
      const ids = resolveKillFeedTargetAgentIds(row, target);
      const exp = performance.now() + DEFAULT_TAP_PULSE_MS;
      for (let i = 0; i < ids.length; i++) kfTapPulses.set(ids[i], exp);
      row.classList.add("kf-pulse-active");
      window.setTimeout(() => row.classList.remove("kf-pulse-active"), 550);
      syncRosterHighlights(getDisplayFrame(), performance.now());
    });
  }

  function hydrateShowcaseWinProbMc(wpMc) {
    deps.showcaseWinProbMc = wpMc && typeof wpMc === "object" ? wpMc : null;
  }

  function invalidateGaugesAnalytics(resetFrames = false) {
    if (resetFrames) {
      deps.liveGaugeFrames = [];
      deps.showcaseWinProbMc = null;
    }
    deps.liveGaugeVersion++;
    deps.liveGaugesAnalytics = null;
    deps.liveGaugesAnalyticsVersion = -1;
    replayState.frozenGaugesAnalytics = null;
    deps.lastGaugesRenderKey = "";
    deps.lastRoundEndCardKey = "";
    if (typeof invalidateMomentState === "function") {
      invalidateMomentState(resetFrames);
    }
  }

  function recordLiveGaugeFrame(msg) {
    if (!msg) return;
    const tick = typeof msg.tick === "number" && Number.isFinite(msg.tick) ? msg.tick : 0;
    if (deps.liveGaugeFrames.length > 0) {
      const prev = deps.liveGaugeFrames[deps.liveGaugeFrames.length - 1];
      const prevTick = typeof prev.tick === "number" ? prev.tick : -1;
      if (tick < prevTick) {
        deps.liveGaugeFrames = [];
      } else if (tick === prevTick && prev.done) {
        return;
      }
    }
    if (deps.liveGaugeFrames.length < 2400) {
      deps.liveGaugeFrames.push(msg);
      deps.liveGaugeVersion++;
    }
  }

  function getActiveGaugesAnalytics() {
    const activeMap = replayState.active ? deps.mapData : (deps.latestLiveMap || deps.mapData);
    if (replayState.active) {
      if (!replayState.frozenGaugesAnalytics) {
        const srcFrames =
          replayState.frozenGaugeFrames && replayState.frozenGaugeFrames.length > 0
            ? replayState.frozenGaugeFrames
            : replayState.frozenBuf;
        replayState.frozenGaugesAnalytics = buildRoundAnalytics(srcFrames, {
          model: deps.winProbModel,
          initMap: activeMap,
          registry: deps.callsignRegistry,
          winProbMc: deps.showcaseWinProbMc,
        });
      }
      return replayState.frozenGaugesAnalytics;
    }
    if (!deps.liveGaugesAnalytics || deps.liveGaugesAnalyticsVersion !== deps.liveGaugeVersion) {
      const srcFrames = deps.liveGaugeFrames.length > 0 ? deps.liveGaugeFrames : deps.liveReplayBuf;
      deps.liveGaugesAnalytics = buildRoundAnalytics(srcFrames, {
        model: deps.winProbModel,
        initMap: activeMap,
        registry: deps.callsignRegistry,
        winProbMc: deps.showcaseWinProbMc,
      });
      deps.liveGaugesAnalyticsVersion = deps.liveGaugeVersion;
    }
    return deps.liveGaugesAnalytics;
  }

  function refreshBroadcastGauges(frame) {
    if (!ui.gauges || !ui.gauges.root) return;
    const effectiveHonest = humanState.active
      ? "red"
      : (deps.viewMode === "blue" || deps.viewMode === "red" ? deps.viewMode : null);
    if (!deps.showGauges || !frame || !Array.isArray(frame.agents)) {
      renderGaugesHud(ui.gauges, { visible: false });
      deps.lastGaugesRenderKey = "hidden";
      return;
    }
    const tick = typeof frame.tick === "number" && Number.isFinite(frame.tick) ? frame.tick : 0;
    const versionKey = replayState.active ? replayState.frozenBuf.length : deps.liveGaugeVersion;
    const renderKey = `${replayState.active ? "R" : "L"}:${tick}:${versionKey}:${effectiveHonest || "X"}:${deps.winProbModel ? 1 : 0}:${deps.callsignRegistry ? 1 : 0}:${frame.done ? 1 : 0}`;
    if (renderKey === deps.lastGaugesRenderKey) return;
    deps.lastGaugesRenderKey = renderKey;

    const activeMap = replayState.active ? deps.mapData : (deps.latestLiveMap || deps.mapData);
    const analytics = getActiveGaugesAnalytics();
    const summary = extractStateSummary(frame, activeMap);
    let wpRed = null;
    let wpSource = "heuristic";
    if (typeof frame.wp_mc === "number" && Number.isFinite(frame.wp_mc)) {
      wpRed = frame.wp_mc;
      wpSource = "mc";
    } else if (deps.showcaseWinProbMc && typeof lookupWinProbMc === "function" && lookupWinProbMc(deps.showcaseWinProbMc, 0) !== null) {
      if (frame.done) {
        wpRed = frame.winner === 0 ? 1.0 : frame.winner === 1 ? 0.0 : 0.5;
        wpSource = "mc";
      } else {
        const mcVal = lookupWinProbMc(deps.showcaseWinProbMc, tick);
        if (mcVal !== null) {
          wpRed = mcVal;
          wpSource = "mc";
        } else if (typeof frame.wp_heur === "number" && Number.isFinite(frame.wp_heur)) {
          wpRed = frame.wp_heur;
        } else {
          wpRed = predictFrameWinProb(frame, { initMap: activeMap, model: deps.winProbModel });
        }
      }
    } else if (typeof frame.wp_heur === "number" && Number.isFinite(frame.wp_heur)) {
      wpRed = frame.wp_heur;
    } else {
      wpRed = predictFrameWinProb(frame, { initMap: activeMap, model: deps.winProbModel });
    }
    const points =
      analytics && analytics.points.length > 0
        ? analytics.points
        : [{ tick, wpRed, source: wpSource, armed: summary.armed }];
    const swings = analytics ? analytics.swings : [];
    const maxTick = Math.max(summary.max_ticks || 700, analytics ? analytics.maxTick : 1, tick || 1);
    const momentBundle = getActiveMomentTimeline(analytics);
    const momentMarkers = momentBundle ? momentBundle.curveMarkers : [];

    renderGaugesHud(ui.gauges, {
      visible: true,
      summary,
      wpRed,
      wpSource,
      points,
      swings,
      momentMarkers,
      maxTick,
      honestMasked: Boolean(effectiveHonest),
      honestSide: effectiveHonest,
    });

  }

  // Post-round summary card: docked bottom-right, dismissible, and suppressed when it would only
  // duplicate the open Inspector (desktop) or crowd a phone screen (< 900px shows the strip only).
  function hideRoundEndCard() {
    if (ui.roundEndCardWrap) ui.roundEndCardWrap.hidden = true;
    if (ui.roundEndCard) ui.roundEndCard.hidden = true;
    deps.lastRoundEndCardKey = "";
  }
  function roundCardKeyFor(frame) {
    return `${replayState.active ? "R" : "L"}:${frame.tick ?? 0}:${frame.winner ?? -1}:${deps.showcaseTimelineBase || 0}`;
  }
  function refreshRoundEndCard(frame) {
    if (!ui.roundEndCard || !ui.roundEndCardWrap) return;
    if (!frame || !frame.done) {
      deps.roundCardDismissedKey = "";
      hideRoundEndCard();
      return;
    }
    if (typeof deps.isVoiceOutroBlockingCard === "function" && deps.isVoiceOutroBlockingCard(frame)) {
      hideRoundEndCard();
      return;
    }
    const wide = window.innerWidth >= 900;
    const wantCard =
      deps.displayState.settings.roundSummary === "card" &&
      wide &&
      !chrome.isDrawerOpen() &&
      deps.roundCardDismissedKey !== roundCardKeyFor(frame);
    const analytics = wantCard ? getActiveGaugesAnalytics() : null;
    if (!wantCard || !analytics || !analytics.endSummary) {
      hideRoundEndCard();
      return;
    }
    const momentBundle = getActiveMomentTimeline(analytics);
    const momentMarkers = momentBundle ? momentBundle.curveMarkers : [];
    const cardKey = `${roundCardKeyFor(frame)}:${analytics.endSummary.winner}:${analytics.endSummary.ticks}:${momentMarkers.length}`;
    if (cardKey !== deps.lastRoundEndCardKey) {
      deps.lastRoundEndCardKey = cardKey;
      renderEndOfRoundCard(ui.roundEndCard, {
        ...analytics.endSummary,
        momentMarkers,
        titlesSummary: momentBundle ? momentBundle.titlesSummary : null,
        teamNames: {
          blue: teamIdentity.blue.custom ? teamIdentity.blue.name : "",
          red: teamIdentity.red.custom ? teamIdentity.red.name : "",
        },
      });
    }
    ui.roundEndCardWrap.hidden = ui.roundEndCard.hidden;
  }
  function dismissRoundCard() {
    const f = getDisplayFrame();
    if (f && f.done) deps.roundCardDismissedKey = roundCardKeyFor(f);
    hideRoundEndCard();
  }

  return {
    addShake,
    cancelClutchSlowMo,
    dismissRoundCard,
    getActiveGaugesAnalytics,
    getActiveKillEntries,
    getActivePulsedAgents,
    hideRoundEndCard,
    hydrateShowcaseKillFeed,
    hydrateShowcaseWinProbMc,
    invalidateGaugesAnalytics,
    liveEventCallsign,
    pushLog,
    pushTicker,
    recordLiveGaugeFrame,
    recordLiveKillEventsFromFrame,
    refreshBroadcastGauges,
    refreshKillFeed,
    refreshRoundEndCard,
    resetLiveKillFeed,
    triggerClutchSlowMo,
    updateShake,
  };
}
