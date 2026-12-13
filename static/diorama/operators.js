/**
 * Operators slice of the 2.5D diorama: operator miniatures, procedural animation,
 * corpses (downed pool), ground decals, see-through silhouettes, constant-pixel HUD
 * bars (OVERLAY_LAYER) and team vision cones.
 *
 * Design notes
 * - Each miniature is a few merged, vertex-coloured meshes (torso+head+arms+kit,
 *   two legs, weapon) sharing ONE per-rig MeshStandardMaterial patched with a team
 *   fresnel rim, an HDR visor glow (vertex attribute `glow`) and a white hit flash.
 *   Uniform objects are created up front so updates never need a recompile.
 * - Team read: helmet/shoulders/visor in team colour, Blue = round dome, Red = crest
 *   (grayscale cue), solid vs dashed ground ring, team rim light.
 * - Motion is derived renderer-side from displayed positions, keyed by agent id, and
 *   reset on any discontinuity (rewind, scrub jump, round start, teleport).
 * - Vision cones never stack: they are max-blended (MaxEquation) over the floor, so
 *   overlapping teammates read as one lit area (no stencil, works without post).
 *
 * Local rig frame: +X forward (aim), +Y up, +Z right. rotation.y = -aim maps +X to
 * (cos aim, 0, sin aim) in world, matching sim aim.
 */
import * as THREE from '../vendor/three.module.min.js';
import { PALETTE, HDR, setOverlay } from './common.js?v=8';

const TAU = Math.PI * 2;
const HUD_TOP_PX = 9 + 13 * 0.5; // uOffset.y + uSize.y / 2: top of the bars above the anchor, css px
const BODY_SCALE = 1.14;
const HIP_H = 0.6;
const WEAPON_MUZZLE = [0.66, 0.78, 1.17]; // grip-relative, before weapon scale
const WEAPON_SCALE = 1.18;
const RECOIL_AMP = [1.0, 0.42, 0.78];
// Tunables that depend on the light rig / post owned by other slices.
const RIM_GAIN = 0.9; // team rim (grazing band only), x team colour
const CONE_Y = 0.03;
const CONE_STRENGTH = 0.26; // near-field cone colour (x team colour), max-blended over the floor
const CONE_STRENGTH_XRAY = 0.18;

const COL = {
  fatigue: 0x68717e,
  vest: 0x464e59,
  pouch: 0x353b44,
  trousers: 0x565e6a,
  boots: 0x1f2328,
  gloves: 0x24282e,
  head: 0x8a8079,
  gun: 0x5f6875,
  gunDark: 0x24282e,
  wood: 0x6a4a30,
  steel: 0x6f7884,
  canister: 0xc4cad2,
};

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}
function wrapPi(a) {
  a = (a + Math.PI) % TAU;
  if (a < 0) a += TAU;
  return a - Math.PI;
}
function approachAngle(cur, target, k) {
  return cur + wrapPi(target - cur) * k;
}

// ---------------- Geometry baking (merged, vertex coloured, `glow` attribute) ----------------
const _m4 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _yAxis = new THREE.Vector3(0, 1, 0);
const _tmpCol = new THREE.Color();

function part(list, geom, hex, glow, px, py, pz, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) {
  const g = geom.index ? geom.toNonIndexed() : geom.clone();
  geom.dispose();
  _e.set(rx, ry, rz);
  _q.setFromEuler(_e);
  _p.set(px, py, pz);
  _s.set(sx, sy, sz);
  _m4.compose(_p, _q, _s);
  g.applyMatrix4(_m4);
  list.push({ g, hex, glow });
}

// Cylinder limb between two points (a -> b).
function limb(list, ax, ay, az, bx, by, bz, r, hex) {
  _a.set(ax, ay, az);
  _b.set(bx, by, bz);
  const len = _a.distanceTo(_b);
  const cg = new THREE.CylinderGeometry(r, r * 0.92, len, 8, 1);
  const g = cg.toNonIndexed();
  cg.dispose();
  _b.sub(_a).normalize();
  _q.setFromUnitVectors(_yAxis, _b);
  _p.set((ax + bx) * 0.5, (ay + by) * 0.5, (az + bz) * 0.5);
  _s.set(1, 1, 1);
  _m4.compose(_p, _q, _s);
  g.applyMatrix4(_m4);
  list.push({ g, hex, glow: 0 });
}

