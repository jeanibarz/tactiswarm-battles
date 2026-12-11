/**
 * Shared art direction and render conventions for the 2.5D diorama modules.
 *
 * Every module under viewer/diorama/ imports three.js by the relative path
 * '../vendor/three.module.min.js', which resolves both on the live server
 * (/static/diorama/x.js) and in the exported public site (static/diorama/x.js).
 *
 * Look: "night-ops war table". A precise concrete miniature lit by one warm key
 * light from the north-west, with cool sky fill in the shadows. Architecture is
 * nearly colourless; saturation is reserved for meaning (teams, objectives, fire).
 * Squint test: only operators, their fire and the two bomb sites remain visible.
 */
import * as THREE from '../vendor/three.module.min.js';

// ---- Palette (sRGB hex). Colour means information: never use team hues on architecture.
export const PALETTE = {
  teamBlue: 0x38bdf8,
  teamBlueEdge: 0xbae6fd,
  teamBlueDeep: 0x0369a1,
  teamRed: 0xfb7185,
  teamRedEdge: 0xfecdd3,
  teamRedDeep: 0xbe123c,
  objective: 0xf59e0b, // amber: bomb sites, fuse, penetrable (thin) cover only
  objectiveHot: 0xfde047,
  fireCore: 0xfff3d6, // gunfire: white-hot core
  fireEdge: 0xffb454, // gunfire: warm edge
  heal: 0x34d399, // healing only
  radio: 0xa78bfa, // radio only
  damage: 0xffffff, // hit flash only
  // Architecture: graphite concrete, values chosen so baked AO/shadow have room to work.
  wallSide: 0x3a3f47,
  wallCap: 0x8d949c,
  wallTrim: 0xb4bcc6,
  floorOutdoor: 0x262a31,
  floorIndoor: 0x2e3036,
  coverWood: 0x8b6a45,
  coverConcrete: 0x6b7079,
  background: 0x0b0c0f, // clear colour / void around the table
  tableTop: 0x141518,
  keyLight: 0xffe6c4, // ~3800 K
  skyFill: 0x9cc4ff, // ~9000 K
  groundBounce: 0x2a2622,
};

// ---- One sun for everything: the real-time key light AND every baked shadow/AO.
// Unit vector from the ground TOWARD the sun, in Three.js world space (x east, y up,
// z south). Light comes from the north-west and is fairly low, so shadows fall to the
// south-east (toward the camera, where they are visible) about 1.3x as long as a wall.
export const SUN_DIR = new THREE.Vector3(-0.6, 0.6, -0.45).normalize();

// ---- HDR convention. When post-processing is on, the world pass renders linear HDR
// into a half-float target and bloom picks up values above ~1.0. Lit architecture
// must stay below ~0.8. Effects that should glow multiply their colour by a gain
// (THREE.Color.multiplyScalar) and set toneMapped = true. Without post (SwiftShader,
// low tier) the renderer's ACES tone mapping simply clamps them.
export const HDR = {
  fire: 6.0, // muzzle flash cores, explosions
  tracer: 3.0, // tracer heads
  spark: 4.0,
  teamGlow: 1.6, // visors, team emissive strips
  objective: 2.0, // armed bomb beacon
};

// ---- Layers. Layer 0 is the world (goes through post: bloom, tilt-shift, grade).
// OVERLAY_LAYER holds crisp UI-in-world (HP bars, name/status tags, radio bubbles,
// site labels): drawn after post at native resolution, never blurred or bloomed.
export const WORLD_LAYER = 0;
export const OVERLAY_LAYER = 1;
export function setOverlay(obj) {
  obj.traverse((o) => o.layers.set(OVERLAY_LAYER));
  return obj;
}

// ---- Quality tiers: 'low' (SwiftShader / weak GPUs: no shadows, no post),
// 'medium' (post without MSAA, smaller shadow map), 'high' (everything).
export function pickQuality(requested, isSwiftShader) {
  if (isSwiftShader) return 'low';
  if (requested === 'low' || requested === 'medium' || requested === 'high') return requested;
  return 'high';
}

// Deterministic per-map RNG (never Math.random for anything baked).
export function makeRng(seed) {
  let s = (seed >>> 0) || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
