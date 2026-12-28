/**
 * Ballistics constants, weapon ejection & reload mag-drop helpers,
 * particle/hologram/heal-tether GLSL shaders and shared VFX geometry builders.
 */
import * as THREE from '../vendor/three.module.min.js';
import { PALETTE, SUN_DIR, HDR } from './common.js?v=25';

// ---------- Weapon ejection ports & synchronized reload mag-drop ----------
// Back offsets along -u from the drawn muzzle ((WEAPON_MUZZLE - port) * 1.188) and slight
// starboard (+right) offset so casings and breech gas originate at the weapon receiver.
export const WEAPON_EJECT_SPEC = Object.freeze({
  0: Object.freeze({ back: 0.64, right: 0.03 }), // SG (muzzle 0.62, port 0.08)
  1: Object.freeze({ back: 0.59, right: 0.03 }), // AR (muzzle 0.58, port 0.085)
  2: Object.freeze({ back: 0.85, right: 0.03 }), // DMR (muzzle 0.80, port 0.085)
  3: Object.freeze({ back: 0.093, right: 0.02 }), // Pistol default (Glock 19, muzzle 0.121)
});
export const WEAPON_EJECT_SPEC_BY_TEAM = Object.freeze([
  Object.freeze({
    0: WEAPON_EJECT_SPEC[0],
    1: WEAPON_EJECT_SPEC[1],
    2: WEAPON_EJECT_SPEC[2],
    3: Object.freeze({ back: 0.084, right: 0.02 }), // Makarov PM (muzzle 0.107)
  }),
  WEAPON_EJECT_SPEC,
]);

/**
 * Receiver ejection-port world coordinates derived from the muzzle position (mx, my, mz) and
 * horizontal firing unit vector (ux, uz). Falls back to AR spec for unknown weapon ids.
 * Optional `team` (0 = Red/Makarov, 1 = Blue/Glock) selects exact per-pistol port offset.
 * Writes into `out` when provided so hot paths allocate zero objects.
 */
export function computeEjectionPort(mx, my, mz, ux, uz, weapon, out = null, team = 1) {
  const table = WEAPON_EJECT_SPEC_BY_TEAM[team === 0 ? 0 : 1];
  const spec = table[weapon] || table[1];
  const safeUx = Number.isFinite(ux) ? ux : 1;
  const safeUz = Number.isFinite(uz) ? uz : 0;
  const safeMx = Number.isFinite(mx) ? mx : 0;
  const safeMz = Number.isFinite(mz) ? mz : 0;
  const safeMy = Number.isFinite(my) ? my : 0.22;
  const rx = -safeUz;
  const rz = safeUx;
  const target = out || { x: 0, y: 0, z: 0, back: 0, right: 0 };
  target.x = safeMx - safeUx * spec.back + rx * spec.right;
  target.y = Math.max(safeMy, 0.22);
  target.z = safeMz - safeUz * spec.back + rz * spec.right;
  target.back = spec.back;
  target.right = spec.right;
  return target;
}

/**
 * Pure state-machine decision for synchronized spent-magazine drops on reload.
 * Fires only inside the mag-out strip window (0.28 <= reloadProg < 0.44) when reload progress
 * is available — preventing late phantom drops after scrubbing into a mid-reload or when a hidden
 * reloader steps out of fog of war past the strip beat — falls back to reload-start edge on
 * legacy recordings without progress, excludes non-magazine weapons (SG, knife), and resets
 * cleanly on cancel or back-to-back reloads.
 */
export function shouldDropSpentMag(
  weapon,
  alive,
  visible,
  reloading,
  hasProg,
  reloadProg,
  prevReload,
  prevReloadProg,
  alreadyDropped,
) {
  const resetDropped = Boolean(!reloading || !alive || (hasProg && reloadProg < prevReloadProg - 0.1));
  const eligible = weapon === 1 || weapon === 2 || weapon === 3;
  const effDropped = resetDropped ? false : Boolean(alreadyDropped);
  const trigger = hasProg ? (reloadProg >= 0.28 && reloadProg < 0.44) : (prevReload === 0);
  const drop = Boolean(alive && visible && reloading && !effDropped && eligible && trigger);
  return { drop, resetDropped };
}


// ---- Particle kinds (per-instance float, branched on in the shader).
export const K_GLOW = 0; // camera-facing soft disc
export const K_SPARK = 1; // velocity-aligned streak, gravity + drag
export const K_STAR = 2; // camera-facing spiked flash
export const K_CHIP = 3; // tumbling rectangle that bounces once and settles on the floor
export const K_RING = 4; // ground-flat expanding ring, clipped to the arena
export const K_PUFF = 5; // camera-facing noise puff (dust, powder smoke), lit by the sun
export const K_BEAM = 6; // tracer: a head that travels from A to B with a decaying tail
export const K_POOL = 7; // ground-flat soft disc: fake light spilled on the floor
export const K_CONE = 8; // world-aligned tapered flame (muzzle tongue)
export const K_ARC = 9; // ground-parallel crescent revealed by a sweeping head (knife slash)

export const STRIDE = 20; // floats per particle: 5 x vec4
export const FLOOR_Y = 0.035;
export const TRACER_Y = 0.95;
export const SMOKE_TTL_TICKS = 160;
export const TICKS_PER_SEC = 20;
export const LEGACY_FUSE_TICKS = 240;

export const MAX_SMOKES = 12;
export const MAX_FLASH_CANISTERS = 8;
export const MAX_MAGS = 16;
export const MAX_HULLS = 24;
export const MAX_PLANKS = 24;
export const MAX_HEAL_TETHERS = 6;
export const MAX_DROPS = 24;
export const MAX_GHOSTS = 16;
export const MAX_FRAME_RINGS = 20;
export const MAX_SOUND_RINGS = 6;
export const MAX_NAMEPLATES = 28;
export const MAX_DECALS = 1536;
export const MAX_GIB_HEAD = 8;
export const MAX_GIB_ARM = 16;
export const MAX_GIB_LEG = 16;
export const MAX_GIB_TORSO = 8;
export const MAX_GIB_FLESH = 48;
export const RADIO_COS_PITCH = Math.cos((48 * Math.PI) / 180);
export const RADIO_SIN_PITCH = Math.sin((48 * Math.PI) / 180);
export const NAMEPLATE_CANVAS_W = 512;
export const NAMEPLATE_CANVAS_H = 64;

export const GLSL_NOISE = /* glsl */ `
float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
             mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x), u.y);
}
float fbm(vec2 p) {
  float a = 0.5;
  float s = 0.0;
  float n = 0.0;
  for (int i = 0; i < OCTAVES; i++) {
    s += a * vnoise(p);
    n += a;
    p = p * 2.03 + vec2(17.1, 9.2);
    a *= 0.5;
  }
  return s / n;
}
`;

