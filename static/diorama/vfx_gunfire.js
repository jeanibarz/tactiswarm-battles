/**
 * Gunfire effects for owned tracers: muzzle flash cards, 1/60 s motion-blur bullet streak,
 * wavering vapour thread, drifting gun smoke, and directional surface impact jet/dust/grit.
 *
 * Uses five dedicated InstancedBufferGeometry pools (not THREE.InstancedMesh) so idle frames
 * draw nothing, uploads only dirty ranges, never allocates per shot or frame, and never calls
 * Math.random(). Its own clock (uGunTime) advances only by simPhysStep, so pause freezes it and
 * slow motion slows it. Every mesh starts with one expired dummy instance so WebGL compiles all
 * shaders on the first frame rather than on the first shot.
 */
import * as THREE from '../vendor/three.module.min.js';
import { FLOOR_Y, clamp } from './vfx_ballistics.js?v=4';

export const GUN_STRIDE = 16; // floats per instance: 4 x vec4
export const GUN_WIND_X = 0.22; // common drift shared by thread, smoke, and hanging dust (m/s)
export const GUN_WIND_Z = 0.09;
export const GUNFIRE_FOG_CLIP_M = 1.5; // fade-out reach when only the muzzle end is visible
export const GUNFIRE_FLASH_HOLD_S = 0.008; // hold flashes at full strength for the spawn frame only (decays on frame 2 at 60 Hz)
export const GUNFIRE_STREAK_POST_FLIGHT_S = 0.024; // never outlive flight by >0.03 s
export const GUNFIRE_SMOKE_START_M = 0.15; // keep gun smoke forward of the muzzle, off the soldier

export const GUNFIRE_POOLS = Object.freeze({
  low: Object.freeze({ flash: 48, streak: 48, thread: 64, smoke: 96, impact: 96 }),
  high: Object.freeze({ flash: 256, streak: 128, thread: 192, smoke: 384, impact: 768 }),
});

// Single source of truth for per-weapon sizes, lives, screen-px floors, peak linear intensity,
// lights, smoke counts, and impact baselines.
export const GUNFIRE_SPECS = Object.freeze({
  0: Object.freeze({ // 12-ga shotgun (170 m/s -> 1/60 s ~2.83 m, floor 3.0 m)
    flashLenMin: 0.65, flashLenMax: 0.95, flashWMin: 0.34, flashWMax: 0.48,
    flashLifeMin: 0.032, flashLifeMax: 0.038, flashPeak: 7.0, flashMinPx: 18,
    floorDiam: 1.32, floorAlpha: 0.16, lightIntensity: 13.5, lightDist: 4.0, lightLife: 0.033,
    streakLen: 3.00, streakWidth: 0.030,
    threadWidth: 0.05, threadEndWidth: 0.16, threadLife: 0.38, threadAlpha: 0.17,
    smokeCount: 4, smokeCountLow: 1, smokeLife: 2.4, smokeAlpha: 0.30,
    impactScale: 0.92,
  }),
  1: Object.freeze({ // 5.56 carbine (210 m/s -> 1/60 s = 3.5 m; flash hider dims 1 in 5 shots)
    flashLenMin: 0.45, flashLenMax: 0.60, flashWMin: 0.20, flashWMax: 0.24,
    flashLifeMin: 0.028, flashLifeMax: 0.034, flashPeak: 6.6, flashMinPx: 14,
    dullLenMin: 0.22, dullLenMax: 0.32, dullWMin: 0.11, dullWMax: 0.15,
    dullLifeMin: 0.022, dullLifeMax: 0.028, dullPeak: 1.8, dullMinPx: 7,
    floorDiam: 1.04, floorAlpha: 0.12, lightIntensity: 9.5, lightDist: 3.8, lightLife: 0.033,
    streakLen: 3.50, streakWidth: 0.034,
    threadWidth: 0.05, threadEndWidth: 0.16, threadLife: 0.40, threadAlpha: 0.34,
    smokeCount: 3, smokeCountLow: 1, smokeLife: 2.1, smokeAlpha: 0.30,
    impactScale: 1.0,
  }),
  2: Object.freeze({ // suppressed DMR (260 m/s -> 1/60 s ~4.33 m)
    flashLenMin: 0.16, flashLenMax: 0.24, flashWMin: 0.08, flashWMax: 0.12,
    flashLifeMin: 0.020, flashLifeMax: 0.026, flashPeak: 2.2, flashMinPx: 6,
    floorDiam: 0, floorAlpha: 0, lightIntensity: 0, lightDist: 0, lightLife: 0,
    streakLen: 4.30, streakWidth: 0.038,
    threadWidth: 0.05, threadEndWidth: 0.16, threadLife: 0.44, threadAlpha: 0.34,
    smokeCount: 2, smokeCountLow: 1, smokeLife: 1.8, smokeAlpha: 0.26,
    impactScale: 1.20,
  }),
  3: Object.freeze({ // 9 mm pistol (190 m/s -> 1/60 s ~3.17 m)
    flashLenMin: 0.22, flashLenMax: 0.34, flashWMin: 0.12, flashWMax: 0.17,
    flashLifeMin: 0.024, flashLifeMax: 0.030, flashPeak: 5.2, flashMinPx: 9,
    floorDiam: 0, floorAlpha: 0, lightIntensity: 0, lightDist: 0, lightLife: 0,
    streakLen: 3.20, streakWidth: 0.028,
    threadWidth: 0.05, threadEndWidth: 0.16, threadLife: 0.30, threadAlpha: 0.32,
    smokeCount: 2, smokeCountLow: 1, smokeLife: 1.4, smokeAlpha: 0.22,
    impactScale: 0.72,
  }),
});

export const GUNFIRE_IMPACT_BASE = Object.freeze({
  jetLenMin: 1.1,
  jetLenMax: 1.5,
  jetEndWidth: 0.35,
  jetAlpha: 0.80,
  jetHoldSec: 0.05,
  jetLife: 0.22,
  dustMin: 0.5,
  dustMax: 1.1,
  dustAlpha: 0.40,
  dustLife: 1.2,
  gritMinCount: 8,
  gritMaxCount: 12,
  gritSizeMin: 0.03,
  gritSizeMax: 0.06,
  gritDistMin: 1.0,
  gritDistMax: 2.5,
  gritGroundSec: 1.5,
});

// Linear dust, dark grit and pale grit palettes by surface name.
// Wood aspect (>1.7) encodes thin splinters 0.05-0.11 m long; others stay 0.03-0.06 m chips.
const SURFACES = Object.freeze({
  concrete: { dust: [0.46, 0.46, 0.44], dark: [0.09, 0.09, 0.10], pale: [0.60, 0.59, 0.56], aspect: 1.25, gritN: 10 },
  wood: { dust: [0.48, 0.37, 0.24], dark: [0.16, 0.10, 0.06], pale: [0.62, 0.46, 0.29], aspect: 1.80, gritN: 9 },
  jersey: { dust: [0.43, 0.44, 0.46], dark: [0.08, 0.08, 0.09], pale: [0.54, 0.55, 0.56], aspect: 1.35, gritN: 11 },
  crate: { dust: [0.28, 0.31, 0.25], dark: [0.07, 0.08, 0.06], pale: [0.34, 0.37, 0.29], aspect: 1.60, gritN: 8 },
});

const GLSL_VNOISE = /* glsl */ `
float gHash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float gVnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(gHash21(i), gHash21(i + vec2(1.0, 0.0)), u.x),
    mix(gHash21(i + vec2(0.0, 1.0)), gHash21(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}
`;

