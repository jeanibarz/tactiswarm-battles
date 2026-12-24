/**
 * Everything worn on the head: helmets, visors, gas masks, goggles, headsets, chinstraps and eyes.
 * DOM-free. Authored in world metres around the head centre (x forward, y up, z right) and converted
 * to the head bone's units on the way out.
 *
 * A helmet is a `surf`: a distance from its centre for every direction. The shell mesh, and every rail,
 * patch, strap and bolt on it, take their position and normal from that one function, so parts sit on
 * the shell instead of floating above it or sinking into it.
 */
import * as THREE from '../vendor/three.module.min.js';
import {
  TAU, BODY_SCALE, HEAD_SCALE, B_HEAD, COL, clamp, lerp, smooth01,
  MID_CORDURA, MID_KEVLAR, MID_TITANIUM, MID_SKIN, MID_KNIT, MID_SHEMAGH, MID_LEATHER, MID_RUBBER, MID_GUNMETAL, MID_STEEL, MID_POLYMER, MID_OPTIC, MID_CANVAS, MID_PATCH,
  MAT_FATIGUE, MAT_SKIN, MAT_RUBBER, MAT_LEATHER, MAT_GUN, MAT_GUN_POLY, MAT_STEEL,
} from './ops_constants.js?v=4';

const PI = Math.PI;
export const HEAD_M = HEAD_SCALE * BODY_SCALE; // head-bone units -> world metres
export const HEAD_Y = 0.15; // head centre above the neck joint, head-bone units
const HEAD_X = 0.010;

// Head without gear: half length, half height and half width (head-bone units), used by ops_gear.js.
export const SKULL = [0.134, 0.138, 0.112];

const MAT_SHELL = [0.80, 0.03];
const MAT_PAINT = [0.70, 0.10];
const MAT_LOOP = [0.96, 0.0];
const MAT_WEB = [0.90, 0.0];

