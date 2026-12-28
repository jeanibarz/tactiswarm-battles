/**
 * The firearms: HK416, SR-25 and Remington 870 for Blue; AKS-74, SVD and Remington 870 for Red; Glock 19 and
 * Makarov PM (DOM-free, imported by ops_weapons.js).
 *
 * Weapon frame: barrel on +X, +Y up, +Z to the right, grip at the origin, butt near x = -0.27.
 * 1 unit is 1.188 m in the world (WEAPON_SCALE x BODY_SCALE). Long guns and both pistols use real lengths;
 * cross-sections are about 1.3 times real so barrels survive the overview zoom.
 *
 * Each part belongs to a group the game moves on its own: body, mag, bolt, slide, or magBody (the part of a
 * pistol magazine that the grip hides). A gun is modelled once, then its groups are put together as needed.
 */
import * as THREE from '../vendor/three.module.min.js';
import {
  MID_GUNMETAL, MID_STEEL, MID_WOOD, MID_POLYMER, MID_OPTIC, MID_RUBBER, MID_LEATHER, MID_CORDURA, SIDEARM_SCALE_BY_TEAM, SIDEARM_SCALE_YZ_BY_TEAM, LONG_GUN_WIDEN,
} from './ops_constants.js?v=5';
import { bake } from './ops_gear.js?v=10';
import { makeKit, mirrorZ, shadeContacts } from './ops_gunkit.js?v=3';

const PI = Math.PI;
const BORE = 0.052; // barrel axis height shared by the long guns

// Finish: [colour, roughness, metalness, material class, texture gain]. Gains keep the grain finer than 1 mm.
const PARK = [0x50545a, 0.50, 0.36, MID_GUNMETAL, 7]; // parkerized steel
const ANOD = [0x5d636a, 0.46, 0.38, MID_GUNMETAL, 7]; // hard-anodised aluminium
const DARK = [0x43474c, 0.52, 0.34, MID_GUNMETAL, 7];
const BARE = [0xa2a7ad, 0.34, 0.80, MID_STEEL, 7]; // worn bolt and carrier steel
const POLY = [0x43474b, 0.62, 0.03, MID_POLYMER, 5]; // glass-filled polymer
const RUBB = [0x26282b, 0.78, 0.02, MID_RUBBER, 4];
const VOID = [0x0a0b0c, 0.90, 0.02, MID_RUBBER, 4]; // bores, slots, ports
const TAN = [0x857252, 0.60, 0.03, MID_POLYMER, 5];
const WOOD = [0x5f3520, 0.50, 0.02, MID_WOOD, 2.2]; // oiled walnut
const WOOD_LAM = [0x5f3820, 0.42, 0.02, MID_WOOD, 2.6]; // lacquered Soviet laminate
const BAKE = [0x4c281a, 0.38, 0.03, MID_POLYMER, 3]; // AG-4 "bakelite"
const PSO = [0x565d49, 0.50, 0.25, MID_GUNMETAL, 6];
const LENS = [0x1d3a52, 0.08, 0.86, MID_OPTIC, 1];
const LENS_AMBER = [0x5a3318, 0.08, 0.86, MID_OPTIC, 1];
const GLASS_LED = [0xe8e0cf, 0.20, 0.30, MID_OPTIC, 1];
const BRASS = [0xb08a3c, 0.32, 0.85, MID_STEEL, 6];
const SHELL = [0x84291c, 0.48, 0.02, MID_POLYMER, 4];
const WRAP = [0x8a7a5a, 0.92, 0.0, MID_CORDURA, 0.55];
const HIDE = [0x4a3626, 0.62, 0.03, MID_LEATHER, 2.2];

const rect = (x0, y0, x1, y1, r = 0) => [[x0, y0, r], [x1, y0, r], [x1, y1, r], [x0, y1, r]];
const circle = (x, y, r, n = 14) => Array.from({ length: n }, (_, i) => [x + r * Math.cos((i / n) * 2 * PI), y + r * Math.sin((i / n) * 2 * PI)]);
const shift = (g, x, y, z) => g.translate(x, y, z);

// Magazine outline swept down a bending centre line. `lean` is the tilt at the top, `bend` is added by the bottom;
// `off` and `half` pick a strip of it (whole body: off = 0), s0..s1 a length of it.
const MAGS = {
  ak: { x: 0.123, y: 0.012, w: 0.053, t: 0.0255, len: 0.158, lean: 0.10, bend: 0.46 },
  ar: { x: 0.111, y: -0.008, w: 0.052, t: 0.0255, len: 0.136, lean: 0.07, bend: 0.24 },
  svd: { x: 0.130, y: 0.012, w: 0.060, t: 0.0275, len: 0.092, lean: 0.10, bend: 0.12 },
  sr: { x: 0.123, y: -0.010, w: 0.062, t: 0.029, len: 0.108, lean: 0.05, bend: 0.05 },
};
function magOutline(m, { half = m.w * 0.5, off = 0, s0 = 0, s1 = 1, n = 8, r = 0 } = {}) {
  const front = [];
  const back = [];
  let x = m.x;
  let y = m.y;
  let prev = 0;
  for (let i = 0; i <= n; i++) {
    const s = s0 + ((s1 - s0) * i) / n;
    for (let k = 0; k < 4; k++) {
      const phi = m.lean + m.bend * (prev + ((s - prev) * (k + 0.5)) / 4);
      const ds = ((s - prev) / 4) * m.len;
      x += Math.sin(phi) * ds;
      y -= Math.cos(phi) * ds;
    }
    prev = s;
    const phi = m.lean + m.bend * s;
    const f = i === 0 || i === n ? r : 0;
    front.push([x + Math.cos(phi) * (off + half), y + Math.sin(phi) * (off + half), f]);
    back.push([x + Math.cos(phi) * (off - half), y + Math.sin(phi) * (off - half), f]);
  }
  return [...front, ...back.reverse()];
}

function longGunMag(K, add, w, red) {
  const m = w === 1 ? (red ? MAGS.ak : MAGS.ar) : (red ? MAGS.svd : MAGS.sr);
  const fin = w === 1 ? (red ? BAKE : TAN) : (red ? PARK : POLY);
  const strip = (o, proud, f = fin, b = 0.0008) => add('mag', f, K.solid(magOutline(m, o), m.t + proud * 2, { b, edge: 1.25 }));
  add('mag', fin, K.solid(magOutline(m, { r: 0.004 }), m.t, { b: 0.0045, edge: 1.12 }));
  if (red && w === 1) {
    // AK-74 "bakelite": one deep front rib, a rear rib, and the reinforcing step under the locking lug
    strip({ half: m.w * 0.075, off: m.w * 0.24, s0: 0.24, s1: 0.93 }, 0.0016);
    strip({ half: m.w * 0.055, off: -m.w * 0.26, s0: 0.24, s1: 0.93 }, 0.0016);
    strip({ half: m.w * 0.50, s0: 0.17, s1: 0.225, n: 2 }, 0.0010);
  } else if (red) {
    // SVD: pressed waffle
    for (const s of [0.28, 0.46, 0.64]) strip({ half: m.w * 0.36, s0: s, s1: s + 0.10, n: 2 }, 0.0022);
    strip({ half: m.w * 0.06, off: m.w * 0.42, s0: 0.2, s1: 0.93 }, 0.0010);
  } else {
    // Polymer magazine: raised spine, smooth upper body, ribbed lower grip panel
    strip({ half: m.w * 0.06, off: -m.w * 0.40, s0: 0.10, s1: 0.93 }, 0.0010);
    const n = w === 1 ? 6 : 5;
    for (let k = 0; k < n; k++) strip({ half: m.w * 0.40, off: m.w * 0.05, s0: 0.40 + k * 0.088, s1: 0.44 + k * 0.088, n: 1 }, 0.0019);
  }
  // Floor plate, wider than the body
  strip({ half: m.w * 0.56, s0: 0.955, s1: 1.02, n: 1, r: 0.001 }, 0.0030, red && w === 1 ? [0x2e150d, 0.42, 0.03, MID_POLYMER, 3] : red ? DARK : w === 1 ? [0x7d6b4b, 0.62, 0.03, MID_POLYMER, 5] : DARK, 0.0016);
}

// Trigger guard as a bent strip with a real opening, and a curved trigger.
function trigger(K, add, x1, y1, top, bow = -0.031) {
  add('body', PARK, K.solid([
    [0.008, top], [0.018, bow + 0.006, 0.006], [0.030, bow, 0.004], [x1 - 0.004, bow, 0.006], [x1 + 0.0035, y1], [x1, y1], [x1 - 0.007, bow + 0.0045, 0.005], [0.030, bow + 0.0045, 0.004], [0.022, bow + 0.009, 0.005], [0.014, top],
  ], 0.0125, { b: 0.0012, edge: 1.5 }));
  add('body', BARE, K.solid([[0.036, top], [0.0455, top], [0.0425, -0.007], [0.0435, -0.013], [0.0475, -0.019], [0.0425, -0.0195, 0.001], [0.0375, -0.013], [0.0365, -0.006]], 0.0062, { b: 0.0012, edge: 1.2 }));
}

function weaponLight(K, add, x, y, z) {
  add('body', DARK, K.turn([[x, 0], [x, 0.0088], [x + 0.004, 0.0102], [x + 0.012, 0.0102], [x + 0.013, 0.0090], [x + 0.016, 0.0090], [x + 0.017, 0.0102], [x + 0.050, 0.0102], [x + 0.057, 0.0142], [x + 0.066, 0.0142], [x + 0.067, 0.0132], [x + 0.069, 0.0132], [x + 0.070, 0.0142], [x + 0.080, 0.0142], [x + 0.080, 0.0118], [x + 0.0765, 0.0112]], y, z, { segs: 24 }));
  add('body', GLASS_LED, K.disc(0.0115, x + 0.0768, y, z, 1, { segs: 24, bulge: 0.0012 }), 0.12);
  add('body', ANOD, shift(K.solid(rect(x + 0.020, y - 0.0065, x + 0.042, y + 0.0065, 0.002), Math.abs(z) * 0.62, { b: 0.0012 }), 0, 0, z * 0.60));
  add('body', BARE, K.pin(x + 0.031, y, Math.abs(z) + 0.0098, 0.0030, Math.sign(z)));
}

// ---------------- AR pattern (HK416, SR-25)

