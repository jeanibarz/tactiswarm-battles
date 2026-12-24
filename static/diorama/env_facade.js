/**
 * What the walls of each map style are made of, and how they have aged.
 *
 * Three parts, so that every quality tier gets the right building and only `high` pays for the rest:
 *  - wallColour() and planFixture() are pure: the colour of a stretch of wall (old towns are rows of houses, each
 *    with its own plaster) and what hangs on it. They feed the merged wall mesh of env_walls.js on all tiers.
 *  - createFacade() dresses the wall materials on `high`: a photographed surface (CC0, see tools/blender/sources.json)
 *    at its real size, rain streaks under the coping, dirt splashed up from the ground, and stains that never repeat
 *    because they are computed from the position in the world.
 *
 * Nothing here moves a wall, opens one or adds cover: fixtures stay flat against the face.
 */
import * as THREE from '../vendor/three.module.min.js';

/** Average brightness of the painted wall pictures; the photos average 1, so `high` scales by this to match. */
const PAINTED_TONE = 0.62;

/**
 *   family     what hangs on the wall
 *   colours    sRGB, one per house (`houses`), else the first one is used
 *   keep       share of the map theme's own hue, so that two maps of one style still differ
 *   asset      module with the photo; `scale` enlarges it, for stones and ribs that would be too fine from above
 *   shift      hide the photo's repeats by moving it about, area by area: 1 sideways only (the boards of cast concrete stay
 *              level), 2 any way, 0 not at all (blocks and ribs must line up)
 *   relief     strength of the photo's bumps
 *   streak     what rain leaves under the coping (multiplies the colour), and how much of it
 *   soil       colour splashed up from the ground, and how high it reaches in metres
 */
export const FACADES = {
  asphalt: {
    family: 'plant', colours: [0x8c8a85], keep: 0.12, asset: './asset_wall_concrete.js?v=1', scale: 1.3, shift: 1, relief: 0.9,
    streak: [0.5, 0.49, 0.47], streaks: 0.85, soil: [0.055, 0.05, 0.045], splash: 0.5,
  },
  steel: {
    family: 'plant', colours: [0x8a8a86], keep: 0.1, asset: './asset_wall_sheet.js?v=1', scale: 1.7, shift: 0, relief: 1.1,
    streak: [0.62, 0.44, 0.33], streaks: 0.7, soil: [0.07, 0.062, 0.055], splash: 0.45,
  },
  sandstone: {
    family: 'desert', colours: [0xc0a27c, 0xb39675, 0xcab08c], houses: true, keep: 0.2, asset: './asset_wall_adobe.js?v=1', scale: 1.2, shift: 2, relief: 1.2,
    streak: [0.7, 0.63, 0.54], streaks: 0.6, soil: [0.3, 0.235, 0.165], splash: 0.55,
  },
  cobble: {
    family: 'town', colours: [0xd9b18c, 0xdfcdb5, 0xcb9177, 0xc6beb4, 0xdcba9c, 0xc89f8c], houses: true, keep: 0.1,
    asset: './asset_wall_plaster.js?v=1', scale: 1.15, shift: 2, relief: 1,
    streak: [0.56, 0.53, 0.48], streaks: 0.75, soil: [0.085, 0.07, 0.052], splash: 0.6,
  },
  moss: {
    family: 'ruin', colours: [0x84897a], keep: 0.2, asset: './asset_wall_blocks.js?v=1', scale: 1.6, shift: 0, relief: 1.2,
    streak: [0.48, 0.58, 0.36], streaks: 1, soil: [0.05, 0.075, 0.03], splash: 0.8,
  },
  marble: {
    family: 'civic', colours: [0xa9a59c], keep: 0.15, asset: './asset_wall_ashlar.js?v=1', scale: 2, shift: 0, relief: 0.9,
    streak: [0.68, 0.66, 0.62], streaks: 0.5, soil: [0.07, 0.066, 0.06], splash: 0.3,
  },
  office: {
    family: 'office', colours: [0xb4b4b0], keep: 0.15, asset: './asset_wall_panel.js?v=1', scale: 1, shift: 0, relief: 0.8,
    streak: [0.66, 0.65, 0.63], streaks: 0.5, soil: [0.08, 0.076, 0.07], splash: 0.3,
  },
};

