/**
 * Expressive death classification, ballistic hit & back-spatter wall helpers,
 * floor/wall decal GLSL shaders and 3D dismembered gib geometry builders.
 */
import * as THREE from '../vendor/three.module.min.js';
import { GLSL_NOISE, bloodHash01, clamp, mergePropParts, vfxChamferBox, vfxLatheY } from './vfx_ballistics.js?v=4';
import { BLOOD_GLSL } from './blood_optics.js?v=1';
import { COL, HEAD_SCALE } from './ops_constants.js?v=6';
export { bloodHash01 };

// ---------- Expressive Death Classification & Deterministic Helpers (V3D-4) ----------
export function smooth01(t) {
  const c = t < 0 ? 0 : t > 1 ? 1 : t;
  return c * c * (3 - 2 * c);
}


// Deterministic explosion dismemberment fallback (matches operators.js bitmask layout)
export function fallbackDismemberMask(seed, dist, isBomb) {
  const s = seed >>> 0;
  if ((isBomb && dist < 4.5) || dist < 1.35) return 0x3f;
  if ((isBomb && dist < 9.5) || dist < 2.8) {
    let mask = 0;
    if ((s & 3) !== 0) mask |= 1;
    mask |= (s & 4) ? 2 : 4;
    if (s & 8) mask |= 6;
    mask |= (s & 16) ? 8 : 16;
    if (s & 32) mask |= 24;
    return mask;
  }
  let mask = ((s & 1) ? 2 : 4) | ((s & 2) ? 8 : 16);
  if ((s & 12) === 0) mask |= 1;
  else if (s & 4) mask |= ((mask & 6) ^ 6);
  else if (s & 8) mask |= ((mask & 24) ^ 24);
  return mask;
}

export function eventHasDeathFlag(ev, flag) {
  if (!ev) return false;
  if (ev[flag] === true) return true;
  if (typeof ev.reason === 'string' && ev.reason.toLowerCase() === flag) return true;
  if (Array.isArray(ev.flags)) {
    for (let i = 0; i < ev.flags.length; i++) {
      if (typeof ev.flags[i] === 'string' && ev.flags[i].toLowerCase() === flag) return true;
    }
  } else if (typeof ev.flags === 'string') {
    if (ev.flags.toLowerCase().includes(flag)) return true;
  }
  return false;
}

export function validWeaponId(w) {
  return (Number.isInteger(w) && w >= 0 && w <= 4) ? w : -1;
}

/**
 * Pure deterministic classifier for operator death choreography and equipment detach.
 * Precedence: 'he' > 'melee' > 'shotgun_close' > 'dmr_headshot' > 'rifle'.
 * Never calls Math.random().
 */