function arReceiver(K, add, x1, w0, w1, width) {
  const h = width * 0.5;
  // Upper: rounded extrusion with a flat top
  add('body', ANOD, K.solidX(mirrorZ([[h * 0.66, 0.030], [h, 0.0365, 0.004], [h, 0.0580, 0.012], [h * 0.84, 0.0720, 0.008], [h * 0.56, 0.0795]]), -0.036, x1, { b: 0.0016 }));
  // Lower: buffer-tube lug, grip shelf, bevelled front
  add('body', PARK, K.solid([
    [-0.046, 0.066, 0.004], [-0.033, 0.066, 0.002], [-0.027, 0.034, 0.004], [x1 - 0.012, 0.034, 0.001], [x1 - 0.012, 0.024, 0.003], [w1 + 0.001, 0.015, 0.006], [w1 + 0.003, -0.022],
    [w0 - 0.004, -0.027], [w0 - 0.003, 0.001, 0.005], [-0.027, 0.001, 0.004], [-0.041, 0.015, 0.006], [-0.046, 0.038, 0.006],
  ], width - 0.0055, { b: 0.0022 }));
  // Magazine well: thicker box with a flared mouth and two finger grooves on the front
  add('body', PARK, K.solid([[w0 - 0.0015, 0.020, 0.005], [w1 - 0.002, 0.020, 0.005], [w1 + 0.0035, 0.012, 0.004], [w1 + 0.0035, -0.0205], [w0 - 0.0040, -0.0255]], width - 0.0022, { b: 0.0020 }));
  add('body', PARK, K.solid([[w0 - 0.0055, -0.0215, 0.001], [w1 + 0.0050, -0.0165, 0.001], [w1 + 0.0055, -0.0235, 0.0015], [w0 - 0.0065, -0.0290, 0.0015]], width + 0.0006, { b: 0.0018, edge: 1.8 }));
  for (const s of [-1, 1]) add('body', DARK, shift(K.solid(rect(w0 + 0.008, -0.012, w1 - 0.007, 0.011, 0.004), 0.0012, { b: 0.0005 }), 0, 0, s * (h - 0.0008)));
  // Ejection port: raised frame, dark opening, bare carrier inside; open dust cover on its hinge rod
  add('body', ANOD, shift(K.solid(rect(0.046, 0.0455, 0.126, 0.0680, 0.003), 0.0022, { b: 0.0007, holes: [rect(0.0495, 0.0485, 0.1225, 0.0650, 0.003)] }), 0, 0, h + 0.0004));
  add('body', VOID, shift(K.solid(rect(0.048, 0.047, 0.124, 0.0665, 0.003), 0.0010, { b: 0 }), 0, 0, h - 0.0002));
  add('body', BARE, K.turn([[0.053, 0], [0.053, 0.0072], [0.088, 0.0072], [0.089, 0.0062], [0.094, 0.0062], [0.095, 0.0072], [0.110, 0.0072], [0.112, 0.0060], [0.112, 0]], 0.0565, h - 0.0056, { segs: 20 }));
  add('body', PARK, shift(K.solid(rect(0.050, -0.0065, 0.122, 0.0065, 0.002), 0.0020, { b: 0.0007, holes: [] }).rotateX(-0.30), 0, 0.0385, h + 0.0030));
  add('body', BARE, K.wire([[0.045, 0.0455, h + 0.0016], [0.127, 0.0455, h + 0.0016]], 0.0013));
  // Case deflector and forward assist
  add('body', ANOD, shift(K.solid([[0.026, 0.048], [0.045, 0.047, 0.001], [0.045, 0.069, 0.001], [0.036, 0.067, 0.003]], 0.010, { b: 0.0030, edge: 1.7 }), 0, 0, h - 0.0004));
  add('body', DARK, K.turn([[-0.013, 0], [-0.013, 0.0052], [-0.010, 0.0066], [-0.004, 0.0066], [-0.004, 0.0048], [0.014, 0.0048], [0.018, 0]], 0, 0, { segs: 16 }).rotateY(0.50).translate(0.008, 0.0580, h + 0.0030));
  // Charging handle with its latch
  add('body', DARK, K.solid([[-0.050, 0.0745, 0.001], [-0.030, 0.0745], [-0.030, 0.0830], [-0.047, 0.0830, 0.003]], 0.024, { b: 0.0015 }));
  add('body', DARK, K.solidX([[-0.026, 0.0755, 0.002], [0.026, 0.0755, 0.002], [0.026, 0.0825, 0.002], [-0.026, 0.0825, 0.002]], -0.0500, -0.0415, { b: 0.0018 }));
  for (const s of [-1, 1]) for (let k = 0; k < 3; k++) add('body', BARE, shift(K.solid(rect(-0.0502, 0.0755, -0.0490, 0.0825), 0.0010, { b: 0 }), 0, 0, s * (0.0165 + k * 0.0030)));
  // Fire controls: magazine release in its fence, bolt catch, two-sided selector, pins
  add('body', PARK, shift(K.solid(rect(w0 - 0.0215, 0.0060, w0 - 0.0015, 0.0215, 0.004), 0.0040, { b: 0.0012, holes: [rect(w0 - 0.0180, 0.0090, w0 - 0.0050, 0.0185, 0.003)] }), 0, 0, h - 0.0010));
  add('body', BARE, shift(K.solid(rect(w0 - 0.0165, 0.0102, w0 - 0.0065, 0.0172, 0.0015), 0.0052, { b: 0.0012 }), 0, 0, h - 0.0008));
  add('body', PARK, shift(K.solid([[w0 - 0.014, 0.030, 0.003], [w0 - 0.004, 0.030, 0.003], [w0 - 0.006, 0.020], [w0 - 0.005, 0.008, 0.002], [w0 - 0.013, 0.008, 0.002], [w0 - 0.012, 0.020]], 0.0046, { b: 0.0014, edge: 1.7 }), 0, 0, -h + 0.0004));
  for (const s of [-1, 1]) {
    add('body', PARK, K.pin(0.0035, 0.0165, h - 0.0024, 0.0062, s, { h: 0.0022 }));
    add('body', BARE, shift(K.solid([[-0.0045, -0.0028, 0.002], [0.0165, -0.0020, 0.0018], [0.0165, 0.0020, 0.0018], [-0.0045, 0.0028, 0.002]], 0.0024, { b: 0.0009 }).rotateZ(0.35), 0.0035, 0.0165, s * (h + 0.0008)));
    for (const [px, py, r] of [[-0.024, 0.026, 0.0034], [0.030, 0.010, 0.0023], [0.047, 0.014, 0.0023], [x1 - 0.020, 0.027, 0.0036]]) add('body', BARE, K.pin(px, py, h - 0.0026, r, s, { h: 0.0010 }));
    // Machined receiver forging relief: upper step bevel, seam wear strip, fire-selector stop ticks
    add('body', DARK, shift(K.solid(rect(-0.026, 0.0665, x1 - 0.014, 0.0710, 0.0015), 0.0010, { b: 0.0004 }), 0, 0, s * (h * 0.86 - 0.0004)));
    add('body', BARE, shift(K.solid(rect(-0.028, 0.0338, x1 - 0.012, 0.0352, 0.0004), 0.0008, { b: 0 }), 0, 0, s * (h - 0.0029)));
    for (const ang of [-1.20, 0.0, 1.35]) {
      add('body', BARE, shift(K.solid(rect(0.0110, -0.0011, 0.0170, 0.0011, 0.0004), 0.0008, { b: 0 }).rotateZ(ang), 0.0035, 0.0165, s * (h - 0.0021)));
    }
  }
  // Left-side rollmark recess panel seated flush on the wider magazine well wall + worn brass-deflector leading edge
  add('body', DARK, shift(K.solid(rect(w0 + 0.006, 0.0035, w1 - 0.006, 0.0145, 0.0012), 0.0010, { b: 0.0004 }), 0, 0, -(h - 0.0011)));
  add('body', BARE, shift(K.solid(rect(w0 + 0.012, 0.0080, w1 - 0.012, 0.0100, 0.0005), 0.0008, { b: 0 }), 0, 0, -(h - 0.0009)));
  add('body', BARE, shift(K.solid([[0.0425, 0.0485], [0.0452, 0.0485], [0.0452, 0.0680], [0.0425, 0.0680]], 0.0014, { b: 0.0004 }), 0, 0, h + 0.0044));
  trigger(K, add, w0 - 0.006, -0.018, 0.003);
  // Pistol grip: tang, finger swell, ribbed sides, capped base
  add('body', POLY, K.loft([[-0.010, 0.008, 0.0225, 0.0135, 3.4], [-0.0095, -0.008, 0.0195, 0.0138, 3.0], [-0.0085, -0.030, 0.0190, 0.0142, 2.8], [-0.0110, -0.052, 0.0195, 0.0150, 2.8], [-0.0165, -0.076, 0.0190, 0.0150, 3.0], [-0.0205, -0.093, 0.0205, 0.0155, 3.4]], { round: 0.0022, sub: 3 }));
  for (const s of [-1, 1]) for (let k = 0; k < 7; k++) add('body', POLY, shift(K.solid(rect(-0.0125, -0.0011, 0.0125, 0.0011, 0.001), 0.0020, { b: 0.0009, edge: 1.35 }).rotateZ(-0.22), -0.0098 - k * 0.0014, -0.026 - k * 0.0072, s * (0.0146 + Math.min(k, 3) * 0.0002)));
}

// Free-float handguard: eight plates with real slots around a dark heat shield, clamp at the receiver.
function handguard(K, add, x0, x1, hw, railX0, slots) {
  const yb = 0.0215;
  const half = [[0.0112, yb], [hw, yb + 0.0125], [hw, 0.0660], [0.0128, 0.0785]];
  const loop = [...half, ...half.map((p) => [-p[0], p[1]]).reverse()];
  const T = 0.0034;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i];
    const b = loop[(i + 1) % loop.length];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const nz = (b[1] - a[1]) / len;
    const ny = -(b[0] - a[0]) / len;
    const side = Math.abs(nz) > 0.99;
    const holes = [];
    if (i !== 3) {
      const pitch = (x1 - x0 - 0.024) / slots;
      const hh = side ? 0.0047 : 0.0030;
      const hl = pitch * (side ? 0.40 : 0.33);
      for (let k = 0; k < slots; k++) {
        const cx = x0 + 0.014 + (k + 0.5) * pitch;
        for (const cy of side ? [-0.0072, 0.0072] : [0]) holes.push(rect(cx - hl, cy - hh, cx + hl, cy + hh, hh * 0.98));
      }
    }
    const g = K.solid(rect(x0 + 0.004, -len / 2 - 0.0006, x1, len / 2 + 0.0006), T, { b: 0.0007, edge: 1.3, holes, back: false });
    g.rotateX(Math.atan2(b[0] - a[0], b[1] - a[1]));
    add('body', ANOD, shift(g, 0, (a[1] + b[1]) / 2 - ny * T * 0.5, (a[0] + b[0]) / 2 - nz * T * 0.5));
  }
  const inner = mirrorZ([[0.0100, yb + 0.004], [hw - 0.0050, yb + 0.0150], [hw - 0.0050, 0.0640], [0.0110, 0.0745]]);
  add('body', VOID, K.solidX(inner, x0, x1 - 0.004, { b: 0 }));
  add('body', PARK, K.solidX(inner, x1 - 0.0045, x1 - 0.0020, { b: 0.0006 }));
  // Clamp block and its cross screws
  add('body', ANOD, K.solidX(mirrorZ([[0.0118, yb - 0.0014], [hw + 0.0012, yb + 0.0120], [hw + 0.0012, 0.0666], [0.0132, 0.0790]]), x0 - 0.002, x0 + 0.0115, { b: 0.0014 }));
  for (const s of [-1, 1]) for (const y of [0.0425, 0.0575]) add('body', BARE, K.pin(x0 + 0.0048, y, hw + 0.0010, 0.0026, s));
  add('body', ANOD, K.rail(railX0, x1, 0.0785));
}

