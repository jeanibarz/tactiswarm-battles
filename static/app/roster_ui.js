// Extracted from viewer/index.html (Wave 2-A ES-module split).
// Pure structural extraction: zero behavior change; explicit dependencies via `deps`.
export function createRosterUi(deps) {
  const {
    chrome,
    clamp,
    formatRosterRowLabel,
    getActivePulsedAgents,
    getDisplayFrame,
    humanState,
    isPointVisibleToSquad,
    replayState,
    resolveRosterRowHighlight,
    rosterBlueSlots,
    rosterRedSlots,
    ui,
    unlockInstantReplayCamera,
    yieldAutoCam,
  } = deps;

  // ================= SQUAD ROSTER & CLICK-TO-FOLLOW =================
  function getAgentCallsign(agentId, frame) {
    const f = frame || getDisplayFrame();
    if (!f || !Array.isArray(f.agents)) return `#${agentId}`;
    let bCount = 0;
    let rCount = 0;
    let found = null;
    let foundSeat = -1;
    for (let i = 0; i < f.agents.length; i++) {
      const ag = f.agents[i];
      if (ag.team === 1) {
        if (ag.id === agentId) { found = ag; foundSeat = bCount; }
        bCount++;
      } else {
        if (ag.id === agentId) { found = ag; foundSeat = rCount; }
        rCount++;
      }
    }
    if (!found) return `#${agentId}`;
    const teamSize = Math.max(1, Number.isInteger(f.team_size) ? f.team_size : Math.max(bCount, rCount));
    const frameHumanSeat = Number.isInteger(f.human_seat) ? f.human_seat : -1;
    const lbl = formatRosterRowLabel({
      agentId: found.id,
      seat: foundSeat,
      team: found.team,
      role: found.role,
      weapon: found.weapon,
      teamSize,
      humanSeat: frameHumanSeat,
      registry: deps.callsignRegistry,
    });
    return lbl.callsign;
  }

  function updateFollowChip(frame) {
    if (deps.followAgentId === null || humanState.active) {
      if (ui.followChip) ui.followChip.style.display = "none";
      chrome.sync({ followLabel: "" });
      return;
    }
    const f = frame || getDisplayFrame();
    const label = getAgentCallsign(deps.followAgentId, f);
    let kiaSuffix = "";
    if (f && Array.isArray(f.agents)) {
      const ag = f.agents.find((a) => a.id === deps.followAgentId);
      if (ag && !ag.alive) kiaSuffix = " (KIA)";
    }
    const fullLabel = `${label}${kiaSuffix}`;
    if (ui.followChip) {
      ui.followChip.textContent = `FOLLOW: ${fullLabel} ×`;
      ui.followChip.style.display = "inline-block";
    }
    chrome.sync({ followLabel: fullLabel });
  }

  function setFollowTarget(agentId, zoom = 1.45) {
    if (agentId === null || agentId === undefined || humanState.active) {
      deps.followAgentId = null;
      if (deps.diorama && typeof deps.diorama.setFollowAgent === "function") {
        try { deps.diorama.setFollowAgent(null); } catch (_) {}
      }
    } else {
      if (replayState.isInstantReplay && !deps.instantReplayCamUnlocked) unlockInstantReplayCamera();
      else if (deps.autoCamEnabled) yieldAutoCam();
      deps.followAgentId = agentId;
      if (deps.diorama && typeof deps.diorama.setFollowAgent === "function") {
        try { deps.diorama.setFollowAgent(agentId, zoom); } catch (_) {}
      }
    }
    updateFollowChip();
    updateSquadRoster(getDisplayFrame());
    deps.pipForceRedraw = true;
  }

  function toggleFollowAgent(agentId) {
    if (humanState.active) return;
    if (deps.followAgentId === agentId) {
      setFollowTarget(null);
    } else {
      setFollowTarget(agentId, 1.45);
    }
  }

  function syncRosterHighlights(frame, nowMs = performance.now(), pulsedAgentsOverride = null) {
    const pulsedAgents = pulsedAgentsOverride !== null
      ? pulsedAgentsOverride
      : (frame ? getActivePulsedAgents(frame, nowMs) : null);
    const applyTeam = (slots) => {
      for (let i = 0; i < slots.length; i++) {
        const slot = slots[i];
        if (!slot.visible) {
          if (slot.hlKind !== "") {
            slot.hlKind = "";
            slot.row.classList.remove("hl-kill", "hl-banner");
          }
          continue;
        }
        const hl = resolveRosterRowHighlight({
          agentId: slot.agentId,
          callsign: slot.callsignText,
          team: slot.team === 1 ? "blue" : "red",
          hiddenByFog: slot.masked,
          pulsedAgents,
          activeBanner: deps.activeMomentBanner,
        });
        const nextKind = hl ? hl.kind : "";
        if (slot.hlKind !== nextKind) {
          slot.hlKind = nextKind;
          slot.row.classList.toggle("hl-kill", nextKind === "kill");
          slot.row.classList.toggle("hl-banner", nextKind === "banner");
        }
      }
    };
    applyTeam(rosterBlueSlots);
    applyTeam(rosterRedSlots);
  }

  function updateSquadRoster(frame) {
    if (!frame || !frame.agents) return;
    const blues = [];
    const reds = [];
    const allAgents = frame.agents;
    for (let i = 0; i < allAgents.length; i++) {
      const ag = allAgents[i];
      if (ag.team === 1) blues.push(ag);
      else reds.push(ag);
    }
    const frameHumanSeat = Number.isInteger(frame.human_seat) ? frame.human_seat : -1;
    const humanSeat = frameHumanSeat >= 0 ? frameHumanSeat : -1;
    const humanId = (humanSeat >= 0 && humanSeat < reds.length)
      ? reds[humanSeat].id : -1;
    const teamSize = Math.max(
      1,
      Number.isInteger(frame.team_size) ? frame.team_size : Math.max(blues.length, reds.length)
    );
    const effectiveHonest = humanState.active ? "red" : deps.viewMode;
    const honestObservers = effectiveHonest === "blue" ? blues : effectiveHonest === "red" ? reds : null;
    const fovDeg = frame.fov_deg || 100;
    const visRange = frame.vision_range || 200;

    const patchTeam = (slots, teamAgents) => {
      for (let i = 0; i < slots.length; i++) {
        const slot = slots[i];
        if (i >= teamAgents.length) {
          if (slot.visible) {
            slot.row.style.display = "none";
            slot.visible = false;
            slot.agentId = null;
            slot.masked = false;
            slot.callsignText = "";
            if (slot.hlKind !== "") {
              slot.hlKind = "";
              slot.row.classList.remove("hl-kill", "hl-banner");
            }
          }
          continue;
        }
        const ag = teamAgents[i];
        slot.agentId = ag.id;
        if (!slot.visible) {
          slot.row.style.display = "flex";
          slot.visible = true;
        }

        const alive = Boolean(ag.alive);
        const isOwnTeam = !honestObservers
          || (effectiveHonest === "blue" && ag.team === 1)
          || (effectiveHonest === "red" && ag.team === 0);
        const hiddenByFog = Boolean(
          honestObservers
          && !isOwnTeam
          && alive
          && !isPointVisibleToSquad(ag.x, ag.y, honestObservers, fovDeg, visRange, ag)
        );
        slot.masked = hiddenByFog;

        const isHum = ag.id === humanId;
        const rowLabel = formatRosterRowLabel({
          agentId: ag.id,
          seat: i,
          team: ag.team,
          role: ag.role,
          weapon: ag.weapon,
          teamSize,
          humanSeat,
          humanAgentId: humanId,
          isHuman: isHum,
          hiddenByFog,
          registry: deps.callsignRegistry,
        });

        if (slot.callsignText !== rowLabel.callsign) {
          slot.callsignText = rowLabel.callsign;
          slot.callsignEl.textContent = rowLabel.callsign;
        }
        if (slot.tooltipText !== rowLabel.tooltip) {
          slot.tooltipText = rowLabel.tooltip;
          slot.row.title = rowLabel.tooltip;
        }
        const roleText = rowLabel.roleBadge;
        if (slot.roleText !== roleText) {
          slot.roleText = roleText;
          slot.roleEl.textContent = roleText;
        }
        const weapText = rowLabel.weaponBadge;
        if (slot.weapText !== weapText) {
          slot.weapText = weapText;
          slot.weapEl.textContent = weapText;
        }

        const hpPct = (!alive || hiddenByFog)
          ? 0
          : Math.round(clamp((ag.hp || 0) / Math.max(1, ag.max_hp || 100), 0, 1) * 100);
        const hpCol = hpPct > 55
          ? (slot.team === 1 ? "#38bdf8" : "#fb7185")
          : hpPct > 28
            ? "#fbbf24"
            : "#ef4444";
        if (slot.hpPct !== hpPct) {
          slot.hpPct = hpPct;
          slot.hpEl.style.width = hpPct + "%";
        }
        if (slot.hpCol !== hpCol) {
          slot.hpCol = hpCol;
          slot.hpEl.style.background = hpCol;
        }
        const isLowHp = alive && !hiddenByFog && hpPct <= 28;
        if (slot.lowHp !== isLowHp) {
          slot.lowHp = isLowHp;
          slot.row.classList.toggle("low-hp", isLowHp);
        }

        const maxArm = Math.max(0, ag.max_armor ?? 0);
        const armPct = (alive && !hiddenByFog && maxArm > 0)
          ? Math.round(clamp((ag.armor || 0) / maxArm, 0, 1) * 100) : 0;
        if (slot.armPct !== armPct) {
          slot.armPct = armPct;
          slot.armEl.style.width = armPct + "%";
        }

        const maxShd = Math.max(0, ag.max_shield_hp ?? 0);
        const hasShd = maxShd > 0 && !hiddenByFog;
        if (slot.hasShield !== hasShd) {
          slot.hasShield = hasShd;
          slot.shdTrack.hidden = !hasShd;
          slot.barWrap.classList.toggle("has-shield", hasShd);
        }
        const shdPct = (alive && !hiddenByFog && hasShd)
          ? Math.round(clamp((ag.shield_hp || 0) / maxShd, 0, 1) * 100) : 0;
        if (slot.shdPct !== shdPct) {
          slot.shdPct = shdPct;
          slot.shdEl.style.width = shdPct + "%";
        }
        const shdUp = Boolean(alive && !hiddenByFog && hasShd && ag.shield_up);
        if (slot.shieldUp !== shdUp) {
          slot.shieldUp = shdUp;
          slot.shdTrack.classList.toggle("shield-up", shdUp);
        }

        let badgeText = "";
        let badgeCls = "";
        let hpNumText = "";
        let hpNumCls = "";
        if (!alive) {
          hpNumText = "KIA";
          hpNumCls = "st-kia";
        } else if (hiddenByFog) {
          hpNumText = "FOG";
          hpNumCls = "st-kia";
        } else {
          hpNumText = String(Math.max(0, Math.round(ag.hp || 0)));
          if ((ag.blind_ticks ?? 0) >= 4) {
            badgeText = "BLD";
            badgeCls = "st-bld";
          } else if ((ag.reload_prog ?? 0) > 0.005) {
            badgeText = "RLD";
            badgeCls = "st-rld";
          } else if (ag.shield_up) {
            badgeText = "SHD";
            badgeCls = "st-shd";
          } else if ((ag.healing_target ?? -1) >= 0) {
            badgeText = "HEAL";
            badgeCls = "st-heal";
          } else if (ag.prone_revealed) {
            badgeText = "RVLD";
            badgeCls = "st-rvld";
          } else if (ag.prone_concealed && isOwnTeam) {
            badgeText = "CNCL";
            badgeCls = "st-cncl";
          }
        }
        if (slot.badgeText !== badgeText) {
          slot.badgeText = badgeText;
          slot.stateBadgeEl.textContent = badgeText;
          slot.stateBadgeEl.hidden = !badgeText;
        }
        if (slot.badgeCls !== badgeCls) {
          if (slot.badgeCls) slot.stateBadgeEl.classList.remove(slot.badgeCls);
          if (badgeCls) slot.stateBadgeEl.classList.add(badgeCls);
          slot.badgeCls = badgeCls;
        }
        if (slot.hpNumText !== hpNumText) {
          slot.hpNumText = hpNumText;
          slot.hpNumEl.textContent = hpNumText;
        }
        if (slot.hpNumCls !== hpNumCls) {
          if (slot.hpNumCls) slot.hpNumEl.classList.remove(slot.hpNumCls);
          if (hpNumCls) slot.hpNumEl.classList.add(hpNumCls);
          slot.hpNumCls = hpNumCls;
        }

        const isDead = !alive;
        if (slot.dead !== isDead) {
          slot.dead = isDead;
          slot.row.classList.toggle("kia", isDead);
        }
        const isFol = deps.followAgentId !== null && ag.id === deps.followAgentId;
        if (slot.followed !== isFol) {
          slot.followed = isFol;
          slot.row.classList.toggle("followed", isFol);
        }
        if (slot.isHuman !== isHum) {
          slot.isHuman = isHum;
          slot.row.classList.toggle("is-human", isHum);
        }
      }
    };

    patchTeam(rosterBlueSlots, blues);
    patchTeam(rosterRedSlots, reds);
    syncRosterHighlights(frame, performance.now());
  }

  function hitTestOperatorAtWorld(wx, wy, maxDist = 2.0) {
    const f = getDisplayFrame();
    if (!f || !f.agents) return null;
    const agents = f.agents;
    const fovDeg = f.fov_deg || 100;
    const visRange = f.vision_range || 200;
    const honestObservers = deps.viewMode === "blue"
      ? agents.filter((a) => a.team === 1)
      : deps.viewMode === "red"
        ? agents.filter((a) => a.team === 0)
        : null;

    let best = null;
    let bestDist = maxDist;
    for (let i = 0; i < agents.length; i++) {
      const ag = agents[i];
      if (!ag.alive) continue;
      if (honestObservers) {
        const own = (deps.viewMode === "blue" && ag.team === 1) || (deps.viewMode === "red" && ag.team === 0);
        if (!own && !isPointVisibleToSquad(ag.x, ag.y, honestObservers, fovDeg, visRange, ag)) continue;
      }
      const d = Math.hypot(ag.x - wx, ag.y - wy);
      if (d <= bestDist) {
        bestDist = d;
        best = ag;
      }
    }
    return best;
  }

  function getEffectiveHonestTeam() {
    if (humanState && humanState.active && !(replayState && replayState.active)) return 0;
    if (deps.viewMode === "blue") return 1;
    if (deps.viewMode === "red") return 0;
    return -1;
  }

  function shouldRenderGhost(gh, agents, opts) {
    if (!gh) return false;
    const effectiveHonestTeam = getEffectiveHonestTeam();
    if (effectiveHonestTeam >= 0 && (gh.observer_team !== effectiveHonestTeam || gh.team === effectiveHonestTeam)) {
      return false;
    }
    const isJepa = gh.source === "jepa";
    if (isJepa && gh.belief_source === "spatial_wm" && gh.post_contact === false) {
      return false;
    }
    const list = Array.isArray(agents) ? agents : [];
    if (effectiveHonestTeam < 0) {
      // In X-Ray, suppress MEM ghosts overlapping an enemy body and ghosts right on top of alive same-team operators.
      if (!isJepa && gh.overlap_body) return false;
      const threshSq = isJepa ? (1.1 * 1.1) : (2.2 * 2.2);
      for (let j = 0; j < list.length; j++) {
        const ag = list[j];
        if (!ag.alive || ag.downed || ag.team !== gh.team) continue;
        const dx = gh.x - ag.x;
        const dy = gh.y - ag.y;
        if (dx * dx + dy * dy <= threshSq) return false;
      }
    } else {
      // In honest views / active Drop-In, skip ghosts already visible to the observing team.
      if (gh.visible_to_observer) return false;
      const visFn = opts && typeof opts.isVisibleInView === "function" ? opts.isVisibleInView : null;
      if (visFn) {
        for (let j = 0; j < list.length; j++) {
          const ag = list[j];
          if (!ag.alive || ag.downed || ag.team === effectiveHonestTeam) continue;
          const dx = gh.x - ag.x;
          const dy = gh.y - ag.y;
          if (dx * dx + dy * dy <= 1.6 * 1.6 && visFn(ag.x, ag.y, ag.team, ag)) return false;
        }
      }
    }
    return true;
  }

  return {
    hitTestOperatorAtWorld,
    setFollowTarget,
    shouldRenderGhost,
    syncRosterHighlights,
    toggleFollowAgent,
    updateFollowChip,
    updateSquadRoster,
  };
}
