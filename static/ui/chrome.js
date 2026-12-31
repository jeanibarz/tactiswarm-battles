/**
 * TactiSwarm Viewer UI Shell Controller (zero-bundler ES module).
 *
 * Narrow state ownership contract:
 * - Owns DOM chrome only: popovers, capture-phase outside-click isolation,
 *   native <dialog> Quick Reference modal, collapsible 3-tab inspector drawer
 *   and 60dvh mobile Bottom Sheet, Fullscreen API toggle, Cinema/Fullscreen
 *   auto-hide chrome, ResizeObserver HUD density syncing, coach/follow
 *   indicators, showcase matchup drawer trigger, and UI-only localStorage
 *   (`tactiswarm.ui.v2` with automatic migration from `tactiswarm.ui.v1`).
 * - Never owns simulation, renderer, WebAudio, or replay state.
 */

import {
  DISPLAY_MODE_META,
  DISPLAY_PREFS_KEY,
  LEGACY_PREFS_KEY,
  computeEffectiveDensity,
  migrateLegacyPrefs,
} from "./display_modes.js?v=1";

const POPOVER_PAIRS = [
  ["fowBtn", "fowPopover"],
  ["modeBtn", "modePopover"],
  ["layersBtn", "layersPopover"],
  ["audioMenuBtn", "audioPopover"],
  ["speedBtn", "speedPopover"],
  ["mobileFowBtn", "fowPopover"],
  ["mobileLayersBtn", "layersPopover"],
  ["mobileAudioBtn", "audioPopover"],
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
  const fullscreenBtn = document.getElementById("fullscreenBtn");
  const settingsFullscreenBtn = document.getElementById("settingsFullscreenBtn");
  const modeCustomizeBtn = document.getElementById("modeCustomizeBtn");
  const cinemaExitPill = document.getElementById("cinemaExitPill");
  const roundEndCardWrap = document.getElementById("roundEndCardWrap");
  const arenaStage = document.getElementById("arenaStage");
  const topbarNode = document.querySelector(".topbar");
  const introBarNode = document.getElementById("showcaseIntroBar");

  function getTopbarBottom() {
    let bottom = 52;
    if (topbarNode && typeof topbarNode.getBoundingClientRect === "function") {
      bottom = Math.max(bottom, topbarNode.getBoundingClientRect().bottom);
    }
    if (introBarNode && !introBarNode.hidden && typeof introBarNode.getBoundingClientRect === "function") {
      const ir = introBarNode.getBoundingClientRect();
      if (ir.height > 0) bottom = Math.max(bottom, ir.bottom);
    }
    return Math.ceil(bottom + 6);
  }

  function syncTopbarBottom() {
    const bottom = getTopbarBottom();
    if (root && root.style && typeof root.style.setProperty === "function") {
      root.style.setProperty("--topbar-bottom", `${bottom}px`);
    }
    if (activePopover && activePopover.panel) clampPopoverPosition(activePopover.panel);
  }

  // UI-only persistence (`tactiswarm.ui.v2`, migrating from `tactiswarm.ui.v1`), bypassed under ?test=1
  function readJsonStorage(key) {
    if (testMode) return null;
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch (_) {
      return null;
    }
  }

  function loadUiPrefs() {
    if (testMode) return {};
    const v2 = readJsonStorage(DISPLAY_PREFS_KEY);
    if (v2) return v2;
    const v1 = readJsonStorage(LEGACY_PREFS_KEY);
    if (!v1) return {};
    const migrated = migrateLegacyPrefs(v1);
    return {
      ...v1,
      ...migrated,
    };
  }

  let uiPrefs = loadUiPrefs();

  function saveUiPrefs(patch) {
    if (testMode) return;
    uiPrefs = { ...uiPrefs, ...patch };
    try {
      localStorage.setItem(DISPLAY_PREFS_KEY, JSON.stringify(uiPrefs));
    } catch (_) {
      // Storage unavailable (private mode / quota)
    }
  }

  function clearUiPrefs() {
    uiPrefs = {};
    if (testMode) return;
    try {
      localStorage.removeItem(DISPLAY_PREFS_KEY);
      localStorage.removeItem(LEGACY_PREFS_KEY);
    } catch (_) {}
  }

  function getUiPrefs() {
    return testMode ? {} : { ...uiPrefs };
  }

  function getStorageSnapshots() {
    return {
      v2: readJsonStorage(DISPLAY_PREFS_KEY),
      v1: readJsonStorage(LEGACY_PREFS_KEY),
    };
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
    panel.style.top = "";
    panel.style.maxHeight = "";
    if (window.innerWidth < 900) return; // Mobile CSS anchors popovers cleanly above bottom bar
    const isUp = Boolean(panel.closest && panel.closest(".popover-up"));
    if (!isUp) {
      const minTop = getTopbarBottom();
      const parentRect = panel.offsetParent && typeof panel.offsetParent.getBoundingClientRect === "function"
        ? panel.offsetParent.getBoundingClientRect()
        : { top: 0 };
      const relTop = Math.max(6, Math.round(minTop - parentRect.top));
      panel.style.top = `${relTop}px`;
      const availH = Math.max(180, Math.floor(window.innerHeight - minTop - 64));
      panel.style.maxHeight = `${availH}px`;
    }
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

  function focusFirstPopoverItem() {
    if (!activePopover || !activePopover.panel) return false;
    const guard = typeof window !== "undefined" ? window.TactiSwarmChordGuard : null;
    if (guard && typeof guard.focusFirstPopoverItem === "function") {
      return guard.focusFirstPopoverItem(activePopover.panel);
    }
    const candidates = activePopover.panel.querySelectorAll(
      'button:not([disabled]):not([hidden]), a[href]:not([hidden]), input:not([disabled]):not([hidden]), select:not([disabled]):not([hidden])'
    );
    for (const first of candidates) {
      if (typeof first.getClientRects === "function" && first.getClientRects().length === 0) continue;
      try { first.focus(); return true; } catch (_) { return false; }
    }
    return false;
  }

  const sidebarEl = document.querySelector(".sidebar");
  const escapeStack = typeof window !== "undefined" && window.TactiSwarmChordGuard && typeof window.TactiSwarmChordGuard.createEscapeStack === "function"
    ? window.TactiSwarmChordGuard.createEscapeStack()
    : null;
  if (typeof window !== "undefined" && escapeStack) {
    window.TactiSwarmEscapeStack = escapeStack;
  }

  function trapDrawerTab(e) {
    if (e.key !== "Tab" || !sidebarEl || window.innerWidth >= 900 || !drawerOpen) return;
    const items = [...sidebarEl.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
      .filter((n) => n.offsetParent !== null || (typeof n.getClientRects === "function" && n.getClientRects().length > 0));
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (!sidebarEl.contains(document.activeElement)) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
      return;
    }
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }
  if (sidebarEl) {
    sidebarEl.addEventListener("keydown", trapDrawerTab);
  }

  function syncDrawerModalState() {
    const isMobModal = drawerOpen && window.innerWidth < 900;
    if (sidebarEl) {
      if (isMobModal) {
        sidebarEl.setAttribute("role", "dialog");
        sidebarEl.setAttribute("aria-modal", "true");
        if (escapeStack) escapeStack.push("mobileDrawer", () => {
          if (window.innerWidth < 900 && drawerOpen) {
            setDrawerOpen(false, { focusReturn: true });
            return true;
          }
          return false;
        });
      } else {
        sidebarEl.removeAttribute("aria-modal");
        if (sidebarEl.getAttribute("role") === "dialog") sidebarEl.removeAttribute("role");
        if (escapeStack) escapeStack.remove("mobileDrawer");
      }
    }
    const lgModalOpen = Boolean(document.querySelector(".lg-veil"));
    const stage = document.getElementById("arenaStage");
    const top = document.querySelector("header.topbar");
    if (stage) stage.inert = isMobModal || lgModalOpen;
    if (top) top.inert = isMobModal || lgModalOpen;
    if (sidebarEl) sidebarEl.inert = lgModalOpen;
  }

  function closeAllPopovers(restoreFocus = false) {
    if (!activePopover) return false;
    const { trigger, panel } = activePopover;
    panel.hidden = true;
    for (const pair of popoverPairs) {
      if (pair.panel === panel) pair.trigger.setAttribute("aria-expanded", "false");
    }
    activePopover = null;
    if (escapeStack) escapeStack.remove("popover");
    if (restoreFocus && trigger && trigger.isConnected) {
      try { trigger.focus(); } catch (_) {}
    }
    onAction({ type: "overlayChange", open: hasOpenOverlay() });
    scheduleAutoHideCheck();
    return true;
  }

  function openPopover(trigger, panel) {
    if (activePopover && activePopover.panel === panel) {
      closeAllPopovers(false);
      return;
    }
    closeAllPopovers(false);
    panel.hidden = false;
    const panelRole = panel.getAttribute("role");
    if ((panelRole === "dialog" || panelRole === "alertdialog") && !panel.hasAttribute("aria-modal")) {
      panel.setAttribute("aria-modal", "false");
    }
    trigger.setAttribute("aria-expanded", "true");
    activePopover = { trigger, panel };
    if (escapeStack) {
      escapeStack.push("popover", () => {
        if (activePopover) {
          closeAllPopovers(true);
          return true;
        }
        return false;
      });
    }
    clampPopoverPosition(panel);
    revealAutoHideChrome();
    onAction({ type: "overlayChange", open: true });
  }

  function openSettingsPopover() {
    const isMob = window.innerWidth < 900;
    const trig = document.getElementById(isMob ? "mobileLayersBtn" : "layersBtn") || document.getElementById("layersBtn");
    const panel = document.getElementById("layersPopover");
    if (trig && panel) openPopover(trig, panel);
  }

  for (const { trigger, panel } of popoverPairs) {
    trigger.setAttribute("aria-expanded", "false");
    trigger.setAttribute("aria-controls", panel.id);
    if (panel.getAttribute("role") === "dialog") {
      trigger.setAttribute("aria-haspopup", "dialog");
    }
    trigger.addEventListener("click", (e) => {
      e.stopPropagation();
      if (e.detail > 0) trigger.blur();
      openPopover(trigger, panel);
    });
    // APG non-modal popover focusout: dismiss only when focus moves to a real element outside {trigger, panel}.
    // relatedTarget === null happens on scrollbar drags/window blur and must not self-dismiss.
    panel.addEventListener("focusout", (e) => {
      if (!activePopover || activePopover.panel !== panel) return;
      const next = e.relatedTarget;
      if (!next) return;
      if (typeof Node !== "undefined" && next instanceof Node) {
        if (panel.contains(next) || trigger.contains(next)) return;
      }
      closeAllPopovers(false);
    });
  }

  if (modeCustomizeBtn) {
    modeCustomizeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (e.detail > 0) modeCustomizeBtn.blur();
      openSettingsPopover();
    });
  }

  // Single capture-phase outside-click isolator: dismissing an open popover
  // consumes primary-button pointerdown and its trailing click so it never
  // shoots, selects a follow target, switches 2.5D->2D via PiP, or clicks through.
  let suppressPointerId = null;
  const clearOutsideSuppress = () => { suppressPointerId = null; };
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
      suppressPointerId = e.button === 0 ? (e.pointerId ?? "primary") : null;
      e.preventDefault();
      e.stopPropagation();
    },
    true
  );
  window.addEventListener("pointercancel", clearOutsideSuppress, true);
  window.addEventListener("contextmenu", clearOutsideSuppress, true);
  window.addEventListener("pointerup", () => {
    if (suppressPointerId !== null) setTimeout(clearOutsideSuppress, 80);
  }, true);
  window.addEventListener(
    "click",
    (e) => {
      if (suppressPointerId === null) return;
      if (e.pointerId !== undefined && suppressPointerId !== "primary" && e.pointerId !== suppressPointerId) {
        clearOutsideSuppress();
        return;
      }
      clearOutsideSuppress();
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
    revealAutoHideChrome();
    dialogReturnFocus = invoker || document.activeElement;
    try {
      helpDialog.showModal();
    } catch (_) {
      helpDialog.setAttribute("open", "");
    }
    if (escapeStack) {
      escapeStack.push("helpDialog", () => {
        if (helpDialog && helpDialog.open) {
          helpDialog.close();
          return true;
        }
        return false;
      });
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
      if (escapeStack) escapeStack.remove("helpDialog");
      onAction({ type: "overlayChange", open: hasOpenOverlay() });
      scheduleAutoHideCheck();
      const target = dialogReturnFocus;
      dialogReturnFocus = null;
      if (target && typeof HTMLElement !== "undefined" && target instanceof HTMLElement && target.isConnected) {
        try { target.focus(); } catch (_) {}
      }
    });
  }

  // Fullscreen API controller (gracefully hidden when unsupported, e.g. iOS Safari)
  const fullscreenSupported = Boolean(
    document.fullscreenEnabled &&
    typeof root.requestFullscreen === "function"
  );
  if (!fullscreenSupported) {
    if (fullscreenBtn) fullscreenBtn.hidden = true;
    if (settingsFullscreenBtn) settingsFullscreenBtn.hidden = true;
  }

  function isFullscreen() {
    return Boolean(document.fullscreenElement);
  }

  function syncFullscreenUi() {
    const fs = isFullscreen();
    root.classList.toggle("is-fullscreen", fs);
    if (fullscreenBtn) {
      fullscreenBtn.classList.toggle("active", fs);
      fullscreenBtn.setAttribute("aria-pressed", String(fs));
    }
    if (settingsFullscreenBtn) {
      settingsFullscreenBtn.classList.toggle("on", fs);
      settingsFullscreenBtn.setAttribute("aria-pressed", String(fs));
      const st = settingsFullscreenBtn.querySelector("[data-state]");
      if (st) st.textContent = fs ? "ON" : "OFF";
    }
    updateAutoHideEligibility();
    onAction({ type: "fullscreenChange", fullscreen: fs });
  }

  async function toggleFullscreen() {
    if (!fullscreenSupported) return false;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await root.requestFullscreen();
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  if (fullscreenBtn && fullscreenSupported) {
    fullscreenBtn.addEventListener("click", (e) => {
      if (e.detail > 0) fullscreenBtn.blur();
      toggleFullscreen();
    });
  }
  if (settingsFullscreenBtn && fullscreenSupported) {
    settingsFullscreenBtn.addEventListener("click", (e) => {
      if (e.detail > 0) settingsFullscreenBtn.blur();
      toggleFullscreen();
    });
  }
  document.addEventListener("fullscreenchange", syncFullscreenUi);

  // Cinema & Fullscreen Auto-Hide Chrome Controller
  let cinemaActive = false;
  let autoHideInFullscreen = false;
  let autoHideTimer = null;
  let pointerOnChromeBar = false;

  function isAutoHideEnabled() {
    return cinemaActive || (isFullscreen() && autoHideInFullscreen);
  }

  function revealAutoHideChrome() {
    root.classList.remove("chrome-hidden");
    if (autoHideTimer !== null) {
      clearTimeout(autoHideTimer);
      autoHideTimer = null;
    }
  }

  function scheduleAutoHideCheck() {
    if (autoHideTimer !== null) {
      clearTimeout(autoHideTimer);
      autoHideTimer = null;
    }
    if (!isAutoHideEnabled() || testMode) {
      root.classList.remove("chrome-hidden");
      return;
    }
    if (hasOpenOverlay() || pointerOnChromeBar) {
      root.classList.remove("chrome-hidden");
      return;
    }
    autoHideTimer = setTimeout(() => {
      autoHideTimer = null;
      if (isAutoHideEnabled() && !hasOpenOverlay() && !pointerOnChromeBar) {
        root.classList.add("chrome-hidden");
      }
    }, 1600);
  }

  function updateAutoHideEligibility() {
    const enabled = isAutoHideEnabled();
    root.classList.toggle("chrome-autohide", enabled);
    if (!enabled) {
      revealAutoHideChrome();
    } else {
      scheduleAutoHideCheck();
    }
    if (cinemaExitPill) {
      cinemaExitPill.hidden = !cinemaActive;
    }
  }

  const topbarEl = document.querySelector(".topbar");
  const replayBarEl = document.getElementById("replayBar");
  for (const bar of [topbarEl, replayBarEl]) {
    if (!bar) continue;
    bar.addEventListener("pointerenter", () => {
      pointerOnChromeBar = true;
      if (isAutoHideEnabled()) revealAutoHideChrome();
    });
    bar.addEventListener("pointerleave", () => {
      pointerOnChromeBar = false;
      if (isAutoHideEnabled()) scheduleAutoHideCheck();
    });
  }

  window.addEventListener(
    "pointermove",
    (e) => {
      if (!isAutoHideEnabled()) return;
      const vh = window.innerHeight || 900;
      if (e.clientY <= 56 || e.clientY >= vh - 64) {
        revealAutoHideChrome();
      } else if (!root.classList.contains("chrome-hidden")) {
        scheduleAutoHideCheck();
      }
    },
    { passive: true }
  );

  if (cinemaExitPill) {
    cinemaExitPill.addEventListener("click", (e) => {
      if (e.detail > 0) cinemaExitPill.blur();
      onAction({ type: "exitCinema" });
    });
  }

  // Stage-width ResizeObserver for HUD auto-density (< 1120px -> compact)
  let requestedDensity = "auto";
  let effectiveDensity = "standard";

  function syncHudDensity() {
    const stageW = arenaStage ? arenaStage.getBoundingClientRect().width : window.innerWidth;
    const next = computeEffectiveDensity(requestedDensity, stageW);
    if (next !== effectiveDensity || root.dataset.hudDensity !== next) {
      effectiveDensity = next;
      root.dataset.hudDensity = next;
      onAction({ type: "densityChange", density: next, stageWidth: stageW });
    }
  }

  if (typeof ResizeObserver === "function" && arenaStage) {
    const stageRo = new ResizeObserver(() => syncHudDensity());
    stageRo.observe(arenaStage);
  }
  if (typeof ResizeObserver === "function") {
    const barRo = new ResizeObserver(() => syncTopbarBottom());
    if (topbarNode) barRo.observe(topbarNode);
    if (introBarNode) barRo.observe(introBarNode);
  }
  if (typeof MutationObserver === "function" && introBarNode) {
    const introMo = new MutationObserver(() => syncTopbarBottom());
    introMo.observe(introBarNode, { attributes: true, attributeFilter: ["hidden", "style", "class"] });
  }
  window.addEventListener("resize", syncHudDensity, { passive: true });
  window.addEventListener("resize", syncTopbarBottom, { passive: true });
  syncTopbarBottom();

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
    syncHudDensity();
    syncDrawerModalState();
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
  syncHudDensity();
  syncFullscreenUi();

  // Dynamically keep mobile sheet & backdrop flush above #replayBar + #mobileActionBar + viewport safe-area padding
  const mobReplayBarEl = document.getElementById("replayBar");
  const mobActionBarEl = document.getElementById("mobileActionBar");
  function syncMobBarHeight() {
    if (!root || !root.style) return;
    if (!mobReplayBarEl || window.innerWidth >= 900 || typeof mobReplayBarEl.getBoundingClientRect !== "function") {
      if (typeof root.style.removeProperty === "function") root.style.removeProperty("--ts-mob-bar-h");
      return;
    }
    const r = mobReplayBarEl.getBoundingClientRect();
    let fromBottom = 0;
    if (typeof window.innerHeight === "number" && window.innerHeight > 0 && r.top > 0) {
      fromBottom = Math.ceil(window.innerHeight - r.top) + 6;
    } else if (mobActionBarEl && typeof mobActionBarEl.getBoundingClientRect === "function") {
      const ar = mobActionBarEl.getBoundingClientRect();
      if (typeof window.innerHeight === "number" && window.innerHeight > 0 && ar.top > 0) {
        fromBottom = Math.ceil(window.innerHeight - ar.top) + 6;
      }
    }
    if (fromBottom <= 0) fromBottom = Math.ceil(r.height) + 62;
    if (fromBottom > 0 && typeof root.style.setProperty === "function") {
      root.style.setProperty("--ts-mob-bar-h", `${fromBottom}px`);
    }
  }
  syncMobBarHeight();
  if (typeof ResizeObserver === "function") {
    const mobRo = new ResizeObserver(syncMobBarHeight);
    if (mobReplayBarEl) mobRo.observe(mobReplayBarEl);
    if (mobActionBarEl) mobRo.observe(mobActionBarEl);
  }
  // Auto-close mobile sheet whenever a bottom-bar action/popover button is clicked
  for (const bid of ["mobileViewBtn", "mobileAudioBtn", "mobileLayersBtn", "mobileFowBtn", "mobileMatchBtn"]) {
    const bEl = document.getElementById(bid);
    if (bEl) {
      bEl.addEventListener("click", () => {
        if (window.innerWidth < 900 && drawerOpen) {
          setDrawerOpen(false, { userAction: true });
        }
      }, true);
    }
  }
  // Auto-collapse drawer when crossing down into mobile (< 900px) so the Bottom Sheet starts closed
  let prevWasMobile = window.innerWidth < 900;
  function handleViewportMobileCross() {
    const isNowMobile = window.innerWidth < 900;
    syncMobBarHeight();
    if (!isNowMobile) {
      syncDrawerModalState();
    }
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
    if (escapeStack && escapeStack.runTop()) {
      return true;
    }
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
    if (roundEndCardWrap && !roundEndCardWrap.hidden) {
      onAction({ type: "dismissRoundCard" });
      return true;
    }
    return false;
  }

  function sync(snapshot = {}) {
    if (snapshot.displayMode) {
      const dm = snapshot.displayMode;
      root.dataset.uiMode = dm;
      const meta = DISPLAY_MODE_META[dm] || DISPLAY_MODE_META.custom;
      const modeLabel = document.getElementById("modeLabel");
      const modeBtn = document.getElementById("modeBtn");
      const settingsCustomBadge = document.getElementById("settingsCustomBadge");
      if (modeLabel) modeLabel.textContent = meta.shortLabel;
      if (modeBtn) {
        modeBtn.classList.toggle("is-custom", dm === "custom");
        modeBtn.classList.toggle("is-focus", dm === "focus");
        modeBtn.classList.toggle("is-cinema", dm === "cinema");
      }
      if (settingsCustomBadge) {
        settingsCustomBadge.hidden = dm !== "custom";
      }
      document.querySelectorAll(".mode-opt[data-ui-mode]").forEach((btn) => {
        const active = btn.dataset.uiMode === dm;
        btn.classList.toggle("active", active);
        if (btn.getAttribute("role") === "menuitemradio") {
          btn.setAttribute("aria-checked", String(active));
        } else {
          btn.setAttribute("aria-pressed", String(active));
        }
      });
      cinemaActive = dm === "cinema";
      if (typeof snapshot.autoHideChrome === "boolean") {
        autoHideInFullscreen = snapshot.autoHideChrome;
      }
      updateAutoHideEligibility();
    } else if (typeof snapshot.autoHideChrome === "boolean") {
      autoHideInFullscreen = snapshot.autoHideChrome;
      updateAutoHideEligibility();
    }

    if (typeof snapshot.hudDensity === "string") {
      requestedDensity = snapshot.hudDensity;
      syncHudDensity();
    }

    const layersBtn = document.getElementById("layersBtn");
    if (layersBtn && snapshot.displayMode) {
      layersBtn.classList.toggle("has-custom", snapshot.displayMode === "custom");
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
    hasOpenPopover: () => Boolean(activePopover),
    focusFirstPopoverItem,
    openHelp,
    openSettingsPopover,
    toggleFullscreen,
    isFullscreen,
    isFullscreenSupported: () => fullscreenSupported,
    getEffectiveDensity: () => effectiveDensity,
    toggleDrawer,
    setDrawerOpen,
    isDrawerOpen: () => drawerOpen,
    setTab,
    getActiveTab: () => activeTab,
    closeAllPopovers,
    getUiPrefs,
    getStorageSnapshots,
    saveUiPrefs,
    clearUiPrefs,
  };
}
