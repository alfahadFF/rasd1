import zlib from 'node:zlib';
import {
  latLngToOffsetMeters,
  offsetMetersToLatLng,
  wgs84MetersPerDegLat,
  wgs84MetersPerDegLng,
} from './geodesy.ts';

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(tag: string, data: Uint8Array): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tagBuf = Buffer.from(tag, 'ascii');
  const body = Buffer.concat([tagBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crcBuf]);
}

function encodeRgbaPngBase64(width: number, height: number, rgba: Uint8Array): string {
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const rowOut = y * (stride + 1);
    raw[rowOut] = 0;
    const srcStart = y * stride;
    raw.set(rgba.subarray(srcStart, srcStart + stride), rowOut + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw, { level: 3 });
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

type ColorStop = [number, [number, number, number]];

const TERRAIN_STOPS: ColorStop[] = [
  [0.0, [24, 68, 92]],
  [0.25, [42, 126, 94]],
  [0.5, [148, 166, 82]],
  [0.75, [196, 134, 68]],
  [1.0, [242, 232, 212]],
];

const SLOPE_STOPS: ColorStop[] = [
  [0.0, [15, 23, 42]],
  [0.25, [56, 40, 112]],
  [0.55, [194, 65, 12]],
  [0.82, [245, 158, 11]],
  [1.0, [254, 249, 195]],
];

const ASPECT_STOPS: ColorStop[] = [
  [0.0, [244, 63, 94]],
  [0.25, [245, 158, 11]],
  [0.5, [16, 185, 129]],
  [0.75, [56, 189, 248]],
  [1.0, [244, 63, 94]],
];

function lerpPalette(norm: number, stops: ColorStop[]): [number, number, number] {
  const t = clamp(norm, 0, 1);
  for (let i = 0; i < stops.length - 1; i++) {
    const [t0, c0] = stops[i];
    const [t1, c1] = stops[i + 1];
    if (t0 <= t && t <= t1) {
      const f = (t - t0) / Math.max(1e-9, t1 - t0);
      return [
        Math.round(c0[0] + (c1[0] - c0[0]) * f),
        Math.round(c0[1] + (c1[1] - c0[1]) * f),
        Math.round(c0[2] + (c1[2] - c0[2]) * f),
      ];
    }
  }
  return stops[stops.length - 1][1];
}

function bilinearSample2d(grid: number[][], u: number, v: number): number {
  const nrows = grid.length;
  const ncols = grid[0].length;
  const gx = clamp(u * (ncols - 1), 0, ncols - 1);
  const gy = clamp(v * (nrows - 1), 0, nrows - 1);
  const x0 = Math.floor(gx);
  const y0 = Math.floor(gy);
  const x1 = Math.min(ncols - 1, x0 + 1);
  const y1 = Math.min(nrows - 1, y0 + 1);
  const fx = gx - x0;
  const fy = gy - y0;
  const top = grid[y0][x0] * (1 - fx) + grid[y0][x1] * fx;
  const bot = grid[y1][x0] * (1 - fx) + grid[y1][x1] * fx;
  return top * (1 - fy) + bot * fy;
}

function upsampleGrid(grid: number[][], outN: number): number[][] {
  const out: number[][] = [];
  for (let y = 0; y < outN; y++) {
    const v = y / Math.max(1, outN - 1);
    const row: number[] = [];
    for (let x = 0; x < outN; x++) {
      const u = x / Math.max(1, outN - 1);
      row.push(bilinearSample2d(grid, u, v));
    }
    out.push(row);
  }
  return out;
}

function computeHornCell(
  grid: number[][],
  r: number,
  c: number,
  cellXM: number,
  cellYM: number
): [number, number] {
  const nrows = grid.length;
  const ncols = grid[0].length;
  const r0 = Math.max(0, r - 1);
  const r2 = Math.min(nrows - 1, r + 1);
  const c0 = Math.max(0, c - 1);
  const c2 = Math.min(ncols - 1, c + 1);
  const a = grid[r0][c0];
  const b = grid[r0][c];
  const cc = grid[r0][c2];
  const d = grid[r][c0];
  const f = grid[r][c2];
  const g = grid[r2][c0];
  const h = grid[r2][c];
  const ii = grid[r2][c2];
  const dzDeast = (cc + 2 * f + ii - (a + 2 * d + g)) / (8 * Math.max(1e-6, cellXM));
  const dzDnorth = (a + 2 * b + cc - (g + 2 * h + ii)) / (8 * Math.max(1e-6, cellYM));
  return [dzDeast, dzDnorth];
}

function lambertHillshade(
  dzDeast: number,
  dzDnorth: number,
  azDeg: number,
  altDeg: number,
  zFactor: number
): number {
  const de = dzDeast * zFactor;
  const dn = dzDnorth * zFactor;
  const nlen = Math.sqrt(de * de + dn * dn + 1);
  const nx = -de / nlen;
  const ny = -dn / nlen;
  const nz = 1 / nlen;
  const azR = (((azDeg % 360) + 360) % 360) * (Math.PI / 180);
  const altR = clamp(altDeg, 2, 88) * (Math.PI / 180);
  const sx = Math.sin(azR) * Math.cos(altR);
  const sy = Math.cos(azR) * Math.cos(altR);
  const sz = Math.sin(altR);
  return clamp(nx * sx + ny * sy + nz * sz, 0, 1);
}

export function verifyNorthUpInvariantsTs() {
  const originLat = 32.6189;
  const originLng = 36.1021;
  const nPt = offsetMetersToLatLng({ lat: originLat, lng: originLng }, 0, 100);
  const nGeo = latLngToOffsetMeters({ lat: originLat, lng: originLng }, nPt);
  const ePt = offsetMetersToLatLng({ lat: originLat, lng: originLng }, 100, 0);
  const eGeo = latLngToOffsetMeters({ lat: originLat, lng: originLng }, ePt);

  const ramp = Array.from({ length: 7 }, (_, r) => Array.from({ length: 7 }, () => r * 10));
  const [de, dn] = computeHornCell(ramp, 3, 3, 10, 10);
  const aspectN = ((Math.atan2(-de, -dn) * 180) / Math.PI + 360) % 360;
  const hsN = lambertHillshade(de, dn, 0, 25, 1);
  const hsS = lambertHillshade(de, dn, 180, 25, 1);

  const passed =
    nPt.lat > originLat &&
    Math.abs(nGeo.northM - 100) < 0.25 &&
    (nGeo.bearingDeg < 0.5 || nGeo.bearingDeg > 359.5) &&
    ePt.lng > originLng &&
    Math.abs(eGeo.eastM - 100) < 0.25 &&
    Math.abs(eGeo.bearingDeg - 90) < 0.5 &&
    (aspectN < 0.5 || aspectN > 359.5) &&
    hsN > hsS + 0.4;

  return {
    passed,
    northOffsetBearingDeg: Number(nGeo.bearingDeg.toFixed(2)),
    eastOffsetBearingDeg: Number(eGeo.bearingDeg.toFixed(2)),
    northFacingSlopeAspectDeg: Number(aspectN.toFixed(2)),
    northSunShade: Number(hsN.toFixed(3)),
    southSunShade: Number(hsS.toFixed(3)),
  };
}

function computePriorityFloodSinks(grid: number[][]): number[][] {
  const nrows = grid.length;
  const ncols = grid[0].length;
  const visited = Array.from({ length: nrows }, () => new Uint8Array(ncols));
  const filled = grid.map((row) => row.slice());
  const pq: Array<{ z: number; r: number; c: number }> = [];

  const pushPq = (z: number, r: number, c: number) => {
    pq.push({ z, r, c });
    let i = pq.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (pq[p].z <= pq[i].z) break;
      const tmp = pq[p];
      pq[p] = pq[i];
      pq[i] = tmp;
      i = p;
    }
  };
  const popPq = () => {
    const top = pq[0];
    const last = pq.pop()!;
    if (pq.length > 0) {
      pq[0] = last;
      let i = 0;
      const n = pq.length;
      while (true) {
        let smallest = i;
        const l = 2 * i + 1;
        const rIdx = 2 * i + 2;
        if (l < n && pq[l].z < pq[smallest].z) smallest = l;
        if (rIdx < n && pq[rIdx].z < pq[smallest].z) smallest = rIdx;
        if (smallest === i) break;
        const tmp = pq[i];
        pq[i] = pq[smallest];
        pq[smallest] = tmp;
        i = smallest;
      }
    }
    return top;
  };

  for (let r = 0; r < nrows; r++) {
    for (const c of [0, ncols - 1]) {
      if (!visited[r][c]) {
        visited[r][c] = 1;
        pushPq(grid[r][c], r, c);
      }
    }
  }
  for (let c = 0; c < ncols; c++) {
    for (const r of [0, nrows - 1]) {
      if (!visited[r][c]) {
        visited[r][c] = 1;
        pushPq(grid[r][c], r, c);
      }
    }
  }

  const nbrs = [
    [-1, 0],
    [-1, 1],
    [0, 1],
    [1, 1],
    [1, 0],
    [1, -1],
    [0, -1],
    [-1, -1],
  ];
  while (pq.length > 0) {
    const cur = popPq();
    for (const [dr, dc] of nbrs) {
      const nr = cur.r + dr;
      const nc = cur.c + dc;
      if (nr >= 0 && nr < nrows && nc >= 0 && nc < ncols && !visited[nr][nc]) {
        visited[nr][nc] = 1;
        const zn = grid[nr][nc];
        if (zn < cur.z) {
          filled[nr][nc] = cur.z;
          pushPq(cur.z, nr, nc);
        } else {
          pushPq(zn, nr, nc);
        }
      }
    }
  }

  return grid.map((row, r) => row.map((v, c) => Math.max(0, filled[r][c] - v)));
}

