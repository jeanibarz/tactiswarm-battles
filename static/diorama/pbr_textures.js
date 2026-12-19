/**
 * Seamless procedural PBR micro-detail DataTextures for TactiSwarm-JEPA 3D operators,
 * weapons, shields, and props.
 *
 * Strictly DOM-free (THREE.DataTexture with Uint8Array — zero Canvas premultiplied-alpha
 * loss, deterministic across browsers & Node, zero network requests, bundles flat via
 * export_public_site.py's viewer/diorama/*.js glob).
 *
 * Channel packing (all maps linear NoColorSpace, RepeatWrapping, mipmapped):
 *   R, G : tangent-space normal XY encoded as [0..255] -> [-1..+1] (neutral = 128, 128)
 *   B    : albedo modulation centred at 128 (subtle natural fabric/metal variation)
 *   A    : secondary mask (roughness delta, scuff/wear noise, Kevlar pebble, or skin pores)
 */
import * as THREE from '../vendor/three.module.min.js';

const TAU = Math.PI * 2;

function hash2Periodic(ix, iy, periodX, periodY, seed) {
  const x = ((ix % periodX) + periodX) % periodX;
  const y = ((iy % periodY) + periodY) % periodY;
  let h = (Math.imul(x + 37, 0x27d4eb2d) ^ Math.imul(y + 91, 0x165667b1) ^ Math.imul(seed, 0x9e3779b1)) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  return (h >>> 0) / 4294967296;
}

function periodicNoise(u, v, period, seed, periodY = period) {
  const fx = u * period;
  const fy = v * periodY;
  const ix = Math.floor(fx);
  const iy = Math.floor(fy);
  const tx = fx - ix;
  const ty = fy - iy;
  const sx = tx * tx * (3 - 2 * tx);
  const sy = ty * ty * (3 - 2 * ty);
  const n00 = hash2Periodic(ix, iy, period, periodY, seed);
  const n10 = hash2Periodic(ix + 1, iy, period, periodY, seed);
  const n01 = hash2Periodic(ix, iy + 1, period, periodY, seed);
  const n11 = hash2Periodic(ix + 1, iy + 1, period, periodY, seed);
  const nx0 = n00 + (n10 - n00) * sx;
  const nx1 = n01 + (n11 - n01) * sx;
  return nx0 + (nx1 - nx0) * sy;
}

function periodicFbm(u, v, basePeriod, octaves, seed) {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let p = basePeriod;
  for (let o = 0; o < octaves; o++) {
    sum += amp * periodicNoise(u, v, p, seed + o * 17);
    norm += amp;
    amp *= 0.5;
    p *= 2;
  }
  return sum / norm;
}

function clampByte(v) {
  const n = Math.round(v);
  return n < 0 ? 0 : n > 255 ? 255 : n;
}

function bakeNormalFromHeight(data, hBuf, size, strength) {
  const mask = size - 1;
  for (let y = 0; y < size; y++) {
    const ym = (y - 1) & mask;
    const yp = (y + 1) & mask;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1) & mask;
      const xp = (x + 1) & mask;
      const dx = (hBuf[y * size + xp] - hBuf[y * size + xm]) * strength;
      const dy = (hBuf[yp * size + x] - hBuf[ym * size + x]) * strength;
      const inv = 1 / Math.hypot(dx, dy, 1);
      const nx = -dx * inv;
      const ny = -dy * inv;
      const i = (y * size + x) * 4;
      data[i] = clampByte(nx * 127 + 128);
      data[i + 1] = clampByte(ny * 127 + 128);
    }
  }
}

function makeTex(data, size, anisotropy) {
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.colorSpace = THREE.NoColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = Math.max(1, Math.min(8, anisotropy | 0));
  tex.needsUpdate = true;
  return tex;
}

/**
 * Generates 4 compact seamless DataTextures shared across every operator, weapon, and shield.
 * Tuned for natural photographic restraint (subtle cloth folds & micro-grain — zero waffle grid!).
 * @param {{ low?: boolean, anisotropy?: number }} [opts]
 */
