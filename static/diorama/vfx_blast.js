/**
 * Blast clouds of the hand grenade and the bomb: a lit volume of smoke and dirt, and a sheet of dust
 * that runs along the ground and stops at walls.
 *
 * The cloud is a stack of camera-facing slices drawn far to near. Every slice is depth-tested on its own,
 * so soldiers, crates and walls stand in front of it or inside it without the scene's depth being read.
 * Its look depends only on the time since the burst on the particles' clock (uTime). Like the particles, it runs on
 * while the game is paused, and a rewind, a new round or a change of view removes it.
 */
import * as THREE from '../vendor/three.module.min.js';
import { hash01 } from './vfx_ballistics.js?v=4';

export const MAX_BLASTS = 6;
export const BLAST_RAYS = 128; // directions in which the distance to the first wall is stored
export const BLAST_WALL_RANGE = 12; // metres that a stored distance of 1 stands for
const WALL_TOP = 1.8; // above this the cloud passes over walls
const SHEETS = 6; // ground-parallel layers of the dust sheet

// size: scale of the cloud, reach: how far the ground dust runs (m; the grenade's is its damage radius in the simulator, TS_HE_RADIUS), fire: how long the inside glows (s),
// soot: how dark the smoke is, thick: seconds over which the smoke thins, life: seconds until nothing is left.
// The grenade's cloud thins fast: players must not take it for a smoke grenade, which blocks sight.
export const BLAST_KINDS = {
  grenade: { size: 1.2, reach: 5.5, fire: 0.045, soot: 0.72, thick: 0.65, life: 2.6 },
  bomb: { size: 3.1, reach: 13, fire: 0.27, soot: 0.95, thick: 1.2, life: 5.5 },
};

/** Distance to the first solid tile in BLAST_RAYS directions, as bytes (255 = BLAST_WALL_RANGE or more). */
export function traceBlastWalls(x, z, isSolid, out, offset = 0) {
  for (let i = 0; i < BLAST_RAYS; i++) {
    const a = ((i + 0.5) / BLAST_RAYS) * Math.PI * 2;
    const dx = Math.cos(a);
    const dz = Math.sin(a);
    let d = 0.3; // a grenade that rests against a wall still throws dust to its open side
    while (d < BLAST_WALL_RANGE && !isSolid(x + dx * d, z + dz * d)) d += 0.1;
    out[offset + i] = Math.min(255, Math.round((d / BLAST_WALL_RANGE) * 255));
  }
  return out;
}

/** Tileable 3D noise: red is smooth, green is billowy (round lumps). */
export function buildBlastNoise(size = 32) {
  const data = new Uint8Array(size * size * size * 2);
  const wrap = (v, n) => ((v % n) + n) % n;
  // Random values on an n x n x n lattice, tabulated: every voxel reads eight of them.
  const table = (n, s) => {
    const t = new Float32Array(n * n * n);
    for (let i = 0; i < t.length; i++) t[i] = hash01((i % n) * 1.31 + (Math.floor(i / n) % n) * 17.17 + Math.floor(i / (n * n)) * 71.7 + s);
    return t;
  };
  const ease = (t) => t * t * (3 - 2 * t);
  const smoothNoise = (x, y, z, n, t) => {
    const ix = Math.floor(x); const iy = Math.floor(y); const iz = Math.floor(z);
    const fx = ease(x - ix); const fy = ease(y - iy); const fz = ease(z - iz);
    let sum = 0;
    for (let k = 0; k < 8; k++) {
      const a = k & 1; const b = (k >> 1) & 1; const c = k >> 2;
      sum += t[wrap(ix + a, n) + wrap(iy + b, n) * n + wrap(iz + c, n) * n * n] * (a ? fx : 1 - fx) * (b ? fy : 1 - fy) * (c ? fz : 1 - fz);
    }
    return sum;
  };
  const coarse = table(4, 3);
  const fine = table(8, 11);
  const CELLS = 5;
  const points = [];
  for (let i = 0; i < CELLS * CELLS * CELLS; i++) points.push(hash01(i * 3.7 + 0.1), hash01(i * 5.3 + 2.9), hash01(i * 7.9 + 4.3));
  const lumps = (x, y, z) => {
    const ix = Math.floor(x); const iy = Math.floor(y); const iz = Math.floor(z);
    let best = 9;
    for (let c = -1; c <= 1; c++) for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) {
      const p = (wrap(ix + a, CELLS) + wrap(iy + b, CELLS) * CELLS + wrap(iz + c, CELLS) * CELLS * CELLS) * 3;
      const dx = ix + a + points[p] - x; const dy = iy + b + points[p + 1] - y; const dz = iz + c + points[p + 2] - z;
      best = Math.min(best, dx * dx + dy * dy + dz * dz);
    }
    return 1 - Math.min(1, Math.sqrt(best));
  };
  let o = 0;
  for (let z = 0; z < size; z++) for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const u = x / size; const v = y / size; const w = z / size;
    const n = smoothNoise(u * 4, v * 4, w * 4, 4, coarse) * 0.62 + smoothNoise(u * 8, v * 8, w * 8, 8, fine) * 0.38;
    data[o++] = Math.round(n * 255);
    data[o++] = Math.round(lumps(u * CELLS, v * CELLS, w * CELLS) * 255);
  }
  return data;
}