export function classifyDeathKill(
  ag,
  cInfo,
  fEvents,
  fTracers,
  heBlastXZ,
  tickHeBlastCount,
  prevHelmetFlag,
  prevWeaponVal,
) {
  const id = (ag && Number.isFinite(ag.id)) ? ag.id : 0;
  const ax = (ag && Number.isFinite(ag.x)) ? ag.x : 0;
  const ay = (ag && Number.isFinite(ag.y)) ? ag.y : 0;
  const aim = (ag && Number.isFinite(ag.aim)) ? ag.aim : 0;
  const haveInfo = Boolean(cInfo && cInfo.active);
  const seed = (haveInfo && Number.isFinite(cInfo.seed))
    ? (cInfo.seed >>> 0)
    : ((Math.imul((id + 1) | 0, 0x9e3779b1) ^ Math.imul(Math.round(ax * 4) | 0, 0x85ebca6b) ^ Math.imul(Math.round(ay * 4) | 0, 0xc2b2ae35)) >>> 0);

  // 1. Inspect kill events for this victim
  let heKill = false;
  let otherKill = false;
  let evMelee = false;
  let evBackstab = false;
  let evSg = false;
  let evDmr = false;
  let evHeadshot = false;
  let evDist = NaN;
  const events = Array.isArray(fEvents) ? fEvents : [];
  for (let k = 0; k < events.length; k++) {
    const ev = events[k];
    if (!ev || (ev.kind !== 'kill' && ev.kind !== 'team_kill') || (ev.victim !== id && ev.id !== id)) continue;
    const wStr = typeof ev.weapon === 'string' ? ev.weapon.toUpperCase() : '';
    if (wStr === 'HE') heKill = true;
    else if (wStr) otherKill = true;
    if (wStr === 'KNIFE' || wStr === 'BACKSTAB' || eventHasDeathFlag(ev, 'melee') || eventHasDeathFlag(ev, 'backstab')) {
      evMelee = true;
    }
    if (wStr === 'BACKSTAB' || eventHasDeathFlag(ev, 'backstab')) evBackstab = true;
    if (wStr === 'SG' || wStr === 'SHOTGUN') evSg = true;
    if (wStr === 'DMR') evDmr = true;
    if (eventHasDeathFlag(ev, 'headshot') || ev.hit_kind === 6) evHeadshot = true;
    const dVal = Number.isFinite(ev.dist) ? ev.dist : ev.distance;
    if (Number.isFinite(dVal)) evDist = dVal;
  }

  // 2. Find closest tracer ending on this victim (within 1.6 m)
  let matchedTr = null;
  let bestT2 = 1.6 * 1.6;
  const tracers = Array.isArray(fTracers) ? fTracers : [];
  for (let k = 0; k < tracers.length; k++) {
    const tr = tracers[k];
    if (!tr || !Number.isFinite(tr.x1) || !Number.isFinite(tr.y1)) continue;
    const d2 = (tr.x1 - ax) * (tr.x1 - ax) + (tr.y1 - ay) * (tr.y1 - ay);
    if (d2 < bestT2) {
      bestT2 = d2;
      matchedTr = tr;
    }
  }
  const trWeapon = matchedTr && Number.isInteger(matchedTr.weapon) ? matchedTr.weapon : -1;
  const trHitKind = matchedTr ? (matchedTr.hit_kind || 0) : 0;
  const trDist = (matchedTr && Number.isFinite(matchedTr.x0) && Number.isFinite(matchedTr.y0))
    ? Math.hypot(matchedTr.x1 - matchedTr.x0, matchedTr.y1 - matchedTr.y0)
    : NaN;
  const trAng = (matchedTr && Number.isFinite(matchedTr.x0) && Number.isFinite(matchedTr.y0) && trDist > 1e-4)
    ? Math.atan2(matchedTr.y1 - matchedTr.y0, matchedTr.x1 - matchedTr.x0)
    : NaN;

  // 3. Resolve HE blast state (trust cInfo when active; else preserve local HE fallback semantics)
  let isBlast = haveInfo && (cInfo.variant === 3 || cInfo.deathClass === 'he') && (cInfo.dismemberMask || 0) > 0;
  let bx = (isBlast && Number.isFinite(cInfo.blastX)) ? cInfo.blastX : ax;
  let bz = (isBlast && Number.isFinite(cInfo.blastZ)) ? cInfo.blastZ : ay;
  let bDist = (isBlast && Number.isFinite(cInfo.blastDist)) ? cInfo.blastDist : 99;
  let dMask = isBlast ? (cInfo.dismemberMask | 0) : 0;

  if (!haveInfo) {
    const nBlasts = Math.max(0, tickHeBlastCount | 0);
    if ((heKill || !otherKill) && heBlastXZ && nBlasts > 0) {
      let bestD2 = 6.8 * 6.8;
      for (let k = 0; k < nBlasts; k++) {
        const ex = heBlastXZ[k * 2];
        const ez = heBlastXZ[k * 2 + 1];
        if (!Number.isFinite(ex) || !Number.isFinite(ez)) continue;
        const d2 = (ax - ex) * (ax - ex) + (ay - ez) * (ay - ez);
        if (d2 < bestD2) {
          bestD2 = d2;
          isBlast = true;
          bx = ex;
          bz = ez;
          bDist = Math.sqrt(d2);
        }
      }
    }
    if (!isBlast && heKill) {
      isBlast = true;
      bx = ax - Math.cos(aim) * 1.4;
      bz = ay - Math.sin(aim) * 1.4;
      bDist = 1.4;
    }
    if (isBlast) dMask = fallbackDismemberMask(seed, bDist, false);
  }

  // 4. Resolve fall angle, shot distance, backstab/headshot flags
  let fallAng = aim + Math.PI;
  if (haveInfo && Number.isFinite(cInfo.fallAng)) {
    fallAng = cInfo.fallAng;
  } else if (isBlast) {
    const dx = ax - bx;
    const dz = ay - bz;
    if (Math.hypot(dx, dz) > 0.08) fallAng = Math.atan2(dz, dx);
  } else if (Number.isFinite(trAng)) {
    fallAng = trAng;
  }

  const shotDist = (haveInfo && Number.isFinite(cInfo.hitDist))
    ? cInfo.hitDist
    : (Number.isFinite(trDist) ? trDist : evDist);

  const isBackstab = Boolean(
    (haveInfo && cInfo.isBackstab) ||
    evBackstab ||
    trHitKind === 10
  );
  const helmetStrippedOnKill = Boolean(
    (prevHelmetFlag === 1 || prevHelmetFlag === true) &&
    !(ag && ag.has_helmet)
  );
  const isHeadshot = Boolean(
    (haveInfo && (cInfo.isHeadshot || cInfo.deathClass === 'headshot')) ||
    evHeadshot ||
    trHitKind === 6 ||
    helmetStrippedOnKill
  );

  // 5. Precedence: 'he' > 'melee' > 'shotgun_close' > 'dmr_headshot' > 'rifle'
  let killClass = 'rifle';
  if (isBlast && dMask > 0) {
    killClass = 'he';
  } else if (
    (haveInfo && (cInfo.deathClass === 'melee' || cInfo.killWeapon === 4)) ||
    evMelee ||
    trWeapon === 4 ||
    trHitKind === 9 ||
    trHitKind === 10
  ) {
    killClass = 'melee';
  } else if (
    (haveInfo && (cInfo.deathClass === 'sg' || cInfo.killWeapon === 0)) ||
    evSg ||
    trWeapon === 0
  ) {
    killClass = 'shotgun_close';
  } else if (
    (haveInfo && (cInfo.deathClass === 'dmr' || cInfo.deathClass === 'headshot' || cInfo.killWeapon === 2 || cInfo.isHeadshot)) ||
    evDmr ||
    evHeadshot ||
    trWeapon === 2 ||
    trHitKind === 6 ||
    helmetStrippedOnKill
  ) {
    killClass = 'dmr_headshot';
  }

  const sgPower = Number.isFinite(shotDist) ? clamp(1.28 - shotDist / 12.0, 0.55, 1.25) : 1.12;

  const heldWeapon = (haveInfo && validWeaponId(cInfo.victimWeapon) >= 0)
    ? cInfo.victimWeapon
    : (validWeaponId(ag && ag.weapon) >= 0 ? ag.weapon : validWeaponId(prevWeaponVal));

  const hadHelmet = Boolean(
    prevHelmetFlag === 1 ||
    prevHelmetFlag === true ||
    (ag && ag.has_helmet)
  );

  const popHelmet = (haveInfo && typeof cInfo.helmetPop === 'boolean')
    ? Boolean(cInfo.helmetPop && (dMask & 1) === 0)
    : Boolean(
        hadHelmet &&
        (dMask & 1) === 0 &&
        (
          isHeadshot ||
          killClass === 'dmr_headshot' ||
          (killClass === 'shotgun_close' && (!Number.isFinite(shotDist) || shotDist <= 5.5)) ||
          killClass === 'he'
        )
      );

  return {
    killClass,
    fallAng,
    shotDist,
    sgPower,
    isBackstab,
    isHeadshot,
    isBlast,
    bx,
    bz,
    bDist,
    dMask,
    heldWeapon,
    hadHelmet,
    popHelmet,
    seed,
  };
}

/**
 * Pure deterministic classifier for ballistic torso/flank hits (0 Math.random calls).
 * Returns:
 *   'legacy'      when vicAg is absent (preserves legacy weapon/VFX buffer identity byte-for-byte)
 *   'flank_flesh' when hitKind === 4
 *   'other'       when hitKind !== 3
 *   'armor'       when victim still has armor > 0.5 (Kevlar/SAPI plate soak)
 *   'armor_break' when prevArmorVal > 0.5 and current armor <= 0.5 (plate shattered on this hit)
 *   'flesh'       when victim is unarmored exposed flesh
 */