function carbineStock(K, add) {
  add('body', ANOD, K.turn([[-0.205, 0], [-0.205, 0.0138], [-0.062, 0.0138], [-0.062, 0.0168], [-0.059, 0.0176], [-0.053, 0.0176], [-0.052, 0.0160], [-0.046, 0.0160], [-0.046, 0]], BORE, 0, { segs: 26 }));
  for (let k = 0; k < 8; k++) add('body', DARK, K.solidX(rect(-0.0022, 0.0150, 0.0022, 0.0186), -0.0605, -0.0520, { b: 0.0006 }).rotateX((k / 8) * 2 * PI).translate(0, BORE, 0));
  // Sloped stock with a real sling slot, hollow behind the lever, storage tubes along the cheek
  add('body', POLY, K.solid([
    [-0.106, 0.036, 0.004], [-0.108, 0.0705, 0.006], [-0.262, 0.0735, 0.002], [-0.262, -0.047, 0.002], [-0.247, -0.049, 0.006], [-0.226, -0.034, 0.014], [-0.176, 0.014, 0.020], [-0.146, 0.026, 0.012],
  ], 0.034, { b: 0.0046, edge: 1.12, holes: [rect(-0.246, -0.028, -0.235, 0.000, 0.005)] }));
  for (const s of [-1, 1]) {
    add('body', POLY, K.loft([[-0.114, 0.0590, 0.0105, 0.0078, 2.4], [-0.180, 0.0595, 0.0115, 0.0082, 2.4], [-0.254, 0.0600, 0.0115, 0.0082, 2.4]], { z: s * 0.0135, round: 0.004, sub: 2 }));
    add('body', DARK, shift(K.solid(rect(-0.224, 0.0250, -0.150, 0.0340, 0.004), 0.0016, { b: 0.0006 }), 0, 0, s * 0.0172));
  }
  add('body', DARK, K.solid([[-0.172, 0.022, 0.002], [-0.118, 0.034, 0.002], [-0.118, 0.027, 0.002], [-0.166, 0.011, 0.003]], 0.020, { b: 0.0018 }));
  add('body', RUBB, K.solid([[-0.2600, 0.0765, 0.002], [-0.2715, 0.0735, 0.005], [-0.2755, 0.020], [-0.2750, -0.046, 0.005], [-0.2600, -0.052, 0.003]], 0.0370, { b: 0.0045, edge: 1.15 }));
  for (let k = 0; k < 8; k++) add('body', RUBB, K.solidX(rect(-0.0165, -0.0016, 0.0165, 0.0016, 0.001), -0.2766, -0.2700, { b: 0.0010, edge: 1.3 }).translate(0, -0.036 + k * 0.0138, 0));
}

function birdcage(K, add, x0, x1, r) {
  const ring = 0.0075;
  add('body', PARK, K.turn([[x0 - 0.004, r * 0.80], [x0 - 0.003, r], [x0 + ring, r], [x0 + ring, r * 0.55]], BORE));
  add('body', PARK, K.turn([[x1 - 0.004, r * 0.55], [x1 - 0.004, r * 0.97], [x1, r * 0.93], [x1, r * 0.50], [x1 - 0.004, r * 0.46]], BORE));
  for (let k = 0; k < 6; k++) add('body', PARK, K.solidX([[-0.0036, r * 0.60], [0.0036, r * 0.60], [0.0042, r * 0.93, 0.001], [-0.0042, r * 0.93, 0.001]], x0 + ring - 0.001, x1 - 0.003, { b: 0.0008 }).rotateX((k / 6) * 2 * PI).translate(0, BORE, 0));
  add('body', VOID, K.turn([[x0 + ring - 0.001, r * 0.56], [x1 - 0.004, r * 0.56]], BORE, 0, { segs: 16 }));
  add('body', VOID, K.disc(r * 0.50, x1 - 0.0008, BORE));
}

function carbine(K, add) {
  arReceiver(K, add, 0.168, 0.084, 0.139, 0.0380);
  handguard(K, add, 0.168, 0.428, 0.0225, -0.030, 6);
  add('body', PARK, K.turn([[0.380, 0.0115], [0.448, 0.0115], [0.448, 0.0132], [0.462, 0.0132], [0.462, 0.0108], [0.526, 0.0106]], BORE));
  birdcage(K, add, 0.528, 0.580, 0.0140);
  longGunMag(K, add, 1, false);
  carbineStock(K, add);
  // Holographic sight: rail clamp, electronics housing, armoured hood around coated glass
  add('body', DARK, K.solid([[0.034, 0.0885], [0.122, 0.0885], [0.122, 0.0985, 0.002], [0.118, 0.1040, 0.003], [0.036, 0.1040, 0.004]], 0.0310, { b: 0.0022 }));
  add('body', DARK, K.solid([[0.036, 0.1010], [0.072, 0.1010], [0.070, 0.1130, 0.003], [0.040, 0.1130, 0.004]], 0.0360, { b: 0.0028 }));
  add('body', DARK, K.solidX(mirrorZ([[0.0215, 0.1005], [0.0232, 0.1050, 0.002], [0.0232, 0.1360, 0.005], [0.0160, 0.1470, 0.005]]), 0.068, 0.114, { b: 0.0018, holes: [mirrorZ([[0.0178, 0.1075, 0.003], [0.0178, 0.1345, 0.004], [0.0130, 0.1418, 0.004]])] }));
  add('body', LENS, K.solidX(mirrorZ([[0.0180, 0.1070], [0.0180, 0.1350], [0.0130, 0.1420]]), 0.0990, 0.1010, { b: 0 }), 0.06);
  add('body', DARK, K.turn([[-0.0200, 0], [-0.0200, 0.0082], [-0.0170, 0.0094], [0.0170, 0.0094], [0.0200, 0.0082], [0.0200, 0]], 0, 0, { segs: 20 }).rotateY(PI / 2).translate(0.114, 0.0985, 0));
  for (const z of [-0.008, 0.008]) add('body', RUBB, shift(K.solid(rect(0.0348, 0.1048, 0.0368, 0.1098, 0.001), 0.0080, { b: 0.0008 }), 0, 0, z));
  for (const s of [-1, 1]) add('body', BARE, K.pin(0.078, 0.1050, 0.0230, 0.0030, s));
  add('body', BARE, shift(K.solid([[0.048, 0.0900, 0.002], [0.088, 0.0915, 0.002], [0.088, 0.0965, 0.002], [0.048, 0.0980, 0.002]], 0.0046, { b: 0.0015 }), 0, 0, -0.0170));
  // Flip-side magnifier: ribbed tube, clamp ring, hinge
  const my = 0.1235;
  add('body', DARK, K.turn([[-0.0300, 0.0138], [-0.0300, 0.0172], [-0.0200, 0.0178], [-0.0185, 0.0164], [-0.0165, 0.0164], [-0.0150, 0.0178], [-0.0120, 0.0178], [-0.0080, 0.0150], [0.0160, 0.0150], [0.0210, 0.0178], [0.0300, 0.0178], [0.0310, 0.0168], [0.0330, 0.0168], [0.0340, 0.0178], [0.0360, 0.0174], [0.0360, 0.0140], [0.0330, 0.0136]], my, 0, { segs: 30 }));
  add('body', LENS, K.disc(0.0140, -0.0288, my, 0, -1, { segs: 30, bulge: 0.0014 }), 0.05);
  add('body', LENS_AMBER, K.disc(0.0140, 0.0335, my, 0, 1, { segs: 30, bulge: 0.0014 }), 0.05);
  add('body', ANOD, K.turn([[-0.0030, 0.0146], [-0.0030, 0.0176], [0.0100, 0.0176], [0.0100, 0.0146]], my, 0, { segs: 26 }));
  add('body', ANOD, K.solid([[-0.006, 0.0885], [0.016, 0.0885], [0.016, 0.0985, 0.002], [0.011, 0.1100], [-0.002, 0.1100], [-0.006, 0.0985, 0.002]], 0.0250, { b: 0.0018 }));
  add('body', BARE, K.pin(0.005, 0.0940, 0.0125, 0.0040, -1, { h: 0.0040 }));
  // Tan aiming laser, its cable and pressure pad; weaponlight; stub foregrip
  add('body', TAN, K.solid([[0.340, 0.0885], [0.414, 0.0885], [0.414, 0.1060, 0.003], [0.408, 0.1105, 0.003], [0.340, 0.1105, 0.003]], 0.0420, { b: 0.0026, edge: 1.2 }));
  add('body', TAN, K.solid([[0.350, 0.1090], [0.390, 0.1090], [0.386, 0.1140, 0.002], [0.354, 0.1140, 0.002]], 0.0180, { b: 0.0016, edge: 1.2 }));
  add('body', DARK, K.turn([[0.408, 0.0082], [0.4185, 0.0082], [0.4185, 0.0062], [0.4150, 0.0060]], 0.0985, 0.0105, { segs: 18 }));
  add('body', DARK, K.turn([[0.408, 0.0068], [0.4175, 0.0068], [0.4175, 0.0048], [0.4150, 0.0046]], 0.0985, -0.0110, { segs: 16 }));
  add('body', LENS, K.disc(0.0060, 0.4160, 0.0985, 0.0105), 0.05);
  add('body', [0xa8281f, 0.10, 0.80, MID_OPTIC, 1], K.disc(0.0046, 0.4160, 0.0985, -0.0110), 0.08);
  for (const x of [0.350, 0.402]) add('body', DARK, K.pin(x, 0.0950, 0.0208, 0.0034, 1, { h: 0.0028 }));
  add('body', RUBB, K.wire([[0.342, 0.0985, -0.014], [0.326, 0.0960, -0.018], [0.300, 0.0905, -0.0160], [0.262, 0.0895, -0.0135]], 0.0017));
  add('body', RUBB, K.solid(rect(0.214, 0.0880, 0.264, 0.0920, 0.0015), 0.0190, { b: 0.0014, edge: 1.2 }));
  weaponLight(K, add, 0.3700, 0.0520, 0.0370);
  add('body', POLY, K.loft([[0.381, 0.0235, 0.0165, 0.0115, 3.2], [0.380, 0.0080, 0.0130, 0.0118, 2.8], [0.379, -0.0090, 0.0135, 0.0122, 2.8]], { round: 0.0028, sub: 3 }));
}