export function createPbrTextures(opts = {}) {
  const size = opts.low ? 128 : 256;
  const aniso = opts.low ? 1 : (opts.anisotropy || 4);
  const nPix = size * size;

  // 1. tRipstop: Nyquist-safe ripstop crosshatch + pronounced diagonal cloth folds & creases
  const ripData = new Uint8Array(nPix * 4);
  const ripH = new Float32Array(nPix);
  const ripFreq = size === 256 ? 24 : 16;
  const ripMicroFreq = size === 256 ? 48 : 24;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const gx = (u * ripFreq) % 1;
      const gy = (v * ripFreq) % 1;
      const ribX = Math.exp(-Math.pow(Math.min(gx, 1 - gx) / 0.055, 2));
      const ribY = Math.exp(-Math.pow(Math.min(gy, 1 - gy) / 0.055, 2));
      const rip = Math.max(ribX, ribY) * 0.45;
      const twill = size === 256 ? Math.sin((u * 32 + v * 32) * TAU) * 0.5 + 0.5 : 0.5;
      // Natural diagonal cloth wrinkle waves (sleeves/trousers/shirt folds)
      const crease = 0.5 + 0.5 * Math.sin((u * 2 + v * 5 + periodicFbm(u, v, 4, 2, 113) * 1.6) * TAU);
      const fold = periodicFbm(u, v, 3, 3, 101);
      const micro = periodicNoise(u, v, ripMicroFreq, 155);
      const h = (0.14 * rip + 0.08 * twill + 0.42 * crease + 0.36 * fold + 0.06 * micro) / 1.06;
      const i = y * size + x;
      ripH[i] = h;
      const o = i * 4;
      ripData[o + 2] = clampByte(128 + (fold - 0.5) * 68 + (crease - 0.5) * 44 + (rip - 0.08) * 26);
      ripData[o + 3] = clampByte(128 + (0.5 - fold) * 76 + (0.5 - crease) * 34 - rip * 22);
    }
  }
  bakeNormalFromHeight(ripData, ripH, size, size === 256 ? 3.10 : 2.25);

  // 2. tGear: crisp Cordura 1000D weave + pebbled ballistic texture (Nyquist-safe)
  const gearData = new Uint8Array(nPix * 4);
  const gearH = new Float32Array(nPix);
  const wFreq = size === 256 ? 24 : 16;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const cx = Math.floor(u * wFreq);
      const cy = Math.floor(v * wFreq);
      const fx = (u * wFreq) - cx;
      const fy = (v * wFreq) - cy;
      const parity = (cx + cy) & 1;
      const thread = parity ? Math.sin(fx * Math.PI) : Math.sin(fy * Math.PI);
      const weave = 0.55 * thread + 0.45 * Math.sin(fx * Math.PI) * Math.sin(fy * Math.PI);
      const pebble = periodicFbm(u, v, wFreq, 3, 211);
      const macro = periodicFbm(u, v, 4, 3, 241);
      const h = 0.34 * weave + 0.40 * pebble + 0.26 * macro;
      const i = y * size + x;
      gearH[i] = h;
      const o = i * 4;
      gearData[o + 2] = clampByte(128 + (weave - 0.5) * 56 + (pebble - 0.5) * 48 + (macro - 0.5) * 52);
      gearData[o + 3] = clampByte(128 + (pebble - 0.5) * 92 + (0.5 - macro) * 44 + (weave - 0.5) * 24);
    }
  }
  bakeNormalFromHeight(gearData, gearH, size, size === 256 ? 2.75 : 2.00);

  // 3. tHard: brushed titanium/gunmetal (seamless anisotropic periods) + oiled walnut grain + scuff wear in A
  const hardData = new Uint8Array(nPix * 4);
  const hardH = new Float32Array(nPix);
  const sFreq = size === 256 ? 48 : 24;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const s1 = periodicNoise(u, v, sFreq / 4, 307, sFreq);
      const s2 = periodicNoise(u, v, sFreq / 2, 331, sFreq);
      const woodBand = 0.5 + 0.5 * Math.sin((v * 7 + periodicFbm(u, v, 4, 2, 353) * 1.65) * TAU);
      const scuff = periodicFbm(u, v, 8, 4, 389);
      const speck = periodicNoise(u, v, sFreq, 419);
      const h = 0.42 * s1 + 0.22 * s2 + 0.24 * scuff + 0.12 * speck;
      const i = y * size + x;
      hardH[i] = h;
      const o = i * 4;
      hardData[o + 2] = clampByte(128 + (woodBand - 0.5) * 124 + (s1 - 0.5) * 32 + (speck - 0.5) * 18);
      hardData[o + 3] = clampByte(Math.pow(Math.min(1, scuff * 0.78 + speck * 0.22), 1.15) * 255);
    }
  }
  bakeNormalFromHeight(hardData, hardH, size, size === 256 ? 2.15 : 1.55);

  // 4. tCloth: vertical ribbed knit balaclava + deep keffiyeh diamond weave in B + pores in A
  const clothData = new Uint8Array(nPix * 4);
  const clothH = new Float32Array(nPix);
  const ribFreq = size === 256 ? 24 : 16;
  const kmFreq = size === 256 ? 32 : 20;
  const poreFreq = size === 256 ? 48 : 24;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      // Soft vertical knit wales (balaclava fabric — vertical ribs only)
      const rib = 0.5 + 0.5 * Math.cos(u * ribFreq * TAU);
      const knitMicro = 0.5 + 0.5 * Math.cos((v * kmFreq + rib * 0.5) * TAU);
      const knit = 0.72 * rib + 0.28 * knitMicro;
      // Diagonal keffiyeh/shemagh diamond pattern in B
      const d1 = Math.abs(Math.sin((u + v) * 8 * TAU));
      const d2 = Math.abs(Math.sin((u - v) * 8 * TAU));
      const border = Math.min(d1, d2) < 0.20 ? 1.0 : 0.0;
      const knot = (d1 > 0.70 && d2 > 0.70) ? 0.55 : 0.0;
      const shemaghPat = clampByte(182 - border * 120 - knot * 46);
      // Fine isotropic skin pore / ballistic Kevlar speckle in A
      const pores = 0.55 * periodicNoise(u, v, poreFreq, 521) + 0.45 * periodicFbm(u, v, 12, 3, 557);
      const i = y * size + x;
      clothH[i] = knit * 0.72 + pores * 0.28;
      const o = i * 4;
      clothData[o + 2] = shemaghPat;
      clothData[o + 3] = clampByte(pores * 255);
    }
  }
  bakeNormalFromHeight(clothData, clothH, size, size === 256 ? 2.35 : 1.70);

  const tRipstop = makeTex(ripData, size, aniso);
  const tGear = makeTex(gearData, size, aniso);
  const tHard = makeTex(hardData, size, aniso);
  const tCloth = makeTex(clothData, size, aniso);

  return {
    tRipstop,
    tGear,
    tHard,
    tCloth,
    size,
    dispose() {
      tRipstop.dispose();
      tGear.dispose();
      tHard.dispose();
      tCloth.dispose();
    },
  };
}
