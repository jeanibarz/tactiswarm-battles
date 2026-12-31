// Public static rankings page (rankings.html): renders anchored side-aware Bradley-Terry
// Elo tracks from ./elo/rankings.json with Season 1 spoiler gating via league_common.js.
// Pure DOM / SVG construction (zero innerHTML).
(() => {
  "use strict";

  const STATUS_TIER = new Map([
    ["Confirmed", 0],
    ["Anchor", 0],
    ["Provisional", 1],
    ["Unanchored", 2],
    ["Baseline", 3],
    ["Disconnected", 4],
  ]);
  const SERIES_COLORS = [
    "#38bdf8",
    "#34d399",
    "#f59e0b",
    "#a78bfa",
    "#fb7185",
    "#2dd4bf",
    "#facc15",
    "#60a5fa",
  ];
  const GENERIC_STEMS = new Set(["best", "latest", "bc", "deployed", "deployed_best"]);
  const SVG_NS = "http://www.w3.org/2000/svg";

  function hasOwn(obj, key) {
    return obj != null && Object.prototype.hasOwnProperty.call(obj, key);
  }

  function h(tag, attrs, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === "class") node.className = v;
      else if (k === "style") node.style.cssText = v;
      else node.setAttribute(k, v === true ? "" : String(v));
    }
    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  }

  function svgEl(tag, attrs, ...children) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      node.setAttribute(k, String(v));
    }
    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  }

  function isValidRankingsDoc(doc) {
    return (
      doc != null &&
      typeof doc === "object" &&
      doc.schema === 1 &&
      doc.tracks != null &&
      typeof doc.tracks === "object" &&
      !Array.isArray(doc.tracks)
    );
  }

  function finiteNum(value) {
    return typeof value === "number" && Number.isFinite(value);
  }

  function fmtNum(value, digits = 0) {
    if (!finiteNum(value)) return "—";
    return value.toFixed(digits);
  }

  function fmtSigned(value, digits = 0) {
    if (!finiteNum(value)) return "—";
    const abs = Math.abs(value).toFixed(digits);
    if (value > 0) return `+${abs}`;
    if (value < 0) return `−${abs}`;
    return abs;
  }

  function fmtStep(step) {
    if (!finiteNum(step)) return "—";
    if (step >= 1e6) return `${(step / 1e6).toFixed(step % 1e6 === 0 ? 0 : 1)}M`;
    if (step >= 1e3) return `${(step / 1e3).toFixed(0)}k`;
    return String(step);
  }

  function fmtDate(raw) {
    if (typeof raw !== "string" || !raw) return "—";
    const m = raw.match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : raw;
  }

  function sortEntries(entries) {
    const list = Array.isArray(entries) ? [...entries] : [];
    list.sort((a, b) => {
      const ta = STATUS_TIER.has(a.status) ? STATUS_TIER.get(a.status) : 5;
      const tb = STATUS_TIER.has(b.status) ? STATUS_TIER.get(b.status) : 5;
      if (ta !== tb) return ta - tb;
      const ra = finiteNum(a.rank_score) ? a.rank_score : -Infinity;
      const rb = finiteNum(b.rank_score) ? b.rank_score : -Infinity;
      if (ra !== rb) return rb - ra;
      const ea = finiteNum(a.elo) ? a.elo : -Infinity;
      const eb = finiteNum(b.elo) ? b.elo : -Infinity;
      if (ea !== eb) return eb - ea;
      return String(a.model_id || "").localeCompare(String(b.model_id || ""));
    });
    const competitive = list.filter((e) => e.status !== "Baseline" && e.status !== "Disconnected");
    const baseline = list.filter((e) => e.status === "Baseline");
    const disconnected = list.filter((e) => e.status === "Disconnected");
    return { all: list, competitive, baseline, disconnected };
  }

  function season1Keys(manifest) {
    const lineages = new Set();
    const stems = new Set();
    const league = manifest && manifest.league;
    if (!league || !Array.isArray(league.teams)) return { lineages, stems };
    for (const team of league.teams) {
      if (!team || team.kind === "scripted") continue;
      if (typeof team.lineage === "string" && team.lineage.trim()) {
        lineages.add(team.lineage.trim().toLowerCase());
      }
      if (typeof team.checkpoint === "string" && team.checkpoint.trim()) {
        const clean = team.checkpoint
          .trim()
          .toLowerCase()
          .replace(/\.pt$/i, "")
          .replace(/_(latest|best|deployed|deployed_best|bc)$/i, "");
        if (clean && !GENERIC_STEMS.has(clean)) stems.add(clean);
      }
    }
    return { lineages, stems };
  }

  function isSeason1Revealed(manifest) {
    const L = typeof window !== "undefined" ? window.TactiSwarmLeague : null;
    if (!manifest || !manifest.league || !Array.isArray(manifest.league.matches)) return true;
    // Fail closed if league_common.js is missing while a Season 1 manifest is present.
    if (!L) return false;
    const progress = L.loadProgress(manifest.league);
    if (progress.reveal === true) return true;
    const idx = L.index(manifest);
    const rev = L.revealed(idx, progress);
    if (rev.all) return true;
    return manifest.league.matches.every((m) => rev.shown.has(m.id));
  }

  function buildHiddenMatcher(manifest) {
    if (!manifest || !manifest.league || isSeason1Revealed(manifest)) {
      return { active: false, isHiddenEntry: () => false, isHiddenLineage: () => false };
    }
    const { lineages, stems } = season1Keys(manifest);
    if (lineages.size === 0 && stems.size === 0) {
      return { active: false, isHiddenEntry: () => false, isHiddenLineage: () => false };
    }
    const isHiddenLineage = (lin) =>
      typeof lin === "string" && lineages.has(lin.trim().toLowerCase());
    const isHiddenEntry = (entry) => {
      if (!entry || entry.kind === "bot" || entry.kind === "baseline" || entry.status === "Baseline") {
        return false;
      }
      if (isHiddenLineage(entry.lineage)) return true;
      const fields = [entry.model_id, entry.name].filter((s) => typeof s === "string").map((s) => s.toLowerCase());
      for (const stem of stems) {
        if (fields.some((f) => f === stem || f.includes(stem))) return true;
      }
      for (const lin of lineages) {
        if (fields.some((f) => f === lin || f.includes(lin))) return true;
      }
      return false;
    };
    return { active: true, isHiddenEntry, isHiddenLineage };
  }

  function cellSymbol(cell) {
    if (!cell || !Array.isArray(cell.ci95) || cell.ci95.length !== 2) return "≈";
    const [lo, hi] = cell.ci95;
    if (finiteNum(lo) && lo > 0) return "▲";
    if (finiteNum(hi) && hi < 0) return "▼";
    return "≈";
  }

  function formatOutcomeCounts(track) {
    const decisive = finiteNum(track.decisive_total) ? track.decisive_total : null;
    const ties = finiteNum(track.ties_mutual_wipe_total) ? track.ties_mutual_wipe_total : null;
    const truncated = finiteNum(track.truncated_total) ? track.truncated_total : 0;
    const doubleLoss = finiteNum(track.double_loss_total) ? track.double_loss_total : 0;
    const doubleLossRate = finiteNum(track.double_loss_rate) ? track.double_loss_rate : 0;
    return { decisive, ties, truncated, doubleLoss, doubleLossRate };
  }

  function applySpoilerGuard(track, matcher) {
    const entries = Array.isArray(track.entries) ? track.entries : [];
    const hiddenIds = new Set();
    let hiddenCount = 0;
    const guardedEntries = entries.map((e) => {
      if (matcher.isHiddenEntry(e)) {
        hiddenIds.add(e.model_id);
        hiddenCount += 1;
        return {
          ...e,
          hidden: true,
          display_name: "Hidden Season 1 team",
        };
      }
      return { ...e, hidden: false, display_name: e.name || e.model_id };
    });

    const trajectories = (Array.isArray(track.trajectories) ? track.trajectories : [])
      .filter((tr) => tr && !matcher.isHiddenLineage(tr.lineage))
      .map((tr) => ({
        ...tr,
        points: (Array.isArray(tr.points) ? tr.points : []).filter(
          (pt) => pt && !hiddenIds.has(pt.model_id) && !matcher.isHiddenEntry(pt)
        ),
      }))
      .filter((tr) => tr.points.length > 0);

    const frontier = (Array.isArray(track.frontier) ? track.frontier : [])
      .filter(
        (pt) =>
          pt &&
          !hiddenIds.has(pt.model_id) &&
          !matcher.isHiddenLineage(pt.lineage) &&
          !matcher.isHiddenEntry(pt)
      );

    const pw = track.pairwise && typeof track.pairwise === "object" ? track.pairwise : { model_ids: [], cells: {} };
    const modelIds = Array.isArray(pw.model_ids) ? pw.model_ids : [];
    const cells = pw.cells && typeof pw.cells === "object" ? pw.cells : {};
    const byId = new Map(guardedEntries.map((e) => [e.model_id, e]));

    return {
      entries: guardedEntries,
      hiddenIds,
      hiddenCount,
      trajectories,
      frontier,
      pairwiseIds: modelIds,
      pairwiseCells: cells,
      byId,
    };
  }

  function buildStatusBadge(status) {
    const cls = String(status || "unanchored").toLowerCase();
    return h("span", { class: `badge ${cls}` }, status || "Unknown");
  }

  function buildNiceScale(minVal, maxVal, padFrac = 0.08) {
    let lo = minVal;
    let hi = maxVal;
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) return { lo: 1200, hi: 1600 };
    if (lo === hi) {
      lo -= 100;
      hi += 100;
    } else {
      const span = hi - lo;
      lo -= span * padFrac;
      hi += span * padFrac;
    }
    return { lo, hi };
  }

  function isBotBaselinePoint(pt, byId) {
    if (!pt) return false;
    if (pt.kind === "bot" || pt.kind === "baseline" || pt.status === "Baseline") return true;
    const id = String(pt.model_id || "");
    if (/^bot:/i.test(id)) return true;
    const entry = byId && byId.get(pt.model_id);
    return Boolean(entry && (entry.kind === "bot" || entry.kind === "baseline" || entry.status === "Baseline"));
  }

  function stripDuplicateEraPrefix(label, era) {
    const raw = String(label || "");
    if (era == null || era === "") return raw;
    const re = new RegExp(`^Era\\s+${String(era).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*[·:\\-–]?\\s*`, "i");
    const stripped = raw.replace(re, "").trim();
    return stripped || raw;
  }

  function shortBotLabel(pt) {
    const raw = String(pt.name || pt.model_id || "bot").replace(/\s+Bot$/i, "").trim();
    return raw.length > 22 ? `${raw.slice(0, 21)}…` : raw;
  }

  function renderFrontierChart(track, guarded, tooltipEl) {
    const allPts = guarded.frontier.filter((pt) => finiteNum(pt.elo));
    const botRefs = allPts.filter((pt) => isBotBaselinePoint(pt, guarded.byId));
    const aiPtsRaw = allPts.filter((pt) => !isBotBaselinePoint(pt, guarded.byId));
    const datedAiPts = aiPtsRaw
      .map((pt) => ({ pt, ts: Date.parse(String(pt.created_at || "")) }))
      .filter((item) => Number.isFinite(item.ts))
      .sort((a, b) => a.ts - b.ts);
    const undatedAiPts = aiPtsRaw.filter((pt) => !Number.isFinite(Date.parse(String(pt.created_at || ""))));
    const pts = [...datedAiPts.map((d) => d.pt), ...undatedAiPts];

    if (pts.length === 0 && botRefs.length === 0) {
      return h("div", { class: "small muted" }, "No visible Confirmed frontier models on this track yet.");
    }
    const W = 900;
    const H = 300;
    const hasBotLabels = botRefs.length > 0;
    const hasAnyRefLabel = hasBotLabels || finiteNum(track.anchor_elo);
    const M = { l: 64, r: hasBotLabels ? 210 : (hasAnyRefLabel ? 120 : 48), t: 24, b: 46 };
    const pw = W - M.l - M.r;
    const ph = H - M.t - M.b;

    const ys = [];
    for (const pt of allPts) {
      if (Array.isArray(pt.ci95_local) && finiteNum(pt.ci95_local[0]) && finiteNum(pt.ci95_local[1])) {
        ys.push(pt.ci95_local[0], pt.ci95_local[1]);
      } else {
        ys.push(pt.elo);
      }
      if (finiteNum(pt.rank_score)) ys.push(pt.rank_score);
    }
    if (finiteNum(track.anchor_elo)) ys.push(track.anchor_elo);
    const { lo: yLo, hi: yHi } = buildNiceScale(Math.min(...ys), Math.max(...ys));
    const yAt = (v) => M.t + (1 - (v - yLo) / (yHi - yLo)) * ph;

    // Proportional UTC time scale for dated AI points (no fabricated dates when timestamps are absent).
    const useTimeAxis = datedAiPts.length > 0;
    const tMin = useTimeAxis ? Math.min(...datedAiPts.map((d) => d.ts)) : 0;
    const tMax = useTimeAxis ? Math.max(...datedAiPts.map((d) => d.ts)) : 1;
    const tSpan = tMax === tMin ? 1 : tMax - tMin;
    const plotPositions = new Map();
    const polylinePts = useTimeAxis ? datedAiPts.map((d) => d.pt) : undatedAiPts;
    if (datedAiPts.length === 1) {
      plotPositions.set(datedAiPts[0].pt, M.l + pw / 2);
    } else if (datedAiPts.length > 1) {
      const xs = datedAiPts.map((item) => M.l + ((item.ts - tMin) / tSpan) * pw);
      for (let i = 1; i < xs.length; i++) {
        if (xs[i] - xs[i - 1] < 10) xs[i] = xs[i - 1] + 10;
      }
      if (xs[xs.length - 1] > W - M.r) {
        xs[xs.length - 1] = W - M.r;
        for (let i = xs.length - 2; i >= 0; i--) {
          if (xs[i + 1] - xs[i] < 10) xs[i] = Math.max(M.l, xs[i + 1] - 10);
        }
      }
      datedAiPts.forEach((item, i) => plotPositions.set(item.pt, xs[i]));
    }
    if (!useTimeAxis) {
      undatedAiPts.forEach((pt, idx) => {
        plotPositions.set(pt, undatedAiPts.length === 1 ? M.l + pw / 2 : M.l + (idx / (undatedAiPts.length - 1)) * pw);
      });
    } else if (undatedAiPts.length > 0) {
      // Keep undated points off the proportional UTC time axis to prevent backwards polyline jumps.
      undatedAiPts.forEach((pt) => plotPositions.set(pt, null));
    }
    const xAtPt = (pt) => plotPositions.get(pt);

    const svg = svgEl(
      "svg",
      {
        viewBox: `0 0 ${W} ${H}`,
        role: "group",
        "aria-labelledby": "frontierTitle frontierDesc",
      },
      svgEl("title", { id: "frontierTitle" }, `Era ${track.physics_era} generation frontier`),
      svgEl(
        "desc",
        { id: "frontierDesc" },
        `Confirmed learned model Elo with 95% local confidence bars and rank_score (Elo - 2 SE_local) plotted over UTC date. Scripted bots appear solely as dashed horizontal baselines. Axis resets per physics era.`
      )
    );

    const ticks = 4;
    for (let i = 0; i <= ticks; i++) {
      const val = yLo + (i / ticks) * (yHi - yLo);
      const yy = yAt(val);
      svg.append(
        svgEl("line", { x1: M.l, x2: W - M.r, y1: yy, y2: yy, stroke: "#1c2a42", "stroke-width": 1 }),
        svgEl(
          "text",
          { x: M.l - 10, y: yy + 4, fill: "#94a3b8", "font-size": 11, "font-family": "var(--mono)", "text-anchor": "end" },
          val.toFixed(0)
        )
      );
    }

    // Horizontal dashed reference lines for anchor and scripted bots (never joined into AI polyline).
    const refLines = [];
    if (finiteNum(track.anchor_elo)) {
      refLines.push({
        label: `anchor ${fmtNum(track.anchor_elo, 0)}`,
        elo: track.anchor_elo,
        stroke: "#38bdf8",
        textFill: "#7dd3fc",
        dash: "5 5",
      });
    }
    const botPalette = ["#f59e0b", "#cbd5e1", "#a78bfa", "#fbbf24"];
    botRefs.forEach((bot, bi) => {
      refLines.push({
        label: `${shortBotLabel(bot)} (${fmtNum(bot.elo, 0)})`,
        elo: bot.elo,
        stroke: botPalette[bi % botPalette.length],
        textFill: "#e2e8f0",
        dash: "3 4",
      });
    });
    const refSorted = refLines.map((rl) => ({ ...rl, y: yAt(rl.elo), ly: yAt(rl.elo) })).sort((a, b) => a.ly - b.ly);
    for (let i = 1; i < refSorted.length; i++) {
      if (refSorted[i].ly - refSorted[i - 1].ly < 13) refSorted[i].ly = refSorted[i - 1].ly + 13;
    }
    if (refSorted.length > 0 && refSorted[refSorted.length - 1].ly > H - M.b) {
      const shift = refSorted[refSorted.length - 1].ly - (H - M.b);
      for (const rl of refSorted) rl.ly -= shift;
    }
    if (refSorted.length > 0 && refSorted[0].ly < M.t) {
      const shiftDown = M.t - refSorted[0].ly;
      for (const rl of refSorted) rl.ly = Math.min(H - M.b, rl.ly + shiftDown);
    }
    refSorted.forEach((rl) => {
      svg.append(
        svgEl("line", {
          x1: M.l,
          x2: W - M.r,
          y1: rl.y,
          y2: rl.y,
          stroke: rl.stroke,
          "stroke-dasharray": rl.dash,
          "stroke-width": 1.25,
          opacity: 0.72,
        })
      );
      if (hasAnyRefLabel) {
        svg.append(
          svgEl(
            "text",
            { x: W - M.r + 8, y: rl.ly + 4, fill: rl.textFill, "font-size": 11, "font-family": "var(--mono)", "text-anchor": "start" },
            rl.label
          )
        );
      }
    });

    const linePts = polylinePts
      .map((pt) => {
        const x = xAtPt(pt);
        return x == null ? null : `${x.toFixed(1)},${yAt(finiteNum(pt.rank_score) ? pt.rank_score : pt.elo).toFixed(1)}`;
      })
      .filter(Boolean);
    if (linePts.length > 1) {
      svg.append(
        svgEl("polyline", {
          points: linePts.join(" "),
          fill: "none",
          stroke: "#34d399",
          "stroke-width": 2.2,
        })
      );
    }

    // Deduplicated unique UTC date ticks with generous spacing so labels never overlap or clip.
    const drawnTicks = [];
    const seenDates = new Set();
    const eraHitLayer = svgEl("g", { "aria-hidden": "true" });
    const eraDotLayer = svgEl("g", {});
    polylinePts.forEach((pt) => {
      const cx = xAtPt(pt);
      if (cx == null) return;
      const cy = yAt(pt.elo);
      if (Array.isArray(pt.ci95_local) && finiteNum(pt.ci95_local[0]) && finiteNum(pt.ci95_local[1])) {
        svg.append(
          svgEl("line", {
            x1: cx,
            x2: cx,
            y1: yAt(pt.ci95_local[0]),
            y2: yAt(pt.ci95_local[1]),
            stroke: "#38bdf8",
            "stroke-width": 2,
          })
        );
      }
      if (finiteNum(pt.rank_score)) {
        svg.append(
          svgEl("rect", {
            x: cx - 3.5,
            y: yAt(pt.rank_score) - 3.5,
            width: 7,
            height: 7,
            fill: "#34d399",
          })
        );
      }
      const dateTxt = fmtDate(pt.created_at);
      const label = `${pt.name || pt.model_id} · ${dateTxt} · Elo ${fmtNum(pt.elo, 1)} · rank_score ${fmtNum(pt.rank_score, 1)} · SE_local ${fmtNum(pt.se_local, 1)}`;
      const dot = svgEl("circle", {
        cx,
        cy,
        r: 5.5,
        fill: "#38bdf8",
        stroke: "#06111c",
        "stroke-width": 1.5,
        class: "chart-point",
        tabindex: "0",
        role: "button",
        "aria-label": label,
      });
      const showTip = () => { tooltipEl.textContent = label; };
      const hit = svgEl("circle", { cx, cy, r: 22, fill: "transparent", style: "cursor:pointer" });
      hit.addEventListener("mouseenter", showTip);
      hit.addEventListener("click", showTip);
      dot.addEventListener("mouseenter", showTip);
      dot.addEventListener("focus", showTip);
      dot.addEventListener("click", showTip);
      dot.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); showTip(); }
      });
      eraHitLayer.append(hit);
      eraDotLayer.append(dot);
      if (dateTxt !== "—" && !seenDates.has(dateTxt)) {
        const lastTickX = drawnTicks.length ? drawnTicks[drawnTicks.length - 1] : -Infinity;
        if (cx - lastTickX >= 76) {
          seenDates.add(dateTxt);
          drawnTicks.push(cx);
          svg.append(
            svgEl(
              "text",
              { x: cx, y: H - 14, fill: "#94a3b8", "font-size": 11, "font-family": "var(--mono)", "text-anchor": "middle" },
              dateTxt
            )
          );
        }
      }
    });
    svg.append(eraHitLayer, eraDotLayer);

    const fallbackRows = [
      ...pts.map((pt) =>
        h("tr", {},
          h("td", {}, pt.name || pt.model_id),
          h("td", { class: "n" }, fmtDate(pt.created_at)),
          h("td", { class: "n" }, fmtNum(pt.elo, 1)),
          h("td", { class: "n" }, fmtNum(pt.rank_score, 1)),
          h("td", { class: "n" }, Array.isArray(pt.ci95_local) ? `${fmtNum(pt.ci95_local[0], 0)}..${fmtNum(pt.ci95_local[1], 0)}` : "—"))
      ),
      ...botRefs.map((pt) =>
        h("tr", { class: "baseline-row" },
          h("td", {}, `${pt.name || pt.model_id} (baseline)`),
          h("td", { class: "n" }, "ref"),
          h("td", { class: "n" }, fmtNum(pt.elo, 1)),
          h("td", { class: "n" }, "—"),
          h("td", { class: "n" }, "—"))
      ),
    ];

    return h("div", { style: "display:flex;flex-direction:column;gap:10px" },
      h("div", { class: "chart-legend" },
        h("span", { class: "legend-item" }, h("span", { class: "legend-swatch", style: "background:#38bdf8" }), "Elo ± 95% CI (local)"),
        h("span", { class: "legend-item" }, h("span", { class: "legend-swatch", style: "background:#34d399" }), "rank_score (Elo − 2·SE_local)"),
        botRefs.length > 0 ? h("span", { class: "legend-item" }, h("span", { class: "legend-swatch", style: "background:#f59e0b" }), "Scripted bot baselines") : null,
        h("span", { class: "muted small" }, `Era ${track.physics_era} axis (hard reset across physics eras)`)),
      pts.length === 0 ? h("div", { class: "small muted" }, "No dated Confirmed AI models on this track yet; dashed lines show scripted baselines.") : null,
      h("div", { class: "chart-wrap" }, svg),
      h("details", { class: "fallback" },
        h("summary", {}, "Show frontier table fallback"),
        h("div", { class: "tablewrap", tabindex: "0", role: "region", "aria-label": "Frontier ratings table fallback" },
          h("table", { class: "st" },
            h("thead", {}, h("tr", {}, ["Model", "Date", "Elo", "Rank score", "95% CI (local)"].map((t) => h("th", { scope: "col" }, t)))),
            h("tbody", {}, fallbackRows)))));
  }

  function renderTrajectoriesChart(track, guarded, tooltipEl) {
    const trajs = guarded.trajectories;
    if (trajs.length === 0) {
      return h("div", { class: "small muted" }, "No visible within-run training curves on this track yet.");
    }
    const W = 820;
    const H = 290;
    const M = { l: 64, r: 28, t: 22, b: 44 };
    const pw = W - M.l - M.r;
    const ph = H - M.t - M.b;

    const allPts = trajs.flatMap((t) => t.points.filter((p) => finiteNum(p.train_step) && finiteNum(p.elo)));
    const xs = allPts.map((p) => p.train_step);
    const ys = allPts.map((p) => p.elo);
    if (finiteNum(track.anchor_elo)) ys.push(track.anchor_elo);
    const xMin = Math.min(...xs);
    const xMax = Math.max(...xs);
    const xSpan = xMax === xMin ? 1 : xMax - xMin;
    const { lo: yLo, hi: yHi } = buildNiceScale(Math.min(...ys), Math.max(...ys));
    const xAt = (step) => (xMax === xMin ? M.l + pw / 2 : M.l + ((step - xMin) / xSpan) * pw);
    const yAt = (v) => M.t + (1 - (v - yLo) / (yHi - yLo)) * ph;

    const svg = svgEl(
      "svg",
      {
        viewBox: `0 0 ${W} ${H}`,
        role: "group",
        "aria-labelledby": "trajTitle trajDesc",
      },
      svgEl("title", { id: "trajTitle" }, `Era ${track.physics_era} within-run training curves`),
      svgEl(
        "desc",
        { id: "trajDesc" },
        `Elo versus train_step per lineage on ${track.label}. Significant drops (> 2 SE_diff) are marked with ▼.`
      )
    );

    for (let i = 0; i <= 4; i++) {
      const val = yLo + (i / 4) * (yHi - yLo);
      const yy = yAt(val);
      svg.append(
        svgEl("line", { x1: M.l, x2: W - M.r, y1: yy, y2: yy, stroke: "#1c2a42", "stroke-width": 1 }),
        svgEl(
          "text",
          { x: M.l - 10, y: yy + 4, fill: "#8ca0bc", "font-size": 11, "font-family": "var(--mono)", "text-anchor": "end" },
          val.toFixed(0)
        )
      );
    }
    for (let i = 0; i <= 4; i++) {
      const step = xMin + (i / 4) * xSpan;
      svg.append(
        svgEl(
          "text",
          { x: xAt(step), y: H - 14, fill: "#8ca0bc", "font-size": 11, "font-family": "var(--mono)", "text-anchor": "middle" },
          fmtStep(Math.round(step))
        )
      );
    }

    const legendItems = [];
    const fallbackRows = [];
    const trajHitLayer = svgEl("g", { "aria-hidden": "true" });
    const trajDotLayer = svgEl("g", {});
    trajs.forEach((tr, ti) => {
      const color = SERIES_COLORS[ti % SERIES_COLORS.length];
      legendItems.push(
        h("span", { class: "legend-item" }, h("span", { class: "legend-swatch", style: `background:${color}` }), tr.lineage)
      );
      const pts = tr.points.filter((p) => finiteNum(p.train_step) && finiteNum(p.elo));
      if (pts.length > 1) {
        svg.append(
          svgEl("polyline", {
            points: pts.map((p) => `${xAt(p.train_step).toFixed(1)},${yAt(p.elo).toFixed(1)}`).join(" "),
            fill: "none",
            stroke: color,
            "stroke-width": 2.1,
            opacity: 0.9,
          })
        );
      }
      pts.forEach((pt) => {
        const cx = xAt(pt.train_step);
        const cy = yAt(pt.elo);
        const dropText = pt.significant_drop ? ` · ▼ significant drop (${fmtSigned(pt.delta_from_prev, 1)})` : "";
        const label = `${tr.lineage} · step ${fmtStep(pt.train_step)} · Elo ${fmtNum(pt.elo, 1)} · SE_local ${fmtNum(pt.se_local, 1)}${dropText}`;
        const dot = svgEl("circle", {
          cx,
          cy,
          r: pt.significant_drop ? 6 : 4.5,
          fill: pt.significant_drop ? "#fda4af" : color,
          stroke: "#06111c",
          "stroke-width": 1.4,
          class: "chart-point",
          tabindex: "0",
          role: "button",
          "aria-label": label,
        });
        const showTip = () => { tooltipEl.textContent = label; };
        const hit = svgEl("circle", { cx, cy, r: 22, fill: "transparent", style: "cursor:pointer" });
        hit.addEventListener("mouseenter", showTip);
        hit.addEventListener("click", showTip);
        dot.addEventListener("mouseenter", showTip);
        dot.addEventListener("focus", showTip);
        dot.addEventListener("click", showTip);
        dot.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); showTip(); }
        });
        trajHitLayer.append(hit);
        trajDotLayer.append(dot);
        if (pt.significant_drop) {
          trajDotLayer.append(
            svgEl(
              "text",
              { x: cx, y: cy - 10, fill: "#fda4af", "font-size": 11, "text-anchor": "middle", "aria-hidden": "true" },
              "▼"
            )
          );
        }
        fallbackRows.push(
          h("tr", {},
            h("td", {}, tr.lineage),
            h("td", { class: "n" }, fmtStep(pt.train_step)),
            h("td", { class: "n" }, fmtNum(pt.elo, 1)),
            h("td", { class: "n" }, fmtNum(pt.se_local, 1)),
            h("td", { class: "n" }, pt.significant_drop ? `▼ ${fmtSigned(pt.delta_from_prev, 1)}` : fmtSigned(pt.delta_from_prev, 1)))
        );
      });
    });
    svg.append(trajHitLayer, trajDotLayer);

    return h("div", { style: "display:flex;flex-direction:column;gap:10px" },
      h("div", { class: "chart-legend" }, legendItems),
      h("div", { class: "chart-wrap" }, svg),
      h("details", { class: "fallback" },
        h("summary", {}, "Show training curve table fallback"),
        h("div", { class: "tablewrap", tabindex: "0", role: "region", "aria-label": "Training curve table fallback" },
          h("table", { class: "st" },
            h("thead", {}, h("tr", {}, ["Lineage", "Step", "Elo", "SE_local", "Δ prev"].map((t) => h("th", { scope: "col" }, t)))),
            h("tbody", {}, fallbackRows)))));
  }

  function renderLeaderboardCard(guarded) {
    const groups = sortEntries(guarded.entries);
    const hasHidden = guarded.hiddenCount > 0;
    // Never reveal a hidden entry's status (e.g. Disconnected) by placing it inside status buckets.
    const visibleComp = groups.competitive.filter((e) => !e.hidden);
    const visibleBase = groups.baseline.filter((e) => !e.hidden);
    const visibleDisc = groups.disconnected.filter((e) => !e.hidden);
    const hiddenAll = groups.all.filter((e) => e.hidden);
    const makeRow = (e, extraCls = "") => {
      if (e.hidden) {
        return h("tr", { class: `masked-row ${extraCls}`.trim(), "data-hidden": "1" },
          h("td", { class: "n" }, "—"),
          h("th", { scope: "row" },
            h("span", { class: "model-name" }, "Hidden Season 1 team"),
            h("span", { class: "model-sub" }, "Reveal Season 1 above to view rating")),
          h("td", {}, h("span", { class: "badge hidden-badge" }, "Hidden")),
          h("td", { class: "n" }, "—"),
          h("td", { class: "n" }, "—"),
          h("td", { class: "n" }, "—"),
          h("td", { class: "n" }, "—"),
          h("td", { class: "n" }, "—"));
      }
      const wdl = e.peer_wdl ? `${e.peer_wdl.w || 0}–${e.peer_wdl.d || 0}–${e.peer_wdl.l || 0}` : "—";
      const ciLocal = Array.isArray(e.ci95_local) && finiteNum(e.ci95_local[0])
        ? `${fmtNum(e.elo, 0)} [${fmtNum(e.ci95_local[0], 0)}..${fmtNum(e.ci95_local[1], 0)}]`
        : fmtNum(e.elo, 0);
      const subParts = [];
      if (e.lineage) subParts.push(e.lineage);
      if (finiteNum(e.train_step)) subParts.push(`step ${fmtStep(e.train_step)}`);
      if (!subParts.length) subParts.push(e.kind || "model");
      const rankTxt = hasHidden ? "—" : (e.rank != null ? String(e.rank) : "—");
      return h("tr", { class: extraCls || null, "data-status": e.status },
        h("td", { class: "n" }, rankTxt),
        h("th", { scope: "row" },
          h("span", { class: "model-name" }, e.display_name),
          h("span", { class: "model-sub" }, subParts.join(" · "))),
        h("td", {},
          buildStatusBadge(e.status),
          e.ruleset_tag ? h("div", {}, h("span", { class: "badge tag" }, e.ruleset_tag)) : null),
        h("td", { class: "n" }, e.status === "Baseline" ? "—" : fmtNum(e.rank_score, 1)),
        h("td", { class: "n" }, ciLocal),
        h("td", { class: "n" }, e.status === "Baseline" ? "0.0 (ref)" : fmtNum(e.se_anchor, 1)),
        h("td", { class: "n" }, wdl),
        h("td", { class: "n" }, finiteNum(e.bot_wr_ref) ? `${(e.bot_wr_ref * 100).toFixed(1)}%` : "—"));
    };

    const bodyRows = [
      ...visibleComp.map((e) => makeRow(e)),
      ...hiddenAll.map((e) => makeRow(e)),
      ...visibleBase.map((e) => makeRow(e, "baseline-row")),
      ...visibleDisc.map((e) => makeRow(e)),
    ];

    return h("section", { class: "panel", id: "leaderboardCard", "aria-labelledby": "lbTitle" },
      h("div", { class: "section-head" },
        h("div", {},
          h("h2", { id: "lbTitle" }, "Leaderboard"),
          h("div", { class: "small muted" }, "Sorted by Confirmed/Anchor, Provisional, Unanchored using rank_score = Elo − 2·SE_local. Baseline (bot:tactical) is pinned outside competitive rank."))),
      bodyRows.length === 0
        ? h("div", { class: "small muted" }, "No rated entries on this track.")
        : h("div", { class: "tablewrap", tabindex: "0", role: "region", "aria-label": "Model Elo leaderboard" },
          h("table", { class: "st" },
            h("thead", {},
              h("tr", {},
                ["#", "Model · Lineage", "Status", "Rank score", "Elo [95% CI local]", "SE anchor", "Peer W–D–L", "Bot WR ref"].map((t) =>
                  h("th", { scope: "col" }, t)))),
            h("tbody", {}, bodyRows))));
  }

  function renderPairwiseCard(guarded) {
    const rawIds = Array.isArray(guarded.pairwiseIds) ? guarded.pairwiseIds : [];
    const cells = guarded.pairwiseCells;
    // Omit hidden Season 1 teams entirely from the matrix and mobile list while spoiler-guarded
    // so neither ordinal rank position nor row/column placement leaks team strength.
    const ids = rawIds.filter((id) => !guarded.hiddenIds.has(id));
    const omittedCount = rawIds.length - ids.length;
    if (ids.length < 2) {
      return h("section", { class: "panel", id: "pairwiseCard", "aria-labelledby": "pwTitle" },
        h("h2", { id: "pwTitle" }, "Head-to-head matrix"),
        h("div", { class: "small muted" },
          omittedCount > 0
            ? "Season 1 teams are omitted until revealed. At least two visible Confirmed or Anchor entries are needed to render pairwise differences."
            : "At least two Confirmed or Anchor entries are needed to render pairwise differences."));
    }
    const labelOf = (id) => {
      const e = guarded.byId.get(id);
      return e ? e.display_name : id;
    };

    const headRow = h("tr", {},
      h("th", { scope: "col" }, "Row vs Col"),
      ids.map((colId, ci) => h("th", { scope: "col", title: `#${ci + 1} ${labelOf(colId)}`, "aria-label": `#${ci + 1} ${labelOf(colId)}` }, `#${ci + 1}`)));

    const bodyRows = ids.map((rowId, ri) =>
      h("tr", {},
        h("th", { scope: "row", title: `#${ri + 1} ${labelOf(rowId)}` }, `#${ri + 1} ${labelOf(rowId)}`),
        ids.map((colId) => {
          if (rowId === colId) return h("td", { class: "self" }, "—");
          const rowObj = hasOwn(cells, rowId) ? cells[rowId] : null;
          const cell = rowObj && hasOwn(rowObj, colId) ? rowObj[colId] : null;
          if (!cell) return h("td", { class: "even" }, "—");
          const sym = cellSymbol(cell);
          const cls = sym === "▲" ? "pos" : sym === "▼" ? "neg" : "even";
          const half = finiteNum(cell.se_diff) ? 1.96 * cell.se_diff : null;
          const diffTxt = `${sym} ${fmtSigned(cell.delta_elo, 0)}${half != null ? ` ±${half.toFixed(0)}` : ""}`;
          return h("td", { class: cls },
            diffTxt,
            h("span", { class: "cell-wdl" }, `${cell.w || 0}–${cell.d || 0}–${cell.l || 0}`));
        })));

    const mobileItems = [];
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const a = ids[i];
        const b = ids[j];
        const rowObj = hasOwn(cells, a) ? cells[a] : null;
        const cell = rowObj && hasOwn(rowObj, b) ? rowObj[b] : null;
        if (!cell) continue;
        const sym = cellSymbol(cell);
        const half = finiteNum(cell.se_diff) ? 1.96 * cell.se_diff : null;
        mobileItems.push(
          h("div", { class: "mobile-h2h-item" },
            h("div", { class: "mobile-h2h-head" },
              h("span", {}, `${labelOf(a)} vs ${labelOf(b)}`),
              h("span", { class: "mono" }, `${sym} ${fmtSigned(cell.delta_elo, 0)}${half != null ? ` ±${half.toFixed(0)}` : ""}`)),
            h("div", { class: "small muted mono" }, `W–D–L ${cell.w || 0}–${cell.d || 0}–${cell.l || 0}`))
        );
      }
    }

    const omittedNote = omittedCount > 0
      ? " Season 1 teams are omitted until revealed."
      : "";
    const visibleTotalEntries = guarded.entries.filter((e) => !e.hidden).length;
    const matrixWrap = h("div", { class: "tablewrap matrix-wrap", tabindex: "0", role: "region", "aria-label": "Head-to-head matchup matrix" },
      h("table", { class: "mx" }, h("thead", {}, headRow), h("tbody", {}, bodyRows)));
    const matrixShell = h("div", { class: "matrix-shell" }, matrixWrap);
    const syncMatrixFade = () => {
      const atEnd = matrixWrap.scrollWidth - matrixWrap.clientWidth - matrixWrap.scrollLeft <= 2;
      matrixShell.classList.toggle("at-end", atEnd);
    };
    matrixWrap.addEventListener("scroll", syncMatrixFade, { passive: true });
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(syncMatrixFade);
    else setTimeout(syncMatrixFade, 0);
    return h("section", { class: "panel", id: "pairwiseCard", "aria-labelledby": "pwTitle" },
      h("div", { class: "section-head" },
        h("div", {},
          h("h2", { id: "pwTitle" }, `Head-to-head matrix (${ids.length}×${ids.length})`),
          h("div", { class: "small muted" }, `Showing ${ids.length} of ${visibleTotalEntries} visible entries (Confirmed/Anchor models only, capped at K ≤ 16). Cells show ΔElo ± 1.96·SE_diff and pooled W–D–L. Symbols: ▲ row stronger · ▼ row weaker · ≈ indistinguishable.${omittedNote}`)),
        h("span", { class: "matrix-scroll-hint", "aria-hidden": "true" }, "Scroll matrix →")),
      matrixShell,
      h("div", { class: "mobile-h2h", "aria-label": "Compact head-to-head matchups" }, mobileItems));
  }

  function renderEmptyOrError(card, title, detail) {
    card.hidden = false;
    card.replaceChildren(
      h("h2", {}, title),
      h("p", { class: "small muted" }, detail),
      h("div", { class: "status-actions" },
        h("a", { class: "btn primary", href: "./league.html" }, "Open Season hub"),
        h("a", { class: "btn", href: "./mechanics.html" }, "Game guide"),
        h("a", { class: "btn", href: "./join.txt" }, "Read join.txt"))
    );
  }

  function renderState(state) {
    const { doc, manifest, selectedTrackId, chartMode } = state;
    const statusCard = document.getElementById("statusCard");
    const tabsEl = document.getElementById("trackTabs");
    const panelEl = document.getElementById("trackPanel");
    const spoilerBanner = document.getElementById("spoilerBanner");
    const revealInput = document.getElementById("revealSeason1");

    const trackIds = isValidRankingsDoc(doc) ? Object.keys(doc.tracks) : [];
    if (trackIds.length === 0) {
      tabsEl.hidden = true;
      panelEl.hidden = true;
      spoilerBanner.hidden = true;
      renderEmptyOrError(
        statusCard,
        "No canonical ladder ratings published yet",
        "elo/rankings.json is empty or has no tracks yet. Once a canonical anchored baseline sweep completes, tracks, progression curves, and head-to-head matrices will appear here."
      );
      return;
    }

    statusCard.hidden = true;
    const activeId = trackIds.includes(selectedTrackId) ? selectedTrackId : trackIds[0];
    state.selectedTrackId = activeId;

    const matcher = buildHiddenMatcher(manifest);
    const track = doc.tracks[activeId];
    const guarded = applySpoilerGuard(track, matcher);

    if (manifest && manifest.league && season1Keys(manifest).lineages.size + season1Keys(manifest).stems.size > 0) {
      const revealedNow = isSeason1Revealed(manifest);
      revealInput.checked = revealedNow;
      spoilerBanner.hidden = !matcher.active && !revealedNow;
    } else {
      spoilerBanner.hidden = true;
    }

    tabsEl.hidden = false;
    tabsEl.replaceChildren(
      ...trackIds.map((tid, tIdx) => {
        const t = doc.tracks[tid];
        const tabId = `tab-track-${tIdx}`;
        const btn = h("button", {
          type: "button",
          role: "tab",
          class: "track-tab",
          id: tabId,
          "aria-selected": tid === activeId ? "true" : "false",
          "aria-controls": "trackPanel",
          tabindex: tid === activeId ? "0" : "-1",
        },
        h("span", { class: "era-badge" }, `Era ${t.physics_era ?? "?"}`),
        h("span", {}, stripDuplicateEraPrefix(t.label || tid, t.physics_era)));
        btn.addEventListener("click", () => {
          state.selectedTrackId = tid;
          renderState(state);
          const restored = document.getElementById(tabId);
          if (restored) restored.focus();
        });
        btn.addEventListener("keydown", (ev) => {
          const idx = trackIds.indexOf(tid);
          let nextIdx = -1;
          if (ev.key === "ArrowRight") nextIdx = (idx + 1) % trackIds.length;
          else if (ev.key === "ArrowLeft") nextIdx = (idx - 1 + trackIds.length) % trackIds.length;
          else if (ev.key === "Home") nextIdx = 0;
          else if (ev.key === "End") nextIdx = trackIds.length - 1;
          if (nextIdx >= 0) {
            ev.preventDefault();
            state.selectedTrackId = trackIds[nextIdx];
            renderState(state);
            const restored = document.getElementById(`tab-track-${nextIdx}`);
            if (restored) restored.focus();
          }
        });
        return btn;
      })
    );

    const outcomes = formatOutcomeCounts(track);
    const mapBetaText = track.beta_t_by_map && typeof track.beta_t_by_map === "object"
      ? Object.entries(track.beta_t_by_map).map(([m, v]) => `${m}: ${fmtSigned(v, 0)}`).join(" · ")
      : "";
    const metaBoxes = [
      h("div", { class: "stat-box" },
        h("span", { class: "kicker" }, "Anchor"),
        h("span", { class: "val" }, `${fmtNum(track.anchor_elo, 0)}`),
        h("span", { class: "sub" }, track.anchor_id || "—")),
      h("div", { class: "stat-box" },
        h("span", { class: "kicker" }, "T-Attack Offset β_T"),
        h("span", { class: "val" }, `${fmtSigned(track.beta_t_elo, 1)} ± ${fmtNum(track.beta_t_se, 1)}`),
        h("span", { class: "sub" }, mapBetaText || "pooled")),
      h("div", { class: "stat-box" },
        h("span", { class: "kicker" }, "Fit (G² / df · φ)"),
        h("span", { class: "val" }, `${fmtNum(track.g2_df, 2)} · φ=${fmtNum(track.phi_overdisp, 2)}`),
        h("span", { class: "sub" }, `AI-only: ${fmtNum(track.g2_df_ai, 2)}`)),
      h("div", { class: "stat-box" },
        h("span", { class: "kicker" }, "Outcomes (4-way)"),
        h("span", { class: "val" }, `${outcomes.decisive ?? "—"} dec · ${outcomes.ties ?? "—"} tie`),
        h("span", { class: "sub" }, `${outcomes.truncated} trunc · ${outcomes.doubleLoss} dbl (${(outcomes.doubleLossRate * 100).toFixed(1)}%)`)),
    ];

    const warnings = [];
    if (track.non_transitive_warning) {
      warnings.push(
        h("div", { class: "banner warn-banner", role: "alert" },
          h("span", {}, `Non-transitivity / overdispersion warning: G²/df = ${fmtNum(track.g2_df, 2)} > 1.50. Uncertainty bars are inflated by φ = ${fmtNum(track.phi_overdisp, 2)}.`))
      );
    }
    if (outcomes.truncated > 0 || outcomes.doubleLossRate > 0.05) {
      warnings.push(
        h("div", { class: "banner warn-banner", role: "alert" },
          h("span", {}, `Protocol health alert: ${outcomes.truncated} truncated round(s), double_loss_rate = ${(outcomes.doubleLossRate * 100).toFixed(1)}%. Both are excluded from the BT fit.`))
      );
    }

    const tooltipEl = h("div", { class: "chart-tooltip", "aria-live": "polite" }, "Focus or hover a chart point to inspect its Elo and uncertainty.");
    const modeFrontier = h("button", {
      type: "button",
      role: "tab",
      id: "chartTabFrontier",
      class: "chart-tab",
      "aria-selected": chartMode === "frontier" ? "true" : "false",
      "aria-controls": "chartBody",
      tabindex: chartMode === "frontier" ? "0" : "-1",
    }, "Frontier (Elo vs Date)");
    const modeTraj = h("button", {
      type: "button",
      role: "tab",
      id: "chartTabTraj",
      class: "chart-tab",
      "aria-selected": chartMode === "trajectories" ? "true" : "false",
      "aria-controls": "chartBody",
      tabindex: chartMode === "trajectories" ? "0" : "-1",
    }, "Training Curves (Elo vs Step)");
    const switchChart = (mode, focusId) => {
      state.chartMode = mode;
      renderState(state);
      const target = document.getElementById(focusId);
      if (target) target.focus();
    };
    modeFrontier.addEventListener("click", () => switchChart("frontier", "chartTabFrontier"));
    modeTraj.addEventListener("click", () => switchChart("trajectories", "chartTabTraj"));
    const onChartKey = (ev) => {
      if (ev.key === "ArrowRight" || ev.key === "ArrowLeft" || ev.key === "Home" || ev.key === "End") {
        ev.preventDefault();
        const nextMode = ev.key === "Home" ? "frontier" : ev.key === "End" ? "trajectories" : (chartMode === "frontier" ? "trajectories" : "frontier");
        switchChart(nextMode, nextMode === "frontier" ? "chartTabFrontier" : "chartTabTraj");
      }
    };
    modeFrontier.addEventListener("keydown", onChartKey);
    modeTraj.addEventListener("keydown", onChartKey);

    const chartBody = h(
      "div",
      { id: "chartBody", role: "tabpanel", "aria-labelledby": chartMode === "trajectories" ? "chartTabTraj" : "chartTabFrontier" },
      chartMode === "trajectories"
        ? renderTrajectoriesChart(track, guarded, tooltipEl)
        : renderFrontierChart(track, guarded, tooltipEl)
    );

    const activeTabBtn = tabsEl.querySelector('[aria-selected="true"]');
    panelEl.hidden = false;
    if (activeTabBtn && activeTabBtn.id) panelEl.setAttribute("aria-labelledby", activeTabBtn.id);

    panelEl.replaceChildren(
      h("section", { class: "panel strong" },
        h("div", { class: "section-head" },
          h("div", {},
            h("span", { class: "kicker" }, `Track ${activeId} · Maps ${(track.map_ids || []).join(", ") || "—"}`),
            h("h2", {}, track.label || activeId)),
          h("span", { class: "era-badge" }, `Physics Era ${track.physics_era ?? "?"}`)),
        ...warnings,
        h("div", { class: "meta-grid" }, metaBoxes)),
      h("section", { class: "panel", id: "chartsCard", "aria-labelledby": "chartsTitle" },
        h("div", { class: "section-head" },
          h("div", {},
            h("h2", { id: "chartsTitle" }, "Progression Curves"),
            h("div", { class: "small muted" }, `Scoped strictly to Physics Era ${track.physics_era ?? "?"} (y-axis resets whenever physics rules change).`)),
          h("div", { class: "chart-tabs", role: "tablist", "aria-label": "Progression view" }, modeFrontier, modeTraj)),
        chartBody,
        tooltipEl),
      renderLeaderboardCard(guarded),
      renderPairwiseCard(guarded)
    );
  }

  async function main() {
    const app = document.getElementById("app");
    const statusCard = document.getElementById("statusCard");
    const metaPill = document.getElementById("ladderMetaPill");
    const revealInput = document.getElementById("revealSeason1");

    const state = { doc: null, manifest: null, selectedTrackId: null, chartMode: "frontier" };

    const [rankingsRes, manifestRes] = await Promise.all([
      fetch("./elo/rankings.json", { cache: "no-cache" }).catch(() => null),
      fetch("./battles/manifest.json", { cache: "no-cache" }).catch(() => null),
    ]);

    if (manifestRes && manifestRes.ok) {
      try {
        state.manifest = await manifestRes.json();
      } catch (_err) {
        state.manifest = null;
      }
    }

    if (revealInput) {
      revealInput.addEventListener("change", () => {
        const L = window.TactiSwarmLeague;
        if (L && state.manifest && state.manifest.league) {
          L.saveProgress(state.manifest.league, {
            ...L.loadProgress(state.manifest.league),
            reveal: revealInput.checked,
          });
          if (revealInput.checked && typeof L.sealPicks === "function") {
            L.sealPicks(state.manifest.league);
          }
        }
        renderState(state);
      });
    }

    if (!rankingsRes || !rankingsRes.ok) {
      renderEmptyOrError(
        statusCard,
        "Ladder rankings unavailable",
        "Could not load ./elo/rankings.json. The site export may not have generated rankings yet, or the file could not be fetched."
      );
      app.setAttribute("aria-busy", "false");
      return;
    }

    try {
      const parsed = await rankingsRes.json();
      if (!isValidRankingsDoc(parsed)) {
        throw new Error("invalid rankings schema");
      }
      state.doc = parsed;
      if (parsed.generated_at) metaPill.textContent = `UPDATED ${fmtDate(parsed.generated_at)}`;
      renderState(state);
      window.addEventListener("storage", () => renderState(state));
    } catch (_err) {
      renderEmptyOrError(
        statusCard,
        "Ladder rankings unreadable",
        "./elo/rankings.json is incomplete or does not match schema v1."
      );
    } finally {
      app.setAttribute("aria-busy", "false");
    }
  }

  window.TactiSwarmRankings = {
    isValidRankingsDoc,
    sortEntries,
    season1Keys,
    isSeason1Revealed,
    buildHiddenMatcher,
    applySpoilerGuard,
    cellSymbol,
    formatOutcomeCounts,
  };
  if (typeof document !== "undefined") main();
})();