function marksman(K, add) {
  arReceiver(K, add, 0.188, 0.091, 0.156, 0.0390);
  handguard(K, add, 0.188, 0.520, 0.0230, -0.030, 7);
  add('body', PARK, K.turn([[0.500, 0.0112], [0.584, 0.0110]], BORE));
  // Suppressor: threaded mount, long body with weld rings, stitched fabric cover
  add('body', PARK, K.turn([[0.574, 0.0112], [0.576, 0.0172], [0.584, 0.0172], [0.588, 0.0205], [0.612, 0.0205], [0.613, 0.0196], [0.616, 0.0196], [0.617, 0.0205], [0.772, 0.0205], [0.773, 0.0196], [0.776, 0.0196], [0.777, 0.0205], [0.796, 0.0205], [0.800, 0.0180], [0.800, 0.0078], [0.794, 0.0074]], BORE, 0, { segs: 36 }));
  add('body', WRAP, K.turn([[0.622, 0.0203], [0.624, 0.0226], [0.664, 0.0228], [0.666, 0.0222], [0.668, 0.0228], [0.708, 0.0228], [0.710, 0.0222], [0.712, 0.0228], [0.752, 0.0226], [0.754, 0.0203]], BORE, 0, { segs: 32, edge: 1.15 }));
  add('body', VOID, K.disc(0.0076, 0.7955, BORE));
  longGunMag(K, add, 2, false);
  // Precision stock: tube, body with a cut-out, raised comb on posts, adjustable pad
  add('body', ANOD, K.turn([[-0.175, 0], [-0.175, 0.0142], [-0.062, 0.0142], [-0.062, 0.0172], [-0.059, 0.0180], [-0.052, 0.0180], [-0.051, 0.0162], [-0.046, 0.0162], [-0.046, 0]], BORE, 0, { segs: 26 }));
  add('body', POLY, K.solid([
    [-0.100, 0.032, 0.005], [-0.102, 0.070, 0.004], [-0.258, 0.070, 0.002], [-0.258, -0.056, 0.004], [-0.214, -0.056, 0.006], [-0.206, -0.032, 0.010], [-0.166, 0.010, 0.016], [-0.130, 0.024, 0.010],
  ], 0.0350, { b: 0.0055, edge: 1.15, holes: [[[-0.240, -0.030, 0.006], [-0.222, -0.030, 0.006], [-0.186, 0.012, 0.006], [-0.186, 0.026, 0.006], [-0.240, 0.026, 0.006]]] }));
  add('body', POLY, K.loft([[-0.116, 0.0800, 0.0095, 0.0150, 2.8], [-0.170, 0.0815, 0.0105, 0.0160, 2.6], [-0.236, 0.0800, 0.0095, 0.0150, 2.8]], { round: 0.005, sub: 3 }));
  for (const x of [-0.140, -0.212]) add('body', BARE, K.pin(x, 0.0630, 0.0172, 0.0050, 1, { h: 0.0040 }));
  add('body', RUBB, K.solid([[-0.2560, 0.0760, 0.002], [-0.2700, 0.0730, 0.005], [-0.2760, 0.010], [-0.2740, -0.056, 0.005], [-0.2560, -0.062, 0.003]], 0.0390, { b: 0.0050, edge: 1.15 }));
  for (let k = 0; k < 9; k++) add('body', RUBB, K.solidX(rect(-0.0175, -0.0016, 0.0175, 0.0016, 0.001), -0.2770, -0.2700, { b: 0.0010, edge: 1.3 }).translate(0, -0.044 + k * 0.0135, 0));
  // Variable scope: ocular with fast-focus ring, zoom ring and lever, capped turrets, objective bell with shade
  const sy = 0.1330;
  add('body', DARK, K.turn([
    [-0.060, 0.0170], [-0.060, 0.0198], [-0.050, 0.0204], [-0.049, 0.0196], [-0.046, 0.0196], [-0.045, 0.0204], [-0.026, 0.0204], [-0.024, 0.0186], [-0.016, 0.0186], [-0.010, 0.0152],
    [0.120, 0.0152], [0.150, 0.0222], [0.156, 0.0230], [0.196, 0.0232], [0.197, 0.0224], [0.199, 0.0224], [0.200, 0.0234], [0.222, 0.0234], [0.222, 0.0206], [0.212, 0.0202],
  ], sy, 0, { segs: 36 }));
  for (let k = 0; k < 18; k++) add('body', DARK, K.solidX(rect(-0.0012, 0.0180, 0.0012, 0.0196), -0.0235, -0.0165, { b: 0 }).rotateX((k / 18) * 2 * PI).translate(0, sy, 0));
  add('body', DARK, K.loft([[-0.020, sy + 0.016, 0.0030, 0.0035], [-0.020, sy + 0.030, 0.0024, 0.0030]], { round: 0.001, sub: 1 }));
  const mount = mirrorZ([[0.0128, 0.0885], [0.0150, 0.0960, 0.002], [0.0110, 0.1060], [0.0186, 0.1200, 0.004], [0.0192, sy, 0.004], [0.0170, 0.1480, 0.006], [0.0070, 0.1525]]);
  for (const rx of [0.018, 0.098]) {
    add('body', ANOD, K.solidX(mount, rx, rx + 0.0180, { b: 0.0018 }));
    for (const s of [-1, 1]) for (const dx of [0.0050, 0.0130]) add('body', BARE, K.pin(rx + dx, sy + 0.0030, 0.0188, 0.0021, s, { h: 0.0016 }));
  }
  add('body', ANOD, K.solid([[0.014, 0.0885], [0.120, 0.0885], [0.118, 0.0975, 0.002], [0.016, 0.0975, 0.002]], 0.0250, { b: 0.0016 }));
  const turret = [[-0.002, 0.0105], [0.004, 0.0105], [0.004, 0.0130], [0.007, 0.0136], [0.0150, 0.0136], [0.0170, 0.0125], [0.0170, 0]];
  add('body', DARK, K.turn(turret, 0, 0, { segs: 26 }).rotateZ(PI / 2).translate(0.070, sy + 0.0140, 0));
  add('body', DARK, K.turn(turret, 0, 0, { segs: 26 }).rotateY(-PI / 2).translate(0.070, sy, 0.0140));
  add('body', DARK, K.turn([[0, 0.0105], [0.007, 0.0105], [0.009, 0.0092], [0.009, 0]], 0, 0, { segs: 22 }).rotateY(PI / 2).translate(0.070, sy, -0.0140));
  add('body', LENS_AMBER, K.disc(0.0204, 0.2125, sy, 0, 1, { segs: 36, bulge: 0.0022 }), 0.05);
  add('body', LENS, K.disc(0.0172, -0.0590, sy, 0, -1, { segs: 36, bulge: 0.0016 }), 0.05);
  // Folded bipod: swivel base, springs, two-stage legs, rubber feet
  add('body', PARK, K.solid([[0.470, 0.0085, 0.002], [0.510, 0.0085, 0.003], [0.510, 0.0225, 0.001], [0.470, 0.0225, 0.001]], 0.0300, { b: 0.0024 }));
  for (const s of [-1, 1]) {
    add('body', ANOD, K.turn([[0.488, 0], [0.488, 0.0068], [0.556, 0.0068], [0.558, 0.0080], [0.566, 0.0080], [0.568, 0.0050], [0.622, 0.0050]], 0.0130, s * 0.0172, { segs: 16 }));
    for (let k = 0; k < 5; k++) add('body', BARE, K.turn([[0.572 + k * 0.0085, 0.0050], [0.5735 + k * 0.0085, 0.0056], [0.575 + k * 0.0085, 0.0050]], 0.0130, s * 0.0172, { segs: 12 }));
    add('body', RUBB, K.turn([[0.616, 0.0050], [0.618, 0.0082], [0.634, 0.0072], [0.636, 0]], 0.0130, s * 0.0172, { segs: 14 }));
  }
}

// ---------------- Kalashnikov pattern (AKS-74, SVD)

function akBolt(K, add, tag) {
  add(tag, BARE, shift(K.solid([[0.056, 0.0575], [0.134, 0.0575], [0.134, 0.0685, 0.002], [0.056, 0.0685, 0.002]], 0.0060, { b: 0.0012, edge: 1.2 }), 0, 0, 0.0160));
  const h = K.turn([[0, 0], [0, 0.0056], [0.020, 0.0046], [0.026, 0.0052], [0.029, 0.0042], [0.030, 0]], 0, 0, { segs: 16 });
  add(tag, BARE, h.rotateY(-PI / 2 + 0.10).rotateX(-0.20).translate(0.122, 0.0630, 0.0170));
}

// Receiver, ribbed dust cover, sight block. `stamped` adds the AKS-74's rivets and magazine dimple.
function kalashReceiver(K, add, x1, coverEnd, stamped) {
  const hz = 0.0175;
  add('body', PARK, K.solid([
    [-0.060, 0.018, 0.002], [-0.060, 0.058, 0.004], [-0.050, 0.0665, 0.004], [x1, 0.0665, 0.002], [x1, 0.022, 0.003], [x1 - 0.036, 0.0130, 0.006], [0.160, 0.0055, 0.004], [0.092, 0.0055, 0.004], [0.086, 0.0000, 0.003], [-0.040, 0.0000, 0.004],
  ], hz * 2, { b: 0.0014 }));
  // Folded rail along the bottom edge and the top lip that carries the cover
  for (const s of [-1, 1]) {
    add('body', PARK, shift(K.solid([[-0.056, 0.0595], [x1 - 0.004, 0.0595], [x1 - 0.004, 0.0650, 0.001], [-0.052, 0.0650, 0.002]], 0.0016, { b: 0.0006 }), 0, 0, s * hz));
    if (stamped) add('body', PARK, shift(K.solid(rect(0.106, 0.0150, 0.150, 0.0290, 0.0068), 0.0022, { b: 0.0010, edge: 1.35, holes: [rect(0.110, 0.0182, 0.146, 0.0258, 0.0037)] }), 0, 0, s * (hz + 0.0002)));
    const rivets = stamped ? [[x1 - 0.010, 0.054], [x1 - 0.010, 0.032], [x1 - 0.026, 0.050], [0.098, 0.012], [0.166, 0.013], [-0.050, 0.028], [-0.050, 0.048], [-0.034, 0.010]] : [[x1 - 0.012, 0.050], [x1 - 0.012, 0.030], [-0.050, 0.040]];
    for (const [x, y] of rivets) add('body', BARE, K.pin(x, y, hz, 0.0032, s, { dome: true, h: 0.0014, segs: 10 }));
    for (const [x, y] of [[0.030, 0.026], [0.052, 0.022]]) add('body', BARE, K.pin(x, y, hz, 0.0024, s, { h: 0.0009 }));
  }
  const arch = (r) => mirrorZ([[0.0168 * r, 0.0640], [0.0168 * r, 0.0750, 0.004], [0.0130 * r, 0.0640 + 0.0215 * r, 0.006], [0.0045 * r, 0.0640 + 0.0262 * r, 0.004]]);
  add('body', ANOD, K.solidX(arch(1), -0.056, coverEnd, { b: 0.0026 }));
  for (const rx of stamped ? [-0.034, 0.002, 0.038, 0.074] : [-0.030, 0.020, 0.070]) add('body', ANOD, K.solidX(arch(1.055), rx, rx + 0.0085, { b: 0.0011, edge: 1.35 }));
  add('body', BARE, K.solidX(rect(-0.0050, 0.0700, 0.0050, 0.0790, 0.002), -0.0610, -0.0545, { b: 0.0010 })); // recoil-spring button
  // Ejection cut under the cover, selector lever, stamped detent notches, seam wear & left optic dovetail rail
  add('body', VOID, shift(K.solid([[0.050, 0.0560, 0.002], [0.146, 0.0560, 0.002], [0.146, 0.0700, 0.004], [0.050, 0.0700, 0.003]], 0.0010, { b: 0 }), 0, 0, hz + 0.0002));
  add('body', BARE, shift(K.solid(rect(0.050, 0.0548, 0.146, 0.0562, 0.0004), 0.0008, { b: 0 }), 0, 0, hz + 0.0004));
  add('body', PARK, shift(K.solid([[-0.026, 0.0245, 0.005], [-0.018, 0.0245, 0.005], [0.070, 0.0335, 0.003], [0.082, 0.0300, 0.002], [0.084, 0.0370, 0.002], [0.070, 0.0415, 0.004], [-0.018, 0.0385, 0.006], [-0.028, 0.0350, 0.005]], 0.0030, { b: 0.0010, edge: 1.6 }), 0, 0, hz + 0.0018));
  add('body', BARE, K.pin(-0.020, 0.0312, hz + 0.0034, 0.0042, 1, { h: 0.0014 }));
  for (const s of [-1, 1]) {
    add('body', BARE, shift(K.solid(rect(-0.052, 0.0648, coverEnd - 0.002, 0.0660, 0.0004), 0.0008, { b: 0 }), 0, 0, s * (hz + 0.0004)));
  }
  add('body', BARE, shift(K.solid(rect(x1 - 0.038, 0.0390, x1 - 0.012, 0.0445, 0.0008), 0.0008, { b: 0 }), 0, 0, -(hz + 0.0003)));
  if (stamped) {
    // Visible stamped selector detent notches ahead of the lever tip + AK-74M Warsaw Pact dovetail optic rail
    for (const ny of [0.0305, 0.0365, 0.0425]) add('body', BARE, shift(K.solid(rect(0.085, ny, 0.095, ny + 0.0016, 0.0004), 0.0008, { b: 0 }), 0, 0, hz + 0.0004));
    add('body', DARK, shift(K.solid(rect(-0.024, 0.0320, 0.068, 0.0490, 0.0018), 0.0042, { b: 0.0008, edge: 1.4 }), 0, 0, -(hz + 0.0022)));
    for (const rx of [-0.012, 0.022, 0.056]) add('body', BARE, K.pin(rx, 0.0405, hz + 0.0042, 0.0028, -1, { dome: true, h: 0.0012, segs: 10 }));
  }
  // Rear sight block, leaf with its slider
  add('body', PARK, K.solid([[coverEnd - 0.002, 0.0600], [x1 + 0.012, 0.0600], [x1 + 0.012, 0.0800, 0.002], [x1 + 0.002, 0.0905, 0.004], [coverEnd + 0.004, 0.0920, 0.003], [coverEnd - 0.002, 0.0880, 0.002]], 0.0270, { b: 0.0022 }));
  add('body', DARK, K.solid([[coverEnd + 0.002, 0.0925], [x1 + 0.004, 0.0905], [x1 + 0.004, 0.0932], [coverEnd + 0.002, 0.0965, 0.001]], 0.0120, { b: 0.0008 }));
  add('body', BARE, K.solid(rect(coverEnd + 0.014, 0.0905, coverEnd + 0.022, 0.0965, 0.001), 0.0170, { b: 0.0010 }));
  add('body', PARK, K.solidX([[-0.0070, 0.0930], [0.0070, 0.0930], [0.0070, 0.1010, 0.001], [0.0016, 0.1010], [0.0016, 0.0975], [-0.0016, 0.0975], [-0.0016, 0.1010], [-0.0070, 0.1010, 0.001]], coverEnd + 0.0005, coverEnd + 0.0035, { b: 0.0006 }));
  trigger(K, add, 0.084, 0.006, 0.001);
}