export const PARTICLE_VERT = /* glsl */ `
uniform float uTime;
uniform float uPx;
attribute vec4 iA; // xyz spawn position, w birth time
attribute vec4 iB; // xyz velocity (beam: vector to the end point; cone: direction; arc: the attacker's velocity), w life
attribute vec4 iC; // rgb linear colour (may exceed 1), a opacity
attribute vec4 iD; // size at birth, size at death, gravity (beam: travel time; arc: half span), drag (arc: handedness)
attribute vec4 iE; // kind, seed (arc: heading angle of the arc centre), spin (arc: tilt), aux (arc: tail fraction)
varying vec2 vUv;
varying vec4 vCol;
varying vec4 vK;
varying vec4 vB;
varying vec3 vW;

void main() {
  float age = uTime - iA.w;
  float life = iB.w;
  if (age < 0.0 || age >= life) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float t = age / life;
  int kind = int(iE.x + 0.5);
  vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  vec3 camF = vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
  vec2 q = position.xy;
  vec2 quv = q;
  vec3 P = iA.xyz;
  vec3 V = iB.xyz;
  float grow = 1.0 - (1.0 - t) * (1.0 - t);
  float size = mix(iD.x, iD.y, grow);
  vec3 wp = P;
  vec3 depthAt = P;
  float flatDepth = 0.0;
  vB = vec4(0.0);

  if (kind == ${K_GLOW} || kind == ${K_STAR} || kind == ${K_PUFF}) {
    float k = iD.w;
    float f = k > 0.001 ? (1.0 - exp(-k * age)) / k : age;
    vec3 c = P + V * f;
    c.y -= 0.5 * iD.z * age * age;
    float ang = iE.y * 6.2831 + iE.z * age;
    float cs = cos(ang);
    float sn = sin(ang);
    vec2 r = vec2(q.x * cs - q.y * sn, q.x * sn + q.y * cs);
    wp = c + (camR * r.x + camU * r.y) * size * 2.0;
    depthAt = c + camF * min(size * 0.28, 0.35);
    flatDepth = 1.0;
  } else if (kind == ${K_SPARK}) {
    float k = iD.w;
    float f = k > 0.001 ? (1.0 - exp(-k * age)) / k : age;
    vec3 c = P + V * f;
    c.y -= 0.5 * iD.z * age * age;
    vec3 v = V * exp(-k * age);
    v.y -= iD.z * age;
    if (c.y < ${FLOOR_Y}) {
      c.y = ${FLOOR_Y} + min((${FLOOR_Y} - c.y) * 0.3, 0.14);
      v.y = abs(v.y) * 0.3;
    }
    vec2 d = vec2(dot(v, camR), dot(v, camU));
    float sp = length(d);
    d = sp > 1e-4 ? d / sp : vec2(1.0, 0.0);
    float w = max(size, 1.3 * uPx);
    float len = max(w, min(iE.w * sp, 2.5));
    wp = c + (camR * d.x + camU * d.y) * q.x * len + (camU * d.x - camR * d.y) * q.y * w;
  } else if (kind == ${K_CHIP}) {
    float g = max(iD.z, 0.1);
    float h0 = max(P.y - ${FLOOR_Y}, 0.0);
    float tL = (V.y + sqrt(V.y * V.y + 2.0 * g * h0)) / g;
    vec3 c;
    float spinT;
    float air;
    if (age < tL) {
      c = P + V * age;
      c.y -= 0.5 * g * age * age;
      spinT = age;
      air = 1.0;
    } else {
      vec3 land = P + V * tL;
      land.y = ${FLOOR_Y};
      float vy2 = 0.35 * abs(V.y - g * tL);
      float t2 = 2.0 * vy2 / g;
      float a2 = min(age - tL, t2);
      c = land + vec3(V.x, 0.0, V.z) * 0.4 * a2;
      c.y += vy2 * a2 - 0.5 * g * a2 * a2;
      spinT = tL + a2 * 0.5;
      air = a2 < t2 ? 0.35 : 0.0;
    }
    float ang = iE.y * 6.2831 + iE.z * spinT;
    float cs = cos(ang);
    float sn = sin(ang);
    bool isBlood = iC.r > max(iC.g, iC.b) * 3.0;
    float spNorm = 0.0;
    vec2 r;
    if (isBlood && air > 0.5) {
      vec3 vel = vec3(V.x, V.y - g * age, V.z);
      vec2 dv = vec2(dot(vel, camR), dot(vel, camU));
      float sp = length(dv);
      spNorm = clamp(sp / 8.0, 0.0, 1.0);
      vec2 vd = sp > 1e-3 ? dv / sp : vec2(cs, sn);
      vec2 rawD = mix(vec2(cs, sn), vd, smoothstep(0.35, 1.4, sp));
      float dLen = length(rawD);
      vec2 d = dLen > 1e-4 ? rawD / dLen : vec2(1.0, 0.0);
      vec2 qq = q * vec2(max(iE.w, mix(1.0, 2.25, spNorm)), 0.68);
      r = vec2(qq.x * d.x - qq.y * d.y, qq.x * d.y + qq.y * d.x);
    } else {
      vec2 qq = isBlood ? q * vec2(max(iE.w, 1.08), 0.78) : q * vec2(iE.w, 1.0);
      r = vec2(qq.x * cs - qq.y * sn, qq.x * sn + qq.y * cs);
    }
    float s = max(size, 0.75 * uPx);
    wp = c + (camR * r.x + camU * r.y) * s * 2.0;
    wp.y = max(wp.y, air > 0.05 ? 0.02 : 0.045);
    vB = vec4(ang, air, spNorm, 0.0);
  } else if (kind == ${K_RING} || kind == ${K_POOL}) {
    wp = P + vec3(q.x, 0.0, q.y) * size * 2.0;
  } else if (kind == ${K_BEAM}) {
    float L = length(V);
    vec3 dir = L > 1e-4 ? V / L : vec3(1.0, 0.0, 0.0);
    float hv = age / max(iD.z, 1e-3) * L;
    float hEnd = min(hv, L);
    vec3 cr = cross(dir, camF);
    float crLen = length(cr);
    vec3 side = crLen > 1e-4 ? cr / crLen : camU;
    float w = max(iD.x, (iD.y > 0.0 ? 1.25 : 0.95) * uPx);
    float s = (q.x + 0.5) * hEnd;
    wp = P + dir * s + side * q.y * 2.0 * w;
    vB = vec4(hv, L, iE.w, iD.y);
    vW = vec3(s, 0.0, 0.0);
  } else if (kind == ${K_ARC}) {
    // Ground-parallel quad around the attacker; the fragment shader cuts the crescent out of it.
    // quv is in the attacker's frame: x forward along the arc centre, y toward the attacker's right.
    // The centre travels with the attacker (V), or the trail would be left behind on the body
    // of an operator who slashes while advancing.
    vec2 h = vec2(cos(iE.y), sin(iE.y));
    vec2 o = q * 2.0;
    float R = max(iD.x, 1e-3);
    vec2 l = vec2(dot(o, h), o.y * h.x - o.x * h.y);
    wp = P + vec3(V.x, 0.0, V.z) * age + vec3(o.x, 0.0, o.y) * R;
    wp.y += iE.z * l.y;
    quv = l * 0.5;
    // half span, handedness, band thickness and one pixel, the last two as fractions of the radius.
    // A flat band is foreshortened by the camera pitch, hence the 2.7 px floor.
    vB = vec4(iD.z, iD.w, clamp(max(iD.y, 2.7 * uPx) / R, 0.04, 0.55), clamp(uPx / R, 0.012, 0.06));
  } else {
    float vLen = length(V);
    vec3 dir = vLen > 1e-4 ? V / vLen : vec3(1.0, 0.0, 0.0);
    vec3 cr = cross(dir, camF);
    float crLen = length(cr);
    vec3 side = crLen > 1e-4 ? cr / crLen : camU;
    float pulse = 1.0 - t * 0.40;
    wp = P + dir * (q.x + 0.5) * iD.x * pulse + side * q.y * iD.y * pulse;
  }

  vUv = quv;
  vCol = iC;
  vK = vec4(iE.x, t, iE.y, iE.w);
  if (kind != ${K_BEAM}) vW = wp;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  // Camera-facing discs take one depth, a little in front of their centre, so a big glow
  // is not sliced along the line where its tilted quad would cut through the floor.
  if (flatDepth > 0.5) {
    vec4 dp = projectionMatrix * viewMatrix * vec4(depthAt, 1.0);
    gl_Position.z = (dp.z / max(dp.w, 1e-4)) * gl_Position.w;
  }
}
`;

