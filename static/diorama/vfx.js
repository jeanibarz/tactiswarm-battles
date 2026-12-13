/**
 * Diorama VFX: everything transient or atmospheric in the 2.5D view.
 *
 * One stateless GPU particle shader drives tracers, muzzle flashes, impacts, debris,
 * shockwaves and explosions: each particle is one instanced quad whose whole life
 * (ballistic flight, bounce, settle, fade) is computed in the vertex shader from its
 * spawn record, so the CPU only writes a record into a ring buffer when it spawns.
 * Two layers share that shader: additive (light: fire, sparks, tracers) and
 * alpha-blended (matter: chips, planks, casings, dust).
 *
 * Smoke clouds are frame-driven instanced noise billboards (same noise code), and
 * battle damage is a pooled instanced decal mesh keyed by sim tick so that scrubbing
 * back in time hides marks that have not happened yet.
 *
 * Fog-of-war rule: anything that could reveal hidden information goes through
 * deps.isVisibleInView before it spawns.
 *
 * Coordinates: sim (x, y) -> three (x, height, y).
 */
import * as THREE from '../vendor/three.module.min.js';
import { PALETTE, SUN_DIR, HDR, setOverlay } from './common.js?v=9';

// ---- Particle kinds (per-instance float, branched on in the shader).
const K_GLOW = 0; // camera-facing soft disc
const K_SPARK = 1; // velocity-aligned streak, gravity + drag
const K_STAR = 2; // camera-facing spiked flash
const K_CHIP = 3; // tumbling rectangle that bounces once and settles on the floor
const K_RING = 4; // ground-flat expanding ring, clipped to the arena
const K_PUFF = 5; // camera-facing noise puff (dust, powder smoke), lit by the sun
const K_BEAM = 6; // tracer: a head that travels from A to B with a decaying tail
const K_POOL = 7; // ground-flat soft disc: fake light spilled on the floor
const K_CONE = 8; // world-aligned tapered flame (muzzle tongue)

const STRIDE = 20; // floats per particle: 5 x vec4
const FLOOR_Y = 0.035;
const TRACER_Y = 0.95;
const SMOKE_TTL_TICKS = 160;
const TICKS_PER_SEC = 20;
const LEGACY_FUSE_TICKS = 240;

const MAX_SMOKES = 12;
const MAX_FLASH_CANISTERS = 8;
const MAX_HEAL_TETHERS = 6;
const MAX_DROPS = 24;
const MAX_GHOSTS = 16;
const MAX_FRAME_RINGS = 20;
const MAX_SOUND_RINGS = 6;
const MAX_RADIO_BUBBLES = 6;
const MAX_DECALS = 768;

const GLSL_NOISE = /* glsl */ `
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

const PARTICLE_VERT = /* glsl */ `
uniform float uTime;
uniform float uPx;
attribute vec4 iA; // xyz spawn position, w birth time
attribute vec4 iB; // xyz velocity (beam: vector to the end point; cone: direction), w life
attribute vec4 iC; // rgb linear colour (may exceed 1), a opacity
attribute vec4 iD; // size at birth, size at death, gravity (beam: travel time), drag
attribute vec4 iE; // kind, seed, spin, aux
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
    depthAt = c + camF * size * 1.2;
    flatDepth = 1.0;
  } else if (kind == ${K_SPARK}) {
    float k = iD.w;
    float f = k > 0.001 ? (1.0 - exp(-k * age)) / k : age;
    vec3 c = P + V * f;
    c.y -= 0.5 * iD.z * age * age;
    vec3 v = V * exp(-k * age);
    v.y -= iD.z * age;
    if (c.y < ${FLOOR_Y}) {
      c.y = ${FLOOR_Y} + (${FLOOR_Y} - c.y) * 0.3;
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
    if (age < tL) {
      c = P + V * age;
      c.y -= 0.5 * g * age * age;
      spinT = age;
    } else {
      vec3 land = P + V * tL;
      land.y = ${FLOOR_Y};
      float vy2 = 0.35 * abs(V.y - g * tL);
      float t2 = 2.0 * vy2 / g;
      float a2 = min(age - tL, t2);
      c = land + vec3(V.x, 0.0, V.z) * 0.4 * a2;
      c.y += vy2 * a2 - 0.5 * g * a2 * a2;
      spinT = tL + a2 * 0.5;
    }
    float ang = iE.y * 6.2831 + iE.z * spinT;
    float cs = cos(ang);
    float sn = sin(ang);
    vec2 qq = q * vec2(iE.w, 1.0);
    vec2 r = vec2(qq.x * cs - qq.y * sn, qq.x * sn + qq.y * cs);
    float s = max(size, 0.75 * uPx);
    wp = c + (camR * r.x + camU * r.y) * s * 2.0;
    wp.y = max(wp.y, 0.02);
    vB.x = ang;
  } else if (kind == ${K_RING} || kind == ${K_POOL}) {
    wp = P + vec3(q.x, 0.0, q.y) * size * 2.0;
  } else if (kind == ${K_BEAM}) {
    float L = length(V);
    vec3 dir = V / max(L, 1e-4);
    float hv = age / max(iD.z, 1e-3) * L;
    float hEnd = min(hv, L);
    vec3 side = normalize(cross(dir, camF));
    float w = max(iD.x, 1.7 * uPx);
    float s = (q.x + 0.5) * hEnd;
    wp = P + dir * s + side * q.y * 2.0 * w;
    vB = vec4(hv, L, iE.w, iD.y);
    vW = vec3(s, 0.0, 0.0);
  } else {
    vec3 dir = normalize(V);
    vec3 side = normalize(cross(dir, camF));
    float pulse = 1.0 - t * 0.45;
    wp = P + dir * (q.x + 0.5) * iD.x * pulse + side * q.y * iD.y * pulse;
  }

  vUv = q;
  vCol = iC;
  vK = vec4(iE.x, t, iE.y, iE.w);
  if (kind != ${K_BEAM}) vW = wp;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  // Camera-facing discs take one depth, a little in front of their centre, so a big glow
  // is not sliced along the line where its tilted quad would cut through the floor.
  if (flatDepth > 0.5) gl_Position.z = (projectionMatrix * viewMatrix * vec4(depthAt, 1.0)).z;
}
`;

const PARTICLE_FRAG = /* glsl */ `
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
    // Hot core over a wide dim halo: at HDR gains only the core exceeds 1, so the edge
    // stays soft instead of clamping into a hard-rimmed disc.
    float halo = max(exp(-r * r * 4.0) - 0.018, 0.0);
    a = (0.2 * halo + exp(-r * r * 24.0)) * pow(1.0 - t, 1.5);
  } else if (kind == ${K_SPARK}) {
    float d = abs(uv.y) * 2.0;
    float al = uv.x + 0.5;
    a = (1.0 - d) * (1.0 - d) * smoothstep(0.0, 0.55, al) * smoothstep(1.0, 0.88, al);
    a *= 1.0 - t * t;
    col *= mix(0.55, 1.5, al);
  } else if (kind == ${K_STAR}) {
    float ang = atan(uv.y, uv.x);
    float sp = pow(abs(cos(ang * aux * 0.5)), 9.0);
    float R = mix(0.2, 1.0, sp);
    a = 0.55 * smoothstep(R, R * 0.1, r) * smoothstep(1.0, 0.7, r) + exp(-r * r * 14.0);
    a *= pow(1.0 - t, 1.2);
  } else if (kind == ${K_CHIP}) {
    vec2 e = abs(uv) * 2.0;
    a = smoothstep(1.0, 0.75, max(e.x, e.y)) * smoothstep(1.0, 0.82, t);
    col *= 0.72 + 0.38 * sin(vB.x * 2.0 + seed * 9.0);
  } else if (kind == ${K_RING}) {
    if (vW.x < 0.0 || vW.z < 0.0 || vW.x > uArena.x || vW.z > uArena.y) discard;
    float th = max(aux, 0.01);
    float band = clamp(1.0 - abs(r - (1.0 - th)) / th, 0.0, 1.0);
    a = band * band * pow(1.0 - t, 1.3);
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
  } else if (kind == ${K_BEAM}) {
    float s = vW.x;
    float d = vB.x - s; // distance behind the (virtual) head
    float across = abs(uv.y) * 2.0;
    float halo = (1.0 - across) * (1.0 - across);
    float nearShooter = smoothstep(0.0, 0.5, s);
    if (vB.w > 0.0) {
      // Head: short white-hot slug that exists only while in flight.
      float taper = 1.0 - 0.75 * clamp(d / vB.w, 0.0, 1.0); // slug narrows toward its tail
      float core = smoothstep(0.55 * taper, 0.0, across);
      float flying = 1.0 - step(vB.y + vB.w * 0.5, vB.x);
      a = smoothstep(vB.w, 0.0, d) * (0.35 * halo + core) * flying * nearShooter;
    } else {
      // Tail: tinted glow that decays behind the head, plus a faint lingering trace.
      float tail = exp(-max(d, 0.0) / max(vB.z, 0.01) * 2.6);
      float linger = 0.12 * (1.0 - t) * (1.0 - t);
      a = (tail + linger) * halo * nearShooter * (1.0 - t * t * t);
    }
  } else if (kind == ${K_POOL}) {
    if (vW.x < 0.0 || vW.z < 0.0 || vW.x > uArena.x || vW.z > uArena.y) discard;
    a = max(exp(-r * r * 4.2) - 0.015, 0.0) * pow(1.0 - t, 2.0);
  } else {
    float x = uv.x + 0.5;
    float w = (1.0 - x) * (0.3 + 0.7 * smoothstep(0.0, 0.22, x));
    float d = abs(uv.y) * 2.0 / max(w, 1e-3);
    a = smoothstep(1.0, 0.15, d) * smoothstep(1.0, 0.55, x) * (1.0 - t);
    col *= 1.0 + 1.6 * (1.0 - x);
  }

  a *= vCol.a;
  if (a < 0.004) discard;
#ifdef ADDITIVE
  gl_FragColor = vec4(col * a, 1.0);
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

