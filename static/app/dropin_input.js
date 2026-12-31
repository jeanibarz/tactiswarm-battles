// Extracted from viewer/index.html (Wave 2-A ES-module split).
// Pure structural extraction: zero behavior change; explicit dependencies via `deps`.
export function createDropinInput(deps) {
  const {
    MAP_H,
    MAP_W,
    RULE_AMMO_CQB,
    canvas,
    canvas3d,
    chrome,
    clamp,
    cycleSetting,
    emitHumanCallout,
    exitCinemaMode,
    exitReplayMode,
    getDisplayFrame,
    handleAudioToggle,
    handleVoiceToggle,
    hideReplayTooltip,
    hitTestOperatorAtWorld,
    humanState,
    instantReplayMachine,
    jumpToEventMarker,
    keys,
    panState,
    postControl,
    refreshBattleTitlesUi,
    refreshBroadcastGauges,
    refreshMomentBanner,
    refreshReplayTicks,
    refreshTeamCommsUI,
    replayState,
    setCommsWheelOpen,
    setDisplayMode,
    setFollowTarget,
    setHumanPosture,
    setRenderMode,
    skipInstantReplay,
    stepReplay,
    syncChrome,
    toggleAutoCam,
    toggleCaptions,
    toggleFollowAgent,
    toggleGauges,
    toggleModeShortcut,
    toggleNameplates,
    togglePlayPause,
    toggleQuietMode,
    toggleRadio,
    unlockInstantReplayCamera,
    updateSquadRoster,
    yieldAutoCam,
  } = deps;

  // ================= HUMAN DROP-IN INPUT (WASD + MOUSE) =================
  function computeMoveDir() {
    const up = keys.has("KeyW") || keys.has("ArrowUp");
    const down = keys.has("KeyS") || keys.has("ArrowDown");
    const left = keys.has("KeyA") || keys.has("ArrowLeft");
    const right = keys.has("KeyD") || keys.has("ArrowRight");
    const dx = (right ? 1 : 0) - (left ? 1 : 0);
    const dy = (down ? 1 : 0) - (up ? 1 : 0);
    // 0=idle, 1=E, 2=NE, 3=N, 4=NW, 5=W, 6=SW, 7=S, 8=SE
    if (dx === 0 && dy === 0) return 0;
    if (dx === 1 && dy === 0) return 1;
    if (dx === 1 && dy === -1) return 2;
    if (dx === 0 && dy === -1) return 3;
    if (dx === -1 && dy === -1) return 4;
    if (dx === -1 && dy === 0) return 5;
    if (dx === -1 && dy === 1) return 6;
    if (dx === 0 && dy === 1) return 7;
    if (dx === 1 && dy === 1) return 8;
    return 0;
  }

  // RFC #188: TS_RULE_DYNAMIC_MOVEMENT (bit 24) is on in the live match
  function ammoCqbOn() {
    return Boolean(deps.currFrame && ((Number(deps.currFrame.rule_flags) || 0) & RULE_AMMO_CQB));
  }

  function dynamicMovementOn() {
    return Boolean(deps.currFrame && ((Number(deps.currFrame.rule_flags) || 0) & (1 << 24)));
  }

  function sendHumanInput(extra, immediate = false) {
    if (!humanState.active) return;
    const now = performance.now();
    if (!immediate && now - humanState.lastSendMs < 24) return;
    humanState.lastSendMs = now;

    const payload = {
      type: "human_input",
      move_dir: computeMoveDir(),
      sprint: keys.has("ShiftLeft") || keys.has("ShiftRight"),
      crouch: humanState.crouch,
      prone: humanState.prone,
      fire: humanState.fireDown,
      ...(humanState.hasMouse ? { mouse_x: humanState.mouseX, mouse_y: humanState.mouseY } : {}),
      ...(extra || {}),
    };

    if (deps.transportMode === "ws" && deps.ws && deps.ws.readyState === WebSocket.OPEN) {
      deps.ws.send(JSON.stringify(payload));
    } else {
      fetch("/api/human_input", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        keepalive: false,
      }).catch(() => {});
    }
  }

  function setViewMode(nextMode) {
    deps.viewMode = nextMode;
    document.querySelectorAll(".fow-opt[data-view]").forEach((b) => {
      const isMatch = b.dataset.view === deps.viewMode;
      b.classList.toggle("active", isMatch);
      if (b.getAttribute("role") === "menuitemradio") {
        b.setAttribute("aria-checked", String(isMatch));
      } else {
        b.setAttribute("aria-pressed", String(isMatch));
      }
    });
    // Clear opposing-team follow lock when switching into honest-view Fog of War
    if (deps.followAgentId !== null && deps.viewMode !== "xray") {
      const f = getDisplayFrame();
      const followed = f && f.agents ? f.agents.find((a) => a.id === deps.followAgentId) : null;
      if (followed && ((deps.viewMode === "blue" && followed.team !== 1) || (deps.viewMode === "red" && followed.team !== 0))) {
        setFollowTarget(null);
      }
    }
    // Reset Instant Replay camera immediately so no hidden enemy coordinates leak across view changes;
    // the next frame re-resolves strictly under the new honest view once diorama updates curHonestTeam.
    if (replayState.isInstantReplay && !deps.instantReplayCamUnlocked && deps.renderMode === "2.5d" && deps.diorama) {
      deps.instantReplayLastCam = null;
      deps.instantReplayNeedSnap = true;
      if (typeof deps.diorama.resetCamera === "function") {
        try { deps.diorama.resetCamera(true); } catch (_) {}
      }
    }
    syncChrome();
    hideReplayTooltip();
    deps.lastTimelineRibbonKey = "";
    deps.lastTicksMarkersKey = "";
    refreshReplayTicks();
    const df = getDisplayFrame();
    if (df) {
      updateSquadRoster(df);
      refreshBroadcastGauges(df);
      if (typeof refreshTeamCommsUI === "function") refreshTeamCommsUI(df);
      refreshBattleTitlesUi(null, df);
      refreshMomentBanner(df, performance.now());
    }
    deps.pipForceRedraw = true;
  }

  window.addEventListener("keydown", (e) => {
    const chordGuard = typeof window !== "undefined" ? window.TactiSwarmChordGuard : null;
    if (["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement?.tagName)) {
      if (e.code === "Escape") {
        e.preventDefault();
        try { document.activeElement.blur(); } catch (_) {}
        return;
      }
      // Allow Home, playback step/toggle, and Alt+Arrow event stepping when #replaySlider itself is focused
      const isSliderFocused = document.activeElement?.id === "replaySlider";
      const allowSliderChord = isSliderFocused && !e.ctrlKey && !e.metaKey && (
        e.code === "Home" ||
        e.code === "Space" ||
        e.code === "BracketLeft" ||
        e.code === "BracketRight" ||
        ((e.code === "ArrowLeft" || e.code === "ArrowRight") && e.altKey)
      );
      if (!allowSliderChord) {
        return;
      }
    }
    if (document.activeElement && document.activeElement.isContentEditable) return;

    // Global [?] toggles the native <dialog> Quick Reference & Shortcuts Modal
    if (e.key === "?" && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      chrome.openHelp();
      return;
    }
    // Single ordered Escape cascade: (1) input blur above -> (2) chrome top layer -> (3) instant replay skip -> (4) exit Human -> (5) clear Follow
    if (e.code === "Escape" && !e.repeat) {
      hideReplayTooltip();
      if (chrome.dismissTopLayer()) {
        e.preventDefault();
        return;
      }
      if (typeof deps.isVoiceOutroActive === "function" && deps.isVoiceOutroActive() && !document.querySelector(".lg-veil")) {
        e.preventDefault();
        if (typeof deps.skipVoiceOutro === "function") deps.skipVoiceOutro();
        return;
      }
      if (replayState.isInstantReplay && instantReplayMachine.getState().active && !document.querySelector(".lg-veil")) {
        e.preventDefault();
        skipInstantReplay();
        return;
      }
      if (humanState.active) {
        e.preventDefault();
        keys.clear();
        humanState.fireDown = false;
        humanState.altHold = null;
        setHumanPosture(false, false);
        sendHumanInput({ fire: false }, true);
        postControl({ human_seat: -1 });
        return;
      }
      if (deps.followAgentId !== null) {
        e.preventDefault();
        setFollowTarget(null);
        return;
      }
      if (exitCinemaMode()) e.preventDefault();
      return;
    }
    // Home precedence BEFORE overlay suppression:
    // (1) focused #replaySlider -> seek 0.0s, (2) open popover -> focus first item, (3) else -> 2.5D camera reset
    if (e.code === "Home" && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const ae = document.activeElement;
      const sliderFocused = Boolean(ae && ae.id === "replaySlider");
      const popoverOpen = typeof chrome.hasOpenPopover === "function" ? chrome.hasOpenPopover() : false;
      const helpOpen = Boolean(document.getElementById("helpDialog")?.open);
      const action = chordGuard && typeof chordGuard.homeTargetAction === "function"
        ? chordGuard.homeTargetAction({ sliderFocused, popoverOpen })
        : (sliderFocused ? "seek-start" : popoverOpen ? "focus-first" : "reset-camera");
      if (action === "seek-start" && ae) {
        e.preventDefault();
        if (!ae.disabled) {
          ae.value = "0";
          try { ae.dispatchEvent(new Event("input", { bubbles: true })); } catch (_) {}
        }
        return;
      }
      if (action === "focus-first" && !helpOpen) {
        e.preventDefault();
        if (typeof chrome.focusFirstPopoverItem === "function") chrome.focusFirstPopoverItem();
        return;
      }
      if (chrome.hasOpenOverlay() || document.querySelector(".lg-veil")) return;
      if (deps.followAgentId !== null) setFollowTarget(null);
      if (replayState.isInstantReplay && !deps.instantReplayCamUnlocked) unlockInstantReplayCamera();
      else if (deps.autoCamEnabled) yieldAutoCam();
      if (deps.renderMode === "2.5d" && deps.diorama) {
        e.preventDefault();
        try { deps.diorama.resetCamera(); } catch (_) {}
      }
      return;
    }

    // Suppress game/global shortcuts while any overlay (help dialog, popover, or league card) is open
    if (chrome.hasOpenOverlay() || document.querySelector(".lg-veil")) return;

    // Global [V] instant 2D Radar <-> 2.5D Diorama toggle (active in spectator & human drop-in)
    if (e.code === "KeyV" && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      setRenderMode(deps.renderMode === "2.5d" ? "2d" : "2.5d");
      return;
    }
    // Global [N] Operator Call-Sign Nameplates toggle; [Shift+N] cycles Full -> Compact -> Off
    if (e.code === "KeyN" && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      if (e.shiftKey) cycleSetting("nameplates");
      else toggleNameplates();
      return;
    }
    // Global [B] Tactical Radio Callout Bubbles toggle
    if (e.code === "KeyB" && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      toggleRadio();
      return;
    }
    // Global [G] Broadcast Gauges HUD toggle (scoped to spectator so Drop-In [G] throws HE)
    if (!humanState.active && e.code === "KeyG" && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      toggleGauges();
      return;
    }
    // Global [I] Toggle Inspector Panel (Cinema Mode)
    if (e.code === "KeyI" && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      chrome.toggleDrawer();
      return;
    }
    // Global [Shift+M] Mute / Unmute Caster Voice; [M] Mute / Unlock Audio
    if (e.code === "KeyM" && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      if (e.shiftKey) {
        handleVoiceToggle({ isTrusted: e.isTrusted });
      } else {
        handleAudioToggle({ isTrusted: e.isTrusted });
      }
      return;
    }
    // Spectator-only shortcuts (when !humanState.active)
    if (!humanState.active) {
      const canPlayChord = () => {
        const sl = document.getElementById("replaySlider");
        if (!sl) return true;
        const maxVal = Number(sl.max);
        if (Number.isFinite(maxVal) && maxVal > 0) return true;
        return Array.isArray(deps.liveReplayBuf) && deps.liveReplayBuf.length > 0;
      };
      // [Shift+1..4] Display mode presets: Broadcast / Tactical / Focus / Cinema
      const presetDigit = ["Digit1", "Digit2", "Digit3", "Digit4"].indexOf(e.code);
      if (presetDigit >= 0 && e.shiftKey && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        setDisplayMode(["broadcast", "tactical", "focus", "cinema"][presetDigit]);
        return;
      }
      if (e.code === "KeyF" && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        chrome.toggleFullscreen();
        return;
      }
      if (e.code === "KeyH" && !e.repeat && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        toggleModeShortcut("focus");
        return;
      }
      if (e.code === "KeyU" && !e.repeat && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        toggleModeShortcut("cinema");
        return;
      }
      if (e.code === "Comma" && !e.repeat && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        chrome.openSettingsPopover();
        return;
      }
      if (e.code === "Digit1" && !e.repeat && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        setViewMode("xray");
        return;
      }
      if (e.code === "Digit2" && !e.repeat && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        setViewMode("blue");
        return;
      }
      if (e.code === "Digit3" && !e.repeat && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        setViewMode("red");
        return;
      }
      if ((e.code === "ArrowLeft" || e.code === "ArrowRight") && e.altKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault(); // Alt+Left is browser Back
        if (!canPlayChord()) return;
        jumpToEventMarker(e.code === "ArrowLeft" ? -1 : 1);
        return;
      }
      if ((e.code === "BracketLeft" || e.code === "ArrowLeft") && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        if (!canPlayChord()) return;
        stepReplay(e.shiftKey ? -20 : -1);
        return;
      }
      if ((e.code === "BracketRight" || e.code === "ArrowRight") && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (e.code === "ArrowRight" && !e.shiftKey && !e.repeat && replayState.isInstantReplay && instantReplayMachine.getState().active) {
          if (!chrome.hasOpenOverlay() && !document.querySelector(".lg-veil")) {
            e.preventDefault();
            skipInstantReplay();
            return;
          }
        }
        e.preventDefault();
        if (!canPlayChord()) return;
        stepReplay(e.shiftKey ? 20 : 1);
        return;
      }
      if ((e.code === "Space" || e.code === "Enter") && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        if (replayState.isInstantReplay && instantReplayMachine.getState().active) {
          if (!chrome.hasOpenOverlay() && !document.querySelector(".lg-veil")) {
            const ae = document.activeElement;
            const isSliderSpace = e.code === "Space" && ae?.id === "replaySlider";
            if (isSliderSpace || !ae || !ae.matches || !ae.matches('button, a, [role="button"], [role="tab"], [role="switch"], [role="menuitem"], input, select, textarea')) {
              e.preventDefault();
              skipInstantReplay();
              return;
            }
          }
        }
      }
      if (e.code === "Space" && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (chrome.hasOpenOverlay()) return;
        const ae = document.activeElement;
        const isSliderSpace = ae?.id === "replaySlider";
        if (!isSliderSpace && chordGuard && typeof chordGuard.shouldIgnoreSingleKey === "function" && chordGuard.shouldIgnoreSingleKey(e)) {
          return;
        }
        if (!isSliderSpace && ae && ae.matches && ae.matches('button, a, [role="button"], [role="tab"], [role="switch"], [role="menuitem"], input, select, textarea')) {
          return;
        }
        if (!canPlayChord()) return;
        e.preventDefault();
        togglePlayPause();
        return;
      }
      if (e.code === "KeyC" && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        toggleCaptions();
        return;
      }
      if (e.code === "KeyA" && !e.repeat && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        toggleAutoCam();
        return;
      }
      if (e.code === "KeyQ" && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        toggleQuietMode();
        return;
      }
      if (e.code === "KeyL" && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        exitReplayMode({ unpause: true, flushPendingEnd: true });
        return;
      }
      return;
    }
    if (chrome.hasOpenOverlay()) return;
    const isAltHoldKey = e.code === "AltLeft" || e.code === "AltRight";
    if (e.ctrlKey || e.metaKey || (e.altKey && !isAltHoldKey && !humanState.altHold)) return;
    if (["KeyW", "KeyA", "KeyS", "KeyD", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "ShiftLeft", "ShiftRight"].includes(e.code)) {
      e.preventDefault();
      if (!keys.has(e.code)) {
        keys.add(e.code);
        // Sprinting needs both feet: Shift gets a prone operator back up
        if ((e.code === "ShiftLeft" || e.code === "ShiftRight") && humanState.prone) setHumanPosture(false, false);
        sendHumanInput(null, true);
      }
    } else if (e.code === "Space" && !e.repeat) {
      e.preventDefault();
      // RFC #188: under dynamic movement Space is the context evade (it still vaults low cover)
      sendHumanInput(dynamicMovementOn() ? { evade: true } : { vault: true }, true);
    } else if ((e.code === "AltLeft" || e.code === "AltRight") && !e.repeat && dynamicMovementOn()) {
      // RFC #188 hold-crouch pie-walk (dynamic movement only): crouched while Alt is held, back to the
      // previous posture on release. Keyup is not gated, so a hold in progress still restores.
      e.preventDefault();
      if (!humanState.altHold) {
        humanState.altHold = { crouch: humanState.crouch, prone: humanState.prone };
        setHumanPosture(true, false);
        sendHumanInput(null, true);
      }
    } else if (e.code === "KeyC" && !e.repeat && e.shiftKey && dynamicMovementOn()) {
      // Shift+C: evade out of a sprint, which the sim turns into a knee-slide
      e.preventDefault();
      sendHumanInput({ evade: true }, true);
    } else if (e.code === "KeyC" && !e.repeat) {
      e.preventDefault();
      setHumanPosture(!humanState.crouch, false);
      sendHumanInput(null, true);
    } else if (e.code === "KeyZ" && !e.repeat) {
      e.preventDefault();
      setHumanPosture(false, !humanState.prone);
      sendHumanInput(null, true);
    } else if (e.code === "KeyF" && !e.repeat) {
      e.preventDefault();
      sendHumanInput({ swap_weapon: true }, true);
    } else if (e.code === "KeyE" && !e.repeat) {
      e.preventDefault();
      sendHumanInput({ smoke: true }, true);
    } else if (e.code === "KeyG" && !e.repeat) {
      // RFC #1561: Breacher HE frag grenade (CS2 muscle memory)
      e.preventDefault();
      sendHumanInput({ he: true }, true);
    } else if (e.code === "KeyQ" && !e.repeat) {
      e.preventDefault();
      sendHumanInput({ ping: true }, true);
    } else if (e.code === "KeyR" && !e.repeat) {
      e.preventDefault();
      sendHumanInput({ reload: true }, true);
    } else if ((e.code === "Digit1" || e.code === "Digit2") && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // Shift is sprint in Drop-In, so a weapon key must work while it is held
      // RFC #128: [1] primary, [2] pistol. The server resolves the slot against the one held at that
      // tick, so a stale frame never toggles away; without the ammo/CQB rules it ignores the key.
      e.preventDefault();
      sendHumanInput({ slot: e.code === "Digit1" ? 0 : 1 }, true);
    } else if (e.code === "KeyX" && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // RFC #128 quick-knife: one slash, then back to the held firearm
      e.preventDefault();
      sendHumanInput({ melee: true }, true);
    } else if (e.code === "KeyT" && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey && deps.lastCommsEnabled) {
      // Team Comms RFC v7 Slice K8: toggle Human Comms Wheel
      e.preventDefault();
      setCommsWheelOpen(!deps.commsWheelOpen);
    } else if (deps.lastCommsEnabled && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey && /^Digit[03456789]$/.test(e.code)) {
      // Quick-call hotkeys [3–0] when Team Comms is active
      e.preventDefault();
      const pickFirst = (ids) => {
        for (const cid of ids) {
          if (!Array.isArray(deps.lastCommsMask) || deps.lastCommsMask[cid]) return emitHumanCallout(cid);
        }
        return false;
      };
      if (e.code === "Digit3") pickFirst([1, 2]);             // CONTACT / HEARD
      else if (e.code === "Digit4") pickFirst([5, 6]);        // BOMB / NOT_HERE
      else if (e.code === "Digit5") pickFirst([13, 14]);      // NEED_SMOKE / NEED_FLASH
      else if (e.code === "Digit6") pickFirst([12]);          // NEED_HEAL
      else if (e.code === "Digit7") pickFirst([15, 17]);      // COVER_ME / I_TAKE
      else if (e.code === "Digit8") pickFirst(deps.lastCommsCaller ? [7, 18] : [18, 7]);     // GO / YES
      else if (e.code === "Digit9") pickFirst(deps.lastCommsCaller ? [8, 9, 19] : [19, 8]);  // HOLD / FALL_BACK / NO
      else if (e.code === "Digit0") pickFirst(deps.lastCommsCaller ? [10, 11, 4] : [4, 10]); // ROTATE / REGROUP / CLEAR
    }
  });

  window.addEventListener("keyup", (e) => {
    if ((e.code === "AltLeft" || e.code === "AltRight") && humanState.altHold) {
      e.preventDefault();
      const prev = humanState.altHold;
      humanState.altHold = null;
      if (humanState.active) {
        setHumanPosture(prev.crouch, prev.prone);
        sendHumanInput(null, true);
      }
      return;
    }
    if (keys.delete(e.code) && humanState.active) {
      sendHumanInput(null, true);
    }
  });

  window.addEventListener("blur", () => {
    keys.clear();
    panState.active = false;
    humanState.fireDown = false;
    humanState.altHold = null;
    setHumanPosture(false, false);
    if (humanState.active) sendHumanInput(null, true);
  });

  function getCurMapW() {
    const raw = Number(deps.mapData && (deps.mapData.w ?? deps.mapData.width));
    return Number.isFinite(raw) && raw > 0 ? raw : MAP_W;
  }
  function getCurMapH() {
    const raw = Number(deps.mapData && (deps.mapData.h ?? deps.mapData.height));
    return Number.isFinite(raw) && raw > 0 ? raw : MAP_H;
  }

  function updateMouseWorld(e) {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const mw = getCurMapW();
    const mh = getCurMapH();
    humanState.mouseX = clamp(((e.clientX - rect.left) / rect.width) * mw, 0, mw);
    humanState.mouseY = clamp(((e.clientY - rect.top) / rect.height) * mh, 0, mh);
    humanState.hasMouse = true;
  }

  function updateMouseWorld3D(e) {
    if (!deps.diorama || typeof deps.diorama.screenToWorld !== "function") return;
    try {
      const pt = deps.diorama.screenToWorld(e.clientX, e.clientY);
      if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
        const mw = getCurMapW();
        const mh = getCurMapH();
        humanState.mouseX = clamp(pt.x, 0, mw);
        humanState.mouseY = clamp(pt.y, 0, mh);
        humanState.hasMouse = true;
      }
    } catch (_) {}
  }

  canvas.addEventListener("mousemove", (e) => {
    if (deps.renderMode === "2.5d") return;
    if (!humanState.active) return;
    updateMouseWorld(e);
    sendHumanInput(null, false);
  });

  function maybePlayImmediateDryClick() {
    if (!humanState.active || !deps.currFrame || !deps.currFrame.agents) return;
    const seat = typeof deps.currFrame.human_seat === "number" ? deps.currFrame.human_seat : 0;
    if (seat < 0) return;
    const reds = deps.currFrame.agents.filter((a) => a.team === 0);
    const hAg = reds[seat];
    // The Knife (weapon 4) has no trigger to click.
    if (hAg && hAg.alive && hAg.weapon !== 4 && (hAg.ammo ?? 0) <= 0) {
      deps.SFX.playDryClick();
    }
  }

  canvas.addEventListener("mousedown", (e) => {
    if (chrome.hasOpenOverlay()) return;
    if (deps.renderMode === "2.5d") {
      // Clicking the 2D PiP minimap switches smoothly back to 2D Radar!
      if (e.button === 0) {
        e.preventDefault();
        setRenderMode("2d");
      }
      return;
    }
    if (e.button !== 0) return;
    if (!humanState.active) {
      // Spectator click-to-follow on 2D arena canvas (2.0m hit radius)
      const rect = canvas.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const wx = ((e.clientX - rect.left) / rect.width) * getCurMapW();
        const wy = ((e.clientY - rect.top) / rect.height) * getCurMapH();
        const hit = hitTestOperatorAtWorld(wx, wy, 2.0);
        if (hit) {
          e.preventDefault();
          toggleFollowAgent(hit.id);
        }
      }
      return;
    }
    e.preventDefault();
    updateMouseWorld(e);
    humanState.fireDown = true;
    maybePlayImmediateDryClick();
    sendHumanInput({ fire: true, fire_tap: true }, true);
  });

  // 2.5D Diorama Mouse Aiming, Wheel Zoom, Right/Middle Drag Pan, Click-to-Follow & Double-Click Reset
  canvas3d.addEventListener("contextmenu", (e) => {
    e.preventDefault();
  });

  canvas3d.addEventListener("wheel", (e) => {
    if (chrome.hasOpenOverlay()) return;
    if (deps.renderMode !== "2.5d" || !deps.diorama) return;
    e.preventDefault();
    if (replayState.isInstantReplay && !deps.instantReplayCamUnlocked) unlockInstantReplayCamera();
    else if (deps.autoCamEnabled) yieldAutoCam();
    try {
      deps.diorama.handleWheel(e.deltaY);
      deps.pipForceRedraw = true;
    } catch (_) {}
  }, { passive: false });

  canvas3d.addEventListener("mousedown", (e) => {
    if (chrome.hasOpenOverlay()) return;
    if (deps.renderMode !== "2.5d" || !deps.diorama) return;
    if (e.button === 2 || e.button === 1) {
      e.preventDefault();
      if (deps.followAgentId !== null) setFollowTarget(null);
      if (replayState.isInstantReplay && !deps.instantReplayCamUnlocked) unlockInstantReplayCamera();
      else if (deps.autoCamEnabled) yieldAutoCam();
      panState.active = true;
      panState.button = e.button;
      panState.lastX = e.clientX;
      panState.lastY = e.clientY;
      return;
    }
    if (e.button === 0) {
      if (humanState.active) {
        e.preventDefault();
        updateMouseWorld3D(e);
        humanState.fireDown = true;
        maybePlayImmediateDryClick();
        sendHumanInput({ fire: true, fire_tap: true }, true);
      } else if (typeof deps.diorama.screenToWorld === "function") {
        // Spectator click-to-follow on 2.5D diorama canvas (2.0m hit radius)
        try {
          const pt = deps.diorama.screenToWorld(e.clientX, e.clientY);
          if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
            const hit = hitTestOperatorAtWorld(pt.x, pt.y, 2.0);
            if (hit) {
              e.preventDefault();
              toggleFollowAgent(hit.id);
            }
          }
        } catch (_) {}
      }
    }
  });

  canvas3d.addEventListener("mousemove", (e) => {
    if (deps.renderMode !== "2.5d" || !deps.diorama) return;
    if (humanState.active) {
      updateMouseWorld3D(e);
      sendHumanInput(null, false);
    }
  });

  canvas3d.addEventListener("dblclick", (e) => {
    if (deps.renderMode !== "2.5d" || !deps.diorama || humanState.active) return;
    e.preventDefault();
    if (deps.followAgentId !== null) setFollowTarget(null);
    if (replayState.isInstantReplay && !deps.instantReplayCamUnlocked) unlockInstantReplayCamera();
    else if (deps.autoCamEnabled) yieldAutoCam();
    try {
      deps.diorama.resetCamera();
      deps.pipForceRedraw = true;
    } catch (_) {}
  });

  window.addEventListener("mousemove", (e) => {
    if (!panState.active || deps.renderMode !== "2.5d" || !deps.diorama) return;
    const dx = e.clientX - panState.lastX;
    const dy = e.clientY - panState.lastY;
    panState.lastX = e.clientX;
    panState.lastY = e.clientY;
    try {
      deps.diorama.panByScreenDelta(dx, dy);
      deps.pipForceRedraw = true;
    } catch (_) {}
  });

  window.addEventListener("mouseup", (e) => {
    if (panState.active && (e.button === panState.button || e.button === 2 || e.button === 1)) {
      panState.active = false;
    }
    if (e.button === 0 && humanState.fireDown) {
      humanState.fireDown = false;
      if (humanState.active) sendHumanInput({ fire: false }, true);
    }
  });

  return {
    ammoCqbOn,
    dynamicMovementOn,
    sendHumanInput,
    setViewMode,
  };
}