function bake(list) {
  let n = 0;
  for (let i = 0; i < list.length; i++) n += list[i].g.attributes.position.count;
  const pos = new Float32Array(n * 3);
  const nor = new Float32Array(n * 3);
  const col = new Float32Array(n * 3);
  const glow = new Float32Array(n);
  let o = 0;
  for (let i = 0; i < list.length; i++) {
    const { g, hex, glow: gl } = list[i];
    const pa = g.attributes.position;
    const na = g.attributes.normal;
    _tmpCol.setHex(hex); // sRGB hex -> linear working space
    for (let v = 0; v < pa.count; v++) {
      pos[(o + v) * 3] = pa.getX(v);
      pos[(o + v) * 3 + 1] = pa.getY(v);
      pos[(o + v) * 3 + 2] = pa.getZ(v);
      nor[(o + v) * 3] = na.getX(v);
      nor[(o + v) * 3 + 1] = na.getY(v);
      nor[(o + v) * 3 + 2] = na.getZ(v);
      col[(o + v) * 3] = _tmpCol.r;
      col[(o + v) * 3 + 1] = _tmpCol.g;
      col[(o + v) * 3 + 2] = _tmpCol.b;
      glow[o + v] = gl;
    }
    o += pa.count;
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setAttribute('color', new THREE.BufferAttribute(col, 3));
  out.setAttribute('glow', new THREE.BufferAttribute(glow, 1));
  out.computeBoundingSphere();
  return out;
}

// Upper body (origin = hip joint). team 0/1, role 0 Breacher / 1 Smoker / 2 Scout.
function buildTorsoGeometry(team, role, helmet, backShield) {
  const L = [];
  // team 1 = Blue (Counter-Terrorist / Defend), team 0 = Red (Terrorist / Attack)
  const isBlue = team === 1;
  const teamHex = isBlue ? PALETTE.teamBlue : PALETTE.teamRed;
  const teamEdge = isBlue ? PALETTE.teamBlueEdge : PALETTE.teamRedEdge;
  const teamDeep = isBlue ? PALETTE.teamBlueDeep : PALETTE.teamRedDeep;
  const heavy = role === 0;

  // Pelvis / belt
  part(L, new THREE.BoxGeometry(0.26, 0.14, 0.40), COL.pouch, 0, 0, 0.04, 0);
  // Torso core (rounded) + plate carrier
  part(L, new THREE.CapsuleGeometry(0.19, 0.22, 4, 12), COL.fatigue, 0, 0, 0.36, 0, 0, 0, 0, 0.86, 1, 1.26);
  part(L, new THREE.CylinderGeometry(0.205, 0.225, 0.34, 12), COL.vest, 0, 0.01, 0.33, 0, 0, 0, 0, heavy ? 0.98 : 0.88, 1, heavy ? 1.3 : 1.2);
  // Front pouches
  for (let k = -1; k <= 1; k++) {
    part(L, new THREE.BoxGeometry(0.07, 0.11, 0.09), COL.pouch, 0, 0.2, 0.27, k * 0.105);
  }
  // Shoulder pads (team, top-visible)
  const shR = heavy ? 0.15 : 0.122;
  for (const sz of [-1, 1]) {
    part(L, new THREE.SphereGeometry(shR, 12, 8), teamHex, 0, -0.01, 0.55, sz * 0.25, 0, 0, 0, 1.0, 0.78, 1.08);
  }
  // Neck + head
  part(L, new THREE.CylinderGeometry(0.075, 0.08, 0.1, 8), COL.head, 0, 0.01, 0.66, 0);
  part(L, new THREE.SphereGeometry(0.19, 14, 10), COL.head, 0, 0.03, 0.81, 0);
  // Helmet (or soft cap), team shape cue: Blue round dome, Red crest.
  if (helmet) {
    part(L, new THREE.SphereGeometry(0.228, 16, 9, 0, TAU, 0, Math.PI * 0.56), teamHex, 0, 0.0, 0.83, 0, 0, 0, 0, 1.06, 0.96, 1.0);
    if (isBlue) {
      // low rim band keeps the dome round and clean
      part(L, new THREE.TorusGeometry(0.222, 0.022, 6, 18), teamDeep, 0, 0.0, 0.85, 0, Math.PI / 2, 0, 0, 1.06, 1.0, 1);
    } else {
      part(L, new THREE.BoxGeometry(0.44, 0.1, 0.08), teamEdge, 0, -0.02, 1.06, 0);
      part(L, new THREE.BoxGeometry(0.1, 0.08, 0.3), teamDeep, 0, -0.17, 0.96, 0);
    }
  } else {
    part(L, new THREE.SphereGeometry(0.205, 14, 8, 0, TAU, 0, Math.PI * 0.42), teamDeep, 0, 0.0, 0.84, 0, 0, 0, 0, 1.04, 0.9, 1.0);
    if (!isBlue) part(L, new THREE.BoxGeometry(0.34, 0.06, 0.07), teamEdge, 0, 0.0, 1.03, 0);
  }
  // Visor / goggles: HDR team glow, wraps the front of the head
  const vg = new THREE.CylinderGeometry(0.2, 0.2, 0.075, 14, 1, true, Math.PI * 0.5 - 0.95, 1.9);
  part(L, vg, teamEdge, 1, 0.035, 0.8, 0, 0, 0, 0, 1.0, 1, 1.03);

  // Arms holding the weapon (right hand = grip at (0.30,0.30,0.14))
  limb(L, 0.0, 0.53, 0.25, 0.17, 0.33, 0.29, 0.068, COL.fatigue);
  limb(L, 0.17, 0.33, 0.29, 0.3, 0.3, 0.15, 0.062, COL.fatigue);
  limb(L, 0.0, 0.53, -0.25, 0.23, 0.36, -0.24, 0.068, COL.fatigue);
  limb(L, 0.23, 0.36, -0.24, 0.5, 0.33, 0.07, 0.062, COL.fatigue);
  part(L, new THREE.SphereGeometry(0.06, 8, 6), COL.gloves, 0, 0.3, 0.3, 0.15);
  part(L, new THREE.SphereGeometry(0.06, 8, 6), COL.gloves, 0, 0.5, 0.33, 0.07);

  // Role kit
  if (role === 0) {
    // Breacher: slung ballistic shield on the back when it is not deployed
    if (backShield) {
      part(L, new THREE.BoxGeometry(0.07, 0.52, 0.46), COL.steel, 0, -0.27, 0.36, 0);
      part(L, new THREE.BoxGeometry(0.075, 0.08, 0.47), teamHex, 0, -0.272, 0.55, 0);
    }
  } else if (role === 1) {
    // Smoker: smoke canisters on the chest + a fat canister pack on the back
    for (let k = 0; k < 3; k++) {
      part(L, new THREE.CylinderGeometry(0.048, 0.048, 0.14, 10), COL.canister, 0, 0.215, 0.42, -0.13 + k * 0.13);
    }
    part(L, new THREE.CylinderGeometry(0.1, 0.1, 0.34, 12), COL.canister, 0, -0.23, 0.38, 0, Math.PI / 2, 0, 0);
    part(L, new THREE.CylinderGeometry(0.104, 0.104, 0.05, 12), teamHex, 0, -0.23, 0.38, 0, Math.PI / 2, 0, 0);
  } else {
    // Scout: small pack, whip antenna with a glowing tip, side optic on the helmet
    part(L, new THREE.BoxGeometry(0.14, 0.26, 0.3), COL.vest, 0, -0.22, 0.38, 0);
    limb(L, -0.24, 0.5, -0.12, -0.32, 1.12, -0.16, 0.018, COL.gunDark);
    part(L, new THREE.SphereGeometry(0.045, 8, 6), teamEdge, 1, -0.32, 1.14, -0.16);
    part(L, new THREE.BoxGeometry(0.1, 0.07, 0.06), COL.gunDark, 0, 0.12, 0.92, 0.17);
  }
  return bake(L);
}

function buildLegGeometry() {
  const L = [];
  part(L, new THREE.CapsuleGeometry(0.09, 0.22, 4, 10), COL.trousers, 0, 0, -0.17, 0);
  part(L, new THREE.CapsuleGeometry(0.078, 0.2, 4, 10), COL.trousers, 0, 0.01, -0.41, 0);
  part(L, new THREE.BoxGeometry(0.25, 0.1, 0.14), COL.boots, 0, 0.05, -0.57, 0);
  return bake(L);
}

// Weapons: grip at origin, barrel along +X. 0 SG (short, fat, pump), 1 AR (mid, mag + optic), 2 DMR (long, big scope).
function buildWeaponGeometry(w, team) {
  const L = [];
  const glint = team === 1 ? PALETTE.teamBlueEdge : PALETTE.teamRedEdge;
  if (w === 0) {
    part(L, new THREE.BoxGeometry(0.3, 0.13, 0.12), COL.gunDark, 0, 0.06, 0.03, 0);
    part(L, new THREE.CylinderGeometry(0.044, 0.044, 0.44, 10), COL.gun, 0, 0.44, 0.055, 0, 0, 0, -Math.PI / 2);
    part(L, new THREE.CylinderGeometry(0.036, 0.036, 0.34, 8), COL.gunDark, 0, 0.38, -0.02, 0, 0, 0, -Math.PI / 2);
    part(L, new THREE.BoxGeometry(0.18, 0.1, 0.14), COL.wood, 0, 0.4, -0.02, 0);
    part(L, new THREE.BoxGeometry(0.28, 0.12, 0.09), COL.wood, 0, -0.21, -0.01, 0);
  } else if (w === 1) {
    part(L, new THREE.BoxGeometry(0.32, 0.12, 0.09), COL.gunDark, 0, 0.08, 0.04, 0);
    part(L, new THREE.BoxGeometry(0.3, 0.09, 0.09), COL.gun, 0, 0.38, 0.045, 0);
    part(L, new THREE.CylinderGeometry(0.024, 0.024, 0.2, 8), COL.gunDark, 0, 0.62, 0.045, 0, 0, 0, -Math.PI / 2);
    part(L, new THREE.BoxGeometry(0.06, 0.055, 0.055), COL.gunDark, 0, 0.75, 0.045, 0);
    part(L, new THREE.BoxGeometry(0.08, 0.18, 0.06), COL.gunDark, 0, 0.11, -0.08, 0, 0, 0, 0.22);
    part(L, new THREE.BoxGeometry(0.24, 0.1, 0.07), COL.gun, 0, -0.18, 0.02, 0);
    part(L, new THREE.BoxGeometry(0.11, 0.065, 0.06), COL.gunDark, 0, 0.1, 0.13, 0);
    part(L, new THREE.BoxGeometry(0.012, 0.04, 0.04), glint, 0.6, 0.16, 0.13, 0);
  } else {
    part(L, new THREE.BoxGeometry(0.38, 0.11, 0.085), COL.gunDark, 0, 0.08, 0.04, 0);
    part(L, new THREE.CylinderGeometry(0.04, 0.04, 0.42, 10), COL.gun, 0, 0.48, 0.045, 0, 0, 0, -Math.PI / 2);
    part(L, new THREE.CylinderGeometry(0.021, 0.021, 0.3, 8), COL.gunDark, 0, 0.84, 0.045, 0, 0, 0, -Math.PI / 2);
    part(L, new THREE.CylinderGeometry(0.044, 0.044, 0.22, 10), COL.gunDark, 0, 1.06, 0.045, 0, 0, 0, -Math.PI / 2);
    part(L, new THREE.CylinderGeometry(0.052, 0.052, 0.36, 12), COL.gunDark, 0, 0.12, 0.145, 0, 0, 0, -Math.PI / 2);
    part(L, new THREE.CylinderGeometry(0.046, 0.046, 0.02, 12), glint, 1, 0.305, 0.145, 0, 0, 0, -Math.PI / 2);
    part(L, new THREE.BoxGeometry(0.26, 0.12, 0.075), COL.gun, 0, -0.2, 0.01, 0);
    part(L, new THREE.BoxGeometry(0.08, 0.12, 0.06), COL.gunDark, 0, 0.15, -0.06, 0);
  }
  return bake(L);
}

// ---------------- Materials ----------------
function makeRigMaterial(rimHex, rimGain, dead) {
  const u = {
    uRim: { value: new THREE.Color(rimHex).multiplyScalar(rimGain) },
    uFlash: { value: 0 },
    uDead: { value: dead ? 1 : 0 },
    uGlow: { value: HDR.teamGlow },
  };
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0.08 });
  m.userData.u = u;
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uRim = u.uRim;
    sh.uniforms.uFlash = u.uFlash;
    sh.uniforms.uDead = u.uDead;
    sh.uniforms.uGlow = u.uGlow;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float glow;\nvarying float vGlow;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGlow = glow;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform vec3 uRim;\nuniform float uFlash;\nuniform float uDead;\nuniform float uGlow;\nvarying float vGlow;')
      .replace('#include <color_fragment>', [
        '#include <color_fragment>',
        'float opsLum = dot(diffuseColor.rgb, vec3(0.2126, 0.7152, 0.0722));',
        'diffuseColor.rgb = mix(diffuseColor.rgb, vec3(opsLum) * 0.95, uDead * 0.6);',
        'vec3 opsBase = diffuseColor.rgb;',
        'diffuseColor.rgb = mix(diffuseColor.rgb, vec3(1.0), uFlash);',
      ].join('\n'))
      .replace('#include <emissivemap_fragment>', [
        '#include <emissivemap_fragment>',
        'totalEmissiveRadiance += opsBase * vGlow * uGlow * (1.0 - uDead * 0.9) + vec3(uFlash * 1.4);',
      ].join('\n'))
      .replace('#include <lights_fragment_begin>', [
        '#include <lights_fragment_begin>',
        // ortho camera: view dir is constant, so a plain fresnel lights whole sideways faces.
        // Keep only the grazing band (true silhouette edges of the rounded parts).
        'float opsRim = smoothstep(0.62, 0.97, 1.0 - saturate(dot(normal, geometryViewDir)));',
        'totalEmissiveRadiance += uRim * opsRim * (1.0 - uDead);',
      ].join('\n'));
  };
  m.customProgramCacheKey = () => 'opsRigV1';
  return m;
}

