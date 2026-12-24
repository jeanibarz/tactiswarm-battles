/**
 * Outdoor ground of the maps that have a photographed surface (GROUNDS): one continuous yard, street or
 * square instead of a small tile stamped over the whole map.
 *
 * paintYard() paints what a drone would see from above into the floor bake (every tier): lanes or poured
 * bays, trench and square repairs, cracks, wheel paths, oil, drifted sand and wall dirt.
 * createYardGrain() adds photographed grain on top (high tier), outdoors only.
 *
 * It is all paint: nothing here may look like a wall, a gap, a shadow or blood. Broad tones stay
 * within a few percent of the base, and nothing is drawn as a ring, an arc or a bright line,
 * because those shapes already mean something in play.
 */
import * as THREE from '../vendor/three.module.min.js';
import { makeRng } from './common.js?v=25';
import { TILE_WALL, TILE_THIN_COVER, TILE_SITE_A, TILE_SITE_B, TILE_SPAWN_BLUE, TILE_SPAWN_RED, TILE_LOW_COVER, TILE_DOOR, speckleCanvas, valueNoiseCanvas } from './env_bake.js?v=29';

/** How far a spill's blobs reach from its centre, as a multiple of its `r`. */
export const OIL_REACH = 2.1;

/** 1 where a tile is open yard: outdoors, and not a wall or a door plate. */
export function yardTiles(field) {
  const { w, h, tiles, indoor } = field;
  const yard = new Uint8Array(w * h);
  for (let i = 0; i < yard.length; i++) {
    const t = tiles[i] || 0;
    yard[i] = !indoor[i] && t !== TILE_WALL && t !== TILE_DOOR ? 1 : 0;
  }
  return yard;
}

/**
 * Where the marks go, in metres: { alongX, lanes, patches, trenches, wheels, cracks, oil }.
 * Pure and deterministic, so tests can check it without a canvas.
 */
