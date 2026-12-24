/**
 * The breachers' ballistic shields (DOM-free, imported by operators.js, ops_weapons.js and ops_gear.js).
 *
 * Blue carries a police entry shield: 59 x 119 cm of curved composite, 14 mm thick, with a 40 x 12 cm bolted
 * viewport, a light bar and a rubber edge. Red carries a home-made one: three welded steel panels with a barred
 * slit, a hand torch and spray paint. Real shields of this class measure 24 x 48 inches with a 4 x 16 inch viewport.
 *
 * Shield frame: +X to the front, +Y up, +Z to the carrier's right; about 1 unit per metre once the game has placed
 * it. The left hand holds the upright bar at (SH_HX, SH_HY, SH_HZ); the eyes are at PANE_Y.
 * Parts are drawn flat, then bent onto the shield: `u` runs sideways (to the right for someone facing the shield),
 * `v` is the height and `w` the distance in front of the face.
 */
import * as THREE from '../vendor/three.module.min.js';
import {
  MID_GUNMETAL, MID_STEEL, MID_POLYMER, MID_OPTIC, MID_RUBBER, MID_CORDURA, MID_KEVLAR, MID_TITANIUM, MID_PATCH, MID_CANVAS,
  SH_HX, SH_HY, SH_HZ, clamp, smooth01,
} from './ops_constants.js?v=4';
import { fbm, noise3 } from './ops_headgear.js?v=3';
import { makeKit, shadeContacts } from './ops_gunkit.js?v=2';

const PI = Math.PI;
export const PANE_Y = 0.445; // middle of both viewports, at the height of the carrier's eyes
export const HANDLE_R = 0.0165;
export const SLUNG_LENGTH = 0.76; // height of the shield on a breacher's back, body units

// Outline of each shield seen from above: flat for `flat` metres to each side, then curving with radius `bend` up to
// the angle `most`, then straight again. `x` is the front face in the middle.
export const SHIELDS = [
  { x: 0.590, flat: 0.186, bend: 0.030, most: 0.50, half: 0.340, lo: -0.505, hi: 0.605, t: 0.007, pane: [0.150, 0.056] },
  { x: 0.598, flat: 0, bend: 0.52, most: 9, half: 0.305, lo: -0.560, hi: 0.620, t: 0.014, pane: [0.200, 0.062] },
];

function bendTo(S, u, w) {
  const side = u < 0 ? -1 : 1;
  const s = Math.abs(u);
  const a = s <= S.flat ? 0 : Math.min((s - S.flat) / S.bend, S.most);
  const rest = s - S.flat - S.bend * a;
  const x = S.x - (a ? S.bend * (1 - Math.cos(a)) + rest * Math.sin(a) : 0);
  const z = a ? S.flat + S.bend * Math.sin(a) + rest * Math.cos(a) : s;
  return { x: x + w * Math.cos(a), z: -side * (z + w * Math.sin(a)), c: Math.cos(a), s: side * Math.sin(a) };
}

