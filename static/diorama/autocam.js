/**
 * TactiSwarm Smart Broadcast Auto-Camera Director (ESM, zero-alloc, renderer-agnostic)
 *
 * Replaces twitchy centroid/hard-radius tracking with broadcast cinematography:
 *   1. Continuous exponentially-decaying combat heat per operator (no 2.0s cliff drops)
 *      plus fading kill-ghost anchors so deaths never teleport the frame.
 *   2. Spatial clustering with explicit multi-front detection: when two firefights erupt
 *      on opposite flanks, smoothly widens to hold BOTH fronts instead of ping-ponging.
 *   3. Smoothstep radial weighting (no hard inclusion radius cutoff) and weighted centroids
 *      instead of outlier-sensitive bounding-box midpoints.
 *   4. Asymmetric zoom hysteresis with a widen hold guard (widens promptly to avoid
 *      clipping; pauses before zooming back in; zero steady-state shortfall),
 *      tight pan Schmitt deadzone (zero micro-drift once centered), and
 *      major-switch dwell guard (minimum 3.0s hold).
 *   5. Velocity-capped critically damped spring so whip-pans are physically impossible.
 *   6. Strictly respects honest-view Fog of War via the caller's `isVisibleInView` predicate.
 */

const MAX_SLOTS = 32;
const MAX_GHOSTS = 12;
const MAX_POINTS = 48;
const MAX_CLUSTERS = 16;

export const AUTOCAM_CONFIG = Object.freeze({
  smoothPos: 0.44,        // seconds: responsive critically damped pan smooth time
  smoothZoom: 0.48,       // seconds: responsive critically damped zoom smooth time
  maxPanSpeed: 19.0,      // world units / sec hard velocity cap
  maxZoomSpeed: 0.85,     // zoom units / sec hard velocity cap
  minZoom: 1.0,
  maxZoomDefault: 2.02,   // active multi-operator combat framing cap (safe-fit per aspect)
  maxZoomClutch: 2.22,    // bomb site clutch / <= 5 alive framing cap
  maxZoomMulti: 1.65,     // multi-front wide tactical cap
  maxZoomApproach: 1.55,  // quiet opening/rotation cap
  heatTau: 2.2,           // seconds: operator combat heat decay time constant
  ghostTau: 1.6,          // seconds: kill-location ghost anchor decay
  clusterRadius: 19.0,    // world units: spatial cluster merge distance
  multiFrontSep: 21.0,    // world units: cluster separation for multi-front framing
  multiFrontRatio: 0.32,  // secondary/primary weight threshold for multi-front
  majorSwitchDist: 13.0,  // world units: distance considered a major scene change
  majorSwitchDwell: 3.0,  // seconds: minimum hold between major focus shifts
  openingTicks: 24,       // hold calm establishing overview for first ~1.2s
  zoomInHold: 1.6,        // seconds: pause before zooming back in after widening
});