function fitBeddingDipPlane(grid: number[][], cellXM: number, cellYM: number) {
  const nrows = grid.length;
  const ncols = grid[0].length;
  const cx = (ncols - 1) * 0.5;
  const cy = (nrows - 1) * 0.5;
  let sEe = 0;
  let sNn = 0;
  let sEn = 0;
  let sEz = 0;
  let sNz = 0;
  let sZ = 0;
  const count = nrows * ncols;

  for (let r = 0; r < nrows; r++) {
    const northM = (cy - r) * cellYM;
    for (let c = 0; c < ncols; c++) {
      const eastM = (c - cx) * cellXM;
      const z = grid[r][c];
      sEe += eastM * eastM;
      sNn += northM * northM;
      sEn += eastM * northM;
      sEz += eastM * z;
      sNz += northM * z;
      sZ += z;
    }
  }

  const meanZ = sZ / Math.max(1, count);
  const det = sEe * sNn - sEn * sEn;
  const a = Math.abs(det) < 1e-9 ? 0 : (sNn * sEz - sEn * sNz) / det;
  const b = Math.abs(det) < 1e-9 ? 0 : (sEe * sNz - sEn * sEz) / det;
  const mag = Math.hypot(a, b);
  const dipDeg = (Math.atan(mag) * 180) / Math.PI;
  const dipDirDeg = mag > 1e-6 ? ((Math.atan2(-a, -b) * 180) / Math.PI + 360) % 360 : 0;
  const strikeDeg = (dipDirDeg - 90 + 360) % 360;

  const residual = grid.map((row, r) => {
    const northM = (cy - r) * cellYM;
    return row.map((z, c) => {
      const eastM = (c - cx) * cellXM;
      return z - (a * eastM + b * northM + meanZ);
    });
  });

  return { dipDeg, dipDirDeg, strikeDeg, residual };
}