export const BLAST_VERT = /* glsl */ `
uniform float uTime;
attribute vec2 bS; // slice position 0 far .. 1 near (cloud) or 0 floor .. 1 top (dust sheet), 1 for the dust sheet
attribute vec4 bP; // xyz burst point on the floor, w birth time
attribute vec4 bQ; // size, reach, glow time, life
attribute vec4 bR; // seed, soot, row of the wall texture, thinning time
varying vec3 vW;
varying vec4 vC; // cloud centre, radius
varying vec4 vT; // age, share of life, thickness of one slice, sheet flag
varying vec4 vQ;
varying vec4 vR;
varying vec3 vO;
varying float vS;
void main() {
  float age = uTime - bP.w;
  float life = bQ.w;
  if (age < 0.0 || age >= life) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float size = bQ.x;
  float slow = sqrt(size); // larger blasts evolve more slowly
  float a = age / slow;
  float R = size * (0.42 + 1.02 * (1.0 - exp(-a / 0.055)) + 0.62 * (1.0 - exp(-a / 0.75)));
  vec3 c = bP.xyz + vec3(0.0, size * (0.42 + 0.30 * (1.0 - exp(-a / 0.08)) + 0.85 * (1.0 - exp(-a / 1.1))), 0.0);
  c.xz += vec2(0.34, 0.16) * age * min(age, 1.0); // light wind
  vec3 wp;
  float thick;
  if (bS.y > 0.5) {
    float top = mix(0.16, 0.62, 1.0 - exp(-a / 0.35)) * slow;
    thick = top / ${SHEETS}.0;
    wp = bP.xyz + vec3(position.x * 2.0 * bQ.y, 0.05 + bS.x * top, position.y * 2.0 * bQ.y);
  } else {
    vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
    vec3 camF = vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
    float bound = R * 1.28;
    float s = (bS.x * 2.0 - 1.0) * bound;
    thick = 2.0 * bound / SLICES;
    float w = sqrt(max(bound * bound - s * s, 0.0)) + 0.02;
    wp = c + camF * s + (camR * position.x + camU * position.y) * 2.0 * w;
  }
  vW = wp;
  vC = vec4(c, R);
  vT = vec4(a, age / life, thick, bS.y);
  vQ = bQ;
  vR = bR;
  vO = bP.xyz;
  vS = bS.x;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;

export const BLAST_FRAG = /* glsl */ `
precision highp sampler3D;
uniform sampler3D uNoise;
uniform sampler2D uWalls;
uniform vec3 uSun;
uniform vec3 uKeyCol;
uniform vec3 uSkyCol;
uniform vec3 uDust;
uniform vec3 uSoot;
uniform vec2 uArena;
varying vec3 vW;
varying vec4 vC;
varying vec4 vT;
varying vec4 vQ;
varying vec4 vR;
varying vec3 vO;
varying float vS;

