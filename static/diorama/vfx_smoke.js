/**
 * Smoke grenade system: a lit displaced-surface volume on medium/high tiers and
 * neutral billboard puffs on the low (software-rendering) tier.
 *
 * smokeMesh keeps all 14+3 / 7+3 attribute records intact for callers and tests;
 * on medium/high its vertex shader keeps only the ground tactical ring (mode 3)
 * at renderOrder 18 while smokeVolume draws the contact shadows and globally sorted
 * camera-facing volume slices at renderOrder 17.5 (above additive particles at 17).
 */
import * as THREE from '../vendor/three.module.min.js';
import { SUN_DIR } from './common.js?v=25';
import {
  GLSL_NOISE, MAX_SMOKES, SMOKE_TTL_TICKS, TICKS_PER_SEC, clamp, hash01,
} from './vfx_ballistics.js?v=4';
import { buildBlastNoise } from './vfx_blast.js?v=2';

const VOL_SLICES = 40;
const VOL_Y_MIN = 0.02;
const VOL_Y_MAX = 2.95; // clears worst-case standing/eroding head + lump + log(2)/11 + edge push (~2.932 m)
const VOL_CY = (VOL_Y_MIN + VOL_Y_MAX) * 0.5;
const VOL_HY = (VOL_Y_MAX - VOL_Y_MIN) * 0.5;
const VOL_XZ_PAD = 1.24; // encloses the 1.20 R downwind wisp veil + standing shear
const VOL_HEAD_EDGE = 1.11; // encloses standing head centres + radii (1.098 R) before metre margin
const VOL_HEAD_MARGIN = 0.62; // lumpAmp (0.27) + log(2)/11 (0.063) + edgePush (0.281)
const BLAST_HEAD_BASE_MARGIN = 0.27 + Math.LN2 / 11; // lumpAmp + log(2)/11; edgePush is 0 inside 0.68 R
const BLAST_EDGE_MAX = (1.0 - 0.48) * 0.54; // max positive edgePush from SMOKE_VOL_FRAG
const LOBE_TEX_W = 16;
const WIND_X = 0.9048187; // normalize(0.34, 0.16), matching vfx_blast.js
const WIND_Z = 0.4257970;

export const SMOKE_VERT = /* glsl */ `
uniform float uVolActive;
attribute vec4 sP; // xyz centre, w radius
attribute vec4 sQ; // seed, opacity, erosion, shade
attribute vec4 sR; // mode (0 billboard puff, 1 ground haze, 2 ground shadow, 3 ground tactical ring), rotation,
// then puff: its offset from the cloud centre, in cloud radii (x, z); ring: ttlFrac, worldRadius
varying vec2 vUv;
varying vec4 vQ;
varying vec4 vMode;
varying vec3 vW;
varying vec3 vDome;
void main() {
  // On medium/high, smokeVolume draws the cloud and its contact shadow beneath the ring.
  if (uVolActive > 0.5 && sR.x < 2.5) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  vec3 camF = vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
  vec2 q = position.xy;
  float cs = cos(sR.y);
  float sn = sin(sR.y);
  vec2 r = vec2(q.x * cs - q.y * sn, q.x * sn + q.y * cs);
  vec3 wp;
  float flatDepth = 0.0;
  vDome = vec3(0.0, 1.0, 0.0);
  if (sR.x < 0.5) {
    vec3 across = camR * r.x + camU * r.y;
    wp = sP.xyz + across * sP.w * 2.0;
    // Outward direction of the whole cloud at this point: where the puff sits in the dome,
    // plus where this corner sits on the puff. Lighting it makes one mass out of the puffs.
    vDome = vec3(sR.z * 1.6, 0.25 + sP.y / 2.6, sR.w * 1.6) + across * 0.9;
    flatDepth = 1.0;
  } else {
    wp = sP.xyz + vec3(r.x, 0.0, r.y) * sP.w * 2.0;
  }
  vUv = q;
  vQ = sQ;
  vMode = sR;
  vW = wp;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  if (flatDepth > 0.5) {
    // Capped flatDepth push prevents low-tier billboard puffs from slicing harshly through cover.
    vec3 depthAt = sP.xyz + camF * min(sP.w * 0.28, 0.35);
    vec4 dp = projectionMatrix * viewMatrix * vec4(depthAt, 1.0);
    gl_Position.z = (dp.z / max(dp.w, 1e-4)) * gl_Position.w;
  }
}
`;

export const SMOKE_FRAG = /* glsl */ `
uniform float uTime;
uniform float uDensity;
uniform float uPx;
uniform vec2 uArena;
uniform vec3 uSun;
uniform vec3 uKeyCol;
uniform vec3 uSkyCol;
uniform vec3 uAlbedo;
varying vec2 vUv;
varying vec4 vQ;
varying vec4 vMode;
varying vec3 vW;
varying vec3 vDome;
${GLSL_NOISE}
void main() {
  vec2 uv = vUv;
  float r = length(uv) * 2.0;
  if (r > 1.0) discard;
  float seed = vQ.x;
  float erosion = vQ.z;
  vec2 sv = vec2(seed * 13.7, seed * 7.3);
  float tt = uTime * 0.07;
  float a;
  vec3 col;
  if (vMode.x > 0.5 && (vW.x < 0.0 || vW.z < 0.0 || vW.x > uArena.x || vW.z > uArena.y)) discard;
  if (vMode.x > 2.5) {
    // Ground-level tactical LOS occlusion perimeter ring: 24 crisp dashes + 4 cardinal micro-ticks.
    float worldR = max(vMode.w, 0.5);
    float px = clamp(uPx, 0.02, 0.22);
    float aa = clamp(px * 1.15, 0.03, 0.14) / worldR;
    float band = clamp(px * 2.5, 0.10, 0.24) / worldR;
    float haloPad = clamp(px * 1.5, 0.06, 0.15) / worldR;
    float rOuter = 1.0 - haloPad;
    float rInner = rOuter - band;
    float tickLen = clamp(0.42 / worldR, 0.07, 0.14);
    float tickHalf = band * 0.52;

    float ang = r > 1e-4 ? atan(uv.y, uv.x) : 0.0;
    float seg = fract((ang / 6.2831853 + 1.0) * 24.0);
    float segAa = clamp((px / worldR) * 3.82, 0.02, 0.10);
    float dash = smoothstep(0.18 - segAa, 0.18 + segAa, seg) * (1.0 - smoothstep(0.82 - segAa, 0.82 + segAa, seg));
    float ringBand = smoothstep(rInner - aa, rInner + aa * 0.5, r) * (1.0 - smoothstep(rOuter - aa * 0.5, rOuter + aa, r));

    vec2 p2 = uv * 2.0;
    float cardDist = min(abs(p2.x), abs(p2.y));
    float tickW = 1.0 - smoothstep(max(0.0, tickHalf - aa * 0.5), tickHalf + aa, cardDist);
    float tickR = smoothstep(rInner - tickLen - aa, rInner - tickLen + aa * 0.5, r) * (1.0 - smoothstep(rOuter - aa * 0.5, rOuter + aa, r));
    float ticks = tickW * tickR;

    float haloOuter = 1.0 - smoothstep(rOuter + haloPad * 0.1, 1.0, r);
    float haloRing = smoothstep(rInner - haloPad - aa, rInner - haloPad * 0.2, r) * haloOuter;
    float haloTick = (1.0 - smoothstep(tickHalf + haloPad * 0.2, tickHalf + haloPad + aa, cardDist))
      * smoothstep(rInner - tickLen - haloPad - aa, rInner - tickLen - haloPad * 0.2, r)
      * haloOuter;
    float halo = max(haloRing, haloTick);
    float fg = clamp(max(ringBand * dash, ticks), 0.0, 1.0);

    float ttlFrac = vMode.z;
    float lowPulse = ttlFrac < 0.22 ? (0.62 + 0.38 * sin(uTime * 11.0)) : 1.0;
    float ttlFade = mix(0.42, 1.0, clamp(ttlFrac / 0.22, 0.0, 1.0));
    float vis = vQ.y * ttlFade * lowPulse;
    float aBg = halo * 0.56 * vis;
    float aFg = fg * 0.90 * vis;
    a = aFg + aBg * (1.0 - aFg);
    vec3 bgCol = vec3(0.02, 0.03, 0.05);
    vec3 fgCol = vec3(0.58, 0.72, 0.88);
    col = a > 1e-4 ? (fgCol * aFg + bgCol * aBg * (1.0 - aFg)) / a : fgCol;
  } else if (vMode.x > 1.5) {
    // Contact shadow the cloud casts on the floor (low tier only).
    float n = fbm(uv * 2.6 + sv + vec2(tt, 0.0));
    a = smoothstep(0.0, 0.7, (1.0 - r) + (n - 0.5) * 0.5 - erosion * 0.6) * (1.0 - smoothstep(0.8, 1.0, r)) * vQ.y;
    col = vec3(0.0);
  } else {
    // Low-tier billboard smoke: fuller ground haze fills the south arc while puffs stay soft and neutral.
    float n1 = fbm(uv * 2.2 + sv + vec2(tt, -tt * 1.4));
    float n2 = fbm(uv * 4.4 - sv * 1.3 + vec2(-tt * 1.2, -tt * 2.0) + n1 * 0.75);
    float n = mix(n1, n2, 0.55);
    float dens = (1.0 - r * r * 0.88) + (n - 0.5) * 0.54 - erosion;
    float edgeFade = smoothstep(-0.6, 0.0, vW.x) * (1.0 - smoothstep(uArena.x, uArena.x + 0.6, vW.x))
      * smoothstep(-0.6, 0.0, vW.z) * (1.0 - smoothstep(uArena.y, uArena.y + 0.6, vW.z));
    vec3 nw;
    float sunFacing = 0.5;
    if (vMode.x < 0.5) {
      a = smoothstep(0.05, 0.56, dens) * (1.0 - smoothstep(0.42, 0.99, r)) * edgeFade;
      vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
      vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
      vec3 camF = vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
      vec2 bump = (vec2(n1, n2) - 0.5) * 0.52;
      vec3 nv = normalize(vec3(uv * 1.4 + bump, 0.78 + sqrt(max(0.0, 1.0 - r * r))));
      float domeLen = length(vDome);
      vec3 dome = domeLen > 1e-4 ? vDome / domeLen : vec3(0.0, 1.0, 0.0);
      vec3 nwRaw = (camR * nv.x + camU * nv.y + camF * nv.z) * 0.24 + dome * 1.12;
      float nwLen = length(nwRaw);
      nw = nwLen > 1e-4 ? nwRaw / nwLen : vec3(0.0, 1.0, 0.0);
      sunFacing = smoothstep(-0.55, 0.55, dot(dome, uSun));
      // Broad world-Y fade keeps billboard bottoms soft with no straight horizontal cut.
      a *= smoothstep(0.0, 0.68, vW.y);
    } else {
      a = smoothstep(-0.08, 0.42, dens) * (1.0 - smoothstep(0.68, 1.0, r));
      nw = normalize(vec3((n1 - 0.5) * 0.35, 1.0, (n2 - 0.5) * 0.35));
      a *= 0.98;
    }
    float ndl = clamp((dot(nw, uSun) + 0.25) / 1.25, 0.0, 1.0);
    float litAmt = clamp(smoothstep(0.08, 0.85, mix(ndl * 0.65, ndl * 1.15, sunFacing)), 0.0, 1.0);
    float cavity = mix(0.84, 1.0, smoothstep(0.24, 0.56, n2));
    vec3 sunTint = mix(vec3(1.0), uKeyCol, 0.08);
    vec3 shadeTint = mix(vec3(0.92, 0.95, 1.0), uSkyCol, 0.08);
    vec3 shadeCol = shadeTint * mix(0.23, 0.27, sunFacing);
    vec3 crestCol = sunTint * 0.55;
    col = clamp(uAlbedo * mix(shadeCol, crestCol, litAmt) * cavity * mix(0.93, 1.07, vQ.w), vec3(0.16, 0.17, 0.18), vec3(0.58));
    a *= vQ.y * mix(0.84, 0.98, smoothstep(0.76, 0.95, uDensity));
  }
  if (a < 0.004) discard;
  gl_FragColor = vec4(col, min(a, 1.0));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.rgb *= gl_FragColor.a;
}
`;