function extractMarchingSquaresContours(
  grid: number[][],
  bounds: { north: number; south: number; west: number; east: number },
  intervalM: number
) {
  const nrows = grid.length;
  const ncols = grid[0].length;
  let zMin = Infinity;
  let zMax = -Infinity;
  for (const row of grid) {
    for (const v of row) {
      if (v < zMin) zMin = v;
      if (v > zMax) zMax = v;
    }
  }
  if (zMax - zMin < 0.05) return [];

  let step = Math.max(0.25, intervalM);
  while ((zMax - zMin) / step > 22) step *= 2;

  const firstLevel = Math.ceil(zMin / step) * step;
  const levels: number[] = [];
  for (let lv = firstLevel; lv < zMax; lv += step) {
    levels.push(Number(lv.toFixed(2)));
  }

  const ptToLatLng = (fx: number, fy: number): [number, number] => [
    Number((bounds.north - (fy / Math.max(1, nrows - 1)) * (bounds.north - bounds.south)).toFixed(6)),
    Number((bounds.west + (fx / Math.max(1, ncols - 1)) * (bounds.east - bounds.west)).toFixed(6)),
  ];
  const interp = (v1: number, v2: number, level: number) =>
    Math.abs(v2 - v1) < 1e-9 ? 0.5 : clamp((level - v1) / (v2 - v1), 0, 1);

  const contours: Array<{ elevationM: number; segments: Array<[[number, number], [number, number]]> }> = [];
  for (const level of levels) {
    const segments: Array<[[number, number], [number, number]]> = [];
    for (let r = 0; r < nrows - 1; r++) {
      for (let c = 0; c < ncols - 1; c++) {
        const tl = grid[r][c];
        const tr = grid[r][c + 1];
        const br = grid[r + 1][c + 1];
        const bl = grid[r + 1][c];
        const edges: Array<[number, number]> = [];
        if (tl >= level !== tr >= level) edges.push(ptToLatLng(c + interp(tl, tr, level), r));
        if (tr >= level !== br >= level) edges.push(ptToLatLng(c + 1, r + interp(tr, br, level)));
        if (br >= level !== bl >= level) edges.push(ptToLatLng(c + interp(bl, br, level), r + 1));
        if (bl >= level !== tl >= level) edges.push(ptToLatLng(c, r + interp(tl, bl, level)));
        if (edges.length === 2) {
          segments.push([edges[0], edges[1]]);
        } else if (edges.length === 4) {
          segments.push([edges[0], edges[1]]);
          segments.push([edges[2], edges[3]]);
        }
      }
    }
    if (segments.length > 0) {
      contours.push({ elevationM: level, segments: segments.slice(0, 450) });
    }
  }
  return contours;
}

