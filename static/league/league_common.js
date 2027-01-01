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
  const FOLLOW_KEY = "tactiswarm-league:follow-team";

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

  function hasSavedFollow() {
    try {
      const raw = window.localStorage.getItem(FOLLOW_KEY);
      // Guard against corrupt JSON or test mocks whose getItem ignores the storage key.
      return typeof raw === "string" && /^[a-z0-9][a-z0-9._\s-]*$/i.test(raw.trim());
    } catch (_err) {
      return false;
    }
  }

  let followActivated = false;

  // A page opened on a moment link (?t=: a Top Play on the hub, or a shared clip), on a
  // match-round link (?match= without ?battle=), on a team-follow link (?team=), or with
  // a persisted/mid-session followed team can jump ahead of the visitor's progress.
  // Watching on from there must not count the season as watched up to that battle, or the
  // hub would show every earlier result: on such a page, progress only moves in order.
  const openedAtMoment = (() => {
    try {
      const q = new URLSearchParams(window.location.search);
      return q.has("t")
        || (q.has("match") && !q.has("battle"))
        || q.has("team")
        || hasSavedFollow();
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
    const inOrderOnly = openedAtMoment || followActivated || hasSavedFollow();
    if (pos > progress.done && (!inOrderOnly || pos === progress.done + 1)) {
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
    if (!team) return "learned";
    if (team.kind === "scripted") return `scripted · ${team.bot}`;
    return team.lineage || team.checkpoint || "learned";
  }

  const ALLOWED_R2_ORIGIN = "https://replays.jean-ibarz.com";

  function safeReplayBaseUrl(raw) {
    if (typeof raw !== "string" || !raw) return null;
    if (/[\s\x00-\x1f\x7f-\x9f<>"'\\?#@]/.test(raw)) return null;
    if (!raw.startsWith("https://") || raw.startsWith("https:///")) return null;
    if (/%2e/i.test(raw) || /%2f/i.test(raw) || /%5c/i.test(raw) || /%25/i.test(raw) || /%00/i.test(raw)) return null;
    const afterScheme = raw.slice("https://".length);
    const slashIdx = afterScheme.indexOf("/");
    if (slashIdx !== -1 && afterScheme.slice(slashIdx).split("/").includes("..")) return null;
    try {
      const u = new URL(raw);
      if (u.protocol !== "https:" || !u.hostname || u.username || u.password || u.search || u.hash) return null;
      if (u.pathname.split("/").includes("..")) return null;
      return raw.endsWith("/") ? raw : `${raw}/`;
    } catch (_err) {
      return null;
    }
  }

  function _safeArchiveModelUrl(raw, pathRe) {
    if (typeof raw !== "string" || !raw) return null;
    if (/[\s\x00-\x1f\x7f-\x9f<>"'\\?#@%]/.test(raw)) return null;
    if (!raw.startsWith("https://") || raw.startsWith("https:///")) return null;
    try {
      const u = new URL(raw);
      if (u.protocol !== "https:") return null;
      if (u.origin !== ALLOWED_R2_ORIGIN || u.hostname.toLowerCase() !== "replays.jean-ibarz.com" || u.host.toLowerCase() !== "replays.jean-ibarz.com") return null;
      if (u.port || u.username || u.password || u.search || u.hash) return null;
      if (raw !== u.origin + u.pathname) return null;
      const m = pathRe.exec(u.pathname);
      if (!m || m[1].includes("..") || m[1].endsWith(".") || m[2].includes("..") || m[2].endsWith(".")) return null;
      return u.href;
    } catch (_err) {
      return null;
    }
  }

  const ARCHIVE_MODEL_ARTIFACT_RE = /^\/models\/([a-z0-9][a-z0-9._-]{2,80})\/([a-z0-9][a-z0-9._-]{0,120}\.(onnx|safetensors))$/;
  const ARCHIVE_MODEL_META_RE = /^\/models\/([a-z0-9][a-z0-9._-]{2,80})\/([a-z0-9][a-z0-9._-]{0,120}\.meta\.json)$/;

  function safeArchiveDownloadUrl(raw) {
    return _safeArchiveModelUrl(raw, ARCHIVE_MODEL_ARTIFACT_RE);
  }

  function safeArchiveMetaUrl(raw) {
    return _safeArchiveModelUrl(raw, ARCHIVE_MODEL_META_RE);
  }

  function safeSha256(raw) {
    return typeof raw === "string" && /^[0-9a-f]{64}$/.test(raw) ? raw : null;
  }

  function formatBytesMB(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return null;
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${Math.round(bytes)} B`;
  }

  function formatSteps(steps) {
    if (!Number.isFinite(steps) || steps <= 0) return null;
    if (steps >= 1e6) return `${(steps / 1e6).toFixed(1)}M`;
    if (steps >= 1e3) return `${Math.round(steps / 1e3)}k`;
    return String(Math.round(steps));
  }

  function formatSnagRate(val) {
    if (!Number.isFinite(val) || val < 0) return null;
    if (val === 0) return "0";
    if (val < 0.001) return val.toExponential(1);
    return val.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
  }

  function formatTrainedMaps(maps) {
    if (!Array.isArray(maps) || !maps.length) return null;
    const nums = maps.filter((n) => Number.isInteger(n) && n >= 0);
    if (!nums.length) return null;
    const preview = nums.slice(0, 6).join(", ") + (nums.length > 6 ? `, … (+${nums.length - 6})` : "");
    return { count: nums.length, short: `${nums.length} map${nums.length === 1 ? "" : "s"}`, full: `${nums.length} maps (${preview})` };
  }

  // Extract structured public model attribution metadata from a league or history team record.
  // Gracefully returns null for optional fields absent in legacy manifests.
  function modelAttribution(team) {
    if (!team || typeof team !== "object") {
      return {
        kind: "learned", label: "unknown", checkpoint: null, lineage: null, bot: null,
        startRating: null, finalRating: null, meanWrPct: null, heldoutWrPct: null,
        vsBots: null, snagRate: null, nanoMedianMs: null, nanoP99Ms: null,
        nanoPassesBudget: null, trainStep: null, gitSha: null, physicsEra: null,
        trainedMaps: null, chips: [], tooltip: "",
      };
    }
    const kind = team.kind === "scripted" ? "scripted" : "learned";
    const bot = typeof team.bot === "string" && team.bot.trim() ? team.bot.trim() : null;
    const checkpoint = typeof team.checkpoint === "string" && team.checkpoint.trim() ? team.checkpoint.trim() : null;
    const lineage = typeof team.lineage === "string" && team.lineage.trim() ? team.lineage.trim() : null;
    const startRating = Number.isFinite(team.start_rating) ? Math.round(team.start_rating) : null;
    const finalRating = Number.isFinite(team.final_rating) ? Math.round(team.final_rating) : null;
    const ev = team.eval && typeof team.eval === "object" ? team.eval : {};
    const meanWrPct = Number.isFinite(ev.mean_win_rate_pct) ? Number(ev.mean_win_rate_pct) : null;
    const heldoutWrPct = Number.isFinite(ev.heldout_mean_win_rate_pct) ? Number(ev.heldout_mean_win_rate_pct) : null;
    const rawBots = ev.vs_bots_pct && typeof ev.vs_bots_pct === "object" ? ev.vs_bots_pct : null;
    const vsBots = rawBots ? {
      rush: Number.isFinite(rawBots.rush) ? Number(rawBots.rush) : null,
      hold: Number.isFinite(rawBots.hold) ? Number(rawBots.hold) : null,
      tactical: Number.isFinite(rawBots.tactical) ? Number(rawBots.tactical) : null,
    } : null;
    const hasVsBots = Boolean(vsBots && (vsBots.rush != null || vsBots.hold != null || vsBots.tactical != null));
    const snagRate = Number.isFinite(ev.snag_4t_rate) ? Number(ev.snag_4t_rate) : null;
    const nanoMedianMs = Number.isFinite(ev.cpu_b5_median_ms) ? Number(ev.cpu_b5_median_ms) : null;
    const nanoP99Ms = Number.isFinite(ev.cpu_b5_p99_ms) ? Number(ev.cpu_b5_p99_ms) : null;
    const nanoPassesBudget = typeof ev.nano_passes_budget === "boolean" ? ev.nano_passes_budget : null;
    const trainStep = Number.isFinite(ev.train_step) && ev.train_step > 0 ? Math.round(ev.train_step) : null;
    const gitSha = typeof ev.git_sha === "string" && ev.git_sha.trim() ? ev.git_sha.trim() : null;
    const physicsEra = Number.isInteger(ev.physics_era) ? ev.physics_era : null;
    const trainedMaps = formatTrainedMaps(team.trained_maps);
    const label = kind === "scripted"
      ? (bot ? `bot:${bot}` : "scripted")
      : (checkpoint || lineage || "learned");

    const chips = [];
    if (kind === "scripted") {
      if (bot) chips.push({ key: "bot", text: `bot:${bot}`, title: `Scripted baseline controller: ${bot}` });
      if (startRating != null) chips.push({ key: "sr", text: `Elo ${startRating}`, title: "Starting Elo rating" });
    } else {
      if (meanWrPct != null) chips.push({ key: "wr", text: `s23 ${meanWrPct.toFixed(1)}%`, title: "Seed-23 mean win rate vs scripted bots" });
      if (hasVsBots) {
        const parts = [];
        if (vsBots.rush != null) parts.push(`R ${vsBots.rush.toFixed(1)}`);
        if (vsBots.hold != null) parts.push(`H ${vsBots.hold.toFixed(1)}`);
        if (vsBots.tactical != null) parts.push(`T ${vsBots.tactical.toFixed(1)}`);
        if (parts.length) chips.push({ key: "bots", text: parts.join(" / "), title: "eval_s23 win rate % vs Rush / Hold / Tactical bots" });
      }
      if (snagRate != null) chips.push({ key: "snag", text: `snag ${formatSnagRate(snagRate)}`, title: `4-tick movement snag rate: ${snagRate}` });
      if (nanoMedianMs != null) {
        chips.push({
          key: "nano",
          text: `${nanoMedianMs.toFixed(2)} ms`,
          title: `CPU B=5 median inference latency${nanoP99Ms != null ? ` (p99 ${nanoP99Ms.toFixed(2)} ms)` : ""}${nanoPassesBudget === true ? " · passes <5ms budget" : nanoPassesBudget === false ? " · over 5ms budget" : ""}`,
        });
      }
      const stepsStr = formatSteps(trainStep);
      if (stepsStr) chips.push({ key: "step", text: stepsStr, title: `Training steps: ${trainStep.toLocaleString()}` });
      if (gitSha) chips.push({ key: "sha", text: gitSha.slice(0, 8), title: `Model eval git SHA: ${gitSha}` });
      if (trainedMaps) chips.push({ key: "maps", text: trainedMaps.short, title: `Trained maps: ${trainedMaps.full}` });
    }

    const tipLines = [];
    if (kind === "scripted") {
      tipLines.push(`Scripted bot: ${bot || "unknown"}`);
      if (startRating != null) tipLines.push(`Start Elo: ${startRating}`);
    } else {
      if (checkpoint) tipLines.push(`Checkpoint: ${checkpoint}`);
      if (lineage) tipLines.push(`Lineage: ${lineage}`);
      if (meanWrPct != null) tipLines.push(`eval_s23 WR: ${meanWrPct.toFixed(1)}%`);
      if (hasVsBots) {
        const b = [
          vsBots.rush != null ? `rush ${vsBots.rush.toFixed(1)}%` : null,
          vsBots.hold != null ? `hold ${vsBots.hold.toFixed(1)}%` : null,
          vsBots.tactical != null ? `tactical ${vsBots.tactical.toFixed(1)}%` : null,
        ].filter(Boolean);
        if (b.length) tipLines.push(`vs bots: ${b.join(" · ")}`);
      }
      if (heldoutWrPct != null) tipLines.push(`Held-out WR: ${heldoutWrPct.toFixed(1)}%`);
      if (snagRate != null) tipLines.push(`snag_4t_rate: ${formatSnagRate(snagRate)}`);
      if (nanoMedianMs != null) tipLines.push(`Nano CPU B=5 median: ${nanoMedianMs.toFixed(2)} ms`);
      if (trainStep != null) tipLines.push(`train_step: ${trainStep.toLocaleString()}`);
      if (gitSha) tipLines.push(`git_sha: ${gitSha}`);
      if (startRating != null) tipLines.push(`start_rating: ${startRating}`);
      if (trainedMaps) tipLines.push(`trained_maps: ${trainedMaps.full}`);
      if (physicsEra != null) tipLines.push(`physics_era: ${physicsEra}`);
    }

    return {
      kind, label, checkpoint, lineage, bot, startRating, finalRating,
      meanWrPct, heldoutWrPct, vsBots: hasVsBots ? vsBots : null, snagRate,
      nanoMedianMs, nanoP99Ms, nanoPassesBudget, trainStep, gitSha,
      physicsEra, trainedMaps, chips, tooltip: tipLines.join("\n"),
    };
  }

  function seasonContentSignature(manifest) {
    const lg = manifest && manifest.league;
    if (!lg || !Array.isArray(lg.teams) || !Array.isArray(lg.matches)) return "";
    const teamKey = lg.teams.map((t) => `${t.id}:${t.kind === "scripted" ? "scripted" : "learned"}:${t.checkpoint || ""}:${t.bot || ""}:${t.start_rating ?? ""}`).join("|");
    const matchKey = lg.matches.map((m) => `${m.id}:${m.winner || ""}:${(m.score && m.score[m.home]) ?? ""}-${(m.score && m.score[m.away]) ?? ""}:${(m.rounds || []).map((r) => `${r.n}${r.winner || ""}${r.ticks || 0}`).join(",")}`).join(";");
    return `league:${lg.season ?? 1}:${lg.season_seed ?? ""}:${lg.champion || ""}::${teamKey}::${matchKey}`;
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

  // --- Follow any team (localStorage + ?team=<id_or_slug>) ---

  function _teamSlug(raw) {
    return String(raw || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  }

  function normalizeTeamId(raw, idx) {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (!idx || !(idx.teams instanceof Map)) return trimmed;
    if (idx.teams.has(trimmed)) return trimmed;
    const lower = trimmed.toLowerCase();
    const slug = _teamSlug(trimmed);
    for (const [id, team] of idx.teams.entries()) {
      if (String(id).toLowerCase() === lower) return id;
      if (slug && _teamSlug(id) === slug) return id;
      if (team && typeof team.name === "string") {
        if (team.name.trim().toLowerCase() === lower) return id;
        if (slug && _teamSlug(team.name) === slug) return id;
      }
    }
    return null;
  }

  function loadFollowedTeam(idx) {
    try {
      const raw = window.localStorage.getItem(FOLLOW_KEY);
      if (!raw) return null;
      return normalizeTeamId(raw, idx);
    } catch (_err) {
      return null; // storage blocked or unavailable
    }
  }

  function saveFollowedTeam(teamId, idx) {
    const clean = teamId == null || teamId === "" ? null : normalizeTeamId(String(teamId), idx);
    if (teamId != null && teamId !== "" && !clean) return null;
    if (clean) followActivated = true;
    try {
      if (clean) window.localStorage.setItem(FOLLOW_KEY, clean);
      else window.localStorage.removeItem(FOLLOW_KEY);
    } catch (_err) {
      /* private mode or full storage */
    }
    return clean;
  }

  function followedTeamFromUrl(search, idx) {
    try {
      const rawSearch = search !== undefined ? search : (typeof window !== "undefined" && window.location ? window.location.search : "");
      const q = new URLSearchParams(rawSearch);
      if (!q.has("team")) return { present: false, team: null };
      return { present: true, team: normalizeTeamId(q.get("team"), idx) };
    } catch (_err) {
      return { present: false, team: null };
    }
  }

  function resolveFollowedTeam(idx, search) {
    const fromUrl = followedTeamFromUrl(search, idx);
    if (fromUrl.present) {
      // Valid ?team=<id> becomes the active persisted choice; invalid/empty ?team= is ignored safely.
      if (fromUrl.team) saveFollowedTeam(fromUrl.team, idx);
      return fromUrl.team;
    }
    return loadFollowedTeam(idx);
  }

  function withTeamParam(href, teamId) {
    if (typeof href !== "string" || !href) return href;
    const clean = typeof teamId === "string" ? teamId.trim() : "";
    const hashIdx = href.indexOf("#");
    const hash = hashIdx >= 0 ? href.slice(hashIdx) : "";
    const noHash = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
    const qIdx = noHash.indexOf("?");
    const base = qIdx >= 0 ? noHash.slice(0, qIdx) : noHash;
    const params = new URLSearchParams(qIdx >= 0 ? noHash.slice(qIdx + 1) : "");
    if (clean) {
      if (params.get("team") === clean) return href;
      params.set("team", clean);
    } else {
      if (!params.has("team")) return href;
      params.delete("team");
    }
    const qs = params.toString();
    return `${base}${qs ? `?${qs}` : ""}${hash}`;
  }

  function syncTeamUrl(teamId) {
    try {
      if (typeof window === "undefined" || !window.history || typeof window.history.replaceState !== "function") return;
      const url = new URL(window.location.href);
      const clean = typeof teamId === "string" ? teamId.trim() : "";
      if (clean) {
        if (url.searchParams.get("team") === clean) return;
        url.searchParams.set("team", clean);
      } else {
        if (!url.searchParams.has("team")) return;
        url.searchParams.delete("team");
      }
      window.history.replaceState(window.history.state, "", url.href);
    } catch (_err) {
      /* sandboxed or file:// page */
    }
  }

  function teamMatches(idx, teamId) {
    if (!idx || !teamId || !idx.league || !Array.isArray(idx.league.matches)) return [];
    return idx.league.matches.filter((m) => m && (m.home === teamId || m.away === teamId));
  }

  function isKnockoutOpen(idx, rev) {
    if (!rev) return true;
    const regularDays = Array.isArray(idx.league && idx.league.standings_after) ? idx.league.standings_after.length : 0;
    return Boolean(
      rev.all
      || rev.day >= regularDays
      || (idx.league && Array.isArray(idx.league.matches)
        && idx.league.matches.some((x) => x && x.stage !== "regular" && filmedBattles(x).some((b) => b <= rev.done)))
    );
  }

  function isMatchHiddenFromFollow(idx, m, rev) {
    if (!rev || !m) return false;
    return (m.stage !== "regular" && !isKnockoutOpen(idx, rev)) || sidesHidden(idx, m, rev);
  }

  function teamBattles(idx, teamId, rev) {
    const out = [];
    const seen = new Set();
    for (const m of teamMatches(idx, teamId)) {
      if (isMatchHiddenFromFollow(idx, m, rev)) continue;
      for (const b of filmedBattles(m)) {
        if (!seen.has(b)) {
          seen.add(b);
          out.push(b);
        }
      }
    }
    return out.sort((a, b) => a - b);
  }

  function stepTeamBattle(manifest, currentBattle, teamId, delta, rev) {
    const idx = manifest && manifest.league ? index(manifest) : null;
    const battles = idx && teamId ? teamBattles(idx, teamId, rev) : [];
    if (!battles.length) {
      return { battle: null, index: -1, total: 0, onTeam: false, wrapped: false };
    }
    const curIdx = battles.indexOf(currentBattle);
    const step = Number.isInteger(delta) ? delta : 1;
    if (curIdx >= 0) {
      if (step === 0) {
        return { battle: battles[curIdx], index: curIdx, total: battles.length, onTeam: true, wrapped: false };
      }
      const raw = curIdx + step;
      const targetIdx = ((raw % battles.length) + battles.length) % battles.length;
      return {
        battle: battles[targetIdx],
        index: targetIdx,
        total: battles.length,
        onTeam: true,
        wrapped: raw < 0 || raw >= battles.length,
      };
    }
    let targetIdx = 0;
    let wrapped = false;
    if (step > 0) {
      const nextIdx = battles.findIndex((b) => b > currentBattle);
      if (nextIdx >= 0) targetIdx = nextIdx;
      else {
        targetIdx = 0;
        wrapped = true;
      }
    } else if (step < 0) {
      let prevIdx = -1;
      for (let i = battles.length - 1; i >= 0; i--) {
        if (battles[i] < currentBattle) {
          prevIdx = i;
          break;
        }
      }
      if (prevIdx >= 0) targetIdx = prevIdx;
      else {
        targetIdx = battles.length - 1;
        wrapped = true;
      }
    }
    return { battle: battles[targetIdx], index: targetIdx, total: battles.length, onTeam: false, wrapped };
  }

  function teamRecord(idx, rev, teamId) {
    const matches = teamMatches(idx, teamId);
    const visibleMatches = rev ? matches.filter((m) => !isMatchHiddenFromFollow(idx, m, rev)) : matches;
    const shown = matches.filter((m) => rev && rev.shown && rev.shown.has(m.id));
    let won = 0;
    let lost = 0;
    let draws = 0;
    for (const m of shown) {
      if (m.winner === teamId) won += 1;
      else if (m.winner) lost += 1;
      else draws += 1;
    }
    const filmedMatches = visibleMatches.filter((m) => filmedBattles(m).length > 0);
    return {
      matchesTotal: visibleMatches.length,
      matchesShown: shown.length,
      matchesFilmed: filmedMatches.length,
      filmedBattlesCount: teamBattles(idx, teamId, rev).length,
      won,
      lost,
      draws,
      remaining: Math.max(0, visibleMatches.length - shown.length),
      regular: matches.filter((m) => m.stage === "regular"),
      playoff: matches.filter((m) => m.stage !== "regular"),
    };
  }

  window.TactiSwarmLeague = {
    isExhibition, leagueBattleCount,
    storageKey, loadProgress, saveProgress, markWatched, resumePos, expectedScore, index,
    filmedBattles, matchWatched, revealed, sidesHidden, sideName, standingsAt, stageLabel, ordinal, clock, reasonText,
    teamDescriptor, modelAttribution, formatSteps, formatSnagRate, formatTrainedMaps,
    ALLOWED_R2_ORIGIN, safeReplayBaseUrl, safeArchiveDownloadUrl, safeArchiveMetaUrl, safeSha256, formatBytesMB,
    seasonContentSignature,
    picksKey, loadPicks, savePicks, pickChance, pickPct, pickOpen, setPick, sealPicks, pickOutcome,
    pickemRecord, pickemScorecard,
    FOLLOW_KEY, normalizeTeamId, loadFollowedTeam, saveFollowedTeam, followedTeamFromUrl, resolveFollowedTeam,
    withTeamParam, syncTeamUrl, isKnockoutOpen, isMatchHiddenFromFollow, teamMatches, teamBattles, stepTeamBattle, teamRecord,
  };
})();