export const SMOKE_VOL_VERT = /* glsl */ `
attribute vec4 svS; // lobe row (< 0 = hidden warm-up), isShadow (1 = shadow quad, 0 = slice), slice offset s, sliceThick
attribute vec4 svP; // xyz cloud slab centre (or shadow centre), w cloud visual radius (or shadow radius)
attribute vec4 svQ; // seed, ageSec, endErode, fadeAlpha
attribute vec3 svD; // dispDx, dispDz, dispPush
varying vec3 vW;
varying vec4 vS;
varying vec4 vP;
varying vec4 vQ;
varying vec3 vD;
varying vec2 vUv;
varying float vRoll;
varying float vDzSlice;
void main() {
  if (svS.x < 0.0 || svP.w <= 0.01) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  vRoll = 1.0 - pow(max(1.0 - clamp(svQ.y / 0.65, 0.0, 1.0), 1e-4), 2.2);
  vec3 wp;
  vec3 camF = vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
  if (svS.y > 0.5) {
    wp = svP.xyz + vec3(position.x * 2.0, 0.0, position.y * 2.0) * svP.w;
    vDzSlice = 0.0;
  } else {
    vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
    // Size each slice quad tightly to the slab cross-section so no fragments run in sky or underground.
    float ext = max(
      svP.w * (${VOL_XZ_PAD.toFixed(2)} + 0.25 * svQ.z),
      svP.w * (${VOL_HEAD_EDGE.toFixed(2)} + 0.64 * svQ.z + 0.42 * svD.z) + ${VOL_HEAD_MARGIN.toFixed(2)}
    );
    vec3 b = vec3(ext, ${VOL_HY.toFixed(3)}, ext);
    float s = svS.z;
    float uMin = 1e9;
    float uMax = -1e9;
    float vMin = 1e9;
    float vMax = -1e9;
    int hits = 0;
    for (int i = 0; i < 4; i++) {
      float s1 = (i == 0 || i == 2) ? -1.0 : 1.0;
      float s2 = i < 2 ? -1.0 : 1.0;
      if (abs(camF.x) > 1e-5) {
        float y = s1 * b.y;
        float z = s2 * b.z;
        float x = (s - camF.y * y - camF.z * z) / camF.x;
        if (abs(x) <= b.x + 1e-3) {
          vec3 q = vec3(x, y, z);
          float u = dot(q, camR);
          float v = dot(q, camU);
          uMin = min(uMin, u); uMax = max(uMax, u);
          vMin = min(vMin, v); vMax = max(vMax, v);
          hits++;
        }
      }
      if (abs(camF.y) > 1e-5) {
        float x = s1 * b.x;
        float z = s2 * b.z;
        float y = (s - camF.x * x - camF.z * z) / camF.y;
        if (abs(y) <= b.y + 1e-3) {
          vec3 q = vec3(x, y, z);
          float u = dot(q, camR);
          float v = dot(q, camU);
          uMin = min(uMin, u); uMax = max(uMax, u);
          vMin = min(vMin, v); vMax = max(vMax, v);
          hits++;
        }
      }
      if (abs(camF.z) > 1e-5) {
        float x = s1 * b.x;
        float y = s2 * b.y;
        float z = (s - camF.x * x - camF.y * y) / camF.z;
        if (abs(z) <= b.z + 1e-3) {
          vec3 q = vec3(x, y, z);
          float u = dot(q, camR);
          float v = dot(q, camU);
          uMin = min(uMin, u); uMax = max(uMax, u);
          vMin = min(vMin, v); vMax = max(vMax, v);
          hits++;
        }
      }
    }
    if (hits < 3) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }
    float pad = 0.03;
    float u = mix(uMin - pad, uMax + pad, position.x + 0.5);
    float v = mix(vMin - pad, vMax + pad, position.y + 0.5);
    wp = svP.xyz + camF * s + camR * u + camU * v;
  }
  vW = wp;
  vS = svS;
  vP = svP;
  vQ = svQ;
  vD = svD;
  vUv = position.xy;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  if (svS.y < 0.5) {
    // Window-depth span of one slice along camF so fragments can jitter their depth test cleanly.
    vec4 pShift = projectionMatrix * viewMatrix * vec4(wp + camF * svS.w, 1.0);
    vDzSlice = 0.5 * (pShift.z / max(pShift.w, 1e-4) - gl_Position.z / max(gl_Position.w, 1e-4));
  }
}
`;