export function planYard(field, seed = 1) {
  const { w, h, tiles } = field;
  const rng = makeRng((0xa5fa17 ^ Math.imul(seed, 2654435761)) >>> 0);
  for (let k = 0; k < 8; k++) rng(); // nearby seeds start out alike
  const yard = yardTiles(field);
  const area = yard.reduce((a, b) => a + b, 0);
  const at = (x, z) => (x >= 0 && z >= 0 && x < w && z < h ? tiles[Math.floor(z) * w + Math.floor(x)] || 0 : TILE_WALL);
  const open = (x, z) => x >= 0 && z >= 0 && x < w && z < h && yard[Math.floor(z) * w + Math.floor(x)] === 1;
  // Painted zones carry information, so repairs, cracks and oil keep off them. Lane seams and wheel paths belong to the
  // asphalt itself: they run on faintly under the paint.
  const zone = (x, z) => [TILE_SITE_A, TILE_SITE_B, TILE_SPAWN_BLUE, TILE_SPAWN_RED].includes(at(x, z));
  const clear = (x0, z0, x1, z1) => {
    // Half-metre steps cannot jump over a tile, and the last step always lands on the far edge.
    for (let z = z0; ; z = Math.min(z + 0.5, z1)) {
      for (let x = x0; ; x = Math.min(x + 0.5, x1)) {
        if (!open(x, z) || zone(x, z)) return false;
        if (x >= x1) break;
      }
      if (z >= z1) return true;
    }
  };
  const alongX = rng() < 0.5;
  const long = alongX ? w : h;
  const wide = alongX ? h : w;
  const point = (along, across) => (alongX ? [along, across] : [across, along]);

  const lanes = [];
  for (let c = -rng() * 3; c < wide;) {
    const width = 3 + rng() * 2.2;
    lanes.push({ at: c, width, tone: (rng() - 0.5) * 2, closed: rng() < 0.3 }); // closed: laid while warm, no joint to see
    c += width;
  }

  // Straight runs with no wall or cover for 14 m or more: that is where vehicles drive.
  const free = (x, z) => open(x, z) && at(x, z) !== TILE_THIN_COVER && at(x, z) !== TILE_LOW_COVER;
  const wheels = [];
  for (const dirX of [true, false]) {
    const runs = [];
    for (let c = 2.5; c < (dirX ? h : w) - 2; c += 1) {
      let start = -1;
      for (let t = 0; t <= (dirX ? w : h); t++) {
        let ok = t < (dirX ? w : h);
        for (let o = -1.5; ok && o <= 1.5; o++) ok = dirX ? free(t + 0.5, c + o) : free(c + o, t + 0.5);
        if (ok && start < 0) start = t;
        if (!ok && start >= 0) {
          if (t - start >= 14) runs.push({ dirX, c, a: start, b: t });
          start = -1;
        }
      }
    }
    runs.sort((p, q) => q.b - q.a - (p.b - p.a) || p.c - q.c);
    const kept = [];
    for (const r of runs) if (kept.length < 3 && kept.every((k) => Math.abs(k.c - r.c) > 7)) kept.push({ ...r, c: r.c + (rng() - 0.5) * 0.5 });
    wheels.push(...kept);
  }

  const patches = [];
  for (let k = 0; k < 200 && patches.length < Math.round(area / 330); k++) {
    const a = 1.2 + rng() * 2.2, b = 1 + rng() * 1.4;
    const [pw, pd] = alongX ? [a, b] : [b, a];
    const x0 = rng() * (w - pw), z0 = rng() * (h - pd);
    if (!clear(x0, z0, x0 + pw, z0 + pd)) continue;
    if (patches.some((p) => x0 < p.x1 + 3 && x0 + pw > p.x0 - 3 && z0 < p.z1 + 3 && z0 + pd > p.z0 - 3)) continue;
    patches.push({ x0, z0, x1: x0 + pw, z1: z0 + pd, tone: rng() < 0.75 ? 0.4 + rng() * 0.6 : -(0.2 + rng() * 0.4) });
  }

  // A pipe or cable was laid across the yard once: a narrow strip of newer asphalt, cut short by walls and zones.
  const trenches = [];
  for (let k = 0; k < 60 && trenches.length < Math.max(1, Math.round(area / 2200)); k++) {
    const dirX = trenches.length ? !trenches[0].dirX : !alongX;
    const c = 3 + rng() * ((dirX ? h : w) - 6);
    const half = 0.32 + rng() * 0.12;
    let best = null;
    for (let t = 0, start = 0; t <= (dirX ? w : h); t += 0.5) {
      const ok = t < (dirX ? w : h) && (dirX ? clear(t, c - half, t, c + half) : clear(c - half, t, c + half, t));
      if (ok) continue;
      if (!best || t - start > best[1] - best[0]) best = [start, t];
      start = t + 0.5;
    }
    if (best[1] - best[0] < 9) continue;
    const [a, b] = [best[0], best[1] - 0.5];
    trenches.push(dirX ? { dirX, x0: a, z0: c - half, x1: b, z1: c + half } : { dirX, x0: c - half, z0: a, x1: c + half, z1: b });
  }

  // Cracks start at seams and wander along or across the lanes; the older ones were sealed with bitumen.
  const cracks = [];
  const crack = (x, z, heading, steps, sealed, depth) => {
    const pts = [[x, z]];
    let turn = 0;
    for (let s = 0; s < steps; s++) {
      turn = turn * 0.45 + (rng() - 0.5) * 0.95;
      const d = 0.22 + rng() * 0.33;
      x += Math.cos(heading + turn) * d;
      z += Math.sin(heading + turn) * d;
      if (!clear(x, z, x, z)) break;
      pts.push([x, z]);
      if (depth > 0 && rng() < 0.1) crack(x, z, heading + (rng() < 0.5 ? 1 : -1) * (0.7 + rng() * 0.7), 3 + Math.floor(rng() * 8), false, depth - 1);
    }
    if (pts.length > 3) cracks.push({ pts, sealed, branch: depth === 0 });
  };
  const roots = Math.round(area / 170);
  for (let k = 0, n = 0; k < 400 && n < roots; k++) {
    const lane = lanes[Math.floor(rng() * lanes.length)];
    const [x, z] = point(rng() * long, lane.at + (rng() < 0.6 ? 0 : rng() * lane.width));
    if (!clear(x, z, x, z)) continue;
    n++;
    const across = rng() < 0.45;
    crack(x, z, (across === alongX ? Math.PI / 2 : 0) + (rng() < 0.5 ? Math.PI : 0), 6 + Math.floor(rng() * 20), rng() < 0.4, 1);
  }

  const oil = [];
  for (let k = 0; k < 300 && wheels.length && oil.length < Math.round(area / 260); k++) {
    const r = wheels[Math.floor(rng() * wheels.length)];
    const t = r.a + 1 + rng() * (r.b - r.a - 2), c = r.c + (rng() - 0.5) * 0.9;
    const [x, z] = r.dirX ? [t, c] : [c, t];
    const size = 0.1 + rng() * 0.2, reach = OIL_REACH * size;
    if (clear(x - reach, z - reach, x + reach, z + reach)) oil.push({ x, z, r: size, a: 0.4 + rng() * 0.6 });
  }
  return { alongX, lanes, wheels, patches, trenches, cracks, oil };
}

/**
 * Asphalt grey for a map's floor colour, lifted most on the darkest maps so soldiers and cast shadows stand out. Not
 * higher: vision cones are max-blended over the floor, so a brighter ground hides them, and a redder one hides the red
 * team's. A trace of blue also sets khaki uniforms off.
 */
export function yardColour(rgb) {
  const luma = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) * 0.9 + 16;
  return [luma * 0.92, luma * 1.015, luma * 1.07].map((v) => Math.min(255, v));
}

const mix = (rgb, to, k) => rgb.map((v, i) => v + (to[i] - v) * k);
const darker = (rgb, k) => rgb.map((v) => v * k);
const grey = (rgb) => { const l = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]; return [l, l, l]; };

/**
 * How each map style's ground is made; styles that are not listed keep their tile pattern from env_bake.js.
 *   asset   module with the photo
 *   wide    share of a turned and enlarged second copy of the photo, which hides its repeats
 *   shift   hide the repeats by moving the photo about instead, area by area: for stones, which must keep their size
 *   relief  strength of the photo's bumps
 *   wheels  tone and strength of straight wheel paths
 *   dirt, dirtForce  colour that gathers along walls (times the ground's own), and how much of it
 *   crumbs  tone of what has fallen off the walls and lies at their feet
 *   weeds   [share of the metres of wall with weeds at the foot, colour]
 */