export function classifyBallisticHit(hitKind, vicAg, prevArmorVal) {
  if (!vicAg) return 'legacy';
  if (hitKind === 4) return 'flank_flesh';
  if (hitKind !== 3) return 'other';
  const curArmor = Number.isFinite(vicAg.armor) ? vicAg.armor : 0;
  const hadArmor = Number.isFinite(prevArmorVal) && prevArmorVal > 0.5;
  if (curArmor > 0.5) return 'armor';
  if (hadArmor && curArmor <= 0.5) return 'armor_break';
  return 'flesh';
}

/**
 * Pure deterministic ray-march behind a hit victim to locate a nearby solid wall for
 * ballistic wall blood back-spatter (0 Math.random calls, zero-alloc when `out` is supplied).
 * Marches d = 0.35..1.35 m in 0.12 m steps along (ux, uz).
 */
export function findBackSpatterWall(isSolidTile, x1, y1, ux, uz, out = null) {
  if (
    typeof isSolidTile !== 'function' ||
    !Number.isFinite(x1) ||
    !Number.isFinite(y1) ||
    !Number.isFinite(ux) ||
    !Number.isFinite(uz) ||
    (ux * ux + uz * uz) < 1e-9
  ) {
    return null;
  }
  for (let stepIdx = 0; ; stepIdx++) {
    const d = Math.min(1.35, 0.35 + stepIdx * 0.12);
    if (isSolidTile(x1 + ux * d, y1 + uz * d)) {
      const back = Math.max(0.18, d - 0.10);
      const res = out || { hit: true, wx: 0, wz: 0, dist: 0 };
      res.hit = true;
      res.wx = x1 + ux * back;
      res.wz = y1 + uz * back;
      res.dist = d;
      return res;
    }
    if (d >= 1.35 - 1e-6) break;
  }
  return null;
}