// ---------------- deterministic noise ----------------
function hash3(x, y, z) {
  let h = (Math.imul(x, 0x27d4eb2d) ^ Math.imul(y, 0x165667b1) ^ Math.imul(z, 0x9e3779b1)) | 0;
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
export function noise3(x, y, z) {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
  const fx = smooth01(x - ix), fy = smooth01(y - iy), fz = smooth01(z - iz);
  const at = (a, b, c) => hash3(ix + a, iy + b, iz + c);
  const lx = (b, c) => lerp(at(0, b, c), at(1, b, c), fx);
  return lerp(lerp(lx(0, 0), lx(1, 0), fy), lerp(lx(0, 1), lx(1, 1), fy), fz);
}
export const fbm = (p, s, o = 0) => 0.6 * noise3(p[0] * s + o, p[1] * s, p[2] * s) + 0.4 * noise3(p[0] * s * 2.3, p[1] * s * 2.3 + o, p[2] * s * 2.3);

// ---------------- surfaces ----------------
// Superellipsoid; `bump(d, r)` adds local shape in metres. `y` is the centre's height above the head centre.
function makeSurf({ front, back, half, up, down = up, p = 2.2, y = 0, x = 0, bump = null }) {
  const radius = (d) => {
    const r = (Math.abs(d[0] / (d[0] > 0 ? front : back)) ** p + Math.abs(d[1] / (d[1] > 0 ? up : down)) ** p + Math.abs(d[2] / half) ** p) ** (-1 / p);
    return bump ? r + bump(d, r) : r;
  };
  const S = { x, y, radius };
  // Point in direction (dx, dy, dz) from the surface centre, `off` metres outside it; returns { p, n }.
  S.at = (dx, dy, dz, off = 0) => {
    const l = Math.hypot(dx, dy, dz);
    const d = [dx / l, dy / l, dz / l];
    const r = radius(d);
    const c = [d[0] * r, d[1] * r, d[2] * r];
    const t = norm(cross(Math.abs(d[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0], d));
    const b = cross(d, t);
    const step = (a) => { // edge to a neighbouring surface point
      const e = 0.01;
      const w = norm([d[0] + e * a[0], d[1] + e * a[1], d[2] + e * a[2]]);
      const q = radius(w);
      return [w[0] * q - c[0], w[1] * q - c[1], w[2] * q - c[2]];
    };
    const n = norm(cross(step(t), step(b)));
    return { p: [x + c[0] + n[0] * off, y + c[1] + n[1] * off, c[2] + n[2] * off], n };
  };
  // Polar angle at azimuth f where the surface is `h` metres above its centre.
  S.polar = (f, h) => {
    // Bracketed secant search (Illinois rule)
    const cf = Math.cos(f), sf = Math.sin(f), d = [0, 0, 0];
    const err = (m) => { const q = Math.sin(m); d[0] = q * cf; d[1] = Math.cos(m); d[2] = q * sf; return radius(d) * d[1] - h; };
    let lo = 0, hi = PI, a = err(0), b = err(PI), m = 0, side = 0;
    for (let i = 0; i < 40 && hi - lo > 1e-7; i++) {
      m = (lo * b - hi * a) / (b - a);
      const e = err(m);
      if (Math.abs(e) < 1e-7) break;
      if (e > 0) { lo = m; a = e; if (side > 0) b *= 0.5; side = 1; } else { hi = m; b = e; if (side < 0) a *= 0.5; side = -1; }
    }
    return m;
  };
  S.polarAt = (f, th, off = 0) => S.at(Math.sin(th) * Math.cos(f), Math.cos(th), Math.sin(th) * Math.sin(f), off);
  // Azimuth f (0 = front, + = right) and height h above the surface centre.
  S.on = (f, h, off = 0) => S.polarAt(f, S.polar(f, h), off);
  return S;
}
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

// Smooth periodic curve through [azimuth / PI, value] keys, mirrored left/right.
const rimCurve = (keys) => (f) => {
  const a = Math.abs(f - TAU * Math.round(f / TAU)) / PI;
  for (let i = 1; i < keys.length; i++) {
    if (a <= keys[i][0]) return lerp(keys[i - 1][1], keys[i][1], smooth01((a - keys[i - 1][0]) / (keys[i][0] - keys[i - 1][0])));
  }
  return keys[keys.length - 1][1];
};

// ---------------- mesh helpers ----------------
function meshOf(pos, idx) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

// Local frame on a surface: x = sideways (towards -z at the front), y = up along the shell, z = outwards.
function frameOf(s, spin = 0) {
  const n = s.n;
  let up = Math.abs(n[1]) > 0.985 ? [-1, 0, 0] : [0, 1, 0]; // on the crown "up" points to the back
  const k = up[0] * n[0] + up[1] * n[1] + up[2] * n[2];
  up = norm([up[0] - n[0] * k, up[1] - n[1] * k, up[2] - n[2] * k]);
  const sd = cross(up, n);
  const c = Math.cos(spin), q = Math.sin(spin);
  const X = [0, 1, 2].map((i) => sd[i] * c + up[i] * q);
  const Y = [0, 1, 2].map((i) => up[i] * c - sd[i] * q);
  return { X, Y, n, p: s.p, m: new THREE.Matrix4().set(X[0], Y[0], n[0], s.p[0], X[1], Y[1], n[1], s.p[1], X[2], Y[2], n[2], s.p[2], 0, 0, 0, 1) };
}

// Plate of w x h metres with rounded corners, bent onto the surface around `anchor`, `t` thick.
function panel(S, anchor, w, h, t, { r = 0.004, bevel = 0.0012, spin = 0, step = 0.009, sink = 0.002, puff = 0, lift = 0 } = {}) {
  const F = frameOf(anchor, spin);
  const nu = Math.max(2, Math.ceil(w / step)), nv = Math.max(2, Math.ceil(h / step));
  const place = (u, v, off) => {
    const q = [0, 1, 2].map((i) => F.p[i] + F.X[i] * u + F.Y[i] * v);
    return S.at(q[0] - S.x, q[1] - S.y, q[2], off).p;
  };
  const round = (s, v, inset) => { // unit square -> rounded rectangle
    const hw = w / 2 - inset, hh = h / 2 - inset, rr = Math.max(1e-5, Math.min(r, hw * 0.98, hh * 0.98));
    let x = s * hw, y = v * hh;
    const cx = (Math.abs(x) - (hw - rr)) / rr, cy = (Math.abs(y) - (hh - rr)) / rr;
    if (cx > 0 && cy > 0) {
      x = Math.sign(x) * (hw - rr + rr * cx * Math.sqrt(1 - cy * cy / 2));
      y = Math.sign(y) * (hh - rr + rr * cy * Math.sqrt(1 - cx * cx / 2));
    }
    return [x, y];
  };
  // Grid lines sit on the corner arcs, so small plates still get round corners.
  const lines = (n, half) => {
    const c = Math.max(0.05, 1 - Math.min(r, half * 0.98) / half);
    const mid = Array.from({ length: n + 1 }, (_, i) => -c + (2 * c * i) / n);
    return r > 0.0015 ? [-1, -(1 + c) / 2, ...mid, (1 + c) / 2, 1] : [-1, ...mid.slice(1, -1), 1];
  };
  const us = lines(nu, w / 2), vs = lines(nv, h / 2);
  const pos = [], idx = [];
  const NU = us.length, NV = vs.length;
  for (const v of vs) for (const u of us) {
    const [x, y] = round(u, v, bevel);
    pos.push(...place(x, y, lift + t + puff * (1 - u * u) * (1 - v * v)));
  }
  for (let j = 0; j < NV - 1; j++) for (let i = 0; i < NU - 1; i++) {
    const a = j * NU + i, b = a + 1, c = a + NU, d = c + 1;
    idx.push(a, b, c, b, d, c);
  }
  // Perimeter, counter-clockwise seen from outside, then bevel and wall rows.
  const loop = [];
  for (let i = 0; i < NU - 1; i++) loop.push([us[i], -1, i]);
  for (let j = 0; j < NV - 1; j++) loop.push([1, vs[j], j * NU + NU - 1]);
  for (let i = NU - 1; i > 0; i--) loop.push([us[i], 1, (NV - 1) * NU + i]);
  for (let j = NV - 1; j > 0; j--) loop.push([-1, vs[j], j * NU]);
  const L = loop.length;
  let prev = loop.map((e) => e[2]);
  for (const off of [lift + t - bevel, lift - sink]) {
    const base = pos.length / 3;
    for (const [u, v] of loop) pos.push(...place(...round(u, v, 0), off));
    const cur = loop.map((_, i) => base + i);
    for (let i = 0; i < L; i++) {
      const k = (i + 1) % L;
      idx.push(prev[i], cur[i], prev[k], prev[k], cur[i], cur[k]);
    }
    prev = cur;
  }
  return meshOf(pos, idx);
}

// Strip around the surface from azimuth fa to fb between heights lo(f) and hi(f).
function band(S, fa, fb, lo, hi, t, segs, rows = 2, wob = 0) {
  const closed = fb - fa > TAU - 1e-6;
  const pos = [], idx = [];
  const prof = [[0, -0.0015], [0, t], ...Array.from({ length: rows - 1 }, (_, i) => [(i + 1) / rows, t]), [1, t], [1, -0.0015]];
  for (let i = 0; i <= segs; i++) {
    const f = fa + ((fb - fa) * i) / segs;
    const w = wob ? wob * (noise3(Math.cos(f) * 4 + 9, Math.sin(f) * 4, 3) - 0.5) : 0;
    const a = lo(f) + w, b = hi(f) + w * 0.6;
    for (const [k, off] of prof) pos.push(...S.on(f, lerp(a, b, k), off + (wob && off > 0 && k > 0 && k < 1 ? 0.0006 : 0)).p);
  }
  const P = prof.length;
  for (let i = 0; i < segs; i++) for (let k = 0; k < P - 1; k++) {
    const a = i * P + k, b = a + 1, c = a + P, d = c + 1;
    idx.push(a, b, c, b, d, c);
  }
  if (!closed) { // an open strip can be seen from behind: close its back and both ends
    const e = segs * P;
    for (let i = 0; i < segs; i++) { const a = i * P, b = a + P - 1; idx.push(b, a, b + P, a, a + P, b + P); }
    for (let k = 1; k < P - 1; k++) { idx.push(0, k + 1, k); idx.push(e, e + k, e + k + 1); }
  }
  return meshOf(pos, idx);
}

// Flat webbing swept through surface samples ({ p, n }), w wide and t thick.
function ribbon(pts, w, t, per = 5) {
  const cp = new THREE.CatmullRomCurve3(pts.map((s) => new THREE.Vector3(...s.p)));
  const cn = new THREE.CatmullRomCurve3(pts.map((s) => new THREE.Vector3(...s.n)));
  const N = (pts.length - 1) * per;
  const pos = [], idx = [];
  for (let i = 0; i <= N; i++) {
    const c = cp.getPoint(i / N).toArray();
    const T = cp.getTangent(i / N).toArray();
    const n = norm(cn.getPoint(i / N).toArray());
    const s = norm(cross(T, n));
    const o = norm(cross(s, T));
    for (const [a, b] of [[-1, 0], [-0.86, 1], [0.86, 1], [1, 0]]) pos.push(...[0, 1, 2].map((k) => c[k] + s[k] * a * w * 0.5 + o[k] * b * t));
  }
  for (let i = 0; i < N; i++) for (let k = 0; k < 4; k++) {
    const a = i * 4 + k, b = i * 4 + ((k + 1) % 4), c = a + 4, d = b + 4;
    idx.push(a, b, c, b, d, c);
  }
  for (const [i, flip] of [[0, true], [N, false]]) { // ends, with their own vertices so the strap stays evenly lit
    const q = pos.length / 3;
    pos.push(...pos.slice(i * 12, i * 12 + 12));
    idx.push(...(flip ? [q, q + 2, q + 1, q, q + 3, q + 2] : [q, q + 1, q + 2, q, q + 2, q + 3]));
  }
  return meshOf(pos, idx);
}

function tube(pts, r, segs, sides, closed = false) {
  const g = new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts.map((p) => new THREE.Vector3(...(p.p || p))), closed, 'centripetal'), segs, r, sides, closed);
  if (closed) return g;
  const pos = Array.from(g.attributes.position.array), nor = Array.from(g.attributes.normal.array), idx = Array.from(g.index.array);
  const { tangents } = g;
  g.dispose();
  for (const [i, dir] of [[0, -1], [segs, 1]]) { // flat ends
    const q = pos.length / 3, from = i * (sides + 1) * 3;
    pos.push(...pos.slice(from, from + sides * 3));
    for (let k = 0; k < sides; k++) nor.push(tangents[i].x * dir, tangents[i].y * dir, tangents[i].z * dir);
    for (let k = 1; k < sides - 1; k++) idx.push(q, q + (dir > 0 ? k + 1 : k), q + (dir > 0 ? k : k + 1));
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  return out.setIndex(idx);
}
const lathe = (prof, segs) => new THREE.LatheGeometry(prof.map(([r, y]) => new THREE.Vector2(Math.max(r, 1e-5), y)), segs).rotateX(PI / 2); // axis along +z (outwards)
function box(w, h, d, b = 0.002) {
  const s = new THREE.Shape();
  const x = w / 2 - b, y = h / 2 - b, c = Math.min(b * 1.6, x * 0.5, y * 0.5);
  s.moveTo(-x + c, -y); s.lineTo(x - c, -y); s.lineTo(x, -y + c); s.lineTo(x, y - c); s.lineTo(x - c, y); s.lineTo(-x + c, y); s.lineTo(-x, y - c); s.lineTo(-x, -y + c);
  s.closePath();
  const g = new THREE.ExtrudeGeometry(s, { depth: Math.max(0.0005, d - 2 * b), bevelEnabled: true, bevelThickness: b, bevelSize: b, bevelSegments: 1 });
  return g.translate(0, 0, b); // sits on z = 0
}

// Shell mesh from crown to rim, with a turned-in edge. `paint(p, n, edge)` returns [r, g, b, rough, metal]
// multipliers and values; `edge` is the distance to the rim in metres.
function shellMesh(S, rim, nf, nt, thick, paint, off = 0, inside = false) {
  const pos = [], edges = [], idx = [];
  const put = (p, edge) => { pos.push(p[0], p[1], p[2]); edges.push(edge); };
  const on = (f, th, o) => { // the shell itself needs no normal here
    if (o) return S.polarAt(f, th, o).p;
    const d = [Math.sin(th) * Math.cos(f), Math.cos(th), Math.sin(th) * Math.sin(f)], r = S.radius(d);
    return [S.x + d[0] * r, S.y + d[1] * r, d[2] * r];
  };
  put(on(0, 0, off), 1);
  const rows = inside ? nt : nt + 4; // the turned-in edge also hides the bare inside of a worn shell
  const ends = Array.from({ length: nf }, (_, i) => S.polar((i / nf) * TAU, rim((i / nf) * TAU)));
  for (let j = 1; j <= rows; j++) for (let i = 0; i < nf; i++) {
    const f = (i / nf) * TAU, end = ends[i];
    if (j <= nt) {
      const p = on(f, (end * j) / nt, off);
      put(p, (1 - j / nt) * end * Math.hypot(p[0], p[1] - S.y, p[2]));
    } else put(on(f, end - (j - nt - 1) * 0.10, off - thick), 0);
  }
  const at = (j, i) => 1 + (j - 1) * nf + (i % nf);
  for (let i = 0; i < nf; i++) idx.push(0, at(1, i + 1), at(1, i));
  for (let j = 1; j < rows; j++) for (let i = 0; i < nf; i++) idx.push(at(j, i), at(j, i + 1), at(j + 1, i), at(j, i + 1), at(j + 1, i + 1), at(j + 1, i));
  if (inside) for (let i = 0; i < idx.length; i += 3) [idx[i + 1], idx[i + 2]] = [idx[i + 2], idx[i + 1]];
  const g = meshOf(pos, idx);
  const na = g.attributes.normal, color = [], rm = [];
  for (let i = 0; i < edges.length; i++) {
    const c = paint([pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]], [na.getX(i), na.getY(i), na.getZ(i)], edges[i]);
    color.push(c[0], c[1], c[2]); rm.push(c[3], c[4]);
  }
  g.setAttribute('color', new THREE.Float32BufferAttribute(color, 3));
  g.setAttribute('aRM', new THREE.Float32BufferAttribute(rm, 2));
  return g;
}

const linear = (hex) => { const c = new THREE.Color().setHex(hex); return [c.r, c.g, c.b]; };
const tint = (from, to, k) => [0, 1, 2].map((i) => lerp(1, to[i] / from[i], k));

// Painted composite: slightly uneven, dusty towards the top, rubbed pale at the rim.
function wornPolymer(hex) {
  const c = linear(hex), rub = linear(0x7c858c), dust = linear(0x6a675d);
  return (p, n, edge) => {
    const g = fbm(p, 26), fine = noise3(p[0] * 210, p[1] * 210, p[2] * 210);
    const chip = smooth01((fbm(p, 95, 7) - 0.80 + 0.24 * Math.exp(-edge / 0.007)) / 0.06) * 0.42;
    const d = 0.13 * smooth01((n[1] - 0.2) / 0.8) * smooth01((g - 0.3) / 0.4);
    const t = tint(c, rub, chip), u = tint(c, dust, d), m = 0.88 + 0.18 * g + 0.10 * (fine - 0.5);
    return [t[0] * u[0] * m, t[1] * u[1] * m, t[2] * u[2] * m, clamp(MAT_SHELL[0] + 0.10 * (g - 0.5) - 0.12 * chip, 0.5, 0.95), 0.03];
  };
}