export const GROUNDS = {
  asphalt: {
    asset: './asset_asphalt.js?v=1', wide: 0.42, relief: 1, colour: yardColour,
    lanes: true, repairs: true, cracks: 1, oil: true, wheels: [1.9, 1], dirt: [1.72, 1.64, 1.52], dirtForce: 1, crumbs: 1.7, weeds: [0.16, '78,84,50'],
  },
  // Reactor and tower decks: concrete poured in long strips, cut into bays of uneven length.
  steel: {
    asset: './asset_ground_concrete.js?v=1', wide: 0.35, relief: 0.8,
    // Darker and warmer than the blue-grey roofs around it, or roofs would pass for ground.
    colour: (rgb) => grey(yardColour(rgb)).map((v, i) => v * [0.86, 0.84, 0.81][i]),
    bays: true, repairs: true, cracks: 1, oil: true, wheels: [0.3, 2.6], dirt: [0.62, 0.6, 0.56], dirtForce: 1, crumbs: 1.35, weeds: [0.08, '78,84,50'],
  },
  // Desert villages: trodden earth, wheel ruts, small stones and sand blown against the walls.
  sandstone: {
    asset: './asset_ground_earth.js?v=1', wide: 0.4, relief: 0.9, colour: (rgb) => mix(rgb, grey(rgb), 0.12),
    sand: true, wheels: [1, 0], dirt: [1.42, 1.38, 1.28], dirtForce: 2.4, crumbs: 1.25, weeds: [0.1, '128,112,66'],
  },
  // Old towns: small rough setts, relaid here and there, dark where the damp stays, with flagstones along the houses.
  cobble: {
    asset: './asset_ground_setts.js?v=1', wide: 0, shift: true, relief: 1, colour: (rgb) => darker(mix(rgb, grey(rgb), 0.25), 0.88),
    setts: true, repairs: true, wheels: [1.7, 1.6], dirt: [0.55, 0.57, 0.46], dirtForce: 1.7, crumbs: 1.5, weeds: [0.24, '74,86,44'],
  },
};

/** Poured concrete: each lane cut into bays of uneven length, [{ along, across, len, wide, tone }]. Pure, like planYard. */
export function planBays(plan, long, seed = 1) {
  const rng = makeRng((0xba75 ^ Math.imul(seed, 2654435761)) >>> 0);
  for (let k = 0; k < 8; k++) rng();
  const bays = [];
  for (const l of plan.lanes) {
    for (let t = -rng() * 5; t < long;) {
      const len = 4.2 + rng() * 4.6;
      bays.push({ along: t, across: l.at, len, wide: l.width, tone: (rng() - 0.5) * 2 });
      t += len;
    }
  }
  return bays;
}

/** One 5 m square of setts laid in arcs, for the tiers without the photo. It repeats, as such paving really does. */
function settTile(tp, rng) {
  const c = document.createElement('canvas');
  const res = c.width = c.height = Math.round(5 * tp);
  const g = c.getContext('2d');
  g.fillStyle = 'rgb(96,96,96)'; // joints; 128 leaves the ground as it is
  g.fillRect(0, 0, res, res);
  const span = 1.25, step = 0.125;
  g.scale(res / 5, res / 5);
  for (let fan = 0; fan < 4; fan++) {
    for (let row = -4; row < 5 / step + 4; row++) {
      for (let k = -5; k < 5; k++) {
        const a = ((k + 0.5 + (row & 1) * 0.5) / 5) * 0.72, r = span / 2 / Math.sin(0.72);
        const x = (fan + 0.5) * span + Math.sin(a) * r, y = row * step + (1 - Math.cos(a)) * r;
        const v = Math.round(134 + (rng() - 0.5) * 46);
        g.save();
        g.translate(x, y);
        g.rotate(a);
        g.fillStyle = `rgb(${v},${v},${v})`;
        g.fillRect(-0.052, -0.052, 0.104, 0.104);
        g.restore();
      }
    }
  }
  return c;
}

/** Value noise around 0 (about -90 to 90), `size` texels a side. In JS: reading a canvas back would stall on the GPU. */
function blotches(cells, rng, size = 512) {
  const sum = new Float32Array(size * size);
  const idx = new Int32Array(size);
  const wArr = new Float32Array(size);
  let total = 0;
  for (let n = cells, amp = 1; amp > 0.2 && n < size; n *= 2, amp *= 0.5) {
    const stride = n + 1;
    const grid = new Float32Array(stride * stride);
    for (let i = 0; i < grid.length; i++) grid[i] = rng();
    const scale = n / size;
    for (let i = 0; i < size; i++) {
      const f = i * scale;
      const k = Math.floor(f);
      const t = f - k;
      idx[i] = k;
      wArr[i] = t * t * (3 - 2 * t);
    }
    for (let y = 0, i = 0; y < size; y++) {
      const ty = wArr[y];
      const a = idx[y] * stride;
      const b = a + stride;
      for (let x = 0; x < size; x++, i++) {
        const kx = idx[x];
        const tx = wArr[x];
        const g00 = grid[a + kx];
        const g10 = grid[b + kx];
        const top = g00 + (grid[a + kx + 1] - g00) * tx;
        const low = g10 + (grid[b + kx + 1] - g10) * tx;
        sum[i] += (top + (low - top) * ty) * amp;
      }
    }
    total += amp;
  }
  const scaleOut = 255 / total;
  for (let i = 0; i < sum.length; i++) sum[i] = sum[i] * scaleOut - 128;
  return sum;
}

/**
 * Paints the ground over the whole floor canvas; rooms, door plates and markings are painted over it later.
 * `speckle` adds painted grain, for the tiers that do not load the photographed one.
 */