// Cuts a flat part along sorted lines u = `us[i]` and v = `vs[i]`, so that it can bend and carry painted wear
// without T-junctions between adjacent faces.
function slice(g, us, vs) {
  const posAttr = g.attributes.position;
  const pArr = posAttr.array;
  const checkLines = (axis, lines) => {
    if (!lines.length) return [];
    let gMin = Infinity, gMax = -Infinity;
    for (let i = axis; i < pArr.length; i += 3) {
      const v = pArr[i];
      if (v < gMin) gMin = v;
      if (v > gMax) gMax = v;
    }
    if (gMax - gMin < 1e-6 || gMin >= lines[lines.length - 1] - 1e-7 || gMax <= lines[0] + 1e-7) return [];
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      const x = lines[i];
      if (x > gMin + 1e-7 && x < gMax - 1e-7) out.push(x);
    }
    return out;
  };
  const activeU = checkLines(0, us);
  const activeV = checkLines(1, vs);
  if (!activeU.length && !activeV.length) {
    if (!g.attributes.color) {
      g.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(posAttr.count * 3).fill(1), 3));
    }
    return g;
  }
  const pos = Array.from(pArr);
  const nor = Array.from(g.attributes.normal.array);
  const col = g.attributes.color ? Array.from(g.attributes.color.array) : new Array(posAttr.count * 3).fill(1);
  let cells = [];
  for (let i = 0; i < g.index.count; i += 3) cells.push([g.index.getX(i), g.index.getX(i + 1), g.index.getX(i + 2)]);
  const run = (list, axis, lines) => {
    const nL = lines.length;
    if (!nL || !list.length) return list;
    const made = new Map();
    const out = [];
    for (let cIdx = 0; cIdx < list.length; cIdx++) {
      let cell = list[cIdx];
      let lo = Infinity, hi = -Infinity;
      for (let k = 0; k < cell.length; k++) {
        const v = pos[cell[k] * 3 + axis];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      const thrLo = lo + 1e-7, thrHi = hi - 1e-7;
      if (thrLo >= lines[nL - 1] || thrHi <= lines[0]) { out.push(cell); continue; }
      let a = 0, b = nL;
      while (a < b) { const m = (a + b) >> 1; if (lines[m] <= thrLo) a = m + 1; else b = m; }
      if (a >= nL || lines[a] >= thrHi) { out.push(cell); continue; }
      for (let l = a; l < nL && lines[l] < thrHi; l++) {
        const x = lines[l];
        const low = [], high = [], cl = cell.length;
        for (let n = 0; n < cl; n++) {
          const i = cell[n], j = cell[(n + 1) % cl];
          const vi = pos[i * 3 + axis], vj = pos[j * 3 + axis];
          const si = Math.abs(vi - x) < 1e-7 ? 0 : (vi < x ? -1 : 1);
          const sj = Math.abs(vj - x) < 1e-7 ? 0 : (vj < x ? -1 : 1);
          if (si <= 0) low.push(i);
          if (si >= 0) high.push(i);
          if (si * sj < 0) {
            const p = i < j ? i : j, q = i < j ? j : i;
            const key = (p * 262144 + q) * 256 + l;
            let m = made.get(key);
            if (m === undefined) {
              const vp = pos[p * 3 + axis], vq = pos[q * 3 + axis];
              const t = (x - vp) / (vq - vp);
              m = pos.length / 3;
              const p3 = p * 3, q3 = q * 3;
              pos.push(pos[p3] + (pos[q3] - pos[p3]) * t, pos[p3 + 1] + (pos[q3 + 1] - pos[p3 + 1]) * t, pos[p3 + 2] + (pos[q3 + 2] - pos[p3 + 2]) * t);
              nor.push(nor[p3] + (nor[q3] - nor[p3]) * t, nor[p3 + 1] + (nor[q3 + 1] - nor[p3 + 1]) * t, nor[p3 + 2] + (nor[q3 + 2] - nor[p3 + 2]) * t);
              col.push(col[p3] + (col[q3] - col[p3]) * t, col[p3 + 1] + (col[q3 + 1] - col[p3 + 1]) * t, col[p3 + 2] + (col[q3 + 2] - col[p3 + 2]) * t);
              pos[m * 3 + axis] = x;
              made.set(key, m);
            }
            low.push(m); high.push(m);
          }
        }
        if (low.length >= 3) out.push(low);
        cell = high;
        if (cell.length < 3) break;
      }
      if (cell.length >= 3) out.push(cell);
    }
    return out;
  };
  cells = run(run(cells, 0, activeU), 1, activeV);
  const idx = [];
  for (let c = 0; c < cells.length; c++) {
    const cell = cells[c];
    for (let i = 1; i + 1 < cell.length; i++) idx.push(cell[0], cell[i], cell[i + 1]);
  }
  const o = new THREE.BufferGeometry();
  o.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  o.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  o.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  return o.setIndex(idx);
}
const every = (step, half, mid = 0) => { const n = Math.floor(half / step); return Array.from({ length: 2 * n + 1 }, (_, i) => mid + (i - n) * step); };
const dedupe = (ls) => { const out = []; for (const x of ls) if (!out.length || x - out[out.length - 1] > 1e-5) out.push(x); return out; };

// Finish: [colour, roughness, metalness, material class, texture gain]
const EDGE = [0x24272b, 0.82, 0.0, MID_RUBBER, 3];
const ALU = [0x4b5158, 0.48, 0.40, MID_GUNMETAL, 5];
const DARK = [0x33383e, 0.55, 0.30, MID_GUNMETAL, 5];
const BOLT = [0x9097a0, 0.36, 0.75, MID_STEEL, 5];
const FOAM = [0x2f3338, 0.95, 0.0, MID_CORDURA, 1];
const GRIP = [0x2a2d31, 0.80, 0.0, MID_RUBBER, 5];
const WHITE = [0xc9ced2, 0.62, 0.0, MID_PATCH, 1];
const AZURE = [0x2474ae, 0.62, 0.0, MID_PATCH, 1];
const LAMP = [0xe2e8ee, 0.18, 0.3, MID_OPTIC, 1];
const LAMP_WARM = [0xe0cfa6, 0.18, 0.3, MID_OPTIC, 1];
const LAMINATE = [0x3f5f57, 0.25, 0.1, MID_OPTIC, 1]; // green edge of the thick glass
const LEAD = [0x15171a, 0.70, 0.2, MID_RUBBER, 1];
const IRON = [0x4a4038, 0.72, 0.42, MID_TITANIUM, 3]; // angle iron with mill scale
const WELD = [0x8b8378, 0.45, 0.65, MID_STEEL, 4];
const REBAR = [0x6a5240, 0.74, 0.40, MID_TITANIUM, 4];
const TAPE = [0x8b8674, 0.78, 0.0, MID_CANVAS, 1];
const BLANKET = [0x5a5644, 0.96, 0.0, MID_CANVAS, 1];

const rect = (x0, y0, x1, y1, r = 0) => [[x0, y0, r], [x1, y0, r], [x1, y1, r], [x0, y1, r]];
const at = (g, x, y, z = 0) => g.translate(x, y, z);