const facadeOf = (style) => FACADES[style] || FACADES.asphalt;

/** Repeatable number in [0, 1) for two integers. */
export function hash2(a, b) {
  let h = Math.imul(a ^ 0x5bd1e995, 374761393) ^ Math.imul(b ^ 0x27d4eb2f, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

const HOUSE = 7; // metres, on average
const houseEdge = (line, k) => Math.round(k * HOUSE + (hash2(line, k) - 0.5) * 4);

/** Number of the house that owns metre `t` of the wall standing on grid line `line`. Houses are 3 to 11 m wide. */
export function houseAt(line, t) {
  let k = Math.floor(t / HOUSE) + 1;
  while (houseEdge(line, k) > t) k--;
  return k;
}

const _own = new THREE.Color();
const luma = (c) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;

/** Linear colour of one metre of wall. `themeHex` is the map theme's own wall colour. */
export function wallColour(style, themeHex, line, t, out = new THREE.Color()) {
  const look = facadeOf(style);
  let i = 0;
  if (look.houses) {
    const n = look.colours.length, k = houseAt(line, t);
    const pick = (q) => Math.floor(hash2(line * 31 + 7, q) * n);
    i = pick(k);
    if (i === pick(k - 1)) i = (i + 1) % n; // neighbours differ, or one house would look twice as wide
  }
  out.setHex(look.colours[i]);
  if (themeHex != null) {
    _own.setHex(themeHex);
    _own.multiplyScalar(luma(out) / Math.max(luma(_own), 1e-4));
    out.lerp(_own, look.keep);
  }
  return out;
}

/**
 * The faces we see look south and always stand in the shade, lit mostly by the map's blue sky: grey concrete would turn
 * navy. Eyes and cameras correct for that; this is the part of it to multiply a wall's colour by.
 */
export function openShade(skyHex, amount = 0.24) {
  const sky = new THREE.Color(skyHex);
  const l = Math.max(luma(sky), 1e-4);
  return new THREE.Color(...[sky.r, sky.g, sky.b].map((v) => 1 / (1 + (v / l - 1) * amount)));
}

/** Painted steel in daylight: the dark blue greys of the fixtures would turn navy in the shade, where most walls stand. */
export function metalColour(hex) {
  const c = new THREE.Color(hex);
  const l = luma(c);
  return c.lerp(_own.setRGB(l * 1.03, l, l * 0.95), 0.8).multiplyScalar(1.35);
}

/**
 * What hangs on one metre of straight wall, or null: { kind, ... }. (tx, ty) is the wall tile, d its face
 * (0 N, 1 E, 2 S, 3 W). Pure and repeatable.
 */
export function planFixture(style, tx, ty, d, solid) {
  const { family } = facadeOf(style);
  const alongX = d === 0 || d === 2;
  const t = alongX ? tx : ty;
  const line = alongX ? ty + (d === 2 ? 1 : 0) : tx + (d === 1 ? 1 : 0);
  const h = hash2(line * 53 + d, t);
  if (family === 'plant') {
    if ((tx + ty) % 4 === 0) return style === 'steel' && h < 0.5 ? null : { kind: 'column' };
    if ((tx + ty) % 4 !== 2 || h < 0.45) return null;
    if (h < 0.62) return { kind: 'riser' };
    if (h < 0.74) return d === 2 || (solid && d !== 0) ? { kind: 'lamp' } : null;
    return { kind: h < 0.88 ? 'louvre' : 'pipes' };
  }
  if (family === 'office') return h > 0.93 ? { kind: 'louvre' } : null;
  if (family === 'civic') return (tx + ty) % 4 === 0 ? { kind: 'pilaster' } : null;
  if (family !== 'town' && family !== 'desert') return null;
  const house = houseAt(line, t);
  const starts = houseAt(line, t - 1) !== house, ends = houseAt(line, t + 1) !== house;
  if (family === 'town') {
    if (starts) return { kind: 'downpipe' };
    if (ends || !solid) return null;
    return (t + house) % 3 === 1 && h > 0.2 ? { kind: 'shutter', paint: Math.floor(hash2(line, house + 99) * 4) } : null;
  }
  if (!solid) return null;
  const beams = hash2(line + 17, house) < 0.4; // roof beams that end outside the wall, as mud-brick houses have
  return beams ? { kind: 'beams' } : !starts && !ends && h > 0.86 ? { kind: 'shutter', paint: 1 } : null;
}

// ---- Photographed walls (`high` only) ---------------------------------------------

const NOISE = /* glsl */ `
float wallHash(vec2 p) { p = fract(p * vec2(0.1031, 0.1030)); p += dot(p, p.yx + 33.33); return fract((p.x + p.y) * p.x); }
float wallNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(wallHash(i), wallHash(i + vec2(1.0, 0.0)), f.x), mix(wallHash(i + vec2(0.0, 1.0)), wallHash(i + 1.0), f.x), f.y);
}`;

function flatTexture(r, g, b, srgb) {
  const t = new THREE.DataTexture(new Uint8Array([r, g, b, 255]), 1, 1);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.needsUpdate = true;
  return t;
}

async function picture(url, srgb, anisotropy) {
  const img = new Image();
  img.src = url;
  await img.decode();
  const t = new THREE.Texture(img);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = anisotropy;
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.needsUpdate = true;
  return t;
}

/**
 * Loads a photographed surface (an asset_*.js module made by tools/blender/pack_surface.py): { grain, normal, metres }.
 * Throws when either picture fails, and returns null when `gone()` says nobody waits any more; both free what arrived.
 */
export async function loadSurface(file, anisotropy = 1, gone = () => false) {
  const { default: asset } = await import(file);
  if (gone()) return null;
  const loads = await Promise.allSettled([picture(asset.grain, true, anisotropy), picture(asset.normal, false, anisotropy)]);
  const failed = loads.find((l) => l.status === 'rejected');
  if (gone() || failed) { // one of the two may have loaded
    for (const l of loads) l.value?.dispose();
    if (failed) throw failed.reason;
    return null;
  }
  return { grain: loads[0].value, normal: loads[1].value, metres: asset.metres };
}

/**
 * Dresses the material of the wall faces and that of the copings, once; use(style) then picks the look of a map.
 * Until the photo has arrived, or if it never does, the painted picture shows with the same weathering on it.
 */
export function createFacade(sideMat, topMat, anisotropy = 1) {
  const blank = { grain: flatTexture(188, 188, 188, true), normal: flatTexture(128, 128, 255, false), metres: 2 };
  const uniforms = {
    tWallGrain: { value: blank.grain },
    tWallNormal: { value: blank.normal },
    uWallPhoto: { value: new THREE.Vector4(2, 0, 1, 0) }, // metres per repeat, shift, relief, 1 once the photo is there
    uWallStreak: { value: new THREE.Vector4(1, 1, 1, 0) }, // colour, amount
    uWallSoil: { value: new THREE.Vector4(0, 0, 0, 0) }, // colour, height
  };
  const photos = new Map(); // by style: { ready, grain, normal, metres }
  let current = null;
  let gone = false;

  function show(style) {
    const look = facadeOf(style);
    const p = photos.get(style);
    const have = Boolean(p?.grain);
    uniforms.tWallGrain.value = have ? p.grain : blank.grain;
    uniforms.tWallNormal.value = have ? p.normal : blank.normal;
    uniforms.uWallPhoto.value.set((have ? p.metres : blank.metres) * look.scale, look.shift, look.relief, have ? 1 : 0);
    uniforms.uWallStreak.value.set(...look.streak, look.streaks);
    uniforms.uWallSoil.value.set(...look.soil, look.splash);
  }

  function load(style) {
    const p = { grain: null, normal: null, metres: 2, ready: null };
    p.ready = (async () => {
      try {
        const photo = await loadSurface(facadeOf(style).asset, anisotropy, () => gone);
        if (!photo) return;
        Object.assign(p, photo);
        if (current === style) show(style);
      } catch (e) {
        console.warn(`${style} wall photo not loaded:`, e);
      }
    })();
    return p;
  }

  sideMat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aDrop;\nvarying float vDrop;\nvarying vec3 vWallPos;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvDrop = aDrop;\nvWallPos = position;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
uniform sampler2D tWallGrain;
uniform sampler2D tWallNormal;
uniform vec4 uWallPhoto;
uniform vec4 uWallStreak;
uniform vec4 uWallSoil;
varying float vDrop; // metres below the wall's edge
varying vec3 vWallPos;${NOISE}`)
      .replace('#include <map_fragment>', `
vec3 wallFace = inverseTransformDirection(normalize(vNormal), viewMatrix);
bool wallAlongX = abs(wallFace.z) >= abs(wallFace.x);
// Metres along the wall and above the ground; the third number tells parallel walls apart.
vec2 wallAt = vec2(wallAlongX ? vWallPos.x : vWallPos.z, vWallPos.y);
float wallLine = floor((wallAlongX ? vWallPos.z : vWallPos.x) + 0.5) * 17.0 + (wallAlongX ? 0.0 : 5.0);
vec2 wallUv = wallAt / uWallPhoto.x + vec2(fract(wallLine * 0.7549), 0.0);
// Moved about sideways, area by area; the whole-numbered part picks the place, so only a narrow border mixes two of them.
float wallArea = wallNoise(vec2(wallAt.x / 2.6 + wallLine, wallAt.y / 2.2)) * 7.0 * min(uWallPhoto.y, 1.0);
float wallBlend = smoothstep(0.3, 0.7, fract(wallArea)) * min(uWallPhoto.y, 1.0);
vec2 wallMove = vec2(0.618, uWallPhoto.y > 1.5 ? 0.382 : 0.0);
vec2 wallDx = dFdx(wallAt) / uWallPhoto.x, wallDy = dFdy(wallAt) / uWallPhoto.x;
vec2 wallUvA = wallUv + fract((floor(wallArea) + wallLine) * wallMove);
vec2 wallUvB = wallUv + fract((floor(wallArea) + 1.0 + wallLine) * wallMove);
vec3 wallGrain = mix(textureGrad(tWallGrain, wallUvA, wallDx, wallDy), textureGrad(tWallGrain, wallUvB, wallDx, wallDy), wallBlend).rgb * 2.0;
diffuseColor.rgb *= mix(texture2D(map, vMapUv).rgb, wallGrain * ${PAINTED_TONE.toFixed(2)}, uWallPhoto.w);`)
      // After the vertex colour, or the splashed soil would take the wall's own colour.
      .replace('#include <color_fragment>', `#include <color_fragment>
float wallBig = wallNoise(vec2(wallAt.x * 0.45 + wallLine, wallAt.y * 0.7)) * 0.65 + wallNoise(vec2(wallAt.x * 1.7 - wallLine, wallAt.y * 2.1)) * 0.35;
diffuseColor.rgb *= mix(0.78, 1.2, wallBig);
// Rain runs down where the coping leaks: a few wide wet stretches, each made of narrow runs that end at different heights.
float wallLeak = smoothstep(0.42, 0.78, wallNoise(vec2(wallAt.x * 0.8 + wallLine * 3.0, 4.0)));
float wallRun = smoothstep(0.3, 0.8, wallNoise(vec2(wallAt.x * 9.0 + wallLine, wallAt.y * 0.6)));
float wallLong = 0.25 + 1.5 * wallNoise(vec2(wallAt.x * 4.0 + wallLine, 9.0));
float wallWet = (0.25 + 0.75 * wallLeak) * (0.35 + 0.65 * wallRun) * (1.0 - smoothstep(wallLong * 0.25, wallLong, vDrop));
diffuseColor.rgb *= mix(vec3(1.0), uWallStreak.rgb, clamp(wallWet * uWallStreak.w, 0.0, 1.0));
float wallHigh = uWallSoil.w * (0.35 + 0.95 * wallNoise(vec2(wallAt.x * 1.3 + wallLine, 2.0)) + 0.25 * wallNoise(wallAt * 9.0));
float wallDirt = 1.0 - smoothstep(0.0, max(wallHigh, 0.02), wallAt.y);
diffuseColor.rgb = mix(diffuseColor.rgb, uWallSoil.rgb * (0.7 + 0.6 * wallBig), wallDirt * 0.8);`)
      .replace('#include <normal_fragment_maps>', `
vec3 wallN = mix(textureGrad(tWallNormal, wallUvA, wallDx, wallDy), textureGrad(tWallNormal, wallUvB, wallDx, wallDy), wallBlend).xyz * 2.0 - 1.0;
wallN.xy *= uWallPhoto.z * (1.0 - wallDirt * 0.5);
vec3 wallRight = (viewMatrix * vec4(wallAlongX ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 0.0, 1.0), 0.0)).xyz; // the way the picture runs
vec3 wallUp = (viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz;
normal = normalize(wallRight * wallN.x + wallUp * wallN.y + normal * max(wallN.z, 0.2));`);
  };
  sideMat.customProgramCacheKey = () => 'wall-photo-v1';

  // Copings: weathered in blotches, and darker where water stands. Fixtures, skylights and machines on the roof share
  // this material and stay as they are: only copings have aCope above 0.
  topMat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aCope;\nvarying vec3 vWallPos;\nvarying float vCope;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvWallPos = position;\nvCope = aCope;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
uniform sampler2D tWallGrain;
uniform vec4 uWallPhoto;
uniform vec4 uWallStreak;
varying vec3 vWallPos;
varying float vCope;${NOISE}`)
      .replace('#include <color_fragment>', `#include <color_fragment>
const mat2 COPE_TURN = mat2(0.819, 0.574, -0.574, 0.819); // the noise has a square grid: never let it line up with the walls
vec2 copeAt = COPE_TURN * vWallPos.xz;
float copeBig = wallNoise(copeAt * 0.55 + 3.0) * 0.6 + wallNoise(COPE_TURN * copeAt * 2.3) * 0.4;
float copeFine = wallNoise(copeAt * 5.0) * 0.5 + wallNoise(COPE_TURN * copeAt * 11.0) * 0.3 + wallNoise(COPE_TURN * COPE_TURN * copeAt * 23.0) * 0.2;
float copeSpot = smoothstep(0.35, 0.75, wallNoise(copeAt * 0.9 + 11.0)) * smoothstep(0.3, 0.8, copeFine);
vec3 copeWear = mix(0.76, 1.16, copeBig) * mix(vec3(1.0), uWallStreak.rgb, copeSpot * uWallStreak.w * 0.45);
vec3 copeGrain = mix(vec3(1.0), texture2D(tWallGrain, copeAt * 0.31).rgb * 2.0, 0.45 * min(uWallPhoto.y, 1.0));
diffuseColor.rgb *= mix(vec3(1.0), copeWear * copeGrain, vCope);`);
  };
  topMat.customProgramCacheKey = () => 'wall-coping-v1';

  return {
    /** Show the walls of this map style; its photo is fetched the first time. */
    use(style) {
      current = Object.hasOwn(FACADES, style) ? style : 'asphalt';
      if (!photos.has(current)) photos.set(current, load(current));
      show(current);
    },
    get ready() { return photos.get(current)?.ready ?? Promise.resolve(); },
    dispose() {
      gone = true;
      for (const p of photos.values()) { p.grain?.dispose(); p.normal?.dispose(); }
      blank.grain.dispose();
      blank.normal.dispose();
    },
  };
}