// Shared Beer-Lambert blood decal shape evaluator for Pass 1 (multiply) and Pass 2 (scatter/glint).
// Returns vec4(cov, hMm, dry, meniscus). Uses fwidth AA and 2x2 jittered cells to avoid grid/clip edges.
const BLOOD_DECAL_GLSL = /* glsl */ `
float bDropLayer(vec2 uv, vec2 er, vec2 et, float fr, vec2 sd, float elong, float rLo, float rHi, float thr, float hPeak, out float hOut) {
  vec2 g = uv * fr + sd;
  vec2 baseId = floor(g - 0.5);
  vec2 gf = fwidth(g);
  float aw = max(max(gf.x, gf.y), 0.028);
  float best = 0.0;
  float bestH = 0.0;
  for (int iy = 0; iy < 2; iy++) {
    for (int ix = 0; ix < 2; ix++) {
      vec2 id = baseId + vec2(float(ix), float(iy));
      float occ = hash21(id + vec2(3.1, 7.7));
      if (occ < thr) continue;
      vec2 off = (vec2(hash21(id + vec2(1.7, 3.3)), hash21(id + vec2(5.3, 1.9))) - 0.5) * 0.72;
      vec2 lp = g - (id + 0.5 + off);
      float al = dot(lp, er);
      float ac = dot(lp, et);
      float sz = hash21(id + vec2(9.1, 4.7));
      float dr = mix(rLo, rHi, sz);
      // Taper teardrop tail toward the origin (-er) with a rounded leading head (+er).
      float tp = mix(0.48, 1.0, smoothstep(-dr * elong * 1.1, dr * elong * 0.6, al));
      float dd = length(vec2(al / max(elong, 1e-3), ac / max(tp, 0.25))) - dr;
      float c = 1.0 - smoothstep(-aw, aw, dd);
      if (c > best) {
        best = c;
        float prof = sqrt(max(1.0 - clamp((dd + dr) / max(dr, 1e-3), 0.0, 1.0), 0.0));
        bestH = hPeak * mix(0.55, 1.0, sz) * prof;
      }
    }
  }
  hOut = bestH;
  return best;
}

float bBeadLayer(vec2 uv, float fr, vec2 sd, float rLo, float rHi, float thr, float hPeak, out float hOut) {
  vec2 g = uv * fr + sd;
  vec2 baseId = floor(g - 0.5);
  vec2 gf = fwidth(g);
  float aw = max(max(gf.x, gf.y), 0.025);
  float best = 0.0;
  float bestH = 0.0;
  for (int iy = 0; iy < 2; iy++) {
    for (int ix = 0; ix < 2; ix++) {
      vec2 id = baseId + vec2(float(ix), float(iy));
      if (hash21(id + vec2(2.3, 8.9)) < thr) continue;
      vec2 off = (vec2(hash21(id + vec2(4.1, 2.7)), hash21(id + vec2(6.7, 1.3))) - 0.5) * 0.68;
      vec2 lp = g - (id + 0.5 + off);
      float ang = hash21(id + vec2(11.3, 5.9)) * 6.2831853;
      float cs = cos(ang);
      float sn = sin(ang);
      vec2 rl = vec2(lp.x * cs - lp.y * sn, lp.x * sn + lp.y * cs);
      float szRaw = hash21(id + vec2(13.7, 3.1));
      // Skew toward fine specks with occasional larger splashes so drops never read as uniform polka dots.
      float sz = szRaw * szRaw;
      float dr = mix(rLo, rHi, sz);
      float aspect = mix(0.56, 0.96, hash21(id + vec2(17.1, 7.3)));
      vec2 ep = vec2(rl.x, rl.y / aspect);
      float el = length(ep);
      vec2 rn = el > 1e-4 ? ep / el : vec2(1.0, 0.0);
      float wob = (rn.x * rn.x - rn.y * rn.y) * (hash21(id + vec2(21.3, 4.7)) - 0.5) * 0.26
                + rn.x * rn.y * (hash21(id + vec2(29.7, 8.1)) - 0.5) * 0.32;
      float dd = el - dr * (1.0 + wob);
      float c = 1.0 - smoothstep(-aw, aw, dd);
      if (c > best) {
        best = c;
        float prof = sqrt(max(1.0 - clamp((dd + dr) / max(dr, 1e-3), 0.0, 1.0), 0.0));
        bestH = hPeak * mix(0.55, 1.0, sz) * prof;
      }
    }
  }
  hOut = bestH;
  return best;
}

vec4 bloodDecalEval(int kind, vec2 uv, float r, float seed, float radius, float ang4) {
  float cov = 0.0;
  float hMm = 0.0;
  float dry = 0.16;
  float meniscus = 0.0;
  if (kind == 4) {
    // Directional gunshot teardrops: no solid central hub or broad red wash.
    vec2 p = uv * 2.0;
    vec2 q = p + vec2(0.46, 0.0);
    float dist = length(q);
    vec2 er = dist > 1e-4 ? q / dist : vec2(1.0, 0.0);
    vec2 et = vec2(-er.y, er.x);
    float cone = smoothstep(0.72, 0.14, abs(ang4)) * smoothstep(1.42, 0.16, dist) * smoothstep(0.05, 0.20, dist);
    float mask = max(cone, smoothstep(0.30, 0.04, dist) * 0.55) * smoothstep(1.0, 0.72, r);
    // Slight low-frequency warp bends lattice alignments into natural fan sprays.
    vec2 warp = vec2(vnoise(uv * 3.1 + seed * 19.0), vnoise(uv * 3.1 + seed * 19.0 + vec2(5.2, 1.9))) - 0.5;
    vec2 uvw = uv + warp * 0.055;
    float h0 = 0.0;
    float h1 = 0.0;
    float d0 = bDropLayer(uvw, er, et, 4.6, vec2(seed * 31.3, seed * 17.9), 1.65, 0.24, 0.40, 0.16, 0.92, h0);
    float cs1 = cos(0.58 + seed * 0.8);
    float sn1 = sin(0.58 + seed * 0.8);
    vec2 uv1 = vec2(uvw.x * cs1 - uvw.y * sn1, uvw.x * sn1 + uvw.y * cs1);
    vec2 er1 = vec2(er.x * cs1 - er.y * sn1, er.x * sn1 + er.y * cs1);
    vec2 et1 = vec2(-er1.y, er1.x);
    float d1 = bDropLayer(uv1, er1, et1, 7.6, vec2(seed * 53.1 + 4.7, seed * 29.7 + 9.2), 1.48, 0.22, 0.34, 0.24, 0.62, h1);
    float pick = d0 >= d1 ? h0 : h1;
    cov = max(d0 * 0.94, d1 * 0.84) * mask;
    hMm = pick * mask;
    dry = 0.14 + (1.0 - clamp(hMm / 0.70, 0.0, 1.0)) * 0.16;
    meniscus = smoothstep(0.14, 0.48, hMm) * smoothstep(0.90, 0.24, cov) * cov;
  } else if (kind == 5) {
    vec2 sd = vec2(seed * 23.1, seed * 41.7);
    if (radius < 0.22) {
      // Wounded drip: warped irregular splashes + tiny satellite specks, never uniform polka dots.
      vec2 wv = vec2(vnoise(uv * 5.2 + sd), vnoise(uv * 5.2 + sd + vec2(4.1, 7.3))) - 0.5;
      vec2 uvw = uv + wv * 0.095;
      float hb = 0.0;
      float hs = 0.0;
      float beads = bBeadLayer(uvw, 4.2, sd, 0.16, 0.40, 0.52, 0.98, hb);
      float specks = bBeadLayer(uvw, 8.6, sd + vec2(9.7, 3.5), 0.08, 0.22, 0.62, 0.56, hs);
      float edgeFade = smoothstep(0.96, 0.54, r + (wv.x * 0.18));
      cov = max(beads, specks * 0.85) * edgeFade * 0.92;
      hMm = (beads >= specks ? hb : hs) * edgeFade;
      dry = 0.12 + (1.0 - clamp(hMm / 0.75, 0.0, 1.0)) * 0.16;
      meniscus = cov * smoothstep(0.90, 0.25, cov);
    } else {
      // Gib / no-body resting pool: smooth surface-tension contour with capillary meniscus.
      vec2 warp = vec2(fbm(uv * 2.2 + sd), fbm(uv * 2.2 + sd + vec2(4.7, 2.3))) - 0.5;
      vec2 wp = uv * 2.0 + warp * 0.26;
      float d = length(wp) - 0.46;
      float aw = max(fwidth(d), 0.018);
      float pool = 1.0 - smoothstep(-aw, aw, d);
      float hb = 0.0;
      float sats = bBeadLayer(uv, 4.6, sd + vec2(7.3, 2.1), 0.09, 0.16, 0.78, 0.34, hb) * smoothstep(0.02, 0.10, d) * smoothstep(1.0, 0.62, r);
      cov = max(pool * 0.94, sats * 0.76);
      float innerD = min(d, 0.0);
      float hPool = 1.65 * pow(max(1.0 - exp(innerD / 0.09), 1e-4), 0.65) * pool;
      hMm = pool >= sats ? hPool : hb;
      dry = 0.10 + smoothstep(0.09, 0.008, -d) * 0.30 * pool + (1.0 - pool) * 0.22;
      meniscus = smoothstep(0.09, 0.006, -d) * smoothstep(0.002, 0.022, -d) * pool;
    }
  } else if (kind == 6) {
    // Narrow brushed scuff / limb skid trail tapering along x.
    vec2 p = uv * 2.0;
    float taper = smoothstep(1.0, 0.20, abs(p.x));
    float halfW = mix(0.14, 0.26, smoothstep(-0.8, 0.4, p.x)) * taper;
    float edgeD = abs(p.y) - halfW;
    float awE = max(fwidth(edgeD), 0.022);
    float across = 1.0 - smoothstep(-awE, awE, edgeD);
    float st1 = vnoise(vec2(p.x * 2.4 + seed * 19.0, p.y * 9.0 + seed * 31.0));
    float st2 = vnoise(vec2(p.x * 5.0 + seed * 7.0, p.y * 14.0 + seed * 13.0));
    float fibVal = st1 * 0.65 + st2 * 0.35;
    float awF = max(fwidth(fibVal), 0.04);
    float fibers = smoothstep(0.46 - awF, 0.76 + awF, fibVal);
    cov = clamp(across * fibers * taper * 0.65, 0.0, 1.0);
    hMm = (0.08 + 0.24 * st1) * across * taper;
    dry = 0.26;
    meniscus = cov * smoothstep(0.85, 0.20, fibers) * 0.45;
  } else if (kind == 7) {
    // Wall blood splat: fine drop-clustered core plus 3 slim jittered vertical runs.
    vec2 p = uv * 2.0;
    float mask = smoothstep(0.84, 0.14, r);
    vec2 sd = vec2(seed * 33.1, seed * 19.7);
    float hc = 0.0;
    float cluster = bBeadLayer(uv, 5.8, sd, 0.20, 0.34, 0.22, 0.44, hc) * mask;
    float dripCov = 0.0;
    float dripH = 0.0;
    for (int i = 0; i < 3; i++) {
      float fi = float(i);
      float sx = (hash21(vec2(seed * 17.3 + fi * 5.9, fi + 2.1)) - 0.5) * 0.64;
      float startY = 0.22 - hash21(vec2(seed * 11.7 + fi * 3.1, fi + 4.7)) * 0.24;
      float endY = -0.32 - hash21(vec2(seed * 29.1 + fi * 7.3, fi + 1.3)) * 0.52;
      float baseW = 0.032 + hash21(vec2(seed * 41.3 + fi * 2.7, fi + 8.3)) * 0.020;
      float tip = smoothstep(endY + 0.14, endY, p.y);
      float w = baseW * mix(1.0, 1.65, tip);
      float xD = abs(p.x - sx) - w;
      float awX = max(fwidth(xD), 0.012);
      float seg = (1.0 - smoothstep(-awX, awX, xD)) * smoothstep(startY + 0.03, startY - 0.03, p.y) * smoothstep(endY - 0.04, endY + 0.02, p.y);
      if (seg > dripCov) {
        dripCov = seg;
        dripH = mix(0.18, 0.50, tip);
      }
    }
    float edgeFade = smoothstep(1.0, 0.78, r);
    cov = max(cluster * 0.66, dripCov * 0.76) * edgeFade;
    hMm = (cluster >= dripCov ? hc : dripH) * edgeFade;
    dry = 0.22;
    meniscus = dripCov * 0.55;
  }
  return vec4(cov, hMm, dry, meniscus);
}
`;

