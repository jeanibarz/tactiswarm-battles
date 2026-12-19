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
  const FOCUS = "#f59e0b";

  const css = `
  .lg-link{display:inline-flex;align-items:center;gap:6px;margin-left:8px;padding:6px 10px;border-radius:8px;
    border:1px solid rgba(148,163,184,.35);color:#e2e8f0;text-decoration:none;font:700 12px/1 Inter,system-ui,sans-serif;
    white-space:nowrap}
  .lg-link:hover{border-color:#38bdf8;color:#7dd3fc}
  .lg-link:focus-visible,.lg-card button:focus-visible,.lg-card a:focus-visible{outline:3px solid #e2e8f0;outline-offset:2px}
  @media (max-width:760px){.topbar .lg-link{display:none}}
  .lg-banner-row{margin:6px 0 2px;font-size:12px;line-height:1.45;color:#cbd5e1}
  .lg-banner-row a{color:#7dd3fc}
  .lg-veil{position:fixed;inset:0;z-index:9000;display:flex;align-items:center;justify-content:center;
    background:rgba(4,8,14,.62);padding:16px;box-sizing:border-box}
  .lg-card{width:min(520px,100%);max-height:calc(100dvh - 32px);overflow:auto;box-sizing:border-box;
    background:#0c121e;color:#e2e8f0;border:1px solid #2e4568;border-radius:16px;padding:22px;
    font:14px/1.5 Inter,system-ui,sans-serif;box-shadow:0 24px 60px rgba(0,0,0,.5);display:flex;flex-direction:column;gap:14px}
  .lg-kicker{font:700 11px/1.2 'JetBrains Mono',ui-monospace,monospace;letter-spacing:.1em;color:#8ca0bc;text-transform:uppercase}
  .lg-score{display:grid;grid-template-columns:minmax(0,1fr) auto minmax(0,1fr);align-items:center;gap:12px}
  .lg-score .t{font-size:20px;font-weight:800;overflow-wrap:break-word;min-width:0}
  @media (max-width:480px){.lg-score .t{font-size:16px}.lg-score .n{font-size:26px}}
  .lg-score .t.r{text-align:right}
  .lg-score .n{font:800 32px/1 'JetBrains Mono',ui-monospace,monospace}
  .lg-headline{font-size:17px;font-weight:800}
  .lg-facts{display:flex;flex-wrap:wrap;gap:8px}
  .lg-fact{background:#111a2b;border:1px solid #1c2a42;border-radius:10px;padding:8px 10px;font-size:13px}
  .lg-fact b{font-family:'JetBrains Mono',ui-monospace,monospace}
  .lg-delta-pos{color:#34d399;font-weight:700}
  .lg-delta-neg{color:#fb7185;font-weight:700}
  .lg-list{margin:0;padding:0;list-style:none;border-top:1px solid #1c2a42}
  .lg-list li{display:flex;justify-content:space-between;gap:10px;padding:6px 0;border-bottom:1px solid #1c2a42;font-size:13px}
  .lg-next{background:#111a2b;border:1px solid #38bdf8;border-radius:12px;padding:12px 14px}
  .lg-actions{display:flex;flex-wrap:wrap;gap:8px}
  .lg-actions button,.lg-actions a{font:700 14px/1 Inter,system-ui,sans-serif;padding:11px 14px;border-radius:10px;cursor:pointer;text-decoration:none}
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
  .lg-toast{position:fixed;left:50%;top:72px;transform:translateX(-50%);z-index:8999;background:#0c121e;color:#e2e8f0;
    border:1px solid #2e4568;border-radius:10px;padding:8px 14px;font:600 13px/1.4 Inter,system-ui,sans-serif;
    box-shadow:0 10px 30px rgba(0,0,0,.4);pointer-events:none;max-width:calc(100vw - 32px)}
  `;

  let idx = null;
  let card = null;
  let countdown = null;
  let toastTimer = null;

  const L = () => window.TactiSwarmLeague;
  const name = (id) => (idx.teams.get(id) || { name: id }).name;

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
    if (!team) return { model: "", modelFull: "", kind: "learned" };
    if (team.kind === "scripted") {
      const bot = String(team.bot || "scripted");
      return {
        model: `BOT · ${bot}`,
        modelFull: `Scripted ${bot} bot`,
        kind: "scripted",
      };
    }
    const lineage = String(team.lineage || "").trim();
    const ckpt = String(team.checkpoint || "").trim();
    const shortTag = lineage || ckpt.replace(/(_latest)?\.pt$/i, "") || "JEPA";
    const fullParts = [];
    if (ckpt) fullParts.push(ckpt);
    else if (lineage) fullParts.push(lineage);
    const ev = team.eval && typeof team.eval === "object" ? team.eval : null;
    if (ev && typeof ev.train_step === "number" && ev.train_step > 0) {
      fullParts.push(ev.train_step >= 1e6 ? `${(ev.train_step / 1e6).toFixed(1)}M steps` : `${ev.train_step} steps`);
    }
    if (ev && typeof ev.mean_win_rate_pct === "number") {
      fullParts.push(`${ev.mean_win_rate_pct.toFixed(1)}% WR vs bots`);
    }
    return {
      model: `JEPA · ${shortTag}`,
      modelFull: fullParts.join(" · ") || shortTag,
      kind: "learned",
    };
  }

  function onBattle(ev) {
    closeCard();
    const detail = ev.detail || {};
    const pointer = detail.meta && detail.meta.league;
    if (!idx || !pointer) return;
    const match = idx.matches.get(pointer.match);
    if (!match) return;
    const s = scoreBefore(match, pointer.round);
    const round = Array.isArray(match.rounds) ? match.rounds[pointer.round - 1] : null;
    const label = `${L().stageLabel(match)} · ${name(match.home)} ${s[match.home]}–${s[match.away]} ${name(match.away)} · Round ${pointer.round}`;
    const shortStage = match.stage === "regular" ? `MD${match.matchday}` : L().stageLabel(match);
    const shortLabel = `${shortStage} · ${name(match.home)} ${s[match.home]}–${s[match.away]} ${name(match.away)}`;
    const btn = document.getElementById("showcaseMatchupBtn");
    if (btn) {
      const span = btn.querySelector("[data-k=matchup]");
      if (span) span.textContent = shortLabel;
      btn.title = `${label} on ${match.map_name} — click for battle info`;
    }
    const row = document.querySelector("#replayShimBanner .lg-banner-row");
    if (row) {
      row.textContent = "";
      row.append(
        `${label}, on ${match.map_name}. `,
        el("a", { href: "league.html" }, "Season table and results"),
      );
    }

    // Emit presentation-oriented Blue (CT / defender) & Red (T / attacker) identity + model + spoiler-safe pre-match ELO.
    const defId = round && round.defender ? round.defender : match.away;
    const atkId = round && round.attacker ? round.attacker : match.home;
    const defTeam = idx.teams.get(defId);
    const atkTeam = idx.teams.get(atkId);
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
    if (blueMetaEl) {
      const parts = [];
      if (defModel.modelFull) parts.push(defModel.modelFull);
      if (defElo !== null) parts.push(`ELO ${defElo}${defOdds !== null ? ` (${defOdds}%)` : ""}`);
      blueMetaEl.textContent = parts.join(" · ");
    }
    const redMetaEl = document.querySelector("#replayShimBanner [data-k=red-meta]");
    if (redMetaEl) {
      const parts = [];
      if (atkModel.modelFull) parts.push(atkModel.modelFull);
      if (atkElo !== null) parts.push(`ELO ${atkElo}${atkOdds !== null ? ` (${atkOdds}%)` : ""}`);
      redMetaEl.textContent = parts.join(" · ");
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
  }

  function closeCard() {
    if (countdown) clearInterval(countdown);
    countdown = null;
    if (card) card.remove();
    card = null;
  }

  function continueSeason() {
    closeCard();
    window.TactiSwarmShowcase.next(1).catch(console.error);
  }

  function nextMatchAfter(pos) {
    const total = window.TactiSwarmShowcase.manifest().battles.length;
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

  function onBattleEnd(ev) {
    if (!idx) return;
    const detail = ev.detail || {};
    const pos = detail.pos;
    L().markWatched(idx.league, detail.battle);
    const pointer = detail.meta && detail.meta.league;
    if (!pointer) return;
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
    showCard(match, pos);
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
    const focus = league.focus_team;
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
    const rev = L().revealed(idx, L().loadProgress(league));
    const verdict = pickVerdict(match, rev);
    if (verdict) lines.push(verdict);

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
    if (next) {
      // A final whose teams would give away unwatched semi results: "Winner of semi 1 vs ...".
      const hidden = L().sidesHidden(idx, next, rev);
      const side = (id) => L().sideName(idx, next, id, hidden);
      const go = el("button", { type: "button", class: "lg-primary" }, `Watch next (${COUNTDOWN_S})`);
      go.addEventListener("click", continueSeason);
      // Picking stops the countdown, so the card is not pulled away mid-choice; the
      // label still starts with "Watch next" and the button still moves on.
      const pause = () => {
        if (countdown) clearInterval(countdown);
        countdown = null;
        go.textContent = "Watch next";
      };
      lines.push(el("div", { class: "lg-next" },
        el("div", { class: "lg-kicker" }, "Next up"),
        el("div", { style: "font-weight:800;font-size:16px" }, `${L().stageLabel(next)}: ${side(next.home)} vs ${side(next.away)}`),
        el("div", { style: "font-size:13px;color:#8ca0bc" }, `on ${next.map_name}`),
        hidden ? null : nextPicks(next, rev, pause)));
      const stay = el("button", { type: "button", class: "lg-secondary" }, "Stay here");
      stay.addEventListener("click", closeCard);
      actions.append(go, stay);
      let left = COUNTDOWN_S;
      countdown = setInterval(() => {
        left -= 1;
        go.textContent = `Watch next (${left})`;
        if (left <= 0) continueSeason();
      }, 1000);
    } else {
      const champ = league.champion;
      lines.push(el("div", { class: "lg-next", style: `border-color:${FOCUS}` },
        el("div", { class: "lg-kicker" }, "Season over"),
        el("div", { style: "font-weight:800;font-size:18px" }, champ ? `Champion: ${name(champ)}` : "No champion")));
      const again = el("button", { type: "button", class: "lg-primary" }, "Watch again from the start");
      again.addEventListener("click", () => {
        closeCard();
        window.TactiSwarmShowcase.next(1).catch(console.error); // the shim loops back to battle 1
      });
      actions.append(again);
    }
    actions.append(el("a", { href: "league.html", class: "lg-secondary" }, "Season table"));
    lines.push(actions);

    const box = el("div", { class: "lg-card", role: "dialog", "aria-modal": "false", "aria-label": "Match result" }, ...lines);
    card = el("div", { class: "lg-veil" }, box);
    card.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeCard();
    });
    document.body.append(card);
    // The main action, not a Pick button, takes the focus: Enter keeps moving the season on.
    const first = box.querySelector(".lg-actions button");
    if (first) first.focus({ preventScroll: true });
  }

  function install(manifest) {
    if (!manifest || !manifest.league || !L()) return;
    idx = L().index(manifest);
    document.head.append(el("style", {}, css));
    const btn = document.getElementById("showcaseMatchupBtn");
    if (btn && !document.querySelector(".topbar .lg-link, #showcaseMatchupBtn + .lg-link")) {
      btn.after(el("a", { class: "lg-link", href: "league.html", title: "Season table, results and knockout" }, "Season ↗"));
    }
    const banner = document.querySelector("#replayShimBanner .shim-head");
    if (banner && !document.querySelector("#replayShimBanner .lg-banner-row")) {
      banner.after(el("div", { class: "lg-banner-row" }));
    }
  }

  window.addEventListener("tactiswarm:showcase-battle", onBattle);
  window.addEventListener("tactiswarm:showcase-battle-end", onBattleEnd);
  const start = () => {
    if (!window.TactiSwarmShowcase) return;
    window.TactiSwarmShowcase.ready
      .then(() => {
        install(window.TactiSwarmShowcase.manifest());
        // The first battle was announced before this script was ready: label it now.
        const pos = window.TactiSwarmShowcase.pos();
        const meta = window.TactiSwarmShowcase.manifest().battles[pos];
        onBattle({ detail: { pos, meta } });
      })
      .catch(() => {});
  };
  if (document.readyState === "loading") window.addEventListener("DOMContentLoaded", start);
  else start();
})();
