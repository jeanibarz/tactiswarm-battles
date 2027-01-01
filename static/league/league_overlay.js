// League overlay for the public replay viewer (index.html on the static site).
//
// When battles/manifest.json carries a `league` season, this script:
//   - names each battle by its place in the season in the header ("Matchday 3 · Hivemind
//     vs Bunker · Round 2") and links to the season hub (league.html);
//   - remembers which battles the visitor watched to the end (league_common.js);
//   - after the last round of a filmed match, holds the next battle back and shows the
//     match result, the table position, the other results of that matchday and the next
//     match, then moves on after a short countdown (or when the visitor chooses).
// Without a league section it does nothing, so the viewer works as before.
(() => {
  "use strict";
  const COUNTDOWN_S = 8;
  const PLAY_LEAD_S = 3;
  const END_HOLD_MS = 2800;
  const END_HOLD_AFTER_REPLAY_MS = 750;
  const END_HOLD_TOP_PLAY_MS = 3200;
  const IR_DEFER_POLL_MS = 120;
  const FOCUS = "#f59e0b";

  const css = `
  .lg-link{display:inline-flex;align-items:center;gap:6px;margin-left:0;height:28px;padding:0 8px;border-radius:8px;
    border:1px solid rgba(148,163,184,.35);color:#e2e8f0;text-decoration:none;font:700 11px/1 Inter,system-ui,sans-serif;
    white-space:nowrap;flex-shrink:0;box-sizing:border-box}
  .lg-link:hover{border-color:#38bdf8;color:#7dd3fc}
  .lg-link:focus-visible,.lg-card button:focus-visible,.lg-card a:focus-visible{outline:3px solid #e2e8f0;outline-offset:2px}
  @media (max-width:899px){.topbar .lg-link{display:none}}
  .lg-banner-row{margin:6px 0 2px;font-size:12px;line-height:1.45;color:#cbd5e1}
  .lg-banner-row a{color:#7dd3fc;font-weight:600;text-decoration:underline;text-underline-offset:2px;white-space:nowrap}
  .lg-banner-row a:hover{color:#bae6fd}
  .lg-banner-row a:focus-visible{outline:2px solid #e2e8f0;outline-offset:2px;border-radius:3px}
  .lg-model-chips{display:flex;flex-wrap:wrap;gap:3px;margin-top:2px}
  .lg-model-summary{display:flex;flex-wrap:wrap;align-items:center;gap:4px;margin-top:2px}
  .lg-elo-badge{display:inline-flex;align-items:center;font:700 11px/1.2 'JetBrains Mono',ui-monospace,monospace;color:#fde68a;background:#2b210b;border:1px solid rgba(245,158,11,.45);border-radius:4px;padding:1px 5px;white-space:nowrap}
  .lg-model-pill{display:inline-flex;align-items:center;font:600 11px/1.2 'JetBrains Mono',ui-monospace,monospace;color:#bae6fd;background:#0d2236;border:1px solid rgba(56,189,248,.35);border-radius:4px;padding:1px 5px;overflow-wrap:anywhere}
  .lg-spec-chip{display:inline-flex;align-items:center;font:600 11px/1.2 'JetBrains Mono',ui-monospace,monospace;color:#cbd5e1;background:#111a2b;border:1px solid #1c2a42;border-radius:4px;padding:1px 4px;white-space:nowrap}
  .lg-veil{position:fixed;inset:0;z-index:var(--z-modal, 90);display:flex;align-items:center;justify-content:center;
    background:rgba(4,8,14,.62);padding:16px;box-sizing:border-box}
  .lg-card{width:min(560px,100%);max-height:calc(100dvh - 32px);overflow:auto;box-sizing:border-box;
    background:#0c121e;color:#e2e8f0;border:1px solid #2e4568;border-radius:16px;padding:18px 20px;
    font:14px/1.45 Inter,system-ui,sans-serif;box-shadow:0 24px 60px rgba(0,0,0,.5);display:flex;flex-direction:column;gap:10px;
    scrollbar-width:thin;scrollbar-color:#2e4568 transparent}
  .lg-card::-webkit-scrollbar{width:6px}
  .lg-card::-webkit-scrollbar-thumb{background:#2e4568;border-radius:999px}
  .lg-card::-webkit-scrollbar-track{background:transparent}
  .lg-kicker{font:700 11px/1.2 'JetBrains Mono',ui-monospace,monospace;letter-spacing:.1em;color:#8ca0bc;text-transform:uppercase}
  .lg-score{display:grid;grid-template-columns:minmax(0,1fr) auto minmax(0,1fr);align-items:center;gap:12px}
  .lg-score .t{font-size:20px;font-weight:800;overflow-wrap:break-word;min-width:0}
  @media (max-width:480px){.lg-score .t{font-size:16px}.lg-score .n{font-size:26px}}
  .lg-score .t.r{text-align:right}
  .lg-score .n{font:800 32px/1 'JetBrains Mono',ui-monospace,monospace}
  .lg-headline{font-size:17px;font-weight:800}
  .lg-facts{display:flex;flex-wrap:wrap;gap:6px}
  .lg-fact{background:#111a2b;border:1px solid #1c2a42;border-radius:10px;padding:6px 10px;font-size:13px}
  .lg-fact b{font-family:'JetBrains Mono',ui-monospace,monospace}
  .lg-delta-pos{color:#34d399;font-weight:700}
  .lg-delta-neg{color:#fb7185;font-weight:700}
  .lg-list{margin:0;padding:0;list-style:none;border-top:1px solid #1c2a42}
  .lg-list li{display:flex;justify-content:space-between;gap:10px;padding:5px 0;border-bottom:1px solid #1c2a42;font-size:13px}
  .lg-next{background:#111a2b;border:1px solid #38bdf8;border-radius:12px;padding:10px 12px}
  .lg-actions{display:flex;flex-wrap:wrap;gap:8px}
  .lg-actions button,.lg-actions a{font:700 13px/1 Inter,system-ui,sans-serif;padding:10px 13px;border-radius:10px;cursor:pointer;text-decoration:none;white-space:nowrap}
  .lg-primary{background:#38bdf8;color:#06111c;border:0}
  .lg-secondary{background:transparent;color:#e2e8f0;border:1px solid #2e4568}
  .lg-picks{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:10px}
  .lg-pick{font:700 13px/1.2 Inter,system-ui,sans-serif;padding:9px 12px;border-radius:10px;cursor:pointer;max-width:100%;
    white-space:normal;text-align:left;background:#0c121e;color:#e2e8f0;border:1px solid #2e4568}
  .lg-pick:hover{border-color:#38bdf8}
  .lg-pick[aria-pressed=true]{border-color:#38bdf8;background:#0d2a3d;box-shadow:inset 0 0 0 1px #38bdf8}
  .lg-pick[aria-pressed=true]::before{content:"✓ "}
  .lg-flair{font:800 12px/1.2 'JetBrains Mono',ui-monospace,monospace;color:#06111c;background:#f59e0b;border-radius:6px;padding:4px 8px}
  .lg-verdict{align-self:flex-start;font:800 13px/1.2 'JetBrains Mono',ui-monospace,monospace;border-radius:8px;padding:6px 10px}
  .lg-verdict.fav{background:#0f2e24;color:#34d399}.lg-verdict.upset{background:#3b2a0b;color:#f59e0b}.lg-verdict.miss{background:#3a1520;color:#fda4af}
  .lg-pickem-summary{display:flex;flex-wrap:wrap;align-items:center;gap:8px 10px;background:#111a2b;border:1px solid #1c2a42;
    border-radius:10px;padding:8px 12px;font-size:13px}
  .lg-pickem-stat{font:700 12.5px/1.2 'JetBrains Mono',ui-monospace,monospace;color:#e2e8f0;flex:1 1 auto;min-width:0}
  .lg-copy-btn{font:700 12px/1 Inter,system-ui,sans-serif;padding:7px 10px;border-radius:8px;background:transparent;
    color:#7dd3fc;border:1px solid #2e4568;cursor:pointer;white-space:nowrap}
  .lg-copy-btn:hover{border-color:#38bdf8;color:#bae6fd}
  .lg-copy-status{font:600 12px/1.2 Inter,system-ui,sans-serif;color:#8ca0bc}
  .lg-toast{position:fixed;left:50%;top:calc(var(--topbar-bottom, 94px) + 12px);transform:translateX(-50%);z-index:var(--z-toast, 100);background:#0c121e;color:#e2e8f0;
    border:1px solid #2e4568;border-radius:10px;padding:8px 14px;font:600 13px/1.4 Inter,system-ui,sans-serif;
    box-shadow:0 10px 30px rgba(0,0,0,.4);pointer-events:none;max-width:calc(100vw - 32px)}
  .lg-topplay-pill{position:fixed;left:14px;bottom:64px;z-index:var(--z-banner, 20);display:inline-flex;align-items:center;
    gap:8px;padding:5px 10px 5px 12px;border-radius:999px;background:rgba(12,18,30,.92);color:#f8fafc;
    border:1px solid rgba(245,158,11,.75);font:800 11px/1 'JetBrains Mono',ui-monospace,monospace;letter-spacing:.08em;
    text-transform:uppercase;box-shadow:0 8px 24px rgba(0,0,0,.45);backdrop-filter:blur(6px);pointer-events:auto;max-width:calc(100vw - 24px)}
  .lg-topplay-pill .lg-tp-dot{width:7px;height:7px;border-radius:50%;background:#f59e0b;flex-shrink:0}
  .lg-topplay-pill button{background:transparent;border:0;color:#94a3b8;font:700 13px/1 Inter,system-ui,sans-serif;cursor:pointer;
    padding:2px 4px;border-radius:999px}
  .lg-topplay-pill button:hover{color:#f8fafc;background:rgba(148,163,184,.2)}
  .lg-topplay-pill button:focus-visible{outline:2px solid #e2e8f0;outline-offset:1px}
  .lg-follow-bar{display:flex;flex-direction:column;gap:4px;margin:4px 0 2px;font-size:11px;color:#cbd5e1}
  .lg-follow-row{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
  .lg-follow-lbl{font:700 11px/1 'JetBrains Mono',ui-monospace,monospace;text-transform:uppercase;letter-spacing:.06em;color:#9eb1cc}
  .lg-follow-select{min-height:26px;max-width:150px;padding:2px 6px;border-radius:6px;border:1px solid #2e4568;background:#0a101b;color:#e2e8f0;font:600 11px/1.2 Inter,system-ui,sans-serif;cursor:pointer}
  .lg-follow-select:hover{border-color:#38bdf8}
  .lg-follow-select:focus-visible,.lg-follow-action:focus-visible{outline:2px solid #e2e8f0;outline-offset:2px}
  .lg-follow-action{min-height:26px;padding:2px 8px;border-radius:6px;border:1px solid rgba(245,158,11,.55);background:rgba(245,158,11,.14);color:#fde68a;font:700 11px/1.1 Inter,system-ui,sans-serif;cursor:pointer;white-space:nowrap}
  .lg-follow-action:hover{background:rgba(245,158,11,.26)}
  .lg-follow-note{font-size:11px;color:#fde68a;line-height:1.35}
  .lg-side-followed{position:relative;border-bottom-color:#f59e0b;box-shadow:inset 0 -2.5px 0 #f59e0b;background-image:linear-gradient(to top,rgba(245,158,11,.16),transparent 62%)}
  @media (max-width:899px){.lg-topplay-pill{left:50%;bottom:108px;transform:translateX(-50%)}.lg-follow-select,.lg-follow-action{min-height:44px}}
  `;

  let idx = null;
  let card = null;
  let countdown = null;
  let toastTimer = null;
  let pendingCardTimer = null;
  let pendingCardPos = null;
  let topPlayPill = null;
  let activeTopPlay = null;
  let endedFromTopPlay = false;

  function isOpenedAtTopPlay() {
    if (endedFromTopPlay) return true;
    const sc = window.TactiSwarmShowcase;
    return Boolean(sc && typeof sc.activeTopPlay === "function" && sc.activeTopPlay());
  }

  const L = () => window.TactiSwarmLeague;
  const name = (id) => (idx.teams.get(id) || { name: id }).name;
  const currentFollow = () => {
    const sc = window.TactiSwarmShowcase;
    if (sc && typeof sc.followedTeam === "function") return sc.followedTeam();
    return idx && L() && typeof L().resolveFollowedTeam === "function" ? L().resolveFollowedTeam(idx) : null;
  };
  const leagueHref = (href) => (L() && typeof L().withTeamParam === "function" ? L().withTeamParam(href, currentFollow()) : href);
  const seasonHref = () => leagueHref("league.html");
  const refreshLeagueLinks = () => {
    if (typeof document === "undefined") return;
    document.querySelectorAll('a[data-lg-season-link="1"]').forEach((a) => {
      const base = a.getAttribute("data-lg-base-href") || "league.html";
      a.setAttribute("href", leagueHref(base));
    });
  };
  const isByRoundUrl = () => {
    try {
      const q = new URLSearchParams(window.location.search);
      return !q.has("battle") && q.has("match");
    } catch (_err) {
      return false;
    }
  };
  const currentFollowRev = () => (idx && L() ? L().revealed(idx, L().loadProgress(idx.league)) : null);
  const stripFollowPrefix = (title) => String(title || "").replace(/^Following .+?\s+—\s+/, "");
  const clearFollowSideBadges = () => {
    if (typeof document === "undefined") return;
    for (const id of ["blueTeamBlock", "redTeamBlock"]) {
      const blk = document.getElementById(id);
      if (!blk) continue;
      blk.classList.remove("lg-side-followed");
      if (blk.dataset && blk.dataset.lgFollowed) {
        blk.title = stripFollowPrefix(blk.title);
        delete blk.dataset.lgFollowed;
      }
    }
  };
  const updateFollowSideBadge = (defId, atkId) => {
    clearFollowSideBadges();
    const followed = currentFollow();
    if (!followed || typeof document === "undefined") return;
    const apply = (blockId, label) => {
      const blk = document.getElementById(blockId);
      if (!blk) return;
      blk.classList.add("lg-side-followed");
      if (blk.dataset) blk.dataset.lgFollowed = followed;
      blk.title = `Following ${label} — ${stripFollowPrefix(blk.title) || "click for team & model info"}`;
    };
    if (defId === followed) apply("blueTeamBlock", name(defId));
    if (atkId === followed) apply("redTeamBlock", name(atkId));
  };
  const updateFollowBar = (battleIdx) => {
    if (typeof document === "undefined" || !idx) return;
    const bar = document.querySelector("#replayShimBanner .lg-follow-bar");
    if (!bar) return;
    const followed = currentFollow();
    const sel = bar.querySelector("[data-lg-follow-select]");
    if (sel && sel.value !== (followed || "")) sel.value = followed || "";
    const topActions = bar.querySelector("[data-lg-follow-top-actions]");
    if (topActions) topActions.textContent = "";
    const extra = bar.querySelector("[data-lg-follow-extra]");
    if (!extra) return;
    extra.textContent = "";
    extra.hidden = true;
    if (!followed) return;
    const rev = currentFollowRev();
    const byRound = isByRoundUrl();
    const battles = L().teamBattles(idx, followed, rev);
    const tName = name(followed);
    const onTeam = Number.isInteger(battleIdx) && battles.includes(battleIdx);
    const allBtn = el("button", { type: "button", class: "lg-follow-action", "data-lg-follow-clear": "1" }, "All");
    allBtn.addEventListener("click", () => {
      if (window.TactiSwarmShowcase && typeof window.TactiSwarmShowcase.setFollowedTeam === "function") {
        window.TactiSwarmShowcase.setFollowedTeam(null);
      }
    });
    if (topActions) topActions.append(allBtn);
    extra.hidden = false;
    if (battles.length === 0) {
      extra.append(el("span", { class: "lg-follow-note" }, `No filmed matches for ${tName} in this export.`));
      return;
    }
    if (!onTeam) {
      const curEntry = Number.isInteger(battleIdx) ? idx.battleOf.get(battleIdx) : null;
      const playingFollowed = Boolean(curEntry && curEntry.match && (curEntry.match.home === followed || curEntry.match.away === followed));
      if (playingFollowed) {
        extra.append(el("span", { class: "lg-follow-note" }, `Following ${tName}`));
        return;
      }
      const jumpBtn = el("button", { type: "button", class: "lg-follow-action", "data-lg-follow-jump": "1" }, `Next ${tName} →`);
      jumpBtn.addEventListener("click", () => {
        const sc = window.TactiSwarmShowcase;
        if (!sc) return;
        const step = L().stepTeamBattle(sc.manifest(), battleIdx, followed, 1, rev);
        if (step.battle !== null && typeof sc.jumpToBattle === "function") {
          sc.jumpToBattle(step.battle, 0).catch(console.error);
        }
      });
      extra.append(
        el("span", { class: "lg-follow-note" }, `Following ${tName} (viewing another battle)`),
        jumpBtn
      );
      return;
    }
    if (byRound) {
      // Spoiler guard: never reveal battle position/total count in ?match=&round= mode.
      extra.append(el("span", { class: "lg-follow-note" }, `Following ${tName}`));
      return;
    }
    const posIdx = battles.indexOf(battleIdx) + 1;
    extra.append(el("span", { class: "lg-follow-note" }, `Following ${tName} · match ${posIdx}/${battles.length}`));
  };
  const DEFAULT_INTRO_FULL = "5v5 tactical shooter · Self-play AI teams";
  const DEFAULT_INTRO_COMPACT = "AI 5v5 shooter";

  function introSubtitleForTeams(defTeam, atkTeam) {
    const k1 = defTeam && defTeam.kind === "scripted" ? "scripted" : (defTeam ? "learned" : "");
    const k2 = atkTeam && atkTeam.kind === "scripted" ? "scripted" : (atkTeam ? "learned" : "");
    if (k1 === "learned" && k2 === "learned") return "5v5 tactical shooter · Self-taught AI vs self-taught AI";
    if (k1 === "scripted" && k2 === "scripted") return "5v5 tactical shooter · Hand-coded bots";
    if (k1 && k2) return "5v5 tactical shooter · Self-taught AI vs hand-coded bots";
    return DEFAULT_INTRO_FULL;
  }
  const DEFAULT_SHIM_META_LEAD = "5v5 tactical shooter played by self-play AI teams, replayed in your browser.\n            ";

  function isExhibition(meta) {
    return Boolean(meta && meta.exhibition === true);
  }

  function exhibitionPresetMeta(meta) {
    const key = meta && typeof meta.preset_key === "string" ? meta.preset_key : "";
    if (key === "swarm_8v8") {
      return {
        shortLabel: "8v8",
        chipLabel: "SWARM 8V8",
        twistDesc: "Eight operators a side · both bomb sites",
      };
    }
    if (key === "ricochet_arena") {
      return {
        shortLabel: "Ricochet",
        chipLabel: "RICOCHET",
        twistDesc: "Bullets bounce once off solid walls",
      };
    }
    if (key === "total_blackout") {
      return {
        shortLabel: "Blackout",
        chipLabel: "TOTAL BLACKOUT",
        twistDesc: "60° flashlight cones · 1.6× footsteps",
      };
    }
    const rawName = meta && typeof meta.preset_name === "string" ? meta.preset_name.trim() : "";
    const rawDesc = meta && typeof meta.preset_desc === "string" ? meta.preset_desc.trim() : "";
    return {
      shortLabel: rawName || "Exhibition",
      chipLabel: (rawName || "EXHIBITION").toUpperCase(),
      twistDesc: rawDesc || "Bonus rule-twist round",
    };
  }

  function exhibitionPositions(manifest) {
    const battles = manifest && Array.isArray(manifest.battles) ? manifest.battles : [];
    const out = [];
    for (let i = 0; i < battles.length; i++) {
      if (isExhibition(battles[i])) out.push(i);
    }
    return out;
  }

  function setShimHeadPrefix(prefix) {
    const headSpan = document.querySelector("#replayShimBanner .shim-head > span");
    if (!headSpan) return;
    const idxSpan = headSpan.querySelector('[data-k="idx"]');
    if (idxSpan) {
      if (headSpan.firstChild && headSpan.firstChild.nodeType === Node.TEXT_NODE) {
        headSpan.firstChild.nodeValue = prefix;
      } else {
        headSpan.insertBefore(document.createTextNode(prefix), idxSpan);
      }
    } else {
      headSpan.textContent = prefix;
    }
  }

  function setShimMetaLead(text) {
    const metaEl = document.querySelector("#replayShimBanner .shim-meta");
    if (!metaEl) return;
    if (metaEl.firstChild && metaEl.firstChild.nodeType === Node.TEXT_NODE) {
      metaEl.firstChild.nodeValue = text;
    } else {
      metaEl.insertBefore(document.createTextNode(text), metaEl.firstChild || null);
    }
  }

  function setIntroCopy(fullText, compactText) {
    const introBar = document.getElementById("showcaseIntroBar");
    if (!introBar) return;
    const introLinks = document.getElementById("showcaseIntroLinks");
    const fullEl = introBar.querySelector(".sib-full");
    if (fullEl && !(introLinks && introLinks.contains(fullEl))) {
      fullEl.textContent = fullText;
    }
    const compactEl = introBar.querySelector(".sib-compact");
    if (compactEl && !(introLinks && introLinks.contains(compactEl))) {
      compactEl.textContent = compactText;
    }
  }

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === "class") node.className = v;
      else if (k === "style") node.style.cssText = v;
      else node.setAttribute(k, v);
    }
    for (const c of children) {
      if (c == null) continue;
      node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  }

  function scoreBefore(match, roundNo) {
    const s = { [match.home]: 0, [match.away]: 0 };
    for (const r of match.rounds) {
      if (r.n >= roundNo) break;
      if (r.winner in s) s[r.winner] += 1;
    }
    return s;
  }

  function formatTeamModel(team) {
    if (!team) return { model: "", modelPlain: "", modelFull: "", ckpt: "", kind: "learned", attr: null };
    const attr = L() && typeof L().modelAttribution === "function" ? L().modelAttribution(team) : null;
    if (team.kind === "scripted") {
      const bot = String(team.bot || "scripted");
      const full = `Hand-coded bot (${bot})`;
      return {
        model: `Bot · ${bot}`,
        modelPlain: full,
        modelFull: full,
        ckpt: "",
        kind: "scripted",
        attr,
      };
    }
    const lineage = String(team.lineage || "").trim();
    const ckpt = String(team.checkpoint || "").trim();
    const ckptTag = ckpt || lineage || "";
    const plainParts = ["Self-taught AI"];
    const ev = team.eval && typeof team.eval === "object" ? team.eval : null;
    if (ev && Number.isFinite(ev.train_step) && ev.train_step > 0) {
      plainParts.push(ev.train_step >= 1e6 ? `${(ev.train_step / 1e6).toFixed(1)}M steps` : `${ev.train_step} steps`);
    }
    if (ev && Number.isFinite(ev.mean_win_rate_pct)) {
      plainParts.push(`${ev.mean_win_rate_pct.toFixed(1)}% vs bots`);
    }
    if (ev && Number.isFinite(ev.cpu_b5_median_ms)) {
      plainParts.push(`Nano ${ev.cpu_b5_median_ms.toFixed(2)} ms`);
    }
    const fullParts = ckptTag ? [...plainParts, ckptTag] : plainParts;
    return {
      model: "Self-taught AI",
      modelPlain: plainParts.join(" · "),
      modelFull: fullParts.join(" · "),
      ckpt: ckptTag,
      kind: "learned",
      attr,
    };
  }

  function renderSideMetaEl(metaEl, modelInfo, elo, odds) {
    if (!metaEl) return;
    metaEl.textContent = "";
    const attr = modelInfo && modelInfo.attr;
    const eloPart = elo !== null ? `Season Elo ${elo}${odds !== null ? ` (${odds}%)` : ""}` : "";
    if (!attr) {
      metaEl.textContent = [modelInfo.modelPlain, eloPart].filter(Boolean).join(" · ");
      if (modelInfo.ckpt) {
        const det = el("details", { class: "lg-prov-details" },
          el("summary", {}, "Model details & provenance"),
          el("dl", { class: "lg-prov-grid" },
            el("dt", {}, "Checkpoint"),
            el("dd", {}, modelInfo.ckpt)));
        metaEl.append(det);
      }
      return;
    }
    const summary = el("div", { class: "lg-model-summary", title: attr.tooltip || "" });
    summary.append(el("span", { class: "lg-spec-chip" }, attr.kind === "scripted" ? "Hand-coded bot" : "Self-taught AI"));
    if (eloPart) summary.append(el("span", { class: "lg-elo-badge" }, eloPart));
    metaEl.append(summary);

    const grid = el("dl", { class: "lg-prov-grid" });
    const addRow = (k, valNode) => {
      grid.append(el("dt", {}, k), el("dd", {}, valNode));
    };
    addRow("Model", attr.label || "—");
    if (attr.kind !== "scripted") {
      addRow("Lineage", attr.lineage || "—");
      addRow("Eval WR", attr.meanWrPct != null ? `${attr.meanWrPct.toFixed(1)}% (s23)` : "—");
      const botsTxt = attr.vsBots
        ? [
            attr.vsBots.rush != null ? `R ${attr.vsBots.rush.toFixed(1)}%` : null,
            attr.vsBots.hold != null ? `H ${attr.vsBots.hold.toFixed(1)}%` : null,
            attr.vsBots.tactical != null ? `T ${attr.vsBots.tactical.toFixed(1)}%` : null,
          ].filter(Boolean).join(" / ")
        : "";
      addRow("vs Bots", botsTxt || "—");
      addRow("Snag rate", attr.snagRate != null ? L().formatSnagRate(attr.snagRate) : "—");
      addRow(
        "Infer ms",
        attr.nanoMedianMs != null
          ? `${attr.nanoMedianMs.toFixed(2)} ms${attr.nanoP99Ms != null ? ` (p99 ${attr.nanoP99Ms.toFixed(2)})` : ""}`
          : "—"
      );
      addRow("Steps", attr.trainStep != null ? (L().formatSteps(attr.trainStep) || String(attr.trainStep)) : "—");
      addRow("Maps", attr.trainedMaps ? attr.trainedMaps.short : "—");
      if (attr.gitSha) {
        const shaBtn = el("button", { type: "button", class: "lg-copy-sha", "aria-label": `Copy SHA ${attr.gitSha}` }, "Copy SHA");
        shaBtn.addEventListener("click", () => {
          copyPromptTextSafe(attr.gitSha).then((ok) => {
            shaBtn.textContent = ok ? "Copied" : attr.gitSha.slice(0, 8);
            setTimeout(() => { shaBtn.textContent = "Copy SHA"; }, 1800);
          });
        });
        addRow("Git SHA", el("span", { style: "display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap" }, attr.gitSha.slice(0, 8), shaBtn));
      } else {
        addRow("Git SHA", "—");
      }
    } else if (attr.bot) {
      addRow("Bot", attr.bot);
    }
    metaEl.append(
      el("details", { class: "lg-prov-details" },
        el("summary", {}, "Model details & provenance"),
        grid)
    );
  }

  async function copyPromptTextSafe(txt) {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(txt);
        return true;
      }
    } catch (_err) {}
    return false;
  }

  function onBattle(ev) {
    closeCard();
    if (!idx) return;
    const detail = ev.detail || {};
    endedFromTopPlay = false;
    if (detail.topPlay && typeof detail.topPlay.title === "string") {
      showTopPlayPill(detail.topPlay);
    } else if (!detail.topPlay) {
      hideTopPlayPill();
    }
    const meta = detail.meta || null;
    if (isExhibition(meta)) {
      const pm = exhibitionPresetMeta(meta);
      const blueName = String(meta.blue_label || "Blue");
      const redName = String(meta.red_label || "Red");
      const presetName = (typeof meta.preset_name === "string" && meta.preset_name.trim()) || "Chaos Exhibition";
      const mapName = typeof meta.map_name === "string" ? meta.map_name : "";
      setShimHeadPrefix("Exhibition Battle ");
      setShimMetaLead(
        pm.shortLabel === "8v8"
          ? "8v8 Chaos Exhibition played by self-play AI teams, replayed in your browser. "
          : "Chaos Exhibition played by self-play AI teams, replayed in your browser. "
      );
      const btn = document.getElementById("showcaseMatchupBtn");
      if (btn) {
        const span = btn.querySelector("[data-k=matchup]");
        if (span) span.textContent = pm.shortLabel;
        btn.title = `${presetName} — ${blueName} vs ${redName}${mapName ? ` on ${mapName}` : ""}`;
      }
      const row = document.querySelector("#replayShimBanner .lg-banner-row");
      if (row) {
        row.textContent = "";
        row.append(
          `${presetName} — ${pm.twistDesc}${mapName ? `, on ${mapName}` : ""}. Bonus match (outside Season 1). `,
          el("a", { href: leagueHref("league.html#exhibitionSec"), "data-lg-season-link": "1", "data-lg-base-href": "league.html#exhibitionSec" }, "Season"),
          " · ",
          el("a", { href: "rankings.html" }, "AI Ladder"),
          " · ",
          el("a", { href: leagueHref("league.html#train"), "data-lg-season-link": "1", "data-lg-base-href": "league.html#train" }, "Train"),
        );
      }
      clearFollowSideBadges();
      refreshLeagueLinks();
      updateFollowBar(Number.isInteger(detail.battle) ? detail.battle : detail.pos);
      const fullIntro = `${pm.shortLabel === "8v8" ? "8v8 tactical shooter" : presetName} · Chaos Exhibition`;
      const compactIntro = pm.shortLabel === "8v8" ? "AI 8v8 chaos" : `EXH · ${pm.shortLabel}`;
      setIntroCopy(fullIntro, compactIntro);
      const identityDetail = {
        source: "exhibition",
        blue: {
          name: blueName,
          role: "CT",
          model: "",
          modelFull: "",
          kind: "exhibition",
          elo: null,
          winOddsPct: null,
          seriesScore: null,
        },
        red: {
          name: redName,
          role: "T",
          model: "",
          modelFull: "",
          kind: "exhibition",
          elo: null,
          winOddsPct: null,
          seriesScore: null,
        },
        league: null,
        exhibition: {
          preset_id: meta.preset_id != null ? meta.preset_id : null,
          preset_key: meta.preset_key || null,
          preset_name: presetName,
          shortLabel: pm.shortLabel,
          chipLabel: pm.chipLabel,
        },
      };
      window.__tactiswarmTeamIdentity = identityDetail;
      window.dispatchEvent(new CustomEvent("tactiswarm:team-identity", { detail: identityDetail }));
      return;
    }
    const pointer = meta && meta.league;
    setShimHeadPrefix("Recorded AI Battle ");
    setShimMetaLead(DEFAULT_SHIM_META_LEAD);
    setIntroCopy(DEFAULT_INTRO_FULL, DEFAULT_INTRO_COMPACT);
    if (!pointer) {
      const row = document.querySelector("#replayShimBanner .lg-banner-row");
      if (row) row.textContent = "";
      clearFollowSideBadges();
      refreshLeagueLinks();
      updateFollowBar(Number.isInteger(detail.battle) ? detail.battle : detail.pos);
      return;
    }
    const match = idx.matches.get(pointer.match);
    if (!match) return;
    const s = scoreBefore(match, pointer.round);
    const round = Array.isArray(match.rounds) ? match.rounds[pointer.round - 1] : null;
    const label = `${L().stageLabel(match)} · ${name(match.home)} ${s[match.home]}–${s[match.away]} ${name(match.away)} · Round ${pointer.round}`;
    const shortStage = match.stage === "regular" ? `MD${match.matchday}` : L().stageLabel(match);
    const shortLabel = `${shortStage} · ${s[match.home]}–${s[match.away]}`;
    const btn = document.getElementById("showcaseMatchupBtn");
    if (btn) {
      const span = btn.querySelector("[data-k=matchup]");
      if (span) span.textContent = shortLabel;
      btn.title = `${label} on ${match.map_name} — click for battle info`;
    }
    let byRound = false;
    try {
      const q = new URLSearchParams(window.location.search);
      byRound = !q.has("battle") && q.has("match");
    } catch (_err) {
      byRound = false;
    }
    if (byRound) {
      const stage = L().stageLabel(match);
      const pillTitle = `${stage} · Round ${pointer.round}`;
      const pillAria = `Round ${pointer.round} of ${stage}`;
      for (const id of ["showcaseIdx", "mobileShowcaseIdx"]) {
        const node = document.getElementById(id);
        if (!node) continue;
        node.title = pillTitle;
        node.setAttribute("aria-label", pillAria);
      }
    }
    const row = document.querySelector("#replayShimBanner .lg-banner-row");
    if (row) {
      row.textContent = "";
      row.append(
        `${label}, on ${match.map_name}. `,
        el("a", { href: seasonHref(), "data-lg-season-link": "1", "data-lg-base-href": "league.html" }, "Season"),
        " · ",
        el("a", { href: "rankings.html" }, "AI Ladder"),
        " · ",
        el("a", { href: leagueHref("league.html#train"), "data-lg-season-link": "1", "data-lg-base-href": "league.html#train" }, "Train"),
      );
    }

    // Emit presentation-oriented Blue (CT / defender) & Red (T / attacker) identity + model + spoiler-safe pre-match ELO.
    const defId = round && round.defender ? round.defender : match.away;
    const atkId = round && round.attacker ? round.attacker : match.home;
    refreshLeagueLinks();
    updateFollowBar(Number.isInteger(detail.battle) ? detail.battle : detail.pos);
    const defTeam = idx.teams.get(defId);
    const atkTeam = idx.teams.get(atkId);
    setIntroCopy(introSubtitleForTeams(defTeam, atkTeam), DEFAULT_INTRO_COMPACT);
    const defModel = formatTeamModel(defTeam);
    const atkModel = formatTeamModel(atkTeam);
    const defElo = match.rating_before && Number.isFinite(match.rating_before[defId])
      ? Math.round(match.rating_before[defId])
      : (defTeam && Number.isFinite(defTeam.start_rating) ? Math.round(defTeam.start_rating) : null);
    const atkElo = match.rating_before && Number.isFinite(match.rating_before[atkId])
      ? Math.round(match.rating_before[atkId])
      : (atkTeam && Number.isFinite(atkTeam.start_rating) ? Math.round(atkTeam.start_rating) : null);
    const defOdds = (defElo !== null && atkElo !== null && typeof L().expectedScore === "function")
      ? Math.round(L().expectedScore(defElo, atkElo) * 100)
      : null;
    const atkOdds = defOdds !== null ? (100 - defOdds) : null;

    const blueMetaEl = document.querySelector("#replayShimBanner [data-k=blue-meta]");
    renderSideMetaEl(blueMetaEl, defModel, defElo, defOdds);
    const redMetaEl = document.querySelector("#replayShimBanner [data-k=red-meta]");
    renderSideMetaEl(redMetaEl, atkModel, atkElo, atkOdds);
    if (btn) {
      const pairTip = [
        defModel.ckpt ? `CT ${name(defId)}: ${defModel.ckpt}` : `CT ${name(defId)}: ${defModel.model}`,
        atkModel.ckpt ? `T ${name(atkId)}: ${atkModel.ckpt}` : `T ${name(atkId)}: ${atkModel.model}`,
      ].join(" · ");
      btn.title = `${label} on ${match.map_name} · ${pairTip} — click for battle info`;
    }

    const identityDetail = {
      source: "league",
      blue: {
        name: name(defId),
        role: "CT",
        model: defModel.model,
        modelFull: defModel.modelFull,
        kind: defModel.kind,
        elo: defElo,
        winOddsPct: defOdds,
        seriesScore: s[defId] ?? 0,
      },
      red: {
        name: name(atkId),
        role: "T",
        model: atkModel.model,
        modelFull: atkModel.modelFull,
        kind: atkModel.kind,
        elo: atkElo,
        winOddsPct: atkOdds,
        seriesScore: s[atkId] ?? 0,
      },
      league: {
        matchId: match.id,
        roundNo: pointer.round,
        stageLabel: L().stageLabel(match),
        shortStage,
        mapName: match.map_name || "",
      },
    };
    window.__tactiswarmTeamIdentity = identityDetail;
    window.dispatchEvent(new CustomEvent("tactiswarm:team-identity", { detail: identityDetail }));
    // Apply after team-identity so settings.js updates blk.title before we prepend "Following <Team> — ".
    updateFollowSideBadge(defId, atkId);
  }

  function clearPendingCard() {
    if (pendingCardTimer !== null) {
      clearTimeout(pendingCardTimer);
      pendingCardTimer = null;
    }
    pendingCardPos = null;
  }

  function hideTopPlayPill() {
    if (topPlayPill) topPlayPill.remove();
    topPlayPill = null;
    activeTopPlay = null;
  }

  // Strictly spoiler-free highlight pill: renders only the sanitized manifest.top_plays title.
  function showTopPlayPill(tp) {
    hideTopPlayPill();
    if (!tp || typeof tp.title !== "string" || !tp.title.trim()) return;
    const title = tp.title.trim().slice(0, 48);
    activeTopPlay = {
      battle: Number.isInteger(tp.battle) ? tp.battle : null,
      title,
      tier: Number.isInteger(tp.tier) ? tp.tier : 1,
      t: Number.isFinite(tp.t) ? tp.t : null,
    };
    const closeBtn = el("button", { type: "button", "aria-label": "Dismiss top play badge", title: "Dismiss" }, "×");
    closeBtn.addEventListener("click", hideTopPlayPill);
    topPlayPill = el("div", { class: "lg-topplay-pill", role: "status", "data-topplay-pill": "" },
      el("span", { class: "lg-tp-dot", "aria-hidden": "true" }),
      el("span", {}, `TOP PLAY · ${title}`),
      closeBtn);
    if (document.body) document.body.append(topPlayPill);
  }

  function onTopPlayEvent(ev) {
    const tp = ev && ev.detail && ev.detail.topPlay;
    if (tp && typeof tp.title === "string") showTopPlayPill(tp);
  }

  function onPendingCancelKey(e) {
    if (e.defaultPrevented || e.key !== "Escape" || pendingCardTimer === null) return;
    const t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
    clearPendingCard();
  }

  function onUserInspectClick(e) {
    if (pendingCardTimer === null) return;
    const t = e && e.target;
    if (!t || typeof t.closest !== "function") return;
    if (t.closest("#pauseBtn, #replaySlider, #stepBackBtn, #stepFwdBtn, [data-replay-step], #resetBtn")) {
      clearPendingCard();
    }
  }

  let cardPrevFocus = null;

  function trapFocusInside(container, e) {
    if (e.key !== "Tab" || !container) return;
    const items = [...container.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
      .filter((n) => n.offsetParent !== null || n.getClientRects().length > 0);
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (!container.contains(document.activeElement)) {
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

  function mountModalCard(veil, box) {
    cardPrevFocus = (typeof HTMLElement !== "undefined" && document.activeElement instanceof HTMLElement)
      ? document.activeElement
      : null;
    const stage = document.getElementById("arenaStage");
    const top = document.querySelector("header.topbar");
    const sidebar = document.querySelector(".sidebar");
    if (stage) stage.inert = true;
    if (top) top.inert = true;
    if (sidebar) sidebar.inert = true;
    veil.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        closeCard();
        return;
      }
      trapFocusInside(box, e);
    });
    if (typeof window !== "undefined" && window.TactiSwarmEscapeStack && typeof window.TactiSwarmEscapeStack.push === "function") {
      window.TactiSwarmEscapeStack.push("lgVeil", () => {
        if (!card) return false;
        closeCard();
        return true;
      });
    }
  }

  function closeCard() {
    clearPendingCard();
    if (countdown) clearInterval(countdown);
    countdown = null;
    if (typeof window !== "undefined" && window.TactiSwarmEscapeStack && typeof window.TactiSwarmEscapeStack.remove === "function") {
      window.TactiSwarmEscapeStack.remove("lgVeil");
    }
    if (card) card.remove();
    card = null;
    const stage = document.getElementById("arenaStage");
    const top = document.querySelector("header.topbar");
    const sidebar = document.querySelector(".sidebar");
    const drawerModalOpen = window.innerWidth < 900 && document.documentElement.classList.contains("drawer-open");
    if (stage) stage.inert = drawerModalOpen;
    if (top) top.inert = drawerModalOpen;
    if (sidebar) sidebar.inert = false;
    if (cardPrevFocus && cardPrevFocus.isConnected) {
      try { cardPrevFocus.focus({ preventScroll: true }); } catch (_) {}
    }
    cardPrevFocus = null;
  }

  function hasHiddenMatchAhead(rev, pos) {
    if (!rev || !idx || !idx.league || !Array.isArray(idx.league.matches)) return false;
    return idx.league.matches.some((m) => (
      L().isMatchHiddenFromFollow(idx, m, rev) && L().filmedBattles(m).some((b) => b > pos)
    ));
  }

  function nextMatchAfter(pos) {
    const manifest = window.TactiSwarmShowcase.manifest();
    const total = manifest.battles.length;
    const followed = currentFollow();
    const allTeamBattles = followed ? L().teamBattles(idx, followed) : [];
    if (followed && allTeamBattles.length > 0) {
      const rev = currentFollowRev();
      const fBattles = L().teamBattles(idx, followed, rev);
      const nextBattle = fBattles.find((b) => b > pos);
      if (nextBattle !== undefined) {
        const nb = idx.battleOf.get(nextBattle);
        return nb ? nb.match : null;
      }
      // Spoiler-free check: depends ONLY on whether any hidden filmed match exists ahead,
      // never on whether the followed team secretly appears in it (0-bit oracle).
      const leagueTotal = L().leagueBattleCount(manifest);
      if (hasHiddenMatchAhead(rev, pos) && pos + 1 < leagueTotal && idx.battleOf.get(pos + 1)) {
        return idx.battleOf.get(pos + 1).match;
      }
      return null;
    }
    const nb = idx.battleOf.get(pos + 1);
    if (pos + 1 >= total || !nb) return null;
    return nb.match;
  }

  function showToast(text) {
    const old = document.querySelector(".lg-toast");
    if (old) old.remove();
    if (toastTimer) clearTimeout(toastTimer);
    const t = el("div", { class: "lg-toast", role: "status" }, text);
    document.body.append(t);
    toastTimer = setTimeout(() => t.remove(), 4500);
  }

  function isInstantReplayActive() {
    try {
      const dbg = window.__instantReplayDebug;
      if (dbg && typeof dbg.getState === "function") {
        const st = dbg.getState();
        if (st && (st.active || st.isInstantReplay)) return true;
      }
    } catch (_) {}
    try {
      if (typeof document !== "undefined" && typeof document.querySelector === "function") {
        return Boolean(document.querySelector(".instant-replay-overlay.is-active"));
      }
    } catch (_) {}
    return false;
  }

  function onInstantReplayState(ev) {
    if (ev && ev.detail && ev.detail.active) {
      clearPendingCard();
    }
  }

  function scheduleEndCard(showFn, pos, detail) {
    clearPendingCard();
    const isTopPlay = isOpenedAtTopPlay();
    endedFromTopPlay = isTopPlay;
    const delayMs = detail && (detail.instantReplayDone || detail.outroDone)
      ? END_HOLD_AFTER_REPLAY_MS
      : (isTopPlay ? END_HOLD_TOP_PLAY_MS : END_HOLD_MS);
    pendingCardPos = pos;
    const fire = () => {
      const expected = pendingCardPos;
      pendingCardTimer = null;
      pendingCardPos = null;
      const sc = window.TactiSwarmShowcase;
      if (sc && typeof sc.pos === "function" && Number.isInteger(expected) && sc.pos() !== expected) {
        endedFromTopPlay = false;
        return;
      }
      // Never cover an active instant replay with the match-result / next-match card.
      if (isInstantReplayActive()) {
        pendingCardPos = expected;
        pendingCardTimer = setTimeout(fire, IR_DEFER_POLL_MS);
        return;
      }
      hideTopPlayPill();
      showFn();
    };
    pendingCardTimer = setTimeout(fire, delayMs);
  }

  function onBattleEnd(ev) {
    if (!idx) return;
    const detail = ev.detail || {};
    // Defense-in-depth: never mark watched or mount end card while instant replay owns the stage.
    if (!detail.instantReplayDone && isInstantReplayActive()) {
      ev.preventDefault();
      return;
    }
    const pos = detail.pos;
    const meta = detail.meta || null;
    if (isExhibition(meta)) {
      ev.preventDefault();
      scheduleEndCard(() => showExhibitionCard(meta, pos, detail.battle), pos, detail);
      return;
    }
    const pointer = meta && meta.league;
    if (!pointer) return;
    L().markWatched(idx.league, detail.battle);
    const match = idx.matches.get(pointer.match);
    if (!match) return;
    const filmed = L().filmedBattles(match);
    const isLast = filmed[filmed.length - 1] === detail.battle;
    if (!isLast) {
      // Between rounds: a short note, and the next round starts as usual.
      const round = match.rounds[pointer.round - 1];
      const s = scoreBefore(match, pointer.round + 1);
      const lead = s[match.home] === s[match.away]
        ? `${s[match.home]}–${s[match.away]}`
        : `${name(s[match.home] > s[match.away] ? match.home : match.away)} leads ${Math.max(s[match.home], s[match.away])}–${Math.min(s[match.home], s[match.away])}`;
      showToast(`Round ${pointer.round} to ${round.winner ? name(round.winner) : "nobody (draw)"} · ${lead}`);
      return;
    }
    ev.preventDefault();
    scheduleEndCard(() => showCard(match, pos), pos, detail);
  }

  function showExhibitionCard(meta, pos, battle) {
    closeCard();
    const manifest = window.TactiSwarmShowcase ? window.TactiSwarmShowcase.manifest() : null;
    const exhList = exhibitionPositions(manifest);
    const currentBattle = Number.isInteger(battle) ? battle : pos;
    const exhIdx = exhList.indexOf(currentBattle);
    const presetName = (typeof meta.preset_name === "string" && meta.preset_name.trim()) || "Chaos Exhibition";
    const mapName = typeof meta.map_name === "string" ? meta.map_name : "";
    let headline = "Draw";
    if (meta.winner === "Blue" || meta.winner === "Red") {
      const winnerTeamName = meta.winner === "Blue" ? (meta.blue_label || "Blue") : (meta.red_label || "Red");
      headline = `${winnerTeamName} win ${presetName}`;
    }
    const actions = el("div", { class: "lg-actions" });
    if (exhList.length > 1) {
      const nextExhBattle = exhList[(exhIdx >= 0 ? exhIdx + 1 : 0) % exhList.length];
      const nextBtn = el("button", { type: "button", class: "lg-primary" }, "Next Chaos");
      nextBtn.addEventListener("click", () => {
        closeCard();
        window.TactiSwarmShowcase.next(nextExhBattle - pos, { ignoreFollow: true }).catch(console.error);
      });
      actions.append(nextBtn);
    }
    const againBtn = el("button", { type: "button", class: "lg-secondary" }, "Watch again");
    againBtn.addEventListener("click", () => {
      closeCard();
      window.TactiSwarmShowcase.next(0, { ignoreFollow: true }).catch(console.error);
    });
    actions.append(
      againBtn,
      el("a", { href: leagueHref(`./?battle=${L().resumePos(manifest)}`), class: "lg-secondary" }, "Season 1"),
      el("a", { href: leagueHref("league.html#exhibitionSec"), class: "lg-secondary" }, "Season hub"),
    );
    const lines = [
      el("div", { class: "lg-kicker" }, `EXHIBITION COMPLETE · ${presetName.toUpperCase()}${mapName ? ` · ${mapName}` : ""}`),
      el("div", { class: "lg-headline" }, headline),
      el("div", { style: "font-size:13.5px;color:#cbd5e1" }, "Bonus match — Season 1 standings and watch progress were not changed."),
      actions,
    ];
    const box = el("div", { class: "lg-card", role: "dialog", "aria-modal": "true", "aria-label": "Exhibition result" }, ...lines);
    card = el("div", { class: "lg-veil" }, box);
    mountModalCard(card, box);
    document.body.append(card);
    const first = box.querySelector(".lg-actions button");
    if (first) first.focus({ preventScroll: true });
  }

  // Pick'Em (issue #390) on the card: the visitor's verdict on the match just finished.
  function pickVerdict(match, rev) {
    const mine = L().loadPicks(idx.league).picks[String(match.id)];
    const outcome = L().pickOutcome(match, mine, rev);
    if (!outcome) return null;
    const text = outcome === "upset"
      ? `🔥 Upset nailed! Picked ${name(mine)} (${Math.min(49, L().pickPct(match, mine))}%)`
      : `Picked ${name(mine)} ${outcome === "fav" ? "✓" : "✗"}`;
    return el("div", { class: `lg-verdict ${outcome}`, "data-pick-verdict": outcome }, text);
  }

  // Clipboard, then share sheet, then manual prompt. Never rejects.
  async function copyScorecardText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return "Copied.";
    } catch (_err) { /* no clipboard access: try the next way */ }
    try {
      if (navigator.share) {
        await navigator.share({ text });
        return "Shared.";
      }
    } catch (err) {
      if (err && err.name === "AbortError") return "";
    }
    try {
      window.prompt("Copy your scorecard:", text);
    } catch (_err) { /* no dialogs */ }
    return "";
  }

  // Running Pick'Em record vs Elo + spoiler-free share button on the post-match card.
  function pickemSummaryRow(league, rev, pause) {
    const state = L().loadPicks(league);
    const rec = L().pickemRecord(idx, rev, state.picks);
    if (!rec.picked) return null;
    const status = el("span", { class: "lg-copy-status", role: "status", "aria-live": "polite" });
    const copyBtn = el("button", { type: "button", class: "lg-copy-btn", "data-copy-scorecard": "" }, "Copy scorecard");
    copyBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (pause) pause();
      copyScorecardText(L().pickemScorecard(league, rec)).then((how) => {
        status.textContent = how;
      });
    });
    const stat = el("span", { class: "lg-pickem-stat", "data-pickem-summary": "" },
      `You ${rec.hits}/${rec.picked} · Elo ${rec.eloHits}/${rec.eloDecided} · Streak ${rec.streak}`);
    return el("div", { class: "lg-pickem-summary" }, stat, copyBtn, status);
  }

  // Best play from manifest.top_plays belonging to the finished match (with lead-in).
  function topPlayForMatch(manifest, match) {
    const plays = manifest && Array.isArray(manifest.top_plays) ? manifest.top_plays : [];
    let best = null;
    for (const p of plays) {
      if (!p || !Number.isInteger(p.battle) || typeof p.title !== "string" || !Number.isFinite(p.t)) continue;
      const at = idx.battleOf.get(p.battle);
      if (!at || at.match.id !== match.id) continue;
      const tier = Number.isInteger(p.tier) ? p.tier : 1;
      if (!best || tier > best.tier) {
        best = {
          battle: p.battle,
          title: p.title,
          tier,
          rawT: p.t,
          href: leagueHref(`./?battle=${p.battle}&t=${Math.max(0, Math.floor(p.t - PLAY_LEAD_S))}`),
        };
      }
    }
    return best;
  }

  // Pick buttons for the next match while it can still be picked (league_common pickOpen):
  // its teams are named, no round of it was watched, its result is not shown.
  function nextPicks(next, rev, pause) {
    const state = L().loadPicks(idx.league);
    if (!L().pickOpen(idx, next, rev, state.sealed)) return null;
    const row = el("div", { class: "lg-picks", role: "group", "aria-label": "Pick'Em: who wins the next match?" });
    const flair = el("span", { class: "lg-flair", "data-flair": "" });
    const buttons = [next.home, next.away].map((id) => {
      const pct = L().pickPct(next, id);
      const b = el("button", { type: "button", class: "lg-pick", "data-pick": id, "aria-pressed": "false" },
        `Pick ${name(id)}${pct != null ? ` · ${pct}%` : ""}`);
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        pause();
        if (L().setPick(idx, next, id)) show(id);
      });
      return b;
    });
    const show = (mine) => {
      for (const b of buttons) b.setAttribute("aria-pressed", b.dataset.pick === mine ? "true" : "false");
      const p = mine ? L().pickChance(next, mine) : null;
      flair.textContent = p != null && p < 0.5 ? `Bold pick! ${Math.min(49, L().pickPct(next, mine))}% upset` : "";
      flair.hidden = !flair.textContent;
    };
    show(state.picks[String(next.id)]);
    row.append(...buttons, flair);
    return row;
  }

  function showCard(match, pos) {
    closeCard();
    const league = idx.league;
    const activeFollow = currentFollow();
    const focus = activeFollow || league.focus_team;
    const rev = L().revealed(idx, L().loadProgress(league));
    const followBattles = activeFollow ? L().teamBattles(idx, activeFollow, rev) : [];
    const nextFollowBattle = activeFollow ? followBattles.find((b) => b > pos) : undefined;
    const winner = match.winner;
    const loser = match.loser;
    const lines = [];

    const score = el("div", { class: "lg-score" },
      el("div", { class: "t", style: winner === match.home ? `color:${match.home === focus ? FOCUS : "#e2e8f0"}` : "color:#8ca0bc" }, name(match.home)),
      el("div", { class: "n" }, `${match.score[match.home]} : ${match.score[match.away]}`),
      el("div", { class: "t r", style: winner === match.away ? `color:${match.away === focus ? FOCUS : "#e2e8f0"}` : "color:#8ca0bc" }, name(match.away)),
    );
    let headline = `${name(winner)} win${match.stage === "final" ? " the final and the season" : " the match"}`;
    if (match.stage === "third") headline = `${name(winner)} finish 3rd`;
    lines.push(el("div", { class: "lg-kicker" }, `${L().stageLabel(match)} · ${match.map_name}`), score,
      el("div", { class: "lg-headline" }, headline));
    let goBtn = null;
    let nextBtnLabel = "Watch next";
    // Picking or copying stops the countdown, so the card is not pulled away mid-action; the
    // label keeps the active button text and still moves on.
    const pause = () => {
      if (countdown) clearInterval(countdown);
      countdown = null;
      if (goBtn) goBtn.textContent = nextBtnLabel;
    };
    const verdict = pickVerdict(match, rev);
    if (verdict) lines.push(verdict);
    const pickemSummary = pickemSummaryRow(league, rev, pause);
    if (pickemSummary) lines.push(pickemSummary);

    const facts = el("div", { class: "lg-facts" });
    for (const tid of [winner, loser]) {
      const before = match.rating_before[tid];
      const after = match.rating_after[tid];
      const delta = after - before;
      facts.append(el("div", { class: "lg-fact" }, `${name(tid)} rating `, el("b", {}, String(after)), " ",
        el("span", { class: delta >= 0 ? "lg-delta-pos" : "lg-delta-neg" }, `(${delta >= 0 ? "+" : "−"}${Math.abs(delta)})`)));
    }
    if (match.stage === "regular") {
      const rows = L().standingsAt(league, match.matchday);
      const row = rows.find((r) => r.team === focus);
      if (row) facts.append(el("div", { class: "lg-fact" }, `${name(focus)}: `, el("b", {}, L().ordinal(row.position)),
        ` after matchday ${match.matchday}`));
    }
    lines.push(facts);

    if (match.stage === "regular") {
      const others = league.matches.filter((m) => m.matchday === match.matchday && m.id !== match.id && m.stage === "regular");
      if (others.length) {
        const list = el("ul", { class: "lg-list", "aria-label": `Other results on matchday ${match.matchday}` });
        for (const m of others) {
          list.append(el("li", {}, el("span", {}, `${name(m.home)} `, el("b", {}, `${m.score[m.home]}–${m.score[m.away]}`), ` ${name(m.away)}`),
            el("span", { style: "color:#8ca0bc" }, m.featured ? "filmed" : "result only")));
        }
        lines.push(el("div", { class: "lg-kicker" }, `Elsewhere on matchday ${match.matchday}`), list);
      }
    }

    const next = nextMatchAfter(pos);
    const actions = el("div", { class: "lg-actions" });
    const fromTopPlay = isOpenedAtTopPlay();
    if (next) {
      // A final whose teams would give away unwatched semi results: "Winner of semi 1 vs ...".
      const hidden = L().sidesHidden(idx, next, rev);
      const side = (id) => L().sideName(idx, next, id, hidden);
      const advancePlain = hidden || (Boolean(activeFollow) && nextFollowBattle === undefined);
      const nextBtnBase = !advancePlain && activeFollow && nextFollowBattle !== undefined && !isByRoundUrl()
        ? `Next ${name(activeFollow)} (${followBattles.indexOf(nextFollowBattle) + 1}/${followBattles.length})`
        : (!advancePlain && activeFollow && nextFollowBattle !== undefined ? `Next ${name(activeFollow)}` : "Watch next");
      const advance = () => {
        closeCard();
        window.TactiSwarmShowcase.next(1, advancePlain ? { ignoreFollow: true } : {}).catch(console.error);
      };
      nextBtnLabel = nextBtnBase;
      goBtn = el("button", { type: "button", class: "lg-primary" }, fromTopPlay ? nextBtnBase : `${nextBtnBase} (${COUNTDOWN_S})`);
      goBtn.addEventListener("click", advance);
      lines.push(el("div", { class: "lg-next" },
        el("div", { class: "lg-kicker" }, "Next up"),
        el("div", { style: "font-weight:800;font-size:16px" }, `${L().stageLabel(next)}: ${side(next.home)} vs ${side(next.away)}`),
        el("div", { style: "font-size:13px;color:#8ca0bc" }, `on ${next.map_name}`),
        hidden ? null : nextPicks(next, rev, pause)));
      const stay = el("button", { type: "button", class: "lg-secondary" }, "Stay here");
      stay.addEventListener("click", closeCard);
      actions.append(goBtn, stay);
      // Do not auto-evict a visitor who came specifically to watch a Top Play highlight.
      if (!fromTopPlay) {
        let left = COUNTDOWN_S;
        countdown = setInterval(() => {
          left -= 1;
          if (goBtn) goBtn.textContent = `${nextBtnBase} (${left})`;
          if (left <= 0) advance();
        }, 1000);
      }
    } else if (activeFollow && followBattles.length > 0 && nextFollowBattle === undefined && pos + 1 < L().leagueBattleCount(window.TactiSwarmShowcase.manifest())) {
      const tName = name(activeFollow);
      lines.push(el("div", { class: "lg-next", style: `border-color:${FOCUS}` },
        el("div", { class: "lg-kicker" }, `End of ${tName}'s filmed matches`),
        el("div", { style: "font-weight:800;font-size:16px" },
          isByRoundUrl()
            ? `You reached the end of ${tName}'s filmed matches.`
            : `You reached the end of ${tName}'s schedule (${followBattles.length}/${followBattles.length}).`)));
      const replayTeam = el("button", { type: "button", class: "lg-primary" }, `Replay ${tName}`);
      replayTeam.addEventListener("click", () => {
        closeCard();
        if (typeof window.TactiSwarmShowcase.jumpToBattle === "function") {
          window.TactiSwarmShowcase.jumpToBattle(followBattles[0], 0).catch(console.error);
        }
      });
      const watchAll = el("button", { type: "button", class: "lg-secondary" }, "Watch all battles");
      watchAll.addEventListener("click", () => {
        closeCard();
        if (typeof window.TactiSwarmShowcase.setFollowedTeam === "function") {
          window.TactiSwarmShowcase.setFollowedTeam(null);
        }
        window.TactiSwarmShowcase.next(1, { ignoreFollow: true }).catch(console.error);
      });
      actions.append(replayTeam, watchAll);
    } else {
      const champ = league.champion;
      lines.push(el("div", { class: "lg-next", style: `border-color:${FOCUS}` },
        el("div", { class: "lg-kicker" }, "Season over"),
        el("div", { style: "font-weight:800;font-size:18px" }, champ ? `Champion: ${name(champ)}` : "No champion")));
      const again = el("button", { type: "button", class: "lg-primary" }, "Watch again from the start");
      again.addEventListener("click", () => {
        closeCard();
        window.TactiSwarmShowcase.next(-pos, { ignoreFollow: true }).catch(console.error); // loop back to battle 0, not an exhibition
      });
      actions.append(again);
      const exhList = exhibitionPositions(window.TactiSwarmShowcase.manifest());
      if (exhList.length > 0) {
        const tryExh = el("button", { type: "button", class: "lg-secondary" }, "Try Chaos Exhibition");
        tryExh.addEventListener("click", () => {
          closeCard();
          window.TactiSwarmShowcase.next(exhList[0] - pos, { ignoreFollow: true }).catch(console.error);
        });
        actions.append(tryExh);
      }
    }
    const topPlay = topPlayForMatch(window.TactiSwarmShowcase && window.TactiSwarmShowcase.manifest(), match);
    if (topPlay) {
      const replayLink = el("a", {
        href: topPlay.href,
        class: "lg-secondary",
        "data-replay-top-play": "",
        title: topPlay.title,
      }, "Replay top play");
      replayLink.addEventListener("click", (e) => {
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        const sc = window.TactiSwarmShowcase;
        if (!sc || typeof sc.jumpToBattle !== "function") return;
        e.preventDefault();
        closeCard();
        sc.jumpToBattle(topPlay.battle, topPlay.rawT, {
          topPlay: { battle: topPlay.battle, title: topPlay.title, tier: topPlay.tier, t: topPlay.rawT },
        }).catch(console.error);
      });
      actions.append(replayLink);
    }
    actions.append(el("a", { href: seasonHref(), class: "lg-secondary", "data-lg-season-link": "1", "data-lg-base-href": "league.html" }, "Season table"));
    lines.push(actions);

    const box = el("div", { class: "lg-card", role: "dialog", "aria-modal": "true", "aria-label": "Match result" }, ...lines);
    card = el("div", { class: "lg-veil" }, box);
    mountModalCard(card, box);
    document.body.append(card);
    // The main action, not a Pick button, takes the focus: Enter keeps moving the season on.
    const first = box.querySelector(".lg-actions button");
    if (first) first.focus({ preventScroll: true });
  }

  function selectTopPlay(manifest, pos) {
    const plays = manifest && Array.isArray(manifest.top_plays) ? manifest.top_plays : [];
    if (!plays.length || !idx || !L() || !Array.isArray(idx.league.standings_after)) return null;
    const rev = L().revealed(idx, L().loadProgress(idx.league));
    const regularDays = idx.league.standings_after.length;
    const regularDone = rev.all || (regularDays > 0 && rev.day >= regularDays);
    const current = Number.isInteger(pos) ? idx.battleOf.get(pos) : null;
    const knockoutOpen = regularDone || Boolean(current && current.match.stage !== "regular");
    for (const p of plays) {
      if (!p || !Number.isInteger(p.battle) || typeof p.title !== "string" || !p.title.trim() || !Number.isFinite(p.t) || p.t < 0) continue;
      const at = idx.battleOf.get(p.battle);
      if (!at || !at.match || !at.round) continue;
      const m = at.match;
      if (m.stage !== "regular" && (!knockoutOpen || L().sidesHidden(idx, m, rev))) continue;
      const shown = rev.shown.has(m.id);
      if (!shown && !(Number.isInteger(at.round.n) && at.round.n >= 1 && at.round.n <= 2)) continue;
      const leadT = Math.max(0, Math.floor(p.t - PLAY_LEAD_S));
      const href = leagueHref(`./?${shown ? `battle=${p.battle}` : `match=${encodeURIComponent(m.id)}&round=${at.round.n}`}&t=${leadT}`);
      const stage = L().stageLabel(m);
      const cleanTitle = p.title.trim();
      const tooltip = shown
        ? `${cleanTitle} · ${stage} · Round ${at.round.n} (starts right before the action)`
        : `${cleanTitle} · ${stage} (starts right before the action)`;
      const ariaLabel = shown
        ? `Jump to Top Play: ${cleanTitle}, ${stage}, Round ${at.round.n}`
        : `Jump to Top Play: ${cleanTitle}, ${stage}`;
      return { battle: p.battle, matchId: m.id, round: at.round.n, t: leadT, title: cleanTitle, shown, href, tooltip, ariaLabel };
    }
    return null;
  }

  function selectExhibitionJump(manifest) {
    const exhList = exhibitionPositions(manifest);
    if (!exhList.length) return null;
    const battles = manifest.battles;
    const preferred = exhList.find((i) => battles[i] && battles[i].preset_key === "swarm_8v8");
    const battle = preferred !== undefined ? preferred : exhList[0];
    const meta = battles[battle] || {};
    const pm = exhibitionPresetMeta(meta);
    const knownKey = meta.preset_key === "swarm_8v8" || meta.preset_key === "ricochet_arena" || meta.preset_key === "total_blackout";
    const presetName = (typeof meta.preset_name === "string" && meta.preset_name.trim()) || "Chaos Exhibition";
    const seasonLabel = idx && idx.league && idx.league.season != null ? `Season ${idx.league.season}` : "the season";
    const fullLabel = pm.shortLabel === "8v8"
      ? "Chaos 8v8"
      : (knownKey ? `Chaos ${pm.shortLabel}` : "Chaos");
    const compactLabel = knownKey ? pm.shortLabel : "Chaos";
    return {
      battle,
      href: leagueHref(`./?battle=${battle}`),
      fullLabel,
      compactLabel,
      ariaLabel: `${fullLabel}: ${presetName} exhibition`,
      tooltip: `${presetName} — bonus exhibition match outside ${seasonLabel}`,
    };
  }

  function install(manifest) {
    if (!manifest || !manifest.league || !L()) return;
    idx = L().index(manifest);
    document.head.append(el("style", {}, css));
    const btn = document.getElementById("showcaseMatchupBtn");
    if (btn && !document.querySelector(".topbar .lg-link, #showcaseMatchupBtn + .lg-link")) {
      btn.after(el("a", {
        class: "lg-link",
        href: seasonHref(),
        "data-lg-season-link": "1",
        "data-lg-base-href": "league.html",
        title: "Season table, results and knockout",
      }, "Season"));
    }
    const banner = document.querySelector("#replayShimBanner .shim-head");
    if (banner && !document.querySelector("#replayShimBanner .lg-banner-row")) {
      banner.after(el("div", { class: "lg-banner-row" }));
    }
    const bannerRow = document.querySelector("#replayShimBanner .lg-banner-row");
    if (bannerRow && !document.querySelector("#replayShimBanner .lg-follow-bar")) {
      const sel = el("select", {
        class: "lg-follow-select",
        "data-lg-follow-select": "1",
        "aria-label": "Follow a team in the league",
      }, el("option", { value: "" }, "All teams"));
      for (const t of idx.league.teams) {
        sel.append(el("option", { value: t.id }, t.name));
      }
      sel.addEventListener("change", () => {
        if (window.TactiSwarmShowcase && typeof window.TactiSwarmShowcase.setFollowedTeam === "function") {
          window.TactiSwarmShowcase.setFollowedTeam(sel.value || null);
        }
      });
      bannerRow.after(el("div", { class: "lg-follow-bar", role: "group", "aria-label": "Follow team" },
        el("div", { class: "lg-follow-row" },
          el("span", { class: "lg-follow-lbl" }, "Follow"),
          sel,
          el("span", { "data-lg-follow-top-actions": "1", style: "display:contents" })),
        el("div", { class: "lg-follow-row", "data-lg-follow-extra": "1", hidden: "" })));
    }
    const introBar = document.getElementById("showcaseIntroBar");
    const introLinks = document.getElementById("showcaseIntroLinks");
    if (introBar && !introBar.querySelector('[data-lg-intro="1"]')) {
      const introFull = introBar.querySelector(".sib-full");
      if (introFull && !(introLinks && introLinks.contains(introFull))) {
        introFull.textContent = "5v5 tactical shooter · Self-taught AI vs hand-coded bots";
      }
    }
    if (introLinks && !introLinks.querySelector('[data-lg-intro="1"]')) {
      const extraDesktop = introLinks.querySelector(".sib-extra-desktop");
      const dismissBtn = introLinks.querySelector("#showcaseIntroDismiss");
      let anchor = null;
      if (extraDesktop && dismissBtn && typeof extraDesktop.compareDocumentPosition === "function") {
        anchor = (extraDesktop.compareDocumentPosition(dismissBtn) & Node.DOCUMENT_POSITION_FOLLOWING)
          ? extraDesktop
          : dismissBtn;
      } else {
        anchor = dismissBtn || extraDesktop || null;
      }
      while (anchor && anchor.parentNode && anchor.parentNode !== introLinks) {
        anchor = anchor.parentNode;
      }
      const quickJumps = [];
      const curPos = window.TactiSwarmShowcase && typeof window.TactiSwarmShowcase.pos === "function"
        ? window.TactiSwarmShowcase.pos()
        : null;
      const topPlay = selectTopPlay(manifest, curPos);
      if (topPlay) {
        quickJumps.push(el(
          "a",
          {
            class: "sib-link sib-jump sib-top-play",
            href: topPlay.href,
            "data-lg-intro": "1",
            "data-lg-quickjump": "top-play",
            "data-lg-season-link": "1",
            "data-lg-base-href": L().withTeamParam(topPlay.href, null),
            title: topPlay.tooltip,
            "aria-label": topPlay.ariaLabel,
          },
          el("span", { class: "sib-full" }, "Top Play"),
          el("span", { class: "sib-compact" }, "Top Play"),
        ));
      }
      const exhJump = selectExhibitionJump(manifest);
      if (exhJump) {
        quickJumps.push(el(
          "a",
          {
            class: "sib-link sib-jump sib-chaos",
            href: exhJump.href,
            "data-lg-intro": "1",
            "data-lg-quickjump": "chaos",
            "data-lg-season-link": "1",
            "data-lg-base-href": L().withTeamParam(exhJump.href, null),
            title: exhJump.tooltip,
            "aria-label": exhJump.ariaLabel,
          },
          el("span", { class: "sib-full" }, exhJump.fullLabel),
          el("span", { class: "sib-compact" }, exhJump.compactLabel),
        ));
      }
      const seasonLink = el(
        "a",
        {
          class: "sib-link sib-season",
          href: seasonHref(),
          "data-lg-intro": "1",
          "data-lg-season-link": "1",
          "data-lg-base-href": "league.html",
          "aria-label": "Season table and results",
        },
        "Season",
      );
      const ladderLink = el(
        "a",
        { class: "sib-link sib-extra-desktop", href: "rankings.html", "data-lg-intro": "1", "aria-label": "AI Ladder Elo rankings" },
        "AI Ladder",
      );
      const trainLink = el(
        "a",
        {
          class: "sib-link sib-train",
          href: leagueHref("league.html#train"),
          "data-lg-intro": "1",
          "data-lg-season-link": "1",
          "data-lg-base-href": "league.html#train",
        },
        el("span", { class: "sib-full" }, "Train"),
        el("span", { class: "sib-compact" }, "Train"),
      );
      const nodes = [...quickJumps, seasonLink, ladderLink, trainLink];
      if (anchor && anchor.parentNode === introLinks) {
        for (const node of nodes) introLinks.insertBefore(node, anchor);
      } else {
        introLinks.append(...nodes);
      }
    }
    const sheetLinks = document.getElementById("sheetLinks");
    if (sheetLinks && !sheetLinks.querySelector("a")) {
      sheetLinks.append(
        el("a", { class: "sheet-pill-link", href: seasonHref(), "data-lg-season-link": "1", "data-lg-base-href": "league.html", "aria-label": "Season table and results" }, "Season"),
        el("a", { class: "sheet-pill-link", href: leagueHref("league.html#train"), "data-lg-season-link": "1", "data-lg-base-href": "league.html#train", "aria-label": "Train your own AI team" }, "Train"),
      );
    }
    const helpLinks = document.getElementById("helpDialogLinks");
    if (helpLinks && !helpLinks.querySelector('[data-lg-help="1"]')) {
      helpLinks.prepend(
        el("a", { class: "dialog-foot-link", href: seasonHref(), "data-lg-help": "1", "data-lg-season-link": "1", "data-lg-base-href": "league.html" }, "Season"),
        el("a", { class: "dialog-foot-link", href: "rankings.html", "data-lg-help": "1" }, "AI Ladder"),
        el("a", { class: "dialog-foot-link", href: leagueHref("league.html#train"), "data-lg-help": "1", "data-lg-season-link": "1", "data-lg-base-href": "league.html#train" }, "Train"),
      );
    }
  }

  function onFollowChange(ev) {
    if (!idx) return;
    const sc = window.TactiSwarmShowcase;
    if (!sc) return;
    const pos = sc.pos();
    const manifest = sc.manifest();
    const meta = manifest && manifest.battles ? manifest.battles[pos] : null;
    const battleIdx = ev && ev.detail && ev.detail.followInfo && Number.isInteger(ev.detail.followInfo.index) && ev.detail.followInfo.index >= 0
      ? ev.detail.followInfo.battles[ev.detail.followInfo.index]
      : pos;
    refreshLeagueLinks();
    updateFollowBar(battleIdx);
    if (meta && meta.league) {
      const m = idx.matches.get(meta.league.match);
      const r = m && Array.isArray(m.rounds) ? m.rounds[meta.league.round - 1] : null;
      if (m) updateFollowSideBadge(r && r.defender ? r.defender : m.away, r && r.attacker ? r.attacker : m.home);
    } else {
      clearFollowSideBadges();
    }
  }

  function onFollowStep(ev) {
    if (!idx) return;
    const d = ev && ev.detail;
    if (!d || !d.teamId || !Number.isInteger(d.total) || d.total < 1) return;
    const tName = name(d.teamId);
    const byRound = isByRoundUrl();
    if (!d.onTeam) {
      showToast(byRound ? `Jumping to ${tName}` : `Jumping to ${tName} match ${d.index + 1}/${d.total}`);
    } else if (d.wrapped) {
      if (byRound) {
        showToast(d.index === 0
          ? `End of ${tName}'s filmed matches — back to start`
          : `Start of ${tName}'s filmed matches — jumped to end`);
      } else {
        showToast(d.index === 0
          ? `End of ${tName}'s filmed matches — back to 1/${d.total}`
          : `Start of ${tName}'s filmed matches — jumped to ${d.total}/${d.total}`);
      }
    }
  }

  window.addEventListener("tactiswarm:showcase-battle", onBattle);
  window.addEventListener("tactiswarm:showcase-battle-end", onBattleEnd);
  window.addEventListener("tactiswarm:showcase-topplay", onTopPlayEvent);
  window.addEventListener("tactiswarm:instant-replay-state", onInstantReplayState);
  window.addEventListener("tactiswarm:showcase-follow-change", onFollowChange);
  window.addEventListener("tactiswarm:showcase-follow-step", onFollowStep);
  window.addEventListener("keydown", onPendingCancelKey);
  document.addEventListener("click", onUserInspectClick, true);
  const start = () => {
    if (!window.TactiSwarmShowcase) return;
    window.TactiSwarmShowcase.ready
      .then(() => {
        install(window.TactiSwarmShowcase.manifest());
        // The first battle was announced before this script was ready: label it now.
        const pos = window.TactiSwarmShowcase.pos();
        const meta = window.TactiSwarmShowcase.manifest().battles[pos];
        const tp = typeof window.TactiSwarmShowcase.activeTopPlay === "function"
          ? window.TactiSwarmShowcase.activeTopPlay()
          : null;
        onBattle({ detail: { pos, meta, topPlay: tp } });
      })
      .catch(() => {});
  };
  if (document.readyState === "loading") window.addEventListener("DOMContentLoaded", start);
  else start();
})();