const GLYPHS = { // 0..1 wide and high; an optional second list is the counter
  P: [[[0, 0], [0.27, 0], [0.27, 0.36], [0.82, 0.36], [1, 0.50], [1, 0.86], [0.82, 1], [0, 1]], [[0.27, 0.57], [0.73, 0.57], [0.73, 0.80], [0.27, 0.80]]],
  O: [[[0.18, 0], [0.82, 0], [1, 0.14], [1, 0.86], [0.82, 1], [0.18, 1], [0, 0.86], [0, 0.14]], [[0.27, 0.20], [0.73, 0.20], [0.73, 0.80], [0.27, 0.80]]],
  L: [[[0, 0], [0.95, 0], [0.95, 0.21], [0.27, 0.21], [0.27, 1], [0, 1]]],
  I: [[[0, 0], [0.27, 0], [0.27, 1], [0, 1]]],
  C: [[[0.18, 0], [0.82, 0], [1, 0.14], [1, 0.34], [0.73, 0.34], [0.73, 0.20], [0.27, 0.20], [0.27, 0.80], [0.73, 0.80], [0.73, 0.66], [1, 0.66], [1, 0.86], [0.82, 1], [0.18, 1], [0, 0.86], [0, 0.14]]],
  E: [[[0, 0], [0.95, 0], [0.95, 0.21], [0.27, 0.21], [0.27, 0.40], [0.80, 0.40], [0.80, 0.60], [0.27, 0.60], [0.27, 0.79], [0.95, 0.79], [0.95, 1], [0, 1]]],
};

/** All parts of one shield as [{ g, fin, paint? }], already bent into the shield frame. */
function model(team, lite) {
  const K = makeKit(lite);
  const S = SHIELDS[team];
  const parts = [];
  // Cutting lines: where the board bends, and a uniform fine grid for painted plates (no front/bevel T-junctions)
  const folds = dedupe(S.flat ? [0, 0.25, 0.5, 0.75, 1].flatMap((k) => [-1, 1].map((s) => s * (S.flat + k * S.bend * S.most))).sort((a, b) => a - b) : every(lite ? 0.09 : 0.036, S.half + 0.01));
  const fine = lite ? null : [dedupe([...every(0.015, S.half), ...(S.flat ? folds : [])].sort((a, b) => a - b)), every(0.015, 0.62)];
  // Flat part, bent onto the shield
  const add = (fin, g, { paint = null, glow = 0 } = {}) => {
    const r = paint && fine ? slice(g, fine[0], fine[1]) : slice(g, folds, []);
    const P = r.attributes.position;
    const N = r.attributes.normal;
    const C = r.attributes.color;
    const rm = paint ? new Float32Array(P.count * 2) : null;
    for (let i = 0; i < P.count; i++) {
      const u = P.getX(i), v = P.getY(i), w = P.getZ(i), nu = N.getX(i), nw = N.getZ(i);
      if (paint) {
        const c = paint(u, v, w, nw);
        const e = C.getX(i);
        C.setXYZ(i, c[0] * e, c[1] * e, c[2] * e);
        rm[i * 2] = c[3];
        rm[i * 2 + 1] = c[4];
      }
      const b = bendTo(S, u, w);
      P.setXYZ(i, b.x, v, b.z);
      N.setXYZ(i, nw * b.c - nu * b.s, N.getY(i), -nw * b.s - nu * b.c);
    }
    if (rm) r.setAttribute('aRM', new THREE.BufferAttribute(rm, 2));
    parts.push({ g: r, fin, glow });
  };
  // Part drawn in the shield frame itself
  const raw = (fin, g) => {
    if (!g.attributes.color) g.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(g.attributes.position.count * 3).fill(1), 3));
    parts.push({ g, fin, glow: 0 });
  };
  const face = (g) => g.rotateY(-PI / 2); // a turned part, from pointing along +x to pointing out of the shield
  const lathe = (fin, prof, u, v, w = 0, opt = {}, glow = 0) => add(fin, at(face(K.turn(prof, 0, 0, opt)), u, v, w), { glow });
  const bolt = (u, v, w, r = 0.0065) => lathe(BOLT, [[-0.002, r], [r * 0.35, r], [r * 0.72, r * 0.72], [r * 0.80, r * 0.42], [r * 0.45, r * 0.36], [r * 0.45, 0]], u, v, w, { segs: 14, c: 0.0005 });
  const inside = (g) => g.rotateY(PI); // flat part turned to face the carrier
  (team ? police : homemade)({ K, S, add, raw, lathe, bolt, inside, lite });
  const board = parts.length;
  handle({ K, S, team, add, raw, lite, bolt });
  for (let i = board; i < parts.length; i++) parts[i].handle = true;
  return parts;
}

// Distance to the nearest edge of the board or its opening
function rimDistance(S, u, v) {
  const out = Math.min(S.half - Math.abs(u), v - S.lo, S.hi - v);
  const du = Math.abs(u) - S.pane[0], dv = Math.abs(v - PANE_Y) - S.pane[1];
  return Math.min(out, Math.hypot(Math.max(du, 0), Math.max(dv, 0)));
}
const mixTo = (c, base, to, k) => c.map((x, i) => x + (to[i] / base[i] - x) * k);
const lin = (hex) => { const c = new THREE.Color().setHex(hex); return [c.r, c.g, c.b]; };