export const SMOKE_VOL_FRAG = /* glsl */ `
precision highp sampler3D;
uniform sampler3D uNoise;
uniform sampler2D uLobes;
uniform float uSmokeTime;
uniform float uDensity;
uniform vec2 uArena;
uniform vec3 uSun;
uniform vec3 uKeyCol;
uniform vec3 uSkyCol;
varying vec3 vW;
varying vec4 vS;
varying vec4 vP;
varying vec4 vQ;
varying vec3 vD;
varying vec2 vUv;
varying float vRoll;
varying float vDzSlice;

const vec2 WIND = vec2(${WIND_X.toFixed(6)}, ${WIND_Z.toFixed(6)});
const vec2 WIND_P = vec2(-${WIND_Z.toFixed(6)}, ${WIND_X.toFixed(6)});

// Analytic height of the core dome (~1.78 m middle -> ~2.05-2.1 m with lumps, heads up to 2.4 m, ~0.5 m rim).
float baseDomeH(float roll) {
  return mix(1.05, 1.78, roll);
}

// Smooth-max union (log-sum-exp) of the base dome and the 14 moving sphere heads.
// Every head pushes positively outward; small fillet leaves crisp concave creases where heads meet.
float surfaceHeads(
  vec3 p, int row, float sdBase, vec3 nBase, float yStretch,
  out vec3 headN, out float headCrease
) {
  const float beta = 11.0; // ~0.09 m fillet so big heads separate cleanly with crisp creases
  float sdMax = sdBase;
  float wSum = 1.0;
  vec3 gSum = nBase;
  for (int i = 0; i < 14; i++) {
    vec4 L = texelFetch(uLobes, ivec2(i, row), 0); // xyz world centre, w world radius
    if (L.w <= 0.08) continue;
    vec3 q = p - L.xyz;
    vec3 qs = vec3(q.x, q.y * yStretch, q.z);
    float d2 = dot(qs, qs);
    float maxDist = L.w + 0.52 - min(sdMax, 0.40);
    if (maxDist <= 0.0 || d2 > maxDist * maxDist) continue;
    float d = sqrt(max(d2, 1e-8));
    vec3 gRaw = vec3(qs.x, qs.y * yStretch, qs.z) / d;
    float gLen = length(gRaw);
    vec3 gi = gLen > 1e-4 ? gRaw / gLen : vec3(0.0, 1.0, 0.0);
    float sd = (L.w - d) / max(gLen, 0.85);
    if (sd > sdMax) {
      float decay = exp(beta * (sdMax - sd));
      wSum = wSum * decay + 1.0;
      gSum = gSum * decay + gi;
      sdMax = sd;
    } else if (sd > sdMax - 0.52) {
      float w = exp(beta * (sd - sdMax));
      wSum += w;
      gSum += gi * w;
    }
  }
  float gLen = length(gSum);
  headN = gLen > 1e-4 ? gSum / gLen : vec3(0.0, 1.0, 0.0);
  headCrease = clamp(gLen / max(wSum, 1e-4), 0.0, 1.0);
  return sdMax + log(wSum) / beta;
}

// Soft directional shadow cast by neighboring big heads onto p along uSun (zero texture reads).
float headSunShadow(vec3 p, int row, float yStretch, vec3 dsN) {
  float shade = 1.0;
  for (int i = 0; i < 14; i++) {
    vec4 L = texelFetch(uLobes, ivec2(i, row), 0);
    if (L.w <= 0.14) continue;
    vec3 v = L.xyz - p;
    vec3 vs = vec3(v.x, v.y * yStretch, v.z);
    float t = dot(vs, dsN);
    if (t <= 0.24) continue;
    vec3 perp = vs - dsN * t;
    float h2 = dot(perp, perp);
    float maxH = L.w * 1.15 + 0.34 * t + 0.24;
    if (h2 > maxH * maxH) continue;
    float h = sqrt(h2);
    float pen = clamp(0.5 + 0.5 * (h - L.w * 0.90) / (0.30 * t + 0.22), 0.0, 1.0);
    float occ = (1.0 - pen * pen * (3.0 - 2.0 * pen)) * smoothstep(0.24, 0.62, t);
    shade = min(shade, 1.0 - 0.80 * occ);
  }
  return shade;
}

// Two-phase outward lump lookup on dome-projected coordinates so lumps never hollow into caves.
vec2 lumpSample(vec3 pA, vec3 pB, float w0) {
  return mix(texture(uNoise, pB).rg, texture(uNoise, pA).rg, w0);
}

void main() {
  if (vW.x < 0.0 || vW.z < 0.0 || vW.x > uArena.x || vW.z > uArena.y) discard;
  float seed = vQ.x;
  float ageSec = vQ.y;
  float endErode = vQ.z;
  float fadeAlpha = vQ.w;
  if (fadeAlpha <= 0.004) discard;

  float alpha;
  vec3 col;
  if (vS.y > 0.5) {
    // Contact shadow drawn strictly underneath all volume slices.
    float r = length(vUv) * 2.0;
    if (r > 1.0) discard;
    float n = texture(uNoise, vec3(vUv * 1.6 + seed * 3.1, uSmokeTime * 0.03 + seed)).r;
    float sh = smoothstep(0.05, 0.72, (1.0 - r) + (n - 0.5) * 0.42 - endErode * 0.90) * (1.0 - smoothstep(0.76, 1.0, r));
    alpha = sh * 0.16 * fadeAlpha * (1.0 - vD.z * 0.45);
    col = vec3(0.0);
    gl_FragDepth = gl_FragCoord.z;
  } else {
    int row = int(vS.x + 0.5);
    vec2 center = vP.xz;
    float R = vP.w;
    float sliceThick = vS.w;
    float roll = vRoll;
    float dispPush = vD.z;

    // Separate mild sample jitter on standing smoke from stronger jitter while dissolving so slices never band.
    float rawJit = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5;
    vec3 camF = vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
    float pJitScale = mix(0.25, 0.72, clamp(endErode + dispPush, 0.0, 1.0));
    vec3 p = vW + camF * rawJit * sliceThick * pJitScale;
    if (p.y < ${VOL_Y_MIN.toFixed(2)} || p.y > ${(VOL_Y_MAX - 0.01).toFixed(2)}) discard;

    // Safety radial bound encloses both the 1.21 R wisp veil and every head (+ lump + log(2)/11 + edge push + shear).
    float footM = max(
      R * (1.23 + 0.25 * endErode),
      R * (${VOL_HEAD_EDGE.toFixed(2)} + 0.64 * endErode + 0.42 * dispPush) + ${VOL_HEAD_MARGIN.toFixed(2)}
    );
    float rDist = length(p.xz - center);
    float rRaw = rDist / max(R, 0.20);
    if (rDist > footM) discard;

    // Gentle downwind lean while standing; stronger downwind drift as the end cloud tears into wisps.
    float hBase = baseDomeH(roll);
    float upNorm = clamp(p.y / max(hBase + 0.85, 0.5), 0.0, 1.0);
    vec2 shear = WIND * (upNorm * (0.06 + 0.65 * endErode) + endErode * 0.28) * R * 0.26;
    vec3 pSh = vec3(p.x - shear.x, p.y, p.z - shear.y);
    vec2 relXZ = pSh.xz - center;
    float rLen = length(relXZ);
    vec2 dirXZ = rLen > 1e-4 ? relXZ / rLen : vec2(1.0, 0.0);

    // Quick sky reject above the dome before walking lobes; shift radius by the metre margin
    // (lump + smooth-max + edge push) and end-of-life drift so small clouds and shoulders never nick.
    float rNormRaw = rLen / max(R, 0.25);
    float rCap = max(0.0, rLen - ${VOL_HEAD_MARGIN.toFixed(2)}) / max(R, 0.25) - 0.39 * endErode;
    float skyCap = mix(1.55, ${(VOL_Y_MAX - 0.01).toFixed(2)}, 1.0 - smoothstep(0.75, 1.15, rCap));
    if (dispPush < 0.01 && pSh.y > skyCap) discard;

    // Pure smooth base dome (zero radial flutes); big heads + gentle outer contour wobble break the circle.
    float R_base = R * 0.94;
    float qx = rLen / max(R_base, 0.25);
    float qy = max(pSh.y, 0.0) / max(hBase, 0.25);
    float rho = length(vec2(qx, qy));
    float rhoInv = 1.0 / max(rho, 1e-4);
    vec3 P0 = vec3(relXZ.x * rhoInv, max(pSh.y, 0.0) * rhoInv, relXZ.y * rhoInv);
    vec3 gBaseRaw = vec3(dirXZ.x * (qx * rhoInv) / max(R_base, 0.25), (qy * rhoInv) / max(hBase, 0.25), dirXZ.y * (qx * rhoInv) / max(R_base, 0.25));
    float gbLen = length(gBaseRaw);
    vec3 nBase = gbLen > 1e-4 ? gBaseRaw / gbLen : vec3(0.0, 1.0, 0.0);
    float sdBase = (1.0 - rho) / max(gbLen, 1e-4);

    // Early reject in empty outer sky where neither big heads nor low veil exist.
    if (dispPush < 0.01 && (sdBase < -1.25 && p.y > 1.15)) discard;

    // Tier 1: big billowing heads driven by the 14 moving JS lobes packed across the whole cloud.
    const float yStretch = 1.10;
    vec3 headN;
    float headCrease;
    float headSD = surfaceHeads(pSh, row, sdBase, nBase, yStretch, headN, headCrease);
    if (dispPush < 0.01 && headSD < -0.95 && p.y > 1.12) discard;

    // Fast path for deep interior core slices (skips 3D lump/gradient/shadow fetches behind opaque surface).
    bool deepCore = (headSD > 0.54 && endErode < 0.03 && dispPush < 0.03);
    float distIn = headSD;
    float lumpDisp = 0.0;
    float lumpVal = 0.6;
    float w0 = 0.0;
    vec3 qA = vec3(0.0);
    vec3 qB = vec3(0.0);
    float lumpScale = 0.34;
    float lumpAmp = 0.27 * (0.45 + 0.55 * roll);
    float bodyDens = 1.0;
    float veilDens = 0.0;
    float wispN = 0.5;
    float tunnelCut = 0.0;
    float rimPile = 0.0;
    float edgeField = headSD;

    if (!deepCore) {
      // Gentle world-space wobble (~+-0.26 m) only near the outer edge so the interior stays purely billowing heads.
      float rimW = smoothstep(0.68, 1.02, rNormRaw);
      float contour = texture(uNoise, vec3(relXZ * 0.09 + seed * 1.7, seed * 2.3 + uSmokeTime * 0.014)).r;
      float edgePush = (contour - 0.48) * 0.54 * roll * rimW;

      // Tier 2: 0.4-0.7 m outward rounded caps (CELLS=5 -> 1/(5*0.34) = 0.59 m) at ~1/3 strength.
      // Sample on smooth dome-projected P0 + at most 0.16 of depth so every lump is solid outward, never a cave.
      float depthIn = clamp(max(headSD, sdBase), 0.0, 1.4);
      vec3 pProj = P0 - nBase * (depthIn * 0.16);
      float ph0 = fract(uSmokeTime / 5.2 + seed);
      float ph1 = fract(ph0 + 0.5);
      w0 = 0.5 - 0.5 * cos(ph0 * 6.2831853);
      vec3 rollDir = vec3(WIND.x * 0.14, 0.16, WIND.y * 0.14);
      vec3 lBase = pProj * lumpScale + vec3(seed * 1.7, seed * 2.3, seed * 3.1);
      qA = lBase - rollDir * (ph0 * 0.85);
      qB = lBase - rollDir * (ph1 * 0.85) + vec3(0.41, 0.23, 0.57);
      vec2 nL = lumpSample(qA, qB, w0);
      lumpVal = nL.g;
      // Convert linear cone (1 - d) into a rounded spherical cap sqrt(1 - d^2) so crests are plump, not spiky.
      float cap = sqrt(max(1.0 - (1.0 - nL.g) * (1.0 - nL.g), 0.0));
      lumpDisp = cap * lumpAmp;

      distIn = headSD + lumpDisp + edgePush;
      float nearEdge = 1.0 - smoothstep(0.05, 0.55, max(distIn, 0.0));
      if (nearEdge > 0.02 || endErode > 0.01) {
        vec2 wDrift = WIND * (uSmokeTime * 0.10);
        vec3 wPos = vec3(dot(relXZ, WIND) * 0.20, pSh.y * 0.34, dot(relXZ, WIND_P) * 0.52)
          - vec3(wDrift.x, -uSmokeTime * 0.02, wDrift.y) + vec3(seed * 2.1, seed * 0.5, seed * 3.7);
        vec2 wn = texture(uNoise, wPos).rg;
        wispN = wn.r * 0.65 + wn.g * 0.35;
      }

      // HE blast dispersal: ragged tunnel punched along dispDir with a piled billowing rim.
      if (dispPush > 0.005) {
        vec2 dDir = vD.xy;
        vec2 dPerp = vec2(-dDir.y, dDir.x);
        float along = dot(p.xz - center, dDir) / max(R, 0.20);
        float perp = abs(dot(p.xz - center, dPerp)) / max(R, 0.20);
        float tunnelR = mix(0.20, 0.88, dispPush) * (0.72 + 0.56 * nL.r);
        float entry = max(0.0, -along - 0.25) * 0.65;
        float dAxis = perp + entry;
        tunnelCut = (1.0 - smoothstep(tunnelR * 0.42, tunnelR * 1.05, dAxis)) * smoothstep(0.0, 0.14, dispPush) * 2.2;
        float rimOff = (dAxis - tunnelR * 1.02) / 0.26;
        rimPile = exp(-rimOff * rimOff) * dispPush * 0.48 * smoothstep(0.18, 0.72, nL.g);
      }

      // End of life (last 1.5 s): body thins, widens its soft edge, and tears into downwind wisps (no hard chunks).
      float shredCut = 0.0;
      if (endErode > 0.005) {
        vec3 sPos = vec3(dot(relXZ, WIND) * 0.16, pSh.y * 0.30, dot(relXZ, WIND_P) * 0.34)
          - vec3(endErode * 0.72, -endErode * 0.08, 0.0) + vec3(seed * 3.1, seed * 1.3, seed * 2.9);
        vec2 sn = texture(uNoise, sPos).rg;
        float tears = sn.r * 0.54 + wispN * 0.46;
        shredCut = endErode * (0.40 + 1.55 * max(tears - 0.30, 0.0));
      }

      edgeField = distIn - tunnelCut + rimPile - shredCut;
      // Soft edge over 0.26-0.46 m while standing, widening into wisps while dissolving.
      float edgeW = mix(mix(0.26, 0.46, smoothstep(0.40, 0.94, qx)), 0.78, endErode);
      bodyDens = smoothstep(0.0, edgeW, edgeField) * smoothstep(0.02, 0.08 + sliceThick * 0.18, p.y);

      // Part 2 of edge: patchy thin veil of torn wisps (alpha 0.08..0.30, never > 0.34) up to 1.20 R in some places, 0 in others.
      if (distIn < 0.18 && distIn > -1.45 && rRaw > 0.74 && rRaw < 1.22 && dispPush < 0.20) {
        float windBias = dot(dirXZ, WIND) * 0.52;
        float patchN = texture(uNoise, vec3(dirXZ * 1.05 + seed * 2.1, seed * 1.7 + uSmokeTime * 0.015)).r;
        float azMask = smoothstep(0.48, 0.76, patchN + windBias * 0.55);
        float maxReach = mix(1.00, 1.21, azMask);
        float radialFade = (1.0 - smoothstep(0.92, maxReach, rRaw)) * smoothstep(0.74, 0.96, rRaw);
        float lowFade = smoothstep(0.02, 0.10, p.y) * (1.0 - smoothstep(0.30, 1.10, p.y));
        float wispMask = smoothstep(0.32, 0.68, wispN);
        veilDens = azMask * radialFade * lowFade * wispMask * (1.0 - endErode * 0.25);
      }

      if (bodyDens < 0.008 && veilDens < 0.008) discard;
    }

    // Gradient of Tier 2 rounded caps only in visible outer skin (crisp cauliflower facets on bold big heads).
    float teamView = smoothstep(0.76, 0.95, uDensity);
    bool inSkin = (!deepCore && bodyDens > 0.015 && distIn < 0.50);
    const float ge = 0.038;
    vec3 gLump = vec3(0.0);
    if (inSkin) {
      float wb = smoothstep(0.30, 0.70, w0);
      if (wb > 0.02) {
        float bA = texture(uNoise, qA).g;
        gLump += vec3(
          texture(uNoise, qA + vec3(ge, 0.0, 0.0)).g - bA,
          texture(uNoise, qA + vec3(0.0, ge, 0.0)).g - bA,
          texture(uNoise, qA + vec3(0.0, 0.0, ge)).g - bA
        ) * wb;
      }
      if (wb < 0.98) {
        float bB = texture(uNoise, qB).g;
        gLump += vec3(
          texture(uNoise, qB + vec3(ge, 0.0, 0.0)).g - bB,
          texture(uNoise, qB + vec3(0.0, ge, 0.0)).g - bB,
          texture(uNoise, qB + vec3(0.0, 0.0, ge)).g - bB
        ) * (1.0 - wb);
      }
      gLump *= (lumpAmp * lumpScale / ge);
    }
    vec3 gTan = gLump - headN * dot(gLump, headN);
    // Keep secondary lump tilt restrained so the 10-12 big heads clearly carry the lighting at play zoom.
    vec3 nRaw = headN - gTan * 0.82;
    float nLen = length(nRaw);
    vec3 N = nLen > 1e-4 ? nRaw / nLen : vec3(0.0, 1.0, 0.0);

    // Wrapped diffuse on the displaced normal; crisp bright crest (0.55) vs neutral lee (0.24) (~2.29:1).
    float diff = clamp((dot(N, uSun) + 0.14) / 1.14, 0.0, 1.0);
    float sunSh = 1.0;
    if (inSkin && diff > 0.06 && endErode < 0.75) {
      vec3 dirS = vec3(uSun.x, uSun.y * yStretch, uSun.z);
      vec3 dsN = dirS / max(length(dirS), 1e-4);
      sunSh = mix(headSunShadow(pSh, row, yStretch, dsN), 1.0, endErode * 0.85);
    }
    float macroSun = smoothstep(-0.85, 0.85, dot(nBase, uSun));
    // Thin dark creases where big heads meet; subtle hint between secondary knuckles (no mottled dots).
    float hCrease = mix(mix(0.56, 1.0, smoothstep(0.36, 0.88, headCrease)), 1.0, endErode * 0.85);
    float lCrease = mix(mix(0.92, 1.0, smoothstep(0.08, 0.34, lumpVal)), 1.0, endErode * 0.90);
    float creaseAO = hCrease * lCrease;
    float groundAO = mix(0.90, 1.0, smoothstep(0.0, 0.42, p.y));

    float fresh = 1.0 - smoothstep(0.08, 0.70, ageSec);
    float litAmt = clamp(smoothstep(0.05, 0.76, diff) * mix(0.32, 1.08, sunSh) * mix(0.90, 1.06, macroSun) * (1.0 + 0.06 * fresh), 0.0, 1.0);
    vec3 sunTint = mix(vec3(1.0), uKeyCol, 0.08);
    vec3 shadeTint = mix(vec3(0.92, 0.95, 1.00), uSkyCol, 0.08);
    // Keep dissolving wisps airy light neutral grey so shreds stay legible against dark floors.
    vec3 leeCol = shadeTint * mix(0.24, 0.50, endErode) * groundAO;
    vec3 crestCol = sunTint * mix(0.55, 0.62, endErode);
    vec3 bodyCol = clamp(mix(leeCol, crestCol, litAmt) * creaseAO, vec3(0.155, 0.162, 0.172), vec3(0.62));

    // Soft neutral shade for the wispy edge veil.
    vec3 veilCol = mix(shadeTint * 0.38, sunTint * 0.52, smoothstep(-0.4, 0.7, dot(nBase, uSun)) * 0.7 + 0.2);

    // Optical thickness:
    // - Team view: opaque core so soldiers inside show through <= 0.05 and floor cover >= 90%.
    // - All-seeing view: monotonic exponential skin avoids concentric rings while keeping soldiers at 0.22-0.30.
    // - End of life (last 1.5 s): Beer-Lambert thinning drops total accumulated alpha below 0.15 in last 0.3 s.
    float endRem = clamp(1.0 - endErode, 0.0, 1.0);
    float endThin = pow(max(endRem, 1e-4), 2.05);
    float shellAll = exp(-max(distIn, 0.0) * 2.15);
    float sigmaAll = 5.65 * shellAll;
    float sigmaTeam = 19.5 * mix(1.15, 1.0, smoothstep(0.08, 0.55, p.y));
    float teamBlend = teamView * (1.0 - smoothstep(0.0, 0.65, endErode));
    float sigma = mix(sigmaAll, sigmaTeam, teamBlend) * mix(1.0, 1.55, fresh) * endThin;

    float bodyA = 1.0 - exp(-bodyDens * sigma * sliceThick);
    // Veil stays strictly under 0.30 while standing and fades cleanly under 0.15 in the last 0.3 s.
    float veilEnd = pow(max(endRem, 1e-4), 1.4);
    float veilA = veilDens * 0.56 * veilEnd * (1.0 - exp(-2.4 * sliceThick));
    alpha = (bodyA + veilA * (1.0 - bodyA)) * fadeAlpha;
    col = (bodyA + veilA * (1.0 - bodyA)) > 1e-4
      ? (bodyCol * bodyA + veilCol * veilA * (1.0 - bodyA)) / (bodyA + veilA * (1.0 - bodyA))
      : bodyCol;
    gl_FragDepth = clamp(gl_FragCoord.z + rawJit * vDzSlice, 0.0, 1.0);
  }
  if (alpha < 0.004) discard;
  gl_FragColor = vec4(col, min(alpha, 1.0));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.rgb *= gl_FragColor.a;
}
`;