// Share of dust at a point: none behind the first wall seen from the burst, unless above the wall.
float openAir(vec3 w) {
  vec2 d = w.xz - vO.xz;
  float len = length(d);
  if (len < 0.3) return 1.0;
  float ang = atan(d.y, d.x) / 6.2831853;
  float wall = texture2D(uWalls, vec2(fract(ang + 1.0), (vR.z + 0.5) / ${MAX_BLASTS}.0)).r;
  float behind = wall > 0.998 ? 0.0 : smoothstep(-0.12, 0.10, len - wall * ${BLAST_WALL_RANGE}.0);
  return 1.0 - behind * smoothstep(${WALL_TOP + 0.25}, ${WALL_TOP}, w.y);
}

float gLump; // lumps at the last detailed sample, for the fire
// Cloud density at a point given in cloud radii from the centre. detail 0 is enough for shadows.
float cloud(vec3 p, float detail) {
  float a = vT.x;
  float late = smoothstep(0.06, 0.55, vT.y);
  float whole = length(p); // before the shear: smoke must fade out inside the slices, or their outline shows
  p.x -= p.y * 0.30 * late; // the wind is stronger higher up
  p.xz *= 1.0 + 0.45 * late * clamp(-p.y, -0.35, 1.0); // a stem below, a wider head above
  float r = length(p);
  vec3 dir = p / max(r, 1e-3);
  vec3 s = vec3(vR.x, vR.x * 1.7, vR.x * 2.3);
  // Dirt leaves in separate jets first; they merge into one cloud as it slows down.
  float jet = texture(uNoise, dir * 0.42 + s).r;
  float jets = smoothstep(0.42, 0.72, jet);
  float edge = mix(0.52 + 0.72 * jets, 0.90 + 0.16 * jets, 1.0 - exp(-a / 0.28));
  vec3 q = p * mix(0.36, 0.44, late) + s - dir * 0.10 * a + vec3(0.0, -0.05 * a, 0.0); // lumps roll outward and up
  vec2 n1 = texture(uNoise, q).rg;
  float lumps = n1.g * 0.62 + n1.r * 0.38;
  if (detail > 0.5) {
    vec3 warp = (n1.rgr - 0.5) * 0.16;
    vec2 n2 = texture(uNoise, q * 2.7 + warp + vec3(0.0, -0.05 * a, 0.0)).rg;
    vec2 n3 = texture(uNoise, q * 6.3 - warp).rg;
    lumps = lumps * 0.56 + (n2.g * 0.6 + n2.r * 0.4) * 0.27 + n3.r * 0.17;
    gLump = lumps;
  }
  // Later the wind opens multi-scale holes and tears small grenade clouds into wisps instead of one smooth lump.
  float small = smoothstep(2.2, 1.4, vQ.x);
  float holes = texture(uNoise, p * vec3(0.38, 0.28, 0.38) + s.yzx).r;
  float holes2 = texture(uNoise, p * vec3(1.10, 0.85, 1.10) + s.zxy + (n1.rgr - 0.5) * 0.52).r;
  float carve = (3.8 + 2.2 * small) * max(0.0, holes - mix(0.40, 0.28, small)) + (1.8 + 2.4 * small) * max(0.0, holes2 - mix(0.44, 0.36, small));
  edge -= late * (carve + 0.55 * smoothstep(0.1, -0.7, p.y));
  float wear = mix(1.05, 1.38, small) * smoothstep(0.08, 0.80, vT.y);
  return smoothstep(0.0, mix(0.32, mix(0.85, 0.52, small), late), edge - r + (lumps - 0.50) * mix(1.5, 5.4, late) - wear * (0.35 + 0.65 * r)) * smoothstep(1.27, mix(1.02, 0.62, late), max(r, whole));
}