function police({ K, S, add, lathe, bolt, inside, lite }) {
  const [pw, ph] = S.pane;
  const base = 0x3d454e;
  const L = lin(base), pale = lin(0x87909a), dust = lin(0x6e6a5e), black = lin(0x14161a);
  // Textured polyurea coat: scuffed near the edges, scraped by door frames, dusty at the bottom
  const paint = (u, v, w, nw) => {
    const p = [u, v, w * 0.5];
    const g = fbm(p, 9), k = fbm(p, 24, 5);
    let c = [1, 1, 1].map(() => 0.86 + 0.26 * g);
    c = mixTo(c, L, dust, 0.30 * smooth01((-0.18 - v) / 0.42) * smooth01((g - 0.25) / 0.4));
    if (nw > 0.5) {
      const scrape = smooth01((noise3(u * 4 + 3, v * 30 + u * 6, 2) - 0.72) / 0.12) * smooth01((fbm(p, 6, 8) - 0.46) / 0.12);
      const rub = smooth01((k - 0.74 + 0.30 * Math.exp(-rimDistance(S, u, v) / 0.016)) / 0.14);
      c = mixTo(c, L, pale, clamp(0.22 * scrape + 0.34 * rub, 0, 0.5));
      for (const [hu, hv, hr] of HITS) { // powder and lead round old strikes
        const d = Math.hypot(u - hu, v - hv);
        c = mixTo(c, L, black, 0.55 * Math.exp(-d / hr));
      }
    }
    return [...c, clamp(0.70 + 0.16 * (g - 0.5) - 0.10 * k, 0.45, 0.92), 0.03];
  };
  const HITS = [[-0.175, 0.045, 0.018], [0.122, -0.262, 0.020], [0.215, 0.215, 0.015]];
  const h = S.half;
  const board = (d, r) => [[-h - d, S.lo - d, r], [h + d, S.lo - d, r], [h + d, S.hi + d, r], [-h - d, S.hi + d, r]];
  const hole = rect(-pw, PANE_Y - ph, pw, PANE_Y + ph, 0.012);
  add([base, 0.72, 0.03, MID_KEVLAR, 1.5], at(K.solid(board(0, 0.040), S.t, { b: 0.0015, holes: [hole], edge: 1.1 }), 0, 0, -S.t / 2), { paint });
  // Rubber channel round the rim
  add(EDGE, at(K.solid(board(0.005, 0.045), S.t + 0.012, { b: 0.004, edge: 1.5, holes: [board(-0.011, 0.030)] }), 0, 0, -S.t / 2));
  // Viewport: bezel in front, clamping frame behind, laminated edge between them
  const frame = (d, r) => rect(-pw - d, PANE_Y - ph - d, pw + d, PANE_Y + ph + d, r);
  add(ALU, at(K.solid(frame(0.038, 0.020), 0.012, { b: 0.0026, holes: [frame(-0.002, 0.010)] }), 0, 0, 0.005));
  add(DARK, at(K.solid(frame(0.030, 0.016), 0.010, { b: 0.002, holes: [frame(-0.002, 0.010)] }), 0, 0, -S.t - 0.004));
  if (!lite) add(LAMINATE, at(K.solid(frame(0.004, 0.012), S.t, { b: 0, holes: [frame(-0.006, 0.008)] }), 0, 0, -S.t / 2));
  for (const s of [-1, 1]) {
    for (let i = -2; i <= 2; i++) bolt(i * (pw + 0.018) / 2, PANE_Y + s * (ph + 0.019), 0.011);
    bolt(s * (pw + 0.019), PANE_Y, 0.011);
  }
  // Lettering
  const word = 'POLICE', high = 0.078, wide = 0.047, gap = 0.0135;
  const span = [...word].reduce((a, c) => a + (c === 'I' ? 0.27 : 1) * wide + gap, -gap);
  add([0x23282f, 0.95, 0.0, MID_PATCH, 1], at(K.solid(rect(-span / 2 - 0.022, -0.016, span / 2 + 0.022, high + 0.016, 0.006), 0.0024, { b: 0.0008, back: false }), 0, 0.178, 0.0006));
  let x = -span / 2;
  for (const c of word) {
    const [o, counter] = GLYPHS[c].map((l) => l.map(([a, b]) => [x + a * wide, b * high]));
    add(WHITE, at(K.solid(o, 0.0014, { b: 0, back: false, holes: counter ? [counter] : [] }), 0, 0.178, 0.0022));
    x += (c === 'I' ? 0.27 : 1) * wide + gap;
  }
  // Team band, call-sign tab and moulded ribs
  add(AZURE, at(K.solid(rect(-h + 0.018, 0, h - 0.018, 0.026, 0.002), 0.0016, { b: 0, back: false }), 0, 0.558, 0.0004));
  add(AZURE, at(K.solid(rect(-h + 0.018, 0, h - 0.018, 0.018, 0.002), 0.0016, { b: 0, back: false }), 0, -0.452, 0.0004));
  for (const v of [-0.105, -0.355]) add([0x363d45, 0.70, 0.03, MID_KEVLAR, 1.5], at(K.solid(rect(-h + 0.030, -0.011, h - 0.030, 0.011, 0.010), 0.009, { b: 0.0036, back: false, edge: 1.25 }), 0, v, 0.0026));
  // Light bar: finned housing with two lamps under a brow, and the switch cable to the handle
  add(DARK, at(K.solid(rect(-0.118, -0.022, 0.118, 0.022, 0.008), 0.034, { b: 0.0030, edge: 1.35 }), 0, 0.322, 0.017));
  if (!lite) for (let i = -4; i <= 4; i++) add(ALU, at(K.solid(rect(-0.0014, -0.024, 0.0014, 0.024, 0.0008), 0.030, { b: 0.0006 }), i * 0.0085, 0.322, 0.018));
  for (const s of [-1, 1]) {
    lathe(ALU, [[0, 0.0195], [0.007, 0.0205], [0.007, 0.0172], [0.002, 0.0160]], s * 0.080, 0.322, 0.033, { segs: 28 });
    add(LAMP, at(K.disc(0.0166, 0, 0, 0, 1, { bulge: 0.0022 }).rotateY(-PI / 2), s * 0.080, 0.322, 0.0352), { glow: 0.22 });
  }
  // Old strikes: a torn lip, the dark pit and a smear of lead
  if (!lite) for (const [u, v, r] of HITS) {
    lathe([0x9a9d9c, 0.55, 0.35, MID_STEEL, 4], [[-0.001, r * 0.52], [0.0016, r * 0.40], [0.0012, r * 0.27], [-0.001, r * 0.24]], u, v, 0, { segs: 11, c: 0.0003 });
    add(LEAD, at(K.disc(r * 0.27, 0, 0, 0, 1, { segs: 11 }).rotateY(-PI / 2), u, v, 0.0005));
  }
  // Carrier's side: quilted foam, a data label and the switch box with its cable
  const back = -S.t;
  for (let i = 0; i < 4; i++) add(FOAM, at(inside(K.solid(rect(-0.215, -0.066, 0.215, 0.066, 0.020), 0.018, { b: 0.008, edge: 1.15 })), 0, 0.205 - i * 0.142, back - 0.007));
  if (!lite) {
    add([0xb9bcb8, 0.7, 0.0, MID_PATCH, 1], at(inside(K.solid(rect(-0.030, -0.018, 0.030, 0.018, 0.002), 0.001, { b: 0 })), -0.225, -0.440, back - 0.0008));
    add(DARK, at(K.solid(rect(-0.022, -0.030, 0.022, 0.030, 0.006), 0.024, { b: 0.003 }), -0.075, 0.322, back - 0.012));
    add(EDGE, K.wire([[-0.075, 0.292, back - 0.014], [-0.060, 0.250, back - 0.030], [-0.010, 0.200, back - 0.030], [0.040, 0.165, back - 0.024]], 0.0034));
  }
}