// Old enamel on steel: chips to bare metal at the rim and on high spots, with rust around them.
// `stripe(p)` returns 0..1 where the red marking is painted.
function chippedSteel(hex, { wear = 1, stripe = null } = {}) {
  const c = linear(hex), steel = linear(0x6d7072), rust = linear(0x4a2a19), red = linear(0x8c1f2a), dust = linear(0x77705c);
  return (p, n, edge) => {
    const g = fbm(p, 24, 3), k = fbm(p, 70, 11);
    const press = 0.20 * Math.exp(-edge / 0.007) + 0.02 * smooth01((n[1] - 0.75) / 0.2);
    const bare = smooth01((k - 0.70 + press * wear) / 0.05);
    const ring = smooth01((k - 0.62 + press * wear) / 0.08) * (1 - bare);
    const s = stripe ? stripe(p) * smooth01((0.72 - k) / 0.05) : 0;
    const m = 0.80 + 0.34 * g;
    let t = tint(c, dust, 0.20 * smooth01((n[1] - 0.1) / 0.9) * g).map((v) => v * m);
    const mix = (to, a) => { const q = tint(c, to, 1); t = t.map((v, i) => lerp(v, q[i], a)); };
    mix(red, s * 0.92);
    mix(rust, ring * 0.65);
    mix(steel, bare * 0.85);
    return [t[0], t[1], t[2], clamp(lerp(MAT_PAINT[0] + 0.14 * (g - 0.5), 0.42, bare), 0.3, 0.95), lerp(MAT_PAINT[1], 0.62, bare)];
  };
}

// ---------------- helmets ----------------
// Fitted to a 57-59 cm head. SSh-68: 290 x 270 x 170 mm outside (published size 2, over the flared rim).
const flare = (at, amt) => (d, r) => amt * smooth01((at - d[1] * r) / 0.030);
const HIGH_CUT = {
  surf: makeSurf({
    front: 0.141, back: 0.146, half: 0.117, up: 0.131, down: 0.150, p: 2.25, y: 0.021,
    // Raised centre section and a shallow step above the ears, as moulded into the real shell.
    bump: (d, r) => {
      const z = Math.abs(d[2]) * r, y = d[1] * r;
      return 0.0024 * smooth01((0.050 - z) / 0.008) * smooth01((y - 0.03) / 0.03) - 0.0018 * smooth01((0.062 - y) / 0.006) * smooth01((z - 0.080) / 0.012);
    },
  }),
  rim: rimCurve([[0, 0.029], [0.18, 0.025], [0.30, 0.021], [0.40, 0.036], [0.52, 0.043], [0.63, 0.030], [0.76, -0.022], [0.88, -0.046], [1, -0.050]]),
};
const HEAVY = {
  surf: makeSurf({ front: 0.146, back: 0.150, half: 0.128, up: 0.132, down: 0.170, p: 2.25, y: 0.021 }),
  rim: rimCurve([[0, 0.032], [0.22, 0.028], [0.34, -0.014], [0.44, -0.040], [0.60, -0.044], [0.80, -0.056], [1, -0.060]]),
};
const ALTYN = {
  surf: makeSurf({ front: 0.146, back: 0.151, half: 0.131, up: 0.132, down: 0.190, p: 2.12, y: 0.022, bump: (d, r) => 0.0010 * (noise3(d[0] * 5 + 3, d[1] * 5, d[2] * 5) - 0.5) * (r > 0 ? 1 : 0) }),
  rim: rimCurve([[0, 0.036], [0.26, 0.030], [0.36, -0.030], [0.46, -0.066], [0.62, -0.068], [0.82, -0.062], [1, -0.060]]),
};
const dents = [[0.55, 0.72, 0.42, 0.0036, 0.16], [-0.62, 0.55, -0.56, 0.0042, 0.20], [-0.20, 0.93, 0.30, 0.0028, 0.15], [0.30, 0.50, -0.81, 0.0030, 0.17]];
const SSH68 = {
  surf: makeSurf({
    front: 0.137, back: 0.137, half: 0.124, up: 0.130, down: 0.200, p: 2.05, y: 0.026,
    // Sloped front, shallow brow flare, flared sides and back, and a few dents.
    bump: (d, r) => {
      let b = flare(0.030, 0.0105)(d, r) + flare(-0.004, 0.004)(d, r) - 0.004 * smooth01(d[0]) * smooth01((d[1] - 0.45) / 0.3);
      for (const [x, y, z, h, w] of dents) b -= h * Math.exp(-((d[0] - x) ** 2 + (d[1] - y) ** 2 + (d[2] - z) ** 2) / (w * w));
      return b;
    },
  }),
  rim: rimCurve([[0, 0.016], [0.22, 0.010], [0.45, -0.014], [0.70, -0.030], [1, -0.032]]),
};
const COVER = {
  surf: makeSurf({
    front: 0.143, back: 0.144, half: 0.128, up: 0.135, down: 0.200, p: 2.1, y: 0.024,
    bump: (d, r) => {
      const f = Math.atan2(d[2], d[0]), y = d[1] * r, low = smooth01((0.075 - y) / 0.075);
      // Cloth pulled over a steel pot: pleats gathered at the rim, loose folds and seams above.
      const pleat = Math.sin(f * 21 + 3.0 * noise3(d[0] * 3, d[1] * 2, d[2] * 3 + 5)) * 0.0021 * low;
      const fold = 0.0085 * (Math.abs(noise3(d[0] * 4.2 + 8, d[1] * 4.2, d[2] * 4.2) - 0.5) - 0.12);
      return pleat + fold + flare(0.022, 0.007)(d, r);
    },
  }),
  rim: rimCurve([[0, 0.014], [0.22, 0.008], [0.45, -0.014], [0.70, -0.030], [1, -0.032]]),
};
// The face, for masks, goggles and straps that wrap around it.
const FACE = makeSurf({ front: SKULL[0] * HEAD_M + 0.007, back: SKULL[0] * HEAD_M + 0.007, half: SKULL[2] * HEAD_M + 0.006, up: 0.124, p: 2.0, x: 0 });
const LENS = makeSurf({ front: 0.129, back: 0.12, half: 0.104, up: 0.40, p: 2.2, y: 0.010 });
const RIOT = makeSurf({ front: 0.170, back: 0.17, half: 0.143, up: 0.42, down: 0.30, p: 2.15, y: 0.010 });
const PLATE = makeSurf({ front: 0.158, back: 0.158, half: 0.140, up: 0.34, down: 0.30, p: 2.1, y: 0.006 });

function kit(list, lite, shellGrid = lite ? [40, 12] : [112, 38]) {
  const add = (g, hex, mat, mid, opt = {}) => {
    if (opt.m) g.applyMatrix4(opt.m);
    g.scale(1 / HEAD_M, 1 / HEAD_M, 1 / HEAD_M).translate(HEAD_X, HEAD_Y, 0);
    list.push({ g, hex, glow: opt.glow || 0, rough: mat[0], metal: mat[1], bone: B_HEAD, matId: mid, ao: opt.ao ?? 1 });
  };
  const seg = (hi, lo) => (lite ? lo : hi);
  // Dome-head screw or rivet standing on a surface point
  const bolt = (s, r = 0.0042, hex = COL.steel, mat = MAT_STEEL, mid = MID_STEEL) => {
    if (lite && r < 0.006) return;
    add(lathe([[r * 1.25, -0.001], [r * 1.25, 0.0012], [r * 0.95, 0.0026], [r * 0.4, 0.0030], [r * 0.34, 0.0018], [0, 0.0018]], 10), hex, mat, mid, { m: frameOf(s).m });
  };
  const trim = (H, r, hex, mat = MAT_RUBBER, mid = MID_RUBBER) => {
    const n = seg(72, 28);
    add(tube(Array.from({ length: n }, (_, i) => H.surf.on((i / n) * TAU, H.rim((i / n) * TAU) + 0.001, -0.002)), r, seg(108, 36), seg(8, 5), true), hex, mat, mid);
  };
  const strap = (H, stations, hex, mat, mid, w = 0.017) => {
    // chin strap: from the rim, down the cheek, under the chin
    for (const s of [-1, 1]) for (const f0 of stations) {
      const top = H.surf.on(s * f0, H.rim(f0) + 0.010, -0.004);
      const pts = [top, FACE.on(s * lerp(f0, 1.16, 0.15), top.p[1] - 0.020, 0.003), FACE.on(s * lerp(f0, 1.16, 0.6), -0.040, 0.003), FACE.on(s * 1.06, -0.074, 0.003)];
      add(ribbon(pts, w, 0.002, seg(6, 3)), hex, mat, mid);
    }
    const under = [-1.06, -0.55, 0, 0.55, 1.06].map((f) => FACE.on(f, -0.076 - 0.022 * (1 - (f / 1.06) ** 2), 0.004));
    add(ribbon(under, w * 1.15, 0.0024, seg(5, 2)), hex, mat, mid);
    if (!lite) for (const s of [-1, 1]) add(box(0.022, 0.026, 0.007, 0.002), COL.gunDark, MAT_GUN_POLY, MID_POLYMER, { m: frameOf(FACE.on(s * 1.06, -0.072, 0.005)).m });
  };
  return { shellGrid, add, seg, bolt, trim, strap, lite };
}

// Shell, edge and inside. `loose` = lying on the ground, where the inside shows.
function shell(K, H, hex, paint, mid, { edge = 0.0048, edgeHex = 0x15181c, loose = false, thick = 0.007 } = {}) {
  K.add(shellMesh(H.surf, H.rim, ...K.shellGrid, thick, paint), hex, MAT_SHELL, mid);
  if (edge) K.trim(H, edge, edgeHex);
  if (!loose) return;
  const pads = 0x2a2d31;
  K.add(shellMesh(H.surf, (f) => H.rim(f) + 0.003, 40, 12, 0, () => [1, 1, 1, 0.95, 0], 0.0015 - thick, true), COL.linerDark, MAT_RUBBER, MID_RUBBER);
  for (const [f, th] of [[0, 1.0], [0.9, 1.05], [-0.9, 1.05], [2.2, 1.1], [-2.2, 1.1], [PI, 1.0], [0, 0.05]]) {
    const s = H.surf.polarAt(f, th, -thick - 0.018);
    K.add(box(0.058, 0.044, 0.017, 0.005), pads, MAT_LOOP, MID_CORDURA, { m: frameOf(s).m });
  }
}