export const DECAL_VERT = /* glsl */ `
uniform float uKeyMin;
uniform float uKeyMax;
attribute vec4 dP; // xyz, w radius
attribute vec4 dQ; // rotation, kind, tick key, seed
attribute vec4 dC; // rgb, opacity
attribute vec4 dN; // outward normal xyz, maxY (floor: 0,1,0,0)
varying vec2 vUv;
varying vec4 vQ;
varying vec4 vCol;
varying vec3 vW;
varying vec4 vN;
varying float vR;
void main() {
  if (dQ.z < uKeyMin || dQ.z > uKeyMax) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  vec2 q = position.xy;
  int kind = int(dQ.y + 0.5);
  #ifdef DECAL_GROUND_BASE
    if (kind == 0 || (kind >= 4 && kind <= 7)) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }
  #endif
  #ifdef DECAL_TOP_PASS
    if (kind == 1 || kind == 2 || kind == 3 || kind == 8) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }
  #endif
  // Tighten directional blood splatters (kind 4) and drag smears (kind 6) along travel axis (+x)
  vec2 qs = q;
  if (kind == 4) qs = vec2(q.x * 1.36, q.y * 0.72);
  else if (kind == 6) qs = vec2(q.x * 1.55, q.y * 0.38);
  vec3 wp;
  if (kind == 0 || kind == 7) {
    vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
    vec3 camF = vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
    // Keep wall blood drips (kind 7) gravity-aligned (+Y up) regardless of horizontal shot angle.
    float wallAng = (kind == 7) ? clamp((dQ.w - 0.5) * 0.20, -0.10, 0.10) : dQ.x;
    float wc = cos(wallAng);
    float ws = sin(wallAng);
    vec2 wr = vec2(qs.x * wc - qs.y * ws, qs.x * ws + qs.y * wc);
    float nLen = length(dN.xz);
    vec3 n = nLen > 0.1 ? vec3(dN.x / nLen, 0.0, dN.z / nLen) : vec3(0.0, 0.0, 1.0);
    float fLen = length(camF);
    vec3 camFN = fLen > 1e-4 ? camF / fLen : vec3(0.0, 0.743, 0.669);
    // Align flush only when the wall face projects well to camera (S/N faces).
    // E/W faces are 0 px edge-on in north-up 0-yaw ortho: keep camera-facing so hits stay visible.
    if (dN.y <= 0.5 && nLen > 0.1 && abs(dot(n, camFN)) > 0.35) {
      vec3 up = vec3(0.0, 1.0, 0.0);
      vec3 right = vec3(n.z, 0.0, -n.x);
      wp = dP.xyz + (right * wr.x + up * wr.y) * dP.w * 2.0;
    } else {
      wp = dP.xyz + (camR * wr.x + camU * wr.y) * dP.w * 2.0;
    }
  } else {
    float cs = cos(dQ.x);
    float sn = sin(dQ.x);
    vec2 r = vec2(qs.x * cs - qs.y * sn, qs.x * sn + qs.y * cs);
    wp = dP.xyz + vec3(r.x, 0.0, r.y) * dP.w * 2.0;
  }
  vUv = q;
  vQ = dQ;
  vCol = dC;
  vW = wp;
  vN = dN;
  vR = dP.w;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;

// Pass 1 (multiply absorption): draws only blood decals (kinds 4..7); clips everything else in vertex shader.
export const DECAL_MUL_VERT = /* glsl */ `
uniform float uKeyMin;
uniform float uKeyMax;
attribute vec4 dP;
attribute vec4 dQ;
attribute vec4 dC;
attribute vec4 dN;
varying vec2 vUv;
varying vec4 vQ;
varying vec4 vCol;
varying vec3 vW;
varying vec4 vN;
varying float vR;
void main() {
  int kind = int(dQ.y + 0.5);
  if (dQ.z < uKeyMin || dQ.z > uKeyMax || kind < 4 || kind > 7) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  vec2 q = position.xy;
  vec2 qs = q;
  if (kind == 4) qs = vec2(q.x * 1.36, q.y * 0.72);
  else if (kind == 6) qs = vec2(q.x * 1.55, q.y * 0.38);
  vec3 wp;
  if (kind == 7) {
    vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
    vec3 camF = vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
    float wallAng = clamp((dQ.w - 0.5) * 0.20, -0.10, 0.10);
    float wc = cos(wallAng);
    float ws = sin(wallAng);
    vec2 wr = vec2(qs.x * wc - qs.y * ws, qs.x * ws + qs.y * wc);
    float nLen = length(dN.xz);
    vec3 n = nLen > 0.1 ? vec3(dN.x / nLen, 0.0, dN.z / nLen) : vec3(0.0, 0.0, 1.0);
    float fLen = length(camF);
    vec3 camFN = fLen > 1e-4 ? camF / fLen : vec3(0.0, 0.743, 0.669);
    if (dN.y <= 0.5 && nLen > 0.1 && abs(dot(n, camFN)) > 0.35) {
      vec3 up = vec3(0.0, 1.0, 0.0);
      vec3 right = vec3(n.z, 0.0, -n.x);
      wp = dP.xyz + (right * wr.x + up * wr.y) * dP.w * 2.0;
    } else {
      wp = dP.xyz + (camR * wr.x + camU * wr.y) * dP.w * 2.0;
    }
  } else {
    float cs = cos(dQ.x);
    float sn = sin(dQ.x);
    vec2 r = vec2(qs.x * cs - qs.y * sn, qs.x * sn + qs.y * cs);
    wp = dP.xyz + vec3(r.x, 0.0, r.y) * dP.w * 2.0;
  }
  vUv = q;
  vQ = dQ;
  vCol = dC;
  vW = wp;
  vN = dN;
  vR = dP.w;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;

export const DECAL_MUL_FRAG = /* glsl */ `
uniform vec2 uArena;
varying vec2 vUv;
varying vec4 vQ;
varying vec4 vCol;
varying vec3 vW;
varying vec4 vN;
varying float vR;
${GLSL_NOISE}
${BLOOD_GLSL}
${BLOOD_DECAL_GLSL}
void main() {
  vec2 uv = vUv;
  float r = length(uv) * 2.0;
  if (r > 1.0) discard;
  if (vN.y > 0.5) {
    if (vW.x < 0.0 || vW.z < 0.0 || vW.x > uArena.x || vW.z > uArena.y) discard;
  } else if (length(vN.xz) > 0.1) {
    if (vW.y < 0.02 || (vN.w > 0.0 && vW.y > vN.w)) discard;
  }
  int kind = int(vQ.y + 0.5);
  if (kind < 4 || kind > 7) discard;
  vec2 q = uv * 2.0 + vec2(0.46, 0.0);
  float dist = length(q);
  float ang = dist > 1e-4 ? atan(q.y, q.x) : 0.0;
  vec4 bs = bloodDecalEval(kind, uv, r, vQ.w, vR, ang);
  float cov = clamp(bs.x * vCol.a, 0.0, 1.0);
  if (cov < 0.004) discard;
  vec3 T = bloodT(bs.y, bs.z);
  gl_FragColor = vec4(mix(vec3(1.0), bloodEnc(T), cov), 1.0);
}
`;

// Decal kinds: 0 wall pock (S/N flush, E/W camera-facing), 1 ground scorch, 2 ground debris specks, 3 ground pock,
// 4 directional arterial blood splatter fan, 5 irregular organic blood pool (beads when radius < 0.22),
// 6 blood drag smear / skid trail, 7 wall blood splat (gravity-down drips),
// 8 blast mark: burnt centre with a chipped crater, soot thrown out in rays, scratches of fragments.
// For blood kinds 4..7, Pass 1 multiplies Beer-Lambert transmittance onto the lit ground; Pass 2 adds only
// faint red backscatter and restrained cool sky meniscus reflection.
export const DECAL_FRAG = /* glsl */ `
uniform vec3 uSun;
uniform vec3 uKeyCol;
uniform vec3 uSkyCol;
uniform vec2 uArena;
varying vec2 vUv;
varying vec4 vQ;
varying vec4 vCol;
varying vec3 vW;
varying vec4 vN;
varying float vR;
${GLSL_NOISE}
${BLOOD_DECAL_GLSL}
void main() {
  vec2 uv = vUv;
  float r = length(uv) * 2.0;
  if (r > 1.0) discard;
  if (vN.y > 0.5) {
    if (vW.x < 0.0 || vW.z < 0.0 || vW.x > uArena.x || vW.z > uArena.y) discard;
  } else if (length(vN.xz) > 0.1) {
    if (vW.y < 0.02 || (vN.w > 0.0 && vW.y > vN.w)) discard;
  }
  int kind = int(vQ.y + 0.5);
  float seed = vQ.w;
  vec3 col = vCol.rgb;
  float a;
  float sunCs = cos(vQ.x);
  float sunSn = sin(vQ.x);
  float sLen = length(uSun.xz);
  vec2 sunXZ = sLen > 1e-4 ? uSun.xz / sLen : vec2(-0.8, -0.6);
  if (kind == 1) {
    float n = fbm(uv * 4.5 + seed * 23.0);
    a = smoothstep(0.0, 0.65, (1.0 - r) + (n - 0.5) * 0.8);
    col *= 0.6 + 0.8 * n;
  } else if (kind == 2) {
    float n = vnoise(uv * 15.0 + seed * 31.0);
    float n2 = vnoise(uv * 5.0 + seed * 11.0);
    a = smoothstep(0.64, 0.74, n) * smoothstep(1.0, 0.25, r) + 0.22 * smoothstep(1.0, 0.0, r) * n2;
    col *= 0.6 + 0.8 * hash21(floor(uv * 15.0 + seed * 31.0));
  } else if (kind >= 4 && kind <= 7) {
    vec2 q = uv * 2.0 + vec2(0.46, 0.0);
    float dist = length(q);
    float ang = dist > 1e-4 ? atan(q.y, q.x) : 0.0;
    vec4 bs = bloodDecalEval(kind, uv, r, seed, vR, ang);
    float ndl = max(uSun.y, 0.0);
    vec2 dirW = vec2(uv.x * sunCs - uv.y * sunSn, uv.x * sunSn + uv.y * sunCs);
    float dLen = length(dirW);
    float sdn = clamp(dot(dLen > 1e-4 ? dirW / dLen : vec2(1.0, 0.0), sunXZ), 0.0, 1.0);
    float hNorm = clamp(bs.y / 0.85, 0.0, 1.0);
    float skyRef = pow(max(1.0 - ndl * 0.35, 1e-4), 2.0);
    float glint = pow(max(sdn, 1e-4), 10.0) * step(1e-4, sdn);
    vec3 back = vec3(0.28, 0.036, 0.042) * (uKeyCol * ndl * 0.72 + uSkyCol * 0.35) * hNorm;
    vec3 skySheen = uSkyCol * 0.11 * bs.w * skyRef * (1.0 - 0.5 * bs.z);
    vec3 sunSheen = uKeyCol * 0.10 * glint * (1.0 - bs.z) * bs.w;
    col = back + skySheen + sunSheen;
    a = clamp(bs.x * (0.64 * clamp(bs.y / 0.72, 0.0, 1.0) + 0.18 * bs.w), 0.0, 0.78);
  } else if (kind == 8) {
    vec2 dir = uv * 2.0 / max(r, 1e-3);
    vec2 sd = vec2(seed * 31.0, seed * 17.0);
    float n = fbm(uv * 9.0 + sd);
    float ray = vnoise(dir * 3.1 + sd) * 0.55 + vnoise(dir * 9.5 - sd) * 0.45;
    float len = 0.24 + 0.80 * ray * ray * ray + (n - 0.5) * 0.16;
    float soot = smoothstep(len, len * 0.18, r) * (0.62 + 0.55 * n);
    float haze = 0.30 * smoothstep(0.85, 0.1, r + (n - 0.5) * 0.5);
    // Fragment scratches: short grooves pointing away from the centre, fewer further out.
    float grooves = 0.0;
    for (int i = 0; i < 2; i++) {
      float cells = i == 0 ? 38.0 : 61.0;
      float ang = r > 1e-3 ? atan(dir.y, dir.x) / 6.2831853 + 0.5 : 0.5;
      vec2 g = vec2(ang * cells, r * (i == 0 ? 7.0 : 11.0) + float(i) * 0.37);
      vec2 id = vec2(mod(floor(g.x), cells), floor(g.y)) + sd + float(i) * 13.0;
      vec2 f = fract(g) - 0.5 - (vec2(hash21(id), hash21(id + 7.3)) - 0.5) * vec2(0.6, 0.5);
      float hit = step(hash21(id + 3.1), 0.42 * (1.0 - r) * (1.0 - r)) * step(0.14, r);
      grooves = max(grooves, hit * smoothstep(0.030, 0.0, abs(f.x) * r * 6.2831853 / cells * 4.0) * smoothstep(0.26, 0.05, abs(f.y)));
    }
    float crater = smoothstep(0.10, 0.03, r + (n - 0.5) * 0.16);
    a = clamp(max(soot * 0.92, haze), 0.0, 1.0);
    col = mix(col * (0.7 + 0.7 * n), vec3(0.17, 0.16, 0.15) * (0.25 + 1.0 * n), max(crater * 0.6, grooves * 0.55));
    a = max(a, max(crater, grooves * 0.5)) * smoothstep(1.0, 0.86, r);
  } else {
    float n = vnoise(uv * 7.0 + seed * 19.0);
    float pit = smoothstep(0.52, 0.22, r + (n - 0.5) * 0.25);
    float rim = smoothstep(1.0, 0.7, r) * smoothstep(0.3, 0.55, r) * (0.35 + 0.65 * n);
    a = max(pit * 0.9, rim * 0.6);
    col = mix(col, vec3(0.012, 0.012, 0.014), pit);
  }
  // Small match for Pass 2 backscatter on ACES low/no-float-rt tier (keeps AgX med/high untouched).
  #if defined( TONE_MAPPING )
  if (kind >= 4 && kind <= 7) col = col * 1.15 + vec3(0.002, 0.0002, 0.0002);
  #endif
  a *= vCol.a;
  if (a < 0.004) discard;
  gl_FragColor = vec4(col, min(a, 1.0));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.rgb *= gl_FragColor.a;
}
`;


// ---- 3D Dismembered Body Parts (matching CT RAID navy-charcoal/azure vs T insurgent khaki-olive/crimson!) ----
export function buildGibHeadGeometry(team) {
  const isBlue = team === 1;
  const helmetHex = isBlue ? COL.ctHelmet : COL.tAltyn;
  const accentHex = isBlue ? 0x2d9be0 : 0xc23544;
  // Same head and helmet proportions as the worn ones (ops_headgear.js), scaled like the on-body head.
  const g = mergePropParts([
    { g: new THREE.SphereGeometry(0.152, 14, 10), hex: isBlue ? 0xbc8c72 : 0xb58565, glow: 0, py: 0.02, sx: 0.94, sy: 1.02, sz: 0.80 },
    { g: new THREE.SphereGeometry(0.155, 14, 8, 0, Math.PI * 2, Math.PI * 0.56, Math.PI * 0.44), hex: 0x171a1f, glow: 0, py: 0.016, sx: 0.95, sy: 1.03, sz: 0.81 },
    { g: vfxLatheY([[0.181, 0.02], [0.177, 0.06], [0.166, 0.12], [0.138, 0.165], [0.089, 0.192], [0.0, 0.200]], 16), hex: helmetHex, glow: 0, py: 0.03, sx: 1.0, sz: 0.86 },
    { g: new THREE.TorusGeometry(0.177, 0.012, 6, 16), hex: 0x1d2126, glow: 0, py: 0.052, rx: Math.PI / 2, sx: 1.0, sy: 0.86 },
    { g: new THREE.CylinderGeometry(0.174, 0.179, 0.032, 16, 1, true, Math.PI * 0.5 + 0.75, Math.PI * 2 - 1.5), hex: accentHex, glow: 0, py: 0.088, sx: 1.0, sz: 0.86 },
    { g: vfxChamferBox(0.030, 0.054, 0.066, 0.008), hex: 0x1c2025, glow: 0, px: 0.168, py: 0.096 },
    { g: new THREE.CylinderGeometry(0.048, 0.048, 0.040, 12), hex: isBlue ? 0x5c6348 : 0x1d2126, glow: 0, px: -0.01, py: 0.008, pz: 0.134, rx: Math.PI / 2 },
    { g: new THREE.CylinderGeometry(0.048, 0.048, 0.040, 12), hex: isBlue ? 0x5c6348 : 0x1d2126, glow: 0, px: -0.01, py: 0.008, pz: -0.134, rx: Math.PI / 2 },
    { g: new THREE.CylinderGeometry(0.078, 0.090, 0.095, 12), hex: 0x58070d, glow: 0, py: -0.115 },
    { g: new THREE.CylinderGeometry(0.028, 0.032, 0.060, 10), hex: 0xd8cfc2, glow: 0, py: -0.152 },
  ], true);
  g.scale(HEAD_SCALE, HEAD_SCALE, HEAD_SCALE);
  return g;
}

// Severed arm (laid along +X so it settles naturally flat on concrete, CT navy-charcoal/azure vs T khaki-olive/crimson).
export function buildGibArmGeometry(team) {
  const isBlue = team === 1;
  const fatigueHex = isBlue ? COL.ctFatigue : COL.tFatigue;
  const bandHex = isBlue ? 0x2d9be0 : 0xc23544;
  const gloveHex = isBlue ? COL.gloves : COL.tGlove;
  return mergePropParts([
    { g: new THREE.CylinderGeometry(0.076, 0.065, 0.28, 12), hex: fatigueHex, glow: 0, px: -0.13, rz: Math.PI * 0.5 },
    { g: new THREE.CylinderGeometry(0.081, 0.077, 0.065, 12), hex: bandHex, glow: 0, px: -0.16, rz: Math.PI * 0.5 },
    { g: new THREE.SphereGeometry(0.062, 10, 8), hex: fatigueHex, glow: 0, px: 0.01 },
    { g: vfxChamferBox(0.088, 0.082, 0.088, 0.012, 1), hex: 0x1d2126, glow: 0, px: 0.01, pz: 0.022 },
    { g: new THREE.CylinderGeometry(0.063, 0.050, 0.26, 12), hex: fatigueHex, glow: 0, px: 0.14, pz: 0.035, ry: -0.22, rz: Math.PI * 0.5 },
    { g: vfxChamferBox(0.112, 0.066, 0.084, 0.013, 1), hex: gloveHex, glow: 0, px: 0.285, pz: 0.065, ry: -0.22 },
    { g: new THREE.SphereGeometry(0.078, 10, 8), hex: 0x5c080e, glow: 0, px: -0.275 },
    { g: new THREE.CylinderGeometry(0.022, 0.024, 0.078, 10), hex: 0xddd4c6, glow: 0, px: -0.325, rz: Math.PI * 0.5 },
  ], true);
}

// Severed leg & tactical boot (CT navy-charcoal/black boot vs T khaki-olive/brown suede boot).
export function buildGibLegGeometry(team) {
  const isBlue = team === 1;
  const trouserHex = isBlue ? COL.ctTrousers : COL.tTrousers;
  const bootHex = isBlue ? COL.boots : COL.tBoot;
  return mergePropParts([
    { g: new THREE.CylinderGeometry(0.102, 0.082, 0.36, 12), hex: trouserHex, glow: 0, px: -0.19, rz: Math.PI * 0.5 },
    { g: new THREE.SphereGeometry(0.080, 10, 8), hex: trouserHex, glow: 0, px: -0.01 },
    { g: vfxChamferBox(0.112, 0.082, 0.118, 0.014, 1), hex: 0x1d2126, glow: 0, px: -0.01, py: 0.028 },
    { g: new THREE.CylinderGeometry(0.078, 0.064, 0.34, 12), hex: trouserHex, glow: 0, px: 0.16, pz: 0.028, ry: -0.14, rz: Math.PI * 0.5 },
    { g: new THREE.CylinderGeometry(0.068, 0.068, 0.12, 12), hex: bootHex, glow: 0, px: 0.34, pz: 0.052, ry: -0.14, rz: Math.PI * 0.5 },
    { g: vfxChamferBox(0.102, 0.212, 0.118, 0.015, 1), hex: bootHex, glow: 0, px: 0.405, py: 0.052, pz: 0.062, ry: -0.14 },
    { g: vfxChamferBox(0.028, 0.222, 0.122, 0.005), hex: 0x262b32, glow: 0, px: 0.445, py: 0.052, pz: 0.068, ry: -0.14 },
    { g: new THREE.SphereGeometry(0.098, 10, 8), hex: 0x5c080e, glow: 0, px: -0.375 },
    { g: new THREE.CylinderGeometry(0.028, 0.032, 0.092, 10), hex: 0xddd4c6, glow: 0, px: -0.435, rz: Math.PI * 0.5 },
  ], true);
}

// Torn plate-carrier / Chicom canvas torso chunk.
export function buildGibTorsoGeometry(team) {
  const isBlue = team === 1;
  const vestHex = isBlue ? COL.ctVest : COL.tVest;
  const patchHex = isBlue ? 0x2d9be0 : 0xc23544;
  return mergePropParts([
    { g: vfxChamferBox(0.32, 0.088, 0.265, 0.014, 1), hex: vestHex, glow: 0, py: 0.025 },
    { g: vfxChamferBox(0.092, 0.028, 0.112, 0.005), hex: patchHex, glow: 0, px: 0.07, py: 0.074 },
    { g: vfxChamferBox(0.092, 0.056, 0.164, 0.010), hex: isBlue ? 0x232830 : 0x554938, glow: 0, px: -0.07, py: 0.066 },
    { g: vfxChamferBox(0.29, 0.064, 0.232, 0.012, 1), hex: 0x54070c, glow: 0, py: -0.032, ry: 0.16 },
    { g: new THREE.CylinderGeometry(0.014, 0.011, 0.11, 8), hex: 0xd8cfc2, glow: 0, px: 0.13, py: -0.042, pz: 0.06, ry: 0.35, rz: 1.18 },
    { g: new THREE.CylinderGeometry(0.012, 0.010, 0.10, 8), hex: 0xd8cfc2, glow: 0, px: -0.12, py: -0.042, pz: -0.07, ry: -0.4, rz: -1.18 },
  ], true);
}

// Organic irregular dark-crimson flesh / meat gore chunk.
export function buildGibFleshGeometry() {
  return mergePropParts([
    { g: new THREE.IcosahedronGeometry(0.092, 1), hex: 0x5c090f, glow: 0, sx: 1.35, sy: 0.65, sz: 0.95 },
    { g: new THREE.IcosahedronGeometry(0.066, 1), hex: 0x7b121a, glow: 0, px: 0.06, py: 0.015, pz: 0.035, ry: 0.7 },
    { g: new THREE.CylinderGeometry(0.011, 0.013, 0.082, 8), hex: 0xd8cfc2, glow: 0, px: -0.07, py: 0.01, ry: 0.45, rz: Math.PI * 0.5 },
  ], true);
}


