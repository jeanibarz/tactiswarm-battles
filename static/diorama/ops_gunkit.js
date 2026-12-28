/**
 * Small hard-surface modelling kit for the firearms (DOM-free, used by ops_guns.js).
 * Every builder returns an indexed geometry with position, normal and color: rounded edges get smooth
 * normals and a lighter colour, the way handled steel and polymer wear. `K.lite` = low quality tier.
 */
import * as THREE from '../vendor/three.module.min.js';

const TAU = Math.PI * 2;
const HARD = 0.60; // corners sharper than this (radians) keep a crisp edge

function mesh() {
  const pos = [];
  const nor = [];
  const col = [];
  const idx = [];
  return {
    idx,
    v(x, y, z, nx, ny, nz, c = 1) {
      pos.push(x, y, z);
      const l = Math.hypot(nx, ny, nz) || 1;
      nor.push(nx / l, ny / l, nz / l);
      col.push(c, c, c);
      return pos.length / 3 - 1;
    },
    // Triangle wound to agree with its corner normals; empty ones are dropped.
    tri(a, b, c) {
      const p = (i, k) => pos[i * 3 + k];
      const ux = p(b, 0) - p(a, 0), uy = p(b, 1) - p(a, 1), uz = p(b, 2) - p(a, 2);
      const vx = p(c, 0) - p(a, 0), vy = p(c, 1) - p(a, 1), vz = p(c, 2) - p(a, 2);
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      if (nx * nx + ny * ny + nz * nz < 1e-20) return;
      const s = (k) => nor[a * 3 + k] + nor[b * 3 + k] + nor[c * 3 + k];
      if (nx * s(0) + ny * s(1) + nz * s(2) >= 0) idx.push(a, b, c);
      else idx.push(a, c, b);
    },
    quad(a, b, c, d) { this.tri(a, b, c); this.tri(a, c, d); },
    build() {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
      g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
      g.setIndex(idx);
      return g;
    },
  };
}

// Ring point moved inward by d. Past the centre of its fillet it follows the corner's own direction, so that
// an edge wider than the fillet never folds over.
function inset(q, d) {
  const e = Math.max(0, d - q.r);
  return [q.x - q.mx * (d - e) - q.bx * e, q.y - q.my * (d - e) - q.by * e];
}

// Outline [[x, y, fillet?], ...] -> ring of points with normal n, inset direction m, fillet radius r, corner direction b.
// A sharp corner gives two entries at one place, one per wall.
function ring(outline, hole, lite) {
  let area = 0;
  outline.forEach((p, i) => { const q = outline[(i + 1) % outline.length]; area += p[0] * q[1] - q[0] * p[1]; });
  const P = (area > 0) === !hole ? outline : [...outline].reverse();
  const n = P.length;
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = P[(i + n - 1) % n];
    const p = P[i];
    const b = P[(i + 1) % n];
    const l1 = Math.hypot(p[0] - a[0], p[1] - a[1]);
    const l2 = Math.hypot(b[0] - p[0], b[1] - p[1]);
    const d1 = [(p[0] - a[0]) / l1, (p[1] - a[1]) / l1];
    const d2 = [(b[0] - p[0]) / l2, (b[1] - p[1]) / l2];
    const turn = Math.atan2(d1[0] * d2[1] - d1[1] * d2[0], d1[0] * d2[0] + d1[1] * d2[1]);
    const n1 = [d1[1], -d1[0]];
    const n2 = [d2[1], -d2[0]];
    const at = Math.abs(turn);
    const k = 1 / Math.max(0.3, 1 + n1[0] * n2[0] + n1[1] * n2[1]);
    const mx = (n1[0] + n2[0]) * k;
    const my = (n1[1] + n2[1]) * k;
    const plain = { x: p[0], y: p[1], mx, my, r: Infinity, bx: mx, by: my };
    if (p[2] > 0 && at > 0.08) {
      const t = Math.min(p[2] * Math.tan(at / 2), l1 * 0.49, l2 * 0.49);
      const r = t / Math.tan(at / 2);
      const s = Math.sign(turn);
      const cx = p[0] - d1[0] * t - s * n1[0] * r;
      const cy = p[1] - d1[1] * t - s * n1[1] * r;
      const steps = Math.max(1, Math.ceil(at / (lite ? 0.8 : 0.32)));
      const a0 = Math.atan2(n1[1], n1[0]);
      for (let k = 0; k <= steps; k++) {
        const ang = a0 + (turn * k) / steps;
        const nx = Math.cos(ang);
        const ny = Math.sin(ang);
        out.push({ x: cx + s * nx * r, y: cy + s * ny * r, nx, ny, mx: nx, my: ny, r: s > 0 ? r : Infinity, bx: mx, by: my });
      }
    } else {
      if (at < HARD) out.push({ ...plain, nx: mx, ny: my });
      else out.push({ ...plain, nx: n1[0], ny: n1[1] }, { ...plain, nx: n2[0], ny: n2[1], twin: true });
    }
  }
  return out;
}

