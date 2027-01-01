// Season hub (league.html): renders the recorded league season from battles/manifest.json.
// Results the visitor has not watched yet stay hidden (league_common.js `revealed`), unless
// they tick "Show every result". Every "watch" link opens the replay viewer (./?battle=K;
// a top play adds &t=S to start a few seconds before it, and names an unwatched match's
// battle as ./?match=<id>&round=<n> instead, see topPlayCards).
(() => {
  "use strict";
  const L = window.TactiSwarmLeague;
  const FOCUS = "#f59e0b";

  function h(tag, attrs, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === "class") node.className = v;
      else if (k === "style") node.style.cssText = v;
      else node.setAttribute(k, v === true ? "" : v);
    }
    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  }

  const svg = (tag, attrs, ...children) => {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs || {})) node.setAttribute(k, v);
    for (const c of children) node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    return node;
  };

  let followedTeam = null;
  let matchFilter = "team";
  let currentSetFollow = () => {};

  const watchHref = (battle) => L.withTeamParam(`./?battle=${battle}`, followedTeam);

  function followButton(teamId, teamName, scope) {
    const active = followedTeam === teamId;
    const btn = h("button", {
      type: "button",
      class: "follow-btn",
      "data-follow-team": teamId,
      "data-follow-scope": scope,
      "aria-pressed": active ? "true" : "false",
      "aria-label": active ? `Stop following ${teamName}` : `Follow ${teamName}`,
      title: active ? `Stop following ${teamName}` : `Follow ${teamName}'s matches`,
    }, active ? "★ Following" : "☆ Follow");
    const esc = (s) => (typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(s) : String(s).replace(/["\\]/g, "\\$&"));
    btn.addEventListener("click", () => {
      currentSetFollow(active ? null : teamId, `[data-follow-scope="${esc(scope)}"][data-follow-team="${esc(teamId)}"]`);
    });
    return btn;
  }

  function followSelect(teams, id, ariaLabel) {
    const sel = h("select", {
      class: "follow-select",
      id,
      "aria-label": ariaLabel,
    },
    h("option", { value: "", selected: !followedTeam ? true : null }, "All teams"),
    teams.map((t) => h("option", { value: t.id, selected: followedTeam === t.id ? true : null }, t.name)));
    sel.value = followedTeam || "";
    sel.addEventListener("change", () => {
      currentSetFollow(sel.value || null, `#${id}`);
    });
    return sel;
  }

  function teamTypeLabel(t) {
    if (t && t.kind === "scripted") {
      const bot = String(t.bot || "").trim();
      return bot ? `Hand-coded bot · ${bot}` : "Hand-coded bot";
    }
    return "Self-taught AI";
  }

  function renderModelSpecDetails(t) {
    const attr = L.modelAttribution(t);
    if (attr.kind === "scripted") return null;
    const rows = [];
    if (attr.checkpoint) rows.push(["Checkpoint", attr.checkpoint]);
    if (attr.lineage) rows.push(["Lineage", attr.lineage]);
    if (attr.meanWrPct != null) rows.push(["eval_s23 WR", `${attr.meanWrPct.toFixed(1)}%`]);
    if (attr.vsBots) {
      const parts = [
        attr.vsBots.rush != null ? `rush ${attr.vsBots.rush.toFixed(1)}%` : null,
        attr.vsBots.hold != null ? `hold ${attr.vsBots.hold.toFixed(1)}%` : null,
        attr.vsBots.tactical != null ? `tactical ${attr.vsBots.tactical.toFixed(1)}%` : null,
      ].filter(Boolean);
      if (parts.length) rows.push(["vs bots", parts.join(" · ")]);
    }
    if (attr.heldoutWrPct != null) rows.push(["Held-out WR", `${attr.heldoutWrPct.toFixed(1)}%`]);
    if (attr.snagRate != null) rows.push(["snag_4t", L.formatSnagRate(attr.snagRate)]);
    if (attr.nanoMedianMs != null) {
      rows.push(["Nano B=5", `${attr.nanoMedianMs.toFixed(2)} ms${attr.nanoP99Ms != null ? ` (p99 ${attr.nanoP99Ms.toFixed(2)})` : ""}`]);
    }
    if (attr.trainStep != null) rows.push(["train_step", attr.trainStep.toLocaleString()]);
    if (attr.gitSha) rows.push(["git_sha", attr.gitSha]);
    if (attr.startRating != null) rows.push(["start_rating", String(attr.startRating)]);
    if (attr.trainedMaps) rows.push(["trained_maps", attr.trainedMaps.full]);
    if (!rows.length) return null;
    return h("details", { class: "model-spec" },
      h("summary", {}, "model specs"),
      h("div", { class: "model-spec-grid" }, rows.map(([k, v]) => h("div", {}, h("b", {}, `${k}: `), String(v)))));
  }

  function renderRosterSection(league, focus) {
    const sec = document.getElementById("rosterSec");
    if (!sec) return;
    const teams = Array.isArray(league.teams) ? league.teams : [];
    if (!teams.length) {
      sec.hidden = true;
      sec.replaceChildren();
      return;
    }
    sec.replaceChildren(
      h("div", { style: "display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:8px" },
        h("h2", { id: "rosterTitle" }, "Team → Model Roster"),
        h("span", { class: "small muted" }, "Pre-season checkpoint specs & eval_s23 baselines (no match spoilers).")),
      h("div", { class: "roster-grid" }, teams.map((t) => {
        const attr = L.modelAttribution(t);
        return h("div", { class: `roster-card${t.id === focus ? " focus" : ""}`, "data-roster-team": t.id },
          h("div", { class: "roster-head" },
            h("b", {}, t.name),
            followButton(t.id, t.name, "roster")),
          h("span", { class: "small muted" }, t.id === focus ? `${teamTypeLabel(t)} · followed` : teamTypeLabel(t)),
          h("span", { class: "model-pill", title: attr.tooltip }, attr.label),
          attr.lineage && attr.lineage !== attr.checkpoint
            ? h("span", { class: "small muted hist-mono" }, `lineage: ${attr.lineage}`)
            : null,
          h("div", { class: "model-chips" },
            attr.startRating != null ? h("span", { class: "spec-chip" }, `start ${attr.startRating}`) : null,
            attr.chips.filter((c) => c.key !== "sr").map((c) => h("span", { class: "spec-chip", title: c.title }, c.text))),
          attr.heldoutWrPct != null
            ? h("div", { class: "small muted hist-mono" }, `held-out s23: ${attr.heldoutWrPct.toFixed(1)}%`)
            : null);
      })));
    sec.hidden = false;
  }

  // How the rounds the visitor may see ended (issue #297): every round of the matches in
  // `rev.shown` only, so an unwatched result is never counted. `rows` are the endings,
  // most frequent first, labelled by `L.reasonText`; `focus` counts the followed team's
  // rounds the same way. Counts in `rows` sum to `total`.
  function roundEndings(idx, rev, focusTeam) {
    const tally = (matches) => {
      const counts = new Map();
      let total = 0;
      for (const m of matches) {
        for (const r of m.rounds) {
          const key = r.win_reason || "";
          counts.set(key, (counts.get(key) || 0) + 1);
          total += 1;
        }
      }
      const rows = [...counts].map(([reason, count]) => ({ reason, label: L.reasonText(reason) || "not recorded", count }))
        .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
      return { total, rows };
    };
    const shown = idx.league.matches.filter((m) => rev.shown.has(m.id));
    return {
      ...tally(shown),
      focus: tally(shown.filter((m) => m.home === focusTeam || m.away === focusTeam)),
    };
  }

  function endingsBox(idx, rev, focusTeam, focusName) {
    const e = roundEndings(idx, rev, focusTeam);
    const pct = (n, of) => `${Math.round((100 * n) / of)}%`;
    const body = e.total === 0
      ? [h("div", { class: "small muted" }, "Watch a match to start the tally. Only results you have seen are counted.")]
      : [
          h("div", { class: "small muted" }, `${e.total} round${e.total === 1 ? "" : "s"} ${rev.all ? "this season" : "in the results you have seen"}`),
          h("div", { class: "list", style: "padding:0;border:0;background:none" }, e.rows.map((r) => h("div", { "data-reason": r.reason },
            h("span", {}, r.label),
            h("span", { class: "small", style: "font-family:var(--mono);white-space:nowrap" }, `${r.count} · ${pct(r.count, e.total)}`)))),
          e.focus.total
            ? h("div", { class: "small", style: "color:var(--soft)", "data-focus": "" },
                `${focusName}'s ${e.focus.total} round${e.focus.total === 1 ? "" : "s"}: `,
                e.focus.rows.map((r) => `${r.count} ${r.label}`).join(" · "))
            : null,
        ];
    return h("div", { class: "box", id: "endingsBox" }, h("div", { class: "kicker" }, "How rounds ended"), body);
  }

  // How the pre-match rating chances held up (issue #376), over the matches in `rev.shown`
  // only, so an unwatched result never moves a count. A match whose two ratings were equal
  // (chance exactly 0.5) has no favourite: it counts in `even`, never in `decided`, and is
  // never an upset. A match with no winner counts nowhere. `biggestUpset` is the match the
  // winner had the lowest chance in ({ match, chance }), or null when every favourite won.
  function favouritesRecord(idx, rev) {
    let decided = 0;
    let favouriteWon = 0;
    let even = 0;
    let biggestUpset = null;
    for (const m of idx.league.matches) {
      if (!rev.shown.has(m.id) || !m.winner || !m.rating_before) continue;
      const loser = m.winner === m.home ? m.away : m.home;
      const chance = L.expectedScore(m.rating_before[m.winner], m.rating_before[loser]);
      if (!Number.isFinite(chance)) continue;
      if (chance === 0.5) {
        even += 1;
        continue;
      }
      decided += 1;
      if (chance > 0.5) favouriteWon += 1;
      else if (!biggestUpset || chance < biggestUpset.chance) biggestUpset = { match: m, chance };
    }
    return { decided, favouriteWon, even, biggestUpset };
  }

  function favouritesBox(idx, rev) {
    const f = favouritesRecord(idx, rev);
    if (f.decided + f.even === 0) return null;
    const plural = f.decided === 1 ? "" : "es";
    const scope = rev.all ? `match${plural} this season` : `revealed match${plural}`;
    const lines = [
      h("div", { class: "small", style: "color:var(--soft)", "data-favourites": "" },
        f.decided
          ? `Rating favourites won ${f.favouriteWon} of ${f.decided} ${scope}`
          : `No rating favourite yet in the ${rev.all ? "season" : "results you have seen"}`,
        f.even ? ` · ${f.even} even match${f.even === 1 ? "" : "es"} (equal ratings)` : ""),
    ];
    if (f.biggestUpset) {
      const m = f.biggestUpset.match;
      const hidden = L.sidesHidden(idx, m, rev);
      const loser = m.winner === m.home ? m.away : m.home;
      // Kept within 1–49%: an upset is under 50%, and a rounded 0% or 50% would read wrong.
      const pct = Math.min(49, Math.max(1, Math.round(f.biggestUpset.chance * 100)));
      lines.push(h("div", { class: "small", style: "color:var(--soft)", "data-upset": "" },
        `Biggest upset: ${L.sideName(idx, m, m.winner, hidden)} beat ${L.sideName(idx, m, loser, hidden)} on ${m.map_name} (${pct}% chance)`));
    } else if (f.decided) {
      lines.push(h("div", { class: "small muted" }, "No upset yet: every favourite won."));
    }
    lines.push(h("div", { class: "small muted" }, "The favourite is the team with the higher rating before the match."));
    return h("div", { class: "box", id: "favouritesBox" }, h("div", { class: "kicker" }, "Did the ratings call it?"), lines);
  }

  // Team identities and season awards (issue #407), from the rounds of the matches in
  // `rev.shown` only, so an unwatched round never moves a number.
  //
  // Per team: rounds played (drawn rounds included), kills, round wins split by how they were
  // won (`winsBy`: detonation, defuse, elimination, time, other), wins on defence, and the
  // ticks of its attack wins. A median of an even count is the mean of the middle two.
  //
  // Tags compare a team with fixed shares, or with the revealed league as a whole, and need
  // a minimum sample (TAG_MIN). A team gets at most 2 tags: the ones it beats its threshold
  // by most, ties in TAGS order. Calibrated on the recorded 8-team season, where they tag
  // 5 teams and no team gets every tag.
  //
  // `awards` stay `{ locked: true, seen, needed }` (no team at all) until every match of the
  // season is shown, or "Show every result" is on. Ties go to the team listed first in
  // `league.teams` (Retake kings first prefers fewer rounds played); awards nobody qualifies
  // for are left out. Minimums: 6 rounds (kills), 3 attack wins (fastest), 2 defuses (retake).
  const TAG_MIN = { wins: 4, rounds: 6, attackWins: 3 };
  const TAGS = [
    { id: "post_plant", label: "Post-Plant Specialists", hint: "40% or more of its round wins by detonation" },
    { id: "retake", label: "Retake Kings", hint: "25% or more of its round wins by defusing the bomb" },
    { id: "fraggers", label: "Fraggers", hint: "20% more kills per round than the league" },
    { id: "fast", label: "Fast Executes", hint: "wins its attack rounds in 80% of the league's usual time, or less" },
    { id: "lockdown", label: "Lockdown Defence", hint: "60% or more of its round wins on defence" },
  ];
  const WIN_KIND = {
    site_detonated: "detonation",
    bomb_defused: "defuse",
    attackers_eliminated: "elimination",
    defenders_eliminated: "elimination",
    timeout: "time",
  };

  function median(values) {
    if (!values.length) return null;
    const s = [...values].sort((a, b) => a - b);
    const mid = s.length >> 1;
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  }

  function teamProfiles(idx, rev) {
    const league = idx.league;
    const order = league.teams.map((t) => t.id);
    const stats = new Map(order.map((id) => [id, {
      team: id, rounds: 0, kills: 0, wins: 0, defenceWins: 0,
      winsBy: { detonation: 0, defuse: 0, elimination: 0, time: 0, other: 0 }, attackWinTicks: [],
    }]));
    const shown = league.matches.filter((m) => rev.shown.has(m.id));
    let leagueRounds = 0;
    let leagueKills = 0;
    const leagueAttackTicks = [];
    for (const m of shown) {
      for (const r of m.rounds) {
        for (const id of [r.attacker, r.defender]) {
          const s = stats.get(id);
          if (!s) continue;
          const k = Number((r.kills || {})[id]) || 0;
          s.rounds += 1;
          s.kills += k;
          leagueRounds += 1;
          leagueKills += k;
        }
        const w = r.winner && stats.get(r.winner);
        if (!w) continue;
        w.wins += 1;
        w.winsBy[WIN_KIND[r.win_reason] || "other"] += 1;
        const ticks = Number(r.ticks);
        if (r.winner === r.defender) w.defenceWins += 1;
        else if (r.winner === r.attacker && Number.isFinite(ticks)) {
          w.attackWinTicks.push(ticks);
          leagueAttackTicks.push(ticks);
        }
      }
    }
    const leagueKpr = leagueRounds ? leagueKills / leagueRounds : 0;
    const leagueAttackMedian = median(leagueAttackTicks);
    const teams = order.map((id) => {
      const s = stats.get(id);
      const attackMedian = median(s.attackWinTicks);
      // Each entry: how far past its threshold the team is (1 = exactly on it), or null.
      const share = (n, need) => (s.wins >= TAG_MIN.wins && n * 100 >= need * s.wins ? (n / s.wins) / (need / 100) : null);
      const strength = {
        post_plant: share(s.winsBy.detonation, 40),
        retake: share(s.winsBy.defuse, 25),
        lockdown: share(s.defenceWins, 60),
        fraggers: s.rounds >= TAG_MIN.rounds && leagueKpr > 0 && s.kills * leagueRounds * 5 >= leagueKills * s.rounds * 6
          ? (s.kills / s.rounds) / (1.2 * leagueKpr) : null,
        fast: s.attackWinTicks.length >= TAG_MIN.attackWins && leagueAttackMedian > 0 && attackMedian * 5 <= leagueAttackMedian * 4
          ? (0.8 * leagueAttackMedian) / Math.max(attackMedian, 1) : null,
      };
      const tags = TAGS.map((t, i) => ({ ...t, i, by: strength[t.id] }))
        .filter((t) => t.by != null)
        .sort((a, b) => b.by - a.by || a.i - b.i)
        .slice(0, 2)
        .map(({ id: tag, label, hint }) => ({ id: tag, label, hint }));
      return {
        team: id, rounds: s.rounds, kills: s.kills, wins: s.wins, defenceWins: s.defenceWins, winsBy: s.winsBy,
        attackWins: s.attackWinTicks.length, attackWinMedianTicks: attackMedian, tags,
      };
    });
    const needed = league.matches.length;
    const seen = shown.length;
    if (!rev.all && seen < needed) return { teams, awards: { locked: true, seen, needed } };
    // The best qualifying team by `better(a, b) < 0`; the first in `teams` (league order) on a tie.
    const best = (ok, better) => teams.filter(ok).reduce((top, t) => (top && better(top, t) <= 0 ? top : t), null);
    const list = [];
    const kpr = best((t) => t.rounds >= TAG_MIN.rounds, (a, b) => b.kills * a.rounds - a.kills * b.rounds);
    if (kpr) list.push({ id: "kills", title: "Most kills per round", team: kpr.team, value: kpr.kills / kpr.rounds });
    const fast = best((t) => t.attackWins >= TAG_MIN.attackWins, (a, b) => a.attackWinMedianTicks - b.attackWinMedianTicks);
    if (fast) list.push({ id: "fast", title: "Fastest executes", team: fast.team, value: fast.attackWinMedianTicks });
    // Most defuses; on equal counts, the team that needed fewer rounds for them.
    const retake = best((t) => t.winsBy.defuse >= 2,
      (a, b) => b.winsBy.defuse - a.winsBy.defuse || a.rounds - b.rounds);
    if (retake) list.push({ id: "retake", title: "Retake kings", team: retake.team, value: retake.winsBy.defuse });
    return { teams, awards: { locked: false, list } };
  }

  function identitiesBox(idx, rev, order, name, tps) {
    const p = teamProfiles(idx, rev);
    const byTeam = new Map(p.teams.map((t) => [t.team, t]));
    const tagged = order.map((id) => byTeam.get(id)).filter((t) => t && t.tags.length);
    const lines = [];
    if (tagged.length) {
      lines.push(h("div", { class: "list", style: "padding:0;border:0;background:none" }, tagged.map((t) => h("div", { "data-team-tags": t.team },
        h("span", {}, name(t.team)),
        h("span", { style: "display:flex;flex-wrap:wrap;justify-content:flex-end;gap:4px" },
          t.tags.map((tag) => h("span", { class: "chip", title: tag.hint, "data-tag": tag.id }, tag.label)))))));
      lines.push(h("div", { class: "small muted" }, `From ${rev.all ? "every result this season" : "the results you have seen"}, at most 2 per team. Hover a tag for what it means.`));
    } else {
      lines.push(h("div", { class: "small muted" }, "No team has a clear style yet. Tags appear once a team has enough rounds in the results you have seen."));
    }
    const a = p.awards;
    if (a.locked) {
      lines.push(h("div", { class: "small", style: "color:var(--soft)", "data-awards": "locked" },
        `🔒 Season awards unlock once every match is revealed (${a.seen} of ${a.needed} so far).`));
    } else {
      const text = (aw) => (aw.id === "kills" ? `${aw.value.toFixed(2)} kills a round`
        : aw.id === "fast" ? `wins attacks in ${L.clock(aw.value, tps)} (median)`
          : `${aw.value} defuses`);
      lines.push(h("div", { class: "kicker", style: "margin-top:4px" }, "Season awards"));
      lines.push(a.list.length
        ? h("div", { class: "list", style: "padding:0;border:0;background:none", "data-awards": "open" }, a.list.map((aw) => h("div", { "data-award": aw.id },
            h("span", {}, `${aw.title}: `, h("b", {}, name(aw.team))),
            h("span", { class: "small muted", style: "white-space:nowrap" }, text(aw)))))
        : h("div", { class: "small muted", "data-awards": "open" }, "Too few rounds this season for any award."));
    }
    return h("div", { class: "box", id: "identitiesBox" }, h("div", { class: "kicker" }, "Team identities & awards"), lines);
  }

  // Regular-season results, team against team (issue #305): one row per team of `order`,
  // one cell per opponent, read from the row team's side. A result fills its cell only when
  // its match is in `rev.shown`, the set the standings are built from, so the grid shows
  // nothing the table does not already count. Knockout matches are left out (#283).
  // Cell kinds: "self" (diagonal), "none" (the two never meet), "hidden" (not watched yet),
  // "result" ({ scored, conceded, outcome: win|loss|draw, battle: first filmed round or null }).
  function resultsGrid(idx, rev, order) {
    const byPair = new Map();
    for (const m of idx.league.matches) {
      if (m.stage !== "regular") continue;
      byPair.set(`${m.home}\u0000${m.away}`, m);
      byPair.set(`${m.away}\u0000${m.home}`, m);
    }
    return order.map((row) => order.map((col) => {
      if (row === col) return { kind: "self" };
      const m = byPair.get(`${row}\u0000${col}`);
      if (!m) return { kind: "none" };
      if (!rev.shown.has(m.id)) return { kind: "hidden", matchday: m.matchday };
      const first = L.filmedBattles(m)[0];
      return {
        kind: "result",
        matchday: m.matchday,
        scored: m.score[row],
        conceded: m.score[col],
        outcome: m.winner === row ? "win" : m.winner === col ? "loss" : "draw",
        battle: Number.isInteger(first) ? first : null,
      };
    }));
  }

  // Shortest upper-case prefixes (3 letters or more) that tell the teams apart.
  function shortNames(names) {
    for (let n = 3; ; n++) {
      const short = names.map((s) => s.slice(0, n).toUpperCase());
      if (new Set(short).size === short.length || names.every((s) => s.length <= n)) return short;
    }
  }

  function gridBox(idx, rev, order, name, focus) {
    const grid = resultsGrid(idx, rev, order);
    const short = shortNames(order.map(name));
    const body = order.map((row, i) => h("tr", { class: row === focus ? "focus" : null },
      h("th", { scope: "row" }, name(row)),
      grid[i].map((c, j) => {
        const vs = name(order[j]);
        if (c.kind === "self") return h("td", { class: "self" });
        // Cell classes carry the state for the CSS and for the page tests.
        if (c.kind === "none") return h("td", { class: "none", title: `${name(row)} and ${vs} do not meet` }, "");
        if (c.kind === "hidden") {
          return h("td", { class: "hidden", title: `Matchday ${c.matchday}: not watched yet` },
            h("span", { "aria-hidden": "true" }, "·"), h("span", { class: "sr-only" }, "not watched yet"));
        }
        const text = `${c.scored}–${c.conceded}`;
        const label = `${name(row)} ${text} ${vs}, matchday ${c.matchday}`;
        return h("td", { class: c.outcome, title: label },
          c.battle != null ? h("a", { href: watchHref(c.battle), "aria-label": `${label}: watch the replay` }, text) : text);
      })));
    return h("div", { style: "display:flex;flex-direction:column;gap:10px" },
      h("h2", { id: "gridTitle" }, "Results, team against team"),
      h("div", { class: "tablewrap", tabindex: "0", role: "region", "aria-label": "Team against team results grid" }, h("table", { class: "xt", id: "resultsGrid", "aria-labelledby": "gridTitle" },
        h("thead", {}, h("tr", {}, h("th", { scope: "col" }, h("span", { class: "sr-only" }, "Team")),
          order.map((id, j) => h("th", { scope: "col", title: name(id) },
            h("span", { "aria-hidden": "true" }, short[j]), h("span", { class: "sr-only" }, name(id)))))),
        h("tbody", {}, body))),
      h("div", { class: "small muted" },
        "Regular season. Each row reads from that team's side. · = not watched yet. Underlined scores are filmed: they open the replay."));
  }

  // Pick'Em row of the hero (issue #390): two buttons while the match can still be picked,
  // the locked pick (and how it went, once revealed) afterwards. Never called while the
  // teams are hidden, so a hidden final shows no buttons and no chances.
  function pickRow(idx, m, rev, nm) {
    const state = L.loadPicks(idx.league);
    const mine = state.picks[String(m.id)];
    const open = L.pickOpen(idx, m, rev, state.sealed);
    if (!open && !mine) return null;
    const pct = (id) => L.pickPct(m, id);
    const label = (id) => `${nm(id)}${pct(id) != null ? ` · ${pct(id)}%` : ""}`;
    // Picking the side the ratings gave under 50% earns a flair; its % is kept within 1–49.
    const bold = mine && L.pickChance(m, mine) != null && L.pickChance(m, mine) < 0.5
      ? h("span", { class: "flair", "data-flair": "" }, `Bold pick! ${Math.min(49, pct(mine))}% upset`) : null;
    if (!open) {
      const outcome = L.pickOutcome(m, mine, rev);
      const verdict = outcome === "upset" ? "🔥 Upset nailed!" : outcome === "fav" ? "✓ Called it" : outcome === "miss" ? "✗ Missed" : "Locked";
      return h("div", { class: "pickrow", "data-pickem": "locked" },
        h("span", { class: "small", style: "color:var(--soft)" }, `Your pick: ${nm(mine)}`),
        h("span", { class: `verdict ${outcome || ""}` }, verdict), outcome ? null : bold);
    }
    const button = (id) => {
      const b = h("button", { type: "button", class: "pick", "data-pick": id, "aria-pressed": mine === id ? "true" : "false" }, `Pick ${label(id)}`);
      b.addEventListener("click", () => {
        if (L.setPick(idx, m, id)) rerender(`[data-pick="${id}"]`);
      });
      return b;
    };
    return h("div", { class: "pickrow", "data-pickem": "open", role: "group", "aria-label": "Pick'Em: who wins this match?" },
      h("span", { class: "kicker" }, "Who wins? Call it"),
      button(m.home), button(m.away), bold,
      h("span", { class: "small muted", style: "flex-basis:100%" },
        mine ? "Saved in this browser. You can change it until round 1 is watched." : "Your call is scored against the ratings once you watch the result."));
  }

  // "You vs. the Elo ratings" (issue #390): the visitor's revealed picks only, against the
  // rating favourite on those same matches, plus a spoiler-free scorecard to share.
  function pickemBox(idx, rev) {
    const state = L.loadPicks(idx.league);
    const rec = L.pickemRecord(idx, rev, state.picks);
    const lines = [];
    if (rec.picked) {
      lines.push(h("div", { style: "font:800 18px var(--mono)", "data-pickem-score": "" },
        `You ${rec.hits}/${rec.picked} · Elo ${rec.eloHits}/${rec.eloDecided}`,
        h("span", { class: "small muted", style: "font:500 13px Inter,system-ui,sans-serif" }, " on your picks")));
      if (rec.eloTies) lines.push(h("div", { class: "small muted" }, `${rec.eloTies} of your picks had equal ratings: no rating favourite to compare.`));
      lines.push(h("div", { class: "small", style: "color:var(--soft)", "data-pickem-streak": "" },
        `Streak ${rec.streak} · Upsets nailed ${rec.upsets}`));
    } else {
      lines.push(h("div", { class: "small", style: "color:var(--soft)" },
        "Pick the winner on the next match card, before round 1. Each call is scored against the rating favourite once you watch the result."));
    }
    if (rec.pending) lines.push(h("div", { class: "small muted" }, `${rec.pending} pick${rec.pending === 1 ? "" : "s"} waiting for a result.`));
    if (state.sealed) lines.push(h("div", { class: "small muted", "data-pickem-sealed": "" }, "Picks are closed: “Show every result” was turned on in this browser (browser-local state)."));
    if (rec.picked) {
      const status = h("span", { class: "small muted", role: "status", "aria-live": "polite" });
      const copy = h("button", { type: "button", class: "btn", id: "pickemCopy", style: "align-self:flex-start;white-space:normal" }, "Copy spoiler-free Pick'Em scorecard");
      copy.addEventListener("click", () => {
        shareText(L.pickemScorecard(idx.league, rec)).then((how) => { status.textContent = how; });
      });
      lines.push(h("div", { style: "display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px" }, copy, status));
    }
    return h("div", { class: "box", id: "pickemBox" }, h("div", { class: "kicker" }, "Pick'Em: you vs the ratings (saved locally in this browser)"), lines);
  }

  // Clipboard, then the share sheet, then a prompt to copy by hand. Never rejects.
  async function shareText(text) {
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
      if (err && err.name === "AbortError") return ""; // the visitor closed the share sheet
    }
    try {
      window.prompt("Copy your scorecard:", text);
    } catch (_err) { /* no dialogs */ }
    return "";
  }

  // Copy the agent prompt without invoking navigator.share or window.prompt. Never rejects.
  async function copyPromptText(text, promptEl) {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(text);
        return { copied: true, message: "Copied — paste into Claude Code, Codex, or any coding agent." };
      }
    } catch (_err) { /* no clipboard access: fall back to selection */ }
    try {
      if (promptEl && typeof document !== "undefined") {
        const range = document.createRange();
        range.selectNodeContents(promptEl);
        const sel = window.getSelection && window.getSelection();
        if (sel) {
          sel.removeAllRanges();
          sel.addRange(range);
        }
      }
    } catch (_err) { /* selection unavailable */ }
    try {
      if (typeof document !== "undefined" && typeof document.execCommand === "function" && document.execCommand("copy")) {
        return { copied: true, message: "Copied — paste into your coding agent." };
      }
    } catch (_err) { /* execCommand unavailable or blocked */ }
    return { copied: false, message: "Selected — press Ctrl+C / Cmd+C to copy." };
  }

  let trainCopyTimer = null;
  let trainStatusTimer = null;

  function wireTrainCopy() {
    const btn = document.getElementById("trainCopy");
    const promptEl = document.getElementById("trainPrompt");
    const status = document.getElementById("trainStatus");
    const bar = document.querySelector(".promptbar");
    if (!btn || !promptEl || btn.dataset.wired) return;
    btn.dataset.wired = "1";
    btn.addEventListener("click", () => {
      copyPromptText(promptEl.textContent.trim(), promptEl).then((res) => {
        if (status) {
          if (trainStatusTimer != null) clearTimeout(trainStatusTimer);
          status.textContent = "";
          status.classList.toggle("copied", res.copied);
          trainStatusTimer = setTimeout(() => {
            status.textContent = res.message;
            trainStatusTimer = null;
          }, 0);
        }
        if (bar) {
          if (trainCopyTimer != null) clearTimeout(trainCopyTimer);
          if (res.copied) {
            bar.classList.add("copied");
            trainCopyTimer = setTimeout(() => {
              bar.classList.remove("copied");
              if (status) status.classList.remove("copied");
              trainCopyTimer = null;
            }, 2000);
          } else {
            bar.classList.remove("copied");
            if (status) status.classList.remove("copied");
            trainCopyTimer = null;
          }
        }
      });
    });
  }

  // Seconds of lead-in before a top play, so its link opens just before the play.
  const PLAY_LEAD_S = 3;

  // The "Top Plays of the Season" cards (issue #406) the visitor may see, best first, from
  // `manifest.top_plays` (none in older exports: no cards). A play names no team or side;
  // a card names the match's teams only once its result is shown, and gives the round only
  // then too (an unwatched "Round 3" would say the match stood 1–1). Knockout plays are
  // left out until the knockout is on screen (regular season revealed, or a knockout match
  // up next) and its teams may be named: a semi-final or 3rd-place match is filmed only
  // when the followed team plays it, so even a nameless card would tell how far it went.
  // An unwatched match gets one card at most: three "Matchday 4" cards would say it went
  // to a third round. That card comes from round 1 or 2, which every match plays (a match
  // needs two round wins). A link to the match's third battle would tell it went to a
  // deciding round (issue #414). A play from round 3 or later shows once the result is.
  // Battle numbers run in season order, so even a round-1 ?battle=K tells how many battles
  // the matches before it used: an unwatched match's card links ./?match=<id>&round=<n>
  // instead (issue #418; match ids follow the schedule, not results), which the replay
  // viewer resolves (static_replay_shim.js `linkedBattle`). A shown match keeps ?battle=K,
  // since every match before it is shown too. Following a card does not count earlier
  // matches as watched (league_common.js `markWatched` on a ?t= page).
  // `current` is the battle up next (`idx.battleOf` entry) or null.
  function topPlayCards(manifest, idx, rev, current) {
    const plays = Array.isArray(manifest.top_plays) ? manifest.top_plays : [];
    const regularDone = rev.all || rev.day >= idx.league.standings_after.length;
    const knockoutOpen = regularDone || Boolean(current && current.match.stage !== "regular");
    const cards = [];
    const unwatched = new Set(); // ids of unwatched matches that already have a card
    for (const p of plays) {
      if (!p || !Number.isInteger(p.battle) || typeof p.title !== "string" || !Number.isFinite(p.t)) continue;
      const at = idx.battleOf.get(p.battle);
      if (!at) continue;
      const m = at.match;
      if (m.stage !== "regular" && (!knockoutOpen || L.sidesHidden(idx, m, rev))) continue;
      const shown = rev.shown.has(m.id);
      if (!shown) {
        if (unwatched.has(m.id) || !(at.round.n <= 2)) continue;
        unwatched.add(m.id);
      }
      cards.push({
        battle: p.battle,
        title: p.title,
        tier: Number.isInteger(p.tier) ? p.tier : 1,
        href: L.withTeamParam(
          `./?${shown ? `battle=${p.battle}` : `match=${encodeURIComponent(m.id)}&round=${at.round.n}`}`
            + `&t=${Math.max(0, Math.floor(p.t - PLAY_LEAD_S))}`,
          followedTeam
        ),
        label: shown ? `${L.stageLabel(m)} · Round ${at.round.n}` : L.stageLabel(m),
        mapName: typeof m.map_name === "string" ? m.map_name.trim() : "",
        match: shown ? m : null,
      });
    }
    return cards;
  }

  let topPlaysCleanup = null;
  function topPlaysStrip(manifest, idx, rev, current, name) {
    const box = document.getElementById("topPlays");
    if (!box) return;
    if (typeof topPlaysCleanup === "function") {
      topPlaysCleanup();
      topPlaysCleanup = null;
    }
    const cards = topPlayCards(manifest, idx, rev, current);
    if (!cards.length) {
      box.hidden = true;
      box.replaceChildren();
      return;
    }
    const playsEl = h("div", { class: "plays", "data-count": String(cards.length) }, cards.map((c) => {
      const meta = [];
      if (c.mapName) meta.push(h("span", { class: "play-map" }, `on ${c.mapName}`));
      if (c.match) meta.push(h("span", { class: "play-teams" }, `${name(c.match.home)} vs ${name(c.match.away)}`));
      return h("a", { class: "play", href: c.href, "data-tier": String(c.tier) },
        h("div", { class: "play-head" },
          h("span", { class: "title" }, c.title),
          c.tier >= 3 ? h("span", { class: "play-tier" }, "TOP PLAY") : null),
        h("span", { class: "kicker" }, c.label),
        meta.length ? h("div", { class: "play-meta" }, meta) : null,
        h("div", { class: "play-foot" },
          h("span", { class: "play-cta" }, "Watch play →")));
    }));
    const prevBtn = h("button", { type: "button", class: "plays-nav-btn", id: "playsPrevBtn", "aria-label": "Previous top plays", disabled: true }, "Prev");
    const nextBtn = h("button", { type: "button", class: "plays-nav-btn", id: "playsNextBtn", "aria-label": "Next top plays", disabled: cards.length <= 1 }, "Next");
    const syncNav = () => {
      const maxScroll = Math.max(0, playsEl.scrollWidth - playsEl.clientWidth);
      prevBtn.disabled = playsEl.scrollLeft <= 2;
      nextBtn.disabled = maxScroll <= 2 || playsEl.scrollLeft >= maxScroll - 2;
      playsEl.classList.toggle("at-end", nextBtn.disabled);
    };
    const scrollByCard = (dir) => {
      const firstCard = playsEl.querySelector(".play");
      const step = firstCard ? Math.max(200, firstCard.getBoundingClientRect().width + 10) : 280;
      const reduced = typeof window !== "undefined" && window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      playsEl.scrollBy({ left: dir * step, behavior: reduced ? "auto" : "smooth" });
    };
    prevBtn.addEventListener("click", () => scrollByCard(-1));
    nextBtn.addEventListener("click", () => scrollByCard(1));
    playsEl.addEventListener("scroll", syncNav, { passive: true });
    let ro = null;
    if (typeof window !== "undefined") window.addEventListener("resize", syncNav, { passive: true });
    if (typeof ResizeObserver === "function") {
      ro = new ResizeObserver(syncNav);
      ro.observe(playsEl);
    }
    topPlaysCleanup = () => {
      if (typeof window !== "undefined") window.removeEventListener("resize", syncNav);
      if (ro) ro.disconnect();
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(syncNav);

    box.replaceChildren(
      h("div", { class: "top-plays-head" },
        h("div", { class: "top-plays-lead" },
          h("h2", { id: "topPlaysTitle" }, "Top Plays of the Season"),
          h("span", { class: "small muted" }, "Opens a few seconds early · unwatched matches show no team names.")),
        h("div", { class: "top-plays-actions" },
          h("div", { class: "plays-nav", role: "group", "aria-label": "Browse top plays" }, prevBtn, nextBtn),
          h("a", { class: "btn primary", id: "bestPlay", href: cards[0].href }, "▶ Watch the best play"))),
      playsEl);
    box.hidden = false;
  }

  const EXHIBITION_COPY = {
    swarm_8v8: {
      title: "Swarm 8v8",
      pill: "16 LIVE AI",
      twist: "8v8 · 16 operators",
      cta: "Watch 8v8 →",
      desc: "Eight operators a side. Zero-shot chaos across both bomb sites.",
    },
    ricochet_arena: {
      title: "Ricochet Arena",
      pill: "WALL BOUNCE",
      twist: "1-bounce bullets",
      cta: "Watch Ricochet →",
      desc: "Bullets ricochet once off solid walls — bank shots clear corners.",
    },
    total_blackout: {
      title: "Total Blackout",
      pill: "60° CONES",
      twist: "1.6× footsteps",
      cta: "Watch Blackout →",
      desc: "Tight flashlight vision and louder footsteps. Pure acoustic stalking.",
    },
  };

  function exhibitionEntries(manifest) {
    const battles = manifest && Array.isArray(manifest.battles) ? manifest.battles : [];
    const out = [];
    for (let i = 0; i < battles.length; i++) {
      if (L.isExhibition(battles[i])) out.push({ battle: i, meta: battles[i] });
    }
    return out;
  }

  function exhibitionStrip(manifest) {
    const sec = document.getElementById("exhibitionSec");
    if (!sec) return;
    const entries = exhibitionEntries(manifest);
    if (!entries.length) {
      sec.hidden = true;
      sec.replaceChildren();
      return;
    }
    const cards = entries.map(({ battle, meta }) => {
      const presetKey = typeof meta.preset_key === "string" ? meta.preset_key : "";
      const copy = EXHIBITION_COPY[presetKey] || null;
      const title = (typeof meta.preset_name === "string" && meta.preset_name.trim())
        || (copy && copy.title)
        || "Chaos Exhibition";
      const pill = copy ? copy.pill : "EXHIBITION";
      const twist = copy ? copy.twist : (presetKey ? presetKey.replace(/_/g, " ") : "Rule twist");
      const desc = (typeof meta.preset_desc === "string" && meta.preset_desc.trim())
        || (copy && copy.desc)
        || "Bonus rule-twist round outside Season 1 standings.";
      const cta = copy ? copy.cta : `Watch ${title} →`;
      const matchup = `${meta.blue_label || "Blue"} vs ${meta.red_label || "Red"}${meta.map_name ? ` · on ${meta.map_name}` : ""}`;
      return h("a", {
        class: "exh-card",
        href: watchHref(battle),
        "data-battle": String(battle),
        "data-exhibition": presetKey || (meta.preset_id != null ? String(meta.preset_id) : ""),
      },
      h("div", { class: "exh-badges" },
        h("span", { class: "exh-tag" }, pill),
        h("span", { class: "exh-twist" }, twist)),
      h("div", { class: "exh-title" }, title),
      h("div", { class: "exh-desc" }, desc),
      h("div", { class: "exh-meta" }, matchup),
      h("span", { class: "exh-cta" }, cta));
    });
    sec.replaceChildren(
      h("div", { style: "display:flex;flex-direction:column;gap:6px" },
        h("span", { class: "kicker" }, "CHAOS EXHIBITION · NON-LEAGUE"),
        h("h2", { id: "exhibitionTitle" }, "Chaos Exhibition"),
        h("p", { class: "muted", style: "max-width:820px" },
          "Bonus rule-twist rounds. Separate from Season 1 standings — watching one won't mark league matches watched.")),
      h("div", { class: "exh-grid" }, cards));
    sec.hidden = false;
  }

  const LIVE_HREF = "./?live=1";
  const LIVE_LABEL = "Play live 5v5 AI or Human Drop-In (WASD + Mouse) in your browser";
  const LIVE_PROBE_TIMEOUT_MS = 1500;
  const LIVE_HEAD_MAX_CHARS = 64 * 1024;
  let liveAvailable = false;

  // Detect `<meta name="tactiswarm-live" content="1">` inside `<head>` without parsing HTML.
  // Ignores HTML comments, `tactiswarm-live-v`, `content="0"`, and anything after `</head>`.
  function hasLiveMetaTag(htmlText) {
    if (typeof htmlText !== "string" || !htmlText) return false;
    const headEnd = htmlText.search(/<\/head\s*>/i);
    const slice = headEnd >= 0 ? htmlText.slice(0, headEnd) : htmlText;
    const withoutComments = slice.replace(/<!--[\s\S]*?-->/g, "");
    const metaTags = withoutComments.match(/<meta\b[^>]*>/gi);
    if (!metaTags) return false;
    for (const tag of metaTags) {
      const nameMatch = tag.match(/\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i);
      const name = nameMatch ? (nameMatch[1] ?? nameMatch[2] ?? nameMatch[3] ?? "").trim().toLowerCase() : "";
      if (name !== "tactiswarm-live") continue;
      const contentMatch = tag.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i);
      const content = contentMatch ? (contentMatch[1] ?? contentMatch[2] ?? contentMatch[3] ?? "").trim() : "";
      if (content === "1") return true;
    }
    return false;
  }

  // Probe whether this exported site ships browser Live Mode (`sim.wasm`).
  // Reads only `./index.html` up to `</head>` (always 200 OK on static exports, zero 404
  // console noise and zero WASM bytes fetched) unless overridden by a window flag or local meta.
  async function probeLiveAvailable(opts = {}) {
    const win = "window" in opts ? opts.window : (typeof window !== "undefined" ? window : null);
    if (win && typeof win.TACTISWARM_LIVE_AVAILABLE === "boolean") {
      return win.TACTISWARM_LIVE_AVAILABLE;
    }
    const doc = "document" in opts ? opts.document : (typeof document !== "undefined" ? document : null);
    if (doc && typeof doc.querySelector === "function") {
      if (doc.querySelector('meta[name="tactiswarm-live"][content="1"]')) return true;
      if (doc.querySelector('meta[name="tactiswarm-live"][content="0"]')) return false;
    }
    const fetchFn = "fetch" in opts ? opts.fetch : (typeof fetch === "function" ? fetch : null);
    if (!fetchFn) return false;
    const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : LIVE_PROBE_TIMEOUT_MS;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    let reader = null;
    try {
      const res = await fetchFn("./index.html", {
        cache: "no-cache",
        signal: controller ? controller.signal : undefined,
      });
      if (!res || !res.ok) return false;
      const ct = res.headers && typeof res.headers.get === "function" ? String(res.headers.get("content-type") || "") : "";
      if (ct && !/\b(?:text\/html|application\/xhtml\+xml)\b/i.test(ct)) return false;
      if (res.body && typeof res.body.getReader === "function") {
        reader = res.body.getReader();
        const decoder = typeof TextDecoder === "function" ? new TextDecoder("utf-8") : null;
        let head = "";
        while (head.length < LIVE_HEAD_MAX_CHARS) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value != null) {
            head += decoder ? decoder.decode(value, { stream: true }) : String(value);
          }
          if (/<\/head\s*>/i.test(head)) {
            reader.cancel().catch(() => {});
            reader = null;
            break;
          }
        }
        if (decoder) head += decoder.decode();
        return hasLiveMetaTag(head);
      }
      if (typeof res.text === "function") {
        const text = await res.text();
        return hasLiveMetaTag(text);
      }
      return false;
    } catch (_err) {
      return false;
    } finally {
      if (timer != null) clearTimeout(timer);
      if (reader) reader.cancel().catch(() => {});
    }
  }

  function livePillLink() {
    return h("a", {
      class: "live-pill",
      href: LIVE_HREF,
      "data-live-cta": "",
      "aria-label": LIVE_LABEL,
      title: LIVE_LABEL,
    },
    h("span", { class: "live-pill-dot", "aria-hidden": "true" }),
    "Play Live ",
    h("span", { class: "live-beta" }, "BETA"));
  }

  function syncTrainLiveLink() {
    if (typeof document === "undefined" || typeof document.querySelector !== "function") return;
    const links = document.querySelector(".train-links");
    if (!links) return;
    const existing = links.querySelector("[data-live-train-link]");
    if (!liveAvailable) {
      if (existing) existing.remove();
      return;
    }
    if (existing) return;
    links.append(h("a", {
      class: "small train-live-link",
      href: LIVE_HREF,
      "data-live-train-link": "",
      "aria-label": LIVE_LABEL,
    }, "No local setup? Play Live (Beta) →"));
  }

  let rerender = () => {};
  let activeHistoryCtrl = null;

  function render(manifest) {
    rerender = (focusSel) => {
      render(manifest);
      const el = focusSel && document.querySelector(focusSel);
      if (el) el.focus({ preventScroll: true });
    };
    const idx = L.index(manifest);
    const league = idx.league;
    const progress = L.loadProgress(league);
    // Results already shown (also when ticked before Pick'Em existed): no new picks.
    if (progress.reveal) L.sealPicks(league);
    const rev = L.revealed(idx, progress);
    const total = L.leagueBattleCount(manifest);
    const exhCount = exhibitionEntries(manifest).length;
    const isExplicitFollow = Boolean(followedTeam && idx.teams.has(followedTeam));
    if (followedTeam && !isExplicitFollow) followedTeam = null;
    currentSetFollow = (nextId, focusSel) => {
      const clean = nextId == null || nextId === "" ? null : L.normalizeTeamId(String(nextId), idx);
      L.saveFollowedTeam(clean, idx);
      L.syncTeamUrl(clean);
      followedTeam = clean;
      matchFilter = "team";
      rerender(focusSel);
    };
    const focus = isExplicitFollow ? followedTeam : league.focus_team;
    const team = (id) => idx.teams.get(id) || { id, name: id };
    const name = (id) => team(id).name;
    const regularDays = league.standings_after.length;
    const regularDone = rev.all || rev.day >= regularDays;
    const tps = (league.rules && league.rules.ticks_per_second) || 20;
    const followedBattles = isExplicitFollow ? L.teamBattles(idx, followedTeam, rev) : [];
    const nextUnwatchedFollowed = isExplicitFollow ? followedBattles.find((b) => b > progress.done) : null;
    const nextBattle = progress.done + 1 < total ? Math.max(0, progress.done + 1) : null;
    const heroBattle = isExplicitFollow && nextUnwatchedFollowed != null ? nextUnwatchedFollowed : nextBattle;
    const current = heroBattle != null ? idx.battleOf.get(heroBattle) : null;
    const seasonCurrent = nextBattle != null ? idx.battleOf.get(nextBattle) : null;
    const rows = L.standingsAt(league, rev.tableDay);
    const rowOf = (id) => rows.find((r) => r.team === id);
    const isNewMap = new Map(league.maps.map((m) => [m.map_id, m.new_for_focus === true]));
    const focusMatches = L.teamMatches(idx, focus);
    const shownFocus = focusMatches.filter((m) => rev.shown.has(m.id));
    const lastShownFocus = shownFocus[shownFocus.length - 1];
    const focusRating = lastShownFocus ? lastShownFocus.rating_after[focus] : team(focus).start_rating;
    const focusRec = L.teamRecord(idx, rev, focus);
    const learned = league.teams.filter((t) => t.kind === "learned");
    const scripted = league.teams.filter((t) => t.kind === "scripted");

    document.getElementById("seasonPill").textContent =
      `SEASON ${league.season} · ${new Set(league.matches.map((m) => m.map_id)).size} MAPS · ${league.teams.length} TEAMS`;
    document.getElementById("howTeams").textContent =
      `${league.teams.length} teams. ${learned.length} are AI teams that learned by playing against themselves; ` +
      `${scripted.length} follow fixed scripts (${scripted.map((t) => `${t.name}: ${t.bot}`).join(", ")}).`;
    const watchTop = document.getElementById("watchTop");
    if (isExplicitFollow && followedBattles.length > 0) {
      const target = nextUnwatchedFollowed != null ? nextUnwatchedFollowed : followedBattles[0];
      watchTop.textContent = nextUnwatchedFollowed != null ? `Watch ${name(focus)}` : `Replay ${name(focus)}`;
      watchTop.href = watchHref(target);
    } else if (nextBattle == null) {
      watchTop.textContent = "Watch the season again";
      watchTop.href = watchHref(0);
    } else {
      watchTop.textContent = progress.done < 0 ? "Watch the season" : `Continue: ${L.stageLabel(current.match)}`;
      watchTop.href = watchHref(nextBattle);
    }

    topPlaysStrip(manifest, idx, rev, current, name);

    // --- Hero: the next match to watch, or the champion once everything was seen.
    const heroRow = document.getElementById("heroRow");
    heroRow.replaceChildren();
    const posText = (id) => {
      const row = rowOf(id);
      if (rev.tableDay > 0 && row) return `${L.ordinal(row.position)} in the table · ${row.won} won, ${row.lost} lost`;
      return `Rating ${Math.round(team(id).start_rating)}`;
    };
    if (current) {
      const m = current.match;
      // Final or 3rd place whose teams would give away unwatched semi results.
      const hidden = L.sidesHidden(idx, m, rev);
      const nm = (id) => L.sideName(idx, m, id, hidden);
      const before = { [m.home]: 0, [m.away]: 0 };
      const tiles = [];
      for (const r of m.rounds) {
        if (!Number.isInteger(r.battle)) continue;
        if (r.battle < heroBattle) {
          if (r.winner in before) before[r.winner] += 1;
          tiles.push(h("div", { class: "round" },
            h("span", { class: "k" }, `Round ${r.n} · ${nm(r.attacker)} attack`),
            h("span", { style: `font-weight:700;color:${r.winner === focus ? FOCUS : "var(--text)"}` },
              r.winner ? `${nm(r.winner)} won · ${L.reasonText(r.win_reason)} ${L.clock(r.ticks, tps)}` : "Draw")));
        } else if (r.battle === heroBattle) {
          tiles.push(h("div", { class: "round now" },
            h("span", { class: "k" }, `Round ${r.n} · ${nm(r.attacker)} attack`),
            h("span", { style: "font-weight:700;color:var(--accent)" }, "Up next")));
        }
      }
      const shownRounds = tiles.length;
      for (let n = shownRounds + 1; n <= Math.max(3, shownRounds); n++) {
        const attacker = n === 1 ? m.home : n === 2 ? m.away : null;
        tiles.push(h("div", { class: "round later" },
          h("span", { class: "k" }, `Round ${n} · if needed`),
          h("span", { class: "muted", style: "font-weight:600" }, attacker ? `${nm(attacker)} would attack` : "Sides drawn by lot")));
      }
      // Spoiler guard: when jumping straight to a later matchday (e.g. following a team
      // whose first filmed match is on MD2+), hide m.rating_before-derived odds & Pick'Em
      // percentages until prior matchdays are revealed so unrevealed Elo shifts never leak.
      const ratingsAhead = !rev.all && (m.stage === "regular" ? m.matchday > rev.tableDay + 1 : rev.tableDay < regularDays);
      const p = L.expectedScore(m.rating_before[m.home], m.rating_before[m.away]);
      const pct = Math.round(p * 100);
      // Placeholders are longer than team names: a smaller size keeps them on one line.
      const nameStyle = (id) => (hidden ? "font-size:22px" : id === focus ? `color:${FOCUS}` : "");
      const sub = (id) => (hidden ? (id === m.home ? "1st v 4th" : "2nd v 3rd") : posText(id));
      const started = before[m.home] + before[m.away] > 0 || m.rounds.some((r) => r.battle != null && r.battle < heroBattle);
      const primaryCtaLabel = isExplicitFollow && nextUnwatchedFollowed != null
        ? (started ? `Continue ${name(focus)}` : `Watch ${name(focus)}`)
        : (started ? "Continue the match" : "Watch the match");
      // A <div>, not a link: the Pick'Em buttons inside it must not navigate (issue #390).
      heroRow.append(h("div", { class: "hero" },
        h("div", { style: "display:flex;flex-wrap:wrap;align-items:center;gap:10px" },
          h("span", { class: "tag" }, started ? "IN PROGRESS" : "UP NEXT"),
          h("span", { class: "kicker" }, `${L.stageLabel(m)} · on ${m.map_name}${isNewMap.get(m.map_id) ? " (new map)" : ""} · first to 2 rounds`)),
        h("div", { class: "vs" },
          h("div", { class: "col" }, h("div", { class: "name", style: nameStyle(m.home) }, nm(m.home)), h("div", { class: "sub" }, sub(m.home))),
          h("div", { class: "col", style: "align-items:center" },
            h("div", { class: "score" }, `${before[m.home]} `, h("span", {}, ":"), ` ${before[m.away]}`),
            h("div", { class: "sub" }, `ROUND ${shownRounds} NEXT`)),
          h("div", { class: "col r" }, h("div", { class: "name", style: nameStyle(m.away) }, nm(m.away)), h("div", { class: "sub" }, sub(m.away)))),
        // The win chance comes from the two teams' ratings: left out while teams or prior ratings are hidden.
        hidden
          ? h("div", { class: "small muted" }, "Both teams stay hidden until the match starts, so the semi-final results are not given away.")
          : ratingsAhead
            ? h("div", { class: "small muted", "data-ratings-hidden": "" }, "Pre-match win odds appear once earlier matchdays are revealed.")
            : h("div", { style: "display:flex;flex-direction:column;gap:8px" },
                h("div", { class: "sub", style: "display:flex;flex-wrap:wrap;justify-content:space-between;gap:4px 12px;font:600 12px var(--mono);color:var(--muted)" },
                  h("span", {}, "Chance to win, before the match (from ratings)"), h("span", {}, `${pct}% · ${100 - pct}%`)),
                // Followed team's share in its colour; the opponent's in grey.
                h("div", { class: "bar", role: "img", "aria-label": `${name(m.home)} ${pct}%, ${name(m.away)} ${100 - pct}%` },
                  h("div", { style: `width:${pct}%;background:${m.home === focus ? FOCUS : "#94a3b8"}` }),
                  h("div", { style: `flex:1;background:${m.away === focus ? FOCUS : "#475569"}` }))),
        hidden || ratingsAhead ? null : pickRow(idx, m, rev, nm),
        h("div", { class: "rounds" }, tiles),
        h("div", { class: "hero-actions" },
          h("a", { class: "btn primary big", href: watchHref(heroBattle) }, primaryCtaLabel),
          liveAvailable ? livePillLink() : null,
          exhCount > 0
            ? h("a", { class: "exh-pill", href: "#exhibitionSec", "data-exhibition-anchor": "" },
                h("span", { class: "exh-pill-dot", "aria-hidden": "true" }, "✦ "),
                `Chaos Exhibition · ${exhCount} mode${exhCount === 1 ? "" : "s"} ↓`)
            : null),
        liveAvailable
          ? h("div", { class: "hero-live-note", "data-live-note": "" },
              "Or jump straight into a live 5v5 match — drop in anytime with WASD + Mouse.")
          : null));
    } else {
      const fin = league.matches.find((m) => m.stage === "final");
      const heroActions = [];
      if (fin && L.filmedBattles(fin).length) {
        heroActions.push(h("a", { class: "btn primary big", href: watchHref(L.filmedBattles(fin)[0]) }, "Watch the final again"));
      }
      if (liveAvailable) {
        heroActions.push(livePillLink());
      }
      if (exhCount > 0) {
        heroActions.push(h("a", { class: "btn big", href: "#exhibitionSec" }, "Chaos Exhibition →"));
      }
      heroRow.append(h("div", { class: "hero" },
        h("span", { class: "kicker" }, "Season complete"),
        h("div", { class: "name", style: "font-size:30px;font-weight:800" }, league.champion ? `Champion: ${name(league.champion)}` : "No champion"),
        fin ? h("div", { class: "muted" }, `Final on ${fin.map_name}: ${name(fin.home)} ${fin.score[fin.home]}–${fin.score[fin.away]} ${name(fin.away)}`) : null,
        heroActions.length ? h("div", { class: "hero-actions" }, heroActions) : null,
        liveAvailable
          ? h("div", { class: "hero-live-note", "data-live-note": "" },
              "Or jump straight into a live 5v5 match — drop in anytime with WASD + Mouse.")
          : null));
    }
    syncTrainLiveLink();

    // --- Followed team card.
    const ft = team(focus);
    const ftAttr = L.modelAttribution(ft);
    const winRate = ft.eval && Number(ft.eval.mean_win_rate_pct);
    const ratings = [ft.start_rating, ...shownFocus.map((m) => m.rating_after[focus])];
    const lo = Math.min(...ratings) - 10;
    const hi = Math.max(...ratings) + 10;
    const pts = ratings.map((r, i) => `${10 + (ratings.length > 1 ? (i * 280) / (ratings.length - 1) : 140)},${50 - ((r - lo) / (hi - lo)) * 40}`);
    const won = shownFocus.filter((m) => m.winner === focus).length;
    const delta = Math.round(focusRating - ft.start_rating);
    const fRow = rowOf(focus);
    heroRow.append(h("div", { class: "side" },
      h("div", { class: "follow-head" },
        h("div", { class: "kicker" }, "Following"),
        h("div", { class: "follow-head-controls" },
          followSelect(league.teams, "heroFollowSelect", "Follow a team"),
          isExplicitFollow
            ? (() => {
                const clr = h("button", {
                  type: "button",
                  class: "follow-clear-btn",
                  id: "heroFollowClear",
                  "aria-label": `Stop following ${ft.name}`,
                  title: `Stop following ${ft.name}`,
                }, "×");
                clr.addEventListener("click", () => currentSetFollow(null, "#heroFollowSelect"));
                return clr;
              })()
            : null)),
      h("div", { style: "display:flex;align-items:center;gap:14px" },
        svg("svg", { width: "52", height: "52", viewBox: "0 0 52 52", "aria-hidden": "true" },
          svg("polygon", { points: "26,3 46,14.5 46,37.5 26,49 6,37.5 6,14.5", fill: "none", stroke: FOCUS, "stroke-width": "3" }),
          svg("polygon", { points: "26,15 36,20.5 36,31.5 26,37 16,31.5 16,20.5", fill: FOCUS })),
        h("div", { style: "display:flex;flex-direction:column;gap:4px;min-width:0" },
          h("div", { style: "font-size:24px;font-weight:800" }, ft.name),
          h("div", { class: "small muted" }, ft.kind === "scripted" ? teamTypeLabel(ft) : (focus === league.focus_team ? "Our best self-taught AI" : "Self-taught AI")),
          h("span", { class: "model-pill", "data-focus-model": "", title: ftAttr.tooltip }, ftAttr.label))),
      isExplicitFollow && followedBattles.length === 0
        ? h("div", { class: "small muted", "data-follow-empty": "" },
            `No filmed matches for ${ft.name} in this export — results update as you watch the season.`)
        : null,
      ftAttr.chips.length
        ? h("div", { class: "model-chips" }, ftAttr.chips.map((c) => h("span", { class: "spec-chip", title: c.title }, c.text)))
        : null,
      h("div", { class: "stats3" },
        h("div", {}, h("b", {}, String(Math.round(focusRating))), h("span", {}, `Rating (${delta >= 0 ? "+" : "−"}${Math.abs(delta)} this season)`)),
        h("div", {}, h("b", {}, rev.tableDay > 0 && fRow ? L.ordinal(fRow.position) : "—"), h("span", {}, "In the table")),
        h("div", {}, h("b", {}, `${won}–${shownFocus.length - won}`), h("span", {}, "Matches won–lost"))),
      svg("svg", { viewBox: "0 0 300 70", style: "width:100%;height:70px", role: "img", "aria-label": `Rating over the season: ${ratings.map((r) => Math.round(r)).join(", ")}` },
        ratings.length === 1
          ? svg("line", { x1: "10", y1: "30", x2: "290", y2: "30", stroke: "#2e4568", "stroke-width": "1.5", "stroke-dasharray": "4 4", "data-elo-baseline": "" })
          : svg("polyline", { points: pts.join(" "), fill: "none", stroke: FOCUS, "stroke-width": "3" }),
        svg("circle", { cx: pts[pts.length - 1].split(",")[0], cy: pts[pts.length - 1].split(",")[1], r: "5", fill: FOCUS }),
        svg("text", { x: "10", y: "66", fill: "#8ca0bc", "font-size": "11", "font-family": "monospace" }, `start ${Math.round(ft.start_rating)}`),
        svg("text", { x: "290", y: "66", fill: "#8ca0bc", "font-size": "11", "font-family": "monospace", "text-anchor": "end" },
          shownFocus.length ? `after ${L.stageLabel(lastShownFocus).toLowerCase()}` : "season start")),
      h("div", { class: "small muted" },
        "Ratings work like chess Elo ratings. ",
        Number.isFinite(winRate) ? `${ft.name} starts from its test results: it won ${Math.round(winRate)}% of its test rounds against the scripted teams. ` : "",
        "Scripted teams start at 1400, and every match moves both teams' ratings.")));

    // --- Chaos exhibition strip (non-league bonus battles).
    exhibitionStrip(manifest);

    // --- The followed team's season (or full schedule when "All matches" is toggled).
    const seasonSec = document.getElementById("seasonSec");
    const regularFocus = focusMatches.filter((m) => m.stage === "regular");
    const playoffFocus = focusMatches.filter((m) => m.stage !== "regular");
    const finalMatch = league.matches.find((m) => m.stage === "final");
    const showAllMatches = matchFilter === "all";
    const knockoutOpened = regularDone || Boolean(seasonCurrent && seasonCurrent.match.stage !== "regular");
    const teamTileMatches = [...regularFocus];
    if (knockoutOpened) {
      // A final or 3rd-place tile of the followed team, before its semi is watched, would
      // tell which of the two it reached: the generic final tile below stands in for it.
      teamTileMatches.push(...playoffFocus.filter((m) => !L.sidesHidden(idx, m, rev)));
      if (finalMatch && !teamTileMatches.includes(finalMatch)) teamTileMatches.push(finalMatch);
    }
    const allTileMatches = league.matches.filter((m) => {
      if (m.stage === "regular") return true;
      return knockoutOpened;
    });
    const tileMatches = showAllMatches ? allTileMatches : teamTileMatches;
    const tiles = tileMatches.map((m) => {
      const hidden = L.sidesHidden(idx, m, rev);
      const involvesFocus = !hidden && (m.home === focus || m.away === focus);
      const opp = !showAllMatches && !hidden ? (m.home === focus ? m.away : m.away === focus ? m.home : null) : null;
      const shown = rev.shown.has(m.id);
      const filmed = L.filmedBattles(m);
      const first = filmed[0];
      const isCurrent = Boolean(current && current.match.id === m.id && Number.isInteger(first));
      let chip;
      let cls = "tile";
      let cta = null;
      if (isExplicitFollow && involvesFocus) cls += " is-followed";
      if (isExplicitFollow && showAllMatches && !involvesFocus) cls += " is-dimmed";
      if (!filmed.length) cls += " is-result-only";
      if (shown) {
        if (opp) {
          const w = m.winner === focus;
          chip = h("span", { class: `res ${w ? "win" : "loss"}` }, `${w ? "Won" : "Lost"} ${m.score[focus]}–${m.score[opp]}`);
        } else {
          chip = h("span", { class: "res" }, `${name(m.winner)} won ${m.score[m.winner]}–${m.score[m.loser]}`);
        }
        cta = filmed.length ? "Result and replays →" : "Result only";
      } else if (isCurrent) {
        cls += " next";
        chip = h("span", { class: "res next" }, "Up next");
        cta = "Watch →";
      } else {
        cls += " later";
        chip = h("span", { class: "res" }, filmed.length ? "Later" : "Result only");
      }
      const body = [
        h("span", { class: "kicker" }, L.stageLabel(m)),
        h("span", { class: "opp" }, opp ? `vs ${name(opp)}` : `${L.sideName(idx, m, m.home, hidden)} vs ${L.sideName(idx, m, m.away, hidden)}`),
        h("span", { class: "small muted" }, `on ${m.map_name}`),
        isNewMap.get(m.map_id) ? h("span", { class: "chip", style: "align-self:flex-start" }, "New map") : null,
        chip,
        cta ? h("span", { class: "cta" }, cta) : null,
      ];
      return cta && Number.isInteger(first)
        ? h("a", { class: cls, href: watchHref(first), "data-match-id": m.id }, body)
        : h("div", { class: cls, "data-match-id": m.id }, body);
    });
    if (!knockoutOpened) {
      tiles.push(h("div", { class: "tile later" },
        h("span", { class: "kicker" }, "Knockout"),
        h("span", { class: "opp" }, "Semi-finals and final"),
        h("span", { class: "small muted" }, "for the top 4 after the last matchday"),
        h("span", { class: "res" }, "Later")));
    }
    const shownRegular = regularFocus.filter((m) => rev.shown.has(m.id));
    const wonRegular = shownRegular.filter((m) => m.winner === focus).length;
    // Spoiler guard: never leak unrevealed playoff reach in the match count or record line.
    const visibleFocusMatches = teamTileMatches.filter((m) => !L.sidesHidden(idx, m, rev) && (m.home === focus || m.away === focus));
    const visibleFilmedMatches = visibleFocusMatches.filter((m) => L.filmedBattles(m).length > 0).length;
    const onlyBtn = h("button", {
      type: "button",
      class: "follow-seg-btn",
      id: "filterOnlyTeam",
      "aria-pressed": !showAllMatches ? "true" : "false",
    }, `Only ${ft.name} (${visibleFocusMatches.length})`);
    onlyBtn.addEventListener("click", () => {
      matchFilter = "team";
      rerender("#filterOnlyTeam");
    });
    const allBtn = h("button", {
      type: "button",
      class: "follow-seg-btn",
      id: "filterAllMatches",
      "aria-pressed": showAllMatches ? "true" : "false",
    }, `All matches (${allTileMatches.length})`);
    allBtn.addEventListener("click", () => {
      matchFilter = "all";
      rerender("#filterAllMatches");
    });
    const toolbar = h("div", {
      class: `follow-toolbar${isExplicitFollow ? " is-active" : ""}`,
      role: "region",
      "aria-label": "Team schedule filter",
    },
    h("div", { class: "follow-toolbar-left" },
      followSelect(league.teams, "scheduleFollowSelect", "Filter season schedule by team"),
      isExplicitFollow
        ? h("span", { class: "follow-pill", "data-following-pill": followedTeam },
            `Following: ${ft.name}`,
            (() => {
              const x = h("button", {
                type: "button",
                id: "scheduleFollowClear",
                "aria-label": `Stop following ${ft.name}`,
                title: "Show all teams",
              }, "×");
              x.addEventListener("click", () => currentSetFollow(null, "#scheduleFollowSelect"));
              return x;
            })())
        : h("span", { class: "small muted" }, `Season focus: ${ft.name} — pick any team to follow.`)),
    h("div", { class: "follow-seg", role: "group", "aria-label": "Match list filter" }, onlyBtn, allBtn));

    const visibleRemaining = visibleFocusMatches.filter((m) => !rev.shown.has(m.id)).length;
    const recordParts = [
      `${focusRec.won} won · ${focusRec.lost} lost · ${visibleRemaining} to reveal`,
      `${visibleFilmedMatches} filmed`,
    ];
    if (isExplicitFollow && knockoutOpened && focusRec.playoff.some((m) => !L.sidesHidden(idx, m, rev))) {
      recordParts.push(`includes ${focusRec.playoff.filter((m) => !L.sidesHidden(idx, m, rev)).length} knockout`);
    }
    const hasPlayoffTile = teamTileMatches.some((m) => m.stage !== "regular");
    const scheduleHeading = showAllMatches
      ? `All matches · ${allTileMatches.length} scheduled`
      : hasPlayoffTile
        ? `Season schedule · ${teamTileMatches.length} matches`
        : `Regular season · ${regularFocus.length} matches`;
    const scheduleSummary = showAllMatches
      ? (isExplicitFollow ? `${ft.name}'s matches highlighted · ${recordParts.join(" · ")}` : `${rev.shown.size} revealed · ${allTileMatches.length - rev.shown.size} hidden`)
      : hasPlayoffTile
        ? `${focusRec.won} won · ${focusRec.lost} lost · ${visibleRemaining} to watch`
        : `${wonRegular} won · ${shownRegular.length - wonRegular} lost · ${regularFocus.length - shownRegular.length} to watch`;
    seasonSec.replaceChildren(
      h("div", { style: "display:flex;flex-direction:column;gap:8px" },
        h("h2", {}, showAllMatches ? "Full season schedule" : `${ft.name}'s season, match by match`),
        h("p", { class: "muted", style: "max-width:820px" },
          showAllMatches
            ? `Every scheduled match across the season. ${isExplicitFollow ? `${ft.name}'s matches are highlighted. ` : ""}Matches without video show results once their matchday is revealed.`
            : `${ft.name} plays every other team once, one match per matchday, each on a different map. The first team to win 2 rounds wins the match; a drawn round counts for nobody, and after ${(league.rules && league.rules.max_rounds) || 5} rounds the team ahead (then on kills) takes it.`),
        [...isNewMap.values()].some(Boolean)
          ? h("div", { class: "small muted", style: "display:flex;flex-wrap:wrap;align-items:center;gap:8px" },
              h("span", { class: "chip" }, "New map"), `${ft.name} never trained on this map, so it tests what it learned rather than what it memorised.`)
          : null),
      toolbar,
      isExplicitFollow
        ? h("div", { class: "follow-record-line", "data-follow-record": "" },
            h("b", {}, `${ft.name}`),
            h("span", {}, `${focusRec.won}–${focusRec.lost} revealed · ${visibleFilmedMatches} filmed match${visibleFilmedMatches === 1 ? "" : "es"}`),
            visibleFilmedMatches > 0 && (nextUnwatchedFollowed != null || followedBattles.length > 0)
              ? h("a", { class: "cta", href: watchHref(nextUnwatchedFollowed != null ? nextUnwatchedFollowed : followedBattles[0]) },
                  nextUnwatchedFollowed != null ? `Watch ${ft.name}'s next match →` : `Replay ${ft.name}'s matches →`)
              : null)
        : null,
      h("div", { style: "display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:8px" },
        h("h3", {}, scheduleHeading),
        h("span", { class: "small muted" }, scheduleSummary)),
      h("div", { class: "tiles" }, tiles));

    // --- Knockout tree.
    const treeSec = document.getElementById("treeSec");
    const semis = league.matches.filter((m) => m.stage === "semi");
    const third = league.matches.find((m) => m.stage === "third");
    const top4 = regularDone ? L.standingsAt(league, regularDays).slice(0, 4) : rows.slice(0, 4);
    const rest = (regularDone ? L.standingsAt(league, regularDays) : rows).slice(4);
    const focusCls = (ids) => (ids.includes(focus) ? "node focus" : "node");
    const matchNode = (m, label, fallback, projected) => {
      if (!m || projected) {
        return h("div", { class: projected && projected.length ? focusCls(projected) : "node tbd" },
          h("div", { class: "k" }, label), fallback);
      }
      const shown = rev.shown.has(m.id);
      const side = (id) => h("span", { class: shown && m.winner === id ? "won" : "" }, name(id), shown && m.winner === id ? " ✓" : "");
      return h("div", { class: focusCls([m.home, m.away]) },
        h("div", { class: "k" }, label), side(m.home), shown ? ` ${m.score[m.home]}–${m.score[m.away]} ` : " vs ", side(m.away),
        h("div", { class: "small muted" }, `on ${m.map_name}`));
    };
    const semiLabel = ["Semi-final 1 · 1st v 4th", "Semi-final 2 · 2nd v 3rd"];
    const semiCol = regularDone
      ? semis.map((m, i) => matchNode(m, semiLabel[i]))
      : [[0, 3], [1, 2]].map(([a, b], i) => {
          const ids = [top4[a] && top4[a].team, top4[b] && top4[b].team].filter(Boolean);
          return matchNode(null, semiLabel[i], `${ids.map(name).join(" vs ")}`, ids);
        });
    const semisShown = semis.length === 2 && semis.every((m) => rev.shown.has(m.id));
    const finalNode = semisShown && finalMatch
      ? matchNode(finalMatch, `Final · on ${finalMatch.map_name}`)
      : matchNode(null, `Final${finalMatch ? ` · on ${finalMatch.map_name}` : ""}`, "Winner of semi 1 vs winner of semi 2");
    const thirdNode = semisShown && third
      ? matchNode(third, `3rd place · on ${third.map_name}`)
      : matchNode(null, `3rd place${third ? ` · on ${third.map_name}` : ""}`, "Loser of semi 1 vs loser of semi 2");
    const champShown = finalMatch && rev.shown.has(finalMatch.id);
    treeSec.replaceChildren(
      h("div", { style: "display:flex;flex-wrap:wrap;align-items:center;gap:10px 14px" },
        h("h2", { id: "treeTitle" }, `From ${league.teams.length} teams to 1 champion`),
        h("span", { class: "pill" }, regularDone ? "FINAL TABLE" : rev.tableDay > 0 ? `IF THE SEASON ENDED AFTER MATCHDAY ${rev.tableDay}` : "BY STARTING RATING")),
      h("p", { class: "muted small" }, "1. Everyone plays everyone once, then teams are ranked by matches won. 2. The top 4 play semi-finals. 3. The two winners play the final; the two losers play for 3rd place."),
      h("div", { class: "tree" },
        h("div", { class: "col" }, h("div", { class: "kicker" }, "1 · Regular season"),
          top4.map((r) => h("div", { class: focusCls([r.team]) }, h("span", { class: "k" }, L.ordinal(r.position)), " ", h("b", {}, name(r.team)))),
          h("div", { class: "node tbd small" }, h("div", { class: "k" }, "Out"), rest.map((r) => name(r.team)).join(", "))),
        h("div", { class: "col" }, h("div", { class: "kicker" }, `2 · Semi-finals${semis[0] ? ` · on ${semis[0].map_name}` : ""}`), semiCol),
        h("div", { class: "col" }, h("div", { class: "kicker" }, "3 · Final"), finalNode, thirdNode),
        h("div", { class: "col" }, h("div", { class: "kicker" }, "Champion"),
          champShown
            ? h("div", { class: focusCls([league.champion]) }, h("b", { style: "font-size:18px" }, `🏆 ${name(league.champion)}`))
            : h("div", { class: "node tbd" }, "To be decided by the final"))));

    // --- Standings, other results, season facts.
    const tableRow = document.getElementById("tableRow");
    const formHtml = (form) => h("span", { class: "form", style: `color:${form.length && form[form.length - 1] === "W" ? "var(--win)" : "var(--muted)"}` },
      form.slice(-3).join(" ") || "—");
    const tbody = h("tbody", {}, rows.map((r) => {
      const tm = team(r.team);
      const attr = L.modelAttribution(tm);
      return h("tr", { class: r.team === focus ? "focus" : null },
        h("td", { class: "n" }, String(r.position)),
        h("th", { scope: "row" },
          h("div", { class: "team-cell" },
            h("div", { class: "team-title-row" },
              h("span", {}, name(r.team)),
              h("span", { class: "desc" }, teamTypeLabel(tm) + (r.team === focus ? " · followed" : "")),
              followButton(r.team, name(r.team), "table")),
            h("div", { class: "model-chips" },
              h("span", { class: "model-pill", title: attr.tooltip }, attr.label),
              attr.meanWrPct != null ? h("span", { class: "spec-chip", title: "eval_s23 mean win rate vs bots" }, `${attr.meanWrPct.toFixed(1)}%`) : null,
              attr.nanoMedianMs != null ? h("span", { class: "spec-chip", title: "Nano CPU B=5 median latency" }, `${attr.nanoMedianMs.toFixed(2)} ms`) : null),
            renderModelSpecDetails(tm))),
        h("td", { class: "n" }, String(Math.round(r.rating))),
        h("td", { class: "n" }, `${r.won}–${r.lost}`),
        h("td", { class: "n" }, `${r.round_diff > 0 ? "+" : r.round_diff < 0 ? "−" : ""}${Math.abs(r.round_diff)}`),
        h("td", {}, formHtml(r.form)));
    }));
    const elsewhere = rev.day > 0
      ? league.matches.filter((m) => m.matchday === rev.day && m.stage === "regular" && m.home !== focus && m.away !== focus)
      : [];
    const roundsPlayed = league.matches.reduce((n, m) => n + m.rounds.length, 0);
    const reveal = h("input", { type: "checkbox", id: "revealAll", checked: progress.reveal ? true : null });
    reveal.addEventListener("change", () => {
      L.saveProgress(league, { ...L.loadProgress(league), reveal: reveal.checked });
      render(manifest);
      if (activeHistoryCtrl) {
        if (!reveal.checked && typeof activeHistoryCtrl.resetArchiveReveal === "function") {
          activeHistoryCtrl.resetArchiveReveal();
        }
        activeHistoryCtrl.render();
      }
    });
    tableRow.replaceChildren(
      h("div", { style: "flex:2 1 640px;min-width:0;display:flex;flex-direction:column;gap:14px" },
        h("h2", {},
          rev.tableDay > 0 ? `Standings after matchday ${rev.tableDay} ` : "Teams, by starting rating ",
          h("span", { class: "pill", id: "seasonEloScaleBadge", style: "vertical-align:middle" }, "Season Elo")),
        h("div", { class: "tablewrap", tabindex: "0", role: "region", "aria-label": "League standings table" }, h("table", { class: "st" },
          h("thead", {}, h("tr", {}, ["#", "Team · type", "Rating", "W–L", "Rounds ±", "Last 3"].map((t) => h("th", { scope: "col" }, t)))),
          tbody)),
        h("div", { class: "small muted" }, "Ranked by matches won, then rounds won minus lost, then rounds won, then rating. The top 4 reach the knockout."),
        gridBox(idx, rev, rows.map((r) => r.team), name, focus)),
      h("div", { style: "flex:1 1 340px;min-width:0;display:flex;flex-direction:column;gap:14px" },
        elsewhere.length ? h("h2", {}, `Elsewhere on matchday ${rev.day}`) : null,
        elsewhere.length ? h("div", { class: "list" }, elsewhere.map((m) => h("div", {},
          h("span", {}, `${name(m.home)} `, h("b", {}, `${m.score[m.home]}–${m.score[m.away]}`), ` ${name(m.away)}`),
          h("span", { class: "small muted", style: "font-family:var(--mono)" }, m.featured ? "filmed" : "result only")))) : null,
        h("div", { class: "small muted" }, `Only ${name(league.focus_team)}'s matches and the final are filmed; the other matches are recorded for the table.`),
        endingsBox(idx, rev, focus, ft.name),
        favouritesBox(idx, rev),
        pickemBox(idx, rev),
        identitiesBox(idx, rev, rows.map((r) => r.team), name, tps),
        h("div", { class: "box" },
          h("div", { class: "kicker" }, "Season build"),
          h("div", { class: "small", style: "color:var(--soft)" },
            `Recorded ${league.recorded_on || "—"} · ${roundsPlayed} rounds · ${learned.length} trained AI teams and ${scripted.length} scripted teams · ${total} rounds filmed${exhCount > 0 ? ` · ${exhCount} exhibition${exhCount === 1 ? "" : "s"}` : ""}`),
          h("div", { class: "small" }, "Want to beat ", ft.name, "? ", h("a", { href: "#train" }, "Train your own AI →")),
          h("label", { class: "toggle" }, reveal, "Show every result (spoilers)"),
          h("div", { class: "small muted" }, "Results you have not watched yet stay hidden. Your progress is kept in this browser only."))));
    renderRosterSection(league, focus);
  }

  function wireViewTabs(getManifest, historyCtrl) {
    const tabSeason = document.getElementById("tabSeason");
    const tabHistory = document.getElementById("tabHistory");
    const seasonPanel = document.getElementById("seasonPanel");
    const historyPanel = document.getElementById("historyPanel");
    const topPlays = document.getElementById("topPlays");
    if (!tabSeason || !tabHistory || !seasonPanel || !historyPanel) return;

    const activate = (which, updateHash, moveFocus) => {
      const showHistory = which === "history";
      tabSeason.setAttribute("aria-selected", showHistory ? "false" : "true");
      tabHistory.setAttribute("aria-selected", showHistory ? "true" : "false");
      tabSeason.setAttribute("tabindex", showHistory ? "-1" : "0");
      tabHistory.setAttribute("tabindex", showHistory ? "0" : "-1");
      seasonPanel.hidden = showHistory;
      historyPanel.hidden = !showHistory;
      if (moveFocus) (showHistory ? tabHistory : tabSeason).focus();
      if (topPlays && showHistory) topPlays.hidden = true;
      else if (topPlays && !showHistory && getManifest()) render(getManifest());
      if (updateHash && window.history && typeof window.history.replaceState === "function") {
        window.history.replaceState(null, "", showHistory ? "#history" : window.location.pathname + window.location.search);
      }
      if (showHistory && historyCtrl) {
        if (typeof historyCtrl.isLoaded === "function") {
          if (!historyCtrl.isLoaded()) historyCtrl.load();
          else historyCtrl.render();
        } else {
          historyCtrl.load();
          historyCtrl.render();
        }
      }
    };
    const onTabKey = (ev) => {
      if (ev.key === "ArrowRight" || ev.key === "ArrowLeft") {
        ev.preventDefault();
        const isHistory = tabHistory.getAttribute("aria-selected") === "true";
        activate(isHistory ? "season" : "history", true, true);
      } else if (ev.key === "Home") {
        ev.preventDefault();
        activate("season", true, true);
      } else if (ev.key === "End") {
        ev.preventDefault();
        activate("history", true, true);
      }
    };
    tabSeason.addEventListener("click", () => activate("season", true, false));
    tabHistory.addEventListener("click", () => activate("history", true, false));
    tabSeason.addEventListener("keydown", onTabKey);
    tabHistory.addEventListener("keydown", onTabKey);
    window.addEventListener("hashchange", () => {
      const hash = (window.location.hash || "").toLowerCase();
      if (hash === "#history" || hash === "#models") activate("history", false, false);
      else if (hash === "#season" || hash === "#train" || hash === "#exhibitionsec") activate("season", false, false);
    });
    const initHash = (window.location.hash || "").toLowerCase();
    if (initHash === "#history" || initHash === "#models") activate("history", false, false);
    return activate;
  }

  async function main() {
    wireTrainCopy();
    const navMenuBtn = document.getElementById("navMenuBtn");
    const siteNav = document.getElementById("siteMobileNav");
    if (navMenuBtn && siteNav) {
      navMenuBtn.addEventListener("click", () => {
        const open = navMenuBtn.getAttribute("aria-expanded") === "true";
        navMenuBtn.setAttribute("aria-expanded", String(!open));
        siteNav.classList.toggle("is-open", !open);
      });
      siteNav.addEventListener("click", (ev) => {
        if (ev.target && ev.target.closest && ev.target.closest("a")) {
          navMenuBtn.setAttribute("aria-expanded", "false");
          siteNav.classList.remove("is-open");
        }
      });
      document.addEventListener("keydown", (ev) => {
        if (ev.key === "Escape" && navMenuBtn.getAttribute("aria-expanded") === "true") {
          navMenuBtn.setAttribute("aria-expanded", "false");
          siteNav.classList.remove("is-open");
          navMenuBtn.focus();
        }
      });
    }
    const app = document.getElementById("app");
    let loadedManifest = null;
    let manifestSettled = false;
    const historyPanel = document.getElementById("historyPanel");
    const historyCtrl = window.TactiSwarmLeagueHistory && historyPanel
      ? window.TactiSwarmLeagueHistory.createHistoryController({
          container: historyPanel,
          getManifest: () => loadedManifest,
          isManifestSettled: () => manifestSettled,
        })
      : null;
    activeHistoryCtrl = historyCtrl;
    wireViewTabs(() => loadedManifest, historyCtrl);
    try {
      const liveProbe = probeLiveAvailable().catch(() => false);
      const manifestReq = fetch("battles/manifest.json", { cache: "no-cache" });
      const [manifestRes, hasLive] = await Promise.all([manifestReq, liveProbe]);
      liveAvailable = Boolean(hasLive);
      if (!manifestRes.ok) throw new Error(`manifest: HTTP ${manifestRes.status}`);
      const manifest = await manifestRes.json();
      if (!manifest.league) throw new Error("this site has no league season");
      loadedManifest = manifest;
      manifestSettled = true;
      followedTeam = L.resolveFollowedTeam(L.index(manifest));
      matchFilter = "team";
      render(manifest);
      if (historyCtrl && historyPanel && !historyPanel.hidden) historyCtrl.render();
      window.addEventListener("storage", (ev) => {
        if (!ev || ev.key === null || ev.key === L.FOLLOW_KEY) {
          followedTeam = L.loadFollowedTeam(L.index(manifest));
          L.syncTeamUrl(followedTeam);
          matchFilter = "team";
        }
        render(manifest);
        if (historyCtrl && historyPanel && !historyPanel.hidden) historyCtrl.render();
      }); // progress or followed team from the viewer tab
    } catch (err) {
      manifestSettled = true;
      if (historyCtrl && historyPanel && !historyPanel.hidden) historyCtrl.render();
      console.error(err);
      document.getElementById("error").style.display = "block";
    } finally {
      app.setAttribute("aria-busy", "false");
    }
  }
  window.TactiSwarmLeagueHub = {
    roundEndings, resultsGrid, favouritesRecord, teamProfiles, topPlayCards,
    copyPromptText, exhibitionEntries, hasLiveMetaTag, probeLiveAvailable,
  };
  if (typeof document !== "undefined") main();
})();