// Front sight: gas-tube-high tower, protective ears joined over the post.
function hoodedSight(K, add, x, r) {
  add('body', PARK, K.turn([[x - 0.015, r], [x - 0.015, r + 0.0042], [x + 0.015, r + 0.0042], [x + 0.015, r]], BORE, 0, { segs: 22 }));
  add('body', PARK, K.solid([[x - 0.011, 0.0580], [x + 0.011, 0.0580], [x + 0.0065, 0.0830, 0.003], [x - 0.0065, 0.0830, 0.003]], 0.0130, { b: 0.0018 }));
  const ear = [[0.0058, 0.0800], [0.0096, 0.0860, 0.003], [0.0098, 0.0985, 0.004], [0.0062, 0.1060, 0.002]];
  add('body', PARK, K.solidX([...ear, [0.0040, 0.1045], [0.0068, 0.0965, 0.003], [0.0064, 0.0885, 0.003], [-0.0064, 0.0885, 0.003], [-0.0068, 0.0965, 0.003], [-0.0040, 0.1045], ...ear.map((p) => [-p[0], ...p.slice(1)]).reverse()], x - 0.0060, x + 0.0060, { b: 0.0010 }));
  add('body', BARE, K.turn([[0, 0.0020], [0.0150, 0.0017], [0.0150, 0]], 0, 0, { segs: 10 }).rotateZ(PI / 2).translate(x, 0.0850, 0));
}

function ak74(K, add) {
  kalashReceiver(K, add, 0.190, 0.146, true);
  akBolt(K, add, 'bolt');
  add('body', BAKE, K.loft([[-0.0085, 0.006, 0.0190, 0.0130, 3.2], [-0.0085, -0.012, 0.0165, 0.0135, 2.8], [-0.0095, -0.036, 0.0175, 0.0145, 2.6], [-0.0150, -0.066, 0.0180, 0.0150, 2.6], [-0.0205, -0.090, 0.0180, 0.0148, 3.0]], { round: 0.0030, sub: 4 }));
  // Laminated furniture: lower handguard with palm swell, upper cover on the gas tube, steel caps
  add('body', WOOD_LAM, K.loft([[0.196, 0.0385, 0.0170, 0.0180, 3.4], [0.222, 0.0378, 0.0183, 0.0212, 3.0], [0.262, 0.0372, 0.0190, 0.0238, 2.7], [0.306, 0.0375, 0.0186, 0.0232, 2.7], [0.346, 0.0385, 0.0172, 0.0192, 3.2]], { round: 0.0016, sub: 4, segs: 28 }));
  for (const s of [-1, 1]) add('body', [0x4b2411, 0.55, 0.02, MID_WOOD, 2.6], K.loft([[0.226, 0.0475, 0.0024, 0.0030], [0.270, 0.0478, 0.0026, 0.0030], [0.322, 0.0475, 0.0024, 0.0030]], { z: s * 0.0208, round: 0.002, sub: 3, segs: 10 })); // finger groove
  add('body', WOOD_LAM, K.loft([[0.206, 0.0705, 0.0118, 0.0160, 2.8], [0.260, 0.0708, 0.0124, 0.0168, 2.6], [0.338, 0.0705, 0.0118, 0.0158, 2.8]], { round: 0.0018, sub: 3, segs: 24 }));
  add('body', PARK, K.solidX(mirrorZ([[0.0130, 0.0190], [0.0206, 0.0270, 0.004], [0.0206, 0.0520, 0.005], [0.0168, 0.0720, 0.005], [0.0070, 0.0825, 0.003]]), 0.3445, 0.3560, { b: 0.0016 }));
  add('body', PARK, K.turn([[0.198, 0.0132], [0.207, 0.0136], [0.207, 0.0100]], 0.0705, 0, { segs: 22 }));
  // Gas tube with its knurled ring, 90 degree gas block, barrel, cleaning rod
  add('body', PARK, K.turn([[0.352, 0.0092], [0.386, 0.0092], [0.386, 0.0104], [0.394, 0.0104], [0.394, 0.0092], [0.400, 0.0092]], 0.0705, 0, { segs: 20 }));
  add('body', PARK, K.turn([[0.394, 0.0112], [0.394, 0.0150], [0.426, 0.0150], [0.426, 0.0112]], BORE, 0, { segs: 24 }));
  add('body', PARK, K.solid([[0.396, 0.0560], [0.424, 0.0560], [0.421, 0.0765, 0.004], [0.412, 0.0815, 0.003], [0.396, 0.0815, 0.002]], 0.0205, { b: 0.0026 }));
  add('body', ANOD, K.turn([[0.340, 0.0116], [0.394, 0.0112], [0.512, 0.0108]], BORE));
  add('body', BARE, K.turn([[0.350, 0.0027], [0.500, 0.0027], [0.502, 0.0036], [0.508, 0.0036], [0.509, 0]], 0.0350, 0, { segs: 10 }));
  add('body', PARK, K.solid(rect(0.399, 0.0325, 0.4085, 0.0440, 0.002), 0.0090, { b: 0.0010 }));
  hoodedSight(K, add, 0.480, 0.0108);
  add('body', PARK, K.solid(rect(0.4690, 0.0325, 0.4830, 0.0420, 0.002), 0.0090, { b: 0.0012 }));
  // AK-74 brake: threaded collar, waist, front chamber cut open on both sides
  const cut = [];
  for (const s of [0, PI]) {
    cut.push(K.solidX([[-0.0062, 0.0092], [0.0062, 0.0092], [0.0072, 0.0148, 0.001], [-0.0072, 0.0148, 0.001]], 0.5340, 0.5660, { b: 0.0012 }).rotateX(s));
  }
  for (const g of cut) add('body', PARK, shift(g, 0, BORE, 0));
  add('body', PARK, K.turn([[0.502, 0.0108], [0.502, 0.0142], [0.519, 0.0142], [0.522, 0.0122], [0.5265, 0.0122], [0.5295, 0.0160], [0.5350, 0.0160], [0.5350, 0.0070]], BORE));
  add('body', PARK, K.turn([[0.5455, 0.0070], [0.5455, 0.0160], [0.5510, 0.0160], [0.5510, 0.0070]], BORE));
  add('body', PARK, K.turn([[0.5650, 0.0070], [0.5650, 0.0160], [0.5770, 0.0160], [0.5800, 0.0140], [0.5800, 0.0072], [0.5760, 0.0066]], BORE));
  add('body', VOID, K.turn([[0.5340, 0.0086], [0.5660, 0.0086]], BORE, 0, { segs: 14 }));
  add('body', VOID, K.disc(0.0068, 0.5785, BORE));
  longGunMag(K, add, 1, true);
  // Side-folding triangle stock: hinge knuckle, pressed frame with its channel, curved butt plate, sling loop
  add('body', PARK, K.solid([[-0.081, 0.0170, 0.003], [-0.056, 0.0140, 0.002], [-0.056, 0.0640, 0.002], [-0.081, 0.0640, 0.004]], 0.0290, { b: 0.0026 }));
  add('body', BARE, K.pin(-0.069, 0.0520, 0.0145, 0.0060, -1, { h: 0.0034 }));
  add('body', PARK, K.solid([
    [-0.076, 0.0610, 0.002], [-0.262, 0.0655, 0.004], [-0.268, 0.0540, 0.003], [-0.268, -0.0480, 0.004], [-0.256, -0.0530, 0.006], [-0.076, 0.0200, 0.002],
  ], 0.0150, { b: 0.0034, edge: 1.35, holes: [[[-0.096, 0.0425, 0.004], [-0.250, 0.0475, 0.006], [-0.250, -0.0300, 0.008], [-0.096, 0.0310, 0.004]]] }));
  for (const s of [-1, 1]) add('body', DARK, shift(K.solid([[-0.090, 0.0545, 0.002], [-0.250, 0.0585, 0.002], [-0.250, 0.0545, 0.002], [-0.090, 0.0505, 0.002]], 0.0010, { b: 0.0004 }), 0, 0, s * 0.0073));
  add('body', PARK, K.loft([[-0.2690, 0.0650, 0.0040, 0.0150, 3.2], [-0.2700, 0.0300, 0.0036, 0.0155, 3.2], [-0.2680, -0.0050, 0.0036, 0.0155, 3.2], [-0.2700, -0.0520, 0.0040, 0.0150, 3.2]], { round: 0.0030, sub: 4 }));
  for (let k = 0; k < 6; k++) add('body', DARK, K.solidX(rect(-0.0130, -0.0010, 0.0130, 0.0010), -0.2748, -0.2715, { b: 0.0005 }).translate(0, -0.036 + k * 0.0170, 0));
}