export function paintYard(g, { field, tp, outRgb, seed, speckle = false, style = 'asphalt' }) {
  const look = GROUNDS[style];
  const { w, h } = field;
  const plan = planYard(field, seed);
  const rng = makeRng(0x7a2d ^ (seed * 7919));
  const yard = yardTiles(field);
  const dim = Math.max(w, h);
  const base = look.colour(outRgb);
  const tone = (k, a = 1) => `rgba(${base.map((v) => Math.round(Math.min(255, v * k))).join(',')},${a})`;
  g.save();
  g.scale(tp, tp); // metres from here on
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = 'high';
  g.fillStyle = tone(1);
  g.fillRect(0, 0, w, h);
  const strip = (along, across, len, wide) => (plan.alongX ? g.fillRect(along, across, len, wide) : g.fillRect(across, along, wide, len));
  const long = plan.alongX ? w : h;

  const bays = look.bays ? planBays(plan, long, seed) : [];
  for (const b of bays) {
    g.fillStyle = b.tone > 0 ? tone(1.5, b.tone * 0.15) : tone(0.5, -b.tone * 0.15);
    strip(b.along, b.across, b.len, b.wide);
  }
  if (look.lanes) for (const l of plan.lanes) {
    g.fillStyle = l.tone > 0 ? tone(1.4, l.tone * 0.12) : tone(0.5, -l.tone * 0.1);
    strip(0, l.at, long, l.width);
  }

  // Ageing: broad fading and a finer mottle, neither of which repeats across the map.
  const noise = (res, cell, octaves, lo, hi) => valueNoiseCanvas(res, Math.max(1, Math.round(dim / cell)), rng, octaves, lo, hi);
  g.globalCompositeOperation = 'overlay';
  g.globalAlpha = 0.42;
  g.drawImage(noise(512, 13, 5, 64, 196), 0, 0, dim, dim);
  g.globalAlpha = look.bays ? 0.2 : 0.34; // the concrete photo has blotches of its own
  g.drawImage(noise(512, 1.7, 3, 50, 206), 0, 0, dim, dim);
  if (speckle && look.setts) {
    g.save();
    g.scale(1 / tp, 1 / tp);
    g.globalAlpha = 0.85;
    g.fillStyle = g.createPattern(settTile(tp, rng), 'repeat');
    g.fillRect(0, 0, w * tp, h * tp);
    g.restore();
  } else if (speckle) {
    g.save();
    g.scale(1 / tp, 1 / tp); // one grain per texel
    g.globalAlpha = 0.3;
    g.fillStyle = g.createPattern(speckleCanvas(256, rng, 80), 'repeat');
    g.fillRect(0, 0, w * tp, h * tp);
    g.restore();
  }
  g.globalCompositeOperation = 'source-over';
  g.globalAlpha = 1;

  // Soft marks are painted apart and then eaten away by noise, so none has a clean edge. `spread` enlarges the noise;
  // below 1 it would end before the map does and cut the marks off along a line.
  const field512 = blotches(Math.max(1, Math.round(dim / 1.5)), rng);
  const maskCanvas = document.createElement('canvas');
  maskCanvas.width = maskCanvas.height = 512;
  const maskCtx = maskCanvas.getContext('2d');
  const maskImg = maskCtx.createImageData(512, 512);
  const maskData = maskImg.data;
  const wornPool = new Map();
  const worn = (res, spread, hard, keep, paint) => {
    const cw = Math.round((res * w) / dim);
    const ch = Math.round((res * h) / dim);
    const key = `${cw}x${ch}`;
    let c = wornPool.get(key);
    if (!c) {
      c = document.createElement('canvas');
      c.width = cw;
      c.height = ch;
      wornPool.set(key, c);
    }
    const s = c.getContext('2d');
    s.save();
    s.setTransform(1, 0, 0, 1, 0, 0);
    s.globalCompositeOperation = 'source-over';
    s.clearRect(0, 0, cw, ch);
    s.scale(res / dim, res / dim);
    paint(s);
    s.globalCompositeOperation = 'destination-in';
    for (let i = 0; i < field512.length; i++) {
      const a = field512[i] * hard + keep;
      maskData[i * 4 + 3] = a < 0 ? 0 : a > 255 ? 255 : a;
    }
    maskCtx.putImageData(maskImg, 0, 0);
    s.drawImage(maskCanvas, 0, 0, dim * spread, dim * spread);
    s.restore();
    g.drawImage(c, 0, 0, w, h);
  };

  if (look.setts) paintRelaid(g, { w, h, tone, worn, yard, rng });
  if (look.sand) paintSand(g, { w, h, dim, tone, worn, plan, yard, rng });

  // Wheel paths: two bands, polished pale or rubbed dark by tyres, fading out at both ends.
  const [wheelTone, wheelForce] = look.wheels;
  if (wheelForce) worn(1024, 1.7, 5, 105, (s) => {
    for (const r of plan.wheels) {
      for (const side of [-0.85, 0.85]) {
        for (const [half, force] of [[0.36, 0.03], [0.25, 0.035], [0.14, 0.04]]) {
          const a = force * wheelForce;
          const [x0, z0, x1, z1] = r.dirX ? [r.a, 0, r.b, 0] : [0, r.a, 0, r.b];
          const grad = s.createLinearGradient(x0, z0, x1, z1);
          const fade = Math.min(0.45, 4 / (r.b - r.a));
          grad.addColorStop(0, tone(wheelTone, 0));
          grad.addColorStop(fade, tone(wheelTone, a));
          grad.addColorStop(1 - fade, tone(wheelTone, a));
          grad.addColorStop(1, tone(wheelTone, 0));
          s.fillStyle = grad;
          if (r.dirX) s.fillRect(r.a, r.c + side - half, r.b - r.a, half * 2);
          else s.fillRect(r.c + side - half, r.a, half * 2, r.b - r.a);
        }
      }
    }
  });

  // Repairs are cut by hand: corners are off by a few centimetres and no edge is quite straight.
  const cuts = !look.repairs ? [] : [...plan.trenches.map((t) => ({ ...t, fill: tone(0.55, 0.13) })),
    ...plan.patches.map((p) => ({ ...p, fill: p.tone > 0 ? tone(0.5, 0.09 + p.tone * 0.13) : tone(1.5, -p.tone * 0.22) }))].map((c) => {
    const [x0, z0, x1, z1] = [c.x0 + 0.09, c.z0 + 0.09, c.x1 - 0.09, c.z1 - 0.09]; // room for the wobble inside the plan
    const at = [[x0, z0], [x1, z0], [x1, z1], [x0, z1]].map(([x, z]) => [x + (rng() - 0.5) * 0.14, z + (rng() - 0.5) * 0.14]);
    const pts = at.flatMap(([x0, z0], k) => {
      const [x1, z1] = at[(k + 1) % 4];
      const n = Math.max(2, Math.ceil(Math.hypot(x1 - x0, z1 - z0) / 0.45));
      return Array.from({ length: n }, (_, m) => [x0 + ((x1 - x0) * m) / n + (rng() - 0.5) * 0.04, z0 + ((z1 - z0) * m) / n + (rng() - 0.5) * 0.04]);
    });
    return { pts, fill: c.fill, trench: 'dirX' in c };
  });
  const outline = (ctx, pts) => { ctx.beginPath(); for (const [x, z] of pts) ctx.lineTo(x, z); ctx.closePath(); };
  for (const c of cuts) { g.fillStyle = c.fill; outline(g, c.pts); g.fill(); }
  // Seams between the lanes, and the bitumen laid by hand along every saw cut. Both thin out in places.
  worn(2048, 1, 4, 185, (s) => {
    s.lineJoin = 'round';
    const line = (at, half, style) => {
      s.strokeStyle = style;
      s.lineWidth = half * 2;
      s.beginPath();
      for (let t = 0; t <= long; t += 0.5) {
        const c = at + Math.sin(t * 1.7 + at) * 0.012 + Math.sin(t * 0.43 + at * 3) * 0.03;
        if (plan.alongX) s.lineTo(t, c);
        else s.lineTo(c, t);
      }
      s.stroke();
    };
    for (const b of bays) {
      // The saw cut between two bays, and the dirt that rain leaves along it.
      s.fillStyle = tone(0.5, 0.16);
      for (const half of [0.07, 0.035]) {
        if (plan.alongX) { s.fillRect(b.along - half, b.across, half * 2, b.wide); s.fillRect(b.along, b.across - half, b.len, half * 2); }
        else { s.fillRect(b.across, b.along - half, b.wide, half * 2); s.fillRect(b.across - half, b.along, half * 2, b.len); }
      }
      s.fillStyle = tone(0.2, 0.55);
      if (plan.alongX) { s.fillRect(b.along - 0.012, b.across, 0.024, b.wide); s.fillRect(b.along, b.across - 0.012, b.len, 0.024); }
      else { s.fillRect(b.across, b.along - 0.012, b.wide, 0.024); s.fillRect(b.across - 0.012, b.along, 0.024, b.len); }
    }
    if (look.lanes) for (const l of plan.lanes) {
      if (l.closed) continue;
      line(l.at, 0.075, tone(0.55, 0.12));
      line(l.at, 0.017, tone(0.2, 0.5));
    }
    if (!look.setts) for (const c of cuts) { // relaid setts have no saw cut
      s.strokeStyle = tone(0.34, c.trench ? 0.26 : 0.36);
      s.lineWidth = Math.max(0.03, 0.9 / tp) * (1.1 + rng() * 0.9);
      outline(s, c.pts);
      s.stroke();
    }
  });

  const px = 1 / tp;
  g.lineCap = 'round';
  g.lineJoin = 'round';
  const trace = (pts, width, style) => {
    g.strokeStyle = style;
    g.lineWidth = Math.max(width, px * 0.7);
    g.beginPath();
    for (const [x, z] of pts) g.lineTo(x, z);
    g.stroke();
  };
  // A crack opens and closes along its way; at one even width it would look like a wire.
  const broken = (pts, width, alpha) => {
    for (let k = 1; k < pts.length; k++) {
      if (rng() < 0.12) continue;
      const open = 0.45 + rng() * 1.1;
      trace(pts.slice(k - 1, k + 1), width * open, tone(0.2, alpha * Math.min(1, 0.45 + open * 0.45)));
    }
  };
  const cracks = plan.cracks.slice(0, Math.round(plan.cracks.length * (look.cracks || 0)));
  for (const c of cracks) {
    if (c.sealed && look.lanes) {
      trace(c.pts, 0.085, tone(0.42, 0.34));
    } else {
      trace(c.pts, c.branch ? 0.05 : 0.09, tone(0.55, 0.12)); // crumbled edge
      broken(c.pts, c.branch ? 0.014 : 0.026, c.branch ? 0.34 : 0.5);
    }
  }

  if (look.oil) for (const o of plan.oil) {
    for (let k = 0; k < 4; k++) {
      const x = o.x + (rng() - 0.5) * o.r * 1.6, z = o.z + (rng() - 0.5) * o.r * 1.6, r = o.r * (0.5 + rng() * 0.8);
      const grad = g.createRadialGradient(x, z, 0, x, z, r);
      grad.addColorStop(0, tone(0.3, 0.2 * o.a));
      grad.addColorStop(0.55, tone(0.35, 0.13 * o.a));
      grad.addColorStop(1, tone(0.4, 0));
      g.fillStyle = grad;
      g.fillRect(x - r, z - r, r * 2, r * 2);
    }
  }

  if (look.setts) paintMargin(g, { w, h, tone, yard, tiles: field.tiles, rng });

  // Dust, sand or damp dirt that gathers against walls and cover.
  worn(1024, 1, 3.2, 150, (s) => {
    for (const [reach, a] of [[0.95, 0.06], [0.6, 0.09], [0.34, 0.12], [0.16, 0.14]]) {
      s.fillStyle = `rgba(${base.map((v, k) => Math.round(Math.min(255, v * look.dirt[k]))).join(',')},${a * look.dirtForce})`;
      s.beginPath();
      for (let z = 0; z < h; z++) {
        for (let x = 0; x < w; x++) {
          if (yard[z * w + x]) continue;
          s.rect(x - reach, z - reach, 1 + reach * 2, 1 + reach * 2);
        }
      }
      s.fill();
    }
  });
  paintFoot(g, { w, h, tone, yard, tiles: field.tiles, rng, look, px });
  g.restore();
  return plan;
}