export const PARTICLE_FRAG = /* glsl */ `
uniform vec2 uArena;
uniform vec3 uSun;
uniform vec3 uKeyCol;
uniform vec3 uSkyCol;
uniform float uTime;
varying vec2 vUv;
varying vec4 vCol;
varying vec4 vK;
varying vec4 vB;
varying vec3 vW;
${GLSL_NOISE}
float chipCut(vec2 p, float a, float off) {
  return dot(p, vec2(cos(a), sin(a))) - off;
}
void main() {
  int kind = int(vK.x + 0.5);
  float t = vK.y;
  float seed = vK.z;
  float aux = vK.w;
  vec2 uv = vUv;
  float r = length(uv) * 2.0;
  vec3 col = vCol.rgb;
  float a = 0.0;

  if (kind == ${K_GLOW}) {
    // Ultra-soft optical falloff with squared radial vignette + subtle organic breakup
    // so even high-gain HE blasts (HDR.fire * 0.9) never show a circular disc rim.
    float vig = smoothstep(1.0, 0.16, r);
    float vig2 = vig * vig;
    float wN = vnoise(uv * 3.8 + vec2(seed * 17.3, t * 1.4));
    float halo = exp(-r * r * 11.5) * vig2 * (0.86 + 0.28 * wN);
    float core = exp(-r * r * 28.0);
    float warmth = clamp((col.r - col.b) / max(max(col.r, col.b), 1e-3) * 2.4, 0.0, 1.0) * smoothstep(0.08, 0.20, col.g / max(col.r, 1e-3));
    float heat = clamp(exp(-r * r * 11.5) * (1.0 - t * 0.5) + (wN - 0.5) * 0.18, 0.0, 1.0);
    vec3 fireTint = mix(col * vec3(1.15, 0.22, 0.03), col * vec3(1.12, 0.88, 0.52), smoothstep(0.22, 0.88, heat));
    col = mix(col, fireTint, warmth * 0.90);
    a = (0.12 * halo + 0.68 * core) * vig * pow(max(1.0 - t, 1e-4), 1.65);
  } else if (kind == ${K_SPARK}) {
    float d = abs(uv.y) * 2.0;
    float al = uv.x + 0.5;
    a = (1.0 - d) * (1.0 - d) * smoothstep(0.0, 0.55, al) * smoothstep(1.0, 0.88, al);
    a *= 1.0 - t * t;
    col *= mix(0.55, 1.5, al);
  } else if (kind == ${K_STAR}) {
    // Warm combustion (muzzle/HE): non-periodic domain-warped boiling fireball crown
    // (zero periodic sin(ang*N) petals or sausage fingers).
    // Neutral/cool optical (flashbang/shield): blinding core + razor-thin anamorphic glint
    // + delicate diffraction needles (zero grey paint-splatter lobes).
    float warmth = clamp((col.r - col.b) / max(max(col.r, col.b), 1e-3) * 2.6, 0.0, 1.0) * smoothstep(0.08, 0.20, col.g / max(col.r, 1e-3));
    float cool = clamp((col.b - col.r) / max(max(col.r, col.b), 1e-3) * 2.6, 0.0, 1.0);
    float isFire = smoothstep(0.12, 0.42, warmth);
    // Domain-warped Cartesian fire turbulence (2 cheap vnoise taps, zero periodic lobes)
    vec2 wuv = uv * 2.8 + vec2(seed * 19.7, -seed * 11.3);
    float nw1 = vnoise(wuv + vec2(0.0, -t * 2.2));
    vec2 warp = vec2(nw1 - 0.5, vnoise(wuv.yx + vec2(4.3, 1.7 + t * 2.0)) - 0.5);
    float nw2 = vnoise(uv * 6.4 + warp * 2.2 + vec2(seed * 7.9, -t * 3.8));
    float nw3 = vnoise(uv * 11.5 - warp * 1.4 + vec2(-seed * 13.1, t * 2.6));
    float turb = nw1 * 0.42 + nw2 * 0.36 + nw3 * 0.22;
    float fireR = r + (turb - 0.50) * 0.68 - t * 0.16;
    float fireShell = smoothstep(0.72, 0.18, fireR) * smoothstep(0.22, 0.74, turb + (0.44 - r) * 0.9);
    float fireCore = exp(-r * r * 26.0) * (0.85 + 0.30 * nw2);
    float fireWisps = smoothstep(0.62, 0.24, fireR) * smoothstep(0.48, 0.82, nw2 * 0.6 + nw3 * 0.4) * 0.58;
    float fireA = (fireCore * 0.85 + fireShell * 0.66 + fireWisps) * smoothstep(0.86, 0.28, r);
    // Clean optical diffraction flare for flashbang & ballistic shield hits (crisp pinpoint, zero grey flower blob)
    float ang = r > 1e-4 ? atan(uv.y, uv.x) : 0.0;
    float lFreq = max(aux, 4.0);
    float optVig = smoothstep(0.78, 0.16, r);
    float flareH = exp(-abs(uv.y) * 140.0) * exp(-abs(uv.x) * 6.5);
    float flareV = exp(-abs(uv.x) * 150.0) * exp(-abs(uv.y) * 12.0) * 0.18;
    float needleBase = abs(cos(ang * (lFreq * 0.5) + seed * 6.2831));
    float needles = pow(max(needleBase, 1e-4), 160.0) * exp(-r * 10.5);
    float optHalo = exp(-r * r * 26.0) * optVig * 0.08;
    float optCore = exp(-r * r * 38.0);
    float optA = (optCore * 0.95 + optHalo + 0.28 * flareH + flareV + 0.09 * needles) * optVig;
    // Rich thermal ramp for fire: smoky crimson rim -> vivid orange -> gold -> monotonic white-hot center
    float peakR = max(col.r, 0.8);
    float fHeat = clamp(1.0 - fireR * 1.45 + (nw2 - 0.5) * 0.38 - t * 0.35, 0.0, 1.0);
    vec3 fireCol = mix(col * vec3(0.42, 0.055, 0.012), col * vec3(1.12, 0.26, 0.03), smoothstep(0.0, 0.34, fHeat));
    fireCol = mix(fireCol, col * vec3(1.15, 0.76, 0.22), smoothstep(0.32, 0.68, fHeat));
    fireCol = mix(fireCol, vec3(1.18, 1.08, 0.90) * peakR, smoothstep(0.68, 0.98, fHeat));
    float peakB = max(col.b, 1.0);
    vec3 coolRamp = mix(col * vec3(0.42, 0.82, 1.25), vec3(1.0, 1.02, 1.05) * peakB, smoothstep(0.24, 0.0, r));
    vec3 optCol = mix(col, coolRamp, cool * 0.85);
    col = mix(optCol, fireCol, isFire);
    a = mix(optA, fireA, isFire) * pow(max(1.0 - t, 1e-4), mix(1.45, 1.95, isFire));
  } else if (kind == ${K_CHIP}) {
    // Material-aware gain-invariant SDF fragments (zero flat rectangles, zero fbm/atan).
    vec2 p = uv * 2.0;
    vec3 c = vCol.rgb;
    float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
    float tumble = 0.76 + 0.30 * sin(vB.x * 2.0 + seed * 9.0);
    float air = vB.y;
    if (c.r > max(c.g, c.b) * 3.0) {
      // Wet glossy arterial blood teardrop (+x leading nose, tapered tail) -> compact bead when landed.
      float taper = air > 0.5 ? mix(0.20, 0.86, smoothstep(-0.88, 0.52, p.x)) : 0.74;
      vec2 q = vec2(p.x - (air > 0.5 ? 0.16 : 0.0), p.y / max(taper, 0.15));
      float sd = length(q) - 0.72;
      a = smoothstep(0.08, -0.07, sd);
      float rim = smoothstep(0.05, -0.18, sd);
      float specD = max(0.0, 1.0 - length(p - vec2(0.20, 0.16)) * 2.4);
      float spec = pow(max(specD, 1e-4), 3.0) * step(1e-4, specD);
      col = mix(col * 0.52, col * 1.30, rim) + vec3(0.55, 0.10, 0.10) * spec * mix(0.45, 1.0, air);
      #if defined( TONE_MAPPING )
      col = col * 1.65 + vec3(0.022, 0.002, 0.003);
      #endif
      a *= mix(0.76, 0.96, air) * smoothstep(1.0, air > 0.5 ? 0.52 : 0.28, t);
    } else if (c.b > c.r * 1.8 && c.b > c.g * 1.1) {
      // Frosted polycarbonate shield shard: razor 4-cut polygon + bevel + diagonal specular glint.
      float b = seed * 6.2832;
      float sd = max(max(chipCut(p, b, 0.56), chipCut(p, b + 1.55, 0.42)),
                     max(chipCut(p, b + 3.05, 0.58), chipCut(p, b + 4.75, 0.44)));
      a = smoothstep(0.06, -0.03, sd);
      float bevel = smoothstep(-0.18, -0.02, sd);
      float sheen = smoothstep(0.20, 0.0, abs(p.x * 0.75 + p.y * 0.65 - sin(vB.x + seed * 6.0) * 0.55));
      col = mix(col * 0.78, col * 1.30 + vec3(0.42, 0.70, 0.95), sheen * 0.52 + bevel * 0.28);
      a *= 0.66 * smoothstep(1.0, 0.36, t);
    } else if (c.r > c.g * 1.25 && c.g > c.b * 1.45) {
      // Wood splinter: tapered jagged sliver along x with longitudinal grain streak (contained inside [-1,1]).
      float sk = (hash21(vec2(seed * 13.7, 3.1)) - 0.5) * 0.22;
      float sd = abs(p.y + sk * p.x) * 1.45 + abs(p.x) * 0.88 - 0.78;
      a = smoothstep(0.08, -0.04, sd);
      col *= tumble * (0.85 + 0.28 * sin(p.y * 14.0 + seed * 19.0));
      a *= smoothstep(1.0, 0.40, t);
    } else if (lum < 0.035) {
      // Ceramic / Kevlar plate fragment: jagged matte dark shard with subtle mineral edge catchlight (all corners < 1).
      float b = seed * 6.2832;
      float sd = max(max(chipCut(p, b, 0.50), chipCut(p, b + 1.48, 0.54)),
                     max(chipCut(p, b + 3.02, 0.46), chipCut(p, b + 4.58, 0.52)));
      a = smoothstep(0.07, -0.03, sd);
      float edge = smoothstep(-0.18, -0.02, sd);
      col = col * tumble + vec3(0.042, 0.046, 0.052) * edge;
      a *= 0.92 * smoothstep(1.0, 0.38, t);
    } else {
      // Rough angular concrete / jersey / polymer chunk: 5-cut bevelled mineral fragment.
      float b = seed * 6.2832;
      float sd = max(max(chipCut(p, b, 0.62), chipCut(p, b + 1.28, 0.56)),
                     max(chipCut(p, b + 2.52, 0.62), max(chipCut(p, b + 3.85, 0.52), chipCut(p, b + 5.05, 0.58))));
      a = smoothstep(0.08, -0.04, sd);
      col *= tumble * mix(0.84, 1.14, smoothstep(0.5, -0.5, p.y));
      a *= smoothstep(1.0, 0.40, t);
    }
  } else if (kind == ${K_RING}) {
    if (vW.x < 0.0 || vW.z < 0.0 || vW.x > uArena.x || vW.z > uArena.y) discard;
    float th = max(aux, 0.01);
    float band = clamp(1.0 - abs(r - (1.0 - th)) / th, 0.0, 1.0);
    a = band * band * pow(max(1.0 - t, 1e-4), 1.3);
  } else if (kind == ${K_PUFF}) {
    float n = fbm(uv * 3.2 + seed * 37.0 + vec2(0.0, -t * 0.7));
    float dens = (1.0 - r) + (n - 0.5) * 0.95 - t * 0.32;
    a = smoothstep(0.0, 0.42, dens) * smoothstep(1.0, 0.8, r) * smoothstep(0.0, 0.1, t) * (1.0 - t);
    vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
    vec3 camF = vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
    vec3 nv = normalize(vec3(uv * 2.0, sqrt(max(0.05, 1.0 - r * r))));
    vec3 nw = camR * nv.x + camU * nv.y + camF * nv.z;
    float ndl = clamp(dot(nw, uSun) * 0.6 + 0.45, 0.0, 1.0);
    col *= uKeyCol * ndl * 0.95 + uSkyCol * 0.3;
    col *= 0.8 + 0.4 * n;
    if (aux > 0.01) {
      float under = smoothstep(0.35, -0.85, nv.y) * pow(max(1.0 - t, 1e-4), 1.35) * (0.65 + 0.55 * n);
      col += vec3(1.55, 0.42, 0.06) * under * aux;
    }
  } else if (kind == ${K_BEAM}) {
    // Aerodynamic supersonic tracer needle: feathered leading nose, razor white-hot core,
    // clean tapering trailing wake (zero blunt square ends).
    float s = vW.x;
    float d = vB.x - s; // distance behind the (virtual) head
    float across = abs(uv.y) * 2.0;
    float nearShooter = smoothstep(0.0, min(0.45, max(vB.y, 1e-3) * 0.25), s);
    float endFade = smoothstep(max(vB.y, 1e-3), max(vB.y - 0.18, 0.0), s);
    if (vB.w > 0.0) {
      float u = clamp(d / max(vB.w, 1e-3), 0.0, 1.0);
      float nose = smoothstep(0.0, 0.18, u);
      float prof = mix(0.20, 0.68, smoothstep(0.0, 0.16, u)) * pow(max(1.0 - u, 1e-4), 0.9);
      float wNorm = across / max(prof, 0.04);
      float core = exp(-wNorm * wNorm * 10.5);
      float halo = exp(-across * across * 4.2) * (1.0 - u);
      float flying = smoothstep(vB.y + vB.w * 0.32, vB.y - vB.w * 0.06, vB.x);
      float peak = max(max(col.r, col.g), max(col.b, 1.0));
      col = mix(col, vec3(1.12, 1.06, 0.92) * peak, core * 0.72 * (1.0 - u));
      a = (core + 0.24 * halo) * nose * (1.0 - u) * flying * nearShooter;
    } else {
      float tail = exp(-max(d, 0.0) / max(vB.z, 0.05) * 3.4);
      float headSoft = smoothstep(-0.02, 0.12, d);
      float linger = 0.06 * (1.0 - t) * (1.0 - t);
      float core = exp(-across * across * 16.0);
      float halo = exp(-across * across * 3.6);
      a = (tail * headSoft + linger) * (0.62 * core + 0.32 * halo) * nearShooter * endFade * (1.0 - t * t);
    }
  } else if (kind == ${K_POOL}) {
    if (vW.x < 0.0 || vW.z < 0.0 || vW.x > uArena.x || vW.z > uArena.y) discard;
    #if defined( TONE_MAPPING )
    float poolGain = 0.78;
    #else
    float poolGain = 0.54;
    #endif
    a = max(exp(-r * r * 8.8) - 0.008, 0.0) * smoothstep(0.90, 0.34, r) * pow(max(1.0 - t, 1e-4), 2.0) * poolGain;
  } else if (kind == ${K_ARC}) {
    float th = vB.z;
    float aa = vB.w;
    if (r > 1.0 || r < 1.0 - th - 2.0 * aa) discard;
    float ang = r > 1e-4 ? atan(uv.y, uv.x) : 0.0;
    float s = (vB.x - vB.y * ang) / (2.0 * max(vB.x, 1e-3)); // 0 where the sweep starts, 1 where it ends
    if (s <= 0.0 || s >= 1.0) discard;
    // The head crosses the arc in the first 45% of the life, keeping pace with the rig's knife
    // hand, then keeps going so the tail peels away in the sweep direction instead of freezing.
    float p = t / 0.45;
    float head = p < 1.0 ? 1.0 - pow(max(1.0 - p, 1e-4), 1.3) : 1.0 + (p - 1.0) * 0.55;
    float trail = smoothstep(-0.04, 0.01, head - s) * exp(-max(head - s, 0.0) / max(aux, 0.05)) * pow(max(1.0 - t, 1e-4), 1.3);
    float endTaper = smoothstep(0.0, 0.14, s) * smoothstep(1.0, 0.76, s);
    // Crescent: thickest mid-arc, sharp bright outer edge, soft inner edge.
    float locTh = max(th * (0.22 + 0.78 * sin(s * 3.14159265)), aa * 1.2);
    float rOuter = 1.0 - aa;
    float rim = smoothstep(1.0, rOuter - 0.5 * aa, r);
    float u = clamp((rOuter - 0.5 * aa - r) / max(locTh - 0.5 * aa, aa), 0.0, 1.0);
    a = rim * (1.0 - u) * (1.0 - u) * smoothstep(1.0, 0.85, u) * endTaper * trail;
  } else {
    // Turbulent supersonic muzzle flame tongue with Mach shock-diamond taper & thermal ramp.
    // Tightened natural length (fades out cleanly by x ~ 0.76) so SG/AR plumes feel crisp
    // and explosive instead of flat razor-edged cream triangles.
    float x = clamp((uv.x + 0.5) / 0.76, 0.0, 1.0);
    if (x >= 1.0) discard;
    float n1 = vnoise(vec2(x * 4.2 - t * 3.8 + seed * 19.1, uv.y * 6.5 + seed * 7.3));
    float n2 = vnoise(vec2(x * 8.6 - t * 6.2 + seed * 11.4, uv.y * 12.0 - seed * 5.1));
    float env = pow(max(1.0 - x, 1e-4), 0.82) * (0.24 + 0.76 * smoothstep(0.0, 0.16, x));
    float mach = 1.0 + 0.16 * sin(x * 18.8495) * (1.0 - x);
    float w = max(env * mach * (0.58 + 0.50 * n1), 0.02);
    float d = abs(uv.y) * 2.0 / w;
    float erode = smoothstep(0.20 + 0.44 * x + 0.22 * t, 0.90, n1 * 0.62 + n2 * 0.38 + (1.0 - d) * 0.55);
    float throat = exp(-x * 7.8) * exp(-d * d * 2.8);
    float tipFade = smoothstep(1.0, 0.46, x) * smoothstep(0.0, 0.06, x);
    float heat = clamp((1.0 - x * 1.15) * (1.0 - d * 0.42) * (1.0 - t * 0.42) + (n2 - 0.5) * 0.26, 0.0, 1.0);
    vec3 therm = mix(col * vec3(0.42, 0.07, 0.018), col * vec3(0.95, 0.32, 0.05), smoothstep(0.0, 0.38, heat));
    therm = mix(therm, col * vec3(1.08, 0.72, 0.22), smoothstep(0.35, 0.72, heat));
    therm = mix(therm, vec3(1.18, 1.08, 0.90) * max(col.r, 0.65), smoothstep(0.70, 0.98, heat));
    float diamondWave = max(cos(x * 12.5663 - 0.4), 0.0);
    float diamond = pow(max(diamondWave, 1e-4), 6.0) * exp(-d * d * 6.5) * (1.0 - x);
    col = therm + vec3(0.95, 0.78, 0.45) * diamond * 0.45;
    a = (smoothstep(1.0, 0.14, d) * erode * 0.72 + throat * 0.82) * tipFade * pow(max(1.0 - t, 1e-4), 1.45);
  }

  a *= vCol.a;
  if (kind == ${K_GLOW} || kind == ${K_STAR} || kind == ${K_PUFF}) {
    a *= smoothstep(0.0, 0.14, vW.y);
  }
  if (a < 0.004) discard;
#ifdef ADDITIVE
  vec3 pCol = col * a;
  #if defined( TONE_MAPPING )
  float pMax = max(pCol.r, max(pCol.g, pCol.b));
  if (pMax > 0.42) {
    float comp = (0.42 + (pMax - 0.42) / (1.0 + (pMax - 0.42) * 1.80)) / max(pMax, 1e-4);
    float pLuma = dot(pCol, vec3(0.2126, 0.7152, 0.0722));
    pCol = max(mix(vec3(pLuma), pCol, 1.10) * comp, vec3(0.0));
  }
  pCol *= 0.62;
  #endif
  gl_FragColor = vec4(pCol, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
#else
  gl_FragColor = vec4(col, min(a, 1.0));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.rgb *= gl_FragColor.a;
#endif
}
`;