function dragunov(K, add) {
  kalashReceiver(K, add, 0.206, 0.160, false);
  akBolt(K, add, 'body');
  // Skeleton stock cut from one walnut plank: grip, thumbhole, lower arm; leather cheek pad; steel butt plate
  add('body', WOOD, K.solid([
    [0.0120, 0.0045, 0.003], [0.0070, -0.0300, 0.012], [0.0080, -0.0500, 0.012], [-0.0030, -0.0960, 0.007], [-0.0380, -0.0920, 0.007], [-0.0360, -0.0600, 0.012], [-0.120, -0.0520, 0.030], [-0.240, -0.0700, 0.020],
    [-0.262, -0.0670, 0.003], [-0.262, 0.0520, 0.003], [-0.100, 0.0620, 0.010], [-0.0540, 0.0600], [-0.0540, 0.0045],
  ], 0.0320, { b: 0.0062, edge: 1.04, holes: [[[-0.0740, -0.0100, 0.010], [-0.0820, 0.0290, 0.010], [-0.226, 0.0250, 0.012], [-0.226, -0.0420, 0.012], [-0.124, -0.0260, 0.030], [-0.0720, -0.0340, 0.008]]] }));
  add('body', HIDE, K.loft([[-0.112, 0.0640, 0.0100, 0.0170, 2.6], [-0.140, 0.0665, 0.0125, 0.0185, 2.6], [-0.200, 0.0640, 0.0120, 0.0182, 2.6], [-0.226, 0.0600, 0.0090, 0.0165, 2.6]], { round: 0.005, sub: 3 }));
  for (const x of [-0.136, -0.200]) add('body', PARK, K.solidX(mirrorZ([[0.0176, 0.0470], [0.0190, 0.0600, 0.003], [0.0186, 0.0740, 0.006], [0.0070, 0.0790, 0.003]]), x - 0.0030, x + 0.0030, { b: 0.0008 }));
  add('body', PARK, K.solid([[-0.2600, 0.0550, 0.002], [-0.2720, 0.0510, 0.004], [-0.2740, -0.0100], [-0.2720, -0.0660, 0.004], [-0.2600, -0.0700, 0.002]], 0.0330, { b: 0.0026 }));
  // Two-piece vented handguard between steel caps
  const shell = [[0.0118, 0.0225, 0.003], [0.0214, 0.0330, 0.006], [0.0226, 0.0540, 0.008], [0.0180, 0.0715, 0.007], [0.0066, 0.0785, 0.003]];
  add('body', WOOD, K.solidX(mirrorZ(shell), 0.216, 0.452, { b: 0.0036, edge: 1.06 }));
  const cap = mirrorZ(shell.map(([z, y, r]) => [z + 0.0012, y < 0.03 ? y - 0.0012 : y > 0.075 ? y + 0.0014 : y, r]));
  for (const fx of [0.2070, 0.4490]) add('body', PARK, K.solidX(cap, fx, fx + 0.0115, { b: 0.0016 }));
  for (const s of [-1, 1]) for (const sx of [0.258, 0.300, 0.342, 0.384]) {
    add('body', VOID, shift(K.solid(rect(sx - 0.0150, -0.0032, sx + 0.0150, 0.0032, 0.0031), 0.0016, { b: 0 }).rotateX(-s * 0.21), 0, 0.0625, s * 0.0207));
    add('body', VOID, shift(K.solid(rect(sx - 0.0150, -0.0032, sx + 0.0150, 0.0032, 0.0031), 0.0016, { b: 0 }).rotateX(s * 0.06), 0, 0.0455, s * 0.0219));
  }
  add('body', PARK, K.solid([[0.458, 0.0380, 0.003], [0.502, 0.0380, 0.004], [0.502, 0.0640, 0.004], [0.490, 0.0800, 0.004], [0.458, 0.0800, 0.002]], 0.0225, { b: 0.0030 }));
  add('body', ANOD, K.turn([[0.455, 0.0116], [0.540, 0.0110], [0.690, 0.0106]], BORE));
  hoodedSight(K, add, 0.658, 0.0106);
  add('body', PARK, K.solid(rect(0.6480, 0.0370, 0.6640, 0.0480, 0.003), 0.0080, { b: 0.0014, holes: [circle(0.656, 0.0412, 0.0020, 8)] }));
  // Long flash hider with five open slots
  add('body', PARK, K.turn([[0.684, 0.0106], [0.684, 0.0136], [0.704, 0.0136], [0.708, 0.0120], [0.7125, 0.0120], [0.7125, 0.0060]], BORE));
  for (let k = 0; k < 5; k++) add('body', PARK, K.solidX([[-0.0046, 0.0074], [0.0046, 0.0074], [0.0054, 0.0118, 0.001], [-0.0054, 0.0118, 0.001]], 0.7110, 0.7800, { b: 0.0010 }).rotateX((k / 5) * 2 * PI).translate(0, BORE, 0));
  add('body', PARK, K.turn([[0.7780, 0.0066], [0.7780, 0.0126], [0.7960, 0.0130], [0.8000, 0.0112], [0.8000, 0.0068], [0.7950, 0.0062]], BORE));
  add('body', VOID, K.turn([[0.7110, 0.0070], [0.7800, 0.0070]], BORE, 0, { segs: 14 }));
  add('body', VOID, K.disc(0.0064, 0.7970, BORE));
  // PSO-1 on its left-side bracket: eyecup, prism housing, turrets, battery cap, sunshade
  const sy = 0.1300;
  const sz = -0.0100;
  add('body', ANOD, shift(K.solid([[-0.010, 0.0300, 0.002], [0.078, 0.0300, 0.002], [0.074, 0.0470, 0.002], [-0.006, 0.0470, 0.002]], 0.0050, { b: 0.0012 }), 0, 0, -0.0195));
  add('body', PSO, shift(K.solid([[-0.004, 0.0290, 0.003], [0.070, 0.0290, 0.003], [0.062, 0.0820, 0.010], [0.050, 0.1160, 0.004], [0.010, 0.1160, 0.004], [0.004, 0.0820, 0.010]], 0.0080, { b: 0.0020, holes: [[[0.018, 0.0620, 0.005], [0.048, 0.0620, 0.005], [0.043, 0.0920, 0.005], [0.022, 0.0920, 0.005]]] }), 0, 0, -0.0238));
  add('body', PARK, shift(K.solid([[0.006, 0.0350, 0.003], [0.044, 0.0370, 0.003], [0.044, 0.0425, 0.003], [0.006, 0.0445, 0.003]], 0.0040, { b: 0.0014 }), 0, 0, -0.0292));
  add('body', RUBB, K.turn([[-0.092, 0.0170], [-0.106, 0.0180], [-0.106, 0.0216], [-0.100, 0.0226], [-0.092, 0.0202], [-0.086, 0.0212], [-0.080, 0.0190], [-0.074, 0.0198], [-0.066, 0.0164], [-0.062, 0.0150]], sy, sz, { segs: 28, edge: 1.15 }));
  add('body', PSO, K.turn([[-0.072, 0.0156], [-0.028, 0.0156], [-0.022, 0.0200], [-0.018, 0.0206], [0.052, 0.0206], [0.060, 0.0172], [0.064, 0.0150], [0.118, 0.0150], [0.128, 0.0184], [0.132, 0.0190], [0.176, 0.0190], [0.177, 0.0182], [0.179, 0.0182], [0.180, 0.0192], [0.206, 0.0192], [0.206, 0.0168], [0.198, 0.0166]], sy, sz, { segs: 32 }));
  const knob = [[-0.004, 0.0120], [0.004, 0.0120], [0.004, 0.0138], [0.013, 0.0138], [0.015, 0.0126], [0.015, 0]];
  add('body', PSO, K.turn(knob, 0, 0, { segs: 24 }).rotateZ(PI / 2).translate(0.018, sy + 0.0200, sz));
  add('body', DARK, K.turn(knob, 0, 0, { segs: 24 }).rotateY(-PI / 2).translate(0.018, sy, sz + 0.0200));
  add('body', PSO, K.turn([[0, 0.0088], [0.022, 0.0088], [0.024, 0.0076], [0.024, 0]], 0, 0, { segs: 18 }).rotateZ(-PI / 2).translate(0.040, sy - 0.0160, sz));
  add('body', LENS_AMBER, K.disc(0.0167, 0.1990, sy, sz, 1, { segs: 32, bulge: 0.0018 }), 0.05);
  add('body', LENS, K.disc(0.0175, -0.1010, sy, sz, -1, { segs: 28, bulge: 0.0014 }), 0.05);
  longGunMag(K, add, 2, true);
}

// ---------------- Remington 870