function earDefenders(K, z, onRail) {
  for (const s of [-1, 1]) {
    const m = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(0, s > 0 ? 0 : PI, 0)).setPosition(-0.006, -0.004, s * z);
    // Oval cup: foam cushion, then a stepped shell with a raised centre
    const oval = (g) => g.scale(0.88, 1.12, 1);
    K.add(oval(lathe([[0.026, -0.006], [0.034, -0.004], [0.0365, 0.003], [0.034, 0.010], [0.028, 0.011]], K.seg(24, 12))), COL.ctHeadsetPad, MAT_RUBBER, MID_RUBBER, { m });
    K.add(oval(lathe([[0.030, 0.009], [0.0345, 0.010], [0.0350, 0.018], [0.0320, 0.025], [0.0245, 0.0285], [0.0235, 0.0265], [0.013, 0.0265], [0.012, 0.030], [0, 0.0305]], K.seg(24, 12))), 0x3d4650, [0.74, 0.02], MID_POLYMER, { m });
    if (onRail && !K.lite) {
      const A = HIGH_CUT.surf.on(s * 1.72, 0.056, 0.008).p;
      const B = [-0.006, 0.030, s * (z + 0.016)];
      for (const dx of [-0.007, 0.007]) K.add(tube([[A[0] + dx, A[1], A[2]], [(A[0] + B[0]) / 2 + dx, 0.052, s * (z + 0.026)], [B[0] + dx, B[1], B[2]]], 0.0016, 8, 5), COL.steel, MAT_STEEL, MID_STEEL);
    }
  }
  // Boom microphone, left side
  const mic = FACE.on(-0.42, -0.058, 0.012).p;
  K.add(tube([[0.012, -0.022, -(z + 0.018)], [0.060, -0.046, -(z + 0.004)], [0.094, -0.058, -0.066], mic], 0.0022, 14, 5), 0x15181c, MAT_RUBBER, MID_RUBBER);
  K.add(new THREE.CapsuleGeometry(0.0062, 0.012, 3, 8).rotateX(PI / 2).translate(mic[0], mic[1], mic[2]), 0x101216, MAT_LOOP, MID_KNIT);
}

function nightVision(K) {
  const S = HIGH_CUT.surf;
  const root = S.on(0, 0.082, 0.012);
  const add = (g, hex, mat, mid, opt) => K.add(g, hex, mat, mid, opt);
  // Arm folded up over the brow, bridge and two tubes looking up and forward
  add(box(0.030, 0.040, 0.016, 0.003), COL.gunDark, MAT_GUN_POLY, MID_POLYMER, { m: frameOf(root).m });
  add(ribbon([{ p: root.p, n: [0, 0, 1] }, { p: [root.p[0] + 0.014, root.p[1] + 0.010, 0], n: [0, 0, 1] }, { p: [root.p[0] + 0.024, root.p[1] + 0.024, 0], n: [0, 0, 1] }], 0.016, 0.009, 3), 0x3c434b, MAT_GUN, MID_GUNMETAL);
  const dir = norm([0.72, 0.70, 0]);
  const up = norm([-0.70, 0.72, 0]);
  const c = [root.p[0] + 0.030, root.p[1] + 0.024, 0];
  const at = (a, b, z) => [c[0] + dir[0] * a + up[0] * b, c[1] + dir[1] * a + up[1] * b, z];
  const M = (a, b, z) => new THREE.Matrix4().set(0, up[0], dir[0], at(a, b, z)[0], 0, up[1], dir[1], at(a, b, z)[1], -1, 0, 0, at(a, b, z)[2], 0, 0, 0, 1);
  add(box(0.074, 0.018, 0.020, 0.003), COL.gunDark, MAT_GUN_POLY, MID_POLYMER, { m: M(-0.010, 0.004, 0) });
  add(box(0.022, 0.020, 0.034, 0.003), COL.gunDark, MAT_GUN_POLY, MID_POLYMER, { m: M(-0.022, 0.012, 0) });
  for (const s of [-1, 1]) {
    const m = M(-0.034, 0.002, s * 0.0315);
    const n = K.seg(22, 10);
    add(lathe([[0.012, -0.012], [0.0205, -0.011], [0.0195, 0.002], [0.0150, 0.006], [0.0165, 0.010], [0.0165, 0.034], [0.0190, 0.037], [0.0205, 0.044], [0.0205, 0.062], [0.0190, 0.066], [0.0160, 0.066], [0.0155, 0.060]], n), 0x23272c, [0.62, 0.10], MID_POLYMER, { m });
    if (!K.lite) add(lathe([[0.0212, 0.047], [0.0212, 0.050], [0.0206, 0.050]], n), 0x3c434b, MAT_GUN, MID_GUNMETAL, { m });
    add(lathe([[0.0158, 0.0605], [0.010, 0.0622], [0, 0.0628]], n), 0x17352c, [0.10, 0.5], MID_OPTIC, { m });
    add(lathe([[0.0125, -0.0115], [0, -0.0115]], n).rotateY(PI).translate(0, 0, -0.023), 0x10151a, [0.14, 0.4], MID_OPTIC, { m });
  }
  // Cable back over the crown to the battery pack
  K.add(tube([at(-0.020, 0.020, 0.010), S.on(0.35, 0.112, 0.005), S.polarAt(1.2, 0.42, 0.005), S.polarAt(2.3, 0.62, 0.005), S.on(PI - 0.24, 0.066, 0.010)], 0.0026, K.seg(36, 14), 5), 0x15181c, MAT_RUBBER, MID_RUBBER);
}

function highCut(K, role, loose) {
  const ring = role === 1;
  const H = HIGH_CUT, S = H.surf;
  shell(K, H, 0x343e4b, wornPolymer(0x343e4b), MID_KEVLAR, { loose });
  const pol = 0x1d2126;
  // Front shroud: plate, recessed insert, three screws
  K.add(panel(S, S.on(0, 0.066), 0.058, 0.050, 0.0055, { r: 0.010, bevel: 0.0016 }), pol, MAT_GUN_POLY, MID_POLYMER);
  K.add(panel(S, S.on(0, 0.064), 0.026, 0.034, 0.0082, { r: 0.004, bevel: 0.0014 }), 0x2c3239, MAT_GUN, MID_GUNMETAL);
  for (const [f, y] of [[0.155, 0.050], [-0.155, 0.050], [0.10, 0.084], [-0.10, 0.084]]) K.bolt(S.on(f, y, 0.0050), 0.0034);
  for (const s of [-1, 1]) {
    // Accessory rail along the ear cut-out, with its slot and teeth
    const mid = s * 1.66;
    K.add(panel(S, S.on(mid, 0.0585), 0.150, 0.026, 0.0095, { r: 0.008, bevel: 0.0022 }), pol, MAT_GUN_POLY, MID_POLYMER);
    if (!K.lite) {
      K.add(panel(S, S.on(mid, 0.0585), 0.112, 0.009, 0.0102, { r: 0.003, bevel: 0.0008, lift: 0 }), 0x0b0d10, MAT_RUBBER, MID_RUBBER);
      for (let i = -2; i <= 2; i++) K.add(panel(S, S.on(mid + i * 0.168, 0.0585), 0.007, 0.014, 0.0116, { r: 0.0012, bevel: 0.0008 }), pol, MAT_GUN_POLY, MID_POLYMER);
    }
    K.bolt(S.on(mid + 0.50, 0.0585, 0.0090), 0.0036);
    K.bolt(S.on(mid - 0.50, 0.0585, 0.0090), 0.0036);
    K.bolt(S.on(s * 0.66, 0.050, 0), 0.0044);
    K.bolt(S.on(s * 2.62, 0.010, 0), 0.0044);
    // Hook-and-loop field with the azure team patch on it
    K.add(panel(S, S.on(s * 1.62, 0.094), 0.084, 0.036, 0.0014, { r: 0.008, bevel: 0.0005 }), 0x23282f, MAT_LOOP, MID_PATCH);
    if (!ring) K.add(panel(S, S.on(s * 1.62, 0.094), 0.056, 0.024, 0.0030, { r: 0.003, bevel: 0.0006 }), COL.ctAzure, MAT_LOOP, MID_PATCH);
  }
  // From above, a ring of tape marks the smoke specialist and three patches the scout
  if (ring) K.add(band(S, 0, TAU, () => 0.087, () => 0.103, 0.0024, K.seg(84, 30), 2, 0.003), COL.ctAzure, MAT_LOOP, MID_PATCH);
  K.add(panel(S, S.polarAt(PI, 0.06), 0.066, 0.100, 0.0014, { r: 0.010, bevel: 0.0005 }), 0x23282f, MAT_LOOP, MID_PATCH);
  if (!ring) K.add(panel(S, S.polarAt(0, 0.11), 0.048, 0.056, 0.0030, { r: 0.004, bevel: 0.0006 }), COL.ctAzure, MAT_LOOP, MID_PATCH);
  K.add(panel(S, S.on(PI, 0.078), 0.092, 0.034, 0.0014, { r: 0.008, bevel: 0.0005 }), 0x23282f, MAT_LOOP, MID_PATCH);
  if (!ring) K.add(panel(S, S.on(PI, 0.079), 0.076, 0.022, 0.0030, { r: 0.003, bevel: 0.0006 }), COL.ctAzure, MAT_LOOP, MID_PATCH);
  // Strobe behind the crown patch, counterweight pouch with flap, fit dial at the nape
  const st = frameOf(S.polarAt(PI, 0.44, 0.0014)).m;
  K.add(box(0.030, 0.050, 0.012, 0.003), pol, MAT_GUN_POLY, MID_POLYMER, { m: st });
  K.add(box(0.017, 0.020, 0.0155, 0.003), 0x9fb4c0, [0.25, 0.0], MID_OPTIC, { m: st });
  K.add(panel(S, S.on(PI, 0.026), 0.088, 0.050, 0.022, { r: 0.010, bevel: 0.0055, puff: 0.003 }), 0x272d35, MAT_WEB, MID_CORDURA);
  K.add(panel(S, S.on(PI, 0.041), 0.091, 0.022, 0.0255, { r: 0.004, bevel: 0.002 }), 0x20252c, MAT_WEB, MID_CORDURA);
  K.add(lathe([[0.019, 0], [0.0195, 0.010], [0.017, 0.013], [0.006, 0.0135], [0.005, 0.016], [0, 0.016]], K.seg(18, 9)), pol, MAT_GUN_POLY, MID_POLYMER, { m: frameOf(S.on(PI, -0.026, 0.001)).m });
  if (!K.lite) {
    // Elastic cords over the crown
    for (const s of [-1, 1]) K.add(tube([S.on(s * 1.18, 0.064, 0.006), S.polarAt(s * 1.35, 0.62, 0.0035), S.polarAt(s * 1.75, 0.50, 0.0035), S.on(s * 2.16, 0.064, 0.006)], 0.0018, 20, 5), 0x15181c, MAT_RUBBER, MID_RUBBER);
  }
  if (role === 2) nightVision(K);
  else { // helmet light on the left rail
    const m = frameOf(S.on(-1.20, 0.062, 0.010)).m;
    K.add(box(0.044, 0.018, 0.016, 0.003), pol, MAT_GUN_POLY, MID_POLYMER, { m });
    const b = S.on(-1.02, 0.062, 0.019).p;
    K.add(lathe([[0.0085, -0.030], [0.0095, -0.026], [0.0095, 0.012], [0.0115, 0.016], [0.0115, 0.026], [0.0095, 0.026], [0.0085, 0.023], [0, 0.023]], K.seg(16, 8)).rotateY(PI / 2), 0x23272c, MAT_GUN, MID_GUNMETAL, { m: new THREE.Matrix4().setPosition(b[0] - 0.012, b[1], b[2]) });
  }
}

