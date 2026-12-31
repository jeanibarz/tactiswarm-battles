// History & Models Archive panel for the TactiSwarm League season hub (league.html).
// Lazy-fetches ./history/seasons.json and ./history/models.json on first open, fails
// gracefully on older exports without history/, respects active-season spoiler guards
// across KPIs, timeline chart, model totals, and archive detail, and validates URLs.
(() => {
  "use strict";
  const L = window.TactiSwarmLeague;

  const CHART_COLORS = [
    "#38bdf8", "#f59e0b", "#34d399", "#fb7185",
    "#a78bfa", "#22d3ee", "#a3e635", "#fb923c",
  ];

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

  function svg(tag, attrs, ...children) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v != null && v !== false) node.setAttribute(k, String(v));
    }
    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  }

  function shortDate(iso) {
    if (typeof iso !== "string" || !iso) return "—";
    return iso.length >= 10 ? iso.slice(0, 10) : iso;
  }

  function matchesLiveSeason(archivedSeason, currentManifest) {
    if (!archivedSeason || !currentManifest || !currentManifest.league) return false;
    if (archivedSeason.kind !== "league") return false;
    return L.seasonContentSignature(currentManifest) === L.seasonContentSignature({
      league: {
        season: archivedSeason.season,
        season_seed: archivedSeason.season_seed,
        champion: archivedSeason.champion,
        teams: archivedSeason.teams || [],
        matches: archivedSeason.matches || [],
      },
    });
  }

  // Recompute spoiler-safe displayed record/timeline stats excluding `hiddenSeasonId`.
  function visibleModelSummary(model, hiddenSeasonId) {
    const rawHist = Array.isArray(model && model.history) ? model.history : [];
    if (!hiddenSeasonId) {
      const rec = model && model.record ? model.record : {};
      return {
        history: rawHist,
        seasonsCount: model.seasons_count || rawHist.length || 1,
        matchesWon: rec.matches_won || 0,
        matchesLost: rec.matches_lost || 0,
        roundsWon: rec.rounds_won || 0,
        roundsLost: rec.rounds_lost || 0,
        championships: model.championships || 0,
        bestRating: Number.isFinite(model.best_rating) ? model.best_rating : null,
        hiddenOnly: false,
      };
    }
    const visHist = rawHist.filter((pt) => pt && String(pt.season_id) !== String(hiddenSeasonId));
    let mw = 0;
    let ml = 0;
    let rw = 0;
    let rl = 0;
    let champs = 0;
    let bestRating = null;
    const seenSeasons = new Set();
    for (const pt of visHist) {
      if (pt.season_id) seenSeasons.add(String(pt.season_id));
      mw += Number(pt.matches_won) || 0;
      ml += Number(pt.matches_lost) || 0;
      rw += Number(pt.rounds_won) || 0;
      rl += Number(pt.rounds_lost) || 0;
      if (pt.champion === true) champs += 1;
      const rVal = Number.isFinite(pt.final_rating) ? pt.final_rating : pt.start_rating;
      if (Number.isFinite(rVal) && (bestRating == null || rVal > bestRating)) bestRating = rVal;
    }
    return {
      history: visHist,
      seasonsCount: seenSeasons.size,
      matchesWon: mw,
      matchesLost: ml,
      roundsWon: rw,
      roundsLost: rl,
      championships: champs,
      bestRating,
      hiddenOnly: visHist.length === 0 && rawHist.length > 0,
    };
  }

  function buildTimelineChart(models, seasons, metric, opts = {}) {
    const hiddenSeasonId = opts && opts.hiddenSeasonId ? String(opts.hiddenSeasonId) : null;
    const validSeasons = Array.isArray(seasons)
      ? (hiddenSeasonId ? seasons.filter((s) => String(s.id) !== hiddenSeasonId) : seasons)
      : [];
    const seasonIdxById = new Map(validSeasons.map((s, i) => [String(s.id), i]));
    const yLabel = metric === "wr" ? "Eval WR %" : "Elo rating";

    const series = [];
    for (const m of models) {
      if (!m || !Array.isArray(m.history)) continue;
      const pts = [];
      for (const pt of m.history) {
        if (hiddenSeasonId && String(pt.season_id) === hiddenSeasonId) continue;
        const sIdx = seasonIdxById.get(String(pt.season_id));
        const usedFallback = metric !== "wr" && !Number.isFinite(pt.final_rating) && Number.isFinite(pt.start_rating);
        const val = metric === "wr"
          ? pt.mean_win_rate_pct
          : (Number.isFinite(pt.final_rating) ? pt.final_rating : pt.start_rating);
        if (sIdx == null || !Number.isFinite(val)) continue;
        pts.push({
          x: sIdx,
          y: Number(val),
          fallback: usedFallback,
          date: shortDate(pt.recorded_on || pt.seen_at),
          team: pt.team_name || pt.team || "",
          seasonId: pt.season_id,
        });
      }
      if (pts.length > 0) {
        series.push({ model: m, pts: pts.sort((a, b) => a.x - b.x) });
      }
    }
    const shown = series.slice(0, CHART_COLORS.length);
    if (!shown.length || validSeasons.length < 1) {
      return h("div", { class: "small muted hist-empty-chart" }, "Not enough numeric points yet to draw a timeline.");
    }

    const W = 820;
    const H = 250;
    const padL = 56;
    const padR = 20;
    const padT = 18;
    const padB = 34;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const allVals = shown.flatMap((s) => s.pts.map((p) => p.y));
    let minY = Math.min(...allVals);
    let maxY = Math.max(...allVals);
    if (metric === "wr") {
      minY = Math.max(0, Math.floor((minY - 4) / 5) * 5);
      maxY = Math.min(100, Math.ceil((maxY + 4) / 5) * 5);
    } else {
      minY = Math.floor((minY - 25) / 50) * 50;
      maxY = Math.ceil((maxY + 25) / 50) * 50;
    }
    if (maxY <= minY) maxY = minY + 10;

    const maxX = Math.max(1, validSeasons.length - 1);
    const sx = (idx) => padL + (validSeasons.length === 1 ? plotW / 2 : (idx / maxX) * plotW);
    const sy = (val) => padT + plotH - ((val - minY) / (maxY - minY)) * plotH;

    const grid = [];
    const yTicks = 4;
    for (let i = 0; i <= yTicks; i++) {
      const v = minY + ((maxY - minY) * i) / yTicks;
      const y = sy(v);
      grid.push(svg("line", { x1: padL, y1: y.toFixed(1), x2: W - padR, y2: y.toFixed(1), stroke: "#1c2a42", "stroke-width": 1 }));
      grid.push(svg("text", {
        x: padL - 8,
        y: (y + 4).toFixed(1),
        fill: "#8ca0bc",
        "font-size": 11,
        "font-family": "monospace",
        "text-anchor": "end",
      }, metric === "wr" ? `${Math.round(v)}%` : String(Math.round(v))));
    }

    const xLabelStep = Math.max(1, Math.ceil(validSeasons.length / 7));
    for (let i = 0; i < validSeasons.length; i += xLabelStep) {
      grid.push(svg("text", {
        x: sx(i).toFixed(1),
        y: H - 10,
        fill: "#8ca0bc",
        "font-size": 10.5,
        "font-family": "monospace",
        "text-anchor": "middle",
      }, shortDate(validSeasons[i].recorded_on || validSeasons[i].first_seen_at).slice(5) || `#${i + 1}`));
    }

    // Disambiguate legend labels when multiple checkpoints share a lineage.
    const lineageCounts = new Map();
    for (const s of shown) {
      const lin = s.model.lineage || s.model.checkpoint || s.model.id;
      lineageCounts.set(lin, (lineageCounts.get(lin) || 0) + 1);
    }

    const lines = [];
    const legendItems = [];
    shown.forEach((s, i) => {
      const color = CHART_COLORS[i % CHART_COLORS.length];
      const baseLin = s.model.lineage || s.model.checkpoint || s.model.id;
      const label = (lineageCounts.get(baseLin) || 0) > 1 ? (s.model.checkpoint || s.model.id) : baseLin;
      if (s.pts.length >= 2) {
        lines.push(svg("polyline", {
          points: s.pts.map((p) => `${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`).join(" "),
          fill: "none",
          stroke: color,
          "stroke-width": 2.2,
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
          opacity: 0.9,
        }));
      }
      for (const p of s.pts) {
        const valText = metric === "wr"
          ? `${p.y.toFixed(1)}%`
          : `${Math.round(p.y)}${p.fallback ? " (start Elo fallback)" : ""}`;
        lines.push(svg("circle", {
          cx: sx(p.x).toFixed(1),
          cy: sy(p.y).toFixed(1),
          r: 3.8,
          fill: color,
          stroke: "#060a10",
          "stroke-width": 1.2,
        }, svg("title", {}, `${s.model.id} · ${p.date}${p.team ? ` (${p.team})` : ""}: ${valText}`)));
      }
      legendItems.push(h("span", { class: "hist-legend-item", title: s.model.id },
        h("span", { class: "hist-swatch", style: `background:${color}` }),
        label));
    });

    const chartSvg = svg("svg", {
      viewBox: `0 0 ${W} ${H}`,
      class: "hist-chart-svg",
      role: "img",
      "aria-label": `${yLabel} timeline across ${validSeasons.length} published seasons for ${shown.length} models`,
    },
    grid,
    lines,
    svg("text", { x: padL, y: 12, fill: "#cbd5e1", "font-size": 11, "font-family": "monospace" }, yLabel));

    return h("div", { class: "hist-chart-wrap" },
      chartSvg,
      h("div", { class: "hist-legend" }, legendItems),
      series.length > shown.length
        ? h("div", { class: "small muted" }, `Showing top ${shown.length} matching models on chart (all ${series.length} listed below).`)
        : null);
  }

  function formatEvalCell(m) {
    const ev = m && m.eval && typeof m.eval === "object" ? m.eval : null;
    if (m.kind === "scripted") return h("span", { class: "muted small" }, `bot · ${m.bot || "scripted"}`);
    if (!ev || !Number.isFinite(ev.mean_win_rate_pct)) return h("span", { class: "muted small" }, "—");
    const bots = ev.vs_bots_pct && typeof ev.vs_bots_pct === "object" ? ev.vs_bots_pct : null;
    const split = bots
      ? [
          Number.isFinite(bots.rush) ? `R ${bots.rush.toFixed(1)}` : null,
          Number.isFinite(bots.hold) ? `H ${bots.hold.toFixed(1)}` : null,
          Number.isFinite(bots.tactical) ? `T ${bots.tactical.toFixed(1)}` : null,
        ].filter(Boolean).join(" / ")
      : "";
    return h("div", { class: "hist-cell-stack" },
      h("b", {}, `${Number(ev.mean_win_rate_pct).toFixed(1)}%`),
      split ? h("span", { class: "small muted" }, split) : null,
      Number.isFinite(ev.heldout_mean_win_rate_pct)
        ? h("span", { class: "small muted" }, `HO ${Number(ev.heldout_mean_win_rate_pct).toFixed(1)}%`)
        : null);
  }

  function formatPerfCell(m) {
    const ev = m && m.eval && typeof m.eval === "object" ? m.eval : null;
    if (m.kind === "scripted" || !ev) return h("span", { class: "muted small" }, "—");
    const nano = Number.isFinite(ev.cpu_b5_median_ms) ? `${Number(ev.cpu_b5_median_ms).toFixed(2)} ms` : null;
    const snag = Number.isFinite(ev.snag_4t_rate) ? L.formatSnagRate(Number(ev.snag_4t_rate)) : null;
    if (!nano && !snag) return h("span", { class: "muted small" }, "—");
    return h("div", { class: "hist-cell-stack" },
      nano ? h("span", {}, `Nano ${nano}`) : null,
      snag ? h("span", { class: "small muted" }, `snag ${snag}`) : null);
  }

  function formatBuildCell(m) {
    const ev = m && m.eval && typeof m.eval === "object" ? m.eval : null;
    if (m.kind === "scripted" || !ev) return h("span", { class: "muted small" }, "—");
    const step = Number.isFinite(ev.train_step) ? L.formatSteps(Number(ev.train_step)) : null;
    const sha = typeof ev.git_sha === "string" && ev.git_sha.trim() ? ev.git_sha.trim().slice(0, 8) : null;
    const maps = L.formatTrainedMaps(m.trained_maps);
    if (!step && !sha && !maps) return h("span", { class: "muted small" }, "—");
    return h("div", { class: "hist-cell-stack" },
      step ? h("span", {}, `${step} steps`) : null,
      sha ? h("span", { class: "small muted" }, sha) : null,
      maps ? h("span", { class: "small muted", title: maps.full }, maps.short) : null);
  }

  function eloDeltaLabel(before, after) {
    if (!Number.isFinite(before) || !Number.isFinite(after)) return null;
    const d = Math.round(after - before);
    return h("span", { class: d > 0 ? "hist-delta-pos" : d < 0 ? "hist-delta-neg" : "muted" },
      `${d >= 0 ? "+" : "−"}${Math.abs(d)}`);
  }

  function buildDownloadControl(model, { compact = false } = {}) {
    if (model && model.kind === "scripted") {
      return h("span", { class: "muted small" }, "—");
    }
    const url = L.safeArchiveDownloadUrl(model && model.download_url);
    const extMatch = url ? /\.(onnx|safetensors)$/.exec(url) : null;
    const urlExt = extMatch ? extMatch[1] : null;
    const rawFmt = model && typeof model.download_format === "string"
      ? model.download_format.trim().toLowerCase()
      : null;
    const fmtValid = Boolean(rawFmt && rawFmt === urlExt);
    const sha = L.safeSha256(model && model.download_sha256);
    const rawBytes = model && model.download_bytes;
    const sizeValid = Number.isInteger(rawBytes) && rawBytes > 0 && rawBytes <= 500 * 1024 * 1024;
    const sizeLabel = sizeValid ? L.formatBytesMB(rawBytes) : null;

    if (!url || !urlExt || !fmtValid || !sha || !sizeLabel) {
      return h("span", { class: "small muted hist-dl-pending", "data-download-pending": "" },
        compact ? "No download yet" : "Archive pending");
    }

    const fmtLabel = urlExt.toUpperCase();
    const dlLink = h("a", {
      class: "btn hist-dl-btn",
      href: url,
      rel: "noopener noreferrer",
      download: true,
      "data-download-link": "",
    }, `Download .${urlExt}`);

    const metaUrl = L.safeArchiveMetaUrl(model.download_meta_url);
    const prefixMatch = /^(https:\/\/replays\.jean-ibarz\.com\/models\/[^/]+\/)/.exec(url);
    const metaLink = prefixMatch && metaUrl && metaUrl.startsWith(prefixMatch[1])
      ? h("a", { class: "hist-mini-link", href: metaUrl, rel: "noopener noreferrer", download: true }, "meta.json")
      : null;

    const metaRow = h("div", { class: "hist-dl-meta" },
      h("span", { class: "spec-chip" }, `${fmtLabel} · ${sizeLabel}`),
      h("span", { class: "spec-chip hist-pickle-free", "data-pickle-free": "" }, "pickle-free"),
      metaLink);

    let shaBtn = null;
    {
      const defaultLabel = `sha256: ${sha.slice(0, 8)}…${sha.slice(-6)}`;
      let resetTimer = null;
      shaBtn = h("button", {
        type: "button",
        class: "hist-sha-btn",
        title: sha,
        "data-sha256": sha,
        "aria-label": `Copy SHA-256 ${sha}`,
      }, defaultLabel);
      shaBtn.addEventListener("click", async () => {
        let ok = false;
        try {
          if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
            await navigator.clipboard.writeText(sha);
            ok = true;
          }
        } catch (_err) {
          ok = false;
        }
        if (!ok) {
          try {
            if (document.body && typeof document.body.appendChild === "function") {
              const ta = document.createElement("textarea");
              ta.value = sha;
              ta.setAttribute("readonly", "");
              ta.style.position = "fixed";
              ta.style.left = "-9999px";
              ta.style.opacity = "0";
              document.body.appendChild(ta);
              ta.select();
              ok = typeof document.execCommand === "function" && document.execCommand("copy");
              ta.remove();
            }
          } catch (_err) {
            ok = false;
          }
        }
        shaBtn.textContent = ok ? "Copied" : "Select to copy";
        if (shaBtn.classList && typeof shaBtn.classList.toggle === "function") {
          shaBtn.classList.toggle("copied", ok);
        }
        if (resetTimer) clearTimeout(resetTimer);
        resetTimer = setTimeout(() => {
          shaBtn.textContent = defaultLabel;
          if (shaBtn.classList && typeof shaBtn.classList.toggle === "function") {
            shaBtn.classList.toggle("copied", false);
          }
        }, 1800);
      });
    }

    return h("div", { class: `hist-dl-cell${compact ? " compact" : ""}` }, dlLink, metaRow, shaBtn);
  }

  function createHistoryController(opts) {
    const container = opts.container;
    const getManifest = opts.getManifest || (() => null);
    const isManifestSettled = opts.isManifestSettled || (() => true);
    let loaded = false;
    let loading = false;
    let loadError = null;
    let seasonsDoc = null;
    let modelsDoc = null;

    const state = {
      includeBots: false,
      query: "",
      metric: "elo", // "elo" | "wr"
      selectedSeasonId: null,
      revealActiveInArchive: false,
    };

    function getFilteredModels(models) {
      const q = state.query.trim().toLowerCase();
      return models.filter((m) => {
        if (!state.includeBots && m.kind === "scripted") return false;
        if (!q) return true;
        const hay = [m.id, m.checkpoint, m.lineage, m.bot, ...(m.team_slots || [])].filter(Boolean).join(" ").toLowerCase();
        return hay.includes(q);
      });
    }

    function isActiveSeasonRevealed(currentManifest) {
      if (!currentManifest || !currentManifest.league) return true;
      const progress = L.loadProgress(currentManifest.league);
      if (progress.reveal || state.revealActiveInArchive) return true;
      const lgMatches = Array.isArray(currentManifest.league.matches) ? currentManifest.league.matches : [];
      if (lgMatches.length > 0 && typeof L.index === "function" && typeof L.revealed === "function") {
        const rev = L.revealed(L.index(currentManifest), progress);
        if (rev && rev.shown && rev.shown.size >= lgMatches.length) return true;
      }
      return false;
    }

    function computeHiddenLiveSeasonId(seasons, currentManifest) {
      if (!currentManifest || !currentManifest.league) return null;
      if (isActiveSeasonRevealed(currentManifest)) return null;
      const live = seasons.find((s) => matchesLiveSeason(s, currentManifest));
      return live ? String(live.id) : null;
    }

    function buildModelTableRows(filteredModels, hiddenLiveSeasonId) {
      if (!filteredModels.length) {
        return [h("tr", {}, h("td", { colspan: "8", class: "muted small" }, "No models match this filter."))];
      }
      return filteredModels.map((m) => {
        const sum = visibleModelSummary(m, hiddenLiveSeasonId);
        return h("tr", {},
          h("th", { scope: "row" },
            h("div", { class: "hist-cell-stack" },
              h("span", { class: "model-pill" }, m.checkpoint || m.id),
              h("span", { class: "small muted hist-mono" },
                m.kind === "scripted" ? "scripted bot" : (m.lineage ? `lineage: ${m.lineage}` : "learned")))),
          h("td", {}, (m.team_slots || []).map((s) => h("span", { class: "spec-chip" }, s))),
          h("td", { class: "n small" },
            h("div", { class: "hist-cell-stack" },
              h("span", {}, `${shortDate(m.first_seen_at)} → ${shortDate(m.last_seen_at)}`),
              h("span", { class: "muted" }, sum.hiddenOnly ? "live season" : `${sum.seasonsCount} season${sum.seasonsCount === 1 ? "" : "s"}`))),
          h("td", {}, formatEvalCell(m)),
          h("td", { class: "small" }, formatPerfCell(m)),
          h("td", { class: "small" }, formatBuildCell(m)),
          h("td", { class: "n" },
            sum.hiddenOnly
              ? h("span", { class: "small muted", "data-live-record-hidden": "" }, "Hidden (live)")
              : h("div", { class: "hist-cell-stack" },
                  h("span", {}, `${sum.matchesWon}–${sum.matchesLost}`, sum.championships > 0 ? ` · 🏆 ${sum.championships}` : ""),
                  h("span", { class: "small muted" }, `${sum.roundsWon}–${sum.roundsLost} rds`),
                  Number.isFinite(sum.bestRating) ? h("span", { class: "small muted" }, `peak ${sum.bestRating}`) : null)),
          h("td", {}, buildDownloadControl(m)));
      });
    }

    async function load() {
      if (loaded || loading) return;
      const manifest = typeof getManifest === "function" ? getManifest() : null;
      if (manifest && manifest.history_available === false) {
        seasonsDoc = { schema: 1, seasons: [] };
        modelsDoc = { schema: 1, models: [] };
        loaded = true;
        render();
        return;
      }
      loading = true;
      loadError = null;
      render();
      try {
        const [sRes, mRes] = await Promise.all([
          fetch("./history/seasons.json", { cache: "no-cache" }),
          fetch("./history/models.json", { cache: "no-cache" }),
        ]);
        if (sRes.status === 404 || mRes.status === 404) {
          seasonsDoc = { schema: 1, seasons: [] };
          modelsDoc = { schema: 1, models: [] };
          loaded = true;
          return;
        }
        if (!sRes.ok) throw new Error(`seasons.json HTTP ${sRes.status}`);
        if (!mRes.ok) throw new Error(`models.json HTTP ${mRes.status}`);
        seasonsDoc = await sRes.json();
        modelsDoc = await mRes.json();
        const seasons = Array.isArray(seasonsDoc.seasons) ? seasonsDoc.seasons : [];
        if (seasons.length > 0 && !state.selectedSeasonId) {
          state.selectedSeasonId = seasons[seasons.length - 1].id;
        }
        loaded = true;
      } catch (err) {
        loadError = err && err.message ? err.message : "Could not load history archive.";
      } finally {
        loading = false;
        render();
      }
    }

    function renderSeasonDetail(season, currentManifest) {
      if (!season) {
        return h("div", { class: "box small muted" }, "Select a season to inspect its roster, standings, and match results.");
      }
      const teams = Array.isArray(season.teams) ? season.teams : [];
      const teamById = new Map(teams.map((t) => [t.id, t]));
      const tName = (id) => (teamById.get(id) && teamById.get(id).name) || id || "—";
      const isLive = matchesLiveSeason(season, currentManifest);
      const hideLiveSpoilers = isLive && !isActiveSeasonRevealed(currentManifest);
      const safeBase = L.safeReplayBaseUrl(season.replay_base_url);
      const tps = (season.rules && season.rules.ticks_per_second) || 20;

      let replayAction = null;
      if (isLive) {
        replayAction = h("a", { class: "btn primary hist-replay-btn", href: "./" }, "Watch current season →");
      } else if (safeBase) {
        replayAction = h("a", {
          class: "btn primary hist-replay-btn",
          href: safeBase,
          target: "_blank",
          rel: "noopener noreferrer",
        }, "Archived replays ↗");
      } else {
        replayAction = h("span", { class: "pill", title: "Cloudflare R2 replay pack upload is pending for this season." },
          "Summary archive (R2 upload pending)");
      }

      const modelsList = Array.isArray(modelsDoc && modelsDoc.models) ? modelsDoc.models : [];
      const modelById = new Map();
      const modelByCheckpoint = new Map();
      const ckptCounts = new Map();
      for (const m of modelsList) {
        if (!m || typeof m !== "object") continue;
        if (typeof m.id === "string" && m.id && !modelById.has(m.id)) {
          modelById.set(m.id, m);
        }
        if (m.kind !== "scripted" && typeof m.checkpoint === "string" && m.checkpoint) {
          ckptCounts.set(m.checkpoint, (ckptCounts.get(m.checkpoint) || 0) + 1);
          if (!modelByCheckpoint.has(m.checkpoint)) modelByCheckpoint.set(m.checkpoint, m);
        }
      }
      const matchModelForTeam = (t) => {
        if (!t || t.kind === "scripted") return null;
        // Mirror site_history._model_id_for_team() precedence exactly.
        if (typeof t.checkpoint === "string" && t.checkpoint) {
          const exact = modelById.get(t.checkpoint);
          if (exact && exact.kind !== "scripted") return exact;
          if (ckptCounts.get(t.checkpoint) === 1) {
            return modelByCheckpoint.get(t.checkpoint) || null;
          }
          return null;
        }
        if (typeof t.lineage === "string" && t.lineage) {
          const hit = modelById.get(t.lineage);
          if (hit && hit.kind !== "scripted") return hit;
          return null;
        }
        const teamKey = `team:${t.id || "unknown"}`;
        const hit = modelById.get(teamKey);
        return hit && hit.kind !== "scripted" ? hit : null;
      };

      const rosterCards = h("div", { class: "roster-grid" }, teams.map((t) => {
        const attr = L.modelAttribution(t);
        const matchedModel = matchModelForTeam(t);
        return h("div", { class: `roster-card${t.id === season.focus_team ? " focus" : ""}` },
          h("div", { class: "roster-head" },
            h("b", {}, t.name),
            h("span", { class: "model-pill", title: attr.tooltip }, attr.label)),
          attr.lineage && attr.lineage !== attr.label
            ? h("div", { class: "small muted hist-mono" }, `lineage: ${attr.lineage}`)
            : null,
          h("div", { class: "model-chips" },
            attr.startRating != null
              ? h("span", { class: "spec-chip" }, `${attr.startRating}${!hideLiveSpoilers && attr.finalRating != null ? ` → ${attr.finalRating}` : ""} Elo`)
              : null,
            attr.chips.filter((c) => c.key !== "sr").map((c) => h("span", { class: "spec-chip", title: c.title }, c.text))),
          t.kind !== "scripted" ? buildDownloadControl(matchedModel, { compact: true }) : null);
      }));

      if (hideLiveSpoilers) {
        const revealBtn = h("button", { type: "button", class: "btn" }, "Show active season results (spoilers)");
        revealBtn.addEventListener("click", () => {
          state.revealActiveInArchive = true;
          render();
        });
        return h("div", { class: "hist-season-detail", "data-season-id": season.id },
          h("div", { class: "hist-detail-head" },
            h("div", {},
              h("span", { class: "kicker" }, `LIVE SEASON · ${season.recorded_on || "—"}`),
              h("h3", {}, `${season.name || "TactiSwarm League"}${season.season != null ? ` · Season ${season.season}` : ""}`)),
            replayAction),
          h("div", { class: "box" },
            h("div", { class: "small" }, "Results for the currently active season stay hidden until you finish watching it (or toggle spoilers)."),
            h("div", {}, revealBtn)),
          h("h4", { class: "hist-subhead" }, "Team → Model Roster"),
          rosterCards);
      }

      const standings = Array.isArray(season.standings) ? season.standings : [];
      const standingsTable = standings.length
        ? h("div", { class: "tablewrap", tabindex: "0", role: "region", "aria-label": "Season standings table" }, h("table", { class: "st" },
            h("thead", {}, h("tr", {}, ["#", "Team · model", "Start → Final", "W–L", "Rounds ±", "Last 3"].map((lbl) => h("th", { scope: "col" }, lbl)))),
            h("tbody", {}, standings.map((r) => {
              const t = teamById.get(r.team) || { id: r.team, name: r.team };
              const attr = L.modelAttribution(t);
              const startR = attr.startRating;
              const finalR = Number.isFinite(r.final_rating) ? r.final_rating : r.rating;
              return h("tr", { class: r.team === season.focus_team ? "focus" : null },
                h("td", { class: "n" }, String(r.position)),
                h("th", { scope: "row" },
                  h("div", { class: "team-cell" },
                    h("span", {}, tName(r.team), season.champion === r.team ? " 🏆" : ""),
                    h("span", { class: "model-pill", title: attr.tooltip }, attr.label))),
                h("td", { class: "n" },
                  startR != null && Number.isFinite(finalR)
                    ? [String(startR), " → ", String(Math.round(finalR)), " ", eloDeltaLabel(startR, finalR)]
                    : (Number.isFinite(finalR) ? String(Math.round(finalR)) : "—")),
                h("td", { class: "n" }, `${r.won}–${r.lost}`),
                h("td", { class: "n" }, `${r.round_diff > 0 ? "+" : r.round_diff < 0 ? "−" : ""}${Math.abs(r.round_diff)}`),
                h("td", {}, h("span", { class: "form" }, Array.isArray(r.form) && r.form.length ? r.form.slice(-3).join(" ") : "—")));
            }))))
        : null;

      const matches = Array.isArray(season.matches) ? season.matches : [];
      const matchRows = matches.map((m) => {
        const stageText = m.stage === "regular"
          ? `MD${m.matchday}`
          : (m.stage === "showcase" ? `Battle ${m.matchday}` : L.stageLabel(m));
        const scHome = m.score && Number.isFinite(m.score[m.home]) ? m.score[m.home] : 0;
        const scAway = m.score && Number.isFinite(m.score[m.away]) ? m.score[m.away] : 0;
        const homeRb = m.rating_before && m.rating_before[m.home];
        const homeRa = m.rating_after && m.rating_after[m.home];
        const awayRb = m.rating_before && m.rating_before[m.away];
        const awayRa = m.rating_after && m.rating_after[m.away];
        const filmedBattle = Array.isArray(m.rounds)
          ? m.rounds.find((r) => Number.isInteger(r.battle) && r.battle >= 0)
          : null;
        const roundItems = (Array.isArray(m.rounds) ? m.rounds : []).map((r) =>
          h("div", { class: "hist-round-line" },
            h("span", {}, `R${r.n}: ${tName(r.attacker)} (T) vs ${tName(r.defender)} (CT)`),
            h("span", { class: "hist-mono small" },
              `${r.winner ? tName(r.winner) : "Draw"} · ${L.reasonText(r.win_reason)} · ${L.clock(r.ticks || 0, tps)}` +
              (r.kills ? ` · ${r.kills[m.home] ?? 0}-${r.kills[m.away] ?? 0} kills` : ""))));
        const watchLink = isLive && filmedBattle
          ? h("a", { class: "hist-mini-link", href: `./?battle=${filmedBattle.battle}` }, "Watch →")
          : null;
        return h("details", { class: "hist-match-row" },
          h("summary", {},
            h("span", { class: "hist-match-stage" }, stageText),
            h("span", { class: "hist-match-map muted" }, m.map_name || (m.map_id != null ? `Map ${m.map_id}` : "—")),
            h("span", { class: "hist-match-score" },
              h("span", { class: m.winner === m.home ? "hist-win-text" : "" }, tName(m.home)),
              " ",
              h("b", {}, `${scHome}–${scAway}`),
              " ",
              h("span", { class: m.winner === m.away ? "hist-win-text" : "" }, tName(m.away))),
            h("span", { class: "hist-match-elo small muted" },
              homeRb != null && homeRa != null
                ? [eloDeltaLabel(homeRb, homeRa), " / ", eloDeltaLabel(awayRb, awayRa)]
                : ""),
            watchLink),
          h("div", { class: "hist-rounds-body" }, roundItems));
      });

      return h("div", { class: "hist-season-detail", "data-season-id": season.id },
        h("div", { class: "hist-detail-head" },
          h("div", { style: "display:flex;flex-direction:column;gap:4px" },
            h("span", { class: "kicker" },
              `${season.kind === "league" ? "LEAGUE SEASON" : "PRE-LEAGUE SHOWCASE"} · ${season.recorded_on || shortDate(season.first_seen_at)}` +
              (season.source_commit ? ` · ${season.source_commit}` : "") +
              (season.publish_count > 1 ? ` · ${season.publish_count} publishes` : "")),
            h("h3", {},
              `${season.name || "TactiSwarm League"}`,
              season.champion ? ` · Champion: ${tName(season.champion)}` : "")),
          replayAction),
        h("div", { class: "hist-subhead" }, "Team → Model Roster"),
        rosterCards,
        standingsTable ? h("div", { class: "hist-subhead" }, "Final Standings") : null,
        standingsTable,
        h("div", { class: "hist-subhead" }, `Matches (${matches.length})`),
        h("div", { class: "hist-match-list" }, matchRows));
    }

    function render() {
      if (!container) return;
      if (loading || (loaded && !isManifestSettled())) {
        container.replaceChildren(h("div", { class: "box small muted" }, "Loading archive history…"));
        return;
      }
      if (loadError) {
        container.replaceChildren(h("div", { class: "box" },
          h("div", { class: "kicker" }, "Archive unavailable"),
          h("div", { class: "small muted" }, `Could not load history files (${loadError}).`)));
        return;
      }
      if (!loaded) {
        container.replaceChildren(h("div", { class: "box small muted" }, "Open this tab to load season & model history."));
        return;
      }
      const seasons = Array.isArray(seasonsDoc && seasonsDoc.seasons) ? seasonsDoc.seasons : [];
      const models = Array.isArray(modelsDoc && modelsDoc.models) ? modelsDoc.models : [];
      if (!seasons.length && !models.length) {
        container.replaceChildren(h("div", { class: "box" },
          h("div", { class: "kicker" }, "Inaugural season"),
          h("div", { class: "small muted" },
            "Season 1 is the first archived season. Multi-season standings and model progression comparisons will appear here after Season 2 concludes.")));
        return;
      }

      const currentManifest = getManifest();
      const hiddenLiveSeasonId = computeHiddenLiveSeasonId(seasons, currentManifest);
      const leagueSeasons = seasons.filter((s) => s.kind === "league");
      const legacySeasons = seasons.filter((s) => s.kind !== "league");
      const learnedModels = models.filter((m) => m.kind === "learned");
      const lineages = new Set(learnedModels.map((m) => m.lineage).filter(Boolean));
      const latestSeason = seasons[seasons.length - 1];
      const latestChampionText = (() => {
        if (!latestSeason || !latestSeason.champion) return "—";
        if (hiddenLiveSeasonId && String(latestSeason.id) === hiddenLiveSeasonId) return "Hidden";
        const t = (latestSeason.teams || []).find((x) => x.id === latestSeason.champion);
        return t ? t.name : latestSeason.champion;
      })();

      const chartSlot = h("div", { class: "hist-chart-slot" });
      const tableBody = h("tbody", {});
      const updateModelViews = () => {
        const filtered = getFilteredModels(models);
        chartSlot.replaceChildren(buildTimelineChart(filtered, seasons, state.metric, { hiddenSeasonId: hiddenLiveSeasonId }));
        tableBody.replaceChildren(...buildModelTableRows(filtered, hiddenLiveSeasonId));
      };
      updateModelViews();

      const searchInput = h("input", {
        type: "search",
        class: "hist-search",
        placeholder: "Filter checkpoint, lineage, or team…",
        value: state.query,
        "aria-label": "Filter published models",
      });
      searchInput.addEventListener("input", () => {
        state.query = searchInput.value;
        updateModelViews();
      });

      const botToggle = h("input", { type: "checkbox", checked: state.includeBots ? true : null });
      botToggle.addEventListener("change", () => {
        state.includeBots = botToggle.checked;
        updateModelViews();
      });

      const metricBtn = (id, text) => {
        const b = h("button", {
          type: "button",
          class: `hist-seg-btn${state.metric === id ? " active" : ""}`,
          "aria-pressed": state.metric === id ? "true" : "false",
        }, text);
        b.addEventListener("click", () => {
          state.metric = id;
          for (const sibling of b.parentNode.querySelectorAll(".hist-seg-btn")) {
            const active = sibling === b;
            sibling.classList.toggle("active", active);
            sibling.setAttribute("aria-pressed", active ? "true" : "false");
          }
          updateModelViews();
        });
        return b;
      };

      const newestFirst = [...seasons].reverse();
      const selectedSeason = seasons.find((s) => s.id === state.selectedSeasonId) || newestFirst[0];
      const detailSlot = h("div", { class: "hist-detail-slot" }, renderSeasonDetail(selectedSeason, currentManifest));
      const seasonSelect = h("select", { class: "hist-select", "aria-label": "Select archived season" },
        newestFirst.map((s) => {
          const isLive = matchesLiveSeason(s, currentManifest);
          const tag = s.kind === "league" ? `S${s.season ?? 1}` : "Legacy";
          return h("option", { value: s.id, selected: s.id === (selectedSeason && selectedSeason.id) ? true : null },
            `${s.recorded_on || shortDate(s.first_seen_at)} · ${tag}${isLive ? " (live)" : ""} · ${s.matches ? s.matches.length : 0} matches`);
        }));
      seasonSelect.addEventListener("change", () => {
        state.selectedSeasonId = seasonSelect.value;
        const picked = seasons.find((s) => s.id === state.selectedSeasonId) || newestFirst[0];
        detailSlot.replaceChildren(renderSeasonDetail(picked, currentManifest));
      });

      container.replaceChildren(
        h("div", { class: "hist-kpi-grid" },
          h("div", { class: "card" },
            h("span", { class: "kicker" }, "Archived seasons"),
            h("b", { class: "hist-kpi-val" }, String(seasons.length)),
            h("span", { class: "small muted" }, `${leagueSeasons.length} league · ${legacySeasons.length} legacy`)),
          h("div", { class: "card" },
            h("span", { class: "kicker" }, "Unique checkpoints"),
            h("b", { class: "hist-kpi-val" }, String(learnedModels.length)),
            h("span", { class: "small muted" }, `${models.length - learnedModels.length} scripted bots`)),
          h("div", { class: "card" },
            h("span", { class: "kicker" }, "Unique lineages"),
            h("b", { class: "hist-kpi-val" }, String(lineages.size)),
            h("span", { class: "small muted" }, "self-play training lines")),
          h("div", { class: "card" },
            h("span", { class: "kicker" }, "Latest champion"),
            h("b", { class: "hist-kpi-val", style: "font-size:20px" }, latestChampionText),
            h("span", { class: "small muted" }, latestSeason ? shortDate(latestSeason.recorded_on || latestSeason.first_seen_at) : "—"))),

        h("section", { class: "box hist-section", "aria-labelledby": "histModelsTitle" },
          h("div", { class: "hist-section-head" },
            h("div", {},
              h("span", { class: "kicker" }, "MODEL REGISTRY · PUSH TIMELINE"),
              h("h2", { id: "histModelsTitle" }, "Every model published to the site")),
            h("div", { class: "hist-controls" },
              searchInput,
              h("label", { class: "toggle small" }, botToggle, "Include scripted bots"),
              h("div", { class: "hist-seg", role: "group", "aria-label": "Timeline metric" },
                metricBtn("elo", "Final Elo"),
                metricBtn("wr", "Eval WR %")))),
          chartSlot,
          h("div", { class: "tablewrap", tabindex: "0", role: "region", "aria-label": "Historical model metrics table" }, h("table", { class: "st hist-model-table" },
            h("thead", {}, h("tr", {}, ["Model · lineage", "Team slot(s)", "First → last", "Eval (s23)", "Nano / snag", "Steps / SHA", "Archive W–L", "Download"].map((lbl) => h("th", { scope: "col" }, lbl)))),
            tableBody)),
          h("div", { class: "small muted" },
            hiddenLiveSeasonId
              ? "Active season results are excluded from the timeline, W–L, peak Elo, and championships until finished or revealed."
              : "Archive totals aggregate every deduplicated season recorded in the public archive.")),

        h("section", { class: "box hist-section", "aria-labelledby": "histArchiveTitle" },
          h("div", { class: "hist-section-head" },
            h("div", {},
              h("span", { class: "kicker" }, "SEASON ARCHIVE"),
              h("h2", { id: "histArchiveTitle" }, "Past seasons & match records")),
            seasonSelect),
          detailSlot));
    }

    function resetArchiveReveal() {
      state.revealActiveInArchive = false;
    }

    function isLoaded() {
      return loaded || loading;
    }

    return { load, render, matchesLiveSeason, visibleModelSummary, resetArchiveReveal, isLoaded };
  }

  window.TactiSwarmLeagueHistory = {
    createHistoryController,
    buildTimelineChart,
    buildDownloadControl,
    matchesLiveSeason,
    visibleModelSummary,
  };
})();