function shotgun(K, add, blue) {
  const furn = blue ? POLY : WOOD;
  const tubeY = 0.0225;
  // Receiver: rounded back sloping into the stock, flat belly
  add('body', PARK, K.solid([
    [-0.046, 0.0120, 0.002], [-0.046, 0.0520, 0.006], [-0.034, 0.0700, 0.012], [-0.018, 0.0755, 0.010], [0.148, 0.0755, 0.004], [0.155, 0.0680, 0.004], [0.155, 0.0100, 0.003], [0.118, 0.0060, 0.004], [-0.030, 0.0060, 0.004],
  ], 0.0375, { b: 0.0092, edge: 1.12 }));
  add('body', blue ? POLY : ANOD, K.solid([[-0.034, 0.0080], [0.098, 0.0080], [0.092, -0.0020, 0.003], [-0.030, -0.0020, 0.003]], 0.0250, { b: 0.0016 }));
  add('body', BARE, K.solid(rect(0.100, 0.0042, 0.150, 0.0080, 0.001), 0.0200, { b: 0.0010 })); // shell lifter
  // Ejection port (right): cut edge, dark inside, bright bolt with its extractor, milled left rollmark + wear strips
  const hz = 0.01875;
  add('body', PARK, shift(K.solid(rect(0.036, 0.0360, 0.122, 0.0670, 0.008), 0.0014, { b: 0.0006, edge: 1.7, holes: [rect(0.0385, 0.0385, 0.1195, 0.0645, 0.007)] }), 0, 0, hz + 0.0002));
  add('body', VOID, shift(K.solid(rect(0.037, 0.0370, 0.121, 0.0660, 0.007), 0.0008, { b: 0 }), 0, 0, hz));
  add('body', BARE, K.turn([[0.041, 0], [0.041, 0.0118], [0.096, 0.0118], [0.098, 0.0106], [0.104, 0.0106], [0.104, 0]], 0.0520, hz - 0.0085, { segs: 24 }));
  add('body', DARK, shift(K.solid(rect(0.066, 0.0495, 0.099, 0.0535, 0.001), 0.0020, { b: 0.0005 }), 0, 0, hz + 0.0028));
  for (const s of [-1, 1]) for (const [x, y] of [[-0.006, 0.0165], [0.088, 0.0165]]) add('body', BARE, K.pin(x, y, hz, 0.0034, s, { h: 0.0010 }));
  trigger(K, add, 0.084, 0.0, -0.001);
  add('body', BARE, K.pin(0.0100, 0.0025, 0.0125, 0.0036, 1, { h: 0.0030 })); // cross-bolt safety
  // Barrel with its ring to the magazine tube, crowned muzzle
  add('body', ANOD, K.turn([[0.150, 0.0162], [0.180, 0.0156], [0.206, 0.0142], [0.596, 0.0139], [0.596, 0.0158], [0.616, 0.0158], [0.620, 0.0140], [0.620, 0.0102], [0.612, 0.0098]], BORE, 0, { segs: 32 }));
  add('body', VOID, K.disc(0.0100, 0.6130, BORE));
  // Perforated heat shield: curved plate with real holes in three rows
  shield(K, add, blue ? PARK : ANOD);
  add('body', PARK, K.turn([[0.150, 0.0126], [0.500, 0.0126]], tubeY, 0, { segs: 26 }));
  add('body', ANOD, K.turn([[0.488, 0.0126], [0.490, 0.0150], [0.500, 0.0150], [0.501, 0.0142], [0.503, 0.0142], [0.504, 0.0150], [0.514, 0.0150], [0.522, 0.0112], [0.5235, 0]], tubeY, 0, { segs: 26 }));
  add('body', PARK, K.solidX(mirrorZ([[0.0080, 0.0060, 0.004], [0.0158, 0.0130, 0.005], [0.0158, 0.0300, 0.004], [0.0130, 0.0375, 0.003], [0.0162, 0.0460, 0.004], [0.0162, 0.0590, 0.006], [0.0080, 0.0685, 0.004]]), 0.4680, 0.4840, { b: 0.0016 }));
  add('body', BARE, K.pin(0.4760, 0.0375, 0.0132, 0.0036, 1, { h: 0.0028 }));
  // Fore-end on the tube, flattened so its top clears the barrel
  const n = blue ? 7 : 9;
  const x0 = 0.2100;
  const len = 0.1560;
  const st = [];
  const step = (len - 0.020) / n;
  for (let i = 0; i < n; i++) {
    const a = x0 + 0.010 + i * step;
    const swell = 1 + 0.05 * Math.sin((PI * (i + 0.5)) / n);
    for (const [t, r] of [[0.06, 1], [0.52, 1], [0.64, 0.90], [0.92, 0.90]]) st.push([a + step * t, 0.0209, 0.0162 * r * swell, 0.0232 * r * swell, 2.5]);
  }
  add('mag', furn, K.loft([[x0, 0.0209, 0.0150, 0.0210, 2.5], [x0 + 0.008, 0.0209, 0.0160, 0.0227, 2.5], ...st, [x0 + len - 0.004, 0.0209, 0.0158, 0.0223, 2.5], [x0 + len, 0.0209, 0.0148, 0.0208, 2.5]], { sub: 1, round: 0.0016, segs: 30 }));
  if (blue) {
    add('body', POLY, K.solid([
      [0.0120, 0.0080, 0.002], [0.0090, -0.0200, 0.014], [0.0100, -0.0480, 0.012], [0.0000, -0.0960, 0.008], [-0.0390, -0.0900, 0.008], [-0.0350, -0.0480, 0.014], [-0.0560, -0.0160, 0.018],
      [-0.1500, -0.0220, 0.030], [-0.2400, -0.0550, 0.016], [-0.2590, -0.0560, 0.002], [-0.2590, 0.0580, 0.002], [-0.1200, 0.0600, 0.020], [-0.0740, 0.0500, 0.016], [-0.0440, 0.0620, 0.003], [-0.0440, 0.0080, 0.002],
    ], 0.0340, { b: 0.0085, edge: 1.06 }));
    for (const s of [-1, 1]) add('body', DARK, shift(K.solid([[-0.236, -0.0300, 0.006], [-0.236, 0.0380, 0.006], [-0.150, 0.0400, 0.008], [-0.128, 0.0000, 0.010]], 0.0010, { b: 0.0004 }), 0, 0, s * 0.0167));
  } else {
    add('body', WOOD, K.loft([[-0.040, 0.0330, 0.0250, 0.0165, 3.2], [-0.062, 0.0240, 0.0215, 0.0160, 2.6], [-0.092, 0.0150, 0.0225, 0.0165, 2.5], [-0.140, 0.0040, 0.0330, 0.0185, 2.5], [-0.205, -0.0120, 0.0450, 0.0195, 2.6], [-0.246, -0.0180, 0.0520, 0.0195, 2.8], [-0.2595, -0.0180, 0.0535, 0.0195, 2.8]], { round: 0.0010, sub: 5, segs: 30 }));
    add('body', WOOD, K.loft([[-0.0240, 0.0060, 0.0250, 0.0140, 2.8], [-0.0160, -0.0280, 0.0200, 0.0150, 2.6], [-0.0160, -0.0560, 0.0190, 0.0155, 2.6], [-0.0240, -0.0860, 0.0185, 0.0150, 2.8]], { round: 0.005, sub: 4, segs: 26 }));
  }
  add('body', RUBB, K.solid(blue
    ? [[-0.2570, 0.0605, 0.002], [-0.2700, 0.0575, 0.005], [-0.2750, 0.0000], [-0.2720, -0.0550, 0.005], [-0.2570, -0.0590, 0.002]]
    : [[-0.2590, 0.0370, 0.002], [-0.2710, 0.0330, 0.005], [-0.2750, -0.0200], [-0.2720, -0.0690, 0.005], [-0.2590, -0.0730, 0.002]], 0.0380, { b: 0.0045, edge: 1.1 }));
  // Shell carrier on the left: back plate, loops, five shells with crimped mouths and brass heads
  add('body', ANOD, shift(K.solid(rect(-0.002, 0.0270, 0.126, 0.0630, 0.003), 0.0036, { b: 0.0012 }), 0, 0, -0.0205));
  for (let k = 0; k < 5; k++) {
    const sx = 0.0120 + k * 0.0250;
    add('body', SHELL, K.turn([[0.0290, 0.0091], [0.0660, 0.0091], [0.0690, 0.0084], [0.0690, 0.0060], [0.0675, 0]], 0, 0, { segs: 20, edge: 1.2 }).rotateZ(PI / 2).translate(sx, 0, -0.0318));
    add('body', BRASS, K.turn([[0.0140, 0], [0.0140, 0.0102], [0.0158, 0.0102], [0.0158, 0.0094], [0.0295, 0.0094], [0.0295, 0.0088]], 0, 0, { segs: 20, edge: 1.2 }).rotateZ(PI / 2).translate(sx, 0, -0.0318));
    add('body', RUBB, K.turn([[0.0360, 0.0090], [0.0360, 0.0104], [0.0520, 0.0104], [0.0520, 0.0090]], 0, 0, { segs: 20, edge: 1.2 }).rotateZ(PI / 2).translate(sx, 0, -0.0318));
  }
  if (blue) {
    add('body', ANOD, K.rail(-0.018, 0.140, 0.0745));
    // Micro red dot, blade front sight, light clamped to the tube
    add('body', DARK, K.solid([[0.030, 0.0840], [0.078, 0.0840], [0.078, 0.0950, 0.002], [0.030, 0.0980, 0.003]], 0.0260, { b: 0.0022 }));
    add('body', DARK, K.solidX(mirrorZ([[0.0160, 0.0935], [0.0165, 0.1150, 0.005], [0.0110, 0.1235, 0.005]]), 0.0500, 0.0780, { b: 0.0014, holes: [mirrorZ([[0.0128, 0.0975, 0.003], [0.0128, 0.1140, 0.004], [0.0085, 0.1198, 0.004]])] }));
    add('body', LENS, K.solidX(mirrorZ([[0.0130, 0.0970], [0.0130, 0.1145], [0.0085, 0.1200]]), 0.0690, 0.0708, { b: 0 }), 0.05);
    add('body', DARK, K.pin(0.0400, 0.0905, 0.0128, 0.0052, 1, { h: 0.0040 }));
    add('body', PARK, K.solid([[0.5700, 0.0640], [0.5980, 0.0640], [0.5950, 0.0860, 0.002], [0.5880, 0.0880, 0.001]], 0.0090, { b: 0.0014 }));
    weaponLight(K, add, 0.4350, 0.0230, 0.0310);
  } else {
    // Anti-glare milled top ribs along classic 870 receiver crest (unrailed variant)
    for (const rz of [-0.0065, 0, 0.0065]) add('body', DARK, shift(K.solid(rect(-0.006, 0.0752, 0.142, 0.0768, 0.0004), 0.0024, { b: 0.0003 }), 0, 0, rz));
    add('body', PARK, K.solid([[0.5580, 0.0645], [0.5980, 0.0645], [0.5980, 0.0725, 0.001], [0.5880, 0.0740, 0.002]], 0.0085, { b: 0.0012 }));
    add('body', BRASS, K.turn([[0, 0], [0.0008, 0.0034], [0.0034, 0.0050], [0.0066, 0.0050], [0.0094, 0.0034], [0.0102, 0]], 0, 0, { segs: 16, edge: 1 }).translate(0.5860, 0.0775, 0), 0.05);
  }
}

// Curved plate bent from a flat, punched one.
function shield(K, add, fin) {
  const r = 0.0195;
  const strips = 13;
  const w = 0.0062; // the plate wraps strips * w / r = 4.1 radians over the top of the barrel
  for (let i = 0; i < strips; i++) {
    const holes = [];
    if (i % 2) for (let k = 0; k < 9; k++) {
      const cx = 0.2285 + k * 0.0265 + (i % 4 === 1 ? 0.0085 : 0);
      holes.push(rect(cx - 0.0088, -0.0026, cx + 0.0088, 0.0026, 0.0025));
    }
    // each strip is flat; together they bend around the barrel
    const g = K.solid(rect(0.2150, -w / 2, 0.4650, w / 2), 0.0020, { b: 0, holes, back: !i || i === strips - 1 });
    add('body', fin, g.translate(0, 0, Math.sqrt(r * r - w * w / 4) - 0.0010).rotateX(-PI / 2 - ((i - (strips - 1) / 2) * w) / r).translate(0, BORE, 0));
  }
  add('body', VOID, K.turn([[0.2170, 0.0168], [0.4630, 0.0168]], BORE, 0, { segs: 24 }));
  for (const x of [0.2160, 0.4570]) add('body', fin, K.turn([[x, 0.0140], [x, 0.0205], [x + 0.0070, 0.0205], [x + 0.0070, 0.0140]], BORE, 0, { segs: 28 }));
}

// ---------------- Sidearms (authored at muzzle x = 0.200, scaled per pistol via SIDEARM_SCALE_BY_TEAM)

