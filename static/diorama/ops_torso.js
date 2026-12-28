/**
 * What an operator wears between neck and thighs: shirt or field jacket, plate carrier (Blue) or canvas chest rig
 * and armour vest (Red), pouches, straps, belt and trouser pockets (DOM-free).
 *
 * Everything lies on a surface function: `place(u, v, d, out)` gives the point u to the wearer's right-hand side of
 * the viewer, v up and d out from the cloth or plate. Soft gear is a rounded slab (`softPad`) or a strap (`band`)
 * bent over such a surface, so nothing floats. Lengths are body units: metres on the soldier / BODY_SCALE (1.1).
 */
import * as THREE from '../vendor/three.module.min.js';
import {
  TAU, SPINE, HIP_W, NECK_Y, B_CHEST, B_PELVIS, B_THIGH_L, B_THIGH_R,
  MID_RIPSTOP, MID_CORDURA, MID_SHEMAGH, MID_LEATHER, MID_RUBBER, MID_GUNMETAL, MID_STEEL, MID_POLYMER, MID_CANVAS, MID_PATCH,
  COL, PALETTE, MAT_FATIGUE, MAT_ARMOR, MAT_RUBBER, MAT_LEATHER, MAT_GUN, MAT_STEEL, MAT_FDE,
  clamp, lerp, smooth01,
} from './ops_constants.js?v=6';
import { CLOTH_TILE, closeSeam, foldAt, foldTone, legSurface } from './ops_limbs.js?v=6';

const PI = Math.PI;
// Blue-grey combat uniform: light enough to stand out from the near-black vest and from the dark floors.
export const CT_SHIRT = 0x5b697c;
export const CT_TROUSERS = 0x525f70;
export const CT_WEB = 0x2f3640; // nylon webbing, a shade lighter than the vest it is sewn on
export const T_STRAP = 0x6a5b43; // washed-out canvas webbing
const _p = [0, 0, 0];
const _w = new Float64Array(3);

// ---- the clothed trunk (chest frame: the waist joint at the origin)

// Rows of [y, front, back, half width, squareness of the outline], top to bottom.
const TRUNK = [
  [0.372, 0.053, 0.058, 0.060, 1.00],
  [0.350, 0.057, 0.066, 0.070, 0.98],
  [0.332, 0.064, 0.078, 0.098, 0.94],
  [0.314, 0.075, 0.091, 0.136, 0.90],
  [0.292, 0.090, 0.104, 0.170, 0.87],
  [0.265, 0.106, 0.116, 0.188, 0.86],
  [0.235, 0.120, 0.122, 0.194, 0.86],
  [0.190, 0.130, 0.122, 0.189, 0.87],
  [0.140, 0.130, 0.118, 0.180, 0.88],
  [0.090, 0.125, 0.113, 0.172, 0.89],
  [0.030, 0.118, 0.111, 0.166, 0.90],
  [-0.020, 0.114, 0.113, 0.166, 0.89],
  [-0.055, 0.113, 0.117, 0.170, 0.87],
  [-0.085, 0.113, 0.121, 0.167, 0.86],
  [-0.120, 0.107, 0.115, 0.161, 0.86],
  [-0.150, 0.100, 0.107, 0.152, 0.88],
];
const TRUNK_Y = {
  fine: [
    0.372, 0.361, 0.350, 0.341, 0.332, 0.323, 0.314, 0.303, 0.292, 0.279, 0.265, 0.250, 0.235, 0.217, 0.199, 0.180, 0.160, 0.142, 0.126, 0.111,
    ...Array.from({ length: 28 }, (_, i) => 0.098 - i * 0.0068), -0.094, -0.103, -0.120, -0.150,
  ],
  lite: [0.372, 0.350, 0.332, 0.314, 0.292, 0.265, 0.235, 0.190, 0.140, 0.090, 0.055, 0.030, 0.010, -0.010, -0.030, -0.050, -0.070, -0.090, -0.120, -0.150],
};

function trunkRow(y, k) {
  const n = TRUNK.length;
  let i = 0;
  while (i < n - 2 && y < TRUNK[i + 1][0]) i++;
  const a = TRUNK[i];
  const b = TRUNK[i + 1];
  const p = TRUNK[Math.max(0, i - 1)];
  const q = TRUNK[Math.min(n - 1, i + 2)];
  const h = b[0] - a[0];
  const t = clamp((y - a[0]) / h, 0, 1);
  const ma = i > 0 ? (b[k] - p[k]) / (b[0] - p[0]) : (b[k] - a[k]) / h;
  const mb = i < n - 2 ? (q[k] - a[k]) / (q[0] - a[0]) : (b[k] - a[k]) / h;
  const t2 = t * t;
  const t3 = t2 * t;
  return (2 * t3 - 3 * t2 + 1) * a[k] + (t3 - 2 * t2 + t) * h * ma + (3 * t2 - 2 * t3) * b[k] + (t3 - t2) * h * mb;
}

/** Shirt or jacket: point and shade at height y and angle th (0 front, +Z at PI/2). `folds` scales the simulated folds. */
export function trunkSurface(bulk, folds = 1) {
  const row = [];
  let rowY = NaN; // the row is looked up once per ring
  return (y, th, out, off = 0) => {
    if (y !== rowY) {
      rowY = y;
      for (let k = 1; k <= 4; k++) row[k] = trunkRow(y, k);
    }
    const c = Math.cos(th);
    const s = Math.sin(th);
    const k = row[4];
    // Free cloth folds between vest and belt; under the vest it is pressed flat, and the belt gathers it.
    const loose = lerp(0.35, 1, smooth01((0.10 - y) / 0.08)) * smooth01((0.345 - y) / 0.06) * smooth01((y + 0.088) / 0.022);
    const h = folds > 0 ? folds * loose * foldAt('waist', y, th) : 0;
    const blouse = folds * 0.011 * Math.exp(-(((y + 0.052) / 0.020) ** 2)); // hangs over the belt a little
    const d = h + blouse + off;
    out[0] = Math.sign(c) * Math.abs(c) ** k * ((c > 0 ? row[1] : row[2]) + d);
    out[1] = Math.sign(s) * Math.abs(s) ** k * (row[3] * lerp(1, bulk, smooth01((0.35 - y) / 0.08)) + d);
    out[2] = folds > 0 ? foldTone(folds * loose) : 1;
    return out;
  };
}

/** Share of the pelvis in the cloth at height y: the shirt turns at the waist over its whole free length. */
export const waistShare = (y) => 1 - smooth01((y + 0.085) / 0.15);