function heavyHelmet(K, loose) {
  const H = HEAVY, S = H.surf;
  shell(K, H, 0x333d49, wornPolymer(0x333d49), MID_KEVLAR, { edge: 0.0054, loose });
  const pol = 0x1d2126;
  K.add(panel(S, S.polarAt(PI, 0.02), 0.076, 0.118, 0.0014, { r: 0.010, bevel: 0.0005 }), 0x23282f, MAT_LOOP, MID_PATCH);
  K.add(panel(S, S.polarAt(0, 0.05), 0.056, 0.078, 0.0030, { r: 0.004, bevel: 0.0006 }), COL.ctAzure, MAT_LOOP, MID_PATCH);
  K.add(panel(S, S.on(PI, 0.062), 0.118, 0.044, 0.0014, { r: 0.008, bevel: 0.0005 }), 0x23282f, MAT_LOOP, MID_PATCH);
  K.add(panel(S, S.on(PI, 0.063), 0.098, 0.030, 0.0030, { r: 0.003, bevel: 0.0006 }), COL.ctAzure, MAT_LOOP, MID_PATCH);
  // Brow seal that the visor closes against, and the visor's metal carrier over it
  K.add(band(S, -1.10, 1.10, () => 0.038, () => 0.056, 0.012, K.seg(36, 16), 1), 0x14171b, MAT_RUBBER, MID_RUBBER);
  K.add(band(RIOT, -1.17, 1.17, () => 0.048, () => 0.066, 0.0045, K.seg(40, 16), 1), 0x3a424b, MAT_GUN, MID_GUNMETAL);
  K.add(band(S, -1.15, 1.15, () => 0.060, () => 0.070, 0.017, K.seg(36, 16), 1), 0x2a3037, MAT_GUN, MID_GUNMETAL);
  // Rubber bead along the lower edge of the glass
  K.add(band(RIOT, -1.17, 1.17, () => -0.097, () => -0.089, 0.0045, K.seg(40, 16), 1), 0x14171b, MAT_RUBBER, MID_RUBBER);
  for (const s of [-1, 1]) {
    // Pivot: base plate, arm to the carrier, ratchet knob
    const piv = S.on(s * 1.50, 0.050);
    K.add(panel(S, piv, 0.062, 0.050, 0.008, { r: 0.018, bevel: 0.002 }), pol, MAT_GUN_POLY, MID_POLYMER);
    const m = frameOf(S.on(s * 1.50, 0.050, 0.007)).m;
    K.add(lathe([[0.022, 0], [0.022, 0.006], [0.020, 0.008], [0.0165, 0.008], [0.0165, 0.017], [0.0145, 0.019], [0.005, 0.019], [0.004, 0.0165], [0, 0.0165]], K.seg(24, 12)), 0x59626b, MAT_GUN, MID_GUNMETAL, { m });
    const arm = [S.on(s * 1.50, 0.050, 0.012), S.on(s * 1.32, 0.053, 0.015), RIOT.on(s * 1.13, 0.047, 0.004)];
    K.add(ribbon(arm, 0.019, 0.005, K.seg(5, 3)), 0x3a424b, MAT_GUN, MID_GUNMETAL);
    // Side edge of the glass carried by a slim metal channel
    K.add(ribbon([RIOT.on(s * 1.165, 0.056, 0.001), RIOT.on(s * 1.165, -0.020, 0.001), RIOT.on(s * 1.165, -0.093, 0.001)], 0.012, 0.005, K.seg(4, 2)), 0x2a3037, MAT_GUN, MID_GUNMETAL);
    K.bolt(S.on(s * 2.2, 0.020, 0), 0.0046);
    K.bolt(S.on(s * 2.75, -0.020, 0), 0.0046);
    K.bolt(RIOT.on(s * 0.55, 0.058, 0.004), 0.0040);
    K.bolt(RIOT.on(s * 1.05, 0.058, 0.004), 0.0040);
  }
  // Neck guard at the back: quilted ballistic cloth
  K.add(band(S, PI - 1.28, PI + 1.28, (f) => H.rim(f) - 0.034, (f) => H.rim(f) + 0.004, 0.004, K.seg(34, 14), 3), 0x20252c, MAT_WEB, MID_CORDURA);
  // Marker light on the left of the crown
  const l = frameOf(S.on(-0.62, 0.088, 0)).m;
  K.add(box(0.030, 0.022, 0.014, 0.003), pol, MAT_GUN_POLY, MID_POLYMER, { m: l });
  K.add(box(0.018, 0.012, 0.0165, 0.002), 0x9fb4c0, [0.25, 0.0], MID_OPTIC, { m: l });
}

const strokeX = (half) => (p) => smooth01((half - Math.abs(p[2] + 0.004 * Math.sin(p[0] * 40))) / 0.004) * smooth01((p[1] - 0.085) / 0.012);

// Curved plate over the face with a rectangular opening: front, back and all edges.
function slotPlate(S, a, lo, hi, w, t, lite) {
  const cut = (from, to, n) => Array.from({ length: n + 1 }, (_, i) => lerp(from, to, i / n));
  const uniq = (l) => l.filter((v, i) => i === 0 || v - l[i - 1] > 1e-6);
  const n = lite ? 2 : 4;
  const fs = uniq([...cut(-a, -w.a, n), ...cut(-w.a, w.a, n * 3), ...cut(w.a, a, n)]);
  const ys = uniq([...cut(lo, w.lo, n), w.lo, w.hi, ...cut(w.hi, hi, 2)]);
  const pos = [], idx = [];
  const corner = (f, y) => { // clipped lower corners
    const k = Math.max(0, (Math.abs(f) - a * 0.66) / (a * 0.34));
    return y < w.lo ? lerp(lo + 0.034 * k * k, w.lo, (y - lo) / (w.lo - lo)) : y;
  };
  const NF = fs.length, NY = ys.length;
  for (const off of [t, 0]) for (const y of ys) for (const f of fs) pos.push(...S.on(f, corner(f, y), off).p);
  const vid = (l, j, i) => l * NF * NY + j * NF + i;
  const open = (j, i) => j < 0 || i < 0 || j >= NY - 1 || i >= NF - 1 || (ys[j] >= w.lo - 1e-6 && ys[j + 1] <= w.hi + 1e-6 && fs[i] >= -w.a - 1e-6 && fs[i + 1] <= w.a + 1e-6);
  const wall = (p, q) => { // own vertices, so the edge stays crisp
    const b = pos.length / 3;
    for (const v of [p, q, p + NF * NY, q + NF * NY]) pos.push(pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]);
    idx.push(b, b + 1, b + 2, b + 1, b + 3, b + 2);
  };
  for (let j = 0; j < NY - 1; j++) for (let i = 0; i < NF - 1; i++) {
    if (open(j, i)) continue;
    const A = vid(0, j, i), B = vid(0, j, i + 1), C = vid(0, j + 1, i), D = vid(0, j + 1, i + 1);
    idx.push(A, C, B, B, C, D);
    const o = NF * NY;
    idx.push(A + o, B + o, C + o, B + o, D + o, C + o);
    if (open(j - 1, i)) wall(A, B);
    if (open(j + 1, i)) wall(D, C);
    if (open(j, i - 1)) wall(C, A);
    if (open(j, i + 1)) wall(B, D);
  }
  return meshOf(pos, idx);
}
const ALTYN_SLOT = { a: 0.50, lo: -0.014, hi: 0.026 };