function clamp(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Critically damped spring step (Game Programming Gems 4, 1.10) with a hard
 * velocity cap and zero overshoot. Writes the updated velocity into `velOut[idx]`.
 */
export function springTowardCapped(cur, goal, vel, smoothTime, maxSpeed, dt, velOut, idx) {
  const st = Math.max(1e-3, smoothTime);
  const omega = 2 / st;
  const x = omega * dt;
  const decay = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
  let change = cur - goal;
  const maxChange = maxSpeed * st;
  if (change > maxChange) change = maxChange;
  else if (change < -maxChange) change = -maxChange;
  const adjGoal = cur - change;
  const temp = (vel + omega * change) * dt;
  let nextVel = (vel - omega * temp) * decay;
  if (nextVel > maxSpeed) nextVel = maxSpeed;
  else if (nextVel < -maxSpeed) nextVel = -maxSpeed;
  let out = adjGoal + (change + temp) * decay;
  // Never overshoot the original goal.
  if ((goal - cur > 0) === (out > goal)) {
    out = goal;
    nextVel = 0;
  }
  velOut[idx] = nextVel;
  return out;
}

export function createAutoCamDirector() {
  const heat = new Float32Array(MAX_SLOTS);
  const prevHp = new Float32Array(MAX_SLOTS).fill(-1);
  const prevAlive = new Uint8Array(MAX_SLOTS);

  // Kill-location ghost anchors (ring/compacted pool, zero-alloc)
  const ghostX = new Float32Array(MAX_GHOSTS);
  const ghostZ = new Float32Array(MAX_GHOSTS);
  const ghostW = new Float32Array(MAX_GHOSTS);
  let ghostCount = 0;

  // Scratch buffers (strictly reused per frame)
  const visId = new Int16Array(MAX_SLOTS);
  const visX = new Float32Array(MAX_SLOTS);
  const visZ = new Float32Array(MAX_SLOTS);
  const visTeam = new Int8Array(MAX_SLOTS);
  const visProx = new Float32Array(MAX_SLOTS);

  const ptX = new Float32Array(MAX_POINTS);
  const ptZ = new Float32Array(MAX_POINTS);
  const ptW = new Float32Array(MAX_POINTS);

  const clW = new Float32Array(MAX_CLUSTERS);
  const clWX = new Float32Array(MAX_CLUSTERS);
  const clWZ = new Float32Array(MAX_CLUSTERS);

  let filtX = 32;
  let filtZ = 32;
  let filtZoom = 1.0;
  let shotX = 32;
  let shotZ = 32;
  let shotZoom = 1.0;
  let focusAnchorX = 32;
  let focusAnchorZ = 32;
  let hasFocusAnchor = false;
  let lastMajorSwitchSec = -10;
  let lastWidenSec = -10;
  let zoomTracking = 0; // -1 widening, 0 idle, +1 zooming in
  let panTracking = false;
  let lastMode = 'overview';

  const out = {
    goalX: 32,
    goalZ: 32,
    goalZoom: 1.0,
    mode: 'overview',
  };

  function addGhost(x, z, w) {
    if (ghostCount < MAX_GHOSTS) {
      ghostX[ghostCount] = x;
      ghostZ[ghostCount] = z;
      ghostW[ghostCount] = w;
      ghostCount++;
      return;
    }
    // Overwrite weakest ghost slot
    let minIdx = 0;
    let minW = ghostW[0];
    for (let i = 1; i < MAX_GHOSTS; i++) {
      if (ghostW[i] < minW) {
        minW = ghostW[i];
        minIdx = i;
      }
    }
    ghostX[minIdx] = x;
    ghostZ[minIdx] = z;
    ghostW[minIdx] = w;
  }

  function reset(mapW = 64, mapH = 64) {
    heat.fill(0);
    prevHp.fill(-1);
    prevAlive.fill(0);
    ghostCount = 0;
    const midX = mapW * 0.5;
    const midZ = mapH * 0.5;
    filtX = midX;
    filtZ = midZ;
    filtZoom = 1.0;
    shotX = midX;
    shotZ = midZ;
    shotZoom = 1.0;
    focusAnchorX = midX;
    focusAnchorZ = midZ;
    hasFocusAnchor = false;
    lastMajorSwitchSec = -10;
    lastWidenSec = -10;
    zoomTracking = 0;
    panTracking = false;
    lastMode = 'overview';
    out.goalX = midX;
    out.goalZ = midZ;
    out.goalZoom = 1.0;
    out.mode = 'overview';
  }

  function syncFromCamera(x, z, zoom, maxZoom = AUTOCAM_CONFIG.maxZoomClutch) {
    // Drop stale combat heat and kill ghosts accumulated before Auto-Cam was paused/disabled
    // so resuming never pulls the frame toward old death locations.
    heat.fill(0);
    prevHp.fill(-1);
    prevAlive.fill(0);
    ghostCount = 0;
    filtX = x;
    filtZ = z;
    filtZoom = clamp(zoom, AUTOCAM_CONFIG.minZoom, maxZoom);
    shotX = x;
    shotZ = z;
    shotZoom = filtZoom;
    focusAnchorX = x;
    focusAnchorZ = z;
    hasFocusAnchor = false;
    lastMajorSwitchSec = -10;
    lastWidenSec = -10;
    zoomTracking = 0;
    panTracking = false;
    out.goalX = shotX;
    out.goalZ = shotZ;
    out.goalZoom = shotZoom;
  }

  function computeMaxPanOff(mapDim, halfBase, zoom) {
    const panRange = clamp((zoom - 1.0) / 0.25, 0, 1);
    const byRange = panRange * Math.max(0, mapDim * 0.5 - 10);
    const byViewport = Math.max(0, mapDim * 0.5 + 4 - halfBase / Math.max(1e-3, zoom));
    return byRange < byViewport ? byRange : byViewport;
  }

  /**
   * Advance the Broadcast Auto-Camera Director by one frame.
   *
   * @param {object} ctx
   * @param {object} ctx.frame
   * @param {Array}  ctx.agents
   * @param {number} ctx.nAgents
   * @param {Array}  ctx.agentByIdSlot
   * @param {number} ctx.tick
   * @param {boolean} ctx.newTick - true only on a newly arrived sim tick (prevents rAF-rate bias)
   * @param {number} ctx.nowSec
   * @param {number} ctx.dt
   * @param {boolean} ctx.paused
   * @param {number} ctx.mapW
   * @param {number} ctx.mapH
   * @param {number} ctx.halfWBase - camera world half-width at zoom=1.0
   * @param {number} ctx.halfZBase - camera ground half-depth at zoom=1.0 (halfH / sin(pitch))
   * @param {number} ctx.curHonestTeam - -1 xray, 0 red, 1 blue
   * @param {function} ctx.isVisibleInView - (x, y, team, agent?) => boolean
   */
  function update(ctx) {
    const {
      frame,
      agents,
      nAgents,
      agentByIdSlot,
      tick,
      newTick,
      nowSec,
      dt,
      paused,
      mapW,
      mapH,
      halfWBase,
      halfZBase,
      curHonestTeam,
      isVisibleInView,
      mapScale: rawMapScale,
    } = ctx;

    const mapScale = (Number.isFinite(rawMapScale) && rawMapScale > 0)
      ? rawMapScale
      : Math.max(1, Math.max(mapW || 64, mapH || 64) / 64);
    const maxZoomDefault = AUTOCAM_CONFIG.maxZoomDefault * mapScale;
    const maxZoomClutch = AUTOCAM_CONFIG.maxZoomClutch * mapScale;
    const maxZoomMulti = AUTOCAM_CONFIG.maxZoomMulti * mapScale;
    const maxZoomApproach = AUTOCAM_CONFIG.maxZoomApproach * mapScale;
    const clusterRadius = AUTOCAM_CONFIG.clusterRadius * (1 + (mapScale - 1) * 0.5);
    const multiFrontSep = AUTOCAM_CONFIG.multiFrontSep * (1 + (mapScale - 1) * 0.55);
    const majorSwitchDist = AUTOCAM_CONFIG.majorSwitchDist * (1 + (mapScale - 1) * 0.5);

    if (paused) {
      out.goalX = shotX;
      out.goalZ = shotZ;
      out.goalZoom = shotZoom;
      out.mode = lastMode;
      return out;
    }

    // 1. Continuous exponential decay of combat heat & kill-ghost anchors
    const heatDecay = Math.exp(-dt / AUTOCAM_CONFIG.heatTau);
    for (let i = 0; i < MAX_SLOTS; i++) {
      heat[i] *= heatDecay;
    }
    const ghostDecay = Math.exp(-dt / AUTOCAM_CONFIG.ghostTau);
    let writeG = 0;
    for (let i = 0; i < ghostCount; i++) {
      const nw = ghostW[i] * ghostDecay;
      if (nw > 0.05) {
        ghostX[writeG] = ghostX[i];
        ghostZ[writeG] = ghostZ[i];
        ghostW[writeG] = nw;
        writeG++;
      }
    }
    ghostCount = writeG;

    // 2. Apply discrete sim-tick impulses strictly once per tick (refresh-rate invariant)
    if (newTick) {
      const tracers = frame.tracers || [];
      for (let i = 0; i < tracers.length; i++) {
        const tr = tracers[i];
        const owner = tr && typeof tr.owner === 'number' ? tr.owner : 255;
        if (owner >= 0 && owner < MAX_SLOTS) {
          const ag = agentByIdSlot[owner];
          if (ag && ag.alive && isVisibleInView(ag.x, ag.y, ag.team, ag)) {
            const nh = heat[owner] + 0.65;
            heat[owner] = nh > 1.5 ? 1.5 : nh;
          }
        }
      }

      for (let i = 0; i < nAgents; i++) {
        const ag = agents[i];
        const aid = ag.id ?? i;
        if (!(aid >= 0 && aid < MAX_SLOTS)) continue;
        const vis = isVisibleInView(ag.x, ag.y, ag.team, ag);
        const aliveNow = Boolean(ag.alive) && !Boolean(ag.downed);
        if (!vis) {
          // Do not record or leak hidden enemy health/death state under honest FoW.
          if (curHonestTeam >= 0) {
            prevHp[aid] = -1;
            prevAlive[aid] = 0;
          }
          continue;
        }
        const hp = Number(ag.hp) || 0;
        const wasHp = prevHp[aid];
        if (wasHp >= 0 && hp < wasHp - 1) {
          const nh = heat[aid] + 0.9;
          heat[aid] = nh > 1.5 ? 1.5 : nh;
        }
        if (prevAlive[aid] === 1 && !aliveNow && tick > 0) {
          addGhost(ag.x, ag.y, 1.35);
        }
        prevHp[aid] = ag.alive ? hp : 0;
        prevAlive[aid] = aliveNow ? 1 : 0;
      }
    }

    const midX = mapW * 0.5;
    const midZ = mapH * 0.5;
    let desiredX = midX;
    let desiredZ = midZ;
    let desiredZoom = 1.0;
    let mode = 'overview';
    const isDone = Boolean(frame.done);

    if (!isDone && tick >= AUTOCAM_CONFIG.openingTicks) {
      // Gather visible alive operators
      let visCount = 0;
      for (let i = 0; i < nAgents && visCount < MAX_SLOTS; i++) {
        const ag = agents[i];
        const aid = ag.id ?? i;
        if (!ag.alive || ag.downed || !(aid >= 0 && aid < MAX_SLOTS)) continue;
        if (!isVisibleInView(ag.x, ag.y, ag.team, ag)) continue;
        visId[visCount] = aid;
        visX[visCount] = ag.x;
        visZ[visCount] = ag.y;
        visTeam[visCount] = ag.team || 0;
        visProx[visCount] = 0;
        visCount++;
      }

      // Smooth proximity salience for imminent duels (no step cutoff at 24m)
      for (let i = 0; i < visCount; i++) {
        for (let j = i + 1; j < visCount; j++) {
          if (visTeam[i] === visTeam[j]) continue;
          const dx = visX[i] - visX[j];
          const dz = visZ[i] - visZ[j];
          const d = Math.hypot(dx, dz);
          if (d < 22) {
            const u = 1 - d / 22;
            const p = 0.35 * u * u;
            if (p > visProx[i]) visProx[i] = p;
            if (p > visProx[j]) visProx[j] = p;
          }
        }
      }

      // Build salient point list (hot operators + kill ghosts + bomb objective)
      let ptCount = 0;
      for (let i = 0; i < visCount && ptCount < MAX_POINTS; i++) {
        const w = heat[visId[i]] + visProx[i];
        if (w > 0.08) {
          ptX[ptCount] = visX[i];
          ptZ[ptCount] = visZ[i];
          ptW[ptCount] = w;
          ptCount++;
        }
      }
      for (let i = 0; i < ghostCount && ptCount < MAX_POINTS; i++) {
        ptX[ptCount] = ghostX[i];
        ptZ[ptCount] = ghostZ[i];
        ptW[ptCount] = ghostW[i];
        ptCount++;
      }

      // Bomb objective salience (honest-view FoW gated)
      const sa = frame.site_a;
      const sb = frame.site_b;
      const siteAArmed = Boolean(frame.site_a_armed) || frame.armed_site === 1;
      const siteBArmed = Boolean(frame.site_b_armed) || frame.armed_site === 2;
      const siteAVis = curHonestTeam < 0 || Boolean(sa && sa.length >= 2 && isVisibleInView(sa[0], sa[1], -1));
      const siteBVis = curHonestTeam < 0 || Boolean(sb && sb.length >= 2 && isVisibleInView(sb[0], sb[1], -1));
      const siteAProg = (curHonestTeam === 1 && !siteAVis) ? 0 : (frame.site_a_prog || 0);
      const siteBProg = (curHonestTeam === 1 && !siteBVis) ? 0 : (frame.site_b_prog || 0);
      const rawDefuse = frame.defuse_prog || 0;
      const defuseA = siteAArmed && (curHonestTeam !== 0 || siteAVis) && rawDefuse > 0.04;
      const defuseB = siteBArmed && (curHonestTeam !== 0 || siteBVis) && rawDefuse > 0.04;
      const fuse = frame.fuse_remaining || 0;
      const lateFuse = (siteAArmed || siteBArmed) && fuse > 0 && fuse <= 160;

      let objWeight = 0;
      if (sa && sa.length >= 2 && (siteAProg > 0.04 || (siteAArmed && (defuseA || lateFuse || visCount <= 5)))) {
        objWeight = (siteAProg > 0.04 || defuseA || lateFuse) ? 2.6 : 1.4;
        if (ptCount < MAX_POINTS) {
          ptX[ptCount] = sa[0];
          ptZ[ptCount] = sa[1];
          ptW[ptCount] = objWeight;
          ptCount++;
        }
      } else if (sb && sb.length >= 2 && (siteBProg > 0.04 || (siteBArmed && (defuseB || lateFuse || visCount <= 5)))) {
        objWeight = (siteBProg > 0.04 || defuseB || lateFuse) ? 2.6 : 1.4;
        if (ptCount < MAX_POINTS) {
          ptX[ptCount] = sb[0];
          ptZ[ptCount] = sb[1];
          ptW[ptCount] = objWeight;
          ptCount++;
        }
      }

      if (ptCount > 0) {
        // Greedy spatial clustering (radius = 20m)
        let clCount = 0;
        for (let i = 0; i < ptCount; i++) {
          const px = ptX[i];
          const pz = ptZ[i];
          const pw = ptW[i];
          let bestC = -1;
          let bestD = clusterRadius;
          for (let c = 0; c < clCount; c++) {
            const invW = 1 / clW[c];
            const d = Math.hypot(px - clWX[c] * invW, pz - clWZ[c] * invW);
            if (d < bestD) {
              bestD = d;
              bestC = c;
            }
          }
          if (bestC >= 0) {
            clW[bestC] += pw;
            clWX[bestC] += px * pw;
            clWZ[bestC] += pz * pw;
          } else if (clCount < MAX_CLUSTERS) {
            clW[clCount] = pw;
            clWX[clCount] = px * pw;
            clWZ[clCount] = pz * pw;
            clCount++;
          }
        }

        // Find top-1 and top-2 clusters by total weight (zero-alloc)
        let topIdx = 0;
        let secondIdx = -1;
        for (let c = 1; c < clCount; c++) {
          if (clW[c] > clW[topIdx]) {
            secondIdx = topIdx;
            topIdx = c;
          } else if (secondIdx < 0 || clW[c] > clW[secondIdx]) {
            secondIdx = c;
          }
        }

        const topW = clW[topIdx];
        const topX = clWX[topIdx] / topW;
        const topZ = clWZ[topIdx] / topW;

        let multiFront = false;
        if (secondIdx >= 0 && clW[secondIdx] >= AUTOCAM_CONFIG.multiFrontRatio * topW) {
          const secX = clWX[secondIdx] / clW[secondIdx];
          const secZ = clWZ[secondIdx] / clW[secondIdx];
          if (Math.hypot(topX - secX, topZ - secZ) > multiFrontSep) {
            multiFront = true;
          }
        }

        if (multiFront) {
          // Multi-front war: widen smoothly to frame ALL active fronts together
          mode = 'multi';
          let wTot = 0;
          let wxTot = 0;
          let wzTot = 0;
          for (let i = 0; i < ptCount; i++) {
            wTot += ptW[i];
            wxTot += ptX[i] * ptW[i];
            wzTot += ptZ[i] * ptW[i];
          }
          const cx = wxTot / wTot;
          const cz = wzTot / wTot;
          let mnX = cx;
          let mxX = cx;
          let mnZ = cz;
          let mxZ = cz;
          for (let i = 0; i < ptCount; i++) {
            const s = smoothstep(0.10, 0.35, ptW[i]);
            if (s > 0) {
              const ex = cx + (ptX[i] - cx) * s;
              const ez = cz + (ptZ[i] - cz) * s;
              if (ex < mnX) mnX = ex;
              if (ex > mxX) mxX = ex;
              if (ez < mnZ) mnZ = ez;
              if (ez > mxZ) mxZ = ez;
            }
          }
          desiredX = 0.5 * (mnX + mxX);
          desiredZ = 0.5 * (mnZ + mxZ);
          const pad = 11.0;
          const reqW = Math.max(14.0, (mxX - mnX) * 0.5 + pad);
          const reqZ = Math.max(14.0, (mxZ - mnZ) * 0.5 + pad);
          desiredZoom = clamp(
            Math.min(halfWBase / reqW, halfZBase / reqZ),
            AUTOCAM_CONFIG.minZoom,
            maxZoomMulti,
          );
        } else {
          // Single dominant engagement / objective clutch
          mode = 'focus';
          let wSum = topW * 1.6;
          let wxSum = topX * wSum;
          let wzSum = topZ * wSum;
          for (let i = 0; i < visCount; i++) {
            const d = Math.hypot(visX[i] - topX, visZ[i] - topZ);
            const sw = 0.22 * (1 - smoothstep(10.0, 20.0, d));
            if (sw > 0.01) {
              wSum += sw;
              wxSum += visX[i] * sw;
              wzSum += visZ[i] * sw;
            }
          }
          const cx = wxSum / wSum;
          const cz = wzSum / wSum;

          // Smooth radial spread around (cx, cz) — zero hard-boundary pop!
          let spanX = 0;
          let spanZ = 0;
          for (let i = 0; i < ptCount; i++) {
            const d = Math.hypot(ptX[i] - cx, ptZ[i] - cz);
            const inc = smoothstep(0.10, 0.35, ptW[i]) * (1 - smoothstep(21.0, 31.0, d));
            const sx = Math.abs(ptX[i] - cx) * inc;
            const sz = Math.abs(ptZ[i] - cz) * inc;
            if (sx > spanX) spanX = sx;
            if (sz > spanZ) spanZ = sz;
          }
          for (let i = 0; i < visCount; i++) {
            const d = Math.hypot(visX[i] - cx, visZ[i] - cz);
            const inc = 1 - smoothstep(9.5, 19.0, d);
            const sx = Math.abs(visX[i] - cx) * inc;
            const sz = Math.abs(visZ[i] - cz) * inc;
            if (sx > spanX) spanX = sx;
            if (sz > spanZ) spanZ = sz;
          }

          const padX = 8.5;
          const padZ = 9.2; // extra vertical margin for HUD bars & 48 deg camera pitch
          const maxZ = (objWeight >= 2.0 || visCount <= 5)
            ? maxZoomClutch
            : maxZoomDefault;
          const reqW = Math.max(10.0, spanX + padX);
          const reqZ = Math.max(10.0, spanZ + padZ);
          desiredZoom = clamp(
            Math.min(halfWBase / reqW, halfZBase / reqZ),
            AUTOCAM_CONFIG.minZoom,
            maxZ,
          );
          desiredX = cx;
          desiredZ = cz;
        }
      } else if (visCount > 0) {
        // Quiet opening / rotation: calm framing of visible alive operators
        mode = 'approach';
        let sx = 0;
        let sz = 0;
        for (let i = 0; i < visCount; i++) {
          sx += visX[i];
          sz += visZ[i];
        }
        const cx = sx / visCount;
        const cz = sz / visCount;
        let spanX = 0;
        let spanZ = 0;
        for (let i = 0; i < visCount; i++) {
          const dx = Math.abs(visX[i] - cx);
          const dz = Math.abs(visZ[i] - cz);
          if (dx > spanX) spanX = dx;
          if (dz > spanZ) spanZ = dz;
        }
        const reqW = Math.max(14.0, spanX + 8.5);
        const reqZ = Math.max(14.0, spanZ + 9.2);
        desiredZoom = clamp(
          Math.min(halfWBase / reqW, halfZBase / reqZ),
          AUTOCAM_CONFIG.minZoom,
          maxZoomApproach,
        );
        desiredX = cx;
        desiredZ = cz;
      }
    }

    // Clamp desired pan within safe map bounds for desiredZoom
    const maxOffXd = computeMaxPanOff(mapW, halfWBase, desiredZoom);
    const maxOffZd = computeMaxPanOff(mapH, halfZBase, desiredZoom);
    desiredX = clamp(desiredX, midX - maxOffXd, midX + maxOffXd);
    desiredZ = clamp(desiredZ, midZ - maxOffZd, midZ + maxOffZd);

    // 3. Major-switch dwell gate (applied BEFORE the low-pass filter on unfiltered desired
    //    targets against an unratcheted committed focus anchor).
    //    - Starting a distant (> majorSwitchDist) focus jump stamps lastMajorSwitchSec once
    //      and locks (focusAnchorX, focusAnchorZ) to that committed destination.
    //    - While inside majorSwitchDwell (3.0s), any competing distant focus takeover is
    //      suppressed by holding desired at (focusAnchorX, focusAnchorZ), so an in-progress
    //      cross-map glide finishes smoothly at any refresh rate without self-blocking or
    //      ping-ponging.
    if (mode === 'focus' && !isDone) {
      if (!hasFocusAnchor) {
        const jumpFromShot = Math.hypot(desiredX - shotX, desiredZ - shotZ);
        focusAnchorX = desiredX;
        focusAnchorZ = desiredZ;
        hasFocusAnchor = true;
        if (jumpFromShot > majorSwitchDist) {
          lastMajorSwitchSec = nowSec;
        }
      } else {
        const shiftFromAnchor = Math.hypot(desiredX - focusAnchorX, desiredZ - focusAnchorZ);
        if (shiftFromAnchor > majorSwitchDist) {
          if ((nowSec - lastMajorSwitchSec) >= AUTOCAM_CONFIG.majorSwitchDwell) {
            focusAnchorX = desiredX;
            focusAnchorZ = desiredZ;
            lastMajorSwitchSec = nowSec;
          } else {
            // Dwell still active: hold the committed focus destination (suppress ping-pong).
            desiredX = clamp(focusAnchorX, midX - maxOffXd, midX + maxOffXd);
            desiredZ = clamp(focusAnchorZ, midZ - maxOffZd, midZ + maxOffZd);
          }
        }
      }
    } else if (isDone || mode === 'overview') {
      hasFocusAnchor = false;
    }

    // 4. Low-pass filter committed desired framing (widen faster than zooming in)
    const alphaPos = 1 - Math.exp(-dt / 0.18);
    const zoomFiltTau = desiredZoom < filtZoom ? 0.16 : 0.24;
    const alphaZoom = 1 - Math.exp(-dt / zoomFiltTau);
    filtX += (desiredX - filtX) * alphaPos;
    filtZ += (desiredZ - filtZ) * alphaPos;
    filtZoom += (desiredZoom - filtZoom) * alphaZoom;

    // 5. Asymmetric zoom Schmitt hysteresis: widen promptly (never clip), hold before zooming
    //    back in (no breathing), and settle all the way to filtZoom (zero deadband shortfall).
    const dzoom = filtZoom - shotZoom;
    if (isDone) {
      zoomTracking = 0;
      shotZoom += (1.0 - shotZoom) * (1 - Math.exp(-dt / 0.55));
    } else {
      if (dzoom < -0.03) {
        zoomTracking = -1;
        lastWidenSec = nowSec;
      } else if (zoomTracking === -1 && dzoom >= -0.01) {
        zoomTracking = 0;
      } else if (zoomTracking !== -1) {
        const sinceWiden = nowSec >= lastWidenSec ? (nowSec - lastWidenSec) : AUTOCAM_CONFIG.zoomInHold;
        const canZoomIn = sinceWiden >= AUTOCAM_CONFIG.zoomInHold;
        if (zoomTracking === 0 && canZoomIn && dzoom > 0.055) {
          zoomTracking = 1;
        } else if (zoomTracking === 1 && (dzoom <= 0.01 || !canZoomIn)) {
          zoomTracking = 0;
        }
      }
      if (zoomTracking === -1) {
        shotZoom += dzoom * (1 - Math.exp(-dt / 0.22));
      } else if (zoomTracking === 1) {
        shotZoom += dzoom * (1 - Math.exp(-dt / 0.50));
      }
    }
    shotZoom = clamp(shotZoom, AUTOCAM_CONFIG.minZoom, maxZoomClutch);

    // Recompute allowed pan bounds at committed shotZoom
    const maxOffXs = computeMaxPanOff(mapW, halfWBase, shotZoom);
    const maxOffZs = computeMaxPanOff(mapH, halfZBase, shotZoom);
    const clampedFiltX = clamp(filtX, midX - maxOffXs, midX + maxOffXs);
    const clampedFiltZ = clamp(filtZ, midZ - maxOffZs, midZ + maxOffZs);

    // 6. Tight spatial Schmitt deadzone around shot center (zero micro-drift & centers action)
    const minHalf = halfWBase < halfZBase ? halfWBase : halfZBase;
    const deadzone = isDone ? 0 : clamp((minHalf / shotZoom) * 0.09, 1.8, 3.0 * mapScale);
    const dxShot = clampedFiltX - shotX;
    const dzShot = clampedFiltZ - shotZ;
    const distShot = Math.hypot(dxShot, dzShot);
    if (!panTracking && distShot > deadzone) {
      panTracking = true;
    } else if (panTracking && distShot < 0.4) {
      panTracking = false;
    }
    if (panTracking && distShot > 1e-6) {
      const rate = 1 - Math.exp(-dt / 0.24);
      shotX += dxShot * rate;
      shotZ += dzShot * rate;
    }

    shotX = clamp(shotX, midX - maxOffXs, midX + maxOffXs);
    shotZ = clamp(shotZ, midZ - maxOffZs, midZ + maxOffZs);
    lastMode = mode;

    out.goalX = shotX;
    out.goalZ = shotZ;
    out.goalZoom = shotZoom;
    out.mode = mode;
    return out;
  }

  return {
    reset,
    syncFromCamera,
    update,
  };
}
