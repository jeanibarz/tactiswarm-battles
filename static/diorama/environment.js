/**
 * Environment of the 2.5D diorama: everything that does not move.
 *
 *   - the lighting rig (ONE warm key light along SUN_DIR, cool sky / warm ground
 *     hemisphere, neutral fills) and the operator-only real-time shadow map;
 *   - the static map: baked floor, merged wall mesh, door leaves, cover props;
 *   - the object on the table: engraved frame, bevelled plinth, table surface;
 *   - the two bomb sites (beacon, progress arcs, countdown label);
 *   - dust motes (one draw call, medium/high tiers only).
 *
 * Walls and cover never cast real-time shadows: their shadows and ambient
 * occlusion are baked into the floor texture and vertex colours from the same
 * SUN_DIR, which is also why the 'low' tier (no shadow map, no post) keeps the look.
 *
 * diorama3d.js owns the frame loop; it calls build() from setMap(), clear() from
 * clearStaticMapMeshes(), syncDoors() on breaches and update() / updateSite() per frame.
 */
import * as THREE from '../vendor/three.module.min.js';
import { PALETTE, SUN_DIR, HDR, setOverlay, makeRng } from './common.js?v=9';
import {
  TILE_THIN_COVER, TILE_LOW_COVER, TILE_DOOR, THIN_H, LOW_H, WALL_H,
  buildTileField, makeSunSampler, shadowTintFor, bakeFloor, createFloorDetailMaps,
  valueNoiseCanvas, cssHex,
} from './env_bake.js?v=9';
import {
  GeoBuilder, buildWallGeometry, doorIsHorizontal,
  createBoardConcreteTexture, createPlainConcreteTexture, createPlywoodTexture, createDoorLeafTexture,
  createThinCoverGeometry, createJerseyGeometry, createCrateStackGeometry,
} from './env_walls.js?v=9';