export const GHOST_HOLO_VERT = /* glsl */ `
varying vec3 vViewNormal;
varying vec3 vViewDir;
varying float vLocalY;
void main() {
  vLocalY = position.y;
  vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
  vec3 rawN = normalMatrix * normal;
  float nLen = length(rawN);
  vViewNormal = nLen > 1e-4 ? rawN / nLen : vec3(0.0, 1.0, 0.0);
  vec3 rawV = -mvPos.xyz;
  float vLen = length(rawV);
  vViewDir = (projectionMatrix[3][3] > 0.5) ? vec3(0.0, 0.0, 1.0) : (vLen > 1e-4 ? rawV / vLen : vec3(0.0, 0.0, 1.0));
  gl_Position = projectionMatrix * mvPos;
}
`;

export const GHOST_HOLO_FRAG = /* glsl */ `
uniform float uTime;
uniform vec3 uColor;
uniform float uOpacity;
varying vec3 vViewNormal;
varying vec3 vViewDir;
varying float vLocalY;
void main() {
  float nLen = length(vViewNormal);
  vec3 n = nLen > 1e-4 ? vViewNormal / nLen : vec3(0.0, 1.0, 0.0);
  if (!gl_FrontFacing) n = -n;
  float vLen = length(vViewDir);
  vec3 vd = vLen > 1e-4 ? vViewDir / vLen : vec3(0.0, 0.0, 1.0);
  float ndv = abs(dot(n, vd));
  // Tight grazing Fresnel rim so ortho side faces stay clean while silhouettes glow.
  float rim = smoothstep(0.42, 0.96, 1.0 - ndv);
  float scan = 0.74 + 0.26 * sin(vLocalY * 44.0 - uTime * 5.5);
  float fine = 0.88 + 0.12 * sin(vLocalY * 115.0 + uTime * 2.2);
  float baseFade = smoothstep(0.24, 0.40, vLocalY);
  float holo = (0.38 + 1.35 * rim) * scan * fine * baseFade;
  vec3 col = uColor * (0.95 + 0.85 * rim);
  float a = clamp(uOpacity * holo, 0.0, 0.92);
  if (a < 0.004) discard;
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export const HEAL_TETHER_VERT = /* glsl */ `
varying vec2 vUv;
varying vec3 vViewNormal;
varying vec3 vViewDir;
void main() {
  vUv = uv;
  vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
  vec3 rawN = normalMatrix * normal;
  float nLen = length(rawN);
  vViewNormal = nLen > 1e-4 ? rawN / nLen : vec3(0.0, 1.0, 0.0);
  vec3 rawV = -mvPos.xyz;
  float vLen = length(rawV);
  vViewDir = (projectionMatrix[3][3] > 0.5) ? vec3(0.0, 0.0, 1.0) : (vLen > 1e-4 ? rawV / vLen : vec3(0.0, 0.0, 1.0));
  gl_Position = projectionMatrix * mvPos;
}
`;

export const HEAL_TETHER_FRAG = /* glsl */ `
uniform float uTime;
uniform vec3 uColor;
varying vec2 vUv;
varying vec3 vViewNormal;
varying vec3 vViewDir;
void main() {
  float endFade = smoothstep(0.0, 0.14, vUv.y) * smoothstep(1.0, 0.86, vUv.y);
  float nLen = length(vViewNormal);
  vec3 n = nLen > 1e-4 ? vViewNormal / nLen : vec3(0.0, 1.0, 0.0);
  float vLen = length(vViewDir);
  vec3 vd = vLen > 1e-4 ? vViewDir / vLen : vec3(0.0, 0.0, 1.0);
  float ndv = abs(dot(n, vd));
  float theta = vUv.x * 6.2831853;
  float helix = (vUv.y * 5.0 - uTime * 2.2) * 6.2831853;
  float strandA = pow(max(0.5 + 0.5 * cos(theta + helix), 1e-4), 5.0);
  float strandB = pow(max(0.5 + 0.5 * cos(-theta + helix + 3.1415926), 1e-4), 5.0);
  float braid = clamp(strandA + strandB, 0.0, 1.0);
  float flow = fract(vUv.y * 3.5 - uTime * 2.1);
  float packet = smoothstep(0.0, 0.14, flow) * smoothstep(0.42, 0.16, flow);
  float core = pow(max(ndv, 1e-4), 3.5) * 0.24;
  float a = clamp(endFade * (core + braid * (0.34 + 0.30 * packet)) * (0.55 + 0.45 * ndv), 0.0, 0.58);
  if (a < 0.004) discard;
  gl_FragColor = vec4(uColor * (0.65 + 0.35 * packet), a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;


export const _col = new THREE.Color();
export const _bakeM4 = new THREE.Matrix4();
export const _bakeQ = new THREE.Quaternion();
export const _bakeE = new THREE.Euler();
export const _bakeP = new THREE.Vector3();
export const _bakeS = new THREE.Vector3();
export const _bakeCol = new THREE.Color();
export const _magDummy = new THREE.Object3D();
export function lin(hex, gain = 1) {
  _col.setHex(hex);
  return [_col.r * gain, _col.g * gain, _col.b * gain];
}
export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}
export function rnd(lo, hi) {
  return lo + Math.random() * (hi - lo);
}
export function hash01(n) {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return s - Math.floor(s);
}
export function soundVisualRadius(rawR) {
  const r = Math.max(0, Number(rawR) || 0);
  return clamp(1.6 + Math.log2(1 + r) * 1.15, 1.6, 5.6);
}
export function traceRoundedRect(g, x, y, w, h, r) {
  const rad = Math.min(r, w * 0.5, h * 0.5);
  g.beginPath();
  g.moveTo(x + rad, y);
  g.arcTo(x + w, y, x + w, y + h, rad);
  g.arcTo(x + w, y + h, x, y + h, rad);
  g.arcTo(x, y + h, x, y, rad);
  g.arcTo(x, y, x + w, y, rad);
  g.closePath();
}
export function hexCss(hex) {
  return `#${hex.toString(16).padStart(6, '0')}`;
}
export function createUnitCircleLineGeometry(segments) {
  const positions = new Float32Array(segments * 3);
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    positions[i * 3] = Math.cos(a);
    positions[i * 3 + 1] = 0;
    positions[i * 3 + 2] = Math.sin(a);
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  return geom;
}
export function createCornerBracketGeometry(halfSize, legLen) {
  const r = halfSize;
  const l = legLen;
  const positions = new Float32Array([
    -r, 0, -r, -r + l, 0, -r, -r, 0, -r, -r, 0, -r + l,
    r, 0, -r, r - l, 0, -r, r, 0, -r, r, 0, -r + l,
    -r, 0, r, -r + l, 0, r, -r, 0, r, -r, 0, r - l,
    r, 0, r, r - l, 0, r, r, 0, r, r, 0, r - l,
  ]);
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  return geom;
}

export function mergePropParts(parts, withColorGlow) {
  let nVerts = 0;
  let nIdx = 0;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    _bakeE.set(p.rx || 0, p.ry || 0, p.rz || 0);
    _bakeQ.setFromEuler(_bakeE);
    _bakeP.set(p.px || 0, p.py || 0, p.pz || 0);
    _bakeS.set(p.sx ?? 1, p.sy ?? 1, p.sz ?? 1);
    _bakeM4.compose(_bakeP, _bakeQ, _bakeS);
    p.g.applyMatrix4(_bakeM4);
    if (!p.g.attributes.normal) p.g.computeVertexNormals();
    nVerts += p.g.attributes.position.count;
    nIdx += p.g.index ? p.g.index.count : p.g.attributes.position.count;
  }
  const index = nVerts > 65535 ? new Uint32Array(nIdx) : new Uint16Array(nIdx);
  const pos = new Float32Array(nVerts * 3);
  const nor = new Float32Array(nVerts * 3);
  const col = withColorGlow ? new Float32Array(nVerts * 3) : null;
  const glow = withColorGlow ? new Float32Array(nVerts) : null;
  let vo = 0;
  let io = 0;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const g = p.g;
    const pa = g.attributes.position;
    const na = g.attributes.normal;
    let cr = 0;
    let cg = 0;
    let cb = 0;
    const gl = p.glow || 0;
    if (withColorGlow) {
      _bakeCol.setHex(p.hex ?? 0x9aa4b2);
      // Keep non-emissive linear vertex colors strictly < 0.74 for low-tier & bloom parity.
      const cap = gl > 0 ? 1.0 : 0.73;
      cr = Math.min(_bakeCol.r, cap);
      cg = Math.min(_bakeCol.g, cap);
      cb = Math.min(_bakeCol.b, cap);
    }
    for (let v = 0; v < pa.count; v++) {
      const k = (vo + v) * 3;
      pos[k] = pa.getX(v);
      pos[k + 1] = pa.getY(v);
      pos[k + 2] = pa.getZ(v);
      nor[k] = na.getX(v);
      nor[k + 1] = na.getY(v);
      nor[k + 2] = na.getZ(v);
      if (withColorGlow) {
        col[k] = cr;
        col[k + 1] = cg;
        col[k + 2] = cb;
        glow[vo + v] = gl;
      }
    }
    const ia = g.index;
    const cnt = ia ? ia.count : pa.count;
    for (let j = 0; j < cnt; j++) index[io + j] = vo + (ia ? ia.getX(j) : j);
    io += cnt;
    vo += pa.count;
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setIndex(new THREE.BufferAttribute(index, 1));
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  if (withColorGlow) {
    out.setAttribute('color', new THREE.BufferAttribute(col, 3));
    out.setAttribute('glow', new THREE.BufferAttribute(glow, 1));
  }
  out.computeBoundingSphere();
  return out;
}