function homemade({ K, S, add, lathe, bolt, inside, lite }) {
  const [pw, ph] = S.pane;
  const base = 0x6d6950;
  const L = lin(base), steel = lin(0x9a9994), rust = lin(0x5c331c), red = lin(0x9c2430), dust = lin(0x8d8264), soot = lin(0x17150f);
  const HITS = [[-0.095, -0.075, 0.017], [0.070, 0.205, 0.015], [0.262, -0.255, 0.018], [-0.262, 0.330, 0.014]];
  // Old field paint over scrap plate: bare at the edges, rust round the chips, a sprayed red slash
  const paint = (u, v, w, nw) => {
    const p = [u, v, w * 0.3];
    const g = fbm(p, 8, 3), k = fbm(p, 21, 11), d = rimDistance(S, u, v);
    const fold = Math.abs(Math.abs(u) - S.flat - 0.007);
    let c = [1, 1, 1].map(() => 0.74 + 0.44 * g);
    c = mixTo(c, L, dust, 0.40 * smooth01((-0.12 - v) / 0.40) * g);
    let metal = 0.12, rough = 0.76 + 0.14 * (g - 0.5);
    if (nw > 0.5) {
      const slash = Math.abs((u - 0.03) * 0.87 + (v + 0.215) * 0.50);
      const cross = Math.abs((u - 0.03) * 0.87 - (v + 0.215) * 0.50);
      const reach = Math.hypot(u - 0.03, (v + 0.215) * 1.05);
      const spray = (q) => smooth01((0.030 - q + 0.016 * (k - 0.5)) / 0.016) * smooth01((0.165 - reach) / 0.03);
      c = mixTo(c, L, red, 0.88 * clamp(spray(slash) + spray(cross), 0, 1));
      c = mixTo(c, L, red, 0.88 * smooth01((0.021 - Math.abs(v - 0.560) + 0.012 * (k - 0.5)) / 0.012));
    }
    const press = 0.24 * Math.exp(-d / 0.012) + 0.10 * Math.exp(-fold / 0.012);
    const chip = smooth01((k - 0.80 + press) / 0.07), ring = smooth01((k - 0.70 + press) / 0.12) * (1 - chip);
    // rust runs down from the welds
    const run = smooth01((noise3(u * 60, v * 4, 7) - 0.62) / 0.2) * Math.exp(-Math.abs(fold) / 0.03);
    c = mixTo(c, L, rust, clamp(0.72 * ring + 0.45 * run, 0, 0.8));
    c = mixTo(c, L, steel, 0.85 * chip);
    metal += 0.55 * chip;
    rough -= 0.28 * chip;
    if (nw > 0.5) for (const [hu, hv, hr] of HITS) c = mixTo(c, L, soot, 0.5 * Math.exp(-Math.hypot(u - hu, v - hv) / hr));
    return [...c, clamp(rough, 0.35, 0.95), metal];
  };
  const h = S.half;
  const plate = [[-h, S.lo + 0.045], [-h + 0.05, S.lo], [h - 0.05, S.lo], [h, S.lo + 0.045], [h, S.hi - 0.075], [S.flat + 0.02, S.hi], [-S.flat - 0.02, S.hi], [-h, S.hi - 0.075]];
  add([base, 0.76, 0.12, MID_TITANIUM, 1.4], at(K.solid(plate, S.t, { b: 0.0010, edge: 1.5, holes: [rect(-pw, PANE_Y - ph, pw, PANE_Y + ph)] }), 0, 0, -S.t / 2), { paint });
  // Weld beads up both bends: overlapping puddles
  const n = lite ? 0 : 74;
  for (const s of [-1, 1]) for (let i = 0; i < n; i++) {
    const v = S.lo + 0.02 + (i / n) * (S.hi - S.lo - 0.04), q = noise3(i * 1.7, s * 5, 1);
    if (noise3(i * 0.16, s * 9, 4) > 0.66) continue; // stitch welded, with gaps
    add(WELD, at(K.disc(0.0074 + 0.002 * q, 0, 0, 0, 1, { segs: 9, bulge: 0.0044 }).rotateY(-PI / 2), s * (S.flat + 0.0072) + 0.003 * (q - 0.5), v, 0.0004));
  }
  // Angle-iron slit with three welded bars, wired glass clamped behind it
  const bar = (u0, v0, u1, v1, lift = 0.007) => add(IRON, at(K.solid(rect(u0, v0, u1, v1, 0.0015), 0.016, { b: 0.0022, edge: 1.5 }), 0, 0, lift));
  bar(-pw - 0.026, PANE_Y + ph - 0.002, pw + 0.026, PANE_Y + ph + 0.022);
  bar(-pw - 0.026, PANE_Y - ph - 0.022, pw + 0.026, PANE_Y - ph + 0.002);
  for (const s of [-1, 1]) bar(s * pw - (s > 0 ? 0.002 : 0.022), PANE_Y - ph, s * pw + (s > 0 ? 0.022 : 0.002), PANE_Y + ph, 0.0062);
  for (const u of [-0.075, 0, 0.075]) add(REBAR, at(K.turn([[-ph - 0.012, 0.0058], [ph + 0.012, 0.0058]], 0, 0, { segs: 12 }).rotateZ(PI / 2), u, PANE_Y, 0.011));
  for (const s of [-1, 1]) for (const v of [-1, 1]) bolt(s * (pw + 0.012), PANE_Y + v * (ph + 0.010), 0.015, 0.0075);
  add(DARK, at(K.solid(rect(-pw - 0.030, PANE_Y - ph - 0.026, pw + 0.030, PANE_Y + ph + 0.026, 0.004), 0.008, { b: 0.0015, holes: [rect(-pw + 0.002, PANE_Y - ph + 0.002, pw - 0.002, PANE_Y + ph - 0.002)] }), 0, 0, -S.t - 0.004));
  // Flat bars welded across, cut to different lengths
  for (const [v, a, b] of [[0.075, -0.176, 0.170], [-0.405, -0.172, 0.178]]) {
    add([0x6b6353, 0.66, 0.40, MID_TITANIUM, 3], at(K.solid(rect(a, -0.019, b, 0.019, 0.002), 0.007, { b: 0.0012, edge: 1.6 }), 0, v, 0.0034));
    for (const u of [a + 0.022, (a + b) / 2, b - 0.022]) bolt(u, v, 0.0068, 0.0090);
  }
  // Hand torch held by two hose clamps on the carrier's right
  const tu = -0.128, tv = 0.300;
  lathe(DARK, [[0.004, 0], [0.004, 0.0165], [0.060, 0.0165], [0.068, 0.0225], [0.098, 0.0225], [0.098, 0.0190], [0.092, 0.0180]], tu, tv, 0, { segs: 24 });
  add(LAMP_WARM, at(K.disc(0.0182, 0, 0, 0, 1, { bulge: 0.0022 }).rotateY(-PI / 2), tu, tv, 0.0935), { glow: 0.20 });
  for (const w of [0.016, 0.044]) lathe(BOLT, [[0, 0.0164], [0, 0.0182], [0.009, 0.0182], [0.009, 0.0164]], tu, tv, w, { segs: 20 });
  add(IRON, at(K.solid(rect(-0.024, -0.034, 0.024, 0.034, 0.003), 0.010, { b: 0.0015 }), tu, tv, 0.003));
  // Dents: a bright cup with a raised rim
  if (!lite) for (const [u, v, r] of HITS) {
    lathe([0xa8a49a, 0.40, 0.70, MID_STEEL, 4], [[-0.001, r * 0.60], [0.0018, r * 0.50], [0.0010, r * 0.34], [-0.0004, r * 0.20]], u, v, 0, { segs: 13, c: 0.0003 });
    add(LEAD, at(K.disc(r * 0.30, 0, 0, 0, 1, { segs: 11 }).rotateY(-PI / 2), u, v, 0.0004));
  }
  // Carrier's side: a folded blanket held with tape
  const back = -S.t;
  add(BLANKET, at(inside(K.solid(rect(-0.165, -0.235, 0.165, 0.235, 0.030), 0.026, { b: 0.012, edge: 1.1 })), 0, 0.040, back - 0.011));
  for (const v of [0.205, -0.125]) add(TAPE, at(inside(K.solid(rect(-0.186, -0.024, 0.186, 0.024, 0.002), 0.004, { b: 0.0010 })), 0, v, back - 0.0245));
}