const POLICY_HZ = 20;
const FRAME_W = 1.6; // flat engraved rim around the map
const FRAME_BEVEL = 0.32;
const PLINTH_H = 1.5;
const ARC_SEGMENTS = 48;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function createEnvironment(opts) {
  const { scene, mapGroup, renderer, quality, testMode, createArcGeometry } = opts;
  const lowTier = quality === 'low';
  const highTier = quality === 'high';
  const maxAniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  const texRng = makeRng(0x7ac71c5);
  const _dummy = new THREE.Object3D();
  const _col = new THREE.Color();
  const _v = new THREE.Vector3();
  const _m = new THREE.Matrix4();

  // ================= LIGHTS =================
  // One sun. Everything baked uses the same SUN_DIR, so there is a single shadow
  // direction on screen. Fills are neutral: team hues never light architecture.
  const hemiLight = new THREE.HemisphereLight(PALETTE.skyFill, PALETTE.groundBounce, 1.0);
  scene.add(hemiLight);

  const keyLight = new THREE.DirectionalLight(PALETTE.keyLight, 3.3);
  scene.add(keyLight);
  scene.add(keyLight.target);
  keyLight.castShadow = !lowTier;
  if (!lowTier) {
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    const sm = highTier ? 4096 : 2048;
    keyLight.shadow.mapSize.set(sm, sm);
    keyLight.shadow.bias = -0.0006;
    keyLight.shadow.normalBias = 0.02;
    keyLight.shadow.radius = 2.2;
  }

  // Camera-side fill (from the south, neutral cool white): gives the wall faces
  // the camera actually sees some form without competing with the key.
  const rimLight = new THREE.DirectionalLight(0xdcdfe6, 2.0);
  scene.add(rimLight);
  scene.add(rimLight.target);

  // Low bounce from the east so east faces of operators are not black.
  const fillLight = new THREE.DirectionalLight(0xe9e2d6, 0.28);
  scene.add(fillLight);
  scene.add(fillLight.target);

  function placeLights(mapW, mapH) {
    const cx = mapW * 0.5;
    const cz = mapH * 0.5;
    const d = Math.max(mapW, mapH) * 1.6;
    keyLight.position.set(cx + SUN_DIR.x * d, SUN_DIR.y * d, cz + SUN_DIR.z * d);
    keyLight.target.position.set(cx, 0, cz);
    rimLight.position.set(cx + 0.28 * d, 0.5 * d, cz + 0.82 * d);
    rimLight.target.position.set(cx, 0, cz);
    fillLight.position.set(cx + 0.9 * d, 0.3 * d, cz - 0.2 * d);
    fillLight.target.position.set(cx, 0, cz);
    keyLight.target.updateMatrixWorld();
    rimLight.target.updateMatrixWorld();
    fillLight.target.updateMatrixWorld();

    if (!keyLight.castShadow) return;
    // Fit the shadow frustum to the map slab (ground .. 2.4 m) in light space.
    // Static per map: only operators cast, so the map can use every texel.
    _m.lookAt(keyLight.position, keyLight.target.position, _v.set(0, 1, 0));
    _m.setPosition(keyLight.position);
    _m.invert();
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let k = 0; k < 8; k++) {
      _v.set(k & 1 ? mapW : 0, k & 2 ? 2.4 : 0, k & 4 ? mapH : 0).applyMatrix4(_m);
      minX = Math.min(minX, _v.x); maxX = Math.max(maxX, _v.x);
      minY = Math.min(minY, _v.y); maxY = Math.max(maxY, _v.y);
      minZ = Math.min(minZ, _v.z); maxZ = Math.max(maxZ, _v.z);
    }
    const cam = keyLight.shadow.camera;
    cam.left = minX - 0.5;
    cam.right = maxX + 0.5;
    cam.bottom = minY - 0.5;
    cam.top = maxY + 0.5;
    cam.near = Math.max(0.5, -maxZ - 2);
    cam.far = -minZ + 2;
    cam.updateProjectionMatrix();
    keyLight.shadow.needsUpdate = true;
  }
  placeLights(64, 64);

  // ================= SHARED TEXTURES / MATERIALS / PROP GEOMETRY =================
  const persistent = []; // disposed in dispose()
  const keep = (x) => { persistent.push(x); return x; };

  const boardTex = keep(createBoardConcreteTexture(renderer, texRng));
  const plainTex = keep(createPlainConcreteTexture(renderer, texRng));
  const plyTex = keep(createPlywoodTexture(renderer, texRng));
  const doorTex = keep(createDoorLeafTexture(renderer));

  const wallSideMat = keep(new THREE.MeshStandardMaterial({
    color: 0xffffff, map: boardTex, vertexColors: true, roughness: 0.93, metalness: 0.0,
  }));
  const wallTopMat = keep(new THREE.MeshStandardMaterial({
    color: 0xffffff, map: plainTex, vertexColors: true, roughness: 0.86, metalness: 0.0,
  }));
  // Handle kept by diorama3d.js: render() drives its emissive for the paper-walls rule.
  const thinCoverMat = keep(new THREE.MeshStandardMaterial({
    color: 0xffffff, map: plyTex, vertexColors: true, roughness: 0.8, metalness: 0.0,
    emissive: new THREE.Color(PALETTE.objective), emissiveIntensity: 0.04,
  }));
  const lowCoverMat = keep(new THREE.MeshStandardMaterial({
    color: 0xffffff, map: plainTex, vertexColors: true, roughness: 0.9, metalness: 0.0,
  }));
  const doorMat = keep(new THREE.MeshStandardMaterial({
    color: 0xffffff, map: doorTex, roughness: 0.7, metalness: 0.15,
  }));
  const rimMat = keep(new THREE.MeshStandardMaterial({
    color: 0xffffff, vertexColors: true, roughness: 0.5, metalness: 0.35,
  }));
  const tableMat = keep(new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, depthWrite: false }));

  const thinCoverGeom = keep(createThinCoverGeometry(THIN_H));
  const jerseyGeom = keep(createJerseyGeometry(LOW_H));
  const crateGeom = keep(createCrateStackGeometry(LOW_H));
  const doorLeafGeom = keep(new THREE.BoxGeometry(0.8, WALL_H - 0.24, 0.1));

  let floorDetail = null;
  if (highTier) {
    floorDetail = createFloorDetailMaps(texRng);
    floorDetail.normalMap.anisotropy = maxAniso;
    keep(floorDetail.normalMap);
    keep(floorDetail.roughnessMap);
  }

  // ================= STATIC MAP =================
  const floorCanvas = document.createElement('canvas');
  let floorKey = '';
  let floorTex = null; // survives clear(): re-used when the same map comes back
  let floorMat = null;
  let floorMesh = null;
  let rimTex = null;
  let tableTex = null;
  let perMap = []; // meshes/geometries/textures of the current map
  let doorInst = null;
  let doorRecords = [];
  let curW = 64;
  let curH = 64;
  let lastBakeMs = 0;

  function addStatic(mesh, { receive = true } = {}) {
    mesh.castShadow = false;
    mesh.receiveShadow = receive && !lowTier;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    mapGroup.add(mesh);
    perMap.push(mesh);
    return mesh;
  }

  function clear() {
    for (let i = 0; i < perMap.length; i++) {
      const o = perMap[i];
      mapGroup.remove(o);
      if (o.isInstancedMesh) o.dispose();
      else if (o.geometry && persistent.indexOf(o.geometry) < 0) o.geometry.dispose();
    }
    perMap = [];
    if (floorMat) floorMat.dispose();
    if (rimTex) rimTex.dispose();
    if (tableTex) tableTex.dispose();
    floorMat = null;
    floorMesh = null;
    rimTex = null;
    tableTex = null;
    doorInst = null;
    doorRecords = [];
  }

  function buildRimTexture(mapW, mapH, mapName = '') {
    const M = FRAME_W + FRAME_BEVEL;
    const span = Math.max(mapW, mapH) + 2 * M;
    const size = lowTier ? 1024 : 2048;
    const ppm = size / span;
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const g = c.getContext('2d');
    const rng = makeRng(0x51ab);
    g.fillStyle = '#23262b';
    g.fillRect(0, 0, size, size);
    g.save();
    g.globalCompositeOperation = 'overlay';
    g.globalAlpha = 0.35;
    g.drawImage(valueNoiseCanvas(256, 32, rng, 3, 60, 196), 0, 0, size, size);
    g.restore();
    const X = (x) => (x + M) * ppm;
    const ink = 'rgba(196,204,214,0.86)';
    const inkDim = 'rgba(196,204,214,0.5)';
    // Engraved inner border, hugging the arena.
    g.strokeStyle = ink;
    g.lineWidth = Math.max(1.5, 0.07 * ppm);
    g.strokeRect(X(-0.16), X(-0.16), (mapW + 0.32) * ppm, (mapH + 0.32) * ppm);
    // Ruler ticks every metre; longer every 4 m and 8 m.
    const tick = (x, z, dx, dz, len, wd, style) => {
      g.strokeStyle = style;
      g.lineWidth = wd;
      g.beginPath();
      g.moveTo(X(x), X(z));
      g.lineTo(X(x + dx * len), X(z + dz * len));
      g.stroke();
    };
    const lw = Math.max(1, 0.045 * ppm);
    for (let i = 0; i <= mapW; i++) {
      const len = i % 8 === 0 ? 0.62 : i % 4 === 0 ? 0.4 : 0.2;
      const style = i % 4 === 0 ? ink : inkDim;
      tick(i, -0.16, 0, -1, len, i % 8 === 0 ? lw * 1.6 : lw, style);
      tick(i, mapH + 0.16, 0, 1, len, i % 8 === 0 ? lw * 1.6 : lw, style);
    }
    for (let i = 0; i <= mapH; i++) {
      const len = i % 8 === 0 ? 0.62 : i % 4 === 0 ? 0.4 : 0.2;
      const style = i % 4 === 0 ? ink : inkDim;
      tick(-0.16, i, -1, 0, len, i % 8 === 0 ? lw * 1.6 : lw, style);
      tick(mapW + 0.16, i, 1, 0, len, i % 8 === 0 ? lw * 1.6 : lw, style);
    }
    // Sector coordinates: letters along x, numbers along y (8 m sectors).
    g.font = `800 ${Math.round(0.78 * ppm)}px ui-monospace, "JetBrains Mono", Menlo, monospace`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    const engrave = (text, x, z) => {
      g.fillStyle = 'rgba(0,0,0,0.6)';
      g.fillText(text, X(x) + 1.2, X(z) + 1.2);
      g.fillStyle = ink;
      g.fillText(text, X(x), X(z));
    };
    for (let s = 0; s * 8 < mapW; s++) {
      const x = Math.min(mapW, s * 8 + 4);
      engrave(String.fromCharCode(65 + (s % 26)), x, -1.02);
      engrave(String.fromCharCode(65 + (s % 26)), x, mapH + 1.02);
    }
    for (let s = 0; s * 8 < mapH; s++) {
      const z = Math.min(mapH, s * 8 + 4);
      engrave(String(s + 1), -1.02, z);
      engrave(String(s + 1), mapW + 1.02, z);
    }
    // Scale bar, north mark, and engraved map nameplate on the south rim.
    g.font = `700 ${Math.round(0.42 * ppm)}px ui-monospace, "JetBrains Mono", Menlo, monospace`;
    g.textAlign = 'left';
    g.fillStyle = inkDim;
    const tag = mapName ? `8 M / SECTOR   N ▲   ·   ${String(mapName).toUpperCase()}` : '8 M / SECTOR   N ▲';
    g.fillText(tag, X(0.6), X(mapH + 1.22));
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = maxAniso;
    tex.flipY = false; // uv (0,0) = north-west corner of the canvas, matching world x/z
    return { tex, span, M };
  }

  function buildFrame(mapW, mapH, mapName = '') {
    const { tex, span, M } = buildRimTexture(mapW, mapH, mapName);
    rimTex = tex;
    rimMat.map = rimTex;
    rimMat.needsUpdate = true;
    // Built in coordinates shifted by +M so that uv = position / span.
    const b = new GeoBuilder(1 / span, 1 / (span * 400));
    const white = new THREE.Color(1, 1, 1);
    const bevel = new THREE.Color(1.9, 1.9, 1.9); // catches the key light: a bright edge
    const side = new THREE.Color(0.62, 0.62, 0.62);
    const sideLo = new THREE.Color(0.2, 0.2, 0.2);
    const F = FRAME_W, B = FRAME_BEVEL, P = PLINTH_H;
    const s = (x) => x + M;
    const up = [0, 1, 0];
    const top = (x0, z0, x1, z1) => b.quad(
      [s(x0), 0, s(z0)], [s(x1), 0, s(z0)], [s(x1), 0, s(z1)], [s(x0), 0, s(z1)], white, white, white, white, up);
    top(-F, -F, mapW + F, 0);
    top(-F, mapH, mapW + F, mapH + F);
    top(-F, 0, 0, mapH);
    top(mapW, 0, mapW + F, mapH);
    // Bevel + plinth sides, one edge per direction (outward nx, nz).
    const x0 = -F, x1 = mapW + F, z0 = -F, z1 = mapH + F;
    const edges = [
      [x0, z1, x1, z1, 0, 1], [x1, z1, x1, z0, 1, 0], [x1, z0, x0, z0, 0, -1], [x0, z0, x0, z1, -1, 0],
    ];
    for (const [ax, az, bx, bz, nx, nz] of edges) {
      // Corner offsets: each end is pushed out along both axes so the bevels mitre.
      const oax = ax + (ax === x0 ? -B : B), oaz = az + (az === z0 ? -B : B);
      const obx = bx + (bx === x0 ? -B : B), obz = bz + (bz === z0 ? -B : B);
      b.quad([s(ax), 0, s(az)], [s(bx), 0, s(bz)], [s(obx), -B, s(obz)], [s(oax), -B, s(oaz)],
        bevel, bevel, bevel, bevel, [nx, 1, nz]);
      b.quad([s(oax), -B, s(oaz)], [s(obx), -B, s(obz)], [s(obx), -P, s(obz)], [s(oax), -P, s(oaz)],
        side, side, sideLo, sideLo, [nx, 0, nz]);
    }
    const mesh = new THREE.Mesh(b.build(), rimMat);
    mesh.position.set(-M, 0, -M);
    addStatic(mesh, { receive: false });
  }

  function buildTable(mapW, mapH) {
    // The table is unlit and fades to transparent, so whatever the background is
    // (clear colour today, a graded backdrop after post) it has no visible edge.
    const span = Math.max(mapW, mapH) * 3.4;
    const size = 1024;
    const ppm = size / span;
    const off = (span - Math.max(mapW, mapH)) * 0.5; // world -> canvas offset
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const g = c.getContext('2d');
    const cx = (mapW * 0.5 + off) * ppm;
    const cy = (mapH * 0.5 + off) * ppm;
    // Pool of light on the table top, falling off with distance.
    const grad = g.createRadialGradient(cx, cy, mapW * 0.3 * ppm, cx, cy, size * 0.5);
    grad.addColorStop(0, 'rgba(62,64,71,1)');
    grad.addColorStop(0.3, cssHex(PALETTE.tableTop, 1));
    grad.addColorStop(0.62, cssHex(PALETTE.tableTop, 0.55));
    grad.addColorStop(1, cssHex(PALETTE.tableTop, 0));
    g.fillStyle = grad;
    g.fillRect(0, 0, size, size);
    g.save();
    g.globalCompositeOperation = 'source-atop';
    g.globalAlpha = 0.3;
    g.drawImage(valueNoiseCanvas(256, 48, makeRng(0x7ab1e), 3, 0, 70), 0, 0, size, size);
    g.restore();
    // Soft shadows are small canvases scaled up with smoothing (no ctx.filter).
    const M = FRAME_W + FRAME_BEVEL;
    const soft = (res, grow, dx, dz, alpha) => {
      const sc = document.createElement('canvas');
      sc.width = res;
      sc.height = res;
      const sg = sc.getContext('2d');
      const k = res / span;
      sg.fillStyle = `rgba(0,0,0,${alpha})`;
      sg.fillRect((off - M - grow + dx) * k, (off - M - grow + dz) * k, (mapW + 2 * (M + grow)) * k, (mapH + 2 * (M + grow)) * k);
      g.save();
      g.globalCompositeOperation = 'source-atop';
      g.imageSmoothingEnabled = true;
      g.imageSmoothingQuality = 'high';
      g.drawImage(sc, 0, 0, size, size);
      g.restore();
    };
    // Sun shadow of the plinth (same direction as every other shadow), then contact AO.
    const sx = (-SUN_DIR.x / SUN_DIR.y) * PLINTH_H;
    const sz = (-SUN_DIR.z / SUN_DIR.y) * PLINTH_H;
    soft(160, 0.2, sx, sz, 0.8);
    soft(72, 1.2, sx * 0.4, sz * 0.4, 0.55);
    soft(28, 3.0, 0, 0, 0.4);
    tableTex = new THREE.CanvasTexture(c);
    tableTex.colorSpace = THREE.SRGBColorSpace;
    tableMat.map = tableTex;
    tableMat.needsUpdate = true;
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(span, span), tableMat);
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.set(mapW * 0.5, -PLINTH_H, mapH * 0.5);
    mesh.renderOrder = -10;
    addStatic(mesh, { receive: false });
  }

  function buildProps(field, sunVis, rng) {
    const { w, h, tiles } = field;
    let nThin = 0, nJersey = 0, nCrate = 0, nDoor = 0;
    const lowAt = (x, y) => x >= 0 && y >= 0 && x < w && y < h && tiles[y * w + x] === TILE_LOW_COVER;
    const thinAt = (x, y) => x >= 0 && y >= 0 && x < w && y < h && tiles[y * w + x] === TILE_THIN_COVER;
    for (let ty = 0; ty < h; ty++) {
      for (let tx = 0; tx < w; tx++) {
        const t = tiles[ty * w + tx];
        if (t === TILE_THIN_COVER) nThin++;
        else if (t === TILE_DOOR) nDoor++;
        else if (t === TILE_LOW_COVER) {
          if (lowAt(tx - 1, ty) || lowAt(tx + 1, ty) || lowAt(tx, ty - 1) || lowAt(tx, ty + 1)) nJersey++;
          else nCrate++;
        }
      }
    }
    const mk = (geom, mat, n) => {
      if (n <= 0) return null;
      const inst = new THREE.InstancedMesh(geom, mat, n);
      inst.castShadow = false;
      inst.receiveShadow = !lowTier;
      mapGroup.add(inst);
      perMap.push(inst);
      return inst;
    };
    const thinInst = mk(thinCoverGeom, thinCoverMat, nThin);
    const jerseyInst = mk(jerseyGeom, lowCoverMat, nJersey);
    const crateInst = mk(crateGeom, lowCoverMat, nCrate);
    doorInst = mk(doorLeafGeom, doorMat, nDoor);

    let iThin = 0, iJersey = 0, iCrate = 0, iDoor = 0;
    const GAP = 0.06; // free edges are pulled in; shared edges touch
    for (let ty = 0; ty < h; ty++) {
      for (let tx = 0; tx < w; tx++) {
        const t = tiles[ty * w + tx];
        const wx = tx + 0.5;
        const wz = ty + 0.5;
        if (t === TILE_THIN_COVER) {
          const x0 = tx + (thinAt(tx - 1, ty) ? 0 : GAP);
          const x1 = tx + 1 - (thinAt(tx + 1, ty) ? 0 : GAP);
          const z0 = ty + (thinAt(tx, ty - 1) ? 0 : GAP);
          const z1 = ty + 1 - (thinAt(tx, ty + 1) ? 0 : GAP);
          _dummy.position.set((x0 + x1) * 0.5, 0, (z0 + z1) * 0.5);
          _dummy.rotation.set(0, 0, 0);
          _dummy.scale.set(x1 - x0, 1, z1 - z0);
          _dummy.updateMatrix();
          thinInst.setMatrixAt(iThin, _dummy.matrix);
          shadowTintFor(sunVis(wx, wz, THIN_H), _col);
          thinInst.setColorAt(iThin++, _col);
        } else if (t === TILE_LOW_COVER) {
          const l = lowAt(tx - 1, ty), r = lowAt(tx + 1, ty), u = lowAt(tx, ty - 1), d = lowAt(tx, ty + 1);
          shadowTintFor(sunVis(wx, wz, LOW_H), _col);
          if (l || r || u || d) {
            const alongZ = (u || d) && !(l || r);
            // Run ends are pulled in on the free side only.
            const a = alongZ ? u : l;
            const b = alongZ ? d : r;
            const lo = a ? 0 : GAP;
            const hi = 1 - (b ? 0 : GAP);
            const len = hi - lo;
            const mid = (lo + hi) * 0.5;
            if (alongZ) _dummy.position.set(wx, 0, ty + mid);
            else _dummy.position.set(tx + mid, 0, wz);
            // rotation.y = -90deg maps the barrier's +x onto +z (south).
            _dummy.rotation.set(0, alongZ ? -Math.PI / 2 : 0, 0);
            _dummy.scale.set(len, 1, 1);
            _dummy.updateMatrix();
            jerseyInst.setMatrixAt(iJersey, _dummy.matrix);
            jerseyInst.setColorAt(iJersey++, _col.multiplyScalar(0.94 + rng() * 0.1));
          } else {
            _dummy.position.set(wx, 0, wz);
            _dummy.rotation.set(0, (rng() - 0.5) * 0.36 + (rng() > 0.5 ? Math.PI / 2 : 0), 0);
            _dummy.scale.set(1, 1, 1);
            _dummy.updateMatrix();
            crateInst.setMatrixAt(iCrate, _dummy.matrix);
            crateInst.setColorAt(iCrate++, _col.multiplyScalar(0.92 + rng() * 0.14));
          }
        } else if (t === TILE_DOOR) {
          const horiz = doorIsHorizontal(tiles, w, h, tx, ty);
          _dummy.position.set(wx, (WALL_H - 0.24) * 0.5, wz);
          _dummy.rotation.set(0, horiz ? 0 : Math.PI / 2, 0);
          _dummy.scale.set(1, 1, 1);
          _dummy.updateMatrix();
          doorInst.setMatrixAt(iDoor, _dummy.matrix);
          doorRecords.push({
            tileIdx: ty * w + tx, tx, ty, instIdx: iDoor, intact: true,
            mat4: new THREE.Matrix4().copy(_dummy.matrix),
          });
          iDoor++;
        }
      }
    }
    for (const inst of [thinInst, jerseyInst, crateInst, doorInst]) {
      if (!inst) continue;
      inst.instanceMatrix.needsUpdate = true;
      if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
    }
  }

  /** Full static rebuild. Caller has already called clear(). */
  function build(mapPayload) {
    const t0 = performance.now();
    const mapW = mapPayload.w || 64;
    const mapH = mapPayload.h || 64;
    const tiles = mapPayload.tiles;
    curW = mapW;
    curH = mapH;
    const field = buildTileField(tiles, mapW, mapH);
    const sunVis = makeSunSampler(field);
    const rng = makeRng(((mapPayload.map_version || 1) * 40503) >>> 0);

    // ---- Floor (re-baked only when the map itself changes, not on every round).
    let key = `${quality}|m${mapPayload.map_id ?? 0}|${mapW}x${mapH}|${(mapPayload.site_a || []).join(',')}|${(mapPayload.site_b || []).join(',')}|`;
    let hsh = 2166136261;
    for (let i = 0; i < tiles.length; i++) hsh = Math.imul(hsh ^ tiles[i], 16777619);
    key += (hsh >>> 0).toString(16);
    if (key !== floorKey || !floorTex) {
      bakeFloor(floorCanvas, mapPayload, field, sunVis, {
        size: lowTier ? 1024 : 2048,
        lightRes: lowTier ? 512 : 1024,
      });
      if (floorTex) floorTex.dispose();
      floorTex = new THREE.CanvasTexture(floorCanvas);
      floorTex.colorSpace = THREE.SRGBColorSpace;
      floorTex.anisotropy = maxAniso;
      floorTex.generateMipmaps = true;
      floorTex.minFilter = THREE.LinearMipmapLinearFilter;
      floorKey = key;
    }
    floorMat = new THREE.MeshStandardMaterial({ map: floorTex, roughness: 0.92, metalness: 0.0 });
    if (floorDetail) {
      const rep = Math.max(mapW, mapH) / 4;
      floorDetail.normalMap.repeat.set(rep, rep);
      floorDetail.roughnessMap.repeat.set(rep, rep);
      floorMat.normalMap = floorDetail.normalMap;
      floorMat.normalScale = new THREE.Vector2(0.35, 0.35);
      floorMat.roughnessMap = floorDetail.roughnessMap;
      floorMat.roughness = 1.0;
    }
    floorMesh = new THREE.Mesh(new THREE.PlaneGeometry(mapW, mapH), floorMat);
    floorMesh.rotation.x = -Math.PI / 2;
    floorMesh.position.set(mapW * 0.5, 0, mapH * 0.5);
    addStatic(floorMesh);

    // ---- Walls: two merged meshes (board-formed sides, trowelled tops).
    const mapTheme = mapPayload.theme || {};
    wallTopMat.color.setHex(0xffffff);
    wallSideMat.color.setHex(0xffffff);
    if (mapTheme.accent) {
      const accent = new THREE.Color(mapTheme.accent);
      wallTopMat.color.lerp(accent, 0.14);
      wallSideMat.color.lerp(accent, 0.08);
    }
    const wallGeo = buildWallGeometry(field);
    addStatic(new THREE.Mesh(wallGeo.sides, wallSideMat));
    addStatic(new THREE.Mesh(wallGeo.tops, wallTopMat));

    buildProps(field, sunVis, rng);
    buildFrame(mapW, mapH, mapPayload.map_name || '');
    buildTable(mapW, mapH);
    placeLights(mapW, mapH);
    if (motes) motes.material.uniforms.uBounds.value.set(mapW, 3.4, mapH);
    lastBakeMs = performance.now() - t0;
  }

  /**
   * Incremental door update (breach / restore): only door-leaf instance matrices
   * change. Never re-meshes walls or re-bakes the floor; jambs and lintels stay.
   * onBreach(tx, ty) is called for each door that just opened.
   */
  function syncDoors(tiles, onBreach) {
    if (!doorInst || !doorRecords.length) return;
    let changed = false;
    for (let i = 0; i < doorRecords.length; i++) {
      const rec = doorRecords[i];
      const shouldBeIntact = (tiles[rec.tileIdx] || 0) === TILE_DOOR;
      if (shouldBeIntact === rec.intact) continue;
      rec.intact = shouldBeIntact;
      if (shouldBeIntact) {
        doorInst.setMatrixAt(rec.instIdx, rec.mat4);
      } else {
        _dummy.position.set(rec.tx + 0.5, -10, rec.ty + 0.5);
        _dummy.rotation.set(0, 0, 0);
        _dummy.scale.set(0, 0, 0);
        _dummy.updateMatrix();
        doorInst.setMatrixAt(rec.instIdx, _dummy.matrix);
        if (onBreach) onBreach(rec.tx, rec.ty);
      }
      changed = true;
    }
    if (changed) doorInst.instanceMatrix.needsUpdate = true;
  }

  // ================= BOMB SITES =================
  const glowCanvas = document.createElement('canvas');
  glowCanvas.width = 128;
  glowCanvas.height = 128;
  {
    const g = glowCanvas.getContext('2d');
    const grad = g.createRadialGradient(64, 64, 2, 64, 64, 64);
    grad.addColorStop(0, 'rgba(255,255,255,1)');
    grad.addColorStop(0.25, 'rgba(255,255,255,0.45)');
    grad.addColorStop(0.6, 'rgba(255,255,255,0.12)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, 128, 128);
  }
  const glowTex = keep(new THREE.CanvasTexture(glowCanvas));
  const sitePlaneGeom = keep(new THREE.PlaneGeometry(2, 2));
  const siteRingGeom = keep(new THREE.RingGeometry(0.93, 1.0, 64));
  const beaconBaseGeom = keep(new THREE.CylinderGeometry(0.3, 0.38, 0.16, 20));
  const beaconLensGeom = keep(new THREE.SphereGeometry(0.21, 20, 10, 0, Math.PI * 2, 0, Math.PI * 0.5));
  const beaconBeamGeom = keep(new THREE.CylinderGeometry(0.05, 0.3, 1, 16, 1, true));
  const beaconBaseMat = keep(new THREE.MeshStandardMaterial({ color: 0x2b2e34, roughness: 0.45, metalness: 0.7 }));
  const cAmber = new THREE.Color(PALETTE.objective);
  const cHot = new THREE.Color(PALETTE.objectiveHot);

  function createSite(label) {
    const group = new THREE.Group();
    const flat = (geom, mat, y) => {
      const m = new THREE.Mesh(geom, mat);
      m.rotation.x = -Math.PI / 2;
      m.position.y = y;
      group.add(m);
      return m;
    };
    const additive = (extra) => keep(new THREE.MeshBasicMaterial({
      color: PALETTE.objective, transparent: true, opacity: 0, depthWrite: false,
      blending: THREE.AdditiveBlending, side: THREE.DoubleSide, ...extra,
    }));
    const glowMat = additive({ map: glowTex });
    const glowDisc = flat(sitePlaneGeom, glowMat, 0.03);
    const waveMat = additive({});
    const waveRing = flat(siteRingGeom, waveMat, 0.05);

    const armGeom = keep(createArcGeometry(ARC_SEGMENTS, 0.8, 0.9));
    const armArc = new THREE.Mesh(armGeom, keep(new THREE.MeshBasicMaterial({
      color: cHot.clone().multiplyScalar(1.3), transparent: true, opacity: 0.95, depthWrite: false, side: THREE.DoubleSide,
    })));
    armArc.position.y = 0.06;
    group.add(armArc);
    const defuseGeom = keep(createArcGeometry(ARC_SEGMENTS, 0.68, 0.78));
    const defuseArc = new THREE.Mesh(defuseGeom, keep(new THREE.MeshBasicMaterial({
      color: 0xf1f5f9, transparent: true, opacity: 0.95, depthWrite: false, side: THREE.DoubleSide,
    })));
    defuseArc.position.y = 0.065;
    group.add(defuseArc);

    // The beacon: a physical lamp in the middle of the pad.
    const base = new THREE.Mesh(beaconBaseGeom, beaconBaseMat);
    base.position.y = 0.08;
    base.receiveShadow = !lowTier;
    group.add(base);
    const lensMat = keep(new THREE.MeshBasicMaterial({ color: PALETTE.objective }));
    const lens = new THREE.Mesh(beaconLensGeom, lensMat);
    lens.position.y = 0.16;
    group.add(lens);
    const beamMat = additive({});
    const beam = new THREE.Mesh(beaconBeamGeom, beamMat);
    beam.scale.set(1, 3.2, 1);
    beam.position.y = 0.3 + 1.6;
    group.add(beam);

    // Label: crisp UI-in-world, drawn after post on the overlay layer.
    const labelCanvas = document.createElement('canvas');
    labelCanvas.width = 192;
    labelCanvas.height = 64;
    const labelTex = keep(new THREE.CanvasTexture(labelCanvas));
    labelTex.colorSpace = THREE.SRGBColorSpace;
    const sprite = new THREE.Sprite(keep(new THREE.SpriteMaterial({
      map: labelTex, transparent: true, depthTest: false, depthWrite: false, toneMapped: false,
    })));
    sprite.position.set(0, 2.1, 0);
    sprite.scale.set(3.6, 1.2, 1);
    sprite.renderOrder = 10;
    setOverlay(sprite);
    group.add(sprite);

    group.visible = false;
    scene.add(group);
    return {
      label, group, glowMat, glowDisc, waveMat, waveRing, armGeom, armArc, defuseGeom, defuseArc,
      lensMat, beamMat, labelCanvas, labelCtx: labelCanvas.getContext('2d'), labelTex, sprite, lastKey: '',
    };
  }

  const sites = [createSite('A'), createSite('B')];

  function drawSiteLabel(sv, isArmed, fuseTenths) {
    const g = sv.labelCtx;
    g.clearRect(0, 0, 192, 64);
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    const chip = (x, w, stroke) => {
      g.fillStyle = 'rgba(11,12,15,0.82)';
      g.strokeStyle = stroke;
      g.lineWidth = 3;
      const y = 10, h = 44, rr = 9;
      g.beginPath();
      g.moveTo(x + rr, y);
      g.arcTo(x + w, y, x + w, y + h, rr);
      g.arcTo(x + w, y + h, x, y + h, rr);
      g.arcTo(x, y + h, x, y, rr);
      g.arcTo(x, y, x + w, y, rr);
      g.closePath();
      g.fill();
      g.stroke();
    };
    if (isArmed) {
      chip(18, 156, cssHex(PALETTE.objectiveHot, 1));
      g.font = '900 30px ui-monospace, Menlo, monospace';
      g.fillStyle = cssHex(PALETTE.objectiveHot, 1);
      g.fillText(`${sv.label} ${(fuseTenths / 10).toFixed(1)}s`, 96, 34);
    } else {
      chip(72, 48, cssHex(PALETTE.objective, 0.9));
      g.font = '900 30px ui-monospace, Menlo, monospace';
      g.fillStyle = cssHex(PALETTE.objective, 1);
      g.fillText(sv.label, 96, 34);
    }
    sv.labelTex.needsUpdate = true;
  }

  /**
   * which: 0 = A, 1 = B. Colour and intensity only: nothing here toggles lights or
   * material flags, so arming a bomb never recompiles a shader.
   */
  function updateSite(which, siteArr, prog, isArmed, defuseProg, fuseRem, nowMs, fuseTotal = 240) {
    const sv = sites[which];
    if (!siteArr || siteArr.length < 3) {
      sv.group.visible = false;
      return;
    }
    sv.group.visible = true;
    const r = Math.max(2.5, siteArr[2]);
    sv.group.position.set(siteArr[0], 0, siteArr[1]);
    sv.armArc.scale.set(r, 1, r);
    sv.defuseArc.scale.set(r, 1, r);

    if (isArmed) {
      // Beep faster as the fuse runs down (scaled by actual per-episode fuse length).
      const total = fuseTotal > 0 ? fuseTotal : 240;
      const fuseFrac = clamp((fuseRem || 0) / total, 0, 1);
      const rate = fuseFrac <= 0.25 ? 0.02 : fuseFrac <= 0.5 ? 0.012 : 0.007;
      const pulse = 0.5 + 0.5 * Math.sin(nowMs * rate);
      const sharp = pulse * pulse;
      sv.lensMat.color.copy(cHot).multiplyScalar(HDR.objective * (0.75 + 1.25 * sharp));
      sv.beamMat.color.copy(cHot).multiplyScalar(HDR.objective * 0.5);
      sv.beamMat.opacity = 0.16 + 0.22 * sharp;
      sv.glowMat.color.copy(cAmber).lerp(cHot, sharp).multiplyScalar(1.2);
      sv.glowMat.opacity = 0.3 + 0.3 * sharp;
      sv.glowDisc.scale.set(r * 1.35, r * 1.35, 1);
      const wave = (nowMs * 0.0011) % 1;
      const wr = r * (0.12 + wave * 0.95);
      sv.waveRing.scale.set(wr, wr, 1);
      sv.waveMat.color.copy(cHot).multiplyScalar(1.4);
      sv.waveMat.opacity = (1 - wave) * 0.7;
    } else {
      const planting = prog > 0.01;
      const blink = planting ? 0.5 + 0.5 * Math.sin(nowMs * 0.012) : 0;
      sv.lensMat.color.copy(cAmber).multiplyScalar(planting ? 1.0 + 0.8 * blink : 0.85);
      sv.beamMat.opacity = 0;
      sv.glowMat.color.copy(cAmber);
      sv.glowMat.opacity = planting ? 0.14 + 0.1 * blink : 0.07;
      sv.glowDisc.scale.set(r * 0.5, r * 0.5, 1);
      sv.waveMat.opacity = 0;
    }

    const armSegs = !isArmed && prog > 0.01 ? Math.round(clamp(prog, 0, 1) * ARC_SEGMENTS) : 0;
    sv.armGeom.setDrawRange(0, armSegs * 6);
    const defSegs = isArmed && defuseProg > 0.01 ? Math.round(clamp(defuseProg, 0, 1) * ARC_SEGMENTS) : 0;
    sv.defuseGeom.setDrawRange(0, defSegs * 6);

    const fuseTenths = isArmed ? Math.max(0, Math.round((fuseRem || 0) * 10 / POLICY_HZ)) : -1;
    const key = `${isArmed ? 1 : 0}_${fuseTenths}`;
    if (key !== sv.lastKey) {
      sv.lastKey = key;
      drawSiteLabel(sv, isArmed, fuseTenths);
    }
  }

  // ================= ATMOSPHERE: dust motes in the key light (one draw call) =====
  let motes = null;
  if (!lowTier) {
    const count = highTier ? 260 : 130;
    const pos = new Float32Array(count * 3);
    const seed = new Float32Array(count * 3);
    const rng = makeRng(0xd057);
    for (let i = 0; i < count; i++) {
      pos[i * 3] = rng();
      pos[i * 3 + 1] = rng();
      pos[i * 3 + 2] = rng();
      seed[i * 3] = rng();
      seed[i * 3 + 1] = rng();
      seed[i * 3 + 2] = rng();
    }
    const geom = keep(new THREE.BufferGeometry());
    geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geom.setAttribute('aSeed', new THREE.BufferAttribute(seed, 3));
    const mat = keep(new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uSize: { value: 3 },
        uBounds: { value: new THREE.Vector3(64, 3.4, 64) },
        uColor: { value: new THREE.Color(PALETTE.keyLight) },
      },
      vertexShader: /* glsl */ `
        uniform float uTime;
        uniform float uSize;
        uniform vec3 uBounds;
        attribute vec3 aSeed;
        varying float vAlpha;
        void main() {
          // Slow drift down-sun with a lazy wobble; positions wrap inside the arena box.
          vec3 p = position;
          p.x = fract(p.x + uTime * 0.0016 * (0.4 + aSeed.x) + 0.012 * sin(uTime * 0.21 * (0.5 + aSeed.y) + aSeed.z * 6.283));
          p.z = fract(p.z + uTime * 0.0011 * (0.4 + aSeed.z) + 0.012 * cos(uTime * 0.17 * (0.5 + aSeed.x) + aSeed.y * 6.283));
          p.y = 0.12 + 0.88 * (0.5 + 0.5 * sin(aSeed.y * 6.283 + uTime * 0.09 * (0.3 + aSeed.x)));
          p *= uBounds;
          vAlpha = 0.25 + 0.75 * (0.5 + 0.5 * sin(uTime * 0.7 * (0.3 + aSeed.x) + aSeed.z * 40.0));
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
          gl_PointSize = uSize * (0.55 + aSeed.y);
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        varying float vAlpha;
        void main() {
          float d = length(gl_PointCoord - 0.5);
          float a = smoothstep(0.5, 0.08, d) * vAlpha * 0.26;
          gl_FragColor = vec4(uColor * a, a);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    }));
    motes = new THREE.Points(geom, mat);
    motes.frustumCulled = false;
    motes.renderOrder = 4;
    scene.add(motes);
  }

  /** Per frame: only uniforms change. Time is frozen in test mode for stable captures. */
  function update(nowSec, camZoom) {
    if (!motes) return;
    motes.material.uniforms.uTime.value = testMode ? 0 : nowSec;
    motes.material.uniforms.uSize.value = renderer.getPixelRatio() * 2.6 * Math.sqrt(Math.max(0.5, camZoom));
  }

  function dispose() {
    clear();
    if (floorTex) floorTex.dispose();
    floorTex = null;
    floorKey = '';
    for (let i = 0; i < sites.length; i++) scene.remove(sites[i].group);
    if (motes) scene.remove(motes);
    for (let i = 0; i < persistent.length; i++) {
      try { persistent[i].dispose(); } catch (_) {}
    }
  }

  return {
    hemiLight, keyLight, rimLight, fillLight,
    thinCoverMat,
    build, clear, syncDoors, updateSite, update, dispose,
    hasMap: () => floorMesh !== null,
    getStats: () => ({ lastBakeMs, mapW: curW, mapH: curH }),
  };
}