// One tube from the belt to the neck. It hangs on the chest bone and shares the bend and the twist with the pelvis.
function buildTrunk(bulk, lite) {
  const surf = trunkSurface(bulk);
  const ys = lite ? TRUNK_Y.lite : TRUNK_Y.fine;
  const around = lite ? 22 : 80;
  const cols = around + 1;
  const pos = [];
  const col = [];
  const joint = [];
  const uv = [];
  const idx = [];
  ys.forEach((y, r) => {
    for (let c = 0; c < cols; c++) {
      surf(y, ((c % around) / around) * TAU + PI, _w);
      pos.push(_w[0], y, _w[1]);
      col.push(_w[2], _w[2], _w[2]);
      // The 0.5 mm sideways offset selects the blended kind of joint in OPS_SKIN_BASE_GLSL: it also shares the twist.
      joint.push(0, SPINE, 0.0005, waistShare(y));
      uv.push((c / around) * CLOTH_TILE * 2, y);
      if (r === 0 || c === around) continue;
      const a = (r - 1) * cols + c;
      idx.push(a, a + 1, a + cols, a + 1, a + cols + 1, a + cols);
    }
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setAttribute('aJoint', new THREE.Float32BufferAttribute(joint, 4));
  g.setAttribute('aCloth', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  return closeSeam(g, cols);
}

// ---- places to put gear on

/** Gear on a cloth surface around the point (y0, th0). `u` runs clockwise seen from above. */
export function onCloth(surf, y0, th0) {
  surf(y0, th0 - 0.02, _w);
  const ax = _w[0];
  const az = _w[1];
  surf(y0, th0 + 0.02, _w);
  const perRad = Math.hypot(_w[0] - ax, _w[1] - az) / 0.04;
  return (u, v, d, out) => {
    const y = y0 + v;
    const th = th0 - u / perRad;
    surf(y, th + 0.03, _w);
    const tx = _w[0];
    const tz = _w[1];
    surf(y, th - 0.03, _w);
    const ex = _w[0] - tx;
    const ez = _w[1] - tz;
    surf(y + 0.006, th, _w);
    const ux = _w[0];
    const uz = _w[1];
    surf(y - 0.006, th, _w);
    const fx = ux - _w[0];
    const fz = uz - _w[1];
    // normal = (along u) x (up)
    let nx = -ez * 0.012;
    let ny = ez * fx - ex * fz;
    let nz = ex * 0.012;
    const l = Math.hypot(nx, ny, nz) || 1;
    nx /= l; ny /= l; nz /= l;
    surf(y, th, _w);
    out[0] = _w[0] + nx * d;
    out[1] = y + ny * d;
    out[2] = _w[1] + nz * d;
    return out;
  };
}

/** Gear on the front (side = 1) or back (-1) plate: a gently curved sheet. u = sideways, v = height in the chest frame. */
function onPlate(side, x0, lean, bend) {
  return (u, v, d, out) => {
    const slope = -lean * smooth01((v - 0.10) / 0.10);
    const dz = -2 * bend * u;
    const l = Math.hypot(1, dz, slope);
    const x = x0 - lean * Math.max(0, v - 0.15) - bend * u * u;
    out[0] = side * (x + d / l);
    out[1] = v - (slope * d) / l;
    out[2] = -side * (u - (dz * d) / l);
    return out;
  };
}

/** Gear on a flat face at `o`, with `ry` turning it about the vertical (0 = facing +X, PI/2 = facing -Z) and `rx` leaning the top back. */
export function onFace(o, ry = 0, rx = 0) {
  const c = Math.cos(ry);
  const s = Math.sin(ry);
  const cl = Math.cos(rx);
  const sl = Math.sin(rx);
  return (u, v, d, out) => {
    const f = d * cl - v * sl;
    out[0] = o[0] + c * f - s * u;
    out[1] = o[1] + v * cl + d * sl;
    out[2] = o[2] - s * f - c * u;
    return out;
  };
}
const shifted = (place, u0, v0, d0) => (u, v, d, out) => place(u + u0, v + v0, d + d0, out);

// ---- soft shapes

/** Rounded rectangle, anticlockwise seen from outside. Long sides are split so they can follow a curved surface. */
export function roundRect(w, h, r, { step = 0.03, corner = 3, topCut = 0 } = {}) {
  const pts = [];
  const hw = w / 2;
  const hh = h / 2;
  const rr = Math.min(r, hw * 0.95, hh * 0.95);
  const corners = [[hw - rr, -hh + rr, -PI / 2], [hw - rr, hh - rr, 0], [-hw + rr, hh - rr, PI / 2], [-hw + rr, -hh + rr, PI]];
  corners.forEach(([cx, cy, a0], k) => {
    const cut = topCut > 0 && (k === 1 || k === 2);
    const ring = [];
    if (cut) { // sloping upper corner of a rifle plate
      const sx = k === 1 ? 1 : -1;
      const low = [sx * hw, hh - topCut * 1.35];
      const high = [sx * (hw - topCut), hh];
      ring.push(...(k === 1 ? [low, high] : [high, low]));
    } else for (let i = 0; i <= corner; i++) ring.push([cx + rr * Math.cos(a0 + (i / corner) * PI / 2), cy + rr * Math.sin(a0 + (i / corner) * PI / 2)]);
    const prev = pts[pts.length - 1];
    if (prev) split(prev, ring[0]);
    pts.push(ring[0]);
    for (let i = 1; i < ring.length; i++) { split(ring[i - 1], ring[i]); pts.push(ring[i]); }
  });
  split(pts[pts.length - 1], pts[0]);
  return pts;
  function split(a, b) {
    const n = Math.floor(Math.hypot(b[0] - a[0], b[1] - a[1]) / step);
    for (let i = 1; i <= n; i++) pts.push([lerp(a[0], b[0], i / (n + 1)), lerp(a[1], b[1], i / (n + 1))]);
  }
}

/**
 * Stuffed or padded slab on `place`: side wall, rounded edge, slightly domed face.
 * `t` thickness, `edge` rounding, `puff` how much the middle stands out, `sink` how far it reaches into what is below.
 * The rim is worn lighter and the foot is darker, as on real nylon and canvas.
 */
export function softPad(place, outline, { t = 0.01, edge = 0.004, puff = 0, sink = 0.004, fills = 2, foot = 0.5, taper = 0, rim = 1.16 } = {}) {
  const n = outline.length;
  const e = Math.min(edge, t * 0.9);
  // inward direction at each corner
  const inw = outline.map((p, i) => {
    const a = outline[(i + n - 1) % n];
    const b = outline[(i + 1) % n];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    return [-(b[1] - a[1]) / l, (b[0] - a[0]) / l];
  });
  let cu = 0;
  let cv = 0;
  for (const p of outline) { cu += p[0] / n; cv += p[1] / n; }
  // rings: [inset, depth, shade]
  const rings = [[-taper, -sink, foot], [-taper * 0.6, Math.min(0.0015, t * 0.3), foot + 0.12], [0, t - e, 0.96], [e * 0.3, t - e * 0.3, rim], [e, t, (1 + rim) / 2]];
  const pos = [];
  const col = [];
  const idx = [];
  const add = (u, v, d, s) => { place(u, v, d, _p); pos.push(_p[0], _p[1], _p[2]); col.push(s, s, s); };
  for (const [ins, d, s] of rings) outline.forEach((p, i) => add(p[0] + inw[i][0] * ins, p[1] + inw[i][1] * ins, d, s));
  for (let f = 1; f <= fills; f++) {
    const k = 1 - f / (fills + 1);
    outline.forEach((p, i) => {
      const u = cu + (p[0] + inw[i][0] * e - cu) * k;
      const v = cv + (p[1] + inw[i][1] * e - cv) * k;
      add(u, v, t + puff * (1 - k * k), 1);
    });
  }
  add(cu, cv, t + puff, 1);
  const R = rings.length + fills;
  for (let r = 1; r < R; r++) {
    for (let i = 0; i < n; i++) {
      const a = (r - 1) * n + i;
      const b = (r - 1) * n + ((i + 1) % n);
      idx.push(a, b, a + n, b, b + n, a + n);
    }
  }
  const c = R * n;
  for (let i = 0; i < n; i++) idx.push(c - n + i, c - n + ((i + 1) % n), c);
  return finish(pos, col, idx);
}

/** Strap of the given width along `path`, a list of [point, outward normal]. The edges are turned in. */
export function band(path, width, t, { closed = false, sink = 0.002, shade = null, mid = 1.1 } = {}) {
  const prof = [[-0.5, -sink], [-0.5, t * 0.55], [-0.42, t], [0, t], [0.42, t], [0.5, t * 0.55], [0.5, -sink]];
  const tone = [0.55, 0.85, 0.72, mid, 0.72, 0.85, 0.55]; // stitched seam near each edge
  const m = prof.length;
  const n = path.length;
  const pos = [];
  const col = [];
  const idx = [];
  const T = new THREE.Vector3();
  const N = new THREE.Vector3();
  const S = new THREE.Vector3();
  for (let i = 0; i < n; i++) {
    const a = path[closed ? (i + n - 1) % n : Math.max(0, i - 1)][0];
    const b = path[closed ? (i + 1) % n : Math.min(n - 1, i + 1)][0];
    T.set(b[0] - a[0], b[1] - a[1], b[2] - a[2]).normalize();
    N.fromArray(path[i][1]);
    N.addScaledVector(T, -N.dot(T)).normalize();
    S.crossVectors(T, N);
    const p = path[i][0];
    const lift = path[i][2] || 0;
    prof.forEach(([w, d], k) => {
      const dd = d + lift;
      pos.push(p[0] + S.x * w * width + N.x * dd, p[1] + S.y * w * width + N.y * dd, p[2] + S.z * w * width + N.z * dd);
      const s = tone[k] * (shade ? shade(i) : 1);
      col.push(s, s, s);
    });
    if (i === 0 && !closed) continue;
    const q = i === 0 ? n - 1 : i - 1;
    for (let k = 0; k < m - 1; k++) {
      const a0 = q * m + k;
      const b0 = i * m + k;
      idx.push(a0, a0 + 1, b0, a0 + 1, b0 + 1, b0);
    }
  }
  return finish(pos, col, idx);
}

function finish(pos, col, idx) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

const at = (place, u, v, d) => place(u, v, d, [0, 0, 0]);
/** Path over a placed surface through [u, v, lift?] points, with its normals. */
function pathOn(place, pts, d = 0, steps = 8) {
  const out = [];
  for (let i = 0; i < pts.length - 1; i++) {
    for (let k = i === 0 ? 0 : 1; k <= steps; k++) {
      const t = k / steps;
      const u = lerp(pts[i][0], pts[i + 1][0], t);
      const v = lerp(pts[i][1], pts[i + 1][1], t);
      const dd = d + lerp(pts[i][2] || 0, pts[i + 1][2] || 0, t);
      const p = at(place, u, v, dd);
      const q = at(place, u, v, dd + 0.01);
      out.push([p, [(q[0] - p[0]) * 100, (q[1] - p[1]) * 100, (q[2] - p[2]) * 100]]);
    }
  }
  return out;
}

/** Row of 25 mm webbing sewn down every 38 mm: gear loops onto the raised parts. */
function webbing(place, w, v, d) {
  const n = Math.max(2, Math.round(w / 0.0345));
  const path = [];
  for (let i = 0; i <= n * 4; i++) {
    const u = -w / 2 + (w * i) / (n * 4);
    const up = i % 4 === 0 ? 0 : i % 4 === 2 ? 0.0032 : 0.0026;
    const p = at(place, u, v, d + 0.0006 + up);
    const q = at(place, u, v, d + 0.0106 + up);
    path.push([p, [(q[0] - p[0]) * 100, (q[1] - p[1]) * 100, (q[2] - p[2]) * 100]]);
  }
  return band(path, 0.0227, 0.0016, { sink: 0.004, shade: (i) => (i % 4 === 0 ? 0.5 : 1) });
}

/** Path on the trunk through [y, th] points, spline-smoothed, `lift` above the cloth. */
function overTrunk(surf, pts, lift, n = 28) {
  const curve = new THREE.CatmullRomCurve3(pts.map(([y, th]) => new THREE.Vector3(y, th, 0)), false, 'centripetal');
  const out = [];
  for (let i = 0; i <= n; i++) {
    const c = curve.getPoint(i / n);
    const pl = onCloth(surf, c.x, c.y);
    const p = at(pl, 0, 0, lift);
    const q = at(pl, 0, 0, lift + 0.01);
    out.push([p, [(q[0] - p[0]) * 100, (q[1] - p[1]) * 100, (q[2] - p[2]) * 100]]);
  }
  return out;
}

/** Angle at which the trunk at height y is |z| from the middle, in front (or behind). */
function angleAt(surf, y, z, front) {
  let lo = 0;
  let hi = PI / 2;
  for (let i = 0; i < 24; i++) {
    const m = (lo + hi) / 2;
    surf(y, m, _w);
    if (_w[1] < Math.abs(z)) lo = m; else hi = m;
  }
  const th = front ? lo : PI - lo;
  return z < 0 ? -th : th;
}

// ---- the outfit

/** Seat of the push-to-talk box: its place on the left shoulder strap and the height of its middle above the shirt. */
export function pttSeat(team, role, bulk, lite) {
  const smooth = trunkSurface(bulk, 0);
  const place = onCloth(smooth, 0.262, angleAt(smooth, 0.262, -0.100 * bulk, true));
  // outer face of the strap under it: padded vest strap (with a second web on top), or the thin strap of a chest rig
  const strap = team === 1 || role === 0 ? (lite ? 0.0165 : 0.0185) : (lite ? 0.0050 : 0.0080); // the straight pieces of the low tier lie deeper
  return { place, d: strap + 0.0075 }; // half its depth, pressed 1.5 mm in
}

/** Adds shirt, armour, pouches and belt to the part list `L`. Boxes and cylinders come from `ops_gear.js` through `kit`. */
export function buildOutfit(L, { team, role, bulk, lite, kit }) {
  const { part, chamferBox } = kit;
  const blue = team === 1;
  const heavy = role === 0;
  const web = blue ? MID_CORDURA : MID_CANVAS;
  const C = blue
    ? { shirt: CT_SHIRT, vest: COL.ctVest, pouch: COL.pouch, strap: CT_WEB, web: CT_WEB, belt: CT_WEB }
    : { shirt: COL.tFatigue, vest: COL.tVest, pouch: COL.tPouch, strap: T_STRAP, web: T_STRAP, belt: COL.tBoot };
  const accent = blue ? COL.ctAzure : COL.tCrimsonBright;
  // Use muted brick-oxblood cloth on Red shoulder flashes instead of bright UI teamRed pink.
  const teamHex = blue ? PALETTE.teamBlue : COL.tCrimsonBright;
  const add = (bone, g, hex, mat, matId, ao = 1, glow = 0) => part(L, bone, g, hex, glow, 0, 0, 0, 0, 0, 0, 1, 1, 1, mat[0], mat[1], matId, ao);
  const chest = (g, hex, mat, matId, ao) => add(B_CHEST, g, hex, mat, matId, ao);
  const RR = (w, h, r, o) => roundRect(w, h, r, lite ? { ...o, step: 0.06, corner: 1 } : o);
  const pad = (place, w, h, r, o, ro) => softPad(place, RR(w, h, r, ro), lite ? { ...o, fills: 1 } : o);
  const bolt = (bone, geom, place, u, v, d, hex, mat, matId, turn = 0) => { // hard part standing on a placed surface, its local +X pointing out
    const o = new THREE.Vector3(...at(place, u, v, d));
    const X = new THREE.Vector3(...at(place, u, v, d + 0.01)).sub(o).normalize();
    const Y = new THREE.Vector3(...at(place, u, v + 0.005, d)).sub(o);
    Y.addScaledVector(X, -Y.dot(X)).normalize().applyAxisAngle(X, turn);
    const Z = new THREE.Vector3().crossVectors(X, Y);
    geom.applyMatrix4(new THREE.Matrix4().makeBasis(X, Y, Z).setPosition(o));
    add(bone, geom, hex, mat, matId);
  };

  const smooth = trunkSurface(bulk, 0);

  // ---- shirt (Blue, tucked in) or field jacket (Red)
  chest(buildTrunk(bulk, lite), C.shirt, MAT_FATIGUE, MID_RIPSTOP, 0.96);
  L[L.length - 1].bone2 = B_PELVIS;

  /** Pouch with a flap, sewn on. w, h in body units, t = depth. */
  const pouch = (bone, place, w, h, t, { hex = C.pouch, flap = 0.42, puff = 0.004, snap = true, mid = web } = {}) => {
    add(bone, pad(place, w, h, 0.010, { t, edge: 0.009, puff, foot: 0.45 }), hex, MAT_ARMOR, mid, 0.94);
    if (flap <= 0) return;
    const fh = h * flap;
    // the flap closes over the top edge, so its upper end is as deep as the pouch
    add(bone, pad(shifted(place, 0, h / 2 - fh / 2 + 0.004, 0), w + 0.007, fh, 0.008, { t: t + 0.006, edge: 0.005, puff: puff + 0.001, foot: 0.7, sink: 0 }), hex, MAT_ARMOR, mid, 1.0);
    if (lite) return;
    // pull tab and press stud
    add(bone, pad(shifted(place, 0, h / 2 - fh + 0.002, t + 0.005), 0.017, 0.026, 0.004, { t: 0.0035, edge: 0.0015 }), C.strap, MAT_ARMOR, web, 0.9);
    if (snap) bolt(bone, new THREE.CylinderGeometry(0.0046, 0.0052, 0.0028, 10).rotateZ(-PI / 2), place, 0, h / 2 - fh + 0.004, t + 0.0096, blue ? COL.gunDark : COL.brass, blue ? MAT_GUN : MAT_STEEL, blue ? MID_GUNMETAL : MID_STEEL);
  };

  // ---- over the shoulders: straps from front to back at a fixed distance from the neck
  const shoulderStrap = (z, y0, y1, width, t, lift, hex) => {
    const s = Math.sign(z);
    const pts = [];
    for (const y of [y0, 0.29, 0.316]) pts.push([y, angleAt(smooth, y, z, true)]);
    pts.push([0.3275, s * PI / 2]);
    for (const y of [0.316, 0.29, y1]) pts.push([y, angleAt(smooth, y, z, false)]);
    const g = band(overTrunk(smooth, pts, lift, lite ? 10 : 30), width, t);
    chest(g, hex, MAT_ARMOR, web, 0.96);
  };
  const zStrap = 0.100 * bulk;
  const flash = (z, w, lift) => { // team colour on top of each shoulder: what the usual camera sees
    const path = overTrunk(smooth, [[0.314, angleAt(smooth, 0.314, z, true)], [0.3275, Math.sign(z) * PI / 2], [0.314, angleAt(smooth, 0.314, z, false)]], lift, lite ? 6 : 14);
    chest(band(path, w, 0.003, { mid: 1 }), teamHex, MAT_FATIGUE, MID_PATCH);
  };

  let front;
  let rear;
  if (blue || heavy) {
    // ---- plate carrier: medium rifle plates (24 x 32 cm) in flat bags, a 15 cm cummerbund and padded straps
    const wBag = (blue ? 0.238 : 0.262) * lerp(1, bulk, 0.6);
    const hBag = blue ? 0.292 : 0.306;
    const yBag = 0.296 - hBag / 2;
    const tBag = blue ? 0.027 : 0.030;
    front = onPlate(1, 0.1310, 0.10, 1.15);
    rear = onPlate(-1, 0.1235, 0.03, 0.95);
    for (const face of [front, rear]) {
      chest(pad(shifted(face, 0, yBag, 0), wBag, hBag, 0.022, { t: tBag, edge: 0.009, puff: 0.003, fills: 3, foot: 0.4, sink: 0.012 }, { topCut: 0.052 }), C.vest, MAT_ARMOR, web, 0.98);
      // bound edge
      if (!lite) {
        const o = roundRect(wBag + 0.002, hBag + 0.002, 0.022, { topCut: 0.052 });
        chest(band(o.map(([u, v]) => { const p = at(face, u, v + yBag, tBag * 0.5); const q = at(face, u * 1.05, v * 1.05 + yBag, tBag * 0.5); return [p, [q[0] - p[0], q[1] - p[1], q[2] - p[2]]]; }), 0.010, 0.0022, { closed: true }), C.strap, MAT_ARMOR, web, 0.92);
      }
    }
    // cummerbund, seen in the gap between the two bags
    for (const s of [-1, 1]) {
      const side = onCloth(smooth, 0.088, s * PI / 2);
      chest(pad(side, 0.215, 0.132, 0.010, { t: 0.011, edge: 0.004, foot: 0.45 }), C.vest, MAT_ARMOR, web, 0.88);
      if (!lite) for (const v of [-0.044, 0, 0.044]) chest(webbing(side, 0.200, v, 0.011), C.web, MAT_ARMOR, web, 0.86);
    }
    for (const s of [-1, 1]) {
      shoulderStrap(s * zStrap, 0.262, 0.262, 0.056, 0.0125, 0.004, C.vest);
      if (!lite) shoulderStrap(s * zStrap, 0.262, 0.262, 0.024, 0.0030, 0.0155, C.strap);
      if (role !== 2) flash(s * zStrap, 0.042, 0.0195); // the Scout's lie on the mantle
    }
    const F = (v, d = 0) => shifted(front, 0, v, tBag + d);
    const B = (v, d = 0) => shifted(rear, 0, v, tBag + d);
    const rows = lite ? [] : [0.029, 0.072, 0.115, 0.158, 0.201];
    for (const v of rows) {
      chest(webbing(B(v), wBag - 0.030, 0, 0.001), C.web, MAT_ARMOR, web, 0.92);
      if (v < 0.21) chest(webbing(F(v), wBag - 0.026, 0, 0.001), C.web, MAT_ARMOR, web, 0.92);
    }
    if (blue) {
      // three open-topped rifle magazine pouches with bungee straps
      for (let k = -1; k <= 1; k++) {
        const u = k * 0.0775;
        const pl = shifted(front, u, 0.070, tBag);
        chest(pad(pl, 0.0715, 0.112, 0.008, { t: 0.030, edge: 0.007, puff: 0.003, foot: 0.4 }), C.pouch, MAT_ARMOR, web, 0.95);
        for (const [dd, dv] of lite ? [[0.013, 0.074]] : [[0.0085, 0.078], [0.0215, 0.070]]) {
          bolt(B_CHEST, chamferBox(0.0115, 0.050, 0.057, 0.003), pl, 0, dv - 0.012, dd, COL.gunPoly, MAT_FDE, MID_POLYMER);
        }
        chest(band(pathOn(pl, [[0, 0.018, 0.033], [0, 0.050, 0.0345], [0, 0.094, 0.030], [0, 0.0965, 0.012]], 0, 3), 0.012, 0.0028), C.strap, MAT_RUBBER, MID_RUBBER, 1);
        if (!lite) chest(pad(shifted(pl, 0, 0.016, 0.032), 0.020, 0.020, 0.004, { t: 0.004, edge: 0.002 }), C.strap, MAT_RUBBER, MID_CORDURA, 0.9);
      }
    } else {
      // two rows of plate pockets on a Soviet-type armour vest, each closed by a flap
      const cols = [-1, 0, 1];
      for (const k of cols) pouch(B_CHEST, shifted(front, k * 0.0840 * bulk, 0.066, tBag), 0.080 * bulk, 0.104, 0.024, { hex: C.pouch, flap: 0.36 });
      for (const k of cols) pouch(B_CHEST, shifted(front, k * 0.0800 * bulk * (1 - Math.abs(k) * 0.12), 0.226, tBag), 0.074, 0.062, 0.013, { hex: C.vest, flap: 0.45, puff: 0.002 });
      for (const k of [-1, 1]) pouch(B_CHEST, shifted(rear, k * 0.062 * bulk, 0.070, tBag), 0.104, 0.110, 0.022, { flap: 0.36 });
    }
    // team name tape and patch
    const tape = blue ? [front, 0.0, 0.2475, 0.108, 0.034] : [front, 0.0, 0.2745, 0.094, 0.028];
    if (role !== 1) chest(pad(shifted(tape[0], tape[1], tape[2], tBag), tape[3], tape[4], 0.003, { t: 0.004, edge: 0.0015, foot: 0.8 }), accent, MAT_FATIGUE, MID_PATCH);
    chest(pad(shifted(rear, 0, 0.2425, tBag), 0.170 * bulk, 0.046, 0.003, { t: 0.004, edge: 0.0015, foot: 0.8 }), accent, MAT_FATIGUE, MID_PATCH);
    // drag handle
    chest(band(pathOn(rear, [[-0.050, 0.278, 0], [-0.034, 0.279, 0.011], [0.034, 0.279, 0.011], [0.050, 0.278, 0]], tBag, 4), 0.022, 0.0045), C.strap, MAT_ARMOR, web, 1);
    if (blue) {
      // radio in a side pouch, utility pouch on the other side
      const left = onCloth(smooth, 0.092, -1.32);
      chest(pad(left, 0.060, 0.106, 0.008, { t: 0.041, edge: 0.007, puff: 0.002 }), C.pouch, MAT_ARMOR, web, 0.94);
      bolt(B_CHEST, chamferBox(0.030, 0.050, 0.050, 0.005), left, 0, 0.054, 0.022, COL.gunDark, MAT_GUN, MID_POLYMER);
      bolt(B_CHEST, new THREE.CylinderGeometry(0.0065, 0.0065, 0.016, 10), left, -0.012, 0.086, 0.020, COL.gun, MAT_GUN, MID_GUNMETAL);
      bolt(B_CHEST, new THREE.CylinderGeometry(0.0040, 0.0060, 0.120, 8), left, 0.013, 0.138, 0.024, COL.gunDark, MAT_RUBBER, MID_RUBBER);
      if (!lite) chest(band(pathOn(left, [[-0.012, 0.030, 0.043], [-0.012, 0.078, 0.038]], 0, 2), 0.011, 0.0025), C.strap, MAT_RUBBER, MID_RUBBER, 1);
      if (!heavy) {
        const right = onCloth(smooth, 0.090, 1.42);
        pouch(B_CHEST, right, 0.104, 0.112, 0.040, { flap: 0.40, puff: 0.005 });
        chest(pad(shifted(right, 0, -0.026, 0.043), 0.054, 0.034, 0.003, { t: 0.004, edge: 0.0015 }), COL.ctAzureDark, MAT_FATIGUE, MID_PATCH);
      }
    }
  } else {
    // ---- canvas chest rig over the field jacket: tall pouches with flaps, small side pouches, thin crossed straps
    const scout = role === 2;
    const wide = onCloth(smooth, 0.075, 0);
    front = (u, v, d, out) => wide(u, v - 0.075, d, out);
    rear = onPlate(-1, 0.1190, 0.05, 0.95);
    chest(pad(wide, 0.350, 0.158, 0.010, { t: 0.006, edge: 0.003, foot: 0.5 }, { step: 0.018 }), C.vest, MAT_ARMOR, web, 0.94);
    const cells = scout ? [-1.5, -0.5, 0.5, 1.5] : [-1, 0, 1];
    const wc = scout ? 0.064 : 0.080;
    for (const k of cells) pouch(B_CHEST, shifted(wide, k * (wc + 0.005), scout ? 0.004 : 0.010, 0.006), wc, scout ? 0.136 : 0.180, scout ? 0.030 : 0.036, { flap: scout ? 0.44 : 0.40, puff: 0.005 });
    for (const s of [-1, 1]) {
      const th = s * 1.36;
      pouch(B_CHEST, onCloth(smooth, 0.066, th), 0.062, 0.092, 0.034, { flap: 0.42 });
      shoulderStrap(s * 0.096, 0.140, 0.240, 0.032, 0.0040, 0.004, C.strap);
      // the straps cross on the back and meet the waist strap on the other side
      const a = angleAt(smooth, 0.240, s * 0.096, false);
      chest(band(overTrunk(smooth, [[0.246, a], [0.175, s * (PI - 0.18)], [0.150, s * (PI + 0.05)], [0.080, s * PI + s * 0.62]], 0.004 + (s > 0 ? 0.004 : 0), lite ? 6 : 16), 0.032, 0.0035), C.strap, MAT_ARMOR, web, 0.95);
      if (role !== 2) flash(s * 0.100, 0.040, 0.0085);
    }
    chest(band(overTrunk(smooth, [[0.070, 1.25], [0.072, 1.9], [0.074, PI], [0.072, TAU - 1.9], [0.070, TAU - 1.25]], 0.004, lite ? 12 : 26), 0.032, 0.0035), C.strap, MAT_ARMOR, web, 0.95);
    if (!lite) bolt(B_CHEST, chamferBox(0.008, 0.040, 0.034, 0.003), onCloth(smooth, 0.074, PI), 0, 0, 0.012, COL.steel, MAT_STEEL, MID_STEEL);
    // jacket front: button strip and two chest pockets above the rig
    const fly = onCloth(smooth, 0.215, 0);
    chest(pad(fly, 0.034, 0.190, 0.003, { t: 0.0035, edge: 0.0015, foot: 0.7 }), C.shirt, MAT_FATIGUE, MID_RIPSTOP, 0.98);
    if (!lite) for (const v of [-0.03, 0.03, 0.085]) bolt(B_CHEST, new THREE.CylinderGeometry(0.0058, 0.0058, 0.003, 10).rotateZ(-PI / 2), fly, 0, v, 0.0045, 0x3a3424, MAT_FDE, MID_POLYMER);
    for (const s of [-1, 1]) {
      const pk = onCloth(smooth, 0.205, s * 0.62);
      chest(pad(pk, 0.088, 0.086, 0.007, { t: 0.0055, edge: 0.0025, puff: 0.004, foot: 0.62 }), C.shirt, MAT_FATIGUE, MID_RIPSTOP, 0.98);
      chest(pad(shifted(pk, 0, 0.030, 0.0035), 0.093, 0.034, 0.006, { t: 0.0065, edge: 0.0022, puff: 0.001, foot: 0.62 }), C.shirt, MAT_FATIGUE, MID_RIPSTOP, 1);
    }
    if (role === 1) chest(pad(shifted(onCloth(smooth, 0.232, 0.62), 0, 0, 0.010), 0.052, 0.022, 0.002, { t: 0.0035, edge: 0.0012 }), accent, MAT_FATIGUE, MID_PATCH);
    chest(pad(shifted(rear, 0, 0.250, 0.002), 0.150, 0.044, 0.003, { t: 0.0045, edge: 0.0015, foot: 0.8 }), accent, MAT_FATIGUE, MID_PATCH);
  }

  // ---- role loads on the chest
  const tFront = blue || heavy ? (blue ? 0.027 : 0.030) : 0;
  if (heavy) {
    // elastic card with five shotgun shells
    const card = shifted(front, 0, blue ? 0.1775 : 0.1580, tFront);
    chest(pad(card, 0.196, 0.050, 0.004, { t: 0.005, edge: 0.002 }), C.strap, MAT_ARMOR, MID_CORDURA, 0.85);
    for (let k = -2; k <= 2; k++) {
      bolt(B_CHEST, new THREE.CylinderGeometry(0.0100, 0.0100, 0.052, 10), card, k * 0.037, 0.002, 0.0145, COL.shellRed, MAT_FDE, MID_POLYMER);
      bolt(B_CHEST, new THREE.CylinderGeometry(0.0108, 0.0108, 0.015, 10), card, k * 0.037, 0.031, 0.0145, COL.brass, MAT_STEEL, MID_STEEL);
      chest(band(pathOn(card, [[k * 0.037 - 0.0165, 0, 0.004], [k * 0.037 - 0.010, 0, 0.022], [k * 0.037, 0, 0.0255], [k * 0.037 + 0.010, 0, 0.022], [k * 0.037 + 0.0165, 0, 0.004]], 0, 2), 0.020, 0.0016), C.strap, MAT_RUBBER, MID_CORDURA, 1);
    }
  } else if (role === 1) {
    // three smoke grenades in elastic loops: M18 size, 6 x 14 cm
    const y = 0.196;
    const x0 = blue ? 0.027 : 0.005;
    for (let k = -1; k <= 1; k++) {
      const pl = shifted(front, k * 0.063, y, x0);
      bolt(B_CHEST, new THREE.CylinderGeometry(0.0255, 0.0255, 0.092, lite ? 10 : 18), pl, 0, 0, 0.024, blue ? COL.canister : 0x5a5f4b, [0.55, 0.35], MID_GUNMETAL);
      bolt(B_CHEST, new THREE.CylinderGeometry(0.0262, 0.0262, 0.017, lite ? 10 : 18, 1, true), pl, 0, 0.026, 0.024, accent, MAT_FATIGUE, MID_PATCH);
      bolt(B_CHEST, new THREE.CylinderGeometry(0.0110, 0.0150, 0.018, 12), pl, 0, 0.054, 0.024, COL.steel, MAT_STEEL, MID_STEEL);
      if (!lite) {
        bolt(B_CHEST, chamferBox(0.0030, 0.066, 0.012, 0.001), pl, 0, 0.034, 0.0515, COL.steel, MAT_STEEL, MID_STEEL);
        bolt(B_CHEST, new THREE.TorusGeometry(0.0105, 0.0013, 5, 14).rotateY(PI / 2), pl, 0.018, 0.058, 0.034, COL.steel, MAT_STEEL, MID_STEEL);
      }
      chest(band(pathOn(pl, [[-0.031, -0.014, 0.002], [-0.0235, -0.014, 0.034], [0, -0.014, 0.0515], [0.0235, -0.014, 0.034], [0.031, -0.014, 0.002]], 0, 4), 0.030, 0.0022), C.strap, MAT_ARMOR, web, 0.95);
    }
  }
  // chemical light (Blue) or taped flare (Red)
  if (blue && role !== 1) bolt(B_CHEST, new THREE.CylinderGeometry(0.0062, 0.0062, 0.092, 8), front, 0.082, role === 0 ? 0.226 : 0.200, tFront + 0.008, COL.chemlight, MAT_FDE, MID_POLYMER, 0.12);
  if (!blue && role === 2) bolt(B_CHEST, new THREE.CylinderGeometry(0.0110, 0.0110, 0.100, 10), front, -0.120, 0.170, 0.030, COL.tCrimsonBright, MAT_FDE, MID_POLYMER, 0.1);

  // push-to-talk button on the left strap (the hand reaches for PTT_LOCAL_*)
  const { place: ptt, d: dPtt } = pttSeat(team, role, bulk, lite);
  bolt(B_CHEST, chamferBox(0.018, 0.044, 0.034, 0.005), ptt, 0, 0, dPtt, COL.gunDark, MAT_GUN, MID_POLYMER);
  bolt(B_CHEST, new THREE.CylinderGeometry(0.0085, 0.0095, 0.006, 12).rotateZ(-PI / 2), ptt, 0, 0.004, dPtt + 0.011, COL.gun, MAT_RUBBER, MID_RUBBER);

  // ---- two-point sling, a flat 25 mm strap
  const vest = blue || heavy;
  const out = vest ? 0.044 : 0.010;
  const sling = [[0.300, 1.10, 0.020], [0.240, 0.62, out], [0.165, 0.02, vest ? (heavy ? 0.060 : 0.050) : 0.050], [0.100, -0.75, vest ? 0.040 : 0.044], [0.075, -1.55, vest && blue ? 0.050 : 0.044], [0.110, -2.35, out], [0.190, -2.95, out], [0.270, -3.95, out], [0.318, -4.60, 0.022]];
  // the end is one turn away from the start in angle, so it closes there
  const loop = new THREE.CatmullRomCurve3([...sling, [0.300, 1.10 - TAU, 0.020]].map((q) => new THREE.Vector3(...q)), false, 'centripetal');
  const nS = lite ? 20 : 56;
  const ringS = [];
  for (let i = 0; i < nS; i++) {
    const q = loop.getPoint(i / nS);
    const pl = onCloth(smooth, q.x, q.y);
    const p = at(pl, 0, 0, q.z);
    const n = at(pl, 0, 0, q.z + 0.01);
    ringS.push([p, [(n[0] - p[0]) * 100, (n[1] - p[1]) * 100, (n[2] - p[2]) * 100]]);
  }
  chest(band(ringS, 0.024, 0.0028, { closed: true, sink: 0.001 }), blue ? COL.pad : T_STRAP, MAT_ARMOR, web, 1);

  // ---- neck: scarf in loose turns (Red)
  if (!blue) chest(buildScarf(lite), COL.tShemagh, MAT_FATIGUE, MID_SHEMAGH, 1);

  buildBelt(L, { blue, bulk, lite, C, web, add, pad, pouch, bolt, chamferBox });
}

// Shemagh wound twice around the neck: a ring whose cross-section is three soft rolls, folded unevenly.
function buildScarf(lite) {
  const around = lite ? 20 : 64;
  const rows = lite ? 8 : 20;
  const cols = around + 1;
  const pos = [];
  const col = [];
  const idx = [];
  for (let r = 0; r < rows; r++) {
    const v = r / (rows - 1);
    for (let c = 0; c < cols; c++) {
      const th = ((c % around) / around) * TAU;
      const roll = v * 3 + 0.22 * Math.sin(th + 0.7) + 0.12 * Math.sin(3 * th + 1.9);
      const lobe = Math.abs(Math.sin(PI * roll));
      const front = 0.5 + 0.5 * Math.cos(th - 0.2);
      const wrinkle = 0.0026 * Math.sin(9 * th + 5 * v + 1.3 * Math.sin(3 * th)) + 0.0018 * Math.sin(17 * th - 7 * v);
      const base = lerp(0.063, 0.100 + 0.014 * front, smooth01(v));
      const rad = base + 0.013 * Math.sqrt(lobe) + wrinkle * smooth01(v * 5);
      const y = NECK_Y - 0.004 - v * (0.066 + 0.030 * front) + 0.004 * Math.sin(2 * th + 0.5);
      pos.push(0.006 + Math.cos(th) * rad * 0.98, y, Math.sin(th) * rad * 1.10);
      const s = lerp(0.42, 1.05, Math.sqrt(lobe));
      col.push(s, s, s);
      if (r === 0 || c === around) continue;
      const a = (r - 1) * cols + c;
      idx.push(a, a + 1, a + cols, a + 1, a + cols + 1, a + cols);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  return closeSeam(g, cols);
}

/** Scout's mantle: camouflage cloth thrown over the shoulders, open at the front, with a rolled collar and a ragged hem. */
export function buildMantle(bulk, lite) {
  const base = trunkSurface(bulk, 0);
  const around = lite ? 22 : 72;
  const rows = lite ? 9 : 22;
  const cols = around + 3; // plus a turned-in edge on both sides of the opening
  // half angle left open over the chest: a loose, uneven V that is closed at the throat
  const open = (v) => 0.16 + 0.78 * smooth01((v - 0.12) / 0.85) + 0.05 * Math.sin(11 * v + 0.6);
  const pos = [];
  const col = [];
  const idx = [];
  const surf = (v, th, out) => {
    // v: 0 = top of the collar, 1 = hem. It hangs lower at the back and over the shoulders.
    const side = Math.abs(Math.sin(th));
    const back = 0.5 - 0.5 * Math.cos(th);
    const hem = 0.232 - 0.020 * side - 0.032 * back + 0.007 * Math.sin(7 * th) + 0.005 * Math.sin(13 * th + 1);
    const t = smooth01((v - 0.22) / 0.78);
    const y = lerp(NECK_Y + 0.006 - 0.050 * (v / 0.22), hem, t * 0.985 + 0.015 * v);
    const yy = v < 0.22 ? NECK_Y + 0.006 - 0.050 * (v / 0.22) : Math.min(NECK_Y - 0.044, y);
    base(yy, th, _w);
    const len = Math.hypot(_w[0], _w[1]) || 1;
    const collar = Math.exp(-(((v - 0.16) / 0.10) ** 2));
    // folds run from the neck down and outward, deeper toward the hem
    const f = (0.004 + 0.010 * t) * (1 - 0.55 * side * side) * (Math.sin(9 * th + 3.2 * t + 1.6 * Math.sin(2 * th)) * 0.6 + Math.sin(17 * th - 4 * t + 0.8) * 0.3);
    const lift = 0.012 + 0.030 * collar + (0.002 + 0.010 * back) * t + f + 0.006 * Math.sin(5 * th + 1) * collar;
    out[0] = _w[0] * (1 + lift / len);
    out[1] = yy + 0.010 * smooth01((v - 0.22) / 0.2) * (1 - t) + lift * 0.35 * (1 - t);
    out[2] = _w[1] * (1 + lift / len);
    return clamp(0.92 + f * 34 - 0.45 * Math.exp(-(((v - 0.30) / 0.05) ** 2)), 0.45, 1.1);
  };
  const p = [0, 0, 0];
  // outer face, then the turned-in hem
  for (let r = 0; r <= rows; r++) {
    for (let c = 0; c < cols; c++) {
      const last = r === rows;
      const v = last ? 0.97 : r / (rows - 1);
      const rim = c === 0 || c === cols - 1;
      const gap = open(v) + (rim ? 0.02 : 0);
      const th = gap + ((clamp(c, 1, around + 1) - 1) / around) * (TAU - 2 * gap);
      const s = surf(v, th, p) * (rim ? 0.55 : 1);
      const k = last || rim ? 0.93 : 1;
      pos.push(p[0] * k, p[1], p[2] * k);
      col.push(s * (last ? 0.5 : 1), s * (last ? 0.5 : 1), s * (last ? 0.5 : 1));
      if (r === 0 || c === cols - 1) continue;
      const a = (r - 1) * cols + c;
      idx.push(a, a + 1, a + cols, a + 1, a + cols + 1, a + cols);
    }
  }
  const cloth = finish(pos, col, idx);
  // team colour on both shoulders, on top of the cloth
  const flashes = [-1, 1].map((s) => {
    const path = [];
    for (let i = 0; i <= 6; i++) {
      const th = s * (PI / 2 + (i / 6 - 0.5) * 0.62);
      const a = surf(0.33, (th + TAU) % TAU, p) && [...p];
      const b = surf(0.43, (th + TAU) % TAU, p) && [...p];
      const T = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
      const l = Math.hypot(...T);
      const h = Math.hypot(a[0], a[2]);
      // normal: up and out, across the slope
      const nh = -T[1] / l;
      const nv = Math.hypot(T[0], T[2]) / l;
      path.push([[a[0], a[1] + 0.006, a[2]], [(a[0] / h) * nh, nv, (a[2] / h) * nh]]);
    }
    return band(s > 0 ? path.reverse() : path, 0.040, 0.004, { mid: 1 }); // pure team colour
  });
  return { cloth, flashes };
}

/** Outline of the belt (pelvis frame), the same hoop the trousers make together; `off` outside it. */
export function beltSurface(bulk) {
  return (y, th, out, off = 0) => {
    const c = Math.cos(th);
    const s = Math.sin(th);
    out[0] = Math.sign(c) * Math.abs(c) ** 0.76 * ((c > 0 ? 0.1145 : 0.1235) + off);
    out[1] = Math.sign(s) * Math.abs(s) ** 0.86 * (HIP_W + 0.0675 * bulk + 0.002 + off);
    out[2] = 1;
    return out;
  };
}

function buildBelt(L, { blue, bulk, lite, C, web, add, pad, pouch, bolt, chamferBox }) {
  const surf = beltSurface(bulk);
  const pelvis = (g, hex, mat, matId, ao) => add(B_PELVIS, g, hex, mat, matId, ao);
  const Y = 0.088; // middle of the belt: 5 cm web or leather
  const n = lite ? 20 : 64;
  const ring = Array.from({ length: n }, (_, i) => {
    const th = -(i / n) * TAU;
    // it sags a little under the holster and at the back
    const pl = onCloth(surf, Y - 0.004 * Math.max(0, Math.sin(th)) - 0.003 * Math.max(0, -Math.cos(th)), th);
    const p = at(pl, 0, 0, 0.001);
    const q = at(pl, 0, 0, 0.011);
    return [p, [q[0] - p[0], q[1] - p[1], q[2] - p[2]]];
  });
  pelvis(band(ring, 0.046, 0.0055, { closed: true, sink: 0.012 }), C.belt, blue ? MAT_ARMOR : MAT_LEATHER, blue ? MID_CORDURA : MID_LEATHER, 0.95);
  if (blue && !lite) for (const th of [0.75, -0.75, PI]) pelvis(webbing(onCloth(surf, Y, th), 0.125, 0, 0.0055), C.web, MAT_ARMOR, web, 0.95);
  const f = onCloth(surf, Y, 0);
  if (blue) { // steel cobra-type buckle with its two side clips
    bolt(B_PELVIS, chamferBox(0.010, 0.040, 0.050, 0.004), f, 0, 0, 0.0095, COL.gunDark, MAT_GUN, MID_GUNMETAL);
    for (const u of [-0.029, 0.029]) bolt(B_PELVIS, chamferBox(0.008, 0.032, 0.012, 0.003), f, u, 0, 0.0085, COL.steel, MAT_STEEL, MID_STEEL);
  } else { // brass frame with a prong
    for (const v of [-0.024, 0.024]) bolt(B_PELVIS, chamferBox(0.006, 0.007, 0.052, 0.002), f, 0, v, 0.0095, COL.brass, MAT_STEEL, MID_STEEL);
    for (const u of [-0.023, 0.023]) bolt(B_PELVIS, chamferBox(0.006, 0.050, 0.007, 0.002), f, u, 0, 0.0095, COL.brass, MAT_STEEL, MID_STEEL);
    bolt(B_PELVIS, chamferBox(0.005, 0.006, 0.046, 0.0015), f, 0, 0, 0.0115, COL.brass, MAT_STEEL, MID_STEEL);
  }
  // keeper with a snap hook on the left front
  bolt(B_PELVIS, chamferBox(0.007, 0.052, 0.018, 0.002), onCloth(surf, Y, -0.72), 0, 0, 0.0085, C.strap, MAT_ARMOR, web);
  if (!lite) bolt(B_PELVIS, new THREE.TorusGeometry(0.012, 0.0024, 6, 16).scale(0.72, 1.35, 1).rotateY(PI / 2), onCloth(surf, Y, -0.72), 0, -0.039, 0.0105, blue ? COL.carabinerBlue : COL.brass, MAT_STEEL, MID_STEEL);
  // dump pouch on the left hip, first-aid pouch behind
  const dump = onCloth(surf, 0.030, -1.98);
  pouch(B_PELVIS, dump, 0.104, 0.124, 0.040, { flap: 0.30, puff: 0.008 });
  if (!lite) for (const u of [-0.030, 0.030]) pelvis(band(pathOn(dump, [[u, 0.034, 0.002], [u, 0.086, 0.007]], 0.002, 3), 0.021, 0.0028), C.strap, MAT_ARMOR, web, 0.95);
  const aid = onCloth(surf, 0.066, PI);
  pouch(B_PELVIS, aid, 0.142 * bulk, 0.092, 0.050, { flap: 0.36, puff: 0.006, snap: false });
  const cross = shifted(aid, 0, -0.018, 0.0545);
  pelvis(pad(cross, 0.040, 0.040, 0.003, { t: 0.0025, edge: 0.001, foot: 0.9 }), COL.ifakWhite, MAT_FATIGUE, MID_PATCH, 1);
  pelvis(pad(shifted(cross, 0, 0, 0.0022), 0.030, 0.010, 0.001, { t: 0.0018, edge: 0.0006, foot: 0.9 }), COL.ifakRed, MAT_FATIGUE, MID_PATCH, 1);
  pelvis(pad(shifted(cross, 0, 0, 0.0024), 0.010, 0.030, 0.001, { t: 0.0018, edge: 0.0006, foot: 0.9 }), COL.ifakRed, MAT_FATIGUE, MID_PATCH, 1);
}

/** Bellows pocket with a buttoned flap on the outside of the thigh (19 x 20 cm), and stitched side seams. */
export function buildThighPockets(L, { side, bulk, hex, lite, part }) {
  const sgn = side ? 1 : -1;
  const bone = side ? B_THIGH_R : B_THIGH_L;
  const surf = legSurface(sgn, bulk, { folds: 0 });
  const add = (g, ao) => part(L, bone, g, hex, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, MAT_FATIGUE[0], MAT_FATIGUE[1], MID_RIPSTOP, ao);
  const pl = onCloth(surf, side ? -0.268 : -0.236, sgn * PI * 0.5);
  const o = (w, h, r) => roundRect(w, h, r, lite ? { step: 0.06, corner: 1 } : { step: 0.02 });
  add(softPad(pl, o(0.152, side ? 0.130 : 0.158, 0.008), { t: 0.014, edge: 0.005, puff: 0.007, foot: 0.5, fills: lite ? 1 : 3 }), 0.97);
  add(softPad(shifted(pl, 0, side ? 0.054 : 0.066, 0), o(0.160, 0.048, 0.006), { t: 0.0205, edge: 0.003, puff: 0.003, foot: 0.45 }), 1);
}

export const HOLDS = {
  // [height, half height, squeeze, angle, half angle] in the thigh frame: what presses the cloth flat
  leg: (side, blue) => [
    ...(blue || side ? [[-0.408, 0.060, 0, 0, 0.75]] : []),
    ...(side ? [[-0.150, 0.013, 0.0035], [-0.205, 0.013, 0.0035]] : []),
    [side ? -0.262 : -0.230, 0.085, 0, PI / 2, 0.80],
    ...(blue ? [] : [[-0.010, 0.080, 0]]),
  ],
  // the Breacher's shoulder armour squeezes the whole sleeve top
  arm: (blue, armoured) => [blue ? [-0.125, 0.036, 0.002] : [-0.126, 0.029, 0.002], ...(armoured ? [[-0.030, 0.090, 0.011]] : [])],
};