function altyn(K, loose) {
  const H = ALTYN, S = H.surf;
  const paintHex = 0x4e5245;
  shell(K, H, paintHex, chippedSteel(paintHex, { stripe: strokeX(0.017) }), MID_TITANIUM, { edge: 0.0052, loose });
  K.add(band(S, 1.02, TAU - 1.02, () => 0.028, () => 0.050, 0.0014, K.seg(72, 28), 2, 0.006), COL.tCrimson, MAT_LOOP, MID_PATCH);
  // Raised brow frame the visor closes against
  K.add(band(S, -1.18, 1.18, () => 0.038, () => 0.058, 0.021, K.seg(40, 16), 1), 0x3c4037, MAT_PAINT, MID_TITANIUM);
  const plate = slotPlate(PLATE, 1.12, -0.092, 0.068, ALTYN_SLOT, 0.0065, K.lite);
  K.add(plate, 0x474b3f, [0.62, 0.22], MID_TITANIUM);
  // Frame around the viewing slot, with its screws
  const w = ALTYN_SLOT, W = [];
  const nW = K.seg(14, 7);
  for (let i = 0; i <= nW; i++) W.push([lerp(-w.a, w.a, i / nW), w.hi + 0.005]);
  for (let i = nW; i >= 0; i--) W.push([lerp(-w.a, w.a, i / nW), w.lo - 0.005]);
  const fr = W.map(([f, y]) => PLATE.on(f, y, 0.0075));
  K.add(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(fr.map((s) => new THREE.Vector3(...s.p)), true, 'catmullrom', 0.05), K.seg(96, 40), 0.0042, K.seg(7, 5), true), 0x33372f, [0.50, 0.40], MID_TITANIUM);
  for (const [f, y] of [[-0.56, 0.006], [0.56, 0.006], [-0.30, 0.038], [0.30, 0.038], [0, 0.038], [-0.30, -0.027], [0.30, -0.027], [0, -0.027]]) K.bolt(PLATE.on(f, y, 0.0062), 0.0046, 0x74787a);
  // Rubber edge along the bottom of the visor
  const low = Array.from({ length: 15 }, (_, i) => { const f = lerp(-1.10, 1.10, i / 14); const k = Math.max(0, (Math.abs(f) - 0.74) / 0.38); return PLATE.on(f, -0.093 + 0.034 * k * k, 0.0028); });
  K.add(tube(low, 0.0052, K.seg(40, 16), K.seg(7, 5)), 0x15171a, MAT_RUBBER, MID_RUBBER);
  // Hinge across the forehead: two blocks, a pin and the leaf that carries the visor
  for (const s of [-1, 1]) {
    K.add(panel(S, S.on(s * 0.30, 0.080), 0.036, 0.044, 0.013, { r: 0.004, bevel: 0.002 }), 0x3c4037, [0.55, 0.35], MID_TITANIUM);
    K.bolt(S.on(s * 0.30, 0.092, 0.013), 0.0050, 0x74787a);
    K.bolt(S.on(s * 0.30, 0.074, 0.013), 0.0050, 0x74787a);
    // Side catch holding the visor shut
    K.add(panel(PLATE, PLATE.on(s * 1.06, 0.030), 0.040, 0.030, 0.013, { r: 0.004, bevel: 0.002 }), 0x33372f, [0.50, 0.40], MID_TITANIUM);
    K.bolt(PLATE.on(s * 1.06, 0.030, 0.013), 0.0056, 0x74787a);
    K.bolt(S.on(s * 1.9, -0.020, 0), 0.0050, 0x74787a);
    K.bolt(S.on(s * 2.6, -0.024, 0), 0.0050, 0x74787a);
  }
  const pin = [-0.44, -0.2, 0, 0.2, 0.44].map((f) => S.on(f, 0.062, 0.021));
  K.add(tube(pin, 0.0062, K.seg(16, 8), K.seg(9, 6)), 0x5d6163, [0.42, 0.65], MID_STEEL);
  K.add(ribbon([-0.24, -0.12, 0, 0.12, 0.24].map((f) => PLATE.on(f, 0.066, 0.005)), 0.030, 0.006, 3), 0x3c4037, [0.55, 0.35], MID_TITANIUM);
  // Quilted neck apron
  K.add(band(S, PI - 1.40, PI + 1.40, (f) => H.rim(f) - 0.036, (f) => H.rim(f) + 0.004, 0.005, K.seg(34, 14), 3), 0x3a3227, MAT_WEB, MID_CANVAS);
}

function ssh68(K, loose) {
  const H = SSH68, S = H.surf;
  const hex = 0x575c43;
  shell(K, H, hex, chippedSteel(hex, { wear: 1.15, stripe: strokeX(0.018) }), MID_TITANIUM, { edge: 0, loose, thick: 0.004 });
  K.trim(H, 0.0021, 0x4b4f3b, [0.55, 0.40], MID_TITANIUM); // rolled steel edge
  // Two turns of red tape, not quite level
  K.add(band(S, 0, TAU, () => 0.050, () => 0.069, 0.0010, K.seg(84, 30), 2, 0.006), COL.tCrimson, MAT_LOOP, MID_PATCH);
  K.add(band(S, 0.6, 3.3, (f) => 0.042 + 0.004 * Math.sin(f * 2), (f) => 0.057 + 0.004 * Math.sin(f * 2), 0.0019, K.seg(40, 14), 2, 0.005), 0x6d1721, MAT_LOOP, MID_PATCH);
  for (const f of [0.52, -0.52, 1.72, -1.72, 2.70, -2.70]) K.bolt(S.on(f, 0.030, 0), 0.0050, 0x4f533f, [0.5, 0.35], MID_TITANIUM);
}

function clothHelmet(K, loose) {
  const H = COVER, S = H.surf;
  const hex = 0x6e6650;
  const c = linear(hex), dark = linear(0x3e3b2b), pale = linear(0x8f8465);
  const cloth = (p, n, edge) => {
    const a = fbm(p, 17, 2), b = fbm(p, 21, 13), y = p[1] - S.y;
    const d = [p[0] - S.x, y, p[2]];
    const l = Math.hypot(...d);
    const cav = clamp((S.radius(d.map((v) => v / l)) - S.radius(norm([d[0] + 0.004, d[1] + 0.007, d[2] - 0.003]))) * 300, -0.28, 0.28);
    const t = tint(c, dark, smooth01((a - 0.52) / 0.05) * 0.85), u = tint(c, pale, smooth01((b - 0.58) / 0.05) * 0.75);
    const m = (0.86 + 0.24 * noise3(p[0] * 240, p[1] * 240, p[2] * 240)) * (1 + cav) * (1 - 0.25 * Math.exp(-edge / 0.006));
    return [t[0] * u[0] * m, t[1] * u[1] * m, t[2] * u[2] * m, 0.95, 0];
  };
  shell(K, H, hex, cloth, MID_CANVAS, { edge: 0.0034, edgeHex: 0x4a4433, loose, thick: 0.005 });
  // Rubber band cut from an inner tube, and a strip of red cloth knotted at the back
  K.add(band(S, 0, TAU, () => 0.030, () => 0.042, 0.0022, K.seg(80, 30), 1, 0.003), 0x1c1b19, MAT_RUBBER, MID_RUBBER);
  K.add(band(S, 0, TAU, () => 0.048, () => 0.076, 0.0030, K.seg(84, 30), 3, 0.010), COL.tShemagh, MAT_LOOP, MID_SHEMAGH);
  const knot = S.on(PI - 0.30, 0.060, 0.004);
  K.add(new THREE.SphereGeometry(0.0135, 10, 8).scale(1.1, 0.8, 1), COL.tShemagh, MAT_LOOP, MID_SHEMAGH, { m: frameOf(knot).m });
  for (const [f, y, l] of [[PI - 0.42, 0.000, 0.017], [PI - 0.12, -0.012, 0.022]]) {
    K.add(ribbon([S.on(PI - 0.30, 0.058, 0.010), S.on(lerp(PI - 0.30, f, 0.5), lerp(0.058, y, 0.45), 0.014), S.on(f, y, l)], 0.024, 0.002, 4), COL.tShemagh, MAT_LOOP, MID_SHEMAGH);
  }
  // Field dressing tucked under the band
  K.add(panel(S, S.on(1.25, 0.048), 0.052, 0.034, 0.012, { r: 0.005, bevel: 0.004, spin: 0.12 }), 0x8a8367, [0.80, 0.0], MID_CANVAS);
  if (K.lite) return;
  // Frayed strips of sacking hanging from the cover, to break up the outline
  for (let i = 0; i < 64; i++) {
    const f = hash3(i, 3, 1) * TAU, th = 0.22 + 0.98 * Math.sqrt(hash3(i, 5, 2)), tw = (hash3(i, 7, 3) - 0.5) * 0.5;
    if (Math.abs(f - PI) > PI - 0.5 && th > 0.8) continue; // keep the brow clear
    const len = 0.026 + 0.026 * hash3(i, 9, 4), lift = 0.003 + 0.005 * hash3(i, 11, 5);
    const pts = [S.polarAt(f, th, 0.001), S.polarAt(f + tw * len * 3, th + len * 3.4, lift * 0.7), S.polarAt(f + tw * len * 6, th + len * 6.6, lift)];
    if (pts[2].p[1] - S.y < 0.080) continue; // stay above the red band
    K.add(ribbon(pts, 0.0035 + 0.0035 * hash3(i, 13, 6), 0.0014, 3), [0x4d4733, 0x5f573f, 0x40402c][i % 3], MAT_LOOP, MID_CANVAS);
  }
}