// Upright bar for the left fist on two arms, and a pad where the forearm meets the shield
function handle({ K, S, team, raw, lite, add, bolt }) {
  const fin = team ? ALU : REBAR;
  const wall = bendTo(S, -SH_HZ, -S.t).x; // back of the board behind the hand
  const reach = 0.072;
  raw(GRIP, K.turn([[-0.055, 0.012], [-0.055, HANDLE_R], [0.055, HANDLE_R], [0.055, 0.012]], 0, 0, { segs: 22 }).rotateZ(PI / 2).translate(SH_HX, SH_HY, SH_HZ));
  if (!lite) for (const y of [-0.052, 0.052]) raw(DARK, K.turn([[-0.004, 0.012], [-0.004, HANDLE_R + 0.004], [0.004, HANDLE_R + 0.004], [0.004, 0.012]], 0, 0, { segs: 22 }).rotateZ(PI / 2).translate(SH_HX, SH_HY + y, SH_HZ));
  for (const s of [-1, 1]) {
    const y = SH_HY + s * reach;
    raw(fin, K.solid([[SH_HX - 0.013, y - 0.009, 0.006], [wall + 0.004, y - 0.009], [wall + 0.004, y + 0.009], [SH_HX - 0.013, y + 0.009, 0.006]], 0.026, { b: 0.0025 }).translate(0, 0, SH_HZ));
    raw(fin, K.turn([[-0.018, 0.0085], [0.018, 0.0085]], 0, 0, { segs: 14 }).rotateZ(PI / 2).translate(SH_HX, SH_HY + s * 0.060, SH_HZ));
  }
  add(fin, at(K.solid(rect(-0.034, -0.105, 0.034, 0.105, 0.010), 0.008, { b: 0.0018 }), -SH_HZ, SH_HY, -S.t - (team ? 0.018 : 0.026)));
  for (const s of [-1, 1]) for (const d of [-0.020, 0.020]) bolt(-SH_HZ + d, SH_HY + s * 0.088 - (team ? 0 : 0.012), 0, 0.0080); // heads on the front
  // Forearm strap behind the handle: tangent U-loop webbing cuff anchored on the shield back wall
  // perpendicular to the left wrist (clear of the Foretrex GPS unit and the fist), wrapping behind it.
  const STRAP = team ? [0x23272c, 0.90, 0.0, MID_CORDURA, 2] : [0x4b4032, 0.88, 0.0, MID_CANVAS, 2];
  const strapW = 0.020; // half-width (40 mm wide webbing)
  const strapT = 0.0032; // half-thickness (6.4 mm thick)
  const strapC = new THREE.Vector3(0.440, 0.038, -0.118); // y ~ -0.21 on B_FARM_L (clear of GPS at -0.152 & palm at -0.28)
  const uArm = new THREE.Vector3(0.768, 0.159, 0.620).normalize();
  const uUp = new THREE.Vector3(-0.124, 0.987, -0.100).normalize();
  const uWall = new THREE.Vector3().crossVectors(uUp, uArm).normalize(); // points toward shield back wall (+X, -Z)
  const uBack = uWall.clone().negate(); // points behind the wrist (-X, +Z), away from the shield wall
  const wA = bendTo(S, 0.235, -S.t);
  const rInner = 0.048; // snug clearance round ~40 mm gauntlet/wrist across standing and crouched stances
  const rBack = rInner + strapT;
  const pAnchor = (s) => new THREE.Vector3(wA.x + 0.004, strapC.y + s * 0.054, wA.z);
  const pTop = pAnchor(1), pBot = pAnchor(-1);
  const steps = lite ? 8 : 16;
  const path = [pTop];
  for (let i = 0; i <= steps; i++) {
    const a = -PI / 2 + (PI * i) / steps; // top -> rear (-X, +Z) -> bottom semicircle
    path.push(strapC.clone().addScaledVector(uBack, rBack * Math.cos(a)).addScaledVector(uUp, -rBack * Math.sin(a)));
  }
  path.push(pBot);
  const pos = [], nor = [], idx = [];
  const nP = path.length;
  const pushQuad = (a, b, c, d, nx, ny, nz) => {
    const base = pos.length / 3;
    for (const q of [a, b, c, d]) { pos.push(q.x, q.y, q.z); nor.push(nx, ny, nz); }
    const ux = b.x - a.x, uy = b.y - a.y, uz = b.z - a.z;
    const vx = c.x - a.x, vy = c.y - a.y, vz = c.z - a.z;
    const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
    if (cx * nx + cy * ny + cz * nz >= 0) idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    else idx.push(base, base + 2, base + 1, base, base + 3, base + 2);
  };
  const rings = [], norms = [];
  for (let i = 0; i < nP; i++) {
    const p = path[i];
    const t = i === 0 ? path[1].clone().sub(p) : i === nP - 1 ? p.clone().sub(path[i - 1]) : path[i + 1].clone().sub(path[i - 1]);
    t.normalize();
    const nOut = new THREE.Vector3().crossVectors(t, uArm).normalize();
    if (nOut.dot(p.clone().sub(strapC)) < 0) nOut.negate();
    norms.push(nOut);
    rings.push([
      p.clone().addScaledVector(uArm, -strapW).addScaledVector(nOut, strapT),
      p.clone().addScaledVector(uArm, strapW).addScaledVector(nOut, strapT),
      p.clone().addScaledVector(uArm, strapW).addScaledVector(nOut, -strapT),
      p.clone().addScaledVector(uArm, -strapW).addScaledVector(nOut, -strapT),
    ]);
  }
  const fN = new THREE.Vector3();
  for (let i = 0; i + 1 < nP; i++) {
    const r0 = rings[i], r1 = rings[i + 1];
    const nAvg = norms[i].clone().add(norms[i + 1]).normalize();
    pushQuad(r0[0], r0[1], r1[1], r1[0], nAvg.x, nAvg.y, nAvg.z); // outer face
    pushQuad(r0[2], r0[3], r1[3], r1[2], -nAvg.x, -nAvg.y, -nAvg.z); // inner face
    pushQuad(r0[1], r0[2], r1[2], r1[1], uArm.x, uArm.y, uArm.z); // wrist-side edge
    pushQuad(r0[3], r0[0], r1[0], r1[3], -uArm.x, -uArm.y, -uArm.z); // elbow-side edge
  }
  fN.subVectors(path[0], path[1]).normalize();
  pushQuad(rings[0][0], rings[0][1], rings[0][2], rings[0][3], fN.x, fN.y, fN.z);
  fN.subVectors(path[nP - 1], path[nP - 2]).normalize();
  pushQuad(rings[nP - 1][0], rings[nP - 1][1], rings[nP - 1][2], rings[nP - 1][3], fN.x, fN.y, fN.z);
  const sGeom = new THREE.BufferGeometry();
  sGeom.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  sGeom.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  sGeom.setIndex(idx);
  raw(STRAP, sGeom);
  // Steel/alu anchor brackets seating the strap ends into the shield back face + adjuster buckle on the cuff
  for (const s of [-1, 1]) {
    const p = pAnchor(s);
    raw(fin, K.solid(rect(-0.016, -0.011, 0.016, 0.011, 0.003), 0.024, { b: 0.002 }).rotateY(PI / 2).translate(wA.x - 0.009, p.y, p.z));
    if (!lite) bolt(0.235, p.y, 0, 0.0062);
  }
  const bPos = strapC.clone().addScaledVector(uBack, rBack + strapT + 0.002).addScaledVector(uUp, 0.008);
  const bMat = new THREE.Matrix4().makeBasis(uArm, uUp, uBack).setPosition(bPos);
  raw(BOLT, K.solid(rect(-0.022, -0.012, 0.022, 0.012, 0.003), 0.0055, { b: 0.0014, holes: [rect(-0.015, -0.006, 0.015, 0.006, 0.001)] }).applyMatrix4(bMat));
}