/** Old paving: areas taken up and relaid with stones of another age, and dark damp where nobody walks. */
function paintRelaid(g, { w, h, tone, worn, yard, rng }) {
  const open = (x, z) => x >= 0 && z >= 0 && x < w && z < h && yard[Math.floor(z) * w + Math.floor(x)] === 1;
  for (let k = 0; k < (w * h) / 130; k++) {
    const x = rng() * w, z = rng() * h, a = 1.5 + rng() * 5, b = 1.2 + rng() * 3, dark = rng() < 0.6;
    if (!open(x, z)) continue;
    g.fillStyle = dark ? tone(0.5, 0.1 + rng() * 0.16) : tone(1.5, 0.08 + rng() * 0.12);
    g.beginPath(); // stepped edges: whole stones are taken out, never half ones
    const [hx, hz] = rng() < 0.5 ? [a / 2, b / 2] : [b / 2, a / 2];
    const step = 0.36;
    for (let t = -hz; t < hz; t += step) g.rect(x - hx - Math.floor(rng() * 3) * 0.12, z + t, hx * 2 + Math.floor(rng() * 3) * 0.24, step);
    g.fill();
  }
  worn(1024, 1.1, 3.4, 95, (s) => {
    for (let k = 0; k < (w * h) / 60; k++) {
      const x = rng() * w, z = rng() * h, r = 1 + rng() * 3.4;
      const grad = s.createRadialGradient(x, z, 0, x, z, r);
      grad.addColorStop(0, tone(0.42, 0.34));
      grad.addColorStop(1, tone(0.42, 0));
      s.fillStyle = grad;
      s.fillRect(x - r, z - r, r * 2, r * 2);
    }
  });
}