export function makeKit(lite = false) {
  /**
   * Plate cut from a side outline and centred on z = 0. `b` edge radius, `edge` brightness of the worn edge,
   * `holes` real openings, `back: false` leaves out the hidden -z side. Outline corners take an optional fillet radius as third number.
   */
  function solid(outline, width, { b = 0.0016, edge = 1.55, holes = [], back = true } = {}) {
    const m = mesh();
    const r = Math.min(b, width * 0.45);
    const bs = r <= 0 ? 0 : lite ? 1 : 2;
    const layers = [];
    for (let k = bs; k >= 0; k--) {
      const a = bs ? (k / bs) * Math.PI * 0.5 : 0;
      layers.push([r * (1 - Math.cos(a)), width / 2 - r + r * Math.sin(a), Math.cos(a), Math.sin(a), k > 0 && k < bs ? edge : 1]);
    }
    if (back) for (let k = bs; k >= 0; k--) { const l = layers[k]; layers.push([l[0], -l[1], l[2], -l[3], l[4]]); }
    else layers.push([0, -width / 2, 1, 0, 1]);
    const rings = [ring(outline, false, lite), ...holes.map((h) => ring(h, true, lite))];
    for (const R of rings) {
      const ids = layers.map(([d, z, c, s, e]) => R.map((q) => m.v(...inset(q, d), z, q.nx * c, q.ny * c, s, e)));
      for (let k = 0; k + 1 < layers.length; k++) for (let i = 0; i < R.length; i++) {
        const j = (i + 1) % R.length;
        if (!R[j].twin) m.quad(ids[k][i], ids[k + 1][i], ids[k + 1][j], ids[k][j]);
      }
    }
    const flat = rings.map((R) => R.filter((q) => !q.twin).map((q) => new THREE.Vector2(...inset(q, r))));
    const faces = THREE.ShapeUtils.triangulateShape(flat[0], flat.slice(1));
    const all = flat.flat();
    for (const s of back ? [1, -1] : [1]) {
      const id = all.map((q) => m.v(q.x, q.y, (s * width) / 2, 0, 0, s));
      for (const f of faces) m.tri(id[f[0]], id[f[1]], id[f[2]]);
    }
    return m.build();
  }

  // Cross-section [[z, y, fillet?], ...] pushed along the barrel from x0 to x1.
  function solidX(section, x0, x1, opt) {
    const g = solid(section, x1 - x0, opt);
    g.rotateY(Math.PI / 2);
    g.translate((x0 + x1) / 2, 0, 0);
    return g;
  }

  // Turned part around the barrel direction, profile [[x, radius], ...]. Outer corners get a small worn chamfer.
  function turn(profile, y = 0, z = 0, { segs = 28, edge = 1.6, c = 0.0007 } = {}) {
    const m = mesh();
    const n = lite ? Math.max(8, Math.round(segs * 0.45)) : segs;
    const E = [];
    const dir = (a, b) => { const l = Math.hypot(b[0] - a[0], b[1] - a[1]); return [(b[0] - a[0]) / l, (b[1] - a[1]) / l, l]; };
    for (let i = 0; i < profile.length; i++) {
      const p = profile[i];
      const d1 = i ? dir(profile[i - 1], p) : null;
      const d2 = i + 1 < profile.length ? dir(p, profile[i + 1]) : null;
      if (!d1 || !d2) { const d = d1 || d2; E.push([p[0], p[1], -d[1], d[0], 1]); continue; }
      const cr = d1[0] * d2[1] - d1[1] * d2[0];
      const ang = Math.atan2(cr, d1[0] * d2[0] + d1[1] * d2[1]);
      const nx = -(d1[1] + d2[1]);
      const nr = d1[0] + d2[0];
      if (Math.abs(ang) < HARD) E.push([p[0], p[1], nx, nr, 1]);
      else if (ang < 0 && !lite) {
        const k = Math.min(c, d1[2] * 0.4, d2[2] * 0.4);
        E.push([p[0] - d1[0] * k, p[1] - d1[1] * k, -d1[1], d1[0], 1]);
        E.push([p[0] + (d2[0] - d1[0]) * k * 0.3, p[1] + (d2[1] - d1[1]) * k * 0.3, nx, nr, edge]);
        E.push([p[0] + d2[0] * k, p[1] + d2[1] * k, -d2[1], d2[0], 1]);
      } else E.push([p[0], p[1], -d1[1], d1[0], 1], [p[0], p[1], -d2[1], d2[0], 1]);
    }
    const ids = E.map(([x, r, nx, nr, e]) => Array.from({ length: n }, (_, k) => {
      const a = (k / n) * TAU;
      return m.v(x, y + r * Math.cos(a), z + r * Math.sin(a), nx, nr * Math.cos(a), nr * Math.sin(a), e);
    }));
    for (let i = 0; i + 1 < E.length; i++) for (let k = 0; k < n; k++) m.quad(ids[i][k], ids[i + 1][k], ids[i + 1][(k + 1) % n], ids[i][(k + 1) % n]);
    return m.build();
  }

  /**
   * Rounded body along a path in the XY plane. Station: [x, y, half depth across the path, half width in z, roundness]
   * where roundness 2 is an ellipse and 5 almost a box. `round` closes both ends with a soft edge.
   */
  function loft(stations, { segs = 20, sub = 4, round = 0.003, z = 0 } = {}) {
    const m = mesh();
    const n = lite ? 10 : segs;
    const S = [];
    const steps = lite ? Math.max(1, Math.round(sub / 3)) : sub;
    const at = (i) => stations[Math.max(0, Math.min(stations.length - 1, i))];
    for (let i = 0; i + 1 < stations.length; i++) for (let k = 0; k < steps; k++) {
      const t = k / steps;
      S.push([0, 1, 2, 3, 4].map((c) => {
        const d = c === 4 ? 2.6 : 0;
        const [a, b, e, f] = [at(i - 1)[c] ?? d, at(i)[c] ?? d, at(i + 1)[c] ?? d, at(i + 2)[c] ?? d];
        return b + 0.5 * t * (e - a + t * (2 * a - 5 * b + 4 * e - f + t * (3 * (b - e) + f - a)));
      }));
    }
    S.push([0, 1, 2, 3, 4].map((c) => at(stations.length - 1)[c] ?? 2.6));
    const dirs = S.map((_, i) => {
      const a = S[Math.max(0, i - 1)];
      const b = S[Math.min(S.length - 1, i + 1)];
      const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
      return [(b[0] - a[0]) / l, (b[1] - a[1]) / l];
    });
    const R = [];
    const push = (s, d, off, grow) => R.push({ s: [s[0] + d[0] * off, s[1] + d[1] * off, Math.max(1e-4, s[2] - grow), Math.max(1e-4, s[3] - grow), s[4]], d });
    const last = S.length - 1;
    if (round > 0) { push(S[0], dirs[0], -round, round); push(S[0], dirs[0], -round * 0.7, round * 0.3); }
    S.forEach((s, i) => push(s, dirs[i], 0, 0));
    if (round > 0) { push(S[last], dirs[last], round * 0.7, round * 0.3); push(S[last], dirs[last], round, round); }
    const pts = R.map(({ s, d }) => Array.from({ length: n }, (_, k) => {
      const a = (k / n) * TAU;
      const c = Math.cos(a);
      const q = Math.sin(a);
      const u = Math.sign(c) * Math.abs(c) ** (2 / s[4]) * s[2];
      const w = Math.sign(q) * Math.abs(q) ** (2 / s[4]) * s[3];
      return [s[0] - d[1] * u, s[1] + d[0] * u, z + w];
    }));
    const ids = pts.map((row, i) => row.map((p, k) => {
      const a = pts[Math.max(0, i - 1)][k];
      const b = pts[Math.min(pts.length - 1, i + 1)][k];
      const e = row[(k + 1) % n];
      const f = row[(k + n - 1) % n];
      const t = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
      const o = [e[0] - f[0], e[1] - f[1], e[2] - f[2]];
      let N = [o[1] * t[2] - o[2] * t[1], o[2] * t[0] - o[0] * t[2], o[0] * t[1] - o[1] * t[0]];
      const s = R[i].s;
      if (N[0] * (p[0] - s[0]) + N[1] * (p[1] - s[1]) + N[2] * (p[2] - z) < 0) N = N.map((v) => -v);
      return m.v(p[0], p[1], p[2], N[0], N[1], N[2], 1);
    }));
    for (let i = 0; i + 1 < ids.length; i++) for (let k = 0; k < n; k++) m.quad(ids[i][k], ids[i + 1][k], ids[i + 1][(k + 1) % n], ids[i][(k + 1) % n]);
    for (const [i, s] of [[0, -1], [ids.length - 1, 1]]) {
      const { s: c, d } = R[i];
      const o = m.v(c[0], c[1], z, d[0] * s, d[1] * s, 0);
      const e = pts[i].map((p) => m.v(p[0], p[1], p[2], d[0] * s, d[1] * s, 0));
      for (let k = 0; k < n; k++) m.tri(o, e[k], e[(k + 1) % n]);
    }
    return m.build();
  }

  // Picatinny rail with its real 10 mm tooth pitch (`pitch` in weapon units).
  function rail(x0, x1, y, width = 0.0215, pitch = 0.00842) {
    const m = mesh();
    const w = width / 2;
    const count = Math.max(2, Math.round((x1 - x0) / (lite ? pitch * 2 : pitch)));
    const step = (x1 - x0) / count;
    const face = (pts, n, c = 1) => { const id = pts.map((p) => m.v(p[0], p[1], p[2], n[0], n[1], n[2], c)); for (let i = 1; i + 1 < id.length; i++) m.tri(id[0], id[i], id[i + 1]); };
    const yb = y + 0.0036;
    const ye = y + 0.0062;
    const yt = y + 0.0100;
    // floor of the slots, and the neck below the teeth
    face([[x0, yb, -w * 0.74], [x1, yb, -w * 0.74], [x1, yb, w * 0.74], [x0, yb, w * 0.74]], [0, 1, 0], 0.7);
    for (const s of [-1, 1]) face([[x0, y - 0.001, s * w * 0.74], [x1, y - 0.001, s * w * 0.74], [x1, yb, s * w * 0.74], [x0, yb, s * w * 0.74]], [0, 0, s], 0.8);
    // Half of a tooth's outline, base to crown
    const half = [[w * 0.74, yb - 0.0006], [w, ye - 0.0006], [w, ye + 0.0010], [w * 0.80, yt]];
    for (let i = 0; i < count; i++) {
      const a = x0 + i * step + step * 0.24;
      const b = a + step * 0.53;
      const loop = [...half, ...half.map((p) => [-p[0], p[1]]).reverse()];
      for (let k = 0; k + 1 < loop.length; k++) {
        const [z0, h0] = loop[k];
        const [z1, h1] = loop[k + 1];
        face([[a, h0, z0], [b, h0, z0], [b, h1, z1], [a, h1, z1]], [0, z0 - z1, h1 - h0], k === 2 || k === 4 ? 1.18 : 1);
      }
      for (const [x, s] of [[a, -1], [b, 1]]) face(loop.map((p) => [x, p[1], p[0]]), [s, 0, 0], 0.9);
    }
    return m.build();
  }

  // Round face looking along the barrel (bore, lens). `bulge` makes it a dome, like coated glass.
  function disc(r, x, y, z = 0, dirX = 1, { segs = 20, bulge = 0 } = {}) {
    const m = mesh();
    // Match turn()'s lite segment count so lenses close the full ring of their surrounding tube/bell.
    const n = lite ? Math.max(8, Math.round(segs * 0.45)) : segs;
    const o = m.v(x + dirX * bulge, y, z, dirX, 0, 0, bulge ? 1.6 : 1);
    const k = bulge ? 0.5 : 0;
    const e = Array.from({ length: n }, (_, i) => { const a = (i / n) * TAU; return m.v(x, y + r * Math.cos(a), z + r * Math.sin(a), dirX, k * Math.cos(a), k * Math.sin(a)); });
    for (let i = 0; i < n; i++) m.tri(o, e[i], e[(i + 1) % n]);
    return m.build();
  }

  // Bent round bar or cable through points.
  function wire(pts, r, { segs = 7, steps = 5 } = {}) {
    const curve = new THREE.CatmullRomCurve3(pts.map((p) => new THREE.Vector3(...p)));
    const g = new THREE.TubeGeometry(curve, (pts.length - 1) * (lite ? 2 : steps), r, lite ? 4 : segs, false);
    g.deleteAttribute('uv');
    return g;
  }

  // Pin, screw or rivet head on a side wall: `side` +1 right, -1 left. `dome` rounds it.
  function pin(x, y, z, r, side = 1, { h = 0.0012, dome = false, segs = 14 } = {}) {
    const g = turn(dome ? [[-0.001, r], [h * 0.35, r * 0.96], [h * 0.8, r * 0.62], [h, 0]] : [[-0.001, r], [h, r], [h, r * 0.45], [h * 0.35, r * 0.40], [h * 0.35, 0]], 0, 0, { segs, c: r * 0.16 });
    g.rotateY(-side * Math.PI / 2);
    g.translate(x, y, side * z);
    return g;
  }

  return { lite, solid, solidX, turn, loft, rail, disc, wire, pin };
}