function glock(K, add) {
  add('slide', ANOD, K.solidX(mirrorZ([[0.0195, 0.0330], [0.0195, 0.0640, 0.004], [0.0140, 0.0740, 0.003]]), -0.0420, 0.1960, { b: 0.0026 }));
  // Keep port steel and its dark backing on 'body': slide is solid and travels past port length on lock-open/slingshot.
  add('body', VOID, shift(K.solid(rect(0.0500, 0.0530, 0.0920, 0.0700, 0.003), 0.0012, { b: 0 }), 0, 0, 0.0192));
  add('body', BARE, shift(K.solid(rect(0.0520, 0.0550, 0.0900, 0.0690, 0.002), 0.0016, { b: 0.0006 }), 0, 0, 0.0194));
  for (const s of [-1, 1]) for (let k = 0; k < 7; k++) add('slide', DARK, shift(K.solid(rect(-0.0360 + k * 0.0060, 0.0370, -0.0335 + k * 0.0060, 0.0650, 0.001), 0.0016, { b: 0.0006, edge: 1.4 }), 0, 0, s * 0.0193));
  add('slide', DARK, K.solid([[0.1780, 0.0730], [0.1900, 0.0730], [0.1890, 0.0815, 0.001], [0.1800, 0.0815, 0.001]], 0.0080, { b: 0.0010 }));
  add('slide', DARK, K.solidX([[-0.0120, 0.0730], [0.0120, 0.0730], [0.0105, 0.0830, 0.001], [0.0030, 0.0830], [0.0030, 0.0785], [-0.0030, 0.0785], [-0.0030, 0.0830], [-0.0105, 0.0830, 0.001]], -0.0340, -0.0240, { b: 0.0010 }));
  for (const [x, y, z] of [[0.1798, 0.0790, 0], [-0.0342, 0.0800, 0.0068], [-0.0342, 0.0800, -0.0068]]) add('slide', [0xa8e6bd, 0.3, 0.1, MID_OPTIC, 1], K.disc(0.0016, x, y, z, -1, { segs: 8 }), 0.08);
  add('body', BARE, K.turn([[0.1700, 0.0105], [0.1990, 0.0105], [0.2000, 0.0095], [0.2000, 0.0068], [0.1940, 0.0064]], 0.0540, 0, { segs: 22 }));
  add('body', VOID, K.disc(0.0066, 0.1950, 0.0540));
  // Frame: dust cover with an accessory slot, beavertail, stippled grip, undercut guard
  add('body', POLY, K.solid([[-0.0460, 0.0350, 0.004], [-0.0300, 0.0300, 0.006], [-0.0300, 0.0120, 0.004], [0.0140, 0.0120], [0.0180, 0.0235, 0.003], [0.0740, 0.0235, 0.004], [0.0830, 0.0170, 0.004], [0.1880, 0.0170, 0.004], [0.1880, 0.0350, 0.001]], 0.0355, { b: 0.0035, edge: 1.2 }));
  add('body', VOID, K.solid(rect(0.1000, 0.0205, 0.1060, 0.0250), 0.0362, { b: 0 }));
  add('body', POLY, K.loft([[-0.0150, 0.0220, 0.0295, 0.0200, 3.4], [-0.0140, 0.0020, 0.0285, 0.0212, 3.2], [-0.0190, -0.0300, 0.0295, 0.0220, 3.2], [-0.0245, -0.0600, 0.0305, 0.0224, 3.2], [-0.0285, -0.0880, 0.0310, 0.0222, 3.4]], { round: 0.0020, sub: 4 }));
  for (const s of [-1, 1]) add('body', DARK, shift(K.solid([[-0.0370, 0.0000, 0.004], [0.0060, 0.0000, 0.004], [-0.0060, -0.0740, 0.004], [-0.0480, -0.0740, 0.004]], 0.0020, { b: 0.0009, edge: 1.2 }), 0, 0, s * 0.0216));
  add('body', POLY, K.solid([[0.0130, 0.0265], [0.0800, 0.0265, 0.004], [0.0800, -0.0150, 0.006], [0.0680, -0.0220, 0.006], [0.0100, -0.0220, 0.004]], 0.0150, { b: 0.0024, edge: 1.2, holes: [[[0.0200, 0.0225, 0.004], [0.0720, 0.0225, 0.006], [0.0720, -0.0110, 0.006], [0.0640, -0.0165, 0.005], [0.0180, -0.0165, 0.005]]] }));
  add('body', PARK, K.solid([[0.0380, 0.0245], [0.0500, 0.0245], [0.0450, 0.0040], [0.0500, -0.0090, 0.001], [0.0430, -0.0100, 0.001], [0.0390, 0.0040]], 0.0080, { b: 0.0016 }));
  add('body', PARK, shift(K.solid(rect(0.0300, 0.0290, 0.0520, 0.0340, 0.001), 0.0020, { b: 0.0006 }), 0, 0, -0.0182));
  // Compact light under the dust cover
  add('body', DARK, K.solid([[0.1080, -0.0080, 0.004], [0.1660, -0.0080, 0.003], [0.1660, 0.0160, 0.002], [0.1080, 0.0160, 0.003]], 0.0300, { b: 0.0036 }));
  add('body', DARK, K.turn([[0.1640, 0.0125], [0.1680, 0.0136], [0.1840, 0.0136], [0.1840, 0.0112], [0.1810, 0.0106]], 0.0030, 0, { segs: 24 }));
  add('body', GLASS_LED, K.disc(0.0108, 0.1812, 0.0030, 0, 1, { segs: 24, bulge: 0.0010 }), 0.10);
  add('mag', DARK, shift(K.solid(rect(-0.0290, -0.0060, 0.0290, 0.0060, 0.002), 0.0385, { b: 0.0018 }).rotateZ(0.16), -0.0285, -0.0955, 0));
  add('magBody', PARK, K.solid([[-0.0260, 0.0100], [0.0060, 0.0100], [-0.0090, -0.0900], [-0.0420, -0.0850]], 0.0240, { b: 0.0020 }));
}

function makarov(K, add) {
  add('slide', DARK, K.solidX(mirrorZ([[0.0170, 0.0340], [0.0170, 0.0580, 0.006], [0.0100, 0.0690, 0.005]]), -0.0360, 0.1900, { b: 0.0040, edge: 1.7 }));
  add('slide', DARK, K.solid([[-0.0300, 0.0680], [0.1840, 0.0680], [0.1840, 0.0712, 0.001], [-0.0300, 0.0712, 0.001]], 0.0070, { b: 0.0008 }));
  // Keep port steel and its dark backing on 'body': slide is solid and travels past port length on lock-open/slingshot.
  add('body', VOID, shift(K.solid(rect(0.0480, 0.0480, 0.0880, 0.0640, 0.003), 0.0012, { b: 0 }), 0, 0, 0.0167));
  add('body', BARE, shift(K.solid(rect(0.0500, 0.0500, 0.0860, 0.0625, 0.002), 0.0016, { b: 0.0006 }), 0, 0, 0.0169));
  for (const s of [-1, 1]) for (let k = 0; k < 7; k++) add('slide', PARK, shift(K.solid(rect(-0.0310 + k * 0.0046, 0.0370, -0.0290 + k * 0.0046, 0.0580, 0.0008), 0.0014, { b: 0.0005, edge: 1.4 }), 0, 0, s * 0.0168));
  add('slide', PARK, shift(K.solid([[-0.0320, 0.0480, 0.004], [-0.0100, 0.0500, 0.003], [-0.0100, 0.0560, 0.003], [-0.0320, 0.0600, 0.004]], 0.0036, { b: 0.0012 }), 0, 0, -0.0180));
  add('slide', DARK, K.solid([[0.1690, 0.0700], [0.1830, 0.0700], [0.1810, 0.0775, 0.001], [0.1730, 0.0775, 0.002]], 0.0050, { b: 0.0010 }));
  add('slide', DARK, K.solidX([[-0.0085, 0.0700], [0.0085, 0.0700], [0.0075, 0.0780, 0.001], [0.0022, 0.0780], [0.0022, 0.0745], [-0.0022, 0.0745], [-0.0022, 0.0780], [-0.0075, 0.0780, 0.001]], -0.0290, -0.0210, { b: 0.0008 }));
  add('body', PARK, K.turn([[0.1700, 0.0100], [0.1990, 0.0100], [0.2000, 0.0090], [0.2000, 0.0062], [0.1940, 0.0058]], 0.0510, 0, { segs: 22 }));
  add('body', VOID, K.disc(0.0060, 0.1950, 0.0510));
  // Slim frame, one-piece plastic grip wrapped around the back, ring hammer, thin guard
  add('body', DARK, K.solid([[-0.0440, 0.0360, 0.005], [-0.0300, 0.0300, 0.004], [-0.0300, 0.0140, 0.003], [0.0140, 0.0140], [0.0170, 0.0235, 0.003], [0.0740, 0.0235, 0.006], [0.0900, 0.0290, 0.006], [0.1840, 0.0300, 0.004], [0.1840, 0.0370, 0.001]], 0.0270, { b: 0.0026 }));
  add('body', DARK, K.loft([[-0.0080, 0.0200, 0.0230, 0.0120, 4.0], [-0.0160, -0.0300, 0.0230, 0.0120, 4.0], [-0.0240, -0.0800, 0.0230, 0.0120, 4.0]], { round: 0.0010, sub: 2 }));
  add('body', [0x50250f, 0.40, 0.03, MID_POLYMER, 3], K.loft([[-0.0110, 0.0160, 0.0260, 0.0206, 3.0], [-0.0155, -0.0140, 0.0282, 0.0218, 2.8], [-0.0205, -0.0440, 0.0295, 0.0224, 2.8], [-0.0260, -0.0770, 0.0290, 0.0228, 3.0]], { round: 0.0030, sub: 4 }));
  for (const s of [-1, 1]) add('body', BARE, K.pin(-0.0205, -0.0420, 0.0222, 0.0052, s, { h: 0.0010 }));
  add('body', DARK, K.solid([[0.0130, 0.0260], [0.0740, 0.0260, 0.004], [0.0730, -0.0060, 0.010], [0.0560, -0.0200, 0.010], [0.0080, -0.0200, 0.004]], 0.0110, { b: 0.0018, holes: [[[0.0190, 0.0220, 0.004], [0.0680, 0.0220, 0.006], [0.0670, -0.0040, 0.010], [0.0540, -0.0150, 0.008], [0.0160, -0.0150, 0.005]]] }));
  add('body', PARK, K.solid([[0.0360, 0.0240], [0.0470, 0.0240], [0.0410, 0.0040], [0.0450, -0.0080, 0.001], [0.0390, -0.0090, 0.001], [0.0350, 0.0050]], 0.0070, { b: 0.0014 }));
  add('body', PARK, K.solid([[-0.0420, 0.0400, 0.002], [-0.0330, 0.0400, 0.002], [-0.0360, 0.0580, 0.002], [-0.0480, 0.0640, 0.005], [-0.0560, 0.0580, 0.005], [-0.0500, 0.0500, 0.004]], 0.0090, { b: 0.0016, holes: [circle(-0.0475, 0.0560, 0.0024, 8)] }));
  add('mag', DARK, shift(K.solid(rect(-0.0240, -0.0050, 0.0240, 0.0050, 0.002), 0.0300, { b: 0.0016 }).rotateZ(0.16), -0.0280, -0.0850, 0));
  add('magBody', PARK, K.solid([[-0.0240, 0.0100], [0.0040, 0.0100], [-0.0110, -0.0820], [-0.0390, -0.0780]], 0.0190, { b: 0.0016 }));
}

// ---------------- Assembly

const BUILDERS = { '0|0': (K, a) => shotgun(K, a, false), '1|0': (K, a) => shotgun(K, a, true), '0|1': ak74, '1|1': carbine, '0|2': dragunov, '1|2': marksman, '0|3': makarov, '1|3': glock };
const built = new Map();

function groups(w, team, lite) {
  const key = `${team}|${w}|${lite}`;
  if (built.has(key)) return built.get(key);
  const parts = [];
  BUILDERS[`${team}|${w}`](makeKit(lite), (group, fin, g, glow = 0) => parts.push({ group, g, fin, glow }));
  const s = w === 3 ? [SIDEARM_SCALE_BY_TEAM[team], SIDEARM_SCALE_YZ_BY_TEAM[team], SIDEARM_SCALE_YZ_BY_TEAM[team]] : [1, 1, LONG_GUN_WIDEN];
  for (const p of parts) p.g.scale(...s);
  shadeContacts(parts.filter((p) => p.group !== 'magBody'));
  const out = {};
  for (const name of new Set(parts.map((p) => p.group))) {
    out[name] = bake(parts.filter((p) => p.group === name).map(({ g, fin, glow }) => ({ g, hex: fin[0], rough: fin[1], metal: fin[2], matId: fin[3], uv: fin[4], glow, bone: 0, ao: 1 })), false);
  }
  built.set(key, out);
  return out;
}

/** Drops the modelled guns once every geometry has been taken from them. */
export const releaseGuns = () => built.clear();

/** One fresh geometry with the named part groups of a gun. w: 0 shotgun, 1 rifle, 2 marksman rifle, 3 pistol. */
export function buildGun(w, team, names, lite = false) {
  const all = groups(w, team, lite);
  const src = names.map((n) => all[n]).filter(Boolean);
  const out = new THREE.BufferGeometry();
  const verts = src.reduce((a, g) => a + g.attributes.position.count, 0);
  for (const [name, a] of Object.entries(src[0].attributes)) {
    const data = new Float32Array(verts * a.itemSize);
    let o = 0;
    for (const g of src) { data.set(g.attributes[name].array, o); o += g.attributes[name].array.length; }
    out.setAttribute(name, new THREE.BufferAttribute(data, a.itemSize));
  }
  const index = new (verts > 65535 ? Uint32Array : Uint16Array)(src.reduce((a, g) => a + g.index.count, 0));
  let io = 0;
  let base = 0;
  for (const g of src) {
    for (const i of g.index.array) index[io++] = base + i;
    base += g.attributes.position.count;
  }
  out.setIndex(new THREE.BufferAttribute(index, 1));
  out.computeBoundingSphere();
  return out;
}