/** Width of the flagstones along the houses of an old town, in metres. */
export const MARGIN = 0.75;

/** Calls each(x, z, size along x, size along z) for the margin on every side where an open tile touches a wall. */
function marginRuns({ w, h, tiles, yard }, each) {
  const wall = (x, z) => x >= 0 && z >= 0 && x < w && z < h && tiles[z * w + x] === TILE_WALL;
  for (let z = 0; z < h; z++) for (let x = 0; x < w; x++) {
    if (!yard[z * w + x]) continue;
    if (wall(x, z - 1)) each(x, z, 1, MARGIN);
    if (wall(x, z + 1)) each(x, z + 1 - MARGIN, 1, MARGIN);
    if (wall(x - 1, z)) each(x, z, MARGIN, 1);
    if (wall(x + 1, z)) each(x + 1 - MARGIN, z, MARGIN, 1);
  }
}

/** Long flagstones along the houses, each a little lighter or darker, with a worn kerb line towards the street. */
function paintMargin(g, { w, h, tone, yard, tiles, rng }) {
  marginRuns({ w, h, tiles, yard }, (x, z, lx, lz) => {
    g.fillStyle = tone(0.5, 1);
    g.fillRect(x, z, lx, lz);
    const cut = 0.4 + rng() * 0.2; // two stones a metre, never at the same place
    for (const [a, b] of [[0, cut], [cut, 1]]) {
      g.fillStyle = tone(1.08 + rng() * 0.24);
      if (lx > lz) g.fillRect(x + a + 0.015, z + 0.02, b - a - 0.03, lz - 0.05);
      else g.fillRect(x + 0.02, z + a + 0.015, lx - 0.05, b - a - 0.03);
    }
  });
}

