// Extracted from viewer/index.html (Wave 2-A ES-module split).
// Pure structural extraction: zero behavior change; explicit dependencies via `deps`.
export function createMapBaker(deps) {
  const {
    MAP_H,
    MAP_W,
    TILE_DOOR,
    TILE_LOW_COVER,
    TILE_SITE_A,
    TILE_SITE_B,
    TILE_SPAWN_BLUE,
    TILE_SPAWN_RED,
    TILE_THIN_COVER,
    TILE_WALL,
    clamp,
    mapCanvas,
    mapCtx,
  } = deps;

  function bakeStaticMap() {
    if (!deps.mapData || !deps.mapData.tiles) return;
    deps.bakedMapVersion = deps.mapData.map_version;

    const mapW = Number(deps.mapData.w ?? deps.mapData.width ?? MAP_W) || MAP_W;
    const mapH = Number(deps.mapData.h ?? deps.mapData.height ?? MAP_H) || MAP_H;
    const midX = mapW * 0.5;
    const midY = mapH * 0.5;

    const w = mapCanvas.width;
    const h = mapCanvas.height;
    const tile = w / mapW;
    const tiles = deps.mapData.tiles;

    // Color helpers for theme-aware 2D radar styling with clean fallbacks
    const parseHexRgb = (hex, fb) => {
      if (typeof hex !== "string") return fb;
      const m = hex.trim().match(/^#([0-9a-f]{6})$/i);
      if (!m) return fb;
      const n = parseInt(m[1], 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    };
    const scaleHex = (hex, mult, fb) => {
      const rgb = parseHexRgb(hex, null);
      if (!rgb) return fb;
      const r = clamp(Math.round(rgb[0] * mult), 0, 255);
      const g = clamp(Math.round(rgb[1] * mult), 0, 255);
      const b = clamp(Math.round(rgb[2] * mult), 0, 255);
      return `rgb(${r},${g},${b})`;
    };
    const rgbStr = (hex, fb) => {
      const rgb = parseHexRgb(hex, fb);
      return `${rgb[0]}, ${rgb[1]}, ${rgb[2]}`;
    };

    const mapTheme = deps.mapData.theme || {};
    const floorRgb = parseHexRgb(mapTheme.floor, [9, 15, 26]);
    const floorLum = (0.2126 * floorRgb[0] + 0.7152 * floorRgb[1] + 0.0722 * floorRgb[2]) / 255;
    const isLightFloor = floorLum > 0.20;
    const accentRgb = rgbStr(mapTheme.accent, [56, 189, 248]);
    const wallTopColor = mapTheme.wall || mapTheme.wallTop || "#1e2d44";
    const wallSideColor = mapTheme.wallSide || scaleHex(wallTopColor, 0.58, "#111b2b");
    const coverWoodColor = mapTheme.coverWood || "#6d5235";
    const coverWoodInner = scaleHex(coverWoodColor, 0.68, "#4b3723");
    const coverStoneColor = mapTheme.coverStone || "#5c6650";
    const coverStoneDark = scaleHex(coverStoneColor, 0.65, "#3c4636");
    const coverStoneHi = scaleHex(coverStoneColor, 1.3, "#7a856b");
    const doorColor = mapTheme.door || "#6b5b4e";
    const doorHi = scaleHex(doorColor, 1.22, "#847365");

    mapCtx.setTransform(1, 0, 0, 1, 0, 0);
    // Per-map outdoor floor base tint (subtle architectural identity)
    mapCtx.fillStyle = mapTheme.floor || "#090f1a";
    mapCtx.fillRect(0, 0, w, h);

    // Optional indoor room tint via fast flood fill (largest open region = outdoor)
    if (mapTheme.floorIndoor) {
      const nCells = mapW * mapH;
      const lbl = new Int32Array(nCells).fill(-1);
      const sizes = [];
      const stack = [];
      for (let s = 0; s < nCells; s++) {
        const ts = tiles[s];
        if (lbl[s] !== -1 || ts === TILE_WALL || ts === TILE_DOOR) continue;
        const id = sizes.length;
        let cnt = 0;
        lbl[s] = id;
        stack.push(s);
        while (stack.length) {
          const c = stack.pop();
          cnt++;
          const cx = c % mapW;
          const cy = (c / mapW) | 0;
          if (cx + 1 < mapW) { const ni = c + 1; if (lbl[ni] === -1 && tiles[ni] !== TILE_WALL && tiles[ni] !== TILE_DOOR) { lbl[ni] = id; stack.push(ni); } }
          if (cx - 1 >= 0) { const ni = c - 1; if (lbl[ni] === -1 && tiles[ni] !== TILE_WALL && tiles[ni] !== TILE_DOOR) { lbl[ni] = id; stack.push(ni); } }
          if (cy + 1 < mapH) { const ni = c + mapW; if (lbl[ni] === -1 && tiles[ni] !== TILE_WALL && tiles[ni] !== TILE_DOOR) { lbl[ni] = id; stack.push(ni); } }
          if (cy - 1 >= 0) { const ni = c - mapW; if (lbl[ni] === -1 && tiles[ni] !== TILE_WALL && tiles[ni] !== TILE_DOOR) { lbl[ni] = id; stack.push(ni); } }
        }
        sizes.push(cnt);
      }
      let outside = 0;
      for (let i = 1; i < sizes.length; i++) if (sizes[i] > sizes[outside]) outside = i;
      mapCtx.fillStyle = mapTheme.floorIndoor;
      for (let ty = 0; ty < mapH; ty++) {
        for (let tx = 0; tx < mapW; tx++) {
          const id = lbl[ty * mapW + tx];
          if (id >= 0 && id !== outside) {
            mapCtx.fillRect(tx * tile, ty * tile, tile + 0.5, tile + 0.5);
          }
        }
      }
    }

    // Subtle tile micro-grid + 8x8 tactical sector lines
    mapCtx.lineWidth = Math.max(1, deps.dpr * 0.5);
    mapCtx.strokeStyle = mapTheme.grid || "rgba(56, 189, 248, 0.032)";
    mapCtx.beginPath();
    for (let i = 1; i < mapW; i++) {
      const p = Math.round(i * tile) + 0.5;
      mapCtx.moveTo(p, 0); mapCtx.lineTo(p, h);
    }
    for (let i = 1; i < mapH; i++) {
      const p = Math.round(i * tile) + 0.5;
      mapCtx.moveTo(0, p); mapCtx.lineTo(w, p);
    }
    mapCtx.stroke();

    mapCtx.strokeStyle = `rgba(${accentRgb}, 0.11)`;
    mapCtx.beginPath();
    for (let i = 8; i < mapW; i += 8) {
      const p = Math.round(i * tile) + 0.5;
      mapCtx.moveTo(p, 0); mapCtx.lineTo(p, h);
    }
    for (let i = 8; i < mapH; i += 8) {
      const p = Math.round(i * tile) + 0.5;
      mapCtx.moveTo(0, p); mapCtx.lineTo(w, p);
    }
    mapCtx.stroke();

    // Skip dense stencil callouts & perimeter coordinate ruler on compact 210px PiP radar
    const isPiPMap = deps.renderMode === "2.5d";

    // Tactical Spawn Pads & Site floor pads
    const drawSpawnPad2D = (tileType, rgb, tag) => {
      let minX = mapW, minY = mapH, maxX = -1, maxY = -1;
      let any = false;
      mapCtx.save();
      mapCtx.beginPath();
      for (let ty = 0; ty < mapH; ty++) {
        for (let tx = 0; tx < mapW; tx++) {
          if (tiles[ty * mapW + tx] === tileType) {
            mapCtx.rect(tx * tile, ty * tile, tile + 0.5, tile + 0.5);
            if (tx < minX) minX = tx;
            if (tx > maxX) maxX = tx;
            if (ty < minY) minY = ty;
            if (ty > maxY) maxY = ty;
            any = true;
          }
        }
      }
      if (!any) {
        mapCtx.restore();
        return;
      }
      mapCtx.clip();
      mapCtx.fillStyle = `rgba(${rgb}, 0.10)`;
      mapCtx.fillRect(minX * tile, minY * tile, (maxX - minX + 1) * tile, (maxY - minY + 1) * tile);
      // Subtle diagonal tactical hatch pattern
      const x0 = minX * tile;
      const y0 = minY * tile;
      const x1 = (maxX + 1) * tile;
      const y1 = (maxY + 1) * tile;
      const padH = y1 - y0;
      mapCtx.strokeStyle = `rgba(${rgb}, 0.17)`;
      mapCtx.lineWidth = Math.max(0.9, tile * 0.10);
      const step = Math.max(4, tile * 1.65);
      mapCtx.beginPath();
      for (let hx = x0 - padH; hx < x1 + padH; hx += step) {
        mapCtx.moveTo(hx, y1);
        mapCtx.lineTo(hx + padH, y0);
      }
      mapCtx.stroke();
      mapCtx.restore();

      // Perimeter trim on outer exposed spawn edges
      const trimW = Math.max(1.1, tile * 0.12);
      const isSame = (tx, ty) => tx >= 0 && ty >= 0 && tx < mapW && ty < mapH && tiles[ty * mapW + tx] === tileType;
      mapCtx.fillStyle = `rgba(${rgb}, 0.56)`;
      for (let ty = minY; ty <= maxY; ty++) {
        for (let tx = minX; tx <= maxX; tx++) {
          if (!isSame(tx, ty)) continue;
          const sx = tx * tile;
          const sy = ty * tile;
          if (!isSame(tx, ty - 1)) mapCtx.fillRect(sx, sy, tile, trimW);
          if (!isSame(tx, ty + 1)) mapCtx.fillRect(sx, sy + tile - trimW, tile, trimW);
          if (!isSame(tx - 1, ty)) mapCtx.fillRect(sx, sy, trimW, tile);
          if (!isSame(tx + 1, ty)) mapCtx.fillRect(sx + tile - trimW, sy, trimW, tile);
        }
      }

      // Crisp corner L-brackets
      const arm = Math.min(tile * 1.45, (x1 - x0) * 0.25, (y1 - y0) * 0.25);
      mapCtx.save();
      mapCtx.strokeStyle = `rgba(${rgb}, 0.88)`;
      mapCtx.lineWidth = Math.max(1.3, tile * 0.18);
      mapCtx.beginPath();
      mapCtx.moveTo(x0, y0 + arm); mapCtx.lineTo(x0, y0); mapCtx.lineTo(x0 + arm, y0);
      mapCtx.moveTo(x1 - arm, y0); mapCtx.lineTo(x1, y0); mapCtx.lineTo(x1, y0 + arm);
      mapCtx.moveTo(x0, y1 - arm); mapCtx.lineTo(x0, y1); mapCtx.lineTo(x0 + arm, y1);
      mapCtx.moveTo(x1 - arm, y1); mapCtx.lineTo(x1, y1); mapCtx.lineTo(x1, y1 - arm);
      mapCtx.stroke();

      // Stencil label (skip on compact 2.5D PiP minimap)
      // Add a subtle dark backing + crisp halo so spawn labels stay readable on bright maps (e.g. Sandgate).
      if (!isPiPMap && tag && (x1 - x0) >= tile * 3 && (y1 - y0) >= tile * 3) {
        const tagFontPx = Math.max(7, Math.round(tile * 0.78));
        const tagCx = (x0 + x1) * 0.5;
        const tagCy = (y0 + y1) * 0.5;
        mapCtx.font = `800 ${tagFontPx}px ui-monospace, "JetBrains Mono", monospace`;
        mapCtx.textAlign = "center";
        mapCtx.textBaseline = "middle";
        const tagW = mapCtx.measureText(tag).width + tile * 0.75;
        const tagH = tagFontPx + tile * 0.36;
        const bx = tagCx - tagW * 0.5;
        const by = tagCy - tagH * 0.5;
        const br = Math.max(2, tile * 0.22);
        mapCtx.beginPath();
        mapCtx.moveTo(bx + br, by);
        mapCtx.arcTo(bx + tagW, by, bx + tagW, by + tagH, br);
        mapCtx.arcTo(bx + tagW, by + tagH, bx, by + tagH, br);
        mapCtx.arcTo(bx, by + tagH, bx, by, br);
        mapCtx.arcTo(bx, by, bx + tagW, by, br);
        mapCtx.closePath();
        mapCtx.fillStyle = `rgba(6, 10, 18, ${isLightFloor ? 0.42 : 0.24})`;
        mapCtx.fill();
        mapCtx.lineJoin = "round";
        mapCtx.strokeStyle = "rgba(4, 7, 13, 0.82)";
        mapCtx.lineWidth = Math.max(2.0, tile * 0.20);
        mapCtx.strokeText(tag, tagCx, tagCy);
        mapCtx.fillStyle = `rgba(${rgb}, ${isLightFloor ? 0.90 : 0.80})`;
        mapCtx.fillText(tag, tagCx, tagCy);
      }
      mapCtx.restore();
    };
    // Engine tile 5 = Attacker (T / Red) spawn; tile 6 = Defender (CT / Blue) spawn.
    drawSpawnPad2D(TILE_SPAWN_BLUE, "244, 63, 94", "T · INSERT");
    drawSpawnPad2D(TILE_SPAWN_RED, "56, 189, 248", "CT · DEPLOY");

    for (let y = 0; y < mapH; y++) {
      for (let x = 0; x < mapW; x++) {
        const t = tiles[y * mapW + x];
        if (t === TILE_SITE_A || t === TILE_SITE_B) {
          mapCtx.fillStyle = "rgba(245, 158, 11, 0.09)";
          mapCtx.fillRect(x * tile, y * tile, tile + 0.5, tile + 0.5);
        }
      }
    }

    // Tactical Floor Callout Stamps (skip on compact 210px PiP radar)
    if (!isPiPMap) {
    const sa = deps.mapData.site_a || [mapW * 0.75, mapH * 0.25, 4.5];
    const sb = deps.mapData.site_b || [mapW * 0.75, mapH * 0.75, 4.5];
    const calloutAnchors = (Array.isArray(deps.mapData.callouts) && deps.mapData.callouts.length > 0)
      ? deps.mapData.callouts.map((c) => ({
          label: String(c.label || "").toUpperCase().replace(/-/g, " "),
          x: clamp(Number(c.x) || midX, 6, mapW - 6),
          y: clamp(Number(c.y) || midY, 6, mapH - 6),
        }))
      : [
          { label: "A SITE", x: clamp(sa[0], 9, mapW - 9), y: clamp(sa[1] + (sa[1] < midY ? 6.0 : -6.0), 6, mapH - 6) },
          { label: "B WAREHOUSE", x: clamp(sb[0], 11, mapW - 11), y: clamp(sb[1] + (sb[1] > midY ? -6.0 : 6.0), 6, mapH - 6) },
          { label: "MID COURT", x: midX, y: midY },
          { label: "A LONG", x: clamp((mapW * 0.156 + sa[0]) * 0.48, 12, mapW - 12), y: clamp(sa[1] * 0.72, 6, mapH * 0.34) },
          { label: "B TUNNEL", x: clamp((mapW * 0.156 + sb[0]) * 0.48, 12, mapW - 12), y: clamp(sb[1] + (mapH - sb[1]) * 0.22, mapH * 0.66, mapH - 6) },
          { label: "CONNECTOR", x: clamp((midX + (sa[0] + sb[0]) * 0.5) * 0.52, mapW * 0.31, mapW - 10), y: midY },
        ];

    const isOpenFloorTile = (gx, gy) => {
      if (gx < 1 || gx >= mapW - 1 || gy < 1 || gy >= mapH - 1) return false;
      const t = tiles[gy * mapW + gx];
      return t !== TILE_WALL && t !== TILE_THIN_COVER && t !== TILE_LOW_COVER && t !== TILE_DOOR;
    };

    const isPocketClear = (cx, cy, halfW, heightTiles) => {
      if (cx - halfW < 2 || cx + halfW > mapW - 3) return false;
      if (cy < 3 || cy + heightTiles > mapH - 3) return false;
      for (let dy = 0; dy < heightTiles; dy++) {
        for (let dx = -halfW; dx <= halfW; dx++) {
          if (!isOpenFloorTile(cx + dx, cy + dy)) return false;
        }
      }
      return true;
    };

    mapCtx.save();
    const stampFontPx = Math.max(8, Math.round(tile * 1.08));
    mapCtx.font = `800 ${stampFontPx}px ui-monospace, "JetBrains Mono", monospace`;
    mapCtx.textAlign = "center";
    mapCtx.textBaseline = "middle";
    const padX = tile * 0.45;
    const padY = tile * 0.38;

    const placedCallouts = [];
    const siteList = [sa, sb];
    const isClearOfSites = (worldX, worldY, halfW, height, margin) => {
      const boxMinX = worldX - halfW;
      const boxMaxX = worldX + halfW;
      const boxMinY = worldY - height * 0.5;
      const boxMaxY = worldY + height * 0.5;
      for (let i = 0; i < siteList.length; i++) {
        const s = siteList[i];
        const siteR = Math.max(2.5, s[2] || 4.5);
        const nearX = clamp(s[0], boxMinX, boxMaxX);
        const nearY = clamp(s[1], boxMinY, boxMaxY);
        if (Math.hypot(s[0] - nearX, s[1] - nearY) <= siteR + margin) return false;
      }
      return true;
    };
    const findClearCalloutSpot = (anchorX, anchorY, reqHalfW, reqH) => {
      const ax = Math.round(anchorX);
      const ay = Math.round(anchorY);
      const minSep = 10.0;
      const passes = [
        { halfW: reqHalfW, height: reqH, siteMargin: 1.6, maxR: 28 },
        { halfW: reqHalfW, height: reqH, siteMargin: 0.8, maxR: 30 },
        { halfW: Math.max(2, reqHalfW - 1), height: reqH, siteMargin: 0.8, maxR: 30 },
      ];
      for (let p = 0; p < passes.length; p++) {
        const { halfW, height, siteMargin, maxR } = passes[p];
        for (let r = 0; r <= maxR; r++) {
          for (let dy = -r; dy <= r; dy++) {
            for (let dx = -r; dx <= r; dx++) {
              if (r > 0 && Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
              const cx = ax + dx;
              const cy = ay + dy;
              if (!isPocketClear(cx, cy, halfW, height)) continue;
              const worldX = cx + 0.5;
              const worldY = cy + height * 0.5;
              if (!isClearOfSites(worldX, worldY, halfW, height, siteMargin)) continue;
              let tooClose = false;
              for (let k = 0; k < placedCallouts.length; k++) {
                if (Math.hypot(worldX - placedCallouts[k].x, worldY - placedCallouts[k].y) < minSep) {
                  tooClose = true;
                  break;
                }
              }
              if (!tooClose) return { x: worldX, y: worldY };
            }
          }
        }
      }
      return null;
    };

    for (let i = 0; i < calloutAnchors.length; i++) {
      const co = calloutAnchors[i];
      const tw = mapCtx.measureText(co.label).width;
      const reqHalfW = Math.max(2, Math.ceil((tw * 0.5 + padX) / tile));
      const reqH = Math.max(2, Math.ceil((stampFontPx + padY * 2) / tile));
      const spot = findClearCalloutSpot(co.x, co.y, reqHalfW, reqH);
      if (spot) {
        placedCallouts.push({ label: co.label, x: spot.x, y: spot.y, tw });
      }
    }

    for (let i = 0; i < placedCallouts.length; i++) {
      const co = placedCallouts[i];
      const cx = co.x * tile;
      const cy = co.y * tile;
      const tw = co.tw;
      const bx0 = cx - tw * 0.5 - padX;
      const bx1 = cx + tw * 0.5 + padX;
      const by0 = cy - stampFontPx * 0.5 - padY;
      const by1 = cy + stampFontPx * 0.5 + padY;
      // Subtle dark blueprint backing plate
      mapCtx.fillStyle = "rgba(6, 10, 18, 0.30)";
      mapCtx.fillRect(bx0, by0, bx1 - bx0, by1 - by0);
      // Blueprint corner brackets
      mapCtx.strokeStyle = "rgba(148, 184, 214, 0.34)";
      mapCtx.lineWidth = Math.max(1, deps.dpr * 0.75);
      const br = Math.max(2.5, tile * 0.40);
      mapCtx.beginPath();
      mapCtx.moveTo(bx0, by0 + br); mapCtx.lineTo(bx0, by0); mapCtx.lineTo(bx0 + br, by0);
      mapCtx.moveTo(bx1 - br, by0); mapCtx.lineTo(bx1, by0); mapCtx.lineTo(bx1, by0 + br);
      mapCtx.moveTo(bx0, by1 - br); mapCtx.lineTo(bx0, by1); mapCtx.lineTo(bx0 + br, by1);
      mapCtx.moveTo(bx1 - br, by1); mapCtx.lineTo(bx1, by1); mapCtx.lineTo(bx1, by1 - br);
      mapCtx.stroke();
      // Stenciled label
      mapCtx.fillStyle = "rgba(226, 232, 240, 0.48)";
      mapCtx.fillText(co.label, cx, cy);
    }
    mapCtx.restore();
    }

    // Pass 1: 2.5D Wall, Thin-Cover, Door & Subtle Low-Cover Drop Shadows
    const shX = tile * 0.28;
    const shY = tile * 0.34;
    const lowShX = tile * 0.14;
    const lowShY = tile * 0.17;
    for (let y = 0; y < mapH; y++) {
      for (let x = 0; x < mapW; x++) {
        const t = tiles[y * mapW + x];
        if (t === TILE_WALL || t === TILE_THIN_COVER || t === TILE_DOOR) {
          mapCtx.fillStyle = t === TILE_DOOR ? "rgba(2, 4, 9, 0.50)" : "rgba(2, 4, 9, 0.62)";
          mapCtx.fillRect(x * tile + shX, y * tile + shY, tile + 0.6, tile + 0.6);
        } else if (t === TILE_LOW_COVER) {
          mapCtx.fillStyle = "rgba(2, 4, 9, 0.42)";
          mapCtx.fillRect(x * tile + lowShX, y * tile + lowShY, tile + 0.3, tile + 0.3);
        }
      }
    }

    // Pass 2: 2.5D Extruded Walls & Hatched Orange-Steel Thin Cover
    const ext = Math.max(1.5, tile * 0.18);
    for (let y = 0; y < mapH; y++) {
      for (let x = 0; x < mapW; x++) {
        const t = tiles[y * mapW + x];
        const px = x * tile;
        const py = y * tile;
        if (t === TILE_WALL) {
          // Extruded dark south/east skirt
          mapCtx.fillStyle = wallSideColor;
          mapCtx.fillRect(px, py, tile + 0.6, tile + ext);
          // Raised architectural cap
          mapCtx.fillStyle = wallTopColor;
          mapCtx.fillRect(px, py - ext * 0.35, tile + 0.5, tile + 0.5);
          // Top-left bevel highlight on exposed edges
          const upWall = y > 0 && tiles[(y - 1) * mapW + x] === TILE_WALL;
          const leftWall = x > 0 && tiles[y * mapW + (x - 1)] === TILE_WALL;
          const downWall = y < mapH - 1 && tiles[(y + 1) * mapW + x] === TILE_WALL;
          const rightWall = x < mapW - 1 && tiles[y * mapW + (x + 1)] === TILE_WALL;
          mapCtx.fillStyle = "rgba(148, 163, 184, 0.28)";
          if (!upWall) mapCtx.fillRect(px, py - ext * 0.35, tile + 0.5, Math.max(1, deps.dpr * 0.9));
          if (!leftWall) mapCtx.fillRect(px, py - ext * 0.35, Math.max(1, deps.dpr * 0.9), tile + 0.5);
          mapCtx.fillStyle = "rgba(6, 10, 18, 0.55)";
          if (!downWall) mapCtx.fillRect(px, py + tile - ext * 0.35, tile + 0.5, Math.max(1.2, ext * 0.9));
          if (!rightWall) mapCtx.fillRect(px + tile - 1, py - ext * 0.35, Math.max(1, deps.dpr * 0.9), tile + 0.5);
        } else if (t === TILE_THIN_COVER) {
          // 2.5D-matched tactical timber crate: beveled rim, recessed plank panel, penetration stripe, gunmetal cleats
          mapCtx.fillStyle = coverWoodColor;
          mapCtx.fillRect(px, py, tile + 0.5, tile + 0.5);
          const inset = tile * 0.14;
          const innerSize = tile - inset * 2;
          mapCtx.fillStyle = coverWoodInner;
          mapCtx.fillRect(px + inset, py + inset, innerSize, innerSize);
          // 2 subtle dark plank seams
          mapCtx.strokeStyle = "rgba(20, 14, 9, 0.55)";
          mapCtx.lineWidth = Math.max(0.8, deps.dpr * 0.65);
          mapCtx.beginPath();
          const seam1Y = py + inset + innerSize / 3;
          const seam2Y = py + inset + (innerSize * 2) / 3;
          mapCtx.moveTo(px + inset, seam1Y);
          mapCtx.lineTo(px + inset + innerSize, seam1Y);
          mapCtx.moveTo(px + inset, seam2Y);
          mapCtx.lineTo(px + inset + innerSize, seam2Y);
          mapCtx.stroke();
          // 1 muted amber penetration stripe inside recessed panel
          mapCtx.save();
          mapCtx.beginPath();
          mapCtx.rect(px + inset, py + inset, innerSize, innerSize);
          mapCtx.clip();
          mapCtx.strokeStyle = "rgba(217, 119, 6, 0.52)";
          mapCtx.lineWidth = Math.max(1, tile * 0.13);
          mapCtx.beginPath();
          mapCtx.moveTo(px + inset - tile * 0.1, py + tile - inset + tile * 0.1);
          mapCtx.lineTo(px + tile - inset + tile * 0.1, py + inset - tile * 0.1);
          mapCtx.stroke();
          mapCtx.restore();
          // Crisp top-left highlight & subtle bottom-right bevel shadow
          const hl = Math.max(1, deps.dpr * 0.75);
          mapCtx.fillStyle = "rgba(214, 186, 148, 0.28)";
          mapCtx.fillRect(px, py, tile + 0.5, hl);
          mapCtx.fillRect(px, py, hl, tile + 0.5);
          mapCtx.fillStyle = "rgba(20, 14, 9, 0.45)";
          mapCtx.fillRect(px, py + tile - hl, tile + 0.5, hl);
          mapCtx.fillRect(px + tile - hl, py, hl, tile + 0.5);
          // 4 subtle dark gunmetal corner cleats
          const cleat = Math.max(1.4, tile * 0.16);
          mapCtx.fillStyle = "#3a3d44";
          mapCtx.fillRect(px, py, cleat, cleat);
          mapCtx.fillRect(px + tile - cleat, py, cleat, cleat);
          mapCtx.fillRect(px, py + tile - cleat, cleat, cleat);
          mapCtx.fillRect(px + tile - cleat, py + tile - cleat, cleat, cleat);
        } else if (t === TILE_LOW_COVER) {
          // Waist-high tactical concrete/sandbag Jersey barrier
          const pad = Math.max(0.8, tile * 0.08);
          const bw = tile - pad * 2;
          const bh = tile - pad * 2;
          // Dark skirt base
          mapCtx.fillStyle = coverStoneDark;
          mapCtx.fillRect(px + pad * 0.4, py + pad * 0.4, tile - pad * 0.8, tile - pad * 0.8);
          // Main Jersey barrier body
          mapCtx.fillStyle = coverStoneColor;
          mapCtx.fillRect(px + pad, py + pad, bw, bh);
          // Raised top ridge (classic Jersey barrier bevel)
          const ridgePad = Math.max(1.2, tile * 0.2);
          mapCtx.fillStyle = coverStoneHi;
          mapCtx.fillRect(px + ridgePad, py + ridgePad, tile - ridgePad * 2, tile - ridgePad * 2);
          // Subtle top-left highlight
          mapCtx.fillStyle = "rgba(214, 222, 192, 0.42)";
          mapCtx.fillRect(px + pad, py + pad, bw, Math.max(1, deps.dpr * 0.75));
          mapCtx.fillRect(px + pad, py + pad, Math.max(1, deps.dpr * 0.75), bh);
          // Segmented sandbag / Jersey block seam lines
          const leftLow = x > 0 && tiles[y * mapW + (x - 1)] === TILE_LOW_COVER;
          const rightLow = x < mapW - 1 && tiles[y * mapW + (x + 1)] === TILE_LOW_COVER;
          const upLow = y > 0 && tiles[(y - 1) * mapW + x] === TILE_LOW_COVER;
          const downLow = y < mapH - 1 && tiles[(y + 1) * mapW + x] === TILE_LOW_COVER;
          const horizRun = (leftLow || rightLow) && !(upLow || downLow);
          mapCtx.strokeStyle = "rgba(24, 30, 22, 0.65)";
          mapCtx.lineWidth = Math.max(0.9, deps.dpr * 0.75);
          mapCtx.beginPath();
          if (horizRun) {
            const mx = px + tile * 0.5;
            mapCtx.moveTo(mx, py + pad);
            mapCtx.lineTo(mx, py + tile - pad);
          } else {
            const my = py + tile * 0.5;
            mapCtx.moveTo(px + pad, my);
            mapCtx.lineTo(px + tile - pad, my);
          }
          mapCtx.stroke();
          // Crisp perimeter outline
          mapCtx.strokeStyle = "rgba(180, 194, 156, 0.52)";
          mapCtx.lineWidth = Math.max(0.9, deps.dpr * 0.65);
          mapCtx.strokeRect(px + pad + 0.3, py + pad + 0.3, bw - 0.6, bh - 0.6);
        } else if (t === TILE_DOOR) {
          // Breachable Tactical Door: brushed-steel jambs + themed door leaf + silver push-bar
          const leftSolid = x > 0 && (tiles[y * mapW + (x - 1)] === TILE_WALL || tiles[y * mapW + (x - 1)] === TILE_DOOR);
          const rightSolid = x < mapW - 1 && (tiles[y * mapW + (x + 1)] === TILE_WALL || tiles[y * mapW + (x + 1)] === TILE_DOOR);
          const upSolid = y > 0 && (tiles[(y - 1) * mapW + x] === TILE_WALL || tiles[(y - 1) * mapW + x] === TILE_DOOR);
          const downSolid = y < mapH - 1 && (tiles[(y + 1) * mapW + x] === TILE_WALL || tiles[(y + 1) * mapW + x] === TILE_DOOR);
          const horizDoor = (leftSolid || rightSolid) && !(upSolid && downSolid);

          // Cool steel doorway threshold recess
          mapCtx.fillStyle = "#1e293b";
          mapCtx.fillRect(px, py, tile + 0.4, tile + 0.4);
          const jambW = Math.max(1.4, tile * 0.15);

          if (horizDoor) {
            // Brushed-steel left/right jamb caps
            mapCtx.fillStyle = "#475569";
            mapCtx.fillRect(px, py + tile * 0.08, jambW, tile * 0.84);
            mapCtx.fillRect(px + tile - jambW, py + tile * 0.08, jambW, tile * 0.84);
            // Door leaf
            const slabY = py + tile * 0.22;
            const slabH = tile * 0.56;
            mapCtx.fillStyle = doorColor;
            mapCtx.fillRect(px + jambW * 0.6, slabY, tile - jambW * 1.2, slabH);
            // Subtle bevel highlight
            mapCtx.fillStyle = doorHi;
            mapCtx.fillRect(px + jambW * 0.8, slabY + 0.5, tile - jambW * 1.6, slabH * 0.32);
            // Center panel seam
            mapCtx.strokeStyle = "rgba(15, 23, 42, 0.68)";
            mapCtx.lineWidth = Math.max(0.8, deps.dpr * 0.65);
            mapCtx.beginPath();
            mapCtx.moveTo(px + jambW * 0.8, slabY + slabH * 0.52);
            mapCtx.lineTo(px + tile - jambW * 0.8, slabY + slabH * 0.52);
            mapCtx.stroke();
            // Silver panic push-bar detail
            const barH = Math.max(1.3, tile * 0.14);
            const barX = px + tile * 0.22;
            const barW = tile * 0.56;
            const barY = slabY + slabH * 0.5 - barH * 0.5;
            mapCtx.fillStyle = "#cbd5e1";
            mapCtx.fillRect(barX, barY, barW, barH);
            mapCtx.fillStyle = "#f1f5f9";
            mapCtx.fillRect(barX, barY, barW, Math.max(0.7, barH * 0.4));
          } else {
            // Brushed-steel top/bottom jamb caps
            mapCtx.fillStyle = "#475569";
            mapCtx.fillRect(px + tile * 0.08, py, tile * 0.84, jambW);
            mapCtx.fillRect(px + tile * 0.08, py + tile - jambW, tile * 0.84, jambW);
            // Door leaf
            const slabX = px + tile * 0.22;
            const slabW = tile * 0.56;
            mapCtx.fillStyle = doorColor;
            mapCtx.fillRect(slabX, py + jambW * 0.6, slabW, tile - jambW * 1.2);
            mapCtx.fillStyle = doorHi;
            mapCtx.fillRect(slabX + 0.5, py + jambW * 0.8, slabW * 0.32, tile - jambW * 1.6);
            mapCtx.strokeStyle = "rgba(15, 23, 42, 0.68)";
            mapCtx.lineWidth = Math.max(0.8, deps.dpr * 0.65);
            mapCtx.beginPath();
            mapCtx.moveTo(slabX + slabW * 0.52, py + jambW * 0.8);
            mapCtx.lineTo(slabX + slabW * 0.52, py + tile - jambW * 0.8);
            mapCtx.stroke();
            // Silver panic push-bar detail
            const barW = Math.max(1.3, tile * 0.14);
            const barY = py + tile * 0.22;
            const barH = tile * 0.56;
            const barX = slabX + slabW * 0.5 - barW * 0.5;
            mapCtx.fillStyle = "#cbd5e1";
            mapCtx.fillRect(barX, barY, barW, barH);
            mapCtx.fillStyle = "#f1f5f9";
            mapCtx.fillRect(barX, barY, Math.max(0.7, barW * 0.4), barH);
          }
          // Crisp brushed-steel perimeter framing (visually distinct from amber thin cover)
          mapCtx.strokeStyle = "rgba(148, 163, 184, 0.55)";
          mapCtx.lineWidth = Math.max(0.8, deps.dpr * 0.65);
          mapCtx.strokeRect(px + 0.5, py + 0.5, tile - 1, tile - 1);
        }
      }
    }

    // Pass 3 (2D Full Radar only): Dynamic Tactical Perimeter Coordinate Ruler (A–P / 1–16)
    if (!isPiPMap) {
      mapCtx.save();
      // Darkened bezel overlay on the 1-tile outer perimeter wall
      mapCtx.fillStyle = "rgba(6, 10, 18, 0.40)";
      mapCtx.fillRect(0, 0, w, tile);
      mapCtx.fillRect(0, h - tile, w, tile);
      mapCtx.fillRect(0, tile, tile, Math.max(0, h - tile * 2));
      mapCtx.fillRect(w - tile, tile, tile, Math.max(0, h - tile * 2));

      // Crisp 1px inner hairline framing the playable arena
      mapCtx.strokeStyle = `rgba(${accentRgb}, 0.22)`;
      mapCtx.lineWidth = Math.max(1, deps.dpr * 0.75);
      mapCtx.strokeRect(tile + 0.5, tile + 0.5, w - tile * 2 - 1, h - tile * 2 - 1);

      // Major sector ticks (step 8) & minor half-sector ticks (offset 4, step 8)
      const majorTick = tile * 0.56;
      const minorTick = tile * 0.28;
      mapCtx.strokeStyle = `rgba(${accentRgb}, 0.48)`;
      mapCtx.lineWidth = Math.max(1, deps.dpr * 0.8);
      mapCtx.beginPath();
      for (let i = 8; i < mapW; i += 8) {
        const p = Math.round(i * tile) + 0.5;
        mapCtx.moveTo(p, tile); mapCtx.lineTo(p, tile - majorTick);
        mapCtx.moveTo(p, h - tile); mapCtx.lineTo(p, h - tile + majorTick);
      }
      for (let i = 8; i < mapH; i += 8) {
        const p = Math.round(i * tile) + 0.5;
        mapCtx.moveTo(tile, p); mapCtx.lineTo(tile - majorTick, p);
        mapCtx.moveTo(w - tile, p); mapCtx.lineTo(w - tile + majorTick, p);
      }
      mapCtx.stroke();

      mapCtx.strokeStyle = "rgba(148, 163, 184, 0.24)";
      mapCtx.lineWidth = Math.max(0.8, deps.dpr * 0.65);
      mapCtx.beginPath();
      for (let i = 4; i < mapW; i += 8) {
        const p = Math.round(i * tile) + 0.5;
        mapCtx.moveTo(p, tile); mapCtx.lineTo(p, tile - minorTick);
        mapCtx.moveTo(p, h - tile); mapCtx.lineTo(p, h - tile + minorTick);
      }
      for (let i = 4; i < mapH; i += 8) {
        const p = Math.round(i * tile) + 0.5;
        mapCtx.moveTo(tile, p); mapCtx.lineTo(tile - minorTick, p);
        mapCtx.moveTo(w - tile, p); mapCtx.lineTo(w - tile + minorTick, p);
      }
      mapCtx.stroke();

      // Centered sector labels A–P (top bezel) and 1–16 (left bezel)
      const rulerFontPx = Math.max(6, Math.min(Math.round(tile * 0.85), Math.round(10.5 * deps.dpr)));
      mapCtx.fillStyle = "rgba(186, 212, 238, 0.72)";
      mapCtx.font = `800 ${rulerFontPx}px ui-monospace, "JetBrains Mono", monospace`;
      mapCtx.textAlign = "center";
      mapCtx.textBaseline = "middle";
      const nCols = Math.ceil(mapW / 8);
      const nRows = Math.ceil(mapH / 8);
      for (let s = 0; s < nCols; s++) {
        const colChar = String.fromCharCode(65 + (s % 26));
        const cx = Math.min(mapW - 1, s * 8 + 4) * tile;
        mapCtx.fillText(colChar, cx, tile * 0.52);
      }
      for (let s = 0; s < nRows; s++) {
        const cy = Math.min(mapH - 1, s * 8 + 4) * tile;
        mapCtx.fillText(String(s + 1), tile * 0.50, cy);
      }

      // Small origin reticle dot at top-left bezel corner
      mapCtx.fillStyle = `rgba(${accentRgb}, 0.62)`;
      mapCtx.beginPath();
      mapCtx.arc(tile * 0.50, tile * 0.52, Math.max(1.4, tile * 0.14), 0, Math.PI * 2);
      mapCtx.fill();
      mapCtx.restore();
    }
  }

  return {
    bakeStaticMap,
  };
}