const DECAL_VS = `
varying vec2 vQ;
void main() {
  vQ = vec2(position.x, -position.y); // world (dx, dz) offsets
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;
const DECAL_FS = `
uniform vec3 uTeam;
uniform float uDashed;
uniform float uRing;
uniform float uAim;
uniform float uNotch;
uniform vec3 uStatusCol;
uniform float uStatus;
uniform float uReload;
uniform float uSelect;
uniform vec3 uSelectCol;
uniform float uTime;
uniform float uShadowR;
uniform float uShadowA;
varying vec2 vQ;
vec4 over(vec4 acc, vec3 c, float a) {
  return vec4(c * a + acc.rgb * (1.0 - a), a + acc.a * (1.0 - a));
}
float band(float r, float aw, float r0, float r1) {
  return smoothstep(r0 - aw, r0 + aw, r) * (1.0 - smoothstep(r1 - aw, r1 + aw, r));
}
void main() {
  float r = length(vQ);
  float aw = max(fwidth(r), 1e-4) * 0.75;
  float ang = atan(vQ.y, vQ.x);
  vec4 acc = vec4(0.0);
  // 1. contact shadow blob
  float sh = uShadowA * (1.0 - smoothstep(0.08, uShadowR, r));
  acc = over(acc, vec3(0.0), sh);
  // 2. team ring: solid (Blue) or dashed (Red), facing notch toward aim
  float ring = band(r, aw, 0.56, 0.665);
  float dashF = fract(ang / 6.2831853 * 14.0 + 0.25);
  float dash = smoothstep(0.0, 0.06, dashF) * (1.0 - smoothstep(0.5, 0.56, dashF));
  ring *= mix(1.0, dash, uDashed);
  float da = abs(mod(ang - uAim + 3.14159265, 6.2831853) - 3.14159265);
  float nt = clamp((r - 0.62) / 0.28, 0.0, 1.0);
  float notch = (1.0 - smoothstep(0.30 * (1.0 - nt) - 0.02, 0.30 * (1.0 - nt) + 0.02, da)) * band(r, aw, 0.6, 0.9) * uNotch;
  acc = over(acc, uTeam, clamp(ring * uRing + notch * 0.95, 0.0, 1.0));
  // 3. status ring (blind / suppressed / in cover)
  float st = band(r, aw, 0.95, 1.01) * uStatus;
  acc = over(acc, uStatusCol, st);
  // 4. reload arc: drains clockwise from north
  if (uReload >= 0.0) {
    float t = fract(atan(vQ.x, -vQ.y) / 6.2831853 + 1.0);
    float rb = band(r, aw, 1.06, 1.13);
    float on = 1.0 - smoothstep(uReload - 0.004, uReload + 0.004, t);
    acc = over(acc, vec3(0.0), rb * 0.55);
    acc = over(acc, vec3(0.92, 0.94, 0.97), rb * on * 0.95);
  }
  // 5. selection / follow reticle: four rotating brackets
  if (uSelect > 0.0) {
    float a2 = ang + uTime * 0.9;
    float seg = abs(fract(a2 / 6.2831853 * 4.0) - 0.5);
    float br = band(r, aw, 1.2, 1.28) * (1.0 - smoothstep(0.17, 0.2, seg));
    acc = over(acc, uSelectCol, br * uSelect);
  }
  gl_FragColor = acc;
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const SIL_VS = `
varying vec3 vN;
void main() {
  vN = normalize(normalMatrix * normal);
  // Nested parts (core inside vest, head inside helmet) and the held weapon lie within ~0.3 m
  // of the outer shell: pull the whole silhouette toward the camera so only real occluders
  // (walls, cover) can be nearer than it.
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  mv.z += 0.42;
  gl_Position = projectionMatrix * mv;
}`;
const SIL_FS = `
uniform vec3 uColor;
varying vec3 vN;
void main() {
  float rim = 1.0 - abs(normalize(vN).z);
  float a = 0.07 + 0.36 * rim * rim;
  gl_FragColor = vec4(uColor * a, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const HUD_VS = `
uniform vec2 uViewport;
uniform float uDpr;
uniform vec2 uSize;
uniform vec2 uOffset;
varying vec2 vPx;
void main() {
  vec4 c = projectionMatrix * modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0);
  vec2 ndc = c.xy / c.w;
  vec2 px = floor((ndc * 0.5 + 0.5) * uViewport + 0.5);
  vec2 local = (position.xy + 0.5) * uSize; // css px, origin bottom-left
  px += (uOffset - uSize * 0.5 + local) * uDpr;
  vPx = local;
  gl_Position = vec4(px / uViewport * 2.0 - 1.0, 0.0, 1.0);
}`;
const HUD_FS = `
uniform vec3 uTeam;
uniform float uHp;
uniform float uHpLag;
uniform float uArmor;
uniform float uArmorLag;
uniform float uHasArmor;
uniform float uRole;
uniform float uSmokes;
uniform float uHuman;
uniform float uLow;
varying vec2 vPx;
float box(vec2 p, vec2 a, vec2 b) {
  return step(a.x, p.x) * step(p.x, b.x) * step(a.y, p.y) * step(p.y, b.y);
}
void main() {
  vec2 p = vPx;
  vec4 col = vec4(0.0);
  // backing panel
  float back = box(p, vec2(6.0, 3.0), vec2(31.0, 11.0));
  col = mix(col, vec4(0.006, 0.008, 0.012, 0.86), back);
  // human: gold frame
  float frame = box(p, vec2(5.0, 2.0), vec2(32.0, 12.0)) * (1.0 - back);
  col = mix(col, vec4(0.98, 0.78, 0.05, 1.0), frame * uHuman);
  // HP row (3 px): team fill, white delayed-damage chunk, dark empty
  float bw = 23.0;
  float hpRow = box(p, vec2(7.0, 7.0), vec2(30.0, 10.0));
  float x = (p.x - 7.0) / bw;
  vec3 empty = vec3(0.045, 0.05, 0.06);
  vec3 hpC = x < uHp ? uTeam * (1.0 + 0.6 * uLow) : (x < uHpLag ? vec3(1.0) : empty);
  col = mix(col, vec4(hpC, 1.0), hpRow);
  // Armor row (2 px): steel
  float arRow = box(p, vec2(7.0, 4.0), vec2(30.0, 6.0)) * uHasArmor;
  vec3 arC = x < uArmor ? vec3(0.62, 0.66, 0.72) : (x < uArmorLag ? vec3(1.0) : empty);
  col = mix(col, vec4(arC, 1.0), arRow);
  // role glyph: Breacher square, Smoker circle, Scout diamond
  vec2 q = p - vec2(2.5, 7.0);
  float g;
  if (uRole < 0.5) g = step(max(abs(q.x), abs(q.y)), 2.3);
  else if (uRole < 1.5) g = step(length(q), 2.6);
  else g = step(abs(q.x) + abs(q.y), 3.0);
  float gOut;
  if (uRole < 0.5) gOut = step(max(abs(q.x), abs(q.y)), 3.3);
  else if (uRole < 1.5) gOut = step(length(q), 3.6);
  else gOut = step(abs(q.x) + abs(q.y), 4.2);
  col = mix(col, vec4(0.006, 0.008, 0.012, 0.9), gOut * (1.0 - g) * (1.0 - back));
  col = mix(col, vec4(uTeam, 1.0), g);
  // smoke pips under the bars
  for (int k = 0; k < 3; k++) {
    float on = step(float(k) + 0.5, uSmokes);
    float pip = box(p, vec2(7.0 + float(k) * 4.0, 0.0), vec2(9.0 + float(k) * 4.0, 2.0));
    col = mix(col, vec4(0.8, 0.83, 0.87, 1.0), pip * on);
  }
  if (col.a < 0.01) discard;
  gl_FragColor = vec4(col.rgb * col.a, col.a);
  #include <colorspace_fragment>
}`;

const CONE_VS = `
attribute float aT;
varying float vT;
varying vec2 vXZ;
void main() {
  vT = aT;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vXZ = wp.xz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;
const CONE_FS = `
uniform vec3 uColor;
uniform vec2 uOrigin;
uniform float uRange;
uniform float uStrength;
varying float vT;
varying vec2 vXZ;
void main() {
  float d = length(vXZ - uOrigin);
  float t = max(vT, 1e-3);
  float edgeDist = d * (1.0 / t - 1.0);
  float nearF = smoothstep(0.5, 2.2, d);
  float farF = 1.0 - smoothstep(uRange * 0.12, uRange * 1.0, d);
  float body = nearF * mix(0.18, 1.0, farF * farF);
  float aw = max(fwidth(edgeDist), 1e-4);
  // soft line where the view is stopped by a wall (far end of each ray)
  float edge = (1.0 - smoothstep(0.0, 0.12 + aw, edgeDist)) * nearF * mix(0.35, 1.0, farF);
  float a = uStrength * max(body * 0.55, edge * 0.9);
  // Max blending (see material): overlapping teammates never add up, the floor shows through
  gl_FragColor = vec4(uColor * a, 0.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const STAIN_FS = `
uniform float uA;
uniform vec3 uTeam;
uniform float uDashed;
varying vec2 vQ;
void main() {
  float r = length(vQ * vec2(1.0, 1.0));
  float a = uA * (1.0 - smoothstep(0.15, 0.95, r)) * 0.55;
  float aw = max(fwidth(r), 1e-4);
  float ang = atan(vQ.y, vQ.x);
  float ring = smoothstep(0.9 - aw, 0.9 + aw, r) * (1.0 - smoothstep(0.98 - aw, 0.98 + aw, r));
  float dashF = fract(ang / 6.2831853 * 16.0);
  ring *= mix(1.0, step(dashF, 0.5), uDashed);
  vec3 c = uTeam * 0.5;
  float ra = ring * 0.32 * uA;
  vec4 acc = vec4(0.0, 0.0, 0.0, a);
  acc = vec4(c * ra + acc.rgb * (1.0 - ra), ra + acc.a * (1.0 - ra));
  gl_FragColor = acc;
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

/**
 * @param {object} o
 * @param {THREE.Scene} o.scene
 * @param {THREE.WebGLRenderer} o.renderer
 * @param {Function} o.trackGeom
 * @param {Function} o.trackMat
 * @param {number} o.maxOperators
 * @param {number} o.maxDowned
 * @param {number} o.maxCones
 * @param {number} o.maxRays
 */
export function createOperators(o) {
  const { scene, renderer, camera, trackGeom, trackMat } = o;
  const MAX_OPS = o.maxOperators;
  const MAX_DOWNED = o.maxDowned;
  const MAX_CONES = o.maxCones;
  const MAX_RAYS = o.maxRays;
  const castShadows = Boolean(renderer.shadowMap && renderer.shadowMap.enabled);

  // team index 0 = Red (Terrorist / Attack), team index 1 = Blue (Counter-Terrorist / Defend)
  const teamCol = [new THREE.Color(PALETTE.teamRed), new THREE.Color(PALETTE.teamBlue)];
  const teamEdgeCol = [new THREE.Color(PALETTE.teamRedEdge), new THREE.Color(PALETTE.teamBlueEdge)];
  const goldCol = new THREE.Color(0xfde047);
  const whiteCol = new THREE.Color(0xffffff);
  const fireCol = new THREE.Color(PALETTE.fireCore);
  const blindCol = new THREE.Color(0xffffff);

  // ---- shared geometries
  const torsoCache = new Map();
  function torsoGeom(team, role, helmet, backShield) {
    const key = `${team}|${role}|${helmet ? 1 : 0}|${backShield ? 1 : 0}`;
    let g = torsoCache.get(key);
    if (!g) {
      g = trackGeom(buildTorsoGeometry(team, role, helmet, backShield));
      torsoCache.set(key, g);
    }
    return g;
  }
  const legGeom = trackGeom(buildLegGeometry());
  const weaponGeoms = [0, 1].map((team) => [0, 1, 2].map((w) => trackGeom(buildWeaponGeometry(w, team))));
  const decalGeom = trackGeom(new THREE.PlaneGeometry(2.8, 2.8));
  const hudGeom = trackGeom(new THREE.PlaneGeometry(1, 1));
  const stainGeom = trackGeom(new THREE.PlaneGeometry(2.2, 2.2));

  // Deployed ballistic shield (+X forward at theta = PI/2), neutral smoked glass, team visor strip
  const shieldArcHalf = 0.92;
  const shieldPlateGeom = trackGeom(new THREE.CylinderGeometry(0.62, 0.62, 1.08, 14, 1, true, Math.PI * 0.5 - shieldArcHalf, shieldArcHalf * 2));
  const shieldRimGeom = trackGeom(new THREE.CylinderGeometry(0.635, 0.635, 0.08, 14, 1, true, Math.PI * 0.5 - 0.94, 1.88));
  const shieldStrutGeom = trackGeom(new THREE.BoxGeometry(0.07, 1.08, 0.07));
  const shieldVisorGeom = trackGeom(new THREE.CylinderGeometry(0.632, 0.632, 0.13, 10, 1, true, Math.PI * 0.5 - 0.42, 0.84));
  const matShieldGlass = trackMat(new THREE.MeshStandardMaterial({
    color: 0x8a97a6,
    roughness: 0.18,
    metalness: 0.3,
    transparent: true,
    opacity: 0.5,
    side: THREE.DoubleSide,
    depthWrite: false,
  }));
  const matShieldFrame = trackMat(new THREE.MeshStandardMaterial({ color: 0x7c8794, roughness: 0.35, metalness: 0.8, side: THREE.DoubleSide }));
  const matShieldVisor = [0, 1].map((t) => trackMat(new THREE.MeshBasicMaterial({
    color: teamEdgeCol[t].clone().multiplyScalar(HDR.teamGlow),
    side: THREE.DoubleSide,
  })));

  // Corpse materials (desaturated, no rim) shared per team
  const matDead = [0, 1].map((t) => trackMat(makeRigMaterial(t === 1 ? PALETTE.teamBlue : PALETTE.teamRed, 0, true)));

  // See-through silhouettes (drawn only where something nearer hides the operator)
  const matSil = [0, 1].map((t) => trackMat(new THREE.ShaderMaterial({
    uniforms: { uColor: { value: teamCol[t].clone().multiplyScalar(1.15) } },
    vertexShader: SIL_VS,
    fragmentShader: SIL_FS,
    transparent: true,
    depthWrite: false,
    depthFunc: THREE.GreaterDepth,
    premultipliedAlpha: true,
  })));

  // Shared HUD viewport uniforms
  const hudViewport = { value: new THREE.Vector2(1, 1) };
  const hudDpr = { value: 1 };
  const _vp = new THREE.Vector2();

  // ---- per-agent-id motion state
  const motion = [];
  for (let i = 0; i < 32; i++) {
    motion.push({
      init: false, x: 0, y: 0, vx: 0, vz: 0, speed: 0,
      torsoYaw: 0, legYaw: 0, turnRate: 0, phase: 0, strideSign: 1,
      crouchK: 0, vaultP: 0, reloadK: 0, shieldK: 0, blindK: 0,
      recoilT: 9, recoilAmp: 0, flinchT: 9, fdx: 0, fdz: 0,
      hpLag: 1, armorLag: 1, lagHold: 0, hpPrev: -1, armorPrev: -1, alivePrev: false,
      team: 0, role: 1, weapon: 1, helmet: false, aim: 0,
    });
  }
  function resetMotion(m) {
    m.init = false;
    m.recoilT = 9;
    m.flinchT = 9;
    m.hpPrev = -1;
    m.armorPrev = -1;
  }
  function resetAllMotion() {
    for (let i = 0; i < 32; i++) resetMotion(motion[i]);
  }

  // ---- operator rigs
  const pool = [];
  for (let i = 0; i < MAX_OPS; i++) {
    const root = new THREE.Group();
    root.visible = false;

    const mat = trackMat(makeRigMaterial(PALETTE.teamBlue, 0.55, false));

    const decalU = {
      uTeam: { value: new THREE.Color() },
      uDashed: { value: 0 },
      uRing: { value: 0.8 },
      uAim: { value: 0 },
      uNotch: { value: 1 },
      uStatusCol: { value: new THREE.Color() },
      uStatus: { value: 0 },
      uReload: { value: -1 },
      uSelect: { value: 0 },
      uSelectCol: { value: new THREE.Color(0xffffff) },
      uTime: { value: 0 },
      uShadowR: { value: 0.62 },
      uShadowA: { value: 0.5 },
    };
    const decalMat = trackMat(new THREE.ShaderMaterial({
      uniforms: decalU,
      vertexShader: DECAL_VS,
      fragmentShader: DECAL_FS,
      transparent: true,
      depthWrite: false,
      premultipliedAlpha: true,
    }));
    const decal = new THREE.Mesh(decalGeom, decalMat);
    decal.rotation.x = -Math.PI / 2;
    decal.position.y = 0.06;
    decal.renderOrder = 3;
    root.add(decal);

    const hips = new THREE.Group();
    hips.scale.setScalar(BODY_SCALE);
    const legL = new THREE.Mesh(legGeom, mat);
    legL.position.set(0, 0, -0.11);
    const legR = new THREE.Mesh(legGeom, mat);
    legR.position.set(0, 0, 0.11);
    hips.add(legL, legR);
    root.add(hips);

    const upper = new THREE.Group();
    upper.scale.setScalar(BODY_SCALE);
    const pivot = new THREE.Group();
    upper.add(pivot);
    const torso = new THREE.Mesh(torsoGeom(0, 1, true, false), mat);
    pivot.add(torso);
    const sil = new THREE.Mesh(torso.geometry, matSil[0]);
    sil.renderOrder = 26;
    pivot.add(sil);
    const weaponPivot = new THREE.Group();
    weaponPivot.position.set(0.3, 0.3, 0.15);
    weaponPivot.scale.setScalar(WEAPON_SCALE);
    const weapon = new THREE.Mesh(weaponGeoms[0][1], mat);
    weaponPivot.add(weapon);
    pivot.add(weaponPivot);

    const shieldGroup = new THREE.Group();
    shieldGroup.position.set(0.05, 0.3, 0);
    shieldGroup.scale.setScalar(0.9);
    shieldGroup.visible = false;
    const shieldPlate = new THREE.Mesh(shieldPlateGeom, matShieldGlass);
    shieldPlate.renderOrder = 10;
    const rimTop = new THREE.Mesh(shieldRimGeom, matShieldFrame);
    rimTop.position.y = 0.52;
    const rimBot = new THREE.Mesh(shieldRimGeom, matShieldFrame);
    rimBot.position.y = -0.52;
    const shieldVisor = new THREE.Mesh(shieldVisorGeom, matShieldVisor[0]);
    shieldVisor.position.y = 0.26;
    const ex = 0.62 * Math.cos(shieldArcHalf);
    const ez = 0.62 * Math.sin(shieldArcHalf);
    const strutL = new THREE.Mesh(shieldStrutGeom, matShieldFrame);
    strutL.position.set(ex, 0, -ez);
    const strutR = new THREE.Mesh(shieldStrutGeom, matShieldFrame);
    strutR.position.set(ex, 0, ez);
    shieldGroup.add(shieldPlate, rimTop, rimBot, shieldVisor, strutL, strutR);
    pivot.add(shieldGroup);

    // Barrel spread wedge (upper-body space, from the muzzle)
    const wedgePos = new Float32Array(9);
    const wedgeGeom = trackGeom(new THREE.BufferGeometry());
    wedgeGeom.setAttribute('position', new THREE.BufferAttribute(wedgePos, 3));
    const wedgeMat = trackMat(new THREE.MeshBasicMaterial({
      color: 0xfff3d6,
      transparent: true,
      opacity: 0.1,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    }));
    const wedge = new THREE.Mesh(wedgeGeom, wedgeMat);
    wedge.frustumCulled = false;
    root.add(wedge);

    if (castShadows) {
      torso.castShadow = true;
      legL.castShadow = true;
      legR.castShadow = true;
      weapon.castShadow = true;
    }
    root.add(upper);

    // Constant-pixel HUD bars (overlay layer, never post-processed)
    const hudU = {
      uViewport: hudViewport,
      uDpr: hudDpr,
      uSize: { value: new THREE.Vector2(33, 13) },
      uOffset: { value: new THREE.Vector2(-1, 9) },
      uTeam: { value: new THREE.Color() },
      uHp: { value: 1 },
      uHpLag: { value: 1 },
      uArmor: { value: 0 },
      uArmorLag: { value: 0 },
      uHasArmor: { value: 0 },
      uRole: { value: 0 },
      uSmokes: { value: 0 },
      uHuman: { value: 0 },
      uLow: { value: 0 },
    };
    const hudMat = trackMat(new THREE.ShaderMaterial({
      uniforms: hudU,
      vertexShader: HUD_VS,
      fragmentShader: HUD_FS,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      premultipliedAlpha: true,
      toneMapped: false,
    }));
    // World-height proxy just above the pixel-sized bars: radio bubbles (diorama3d.js 9b)
    // sit at hudSprite.position.y + 1.25, so they never cover the bars at any zoom.
    const hudTop = new THREE.Object3D();
    const hud = new THREE.Mesh(hudGeom, hudMat);
    hud.frustumCulled = false;
    hud.renderOrder = 30;
    hud.position.y = 2.0;
    setOverlay(hud);
    root.add(hud);

    scene.add(root);
    pool.push({
      root, mat, decal, decalU, hips, legL, legR, upper, pivot, torso, sil,
      weaponPivot, weapon, shieldGroup, shieldVisor, wedge, wedgeGeom, wedgePos, wedgeMat,
      hud, hudU,
      // radio bubbles (diorama3d.js) read rig.hudSprite.position.y as a world height
      hudSprite: hudTop,
      aid: -1, geomKey: -1, team: -1, wIdx: -1,
    });
  }

  // ---- corpses (round-persistent downed pool)
  const corpses = [];
  for (let i = 0; i < MAX_DOWNED; i++) {
    const group = new THREE.Group();
    group.visible = false;
    const stainU = {
      uA: { value: 0 },
      uTeam: { value: new THREE.Color() },
      uDashed: { value: 0 },
    };
    const stainMat = trackMat(new THREE.ShaderMaterial({
      uniforms: stainU,
      vertexShader: DECAL_VS,
      fragmentShader: STAIN_FS,
      transparent: true,
      depthWrite: false,
      premultipliedAlpha: true,
    }));
    const stain = new THREE.Mesh(stainGeom, stainMat);
    stain.rotation.x = -Math.PI / 2;
    stain.position.y = 0.05;
    stain.renderOrder = 2;
    group.add(stain);
    const yawGroup = new THREE.Group();
    group.add(yawGroup);
    const pivot = new THREE.Group();
    yawGroup.add(pivot);
    const body = new THREE.Group();
    pivot.add(body);
    const hips = new THREE.Group();
    hips.scale.setScalar(BODY_SCALE);
    hips.position.y = HIP_H * BODY_SCALE;
    const legL = new THREE.Mesh(legGeom, matDead[0]);
    legL.position.set(0, 0, -0.12);
    legL.rotation.set(-0.16, 0, 0.12);
    const legR = new THREE.Mesh(legGeom, matDead[0]);
    legR.position.set(0, 0, 0.12);
    legR.rotation.set(0.22, 0, -0.18);
    hips.add(legL, legR);
    const upper = new THREE.Group();
    upper.scale.setScalar(BODY_SCALE);
    upper.position.y = HIP_H * BODY_SCALE;
    const torso = new THREE.Mesh(torsoGeom(0, 1, true, false), matDead[0]);
    upper.add(torso);
    body.add(hips, upper);
    scene.add(group);
    corpses.push({
      active: false, agentId: -1, group, yawGroup, pivot, body, hips, legL, legR, torso,
      stain, stainU, born: 0, animate: false, pendingDir: false, fallAng: 0, aim: 0, done: false,
    });
  }

  let lastTick = -1;
  let lastCont = false;
  let clockSec = 0;

  function setupCorpse(slot, agentId, x, y, aim, team, animate) {
    const m = motion[agentId & 31];
    const t = team === 1 ? 1 : 0;
    slot.active = true;
    slot.agentId = agentId;
    slot.group.visible = true;
    slot.group.position.set(x, 0, y);
    slot.aim = aim || 0;
    slot.fallAng = slot.aim + Math.PI; // default: fall backwards
    slot.animate = animate;
    slot.born = clockSec;
    slot.done = !animate;
    slot.torso.geometry = torsoGeom(t, clamp(m.role | 0, 0, 2), m.helmet, m.role === 0);
    slot.torso.material = matDead[t];
    slot.legL.material = matDead[t];
    slot.legR.material = matDead[t];
    slot.stainU.uTeam.value.copy(teamCol[t]);
    slot.stainU.uDashed.value = 1 - t;
    poseCorpse(slot);
  }

  function poseCorpse(slot) {
    const T = slot.animate ? clamp((clockSec - slot.born) / 0.55, 0, 1.4) : 1.4;
    let th;
    if (T < 0.72) {
      const u = T / 0.72;
      th = (Math.PI / 2) * u * u;
    } else if (T < 1.0) {
      th = Math.PI / 2 - 0.13 * Math.sin(Math.PI * (T - 0.72) / 0.28);
    } else {
      th = Math.PI / 2;
    }
    if (clockSec - slot.born > 2.2 || !slot.animate) slot.done = true;
    slot.yawGroup.rotation.y = -slot.fallAng;
    slot.body.rotation.y = -(slot.aim - slot.fallAng);
    const k = th / (Math.PI / 2);
    // knees buckle a little at the start, body ends resting on the floor
    slot.pivot.rotation.z = -th;
    slot.pivot.position.y = 0.2 * k - 0.06 * Math.sin(Math.PI * clamp(k, 0, 1));
    slot.stainU.uA.value = slot.animate ? clamp((clockSec - slot.born - 0.35) / 1.6, 0, 1) : 1;
  }

  function findCorpse(agentId) {
    for (let i = 0; i < MAX_DOWNED; i++) {
      if (corpses[i].active && corpses[i].agentId === agentId) return corpses[i];
    }
    return null;
  }

  function recordDowned(agentId, x, y, aim, team, animateOpt, frame) {
    if (agentId === undefined || agentId === null) return;
    if (findCorpse(agentId)) return;
    let slot = null;
    for (let i = 0; i < MAX_DOWNED; i++) {
      if (!corpses[i].active) { slot = corpses[i]; break; }
    }
    if (!slot) slot = corpses[0];
    const m = motion[agentId & 31];
    const animate = animateOpt !== undefined ? animateOpt : (lastCont && m.alivePrev);
    setupCorpse(slot, agentId, x, y, aim, team, animate);
    if (frame) {
      resolveFallDir(slot, frame, x, y);
    } else {
      slot.pendingDir = true;
    }
  }

  // Hit direction: the tracer of this tick that ends closest to (x, y). Returns angle or NaN.
  function hitDirAt(frame, x, y) {
    const trs = frame && frame.tracers;
    if (!trs || !trs.length) return NaN;
    let best = 1.6 * 1.6;
    let ang = NaN;
    for (let i = 0; i < trs.length; i++) {
      const tr = trs[i];
      const dx = tr.x1 - x;
      const dy = tr.y1 - y;
      const d2 = dx * dx + dy * dy;
      if (d2 < best) {
        best = d2;
        ang = Math.atan2(tr.y1 - tr.y0, tr.x1 - tr.x0);
      }
    }
    return ang;
  }

  function resolveFallDir(slot, frame, x, y) {
    slot.pendingDir = false;
    const a = hitDirAt(frame, x, y);
    if (!Number.isNaN(a)) slot.fallAng = a;
    poseCorpse(slot);
  }

  function clearDowned() {
    for (let i = 0; i < MAX_DOWNED; i++) {
      corpses[i].active = false;
      corpses[i].agentId = -1;
      corpses[i].group.visible = false;
    }
    resetAllMotion();
  }

  function reconcileDowned(agentByIdSlot) {
    for (let i = 0; i < MAX_DOWNED; i++) {
      const slot = corpses[i];
      if (!slot.active) continue;
      const ag = (slot.agentId >= 0 && slot.agentId < 32) ? agentByIdSlot[slot.agentId] : null;
      if (!ag || (Boolean(ag.alive) && !ag.downed)) {
        slot.active = false;
        slot.agentId = -1;
        slot.group.visible = false;
      }
    }
  }

  // Shots: prefer frame.events 'shot' (carry the shooter id), else match tracers to the nearest
  // same-team operator within ~1 tile of the tracer origin.
  const shotThisTick = new Uint8Array(32);
  function triggerRecoil(m, weapon) {
    m.recoilT = 0;
    m.recoilAmp = RECOIL_AMP[clamp(weapon | 0, 0, 2)];
  }
  function processTick(frame, agents, nAgents) {
    shotThisTick.fill(0);
    let usedEvents = false;
    const evs = frame.events;
    if (Array.isArray(evs)) {
      for (let i = 0; i < evs.length; i++) {
        const e = evs[i];
        if (!e || e.kind !== 'shot') continue;
        usedEvents = true;
        const id = e.id;
        if (id >= 0 && id < 32 && !shotThisTick[id]) {
          shotThisTick[id] = 1;
          triggerRecoil(motion[id], e.weapon);
        }
      }
    }
    if (!usedEvents) {
      const trs = frame.tracers || [];
      for (let t = 0; t < trs.length; t++) {
        const tr = trs[t];
        let best = 1.25 * 1.25;
        let bestId = -1;
        for (let i = 0; i < nAgents; i++) {
          const ag = agents[i];
          if (!ag.alive || ag.downed || (ag.team || 0) !== (tr.team || 0)) continue;
          const dx = ag.x - tr.x0;
          const dy = ag.y - tr.y0;
          const d2 = dx * dx + dy * dy;
          if (d2 < best) { best = d2; bestId = ag.id ?? i; }
        }
        if (bestId >= 0 && bestId < 32 && !shotThisTick[bestId]) {
          shotThisTick[bestId] = 1;
          triggerRecoil(motion[bestId], tr.weapon ?? 1);
        }
      }
    }
    // Hits: HP/armor drops since the previous tick
    for (let i = 0; i < nAgents; i++) {
      const ag = agents[i];
      const aid = ag.id ?? i;
      if (aid < 0 || aid >= 32) continue;
      const m = motion[aid];
      if (m.hpPrev < 0) continue;
      const drop = (m.hpPrev + m.armorPrev) - ((ag.hp || 0) + (ag.armor || 0));
      if (drop > 0.5) {
        m.flinchT = 0;
        const a = hitDirAt(frame, ag.x, ag.y);
        const ang = Number.isNaN(a) ? (ag.aim || 0) + Math.PI : a;
        m.fdx = Math.cos(ang);
        m.fdz = Math.sin(ang);
      }
    }
  }

  /**
   * Per-frame bookkeeping that must run before anything reads corpses: tick continuity,
   * shot/hit detection, corpse creation (falls animate only on a live alive->dead step).
   */
  function beginFrame(frame, agents, nAgents, tick, agentByIdSlot, doReconcile, nowSec) {
    clockSec = nowSec;
    const newTick = tick !== lastTick;
    const cont = lastTick >= 0 && tick >= lastTick && tick - lastTick <= 4;
    if (doReconcile) reconcileDowned(agentByIdSlot);
    if (newTick) {
      if (!cont) resetAllMotion();
      else processTick(frame, agents, nAgents);
    }
    for (let i = 0; i < MAX_DOWNED; i++) {
      if (corpses[i].active && corpses[i].pendingDir) {
        resolveFallDir(corpses[i], frame, corpses[i].group.position.x, corpses[i].group.position.z);
      }
    }
    for (let i = 0; i < nAgents; i++) {
      const ag = agents[i];
      const aid = ag.id ?? i;
      if (aid < 0 || aid >= 32) continue;
      const m = motion[aid];
      const alive = Boolean(ag.alive) && !ag.downed;
      if (alive) {
        m.team = ag.team || 0;
        m.role = ag.role ?? 1;
        m.weapon = (ag.weapon === 0 || ag.weapon === 1 || ag.weapon === 2) ? ag.weapon : (ag.role ?? 1);
        m.helmet = Boolean(ag.has_helmet);
      } else if (!findCorpse(aid)) {
        if (!m.alivePrev && m.hpPrev < 0) {
          m.team = ag.team || 0;
          m.role = ag.role ?? m.role;
          if (ag.weapon === 0 || ag.weapon === 1 || ag.weapon === 2) m.weapon = ag.weapon;
          m.helmet = Boolean(ag.has_helmet);
        }
        recordDowned(aid, ag.x, ag.y, ag.aim || 0, ag.team || 0, newTick && cont && m.alivePrev, frame);
      }
    }
    if (newTick) {
      for (let i = 0; i < nAgents; i++) {
        const ag = agents[i];
        const aid = ag.id ?? i;
        if (aid < 0 || aid >= 32) continue;
        const m = motion[aid];
        m.alivePrev = Boolean(ag.alive) && !ag.downed;
        m.hpPrev = ag.hp || 0;
        m.armorPrev = ag.armor || 0;
      }
      lastTick = tick;
      lastCont = cont;
    }
  }

  // ---- vision cones
  const conePool = [];
  for (let i = 0; i < MAX_CONES; i++) {
    const positions = new Float32Array(MAX_RAYS * 9);
    const ts = new Float32Array(MAX_RAYS * 3);
    for (let r = 0; r < MAX_RAYS; r++) {
      ts[r * 3] = 0;
      ts[r * 3 + 1] = 1;
      ts[r * 3 + 2] = 1;
    }
    const geom = trackGeom(new THREE.BufferGeometry());
    const posAttr = new THREE.BufferAttribute(positions, 3);
    posAttr.setUsage(THREE.DynamicDrawUsage);
    geom.setAttribute('position', posAttr);
    geom.setAttribute('aT', new THREE.BufferAttribute(ts, 1));
    geom.setDrawRange(0, 0);
    const u = {
      uColor: { value: new THREE.Color() },
      uOrigin: { value: new THREE.Vector2() },
      uRange: { value: 26 },
      uStrength: { value: 0.2 },
    };
    const mat = trackMat(new THREE.ShaderMaterial({
      uniforms: u,
      vertexShader: CONE_VS,
      fragmentShader: CONE_FS,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.CustomBlending,
      blendEquation: THREE.MaxEquation,
      blendEquationAlpha: THREE.MaxEquation,
      side: THREE.DoubleSide,
    }));
    const mesh = new THREE.Mesh(geom, mat);
    mesh.frustumCulled = false;
    mesh.visible = false;
    mesh.position.y = CONE_Y;
    mesh.renderOrder = 1; // before contact shadows / corpse stains, so max blending never erases them
    scene.add(mesh);
    conePool.push({ mesh, geom, posAttr, positions, u });
  }

  function updateCone(slot, ag, fovDeg, visRange, isXray) {
    const rays = ag.rays;
    const ox = ag.x;
    const oz = ag.y;
    const pos = slot.positions;
    let tri = 0;
    let ptr = 0;
    if (rays && rays.length >= 2) {
      const count = Math.min(rays.length - 1, MAX_RAYS);
      for (let r = 0; r < count; r++) {
        const r0 = rays[r];
        const r1 = rays[r + 1];
        pos[ptr++] = ox; pos[ptr++] = 0; pos[ptr++] = oz;
        pos[ptr++] = r0[0]; pos[ptr++] = 0; pos[ptr++] = r0[1];
        pos[ptr++] = r1[0]; pos[ptr++] = 0; pos[ptr++] = r1[1];
      }
      tri = count;
    } else {
      const segs = 16;
      const fov = (fovDeg || 100) + (ag.role === 2 ? 20 : 0);
      const half = (fov * Math.PI) / 360;
      const range = visRange || 26;
      for (let s = 0; s < segs; s++) {
        const a0 = ag.aim - half + (2 * half * s) / segs;
        const a1 = ag.aim - half + (2 * half * (s + 1)) / segs;
        pos[ptr++] = ox; pos[ptr++] = 0; pos[ptr++] = oz;
        pos[ptr++] = ox + Math.cos(a0) * range; pos[ptr++] = 0; pos[ptr++] = oz + Math.sin(a0) * range;
        pos[ptr++] = ox + Math.cos(a1) * range; pos[ptr++] = 0; pos[ptr++] = oz + Math.sin(a1) * range;
      }
      tri = segs;
    }
    slot.posAttr.needsUpdate = true;
    slot.geom.setDrawRange(0, tri * 3);
    const t = ag.team === 1 ? 1 : 0;
    slot.u.uColor.value.copy(teamCol[t]);
    slot.u.uOrigin.value.set(ox, oz);
    slot.u.uRange.value = visRange || 26;
    slot.u.uStrength.value = isXray ? CONE_STRENGTH_XRAY : CONE_STRENGTH;
    slot.mesh.visible = tri > 0;
  }

  // ---- per-frame operator update

  /**
   * @returns the human-controlled agent (or null)
   */
  function update(frame, c) {
    const { agents, nAgents, dt, nowSec, viewMode, isVisibleInView, rigByIdSlot } = c;
    clockSec = nowSec;
    renderer.getDrawingBufferSize(_vp);
    hudViewport.value.copy(_vp);
    hudDpr.value = renderer.getPixelRatio();
    // css px per world unit of HEIGHT (ortho, camera pitched 48 deg: vertical shrinks by cos)
    const cssH = _vp.y / Math.max(1e-3, hudDpr.value);
    const pxPerUnit = cssH * camera.zoom / Math.max(1e-3, camera.top - camera.bottom);
    const pxPerUnitY = pxPerUnit * Math.cos(48 * Math.PI / 180);
    // radio bubble: centre at +1.25 world, 1.35 world units tall (screen-facing sprite)
    const hudLiftWorld = Math.max(0, (HUD_TOP_PX + 2 + 0.6 * pxPerUnit) / Math.max(1e-3, pxPerUnitY) - 1.25);

    let humanAgent = null;
    let coneUsed = 0;
    const kFast = 1 - Math.exp(-18 * dt);
    const kMed = 1 - Math.exp(-10 * dt);
    const kSlow = 1 - Math.exp(-7 * dt);

    for (let i = 0; i < MAX_OPS; i++) {
      const rig = pool[i];
      if (i >= nAgents) {
        rig.root.visible = false;
        continue;
      }
      const ag = agents[i];
      const alive = Boolean(ag.alive) && !ag.downed;
      if (!alive || !isVisibleInView(ag.x, ag.y, ag.team)) {
        rig.root.visible = false;
        // positions are not tracked while hidden: restart motion state on reappearance
        const hid = ag.id ?? i;
        if (hid >= 0 && hid < 32) motion[hid].init = false;
        continue;
      }
      const aid = ag.id ?? i;
      const m = motion[aid & 31];
      const isHuman = c.humanActive && c.humanIdx >= 0 && (i === c.humanIdx || ag.id === c.humanIdx);
      if (isHuman) humanAgent = ag;
      if (aid >= 0 && aid < 32) rigByIdSlot[aid] = rig;

      const team = ag.team === 1 ? 1 : 0;
      const role = clamp(ag.role ?? 1, 0, 2);
      const wIdx = (ag.weapon === 0 || ag.weapon === 1 || ag.weapon === 2) ? ag.weapon : role;
      const helmet = Boolean(ag.has_helmet);
      const shieldUp = Boolean(ag.shield_up);
      const backShield = role === 0 && !shieldUp && (ag.shield_hp ?? 1) > 0;
      const aim = ag.aim || 0;

      // Geometry/material variants: swapped only on change (no recompiles)
      const gk = team * 12 + role * 4 + (helmet ? 2 : 0) + (backShield ? 1 : 0);
      if (gk !== rig.geomKey) {
        rig.geomKey = gk;
        rig.torso.geometry = torsoGeom(team, role, helmet, backShield);
        rig.sil.geometry = rig.torso.geometry;
      }
      if (rig.team !== team || rig.wIdx !== wIdx) {
        rig.weapon.geometry = weaponGeoms[team][wIdx];
        rig.wIdx = wIdx;
      }
      if (rig.team !== team) {
        rig.team = team;
        rig.mat.userData.u.uRim.value.copy(teamCol[team]).multiplyScalar(RIM_GAIN);
        rig.sil.material = matSil[team];
        rig.shieldVisor.material = matShieldVisor[team];
        rig.decalU.uTeam.value.copy(teamCol[team]).multiplyScalar(1.1);
        rig.decalU.uDashed.value = 1 - team;
        rig.hudU.uTeam.value.copy(teamCol[team]);
      }

      // ---- motion state (renderer-side, from displayed positions)
      if (rig.aid !== aid) {
        rig.aid = aid;
        m.init = false;
      }
      const jump = m.init ? Math.hypot(ag.x - m.x, ag.y - m.y) : 0;
      if (!m.init || jump > 2.5) {
        m.init = true;
        m.x = ag.x; m.y = ag.y; m.vx = 0; m.vz = 0; m.speed = 0;
        m.torsoYaw = aim; m.legYaw = aim; m.turnRate = 0; m.phase = 0;
        m.crouchK = ag.crouched ? 1 : 0;
        m.leanK = clamp(ag.lean || 0, -1, 1);
        m.vaultP = 0; m.reloadK = 0; m.shieldK = shieldUp ? 1 : 0; m.blindK = 0;
        m.hpLag = clamp((ag.hp || 0) / Math.max(1, ag.max_hp || 100), 0, 1);
        m.armorLag = (ag.max_armor || 0) > 0 ? clamp((ag.armor || 0) / ag.max_armor, 0, 1) : 0;
        m.lagHold = 0;
      }
      const dxp = ag.x - m.x;
      const dzp = ag.y - m.y;
      m.x = ag.x;
      m.y = ag.y;
      const kv = 1 - Math.exp(-dt / 0.13);
      m.vx += (dxp / dt - m.vx) * kv;
      m.vz += (dzp / dt - m.vz) * kv;
      m.speed = Math.hypot(m.vx, m.vz);
      const sf = clamp(m.speed / 3.2, 0, 1);

      // Torso follows aim; legs follow movement (clamped relative to torso, backpedal aware)
      const prevTorso = m.torsoYaw;
      m.torsoYaw = approachAngle(m.torsoYaw, aim, kFast);
      const tr = wrapPi(m.torsoYaw - prevTorso) / dt;
      m.turnRate += (tr - m.turnRate) * kMed;
      let legTarget = m.torsoYaw;
      m.strideSign = 1;
      if (m.speed > 0.35) {
        const moveAng = Math.atan2(m.vz, m.vx);
        let rel = wrapPi(moveAng - m.torsoYaw);
        if (Math.abs(rel) > 1.95) {
          rel = wrapPi(rel + Math.PI);
          m.strideSign = -1;
        }
        legTarget = m.torsoYaw + clamp(rel, -1.15, 1.15);
      }
      m.legYaw = approachAngle(m.legYaw, legTarget, kMed);
      m.phase += m.speed * dt * (TAU / 1.3) * m.strideSign;

      // Pose blends (including B10 channeling kneel when calm & shield-down inside an active site)
      let inSiteChan = false;
      if (!ag.vaulting && !shieldUp && ag.last_act !== 1 && ag.last_act !== 2 && m.speed <= 2.05) {
        const sa = frame.site_a;
        const sb = frame.site_b;
        const inA = sa && Math.hypot(ag.x - sa[0], ag.y - sa[1]) <= (sa[2] || 3.5);
        const inB = sb && Math.hypot(ag.x - sb[0], ag.y - sb[1]) <= (sb[2] || 3.5);
        const armedSite = frame.armed_site === 1 ? 1 : frame.armed_site === 2 ? 2 : frame.site_a_armed ? 1 : frame.site_b_armed ? 2 : 0;
        if (armedSite === 0 && team === 0 && ((inA && (frame.site_a_prog || 0) > 0) || (inB && (frame.site_b_prog || 0) > 0))) {
          inSiteChan = true;
        } else if (armedSite === 1 && team === 1 && inA && (frame.defuse_prog || 0) > 0) {
          inSiteChan = true;
        } else if (armedSite === 2 && team === 1 && inB && (frame.defuse_prog || 0) > 0) {
          inSiteChan = true;
        }
      }
      const crouch = (Boolean(ag.crouched) || inSiteChan) && !ag.vaulting;
      m.crouchK += ((crouch ? 1 : 0) - m.crouchK) * kMed;
      const leanTarget = (!ag.vaulting && !shieldUp) ? clamp(ag.lean || 0, -1, 1) : 0;
      m.leanK += (leanTarget - m.leanK) * kFast;
      if (ag.vaulting) m.vaultP = Math.min(1, m.vaultP + dt * 3.2);
      else m.vaultP = Math.max(0, m.vaultP - dt * 4.5);
      const reloadProg = clamp(ag.reload_frac ?? ag.reload_prog ?? 0, 0, 1);
      const reloading = Boolean(ag.reloading) || reloadProg > 0.005;
      m.reloadK += ((reloading ? 1 : 0) - m.reloadK) * kMed;
      m.shieldK += ((shieldUp ? 1 : 0) - m.shieldK) * kMed;
      const blind = (ag.blind_ticks || 0) > 0;
      m.blindK += ((blind ? 1 : 0) - m.blindK) * kSlow;
      m.recoilT += dt;
      m.flinchT += dt;

      const vs = Math.sin(m.vaultP * Math.PI);
      const lift = vs * 1.0;
      const bob = (Math.abs(Math.cos(m.phase)) * 0.05 - 0.03) * sf * (1 - m.crouchK * 0.6);
      const hipH = (HIP_H - 0.2 * m.crouchK) * BODY_SCALE + lift + bob;

      // Legs
      const swing = Math.sin(m.phase) * 0.6 * sf * (1 - m.crouchK * 0.7);
      rig.hips.position.y = hipH;
      rig.hips.rotation.y = -m.legYaw;
      rig.legL.rotation.z = swing + 0.95 * m.crouchK + 0.95 * vs;
      rig.legR.rotation.z = -swing - 0.35 * m.crouchK + 0.75 * vs;

      // Upper body
      const tNow = nowSec;
      const blindWob = m.blindK * (Math.sin(tNow * 3.1 + aid) * 0.35 + Math.sin(tNow * 7.3 + aid * 2) * 0.12);
      rig.upper.position.y = hipH;
      rig.upper.rotation.y = -(m.torsoYaw + blindWob);
      // forward speed in torso frame -> lean
      const cy = Math.cos(m.torsoYaw);
      const sy = Math.sin(m.torsoYaw);
      const fwd = m.speed > 0.01 ? (m.vx * cy + m.vz * sy) / Math.max(m.speed, 1e-3) : 0;
      let pitch = 0.16 * sf * fwd + 0.2 * m.crouchK + 0.35 * vs; // + = lean forward
      let roll = clamp(m.turnRate * 0.045, -0.16, 0.16) + m.blindK * Math.sin(tNow * 5.2 + aid) * 0.16 + m.leanK * 0.2094;
      let px = 0;
      let pz = m.leanK * 0.35;
      const kick = m.recoilT < 0.6 ? m.recoilAmp * Math.exp(-m.recoilT * 16) : 0;
      pitch -= kick * 0.16;
      px -= kick * 0.05;
      if (m.flinchT < 0.7) {
        const f = Math.exp(-m.flinchT * 11);
        const lx = m.fdx * cy + m.fdz * sy;
        const lz = -m.fdx * sy + m.fdz * cy;
        pitch += lx * 0.32 * f;
        roll += lz * 0.32 * f;
        px += lx * 0.08 * f;
        pz += lz * 0.08 * f;
      }
      rig.pivot.rotation.set(roll, 0, -pitch);
      rig.pivot.position.set(px, 0, pz);
      rig.mat.userData.u.uFlash.value = m.flinchT < 0.3 ? 0.85 * Math.exp(-m.flinchT * 20) : 0;

      // Weapon: recoil, reload (muzzle up, pulled in), shield (lowered), blind (sagging)
      rig.weaponPivot.position.set(0.3 - kick * 0.13 - 0.08 * m.reloadK, 0.3 - 0.05 * m.shieldK, 0.15 + 0.06 * m.shieldK);
      rig.weaponPivot.rotation.set(
        0.55 * m.reloadK,
        0.25 * m.reloadK + 0.18 * m.shieldK,
        kick * 0.32 + 0.7 * m.reloadK - 0.35 * m.shieldK - 0.45 * m.blindK,
      );
      rig.shieldGroup.visible = m.shieldK > 0.05 || shieldUp;
      rig.shieldGroup.scale.setScalar(0.9 * Math.max(0.05, m.shieldK));

      // ---- ground decal
      const du = rig.decalU;
      du.uAim.value = Math.atan2(Math.sin(m.torsoYaw), Math.cos(m.torsoYaw));
      du.uTime.value = tNow;
      du.uShadowR.value = 0.62 + lift * 0.25;
      du.uShadowA.value = 0.55 / (1 + lift * 0.8);
      if (isHuman) {
        du.uTeam.value.copy(goldCol);
        du.uRing.value = 0.75 + 0.25 * Math.sin(tNow * 8);
      } else {
        du.uTeam.value.copy(teamCol[team]).multiplyScalar(1.1);
        du.uRing.value = 0.82;
      }
      const suppression = ag.suppression || 0;
      if (blind) {
        du.uStatusCol.value.copy(blindCol).multiplyScalar(1.4);
        du.uStatus.value = 0.7 + 0.3 * Math.sin(tNow * 30);
      } else if (suppression > 0.15) {
        du.uStatusCol.value.copy(fireCol);
        du.uStatus.value = clamp(0.12 + suppression * 0.35, 0, 0.45) * (0.75 + 0.25 * Math.sin(tNow * 25 + i));
      } else if (ag.in_cover) {
        du.uStatusCol.value.copy(teamEdgeCol[team]);
        du.uStatus.value = 0.38;
      } else {
        du.uStatus.value = 0;
      }
      du.uReload.value = reloading ? 1 - reloadProg : -1;
      const followed = c.followAgentId !== null && c.followAgentId !== undefined && c.followAgentId === aid;
      du.uSelect.value = followed ? 1 : 0;
      du.uSelectCol.value.copy(whiteCol);

      // ---- barrel spread wedge (world space from the muzzle)
      if (!reloading && m.shieldK < 0.5 && m.blindK < 0.5) {
        const sp = clamp(ag.spread_rad ?? 0.045, 0.006, 0.45);
        const wLen = wIdx === 2 ? 4.8 : wIdx === 0 ? 2.8 : 3.6;
        const mz = (0.3 + WEAPON_MUZZLE[wIdx] * WEAPON_SCALE) * BODY_SCALE;
        const sideOff = 0.15 * BODY_SCALE;
        const a = m.torsoYaw;
        const bx = Math.cos(a) * mz - Math.sin(a) * sideOff;
        const bz = Math.sin(a) * mz + Math.cos(a) * sideOff;
        const wy = hipH + 0.3 * BODY_SCALE;
        const wp = rig.wedgePos;
        wp[0] = bx; wp[1] = wy; wp[2] = bz;
        wp[3] = bx + Math.cos(a - sp) * wLen; wp[4] = wy; wp[5] = bz + Math.sin(a - sp) * wLen;
        wp[6] = bx + Math.cos(a + sp) * wLen; wp[7] = wy; wp[8] = bz + Math.sin(a + sp) * wLen;
        rig.wedgeGeom.attributes.position.needsUpdate = true;
        rig.wedgeMat.opacity = sp < 0.0524 ? 0.12 : 0.07;
        rig.wedge.visible = true;
      } else {
        rig.wedge.visible = false;
      }

      // ---- HUD bars with delayed-damage chunk
      const maxHp = Math.max(1, ag.max_hp || 100);
      const hpF = clamp((ag.hp || 0) / maxHp, 0, 1);
      const maxAr = ag.max_armor || 0;
      const arF = maxAr > 0 ? clamp((ag.armor || 0) / maxAr, 0, 1) : 0;
      if (hpF < m.hpLag - 1e-4 || arF < m.armorLag - 1e-4) {
        if (m.lagHold <= 0) m.lagHold = 0.45;
      }
      if (m.lagHold > 0) {
        m.lagHold -= dt;
      } else {
        m.hpLag = Math.max(hpF, m.hpLag - dt * 0.9);
        m.armorLag = Math.max(arF, m.armorLag - dt * 0.9);
      }
      if (hpF > m.hpLag) m.hpLag = hpF;
      if (arF > m.armorLag) m.armorLag = arF;
      const hu = rig.hudU;
      hu.uHp.value = hpF;
      hu.uHpLag.value = m.hpLag;
      hu.uArmor.value = arF;
      hu.uArmorLag.value = m.armorLag;
      hu.uHasArmor.value = maxAr > 0 ? 1 : 0;
      hu.uRole.value = role;
      hu.uSmokes.value = Math.min(3, ag.smoke_ammo ?? ag.smokes ?? 0);
      hu.uHuman.value = isHuman ? 1 : 0;
      hu.uLow.value = hpF < 0.3 ? 0.5 + 0.5 * Math.sin(tNow * 9) : 0;
      rig.hud.position.y = hipH + 1.18 * BODY_SCALE;
      rig.hudSprite.position.y = rig.hud.position.y + hudLiftWorld;

      rig.root.position.set(ag.x, 0, ag.y);
      rig.root.visible = true;

      // ---- vision cone
      const showCone = viewMode === 'xray' || (viewMode === 'blue' && ag.team === 1) || (viewMode === 'red' && ag.team === 0);
      if (showCone && coneUsed < MAX_CONES) {
        updateCone(conePool[coneUsed++], ag, c.fovDeg, c.visRange, viewMode === 'xray');
      }
    }
    for (let i = coneUsed; i < MAX_CONES; i++) conePool[i].mesh.visible = false;

    // corpses: advance falls
    for (let i = 0; i < MAX_DOWNED; i++) {
      const s = corpses[i];
      if (s.active && !s.done) poseCorpse(s);
    }
    return humanAgent;
  }

  return { beginFrame, update, recordDowned, clearDowned, reconcileDowned };
}