/** Grit and crumbs that fell off the walls, thickest right at their feet, and a few weeds in the joint. */
function paintFoot(g, { w, h, tone, yard, tiles, rng, look, px }) {
  marginRuns({ w, h, tiles, yard }, (x, z, lx, lz) => {
    const alongX = lx > lz;
    const first = Number.isInteger(alongX ? z : x); // is the wall on the side with the lower coordinate?
    const at = (t, d) => (alongX ? [x + t, first ? z + d : z + lz - d] : [first ? x + d : x + lx - d, z + t]);
    const heap = rng() ** 2;
    for (let k = Math.round(4 + heap * 34); k > 0; k--) {
      const r = 0.011 + rng() ** 4 * 0.045;
      const [cx, cz] = at(rng(), 0.02 + rng() ** 2.4 * 0.55);
      const k2 = look.crumbs * (0.6 + rng() * 0.6);
      if (r < px * 0.45) continue;
      g.fillStyle = tone(0.3, 0.5);
      g.fillRect(cx - r * 0.4, cz - r * 0.4, r * 2.3, r * 2);
      g.fillStyle = tone(k2, 0.9);
      g.fillRect(cx - r, cz - r, r * 2, r * 1.6);
    }
    if (rng() > look.weeds[0]) return;
    const [cx, cz] = at(rng(), 0.05);
    g.lineCap = 'round';
    for (let k = 7 + Math.floor(rng() * 12); k > 0; k--) {
      const a = rng() * Math.PI * 2, len = 0.05 + rng() * 0.13, ox = cx + (rng() - 0.5) * 0.25 * (alongX ? 1 : 0.3), oz = cz + (rng() - 0.5) * 0.25 * (alongX ? 0.3 : 1);
      g.strokeStyle = `rgba(${look.weeds[1]},${0.45 + rng() * 0.4})`;
      g.lineWidth = Math.max(0.012, px * 0.7);
      g.beginPath();
      g.moveTo(ox, oz);
      g.lineTo(ox + Math.cos(a) * len, oz + Math.sin(a) * len);
      g.stroke();
    }
  });
}

/** Trodden earth: broad worn and dusty areas, sand blown one way, and small stones that each cast a tiny shadow. */
function paintSand(g, { w, h, dim, tone, worn, plan, yard, rng }) {
  worn(1024, 1.3, 4, 120, (s) => {
    for (const r of plan.wheels) { // the strip that everybody walks and drives on is packed smooth and pale
      s.fillStyle = tone(1.35, 0.2);
      if (r.dirX) s.fillRect(r.a, r.c - 1.7, r.b - r.a, 3.4);
      else s.fillRect(r.c - 1.7, r.a, 3.4, r.b - r.a);
    }
  });
  worn(1024, 1, 3.5, 90, (s) => {
    for (let k = 0; k < (w * h) / 45; k++) {
      const len = 2 + rng() * 6, wide = 0.35 + rng() * 1.1;
      s.save();
      s.translate(rng() * w, rng() * h);
      s.rotate(0.35 + (rng() - 0.5) * 0.3);
      s.scale(len, wide);
      const grad = s.createRadialGradient(0, 0, 0, 0, 0, 1);
      const pale = rng() < 0.65;
      grad.addColorStop(0, pale ? tone(1.4, 0.3) : tone(0.6, 0.2));
      grad.addColorStop(1, pale ? tone(1.4, 0) : tone(0.6, 0));
      s.fillStyle = grad;
      s.fillRect(-1, -1, 2, 2);
      s.restore();
    }
  });
  // Ruts: a few vehicles went the same way, none in quite the same track.
  worn(2048, 1.2, 4, 130, (s) => {
    s.lineJoin = 'round';
    for (const r of plan.wheels) {
      for (let pass = 0; pass < 4; pass++) {
        const from = r.a + rng() * (r.b - r.a) * 0.3, to = r.b - rng() * (r.b - r.a) * 0.3;
        const off = (rng() - 0.5) * 1.5, sway = 0.25 + rng() * 0.45, wave = 5 + rng() * 6, phase = rng() * 6.28;
        for (const side of [-0.8, 0.8]) {
          for (const [dx, wide, style] of [[0.13, 0.1, tone(1.5, 0.16)], [0, 0.17, tone(0.42, 0.17)]]) { // pushed-up edge, then the rut
            s.strokeStyle = style;
            s.lineWidth = wide;
            s.beginPath();
            for (let t = from; t <= to; t += 0.4) {
              const c = r.c + off + side + dx + Math.sin(t / wave + phase) * sway;
              if (r.dirX) s.lineTo(t, c);
              else s.lineTo(c, t);
            }
            s.stroke();
          }
        }
      }
    }
  });
  const px = dim / g.canvas.width;
  for (let k = 0; k < (w * h) / 2.2; k++) {
    const x = rng() * w, z = rng() * h, r = 0.012 + rng() ** 4 * 0.05, k2 = 0.75 + rng() * 0.6;
    if (r < px * 0.45 || !yard[Math.floor(z) * w + Math.floor(x)]) continue;
    g.fillStyle = tone(0.35, 0.45);
    g.fillRect(x - r * 0.4, z - r * 0.4, r * 2.2, r * 2);
    g.fillStyle = tone(k2, 0.9);
    g.fillRect(x - r, z - r, r * 2, r * 1.7);
  }
}

// ---- Photographed grain -----------------------------------------------------------

/** Texels per metre of the mask that says where the photo shows; a multiple of 4, for MARGIN. */
export const MASK_PER_METRE = 4;

function flatTexture(r, g, b, srgb) {
  const t = new THREE.DataTexture(new Uint8Array([r, g, b, 255]), 1, 1);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.needsUpdate = true;
  return t;
}

/**
 * Photographed grain for one kind of ground (a key of GROUNDS). dress(material, field) prepares a floor material; the
 * photo arrives later and simply appears (`ready` resolves then, or when it could not be loaded and the floor stays plain).
 */