// Mirrors the right half of a cross-section, listed bottom to top.
export const mirrorZ = (half) => [...half, ...half.map(([z, ...r]) => [-z, ...r]).reverse()];

/**
 * Soft contact shadow baked into the vertex colours of a finished gun: how much of the space in front of each
 * vertex other parts fill, looked up in a coarse grid. Flat faces get one value, so big plates stay even.
 */
const STEPS = [2.1, 3.7, 6.0]; // cells
export function shadeContacts(parts, strength = 0.62) {
  const C = 0.0055;
  const box = new THREE.Box3();
  for (const p of parts) { p.g.computeBoundingBox(); box.union(p.g.boundingBox); }
  box.expandByScalar(C * 8);
  const [ox, oy, oz] = box.min.toArray();
  const nx = Math.ceil((box.max.x - ox) / C);
  const ny = Math.ceil((box.max.y - oy) / C);
  const nz = Math.ceil((box.max.z - oz) / C);
  const nyx = nx * ny;
  const invC = 1 / C;
  const grid = new Uint8Array(nyx * nz);
  for (const { g } of parts) {
    const P = g.attributes.position.array;
    const I = g.index.array;
    for (let t = 0; t < I.length; t += 3) {
      const a = I[t] * 3;
      const b = I[t + 1] * 3;
      const c = I[t + 2] * 3;
      const ax = (P[a] - ox) * invC, ay = (P[a + 1] - oy) * invC, az = (P[a + 2] - oz) * invC;
      const e1x = (P[b] - ox) * invC - ax, e1y = (P[b + 1] - oy) * invC - ay, e1z = (P[b + 2] - oz) * invC - az;
      const e2x = (P[c] - ox) * invC - ax, e2y = (P[c + 1] - oy) * invC - ay, e2z = (P[c + 2] - oz) * invC - az;
      const n1 = Math.ceil(Math.hypot(e1x, e1y, e1z)) + 1;
      const n2 = Math.ceil(Math.hypot(e2x, e2y, e2z)) + 1;
      const inv1 = 1 / n1, inv2 = 1 / n2;
      for (let i = 0; i <= n1; i++) {
        const u = i * inv1;
        const bx = ax + e1x * u, by = ay + e1y * u, bz = az + e1z * u;
        const maxJ = Math.floor((1.0001 - u) * n2);
        for (let j = 0; j <= maxJ; j++) {
          const v = j * inv2;
          grid[((bx + e2x * v) | 0) + nx * ((by + e2y * v) | 0) + nyx * ((bz + e2z * v) | 0)] = 1;
        }
      }
    }
  }
  const RAYS = []; // 26 directions, flat: x, y, z
  for (let x = -1; x <= 1; x++) for (let y = -1; y <= 1; y++) for (let z = -1; z <= 1; z++) if (x || y || z) { const l = Math.hypot(x, y, z); RAYS.push(x / l, y / l, z / l); }
  const D = Float64Array.from(RAYS);
  const D0 = new Float64Array(78), D1 = new Float64Array(78), D2 = new Float64Array(78);
  for (let q = 0; q < 78; q++) { D0[q] = D[q] * STEPS[0]; D1[q] = D[q] * STEPS[1]; D2[q] = D[q] * STEPS[2]; }
  const w0 = 1 / STEPS[0], w1 = 1 / STEPS[1], w2 = 1 / STEPS[2];
  for (const { g } of parts) {
    const P = g.attributes.position.array;
    const N = g.attributes.normal.array;
    const n = P.length / 3;
    let K = g.attributes.color;
    if (!K) { K = new THREE.BufferAttribute(new Float32Array(n * 3).fill(1), 3); g.setAttribute('color', K); }
    const occ = new Float32Array(n);
    const faces = new Map(); // flat side faces share one value
    for (let v = 0; v < n; v++) {
      const a = v * 3;
      let hit = 0;
      let all = 0;
      const mx = N[a];
      const my = N[a + 1];
      const mz = N[a + 2];
      // position in cells, lifted off the surface (always >= 2 thanks to box.expandByScalar(C * 8))
      const px = (P[a] - ox) * invC + mx * 0.6;
      const py = (P[a + 1] - oy) * invC + my * 0.6;
      const pz = (P[a + 2] - oz) * invC + mz * 0.6;
      for (let q = 0; q < 78; q += 3) {
        const dn = D[q] * mx + D[q + 1] * my + D[q + 2] * mz;
        if (dn < 0.35) continue;
        all += dn * (w0 + w1 + w2);
        if (grid[((px + D0[q]) | 0) + nx * ((py + D0[q + 1]) | 0) + nyx * ((pz + D0[q + 2]) | 0)]) hit += dn * w0;
        if (grid[((px + D1[q]) | 0) + nx * ((py + D1[q + 1]) | 0) + nyx * ((pz + D1[q + 2]) | 0)]) hit += dn * w1;
        if (grid[((px + D2[q]) | 0) + nx * ((py + D2[q + 1]) | 0) + nyx * ((pz + D2[q + 2]) | 0)]) hit += dn * w2;
      }
      occ[v] = all ? hit / all : 0;
      if (Math.abs(mz) > 0.9999) {
        const key = `${mz > 0}|${Math.round(P[a + 2] * 1e5)}`;
        const f = faces.get(key) || { sum: 0, ids: [] };
        f.sum += occ[v];
        f.ids.push(v);
        faces.set(key, f);
      }
    }
    for (const f of faces.values()) for (const v of f.ids) occ[v] = f.sum / f.ids.length;
    const ka = K.array;
    for (let v = 0; v < n; v++) {
      const f = 1 - strength * occ[v];
      const a = v * 3;
      ka[a] *= f; ka[a + 1] *= f; ka[a + 2] *= f;
    }
  }
}