// Sculpting helpers for high-detail tactical props (disposed cleanly by mergePropParts).
export function vfxChamferBox(w, h, d, bevel = 0.008, bevelSegs = 1) {
  const b = Math.min(bevel, w * 0.35, h * 0.35, d * 0.35);
  const iw = Math.max(0.001, w - b * 2);
  const ih = Math.max(0.001, h - b * 2);
  const id = Math.max(0.001, d - b * 2);
  const hw = iw * 0.5;
  const hh = ih * 0.5;
  const sh = new THREE.Shape();
  sh.moveTo(-hw, -hh); sh.lineTo(hw, -hh); sh.lineTo(hw, hh); sh.lineTo(-hw, hh); sh.closePath();
  const g = new THREE.ExtrudeGeometry(sh, { depth: id, bevelEnabled: true, bevelThickness: b, bevelSize: b, bevelSegments: bevelSegs, curveSegments: 1 });
  g.translate(0, 0, -id * 0.5);
  return g;
}
export function vfxExtrudeXY(pts, depth, bevel = 0.004, bevelSegs = 1) {
  const sh = new THREE.Shape();
  sh.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) sh.lineTo(pts[i][0], pts[i][1]);
  sh.closePath();
  const b = Math.min(bevel, depth * 0.35);
  const id = Math.max(0.001, depth - b * 2);
  const g = new THREE.ExtrudeGeometry(sh, { depth: id, bevelEnabled: b > 0, bevelThickness: b, bevelSize: b, bevelSegments: bevelSegs, curveSegments: 2 });
  g.translate(0, 0, -id * 0.5);
  return g;
}
export function vfxLatheY(profile, segs = 14) {
  return new THREE.LatheGeometry(profile.map((p) => new THREE.Vector2(Math.max(0, p[0]), p[1])), segs);
}