vec3 glow(float heat) {
  vec3 c = mix(vec3(0.30, 0.012, 0.0), vec3(1.7, 0.20, 0.004), smoothstep(0.05, 0.40, heat));
  c = mix(c, vec3(3.3, 1.15, 0.05), smoothstep(0.38, 0.72, heat));
  return mix(c, vec3(8.5, 6.0, 2.4), smoothstep(0.76, 1.0, heat));
}

void main() {
  if (vW.x < 0.0 || vW.z < 0.0 || vW.x > uArena.x || vW.z > uArena.y || vW.y < 0.01) discard;
  float a = vT.x;
  float alpha;
  vec3 col;
  float fire = exp(-a / vQ.z);
  float air = openAir(vW);
  if (air < 0.01) discard;
  if (vT.w > 0.5) {
    // Dust sheet: a front that runs out fast as one warped uneven sheet (no radial petals), thinning behind it.
    vec2 d = vW.xz - vO.xz;
    float r = length(d);
    float front = vQ.y * (0.10 + 0.88 * (1.0 - exp(-a / 0.17)));
    if (r > front) discard;
    vec2 dir = d / max(r, 1e-3);
    float g = 1.0 / sqrt(vQ.x);
    vec2 wp2 = d * (0.16 * g) - dir * (a * 0.14);
    vec2 warp = (texture(uNoise, vec3(wp2 + vR.x, a * 0.08 + vS * 0.20)).rg - 0.5) * 1.15;
    float n = texture(uNoise, vec3(wp2 * 1.10 + warp * 0.55 + vR.x, vS * 0.25 + a * 0.05)).r;
    float fine = texture(uNoise, vec3(wp2 * 2.55 - warp * 0.40 + vR.x * 1.9, 0.3 + vS * 0.30)).r;
    float u = r / (front * clamp(0.60 + 0.36 * n + 0.22 * fine, 0.62, 1.06)); // uneven billowing sheet, not radial spokes
    vec2 roll = d - dir * a * 1.4;
    vec2 m2 = texture(uNoise, vec3(roll * 0.095 * g + warp * 0.22, vS * 0.25 + vR.x)).rg;
    float m = mix(m2.r, m2.g, 0.35);
    float f = texture(uNoise, vec3(roll * 0.29 * g + (m2 - 0.5) * 0.38, vS * 0.5 + a * 0.06)).r;
    float ragged = smoothstep(1.0, 0.44, u + (0.5 - f) * 0.82) * smoothstep(1.0, 0.72, u) * smoothstep(front, front * 0.78, r);
    float body = mix(0.42, 1.0, smoothstep(0.18, 0.76, u));
    float puffs = smoothstep(0.18, 0.64, m * 0.44 + f * 0.28 + n * 0.30);
    float low = smoothstep(1.0, 0.15, vS + (0.5 - m) * 0.9);
    float fade = smoothstep(0.0, 0.10, a) * exp(-a / 0.55) * smoothstep(1.0, 0.45, vT.y);
    alpha = 1.0 - exp(-ragged * body * puffs * low * fade * 1.10);
    float lit = 0.62 + 0.40 * vS + (f + m - 1.0) * 0.9;
    col = uDust * (uKeyCol * 0.95 * lit + uSkyCol * 0.34);
    col += uDust * vec3(5.0, 2.3, 0.7) * fire * exp(-r * 1.1 / vQ.x);
  } else {
    float jitter = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5;
    vec3 camF = vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
    vec3 p = (vW + camF * jitter * vT.z - vC.xyz) / vC.w;
    p.y *= p.y < 0.0 ? 0.82 : 1.0;
    float r = length(p);
    if (r > 1.3) discard;
    float dens = cloud(p, 1.0) * smoothstep(0.0, 0.10 + vT.z, vW.y); // no stripes where slices meet the floor
    // The flash: for a few hundredths of a second the middle is one ragged, blinding mass,
    // and the dirt around it is still too thin to hide it.
    float young = exp(-a * a / 0.0042);
    float flash = young * smoothstep(0.95, 0.25, r + (0.5 - gLump) * 1.1) * smoothstep(0.0, 0.25, vW.y);
    dens = max(dens * (1.0 - 0.88 * young), flash);
    if (dens < 0.004) discard;
    float thin = mix(1.0, 0.035, 1.0 - exp(-a / vR.w)) * smoothstep(1.0, 0.50, vT.y);
    float sigma = 7.5 / vQ.x;
    alpha = 1.0 - exp(-dens * thin * sigma * vT.z);
    float lump = gLump;
    float shade = cloud(p + uSun * 0.20, 0.0) * 0.5 + cloud(p + uSun * 0.55, 0.0) * 0.5;
    float sun = mix(exp(-shade * 3.6 * mix(0.55, 1.0, thin)), 1.0, 0.05);
    float up = 0.5 + 0.5 * clamp(p.y / max(r, 0.2), -1.0, 1.0);
    float soot = clamp(vR.y * (1.15 - r * 0.55) + (0.5 - up) * 0.15, 0.0, 1.0);
    vec3 albedo = mix(uDust, uSoot, soot);
    col = albedo * (uKeyCol * sun * 2.0 + uSkyCol * (0.16 + 0.30 * up)) * (0.55 + 0.9 * lump);
    // Burning gas: the whole cloud at first, then only the thick lumps between veins of soot.
    float hot = clamp(1.75 * fire - 0.62 - r * 0.50 + (lump - 0.5) * 5.4 * (1.0 - fire * 0.45), 0.0, 1.0);
    hot *= smoothstep(0.02, 0.22, fire); // no embers once the fire is out: a grenade's smoke never glows
    hot = max(hot, min(1.0, flash * 1.5));
    col *= 1.0 - 0.72 * smoothstep(0.05, 0.5, fire); // soot between flames is black, not lit smoke
    col += glow(hot) * smoothstep(0.0, 0.10, hot);
    col += albedo * vec3(3.2, 0.95, 0.16) * fire * exp(-r * 1.4);
  }
  alpha *= air;
  if (alpha < 0.003) discard;
  gl_FragColor = vec4(col, min(alpha, 1.0));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.rgb *= gl_FragColor.a;
}
`;

/** Pool of blast clouds in one draw call; after the first frame the mesh is hidden while none is alive. */
export function createBlastSystem({ scene, camera, slices, isSolidTile, tg, tm, tt, quadIndex, quadPos, uniforms, warmDraws = 2 }) {
  const perBlast = slices + SHEETS;
  const count = MAX_BLASTS * perBlast;
  const slice = new Float32Array(count * 2);
  const P = new Float32Array(count * 4);
  const Q = new Float32Array(count * 4);
  const S = new Float32Array(count * 4);
  const walls = new Uint8Array(BLAST_RAYS * MAX_BLASTS).fill(255);
  const slots = [];
  for (let i = 0; i < MAX_BLASTS; i++) slots.push({ x: 0, z: 0, t0: 0, end: -1, depth: 0, seed: 0, row: i, kind: BLAST_KINDS.grenade });
  const geom = tg(new THREE.InstancedBufferGeometry());
  geom.setIndex(quadIndex);
  geom.setAttribute('position', quadPos);
  const attr = (name, array, n) => {
    const a = new THREE.InstancedBufferAttribute(array, n).setUsage(THREE.DynamicDrawUsage);
    geom.setAttribute(name, a);
    return a;
  };
  const attrs = [attr('bS', slice, 2), attr('bP', P, 4), attr('bQ', Q, 4), attr('bR', S, 4)];
  geom.instanceCount = 1;

  const noiseTex = tt(new THREE.Data3DTexture(buildBlastNoise(32), 32, 32, 32));
  noiseTex.format = THREE.RGFormat;
  noiseTex.minFilter = noiseTex.magFilter = THREE.LinearFilter;
  noiseTex.wrapS = noiseTex.wrapT = noiseTex.wrapR = THREE.RepeatWrapping;
  noiseTex.unpackAlignment = 1;
  noiseTex.needsUpdate = true;
  const wallTex = tt(new THREE.DataTexture(walls, BLAST_RAYS, MAX_BLASTS, THREE.RedFormat));
  wallTex.unpackAlignment = 1;
  wallTex.needsUpdate = true;

  const mat = tm(new THREE.ShaderMaterial({
    uniforms: {
      ...uniforms,
      uNoise: { value: noiseTex },
      uWalls: { value: wallTex },
      uDust: { value: new THREE.Color(0x968b7c) },
      uSoot: { value: new THREE.Color(0x3a3734) },
    },
    defines: { SLICES: `${slices}.0` },
    vertexShader: BLAST_VERT,
    fragmentShader: BLAST_FRAG,
    transparent: true,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    toneMapped: true,
    side: THREE.DoubleSide,
  }));
  const mesh = new THREE.Mesh(geom, mat);
  mesh.name = 'blastClouds';
  mesh.frustumCulled = false;
  mesh.renderOrder = 16; // over the dust particles (15), under sparks (17)
  scene.add(mesh);

  let live = 0;
  // The first frame draws one slice of a blast that is already over (nothing to see), so that the shader compiles
  // while the map loads and not when the first grenade goes off. `warmDraws: 0` when the caller sees to that.
  let warmUp = warmDraws;
  if (!warmUp) {
    geom.instanceCount = 0;
    mesh.visible = false;
  }
  const camF = new THREE.Vector3();
  function rebuild(now) {
    camera.getWorldDirection(camF);
    for (const s of slots) s.depth = s.x * camF.x + s.z * camF.z;
    const order = slots.filter((s) => s.end > now).sort((a, b) => b.depth - a.depth); // far clouds first
    let k = 0;
    // All dust sheets lie on the floor, below every cloud.
    for (let pass = 0; pass < 2; pass++) for (const s of order) {
      const n = pass === 0 ? SHEETS : slices;
      for (let i = 0; i < n; i++, k++) {
        const { kind } = s;
        slice[k * 2] = (i + 0.5) / n; slice[k * 2 + 1] = pass === 0 ? 1 : 0;
        P[k * 4] = s.x; P[k * 4 + 1] = 0; P[k * 4 + 2] = s.z; P[k * 4 + 3] = s.t0;
        Q[k * 4] = kind.size; Q[k * 4 + 1] = kind.reach; Q[k * 4 + 2] = kind.fire; Q[k * 4 + 3] = kind.life;
        S[k * 4] = s.seed; S[k * 4 + 1] = kind.soot; S[k * 4 + 2] = s.row; S[k * 4 + 3] = kind.thick;
      }
    }
    for (const a of attrs) a.needsUpdate = true;
    geom.instanceCount = k;
    live = order.length;
    mesh.visible = live > 0;
  }

  return {
    mesh,
    spawn(kind, x, z, now, seed) {
      const s = slots.reduce((a, b) => (b.end < a.end ? b : a));
      Object.assign(s, { x, z, t0: now, end: now + BLAST_KINDS[kind].life, seed, kind: BLAST_KINDS[kind] });
      traceBlastWalls(x, z, isSolidTile, walls, s.row * BLAST_RAYS);
      wallTex.needsUpdate = true;
      rebuild(now);
    },
    step(now) {
      if (warmUp > 0 && --warmUp === 0 && live === 0) mesh.visible = false;
      if (live === 0) return;
      let n = 0;
      for (const s of slots) if (s.end > now) n++;
      if (n !== live) rebuild(now);
    },
    clear() {
      for (const s of slots) s.end = -1;
      if (live > 0) geom.instanceCount = warmUp > 0 ? 1 : 0;
      live = 0;
      mesh.visible = warmUp > 0;
    },
  };
}
