/**
 * Expressive death classification, ballistic hit & back-spatter wall helpers,
 * floor/wall decal GLSL shaders and 3D dismembered gib geometry builders.
 */
import * as THREE from '../vendor/three.module.min.js';
import { GLSL_NOISE, bloodHash01, clamp, mergePropParts, vfxChamferBox, vfxLatheY } from './vfx_ballistics.js?v=3';
import { COL, HEAD_SCALE } from './ops_constants.js?v=4';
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
void main() {
  if (dQ.z < uKeyMin || dQ.z > uKeyMax) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  vec2 q = position.xy;
  int kind = int(dQ.y + 0.5);
  // Elongate directional blood splatters (kind 4) and concrete drag smears (kind 6) along travel axis (+x)
  vec2 qs = q;
  if (kind == 4) qs = vec2(q.x * 1.48, q.y * 1.02);
  else if (kind == 6) qs = vec2(q.x * 1.92, q.y * 0.62);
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
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;

// Decal kinds: 0 wall pock (S/N flush, E/W camera-facing), 1 ground scorch, 2 ground debris specks, 3 ground pock,
// 4 directional arterial blood splatter fan, 5 irregular organic blood pool,
// 6 blood drag smear / skid trail, 7 wall blood splat (gravity-down drips),
// 8 blast mark: burnt centre with a chipped crater, soot thrown out in rays, scratches of fragments.
export const DECAL_FRAG = /* glsl */ `
uniform vec3 uSun;
uniform vec2 uArena;
varying vec2 vUv;
varying vec4 vQ;
varying vec4 vCol;
varying vec3 vW;
varying vec4 vN;
${GLSL_NOISE}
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
  } else if (kind == 4) {
    // Directional arterial splatter fan: impact hub at -x, fanned spray & droplets along +x
    vec2 p = uv * 2.0;
    vec2 q = p + vec2(0.42, 0.0);
    float dist = length(q);
    float ang = dist > 1e-4 ? atan(q.y, q.x) : 0.0;
    float n1 = fbm(uv * 6.5 + seed * 29.0);
    float n2 = vnoise(vec2(ang * 8.0 + seed * 41.0, dist * 3.8 + seed * 17.0));
    float hub = 1.0 - smoothstep(0.16, 0.40, length(q * vec2(1.12, 1.48)) + (n1 - 0.5) * 0.42);
    float fanCone = smoothstep(0.95, 0.12, abs(ang)) * smoothstep(1.42, 0.24, dist);
    float streaks = smoothstep(0.42, 0.72, n2 * 0.7 + n1 * 0.3) * fanCone;
    vec2 dg = uv * 11.5 + seed * 37.0;
    float dh = hash21(floor(dg));
    float dd = length(fract(dg) - 0.5);
    float drops = smoothstep(0.34, 0.08, dd) * step(0.64, dh) * smoothstep(1.0, 0.18, r) * smoothstep(1.30, 0.15, abs(ang));
    a = clamp(max(hub * 0.96, max(streaks * 0.90, drops * 0.94)), 0.0, 1.0);
    float core = clamp(hub * 0.85 + streaks * 0.35, 0.0, 1.0);
    col = mix(col * 1.12, col * 0.42, core * 0.78);
    vec2 dirW = vec2(uv.x * sunCs - uv.y * sunSn, uv.x * sunSn + uv.y * sunCs);
    float dLen = length(dirW);
    float sd = clamp(dot(dLen > 1e-4 ? dirW / dLen : vec2(1.0, 0.0), sunXZ), 0.0, 1.0);
    float sheen = pow(max(sd, 1e-4), 4.0) * step(1e-4, sd);
    col += vec3(0.14, 0.022, 0.024) * sheen * hub * 0.6;
  } else if (kind == 5) {
    // Organic multi-lobed wet blood pool with coagulated center and perimeter droplets
    vec2 sd = vec2(seed * 23.1, seed * 41.7);
    vec2 warp = vec2(fbm(uv * 4.2 + sd), fbm(uv * 4.2 + sd + vec2(4.7, 2.3))) - 0.5;
    vec2 wp = uv * 2.0 + warp * 0.55;
    float nFine = vnoise(wp * 4.5 + sd * 1.7);
    float d = length(wp) - (0.64 + (nFine - 0.5) * 0.22);
    float pool = 1.0 - smoothstep(-0.06, 0.06, d);
    float core = smoothstep(0.04, -0.34, d);
    float meniscus = smoothstep(0.05, -0.02, d) * smoothstep(-0.18, -0.02, d);
    vec2 sg = uv * 9.5 + sd * 0.6;
    float sh = hash21(floor(sg));
    float sdist = length(fract(sg) - 0.5);
    float drops = smoothstep(0.26, 0.06, sdist) * step(0.80, sh) * smoothstep(1.0, 0.45, r);
    a = clamp(max(pool, drops * 0.86), 0.0, 1.0);
    col = mix(col * 1.12, col * 0.42, core * 0.78 + meniscus * 0.22);
    vec2 dirW = vec2(wp.x * sunCs - wp.y * sunSn, wp.x * sunSn + wp.y * sunCs);
    float dLen = length(dirW);
    float sdn = clamp(dot(dLen > 1e-4 ? dirW / dLen : vec2(1.0, 0.0), sunXZ), 0.0, 1.0);
    float sheen = pow(max(sdn, 1e-4), 5.0) * step(1e-4, sdn);
    col += vec3(0.18, 0.028, 0.032) * sheen * meniscus * 0.7;
  } else if (kind == 6) {
    // Concrete blood drag smear / limb skid trail: parallel brushed streaks tapering along x
    vec2 p = uv * 2.0;
    float taper = smoothstep(1.0, 0.22, abs(p.x));
    float halfW = mix(0.28, 0.66, smoothstep(-0.9, 0.5, p.x)) * taper;
    float across = smoothstep(halfW + 0.12, halfW * 0.18, abs(p.y));
    float st1 = vnoise(vec2(p.x * 2.4 + seed * 19.0, p.y * 10.5 + seed * 31.0));
    float st2 = vnoise(vec2(p.x * 5.8 + seed * 7.0, p.y * 19.0 + seed * 13.0));
    float fibers = smoothstep(0.22, 0.74, st1 * 0.68 + st2 * 0.32);
    a = clamp(across * fibers * taper * 0.94, 0.0, 1.0);
    col *= mix(0.55, 1.05, st1);
  } else if (kind == 7) {
    // High-velocity wall blood splat (camera-facing) with downward drip streaks
    vec2 p = uv * 2.0;
    float n = fbm(uv * 6.0 + seed * 33.0);
    float core = 1.0 - smoothstep(0.28, 0.62, r + (n - 0.5) * 0.45);
    float drip = smoothstep(0.35, -0.85, p.y) * smoothstep(0.42, 0.05, abs(p.x)) * smoothstep(0.44, 0.72, vnoise(vec2(p.x * 11.0 + seed * 29.0, p.y * 2.2)));
    a = clamp(max(core, drip * 0.85) * smoothstep(1.0, 0.78, r), 0.0, 1.0);
    col = mix(col * 1.1, col * 0.48, core * 0.65);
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
  // Lift dark venous blood cores on ACES low/no-float-rt tier (keeps AgX med/high untouched).
  #if defined( TONE_MAPPING )
  if (kind >= 4 && kind <= 7) col = col * 1.75 + vec3(0.028, 0.002, 0.003);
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