// Differentiated M84 flashbang / M18 smoke / M67 HE tactical canisters (1 draw call, < 1999 verts).

export function buildSpentMagGeometry() {
  // Neutral multiply base so spentMagInst instanceColor matches exact gun mag finishes (e.g. Blue HK416 tan 0x857252).
  return mergePropParts([
    { g: vfxExtrudeXY([[-0.056, -0.090], [0.056, -0.090], [0.064, 0.005], [0.090, 0.088], [-0.024, 0.096], [-0.050, 0.005]], 0.054, 0.006, 1), hex: 0xffffff, glow: 0, rx: Math.PI / 2 },
    { g: vfxChamferBox(0.100, 0.048, 0.026, 0.004), hex: 0xc0c6ce, glow: 0, px: -0.004, py: 0, pz: -0.094 },
    { g: vfxChamferBox(0.128, 0.062, 0.030, 0.005), hex: 0x7c7872, glow: 0, px: 0.033, py: 0, pz: 0.088, ry: -0.24 },
  ], true);
}

// Spent 12-gauge shotgun hull (smooth 10-seg, glow = 0).
export function buildShotgunHullGeometry() {
  return mergePropParts([
    { g: new THREE.CylinderGeometry(0.024, 0.024, 0.105, 10, 1, true), hex: 0xb5482f, glow: 0 },
    { g: new THREE.CylinderGeometry(0.026, 0.027, 0.036, 10), hex: 0xd4a437, glow: 0, py: -0.056 },
  ], true);
}

