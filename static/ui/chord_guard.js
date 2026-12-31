// Shared keyboard chord-guard, Home-precedence helper, and LIFO Escape stack.
(() => {
  "use strict";

  function isEditableTarget(el) {
    if (!el || typeof el !== "object") return false;
    const tag = String(el.tagName || "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    if (el.isContentEditable === true) return true;
    if (typeof el.closest === "function" && el.closest('[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"], [role="combobox"]')) {
      return true;
    }
    return false;
  }

  function isInteractiveActivationTarget(el) {
    if (!el || typeof el !== "object") return false;
    const tag = String(el.tagName || "").toUpperCase();
    if (tag === "BUTTON" || tag === "A" || tag === "SUMMARY") return true;
    if (typeof el.getAttribute === "function") {
      const role = el.getAttribute("role");
      if (role === "button" || role === "link" || role === "menuitem" || role === "tab" || role === "option" || role === "checkbox" || role === "switch" || role === "radio") return true;
    }
    return false;
  }

  // Returns true when a single-key spectator shortcut should be ignored.
  function shouldIgnoreSingleKey(event, opts = {}) {
    if (!event) return true;
    if (event.ctrlKey || event.metaKey) return true;
    if (event.altKey && !opts.allowAlt) return true;
    const target = event.target || (typeof document !== "undefined" ? document.activeElement : null);
    if (isEditableTarget(target)) return true;
    const key = event.key;
    if ((key === " " || key === "Enter") && isInteractiveActivationTarget(target)) {
      return true;
    }
    return false;
  }

  function canRunPlaybackChord(durationSeconds) {
    return Number.isFinite(durationSeconds) && durationSeconds > 0;
  }

  function homeTargetAction(state = {}) {
    if (state.sliderFocused) return "seek-start";
    if (state.popoverOpen) return "focus-first";
    return "reset-camera";
  }

  function focusFirstPopoverItem(panel) {
    if (!panel || typeof panel.querySelectorAll !== "function") return false;
    const candidates = panel.querySelectorAll(
      'button:not([disabled]):not([hidden]), a[href]:not([hidden]), input:not([disabled]):not([hidden]), select:not([disabled]):not([hidden]), [tabindex]:not([tabindex="-1"]):not([hidden])'
    );
    for (const el of candidates) {
      if (typeof el.getClientRects === "function" && el.getClientRects().length === 0) continue;
      if (typeof el.focus !== "function") continue;
      try {
        el.focus();
        return true;
      } catch (_) {
        return false;
      }
    }
    return false;
  }

  function createEscapeStack() {
    const entries = [];
    return {
      push(id, handler) {
        if (!id || typeof handler !== "function") return;
        const idx = entries.findIndex((e) => e.id === id);
        if (idx >= 0) entries.splice(idx, 1);
        entries.push({ id, handler });
      },
      remove(id) {
        const idx = entries.findIndex((e) => e.id === id);
        if (idx >= 0) entries.splice(idx, 1);
      },
      runTop(event) {
        for (let i = entries.length - 1; i >= 0; i--) {
          if (entries[i].handler(event)) return true;
        }
        return false;
      },
      size() {
        return entries.length;
      },
    };
  }

  window.TactiSwarmChordGuard = {
    isEditableTarget,
    isInteractiveActivationTarget,
    shouldIgnoreSingleKey,
    canRunPlaybackChord,
    homeTargetAction,
    focusFirstPopoverItem,
    createEscapeStack,
  };
})();