// ---------------- masks, goggles, eyes ----------------
function goggles(K, hex) {
  // Moulded frame around the lens panel, vents on top, strap running under the helmet
  const loop = [];
  const n = 40, aw = 0.70, y0 = 0.010;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * TAU, c = Math.cos(a), s = Math.sin(a);
    const f = aw * Math.sign(c) * Math.abs(c) ** 0.55;
    const nose = s < 0 ? 0.013 * Math.exp(-((f / 0.17) ** 2)) : 0;
    loop.push([f, y0 + 0.031 * Math.sign(s) * Math.abs(s) ** 0.6 + nose]);
  }
  K.add(tube(loop.map(([f, y]) => LENS.on(f, y - LENS.y, 0.000)), 0.0056, K.seg(90, 40), K.seg(8, 5), true), hex, MAT_RUBBER, MID_RUBBER);
  // Foam-lined skirt between frame and face: seen from outside, and from inside through the lens
  const pos = [], idx = [];
  for (const side of [0, 1]) {
    const base = pos.length / 3;
    loop.forEach(([f, y]) => { pos.push(...LENS.on(f, y - LENS.y, 0.001).p, ...FACE.on(f * 1.04, y, -0.003).p); });
    for (let i = 0; i < n; i++) {
      const a = base + i * 2, b = base + ((i + 1) % n) * 2;
      idx.push(...(side ? [a, a + 1, b, b, a + 1, b + 1] : [a, b, a + 1, b, b + 1, a + 1]));
    }
  }
  K.add(meshOf(pos, idx), 0x15171a, MAT_RUBBER, MID_RUBBER);
  if (!K.lite) for (const f of [-0.42, -0.21, 0, 0.21, 0.42]) K.add(box(0.017, 0.005, 0.006, 0.0014), 0x0e1013, MAT_RUBBER, MID_RUBBER, { m: frameOf(LENS.on(f, 0.031, 0.002)).m });
  for (const s of [-1, 1]) {
    K.add(box(0.014, 0.034, 0.008, 0.002), hex, MAT_RUBBER, MID_RUBBER, { m: frameOf(LENS.on(s * 0.76, 0.000, 0.001)).m });
    K.add(ribbon([LENS.on(s * 0.78, 0.0, 0.002), FACE.on(s * 1.15, 0.014, 0.006), FACE.on(s * 1.6, 0.022, 0.005), FACE.on(s * 2.1, 0.026, 0.005)], 0.026, 0.0022, K.seg(5, 3)), 0x23272b, MAT_WEB, MID_CORDURA);
  }
}

// Panoramic mask: rubber face piece, lens seal, speech unit and two flat side filters.
function panoramicMask(K) {
  const rub = 0x1b1e22;
  const lo = (f) => -0.112 + 0.050 * smooth01((Math.abs(f) - 0.75) / 0.6);
  const hi = (f) => 0.050 - 0.012 * smooth01((Math.abs(f) - 0.8) / 0.5);
  K.add(band(FACE, -1.36, 1.36, lo, (f) => (Math.abs(f) < 0.98 ? -0.030 : hi(f)), 0.012, K.seg(48, 20), 4), rub, MAT_RUBBER, MID_RUBBER);
  K.add(band(FACE, -1.0, 1.0, () => 0.036, hi, 0.013, K.seg(36, 16), 1), rub, MAT_RUBBER, MID_RUBBER);
  // Lens bezel
  const n = 44, loop = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * TAU, c = Math.cos(a), s = Math.sin(a), f = 0.92 * Math.sign(c) * Math.abs(c) ** 0.5;
    loop.push(LENS.on(f, 0.034 * Math.sign(s) * Math.abs(s) ** 0.55 - 0.008 + (s < 0 ? 0.015 * Math.exp(-((f / 0.22) ** 2)) : 0), 0));
  }
  K.add(tube(loop, 0.0058, K.seg(96, 40), K.seg(8, 5), true), 0x101215, MAT_RUBBER, MID_RUBBER);
  const front = FACE.on(0, -0.066, 0.008), fm = frameOf(front).m;
  K.add(lathe([[0.030, 0], [0.030, 0.016], [0.026, 0.021], [0.019, 0.021], [0.018, 0.018], [0.006, 0.018], [0.005, 0.021], [0, 0.021]], K.seg(26, 12)), 0x23272c, MAT_GUN_POLY, MID_POLYMER, { m: fm });
  K.add(lathe([[0.0185, 0.0185], [0, 0.0188]], 14), 0x6f7a83, MAT_STEEL, MID_STEEL, { m: fm });
  for (const s of [-1, 1]) {
    const m = frameOf(FACE.on(s * 0.74, -0.062, 0.006)).m;
    K.add(lathe([[0.026, -0.004], [0.025, 0.012], [0.034, 0.014], [0.0365, 0.017], [0.0365, 0.036], [0.034, 0.040], [0.029, 0.040], [0.027, 0.037], [0.011, 0.037], [0, 0.037]], K.seg(28, 12)), 0x2a2f35, MAT_GUN_POLY, MID_POLYMER, { m });
    K.add(lathe([[0.0369, 0.021], [0.0375, 0.022], [0.0375, 0.031], [0.0369, 0.032]], K.seg(28, 12)), COL.ctAzure, MAT_LOOP, MID_PATCH, { m });
    for (const y of [-0.040, 0.034]) K.add(ribbon([FACE.on(s * 1.30, y, 0.010), FACE.on(s * 1.7, y * 0.7 + 0.004, 0.006), FACE.on(s * 2.3, 0.012, 0.005)], 0.016, 0.002, K.seg(4, 2)), 0x15181c, MAT_RUBBER, MID_RUBBER);
  }
}

// Hood mask in grey rubber covering the whole head, two round eyepieces, filter can under the chin.
function hoodMask(K) {
  const eye = (s) => FACE.on(s * 0.355, 0.012, 0.006);
  for (const s of [-1, 1]) {
    const m = frameOf(eye(s)).m;
    K.add(lathe([[0.036, -0.004], [0.034, 0.003], [0.0305, 0.006], [0.0290, 0.006]], K.seg(26, 12)), 0x5f625a, MAT_RUBBER, MID_RUBBER, { m });
    K.add(lathe([[0.0300, 0.004], [0.0300, 0.0105], [0.0275, 0.0115], [0.0250, 0.0105], [0.0245, 0.0075]], K.seg(26, 12)), 0x7f8482, [0.36, 0.7], MID_STEEL, { m });
    const lens = lathe([[0.0250, 0.0078], [0.021, 0.0084], [0.016, 0.0088], [0.010, 0.0091], [0, 0.0092]], K.seg(26, 12));
    // Sky caught in the upper half of the curved glass
    const lp = lens.attributes.position, sky = [];
    for (let i = 0; i < lp.count; i++) {
      const q = Math.hypot(lp.getX(i), lp.getY(i)) / 0.025, k = 1 + 7 * smooth01((lp.getY(i) / 0.025 - 0.15) / 0.6) * smooth01((q - 0.35) / 0.4);
      sky.push(k, k * 1.05, k * 1.1);
    }
    lens.setAttribute('color', new THREE.Float32BufferAttribute(sky, 3));
    K.add(lens, 0x161c1b, [0.10, 0.25], MID_OPTIC, { m });
    // Cheek ridge moulded into the rubber
    K.add(tube([FACE.on(s * 0.30, -0.030, 0.006), FACE.on(s * 0.62, -0.040, 0.006), FACE.on(s * 0.95, -0.020, 0.005)], 0.0042, 10, 5), 0x62655d, MAT_RUBBER, MID_RUBBER);
  }
  // Valve box and filter can, tilted down and forward so it clears the chest
  const q = FACE.on(0, -0.070, 0.000), dir = norm([0.88, -0.48, 0]);
  const m = new THREE.Matrix4().lookAt(new THREE.Vector3(...dir), new THREE.Vector3(), new THREE.Vector3(0, 1, 0)).setPosition(q.p[0], q.p[1], 0);
  K.add(lathe([[0.030, -0.012], [0.028, 0.012], [0.024, 0.018], [0.0225, 0.022]], K.seg(22, 10)), 0x5f625a, MAT_RUBBER, MID_RUBBER, { m });
  K.add(lathe([[0.022, 0.018], [0.023, 0.024], [0.040, 0.027], [0.0455, 0.031], [0.0455, 0.036], [0.0440, 0.038], [0.0440, 0.047], [0.0455, 0.049], [0.0455, 0.054], [0.0440, 0.056], [0.0440, 0.070], [0.0455, 0.072], [0.0455, 0.076], [0.0425, 0.079], [0.016, 0.079], [0.015, 0.076], [0, 0.076]], K.seg(30, 14)), 0x565b45, MAT_PAINT, MID_TITANIUM, { m });
  K.add(lathe([[0.0446, 0.058], [0.0450, 0.059], [0.0450, 0.067], [0.0446, 0.068]], K.seg(30, 14)), COL.tCrimson, MAT_LOOP, MID_PATCH, { m });
}

