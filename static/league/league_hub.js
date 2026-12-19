// Season hub (league.html): renders the recorded league season from battles/manifest.json.
// Results the visitor has not watched yet stay hidden (league_common.js `revealed`), unless
// they tick "Show every result". Every "watch" link opens the replay viewer (./?battle=K).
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

  const watchHref = (battle) => `./?battle=${battle}`;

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
      h("div", { class: "tablewrap" }, h("table", { class: "xt", id: "resultsGrid", "aria-labelledby": "gridTitle" },
        h("thead", {}, h("tr", {}, h("th", { scope: "col" }, h("span", { class: "sr-only" }, "Team")),
          order.map((id, j) => h("th", { scope: "col", title: name(id) },
            h("span", { "aria-hidden": "true" }, short[j]), h("span", { class: "sr-only" }, name(id)))))),
        h("tbody", {}, body))),
      h("div", { class: "small muted" },
        "Regular season. Each row reads from that team's side. · = not watched yet. Underlined scores are filmed: they open the replay."));
  }

  function render(manifest) {
    const idx = L.index(manifest);
    const league = idx.league;
    const progress = L.loadProgress(league);
    const rev = L.revealed(idx, progress);
    const total = manifest.battles.length;
    const focus = league.focus_team;
    const team = (id) => idx.teams.get(id) || { id, name: id };
    const name = (id) => team(id).name;
    const regularDays = league.standings_after.length;
    const regularDone = rev.all || rev.day >= regularDays;
    const tps = (league.rules && league.rules.ticks_per_second) || 20;
    const nextBattle = progress.done + 1 < total ? Math.max(0, progress.done + 1) : null;
    const current = nextBattle != null ? idx.battleOf.get(nextBattle) : null;
    const rows = L.standingsAt(league, rev.tableDay);
    const rowOf = (id) => rows.find((r) => r.team === id);
    const isNewMap = new Map(league.maps.map((m) => [m.map_id, m.new_for_focus === true]));
    const focusMatches = league.matches.filter((m) => m.home === focus || m.away === focus);
    const shownFocus = focusMatches.filter((m) => rev.shown.has(m.id));
    const lastShownFocus = shownFocus[shownFocus.length - 1];
    const focusRating = lastShownFocus ? lastShownFocus.rating_after[focus] : team(focus).start_rating;
    const learned = league.teams.filter((t) => t.kind === "learned");
    const scripted = league.teams.filter((t) => t.kind === "scripted");

    document.getElementById("seasonPill").textContent =
      `SEASON ${league.season} · ${new Set(league.matches.map((m) => m.map_id)).size} MAPS · ${league.teams.length} TEAMS`;
    document.getElementById("howTeams").textContent =
      `${league.teams.length} teams. ${learned.length} are AI teams that learned by playing against themselves; ` +
      `${scripted.length} follow fixed scripts (${scripted.map((t) => `${t.name}: ${t.bot}`).join(", ")}).`;
    const watchTop = document.getElementById("watchTop");
    if (nextBattle == null) {
      watchTop.textContent = "Watch the season again";
      watchTop.href = watchHref(0);
    } else {
      watchTop.textContent = progress.done < 0 ? "Watch the season" : `Continue: ${L.stageLabel(current.match)}`;
      watchTop.href = watchHref(nextBattle);
    }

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
        if (r.battle < nextBattle) {
          if (r.winner in before) before[r.winner] += 1;
          tiles.push(h("div", { class: "round" },
            h("span", { class: "k" }, `Round ${r.n} · ${nm(r.attacker)} attack`),
            h("span", { style: `font-weight:700;color:${r.winner === focus ? FOCUS : "var(--text)"}` },
              r.winner ? `${nm(r.winner)} won · ${L.reasonText(r.win_reason)} ${L.clock(r.ticks, tps)}` : "Draw")));
        } else if (r.battle === nextBattle) {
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
      const p = L.expectedScore(m.rating_before[m.home], m.rating_before[m.away]);
      const pct = Math.round(p * 100);
      // Placeholders are longer than team names: a smaller size keeps them on one line.
      const nameStyle = (id) => (hidden ? "font-size:22px" : id === focus ? `color:${FOCUS}` : "");
      const sub = (id) => (hidden ? (id === m.home ? "1st v 4th" : "2nd v 3rd") : posText(id));
      const started = before[m.home] + before[m.away] > 0 || m.rounds.some((r) => r.battle != null && r.battle < nextBattle);
      heroRow.append(h("a", { class: "hero", href: watchHref(nextBattle), style: "text-decoration:none;color:inherit" },
        h("div", { style: "display:flex;flex-wrap:wrap;align-items:center;gap:10px" },
          h("span", { class: "tag" }, started ? "IN PROGRESS" : "UP NEXT"),
          h("span", { class: "kicker" }, `${L.stageLabel(m)} · on ${m.map_name}${isNewMap.get(m.map_id) ? " (new map)" : ""} · first to 2 rounds`)),
        h("div", { class: "vs" },
          h("div", { class: "col" }, h("div", { class: "name", style: nameStyle(m.home) }, nm(m.home)), h("div", { class: "sub" }, sub(m.home))),
          h("div", { class: "col", style: "align-items:center" },
            h("div", { class: "score" }, `${before[m.home]} `, h("span", {}, ":"), ` ${before[m.away]}`),
            h("div", { class: "sub" }, `ROUND ${shownRounds} NEXT`)),
          h("div", { class: "col r" }, h("div", { class: "name", style: nameStyle(m.away) }, nm(m.away)), h("div", { class: "sub" }, sub(m.away)))),
        // The win chance comes from the two teams' ratings: left out while they are hidden.
        hidden ? h("div", { class: "small muted" }, "Both teams stay hidden until the match starts, so the semi-final results are not given away.") : h("div", { style: "display:flex;flex-direction:column;gap:8px" },
          h("div", { class: "sub", style: "display:flex;flex-wrap:wrap;justify-content:space-between;gap:4px 12px;font:600 12px var(--mono);color:var(--muted)" },
            h("span", {}, "Chance to win, before the match (from ratings)"), h("span", {}, `${pct}% · ${100 - pct}%`)),
          // Hivemind's share in its colour; the opponent's in grey.
          h("div", { class: "bar", role: "img", "aria-label": `${name(m.home)} ${pct}%, ${name(m.away)} ${100 - pct}%` },
            h("div", { style: `width:${pct}%;background:${m.home === focus ? FOCUS : "#94a3b8"}` }),
            h("div", { style: `flex:1;background:${m.away === focus ? FOCUS : "#475569"}` }))),
        h("div", { class: "rounds" }, tiles),
        h("span", { class: "btn primary big", style: "align-self:flex-start" }, started ? "Continue the match" : "Watch the match")));
    } else {
      const fin = league.matches.find((m) => m.stage === "final");
      heroRow.append(h("div", { class: "hero" },
        h("span", { class: "kicker" }, "Season complete"),
        h("div", { class: "name", style: "font-size:30px;font-weight:800" }, league.champion ? `Champion: ${name(league.champion)}` : "No champion"),
        fin ? h("div", { class: "muted" }, `Final on ${fin.map_name}: ${name(fin.home)} ${fin.score[fin.home]}–${fin.score[fin.away]} ${name(fin.away)}`) : null,
        fin && L.filmedBattles(fin).length ? h("a", { class: "btn primary big", style: "align-self:flex-start", href: watchHref(L.filmedBattles(fin)[0]) }, "Watch the final again") : null));
    }

    // --- Followed team card.
    const ft = team(focus);
    const winRate = ft.eval && Number(ft.eval.mean_win_rate_pct);
    const ratings = [ft.start_rating, ...shownFocus.map((m) => m.rating_after[focus])];
    const lo = Math.min(...ratings) - 10;
    const hi = Math.max(...ratings) + 10;
    const pts = ratings.map((r, i) => `${10 + (ratings.length > 1 ? (i * 280) / (ratings.length - 1) : 140)},${50 - ((r - lo) / (hi - lo)) * 40}`);
    const won = shownFocus.filter((m) => m.winner === focus).length;
    const delta = Math.round(focusRating - ft.start_rating);
    const fRow = rowOf(focus);
    heroRow.append(h("div", { class: "side" },
      h("div", { class: "kicker" }, "Following"),
      h("div", { style: "display:flex;align-items:center;gap:14px" },
        svg("svg", { width: "52", height: "52", viewBox: "0 0 52 52", "aria-hidden": "true" },
          svg("polygon", { points: "26,3 46,14.5 46,37.5 26,49 6,37.5 6,14.5", fill: "none", stroke: FOCUS, "stroke-width": "3" }),
          svg("polygon", { points: "26,15 36,20.5 36,31.5 26,37 16,31.5 16,20.5", fill: FOCUS })),
        h("div", { style: "display:flex;flex-direction:column;gap:4px" },
          h("div", { style: "font-size:24px;font-weight:800" }, ft.name),
          h("div", { class: "small muted" }, `Our best AI (training run ${L.teamDescriptor(ft)})`))),
      h("div", { class: "stats3" },
        h("div", {}, h("b", {}, String(Math.round(focusRating))), h("span", {}, `Rating (${delta >= 0 ? "+" : "−"}${Math.abs(delta)} this season)`)),
        h("div", {}, h("b", {}, rev.tableDay > 0 && fRow ? L.ordinal(fRow.position) : "—"), h("span", {}, "In the table")),
        h("div", {}, h("b", {}, `${won}–${shownFocus.length - won}`), h("span", {}, "Matches won–lost"))),
      svg("svg", { viewBox: "0 0 300 70", style: "width:100%;height:70px", role: "img", "aria-label": `Rating over the season: ${ratings.map((r) => Math.round(r)).join(", ")}` },
        svg("polyline", { points: pts.join(" "), fill: "none", stroke: FOCUS, "stroke-width": "3" }),
        svg("circle", { cx: pts[pts.length - 1].split(",")[0], cy: pts[pts.length - 1].split(",")[1], r: "5", fill: FOCUS }),
        svg("text", { x: "10", y: "66", fill: "#8ca0bc", "font-size": "11", "font-family": "monospace" }, `start ${Math.round(ft.start_rating)}`),
        svg("text", { x: "290", y: "66", fill: "#8ca0bc", "font-size": "11", "font-family": "monospace", "text-anchor": "end" },
          shownFocus.length ? `after ${L.stageLabel(lastShownFocus).toLowerCase()}` : "season start")),
      h("div", { class: "small muted" },
        "Ratings work like chess Elo ratings. ",
        Number.isFinite(winRate) ? `${ft.name} starts from its test results: it won ${Math.round(winRate)}% of its test rounds against the scripted teams. ` : "",
        "Scripted teams start at 1400, and every match moves both teams' ratings.")));

    // --- The followed team's season, match by match.
    const seasonSec = document.getElementById("seasonSec");
    const regularFocus = focusMatches.filter((m) => m.stage === "regular");
    const playoffFocus = focusMatches.filter((m) => m.stage !== "regular");
    const finalMatch = league.matches.find((m) => m.stage === "final");
    const tileMatches = [...regularFocus];
    if (regularDone || (current && current.match.stage !== "regular")) {
      // A final or 3rd-place tile of the followed team, before its semi is watched, would
      // tell which of the two it reached: the generic final tile below stands in for it.
      tileMatches.push(...playoffFocus.filter((m) => !L.sidesHidden(idx, m, rev)));
      if (finalMatch && !tileMatches.includes(finalMatch)) tileMatches.push(finalMatch);
    }
    const tiles = tileMatches.map((m) => {
      const hidden = L.sidesHidden(idx, m, rev);
      const opp = hidden ? null : m.home === focus ? m.away : m.away === focus ? m.home : null;
      const shown = rev.shown.has(m.id);
      const isCurrent = current && current.match.id === m.id;
      const first = L.filmedBattles(m)[0];
      let chip;
      let cls = "tile";
      let cta = null;
      if (shown) {
        if (opp) {
          const w = m.winner === focus;
          chip = h("span", { class: `res ${w ? "win" : "loss"}` }, `${w ? "Won" : "Lost"} ${m.score[focus]}–${m.score[opp]}`);
        } else {
          chip = h("span", { class: "res" }, `${name(m.winner)} won ${m.score[m.winner]}–${m.score[m.loser]}`);
        }
        cta = "Result and replays →";
      } else if (isCurrent) {
        cls += " next";
        chip = h("span", { class: "res next" }, "Up next");
        cta = "Watch →";
      } else {
        cls += " later";
        chip = h("span", { class: "res" }, "Later");
      }
      const body = [
        h("span", { class: "kicker" }, L.stageLabel(m)),
        h("span", { class: "opp" }, opp ? `vs ${name(opp)}` : `${L.sideName(idx, m, m.home, hidden)} vs ${L.sideName(idx, m, m.away, hidden)}`),
        h("span", { class: "small muted" }, `on ${m.map_name}`),
        isNewMap.get(m.map_id) ? h("span", { class: "chip", style: "align-self:flex-start" }, "New map") : null,
        chip,
        cta ? h("span", { class: "cta" }, cta) : null,
      ];
      return cta && Number.isInteger(first) ? h("a", { class: cls, href: watchHref(first) }, body) : h("div", { class: cls }, body);
    });
    if (!regularDone && !(current && current.match.stage !== "regular")) {
      tiles.push(h("div", { class: "tile later" },
        h("span", { class: "kicker" }, "Knockout"),
        h("span", { class: "opp" }, "Semi-finals and final"),
        h("span", { class: "small muted" }, "for the top 4 after the last matchday"),
        h("span", { class: "res" }, "Later")));
    }
    const shownRegular = regularFocus.filter((m) => rev.shown.has(m.id));
    const wonRegular = shownRegular.filter((m) => m.winner === focus).length;
    seasonSec.replaceChildren(
      h("div", { style: "display:flex;flex-direction:column;gap:8px" },
        h("h2", {}, `${ft.name}'s season, match by match`),
        h("p", { class: "muted", style: "max-width:820px" },
          `${ft.name} plays every other team once, one match per matchday, each on a different map. The first team to win 2 rounds wins the match; a drawn round counts for nobody, and after ${(league.rules && league.rules.max_rounds) || 5} rounds the team ahead (then on kills) takes it.`),
        [...isNewMap.values()].some(Boolean)
          ? h("div", { class: "small muted", style: "display:flex;flex-wrap:wrap;align-items:center;gap:8px" },
              h("span", { class: "chip" }, "New map"), `${ft.name} never trained on this map, so it tests what it learned rather than what it memorised.`)
          : null),
      h("div", { style: "display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:8px" },
        h("h3", {}, `Regular season · ${regularFocus.length} matches`),
        h("span", { class: "small muted" }, `${wonRegular} won · ${shownRegular.length - wonRegular} lost · ${regularFocus.length - shownRegular.length} to watch`)),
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
    const tbody = h("tbody", {}, rows.map((r) => h("tr", { class: r.team === focus ? "focus" : null },
      h("td", { class: "n" }, String(r.position)),
      h("th", { scope: "row" }, name(r.team), " ", h("span", { class: "desc" }, L.teamDescriptor(team(r.team)) + (r.team === focus ? " · followed" : ""))),
      h("td", { class: "n" }, String(Math.round(r.rating))),
      h("td", { class: "n" }, `${r.won}–${r.lost}`),
      h("td", { class: "n" }, `${r.round_diff > 0 ? "+" : r.round_diff < 0 ? "−" : ""}${Math.abs(r.round_diff)}`),
      h("td", {}, formHtml(r.form)))));
    const elsewhere = rev.day > 0
      ? league.matches.filter((m) => m.matchday === rev.day && m.stage === "regular" && m.home !== focus && m.away !== focus)
      : [];
    const roundsPlayed = league.matches.reduce((n, m) => n + m.rounds.length, 0);
    const reveal = h("input", { type: "checkbox", id: "revealAll", checked: progress.reveal ? true : null });
    reveal.addEventListener("change", () => {
      L.saveProgress(league, { ...L.loadProgress(league), reveal: reveal.checked });
      render(manifest);
    });
    tableRow.replaceChildren(
      h("div", { style: "flex:2 1 640px;min-width:0;display:flex;flex-direction:column;gap:14px" },
        h("h2", {}, rev.tableDay > 0 ? `Standings after matchday ${rev.tableDay}` : "Teams, by starting rating"),
        h("div", { class: "tablewrap" }, h("table", { class: "st" },
          h("thead", {}, h("tr", {}, ["#", "Team · training run", "Rating", "W–L", "Rounds ±", "Last 3"].map((t) => h("th", { scope: "col" }, t)))),
          tbody)),
        h("div", { class: "small muted" }, "Ranked by matches won, then rounds won minus lost, then rounds won, then rating. The top 4 reach the knockout."),
        gridBox(idx, rev, rows.map((r) => r.team), name, focus)),
      h("div", { style: "flex:1 1 340px;min-width:0;display:flex;flex-direction:column;gap:14px" },
        elsewhere.length ? h("h2", {}, `Elsewhere on matchday ${rev.day}`) : null,
        elsewhere.length ? h("div", { class: "list" }, elsewhere.map((m) => h("div", {},
          h("span", {}, `${name(m.home)} `, h("b", {}, `${m.score[m.home]}–${m.score[m.away]}`), ` ${name(m.away)}`),
          h("span", { class: "small muted", style: "font-family:var(--mono)" }, m.featured ? "filmed" : "result only")))) : null,
        h("div", { class: "small muted" }, `Only ${ft.name}'s matches and the final are filmed; the other matches are recorded for the table.`),
        endingsBox(idx, rev, focus, ft.name),
        favouritesBox(idx, rev),
        h("div", { class: "box" },
          h("div", { class: "kicker" }, "Season build"),
          h("div", { class: "small", style: "color:var(--soft)" },
            `Recorded ${league.recorded_on || "—"} · ${roundsPlayed} rounds · ${learned.length} trained AI teams and ${scripted.length} scripted teams · ${total} rounds filmed`),
          h("label", { class: "toggle" }, reveal, "Show every result (spoilers)"),
          h("div", { class: "small muted" }, "Results you have not watched yet stay hidden. Your progress is kept in this browser only."))));
  }

  async function main() {
    const app = document.getElementById("app");
    try {
      const res = await fetch("battles/manifest.json", { cache: "no-cache" });
      if (!res.ok) throw new Error(`manifest: HTTP ${res.status}`);
      const manifest = await res.json();
      if (!manifest.league) throw new Error("this site has no league season");
      render(manifest);
      window.addEventListener("storage", () => render(manifest)); // progress from the viewer tab
    } catch (err) {
      console.error(err);
      document.getElementById("error").style.display = "block";
    } finally {
      app.setAttribute("aria-busy", "false");
    }
  }
  window.TactiSwarmLeagueHub = { roundEndings, resultsGrid, favouritesRecord };
  if (typeof document !== "undefined") main();
})();
