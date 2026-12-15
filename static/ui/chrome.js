/**
 * TactiSwarm Viewer UI Shell Controller (zero-bundler ES module).
 *
 * Narrow state ownership contract:
 * - Owns DOM chrome only: popovers, capture-phase outside-click isolation,
 *   native <dialog> Quick Reference modal, collapsible 3-tab inspector drawer
 *   and 60dvh mobile Bottom Sheet, coach/follow indicators, showcase matchup
 *   drawer trigger, and minimal UI-only localStorage (`tactiswarm.ui.v1`).
 * - Never owns simulation, renderer, WebAudio, or replay state.
 */

const UI_PREFS_KEY = "tactiswarm.ui.v1";

const POPOVER_PAIRS = [
  ["fowBtn", "fowPopover"],
  ["layersBtn", "layersPopover"],
  ["audioMenuBtn", "audioPopover"],
  ["speedBtn", "speedPopover"],
  ["mobileFowBtn", "fowPopover"],
  ["mobileLayersBtn", "layersPopover"],
];

export function initChrome({ onAction = () => {} } = {}) {
  const root = document.documentElement;
  const urlParams = new URLSearchParams(window.location.search);
  const testMode = urlParams.get("test") === "1" || urlParams.get("test") === "true";
  const isShowcase = root.dataset.mode === "showcase";
  const hasExplicitViewParams =
    urlParams.has("view") || urlParams.has("ghosts") || urlParams.has("rings") || urlParams.has("drawer");

  const helpDialog = document.getElementById("helpDialog");
  const helpBtn = document.getElementById("helpBtn");
  const helpCloseBtn = document.getElementById("helpCloseBtn");
  const panelToggleBtn = document.getElementById("panelToggleBtn");
  const mobileSheetBtn = document.getElementById("mobileSheetBtn");
  const sheetCloseBtn = document.getElementById("sheetCloseBtn");
  const sheetBackdrop = document.getElementById("sheetBackdrop");
  const showcaseMatchupBtn = document.getElementById("showcaseMatchupBtn");
  const floatingFollowChip = document.getElementById("floatingFollowChip");
  const labCoachDot = document.getElementById("labCoachDot");
  const panelCoachDot = document.getElementById("panelCoachDot");

  // Minimal UI-only persistence (`tactiswarm.ui.v1`), bypassed under ?test=1
  function loadUiPrefs() {
    if (testMode) return {};
    try {
      const raw = localStorage.getItem(UI_PREFS_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  let uiPrefs = loadUiPrefs();

  function saveUiPrefs(patch) {
    if (testMode) return;
    uiPrefs = { ...uiPrefs, ...patch };
    try {
      localStorage.setItem(UI_PREFS_KEY, JSON.stringify(uiPrefs));
    } catch (_) {
      // Storage unavailable (private mode / quota)
    }
  }

  function getUiPrefs() {
    return testMode ? {} : { ...uiPrefs };
  }

  let activePopover = null; // { trigger, panel }
  let dialogReturnFocus = null;
  let sheetReturnFocus = null;
  let activeTab = (!testMode && typeof uiPrefs.activeTab === "string") ? uiPrefs.activeTab : "match";
  if (isShowcase && activeTab === "arena") activeTab = "match";
  let lastFollowLabel = "";

  const popoverPairs = [];
  for (const [trigId, panelId] of POPOVER_PAIRS) {
    const trigger = document.getElementById(trigId);
    const panel = document.getElementById(panelId);
    if (trigger && panel) {
      popoverPairs.push({ trigger, panel });
    }
  }

  function hasOpenOverlay() {
    return Boolean((helpDialog && helpDialog.open) || activePopover);
  }

  function clampPopoverPosition(panel) {
    if (!panel) return;
    panel.style.left = "";
    panel.style.right = "";
    if (window.innerWidth < 900) return; // Mobile CSS anchors popovers cleanly above bottom bar
    const r = panel.getBoundingClientRect();
    const vw = window.innerWidth;
    if (r.right > vw - 8) {
      panel.style.left = "auto";
      panel.style.right = "0";
    }
    const r2 = panel.getBoundingClientRect();
    if (r2.left < 8) {
      const parentLeft = panel.offsetParent ? panel.offsetParent.getBoundingClientRect().left : 0;
      panel.style.right = "auto";
      panel.style.left = `${Math.round(8 - parentLeft)}px`;
    }
  }

  function closeAllPopovers(restoreFocus = false) {
    if (!activePopover) return false;
    const { trigger, panel } = activePopover;
    panel.hidden = true;
    for (const pair of popoverPairs) {
      if (pair.panel === panel) pair.trigger.setAttribute("aria-expanded", "false");
    }
    activePopover = null;
    if (restoreFocus && trigger && trigger.isConnected) {
      try { trigger.focus(); } catch (_) {}
    }
    onAction({ type: "overlayChange", open: hasOpenOverlay() });
    return true;
  }

  function openPopover(trigger, panel) {
    if (activePopover && activePopover.panel === panel) {
      closeAllPopovers(false);
      return;
    }
    closeAllPopovers(false);
    panel.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    activePopover = { trigger, panel };
    clampPopoverPosition(panel);
    onAction({ type: "overlayChange", open: true });
  }

  for (const { trigger, panel } of popoverPairs) {
    trigger.setAttribute("aria-expanded", "false");
    trigger.setAttribute("aria-controls", panel.id);
    trigger.addEventListener("click", (e) => {
      e.stopPropagation();
      if (e.detail > 0) trigger.blur();
      openPopover(trigger, panel);
    });
  }

  // Single capture-phase outside-click isolator: dismissing an open popover
  // consumes the pointerdown so it never shoots, selects a follow target,
  // switches 2.5D->2D via PiP, or starts a right-drag pan.
  window.addEventListener(
    "pointerdown",
    (e) => {
      if (!activePopover) return;
      const target = e.target;
      if (target instanceof Node) {
        if (activePopover.panel.contains(target) || activePopover.trigger.contains(target)) {
          return;
        }
      }
      closeAllPopovers(false);
      e.preventDefault();
      e.stopPropagation();
    },
    true
  );

  // Native <dialog> Shortcuts & Quick Reference Modal
  function openHelp(invoker = null) {
    if (!helpDialog) return;
    if (helpDialog.open) {
      helpDialog.close();
      return;
    }
    closeAllPopovers(false);
    dialogReturnFocus = invoker || document.activeElement;
    try {
      helpDialog.showModal();
    } catch (_) {
      helpDialog.setAttribute("open", "");
    }
    onAction({ type: "overlayChange", open: true });
  }

  if (helpBtn) {
    helpBtn.addEventListener("click", (e) => {
      if (e.detail > 0) helpBtn.blur();
      openHelp(helpBtn);
    });
  }
  if (helpCloseBtn && helpDialog) {
    helpCloseBtn.addEventListener("click", () => helpDialog.close());
  }
  if (helpDialog) {
    helpDialog.addEventListener("click", (e) => {
      if (e.target === helpDialog) helpDialog.close();
    });
    helpDialog.addEventListener("close", () => {
      onAction({ type: "overlayChange", open: hasOpenOverlay() });
      const target = dialogReturnFocus;
      dialogReturnFocus = null;
      if (target && target instanceof HTMLElement && target.isConnected) {
        try { target.focus(); } catch (_) {}
      }
    });
  }

  // 3-Tab Inspector Drawer & Mobile 60dvh Bottom Sheet
  const tabButtons = Array.from(document.querySelectorAll(".drawer-tab[data-tab]"));
  const tabPanes = Array.from(document.querySelectorAll(".drawer-pane[data-pane]"));

  function setTab(tabName, { focus = false, persist = false } = {}) {
    if (!tabPanes.some((p) => p.dataset.pane === tabName)) return;
    if (isShowcase && tabName === "arena") tabName = "match";
    activeTab = tabName;
    for (const btn of tabButtons) {
      const sel = btn.dataset.tab === tabName;
      btn.classList.toggle("active", sel);
      btn.setAttribute("aria-selected", String(sel));
      btn.tabIndex = sel ? 0 : -1;
      if (sel && focus) {
        try { btn.focus(); } catch (_) {}
      }
    }
    for (const pane of tabPanes) {
      const active = pane.dataset.pane === tabName;
      pane.classList.toggle("active", active);
      pane.hidden = !active;
    }
    if (persist) saveUiPrefs({ activeTab });
    refreshFloatingFollow();
    onAction({ type: "tabChange", tab: activeTab });
  }

  for (let i = 0; i < tabButtons.length; i++) {
    const btn = tabButtons[i];
    btn.addEventListener("click", (e) => {
      if (e.detail > 0) btn.blur();
      setTab(btn.dataset.tab, { persist: true });
    });
    btn.addEventListener("keydown", (e) => {
      const visibleTabs = tabButtons.filter((b) => getComputedStyle(b).display !== "none");
      const idx = visibleTabs.indexOf(btn);
      if (idx === -1) return;
      if (e.code === "ArrowRight") {
        e.preventDefault();
        e.stopPropagation();
        const next = visibleTabs[(idx + 1) % visibleTabs.length];
        setTab(next.dataset.tab, { focus: true, persist: true });
      } else if (e.code === "ArrowLeft") {
        e.preventDefault();
        e.stopPropagation();
        const prev = visibleTabs[(idx - 1 + visibleTabs.length) % visibleTabs.length];
        setTab(prev.dataset.tab, { focus: true, persist: true });
      }
    });
  }

  // Initial drawer state precedence:
  // ?drawer= > showcase (always collapsed) > mobile/narrow (< 1100px) > localStorage (if !?test=1 && no explicit view params) > open
  const drawerParam = urlParams.get("drawer");
  let drawerOpen = true;
  if (drawerParam !== null) {
    drawerOpen = !["0", "false", "off", "no"].includes(drawerParam.toLowerCase());
  } else if (isShowcase) {
    drawerOpen = false;
  } else if (window.innerWidth < 1100) {
    drawerOpen = false;
  } else if (!testMode && !hasExplicitViewParams && typeof uiPrefs.drawerOpen === "boolean") {
    drawerOpen = uiPrefs.drawerOpen;
  } else {
    drawerOpen = true;
  }

  function refreshFloatingFollow() {
    if (!floatingFollowChip) return;
    const showFloating = Boolean(lastFollowLabel) && (!drawerOpen || activeTab !== "match");
    floatingFollowChip.hidden = !showFloating;
    if (showFloating) {
      floatingFollowChip.textContent = `FOLLOWING ${lastFollowLabel} ×`;
    }
  }

  function setDrawerOpen(open, { focusReturn = false, userAction = false } = {}) {
    drawerOpen = Boolean(open);
    root.classList.toggle("drawer-open", drawerOpen);
    root.classList.toggle("drawer-collapsed", !drawerOpen);
    if (panelToggleBtn) {
      panelToggleBtn.setAttribute("aria-expanded", String(drawerOpen));
      panelToggleBtn.classList.toggle("active", drawerOpen);
    }
    if (mobileSheetBtn) {
      mobileSheetBtn.setAttribute("aria-expanded", String(drawerOpen));
      mobileSheetBtn.classList.toggle("active", drawerOpen);
    }
    if (userAction && !isShowcase && window.innerWidth >= 1100) {
      saveUiPrefs({ drawerOpen });
    }
    if (!drawerOpen && focusReturn && sheetReturnFocus && sheetReturnFocus.isConnected) {
      try { sheetReturnFocus.focus(); } catch (_) {}
      sheetReturnFocus = null;
    }
    if (panelCoachDot && labCoachDot) {
      panelCoachDot.hidden = !(!labCoachDot.hidden && !drawerOpen);
    }
    refreshFloatingFollow();
    onAction({ type: "drawerChange", open: drawerOpen, userAction });
  }

  function toggleDrawer(invoker = null) {
    if (!drawerOpen) sheetReturnFocus = invoker || document.activeElement;
    setDrawerOpen(!drawerOpen, { focusReturn: drawerOpen, userAction: true });
  }

  if (panelToggleBtn) {
    panelToggleBtn.addEventListener("click", (e) => {
      if (e.detail > 0) panelToggleBtn.blur();
      toggleDrawer(panelToggleBtn);
    });
  }
  if (mobileSheetBtn) {
    mobileSheetBtn.addEventListener("click", (e) => {
      if (e.detail > 0) mobileSheetBtn.blur();
      closeAllPopovers(false);
      toggleDrawer(mobileSheetBtn);
    });
  }
  if (sheetCloseBtn) {
    sheetCloseBtn.addEventListener("click", () => setDrawerOpen(false, { focusReturn: true }));
  }
  if (sheetBackdrop) {
    sheetBackdrop.addEventListener("click", () => setDrawerOpen(false, { focusReturn: true }));
  }
  if (showcaseMatchupBtn) {
    showcaseMatchupBtn.addEventListener("click", (e) => {
      if (e.detail > 0) showcaseMatchupBtn.blur();
      setTab("match");
      setDrawerOpen(true, { userAction: true });
    });
  }

  if (!tabPanes.some((p) => p.dataset.pane === activeTab)) activeTab = "match";
  setTab(activeTab);
  setDrawerOpen(drawerOpen);

  // Auto-collapse drawer when crossing down into mobile (< 900px) so the Bottom Sheet starts closed
  let prevWasMobile = window.innerWidth < 900;
  function handleViewportMobileCross() {
    const isNowMobile = window.innerWidth < 900;
    if (isNowMobile && !prevWasMobile && drawerOpen) {
      setDrawerOpen(false);
    }
    prevWasMobile = isNowMobile;
  }
  if (typeof window.matchMedia === "function") {
    const mobileMq = window.matchMedia("(max-width: 899px)");
    if (typeof mobileMq.addEventListener === "function") {
      mobileMq.addEventListener("change", handleViewportMobileCross);
    }
  }
  window.addEventListener("resize", handleViewportMobileCross, { passive: true });

  function dismissTopLayer() {
    if (helpDialog && helpDialog.open) {
      helpDialog.close();
      return true;
    }
    if (activePopover) {
      closeAllPopovers(true);
      return true;
    }
    if (window.innerWidth < 900 && drawerOpen) {
      setDrawerOpen(false, { focusReturn: true });
      return true;
    }
    return false;
  }

  function sync(snapshot = {}) {
    const layersCount = document.getElementById("layersCount");
    const mobileLayersCount = document.getElementById("mobileLayersCount");
    if (snapshot.layers) {
      const { nameplates, ghosts, rings, radio, shake, pip, perf } = snapshot.layers;
      const count = [nameplates, ghosts, rings, radio, shake, pip, perf].filter(Boolean).length + (snapshot.layers.gauges ? 1 : 0) + (snapshot.layers.captions ? 1 : 0) + (snapshot.layers.moments ? 1 : 0);
      if (layersCount) layersCount.textContent = String(count);
      if (mobileLayersCount) mobileLayersCount.textContent = String(count);
    }
    const fowBtn = document.getElementById("fowBtn");
    const fowLabel = document.getElementById("fowLabel");
    const mobileFowBtn = document.getElementById("mobileFowBtn");
    if (snapshot.viewMode) {
      const vm = snapshot.viewMode;
      if (fowLabel) {
        fowLabel.textContent = vm === "blue" ? "Blue" : vm === "red" ? "Red" : "X-Ray";
      }
      if (fowBtn) {
        fowBtn.classList.toggle("fow-blue", vm === "blue");
        fowBtn.classList.toggle("fow-red", vm === "red");
      }
      if (mobileFowBtn) {
        mobileFowBtn.classList.toggle("fow-blue", vm === "blue");
        mobileFowBtn.classList.toggle("fow-red", vm === "red");
      }
    }
    const bc = document.getElementById("matchBreadcrumb");
    if (bc && (snapshot.mapName || snapshot.presetName)) {
      const m = snapshot.mapName || "Outpost";
      const p = snapshot.presetName || "Classic 5v5";
      const seedStr = snapshot.mapSeed !== undefined ? ` · Seed #${snapshot.mapSeed}` : "";
      const bcMap = document.getElementById("bcMapName");
      const bcPreset = document.getElementById("bcPresetName");
      if (bcMap) bcMap.textContent = m;
      if (bcPreset) bcPreset.textContent = p;
      bc.title = `${m} · ${p}${seedStr}`;
    }
    if ("followLabel" in snapshot) {
      lastFollowLabel = snapshot.followLabel || "";
      refreshFloatingFollow();
    }
    if ("coachActive" in snapshot) {
      const active = Boolean(snapshot.coachActive);
      if (labCoachDot) labCoachDot.hidden = !active;
      if (panelCoachDot) panelCoachDot.hidden = !(active && !drawerOpen);
    } else if (panelCoachDot && labCoachDot) {
      panelCoachDot.hidden = !(!labCoachDot.hidden && !drawerOpen);
    }
  }

  return {
    sync,
    dismissTopLayer,
    hasOpenOverlay,
    openHelp,
    toggleDrawer,
    setDrawerOpen,
    isDrawerOpen: () => drawerOpen,
    setTab,
    getActiveTab: () => activeTab,
    closeAllPopovers,
    getUiPrefs,
    saveUiPrefs,
  };
}