export function createYardGrain(style, anisotropy = 1) {
  const look = GROUNDS[style];
  const uniforms = {
    tYardGrain: { value: flatTexture(188, 188, 188, true) }, // linear 0.5: no change
    tYardNormal: { value: flatTexture(128, 128, 255, false) },
    tYardMask: { value: null },
    uYard: { value: new THREE.Vector3(64, 64, 2.35) }, // map width, map height, metres per repeat
    uYardLook: { value: new THREE.Vector3(look.wide, look.relief, look.shift ? 1 : 0) },
  };
  let gone = false;
  const swap = (u, tex) => { u.value?.dispose(); u.value = tex; };
  const picture = async (url, srgb) => {
    const img = new Image();
    img.src = url;
    await img.decode();
    const t = new THREE.Texture(img);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = anisotropy;
    if (srgb) t.colorSpace = THREE.SRGBColorSpace;
    t.needsUpdate = true;
    return t;
  };
  const ready = (async () => {
    try {
      const { default: asset } = await import(look.asset);
      const loads = await Promise.allSettled([picture(asset.grain, true), picture(asset.normal, false)]);
      const failed = loads.find((l) => l.status === 'rejected');
      if (gone || failed) { // one of the two may have loaded
        for (const l of loads) l.value?.dispose();
        if (failed) throw failed.reason;
        return;
      }
      const [grain, normal] = loads.map((l) => l.value);
      swap(uniforms.tYardGrain, grain);
      swap(uniforms.tYardNormal, normal);
      uniforms.uYard.value.z = asset.metres;
    } catch (e) {
      console.warn(`${style} grain not loaded:`, e);
    }
  })();

  function updateMask(field) {
    const { w, h } = field;
    const yard = yardTiles(field);
    const n = MASK_PER_METRE, mw = w * n;
    const data = new Uint8Array(mw * h * n * 4);
    const fill = (x, z, lx, lz, v) => { // v runs north
      for (let j = z * n; j < (z + lz) * n; j++) for (let i = x * n; i < (x + lx) * n; i++) data[((h * n - 1 - j) * mw + i) * 4] = v;
    };
    for (let z = 0; z < h; z++) for (let x = 0; x < w; x++) fill(x, z, 1, 1, yard[z * w + x] * 255);
    if (look.setts) marginRuns({ w, h, tiles: field.tiles, yard }, (x, z, lx, lz) => fill(x, z, lx, lz, 70)); // smooth flagstones
    const mask = new THREE.DataTexture(data, mw, h * n);
    mask.needsUpdate = true;
    swap(uniforms.tYardMask, mask);
    uniforms.uYard.value.x = w;
    uniforms.uYard.value.y = h;
  }

  function dress(mat, field) {
    updateMask(field);
    mat.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, uniforms);
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>
uniform sampler2D tYardGrain;
uniform sampler2D tYardNormal;
uniform sampler2D tYardMask;
uniform vec3 uYard;
uniform vec3 uYardLook;
float yardHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float yardNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(yardHash(i), yardHash(i + vec2(1.0, 0.0)), f.x), mix(yardHash(i + vec2(0.0, 1.0)), yardHash(i + 1.0), f.x), f.y);
}
vec2 yardMove(float k) { return fract(vec2(0.7549, 0.5698) * k); } // steps that spread evenly; the first stays put
const mat2 YARD_TURN = mat2(0.788, 0.616, -0.616, 0.788);`)
        // The photo at its real size, and turned and enlarged so that no repeat lines up and stones show from above.
        .replace('#include <map_fragment>', `#include <map_fragment>
vec2 yardUv = vMapUv * uYard.xy / uYard.z;
vec2 yardUvWide = YARD_TURN * yardUv * 0.29 + 0.37;
float yardMask = texture2D(tYardMask, vMapUv).r;
// Moved about: noise splits the ground into areas, and each takes the photo from another place. The whole-numbered part
// picks the place, so only the narrow border between two areas mixes them.
float yardArea = yardNoise(vMapUv * uYard.xy / 3.1) * 9.0 * uYardLook.z;
float yardBlend = smoothstep(0.35, 0.65, fract(yardArea)) * uYardLook.z;
vec2 yardDx = dFdx(yardUv), yardDy = dFdy(yardUv);
vec2 yardUvA = yardUv + yardMove(floor(yardArea)) * uYardLook.z;
vec2 yardUvB = yardUv + yardMove(floor(yardArea) + 1.0) * uYardLook.z;
vec3 yardGrain = mix(textureGrad(tYardGrain, yardUvA, yardDx, yardDy), textureGrad(tYardGrain, yardUvB, yardDx, yardDy), yardBlend).rgb * 2.0;
vec3 yardWide = texture2D(tYardGrain, yardUvWide).rgb * 2.0;
diffuseColor.rgb *= mix(vec3(1.0), yardGrain * mix(vec3(1.0), yardWide, uYardLook.x), yardMask);`)
        // Only for a material with a normal map in tangent space, which every floor on this tier has.
        .replace('#include <normal_fragment_maps>', `vec3 mapN = texture2D(normalMap, vNormalMapUv).xyz * 2.0 - 1.0;
mapN.xy *= normalScale;
vec3 yardN = mix(textureGrad(tYardNormal, yardUvA, yardDx, yardDy), textureGrad(tYardNormal, yardUvB, yardDx, yardDy), yardBlend).xyz * 2.0 - 1.0;
yardN.xy += (texture2D(tYardNormal, yardUvWide).xy * 2.0 - 1.0) * YARD_TURN * (uYardLook.x * 1.19);
yardN.xy *= uYardLook.y;
normal = normalize(tbn * mix(mapN, yardN, yardMask));`);
    };
    mat.customProgramCacheKey = () => 'yard-grain-v2';
  }

  return {
    ready,
    dress,
    updateMask,
    dispose() {
      gone = true;
      for (const u of [uniforms.tYardGrain, uniforms.tYardNormal, uniforms.tYardMask]) swap(u, null);
    },
  };
}
