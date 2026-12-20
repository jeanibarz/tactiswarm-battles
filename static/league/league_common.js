// Shared helpers for the public site's league pages: the season hub (league.html) and
// the league overlay on the replay viewer (index.html). Plain script, no modules, so it
// loads from any static host before the replay shim.
//
// The season itself is precomputed by tools/export_public_site.py into
// battles/manifest.json under `league` (teams, matches with their rounds, ratings,
// standings after each matchday). The browser only decides how much of it to show:
// a visitor's progress (the last battle they watched to the end) is kept in
// localStorage, so results stay hidden until watched unless they ask to see them.
(() => {
  "use strict";

  const STAGE_LABEL = { semi: "Semi-final", final: "Final", third: "3rd place" };

  function storageKey(league) {
    return `tactiswarm-league:${league.season}:${league.season_seed}:${league.recorded_on || ""}`;
  }

  function loadProgress(league) {
    const fallback = { done: -1, reveal: false };
    try {
      const raw = window.localStorage.getItem(storageKey(league));
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return {
        done: Number.isInteger(parsed.done) ? parsed.done : -1,
        reveal: parsed.reveal === true,
      };
    } catch (_err) {
      return fallback; // storage blocked or corrupt: behave like a first visit
    }
  }

  function saveProgress(league, progress) {
    try {
      window.localStorage.setItem(storageKey(league), JSON.stringify(progress));
    } catch (_err) {
      /* private mode or full storage: progress just is not remembered */
    }
  }

  // A page opened on a moment link (?t=: a Top Play on the hub, or a shared clip) or on a
  // match-round link (?match= without ?battle=) can start ahead of the visitor's progress.
  // Watching on from there must not count the season as watched up to that battle, or the
  // hub would show every earlier result: on such a page, progress only moves to the next
  // battle in order.
  const openedAtMoment = (() => {
    try {
      const q = new URLSearchParams(window.location.search);
      return q.has("t") || (q.has("match") && !q.has("battle"));
    } catch (_err) {
      return false; // no page address (tests): a normal page
    }
  })();

  function isExhibition(meta) {
    return Boolean(meta && meta.exhibition === true);
  }

  function leagueBattleCount(manifest) {
    if (!manifest || !Array.isArray(manifest.battles)) return 0;
    return manifest.battles.filter((b) => !isExhibition(b)).length;
  }

  // Record that battle `pos` (index into manifest.battles) was watched to the end.
  // Non-league positions (such as exhibition battles) are ignored when league matches
  // list battle indices.
  function markWatched(league, pos) {
    const progress = loadProgress(league);
    if (!Number.isInteger(pos) || pos < 0) return progress;
    if (league && Array.isArray(league.matches)) {
      let hasListedBattles = false;
      let listed = false;
      for (const m of league.matches) {
        if (!m || !Array.isArray(m.rounds)) continue;
        for (const r of m.rounds) {
          if (r && Number.isInteger(r.battle)) {
            hasListedBattles = true;
            if (r.battle === pos) listed = true;
          }
        }
      }
      if (hasListedBattles && !listed) return progress;
    }
    if (pos > progress.done && (!openedAtMoment || pos === progress.done + 1)) {
      progress.done = pos;
      saveProgress(league, progress);
    }
    return progress;
  }

  // Battle to start on when no ?battle=K is given: the first league battle not yet
  // watched, or the start of the season once every league battle was seen (skipping
  // any appended exhibition battles).
  function resumePos(manifest) {
    const league = manifest && manifest.league;
    const total = leagueBattleCount(manifest);
    if (!league || total === 0) return 0;
    const next = loadProgress(league).done + 1;
    return next >= total ? 0 : Math.max(0, next);
  }

  // Chance that a team rated `ra` beats one rated `rb` (the Elo expected score).
  function expectedScore(ra, rb) {
    return 1 / (1 + Math.pow(10, (rb - ra) / 400));
  }

  function index(manifest) {
    const league = manifest.league;
    const teams = new Map(league.teams.map((t) => [t.id, t]));
    const matches = new Map(league.matches.map((m) => [m.id, m]));
    const battleOf = new Map(); // battle index -> { match, round }
    for (const m of league.matches) {
      for (const r of m.rounds) {
        if (Number.isInteger(r.battle)) battleOf.set(r.battle, { match: m, round: r });
      }
    }
    return { league, teams, matches, battleOf };
  }

  function filmedBattles(match) {
    return match.rounds.filter((r) => Number.isInteger(r.battle)).map((r) => r.battle);
  }

  function matchWatched(match, done) {
    const battles = filmedBattles(match);
    return battles.length > 0 && battles.every((b) => b <= done);
  }

  // What a visitor at `progress` may see: matches whose result is shown, and the last
  // regular-season matchday whose table is shown. A filmed match is revealed once all its
  // rounds were watched; a result-only match once a filmed match of the same or a later
  // day was. `reveal` shows everything.
  function revealed(idx, progress) {
    const shown = new Set();
    let day = 0;
    const all = progress.reveal === true;
    for (const m of idx.league.matches) {
      if (all || (m.featured && matchWatched(m, progress.done))) {
        shown.add(m.id);
        day = Math.max(day, m.matchday);
      }
    }
    for (const m of idx.league.matches) {
      if (!m.featured && m.matchday <= day) shown.add(m.id);
    }
    const regularDays = idx.league.standings_after.length;
    return { shown, day, tableDay: Math.min(day, regularDays), all, done: progress.done };
  }

  // The final is played by the two semi winners and the 3rd-place match by the two losers
  // (home = semi 1, away = semi 2). When the followed team misses the top 4 the semis are
  // not filmed, so their results stay hidden until the final is watched; naming either
  // match's teams before that would give them away. True while the two semi results are
  // not both shown and no round of the match itself was watched. Once the final is playing
  // its teams are on screen, so the viewer's own label for it may name them.
  function sidesHidden(idx, match, rev) {
    if (match.stage !== "final" && match.stage !== "third") return false;
    if (rev.all) return false;
    const semis = idx.league.matches.filter((m) => m.stage === "semi");
    if (semis.every((m) => rev.shown.has(m.id))) return false;
    return !filmedBattles(match).some((b) => b <= rev.done);
  }

  // A team of `match` as the visitor may see it: its name, or "Winner of semi 1" etc.
  // while `sidesHidden` holds.
  function sideName(idx, match, id, hidden) {
    if (!hidden) return (idx.teams.get(id) || { name: id }).name;
    return `${match.stage === "final" ? "Winner" : "Loser"} of semi ${id === match.home ? 1 : 2}`;
  }

  function standingsAt(league, day) {
    if (day < 1) {
      return league.teams.map((t, i) => ({
        team: t.id, position: i + 1, played: 0, won: 0, lost: 0, rounds_won: 0, rounds_lost: 0,
        round_diff: 0, form: [], rating: t.start_rating,
      })).sort((a, b) => b.rating - a.rating).map((row, i) => ({ ...row, position: i + 1 }));
    }
    return league.standings_after[day - 1].rows;
  }

  function stageLabel(match) {
    return match.stage === "regular" ? `Matchday ${match.matchday}` : STAGE_LABEL[match.stage] || match.stage;
  }

  function ordinal(n) {
    const s = ["th", "st", "nd", "rd"];
    const v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
  }

  function clock(ticks, ticksPerSecond) {
    const secs = Math.max(0, Math.round(ticks / (ticksPerSecond || 20)));
    return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
  }

  // How a round ended, in words. `attackers_eliminated` / `defenders_eliminated` name the
  // side that was wiped out; `both_eliminated` is a drawn round.
  function reasonText(reason) {
    return {
      site_detonated: "bomb detonated",
      bomb_defused: "bomb defused",
      timeout: "time ran out",
      attackers_eliminated: "attackers wiped out",
      defenders_eliminated: "defenders wiped out",
      both_eliminated: "both teams wiped out",
    }[reason] || String(reason || "").replace(/_/g, " ");
  }

  function teamDescriptor(team) {
    if (team.kind === "scripted") return `scripted · ${team.bot}`;
    return team.lineage || team.checkpoint || "learned";
  }

  // --- Pick'Em (issue #390): the visitor calls each filmed match before it starts and is
  // scored against the rating favourite. Kept next to the progress, in this browser only:
  // { picks: { [matchId]: teamId }, sealed }. `sealed` is set once "Show every result" was
  // turned on: from then on no new pick can be made, since the visitor has seen the results.
  const SITE_URL = "https://www.jean-ibarz.com/tactiswarm/league.html";

  function picksKey(league) {
    return `${storageKey(league)}:picks`;
  }

  function loadPicks(league) {
    const fallback = { picks: {}, sealed: false };
    try {
      const raw = window.localStorage.getItem(picksKey(league));
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      const picks = {};
      const byId = new Map(league.matches.map((m) => [String(m.id), m]));
      for (const [id, team] of Object.entries((parsed && parsed.picks) || {})) {
        const m = byId.get(id);
        if (m && (team === m.home || team === m.away)) picks[id] = team; // drop stale or foreign ids
      }
      return { picks, sealed: parsed.sealed === true };
    } catch (_err) {
      return fallback; // storage blocked or corrupt: no picks
    }
  }

  function savePicks(league, state) {
    try {
      window.localStorage.setItem(picksKey(league), JSON.stringify({ picks: state.picks, sealed: state.sealed === true }));
    } catch (_err) {
      /* private mode or full storage: picks just are not remembered */
    }
  }

  // Chance (0..1) the rating gave `team` before `match`, or null without ratings.
  function pickChance(match, team) {
    const r = match.rating_before;
    if (!r) return null;
    const other = team === match.home ? match.away : match.home;
    const p = expectedScore(r[team], r[other]);
    return Number.isFinite(p) ? p : null;
  }

  // Percent shown for a side: rounded, and kept within 1–99 so a long shot never reads 0%.
  function pickPct(match, team) {
    const p = pickChance(match, team);
    return p == null ? null : Math.min(99, Math.max(1, Math.round(p * 100)));
  }

  // Whether the visitor may still pick `match`: its teams are named, its result is not
  // shown, "Show every result" is off and was never used, and no round of it was watched
  // (so a 1–0 lead cannot be picked after the fact).
  function pickOpen(idx, match, rev, sealed) {
    if (sealed || rev.all || rev.shown.has(match.id)) return false;
    if (sidesHidden(idx, match, rev)) return false;
    const battles = filmedBattles(match);
    return battles.length > 0 && !battles.some((b) => b <= rev.done);
  }

  // Set (or change) the pick for `match` when it is still open; returns whether it was saved.
  // The lock is checked against the stored progress at the time of the click, not a page's
  // snapshot, so a round watched in another tab meanwhile still closes the match.
  function setPick(idx, match, team) {
    const state = loadPicks(idx.league);
    if (team !== match.home && team !== match.away) return false;
    if (!pickOpen(idx, match, revealed(idx, loadProgress(idx.league)), state.sealed)) return false;
    state.picks[String(match.id)] = team;
    savePicks(idx.league, state);
    return true;
  }

  function sealPicks(league) {
    const state = loadPicks(league);
    if (!state.sealed) savePicks(league, { ...state, sealed: true });
  }

  // How a scored pick went: "fav" (hit, the picked side was not the underdog), "upset"
  // (hit on the side the ratings gave under 50%), "miss"; null when not picked or not
  // revealed yet, so an unwatched result is never scored.
  function pickOutcome(match, team, rev) {
    if (!team || !match.winner || !rev.shown.has(match.id)) return null;
    if (team !== match.winner) return "miss";
    const p = pickChance(match, team);
    return p != null && p < 0.5 ? "upset" : "fav";
  }

  // You vs. the ratings, on the same matches: every revealed match the visitor picked.
  // The ratings "pick" the side they gave over 50%; a match with equal ratings (exactly
  // 0.5) has no rating pick, so it counts in `eloTies` and not in `eloDecided`.
  // `streak` is the run of hits ending at the latest scored pick, in season order.
  // `cells` holds one entry per revealed filmed match, in season order: fav|upset|miss|none.
  function pickemRecord(idx, rev, picks) {
    const out = { picked: 0, hits: 0, eloDecided: 0, eloHits: 0, eloTies: 0, upsets: 0, streak: 0, pending: 0, cells: [] };
    for (const m of idx.league.matches) {
      const team = picks[String(m.id)];
      const shown = rev.shown.has(m.id);
      if (team && !shown) out.pending += 1;
      if (!m.featured || !shown || !m.winner) continue;
      const outcome = pickOutcome(m, team, rev);
      out.cells.push(outcome || "none");
      if (!outcome) continue;
      out.picked += 1;
      if (outcome === "miss") out.streak = 0;
      else {
        out.hits += 1;
        out.streak += 1;
        if (outcome === "upset") out.upsets += 1;
      }
      const p = pickChance(m, m.home);
      if (p == null || p === 0.5) out.eloTies += 1;
      else {
        out.eloDecided += 1;
        if ((p > 0.5 ? m.home : m.away) === m.winner) out.eloHits += 1;
      }
    }
    return out;
  }

  // The share block: counts and one emoji per revealed filmed match, never a team name or
  // a score, so it spoils nothing for whoever reads it.
  function pickemScorecard(league, record) {
    const icon = { fav: "🟩", upset: "🔥", miss: "🟥", none: "⬜" };
    const elo = `Elo ${record.eloHits}/${record.eloDecided}${record.eloTies ? ` (+${record.eloTies} even)` : ""}`;
    const upsets = `${record.upsets} upset${record.upsets === 1 ? "" : "s"}${record.upsets ? " 🔥" : ""}`;
    return [
      `TactiSwarm Season ${league.season} Pick'Em · You ${record.hits}/${record.picked} vs ${elo} · ${upsets}`,
      record.cells.map((c) => icon[c] || icon.none).join(""),
      SITE_URL,
    ].join("\n");
  }

  window.TactiSwarmLeague = {
    isExhibition, leagueBattleCount,
    storageKey, loadProgress, saveProgress, markWatched, resumePos, expectedScore, index,
    filmedBattles, matchWatched, revealed, sidesHidden, sideName, standingsAt, stageLabel, ordinal, clock, reasonText,
    teamDescriptor, picksKey, loadPicks, savePicks, pickChance, pickPct, pickOpen, setPick, sealPicks, pickOutcome,
    pickemRecord, pickemScorecard,
  };
})();