export function createSmokeSystem(ctx) {
  const {
    scene, camera, low, tg, tm, quadIndex, quadPos,
    uTime, uPx, uArena, uSun, uKeyCol, uSkyCol, getFrameNo,
    getRecentHeBlast = null, onSmokeDisperse = null, warmDraws = 2,
  } = ctx;

  const PUFFS = low ? 7 : 14;
  const SMOKE_INST = MAX_SMOKES * (PUFFS + 3);
  const smokeP = new Float32Array(SMOKE_INST * 4);
  const smokeQ = new Float32Array(SMOKE_INST * 4);
  const smokeR = new Float32Array(SMOKE_INST * 4);
  const smokeGeom = tg(new THREE.InstancedBufferGeometry());
  smokeGeom.setIndex(quadIndex);
  smokeGeom.setAttribute('position', quadPos);
  const smokeAttrP = new THREE.InstancedBufferAttribute(smokeP, 4).setUsage(THREE.DynamicDrawUsage);
  const smokeAttrQ = new THREE.InstancedBufferAttribute(smokeQ, 4).setUsage(THREE.DynamicDrawUsage);
  const smokeAttrR = new THREE.InstancedBufferAttribute(smokeR, 4).setUsage(THREE.DynamicDrawUsage);
  smokeGeom.setAttribute('sP', smokeAttrP);
  smokeGeom.setAttribute('sQ', smokeAttrQ);
  smokeGeom.setAttribute('sR', smokeAttrR);
  smokeGeom.instanceCount = 0;

  const uDensity = { value: 0.7 };
  const uSmokeTime = { value: 0 };
  const uVolActive = { value: low ? 0 : 1 };

  const smokeMat = tm(new THREE.ShaderMaterial({
    uniforms: {
      uTime, uDensity, uPx, uArena, uSun, uKeyCol, uSkyCol, uVolActive,
      uAlbedo: { value: new THREE.Color(0xffffff) },
    },
    defines: { OCTAVES: low ? 2 : 4 },
    vertexShader: SMOKE_VERT,
    fragmentShader: SMOKE_FRAG,
    transparent: true,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    toneMapped: true,
    side: THREE.DoubleSide,
  }));
  const smokeMesh = new THREE.Mesh(smokeGeom, smokeMat);
  smokeMesh.frustumCulled = false;
  smokeMesh.visible = false;
  smokeMesh.renderOrder = 18;
  scene.add(smokeMesh);

  // Volume mesh + lobe/noise textures exist only on medium/high (low stays procedural billboards).
  let smokeVolume = null;
  let volGeom = null;
  let volAttrS = null;
  let volAttrP = null;
  let volAttrQ = null;
  let volAttrD = null;
  let volS = null;
  let volP = null;
  let volQ = null;
  let volD = null;
  let volOrder = null;
  let volKey = null;
  let cloudSliceSpan = null;
  let lobeData = null;
  let lobeTex = null;
  let noiseTex = null;
  let volWarmUp = 0;

  const VOL_SLICE_MAX = MAX_SMOKES * VOL_SLICES;
  const VOL_INST = MAX_SMOKES + VOL_SLICE_MAX;

  if (!low) {
    volS = new Float32Array(VOL_INST * 4);
    volP = new Float32Array(VOL_INST * 4);
    volQ = new Float32Array(VOL_INST * 4);
    volD = new Float32Array(VOL_INST * 3);
    volOrder = new Uint16Array(VOL_SLICE_MAX);
    volKey = new Float32Array(VOL_SLICE_MAX);
    cloudSliceSpan = new Float32Array(MAX_SMOKES * 2); // dMax, sliceThick
    lobeData = new Float32Array(LOBE_TEX_W * MAX_SMOKES * 4);

    // Warm-up slot uses row -1 so nothing draws while the GPU compiles the shader on frame 1.
    volS[0] = -1;
    volGeom = tg(new THREE.InstancedBufferGeometry());
    volGeom.setIndex(quadIndex);
    volGeom.setAttribute('position', quadPos);
    volAttrS = new THREE.InstancedBufferAttribute(volS, 4).setUsage(THREE.DynamicDrawUsage);
    volAttrP = new THREE.InstancedBufferAttribute(volP, 4).setUsage(THREE.DynamicDrawUsage);
    volAttrQ = new THREE.InstancedBufferAttribute(volQ, 4).setUsage(THREE.DynamicDrawUsage);
    volAttrD = new THREE.InstancedBufferAttribute(volD, 3).setUsage(THREE.DynamicDrawUsage);
    volGeom.setAttribute('svS', volAttrS);
    volGeom.setAttribute('svP', volAttrP);
    volGeom.setAttribute('svQ', volAttrQ);
    volGeom.setAttribute('svD', volAttrD);
    volGeom.instanceCount = warmDraws > 0 ? 1 : 0;

    noiseTex = new THREE.Data3DTexture(buildBlastNoise(32), 32, 32, 32);
    noiseTex.format = THREE.RGFormat;
    noiseTex.minFilter = noiseTex.magFilter = THREE.LinearFilter;
    noiseTex.wrapS = noiseTex.wrapT = noiseTex.wrapR = THREE.RepeatWrapping;
    noiseTex.unpackAlignment = 1;
    noiseTex.needsUpdate = true;

    lobeTex = new THREE.DataTexture(lobeData, LOBE_TEX_W, MAX_SMOKES, THREE.RGBAFormat, THREE.FloatType);
    lobeTex.minFilter = THREE.NearestFilter;
    lobeTex.magFilter = THREE.NearestFilter;
    lobeTex.generateMipmaps = false;
    lobeTex.wrapS = THREE.ClampToEdgeWrapping;
    lobeTex.wrapT = THREE.ClampToEdgeWrapping;
    lobeTex.unpackAlignment = 1;
    lobeTex.needsUpdate = true;

    const volMat = tm(new THREE.ShaderMaterial({
      uniforms: {
        uNoise: { value: noiseTex },
        uLobes: { value: lobeTex },
        uSmokeTime,
        uDensity,
        uArena,
        uSun,
        uKeyCol,
        uSkyCol,
      },
      vertexShader: SMOKE_VOL_VERT,
      fragmentShader: SMOKE_VOL_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      toneMapped: true,
      side: THREE.DoubleSide,
    }));
    // No tt() helper in createSmokeSystem ctx, so tie texture lifetime directly to the material.
    volMat.addEventListener('dispose', () => {
      noiseTex.dispose();
      lobeTex.dispose();
    });

    smokeVolume = new THREE.Mesh(volGeom, volMat);
    smokeVolume.name = 'smokeVolume';
    smokeVolume.frustumCulled = false;
    smokeVolume.visible = warmDraws > 0;
    smokeVolume.renderOrder = 17.5; // above layerAdd (17), below smokeMesh tactical ring (18)
    scene.add(smokeVolume);
    volWarmUp = warmDraws;
  }

  // Per-cloud state, keyed by position (frame smoke ids are list indices and get reused).
  const smokeSlots = [];
  for (let i = 0; i < MAX_SMOKES; i++) {
    smokeSlots.push({
      x: -999, y: -999, visR: 0, startR: 0, targetR: 0, rAge: 0.05,
      visTtl: 80, startTtl: 80, targetTtl: 80, ttlAge: 0.05, seen: -999,
      prevTtl: -1, dispAge: -1, dispDur: 0.85, dispStartTtl: -1, dispRate: 1,
      dispStr: 0, dispDx: 1, dispDz: 0,
      dispStartEnd: 0, dispStartFadeIn: 1,
    });
  }
  function clearDispersal(s) {
    s.dispAge = -1;
    s.dispDur = 0.85;
    s.dispStartTtl = -1;
    s.dispRate = 1;
    s.dispStr = 0;
    s.dispDx = 1;
    s.dispDz = 0;
    s.dispStartEnd = 0;
    s.dispStartFadeIn = 1;
  }
  const _blastDir = { x: 1, z: 0, found: false };
  let smokeTime = 0;
  const puffKey = low ? new Float32Array(SMOKE_INST) : null;
  const puffOrder = low ? new Uint16Array(SMOKE_INST) : null;
  // per cloud (17 floats): visR, endErode, fadeIn, seed, R, ttlFrac, ringEnd, dispPush, dispErode,
  //                        dispDx, dispDz, dispGlow, ageSec, fadeAlpha, roll, sx, sz
  const puffTmp = new Float32Array(MAX_SMOKES * 17);
  // per puff (10 floats): x y z radius seed opacity erosion shade domeX domeZ
  const puffScratch = new Float32Array(SMOKE_INST * 10);
  const _camF = new THREE.Vector3();

  function smokeSlotFor(x, y, ttl, R, frameNo) {
    let free = 0;
    let oldest = Infinity;
    for (let i = 0; i < MAX_SMOKES; i++) {
      const s = smokeSlots[i];
      if (s.seen >= 0 && Math.abs(s.x - x) < 0.01 && Math.abs(s.y - y) < 0.01 && s.seen >= frameNo - 2) return s;
      if (s.seen < oldest) { oldest = s.seen; free = i; }
    }
    const s = smokeSlots[free];
    s.x = x;
    s.y = y;
    s.visR = R;
    s.startR = R;
    s.targetR = R;
    s.rAge = 0.05;
    s.visTtl = ttl;
    s.startTtl = ttl;
    s.targetTtl = ttl;
    s.ttlAge = 0.05;
    s.seen = -999;
    s.prevTtl = ttl;
    clearDispersal(s);
    return s;
  }

  function updateSmoke(
    frame, dt, honest, paused = false, allowDisperse = true,
    isSmallStep = null, tickGapSec = 0.05, stepTicks = 0,
  ) {
    const smokes = frame.smokes || [];
    const nSm = Math.min(smokes.length, MAX_SMOKES);
    smokeMesh.visible = nSm > 0;
    if (nSm === 0) {
      smokeGeom.instanceCount = 0;
      for (let i = 0; i < MAX_SMOKES; i++) {
        smokeSlots[i].seen = -999;
        clearDispersal(smokeSlots[i]);
      }
      if (smokeVolume) {
        if (volWarmUp > 0) {
          if (--volWarmUp === 0) smokeVolume.visible = false;
          volGeom.instanceCount = volWarmUp > 0 ? 1 : 0;
        } else {
          smokeVolume.visible = false;
          volGeom.instanceCount = 0;
        }
      }
      return;
    }

    const stepDt = paused ? 0 : Math.max(0, Number.isFinite(dt) ? dt : 0);
    const hasCallerStep = typeof isSmallStep === 'boolean';
    const rampDur = (hasCallerStep && Number.isFinite(tickGapSec) && tickGapSec > 1e-4)
      ? clamp(tickGapSec, 1e-3, 0.6)
      : 0.05;
    const callerTicks = Number.isFinite(stepTicks) && stepTicks > 0 ? stepTicks : 0;
    smokeTime += stepDt;
    uSmokeTime.value = smokeTime;
    uDensity.value = honest ? 0.97 : 0.74;

    const frameNo = getFrameNo();
    camera.getWorldDirection(_camF).negate(); // toward the viewer
    const absFx = Math.abs(_camF.x);
    const absFy = Math.abs(_camF.y);
    const absFz = Math.abs(_camF.z);

    let flat = 0;
    // Pass 1: per-cloud state, ground shadows (mode 2) and low-tier ground haze (mode 1).
    for (let i = 0; i < nSm; i++) {
      const sm = smokes[i];
      const sx = Number.isFinite(sm.x) ? sm.x : 0;
      const sz = Number.isFinite(sm.y) ? sm.y : 0;
      const R = Number.isFinite(sm.r) && sm.r > 0 ? sm.r : 3.4;
      const ttl = Number.isFinite(sm.ttl) ? clamp(sm.ttl, 0, SMOKE_TTL_TICKS) : 80;
      const slot = smokeSlotFor(sx, sz, ttl, R, frameNo);
      const seed = hash01(sx * 3.1 + sz * 7.7);

      const isNew = slot.seen < 0 || slot.seen < frameNo - 2;
      const ttlDrop = slot.prevTtl - ttl;
      const isLiveBlast = !isNew && allowDisperse && !paused && (!hasCallerStep || isSmallStep) && ttlDrop >= 10;
      // Prefer the caller's smallStep contract when provided; otherwise match vfx.js's step <= 3 rule.
      const isScrub = isNew || (hasCallerStep
        ? (!isSmallStep || ttl > slot.prevTtl)
        : (ttl > slot.prevTtl || (ttlDrop > 3 && !isLiveBlast)));

      let justBlasted = false;
      if (isScrub) {
        clearDispersal(slot);
      } else if (isLiveBlast && slot.dispAge < 0) {
        const cutFrac = clamp(ttlDrop / 90, 0.45, 1.0);
        const prevBaseRaw = clamp(slot.visTtl / 30, 0, 1);
        const prevBaseEnd = prevBaseRaw * prevBaseRaw * (3 - 2 * prevBaseRaw);
        const prevAgeSec = clamp((SMOKE_TTL_TICKS - slot.visTtl) / TICKS_PER_SEC, 0, 8.0);
        justBlasted = true;
        slot.dispAge = 0;
        slot.dispStartTtl = ttl;
        slot.dispDur = clamp(ttl / TICKS_PER_SEC, 0.05, 1.0);
        slot.dispRate = hasCallerStep
          ? clamp((Math.max(1, callerTicks) / TICKS_PER_SEC) / rampDur, 0.05, 8.0)
          : 1;
        slot.dispStr = cutFrac;
        slot.dispStartEnd = Math.min(0.92, prevBaseEnd);
        slot.dispStartFadeIn = slot.prevTtl > 0 ? clamp(prevAgeSec / 0.05, 0.55, 1) : 0;
        if (typeof getRecentHeBlast === 'function' && getRecentHeBlast(sx, sz, _blastDir)) {
          slot.dispDx = _blastDir.x;
          slot.dispDz = _blastDir.z;
        } else {
          const fallbackAng = seed * 6.2831853;
          slot.dispDx = Math.cos(fallbackAng);
          slot.dispDz = Math.sin(fallbackAng);
        }
        if (typeof onSmokeDisperse === 'function') {
          onSmokeDisperse(sx, sz, slot.dispDx, slot.dispDz, R, cutFrac);
        }
      }

      // Snap visual radius and ttl only on scrubs/jumps (or scrubbing while paused);
      // otherwise ramp linearly over the real wall gap between tick frames (0.25x to 4x).
      const pausedScrub = paused && (ttl !== slot.prevTtl || Math.abs(R - slot.targetR) > 1e-4);
      if (isScrub || pausedScrub) {
        slot.visR = R;
        slot.startR = R;
        slot.targetR = R;
        slot.rAge = rampDur;
        slot.visTtl = ttl;
        slot.startTtl = ttl;
        slot.targetTtl = ttl;
        slot.ttlAge = rampDur;
      } else {
        if (Math.abs(R - slot.targetR) > 1e-4) {
          slot.startR = slot.visR;
          slot.targetR = R;
          slot.rAge = 0;
        }
        if (stepDt > 0 && slot.visR !== slot.targetR) {
          slot.rAge = Math.min(rampDur, slot.rAge + stepDt);
          slot.visR = slot.rAge >= rampDur
            ? slot.targetR
            : slot.startR + (slot.targetR - slot.startR) * (slot.rAge / rampDur);
        }
        if (Math.abs(ttl - slot.targetTtl) > 1e-4) {
          slot.startTtl = slot.visTtl;
          slot.targetTtl = ttl;
          slot.ttlAge = 0;
        }
        if (stepDt > 0 && slot.visTtl !== slot.targetTtl) {
          slot.ttlAge = Math.min(rampDur, slot.ttlAge + stepDt);
          slot.visTtl = slot.ttlAge >= rampDur
            ? slot.targetTtl
            : slot.startTtl + (slot.targetTtl - slot.startTtl) * (slot.ttlAge / rampDur);
        }
      }
      const visR = slot.visR;
      const visTtl = slot.visTtl;

      slot.prevTtl = ttl;
      slot.seen = frameNo;

      const dispersed = slot.dispAge >= 0;
      let dispPush = 0;
      let dispErode = 0;
      let dispGlow = 0;
      let shockHold = 0;
      let shockFade = 0;
      if (dispersed) {
        const simElapsed = slot.dispStartTtl >= 0
          ? Math.max(0, (slot.dispStartTtl - ttl) / TICKS_PER_SEC)
          : 0;
        if (hasCallerStep && !paused && callerTicks > 0 && !justBlasted) {
          slot.dispRate = clamp((callerTicks / TICKS_PER_SEC) / rampDur, 0.05, 8.0);
        }
        if (ttl <= 0) {
          slot.dispAge = slot.dispDur;
        } else if (paused) {
          slot.dispAge = Math.min(slot.dispDur, Math.max(slot.dispAge, simElapsed));
        } else if (!justBlasted) {
          const rate = hasCallerStep ? slot.dispRate : 1;
          slot.dispAge = Math.min(slot.dispDur, Math.max(slot.dispAge + stepDt * rate, simElapsed));
        }
        const dispU = clamp(slot.dispAge / slot.dispDur, 0, 1);
        const inv = 1 - dispU;
        dispPush = (1 - inv * inv * Math.sqrt(inv)) * slot.dispStr;
        dispErode = dispU * 0.65 * slot.dispStr;
        dispGlow = inv * inv * slot.dispStr;
        // Once torn, keep torn-bank body and light through ~60% of dispDur while fadeOut closes smoothly to 0 at ttl 0.
        const holdU = dispU * dispU;
        shockHold = ttl > 0 ? Math.sqrt(Math.max(0, 1 - holdU)) * slot.dispStartEnd : 0;
        shockFade = ttl > 0 ? (1 - holdU * holdU * (3 - 2 * holdU)) * slot.dispStartEnd : 0;
      }

      // Every life phase derives from ttl (ramped over 1 tick while live) so scrubbing lands accurately.
      const ageSec = clamp((SMOKE_TTL_TICKS - visTtl) / TICKS_PER_SEC, 0, 8.0);
      const rollU = clamp(ageSec / 0.65, 0, 1);
      const roll = 1 - Math.pow(1 - rollU, 2.2);
      const baseEndRaw = clamp(visTtl / 30, 0, 1); // last 1.5 s thins and tears into downwind wisps
      const baseEndT = baseEndRaw * baseEndRaw * (3 - 2 * baseEndRaw);
      const endT = dispersed ? shockHold : baseEndT;
      const endErode = 1 - endT;
      const rawFadeIn = ttl > 0 ? clamp(ageSec / 0.05, 0.55, 1) : 0;
      const fadeIn = dispersed ? Math.min(slot.dispStartFadeIn, rawFadeIn) : rawFadeIn;
      // Smooth Beer-Lambert thinning in sigma does the heavy lifting; fadeOut closes the final ~0.4 s cleanly to 0.
      const fadeU = clamp(visTtl / 8, 0, 1);
      const fadeOut = dispersed ? shockFade : fadeU * fadeU * (3 - 2 * fadeU);
      const fadeAlpha = fadeIn * fadeOut;
      const ttlFrac = clamp(ttl / SMOKE_TTL_TICKS, 0, 1);
      const ringEnd = clamp(ttl / 10, 0, 1);

      const base = i * 17;
      puffTmp[base] = visR;
      puffTmp[base + 1] = endErode;
      puffTmp[base + 2] = fadeIn;
      puffTmp[base + 3] = seed;
      puffTmp[base + 4] = R;
      puffTmp[base + 5] = ttlFrac;
      puffTmp[base + 6] = ringEnd;
      puffTmp[base + 7] = dispPush;
      puffTmp[base + 8] = dispErode;
      puffTmp[base + 9] = slot.dispDx;
      puffTmp[base + 10] = slot.dispDz;
      puffTmp[base + 11] = dispGlow;
      puffTmp[base + 12] = ageSec;
      puffTmp[base + 13] = fadeAlpha;
      puffTmp[base + 14] = roll;
      puffTmp[base + 15] = sx;
      puffTmp[base + 16] = sz;

      const erosion = endErode * 1.15 + dispErode;
      // shadow (mode 2) — drawn on smokeMesh on low; smokeVolume draws it underneath on medium/high
      let o = (flat++) * 4;
      smokeP[o] = sx - SUN_DIR.x * 1.2 * roll;
      smokeP[o + 1] = 0.05;
      smokeP[o + 2] = sz - SUN_DIR.z * 1.2 * roll;
      smokeP[o + 3] = visR * (0.48 + 0.56 * roll + 0.22 * dispPush);
      smokeQ[o] = seed;
      smokeQ[o + 1] = 0.5 * fadeAlpha;
      smokeQ[o + 2] = erosion;
      smokeQ[o + 3] = 1;
      smokeR[o] = 2;
      smokeR[o + 1] = seed * 6.2831853;
      smokeR[o + 2] = 0;
      smokeR[o + 3] = 0;
      // haze (mode 1) — low tier only; reaches the south rim cleanly
      o = (flat++) * 4;
      smokeP[o] = sx + slot.dispDx * dispPush * 0.45 * visR;
      smokeP[o + 1] = 0.09;
      smokeP[o + 2] = sz + slot.dispDz * dispPush * 0.45 * visR;
      smokeP[o + 3] = visR * (0.62 + 0.42 * roll + 0.28 * dispPush);
      smokeQ[o] = seed + 0.37;
      smokeQ[o + 1] = 0.96 * fadeAlpha * clamp(1 - dispErode * 0.65, 0.25, 1);
      smokeQ[o + 2] = erosion;
      smokeQ[o + 3] = 0.88 + 0.12 * dispGlow;
      smokeR[o] = 1;
      smokeR[o + 1] = smokeTime * 0.03 + seed * 6.2831853;
      smokeR[o + 2] = 0;
      smokeR[o + 3] = 0;
    }

    // Drop slots absent from this frame so a new cloud at the same coordinates starts intact.
    for (let i = 0; i < MAX_SMOKES; i++) {
      if (smokeSlots[i].seen !== frameNo) {
        smokeSlots[i].seen = -999;
        clearDispersal(smokeSlots[i]);
      }
    }

    let count = flat;
    // Pass 2: move the 14 (or 7) lobes; high tier cycles big billowing heads outward at 0.3-0.5 m/s.
    let np = 0;
    for (let i = 0; i < nSm; i++) {
      const base = i * 17;
      const visR = puffTmp[base];
      const endErode = puffTmp[base + 1];
      const fadeIn = puffTmp[base + 2];
      const seed = puffTmp[base + 3];
      const R = puffTmp[base + 4];
      const dispPush = puffTmp[base + 7];
      const dispErode = puffTmp[base + 8];
      const dispDx = puffTmp[base + 9];
      const dispDz = puffTmp[base + 10];
      const dispGlow = puffTmp[base + 11];
      const ageSec = puffTmp[base + 12];
      const roll = puffTmp[base + 14];
      const sx = puffTmp[base + 15];
      const sz = puffTmp[base + 16];
      const perpX = -dispDz;
      const perpZ = dispDx;
      const erosion = endErode * 1.15 + dispErode;

      // Mirror computeSmokeVentJet nozzle geometry so birth smoke pours directly out of the canister.
      const canScale = clamp(R > 0 ? (SMOKE_TTL_TICKS - ageSec * TICKS_PER_SEC) / 10 : 0, 0, 1) * 1.25;
      const baseYaw = seed * 6.2831853 + Math.exp(-ageSec * 2.4) * 1.8 * (seed > 0.5 ? 1 : -1);
      const jx = -Math.cos(baseYaw);
      const jz = Math.sin(baseYaw);
      const nozOffX = (seed - 0.5) * 0.65 + jx * 0.21 * canScale;
      const nozOffZ = 0.52 + jz * 0.21 * canScale;
      const pourU = 1 - roll;
      const hEase = clamp(ageSec / 0.65, 0, 1);
      const heightMul = 0.50 + 0.50 * (hEase * hEase * (3 - 2 * hEase));
      const shredShrink = 1 - 0.35 * endErode * endErode;
      const shredDrift = endErode * 0.26;
      const pyMax = low ? 2.25 : 1.72;
      const rScale = visR / 4.5;

      for (let k = 0; k < PUFFS; k++) {
        const h1 = hash01(seed * 91.7 + k * 13.13);
        const h2 = hash01(seed * 47.3 + k * 29.7);
        const h3 = hash01(seed * 17.9 + k * 71.1);
        let domeX;
        let domeZ;
        let py;
        let puffScale;
        let lobeRad;

        if (low) {
          let ringR; let height; let size; let ang;
          const drift = smokeTime * (0.045 + 0.04 * h3) * (k % 2 === 0 ? 1 : -1);
          if (k === 0) {
            ringR = 0.05; height = 1.05; size = 0.58; ang = 0;
          } else if (k < 5) {
            ang = ((k - 1) / 4) * 6.2831853 + seed * 6.2831853 + drift;
            ringR = 0.58 + 0.08 * h1;
            height = 0.62 + 0.36 * h2;
            size = 0.50 + 0.08 * h3;
          } else {
            ang = ((k - 5) / 2) * 6.2831853 + seed * 3.1 - drift * 1.3;
            ringR = 0.22 + 0.10 * h1;
            height = 1.28 + 0.32 * h2;
            size = 0.36 + 0.06 * h3;
          }
          const breathe = 1 + 0.04 * Math.sin(smokeTime * (0.48 + h1 * 0.8) + h2 * 6.2831853);
          domeX = Math.cos(ang) * ringR * (0.55 + 0.45 * roll) + WIND_X * shredDrift * (0.5 + h1);
          domeZ = Math.sin(ang) * ringR * (0.55 + 0.45 * roll) + WIND_Z * shredDrift * (0.5 + h1);
          puffScale = size * visR * (0.72 + 0.28 * roll) * breathe * shredShrink;
          py = clamp(height * heightMul + 0.05 * Math.sin(smokeTime * 0.55 + h3 * 6.2831853), 0.28, pyMax);
          lobeRad = puffScale;
        } else {
          // Each head swells smoothly from inside, leans outward at ~0.35-0.45 m/s, and fades before recycling.
          let ang; let rMin; let rMax; let life; let off; let yPeak; let baseRad;
          if (k < 4) {
            // 4 tall uneven inner crown heads (tops ~2.30-2.48 m over the 1.86 m core dome, shielding both soldiers).
            ang = (k / 4) * 6.2831853 + seed * 6.2831853 + (h1 - 0.5) * 0.7;
            rMin = 0.05; rMax = 0.36; life = 6.4 + h2 * 1.6; off = (k / 4) + h3 * 0.12;
            yPeak = 1.48 + 0.12 * h2; baseRad = 0.96 + 0.10 * h3;
          } else if (k < 10) {
            // 6 mid-ring billowing big heads rising prominently over the shoulders so ~10-12 heads carry the cloud.
            const idx = k - 4;
            ang = (idx * 2.399963) + seed * 6.2831853 + (h1 - 0.5) * 0.45;
            rMin = 0.34 + 0.06 * h1; rMax = 0.76 + 0.06 * h2; life = 5.6 + h3 * 2.0; off = (idx / 6) + h2 * 0.08;
            yPeak = 1.24 + 0.28 * h1; baseRad = 0.94 + 0.20 * h3;
          } else {
            // 4 shoulder/rim heads fill the outer arc (including south) and break the ring outline unevenly.
            const idx = k - 10;
            ang = (idx / 4) * 6.2831853 + seed * 2.7 + 0.65 + (h1 - 0.5) * 0.45;
            rMin = 0.58 + 0.06 * h1; rMax = 0.84 + 0.05 * h2; life = 6.6 + h3 * 1.8; off = (idx / 4) + h1 * 0.10;
            yPeak = 0.56 + 0.26 * h2; baseRad = 0.88 + 0.20 * h3;
          }
          const uRaw = (smokeTime / life + off) % 1;
          const u = uRaw < 0 ? uRaw + 1 : uRaw;
          const sArc = Math.sin(u * Math.PI);
          // Plumper swell hits 0 at wrap seam so replacement causes zero pops while keeping ~10-12 bold heads visible.
          const swell = Math.pow(Math.max(sArc, 0), 0.26);
          const driftAng = ang + (u - 0.5) * (0.28 + 0.22 * h3) * (k % 2 === 0 ? 1 : -1);
          const ringR = (rMin + (rMax - rMin) * u) * (0.55 + 0.45 * roll);
          domeX = Math.cos(driftAng) * ringR + WIND_X * (0.04 * u + shredDrift * (0.5 + h1));
          domeZ = Math.sin(driftAng) * ringR + WIND_Z * (0.04 * u + shredDrift * (0.5 + h1));
          // Head rises while young and rolls down over the shoulder as it moves outward.
          const arcY = k < 3 ? (0.78 + 0.22 * sArc) : (0.58 + 0.42 * Math.sin(Math.min(1, u * 1.15) * Math.PI * 0.88));
          const targetY = clamp(yPeak * arcY * heightMul * (0.55 + 0.45 * Math.min(1, rScale + 0.35)), 0.14, pyMax);
          py = targetY;
          lobeRad = baseRad * rScale * swell * (0.75 + 0.25 * roll) * shredShrink;
          puffScale = Math.max(0.28 * visR * (0.5 + 0.5 * swell), lobeRad * 0.72);
        }

        // During pour, pull lobes gently toward the canister nozzle while filling the small birth ring.
        if (pourU > 0.001) {
          const stretch = (k / PUFFS) * pourU * 0.26;
          domeX = domeX * (1 - pourU * 0.38) + (nozOffX / Math.max(visR, 0.3)) * pourU * 0.42 + jx * stretch;
          domeZ = domeZ * (1 - pourU * 0.38) + (nozOffZ / Math.max(visR, 0.3)) * pourU * 0.42 + jz * stretch;
        }
        let puffErosion = erosion;

        const shredOffX = WIND_X * shredDrift * (0.5 + h1);
        const shredOffZ = WIND_Z * shredDrift * (0.5 + h1);
        if (dispPush > 0.001) {
          const isCore = k < 4;
          if (!low) {
            const radialKick = dispPush * (isCore ? 0.72 : 0.36 + 0.24 * h1);
            const curl = dispPush * (h2 - 0.5) * 0.44;
            let baseX = domeX - shredOffX;
            let baseZ = domeZ - shredOffZ;
            const outLen = Math.hypot(baseX, baseZ);
            const outX = outLen > 1e-3 ? baseX / outLen : dispDx;
            const outZ = outLen > 1e-3 ? baseZ / outLen : dispDz;
            baseX += outX * radialKick * 0.40 + dispDx * radialKick * 0.60 + perpX * curl;
            baseZ += outZ * radialKick * 0.40 + dispDz * radialKick * 0.60 + perpZ * curl;
            puffScale *= 1 + dispPush * 0.24;
            lobeRad *= 1 + dispPush * 0.06;
            // Bound pre-shred head radius and top height so moving heads stay inside the volume slab and slice box.
            const maxHeadEdgeR = 1.09 + 0.42 * dispPush;
            const maxCenterR = Math.max(0, maxHeadEdgeR - lobeRad / Math.max(visR, 0.20));
            const bLen = Math.hypot(baseX, baseZ);
            if (bLen > maxCenterR) {
              const sc = maxCenterR / bLen;
              baseX *= sc;
              baseZ *= sc;
            }
            domeX = baseX + shredOffX;
            domeZ = baseZ + shredOffZ;
            // Edge push is zero inside 0.68 R, so every standing head clears blastPyMax continuously from dispPush = 0.
            const rimT = clamp((Math.hypot(domeX, domeZ) - 0.68) / 0.34, 0, 1);
            const edgeTopMax = BLAST_EDGE_MAX * rimT * rimT * (3 - 2 * rimT);
            const blastPyMax = Math.max(0.14, (VOL_Y_MAX - 0.01) - lobeRad / 1.10 - (BLAST_HEAD_BASE_MARGIN + edgeTopMax));
            py = clamp(py + dispPush * (isCore ? 0.28 : 0.12 + 0.14 * h3), 0.14, Math.min(pyMax, blastPyMax));
          } else {
            // Billboard puffs have no volume slab: part strictly outward and lift gently.
            const radialKick = dispPush * (isCore ? 0.94 : 0.56 + 0.44 * h1);
            const curl = dispPush * (h2 - 0.5) * 0.72;
            const outLen = Math.hypot(domeX, domeZ);
            const outX = outLen > 1e-3 ? domeX / outLen : dispDx;
            const outZ = outLen > 1e-3 ? domeZ / outLen : dispDz;
            const tanX = -outZ;
            const tanZ = outX;
            const dDot = outX * dispDx + outZ * dispDz;
            const dTan = tanX * dispDx + tanZ * dispDz;
            const outKick = radialKick * (0.45 + 0.55 * Math.max(0, dDot));
            const tanKick = radialKick * 0.55 * dTan + curl;
            domeX += outX * outKick + tanX * tanKick;
            domeZ += outZ * outKick + tanZ * tanKick;
            py = clamp(py + dispPush * (isCore ? 0.28 : 0.12 + 0.14 * h3), 0.18, pyMax);
            puffScale *= 1 + dispPush * 0.24;
            lobeRad *= 1 + dispPush * 0.20;
          }
          if (isCore) puffErosion += dispPush * 0.58;
        }

        const px = sx + domeX * R;
        const pz = sz + domeZ * R;
        const o = np * 10;
        if (low) {
          puffKey[np] = px * _camF.x + py * _camF.y + pz * _camF.z;
          puffOrder[np] = np;
        }
        puffScratch[o] = px;
        puffScratch[o + 1] = py;
        puffScratch[o + 2] = pz;
        puffScratch[o + 3] = puffScale;
        puffScratch[o + 4] = seed + k * 0.173;
        puffScratch[o + 5] = fadeIn * (0.86 + 0.14 * h2);
        puffScratch[o + 6] = puffErosion;
        puffScratch[o + 7] = clamp((0.66 + 0.4 * clamp(py / 2.2, 0, 1)) * (1 + 0.22 * dispGlow), 0.66, 1.06);
        puffScratch[o + 8] = domeX;
        puffScratch[o + 9] = domeZ;
        np++;

        if (lobeData) {
          const lo = (i * LOBE_TEX_W + k) * 4;
          lobeData[lo] = sx + domeX * visR;
          lobeData[lo + 1] = py;
          lobeData[lo + 2] = sz + domeZ * visR;
          lobeData[lo + 3] = Math.max(0, lobeRad);
        }
      }
    }

    // Only low tier draws the billboard puffs, so skip sorting them on medium/high.
    if (low) {
      for (let i = 1; i < np; i++) {
        const idx = puffOrder[i];
        const key = puffKey[idx];
        let j = i - 1;
        while (j >= 0 && puffKey[puffOrder[j]] > key) {
          puffOrder[j + 1] = puffOrder[j];
          j--;
        }
        puffOrder[j + 1] = idx;
      }
    }
    for (let i = 0; i < np; i++) {
      const s = (low ? puffOrder[i] : i) * 10;
      const o = (count++) * 4;
      smokeP[o] = puffScratch[s];
      smokeP[o + 1] = puffScratch[s + 1];
      smokeP[o + 2] = puffScratch[s + 2];
      smokeP[o + 3] = puffScratch[s + 3];
      smokeQ[o] = puffScratch[s + 4];
      smokeQ[o + 1] = puffScratch[s + 5];
      smokeQ[o + 2] = puffScratch[s + 6];
      smokeQ[o + 3] = puffScratch[s + 7];
      smokeR[o] = 0;
      smokeR[o + 1] = puffScratch[s + 4] * 6.2831853;
      smokeR[o + 2] = puffScratch[s + 8];
      smokeR[o + 3] = puffScratch[s + 9];
    }

    // Pass 3: ground tactical perimeter ring (mode 3) at exact simulator radius sm.r.
    for (let i = 0; i < nSm; i++) {
      const base = i * 17;
      const fadeIn = puffTmp[base + 2];
      const seed = puffTmp[base + 3];
      const R = puffTmp[base + 4];
      const ttlFrac = puffTmp[base + 5];
      const ringEnd = puffTmp[base + 6];
      const sx = puffTmp[base + 15];
      const sz = puffTmp[base + 16];
      const o = (count++) * 4;
      smokeP[o] = sx;
      smokeP[o + 1] = 0.10;
      smokeP[o + 2] = sz;
      smokeP[o + 3] = R;
      smokeQ[o] = seed;
      smokeQ[o + 1] = fadeIn * ringEnd;
      smokeQ[o + 2] = 0;
      smokeQ[o + 3] = 1;
      smokeR[o] = 3;
      smokeR[o + 1] = 0;
      smokeR[o + 2] = ttlFrac;
      smokeR[o + 3] = R;
    }

    smokeGeom.instanceCount = count;
    smokeAttrP.needsUpdate = true;
    smokeAttrQ.needsUpdate = true;
    smokeAttrR.needsUpdate = true;

    // Pass 4 (medium/high): contact shadows first, then every slice of every cloud sorted far-to-near.
    if (smokeVolume) {
      volWarmUp = 0;
      smokeVolume.visible = true;
      let vk = 0;
      for (let i = 0; i < nSm; i++) {
        const base = i * 17;
        const visR = puffTmp[base];
        const endErode = puffTmp[base + 1];
        const seed = puffTmp[base + 3];
        const dispPush = puffTmp[base + 7];
        const dispDx = puffTmp[base + 9];
        const dispDz = puffTmp[base + 10];
        const ageSec = puffTmp[base + 12];
        const fadeAlpha = puffTmp[base + 13];
        const roll = puffTmp[base + 14];
        const sx = puffTmp[base + 15];
        const sz = puffTmp[base + 16];
        const od = vk * 3;
        const o = (vk++) * 4;
        volS[o] = i;
        volS[o + 1] = 1;
        volS[o + 2] = 0;
        volS[o + 3] = 0;
        volP[o] = sx - SUN_DIR.x * 1.15 * roll;
        volP[o + 1] = 0.05;
        volP[o + 2] = sz - SUN_DIR.z * 1.15 * roll;
        volP[o + 3] = visR * (0.48 + 0.56 * roll + 0.22 * dispPush);
        volQ[o] = seed;
        volQ[o + 1] = ageSec;
        volQ[o + 2] = endErode;
        volQ[o + 3] = fadeAlpha;
        volD[od] = dispDx;
        volD[od + 1] = dispDz;
        volD[od + 2] = dispPush;
      }

      const ns = nSm * VOL_SLICES;
      for (let i = 0; i < nSm; i++) {
        const base = i * 17;
        const visR = puffTmp[base];
        const endErode = puffTmp[base + 1];
        const dispPush = puffTmp[base + 7];
        const sx = puffTmp[base + 15];
        const sz = puffTmp[base + 16];
        const ext = Math.max(
          visR * (VOL_XZ_PAD + 0.25 * endErode),
          visR * (VOL_HEAD_EDGE + 0.64 * endErode + 0.42 * dispPush) + VOL_HEAD_MARGIN,
        );
        const dMax = ext * absFx + VOL_HY * absFy + ext * absFz;
        const sliceThick = (2 * dMax) / VOL_SLICES;
        cloudSliceSpan[i * 2] = dMax;
        cloudSliceSpan[i * 2 + 1] = sliceThick;
        const centerDepth = sx * _camF.x + VOL_CY * _camF.y + sz * _camF.z;
        for (let sIdx = 0; sIdx < VOL_SLICES; sIdx++) {
          const id = i * VOL_SLICES + sIdx;
          const s = -dMax + (sIdx + 0.5) * sliceThick;
          volOrder[id] = id;
          volKey[id] = centerDepth + s;
        }
      }

      // Insertion sort ascending: _camF points toward the viewer, so smallest depth is farthest.
      for (let i = 1; i < ns; i++) {
        const id = volOrder[i];
        const key = volKey[id];
        let j = i - 1;
        while (j >= 0 && volKey[volOrder[j]] > key) {
          volOrder[j + 1] = volOrder[j];
          j--;
        }
        volOrder[j + 1] = id;
      }

      for (let q = 0; q < ns; q++) {
        const id = volOrder[q];
        const i = (id / VOL_SLICES) | 0;
        const sIdx = id - i * VOL_SLICES;
        const base = i * 17;
        const visR = puffTmp[base];
        const endErode = puffTmp[base + 1];
        const seed = puffTmp[base + 3];
        const dispPush = puffTmp[base + 7];
        const dispDx = puffTmp[base + 9];
        const dispDz = puffTmp[base + 10];
        const ageSec = puffTmp[base + 12];
        const fadeAlpha = puffTmp[base + 13];
        const sx = puffTmp[base + 15];
        const sz = puffTmp[base + 16];
        const dMax = cloudSliceSpan[i * 2];
        const sliceThick = cloudSliceSpan[i * 2 + 1];
        const s = -dMax + (sIdx + 0.5) * sliceThick;

        const od = vk * 3;
        const o = (vk++) * 4;
        volS[o] = i;
        volS[o + 1] = 0;
        volS[o + 2] = s;
        volS[o + 3] = sliceThick;
        volP[o] = sx;
        volP[o + 1] = VOL_CY;
        volP[o + 2] = sz;
        volP[o + 3] = visR;
        volQ[o] = seed;
        volQ[o + 1] = ageSec;
        volQ[o + 2] = endErode;
        volQ[o + 3] = fadeAlpha;
        volD[od] = dispDx;
        volD[od + 1] = dispDz;
        volD[od + 2] = dispPush;
      }

      volGeom.instanceCount = vk;
      volAttrS.needsUpdate = true;
      volAttrP.needsUpdate = true;
      volAttrQ.needsUpdate = true;
      volAttrD.needsUpdate = true;
      lobeTex.needsUpdate = true;
    }
  }

  return { smokeMesh, smokeVolume, updateSmoke };
}
