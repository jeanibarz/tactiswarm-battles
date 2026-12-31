// Extracted from viewer/index.html (Wave 2-A ES-module split).
// Pure structural extraction: zero behavior change; explicit dependencies via `deps`.
export function createHudStateController(deps) {
  const {
    LEGACY_FUSE_TICKS,
    MAP_H,
    MAP_W,
    POLICY_HZ,
    RULE_AMMO_CQB,
    RULE_COMMS_BLACKOUT,
    RULE_FRIENDLY_FIRE,
    RULE_HE_GRENADES,
    RULE_LEGACY_ACOUSTICS,
    RULE_LEGACY_DEFUSE,
    RULE_LEGACY_FLASH,
    RULE_LEGACY_LOADOUT,
    RULE_PAPER_WALLS,
    RULE_PROXIMITY_RADIO,
    RULE_RICOCHET,
    RULE_TACTICAL_REALISM,
    WEAPON_SHORT,
    ammoCqbOn,
    bluePipEls,
    cancelClutchSlowMo,
    canvasFrame,
    chrome,
    clamp,
    dynamicMovementOn,
    exitReplayMode,
    getActiveGaugesAnalytics,
    getDisplayFrame,
    hideReplayTooltip,
    humanArmsHud,
    humanState,
    isPointVisibleToSquad,
    lowCoverOccludesZ,
    parseControllerFallback,
    redPipEls,
    refreshBattleTitlesUi,
    refreshBroadcastGauges,
    refreshKillFeed,
    refreshRoundEndCard,
    refreshTeamCommsUI,
    replayState,
    resetDropInCues,
    resizeArena,
    setFollowTarget,
    setTeamIdentity,
    showControlsToast,
    syncChrome,
    syncReplayControlsDisabled,
    teamIdentity,
    ui,
    updateFollowChip,
    updateReplayBarUI,
    updateSquadRoster,
  } = deps;

  // win_reason 1 = displayed Blue (CT) wiped, 2 = displayed Red (T) wiped (see sim/tactiswarm_core.h).
  function formatWinReason(winReason, rawLabel) {
    if (winReason === 1) return "blue eliminated";
    if (winReason === 2) return "red eliminated";
    return String(rawLabel || "").replace(/_/g, " ").trim();
  }
  // " · MVP: Name (+x.x% WPA)" for the victory strip, so the strip alone (Inspector open, phones,
  // Focus) still names the round MVP. Analytics are cached per frame version; "" when unavailable.
  function roundStripMvpInfo() {
    let mvp = null;
    try {
      const analytics = getActiveGaugesAnalytics();
      mvp = analytics && analytics.endSummary ? analytics.endSummary.mvp : null;
    } catch (_) {
      mvp = null;
    }
    if (!mvp || !mvp.name || !Number.isFinite(mvp.wpaPct)) return null;
    const sign = mvp.wpaPct >= 0 ? "+" : "";
    return { name: mvp.name, text: `MVP: ${mvp.name} (${sign}${mvp.wpaPct.toFixed(1)}% WPA)` };
  }
  function updateRoundEndUi(f) {
    if (!f) return;
    if (f.done && deps.displayState.settings.roundSummary !== "off") {
      ui.roundBanner.classList.add("visible");
      ui.roundBanner.classList.remove("red", "draw");
      if (f.winner === 1) {
        ui.roundBannerTitle.textContent = teamIdentity.blue.custom
          ? `${teamIdentity.blue.name.toUpperCase()} (BLUE CT) VICTORY`
          : "BLUE (CT) VICTORY";
        ui.roundBannerTitle.style.color = "#38bdf8";
      } else if (f.winner === 0) {
        ui.roundBanner.classList.add("red");
        ui.roundBannerTitle.textContent = teamIdentity.red.custom
          ? `${teamIdentity.red.name.toUpperCase()} (RED T) VICTORY`
          : "RED (T) VICTORY";
        ui.roundBannerTitle.style.color = "#fb7185";
      } else {
        ui.roundBanner.classList.add("draw");
        ui.roundBannerTitle.textContent = "ROUND DRAW / DOUBLE LOSS";
        ui.roundBannerTitle.style.color = "#f59e0b";
      }
      const reasonText = formatWinReason(f.win_reason, f.win_reason_label) || "ROUND COMPLETE";
      const mvpInfo = roundStripMvpInfo();
      if (typeof ui.roundBannerSub.replaceChildren === "function" && typeof document !== "undefined" && typeof document.createElement === "function") {
        const reasonEl = document.createElement("span");
        reasonEl.className = "round-banner-reason";
        reasonEl.textContent = reasonText;
        if (mvpInfo) {
          const mvpEl = document.createElement("span");
          mvpEl.className = "round-banner-mvp";
          mvpEl.textContent = mvpInfo.text;
          ui.roundBannerSub.replaceChildren(reasonEl, mvpEl);
        } else {
          ui.roundBannerSub.replaceChildren(reasonEl);
        }
      } else {
        ui.roundBannerSub.textContent = mvpInfo ? `${reasonText} · ${mvpInfo.text}` : reasonText;
      }
    } else {
      ui.roundBanner.classList.remove("visible");
    }
    refreshRoundEndCard(f);
  }
  function updateGhostStatusBadge(f) {
    const el = ui && ui.ghostStatusBadge;
    if (!el) return;
    const metas = f && f.belief_meta;
    if (!metas || typeof metas !== "object") {
      if (el.textContent !== "") el.textContent = "";
      return;
    }
    const isHumanLive = Boolean(humanState && humanState.active && !(replayState && replayState.active));
    const effectiveHonestTeam = isHumanLive ? 0 : (deps.viewMode === "blue" ? 1 : deps.viewMode === "red" ? 0 : -1);
    const keys = effectiveHonestTeam >= 0 ? [String(effectiveHonestTeam)] : ["0", "1"];
    let hasActive = false;
    let hasSwm = false;
    let hasStale = false;
    let hasLegacy = false;
    for (let i = 0; i < keys.length; i++) {
      const m = metas[keys[i]];
      if (!m || typeof m !== "object") continue;
      if (m.source === "spatial_wm") {
        hasSwm = true;
        if (m.reason === "active") hasActive = true;
      } else if (m.source === "legacy_stale") {
        hasStale = true;
      } else if (m.source === "legacy_trained") {
        hasLegacy = true;
      }
    }
    const label = hasActive
      ? "JEPA: active"
      : hasSwm
        ? "JEPA: search prior"
        : hasStale
          ? "JEPA: legacy ckpt (MEM only)"
          : hasLegacy
            ? "JEPA: legacy"
            : "";
    if (el.textContent !== label) el.textContent = label;
  }
  function updateHudFromFrame(f) {
    if (!f) return;
    updateGhostStatusBadge(f);
    refreshKillFeed(f);
    refreshBroadcastGauges(f);
    refreshTeamCommsUI(f);
    if (typeof refreshBattleTitlesUi === "function") {
      refreshBattleTitlesUi(null, f);
    }

    const sb = f.scoreboard || {};
    if (teamIdentity.league && Number.isFinite(teamIdentity.blue.seriesScore) && Number.isFinite(teamIdentity.red.seriesScore)) {
      const bAdd = f.done && f.winner === 1 ? 1 : 0;
      const rAdd = f.done && f.winner === 0 ? 1 : 0;
      ui.blueScore.textContent = teamIdentity.blue.seriesScore + bAdd;
      ui.redScore.textContent = teamIdentity.red.seriesScore + rAdd;
    } else {
      ui.blueScore.textContent = sb.red_rounds ?? 0;
      ui.redScore.textContent = sb.blue_rounds ?? 0;
    }
    if (deps.followAgentId !== null) updateFollowChip(f);

    // Alive pips (pre-allocated spans, zero innerHTML per tick): team 1 = Blue (CT), team 0 = Red (T)
    const blues = (f.agents || []).filter((a) => a.team === 1);
    const reds = (f.agents || []).filter((a) => a.team === 0);
    let blueMask = `${blues.length}:`;
    for (let i = 0; i < blues.length; i++) blueMask += blues[i].alive ? "1" : "0";
    const blueMaskChanged = blueMask !== deps.lastBluePipMask;
    if (blueMaskChanged) {
      deps.lastBluePipMask = blueMask;
      for (let i = 0; i < bluePipEls.length; i++) {
        const el = bluePipEls[i];
        if (i < blues.length) {
          el.style.display = "";
          el.classList.toggle("dead", !blues[i].alive);
        } else {
          el.style.display = "none";
        }
      }
    }
    let redMask = `${reds.length}:`;
    for (let i = 0; i < reds.length; i++) redMask += reds[i].alive ? "1" : "0";
    const redMaskChanged = redMask !== deps.lastRedPipMask;
    if (redMaskChanged) {
      deps.lastRedPipMask = redMask;
      for (let i = 0; i < redPipEls.length; i++) {
        const el = redPipEls[i];
        if (i < reds.length) {
          el.style.display = "";
          el.classList.toggle("dead", !reds[i].alive);
        } else {
          el.style.display = "none";
        }
      }
    }
    if (blueMaskChanged || redMaskChanged) {
      const isCompact8 = blues.length > 5 || reds.length > 5;
      if (ui.bluePips && ui.bluePips.classList) ui.bluePips.classList.toggle("compact-8", isCompact8);
      if (ui.redPips && ui.redPips.classList) ui.redPips.classList.toggle("compact-8", isCompact8);
      const rosterGridEl = document.querySelector ? document.querySelector(".roster-grid") : null;
      if (rosterGridEl && rosterGridEl.classList) rosterGridEl.classList.toggle("compact-8", isCompact8);
    }

    // Round Clock or Armed Fuse Countdown
    const exhInfo = teamIdentity.exhibition;
    const exhShort =
      exhInfo && typeof exhInfo.shortLabel === "string" ? exhInfo.shortLabel.trim() : "";
    const exhChip =
      exhInfo && typeof exhInfo.chipLabel === "string" ? exhInfo.chipLabel.trim() : "";
    const isShowcase = Boolean(
      document.documentElement &&
      document.documentElement.dataset &&
      document.documentElement.dataset.mode === "showcase"
    );
    if (f.armed_site > 0) {
      const fuseS = Math.max(0, (f.fuse_remaining || 0) / POLICY_HZ).toFixed(1);
      ui.roundClock.textContent = `◉ ${fuseS}s`;
      ui.roundClock.classList.add("armed");
      const armedTag = replayState.active || isShowcase ? " · REPLAY" : (f.paused ? " · PAUSED" : "");
      ui.roundPhase.textContent = `SITE ${f.armed_site === 1 ? "A" : "B"} ARMED${armedTag}`;
    } else {
      const remS = Math.max(0, ((f.max_ticks || 700) - (f.tick || 0)) / POLICY_HZ).toFixed(1);
      ui.roundClock.textContent = `${remS}s`;
      ui.roundClock.classList.remove("armed");
      const phaseTag = replayState.active || isShowcase ? "REPLAY" : (f.paused ? "PAUSED" : "LIVE");
      if (teamIdentity.league) {
        ui.roundPhase.textContent = `${teamIdentity.league.shortStage} · R${teamIdentity.league.roundNo} · ${phaseTag}`;
      } else if (exhShort) {
        ui.roundPhase.textContent = `EXH · ${exhShort.toUpperCase()} · ${phaseTag}`;
      } else {
        ui.roundPhase.textContent = `ROUND ${sb.round_num || 1} · ${phaseTag}`;
      }
    }

    // Rule active badge
    const rf = f.rule_flags || 0;
    const ruleTags = [];
    const seenRuleTags = new Set();
    const pushRuleTag = (label) => {
      const clean = String(label || "").trim();
      if (!clean) return;
      const key = clean.toUpperCase();
      if (seenRuleTags.has(key)) return;
      seenRuleTags.add(key);
      ruleTags.push(clean);
    };
    if (exhChip) pushRuleTag(exhChip);
    if (rf & RULE_PAPER_WALLS) pushRuleTag("PAPER WALLS");
    if (rf & RULE_PROXIMITY_RADIO) pushRuleTag("PROX RADIO");
    if (rf & RULE_COMMS_BLACKOUT) pushRuleTag("BLACKOUT");
    if (rf & RULE_RICOCHET) pushRuleTag("RICOCHET");
    if (rf & RULE_FRIENDLY_FIRE) pushRuleTag("FRIENDLY FIRE");
    if (rf & RULE_TACTICAL_REALISM) pushRuleTag("REALISM");
    const isShowcaseHud =
      typeof document !== "undefined" &&
      Boolean(document && document.documentElement && document.documentElement.dataset && document.documentElement.dataset.mode === "showcase");
    if (!isShowcaseHud) {
      if (rf & RULE_LEGACY_DEFUSE) pushRuleTag("LEGACY DEFUSE");
      if (rf & RULE_LEGACY_ACOUSTICS) pushRuleTag("LEGACY ACOUSTICS");
      if (rf & RULE_LEGACY_FLASH) pushRuleTag("LEGACY FLASH");
      if ((rf & RULE_LEGACY_LOADOUT) !== 0) pushRuleTag("LEGACY LOADOUT");
    }
    if (rf & RULE_HE_GRENADES) pushRuleTag("HE FRAGS");
    if (ui.ruleChip) {
      if (ruleTags.length > 0) {
        ui.ruleChip.style.display = "inline-block";
        const chipText = ruleTags.join(" · ");
        ui.ruleChip.textContent = chipText;
        ui.ruleChip.title = chipText;
      } else {
        ui.ruleChip.style.display = "none";
        ui.ruleChip.title = "";
      }
    }

    if (f.perf && typeof f.perf === "object") {
      if (Number.isFinite(f.perf.sim_ms)) deps.lastServerPerf.sim_ms = f.perf.sim_ms;
      if (Number.isFinite(f.perf.infer_ms)) deps.lastServerPerf.infer_ms = f.perf.infer_ms;
      if (Number.isFinite(f.perf.total_ms)) deps.lastServerPerf.total_ms = f.perf.total_ms;
    }

    // Squad HP comparison summary strip (strictly honors Honest-View FOW: zero hidden enemy HP leak)
    const effectiveHonest = humanState.active ? "red" : (deps.viewMode === "blue" || deps.viewMode === "red" ? deps.viewMode : null);
    let blueTotHp = 0, redTotHp = 0;
    for (let i = 0; i < blues.length; i++) if (blues[i].alive) blueTotHp += Math.max(0, Math.round(blues[i].hp || 0));
    for (let i = 0; i < reds.length; i++) if (reds[i].alive) redTotHp += Math.max(0, Math.round(reds[i].hp || 0));
    const maskBlueHp = effectiveHonest === "red";
    const maskRedHp = effectiveHonest === "blue";
    if (ui.rosterBlueHp) ui.rosterBlueHp.textContent = maskBlueHp ? "FOG" : `${blueTotHp} HP`;
    if (ui.rosterRedHp) ui.rosterRedHp.textContent = maskRedHp ? "FOG" : `${redTotHp} HP`;
    const totHp = blueTotHp + redTotHp;
    const bluePct = (maskBlueHp || maskRedHp) ? 50 : (totHp > 0 ? Math.round((blueTotHp / totHp) * 100) : 50);
    if (ui.rosterBlueBar) ui.rosterBlueBar.style.width = `${bluePct}%`;
    if (ui.rosterRedBar) ui.rosterRedBar.style.width = `${100 - bluePct}%`;

    // Human smoke/flash charges, live HP bar, armor/helmet, crouch, & live weapon/ammo HUD display
    if (f.human_seat >= 0 && reds[f.human_seat]) {
      const hAg = reds[f.human_seat];
      const hKia = !hAg.alive;
      if (ui.humanHud) ui.humanHud.classList.toggle("is-kia", hKia);
      if (ui.humanKiaNote) ui.humanKiaNote.hidden = !hKia;
      if (ui.humanHpPill && ui.humanHp && ui.humanHpFill) {
        const hpVal = hAg.alive ? Math.max(0, Math.round(hAg.hp ?? 0)) : 0;
        const hpMax = Math.max(1, Math.round(hAg.max_hp ?? 100));
        const hpFrac = clamp(hpVal / hpMax, 0, 1);
        ui.humanHp.textContent = hAg.alive ? String(hpVal) : "KIA";
        ui.humanHpFill.style.width = `${Math.round(hpFrac * 100)}%`;
        ui.humanHpPill.classList.toggle("kia", !hAg.alive);
        ui.humanHpPill.classList.toggle("low", hAg.alive && hpFrac <= 0.35);
        ui.humanHpPill.classList.toggle("mid", hAg.alive && hpFrac > 0.35 && hpFrac <= 0.65);
      }
      ui.humanSmokes.textContent = hAg.smokes ?? 0;
      const era7He = ((rf & RULE_HE_GRENADES) !== 0) && ((rf & RULE_LEGACY_LOADOUT) === 0);
      const legacyScoutHe = ((rf & RULE_HE_GRENADES) !== 0) && ((rf & RULE_LEGACY_LOADOUT) !== 0) && hAg.role === 2;
      ui.humanUtilLabel.textContent = (hAg.role === 0) ? "Flash" : (legacyScoutHe ? "HE" : "Smoke");
      if (ui.humanHeWrap && ui.humanHeCharges) {
        const showHe = era7He && hAg.role === 0;
        ui.humanHeWrap.hidden = !showHe;
        if (showHe) ui.humanHeCharges.textContent = hAg.he_charges ?? 0;
      }
      const w = hAg.weapon ?? hAg.role ?? 1;
      const ammo = hAg.ammo ?? 0;
      const maxAmmo = Math.max(1, hAg.max_ammo ?? 24);
      const rld = hAg.reload_prog ?? 0;
      ui.humanWeapon.textContent = WEAPON_SHORT[w] || "AR";
      const armsHud = (rf & RULE_AMMO_CQB) !== 0 ? humanArmsHud(hAg, deps.humanDrawPeak) : null;
      const drawCdNow = armsHud ? Math.max(0, hAg.draw_cd ?? 0) : 0;
      deps.humanDrawPeak = drawCdNow > 0 ? Math.max(drawCdNow, deps.humanDrawPeak) : 0;
      if (ui.humanSlotStrip) ui.humanSlotStrip.hidden = !armsHud;
      if (ui.humanDrawRing) {
        ui.humanDrawRing.hidden = !armsHud || armsHud.drawFrac === null;
        if (armsHud && armsHud.drawFrac !== null) ui.humanDrawRing.style.setProperty("--draw-frac", armsHud.drawFrac.toFixed(3));
      }
      if (armsHud) {
        ui.humanWeapon.textContent = armsHud.weapon;
        const slotEls = [ui.humanSlotPrimary, ui.humanSlotPistol];
        for (let si = 0; si < 2; si++) {
          const el = slotEls[si];
          const sl = armsHud.slots[si];
          if (!el) continue;
          el.classList.toggle("active", sl.active);
          el.classList.toggle("empty", sl.empty);
          const nameEl = el.querySelector("[data-slot-name]");
          const ammoEl = el.querySelector("[data-slot-ammo]");
          if (nameEl) nameEl.textContent = sl.name;
          if (ammoEl) ammoEl.textContent = sl.ammo;
        }
      }
      ui.humanAmmoPill.classList.toggle("dry", Boolean(armsHud && armsHud.dry && rld <= 0.005));
      if (armsHud && armsHud.dry && rld <= 0.005) {
        ui.humanAmmoPill.classList.remove("reloading", "low");
        const dryBold = document.createElement("b");
        dryBold.textContent = "DRY";
        ui.humanAmmoText.replaceChildren(armsHud.knife ? "KNIFE " : "0 / 0 ", dryBold);
      } else if (rld > 0.005) {
        ui.humanAmmoPill.classList.add("reloading");
        ui.humanAmmoPill.classList.remove("low");
        const rldBold = document.createElement("b");
        rldBold.textContent = `${Math.round(rld * 100)}%`;
        ui.humanAmmoText.replaceChildren("RLD ", rldBold);
      } else {
        ui.humanAmmoPill.classList.remove("reloading");
        ui.humanAmmoPill.classList.toggle("low", ammo <= Math.ceil(maxAmmo * 0.25));
        const ammoBold = document.createElement("b");
        ammoBold.textContent = armsHud ? armsHud.ammoText : `${ammo}/${maxAmmo}`;
        ui.humanAmmoText.replaceChildren(ammoBold);
      }
      const rawAgents = f.raw && Array.isArray(f.raw.agents) ? f.raw.agents : null;
      let rawHAg = hAg;
      if (rawAgents) {
        const rawById = hAg.id !== undefined
          ? rawAgents.find((a) => a && a.team === 0 && a.id === hAg.id)
          : null;
        if (rawById) {
          rawHAg = rawById;
        } else {
          const rawReds = rawAgents.filter((a) => a && a.team === 0);
          if (rawReds[f.human_seat]) rawHAg = rawReds[f.human_seat];
        }
      }
      const rawArmor = Number.isFinite(rawHAg.armor)
        ? rawHAg.armor
        : (Number.isFinite(hAg.armor) ? hAg.armor : 0);
      const armEmpty = rawArmor <= 0;
      const armVal = armEmpty ? 0 : Math.max(1, Math.round(rawArmor));
      const hasHelm = Boolean(rawHAg.has_helmet ?? hAg.has_helmet);
      ui.humanArmor.textContent = armVal;
      ui.humanHelmet.textContent = hasHelm ? "HLM" : "NO HLM";
      ui.humanArmorPill.classList.toggle("no-helm", !hasHelm && armEmpty);
      const rawMaxShd = Number.isFinite(rawHAg.max_shield_hp)
        ? rawHAg.max_shield_hp
        : (Number.isFinite(hAg.max_shield_hp) ? hAg.max_shield_hp : 0);
      const maxShd = Math.max(0, Math.round(rawMaxShd));
      const rawShd = Number.isFinite(rawHAg.shield_hp)
        ? rawHAg.shield_hp
        : (Number.isFinite(hAg.shield_hp) ? hAg.shield_hp : 0);
      const shdBroken = rawShd <= 0;
      const shdVal = shdBroken ? 0 : Math.max(1, Math.round(rawShd));
      const shdUp = Boolean(rawHAg.shield_up ?? hAg.shield_up);
      if (ui.humanShieldPill) {
        if (maxShd > 0) {
          ui.humanShieldPill.style.display = "inline-flex";
          ui.humanShield.textContent = `${shdVal}/${maxShd}`;
          ui.humanShieldState.textContent = shdBroken ? "BRK" : shdUp ? "UP" : "DOWN";
          ui.humanShieldPill.classList.toggle("broken", shdBroken);
          ui.humanShieldPill.classList.toggle("down", !shdBroken && !shdUp);
        } else {
          ui.humanShieldPill.style.display = "none";
        }
      }
      // Prone and its 0.4-0.5 s shift come from the sim; crouch also covers the automatic cover-brace
      const isProneNow = Boolean(hAg.prone) || humanState.prone;
      const isCrch = Boolean(hAg.crouched) || humanState.crouch;
      if (ui.humanCrouchKbd) {
        ui.humanCrouchKbd.classList.toggle("active-stance", isProneNow || isCrch);
        ui.humanCrouchKbd.textContent = hAg.posture_shift
          ? (humanState.prone ? "GOING PRONE" : "GETTING UP")
          : (isProneNow ? "PRONE" : (isCrch ? "CROUCH" : "WALK"));
      }
      // #269 Item 12: Drop-In sightline-height & bore-clearance cue + CONCEALED / REVEALED badge.
      // Inline posture math so extracted-function unit tests with inert Proxies stay self-contained.
      const eyeM = hAg.vaulting ? 1.60 : (hAg.prone ? 0.35 : (hAg.crouched ? 1.15 : 1.60));
      const boreM = hAg.vaulting ? 1.52 : (hAg.prone ? 0.27 : (hAg.crouched ? 1.07 : 1.52));
      let boreBlockedHud = false;
      if (
        hAg.alive &&
        humanState.hasMouse &&
        typeof lowCoverOccludesZ === "function" &&
        typeof deps.mapData !== "undefined" &&
        deps.mapData &&
        deps.mapData.tiles
      ) {
        const mwHud = (deps.mapData.w ?? deps.mapData.width) || MAP_W;
        const mhHud = (deps.mapData.h ?? deps.mapData.height) || MAP_H;
        boreBlockedHud = lowCoverOccludesZ(
          deps.mapData.tiles, mwHud, mhHud,
          hAg.x, hAg.y, boreM,
          humanState.mouseX, humanState.mouseY, 1.60,
        );
      }
      if (ui.humanEyePill) {
        ui.humanEyePill.textContent = boreBlockedHud ? `${eyeM.toFixed(2)}m BLK` : `${eyeM.toFixed(2)}m`;
        ui.humanEyePill.classList.toggle("below-cover", eyeM < 0.90 && !boreBlockedHud);
        ui.humanEyePill.classList.toggle("bore-blocked", boreBlockedHud);
        ui.humanEyePill.title = boreBlockedHud
          ? `Eye ${eyeM.toFixed(2)} m · Bore ${boreM.toFixed(2)} m — LOW COVER (0.90 m) blocks aim line; rise to shoot`
          : (eyeM < 0.90
            ? `Eye ${eyeM.toFixed(2)} m · Bore ${boreM.toFixed(2)} m — below 0.90 m LOW COVER (concealed behind barriers; stationary prone cuts enemy spot range to 0.45×)`
            : `Eye ${eyeM.toFixed(2)} m · Bore ${boreM.toFixed(2)} m — clears 0.90 m LOW COVER`);
      }
      if (ui.humanConcealPill) {
        const isHumanRvld = Boolean(hAg.alive && hAg.prone_revealed);
        const isHumanCncl = Boolean(hAg.alive && !isHumanRvld && hAg.prone_concealed);
        ui.humanConcealPill.hidden = !(isHumanRvld || isHumanCncl);
        ui.humanConcealPill.classList.toggle("is-revealed", isHumanRvld);
        ui.humanConcealPill.classList.toggle("is-concealed", isHumanCncl);
        if (isHumanRvld) {
          ui.humanConcealPill.textContent = "REVEALED";
          ui.humanConcealPill.title = "Prone muzzle flash (1.05 m) briefly reveals position over low cover (0.20 s); 1.50 s cooldown before concealment re-engages";
        } else if (isHumanCncl) {
          ui.humanConcealPill.textContent = "CONCEALED";
          ui.humanConcealPill.title = "Stationary non-firing prone (cuts enemy spotting range to 0.45× under reduced/bounded vision such as smoke or flash blindness; 0.90 m low cover blocks LOS at any distance)";
        }
      }
    }

    // Round End Victory Strip (top-center slot) + docked, dismissible summary card
    updateRoundEndUi(f);

    // Anti-collapse telemetry
    const st = f.stats || {};
    const setTelemTile = (el, active) => {
      const tile = el && el.closest(".telem-tile");
      if (!tile) return;
      tile.classList.toggle("is-zero", !active);
      tile.classList.toggle("is-active", active);
    };
    const vSmokes = st.smokes_thrown ?? 0;
    const vSmokeBlocks = st.smoke_los_blocks ?? 0;
    const vFlanks = st.flank_hits ?? 0;
    const vCrossfire = st.crossfire_assists ?? 0;
    const vSuppAssists = st.suppression_assists ?? 0;
    const vCoverBlocks = st.cover_blocks ?? 0;
    const vShieldBlocks = st.shield_blocks ?? 0;
    const vPings = st.pings_sent ?? 0;
    const vKillsR = st.kills_red ?? 0;
    const vKillsB = st.kills_blue ?? 0;
    const vDoors = st.doors_breached ?? 0;
    const vFlashes = st.flashes_thrown ?? 0;
    const vDinks = st.helmet_dinks ?? 0;
    const vHealed = Math.round(st.hp_healed ?? 0);
    ui.tSmokes.textContent = vSmokes;
    ui.tSmokeBlocks.textContent = vSmokeBlocks;
    ui.tFlanks.textContent = vFlanks;
    ui.tCrossfire.textContent = vCrossfire;
    ui.tSuppAssists.textContent = vSuppAssists;
    ui.tCoverBlocks.textContent = vCoverBlocks;
    if (ui.tShieldBlocks) ui.tShieldBlocks.textContent = vShieldBlocks;
    ui.tPings.textContent = vPings;
    if (ui.tKillsBlue && ui.tKillsRed) {
      ui.tKillsBlue.textContent = vKillsR;
      ui.tKillsRed.textContent = vKillsB;
    } else {
      ui.tKills.textContent = `${vKillsR}-${vKillsB}`;
    }
    ui.tDoors.textContent = vDoors;
    ui.tFlashes.textContent = vFlashes;
    ui.tDinks.textContent = vDinks;
    ui.tHealed.textContent = vHealed;
    setTelemTile(ui.tSmokes, vSmokes > 0);
    setTelemTile(ui.tSmokeBlocks, vSmokeBlocks > 0);
    setTelemTile(ui.tFlanks, vFlanks > 0);
    setTelemTile(ui.tCrossfire, vCrossfire > 0);
    setTelemTile(ui.tSuppAssists, vSuppAssists > 0);
    setTelemTile(ui.tCoverBlocks, (vCoverBlocks + vShieldBlocks) > 0);
    setTelemTile(ui.tPings, vPings > 0);
    setTelemTile(ui.tKills, (vKillsR + vKillsB) > 0);
    setTelemTile(ui.tDoors, vDoors > 0);
    setTelemTile(ui.tFlashes, vFlashes > 0);
    setTelemTile(ui.tDinks, vDinks > 0);
    setTelemTile(ui.tHealed, vHealed > 0);
    const shots = st.shots_fired || 0;
    const hits = st.hits_landed || 0;
    ui.accBadge.textContent = `ACC ${shots > 0 ? Math.round((hits / shots) * 100) : 0}% (${hits}/${shots})`;

    // Right-Rail Objective Rows — live armed countdown, urgency states & FOW honesty (parity with diorama3d.js)
    const siteA = f.site_a || (deps.mapData && deps.mapData.site_a);
    const siteB = f.site_b || (deps.mapData && deps.mapData.site_b);
    const fovDegHud = f.fov_deg || 100;
    const visRangeHud = f.vision_range || 200;
    const hudObservers = effectiveHonest === "blue" ? blues : (effectiveHonest === "red" ? reds : null);
    const siteAVis = !hudObservers || Boolean(siteA && siteA.length >= 2 && isPointVisibleToSquad(siteA[0], siteA[1], hudObservers, fovDegHud, visRangeHud));
    const siteBVis = !hudObservers || Boolean(siteB && siteB.length >= 2 && isPointVisibleToSquad(siteB[0], siteB[1], hudObservers, fovDegHud, visRangeHud));
    const armedSite = f.armed_site || 0;
    const siteAArmed = armedSite === 1;
    const siteBArmed = armedSite === 2;
    const fuseTotal = (Number.isFinite(f.plant_fuse_ticks) && f.plant_fuse_ticks > 0) ? f.plant_fuse_ticks : LEGACY_FUSE_TICKS;
    const fuseRem = Math.max(0, f.fuse_remaining || 0);
    const fusePct = clamp((fuseRem / fuseTotal) * 100, 0, 100);
    const fuseS = (fuseRem / POLICY_HZ).toFixed(1);

    const rawPA = Math.round(clamp(f.site_a_prog || 0, 0, 1) * 100);
    const rawPB = Math.round(clamp(f.site_b_prog || 0, 0, 1) * 100);
    const rawPD = Math.round(clamp(f.defuse_prog || 0, 0, 1) * 100);
    const pA = (effectiveHonest === "blue" && !siteAArmed && !siteAVis) ? 0 : rawPA;
    const pB = (effectiveHonest === "blue" && !siteBArmed && !siteBVis) ? 0 : rawPB;
    const armedSiteVis = siteAArmed ? siteAVis : (siteBArmed ? siteBVis : (siteAVis || siteBVis));
    const pD = (effectiveHonest === "red" && !armedSiteVis) ? 0 : rawPD;

    if (siteAArmed) {
      ui.barSiteA.style.width = fusePct.toFixed(1) + "%";
      ui.pctSiteA.textContent = `ARM ${fuseS}s`;
    } else {
      ui.barSiteA.style.width = pA + "%";
      ui.pctSiteA.textContent = pA + "%";
    }
    if (ui.rowSiteA) {
      ui.rowSiteA.classList.toggle("is-armed", siteAArmed);
      ui.rowSiteA.classList.toggle("is-idle", !siteAArmed && pA === 0);
    }

    if (siteBArmed) {
      ui.barSiteB.style.width = fusePct.toFixed(1) + "%";
      ui.pctSiteB.textContent = `ARM ${fuseS}s`;
    } else {
      ui.barSiteB.style.width = pB + "%";
      ui.pctSiteB.textContent = pB + "%";
    }
    if (ui.rowSiteB) {
      ui.rowSiteB.classList.toggle("is-armed", siteBArmed);
      ui.rowSiteB.classList.toggle("is-idle", !siteBArmed && pB === 0);
    }

    ui.barDefuse.style.width = pD + "%";
    ui.pctDefuse.textContent = pD + "%";
    if (ui.rowDefuse) {
      ui.rowDefuse.classList.toggle("is-defusing", pD > 0);
      ui.rowDefuse.classList.toggle("is-idle", pD === 0);
    }

    // Update pre-allocated Squad Roster (zero innerHTML) & follow chip callsign
    updateSquadRoster(f);
    if (deps.followAgentId !== null) updateFollowChip();
    if (f.coach) updateCoachUI(f.coach);
  }

  function updateCoachAxis(barEl, valEl, rawVal) {
    if (!barEl || !valEl) return;
    const v = clamp(Number(rawVal) || 0, -1, 1);
    if (v >= 0) {
      barEl.style.left = "50%";
      barEl.style.width = (v * 50).toFixed(1) + "%";
      barEl.className = "coach-axis-fill pos";
    } else {
      barEl.style.left = ((1 + v) * 50).toFixed(1) + "%";
      barEl.style.width = (-v * 50).toFixed(1) + "%";
      barEl.className = "coach-axis-fill neg";
    }
    valEl.textContent = Math.abs(v) < 0.005 ? "0.00" : ((v > 0 ? "+" : "") + v.toFixed(2));
    valEl.classList.toggle("pos", v >= 0.005);
    valEl.classList.toggle("neg", v <= -0.005);
  }

  function updateCoachUI(coachData) {
    if (coachData && typeof coachData === "object") {
      deps.lastCoachPayload = coachData;
    }
    const c = deps.lastCoachPayload;
    if (ui.coachTeamBlue) {
      ui.coachTeamBlue.classList.toggle("active-blue", deps.coachTeam === 1);
    }
    if (ui.coachTeamRed) {
      ui.coachTeamRed.classList.toggle("active-red", deps.coachTeam === 0);
    }

    const dir = c
      ? String((deps.coachTeam === 0 ? c.blue_directive : c.red_directive) || "").trim()
      : "";
    const hasAnyCoach = Boolean(
      (c && c.blue_directive && String(c.blue_directive).trim()) ||
      (c && c.red_directive && String(c.red_directive).trim())
    );
    chrome.sync({ coachActive: hasAnyCoach });
    const axes = c
      ? ((deps.coachTeam === 0 ? c.blue_tactic_axes : c.red_tactic_axes) || {})
      : {};
    const aggr = clamp(Number(axes.aggression) || 0, -1, 1);
    const flankB = clamp(Number(axes.flank_b) || 0, -1, 1);
    const flashSafe = clamp(Number(axes.flash_safety) || 0, -1, 1);
    const cohesion = clamp(Number(axes.cohesion) || 0, -1, 1);
    const complaints = (c && Array.isArray(c.round_complaints)) ? c.round_complaints : [];
    const latestRaw = complaints.length > 0 ? String(complaints[complaints.length - 1] || "").trim() : "";

    const renderKey = `${deps.coachTeam}|${dir}|${aggr.toFixed(2)}|${flankB.toFixed(2)}|${flashSafe.toFixed(2)}|${cohesion.toFixed(2)}|${latestRaw}`;
    if (renderKey === deps.lastCoachRenderKey) return;
    deps.lastCoachRenderKey = renderKey;

    if (ui.coachActiveText) {
      if (dir) {
        ui.coachActiveText.textContent = `ACTIVE: ${dir}`;
        ui.coachActiveText.title = `ACTIVE: ${dir}`;
        ui.coachActiveText.classList.add("has-directive");
        ui.coachActiveText.classList.toggle("team-blue", deps.coachTeam === 1);
        ui.coachActiveText.classList.toggle("team-red", deps.coachTeam === 0);
      } else {
        ui.coachActiveText.textContent = "NO DIRECTIVE (DEFAULT)";
        ui.coachActiveText.title = "NO DIRECTIVE (DEFAULT)";
        ui.coachActiveText.classList.remove("has-directive", "team-blue", "team-red");
      }
    }

    if (ui.coachChips) {
      const chips = ui.coachChips.querySelectorAll(".coach-chip");
      for (let i = 0; i < chips.length; i++) {
        const ch = chips[i];
        const cd = (ch.dataset.directive || "").trim();
        ch.classList.toggle("active", Boolean(dir) && cd.toLowerCase() === dir.toLowerCase());
      }
    }

    updateCoachAxis(ui.coachBarAggr, ui.coachValAggr, aggr);
    updateCoachAxis(ui.coachBarFlankB, ui.coachValFlankB, flankB);
    updateCoachAxis(ui.coachBarFlashSafe, ui.coachValFlashSafe, flashSafe);
    updateCoachAxis(ui.coachBarCohesion, ui.coachValCohesion, cohesion);

    if (ui.coachComplaintLine) {
      const text = latestRaw
        ? (/^sys-?2/i.test(latestRaw) ? latestRaw : `SYS-2: ${latestRaw}`)
        : "Awaiting round telemetry...";
      ui.coachComplaintLine.textContent = text;
      ui.coachComplaintLine.title = text;
    }
  }

  function applyStateUI(st) {
    deps.serverState = st;
    if (!st) return;
    if (st.mute_audio) deps.SFX.setOutputMuted(true);

    if (ui.seedChip) ui.seedChip.textContent = `SEED #${st.map_seed}`;
    if (ui.arenaSeedBadge) ui.arenaSeedBadge.textContent = `SEED #${st.map_seed}`;
    if (st.map && st.map.name) {
      const mName = String(st.map.name).toUpperCase();
      const mDir = st.map.orientation ? ` · ${String(st.map.orientation)}` : "";
      if (ui.mapChip) {
        ui.mapChip.textContent = `${mName}${mDir}`;
        ui.mapChip.style.borderColor = (st.map.theme && st.map.theme.accent) ? String(st.map.theme.accent) : "";
      }
      if (ui.mapDesc) {
        const insp = st.map.inspiration ? `[${st.map.inspiration}] ` : "";
        ui.mapDesc.textContent = `${insp}${st.map.desc || ""}`;
      }
    } else if (ui.mapChip) {
      ui.mapChip.textContent = "OUTPOST";
      ui.mapChip.style.borderColor = "";
    }
    if (st.preset) {
      if (ui.presetChip) ui.presetChip.textContent = st.preset.name.toUpperCase();
      if (ui.presetDesc) ui.presetDesc.textContent = st.preset.desc;
      if (ui.protoBadge) ui.protoBadge.textContent = (st.preset.protocol || "").toUpperCase();
    }
    syncChrome();

    // Engine error banner if backend engine not ready
    if (st.engine_error) {
      ui.engineBanner.textContent = st.engine_error;
      ui.engineBanner.classList.add("visible");
    } else {
      ui.engineBanner.classList.remove("visible");
    }

    // Human drop-in state (Focus Mode: auto-collapse drawer, hide #replayBar, PiP-offset vitals)
    const wasHuman = humanState.active;
    humanState.active = st.human_seat >= 0;
    if (humanState.active) {
      hideReplayTooltip();
      if (replayState.active) exitReplayMode();
      deps.SFX.setSpectatorCamera(null);
      if (deps.followAgentId !== null) setFollowTarget(null);
    }
    if (!wasHuman && humanState.active) {
      if (typeof cancelClutchSlowMo === "function") cancelClutchSlowMo(true);
      deps.drawerOpenBeforeHuman = chrome.isDrawerOpen();
      document.documentElement.classList.add("human-mode");
      chrome.setDrawerOpen(false);
      if (deps.diorama && typeof deps.diorama.resetCamera === "function") deps.diorama.resetCamera();
      if (!deps.humanToastShown) {
        deps.humanToastShown = true;
        showControlsToast([
          ["WASD", "Move"],
          ["LMB", "Fire"],
          ["Shift", "Sprint"],
          ["C", "Crouch"],
          ["Z", "Prone"],
          ["Space", dynamicMovementOn() ? "Evade" : "Vault"],
          ...(dynamicMovementOn() ? [["Shift+C", "Slide"], ["Alt", "Hold crouch"]] : []),
          ["E", "Util"],
          ["Q", "Ping"],
          ["R", "Reload"],
          ["F", "Swap"],
          ...(ammoCqbOn() ? [["1/2", "Primary/Pistol"], ["X", "Knife"]] : []),
          ["?", "Help"],
        ], 4200);
      }
      resizeArena();
    } else if (wasHuman && !humanState.active) {
      deps.SFX.clearDropIn();
      deps.humanDrawPeak = 0;
      resetDropInCues();
      document.documentElement.classList.remove("human-mode");
      canvasFrame.classList.remove("pip-auto-min");
      if (deps.drawerOpenBeforeHuman !== null) {
        chrome.setDrawerOpen(deps.drawerOpenBeforeHuman);
        deps.drawerOpenBeforeHuman = null;
      }
      resizeArena();
    }
    if (wasHuman !== humanState.active || humanState.active) {
      syncReplayControlsDisabled();
      updateFollowChip();
    }
    if (wasHuman !== humanState.active) {
      const df = getDisplayFrame();
      if (df) refreshBroadcastGauges(df);
    }
    if (ui.dropInBtn) {
      ui.dropInBtn.classList.toggle("active", humanState.active);
      ui.dropInBtn.textContent = humanState.active
        ? "● Playing Red #1 — Click or ESC to Exit"
        : "▶ Play Red #1 (T · WASD + Mouse)";
    }
    canvasFrame.classList.toggle("human-active", humanState.active);
    if (ui.humanHud) {
      ui.humanHud.classList.toggle("visible", humanState.active);
      if (!humanState.active) {
        ui.humanHud.classList.remove("is-kia");
        if (ui.humanKiaNote) ui.humanKiaNote.hidden = true;
      }
    }

    // Unified Transport Play/Pause & Speed indicators
    if (st.paused) {
      deps.SFX.stopFlashRing();
      deps.SFX.setRoomToneActive(false);
    }
    if (ui.pauseBtn) {
      ui.pauseBtn.classList.toggle("active", !!st.paused);
      ui.pauseBtn.textContent = st.paused ? "▶ Resume" : "⏸ Pause";
    }
    if (ui.speedRow) {
      ui.speedRow.querySelectorAll(".speed-btn").forEach((btn) => {
        const sp = parseFloat(btn.dataset.speed);
        btn.classList.toggle("active", Math.abs(sp - st.speed) < 0.01);
      });
    }
    if (ui.speedLabel) {
      const spNum = Number(st.speed) || 1;
      ui.speedLabel.textContent = `${spNum}×`;
    }
    updateReplayBarUI();
    deps.tickMs = 1000 / Math.max(1, POLICY_HZ * (st.speed || 1));

    // Populate Controller Dropdowns (scripted bots + discovered .pt checkpoints).
    // DOM-safe: checkpoint ids/names from runs/**/*.pt render as inert text.
    const buildOptions = (selectEl, selected) => {
      const frag = document.createDocumentFragment();
      const botGroup = document.createElement("optgroup");
      botGroup.label = "Scripted Bots";
      for (const b of st.scripted_bots || ["tactical", "rush", "hold"]) {
        const opt = document.createElement("option");
        opt.value = String(b);
        opt.textContent = `Bot: ${b}`;
        if (selected === b) opt.selected = true;
        botGroup.appendChild(opt);
      }
      frag.appendChild(botGroup);
      const ckpts = st.checkpoints || [];
      if (ckpts.length) {
        const ckptGroup = document.createElement("optgroup");
        ckptGroup.label = "Trained Checkpoints (.pt)";
        for (const c of ckpts) {
          const opt = document.createElement("option");
          opt.value = String(c.id);
          opt.textContent = `JEPA: ${c.name} (${c.size_mb}MB)`;
          if (selected === c.id) opt.selected = true;
          ckptGroup.appendChild(opt);
        }
        frag.appendChild(ckptGroup);
      }
      selectEl.replaceChildren(frag);
    };
    // Issue #69: the cross-pairing below is intentional, not a swap. Server
    // blue_ctrl drives core team 0, which the viewer renders as RED (T·Attack);
    // red_ctrl drives core team 1, rendered as BLUE (CT·Defend). The change
    // handlers post with the same cross-pairing — keep both sides in sync.
    buildOptions(ui.blueSelect, st.red_ctrl);
    buildOptions(ui.redSelect, st.blue_ctrl);

    if (st.team_comms_active !== undefined && ui.teamCommsToggle) {
      const on = Boolean(st.team_comms_active);
      ui.teamCommsToggle.classList.toggle("active", on);
      ui.teamCommsToggle.setAttribute("aria-pressed", String(on));
      ui.teamCommsToggle.textContent = on ? "Team Comms: ON" : "Team Comms: OFF";
      if (ui.teamCommsStateBadge) {
        ui.teamCommsStateBadge.textContent = st.team_comms_override === null || st.team_comms_override === undefined
          ? (on ? "AUTO · ON" : "AUTO · OFF")
          : (on ? "FORCED ON" : "FORCED OFF");
      }
    }
    if (st.comms_voice_only !== undefined && ui.commsVoiceOnlyToggle) {
      const vo = Boolean(st.comms_voice_only);
      ui.commsVoiceOnlyToggle.classList.toggle("active", vo);
      ui.commsVoiceOnlyToggle.setAttribute("aria-pressed", String(vo));
      ui.commsVoiceOnlyToggle.textContent = vo ? "Voice-Only: ON" : "Voice-Only: OFF";
    }

    // Sync team names, AI models & ELO to scoreboard / roster / gauges
    if (st.team_meta && typeof st.team_meta === "object") {
      setTeamIdentity({
        source: "live",
        blue: st.team_meta.blue,
        red: st.team_meta.red,
        league: null,
      });
    } else {
      setTeamIdentity({
        source: "live",
        blue: parseControllerFallback(st.red_ctrl, "", "BLUE"),
        red: parseControllerFallback(st.blue_ctrl, "", "RED"),
        league: null,
      });
    }

    // Populate Tactical Map Selector Cards (DOM-safe, zero innerHTML injection)
    if (st.maps && ui.mapGrid) {
      let nSmall = 0;
      let nLarge = 0;
      let nCustom = 0;
      for (let i = 0; i < st.maps.length; i++) {
        const mm = st.maps[i];
        const mw = Number(mm.width || mm.w || 64);
        const mh = Number(mm.height || mm.h || 64);
        if (mm.pool === "custom") nCustom++;
        else if (mm.pool === "large" || mw > 64 || mh > 64) nLarge++;
        else nSmall++;
      }
      if (ui.mapPoolBadge) {
        const parts = [];
        if (nSmall > 0) parts.push(`${nSmall} SMALL`);
        if (nLarge > 0) parts.push(`${nLarge} LARGE`);
        if (nCustom > 0) parts.push(`${nCustom} CUSTOM`);
        ui.mapPoolBadge.textContent = parts.length > 0 ? `· ${parts.join(" · ")}` : `· ${st.maps.length} MAPS`;
      }
      const activeMapId = st.map_id ?? 0;
      const frag = document.createDocumentFragment();
      for (let i = 0; i < st.maps.length; i++) {
        const m = st.maps[i];
        const mw = Number(m.width || m.w || 64);
        const mh = Number(m.height || m.h || 64);
        const isCustom = m.pool === "custom";
        const isLarge = !isCustom && (m.pool === "large" || mw > 64 || mh > 64);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "map-card" + (isLarge ? " map-card-large" : "") + (isCustom ? " map-card-custom" : "") + (m.map_id === activeMapId ? " active" : "");
        btn.dataset.map = String(m.map_id);
        if (m.theme && m.theme.accent) {
          btn.style.borderLeftColor = String(m.theme.accent);
          btn.style.borderLeftWidth = "2px";
        }
        const sizeLabel = (isLarge || isCustom) ? ` · ${mw}×${mh}` : "";
        btn.title = `${m.inspiration || ""}${sizeLabel}${m.inspiration && m.desc ? ": " : ""}${m.desc || ""}`;
        const top = document.createElement("div");
        top.className = "map-card-top";
        const nameEl = document.createElement("span");
        nameEl.className = "map-card-name";
        nameEl.textContent = String(m.name || "");
        top.appendChild(nameEl);
        if (isLarge) {
          const sizeEl = document.createElement("span");
          sizeEl.className = "map-card-size";
          sizeEl.textContent = `${mw}×${mh}`;
          top.appendChild(sizeEl);
        } else if (isCustom) {
          const sizeEl = document.createElement("span");
          sizeEl.className = "map-card-size";
          sizeEl.textContent = "CUSTOM";
          top.appendChild(sizeEl);
        } else {
          const dirEl = document.createElement("span");
          dirEl.className = "map-card-dir";
          dirEl.textContent = String(m.orientation || "");
          top.appendChild(dirEl);
        }
        const subEl = document.createElement("div");
        subEl.className = "map-card-sub";
        subEl.textContent = isLarge
          ? `${m.orientation ? `${m.orientation} · ` : ""}${m.inspiration || m.spotlight || "LARGE"}`
          : String(m.inspiration || m.spotlight || (isCustom ? "CUSTOM" : ""));
        btn.appendChild(top);
        btn.appendChild(subEl);
        frag.appendChild(btn);
      }
      ui.mapGrid.replaceChildren(frag);
    }

    // Populate PoE Map-Modifier Cards (DOM-safe, zero innerHTML injection)
    if (st.presets) {
      const presetFrag = document.createDocumentFragment();
      for (const p of st.presets) {
        const btn = document.createElement("button");
        btn.className = "preset-card" + (p.preset_id === st.preset_id ? " active" : "");
        btn.dataset.preset = String(p.preset_id);
        const pName = String(p.name ?? "");
        const pProto = String(p.protocol ?? "");
        const pDesc = String(p.desc ?? "");
        btn.title = `${pName}${pProto ? ` · ${pProto}` : ""}${pDesc ? ` — ${pDesc}` : ""}`;
        const nameEl = document.createElement("div");
        nameEl.className = "preset-name";
        nameEl.textContent = String(p.name ?? "");
        const protoEl = document.createElement("div");
        protoEl.className = "preset-proto";
        protoEl.textContent = String(p.protocol ?? "");
        btn.appendChild(nameEl);
        btn.appendChild(protoEl);
        presetFrag.appendChild(btn);
      }
      ui.presetGrid.replaceChildren(presetFrag);
    }

    // Sync System-2 Tactical Coach state
    if (st.coach) updateCoachUI(st.coach);
  }

  return {
    applyStateUI,
    formatWinReason,
    updateCoachUI,
    updateHudFromFrame,
    updateRoundEndUi,
  };
}
