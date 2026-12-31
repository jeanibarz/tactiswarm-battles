// Minimal shared keyboard chord-guard & Home-precedence helper (Wave 1 seed).
// Extended in Wave 2 with the full LIFO Escape stack and popover focus-return.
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

  window.TactiSwarmChordGuard = {
    isEditableTarget,
    isInteractiveActivationTarget,
    shouldIgnoreSingleKey,
    canRunPlaybackChord,
    homeTargetAction,
  };
})();