const SMOKE_VERT = /* glsl */ `
attribute vec4 sP; // xyz centre, w radius
attribute vec4 sQ; // seed, opacity, erosion, shade
attribute vec4 sR; // mode (0 billboard puff, 1 ground haze, 2 ground shadow), rotation, -, -
varying vec2 vUv;
varying vec4 vQ;
varying vec2 vMode;
varying vec3 vW;
void main() {
  vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  vec2 q = position.xy;
  float cs = cos(sR.y);
  float sn = sin(sR.y);
  vec2 r = vec2(q.x * cs - q.y * sn, q.x * sn + q.y * cs);
  vec3 wp;
  if (sR.x < 0.5) {
    wp = sP.xyz + (camR * r.x + camU * r.y) * sP.w * 2.0;
  } else {
    wp = sP.xyz + vec3(r.x, 0.0, r.y) * sP.w * 2.0;
  }
  vUv = q;
  vQ = sQ;
  vMode = sR.xy;
  vW = wp;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;

const SMOKE_FRAG = /* glsl */ `
uniform float uTime;
uniform float uDensity;
uniform vec3 uSun;
uniform vec3 uKeyCol;
uniform vec3 uSkyCol;
uniform vec3 uAlbedo;
varying vec2 vUv;
varying vec4 vQ;
varying vec2 vMode;
varying vec3 vW;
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
  if (vMode.x > 1.5) {
    // Contact shadow the cloud casts on the floor.
    float n = fbm(uv * 2.6 + sv + vec2(tt, 0.0));
    a = smoothstep(0.0, 0.7, (1.0 - r) + (n - 0.5) * 0.5 - erosion * 0.6) * smoothstep(1.0, 0.8, r) * vQ.y;
    col = vec3(0.0);
  } else {
    float n1 = fbm(uv * 2.3 + sv + vec2(tt, -tt * 1.6));
    float n2 = fbm(uv * 4.6 - sv * 1.3 + vec2(-tt * 1.3, -tt * 2.3) + n1 * 0.9);
    float n = mix(n1, n2, 0.55);
    float dens = (1.0 - r * r) + (n - 0.5) * 1.15 - erosion;
    a = smoothstep(0.04, 0.6, dens) * smoothstep(1.0, 0.78, r);
    vec3 nw;
    if (vMode.x < 0.5) {
      vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
      vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
      vec3 camF = vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
      vec2 bump = (vec2(n1, n2) - 0.5) * 1.1;
      vec3 nv = normalize(vec3(uv * 2.0 + bump, 0.35 + sqrt(max(0.0, 1.0 - r * r))));
      nw = camR * nv.x + camU * nv.y + camF * nv.z;
      a *= smoothstep(0.0, 0.5, vW.y); // soft contact where the billboard meets the floor
    } else {
      nw = normalize(vec3((n1 - 0.5) * 0.8, 1.0, (n2 - 0.5) * 0.8));
      a *= 0.8;
    }
    float ndl = clamp(dot(nw, uSun) * 0.62 + 0.4, 0.0, 1.0);
    float cavity = 0.62 + 0.55 * n2;
    col = uAlbedo * (uKeyCol * ndl * 0.92 + uSkyCol * (0.26 + 0.12 * nw.y)) * cavity * vQ.w;
    a *= vQ.y * uDensity;
  }
  if (a < 0.004) discard;
  gl_FragColor = vec4(col, min(a, 1.0));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.rgb *= gl_FragColor.a;
}
`;

const DECAL_VERT = /* glsl */ `
uniform float uKeyMin;
uniform float uKeyMax;
attribute vec4 dP; // xyz, w radius
attribute vec4 dQ; // rotation, kind, tick key, seed
attribute vec4 dC; // rgb, opacity
varying vec2 vUv;
varying vec4 vQ;
varying vec4 vCol;
void main() {
  if (dQ.z < uKeyMin || dQ.z > uKeyMax) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  vec2 q = position.xy;
  float cs = cos(dQ.x);
  float sn = sin(dQ.x);
  vec2 r = vec2(q.x * cs - q.y * sn, q.x * sn + q.y * cs);
  vec3 wp;
  if (dQ.y < 0.5) {
    vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
    wp = dP.xyz + (camR * r.x + camU * r.y) * dP.w * 2.0;
  } else {
    wp = dP.xyz + vec3(r.x, 0.0, r.y) * dP.w * 2.0;
  }
  vUv = q;
  vQ = dQ;
  vCol = dC;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;

// Decal kinds: 0 wall pock (camera-facing), 1 ground scorch, 2 ground debris specks, 3 ground pock.
const DECAL_FRAG = /* glsl */ `
varying vec2 vUv;
varying vec4 vQ;
varying vec4 vCol;
${GLSL_NOISE}
void main() {
  vec2 uv = vUv;
  float r = length(uv) * 2.0;
  if (r > 1.0) discard;
  int kind = int(vQ.y + 0.5);
  float seed = vQ.w;
  vec3 col = vCol.rgb;
  float a;
  if (kind == 1) {
    float n = fbm(uv * 4.5 + seed * 23.0);
    a = smoothstep(0.0, 0.65, (1.0 - r) + (n - 0.5) * 0.8);
    col *= 0.6 + 0.8 * n;
  } else if (kind == 2) {
    float n = vnoise(uv * 15.0 + seed * 31.0);
    float n2 = vnoise(uv * 5.0 + seed * 11.0);
    a = smoothstep(0.64, 0.74, n) * smoothstep(1.0, 0.25, r) + 0.22 * smoothstep(1.0, 0.0, r) * n2;
    col *= 0.6 + 0.8 * hash21(floor(uv * 15.0 + seed * 31.0));
  } else {
    float n = vnoise(uv * 7.0 + seed * 19.0);
    float pit = smoothstep(0.52, 0.22, r + (n - 0.5) * 0.25);
    float rim = smoothstep(1.0, 0.7, r) * smoothstep(0.3, 0.55, r) * (0.35 + 0.65 * n);
    a = max(pit * 0.9, rim * 0.6);
    col = mix(col, vec3(0.012, 0.012, 0.014), pit);
  }
  a *= vCol.a;
  if (a < 0.004) discard;
  gl_FragColor = vec4(col, min(a, 1.0));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.rgb *= gl_FragColor.a;
}
`;

const _col = new THREE.Color();
function lin(hex, gain = 1) {
  _col.setHex(hex);
  return [_col.r * gain, _col.g * gain, _col.b * gain];
}
function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}
function rnd(lo, hi) {
  return lo + Math.random() * (hi - lo);
}
function hash01(n) {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return s - Math.floor(s);
}
function soundVisualRadius(rawR) {
  const r = Math.max(0, Number(rawR) || 0);
  return clamp(1.6 + Math.log2(1 + r) * 1.15, 1.6, 5.6);
}
function traceRoundedRect(g, x, y, w, h, r) {
  const rad = Math.min(r, w * 0.5, h * 0.5);
  g.beginPath();
  g.moveTo(x + rad, y);
  g.arcTo(x + w, y, x + w, y + h, rad);
  g.arcTo(x + w, y + h, x, y + h, rad);
  g.arcTo(x, y + h, x, y, rad);
  g.arcTo(x, y, x + w, y, rad);
  g.closePath();
}
function hexCss(hex) {
  return `#${hex.toString(16).padStart(6, '0')}`;
}
function createUnitCircleLineGeometry(segments) {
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
function createCornerBracketGeometry(halfSize, legLen) {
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
function createWeaponTagTexture(label) {
  const c = document.createElement('canvas');
  c.width = 96;
  c.height = 40;
  const g = c.getContext('2d');
  traceRoundedRect(g, 10, 6, 76, 28, 5);
  g.fillStyle = 'rgba(9, 10, 13, 0.88)';
  g.fill();
  g.strokeStyle = 'rgba(180, 188, 198, 0.75)';
  g.lineWidth = 1.6;
  g.stroke();
  g.fillStyle = '#e5e9ee';
  g.font = '900 18px ui-monospace, Menlo, monospace';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(label, 48, 21);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * @param {object} deps
 *   scene, camera, quality ('low'|'medium'|'high'),
 *   isVisibleInView(x, y, team) -> bool (fog-of-war test for the current view),
 *   getViewHeight() -> canvas CSS height in px, getMapSize() -> [w, h],
 *   getBubbleBaseY(agentId) -> height of that operator's HUD (for radio bubbles),
 *   clipPlanes: the renderer's arena clipping planes (used by line rings).
 */
export function createVfx(deps) {
  const { scene, camera, isVisibleInView } = deps;
  const low = deps.quality === 'low';
  const amount = low ? 0.6 : 1.0; // particle count multiplier

  const geoms = [];
  const mats = [];
  const texs = [];
  const tg = (g) => { geoms.push(g); return g; };
  const tm = (m) => { mats.push(m); return m; };
  const tt = (t) => { texs.push(t); return t; };

  // ---------- Colours (linear working space) ----------
  const C = {
    fireCore: lin(PALETTE.fireCore),
    fireEdge: lin(PALETTE.fireEdge),
    white: lin(0xffffff),
    blue: lin(PALETTE.teamBlue),
    red: lin(PALETTE.teamRed),
    blueEdge: lin(PALETTE.teamBlueEdge),
    redEdge: lin(PALETTE.teamRedEdge),
    shield: lin(0x7dd3fc),
    silver: lin(0xf1f5f9),
    crimson: lin(0xf43f5e),
    objective: lin(PALETTE.objective),
    objectiveHot: lin(PALETTE.objectiveHot),
    heal: lin(PALETTE.heal),
    concrete: lin(PALETTE.wallCap),
    concreteDust: lin(0xa9afb8),
    wood: lin(PALETTE.coverWood),
    woodLight: lin(0xc49a6c),
    woodDust: lin(0xb39a7c),
    brass: lin(0xd9a441),
    blood: lin(0x7f1d2a),
    bloodMist: lin(0x9f3a48),
    soot: lin(0x1b1c1f),
    powder: lin(0xb9bec6),
    neutral: lin(PALETTE.wallTrim),
  };

  // ---------- Shared uniforms ----------
  const uTime = { value: 0 };
  const uPx = { value: 0.07 };
  const uArena = { value: new THREE.Vector2(64, 64) };
  const uSun = { value: SUN_DIR.clone() };
  const uKeyCol = { value: new THREE.Color(PALETTE.keyLight) };
  const uSkyCol = { value: new THREE.Color(PALETTE.skyFill) };
  let timeBase = -1;
  let lastTickClock = 0;
  const HOLD_SEC = (() => {
    const v = parseFloat(new URLSearchParams(window.location.search).get('vfx_hold'));
    return Number.isFinite(v) ? v : -1;
  })();
  let now = 0; // seconds since the first frame (shader clock)

  const quadPos = new THREE.BufferAttribute(new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0]), 3);
  const quadIndex = new THREE.BufferAttribute(new Uint16Array([0, 1, 2, 0, 2, 3]), 1);

  // ---------- Particle layers ----------
  function makeLayer(capacity, additive, renderOrder) {
    const data = new Float32Array(capacity * STRIDE);
    for (let i = 0; i < capacity; i++) data[i * STRIDE + 3] = -1e9;
    const buf = new THREE.InstancedInterleavedBuffer(data, STRIDE, 1);
    buf.setUsage(THREE.DynamicDrawUsage);
    const geom = tg(new THREE.InstancedBufferGeometry());
    geom.setIndex(quadIndex);
    geom.setAttribute('position', quadPos);
    geom.setAttribute('iA', new THREE.InterleavedBufferAttribute(buf, 4, 0));
    geom.setAttribute('iB', new THREE.InterleavedBufferAttribute(buf, 4, 4));
    geom.setAttribute('iC', new THREE.InterleavedBufferAttribute(buf, 4, 8));
    geom.setAttribute('iD', new THREE.InterleavedBufferAttribute(buf, 4, 12));
    geom.setAttribute('iE', new THREE.InterleavedBufferAttribute(buf, 4, 16));
    geom.instanceCount = capacity;
    const defines = { OCTAVES: low ? 2 : 4 };
    if (additive) defines.ADDITIVE = 1;
    const mat = tm(new THREE.ShaderMaterial({
      uniforms: { uTime, uPx, uArena, uSun, uKeyCol, uSkyCol },
      defines,
      vertexShader: PARTICLE_VERT,
      fragmentShader: PARTICLE_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: additive ? THREE.OneFactor : THREE.OneMinusSrcAlphaFactor,
      toneMapped: true,
      side: THREE.DoubleSide, // beams, cones and ground-flat quads wind away from the camera
    }));
    const mesh = new THREE.Mesh(geom, mat);
    mesh.frustumCulled = false;
    mesh.renderOrder = renderOrder;
    scene.add(mesh);
    return { data, buf, geom, mesh, capacity, cursor: 0, dirtyLo: -1, dirtyHi: -1, wrapped: false };
  }
  const layerAdd = makeLayer(low ? 1024 : 3072, true, 17);
  const layerAlpha = makeLayer(low ? 768 : 2048, false, 15);

  function emit(L, kind, x, y, z, vx, vy, vz, life, c, gain, alpha, s0, s1, grav, drag, seed, spin, aux, delay) {
    const i = L.cursor;
    const o = i * STRIDE;
    const d = L.data;
    d[o] = x; d[o + 1] = y; d[o + 2] = z; d[o + 3] = now + (delay || 0);
    d[o + 4] = vx; d[o + 5] = vy; d[o + 6] = vz; d[o + 7] = life;
    d[o + 8] = c[0] * gain; d[o + 9] = c[1] * gain; d[o + 10] = c[2] * gain; d[o + 11] = alpha;
    d[o + 12] = s0; d[o + 13] = s1; d[o + 14] = grav; d[o + 15] = drag;
    d[o + 16] = kind; d[o + 17] = seed; d[o + 18] = spin; d[o + 19] = aux;
    if (L.dirtyLo < 0) { L.dirtyLo = i; L.dirtyHi = i; }
    else if (i < L.dirtyLo) L.wrapped = true;
    else L.dirtyHi = i;
    L.cursor = (i + 1) % L.capacity;
  }
  function flushLayer(L) {
    if (L.dirtyLo < 0) return;
    if (!L.wrapped) L.buf.addUpdateRange(L.dirtyLo * STRIDE, (L.dirtyHi - L.dirtyLo + 1) * STRIDE);
    else L.buf.clearUpdateRanges(); // wrapped this frame: upload everything
    L.buf.needsUpdate = true;
    L.dirtyLo = -1;
    L.dirtyHi = -1;
    L.wrapped = false;
  }
  function n(count) {
    return Math.max(1, Math.round(count * amount));
  }

  // ---------- Decals ----------
  const decalData = { p: new Float32Array(MAX_DECALS * 4), q: new Float32Array(MAX_DECALS * 4), c: new Float32Array(MAX_DECALS * 4) };
  for (let i = 0; i < MAX_DECALS; i++) decalData.q[i * 4 + 2] = -1;
  const decalGeom = tg(new THREE.InstancedBufferGeometry());
  decalGeom.setIndex(quadIndex);
  decalGeom.setAttribute('position', quadPos);
  const decalAttrP = new THREE.InstancedBufferAttribute(decalData.p, 4).setUsage(THREE.DynamicDrawUsage);
  const decalAttrQ = new THREE.InstancedBufferAttribute(decalData.q, 4).setUsage(THREE.DynamicDrawUsage);
  const decalAttrC = new THREE.InstancedBufferAttribute(decalData.c, 4).setUsage(THREE.DynamicDrawUsage);
  decalGeom.setAttribute('dP', decalAttrP);
  decalGeom.setAttribute('dQ', decalAttrQ);
  decalGeom.setAttribute('dC', decalAttrC);
  decalGeom.instanceCount = MAX_DECALS;
  const uKeyMin = { value: 0 };
  const uKeyMax = { value: 0 };
  const decalMat = tm(new THREE.ShaderMaterial({
    uniforms: { uKeyMin, uKeyMax },
    defines: { OCTAVES: low ? 2 : 3 },
    vertexShader: DECAL_VERT,
    fragmentShader: DECAL_FRAG,
    transparent: true,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
    toneMapped: true,
    side: THREE.DoubleSide,
  }));
  const decalMesh = new THREE.Mesh(decalGeom, decalMat);
  decalMesh.frustumCulled = false;
  decalMesh.renderOrder = 3;
  scene.add(decalMesh);
  let decalCursor = 0;
  let decalDirty = false;
  let decalHighKey = -1; // newest tick key that already left its marks (no duplicates on scrub-forward)
  let curKey = 0;
  let roundBase = 0;
  let decalsAllowed = false;

  function addDecal(kind, x, y, z, radius, c, gain, alpha) {
    if (!decalsAllowed) return;
    const o = decalCursor * 4;
    decalData.p[o] = x; decalData.p[o + 1] = y; decalData.p[o + 2] = z; decalData.p[o + 3] = radius;
    decalData.q[o] = Math.random() * 6.2832; decalData.q[o + 1] = kind; decalData.q[o + 2] = curKey; decalData.q[o + 3] = Math.random();
    decalData.c[o] = c[0] * gain; decalData.c[o + 1] = c[1] * gain; decalData.c[o + 2] = c[2] * gain; decalData.c[o + 3] = alpha;
    decalCursor = (decalCursor + 1) % MAX_DECALS;
    decalDirty = true;
  }
  function clearDecals() {
    for (let i = 0; i < MAX_DECALS; i++) decalData.q[i * 4 + 2] = -1;
    decalDirty = true;
    decalHighKey = -1;
  }

  // ---------- Smoke ----------
  const PUFFS = low ? 7 : 14;
  const SMOKE_INST = MAX_SMOKES * (PUFFS + 2);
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
  const smokeMat = tm(new THREE.ShaderMaterial({
    uniforms: { uTime, uDensity, uSun, uKeyCol, uSkyCol, uAlbedo: { value: new THREE.Color(0x8e9bb0) } },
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
  smokeMesh.renderOrder = 8;
  scene.add(smokeMesh);
  // Per-cloud smoothed state, keyed by position (frame smoke ids are list indices and get reused).
  const smokeSlots = [];
  for (let i = 0; i < MAX_SMOKES; i++) smokeSlots.push({ x: -999, y: -999, grow: 0, seen: -1 });
  const puffKey = new Float32Array(SMOKE_INST);
  const puffOrder = new Uint16Array(SMOKE_INST);
  const puffTmp = new Float32Array(MAX_SMOKES * 8); // per cloud: growth, erosion, fade-in, seed, radius
  const puffScratch = new Float32Array(SMOKE_INST * 8); // per puff: x y z radius seed opacity erosion shade
  const _camF = new THREE.Vector3();

  function smokeSlotFor(x, y, ttl, frameNo) {
    let free = 0;
    let oldest = Infinity;
    for (let i = 0; i < MAX_SMOKES; i++) {
      const s = smokeSlots[i];
      if (Math.abs(s.x - x) < 0.01 && Math.abs(s.y - y) < 0.01 && s.seen >= frameNo - 2) return s;
      if (s.seen < oldest) { oldest = s.seen; free = i; }
    }
    const s = smokeSlots[free];
    s.x = x;
    s.y = y;
    // A cloud first seen with most of its life left is being thrown now: let it billow out.
    // Otherwise (scrubbed into the middle of its life) it starts at its current size.
    s.grow = ttl > SMOKE_TTL_TICKS - 6 ? 0 : clamp((SMOKE_TTL_TICKS - ttl) / TICKS_PER_SEC / 1.5, 0, 1);
    return s;
  }

  let frameNo = 0;
  function updateSmoke(frame, dt, honest) {
    const smokes = frame.smokes || [];
    const nSm = Math.min(smokes.length, MAX_SMOKES);
    if (nSm === 0) {
      smokeGeom.instanceCount = 0;
      return;
    }
    uDensity.value = honest ? 0.97 : 0.74;
    camera.getWorldDirection(_camF).negate(); // toward the viewer
    let count = 0;
    let flat = 0;
    // Pass 1: ground shadows and ground haze (drawn first, they lie on the floor).
    for (let i = 0; i < nSm; i++) {
      const sm = smokes[i];
      const R = Math.max(1.2, sm.r || 3.4);
      const ttl = sm.ttl ?? 80;
      const slot = smokeSlotFor(sm.x, sm.y, ttl, frameNo);
      slot.seen = frameNo;
      const ageSec = (SMOKE_TTL_TICKS - ttl) / TICKS_PER_SEC;
      const targetGrow = clamp(ageSec / 1.5, 0, 1);
      slot.grow += (targetGrow - slot.grow) * (1 - Math.exp(-9 * dt));
      const g = 1 - (1 - slot.grow) * (1 - slot.grow);
      const endT = clamp(ttl / 26, 0, 1); // last 1.3 s: ragged dissolve
      const erosion = (1 - endT) * 1.25;
      const fadeIn = clamp(ageSec / 0.25, 0, 1);
      const seed = hash01(sm.x * 3.1 + sm.y * 7.7);
      const base = i * 8;
      puffTmp[base] = g; puffTmp[base + 1] = erosion; puffTmp[base + 2] = fadeIn; puffTmp[base + 3] = seed; puffTmp[base + 4] = R;

      // shadow, pushed away from the sun
      let o = (flat++) * 4;
      smokeP[o] = sm.x - SUN_DIR.x * 1.5 * g; smokeP[o + 1] = 0.05; smokeP[o + 2] = sm.y - SUN_DIR.z * 1.5 * g; smokeP[o + 3] = R * (0.3 + 0.82 * g);
      smokeQ[o] = seed; smokeQ[o + 1] = 0.5 * fadeIn * endT; smokeQ[o + 2] = erosion; smokeQ[o + 3] = 1;
      smokeR[o] = 2; smokeR[o + 1] = seed * 6.28; smokeR[o + 2] = 0; smokeR[o + 3] = 0;
      // haze
      o = (flat++) * 4;
      smokeP[o] = sm.x; smokeP[o + 1] = 0.09; smokeP[o + 2] = sm.y; smokeP[o + 3] = R * (0.25 + 0.8 * g);
      smokeQ[o] = seed + 0.37; smokeQ[o + 1] = 0.9 * fadeIn; smokeQ[o + 2] = erosion; smokeQ[o + 3] = 0.6;
      smokeR[o] = 1; smokeR[o + 1] = now * 0.03 + seed * 6.28; smokeR[o + 2] = 0; smokeR[o + 3] = 0;
    }
    count = flat;
    // Pass 2: billboard puffs, gathered then depth-sorted far to near.
    let np = 0;
    for (let i = 0; i < nSm; i++) {
      const sm = smokes[i];
      const base = i * 8;
      const g = puffTmp[base];
      const erosion = puffTmp[base + 1];
      const fadeIn = puffTmp[base + 2];
      const seed = puffTmp[base + 3];
      const R = puffTmp[base + 4];
      for (let k = 0; k < PUFFS; k++) {
        const h1 = hash01(seed * 91.7 + k * 13.13);
        const h2 = hash01(seed * 47.3 + k * 29.7);
        const h3 = hash01(seed * 17.9 + k * 71.1);
        let ringR; let height; let size; let ang;
        const drift = now * (0.05 + 0.05 * h3) * (k % 2 === 0 ? 1 : -1);
        if (k === 0) {
          ringR = 0.04; height = 1.25; size = 0.6; ang = 0;
        } else if (low ? k < 5 : k < 7) {
          const cnt = low ? 4 : 6;
          ang = ((k - 1) / cnt) * 6.2832 + seed * 6.28 + drift;
          ringR = 0.5 + 0.1 * h1; height = 0.75 + 0.6 * h2; size = 0.4 + 0.1 * h3;
        } else if (low ? true : k < 10) {
          const cnt = low ? 2 : 3;
          ang = ((k - 7) / cnt) * 6.2832 + seed * 3.1 - drift * 1.4;
          ringR = 0.22 + 0.1 * h1; height = 1.9 + 0.55 * h2; size = 0.36 + 0.08 * h3;
        } else {
          ang = ((k - 10) / 4) * 6.2832 + seed * 1.7 + drift * 0.6 + 0.6;
          ringR = 0.76 + 0.08 * h1; height = 0.55 + 0.3 * h2; size = 0.26 + 0.06 * h3;
        }
        const breathe = 1 + 0.045 * Math.sin(now * (0.5 + h1) + h2 * 6.28);
        const px = sm.x + Math.cos(ang) * ringR * R * g;
        const pz = sm.y + Math.sin(ang) * ringR * R * g;
        const py = height * (0.35 + 0.65 * g) + 0.06 * Math.sin(now * 0.6 + h3 * 6.28);
        const o = np * 8;
        puffKey[np] = px * _camF.x + py * _camF.y + pz * _camF.z;
        puffOrder[np] = np;
        puffScratch[o] = px; puffScratch[o + 1] = py; puffScratch[o + 2] = pz; puffScratch[o + 3] = size * R * (0.22 + 0.78 * g) * breathe;
        puffScratch[o + 4] = seed + k * 0.173; puffScratch[o + 5] = fadeIn * (0.82 + 0.18 * h2);
        puffScratch[o + 6] = erosion + (1 - g) * 0.25; puffScratch[o + 7] = 0.74 + 0.3 * clamp(py / 2.4, 0, 1);
        np++;
      }
    }
    // insertion sort (nearly sorted frame to frame)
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
    for (let i = 0; i < np; i++) {
      const s = puffOrder[i] * 8;
      const o = (count++) * 4;
      smokeP[o] = puffScratch[s]; smokeP[o + 1] = puffScratch[s + 1]; smokeP[o + 2] = puffScratch[s + 2]; smokeP[o + 3] = puffScratch[s + 3];
      smokeQ[o] = puffScratch[s + 4]; smokeQ[o + 1] = puffScratch[s + 5]; smokeQ[o + 2] = puffScratch[s + 6]; smokeQ[o + 3] = puffScratch[s + 7];
      smokeR[o] = 0; smokeR[o + 1] = puffScratch[s + 4] * 6.28; smokeR[o + 2] = 0; smokeR[o + 3] = 0;
    }
    smokeGeom.instanceCount = count;
    smokeAttrP.needsUpdate = true;
    smokeAttrQ.needsUpdate = true;
    smokeAttrR.needsUpdate = true;
  }

  // ---------- Effect recipes ----------
  const recentMuzzles = new Float32Array(8 * 3); // x, y, tick: one flash per shooter per tick (shotgun pellets)
  let recentMuzzleCursor = 0;
  for (let i = 0; i < 8; i++) recentMuzzles[i * 3 + 2] = -1;

  // (mx, my, mz) is the muzzle itself, so the flash follows the shooter's posture.
  function muzzleFlash(mx, my, mz, ux, uz, weapon) {
    const big = weapon === 0 ? 1.35 : weapon === 2 ? 1.15 : 1.0;
    const life = weapon === 0 ? 0.09 : 0.07;
    emit(layerAdd, K_STAR, mx, my, mz, 0, 0, 0, life, C.fireCore, HDR.fire, 1, 0.3 * big, 0.85 * big, 0, 0, Math.random(), 0, weapon === 0 ? 6 : 4, 0);
    emit(layerAdd, K_CONE, mx - ux * 0.1, my, mz - uz * 0.1, ux, 0, uz, life * 0.9, C.fireEdge, HDR.fire * 0.8, 1, 1.5 * big, 0.6 * big, 0, 0, Math.random(), 0, 0, 0);
    emit(layerAdd, K_GLOW, mx, my, mz, 0, 0, 0, life * 0.8, C.fireCore, HDR.fire, 1, 0.3 * big, 0.45 * big, 0, 0, 0, 0, 0, 0);
    // fake light spilled on the floor (replaces the muzzle PointLights)
    emit(layerAdd, K_POOL, mx, 0.045, mz, 0, 0, 0, 0.12, C.fireEdge, 0.5, 1, 2.6 * big, 3.0 * big, 0, 0, 0, 0, 0, 0);
    // powder wisp
    emit(layerAlpha, K_PUFF, mx, my, mz, ux * 1.2, 0.5, uz * 1.2, 0.55, C.powder, 0.8, 0.22, 0.12, 0.5, 0, 2.5, Math.random(), rnd(-1, 1), 0, 0.02);
    // ejected casing: right-hand port, perpendicular to the barrel
    const side = rnd(1.5, 2.6);
    emit(layerAlpha, K_CHIP, mx - ux * 0.6, my, mz - uz * 0.6, -uz * side + ux * rnd(-0.4, 0.4), rnd(2.2, 3.4), ux * side + uz * rnd(-0.4, 0.4),
      2.4, weapon === 0 ? C.crimson : C.brass, weapon === 0 ? 0.55 : 0.85, 1, 0.04, 0.04, 15, 0, Math.random(), rnd(18, 34), weapon === 0 ? 2.6 : 2.2, 0);
  }

  function sparks(x, y, z, nx, nz, count, cA, cB, gain, speed, delay) {
    for (let k = 0; k < count; k++) {
      const ang = Math.random() * 6.2832;
      const spd = speed * rnd(0.35, 1.0);
      emit(layerAdd, K_SPARK, x, y, z,
        nx * spd * 0.7 + Math.cos(ang) * spd * 0.75, rnd(0.6, 3.6), nz * spd * 0.7 + Math.sin(ang) * spd * 0.75,
        rnd(0.16, 0.36), k % 2 === 0 ? cA : cB, gain, 1, 0.03, 0.012, 13, 3.2, Math.random(), 0, 0.035, delay);
    }
  }
  function chips(x, y, z, nx, nz, count, c, gain, sizeLo, sizeHi, aspect, speed, life, delay) {
    for (let k = 0; k < count; k++) {
      const ang = Math.random() * 6.2832;
      const spd = speed * rnd(0.3, 1.0);
      emit(layerAlpha, K_CHIP, x, y, z,
        nx * spd * 0.8 + Math.cos(ang) * spd * 0.6, rnd(0.8, 3.6), nz * spd * 0.8 + Math.sin(ang) * spd * 0.6,
        life * rnd(0.7, 1.0), c, gain * rnd(0.75, 1.1), 1, rnd(sizeLo, sizeHi), rnd(sizeLo, sizeHi), 16, 0, Math.random(), rnd(-22, 22), aspect, delay);
    }
  }
  function dust(x, y, z, nx, nz, count, c, gain, alpha, s0, s1, life, delay) {
    for (let k = 0; k < count; k++) {
      emit(layerAlpha, K_PUFF, x + rnd(-0.1, 0.1), y + rnd(-0.05, 0.1), z + rnd(-0.1, 0.1),
        nx * rnd(0.4, 1.6) + rnd(-0.4, 0.4), rnd(0.25, 0.8), nz * rnd(0.4, 1.6) + rnd(-0.4, 0.4),
        life * rnd(0.75, 1.1), c, gain, alpha, s0, s1 * rnd(0.8, 1.2), 0, 2.2, Math.random(), rnd(-0.8, 0.8), 0, delay);
    }
  }
  function ring(x, y, z, c, gain, alpha, r0, r1, life, thickness, delay) {
    emit(layerAdd, K_RING, x, y, z, 0, 0, 0, life, c, gain, alpha, r0, r1, 0, 0, 0, 0, thickness, delay || 0);
  }

  function impact(hitKind, x1, y1, ux, uz, weapon, delay) {
    const nx = -ux;
    const nz = -uz;
    const ix = x1 + nx * 0.08;
    const iz = y1 + nz * 0.08;
    const heavy = weapon === 2 ? 1.3 : 1.0;
    if (hitKind === 1 || hitKind === 5) {
      // Concrete: chips fly back, pale dust, a short spark; ricochets throw more sparks.
      chips(ix, TRACER_Y, iz, nx, nz, n(hitKind === 5 ? 3 : 4), C.concrete, 0.55, 0.03, 0.06, 1.3, 3.4 * heavy, 2.6, delay);
      dust(ix, TRACER_Y, iz, nx, nz, 1, C.concreteDust, 0.5, 0.5, 0.14, 0.62 * heavy, 0.75, delay);
      sparks(ix, TRACER_Y, iz, nx, nz, n(hitKind === 5 ? 8 : 3), C.fireCore, C.fireEdge, HDR.spark, hitKind === 5 ? 7 : 4.5, delay);
      emit(layerAdd, K_GLOW, ix, TRACER_Y, iz, 0, 0, 0, 0.07, C.fireCore, HDR.spark, 1, 0.16, 0.3, 0, 0, 0, 0, 0, delay);
      addDecal(0, ix, TRACER_Y + rnd(-0.25, 0.3), iz, rnd(0.1, 0.15) * heavy, C.concreteDust, 0.5, 0.95);
      addDecal(2, ix + nx * 0.3, 0.03, iz + nz * 0.3, rnd(0.3, 0.45), C.concreteDust, 0.3, 0.55);
    } else if (hitKind === 2) {
      // Thin cover: wood splinters and tan dust.
      chips(ix, TRACER_Y, iz, nx, nz, n(5), C.woodLight, 0.6, 0.022, 0.04, 3.4, 3.6, 2.6, delay);
      dust(ix, TRACER_Y, iz, nx, nz, 1, C.woodDust, 0.5, 0.45, 0.14, 0.6, 0.7, delay);
      addDecal(0, ix, TRACER_Y + rnd(-0.25, 0.25), iz, rnd(0.09, 0.13), C.woodLight, 0.6, 0.95);
      addDecal(2, ix + nx * 0.3, 0.03, iz + nz * 0.3, rnd(0.28, 0.4), C.woodLight, 0.36, 0.6);
    } else if (hitKind === 3 || hitKind === 4) {
      // Flesh: restrained. A white hit flash, a small dark mist, a few droplets.
      emit(layerAdd, K_GLOW, x1, 1.05, y1, 0, 0, 0, 0.08, C.white, 2.2, 1, 0.14, 0.3, 0, 0, 0, 0, 0, delay);
      emit(layerAlpha, K_PUFF, x1, 1.05, y1, ux * 1.4, 0.3, uz * 1.4, 0.36, C.bloodMist, 0.5, 0.5, 0.1, 0.36, 0, 3.0, Math.random(), 0, 0, delay);
      chips(x1, 1.0, y1, ux, uz, n(hitKind === 4 ? 4 : 2), C.blood, 0.6, 0.02, 0.032, 1.0, 2.6, 1.1, delay);
      if (hitKind === 4) {
        ring(x1, 0.08, y1, C.crimson, 1.6, 0.9, 0.25, 1.25, 0.32, 0.1, delay);
        sparks(x1, 1.05, y1, ux, uz, n(4), C.crimson, C.fireEdge, HDR.spark * 0.7, 4, delay);
      }
    } else if (hitKind === 6) {
      // Helmet dink: silver sparks and a white ping.
      sparks(x1, 1.4, y1, nx, nz, n(9), C.silver, C.fireCore, HDR.spark, 6.5, delay);
      emit(layerAdd, K_STAR, x1, 1.4, y1, 0, 0, 0, 0.09, C.silver, HDR.spark, 1, 0.12, 0.42, 0, 0, Math.random(), 0, 4, delay);
      ring(x1, 0.08, y1, C.silver, 1.3, 0.8, 0.2, 1.3, 0.28, 0.08, delay);
    } else if (hitKind === 7) {
      // Shield deflection: cyan-white sparks thrown back at the shooter and a cool flash on the floor.
      sparks(ix, 1.0, iz, nx, nz, n(11), C.shield, C.fireCore, HDR.spark, 7.5, delay);
      emit(layerAdd, K_STAR, ix, 1.0, iz, 0, 0, 0, 0.1, C.shield, HDR.spark, 1, 0.16, 0.55, 0, 0, Math.random(), 0, 6, delay);
      emit(layerAdd, K_POOL, ix, 0.045, iz, 0, 0, 0, 0.14, C.shield, 0.6, 1, 1.6, 2.0, 0, 0, 0, 0, 0, delay);
      ring(ix, 0.08, iz, C.shield, 1.4, 0.85, 0.22, 1.5, 0.28, 0.08, delay);
    } else if (hitKind === 8) {
      // Allied-body bullet block (M6): muted visual stop with no wall chips, sparks, or decals.
      emit(layerAlpha, K_PUFF, ix, TRACER_Y, iz, nx * 0.5, 0.25, nz * 0.5, 0.22, C.powder, 0.45, 0.35, 0.08, 0.24, 0, 2.5, Math.random(), 0, 0, delay);
    } else {
      // Miss: the round runs out of range and kicks dust off the floor.
      dust(x1, 0.12, y1, nx * 0.4, nz * 0.4, 1, C.concreteDust, 0.42, 0.42, 0.1, 0.5, 0.6, delay);
      chips(x1, 0.08, y1, nx * 0.3, nz * 0.3, n(2), C.concrete, 0.5, 0.022, 0.04, 1.2, 2.2, 1.6, delay);
      addDecal(3, x1, 0.03, y1, rnd(0.08, 0.12), C.concreteDust, 0.4, 0.85);
    }
  }

  const _muzzle = new Float32Array(3);
  function spawnTracer(x0, y0, x1, y1, weapon, hitKind, team) {
    const dx = x1 - x0;
    const dz = y1 - y0;
    const len = Math.hypot(dx, dz);
    if (len < 0.05) return;
    const ux = dx / len;
    const uz = dz / len;
    const speed = weapon === 2 ? 260 : weapon === 0 ? 170 : 210;
    const travel = clamp(len / speed, 0.04, 0.32);
    // The round leaves the shooter's real muzzle when a posed operator stands at the tracer
    // origin (prone and kneeling shooters fire from low down); otherwise from chest height.
    const start = Math.min(0.9, len * 0.5);
    let sx = x0 + ux * start;
    let sy = TRACER_Y;
    let sz = y0 + uz * start;
    if (deps.muzzleNear && deps.muzzleNear(x0, y0, team, _muzzle)) {
      const along = (_muzzle[0] - x0) * ux + (_muzzle[2] - y0) * uz;
      if (along > 0 && along < len * 0.6) {
        sx = _muzzle[0];
        sy = _muzzle[1];
        sz = _muzzle[2];
      }
    }
    const bx = x1 - sx;
    const by = TRACER_Y - sy;
    const bz = y1 - sz;

    // Head colour keeps the hit-kind semantics; the tail carries the shooter's team.
    const head = hitKind === 8 ? C.powder : hitKind === 7 ? C.shield : hitKind === 6 ? C.silver : hitKind === 4 ? C.crimson : weapon === 0 ? C.fireEdge : C.fireCore;
    const tail = team === 1 ? C.blue : C.red;
    const headLen = weapon === 2 ? 3.4 : weapon === 0 ? 1.5 : 2.4;
    const tailLen = weapon === 2 ? 15 : weapon === 0 ? 5 : 9;
    const width = weapon === 2 ? 0.085 : weapon === 0 ? 0.055 : 0.07;
    emit(layerAdd, K_BEAM, sx, sy, sz, bx, by, bz, travel + 0.3, tail, weapon === 0 ? 1.0 : 1.5, 1, width * 1.25, 0, travel, 0, 0, 0, tailLen, 0);
    emit(layerAdd, K_BEAM, sx, sy, sz, bx, by, bz, travel + 0.03, head, HDR.tracer, 1, width, headLen, travel, 0, 0, 0, 0, 0);

    // Muzzle end and impact end are fog-tested separately: seeing a shooter must not
    // reveal what the round hit behind a wall, and vice versa.
    if (isVisibleInView(x0, y0, team)) {
      let dup = false;
      for (let i = 0; i < 8; i++) {
        if (recentMuzzles[i * 3 + 2] === curTick && Math.abs(recentMuzzles[i * 3] - x0) < 0.4 && Math.abs(recentMuzzles[i * 3 + 1] - y0) < 0.4) {
          dup = true;
          break;
        }
      }
      if (!dup) {
        const o = recentMuzzleCursor * 3;
        recentMuzzles[o] = x0; recentMuzzles[o + 1] = y0; recentMuzzles[o + 2] = curTick;
        recentMuzzleCursor = (recentMuzzleCursor + 1) % 8;
        muzzleFlash(sx, sy, sz, ux, uz, weapon);
      }
    }
    const hitsBody = hitKind === 3 || hitKind === 4 || hitKind === 6 || hitKind === 7;
    if (isVisibleInView(x1, y1, hitsBody ? 1 - team : team)) {
      impact(hitKind, x1, y1, ux, uz, weapon, travel);
    }
  }

  function flashBurst(x, z) {
    // Over-exposure: a white-hot core that blooms, a wide halo and a wash of light on the
    // floor, all gone in about a third of a second. No dome, no hard rim.
    emit(layerAdd, K_GLOW, x, 1.1, z, 0, 0, 0, 0.28, C.fireCore, HDR.fire * 0.8, 1, 2.2, 8.5, 0, 0, 0, 0, 0, 0);
    emit(layerAdd, K_GLOW, x, 1.1, z, 0, 0, 0, 0.4, C.white, HDR.fire * 1.5, 1, 0.5, 1.5, 0, 0, 0, 0, 0, 0);
    emit(layerAdd, K_STAR, x, 1.1, z, 0, 0, 0, 0.16, C.white, HDR.fire, 1, 1.2, 4.2, 0, 0, Math.random(), 0.8, 8, 0);
    emit(layerAdd, K_POOL, x, 0.045, z, 0, 0, 0, 0.5, C.fireCore, 0.9, 1, 7.5, 11, 0, 0, 0, 0, 0, 0);
    sparks(x, 1.0, z, 0, 0, n(14), C.white, C.fireCore, HDR.spark, 9, 0);
    dust(x, 0.7, z, 0, 0, n(3), C.powder, 0.75, 0.4, 0.4, 1.5, 1.5, 0.05);
    addDecal(1, x, 0.03, z, 0.8, C.soot, 1, 0.5);
  }

  function doorBreach(x, z) {
    // Planks and splinters that bounce once and stay on the floor for a while.
    for (let k = 0; k < n(9); k++) {
      const ang = Math.random() * 6.2832;
      const spd = rnd(1.8, 6.0);
      emit(layerAlpha, K_CHIP, x + rnd(-0.3, 0.3), rnd(0.4, 1.5), z + rnd(-0.2, 0.2),
        Math.cos(ang) * spd, rnd(1.6, 5.2), Math.sin(ang) * spd,
        rnd(7, 10), k % 3 === 0 ? C.woodLight : C.wood, rnd(0.5, 0.75), 1, 0.06, 0.06, 17, 0, Math.random(), rnd(-14, 14), rnd(3.2, 5.0), 0);
    }
    chips(x, 1.0, z, 0, 0, n(10), C.woodLight, 0.6, 0.022, 0.045, 2.4, 6.0, 6.0, 0);
    dust(x, 0.7, z, 0, 0, n(4), C.woodDust, 0.5, 0.55, 0.45, 1.7, 1.4, 0);
    sparks(x, 1.0, z, 0, 0, n(6), C.fireEdge, C.fireCore, HDR.spark * 0.7, 6, 0);
    emit(layerAdd, K_GLOW, x, 1.0, z, 0, 0, 0, 0.1, C.fireEdge, HDR.spark, 1, 0.4, 1.1, 0, 0, 0, 0, 0, 0);
    ring(x, 0.08, z, C.neutral, 1.0, 0.7, 0.35, 2.6, 0.34, 0.07, 0);
    addDecal(2, x, 0.03, z, 1.25, C.woodLight, 0.5, 0.9);
    addDecal(1, x, 0.03, z, 0.85, C.soot, 1, 0.4);
  }

  function bombBeep(x, z, urgency) {
    // Lives shrink with the beep period so late, fast beeps do not pile up into a solid disc.
    const life = 0.09 + 0.17 * (1 - urgency);
    emit(layerAdd, K_GLOW, x, 0.55, z, 0, 0, 0, life, C.objectiveHot, HDR.objective * (1.2 + 0.8 * urgency), 1, 0.2, 0.42 + 0.2 * urgency, 0, 0, 0, 0, 0, 0);
    emit(layerAdd, K_POOL, x, 0.045, z, 0, 0, 0, life * 1.2, C.objective, 0.16 + 0.12 * urgency, 1, 2.0, 2.8 + urgency, 0, 0, 0, 0, 0, 0);
    ring(x, 0.08, z, C.objective, 1.2, 0.7, 0.3, 2.4 + 1.6 * urgency, 0.14 + 0.36 * (1 - urgency), 0.045, 0);
  }

  function detonation(x, z) {
    emit(layerAdd, K_GLOW, x, 1.2, z, 0, 0, 0, 0.5, C.fireCore, HDR.fire, 1, 1.6, 9, 0, 0, 0, 0, 0, 0);
    emit(layerAdd, K_GLOW, x, 1.2, z, 0, 0, 0, 0.95, C.fireEdge, HDR.fire * 0.55, 1, 1.5, 6.0, 0, 0, 0, 0, 0, 0);
    emit(layerAdd, K_STAR, x, 1.2, z, 0, 0, 0, 0.24, C.fireCore, HDR.fire, 1, 1.6, 6.5, 0, 0, Math.random(), 0.6, 10, 0);
    emit(layerAdd, K_POOL, x, 0.045, z, 0, 0, 0, 1.0, C.fireEdge, 0.85, 1, 9, 18, 0, 0, 0, 0, 0, 0);
    ring(x, 0.1, z, C.fireCore, 1.6, 0.8, 1.0, 22, 0.75, 0.03, 0);
    ring(x, 0.1, z, C.fireEdge, 0.9, 0.6, 0.6, 12, 1.1, 0.08, 0.05);
    for (let k = 0; k < n(26); k++) {
      const ang = Math.random() * 6.2832;
      const spd = rnd(1.5, 9);
      emit(layerAdd, K_GLOW, x, rnd(0.6, 1.6), z, Math.cos(ang) * spd, rnd(1.5, 7.5), Math.sin(ang) * spd,
        rnd(0.45, 1.0), k % 3 === 0 ? C.fireCore : C.fireEdge, HDR.fire * rnd(0.3, 0.6), 1, rnd(0.5, 1.0), rnd(1.4, 2.6), -2, 2.4, 0, 0, 0, rnd(0, 0.08));
    }
    for (let k = 0; k < n(18); k++) {
      const ang = Math.random() * 6.2832;
      const spd = rnd(0.8, 5.5);
      emit(layerAlpha, K_PUFF, x + Math.cos(ang) * rnd(0, 1.5), rnd(0.6, 2.0), z + Math.sin(ang) * rnd(0, 1.5),
        Math.cos(ang) * spd, rnd(1.2, 3.8), Math.sin(ang) * spd,
        rnd(2.6, 4.6), C.soot, rnd(0.9, 1.7), 0.85, rnd(0.7, 1.2), rnd(2.2, 3.8), -0.5, 1.4, Math.random(), rnd(-0.4, 0.4), 0, rnd(0.08, 0.4));
    }
    sparks(x, 1.2, z, 0, 0, n(60), C.fireCore, C.fireEdge, HDR.spark, 22, 0);
    chips(x, 1.0, z, 0, 0, n(34), C.concrete, 0.5, 0.035, 0.085, 1.5, 13, 7, 0.02);
    addDecal(1, x, 0.03, z, 5.2, C.soot, 1, 0.82);
    addDecal(1, x + rnd(-1, 1), 0.031, z + rnd(-1, 1), 3.0, C.soot, 0.6, 0.7);
    addDecal(2, x, 0.032, z, 6.5, C.concreteDust, 0.4, 0.8);
  }

  // ---------- Flashbang canisters (in flight) ----------
  const flashCanGeom = tg(new THREE.CylinderGeometry(0.11, 0.11, 0.34, 8));
  const flashBandGeom = tg(new THREE.CylinderGeometry(0.118, 0.118, 0.1, 8));
  const flashSparkGeom = tg(new THREE.SphereGeometry(0.08, 6, 6));
  const flashCanMat = tm(new THREE.MeshStandardMaterial({ color: 0xd7dbe0, roughness: 0.3, metalness: 0.7 }));
  const flashBandMat = tm(new THREE.MeshStandardMaterial({ color: 0x38bdf8, roughness: 0.5, metalness: 0.3 }));
  const smokeBandMat = tm(new THREE.MeshStandardMaterial({ color: 0x10b981, roughness: 0.5, metalness: 0.3 }));
  const flashSparkMat = tm(new THREE.MeshBasicMaterial({ color: new THREE.Color(PALETTE.fireCore).multiplyScalar(HDR.spark) }));
  const smokeSparkMat = tm(new THREE.MeshBasicMaterial({ color: new THREE.Color(0x10b981).multiplyScalar(HDR.teamGlow) }));
  const flashCanPool = [];
  for (let i = 0; i < MAX_FLASH_CANISTERS; i++) {
    const group = new THREE.Group();
    group.visible = false;
    const body = new THREE.Mesh(flashCanGeom, flashCanMat);
    const band = new THREE.Mesh(flashBandGeom, flashBandMat);
    const spark = new THREE.Mesh(flashSparkGeom, flashSparkMat);
    spark.position.y = 0.21;
    group.add(body, band, spark);
    scene.add(group);
    flashCanPool.push({ group, band, spark });
  }

  // ---------- Heal tethers ----------
  const tetherGeom = tg(new THREE.CylinderGeometry(0.05, 0.05, 1.0, 8));
  tetherGeom.rotateZ(-Math.PI / 2);
  const healRingGeom = tg(new THREE.RingGeometry(0.76, 0.86, 32));
  const healColor = new THREE.Color(PALETTE.heal).multiplyScalar(HDR.teamGlow);
  const healPool = [];
  for (let i = 0; i < MAX_HEAL_TETHERS; i++) {
    const mat = tm(new THREE.MeshBasicMaterial({ color: healColor.clone(), transparent: true, opacity: 1, depthWrite: false, blending: THREE.AdditiveBlending }));
    const beam = new THREE.Mesh(tetherGeom, mat);
    beam.visible = false;
    beam.renderOrder = 11;
    const ringMat = tm(new THREE.MeshBasicMaterial({ color: healColor.clone(), transparent: true, opacity: 1, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide }));
    const hring = new THREE.Mesh(healRingGeom, ringMat);
    hring.rotation.x = -Math.PI / 2;
    hring.position.y = 0.06;
    hring.visible = false;
    scene.add(beam, hring);
    healPool.push({ beam, mat, ring: hring, ringMat, acc: 0 });
  }

  // ---------- Weapon drops ----------
  const dropTagTex = [tt(createWeaponTagTexture('SG')), tt(createWeaponTagTexture('AR')), tt(createWeaponTagTexture('DMR'))];
  const dropRingGeom = tg(new THREE.RingGeometry(0.6, 0.68, 32));
  const dropGeoms = [
    tg(new THREE.BoxGeometry(0.62, 0.13, 0.13)),
    tg(new THREE.BoxGeometry(0.84, 0.11, 0.1)),
    tg(new THREE.BoxGeometry(1.12, 0.09, 0.08)),
  ];
  const dropGunMat = tm(new THREE.MeshStandardMaterial({ color: 0xaab2bd, roughness: 0.38, metalness: 0.6 }));
  const dropPool = [];
  for (let i = 0; i < MAX_DROPS; i++) {
    const root = new THREE.Group();
    root.visible = false;
    const ringMat = tm(new THREE.MeshBasicMaterial({ color: PALETTE.wallTrim, transparent: true, opacity: 0.5, depthWrite: false, side: THREE.DoubleSide }));
    const dring = new THREE.Mesh(dropRingGeom, ringMat);
    dring.rotation.x = -Math.PI / 2;
    dring.position.y = 0.055;
    root.add(dring);
    const wHolder = new THREE.Group();
    const meshes = dropGeoms.map((g) => new THREE.Mesh(g, dropGunMat));
    wHolder.add(meshes[0], meshes[1], meshes[2]);
    root.add(wHolder);
    const tagMat = tm(new THREE.SpriteMaterial({ map: dropTagTex[1], transparent: true, depthTest: false, depthWrite: false }));
    const tag = new THREE.Sprite(tagMat);
    tag.position.set(0, 1.05, 0);
    tag.scale.set(1.25, 0.52, 1);
    tag.renderOrder = 14;
    setOverlay(tag);
    root.add(tag);
    scene.add(root);
    dropPool.push({ root, ring: dring, ringMat, wHolder, meshes, tagMat });
  }

  // ---------- Belief ghosts ----------
  const _tmpTorso = new THREE.BoxGeometry(0.46, 0.62, 0.34);
  const ghostTorsoEdgesGeom = tg(new THREE.EdgesGeometry(_tmpTorso, 25));
  _tmpTorso.dispose();
  const _tmpHead = new THREE.OctahedronGeometry(0.2, 0);
  const ghostHeadEdgesGeom = tg(new THREE.EdgesGeometry(_tmpHead, 25));
  _tmpHead.dispose();
  const ghostCoreGeom = tg(new THREE.BoxGeometry(0.42, 0.58, 0.3));
  const ghostHexRingGeom = tg(new THREE.RingGeometry(0.54, 0.64, 6));
  const ghostBracketGeom = tg(createCornerBracketGeometry(0.62, 0.24));
  const ghostPool = [];
  for (let i = 0; i < MAX_GHOSTS; i++) {
    const root = new THREE.Group();
    root.visible = false;
    const edgeMat = tm(new THREE.LineBasicMaterial({ color: PALETTE.teamBlue, transparent: true, opacity: 0.78, depthWrite: false }));
    const torso = new THREE.LineSegments(ghostTorsoEdgesGeom, edgeMat);
    torso.position.y = 0.65;
    torso.renderOrder = 20;
    const head = new THREE.LineSegments(ghostHeadEdgesGeom, edgeMat);
    head.position.y = 1.22;
    head.renderOrder = 20;
    const coreMat = tm(new THREE.MeshBasicMaterial({ color: PALETTE.teamBlue, transparent: true, opacity: 0.14, depthWrite: false }));
    const core = new THREE.Mesh(ghostCoreGeom, coreMat);
    core.position.y = 0.65;
    core.renderOrder = 19;
    const hexRingMat = tm(new THREE.MeshBasicMaterial({ color: PALETTE.teamBlue, transparent: true, opacity: 0.72, depthWrite: false, side: THREE.DoubleSide }));
    const hexRing = new THREE.Mesh(ghostHexRingGeom, hexRingMat);
    hexRing.rotation.x = -Math.PI / 2;
    hexRing.position.y = 0.08;
    hexRing.renderOrder = 20;
    const bracketMat = tm(new THREE.LineBasicMaterial({ color: PALETTE.teamBlueEdge, transparent: true, opacity: 0.38, depthWrite: false }));
    const bracket = new THREE.LineSegments(ghostBracketGeom, bracketMat);
    bracket.position.y = 0.075;
    bracket.visible = false;
    bracket.renderOrder = 20;
    const tagCanvas = document.createElement('canvas');
    tagCanvas.width = 128;
    tagCanvas.height = 36;
    const tagCtx = tagCanvas.getContext('2d');
    const tagTex = tt(new THREE.CanvasTexture(tagCanvas));
    tagTex.colorSpace = THREE.SRGBColorSpace;
    const tagMat = tm(new THREE.SpriteMaterial({ map: tagTex, transparent: true, depthTest: false, depthWrite: false }));
    const tagSprite = new THREE.Sprite(tagMat);
    tagSprite.position.set(0, 1.86, 0);
    tagSprite.scale.set(2.05, 0.56, 1);
    tagSprite.renderOrder = 21;
    setOverlay(tagSprite);
    root.add(core, torso, head, hexRing, bracket, tagSprite);
    scene.add(root);
    ghostPool.push({ root, core, coreMat, torso, head, edgeMat, hexRing, hexRingMat, bracket, bracketMat, tagCtx, tagTex, lastKey: '' });
  }

  // ---------- Radio bubbles (overlay) ----------
  const RADIO_CSS = hexCss(PALETTE.radio);
  const radioBubblePool = [];
  for (let i = 0; i < MAX_RADIO_BUBBLES; i++) {
    const rCanvas = document.createElement('canvas');
    rCanvas.width = 176;
    rCanvas.height = 44;
    const rCtx = rCanvas.getContext('2d');
    const rTex = tt(new THREE.CanvasTexture(rCanvas));
    rTex.colorSpace = THREE.SRGBColorSpace;
    const rMat = tm(new THREE.SpriteMaterial({ map: rTex, transparent: true, depthTest: false, depthWrite: false }));
    const sprite = new THREE.Sprite(rMat);
    sprite.visible = false;
    sprite.scale.set(5.4, 1.35, 1);
    sprite.renderOrder = 24;
    setOverlay(sprite);
    scene.add(sprite);
    radioBubblePool.push({ ctx: rCtx, tex: rTex, mat: rMat, sprite, lastKey: '' });
  }

  function redrawRadioBubble(slot, team, label, emergent) {
    const key = `${team}|${label}|${emergent ? 1 : 0}`;
    if (key === slot.lastKey) return;
    slot.lastKey = key;
    const g = slot.ctx;
    const W = 176;
    const H = 44;
    g.clearRect(0, 0, W, H);
    const px = 6;
    const py = 4;
    const pw = W - 12;
    const ph = 30;
    const teamCol = hexCss(team === 1 ? PALETTE.teamBlue : PALETTE.teamRed);

    // Dark-glass pill + downward caret. Violet means "radio"; the left bar says whose.
    traceRoundedRect(g, px, py, pw, ph, 6);
    g.fillStyle = 'rgba(11, 12, 15, 0.92)';
    g.fill();
    g.beginPath();
    g.moveTo(W * 0.5 - 6, py + ph - 0.5);
    g.lineTo(W * 0.5, py + ph + 6.5);
    g.lineTo(W * 0.5 + 6, py + ph - 0.5);
    g.closePath();
    g.fill();
    traceRoundedRect(g, px, py, pw, ph, 6);
    if (emergent) g.setLineDash([7, 4]);
    g.strokeStyle = RADIO_CSS;
    g.lineWidth = 2;
    g.stroke();
    g.setLineDash([]);
    g.lineWidth = 1.6;
    g.beginPath();
    g.moveTo(W * 0.5 - 5.5, py + ph);
    g.lineTo(W * 0.5, py + ph + 6.2);
    g.lineTo(W * 0.5 + 5.5, py + ph);
    g.stroke();
    g.fillStyle = teamCol;
    traceRoundedRect(g, px + 4, py + 4, 4.5, ph - 8, 2);
    g.fill();

    const maxTextW = pw - 22;
    let fontSize = 17;
    g.font = `800 ${fontSize}px ui-monospace, "JetBrains Mono", Menlo, monospace`;
    const measured = g.measureText(label).width;
    if (measured > maxTextW && measured > 0) {
      fontSize = Math.max(11, Math.floor((fontSize * maxTextW) / measured));
      g.font = `800 ${fontSize}px ui-monospace, "JetBrains Mono", Menlo, monospace`;
    }
    g.fillStyle = emergent ? '#ede9fe' : '#f8fafc';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(label, px + 11 + (pw - 14) * 0.5, py + ph * 0.52);
    slot.tex.needsUpdate = true;
  }

  // ---------- Sound / ping rings (frame-driven thin line loops) ----------
  const frameRingGeom = tg(createUnitCircleLineGeometry(48));
  const frameRingPool = [];
  for (let i = 0; i < MAX_FRAME_RINGS; i++) {
    const mat = tm(new THREE.LineBasicMaterial({ color: PALETTE.wallTrim, transparent: true, opacity: 0, depthWrite: false, clippingPlanes: deps.clipPlanes || null }));
    const mesh = new THREE.LineLoop(frameRingGeom, mat);
    mesh.visible = false;
    mesh.renderOrder = 9;
    scene.add(mesh);
    frameRingPool.push({ mesh, mat });
  }
  const topSoundIdx = new Int32Array(MAX_SOUND_RINGS);
  const topSoundTtl = new Float32Array(MAX_SOUND_RINGS);
  // Sound kinds: 0 footstep (neutral), 1 gunfire (warm), 2/5 sharp metallic (white), 3 objective, 4 door/wood, 6 radio callout (violet), 7 site_channel (emerald).
  const SOUND_HEX = [PALETTE.wallTrim, PALETTE.fireEdge, 0xe5e9ee, PALETTE.objective, PALETTE.coverWood, 0xf8fafc, 0xa78bfa, 0x10b981];

  // ---------- Frame-driven state ----------
  const _rgb = [0, 0, 0];
  const _v0 = new THREE.Vector3();
  const _q0 = new THREE.Quaternion();
  const _xAxis = new THREE.Vector3(1, 0, 0);
  const prevAlive = new Int8Array(32).fill(-1);
  const prevBlind = new Int16Array(32);
  let curTick = -1;
  let prevTick = -1;
  let prevDone = false;
  let prevView = '';
  let prevRound = -1;
  let clearRequested = false;
  let bombPhase = 0;
  let bombSiteX = 0;
  let bombSiteZ = 0;
  let bombKnown = false;
  let defuseAcc = 0;
  let honestTeam = -1;
  const breachXZ = new Float32Array(8);

  function clearTransient() {
    // Kill every particle, including delayed impacts queued by tracers of an earlier tick.
    for (const L of [layerAdd, layerAlpha]) {
      for (let i = 0; i < L.capacity; i++) L.data[i * STRIDE + 3] = -1e9;
      L.dirtyLo = 0;
      L.wrapped = true; // full upload on the next flush
    }
    recentMuzzleCursor = 0;
    for (let i = 0; i < 8; i++) recentMuzzles[i * 3 + 2] = -1;
  }

  /** Host asks for a wipe (round start, rewind, replay step). update() decides: a normal
   *  one-tick step of replay playback keeps effects alive so replays look like live play. */
  function requestClear() {
    clearRequested = true;
  }

  function onEvent(type, ev) {
    const ex = Number(ev.x) || 0;
    const ez = Number(ev.y) || 0;
    if (type === 'ping') {
      if (honestTeam >= 0 && ev.team !== honestTeam) return;
      ring(ex, 0.07, ez, ev.team === 1 ? C.blue : C.red, 1.4, 0.8, 0.4, 3.2, 0.55, 0.05, 0);
    } else if (type === 'sound') {
      const kind = ev.sound_kind ?? ev.hit_kind ?? 0;
      _col.setHex(SOUND_HEX[kind] ?? SOUND_HEX[0]);
      _rgb[0] = _col.r; _rgb[1] = _col.g; _rgb[2] = _col.b;
      ring(ex, 0.07, ez, _rgb, 1, 0.45, 0.4, soundVisualRadius(ev.r || 4.0), 0.55, 0.04, 0);
    }
  }

  /**
   * Per-frame update. ctx (reused by the caller, never retained):
   *   tick, newTick, nowSec, dt, viewMode, isReplay, humanActive, showGhosts, showRadio,
   *   showSoundRings, agents, nAgents, agentById (array[32])
   */
  function update(frame, ctx) {
    if (timeBase < 0) timeBase = ctx.nowSec;
    now = ctx.nowSec - timeBase;
    if (ctx.newTick) lastTickClock = now;
    // Debug aid for screenshots (?vfx_hold=0.06): the effect clock stops that many seconds
    // after the last sim tick, so a paused sim shows tracers frozen in flight.
    if (HOLD_SEC >= 0) now = Math.min(now, lastTickClock + HOLD_SEC);
    uTime.value = now;
    const dt = ctx.dt;
    frameNo++;
    const tick = ctx.tick;
    const step = tick - prevTick;
    const smallStep = step >= 0 && step <= 3;
    const viewMode = ctx.viewMode;
    honestTeam = viewMode === 'blue' ? 1 : viewMode === 'red' ? 0 : -1;
    const agents = ctx.agents;
    const nAgents = ctx.nAgents;
    curTick = tick;

    const mapSize = deps.getMapSize();
    uArena.value.set(mapSize[0], mapSize[1]);
    const viewH = Math.max(1, deps.getViewHeight());
    uPx.value = 2 / (camera.projectionMatrix.elements[5] * viewH);

    // ---- Wipe policy ----
    if (prevTick >= 0 && !smallStep) clearTransient();
    else if (clearRequested && step === 0 && ctx.isReplay) clearTransient(); // entering replay
    clearRequested = false;

    // ---- Decal clock: marks are keyed by round and tick ----
    const round = (frame.scoreboard && frame.scoreboard.round_num) || 0;
    const newRound = round !== prevRound || (step < 0 && tick <= 2); // next round, next battle, or rewind to the start
    if (newRound || viewMode !== prevView) {
      // New round, or the fog-of-war view changed: marks seen in one view must not leak into another.
      clearDecals();
    }
    prevRound = round;
    prevView = viewMode;
    roundBase = (round % 512) * 4096;
    curKey = roundBase + Math.min(tick, 4095);
    uKeyMin.value = roundBase;
    uKeyMax.value = curKey;
    // Ticks that already left their marks are not stamped again when a replay runs over them.
    decalsAllowed = curKey > decalHighKey;

    // ---- Tracers: once per sim tick, fog-filtered ----
    if (ctx.newTick) {
      const fTracers = frame.tracers || [];
      for (let i = 0; i < fTracers.length; i++) {
        const tr = fTracers[i];
        const team = tr.team || 0;
        if (!isVisibleInView(tr.x0, tr.y0, team) && !isVisibleInView(tr.x1, tr.y1, team)) continue;
        spawnTracer(tr.x0, tr.y0, tr.x1, tr.y1, tr.weapon ?? 1, tr.hit_kind || 0, team);
      }
    }

    // ---- Door breaches: read from the frame's own event list (scrub playback has no host
    // events). A double door reports one event per tile: merge neighbours into one burst.
    if (ctx.newTick && smallStep) {
      const fEvents = frame.events || [];
      let nBreach = 0;
      for (let i = 0; i < fEvents.length && nBreach < 4; i++) {
        const ev = fEvents[i];
        if (ev.kind !== 'door_breach') continue;
        const bx = Number(ev.x) || 0;
        const bz = Number(ev.y) || 0;
        let merged = false;
        for (let k = 0; k < nBreach; k++) {
          if (Math.abs(breachXZ[k * 2] - bx) < 1.6 && Math.abs(breachXZ[k * 2 + 1] - bz) < 1.6) {
            breachXZ[k * 2] = (breachXZ[k * 2] + bx) * 0.5;
            breachXZ[k * 2 + 1] = (breachXZ[k * 2 + 1] + bz) * 0.5;
            merged = true;
            break;
          }
        }
        if (!merged) {
          breachXZ[nBreach * 2] = bx;
          breachXZ[nBreach * 2 + 1] = bz;
          nBreach++;
        }
      }
      for (let k = 0; k < nBreach; k++) {
        if (isVisibleInView(breachXZ[k * 2], breachXZ[k * 2 + 1], -1)) doorBreach(breachXZ[k * 2], breachXZ[k * 2 + 1]);
      }
    }

    // ---- Flashbang & B3 Smoke canisters in flight, burst on the frame that reports the pop ----
    const flashes = frame.flashes || [];
    let flUsed = 0;
    for (let i = 0; i < flashes.length; i++) {
      const fl = flashes[i];
      if (!isVisibleInView(fl.x, fl.y, fl.team)) continue;
      const isSmokeCan = fl.kind === 'smoke';
      if (fl.popped) {
        if (ctx.newTick && !isSmokeCan) flashBurst(fl.x, fl.y);
        continue;
      }
      if (flUsed >= MAX_FLASH_CANISTERS) continue;
      const slot = flashCanPool[flUsed++];
      const phase = ctx.nowSec * 12 + (fl.id ?? i) * 2.1;
      const canH = 0.22 + Math.abs(Math.sin(phase * 0.65)) * (isSmokeCan ? 0.52 : 0.65);
      slot.group.visible = true;
      slot.group.position.set(fl.x, canH, fl.y);
      slot.group.rotation.set(phase, phase * 0.7, phase * 0.5);
      const sp = 0.75 + 0.45 * Math.sin(ctx.nowSec * 45);
      slot.spark.scale.set(sp, sp, sp);
      slot.spark.material = isSmokeCan ? smokeSparkMat : flashSparkMat;
      slot.band.material = isSmokeCan ? smokeBandMat : flashBandMat;
      if (isSmokeCan && ctx.newTick) {
        dust(fl.x, canH, fl.y, 0, 0.35, 1, C.concreteDust, 0.35, 0.28, 0.18, 0.65, 0.7, 0.03);
      }
    }
    for (let i = flUsed; i < MAX_FLASH_CANISTERS; i++) flashCanPool[i].group.visible = false;

    // ---- Per-agent transitions (frame data, so scrub playback gets them too) ----
    for (let i = 0; i < nAgents; i++) {
      const ag = agents[i];
      const id = ag.id ?? i;
      if (id < 0 || id >= 32) continue;
      const alive = ag.alive && !ag.downed ? 1 : 0;
      const blind = ag.blind_ticks || 0;
      if (ctx.newTick && smallStep && step > 0) {
        if (prevAlive[id] === 1 && alive === 0 && isVisibleInView(ag.x, ag.y, ag.team)) {
          ring(ag.x, 0.1, ag.y, ag.team === 1 ? C.blue : C.red, 1.5, 0.9, 0.35, 2.3, 0.45, 0.07, 0);
          dust(ag.x, 0.3, ag.y, 0, 0, 2, C.concreteDust, 0.42, 0.4, 0.25, 0.9, 0.9, 0.05);
        }
        if (prevBlind[id] === 0 && blind > 0 && alive && isVisibleInView(ag.x, ag.y, ag.team)) {
          emit(layerAdd, K_STAR, ag.x, 1.5, ag.y, 0, 0, 0, 0.3, C.white, HDR.spark, 1, 0.15, 0.6, 0, 0, Math.random(), 2.0, 4, 0);
        }
      }
      prevAlive[id] = alive;
      prevBlind[id] = blind;
    }

    // ---- Bomb drama ----
    const armed = frame.armed_site === 1 ? 1 : frame.armed_site === 2 ? 2 : frame.site_a_armed ? 1 : frame.site_b_armed ? 2 : 0;
    const done = Boolean(frame.done);
    if (armed) {
      const site = armed === 1 ? frame.site_a : frame.site_b;
      if (site) {
        bombSiteX = site[0];
        bombSiteZ = site[1];
        bombKnown = true;
      }
    }
    if (armed && !done && bombKnown) {
      // Absent plant_fuse_ticks indicates a pre-#115 recording (legacy 240t fuse);
      // all live and newly recorded frames carry plant_fuse_ticks explicitly.
      const fuseTotal = (Number.isFinite(frame.plant_fuse_ticks) && frame.plant_fuse_ticks > 0)
        ? frame.plant_fuse_ticks
        : LEGACY_FUSE_TICKS;
      const fuse = clamp((frame.fuse_remaining || 0) / fuseTotal, 0, 1);
      const urgency = 1 - fuse;
      // Beep period shrinks from 1 s to 0.11 s as the fuse burns down.
      const period = 0.11 + 0.9 * fuse * fuse;
      bombPhase += dt / period;
      if (bombPhase >= 1) {
        bombPhase = 0;
        bombBeep(bombSiteX, bombSiteZ, urgency);
      }
      const defuse = frame.defuse_prog || 0;
      if (defuse > 0) {
        defuseAcc += dt * (14 + 30 * defuse);
        while (defuseAcc >= 1) {
          defuseAcc -= 1;
          sparks(bombSiteX + rnd(-0.15, 0.15), 0.5, bombSiteZ + rnd(-0.15, 0.15), 0, 0, 1, C.fireCore, C.shield, HDR.spark, 3.5, 0);
        }
        if (Math.random() < dt * 6) {
          emit(layerAdd, K_GLOW, bombSiteX, 0.5, bombSiteZ, 0, 0, 0, 0.08, C.shield, HDR.spark, 1, 0.12, 0.3, 0, 0, 0, 0, 0, 0);
        }
      }
    } else {
      bombPhase = 0.999; // first beep fires on the frame the bomb is armed
      defuseAcc = 0;
    }
    if (done && !prevDone && smallStep && prevTick >= 0 && frame.win_reason === 3 && bombKnown) {
      detonation(bombSiteX, bombSiteZ);
    }
    if (!armed && !done) bombKnown = false;
    prevDone = done;

    // ---- Smoke ----
    updateSmoke(frame, dt, honestTeam >= 0);

    // ---- Heal tethers ----
    let healUsed = 0;
    for (let i = 0; i < nAgents && healUsed < MAX_HEAL_TETHERS; i++) {
      const healer = agents[i];
      const tId = healer.healing_target ?? -1;
      if (!healer.alive || tId < 0 || tId >= 32) continue;
      const target = ctx.agentById[tId];
      if (!target || !target.alive) continue;
      if (!isVisibleInView(healer.x, healer.y, healer.team) && !isVisibleInView(target.x, target.y, target.team)) continue;
      const dx = target.x - healer.x;
      const dz = target.y - healer.y;
      const len = Math.hypot(dx, dz);
      if (len < 0.05) continue;
      const slot = healPool[healUsed++];
      const pulse = 0.65 + 0.35 * Math.sin(ctx.nowSec * 12);
      slot.beam.position.set((healer.x + target.x) * 0.5, 0.95, (healer.y + target.y) * 0.5);
      _v0.set(dx / len, 0, dz / len);
      _q0.setFromUnitVectors(_xAxis, _v0);
      slot.beam.quaternion.copy(_q0);
      slot.beam.scale.set(len, 0.85 + 0.35 * pulse, 0.85 + 0.35 * pulse);
      slot.mat.color.copy(healColor).multiplyScalar(0.6 * pulse);
      slot.beam.visible = true;
      slot.ring.position.set(target.x, 0.06, target.y);
      slot.ring.scale.set(1.0 + 0.14 * pulse, 1.0 + 0.14 * pulse, 1);
      slot.ringMat.color.copy(healColor).multiplyScalar(0.6 * pulse);
      slot.ring.visible = true;
      // motes flowing from the medic to the patient
      slot.acc += dt * 9;
      if (slot.acc >= 1) {
        slot.acc = 0;
        const travel = 0.45;
        emit(layerAdd, K_GLOW, healer.x, 0.95, healer.y, dx / travel, rnd(-0.2, 0.4), dz / travel, travel, C.heal, HDR.teamGlow * 1.5, 1, 0.09, 0.05, 0, 0, 0, 0, 0, 0);
      }
    }
    for (let i = healUsed; i < MAX_HEAL_TETHERS; i++) {
      healPool[i].beam.visible = false;
      healPool[i].ring.visible = false;
    }

    // ---- Weapon drops ----
    const drops = frame.drops || [];
    let dropUsed = 0;
    for (let i = 0; i < drops.length && dropUsed < MAX_DROPS; i++) {
      const dr = drops[i];
      // team -1 never matches the honest team, so honest views only show drops in sight
      if (!isVisibleInView(dr.x, dr.y, -1)) continue;
      const slot = dropPool[dropUsed++];
      const wIdx = (dr.weapon === 0 || dr.weapon === 2) ? dr.weapon : 1;
      const pulse = 0.55 + 0.45 * Math.sin(ctx.nowSec * 5.0 + (dr.id ?? i) * 1.3);
      slot.root.visible = true;
      slot.root.position.set(dr.x, 0, dr.y);
      slot.ringMat.opacity = 0.3 + 0.3 * pulse;
      slot.ring.scale.set(0.95 + 0.1 * pulse, 0.95 + 0.1 * pulse, 1);
      slot.wHolder.position.y = 0.36 + 0.08 * Math.sin(ctx.nowSec * 3.8 + i);
      slot.wHolder.rotation.y = ctx.nowSec * 1.4 + i;
      slot.meshes[0].visible = wIdx === 0;
      slot.meshes[1].visible = wIdx === 1;
      slot.meshes[2].visible = wIdx === 2;
      slot.tagMat.map = dropTagTex[wIdx];
    }
    for (let i = dropUsed; i < MAX_DROPS; i++) dropPool[i].root.visible = false;

    // ---- Belief ghosts (with overlap suppression) ----
    const ghosts = frame.ghosts || [];
    let ghostUsed = 0;
    if (ctx.showGhosts) {
      for (let i = 0; i < ghosts.length && ghostUsed < MAX_GHOSTS; i++) {
        const gh = ghosts[i];
        if (viewMode === 'blue' && gh.observer_team === 0) continue;
        if (viewMode === 'red' && gh.observer_team === 1) continue;
        const isJepa = gh.source === 'jepa';
        let suppress = false;
        if (viewMode === 'xray') {
          if (!isJepa && gh.overlap_body) {
            suppress = true;
          } else {
            const threshSq = isJepa ? (1.1 * 1.1) : (2.2 * 2.2);
            for (let j = 0; j < nAgents; j++) {
              const ag = agents[j];
              if (!ag.alive || ag.downed || ag.team !== gh.team) continue;
              const dx = gh.x - ag.x;
              const dy = gh.y - ag.y;
              if (dx * dx + dy * dy <= threshSq) { suppress = true; break; }
            }
          }
        } else if (honestTeam >= 0) {
          if (gh.visible_to_observer) {
            suppress = true;
          } else {
            for (let j = 0; j < nAgents; j++) {
              const ag = agents[j];
              if (!ag.alive || ag.downed || ag.team === honestTeam) continue;
              const dx = gh.x - ag.x;
              const dy = gh.y - ag.y;
              if (dx * dx + dy * dy <= 1.6 * 1.6 && isVisibleInView(ag.x, ag.y, ag.team)) { suppress = true; break; }
            }
          }
        }
        if (suppress) continue;

        const slot = ghostPool[ghostUsed++];
        const conf = clamp(gh.conf || 0.5, 0.1, 1.0);
        const isBlueTarget = gh.team === 1;
        slot.root.visible = true;
        slot.root.position.set(gh.x, 0, gh.y);
        if (isJepa) {
          const hex = isBlueTarget ? PALETTE.teamBlue : PALETTE.teamRed;
          const pulse = 0.88 + 0.12 * Math.sin(ctx.nowSec * 5 + i);
          const bob = 0.055 * Math.sin(ctx.nowSec * 3.5 + i);
          slot.edgeMat.color.setHex(hex);
          slot.edgeMat.opacity = (0.5 + 0.36 * conf) * pulse;
          slot.coreMat.color.setHex(hex);
          slot.coreMat.opacity = 0.14 * conf;
          slot.torso.position.y = 0.65 + bob;
          slot.core.position.y = 0.65 + bob;
          slot.head.position.y = 1.22 + bob;
          slot.hexRing.visible = true;
          slot.bracket.visible = false;
          slot.hexRingMat.color.setHex(hex);
          slot.hexRingMat.opacity = 0.72 * conf;
          slot.hexRing.position.y = 0.08 + 0.02 * Math.sin(ctx.nowSec * 3.5 + i);
          slot.hexRing.rotation.z = -ctx.nowSec * 1.4;
        } else {
          const hex = isBlueTarget ? PALETTE.teamBlueEdge : PALETTE.teamRedEdge;
          slot.edgeMat.color.setHex(hex);
          slot.edgeMat.opacity = 0.38 * conf;
          slot.coreMat.color.setHex(hex);
          slot.coreMat.opacity = 0.08 * conf;
          slot.torso.position.y = 0.65;
          slot.core.position.y = 0.65;
          slot.head.position.y = 1.22;
          slot.hexRing.visible = false;
          slot.bracket.visible = true;
          slot.bracketMat.color.setHex(hex);
          slot.bracketMat.opacity = 0.38 * conf;
        }
        const pct = Math.round(conf * 100);
        const srcTag = isJepa ? 'JEPA' : 'MEM';
        const key = `${srcTag}|${pct}|${isBlueTarget ? 0 : 1}`;
        if (key !== slot.lastKey) {
          slot.lastKey = key;
          const g = slot.tagCtx;
          const strong = hexCss(isBlueTarget ? PALETTE.teamBlue : PALETTE.teamRed);
          const soft = hexCss(isBlueTarget ? PALETTE.teamBlueEdge : PALETTE.teamRedEdge);
          g.clearRect(0, 0, 128, 36);
          traceRoundedRect(g, 8, 4, 112, 28, 4);
          g.fillStyle = isJepa ? 'rgba(11, 12, 15, 0.88)' : 'rgba(11, 12, 15, 0.72)';
          g.fill();
          g.globalAlpha = isJepa ? 1 : 0.65;
          g.strokeStyle = isJepa ? strong : soft;
          g.lineWidth = 1.6;
          g.stroke();
          g.globalAlpha = 1;
          g.fillStyle = soft;
          g.font = '800 15px ui-monospace, Menlo, monospace';
          g.textAlign = 'center';
          g.textBaseline = 'middle';
          g.fillText(`${srcTag} ${pct}%`, 64, 19);
          slot.tagTex.needsUpdate = true;
        }
      }
    }
    for (let i = ghostUsed; i < MAX_GHOSTS; i++) ghostPool[i].root.visible = false;

    // ---- Radio bubbles (team-encrypted in honest views) ----
    let radioUsed = 0;
    const radioCallouts = frame.radio_callouts;
    if (ctx.showRadio && Array.isArray(radioCallouts) && radioCallouts.length > 0) {
      const allowed = ctx.humanActive ? 0 : (viewMode === 'blue' ? 1 : (viewMode === 'red' ? 0 : -1));
      for (let i = 0; i < radioCallouts.length && radioUsed < MAX_RADIO_BUBBLES; i++) {
        const c = radioCallouts[i];
        if (!c || !(c.ttl > 0)) continue;
        if (allowed >= 0 && c.team !== allowed) continue;
        const aid = c.agent_id;
        const ag = (aid >= 0 && aid < 32) ? ctx.agentById[aid] : null;
        if (!ag || !ag.alive || ag.downed) continue;
        if (!isVisibleInView(ag.x, ag.y, ag.team)) continue;
        const slot = radioBubblePool[radioUsed++];
        const label = (c.label !== undefined && c.label !== null && String(c.label).trim())
          ? String(c.label).trim()
          : (`C${c.code ?? 0}`);
        redrawRadioBubble(slot, c.team || 0, label, Boolean(c.emergent));
        slot.sprite.position.set(ag.x, deps.getBubbleBaseY(aid) + 1.25, ag.y);
        slot.mat.opacity = clamp(c.ttl / 8, 0, 1);
        slot.sprite.visible = true;
      }
    }
    for (let i = radioUsed; i < MAX_RADIO_BUBBLES; i++) radioBubblePool[i].sprite.visible = false;

    // ---- Sound rings (top 6 by ttl) and tactical pings ----
    let fRingUsed = 0;
    const sounds = ctx.showSoundRings === false ? null : frame.sounds;
    let topCount = 0;
    if (sounds) {
      for (let i = 0; i < sounds.length; i++) {
        const ttl = sounds[i].ttl || 1;
        if (topCount < MAX_SOUND_RINGS) {
          topSoundIdx[topCount] = i;
          topSoundTtl[topCount] = ttl;
          topCount++;
        } else {
          let minSlot = 0;
          for (let k = 1; k < MAX_SOUND_RINGS; k++) {
            if (topSoundTtl[k] < topSoundTtl[minSlot]) minSlot = k;
          }
          if (ttl > topSoundTtl[minSlot]) {
            topSoundIdx[minSlot] = i;
            topSoundTtl[minSlot] = ttl;
          }
        }
      }
    }
    for (let j = 0; j < topCount && fRingUsed < MAX_FRAME_RINGS; j++) {
      const snd = sounds[topSoundIdx[j]];
      const slot = frameRingPool[fRingUsed++];
      const lifeFrac = clamp((snd.ttl || 1) / 14, 0, 1);
      const curR = soundVisualRadius(snd.r || 4.0) * (0.28 + (1 - lifeFrac) * 0.72);
      slot.mat.color.setHex(SOUND_HEX[snd.kind] ?? SOUND_HEX[0]);
      slot.mat.opacity = Math.pow(lifeFrac, 1.4) * 0.4;
      slot.mesh.position.set(snd.x, 0.07, snd.y);
      slot.mesh.scale.set(curR, 1, curR);
      slot.mesh.visible = true;
    }
    const pings = frame.pings || [];
    for (let i = 0; i < pings.length && fRingUsed < MAX_FRAME_RINGS; i++) {
      const pg = pings[i];
      if (viewMode === 'blue' && pg.team !== 1) continue;
      if (viewMode === 'red' && pg.team !== 0) continue;
      const slot = frameRingPool[fRingUsed++];
      const pulse = (ctx.nowSec * 2.5) % 1;
      const curR = 0.65 + pulse * 2.3;
      slot.mat.color.setHex(pg.team === 1 ? PALETTE.teamBlue : PALETTE.teamRed);
      slot.mat.opacity = (1 - pulse) * 0.9;
      slot.mesh.position.set(pg.x, 0.075, pg.y);
      slot.mesh.scale.set(curR, 1, curR);
      slot.mesh.visible = true;
    }
    for (let i = fRingUsed; i < MAX_FRAME_RINGS; i++) frameRingPool[i].mesh.visible = false;

    // ---- Upload what was spawned this frame ----
    if (curKey > decalHighKey) decalHighKey = curKey;
    decalsAllowed = !ctx.isReplay; // host events (live play only) arrive between frames
    if (decalDirty) {
      decalAttrP.needsUpdate = true;
      decalAttrQ.needsUpdate = true;
      decalAttrC.needsUpdate = true;
      decalDirty = false;
    }
    flushLayer(layerAdd);
    flushLayer(layerAlpha);
    prevTick = tick;
    window.__dioramaVfxTick = tick;
  }

  function dispose() {
    for (let i = 0; i < geoms.length; i++) geoms[i].dispose();
    for (let i = 0; i < mats.length; i++) mats[i].dispose();
    for (let i = 0; i < texs.length; i++) texs[i].dispose();
  }

  return { update, onEvent, requestClear, dispose };
}