async function fetchMacrostratGeologyTs(lat: number, lng: number, logs: string[]) {
  const url = `https://macrostrat.org/api/v2/geologic_units/map?lat=${lat.toFixed(5)}&lng=${lng.toFixed(5)}`;
  try {
    const resp = await fetch(url, {
      headers: { 'User-Agent': 'EarthStudioNodeEngine/1.0' },
      signal: AbortSignal.timeout(6500),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const payload = (await resp.json()) as {
      success?: { data?: Array<Record<string, unknown>> };
    };
    const rows = payload?.success?.data ?? [];
    if (rows.length === 0) {
      return {
        available: false,
        source: 'Macrostrat Global Geologic Map API',
        unitName: 'غير مصنّف في خريطة Macrostrat',
        lithology: 'غير محدد',
        ageRange: 'غير محدد',
        description: '',
        regime: 'unknown',
        regimeAr: 'لم تُرجع قاعدة Macrostrat وحدة صخرية لهذه النقطة',
      };
    }
    const u = rows[0];
    const unitName = String(u.strat_name || u.name || 'وحدة جيولوجية مسجّلة').trim();
    const lith = String(u.lith || '').trim();
    const desc = String(u.descrip || '').trim();
    const comments = String(u.comments || '').trim();
    const tInt = String(u.t_int_name || '').trim();
    const bInt = String(u.b_int_name || '').trim();
    const ageRange =
      bInt && tInt && bInt !== tInt ? `${bInt} – ${tInt}` : tInt || bInt || 'غير محدد';
    const blob = `${unitName} ${lith} ${desc} ${comments}`.toLowerCase();

    const hasVolcanic = ['basalt', 'volcan', 'lava', 'igneous', 'mafic', 'scoria', 'tuff', 'rhyolit', 'andesit'].some((k) =>
      blob.includes(k)
    );
    const hasKarst = ['limestone', 'dolomit', 'carbonat', 'chalk', 'gypsum', 'evaporit', 'marble', 'karst', 'calcare', 'marl'].some((k) =>
      blob.includes(k)
    );
    const hasSed = blob.includes('sedimentary') || blob.includes('sandstone') || blob.includes('shale');

    let regime = 'non_karst_non_volcanic';
    let regimeAr = `صخر مصنّف (${lith || unitName}) — بيئة غير كارستية وغير بازلتية نموذجية`;
    if (hasVolcanic && hasKarst) {
      regime = 'mixed_volcanic_carbonate';
      regimeAr = 'نطاق مختلط (بركاني بازلتي + رسوبي كربوني) — قابلية جيولوجية لأنابيب الحمم والكارست';
    } else if (hasVolcanic) {
      regime = 'volcanic_lava_tube';
      regimeAr = 'صخور بركانية / بازلتية (نطاق جيولوجي ملائم لأنابيب وكهوف الحمم البركانية)';
    } else if (hasKarst) {
      regime = 'carbonate_karst';
      regimeAr = 'صخور كربونية / جيرية (نطاق جيولوجي ملائم للإذابة الكارستية والدولين)';
    } else if (hasSed) {
      regime = 'sedimentary_general';
      regimeAr = 'صخور رسوبية عامة (احتمالية الكارست تعتمد على نسبة الجير والدولوميت محلياً)';
    }

    logs.push(`[GEOLOGY] Macrostrat unit: ${unitName} | lith=${lith || 'N/A'} | regime=${regime}`);
    return {
      available: true,
      source: 'Macrostrat Global Geologic Map API',
      unitName,
      lithology: lith || 'غير محدد',
      ageRange,
      description: (desc || comments).slice(0, 260),
      regime,
      regimeAr,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logs.push(`[GEOLOGY] Macrostrat API unavailable (${msg}); skipping rock-unit classification.`);
    return {
      available: false,
      source: 'Macrostrat Global Geologic Map API (غير متاح حالياً)',
      unitName: 'تعذر الاتصال بقاعدة Macrostrat',
      lithology: 'غير مقاس',
      ageRange: 'غير مقاس',
      description: '',
      regime: 'unknown',
      regimeAr: 'تعذر جلب الخريطة الجيولوجية من Macrostrat؛ تم الاعتماد على قياسات التضاريس الحقيقية فقط',
    };
  }
}

export async function runServerlessTerrainEngine(
  params: {
    lat: number;
    lng: number;
    radiusMeters: number;
    gridSize: number;
    azimuthDeg: number;
    altitudeDeg: number;
    zFactor: number;
    tpiRadius: number;
    contourIntervalM: number;
    customElevations?: number[];
    customBounds?: { north: number; south: number; west: number; east: number };
    sourceLabel?: string;
  },
  fetchElevationGrid: (
    lats: number[],
    lngs: number[]
  ) => Promise<{ elevations: number[]; provider: string }>
) {
  const t0 = performance.now();
  const logs: string[] = [
    `[Node ${process.version}] Earth Studio Serverless Engine started (Zero Fake Targets).`,
  ];

  let lat = params.lat;
  let lng = params.lng;
  const radiusM = params.radiusMeters;
  let gridSize = params.gridSize;
  let bounds: { north: number; south: number; west: number; east: number };
  let grid: number[][];
  let sourceLabel: string;

  if (params.customElevations && params.customBounds && params.customElevations.length >= 25) {
    const nSide = Math.round(Math.sqrt(params.customElevations.length));
    grid = Array.from({ length: nSide }, (_, r) =>
      params.customElevations!.slice(r * nSide, (r + 1) * nSide)
    );
    bounds = params.customBounds;
    lat = 0.5 * (bounds.north + bounds.south);
    lng = 0.5 * (bounds.west + bounds.east);
    gridSize = nSide;
    sourceLabel = params.sourceLabel || `Local Real DEM (${nSide}x${nSide})`;
    logs.push(`[DEM] Processing local real elevation raster: ${sourceLabel}`);
  } else {
    const mLat = wgs84MetersPerDegLat(lat);
    const mLng = wgs84MetersPerDegLng(lat);
    const dLat = radiusM / mLat;
    const dLng = radiusM / mLng;
    bounds = {
      north: Number(Math.min(85, lat + dLat).toFixed(6)),
      south: Number(Math.max(-85, lat - dLat).toFixed(6)),
      west: Number(Math.max(-180, lng - dLng).toFixed(6)),
      east: Number(Math.min(180, lng + dLng).toFixed(6)),
    };

    const qLats: number[] = [];
    const qLngs: number[] = [];
    for (let r = 0; r < gridSize; r++) {
      const ptLat = bounds.north - (r / Math.max(1, gridSize - 1)) * (bounds.north - bounds.south);
      for (let c = 0; c < gridSize; c++) {
        const ptLng = bounds.west + (c / Math.max(1, gridSize - 1)) * (bounds.east - bounds.west);
        qLats.push(Number(ptLat.toFixed(6)));
        qLngs.push(Number(ptLng.toFixed(6)));
      }
    }

    const batchSize = 90;
    const batchPromises: Array<Promise<{ elevations: number[]; provider: string }>> = [];
    for (let i = 0; i < qLats.length; i += batchSize) {
      batchPromises.push(
        fetchElevationGrid(qLats.slice(i, i + batchSize), qLngs.slice(i, i + batchSize))
      );
    }
    const results = await Promise.all(batchPromises);
    const flatElevs: number[] = [];
    sourceLabel = results[0]?.provider || 'Copernicus / SRTM 30m DEM';
    for (const chunk of results) flatElevs.push(...chunk.elevations);
    grid = Array.from({ length: gridSize }, (_, r) =>
      flatElevs.slice(r * gridSize, (r + 1) * gridSize)
    );
    logs.push(`[DEM] Loaded ${gridSize}x${gridSize} real elevations via ${sourceLabel}.`);
  }

  const nrows = grid.length;
  const ncols = grid[0].length;
  const cellYM = ((bounds.north - bounds.south) * wgs84MetersPerDegLat(lat)) / Math.max(1, nrows - 1);
  const cellXM = ((bounds.east - bounds.west) * wgs84MetersPerDegLng(lat)) / Math.max(1, ncols - 1);
  const orientationCheck = verifyNorthUpInvariantsTs();

  const elevFlat: number[] = [];
  const slopeFlat: number[] = [];
  const aspectFlat: number[] = [];
  const tpiFlat: number[] = [];
  let triSqSum = 0;
  let sumDe = 0;
  let sumDn = 0;

  for (let r = 0; r < nrows; r++) {
    for (let c = 0; c < ncols; c++) {
      const z0 = grid[r][c];
      elevFlat.push(Number(z0.toFixed(2)));
      const [de, dn] = computeHornCell(grid, r, c, cellXM, cellYM);
      sumDe += de;
      sumDn += dn;
      const g = Math.hypot(de, dn);
      const slp = (Math.atan(g) * 180) / Math.PI;
      slopeFlat.push(Number(slp.toFixed(2)));
      aspectFlat.push(g > 1e-6 ? Number((((Math.atan2(-de, -dn) * 180) / Math.PI + 360) % 360).toFixed(1)) : -1);

      let nbSum = 0;
      let nbCnt = 0;
      let diffSq = 0;
      for (let dr = -params.tpiRadius; dr <= params.tpiRadius; dr++) {
        for (let dc = -params.tpiRadius; dc <= params.tpiRadius; dc++) {
          if (dr === 0 && dc === 0) continue;
          const nr = clamp(r + dr, 0, nrows - 1);
          const nc = clamp(c + dc, 0, ncols - 1);
          const v = grid[nr][nc];
          nbSum += v;
          nbCnt++;
          if (Math.abs(dr) <= 1 && Math.abs(dc) <= 1) diffSq += (z0 - v) ** 2;
        }
      }
      tpiFlat.push(Number((z0 - nbSum / Math.max(1, nbCnt)).toFixed(3)));
      triSqSum += diffSq / 8;
    }
  }

  // D8 Flow accumulation & paths
  const total = nrows * ncols;
  const diagM = Math.hypot(cellXM, cellYM);
  const dirs: Array<[number, number, number]> = [
    [-1, 0, cellYM],
    [-1, 1, diagM],
    [0, 1, cellXM],
    [1, 1, diagM],
    [1, 0, cellYM],
    [1, -1, diagM],
    [0, -1, cellXM],
    [-1, -1, diagM],
  ];
  const flowTo = new Int32Array(total).fill(-1);
  const inDeg = new Int32Array(total).fill(0);
  for (let r = 0; r < nrows; r++) {
    for (let c = 0; c < ncols; c++) {
      const idx = r * ncols + c;
      const e0 = grid[r][c];
      let bestS = 0;
      let bestN = -1;
      for (const [dr, dc, distM] of dirs) {
        const nr = r + dr;
        const nc = c + dc;
        if (nr < 0 || nr >= nrows || nc < 0 || nc >= ncols) continue;
        const s = (e0 - grid[nr][nc]) / Math.max(1e-6, distM);
        if (s > bestS) {
          bestS = s;
          bestN = nr * ncols + nc;
        }
      }
      if (bestN !== -1) {
        flowTo[idx] = bestN;
        inDeg[bestN] += 1;
      }
    }
  }
  const accum = new Int32Array(total).fill(1);
  const queue: number[] = [];
  for (let i = 0; i < total; i++) if (inDeg[i] === 0) queue.push(i);
  const rem = new Int32Array(inDeg);
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++];
    const nxt = flowTo[cur];
    if (nxt !== -1) {
      accum[nxt] += accum[cur];
      rem[nxt] -= 1;
      if (rem[nxt] === 0) queue.push(nxt);
    }
  }
  const accumFlat = Array.from(accum);
  const maxAcc = Math.max(...accumFlat, 1);
  const accThresh = Math.max(4, Math.floor(maxAcc * 0.24));
  const ridgeHeads = Array.from({ length: total }, (_, i) => i)
    .filter((i) => inDeg[i] === 0)
    .sort((a, b) => grid[Math.floor(b / ncols)][b % ncols] - grid[Math.floor(a / ncols)][a % ncols]);
  const usedEdges = new Set<string>();
  const drainagePaths: Array<Array<{ lat: number; lng: number; elevationM: number }>> = [];
  for (const start of ridgeHeads) {
    const chain = [start];
    const seen = new Set([start]);
    let cur = start;
    let peak = accum[cur];
    while (flowTo[cur] !== -1 && chain.length < nrows + ncols) {
      const nxt = flowTo[cur];
      if (seen.has(nxt)) break;
      seen.add(nxt);
      chain.push(nxt);
      if (accum[nxt] > peak) peak = accum[nxt];
      cur = nxt;
    }
    if (peak < accThresh || chain.length < 4) continue;
    const trimmed = chain.filter((cellIdx) => accum[cellIdx] >= 2);
    if (trimmed.length < 3) continue;
    let fresh = 0;
    for (let k = 0; k < trimmed.length - 1; k++) {
      if (!usedEdges.has(`${trimmed[k]}->${trimmed[k + 1]}`)) fresh++;
    }
    if (fresh < 2) continue;
    for (let k = 0; k < trimmed.length - 1; k++) {
      usedEdges.add(`${trimmed[k]}->${trimmed[k + 1]}`);
    }
    drainagePaths.push(
      trimmed.map((cellIdx) => {
        const r = Math.floor(cellIdx / ncols);
        const c = cellIdx % ncols;
        return {
          lat: Number((bounds.north - (r / Math.max(1, nrows - 1)) * (bounds.north - bounds.south)).toFixed(6)),
          lng: Number((bounds.west + (c / Math.max(1, ncols - 1)) * (bounds.east - bounds.west)).toFixed(6)),
          elevationM: Number(grid[r][c].toFixed(2)),
        };
      })
    );
    if (drainagePaths.length >= 8) break;
  }

  const contours = extractMarchingSquaresContours(grid, bounds, params.contourIntervalM);
  const geology = await fetchMacrostratGeologyTs(lat, lng, logs);
  const { dipDeg, dipDirDeg, strikeDeg, residual: residual2d } = fitBeddingDipPlane(grid, cellXM, cellYM);
  const sinkDepth2d = computePriorityFloodSinks(grid);

  const lapVals: number[] = [];
  const sinkCells: Array<{
    row: number;
    col: number;
    lat: number;
    lng: number;
    elevationM: number;
    sinkDepthM: number;
    residualM: number;
  }> = [];
  let internalSinks = 0;
  let concaveCells = 0;
  for (let r = 1; r < nrows - 1; r++) {
    for (let c = 1; c < ncols - 1; c++) {
      const z0 = grid[r][c];
      const d2e = (grid[r][c + 1] - 2 * z0 + grid[r][c - 1]) / Math.max(1e-4, cellXM * cellXM);
      const d2n = (grid[r - 1][c] - 2 * z0 + grid[r + 1][c]) / Math.max(1e-4, cellYM * cellYM);
      const lap = d2e + d2n;
      lapVals.push(lap);
      if (lap > 0.002) concaveCells++;

      let nbrMin = Infinity;
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          if (dr === 0 && dc === 0) continue;
          if (grid[r + dr][c + dc] < nbrMin) nbrMin = grid[r + dr][c + dc];
        }
      }
      if (z0 < nbrMin - 0.02) internalSinks++;

      const sd = sinkDepth2d[r][c];
      if (sd >= 0.08) {
        sinkCells.push({
          row: r,
          col: c,
          lat: Number((bounds.north - (r / Math.max(1, nrows - 1)) * (bounds.north - bounds.south)).toFixed(6)),
          lng: Number((bounds.west + (c / Math.max(1, ncols - 1)) * (bounds.east - bounds.west)).toFixed(6)),
          elevationM: Number(z0.toFixed(2)),
          sinkDepthM: Number(sd.toFixed(3)),
          residualM: Number(residual2d[r][c].toFixed(2)),
        });
      }
    }
  }
  sinkCells.sort((a, b) => b.sinkDepthM - a.sinkDepthM);
  const lavaSlopeCells = slopeFlat.filter((s) => s >= 1 && s <= 12).length;
  const interiorCount = Math.max(1, (nrows - 2) * (ncols - 2));
  const maxSinkDepth = sinkCells[0]?.sinkDepthM ?? 0;
  const meanLap = lapVals.reduce((a, b) => a + b, 0) / Math.max(1, lapVals.length);
  const resFlat = residual2d.flat();
  const minRes = Math.min(...resFlat);
  const maxRes = Math.max(...resFlat);

  const dirNames = [
    'شمال (N)',
    'شمال-شرق (NE)',
    'شرق (E)',
    'جنوب-شرق (SE)',
    'جنوب (S)',
    'جنوب-غرب (SW)',
    'غرب (W)',
    'شمال-غرب (NW)',
  ];
  const dipDirAr = dirNames[Math.round(dipDirDeg / 45) % 8];
  const strikeAr = dirNames[Math.round(strikeDeg / 45) % 8];

  const structuralModel = {
    geology,
    beddingPlane: {
      regionalDipDeg: Number(dipDeg.toFixed(2)),
      dipDirectionDeg: Number(dipDirDeg.toFixed(1)),
      dipDirectionAr: dipDirAr,
      strikeDeg: Number(strikeDeg.toFixed(1)),
      strikeAr,
      minResidualM: Number(minRes.toFixed(2)),
      maxResidualM: Number(maxRes.toFixed(2)),
    },
    karstMetrics: {
      closedDepressionCells: sinkCells.length,
      maxSinkDepthM: Number(maxSinkDepth.toFixed(3)),
      internalEndorheicSinks: internalSinks,
      concaveCellsPct: Number(((100 * concaveCells) / interiorCount).toFixed(1)),
      meanLaplacian: Number(meanLap.toFixed(5)),
      topMeasuredDepressions: sinkCells.slice(0, 8),
    },
    lavaTubeMetrics: {
      volcanicLithologyConfirmed:
        geology.regime === 'volcanic_lava_tube' || geology.regime === 'mixed_volcanic_carbonate',
      lavaFlowSlopeBandPct: Number(((100 * lavaSlopeCells) / Math.max(1, slopeFlat.length)).toFixed(1)),
      regionalDipInLavaRange: dipDeg >= 1 && dipDeg <= 12,
      flowAxisAlignmentDeg: Number(dipDirDeg.toFixed(1)),
      residualRidgeReliefM: Number((maxRes - minRes).toFixed(2)),
    },
    scientificDisclaimerAr:
      'جميع مؤشرات الكارست وكهوف الحمم أعلاه محسوبة رياضياً 100% من خريطة الصخور الجيولوجية الفعلية (Macrostrat) وميل السطح المقاس وخوارزمية ملء المنخفضات المغلقة (Priority-Flood)؛ ولا تفترض أو تخترع أي تجاويف تحت الأرض بدون قياس ميداني.',
  };

  // Render 9 PNG rasters + 5 directional views
  const outSize = 128;
  const up = upsampleGrid(grid, outSize);
  const upSink = upsampleGrid(sinkDepth2d, outSize);
  const upRes = upsampleGrid(residual2d, outSize);
  const uxM = (cellXM * Math.max(1, ncols - 1)) / Math.max(1, outSize - 1);
  const uyM = (cellYM * Math.max(1, nrows - 1)) / Math.max(1, outSize - 1);

  let uzMin = Infinity;
  let uzMax = -Infinity;
  let uMaxSink = 0.25;
  let uMaxAbsRes = 0.4;
  for (let y = 0; y < outSize; y++) {
    for (let x = 0; x < outSize; x++) {
      if (up[y][x] < uzMin) uzMin = up[y][x];
      if (up[y][x] > uzMax) uzMax = up[y][x];
      if (upSink[y][x] > uMaxSink) uMaxSink = upSink[y][x];
      if (Math.abs(upRes[y][x]) > uMaxAbsRes) uMaxAbsRes = Math.abs(upRes[y][x]);
    }
  }
  const uzRng = Math.max(0.5, uzMax - uzMin);

  const bytesLen = outSize * outSize * 4;
  const bufElev = new Uint8Array(bytesLen);
  const bufHs = new Uint8Array(bytesLen);
  const bufMhs = new Uint8Array(bytesLen);
  const bufRgb = new Uint8Array(bytesLen);
  const bufSlope = new Uint8Array(bytesLen);
  const bufAspect = new Uint8Array(bytesLen);
  const bufTpi = new Uint8Array(bytesLen);
  const bufKarst = new Uint8Array(bytesLen);
  const bufRes = new Uint8Array(bytesLen);
  const bufDirN = new Uint8Array(bytesLen);
  const bufDirE = new Uint8Array(bytesLen);
  const bufDirS = new Uint8Array(bytesLen);
  const bufDirW = new Uint8Array(bytesLen);

  const radPx = Math.max(2, Math.min(14, Math.floor(params.tpiRadius * (outSize / Math.max(1, nrows)))));
  const ps = Array.from({ length: outSize + 1 }, () => new Float64Array(outSize + 1));
  for (let y = 0; y < outSize; y++) {
    let rowSum = 0;
    for (let x = 0; x < outSize; x++) {
      rowSum += up[y][x];
      ps[y + 1][x + 1] = ps[y][x + 1] + rowSum;
    }
  }
  const tpiUp = Array.from({ length: outSize }, () => new Float64Array(outSize));
  let maxAbsTpi = 0.35;
  for (let y = 0; y < outSize; y++) {
    const y0 = Math.max(0, y - radPx);
    const y1 = Math.min(outSize - 1, y + radPx);
    for (let x = 0; x < outSize; x++) {
      const x0 = Math.max(0, x - radPx);
      const x1 = Math.min(outSize - 1, x + radPx);
      const area = (y1 - y0 + 1) * (x1 - x0 + 1);
      const s = ps[y1 + 1][x1 + 1] - ps[y0][x1 + 1] - ps[y1 + 1][x0] + ps[y0][x0];
      const val = up[y][x] - s / Math.max(1, area);
      tpiUp[y][x] = val;
      if (Math.abs(val) > maxAbsTpi) maxAbsTpi = Math.abs(val);
    }
  }

  const deArr = Array.from({ length: outSize }, () => new Float64Array(outSize));
  const dnArr = Array.from({ length: outSize }, () => new Float64Array(outSize));
  const slpArr = Array.from({ length: outSize }, () => new Float64Array(outSize));
  let uMaxSlope = 8;
  for (let y = 0; y < outSize; y++) {
    for (let x = 0; x < outSize; x++) {
      const [de, dn] = computeHornCell(up, y, x, uxM, uyM);
      deArr[y][x] = de;
      dnArr[y][x] = dn;
      const slp = (Math.atan(Math.hypot(de, dn)) * 180) / Math.PI;
      slpArr[y][x] = slp;
      if (slp > uMaxSlope) uMaxSlope = slp;
    }
  }

  const setRgba = (buf: Uint8Array, p: number, r: number, g: number, b: number, a: number) => {
    buf[p] = r;
    buf[p + 1] = g;
    buf[p + 2] = b;
    buf[p + 3] = a;
  };

  for (let y = 0; y < outSize; y++) {
    for (let x = 0; x < outSize; x++) {
      const p = (y * outSize + x) * 4;
      const de = deArr[y][x];
      const dn = dnArr[y][x];

      const en = (up[y][x] - uzMin) / uzRng;
      const [er, eg, eb] = lerpPalette(en, TERRAIN_STOPS);
      const cf = (en * 12) % 1 < 0.045 ? 0.62 : 1;
      setRgba(bufElev, p, Math.round(er * cf), Math.round(eg * cf), Math.round(eb * cf), 220);

      const hv = Math.round(lambertHillshade(de, dn, params.azimuthDeg, params.altitudeDeg, params.zFactor) * 255);
      setRgba(bufHs, p, hv, hv, Math.min(255, Math.round(hv * 1.04)), 225);

      const mhs =
        0.25 *
        (lambertHillshade(de, dn, 225, params.altitudeDeg, params.zFactor) +
          lambertHillshade(de, dn, 270, params.altitudeDeg, params.zFactor) +
          lambertHillshade(de, dn, 315, params.altitudeDeg, params.zFactor) +
          lambertHillshade(de, dn, 360, params.altitudeDeg, params.zFactor));
      const mv = Math.round(mhs * 255);
      setRgba(bufMhs, p, mv, mv, Math.min(255, Math.round(mv * 1.05)), 225);

      const sr = clamp((lambertHillshade(de, dn, params.azimuthDeg, params.altitudeDeg, params.zFactor) - 0.5) * 1.8 + 0.5, 0, 1);
      const sg = clamp((lambertHillshade(de, dn, (params.azimuthDeg + 120) % 360, params.altitudeDeg, params.zFactor) - 0.5) * 1.8 + 0.5, 0, 1);
      const sb = clamp((lambertHillshade(de, dn, (params.azimuthDeg + 240) % 360, params.altitudeDeg, params.zFactor) - 0.5) * 1.8 + 0.5, 0, 1);
      setRgba(bufRgb, p, Math.round(30 + sr * 220), Math.round(30 + sg * 215), Math.round(40 + sb * 210), 215);

      const [s2r, s2g, s2b] = lerpPalette(slpArr[y][x] / uMaxSlope, SLOPE_STOPS);
      setRgba(bufSlope, p, s2r, s2g, s2b, 215);

      const grad = Math.hypot(de, dn);
      if (grad < 1e-5) {
        setRgba(bufAspect, p, 30, 41, 59, 140);
      } else {
        const asp = (((Math.atan2(-de, -dn) * 180) / Math.PI + 360) % 360) / 360;
        const [ar, ag, ab] = lerpPalette(asp, ASPECT_STOPS);
        setRgba(bufAspect, p, ar, ag, ab, 210);
      }

      const tn = clamp(tpiUp[y][x] / maxAbsTpi, -1, 1);
      if (tn < 0) {
        const s = -tn;
        setRgba(bufTpi, p, Math.round(14 + (1 - s) * 20), Math.round(118 + s * 105), Math.round(185 + s * 65), Math.round(65 + s * 170));
      } else {
        const s = tn;
        setRgba(bufTpi, p, Math.round(215 + s * 38), Math.round(148 - s * 78), Math.round(36 - s * 18), Math.round(65 + s * 170));
      }

      const sd = upSink[y][x];
      if (sd > 0.03) {
        const sn = clamp(sd / uMaxSink, 0, 1);
        setRgba(bufKarst, p, Math.round(16 + sn * 28), Math.round(185 + sn * 65), 245, Math.round(95 + sn * 145));
      }

      const rn = clamp(upRes[y][x] / uMaxAbsRes, -1, 1);
      if (rn < 0) {
        const s = -rn;
        setRgba(bufRes, p, Math.round(56 - s * 32), Math.round(110 + s * 95), 235, Math.round(70 + s * 165));
      } else {
        const s = rn;
        setRgba(bufRes, p, 235, Math.round(145 - s * 90), 35, Math.round(70 + s * 165));
      }

      const vn = Math.round(lambertHillshade(de, dn, 0, 20, params.zFactor) * 255);
      const ve = Math.round(lambertHillshade(de, dn, 90, 20, params.zFactor) * 255);
      const vs = Math.round(lambertHillshade(de, dn, 180, 20, params.zFactor) * 255);
      const vw = Math.round(lambertHillshade(de, dn, 270, 20, params.zFactor) * 255);
      setRgba(bufDirN, p, vn, vn, Math.min(255, Math.round(vn * 1.06)), 235);
      setRgba(bufDirE, p, Math.min(255, Math.round(ve * 1.04)), ve, Math.round(ve * 0.96), 235);
      setRgba(bufDirS, p, vs, vs, vs, 235);
      setRgba(bufDirW, p, Math.round(vw * 0.96), vw, Math.min(255, Math.round(vw * 1.05)), 235);
    }
  }

  const rastersPng = {
    elevation: encodeRgbaPngBase64(outSize, outSize, bufElev),
    hillshade: encodeRgbaPngBase64(outSize, outSize, bufHs),
    multi_hillshade: encodeRgbaPngBase64(outSize, outSize, bufMhs),
    rgb_oblique: encodeRgbaPngBase64(outSize, outSize, bufRgb),
    slope: encodeRgbaPngBase64(outSize, outSize, bufSlope),
    aspect: encodeRgbaPngBase64(outSize, outSize, bufAspect),
    tpi: encodeRgbaPngBase64(outSize, outSize, bufTpi),
    karst_depressions: encodeRgbaPngBase64(outSize, outSize, bufKarst),
    dip_residual: encodeRgbaPngBase64(outSize, outSize, bufRes),
  };

  const directionalViewsPng = {
    nadir: rastersPng.multi_hillshade,
    north: encodeRgbaPngBase64(outSize, outSize, bufDirN),
    east: encodeRgbaPngBase64(outSize, outSize, bufDirE),
    south: encodeRgbaPngBase64(outSize, outSize, bufDirS),
    west: encodeRgbaPngBase64(outSize, outSize, bufDirW),
  };

  const northEdge = grid[0];
  const southEdge = grid[nrows - 1];
  const westEdge = grid.map((r) => r[0]);
  const eastEdge = grid.map((r) => r[ncols - 1]);
  const avg = (arr: number[]) => arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length);
  const directionalEdgeStats = {
    northMeanM: Number(avg(northEdge).toFixed(2)),
    southMeanM: Number(avg(southEdge).toFixed(2)),
    eastMeanM: Number(avg(eastEdge).toFixed(2)),
    westMeanM: Number(avg(westEdge).toFixed(2)),
    northToSouthDropM: Number((avg(northEdge) - avg(southEdge)).toFixed(2)),
    westToEastDropM: Number((avg(westEdge) - avg(eastEdge)).toFixed(2)),
  };

  const minE = Math.min(...elevFlat);
  const maxE = Math.max(...elevFlat);
  const meanE = avg(elevFlat);
  const reliefM = maxE - minE;
  const hypsometricIntegral = reliefM > 0.05 ? (meanE - minE) / reliefM : 0.5;
  const triM = Math.sqrt(triSqSum / Math.max(1, elevFlat.length));
  const domAspectDeg = Math.round(((Math.atan2(-sumDe, -sumDn) * 180) / Math.PI + 360) % 360);
  const domAspectAr = dirNames[Math.round(domAspectDeg / 45) % 8];

  const cellDeg = (bounds.east - bounds.west) / Math.max(1, ncols - 1);
  const ascLines = [
    `ncols         ${ncols}`,
    `nrows         ${nrows}`,
    `xllcenter     ${bounds.west.toFixed(6)}`,
    `yllcenter     ${bounds.south.toFixed(6)}`,
    `cellsize      ${cellDeg.toFixed(8)}`,
    'NODATA_value  -9999',
    ...grid.map((row) => row.map((v) => v.toFixed(3)).join(' ')),
  ];

  const points: Array<{ row: number; col: number; lat: number; lng: number; elevation: number }> = [];
  for (let r = 0; r < nrows; r++) {
    const ptLat = Number((bounds.north - (r / Math.max(1, nrows - 1)) * (bounds.north - bounds.south)).toFixed(6));
    for (let c = 0; c < ncols; c++) {
      const ptLng = Number((bounds.west + (c / Math.max(1, ncols - 1)) * (bounds.east - bounds.west)).toFixed(6));
      points.push({ row: r, col: c, lat: ptLat, lng: ptLng, elevation: Number(grid[r][c].toFixed(2)) });
    }
  }

  const runtimeMs = Number((performance.now() - t0).toFixed(1));
  logs.push(`[DONE] Completed in ${runtimeMs} ms (Serverless Node.js Engine).`);

  return {
    mode: 'real_data_only' as const,
    engine: `Node ${process.version} Serverless Terrain Engine (Real DEM + Macrostrat)`,
    runtimeMs,
    sourceLabel,
    coordinates: { lat: Number(lat.toFixed(6)), lng: Number(lng.toFixed(6)) },
    radiusMeters: radiusM,
    gridSize: nrows,
    bounds,
    orientationCheck,
    dem: {
      gridSize: nrows,
      radiusMeters: radiusM,
      centerElevation: Number(grid[Math.floor(nrows / 2)][Math.floor(ncols / 2)].toFixed(2)),
      minElevation: Number(minE.toFixed(2)),
      maxElevation: Number(maxE.toFixed(2)),
      reliefMeters: Number(reliefM.toFixed(2)),
      averageSlopeDeg: Number(avg(slopeFlat).toFixed(2)),
      points,
    },
    grids: {
      elevations: elevFlat,
      slopeDeg: slopeFlat,
      aspectDeg: aspectFlat,
      tpiM: tpiFlat,
      flowAccum: accumFlat,
      sinkDepthM: sinkDepth2d.flat().map((v) => Number(v.toFixed(3))),
      dipResidualM: resFlat.map((v) => Number(v.toFixed(3))),
    },
    contours,
    drainagePaths,
    rastersPng,
    directionalViewsPng,
    directionalEdgeStats,
    structuralModel,
    esriAscii: ascLines.join('\n'),
    stats: {
      sampleCount: elevFlat.length,
      cellXM: Number(cellXM.toFixed(2)),
      cellYM: Number(cellYM.toFixed(2)),
      minElevationM: Number(minE.toFixed(2)),
      maxElevationM: Number(maxE.toFixed(2)),
      meanElevationM: Number(meanE.toFixed(2)),
      reliefM: Number(reliefM.toFixed(2)),
      meanSlopeDeg: Number(avg(slopeFlat).toFixed(2)),
      maxSlopeDeg: Number(Math.max(...slopeFlat).toFixed(2)),
      dominantAspectDeg: domAspectDeg,
      dominantAspectAr: domAspectAr,
      triMeters: Number(triM.toFixed(3)),
      hypsometricIntegral: Number(hypsometricIntegral.toFixed(3)),
      minTpiM: Number(Math.min(...tpiFlat).toFixed(3)),
      maxTpiM: Number(Math.max(...tpiFlat).toFixed(3)),
      maxFlowAccum: maxAcc,
      contourLevelsCount: contours.length,
    },
    logs,
  };
}