// Eyeball with a painted iris, both lids and the brow. `at(phi, th, off)` is a point on the face in head-bone units.
function eyes(K, at, skinHex, isBlue) {
  const R = 0.0120;
  const white = linear(0xb9b0a4), iris = linear(isBlue ? 0x3d5566 : 0x47331f), black = linear(0x0b0a0a);
  for (const s of [-1, 1]) {
    const ep = at(1.50, s * 0.36, 0);
    const c = [ep[0] * HEAD_M - R * 0.50, ep[1] * HEAD_M, ep[2] * HEAD_M];
    const yaw = -s * 0.10;
    const ball = new THREE.SphereGeometry(R, K.seg(20, 10), K.seg(22, 8));
    const p = ball.attributes.position, col = [];
    for (let i = 0; i < p.count; i++) {
      const a = Math.acos(clamp(p.getY(i) / R, -1, 1)); // angle from the gaze axis (+y before turning)
      const v = a < 0.20 ? black : a < 0.52 ? iris.map((q) => q * (0.7 + 0.6 * smooth01((a - 0.2) / 0.3))) : white.map((q) => q * lerp(0.95, 0.45, smooth01((a - 0.6) / 0.7)));
      const w = linear(0xffffff);
      col.push(v[0] / w[0], v[1] / w[1], v[2] / w[2]);
    }
    ball.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    ball.rotateZ(-PI / 2).rotateY(yaw).translate(...c);
    K.add(ball, 0xffffff, [0.28, 0.0], MID_SKIN);
    const lid = (t0, t1, k, hex) => K.add(new THREE.SphereGeometry(R * k, K.seg(16, 8), 6, PI * 0.5, PI, t0, t1 - t0).rotateY(yaw).translate(...c), hex, MAT_SKIN, MID_SKIN, { ao: 0.86 });
    lid(0.10, PI * 0.5 - 0.31, 1.13, skinHex);
    lid(PI * 0.5 + 0.38, PI - 0.10, 1.11, skinHex);
    // Lash line along the upper lid
    const lash = Array.from({ length: 7 }, (_, i) => { const a = lerp(-1.25, 1.25, i / 6) - yaw, e = 0.31 - 0.055 * Math.abs(i - 3); return [c[0] + R * 1.14 * Math.cos(a) * Math.cos(e), c[1] + R * 1.14 * Math.sin(e), c[2] + R * 1.14 * Math.sin(a) * Math.cos(e)]; });
    K.add(tube(lash, 0.0010, 10, 4), 0x17110e, MAT_FATIGUE, MID_KNIT);
    const brow = [[1.375, 0.17], [1.345, 0.34], [1.375, 0.54]].map(([phi, th]) => at(phi, s * th, 0.002).map((v) => v * HEAD_M));
    K.add(tube(brow, 0.0030, 10, 5), isBlue ? 0x2a211a : 0x1c1613, MAT_LOOP, MID_KNIT);
  }
}

function bareHead(K, isBlue) {
  const half = SKULL[2] * HEAD_M;
  if (isBlue) {
    earDefenders(K, half + 0.008, false);
    const top = Array.from({ length: 13 }, (_, i) => { const a = lerp(-0.10, PI + 0.10, i / 12); return [-0.008, 0.008 + 0.126 * Math.sin(a), (half + 0.022) * Math.cos(a)]; });
    K.add(ribbon(top.map((p) => ({ p, n: norm([0, p[1], p[2]]) })), 0.026, 0.006, K.seg(3, 2)), 0x20252b, MAT_WEB, MID_CORDURA);
  } else {
    for (const s of [-1, 1]) {
      const m = frameOf(FACE.on(s * 1.62, 0.0, 0.002)).m;
      K.add(lathe([[0.012, -0.004], [0.020, 0.000], [0.021, 0.008], [0.016, 0.011], [0, 0.012]], K.seg(18, 10)), 0x1d1f21, MAT_RUBBER, MID_RUBBER, { m });
    }
  }
}

/**
 * Adds everything on the head except skin and balaclava to `list` (ops_gear.js bakes it on B_HEAD).
 * `face(phi, th, off)` returns a point of the bare face in head-bone units, relative to the head centre.
 */
export function buildHeadgear(list, team, role, helmet, opt) {
  // Only breachers (role 0) build twice (with and without a back shield); share their parts once.
  if (role !== 0) {
    wear(kit(list, Boolean(opt.lite)), team, role, helmet, opt);
    return;
  }
  const key = `${team}|${role}|${helmet ? 1 : 0}|${opt.lite ? 1 : 0}`;
  let parts = built.get(key);
  if (!parts) {
    parts = [];
    wear(kit(parts, Boolean(opt.lite)), team, role, helmet, opt);
    built.set(key, parts);
  }
  for (const q of parts) list.push(q);
}
const built = new Map();

/** Drop cached headgear source geometries (optionally one combo) once bodies are baked. */
export function releaseHeadgear(team, role, helmet, lite) {
  if (arguments.length === 0) { built.clear(); return; }
  built.delete(`${team}|${role}|${helmet ? 1 : 0}|${lite ? 1 : 0}`);
}

function wear(K, team, role, helmet, { face, skinHex }) {
  const isBlue = team === 1;
  if (wearsHoodMask(team, role, helmet)) hoodMask(K);
  else if (!(team === 0 && role === 0 && helmet)) eyes(K, face, skinHex, isBlue);
  if (!helmet) { bareHead(K, isBlue); return; }
  if (isBlue) {
    const web = [0x23282e, MAT_WEB, MID_CORDURA];
    if (role === 0) {
      heavyHelmet(K);
      K.strap(HEAVY, [1.15], ...web);
      return;
    }
    highCut(K, role);
    earDefenders(K, SKULL[2] * HEAD_M + 0.008, true);
    if (role === 1) panoramicMask(K);
    else { goggles(K, 0x1b1e22); K.strap(HIGH_CUT, [1.05, 2.25], ...web); }
    return;
  }
  const hide = [0x5a4330, MAT_LEATHER, MID_LEATHER, 0.018];
  if (role === 0) altyn(K);
  else if (role === 1) { ssh68(K); K.strap(SSH68, [1.35], ...hide); } else { clothHelmet(K); goggles(K, 0x2a2620); K.strap(COVER, [1.35], ...hide); }
}

// The red smoke specialist's mask is a hood: it replaces the balaclava.
export const wearsHoodMask = (team, role, helmet) => team === 0 && role === 1 && Boolean(helmet);
export const HOOD_HEX = 0x6b6e65;

// Thin curved pane on a surface, between two heights that may vary with the angle
function sheet(S, a, lo, hi, off, nf = 26, ny = 5) {
  const pos = [], idx = [];
  for (let j = 0; j <= ny; j++) for (let i = 0; i <= nf; i++) {
    const f = lerp(-a, a, i / nf);
    pos.push(...S.on(f, lerp(lo(f), hi(f), j / ny), off).p);
  }
  for (let j = 0; j < ny; j++) for (let i = 0; i < nf; i++) { const p = j * (nf + 1) + i, q = p + nf + 1; idx.push(p, q, p + 1, p + 1, q, q + 1); }
  return meshOf(pos, idx);
}
const slotGlass = () => sheet(PLATE, ALTYN_SLOT.a + 0.02, () => ALTYN_SLOT.lo - 0.002, () => ALTYN_SLOT.hi + 0.002, 0.0015, 16, 2);

// Glass, for ops_gear.js buildVisorGeometry: { g, hex, rimEdge, alpha } in head-bone units.
export function buildHeadGlass(team, role, helmet) {
  const out = [];
  const push = (g, hex, rimEdge, alpha) => out.push({ g: g.scale(1 / HEAD_M, 1 / HEAD_M, 1 / HEAD_M).translate(HEAD_X, HEAD_Y, 0), hex, rimEdge, alpha });
  if (team === 1 && helmet && role === 0) {
    // Laminated visor: outer and inner face, with the thickness showing along the lower edge
    push(sheet(RIOT, 1.165, () => -0.095, () => 0.056, 0.002), 0xc4d8eb, 0.0, 0.10);
    push(sheet(RIOT, 1.15, () => -0.090, () => 0.052, -0.012), 0xa9c0d4, 0.0, 0.05);
  } else if (team === 1 && helmet && role === 1) {
    push(sheet(LENS, 0.90, (f) => -0.040 + 0.014 * Math.exp(-((f / 0.22) ** 2)), () => 0.026, 0.001), 0x7f97aa, 0.08, 0.30);
  } else if (helmet && role === 2) {
    const lens = sheet(LENS, 0.70, (f) => -0.029 + 0.013 * Math.exp(-((f / 0.17) ** 2)), () => 0.029, 0.001);
    if (team === 1) push(lens, 0x6d7f8d, 0.08, 0.34);
    else push(lens, 0x3a2a1c, 0.10, 0.55);
  } else if (team === 1 && !helmet) {
    push(sheet(LENS, 0.66, (f) => -0.018 + 0.012 * Math.exp(-((f / 0.17) ** 2)), () => 0.018, -0.012, 20, 2), 0x9cb8d0, 0.08, 0.16);
  } else if (team === 0 && helmet && role === 0) {
    push(slotGlass(), 0x15191b, 0.10, 0.80);
  }
  return out;
}

/**
 * The helmet of one team and role without its wearer: same shell and fittings, plus the liner pads and the
 * chin strap that show once it is off. Goggles and masks stay behind: they are strapped to the face.
 * Small on screen and built at load, so it always has the light fittings; only the shell is finer on high quality.
 */
export function looseHelmetParts(team, role = 1, lite = false) {
  const list = [];
  const K = kit(list, true, lite ? [40, 12] : [72, 20]);
  const H = team === 1 ? (role === 0 ? HEAVY : HIGH_CUT) : [ALTYN, SSH68, COVER][role];
  if (H === HEAVY) heavyHelmet(K, true);
  else if (H === HIGH_CUT) highCut(K, role, true);
  else if (H === ALTYN) altyn(K, true);
  else if (H === SSH68) ssh68(K, true);
  else clothHelmet(K, true);
  // Chin strap hanging inside the opening
  const web = team === 1 ? [0x23282e, MAT_WEB, MID_CORDURA] : [COL.tBoot, MAT_LEATHER, MID_LEATHER];
  const y = H.surf.y + H.rim(1.4);
  const flat = (at) => ({ p: at.p || at, n: [0, 1, 0] }); // lies level, also where it leaves the shell
  K.add(ribbon([H.surf.on(-1.4, H.rim(1.4) + 0.010, -0.009), [0.030, y + 0.012, -0.045], [0.042, y + 0.004, 0.012], H.surf.on(1.4, H.rim(1.4) + 0.010, -0.009)].map(flat), 0.017, 0.0022, 6), ...web);
  // The slot's dark glass: the worn helmet has it in the transparent visor mesh, which a dropped one does not get
  if (H === ALTYN) {
    const inner = slotGlass();
    inner.setIndex(Array.from(inner.index.array).reverse());
    inner.computeVertexNormals();
    for (const g of [slotGlass(), inner]) K.add(g, 0x15191b, [0.12, 0.0], MID_OPTIC);
  }
  return list;
}