// Spent bottlenecked brass casing (5.56 / 7.62 / 9mm, smooth lathe, glow = 0, +Y axis).
export function buildBrassCasingGeometry() {
  return mergePropParts([
    { g: vfxLatheY([[0.0, -0.065], [0.025, -0.065], [0.025, -0.048], [0.021, -0.046], [0.023, 0.030], [0.015, 0.052], [0.014, 0.068], [0.0, 0.068]], 10), hex: 0xecc14d, glow: 0 },
    { g: new THREE.CylinderGeometry(0.024, 0.025, 0.018, 10, 1, true), hex: 0xc68e28, glow: 0, py: -0.056 },
  ], true);
}

// Splintered timber door-breach plank with beveled edge & iron hinge strap (glow = 0).

// Tactical weapon-drop floor cradle laid flat in XZ at y = 0 (104 tris: 4 outer arcs + 4 chevrons + inner pad ring).
export function buildDropCradleGeometry() {
  const arcSegs = 5;
  const innerSegs = 24;
  const nVerts = 4 * (arcSegs + 1) * 2 + 4 * 6 + innerSegs * 2; // 48 + 24 + 48 = 120
  const nTris = 4 * arcSegs * 2 + 4 * 4 + innerSegs * 2; // 40 + 16 + 48 = 104
  const pos = new Float32Array(nVerts * 3);
  const idx = new Uint16Array(nTris * 3);
  let vo = 0;
  let io = 0;
  const pushV = (x, z) => {
    const k = vo * 3;
    pos[k] = x;
    pos[k + 1] = 0;
    pos[k + 2] = z;
    return vo++;
  };
  const pushQuad = (a, b, c, d) => {
    idx[io++] = a; idx[io++] = b; idx[io++] = c;
    idx[io++] = a; idx[io++] = c; idx[io++] = d;
  };

  // 1. 4 segmented outer tactical arc bands (r = 0.56..0.64) centered at 45/135/225/315 deg.
  const halfArc = (31 * Math.PI) / 180;
  for (let q = 0; q < 4; q++) {
    const baseV = vo;
    const centerA = (q + 0.5) * Math.PI * 0.5;
    for (let s = 0; s <= arcSegs; s++) {
      const a = centerA - halfArc + (s / arcSegs) * halfArc * 2;
      const cs = Math.cos(a);
      const sn = Math.sin(a);
      pushV(cs * 0.56, sn * 0.56);
      pushV(cs * 0.64, sn * 0.64);
    }
    for (let s = 0; s < arcSegs; s++) {
      const v0 = baseV + s * 2;
      pushQuad(v0, v0 + 1, v0 + 3, v0 + 2);
    }
  }

  // 2. 4 protruding cardinal tick chevrons at 0/90/180/270 deg.
  for (let q = 0; q < 4; q++) {
    const a = q * Math.PI * 0.5;
    const ux = Math.cos(a);
    const uz = Math.sin(a);
    const tx = -uz;
    const tz = ux;
    const iC = pushV(ux * 0.635, uz * 0.635);
    const oC = pushV(ux * 0.725, uz * 0.725);
    const iL = pushV(ux * 0.555 - tx * 0.105, uz * 0.555 - tz * 0.105);
    const oL = pushV(ux * 0.635 - tx * 0.105, uz * 0.635 - tz * 0.105);
    const iR = pushV(ux * 0.555 + tx * 0.105, uz * 0.555 + tz * 0.105);
    const oR = pushV(ux * 0.635 + tx * 0.105, uz * 0.635 + tz * 0.105);
    pushQuad(iC, oC, oL, iL);
    pushQuad(iC, iR, oR, oC);
  }

  // 3. Thin inner pad ring (r = 0.34..0.38).
  const ringBase = vo;
  for (let s = 0; s < innerSegs; s++) {
    const a = (s / innerSegs) * Math.PI * 2;
    const cs = Math.cos(a);
    const sn = Math.sin(a);
    pushV(cs * 0.34, sn * 0.34);
    pushV(cs * 0.38, sn * 0.38);
  }
  for (let s = 0; s < innerSegs; s++) {
    const n = (s + 1) % innerSegs;
    const v0 = ringBase + s * 2;
    const v2 = ringBase + n * 2;
    pushQuad(v0, v0 + 1, v2 + 1, v2);
  }

  const geom = new THREE.BufferGeometry();
  geom.setIndex(new THREE.BufferAttribute(idx, 1));
  geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geom.computeBoundingSphere();
  return geom;
}

