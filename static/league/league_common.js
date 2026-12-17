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

  // Record that battle `pos` (index into manifest.battles) was watched to the end.
  function markWatched(league, pos) {
    const progress = loadProgress(league);
    if (pos > progress.done) {
      progress.done = pos;
      saveProgress(league, progress);
    }
    return progress;
  }

  // Battle to start on when no ?battle=K is given: the first one not yet watched,
  // or the start of the season once everything was seen.
  function resumePos(manifest) {
    const league = manifest && manifest.league;
    const total = manifest && Array.isArray(manifest.battles) ? manifest.battles.length : 0;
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

  window.TactiSwarmLeague = {
    storageKey, loadProgress, saveProgress, markWatched, resumePos, expectedScore, index,
    filmedBattles, matchWatched, revealed, sidesHidden, sideName, standingsAt, stageLabel, ordinal, clock, reasonText,
    teamDescriptor,
  };
})();