const MODELS = new Map();
/** Parts for `bake`, in the shield frame. `place(g)` may move each one, `bone` carries it; the handle can be left out. */
export function shieldParts(team, lite, { bone = 0, place = null, handles = true } = {}) {
  const key = `${team}|${lite}`;
  if (!MODELS.has(key)) {
    const parts = model(team, lite);
    if (!lite) shadeContacts(parts, 0.75);
    MODELS.set(key, parts);
  }
  return MODELS.get(key).filter((p) => handles || !p.handle).map(({ g, fin, glow }) => {
    const c = g.clone();
    if (place) place(c);
    return { g: c, hex: fin[0], rough: fin[1], metal: fin[2], matId: fin[3], uv: fin[4], glow, bone, ao: 1 };
  });
}

/** Its transparent pane, slightly larger than the opening and set into the frame. */
export function buildShieldPane(team) {
  const S = SHIELDS[team];
  const [pw, ph] = S.pane;
  const n = 14;
  const pos = [], nor = [], uv = [], idx = [];
  for (let i = 0; i <= n; i++) for (const s of [-1, 1]) {
    const b = bendTo(S, (pw + 0.002) * (2 * i / n - 1), -S.t * 0.4);
    pos.push(b.x, PANE_Y + s * (ph + 0.002), b.z);
    nor.push(b.c, 0, -b.s);
    uv.push(i / n, (s + 1) / 2);
    if (i < n) idx.push(i * 2, i * 2 + 2, i * 2 + 1, i * 2 + 2, i * 2 + 3, i * 2 + 1);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  return g.setIndex(idx);
}