// Sculpted upright 3D holographic tactical operator silhouette.
export function buildGhostGeometry() {
  return mergePropParts([
    { g: vfxLatheY([[0.14, 0.30], [0.18, 0.48], [0.22, 0.78], [0.20, 0.96], [0.10, 1.01]], 16), py: 0, sx: 1.24, sz: 0.86 },
    { g: vfxChamferBox(0.36, 0.30, 0.30, 0.04, 2), py: 0.77 },
    { g: vfxChamferBox(0.14, 0.18, 0.18, 0.035, 2), px: -0.265, py: 0.89, rz: 0.26 },
    { g: vfxChamferBox(0.14, 0.18, 0.18, 0.035, 2), px: 0.265, py: 0.89, rz: -0.26 },
    { g: new THREE.CylinderGeometry(0.085, 0.115, 0.09, 14, 1, true), py: 1.02 },
    { g: new THREE.SphereGeometry(0.188, 16, 10), py: 1.24, sx: 0.98, sy: 1.04, sz: 1.02 },
    { g: new THREE.CylinderGeometry(0.196, 0.196, 0.056, 16, 1, true), py: 1.22 },
  ], false);
}
export function createWeaponTagTexture(label) {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 64;
  const g = c.getContext('2d');
  traceRoundedRect(g, 10, 10, 108, 44, 8);
  g.fillStyle = 'rgba(9, 12, 18, 0.92)';
  g.fill();
  g.strokeStyle = 'rgba(226, 232, 240, 0.85)';
  g.lineWidth = 2.5;
  g.stroke();
  g.fillStyle = '#f8fafc';
  g.font = '900 30px ui-monospace, "JetBrains Mono", Menlo, monospace';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(label, 64, 33);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  return tex;
}

// Deterministic hash in [0, 1) (never consumes Math.random).
export function bloodHash01(a, b, c) {
  let h = (Math.imul(Math.round(a * 37) | 0, 0x9e3779b1) ^ Math.imul(Math.round(b * 37) | 0, 0x85ebca6b) ^ Math.imul((c | 0) + 17, 0xc2b2ae35)) >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d) >>> 0;
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

export { PALETTE, SUN_DIR, HDR };