/** Deterministic 32-bit hash mix (zero Math.random). */
export function mixSeed(tick, owner, weapon, subIdx = 0) {
  let h = (
    Math.imul((tick | 0) + 17, 0x9e3779b1) ^
    Math.imul((owner | 0) + 3, 0x85ebca6b) ^
    Math.imul((weapon | 0) + 11, 0xc2b2ae35) ^
    Math.imul((subIdx | 0) + 29, 0x27d4eb2f)
  ) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

export function seedTo01(seed) {
  return (seed >>> 0) / 4294967296;
}

function hashNext(s) {
  let h = Math.imul((s ^ 0x6d2b79f5) >>> 0, 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

/** Shared carbine flash-hider cadence: roughly one in five shots is dimmed. */
export function isDullCarbineShot(weapon, tick, owner) {
  if (weapon !== 1) return false;
  return (mixSeed(tick, owner, 1, 91) % 5) === 0;
}

// ---------------------------------------------------------------- Shaders

const FLASH_VERT = /* glsl */ `
uniform float uGunTime;
uniform float uPx;
attribute vec4 gA; // xyz origin, w birth time
attribute vec4 gB; // xyz bore/vent direction, w life
attribute vec4 gC; // length (floor: diam), width (floor: alpha), roll rad, part (0 jet card, 1 floor light)
attribute vec4 gD; // seed, peak linear intensity, signed minPx (sign = flipY, abs = screen px floor), skew
varying vec2 vUv;
varying vec4 vInfo; // t, seed, peak, part
varying vec4 vShape; // flipY, skew, floorAlpha, life
varying vec3 vW;
void main() {
  float age = uGunTime - gA.w;
  float life = gB.w;
  if (age < 0.0 || age >= life) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  vec2 q = position.xy;
  vec3 wp;
  float flipY = gD.z >= 0.0 ? 1.0 : -1.0;
  if (gC.w > 0.5) {
    wp = gA.xyz + vec3(q.x * gC.x, 0.0, q.y * gC.x);
  } else {
    float dl = length(gB.xyz);
    vec3 dir = dl > 1e-4 ? gB.xyz / dl : vec3(1.0, 0.0, 0.0);
    vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
    // Scale up only at far zoom so the flash stays readable in screen px without enlarging close-ups.
    float minLenPx = abs(gD.z);
    float proj = max(length(vec2(dot(dir, camR), dot(dir, camU))), 0.55);
    float minWorldLen = minLenPx > 0.0 ? (minLenPx * 1.08 * uPx) / proj : 0.0;
    float sc = max(1.0, minWorldLen / max(gC.x, 1e-4));
    float effLen = gC.x * sc * 1.28;
    float effW = gC.y * sc * 1.45;
    vec3 refUp = abs(dir.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
    vec3 cr = cross(dir, refUp);
    float crLen = length(cr);
    vec3 right = crLen > 1e-4 ? cr / crLen : vec3(0.0, 0.0, 1.0);
    vec3 up = cross(right, dir);
    float cs = cos(gC.z);
    float sn = sin(gC.z);
    vec3 side = right * cs + up * sn;
    // Pad all four quad sides so ragged tongues never touch a card border; u = 0.12 sits at the muzzle tip.
    float along = (q.x + 0.5) * effLen - 0.12 * effLen;
    wp = gA.xyz + dir * along + side * (q.y * effW);
  }
  vUv = q;
  vInfo = vec4(age / life, gD.x, gD.y, gC.w);
  vShape = vec4(flipY, gD.w, gC.y, life);
  vW = wp;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;

const FLASH_FRAG = /* glsl */ `
uniform vec2 uArena;
varying vec2 vUv;
varying vec4 vInfo;
varying vec4 vShape;
varying vec3 vW;
${GLSL_VNOISE}
void main() {
  float t = vInfo.x;
  float seed = vInfo.y;
  float peak = vInfo.z;
  float life = max(vShape.w, 1e-4);
  float age = t * life;
  float holdEnd = ${GUNFIRE_FLASH_HOLD_S};
  float decayT = clamp((age - holdEnd) / max(life - holdEnd, 1e-4), 0.0, 1.0);
  if (vInfo.w > 0.5) {
    if (vW.x < 0.0 || vW.z < 0.0 || vW.x > uArena.x || vW.z > uArena.y) discard;
    float r = length(vUv) * 2.0;
    float disc = exp(-r * r * 7.2) * smoothstep(1.0, 0.22, r);
    float fade = pow(max(1.0 - decayT, 1e-4), 2.4);
    float a = disc * fade * vShape.z;
    if (a < 0.004) discard;
    vec3 col = vec3(1.15, 0.56, 0.16) * peak * a;
    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    return;
  }
  // Fade strictly to zero well inside all four quad borders so no straight edge or corner can ever show.
  float u = vUv.x + 0.5;
  float borderU = smoothstep(0.06, 0.15, u) * smoothstep(0.94, 0.80, u);
  float borderV = smoothstep(0.84, 0.56, abs(vUv.y) * 2.0);
  float borderFade = borderU * borderV;
  if (borderFade < 0.002) discard;

  float ux = (u - 0.12) / 0.76;
  float vy = (vUv.y * 2.0) * vShape.x + vShape.y * ux * (1.0 - ux);
  float h0 = gHash21(vec2(seed * 13.7, 1.3));
  float h1 = gHash21(vec2(seed * 29.1, 4.7));
  float h2 = gHash21(vec2(seed * 41.3, 9.1));
  float h3 = gHash21(vec2(seed * 53.9, 2.9));
  float h4 = gHash21(vec2(seed * 67.1, 6.3));
  float h5 = gHash21(vec2(seed * 31.7, 13.3));
  vec2 p = vec2(ux * 3.4 - t * 2.2 + seed * 17.3, vy * 3.0 - seed * 11.7);
  float n1 = gVnoise(p);
#ifdef LOW_TIER
  float n2 = n1;
  float n3 = n1;
  float turb = n1;
  float uf = ux + (n1 - 0.5) * 0.16 * (0.25 + 0.95 * max(ux, 0.0));
  float vf = vy + (n1 - 0.5) * 0.24 * (0.30 + 0.95 * max(ux, 0.0));
#else
  vec2 warp = vec2(n1 - 0.5, gVnoise(p.yx + vec2(4.1, 2.7)) - 0.5);
  float n2 = gVnoise(p * 2.3 + warp * 1.65);
  float n3 = gVnoise(p * 4.7 - warp * 1.15);
  float turb = n1 * 0.42 + n2 * 0.36 + n3 * 0.22;
  float uf = ux + (turb - 0.5) * 0.26 * (0.25 + 0.95 * max(ux, 0.0));
  float vf = vy + ((n2 - 0.5) * 0.30 + (n1 - 0.5) * 0.16) * (0.30 + 0.95 * max(ux, 0.0));
#endif
  // Two or three torn tongues of unequal length separated by dark gaps (no clean arrow, no periodic star).
  float sideSign = h3 > 0.5 ? 1.0 : -1.0;
  float ang0 = (h0 - 0.5) * 0.22;
  float curve0 = (h1 - 0.5) * 0.26;
  float len0 = 0.70 + h2 * 0.26;
  float wid0 = (0.11 + 0.09 * smoothstep(0.0, 0.24, ux) * (1.0 - 0.55 * ux)) * (0.65 + 0.75 * turb);
  float t0 = smoothstep(1.0, 0.16, abs(vf - (ux * ang0 + ux * ux * curve0)) / max(wid0, 0.03))
    * smoothstep(-0.04, 0.05, uf) * smoothstep(len0 + (n1 - 0.5) * 0.14, len0 * 0.16, uf);

  float ang1 = sideSign * (0.58 + h0 * 0.36);
  float len1 = 0.38 + h1 * 0.34;
  float wid1 = (0.08 + 0.06 * (1.0 - 0.45 * ux)) * (0.62 + 0.80 * n2);
  float t1 = smoothstep(1.0, 0.18, abs(vf - ux * ang1) / max(wid1, 0.03))
    * smoothstep(-0.02, 0.06, uf) * smoothstep(len1 + (n2 - 0.5) * 0.12, len1 * 0.18, uf);

  float hasT2 = step(0.30, h4);
  float ang2 = -sideSign * (0.62 + h2 * 0.36);
  float len2 = 0.26 + h3 * 0.32;
  float wid2 = (0.07 + 0.06 * (1.0 - 0.50 * ux)) * (0.60 + 0.80 * n3);
  float t2 = hasT2 * smoothstep(1.0, 0.18, abs(vf - ux * ang2) / max(wid2, 0.03))
    * smoothstep(-0.02, 0.06, uf) * smoothstep(len2 + (n1 - 0.5) * 0.12, len2 * 0.18, uf);

  // max() keeps torn gaps open between tongues instead of merging them into a spearhead.
  float rawFlame = max(t0, max(t1, t2));
  float flame = smoothstep(0.18 + 0.26 * max(ux, 0.0) + 0.26 * decayT, 0.78, rawFlame + (turb - 0.46) * 0.58);

  // Detached lick of flame on ~55% of shots, placed safely inside the card border fade.
  float hasLick = step(0.45, h5);
  vec2 lickC = vec2(0.56 + 0.22 * h2, sideSign * (0.34 + 0.22 * h3));
  vec2 lv = vec2((uf - lickC.x) / 0.11, (vf - lickC.y) / 0.10);
  float lick = hasLick * smoothstep(1.0, 0.15, length(lv) + (0.48 - turb) * 0.42);

  float throat = exp(-max(uf, 0.0) * 6.5) * smoothstep(-0.08, 0.02, uf) * exp(-vf * vf * 18.0);
  // Full strength on the spawn frame, then crisp drop-off so flashes never linger into a fireball.
  float lifeFade = pow(max(1.0 - decayT, 1e-4), 2.2);
  float body = max(flame, lick * 0.90);
  float a = min((body * 0.90 + throat * 0.95) * borderFade * lifeFade, 1.0);
  if (a < 0.004) discard;
  float lickBias = lick * (1.0 - flame) * 0.35;
  float heat = clamp((1.0 - max(ux, 0.0) * 0.90) * (1.0 - decayT * 0.35) * (0.62 + 0.38 * body) + throat * 0.55 + (turb - 0.5) * 0.26 - lickBias, 0.0, 1.0);
  vec3 col = mix(vec3(0.78, 0.16, 0.02), vec3(1.0, 0.46, 0.09), smoothstep(0.0, 0.38, heat));
  col = mix(col, vec3(1.0, 0.74, 0.28), smoothstep(0.36, 0.70, heat));
  col = mix(col, vec3(1.0, 0.95, 0.80), smoothstep(0.70, 1.0, heat));
  vec3 pCol = col * peak * a;
  #if defined( TONE_MAPPING )
  float pMax = max(pCol.r, max(pCol.g, pCol.b));
  if (pMax > 1.8) {
    float comp = (1.8 + (pMax - 1.8) / (1.0 + (pMax - 1.8) * 0.45)) / max(pMax, 1e-4);
    pCol *= comp;
  }
  #endif
  gl_FragColor = vec4(pCol, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const STREAK_VERT = /* glsl */ `
uniform float uGunTime;
uniform float uPx;
attribute vec4 gA; // xyz start, w birth time
attribute vec4 gB; // xyz vector to end, w life
attribute vec4 gC; // rgb linear team tail colour, w head half-width
attribute vec4 gD; // travel, streak length (1/60 s distance), visFlags (1 = muzzle-only clip), drag intensity
varying vec2 vUv;
varying vec4 vCol;
varying vec4 vInfo; // s along seg, L, s1 - s0, unclamped headS
varying vec4 vMeta; // travel, streakLen, visFlags, intensity
varying vec2 vWidth; // base half-width, padded quad half-width
void main() {
  float age = uGunTime - gA.w;
  float life = gB.w;
  if (age < 0.0 || age >= life) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  vec3 V = gB.xyz;
  float L = length(V);
  vec3 dir = L > 1e-4 ? V / L : vec3(1.0, 0.0, 0.0);
  float travel = max(gD.x, 1e-3);
  float speed = L / travel;
  // Short shutter lead keeps the streak emerging from the bore on frame 1 (age == 0).
  float lead = min(0.010, travel * 0.35);
  float headS = (age + lead) * speed;
  float s0 = max(0.0, headS - gD.y);
  float s1 = min(L, headS);
  if (s1 <= s0 + 0.01) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  vec3 camF = vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
  vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  vec3 cr = cross(dir, camF);
  float crLen = length(cr);
  vec3 side = crLen > 1e-4 ? cr / crLen : camU;
  // Pad quad half-width so the 2.0 px head never clips against the quad sides.
  float quadHalf = max(gC.w * 1.4, 2.2 * uPx);
  float s = mix(s0, s1, position.x + 0.5);
  vec3 wp = gA.xyz + dir * s + side * (position.y * 2.0 * quadHalf);
  vUv = position.xy;
  vCol = vec4(gC.rgb, age / life);
  vInfo = vec4(s, L, s1 - s0, headS);
  vMeta = gD;
  vWidth = vec2(gC.w, quadHalf);
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;

const STREAK_FRAG = /* glsl */ `
uniform float uPx;
varying vec2 vUv;
varying vec4 vCol;
varying vec4 vInfo;
varying vec4 vMeta;
varying vec2 vWidth;
void main() {
  float s = vInfo.x;
  float L = max(vInfo.y, 1e-3);
  float segLen = max(vInfo.z, 0.05);
  float distFromHead = max(0.0, vInfo.w - s);
  float tailFrac = clamp(distFromHead / max(vMeta.y, 0.05), 0.0, 1.0);
  // Thin cream-white head (0.5 m); team colour appears only in the tapering tail behind it.
  float headZone = 1.0 - smoothstep(0.12, 0.50, distFromHead);
  float baseW = vWidth.x;
  float quadHalf = max(vWidth.y, 1e-4);
  float dAcross = abs(vUv.y) * 2.0 * quadHalf;
  float headVisHalf = max(baseW * 0.68, 1.0 * uPx);
  float bodyWorldHalf = mix(baseW * 0.52, baseW * 0.14, pow(max(tailFrac, 1e-4), 0.78));
  float bodyVisHalf = max(bodyWorldHalf, mix(0.85, 0.35, tailFrac) * uPx);
  float visHalf = mix(bodyVisHalf, headVisHalf, headZone);
  // Rounded soft capsule nose instead of a flat cut at the front edge of the streak.
  float noseLen = min(clamp(headVisHalf * 2.4, 0.12, 0.24), max(segLen * 0.38, 0.04));
  float ny = dAcross / max(visHalf, 1e-4);
  float nx = distFromHead < noseLen ? (noseLen - distFromHead) / max(noseLen, 1e-4) : 0.0;
  float capD = length(vec2(nx, ny));
  float prof = exp(-capD * capD * 0.72) * smoothstep(1.0, 0.62, abs(vUv.y) * 2.0) * smoothstep(1.0, 0.18, nx);
  float tailFade = pow(max(1.0 - tailFrac, 1e-4), 1.35);
  // Give the muzzle flash a clear pocket so shotgun pellet streaks never bury the blast.
  float nearMuzzle = smoothstep(0.0, min(0.32, L * 0.25), s);
  float endFade = vMeta.z > 0.5 ? smoothstep(L, L * 0.25, s) : smoothstep(L, max(L - 0.12, 0.0), s);
  float energy = sqrt(max(vMeta.w, 1e-4));
  float a = prof * mix(tailFade, 1.0, headZone) * nearMuzzle * endFade * energy;
  if (a < 0.004) discard;
  float maxC = max(vCol.r, max(vCol.g, vCol.b));
  vec3 teamNorm = maxC > 1e-4 ? vCol.rgb / maxC : vec3(1.0);
  float rawSat = 1.0 - min(teamNorm.r, min(teamNorm.g, teamNorm.b));
  // Pure vivid hue in the thin tail (~90% linear sat, ~1.10 peak) so additive streaks stay readable over warm cobbles without blooming into lasers.
  vec3 teamTail = clamp(mix(vec3(1.0), teamNorm, 0.90 / max(rawSat, 1e-4)), 0.0, 1.0) * 1.10;
  vec3 headCol = vec3(3.1, 2.8, 2.2);
  vec3 col = mix(teamTail, headCol, headZone) * energy;
  gl_FragColor = vec4(col * a, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const THREAD_VERT = /* glsl */ `
uniform float uGunTime;
uniform float uPx;
attribute vec4 gA; // xyz start, w birth time
attribute vec4 gB; // xyz vector to end, w life
attribute vec4 gC; // rgb linear team colour, w base width (0.05 -> 0.16 m)
attribute vec4 gD; // travel, seed, visFlags (1 = muzzle-only clip), alphaScale
varying vec2 vUv;
varying vec4 vCol;
varying vec4 vInfo; // u along seg, L, age, life
varying vec4 vMeta; // travel, seed, visFlags, alphaScale
void main() {
  float age = uGunTime - gA.w;
  float life = gB.w;
  if (age < 0.0 || age >= life) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float t = age / life;
  vec3 V = gB.xyz;
  float L = length(V);
  vec3 dir = L > 1e-4 ? V / L : vec3(1.0, 0.0, 0.0);
  vec3 camF = vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
  vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 cr = cross(dir, camF);
  float crLen = length(cr);
  vec3 side = crLen > 1e-4 ? cr / crLen : camU;
  // Orient +vUv.y screen-up so the darker lower edge always sits beneath the bright vapour core.
  if (abs(dot(side, camU)) >= 0.1) {
    if (dot(side, camU) < 0.0) side = -side;
  } else if (dot(side, camR) < 0.0) {
    side = -side;
  }
  float u = position.x + 0.5;
  float rawW = gC.w * (1.0 + 2.2 * t);
  // Keep the vapour thread at least 1.6 px wide at tactical zoom.
  float w = max(rawW, 1.6 * uPx);
  vec3 center = gA.xyz + dir * (u * L);
#ifndef LOW_TIER
  float driftAge = max(age - u * gD.x, 0.0);
  float pin = smoothstep(0.0, 0.08, u);
  float waveAmp = sqrt(max(driftAge + 0.02, 0.0) / 0.14);
  float waveEnv = 0.55 + 0.45 * smoothstep(0.02, 0.12, driftAge);
  float wave = (sin(u * 15.0 + gD.y * 6.2831 + driftAge * 5.0) * 0.11
              + sin(u * 29.0 - gD.y * 9.7 + driftAge * 3.2) * 0.052) * waveEnv * waveAmp;
  center += (side * wave + vec3(${GUN_WIND_X}, 0.10, ${GUN_WIND_Z}) * driftAge) * pin;
#endif
  vec3 wp = center + side * (position.y * 2.0 * w);
  vUv = position.xy;
  vCol = vec4(gC.rgb, t);
  vInfo = vec4(u, L, age, life);
  vMeta = gD;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;

const THREAD_FRAG = /* glsl */ `
varying vec2 vUv;
varying vec4 vCol;
varying vec4 vInfo;
varying vec4 vMeta;
${GLSL_VNOISE}
void main() {
  float u = vInfo.x;
  float L = max(vInfo.y, 1e-3);
  float age = vInfo.z;
  float t = vCol.w;
  float s = u * L;
  float travel = max(vMeta.x, 1e-3);
  float lead = min(0.010, travel * 0.35);
  // Invisible ahead of and right behind the round so it appears only as the round passes.
  float headDist = ((age + lead) / travel) * L;
  float behind = smoothstep(-0.04, 0.42, headDist - s);
  float nearMuzzle = smoothstep(0.0, min(0.24, L * 0.25), s);
  float endFade = vMeta.z > 0.5 ? smoothstep(L, L * 0.25, s) : smoothstep(L, max(L - 0.16, 0.0), s);
#ifdef LOW_TIER
  float breakup = 1.0;
  float lumaVar = 1.0;
  float wMod = 1.0;
#else
  float driftAge = max(age - u * travel, 0.0);
  float n1 = gVnoise(vec2(s * 0.95 + vMeta.y * 19.3 - driftAge * 0.7, vUv.y * 1.1 + vMeta.y * 7.1));
  float n2 = gVnoise(vec2(s * 2.35 - vMeta.y * 11.7 + driftAge * 0.5, vUv.y * 1.8));
  float cell = n1 * 0.64 + n2 * 0.36;
  // Gentle density variation from early flight, breaking visibly into fragments after 0.12 s.
  float earlyRamp = smoothstep(0.02, 0.10, age);
  float varDen = mix(1.0, mix(0.45, 1.05, smoothstep(0.20, 0.78, cell)), earlyRamp);
  float lumaVar = mix(1.0, mix(0.65, 1.12, smoothstep(0.20, 0.80, n1 * 0.55 + n2 * 0.45)), earlyRamp);
  float wMod = mix(1.0, clamp(0.68 + 0.64 * n1, 0.60, 1.08), earlyRamp);
  float gapCut = smoothstep(0.22 + 0.46 * t, 0.46 + 0.38 * t, cell);
  float breakup = varDen * mix(1.0, gapCut, smoothstep(0.10, 0.18, age));
#endif
  float yN = vUv.y * 2.0;
  float edgeY = smoothstep(1.0, 0.72, abs(yN));
  float upperProf = exp(-pow(max(abs(yN - 0.14) / (0.50 * wMod), 1e-4), 2.0)) * edgeY;
  float lowerProf = exp(-pow(max(abs(yN + 0.36) / (0.34 * wMod), 1e-4), 2.0)) * (1.0 - upperProf * 0.72) * edgeY;
  float envAlpha = breakup * behind * nearMuzzle * endFade * pow(max(1.0 - t, 1e-4), 1.30) * vMeta.w;
  float aHi = upperProf * envAlpha;
  float aLo = lowerProf * envAlpha * 0.48;
  float a = min(aHi + aLo, 0.34);
  if (a < 0.004) discard;
  // Team tint in the trail (~62% at birth), stripped to neutral grey-blue air by 0.14 s.
  float maxC = max(vCol.r, max(vCol.g, vCol.b));
  vec3 teamNorm = maxC > 1e-4 ? vCol.rgb / maxC : vec3(1.0);
  float rawSat = 1.0 - min(teamNorm.r, min(teamNorm.g, teamNorm.b));
  vec3 neutral = vec3(0.60, 0.64, 0.70);
  vec3 tinted = vec3(0.68) * clamp(mix(vec3(1.0), teamNorm, 0.62 / max(rawSat, 1e-4)), 0.0, 1.0);
  float teamFade = 1.0 - smoothstep(0.03, 0.14, age);
  vec3 hiCol = mix(neutral, tinted, teamFade) * lumaVar;
  vec3 loCol = vec3(0.06, 0.07, 0.09);
  vec3 col = (hiCol * aHi + loCol * aLo) / max(aHi + aLo, 1e-4);
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.rgb *= gl_FragColor.a;
}
`;

const GUN_SMOKE_VERT = /* glsl */ `
uniform float uGunTime;
attribute vec4 gA; // xyz spawn (>=0.15 m ahead of muzzle), w birth time
attribute vec4 gB; // xyz bore direction, w life
attribute vec4 gC; // len0, len1, w0, w1
attribute vec4 gD; // speed, drag, seed, alpha
varying vec2 vUv;
varying vec3 vInfo; // t, seed, alpha
varying vec3 vW;
void main() {
  float age = uGunTime - gA.w;
  float life = gB.w;
  if (age < 0.0 || age >= life) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float t = age / life;
  float k = max(gD.y, 0.01);
  float f = (1.0 - exp(-k * age)) / k;
  float dl = length(gB.xyz);
  vec3 dir = dl > 1e-4 ? gB.xyz / dl : vec3(1.0, 0.0, 0.0);
  float grow = 1.0 - (1.0 - t) * (1.0 - t);
  float len = mix(gC.x, gC.y, grow);
  float wid = mix(gC.z, gC.w, grow);
  // Shift the wisp centre forward along the bore so its tail never covers the shooter's torso.
  vec3 c = gA.xyz + dir * (gD.x * f + len * 0.35) + vec3(${GUN_WIND_X}, 0.16, ${GUN_WIND_Z}) * age;
  vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  vec3 camF = vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
  vec2 d2 = vec2(dot(dir, camR), dot(dir, camU));
  float d2Len = length(d2);
  d2 = d2Len > 1e-4 ? d2 / d2Len : vec2(cos(gD.z * 6.2831), sin(gD.z * 6.2831));
  vec2 q = position.xy * vec2(len, wid);
  vec2 r = vec2(q.x * d2.x - q.y * d2.y, q.x * d2.y + q.y * d2.x);
  vec3 wp = c + camR * r.x + camU * r.y;
  vUv = position.xy;
  vInfo = vec3(t, gD.z, gD.w);
  vW = wp;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  // Keep depth push tight (<=0.08 m) so gun smoke never pokes through walls or low cover.
  vec3 depthAt = c + camF * min(wid * 0.25, 0.08);
  vec4 dp = projectionMatrix * viewMatrix * vec4(depthAt, 1.0);
  gl_Position.z = (dp.z / max(dp.w, 1e-4)) * gl_Position.w;
}
`;

const GUN_SMOKE_FRAG = /* glsl */ `
uniform vec3 uKeyCol;
uniform vec3 uSkyCol;
varying vec2 vUv;
varying vec3 vInfo;
varying vec3 vW;
${GLSL_VNOISE}
void main() {
  float t = vInfo.x;
  float seed = vInfo.y;
  vec2 p = vec2(vUv.x * 2.0, vUv.y * 2.0);
  float r = length(p);
  if (r > 1.0) discard;
  vec2 np = vec2(vUv.x * 2.6 + seed * 19.3 - t * 0.65, vUv.y * 1.9 - seed * 7.1);
#ifdef LOW_TIER
  float n = gVnoise(np);
#else
  float n1 = gVnoise(np);
  float curl = (n1 - 0.5) * 0.55;
  float n2 = gVnoise(np * 2.1 + vec2(curl, -curl * 1.2 + t * 0.5));
  float n = n1 * 0.58 + n2 * 0.42;
#endif
  float wisp = smoothstep(0.06 + 0.28 * t, 0.78, (1.0 - r * r) * 0.96 + (n - 0.44) * 0.90);
  float edge = smoothstep(1.0, 0.30, r) * smoothstep(0.0, 0.14, vW.y);
  float env = smoothstep(0.0, 0.04, t) * pow(max(1.0 - t, 1e-4), 1.10);
  float a = min(wisp * edge * env * vInfo.z, 0.30);
  if (a < 0.004) discard;
  vec3 col = vec3(0.42, 0.46, 0.52) * (uKeyCol * 0.72 + uSkyCol * 0.48) * (0.85 + 0.30 * n);
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.rgb *= gl_FragColor.a;
}
`;

const GUN_IMPACT_VERT = /* glsl */ `
uniform float uGunTime;
uniform float uPx;
attribute vec4 gA; // xyz origin, w birth time
attribute vec4 gB; // xyz velocity or jet dir, w life
attribute vec4 gC; // rgb linear colour, w alpha
attribute vec4 gD; // s0 (jet len / dust s0 / grit size), s1 (jet tip w / dust s1 / grit aspect), mode (0 jet, 1 dust, 2 grit), seed
varying vec2 vUv;
varying vec4 vCol;
varying vec3 vInfo; // t, mode, seed
varying float vAir;
varying vec3 vW;
varying float vAng;
void main() {
  float age = uGunTime - gA.w;
  float life = gB.w;
  if (age < 0.0 || age >= life) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float t = age / life;
  int mode = int(gD.z + 0.5);
  vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  vec3 camF = vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
  vec2 q = position.xy;
  vec3 wp = gA.xyz;
  float air = 1.0;
  float flatDepth = 0.0;
  float ang = 0.0;
  vec3 depthAt = gA.xyz;

  if (mode == 0) {
    float dl = length(gB.xyz);
    vec3 dir = dl > 1e-4 ? gB.xyz / dl : vec3(0.0, 1.0, 0.0);
    vec3 cr = cross(dir, camF);
    float crLen = length(cr);
    vec3 side = crLen > 1e-4 ? cr / crLen : camR;
    // Start partly extended so frame 1 shows a strong jet instead of a zero-length sliver.
    float reach = 0.38 + 0.62 * (1.0 - exp(-age / 0.018));
    float u = q.x + 0.5;
    float coneW = mix(0.055, gD.y * 0.55, u) * (0.72 + 0.28 * reach);
    wp = gA.xyz + dir * (u * gD.x * reach) + side * (q.y * 2.0 * coneW);
  } else if (mode == 1) {
    float f = (1.0 - exp(-2.2 * age)) / 2.2;
    vec3 c = gA.xyz + gB.xyz * f + vec3(${GUN_WIND_X}, 0.14, ${GUN_WIND_Z}) * age;
    float grow = 1.0 - (1.0 - t) * (1.0 - t);
    float sz = mix(gD.x, gD.y, grow);
    // Stretch dust away from the wall along the projected outflow direction.
    vec2 d2 = vec2(dot(gB.xyz, camR), dot(gB.xyz, camU));
    float d2Len = length(d2);
    float outAng = d2Len > 1e-4 ? atan(d2.y, d2.x) : gD.w * 6.2831;
    ang = outAng + (gD.w - 0.5) * 0.45;
    float cs = cos(ang);
    float sn = sin(ang);
    vec2 qq = q * vec2(mix(1.52, 1.32, t), mix(0.84, 1.02, t));
    vec2 r = vec2(qq.x * cs - qq.y * sn, qq.x * sn + qq.y * cs);
    wp = c + (camR * r.x + camU * r.y) * sz * 1.40;
    depthAt = c + camF * min(sz * 0.25, 0.08);
    flatDepth = 1.0;
  } else {
    float g = 16.0;
    vec3 V = gB.xyz;
    float h0 = max(gA.y - ${FLOOR_Y}, 0.0);
    float tL = (V.y + sqrt(V.y * V.y + 2.0 * g * h0)) / g;
    vec3 c;
    float spinT;
    if (age < tL) {
      c = gA.xyz + V * age;
      c.y -= 0.5 * g * age * age;
      spinT = age;
      air = 1.0;
    } else {
      vec3 land = gA.xyz + V * tL;
      land.y = ${FLOOR_Y};
      float vy2 = 0.34 * abs(V.y - g * tL);
      float t2 = 2.0 * vy2 / g;
      float a2 = min(age - tL, t2);
      c = land + vec3(V.x, 0.0, V.z) * 0.45 * a2;
      c.y += vy2 * a2 - 0.5 * g * a2 * a2;
      spinT = tL + a2 * 0.5;
      air = a2 < t2 ? 0.4 : 0.0;
    }
    ang = gD.w * 6.2831 + (gD.w > 0.5 ? 16.0 : -16.0) * spinT;
    float cs = cos(ang);
    float sn = sin(ang);
    // q spans [-0.5, 0.5] so multiplying by s gives exact full world size (no 2x blow-up).
    // Wood encodes thin splinters (gD.y > 1.7 -> 0.05-0.11 m long); other chips stay 0.03-0.06 m.
    vec2 dims = gD.y > 1.7 ? vec2(gD.y, 0.24) : vec2(1.0, 1.0 / max(gD.y, 1.0));
    vec2 qq = q * dims;
    vec2 r = vec2(qq.x * cs - qq.y * sn, qq.x * sn + qq.y * cs);
    float s = max(gD.x, 1.15 * uPx);
    wp = c + (camR * r.x + camU * r.y) * s;
    wp.y = max(wp.y, air > 0.05 ? 0.02 : 0.045);
  }
  vUv = q;
  vCol = gC;
  vInfo = vec3(t, gD.z, gD.w);
  vAir = air;
  vW = wp;
  vAng = ang;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  if (flatDepth > 0.5) {
    vec4 dp = projectionMatrix * viewMatrix * vec4(depthAt, 1.0);
    gl_Position.z = (dp.z / max(dp.w, 1e-4)) * gl_Position.w;
  }
}
`;

const GUN_IMPACT_FRAG = /* glsl */ `
uniform vec3 uKeyCol;
uniform vec3 uSkyCol;
varying vec2 vUv;
varying vec4 vCol;
varying vec3 vInfo;
varying float vAir;
varying vec3 vW;
varying float vAng;
${GLSL_VNOISE}
void main() {
  float t = vInfo.x;
  int mode = int(vInfo.y + 0.5);
  float seed = vInfo.z;
  vec3 col = vCol.rgb;
  float a = 0.0;
  // Upper-left screen key direction matching SUN_DIR (-0.6, 0.6, -0.45), rotated into local card axes.
  vec2 key2D = vec2(-0.62, 0.78);
  float ck = cos(vAng);
  float sk = sin(vAng);
  vec2 localKey = vec2(key2D.x * ck + key2D.y * sk, -key2D.x * sk + key2D.y * ck);
  if (mode == 0) {
    float u = vUv.x + 0.5;
    float d = abs(vUv.y) * 2.0;
    float n = gVnoise(vec2(u * 4.0 - t * 3.0 + seed * 17.3, vUv.y * 3.0 - seed * 9.7));
    float age = t * ${GUNFIRE_IMPACT_BASE.jetLife};
    float holdFade = age < ${GUNFIRE_IMPACT_BASE.jetHoldSec}
      ? 1.0
      : pow(max(1.0 - (age - ${GUNFIRE_IMPACT_BASE.jetHoldSec}) / ${GUNFIRE_IMPACT_BASE.jetLife - GUNFIRE_IMPACT_BASE.jetHoldSec}, 1e-4), 1.35);
    float body = smoothstep(1.0, 0.14, d + (0.45 - n) * 0.42 * u);
    float ragged = mix(1.0, smoothstep(0.14 + 0.44 * u + 0.22 * t, 0.84, n + (1.0 - d) * 0.46), smoothstep(0.04, 0.30, u));
    float denseNear = mix(1.0, 0.25, smoothstep(0.0, 0.96, u)) * smoothstep(0.0, 0.025, u);
    a = body * ragged * denseNear * holdFade;
    col *= uKeyCol * 0.88 + uSkyCol * 0.42;
  } else if (mode == 1) {
    vec2 p = vUv * 2.0;
    vec2 np = p * 2.05 + vec2(seed * 19.1 - t * 0.65, seed * 7.3 - t * 0.45);
    float n1 = gVnoise(np);
#ifdef LOW_TIER
    float n2 = n1;
    float fbm = n1;
#else
    vec2 warp = vec2(n1 - 0.5, gVnoise(np.yx + vec2(3.7, 5.1)) - 0.5);
    float n2 = gVnoise(np * 2.3 + warp * 1.5);
    float n3 = gVnoise(np * 4.6 - warp * 1.1);
    float fbm = n1 * 0.46 + n2 * 0.34 + n3 * 0.20;
#endif
    // Break the round outline with noise, keep the middle wispy, and fade clear of the quad edges.
    float r = length(p + (vec2(n1, n2) - 0.5) * 0.42);
    float border = smoothstep(0.98, 0.64, max(abs(p.x), abs(p.y)));
    float radialSoft = exp(-r * r * 2.15) * smoothstep(1.02, 0.32, r) * border;
    float wisp = smoothstep(0.16 + 0.28 * t, 0.88, fbm + (1.0 - r) * 0.26);
    a = radialSoft * mix(0.28, 1.0, wisp) * smoothstep(0.0, 0.06, t) * pow(max(1.0 - t, 1e-4), 1.08);
    a *= smoothstep(0.0, 0.12, vW.y);
    float keyLit = clamp(dot(p, localKey) * 0.55 + (fbm - 0.5) * 0.65 + 0.5, 0.0, 1.0);
    col *= (uKeyCol * (0.95 + 0.22 * keyLit) + uSkyCol * (0.48 - 0.12 * keyLit)) * (0.86 + 0.24 * fbm);
  } else {
    // Solid angular chip (irregular quad or triangle from CCW vertices) with one lit and one shaded facet.
    vec2 p = vUv * 2.0;
    float hA = gHash21(vec2(seed * 17.3, 3.1));
    float hB = gHash21(vec2(seed * 31.7, 9.7));
    float hC = gHash21(vec2(seed * 47.9, 5.3));
    vec2 v0, v1, v2, v3;
    float sd;
    if (hC > 0.5) {
      v0 = vec2(-0.90 + hA * 0.24, -0.72 + hB * 0.30);
      v1 = vec2(0.92 - hB * 0.14, (hA - 0.5) * 0.65);
      v2 = vec2(-0.82 + hC * 0.42, 0.78 - hA * 0.22);
      vec2 e0 = v1 - v0; vec2 n0 = vec2(e0.y, -e0.x);
      vec2 e1 = v2 - v1; vec2 n1 = vec2(e1.y, -e1.x);
      vec2 e2 = v0 - v2; vec2 n2 = vec2(e2.y, -e2.x);
      sd = max(
        max(dot(p - v0, n0) / max(length(n0), 1e-4), dot(p - v1, n1) / max(length(n1), 1e-4)),
        dot(p - v2, n2) / max(length(n2), 1e-4)
      );
    } else {
      v0 = vec2(-0.88 + hA * 0.24, -0.76 + hB * 0.26);
      v1 = vec2(0.86 - hC * 0.22, -0.68 + hA * 0.34);
      v2 = vec2(0.82 - hB * 0.28, 0.74 - hC * 0.26);
      v3 = vec2(-0.86 + hC * 0.26, 0.72 - hA * 0.28);
      vec2 e0 = v1 - v0; vec2 n0 = vec2(e0.y, -e0.x);
      vec2 e1 = v2 - v1; vec2 n1 = vec2(e1.y, -e1.x);
      vec2 e2 = v3 - v2; vec2 n2 = vec2(e2.y, -e2.x);
      vec2 e3 = v0 - v3; vec2 n3 = vec2(e3.y, -e3.x);
      sd = max(
        max(dot(p - v0, n0) / max(length(n0), 1e-4), dot(p - v1, n1) / max(length(n1), 1e-4)),
        max(dot(p - v2, n2) / max(length(n2), 1e-4), dot(p - v3, n3) / max(length(n3), 1e-4))
      );
    }
    a = smoothstep(0.05, -0.04, sd) * smoothstep(1.0, 0.80, t);
    float split = dot(p, localKey) - (hB - 0.5) * 0.18;
    float litSide = smoothstep(-0.08, 0.08, split);
    vec3 litCol = col * (uKeyCol * 1.15 + uSkyCol * 0.25);
    vec3 shadeCol = col * (uSkyCol * 0.32 + vec3(0.10));
    col = mix(shadeCol, litCol, litSide) * (0.85 + 0.15 * vAir);
  }
  a *= vCol.a;
  if (a < 0.004) discard;
  gl_FragColor = vec4(col, min(a, 1.0));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.rgb *= gl_FragColor.a;
}
`;

// ---------------------------------------------------------------- Geometry & Pool Helpers

function buildStripGeometry(segments) {
  const cols = segments + 1;
  const pos = new Float32Array(cols * 2 * 3);
  const idx = new Uint16Array(segments * 6);
  for (let i = 0; i < cols; i++) {
    const x = i / segments - 0.5;
    const v = i * 6;
    pos[v] = x; pos[v + 1] = -0.5; pos[v + 2] = 0;
    pos[v + 3] = x; pos[v + 4] = 0.5; pos[v + 5] = 0;
  }
  for (let i = 0; i < segments; i++) {
    const a = i * 2;
    const o = i * 6;
    idx[o] = a; idx[o + 1] = a + 2; idx[o + 2] = a + 3;
    idx[o + 3] = a; idx[o + 4] = a + 3; idx[o + 5] = a + 1;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  return g;
}

function makePool({ name, capacity, additive, renderOrder, basePos, baseIdx, vert, frag, uniforms, low, scene, tg, tm }) {
  const data = new Float32Array(capacity * GUN_STRIDE);
  const ends = new Float32Array(capacity);
  for (let i = 0; i < capacity; i++) {
    data[i * GUN_STRIDE + 3] = -1e9;
    ends[i] = -1e9;
  }
  const buf = new THREE.InstancedInterleavedBuffer(data, GUN_STRIDE, 1);
  buf.setUsage(THREE.DynamicDrawUsage);
  const geom = tg(new THREE.InstancedBufferGeometry());
  geom.setIndex(baseIdx);
  geom.setAttribute('position', basePos);
  geom.setAttribute('gA', new THREE.InterleavedBufferAttribute(buf, 4, 0));
  geom.setAttribute('gB', new THREE.InterleavedBufferAttribute(buf, 4, 4));
  geom.setAttribute('gC', new THREE.InterleavedBufferAttribute(buf, 4, 8));
  geom.setAttribute('gD', new THREE.InterleavedBufferAttribute(buf, 4, 12));
  geom.instanceCount = 1; // draw one expired dummy instance on the first frame to precompile the shader

  const defines = low ? { LOW_TIER: 1 } : {};
  const mat = tm(new THREE.ShaderMaterial({
    uniforms,
    defines,
    vertexShader: vert,
    fragmentShader: frag,
    transparent: true,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: additive ? THREE.OneFactor : THREE.OneMinusSrcAlphaFactor,
    toneMapped: true,
    side: THREE.DoubleSide,
  }));
  const mesh = new THREE.Mesh(geom, mat);
  mesh.name = name;
  mesh.frustumCulled = false;
  mesh.renderOrder = renderOrder;
  mesh.visible = true;
  scene.add(mesh);
  return {
    name, data, ends, buf, geom, mat, mesh, capacity,
    cursor: 0, highWater: 0, live: false, maxEnd: -1e9,
    dirtyLo: -1, dirtyHi: -1, wrapped: false, freshCount: 0,
  };
}

function markDirty(pool, idx) {
  if (pool.dirtyLo < 0) {
    pool.dirtyLo = idx;
    pool.dirtyHi = idx;
  } else if (idx < pool.dirtyLo) {
    pool.wrapped = true;
  } else if (idx > pool.dirtyHi) {
    pool.dirtyHi = idx;
  }
}

function writeInst(pool, a0, a1, a2, t0, b0, b1, b2, life, c0, c1, c2, c3, d0, d1, d2, d3) {
  const i = pool.cursor;
  const o = i * GUN_STRIDE;
  const d = pool.data;
  d[o] = a0; d[o + 1] = a1; d[o + 2] = a2; d[o + 3] = t0;
  d[o + 4] = b0; d[o + 5] = b1; d[o + 6] = b2; d[o + 7] = life;
  d[o + 8] = c0; d[o + 9] = c1; d[o + 10] = c2; d[o + 11] = c3;
  d[o + 12] = d0; d[o + 13] = d1; d[o + 14] = d2; d[o + 15] = d3;
  const end = t0 + life;
  pool.ends[i] = end;
  if (end > pool.maxEnd) pool.maxEnd = end;
  pool.live = true;
  if (i + 1 > pool.highWater) pool.highWater = i + 1;
  markDirty(pool, i);
  pool.cursor = (i + 1) % pool.capacity;
  if (pool.freshCount < pool.capacity) pool.freshCount++;
}

function flushPool(pool) {
  if (pool.dirtyLo < 0) return;
  if (!pool.wrapped) {
    pool.buf.addUpdateRange(pool.dirtyLo * GUN_STRIDE, (pool.dirtyHi - pool.dirtyLo + 1) * GUN_STRIDE);
  } else {
    pool.buf.clearUpdateRanges();
  }
  pool.buf.needsUpdate = true;
  pool.dirtyLo = -1;
  pool.dirtyHi = -1;
  pool.wrapped = false;
}

// ---------------------------------------------------------------- Public System

export function createGunfireSystem({ scene, low, tg, tm, quadIndex, quadPos, uniforms, warmDraws = 2 }) {
  const uGunTime = { value: 0 };
  const sharedUniforms = { ...uniforms, uGunTime };
  const caps = low ? GUNFIRE_POOLS.low : GUNFIRE_POOLS.high;
  const stripGeom = low ? null : tg(buildStripGeometry(12));

  const smokePool = makePool({
    name: 'gunSmoke', capacity: caps.smoke, additive: false, renderOrder: 14,
    basePos: quadPos, baseIdx: quadIndex, vert: GUN_SMOKE_VERT, frag: GUN_SMOKE_FRAG,
    uniforms: sharedUniforms, low, scene, tg, tm,
  });
  const impactPool = makePool({
    name: 'gunImpact', capacity: caps.impact, additive: false, renderOrder: 15,
    basePos: quadPos, baseIdx: quadIndex, vert: GUN_IMPACT_VERT, frag: GUN_IMPACT_FRAG,
    uniforms: sharedUniforms, low, scene, tg, tm,
  });
  const threadPool = makePool({
    name: 'gunThread', capacity: caps.thread, additive: false, renderOrder: 16,
    basePos: stripGeom ? stripGeom.attributes.position : quadPos,
    baseIdx: stripGeom ? stripGeom.index : quadIndex,
    vert: THREAD_VERT, frag: THREAD_FRAG,
    uniforms: sharedUniforms, low, scene, tg, tm,
  });
  const streakPool = makePool({
    name: 'gunStreak', capacity: caps.streak, additive: true, renderOrder: 17,
    basePos: quadPos, baseIdx: quadIndex, vert: STREAK_VERT, frag: STREAK_FRAG,
    uniforms: sharedUniforms, low, scene, tg, tm,
  });
  const flashPool = makePool({
    name: 'gunFlash', capacity: caps.flash, additive: true, renderOrder: 18,
    basePos: quadPos, baseIdx: quadIndex, vert: FLASH_VERT, frag: FLASH_FRAG,
    uniforms: sharedUniforms, low, scene, tg, tm,
  });
  const pools = [smokePool, impactPool, threadPool, streakPool, flashPool];

  // Shotgun jet dedup: one full dust jet at the first pellet per shooter per tick.
  const MAX_RECENT_SG = 16;
  const recentSgOwner = new Int32Array(MAX_RECENT_SG).fill(-1);
  const recentSgTick = new Int32Array(MAX_RECENT_SG).fill(-1);
  let recentSgCursor = 0;

  let gunTime = 0;
  let warmUp = warmDraws; // 0: the caller has the shaders built, nothing to draw for them
  if (!warmUp) {
    for (const pool of pools) {
      pool.geom.instanceCount = 0;
      pool.mesh.visible = false;
    }
  }

  function emitFlash(p, spec, seed) {
    const dull = isDullCarbineShot(p.weapon, p.tick, p.owner);
    const s0 = hashNext(seed);
    const s1 = hashNext(s0);
    const s2 = hashNext(s1);
    const s3 = hashNext(s2);
    const s4 = hashNext(s3);
    const lenLo = dull ? spec.dullLenMin : spec.flashLenMin;
    const lenHi = dull ? spec.dullLenMax : spec.flashLenMax;
    const wLo = dull ? spec.dullWMin : spec.flashWMin;
    const wHi = dull ? spec.dullWMax : spec.flashWMax;
    const lifeLo = dull ? spec.dullLifeMin : spec.flashLifeMin;
    const lifeHi = dull ? spec.dullLifeMax : spec.flashLifeMax;
    const peak = dull ? spec.dullPeak : spec.flashPeak;
    const minPx = dull ? spec.dullMinPx : spec.flashMinPx;
    const fLen = lenLo + (lenHi - lenLo) * seedTo01(s0);
    const fW = wLo + (wHi - wLo) * seedTo01(s1);
    const life = lifeLo + (lifeHi - lifeLo) * seedTo01(s2);
    const baseRoll = (seedTo01(s3) - 0.5) * 0.65;
    const flip0 = (s4 & 1) ? 1 : -1;
    const skew0 = (seedTo01(s4) - 0.5) * 0.34;
    const uSeed0 = seedTo01(s0 ^ 0xa511e9b3);

    // Card 0: primary bore jet (only card emitted on low tier, with the same screen-px minimum).
    writeInst(flashPool, p.fx, p.fy, p.fz, gunTime, p.ux, 0, p.uz, life, fLen, fW, baseRoll, 0, uSeed0, peak, flip0 * minPx, skew0);
    if (low) return;

    // Card 1: crossed bore card tilted so the jet has volume from the ~48 deg camera at any azimuth.
    const s5 = hashNext(s4);
    const s6 = hashNext(s5);
    writeInst(
      flashPool, p.fx, p.fy, p.fz, gunTime, p.ux, 0, p.uz, life * 0.94,
      fLen * (0.86 + 0.16 * seedTo01(s5)), fW * (0.90 + 0.20 * seedTo01(s6)),
      baseRoll + 1.22, 0, seedTo01(s5 ^ 0x9e3779b1), peak * 0.85, -flip0 * minPx * 0.92, -skew0 * 0.8,
    );

    // Carbine: two unequal lateral brake vents, kept legible next to the main tongue.
    if (p.weapon === 1) {
      const rx = -p.uz;
      const rz = p.ux;
      const vx0 = p.fx - p.ux * 0.08;
      const vz0 = p.fz - p.uz * 0.08;
      const ventScale = dull ? 0.58 : 1.0;
      const sA = hashNext(s6);
      const sB = hashNext(sA);
      const angA = 1.12 + seedTo01(sA) * 0.18;
      const angB = 1.14 + seedTo01(sB) * 0.20;
      const bigLeft = (sA & 2) !== 0;
      const lenA = (bigLeft ? 0.24 + 0.06 * seedTo01(sA) : 0.15 + 0.05 * seedTo01(sA)) * ventScale;
      const lenB = (bigLeft ? 0.15 + 0.05 * seedTo01(sB) : 0.24 + 0.06 * seedTo01(sB)) * ventScale;
      const pxA = (bigLeft ? 6.0 : 4.5) * ventScale;
      const pxB = (bigLeft ? 4.5 : 6.0) * ventScale;
      const cA = Math.cos(angA); const snA = Math.sin(angA);
      const cB = Math.cos(angB); const snB = Math.sin(angB);
      writeInst(flashPool, vx0, p.fy, vz0, gunTime, p.ux * cA - rx * snA, 0.04, p.uz * cA - rz * snA,
        life * 0.88, lenA, lenA * 0.54, baseRoll + 0.35, 0, seedTo01(sA), peak * 0.85, pxA, 0.1);
      writeInst(flashPool, vx0, p.fy, vz0, gunTime, p.ux * cB + rx * snB, 0.04, p.uz * cB + rz * snB,
        life * 0.84, lenB, lenB * 0.56, baseRoll - 0.35, 0, seedTo01(sB), peak * 0.80, -pxB, -0.1);
    }

    // Floor bounce card: SG (<=1.4 m) and AR (<=1.1 m) only; none for DMR and pistol.
    if (spec.floorDiam > 0 && spec.floorAlpha > 0) {
      const fAlpha = dull ? spec.floorAlpha * 0.45 : spec.floorAlpha;
      const fPeak = dull ? 0.50 : (p.weapon === 0 ? 1.15 : 0.90);
      writeInst(flashPool, p.fx + p.ux * 0.22, 0.045, p.fz + p.uz * 0.22, gunTime, 0, 1, 0,
        life, spec.floorDiam, fAlpha, 0, 1, uSeed0, fPeak, 1, 0);
    }
  }

  function emitSmoke(p, spec, seed) {
    const count = low ? spec.smokeCountLow : spec.smokeCount;
    const rx = -p.uz;
    const rz = p.ux;
    let s = hashNext(seed ^ 0x41c6ce57);
    for (let k = 0; k < count; k++) {
      s = hashNext(s);
      const h0 = seedTo01(s);
      s = hashNext(s);
      const h1 = seedTo01(s);
      s = hashNext(s);
      const h2 = seedTo01(s);
      const isPort = !low && p.weapon === 2 && k === count - 1;
      const ox = isPort ? p.fx - p.ux * 0.78 + rx * 0.05 : p.fx + p.ux * (GUNFIRE_SMOKE_START_M + k * 0.08) + rx * (h0 - 0.5) * 0.06;
      const oy = p.fy + (h1 - 0.5) * 0.05;
      const oz = isPort ? p.fz - p.uz * 0.78 + rz * 0.05 : p.fz + p.uz * (GUNFIRE_SMOKE_START_M + k * 0.08) + rz * (h0 - 0.5) * 0.06;
      const dx = isPort ? rx : p.ux + rx * (h0 - 0.5) * 0.22;
      const dz = isPort ? rz : p.uz + rz * (h0 - 0.5) * 0.22;
      const dLen = Math.hypot(dx, dz) || 1;
      const life = spec.smokeLife * (0.85 + 0.15 * h2);
      const speed = isPort ? 0.9 : (1.55 + h1 * 1.15 - k * 0.14);
      const drag = p.weapon === 2 ? 3.8 : 2.6;
      const len0 = isPort ? 0.20 : (0.34 + h0 * 0.12);
      const len1 = isPort ? 0.68 : (p.weapon === 0 ? 1.72 : p.weapon === 1 ? 1.42 : p.weapon === 2 ? 1.18 : 0.78) * (0.86 + 0.26 * h1);
      const w0 = len0 * 0.42;
      const w1 = len1 * 0.38;
      const alpha = Math.min(spec.smokeAlpha * (0.88 + 0.12 * h0), 0.30);
      writeInst(smokePool, ox, oy, oz, gunTime + k * 0.015, dx / dLen, 0.06 + h2 * 0.06, dz / dLen, life,
        len0, len1, w0, w1, speed, drag, h2, alpha);
    }
  }

  function spawnShot(p) {
    const visMask = p.visMask | 0;
    if (visMask === 0) return;
    const spec = GUNFIRE_SPECS[p.weapon] || GUNFIRE_SPECS[1];
    const muzzleSeed = mixSeed(p.tick, p.owner, p.weapon, 0);
    const segSeed = mixSeed(p.tick, p.owner, p.weapon, (p.segIdx | 0) + 1);

    if (!p.isCont && p.emitMuzzle && (visMask & 1)) {
      emitFlash(p, spec, muzzleSeed);
      emitSmoke(p, spec, muzzleSeed);
    }

    // Impact-only fog never draws a streak or thread pointing back toward a hidden shooter.
    if ((visMask & 1) === 0) return;

    const dx = p.ex - p.sx;
    const dy = p.ey - p.sy;
    const dz = p.ez - p.sz;
    const fullLen = Math.hypot(dx, dy, dz);
    if (fullLen < 0.05) return;

    const both = (visMask & 2) !== 0;
    const clipLen = both ? fullLen : Math.min(fullLen, GUNFIRE_FOG_CLIP_M);
    const frac = clipLen / fullLen;
    const bx = dx * frac;
    const by = dy * frac;
    const bz = dz * frac;
    const segTravel = Math.max(0.012, p.travel * frac);
    const t0 = gunTime + (p.segDelay || 0);
    const visFlags = both ? 0 : 1;
    const intensity = clamp(p.intensity ?? 1, 0.25, 1.0);
    const wScale = clamp(p.widthScale ?? 1, 0.55, 1.0);
    const tr = p.hitKind === 8 ? 0.52 : p.teamR;
    const tgCol = p.hitKind === 8 ? 0.54 : p.teamG;
    const tb = p.hitKind === 8 ? 0.58 : p.teamB;

    writeInst(
      streakPool, p.sx, p.sy, p.sz, t0, bx, by, bz, segTravel + GUNFIRE_STREAK_POST_FLIGHT_S,
      tr, tgCol, tb, spec.streakWidth * wScale,
      segTravel, spec.streakLen, visFlags, intensity,
    );
    writeInst(
      threadPool, p.sx, p.sy, p.sz, t0, bx, by, bz, spec.threadLife,
      tr, tgCol, tb, spec.threadWidth * wScale,
      segTravel, seedTo01(segSeed), visFlags, spec.threadAlpha * Math.sqrt(intensity),
    );
  }

  function spawnImpact(p) {
    const spec = GUNFIRE_SPECS[p.weapon] || GUNFIRE_SPECS[1];
    const surf = SURFACES[p.surface] || SURFACES.concrete;
    const scale = spec.impactScale * (p.hitKind === 0 ? 0.60 : 1.0);
    const t0 = gunTime + (p.delay || 0);
    let s = mixSeed(p.tick, p.owner, p.weapon, ((p.segIdx | 0) + 1) * 31 + (p.hitKind | 0));

    const ny = Number.isFinite(p.ny) ? p.ny : 0;
    const nLen = Math.hypot(p.nx, ny, p.nz) || 1;
    const nx = p.nx / nLen;
    const nyN = ny / nLen;
    const nz = p.nz / nLen;
    const isLowCover = p.surface === 'jersey' || p.surface === 'crate';
    // North-up camera views from south (+Z), so normals with nz < -0.15 face away from camera.
    const behindWall = Math.abs(nyN) < 0.5 && nz < -0.15;

    if (low) {
      s = hashNext(s);
      const h0 = seedTo01(s);
      const ly = (isLowCover || behindWall) ? Math.max(p.y, 0.96) : p.y;
      const lvy = (isLowCover || behindWall) ? 0.62 + h0 * 0.35 : 0.28 + h0 * 0.22;
      writeInst(
        impactPool, p.x, ly, p.z, t0, nx * 0.65, lvy, nz * 0.65,
        GUNFIRE_IMPACT_BASE.dustLife * (0.9 + h0 * 0.2), surf.dust[0], surf.dust[1], surf.dust[2], GUNFIRE_IMPACT_BASE.dustAlpha,
        GUNFIRE_IMPACT_BASE.dustMin * 0.5 * scale, GUNFIRE_IMPACT_BASE.dustMax * scale, 1, h0,
      );
      return;
    }

    // Shotgun: one full jet at the first pellet per shooter per tick; small puffs for the rest.
    let smallPellet = false;
    if (p.weapon === 0) {
      for (let i = 0; i < MAX_RECENT_SG; i++) {
        if (recentSgTick[i] === p.tick && recentSgOwner[i] === p.owner) {
          smallPellet = true;
          break;
        }
      }
      if (!smallPellet) {
        recentSgOwner[recentSgCursor] = p.owner;
        recentSgTick[recentSgCursor] = p.tick;
        recentSgCursor = (recentSgCursor + 1) % MAX_RECENT_SG;
      }
    }

    if (!smallPellet) {
      // Narrow fast cone along surface normal (1.1-1.5 m long, 0.35 m end width for carbine).
      s = hashNext(s);
      const tiltA = (seedTo01(s) - 0.5) * 0.40;
      s = hashNext(s);
      const tiltB = (seedTo01(s) - 0.5) * 0.26;
      s = hashNext(s);
      const hLen = seedTo01(s);
      const rx = -nz;
      const rz = nx;
      const rLen = Math.hypot(rx, rz);
      const tx = rLen > 1e-4 ? rx / rLen : 1;
      const tz = rLen > 1e-4 ? rz / rLen : 0;
      const jdx = nx + tx * tiltA;
      const jdy = nyN + tiltB + (behindWall ? 0.38 : 0.08);
      const jdz = nz + tz * tiltA;
      const jLen = Math.hypot(jdx, jdy, jdz) || 1;
      s = hashNext(s);
      const jetLen = (GUNFIRE_IMPACT_BASE.jetLenMin + hLen * (GUNFIRE_IMPACT_BASE.jetLenMax - GUNFIRE_IMPACT_BASE.jetLenMin)) * scale;
      const jetW = GUNFIRE_IMPACT_BASE.jetEndWidth * scale;
      writeInst(
        impactPool, p.x, p.y, p.z, t0, jdx / jLen, jdy / jLen, jdz / jLen,
        GUNFIRE_IMPACT_BASE.jetLife, surf.dust[0], surf.dust[1], surf.dust[2], GUNFIRE_IMPACT_BASE.jetAlpha,
        jetLen, jetW, 0, seedTo01(s),
      );
    }

    // Slow hanging dust (0.5-1.1 m, alpha 0.4, 1.2 s) drifting with the common wind.
    const puffN = smallPellet ? 1 : (p.hitKind === 0 ? 1 : 2);
    const pScale = smallPellet ? scale * 0.52 : scale;
    const pAlpha = smallPellet ? GUNFIRE_IMPACT_BASE.dustAlpha * 0.55 : GUNFIRE_IMPACT_BASE.dustAlpha;
    for (let k = 0; k < puffN; k++) {
      s = hashNext(s); const h0 = seedTo01(s);
      s = hashNext(s); const h1 = seedTo01(s);
      s = hashNext(s); const h2 = seedTo01(s);
      const liftTop = (isLowCover || behindWall) && (k === puffN - 1);
      const py = liftTop ? Math.max(p.y, 0.96) : p.y + (h1 - 0.5) * 0.08;
      const pvy = liftTop ? 0.58 + h2 * 0.42 : 0.22 + h2 * 0.36;
      writeInst(
        impactPool, p.x + (h0 - 0.5) * 0.14, py, p.z + (h2 - 0.5) * 0.14,
        t0 + k * 0.025, nx * (0.45 + h0 * 0.70) + (h1 - 0.5) * 0.32, pvy,
        nz * (0.45 + h0 * 0.70) + (h2 - 0.5) * 0.32,
        GUNFIRE_IMPACT_BASE.dustLife * (0.92 + h1 * 0.18), surf.dust[0], surf.dust[1], surf.dust[2], pAlpha,
        GUNFIRE_IMPACT_BASE.dustMin * pScale, (GUNFIRE_IMPACT_BASE.dustMin + h0 * (GUNFIRE_IMPACT_BASE.dustMax - GUNFIRE_IMPACT_BASE.dustMin)) * pScale, 1, h0,
      );
    }

    // 8-12 dark and pale ballistic grit pieces (0.03-0.06 m) flying 1-2.5 m, staying 1.5 s on ground.
    const hLenHoriz = Math.hypot(nx, nz);
    const baseNx = hLenHoriz > 1e-4 ? nx / hLenHoriz : 1;
    const baseNz = hLenHoriz > 1e-4 ? nz / hLenHoriz : 0;
    const gritBase = surf.gritN;
    const gritN = smallPellet ? 1 : (p.hitKind === 0 ? 3 : clamp(gritBase + ((s & 1) === 0 ? 1 : 0), GUNFIRE_IMPACT_BASE.gritMinCount, GUNFIRE_IMPACT_BASE.gritMaxCount));
    for (let k = 0; k < gritN; k++) {
      s = hashNext(s); const h0 = seedTo01(s);
      s = hashNext(s); const h1 = seedTo01(s);
      s = hashNext(s); const h2 = seedTo01(s);
      const gvy = 0.8 + h2 * 2.2;
      const h0y = Math.max(p.y - FLOOR_Y, 0);
      const tL = (gvy + Math.sqrt(gvy * gvy + 32 * h0y)) / 16;
      const vy2 = 0.34 * Math.abs(gvy - 16 * tL);
      const t2 = (2 * vy2) / 16;
      const tEff = Math.max(tL + 0.45 * t2, 0.15);
      // Solve horizontal speed directly so every grit piece lands strictly within 1.0-2.5 m.
      const dist = (GUNFIRE_IMPACT_BASE.gritDistMin + h1 * (GUNFIRE_IMPACT_BASE.gritDistMax - GUNFIRE_IMPACT_BASE.gritDistMin))
        * clamp(scale, 0.80, 1.20);
      const spd = dist / tEff;
      let gvx;
      let gvz;
      if (p.hitKind === 0) {
        const ang = h0 * 6.2831853;
        gvx = Math.cos(ang) * spd;
        gvz = Math.sin(ang) * spd;
      } else {
        const spread = (h0 - 0.5) * 1.9;
        const cs = Math.cos(spread);
        const sn = Math.sin(spread);
        gvx = (baseNx * cs - baseNz * sn) * spd;
        gvz = (baseNx * sn + baseNz * cs) * spd;
      }
      const col = (k & 1) === 0 ? surf.dark : surf.pale;
      // Keep chips strictly 0.03-0.06 m and wood splinters strictly 0.05-0.11 m long (via surf.aspect = 1.80).
      const sz = GUNFIRE_IMPACT_BASE.gritSizeMin + h2 * (GUNFIRE_IMPACT_BASE.gritSizeMax - GUNFIRE_IMPACT_BASE.gritSizeMin);
      const life = tL + t2 + GUNFIRE_IMPACT_BASE.gritGroundSec;
      writeInst(
        impactPool, p.x, p.y, p.z, t0,
        gvx, gvy, gvz,
        life, col[0], col[1], col[2], 0.94,
        sz, surf.aspect, 2, h0,
      );
    }
  }

  function step(simDt) {
    const dt = Number.isFinite(simDt) && simDt > 0 ? simDt : 0;
    gunTime += dt;
    uGunTime.value = gunTime;

    const finishingWarmUp = warmUp > 0 && --warmUp === 0;
    for (let p = 0; p < pools.length; p++) {
      const pool = pools[p];
      // Shift items spawned right before this step so flashes are always full strength on their first frame.
      if (pool.freshCount > 0) {
        if (dt > 0) {
          for (let k = 1; k <= pool.freshCount; k++) {
            const idx = (pool.cursor - k + pool.capacity) % pool.capacity;
            const o = idx * GUN_STRIDE;
            pool.data[o + 3] += dt;
            pool.ends[idx] += dt;
            if (pool.ends[idx] > pool.maxEnd) pool.maxEnd = pool.ends[idx];
            markDirty(pool, idx);
          }
        }
        pool.freshCount = 0;
      }

      if (pool.live) {
        if (gunTime >= pool.maxEnd) {
          pool.live = false;
          pool.cursor = 0;
          pool.highWater = 0;
          pool.maxEnd = -1e9;
          pool.geom.instanceCount = 0;
          pool.mesh.visible = false;
        } else {
          flushPool(pool);
          pool.geom.instanceCount = pool.highWater;
          pool.mesh.visible = true;
        }
      } else if (finishingWarmUp) {
        pool.geom.instanceCount = 0;
        pool.mesh.visible = false;
      }
    }
  }

  function clear() {
    gunTime = 0;
    uGunTime.value = 0;
    recentSgOwner.fill(-1);
    recentSgTick.fill(-1);
    recentSgCursor = 0;
    for (let p = 0; p < pools.length; p++) {
      const pool = pools[p];
      for (let i = 0; i < pool.capacity; i++) {
        pool.data[i * GUN_STRIDE + 3] = -1e9;
        pool.ends[i] = -1e9;
      }
      pool.cursor = 0;
      pool.highWater = 0;
      pool.live = false;
      pool.maxEnd = -1e9;
      pool.freshCount = 0;
      pool.dirtyLo = 0;
      pool.dirtyHi = pool.capacity - 1;
      pool.wrapped = true;
      flushPool(pool);
      pool.geom.instanceCount = warmUp > 0 ? 1 : 0;
      pool.mesh.visible = warmUp > 0;
    }
  }

  function dispose() {
    // Geometries and materials are tracked by vfx.js via tg/tm; detach meshes cleanly here.
    for (let p = 0; p < pools.length; p++) {
      scene.remove(pools[p].mesh);
    }
  }

  return {
    meshes: {
      flash: flashPool.mesh,
      streak: streakPool.mesh,
      thread: threadPool.mesh,
      smoke: smokePool.mesh,
      impact: impactPool.mesh,
    },
    uGunTime,
    spawnShot,
    spawnImpact,
    step,
    clear,
    dispose,
  };
}
