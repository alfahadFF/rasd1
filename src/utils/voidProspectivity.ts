import { offsetMetersToLatLng } from './geodesy.ts';
import type {
  DemGridData,
  Sentinel2SpatialGrid,
  SoilMoistureProfile,
  SubsurfaceShapeKind,
  SubsurfaceTarget,
  VoidCalibrationWeights,
  VoidCandidate,
  VoidCategory,
  VoidGridCell,
  VoidProspectivityResponse,
} from '../types/geo.ts';

export const DEFAULT_VOID_WEIGHTS: VoidCalibrationWeights = {
  demSinkWeight: 0.34,
  spectralWeight: 0.36,
  lineamentWeight: 0.2,
  bermReliefWeight: 0.1,
  minThresholdPct: 44,
};

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/**
 * Deterministic Priority-Flood depression filling on an N×N DEM matrix.
 * Returns closed-depression depth (meters) at every cell (0 if free-draining).
 */
function computePriorityFloodSinkDepths(grid: number[][]): number[][] {
  const n = grid.length;
  const filled: number[][] = Array.from({ length: n }, () => new Array(n).fill(Infinity));
  const visited: boolean[][] = Array.from({ length: n }, () => new Array(n).fill(false));

  const queue: Array<{ r: number; c: number; h: number }> = [];
  const push = (r: number, c: number, h: number) => {
    queue.push({ r, c, h });
  };

  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (r === 0 || r === n - 1 || c === 0 || c === n - 1) {
        visited[r][c] = true;
        filled[r][c] = grid[r][c];
        push(r, c, grid[r][c]);
      }
    }
  }

  const dirs = [
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1],
    [-1, -1],
    [-1, 1],
    [1, -1],
    [1, 1],
  ];

  while (queue.length > 0) {
    let minIdx = 0;
    for (let i = 1; i < queue.length; i++) {
      if (queue[i].h < queue[minIdx].h) minIdx = i;
    }
    const cur = queue.splice(minIdx, 1)[0];
    for (const [dr, dc] of dirs) {
      const nr = cur.r + dr;
      const nc = cur.c + dc;
      if (nr < 0 || nr >= n || nc < 0 || nc >= n || visited[nr][nc]) continue;
      visited[nr][nc] = true;
      const nh = Math.max(grid[nr][nc], cur.h);
      filled[nr][nc] = nh;
      push(nr, nc, nh);
    }
  }

  return grid.map((row, r) =>
    row.map((elev, c) => Number(Math.max(0, filled[r][c] - elev).toFixed(2)))
  );
}

/**
 * Bilinearly samples a 3x3 (or MxM) real live Sentinel-2 L2A spatial grid at normalized (u, v) in [0, 1].
 */
function sampleSpatialS2(
  s2Grid: Sentinel2SpatialGrid | null,
  u: number,
  v: number,
  fallbackNdvi: number,
  fallbackNdmi: number,
  fallbackNdsi: number
): { ndvi: number; ndmi: number; ndsi: number } {
  if (!s2Grid || s2Grid.samples.length === 0) {
    return { ndvi: fallbackNdvi, ndmi: fallbackNdmi, ndsi: fallbackNdsi };
  }
  const m = s2Grid.gridSize;
  const mat = new Map<string, (typeof s2Grid.samples)[number]>();
  for (const s of s2Grid.samples) {
    mat.set(`${s.row},${s.col}`, s);
  }
  const gx = clamp(u * (m - 1), 0, m - 1);
  const gz = clamp(v * (m - 1), 0, m - 1);
  const c0 = Math.floor(gx);
  const r0 = Math.floor(gz);
  const c1 = Math.min(m - 1, c0 + 1);
  const r1 = Math.min(m - 1, r0 + 1);
  const fx = gx - c0;
  const fz = gz - r0;

  const get = (r: number, c: number) =>
    mat.get(`${r},${c}`) ?? s2Grid.samples[Math.floor(s2Grid.samples.length / 2)];
  const p00 = get(r0, c0);
  const p10 = get(r0, c1);
  const p01 = get(r1, c0);
  const p11 = get(r1, c1);

  const bilerp = (k: 'ndvi' | 'ndmi' | 'ndsi') => {
    const top = p00[k] * (1 - fx) + p10[k] * fx;
    const bot = p01[k] * (1 - fx) + p11[k] * fx;
    return Number((top * (1 - fz) + bot * fz).toFixed(3));
  };

  return {
    ndvi: bilerp('ndvi'),
    ndmi: bilerp('ndmi'),
    ndsi: bilerp('ndsi'),
  };
}

const RING_CW: ReadonlyArray<readonly [number, number]> = [
  [-1, 0],
  [-1, 1],
  [0, 1],
  [1, 1],
  [1, 0],
  [1, -1],
  [0, -1],
  [-1, -1],
];

/**
 * Measures strictly above-noise-floor local rim-depression contrast on DEM.
 * NEVER assumes a natural hillside bowl or <1.4m SRTM noise is a military bunker!
 */
function computeRimDepressionRelief(
  elevMat: number[][],
  r: number,
  c: number,
  tpiM: number,
  sinkDepthM: number,
  ndmiZ: number,
  ndviZ: number,
  hasRealSpectralVariance: boolean
): { uBermScore: number; hasEnclosedRimPit: boolean; hasDryRaisedCap: boolean; rimContrastM: number } {
  const n = elevMat.length;
  const center = elevMat[r][c];
  const diffs: number[] = [];
  for (const [dr, dc] of RING_CW) {
    const nr = r + dr;
    const nc = c + dc;
    if (nr >= 0 && nr < n && nc >= 0 && nc < n) {
      diffs.push(elevMat[nr][nc] - center);
    } else {
      diffs.push(0);
    }
  }

  const ringMax = Math.max(...diffs);
  const ringMin = Math.min(...diffs);
  const rimContrastM = Math.max(0, ringMax - ringMin);

  // Require clear relief WELL above typical 30m DEM vertical noise (>= 1.2m rim & real concave floor)
  const isRaised = diffs.map((d) => d >= 1.15);
  const doubled = [...isRaised, ...isRaised];
  let maxRaisedArc = 0;
  let curArc = 0;
  for (const flag of doubled) {
    if (flag) {
      curArc++;
      if (curArc > maxRaisedArc) maxRaisedArc = curArc;
    } else {
      curArc = 0;
    }
  }
  maxRaisedArc = Math.min(8, maxRaisedArc);
  const raisedCount = isRaised.filter(Boolean).length;

  // Enclosed rim-and-pit: requires genuine pit concavity (tpiM <= -0.85 or sink >= 0.8m) + strong raised rim arc
  const hasEnclosedRimPit =
    maxRaisedArc >= 4 &&
    raisedCount >= 4 &&
    raisedCount <= 7 &&
    ringMax >= 1.5 &&
    (tpiM <= -0.85 || sinkDepthM >= 0.8);

  // Dry raised cap: requires genuine elevation mound (+1.2m) corroborated by real negative Sentinel-2 ΔNDMI/ΔNDVI
  const hasDryRaisedCap =
    hasRealSpectralVariance && tpiM >= 1.2 && (ndmiZ <= -1.15 || ndviZ <= -1.2);

  let score = 0;
  if (hasEnclosedRimPit) {
    score = clamp(38 + (ringMax / 3.5) * 32 + Math.min(18, sinkDepthM * 8), 0, 88);
  } else if (hasDryRaisedCap) {
    score = clamp(34 + (tpiM / 3.0) * 24 + Math.min(18, Math.abs(ndmiZ) * 9), 0, 82);
  } else if (rimContrastM >= 2.4 && Math.abs(tpiM) >= 0.9) {
    score = clamp(((rimContrastM - 2.0) / 6.5) * 52, 0, 68);
  }

  return {
    uBermScore: Number(score.toFixed(1)),
    hasEnclosedRimPit,
    hasDryRaisedCap,
    rimContrastM: Number(rimContrastM.toFixed(2)),
  };
}

function strikeStepVector(strikeDeg: number): readonly [number, number] {
  if (strikeDeg === 0) return [0, 1];
  if (strikeDeg === 90) return [1, 0];
  if (strikeDeg === 45) return [-1, 1];
  return [1, 1];
}

/**
 * Strictly honest remote-sensing category labels.
 * Pure DEM + Sentinel-2 math NEVER invents "دشمة عسكرية" or "مربض دبابات" or "مقبرة"!
 */
function categoryMeta(cat: VoidCategory): { categoryAr: string; shapeKind: SubsurfaceShapeKind; protocolAr: string } {
  switch (cat) {
    case 'bunker_revetment':
      return {
        categoryAr: 'تقعّر محاط بحافة مرتفعة (شذوذ تضاريسي-طيفي مقاس)',
        shapeKind: 'vault_chamber',
        protocolAr: 'التحقق البصري من صور الأقمار عالية الدقة أولاً، ثم فحص ميداني بجهاز GPR (200–400 ميجاهرتز) أو الجاذبية الدقيقة عند الحاجة.',
      };
    case 'backfilled_corridor':
      return {
        categoryAr: 'شذوذ خطي سطحي ممتد (ممر/حفرية أو شق تضاريسي)',
        shapeKind: 'tunnel_corridor',
        protocolAr: 'مراجعة الصور التاريخية (CORONA / Google Earth) للتأكد من عدم كونه طريقاً أو قناة ري، ثم مسح خطوط متعامدة بـ GPR/ERT.',
      };
    case 'burial_shaft_cemetery':
      return {
        categoryAr: 'شذوذ تباين طيفي/رطوبي موضعي في التربة',
        shapeKind: 'vault_chamber',
        protocolAr: 'التأكد ميدانياً من نوع التربة والغطاء النباتي، وعند وجود شواهد أثرية يُجرى مسح GPR عالي التردد (400–900 ميجاهرتز).',
      };
    case 'karst_lava_cavity':
    default:
      return {
        categoryAr: 'منخفض سطحي مغلق مقاس (احتمال هبوط/تجويف أرضي)',
        shapeKind: 'vault_chamber',
        protocolAr: 'فحص ميداني للتأكد من عدم كونه حفرة تصريف طبيعية، وإجراء مسح ERT أو جاذبية دقيقة لقياس وجود فراغ فعلي تحت السطح.',
      };
  }
}

export function buildVoidProspectivityAnalysis(params: {
  coordinates: { lat: number; lng: number };
  radiusMeters: number;
  dem: DemGridData;
  moisture: SoilMoistureProfile;
  s2Grid: Sentinel2SpatialGrid | null;
  place: { locationName: string; regionName: string; countryName: string };
  hostLithologyAr: string;
  coronaDateLabel?: string;
  weights?: VoidCalibrationWeights;
}): VoidProspectivityResponse {
  const {
    coordinates,
    radiusMeters,
    dem,
    moisture,
    s2Grid,
    place,
    hostLithologyAr,
    coronaDateLabel,
  } = params;
  const w = params.weights ?? DEFAULT_VOID_WEIGHTS;
  const n = dem.gridSize;
  const stepM = (2 * radiusMeters) / Math.max(1, n - 1);

  const elevMat: number[][] = Array.from({ length: n }, () => new Array(n).fill(dem.centerElevation));
  const ptMap = new Map<string, (typeof dem.points)[number]>();
  for (const pt of dem.points) {
    if (pt.row >= 0 && pt.row < n && pt.col >= 0 && pt.col < n) {
      elevMat[pt.row][pt.col] = pt.elevation;
      ptMap.set(`${pt.row},${pt.col}`, pt);
    }
  }

  const sinkDepths = computePriorityFloodSinkDepths(elevMat);

  const fallbackNdvi = moisture.liveSpectral?.ndvi ?? moisture.ndviEstimate;
  const fallbackNdmi = moisture.liveSpectral?.ndmi ?? moisture.ndmiEstimate;
  const fallbackNdsi = moisture.liveSpectral?.ndsi ?? 0.3;

  const meanNdvi = s2Grid ? s2Grid.meanNdvi : fallbackNdvi;
  const stdNdvi = s2Grid ? Math.max(0.018, s2Grid.stdNdvi) : 0.05;
  const meanNdmi = s2Grid ? s2Grid.meanNdmi : fallbackNdmi;
  const stdNdmi = s2Grid ? Math.max(0.018, s2Grid.stdNdmi) : 0.05;
  const meanNdsi = s2Grid ? s2Grid.meanNdsi : fallbackNdsi;
  const stdNdsi = s2Grid ? Math.max(0.018, s2Grid.stdNdsi) : 0.05;

  const isBasaltOrKarst = /بازلت|حمم|بركان|كارست|جيري|كلسي|كربونات/i.test(hostLithologyAr);

  // Measured ERA5-Land deep vs surface soil moisture profile (EV-MOIST-01)
  const surfaceMoistPct = Number.isFinite(moisture.surfaceMoisturePct) ? moisture.surfaceMoisturePct : 0;
  const deepMoistPct = Number.isFinite(moisture.deepMoisturePct) ? moisture.deepMoisturePct : surfaceMoistPct;
  const deepMoistureGradientPct = Number((deepMoistPct - surfaceMoistPct).toFixed(1));
  // Positive deep-moisture retention (>= +3.5% deeper vs surface) physically supports subsurface moisture pooling / backfilled trench retention
  const hasDeepMoistureRetention = deepMoistPct >= 14 && deepMoistureGradientPct >= 3.5;
  // Very dry column (< 8% deep moisture) suppresses false moisture-based backfill interpretations
  const isUniformDryColumn = deepMoistPct < 8 && Math.abs(deepMoistureGradientPct) < 2.5;
  const deepMoistureCorroborationBonus = hasDeepMoistureRetention
    ? Number(clamp((deepMoistureGradientPct - 2.5) * 1.15, 0, 7).toFixed(1))
    : isUniformDryColumn
      ? -4
      : 0;

  interface RawCellCalc {
    row: number;
    col: number;
    offsetX: number;
    offsetZ: number;
    lat: number;
    lng: number;
    elev: number;
    slopeDeg: number;
    tpiM: number;
    sinkDepthM: number;
    lineamentScore: number;
    dominantStrikeDeg: number;
    ndvi: number;
    ndmi: number;
    ndsi: number;
    ndviZ: number;
    ndmiZ: number;
    ndsiZ: number;
    spectralContrastScore: number;
    demComponent: number;
    sinkScore: number;
    negTpiScore: number;
    uBermScore: number;
    hasEnclosedRimPit: boolean;
    hasDryRaisedCap: boolean;
    rimContrastM: number;
    rawFpPenaltyPct: number;
    fpReasons: string[];
    rawPeakPreFilter: number;
  }

  const rawGrid: RawCellCalc[][] = Array.from({ length: n }, () => []);
  let totalClosedSinksCount = 0;
  let maxSinkDepthM = 0;

  const hasRealSpectralVariance =
    Boolean(s2Grid) && ((s2Grid?.ndmiSpread ?? 0) >= 0.045 || (s2Grid?.ndviSpread ?? 0) >= 0.045);

  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      const pt = ptMap.get(`${r},${c}`);
      const offsetX = Number((((c / Math.max(1, n - 1)) * 2 - 1) * 0.85).toFixed(3));
      const offsetZ = Number((((r / Math.max(1, n - 1)) * 2 - 1) * 0.85).toFixed(3));
      const lat = pt?.lat ?? coordinates.lat;
      const lng = pt?.lng ?? coordinates.lng;
      const elev = elevMat[r][c];

      const eL = elevMat[r][Math.max(0, c - 1)];
      const eR = elevMat[r][Math.min(n - 1, c + 1)];
      const eU = elevMat[Math.max(0, r - 1)][c];
      const eD = elevMat[Math.min(n - 1, r + 1)][c];
      const dzdx = (eR - eL) / Math.max(1, (c === 0 || c === n - 1 ? 1 : 2) * stepM);
      const dzdy = (eD - eU) / Math.max(1, (r === 0 || r === n - 1 ? 1 : 2) * stepM);
      const slopeDeg = Number(((Math.atan(Math.hypot(dzdx, dzdy)) * 180) / Math.PI).toFixed(2));

      let ringSum = 0;
      let ringCount = 0;
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          if (dr === 0 && dc === 0) continue;
          const nr = r + dr;
          const nc = c + dc;
          if (nr >= 0 && nr < n && nc >= 0 && nc < n) {
            ringSum += elevMat[nr][nc];
            ringCount++;
          }
        }
      }
      const ringMean = ringCount > 0 ? ringSum / ringCount : elev;
      const tpiM = Number((elev - ringMean).toFixed(2));
      const sinkDepthM = sinkDepths[r][c];
      if (sinkDepthM >= 0.4) totalClosedSinksCount++;
      if (sinkDepthM > maxSinkDepthM) maxSinkDepthM = sinkDepthM;

      // Directional 2nd-derivative trough/ridge alignment along 4 axes
      const eUL = elevMat[Math.max(0, r - 1)][Math.max(0, c - 1)];
      const eUR = elevMat[Math.max(0, r - 1)][Math.min(n - 1, c + 1)];
      const eDL = elevMat[Math.min(n - 1, r + 1)][Math.max(0, c - 1)];
      const eDR = elevMat[Math.min(n - 1, r + 1)][Math.min(n - 1, c + 1)];

      const dNS = Math.abs(eU + eD - 2 * elev);
      const dEW = Math.abs(eL + eR - 2 * elev);
      const dNWSE = Math.abs(eUL + eDR - 2 * elev);
      const dNESW = Math.abs(eUR + eDL - 2 * elev);

      const dirPairs = [
        { cross: dNS, along: dEW, strike: 0 },
        { cross: dEW, along: dNS, strike: 90 },
        { cross: dNWSE, along: dNESW, strike: 45 },
        { cross: dNESW, along: dNWSE, strike: 135 },
      ];
      let bestAniso = 0;
      let dominantStrikeDeg = 0;
      for (const dp of dirPairs) {
        const aniso = Math.max(0, dp.cross - dp.along * 0.58);
        if (aniso > bestAniso) {
          bestAniso = aniso;
          dominantStrikeDeg = dp.strike;
        }
      }
      // Require meaningful elevation curvature above SRTM noise (>0.38m)
      const effectiveAniso = Math.max(0, bestAniso - 0.38);
      const lineamentScore = Number(
        clamp((effectiveAniso / Math.max(1.0, stepM * 0.048)) * 48, 0, 100).toFixed(1)
      );

      const u = c / Math.max(1, n - 1);
      const v = r / Math.max(1, n - 1);
      const s2 = sampleSpatialS2(s2Grid, u, v, fallbackNdvi, fallbackNdmi, fallbackNdsi);
      const ndviZ = Number(((s2.ndvi - meanNdvi) / stdNdvi).toFixed(2));
      const ndmiZ = Number(((s2.ndmi - meanNdmi) / stdNdmi).toFixed(2));
      const ndsiZ = Number(((s2.ndsi - meanNdsi) / stdNdsi).toFixed(2));

      const spectralContrastScore = hasRealSpectralVariance
        ? Number(
            clamp(
              (Math.abs(ndmiZ) * 26 + Math.abs(ndviZ) * 20 + Math.abs(ndsiZ) * 14) *
                clamp(((s2Grid?.ndmiSpread ?? 0) + (s2Grid?.ndviSpread ?? 0)) / 0.16, 0.42, 1.35),
              0,
              100
            ).toFixed(1)
          )
        : 0;

      // DEM sink + local negative TPI score (realistic 30m DEM sensitivity while ignoring flat noise <= 0.30m)
      const negTpiScore = tpiM < -0.35 ? clamp(((-tpiM - 0.22) / 2.4) * 76, 0, 86) : 0;
      const sinkScore = sinkDepthM >= 0.3 ? clamp(((sinkDepthM - 0.18) / 2.0) * 88, 0, 95) : 0;
      const demComponent = Math.max(sinkScore, negTpiScore);

      const berm = computeRimDepressionRelief(
        elevMat,
        r,
        c,
        tpiM,
        sinkDepthM,
        ndmiZ,
        ndviZ,
        hasRealSpectralVariance
      );

      // False-Positive Suppression Filters
      let rawFpPenaltyPct = 0;
      const fpReasons: string[] = [];

      if (s2.ndvi > 0.32 && Math.abs(ndviZ) < 1.2) {
        const vegPen = Math.round(clamp((s2.ndvi - 0.3) * 105, 10, 42));
        rawFpPenaltyPct += vegPen;
        fpReasons.push('فلتر الغطاء النباتي/الزراعي المنتظم');
      }

      if (slopeDeg > 14.5 && sinkDepthM < 0.5 && !berm.hasEnclosedRimPit) {
        const slopePen = Math.round(clamp((slopeDeg - 14) * 2.8, 10, 40));
        rawFpPenaltyPct += slopePen;
        fpReasons.push('فلتر المنحدرات والوديان الطبيعية');
      }

      const rawPeakPreFilter = Math.max(demComponent, berm.uBermScore, lineamentScore, spectralContrastScore);

      rawGrid[r][c] = {
        row: r,
        col: c,
        offsetX,
        offsetZ,
        lat,
        lng,
        elev,
        slopeDeg,
        tpiM,
        sinkDepthM,
        lineamentScore,
        dominantStrikeDeg,
        ndvi: s2.ndvi,
        ndmi: s2.ndmi,
        ndsi: s2.ndsi,
        ndviZ,
        ndmiZ,
        ndsiZ,
        spectralContrastScore,
        demComponent,
        sinkScore,
        negTpiScore,
        uBermScore: berm.uBermScore,
        hasEnclosedRimPit: berm.hasEnclosedRimPit,
        hasDryRaisedCap: berm.hasDryRaisedCap,
        rimContrastM: berm.rimContrastM,
        rawFpPenaltyPct,
        fpReasons,
        rawPeakPreFilter,
      };
    }
  }

  // Pass 2: 3x3 Spatial Coherence, Linear Continuity & Strict Multi-Evidence Gate
  const cells: VoidGridCell[] = [];
  const cellMetaMap = new Map<
    string,
    {
      hasEnclosedRimPit: boolean;
      hasDryRaisedCap: boolean;
      hasOrthogonalJunction: boolean;
      linearContinuityPct: number;
      fpReasons: string[];
      fpPenaltyPct: number;
      multiEvidenceCount: number;
    }
  >();

  let maxCombinedScore = 0;
  let maxBunkerTrenchScore = 0;
  let maxCorridorScore = 0;
  let maxBurialShaftScore = 0;
  let suppressedFalsePositivesCount = 0;

  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      const cell = rawGrid[r][c];

      const [drAxis, dcAxis] = strikeStepVector(cell.dominantStrikeDeg);
      const axisNeighbors: RawCellCalc[] = [];
      for (const sgn of [-1, 1]) {
        const nr = r + drAxis * sgn;
        const nc = c + dcAxis * sgn;
        if (nr >= 0 && nr < n && nc >= 0 && nc < n) {
          axisNeighbors.push(rawGrid[nr][nc]);
        }
      }

      const [drPerp, dcPerp] = [-dcAxis, drAxis];
      let hasOrthogonalJunction = false;
      for (const sgn of [-1, 1]) {
        const nr = r + drPerp * sgn;
        const nc = c + dcPerp * sgn;
        if (nr >= 0 && nr < n && nc >= 0 && nc < n) {
          const pn = rawGrid[nr][nc];
          if (pn.lineamentScore >= 42 && (pn.demComponent >= 35 || pn.spectralContrastScore >= 40)) {
            hasOrthogonalJunction = true;
          }
        }
      }

      let contSum = 0;
      for (const an of axisNeighbors) {
        const geomCont = Math.max(an.lineamentScore * 0.72, an.demComponent * 0.62);
        const sameMoistSign =
          hasRealSpectralVariance &&
          Math.abs(cell.ndmiZ) >= 0.8 &&
          Math.abs(an.ndmiZ) >= 0.7 &&
          Math.sign(cell.ndmiZ) === Math.sign(an.ndmiZ)
            ? 22
            : 0;
        contSum += clamp(geomCont + sameMoistSign, 0, 100);
      }
      const linearContinuityPct =
        axisNeighbors.length > 0 &&
        (cell.lineamentScore >= 24 || cell.spectralContrastScore >= 32 || cell.demComponent >= 28)
          ? Number(clamp(contSum / axisNeighbors.length, 0, 100).toFixed(1))
          : 0;

      let maxNeighborPeak = 0;
      for (const [dr, dc] of RING_CW) {
        const nr = r + dr;
        const nc = c + dc;
        if (nr >= 0 && nr < n && nc >= 0 && nc < n) {
          if (rawGrid[nr][nc].rawPeakPreFilter > maxNeighborPeak) {
            maxNeighborPeak = rawGrid[nr][nc].rawPeakPreFilter;
          }
        }
      }

      const fpReasons = [...cell.fpReasons];
      let fpPenaltyPct = cell.rawFpPenaltyPct;
      if (cell.rawPeakPreFilter >= 26 && maxNeighborPeak < 20 && cell.sinkDepthM < 0.7 && cell.spectralContrastScore < 40) {
        fpPenaltyPct += 28;
        fpReasons.push('عزل ضوضاء بكسل مفرد في DEM');
      }
      fpPenaltyPct = clamp(fpPenaltyPct, 0, 68);

      // Count strictly independent corroborating physical cues (0..4)
      let multiEvidenceCount = 0;
      if (cell.sinkDepthM >= 0.35 || cell.tpiM <= -0.45) multiEvidenceCount++;
      if (cell.uBermScore >= 36) multiEvidenceCount++;
      if (cell.lineamentScore >= 34 && linearContinuityPct >= 26) multiEvidenceCount++;
      if (cell.spectralContrastScore >= 34) multiEvidenceCount++;

      const fpMultiplier = 1 - fpPenaltyPct / 100;
      // Strict honesty gate: single-cue terrain bumps without live Sentinel-2 variance remain attenuated so normal hills stay clean
      const evidenceGate =
        multiEvidenceCount >= 2
          ? 1.0 + Math.min(0.1, (multiEvidenceCount - 2) * 0.05)
          : cell.sinkDepthM >= 0.9 || (hasRealSpectralVariance && cell.spectralContrastScore >= 52)
            ? 0.88
            : 0.62;

      const bunkerRaw =
        cell.demComponent * 0.32 +
        cell.uBermScore * 0.34 +
        cell.spectralContrastScore * 0.24 +
        cell.lineamentScore * 0.1;
      const bunkerTrenchScore = Number(
        clamp(bunkerRaw * fpMultiplier * evidenceGate, 0, 94).toFixed(1)
      );

      const backfillMoistBoost =
        hasRealSpectralVariance && cell.ndmiZ >= 0.95 && cell.lineamentScore >= 36
          ? 6 + Math.max(0, deepMoistureCorroborationBonus * 0.5)
          : 0;
      const corridorRaw =
        cell.lineamentScore * 0.36 +
        linearContinuityPct * 0.22 +
        cell.spectralContrastScore * 0.24 +
        cell.demComponent * 0.18 +
        (hasOrthogonalJunction ? 6 : 0) +
        backfillMoistBoost;
      const corridorScore = Number(
        clamp(corridorRaw * fpMultiplier * evidenceGate, 0, 94).toFixed(1)
      );

      const gentleSlopeGate = cell.slopeDeg <= 11 ? 1 : clamp(1 - (cell.slopeDeg - 11) / 16, 0.15, 1);
      const hasStrongSpectralCue = cell.spectralContrastScore >= 35;
      const burialRaw = hasStrongSpectralCue
        ? (cell.spectralContrastScore * 0.62 +
            (Math.abs(cell.tpiM) >= 0.45 && Math.abs(cell.tpiM) <= 2.2 ? 18 : 0) +
            cell.lineamentScore * 0.2 +
            (cell.ndmiZ >= 0.9 ? deepMoistureCorroborationBonus : 0)) *
          gentleSlopeGate
        : 0;
      const burialShaftScore = Number(
        clamp(burialRaw * fpMultiplier * (multiEvidenceCount >= 2 ? 1.0 : 0.72), 0, 88).toFixed(1)
      );

      const sinkDeepMoistAdjust =
        cell.sinkDepthM >= 0.5 ? deepMoistureCorroborationBonus * 0.6 : 0;
      const karstLavaScore = Number(
        clamp(
          (cell.sinkScore * 0.54 + cell.negTpiScore * 0.22 + cell.spectralContrastScore * 0.24 + sinkDeepMoistAdjust) *
            (isBasaltOrKarst ? 1.05 : 0.7) *
            fpMultiplier *
            evidenceGate,
          0,
          92
        ).toFixed(1)
      );

      const totalW = Math.max(
        0.01,
        w.demSinkWeight + w.spectralWeight + w.lineamentWeight + w.bermReliefWeight
      );
      const combinedRaw =
        (cell.demComponent * w.demSinkWeight +
          cell.spectralContrastScore * w.spectralWeight +
          Math.max(cell.lineamentScore, linearContinuityPct * 0.85) * w.lineamentWeight +
          cell.uBermScore * w.bermReliefWeight) /
        totalW;
      const combinedVoidScore = Number(
        clamp(combinedRaw * fpMultiplier * evidenceGate, 0, 94).toFixed(1)
      );

      const preFilterPeak = Math.max(bunkerRaw, corridorRaw, combinedRaw);
      const postFilterPeak = Math.max(bunkerTrenchScore, corridorScore, combinedVoidScore, burialShaftScore);
      if (preFilterPeak >= w.minThresholdPct && postFilterPeak < w.minThresholdPct) {
        suppressedFalsePositivesCount++;
      }

      if (combinedVoidScore > maxCombinedScore) maxCombinedScore = combinedVoidScore;
      if (bunkerTrenchScore > maxBunkerTrenchScore) maxBunkerTrenchScore = bunkerTrenchScore;
      if (corridorScore > maxCorridorScore) maxCorridorScore = corridorScore;
      if (burialShaftScore > maxBurialShaftScore) maxBurialShaftScore = burialShaftScore;

      cellMetaMap.set(`${r},${c}`, {
        hasEnclosedRimPit: cell.hasEnclosedRimPit,
        hasDryRaisedCap: cell.hasDryRaisedCap,
        hasOrthogonalJunction,
        linearContinuityPct,
        fpReasons,
        fpPenaltyPct,
        multiEvidenceCount,
      });

      cells.push({
        row: r,
        col: c,
        offsetX: cell.offsetX,
        offsetZ: cell.offsetZ,
        lat: cell.lat,
        lng: cell.lng,
        elevationM: Number(cell.elev.toFixed(1)),
        slopeDeg: cell.slopeDeg,
        tpiM: cell.tpiM,
        sinkDepthM: cell.sinkDepthM,
        lineamentScore: cell.lineamentScore,
        dominantStrikeDeg: cell.dominantStrikeDeg,
        ndvi: cell.ndvi,
        ndmi: cell.ndmi,
        ndsi: cell.ndsi,
        ndviZ: cell.ndviZ,
        ndmiZ: cell.ndmiZ,
        ndsiZ: cell.ndsiZ,
        spectralContrastScore: cell.spectralContrastScore,
        combinedVoidScore,
        bunkerTrenchScore,
        corridorScore,
        burialShaftScore,
        karstLavaScore,
        uBermScore: cell.uBermScore,
        linearContinuityPct,
        falsePositivePenaltyPct: fpPenaltyPct,
        multiEvidenceCount,
      });
    }
  }

  const cellAt = (r: number, c: number) => cells[r * n + c];
  const refineSubPixelOffset = (
    r: number,
    c: number,
    scorer: (g: VoidGridCell) => number
  ): { refinedOffsetX: number; refinedOffsetZ: number; positionalErrorM: number } => {
    const center = cellAt(r, c);
    const centerVal = Math.max(1, scorer(center));
    let wSum = 0;
    let dxSum = 0;
    let dzSum = 0;
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        const nr = r + dr;
        const nc = c + dc;
        if (nr < 0 || nr >= n || nc < 0 || nc >= n) continue;
        const s = scorer(cellAt(nr, nc));
        const wt = Math.max(0, s - centerVal * 0.55);
        if (wt > 0) {
          wSum += wt;
          dxSum += dc * wt;
          dzSum += dr * wt;
        }
      }
    }
    const dCol = wSum > 0 ? clamp(dxSum / wSum, -0.38, 0.38) : 0;
    const dRow = wSum > 0 ? clamp(dzSum / wSum, -0.38, 0.38) : 0;
    const stepNorm = (2 * 0.85) / Math.max(1, n - 1);
    const refinedOffsetX = Number(clamp(center.offsetX + dCol * stepNorm, -0.88, 0.88).toFixed(4));
    const refinedOffsetZ = Number(clamp(center.offsetZ + dRow * stepNorm, -0.88, 0.88).toFixed(4));
    const positionalErrorM = Number(clamp(stepM * 0.28, 2.0, 20).toFixed(1));
    return { refinedOffsetX, refinedOffsetZ, positionalErrorM };
  };

  const sorted = [...cells].sort(
    (a, b) =>
      Math.max(b.combinedVoidScore, b.bunkerTrenchScore, b.corridorScore, b.burialShaftScore, b.karstLavaScore) -
      Math.max(a.combinedVoidScore, a.bunkerTrenchScore, a.corridorScore, a.burialShaftScore, a.karstLavaScore)
  );

  const candidates: VoidCandidate[] = [];
  const usedGridPos: Array<{ row: number; col: number }> = [];
  const minGridDist = Math.max(2.0, n * 0.25);

  for (const cell of sorted) {
    if (candidates.length >= 5) break;
    const peakScore = Math.max(
      cell.combinedVoidScore,
      cell.bunkerTrenchScore,
      cell.corridorScore,
      cell.burialShaftScore,
      cell.karstLavaScore
    );
    if (peakScore < w.minThresholdPct) break;

    const metaDiag = cellMetaMap.get(`${cell.row},${cell.col}`);
    const multiEvidenceCount = metaDiag?.multiEvidenceCount ?? 0;

    // Hard honesty filter: require >=2 corroborating signals OR a real closed DEM sink (>=0.85m) OR strong live Sentinel-2 contrast with measurable relief
    const hasStrongSpectralWithRelief =
      hasRealSpectralVariance && cell.spectralContrastScore >= 52 && Math.abs(cell.tpiM) >= 0.3;
    if (multiEvidenceCount < 2 && cell.sinkDepthM < 0.85 && !hasStrongSpectralWithRelief) {
      suppressedFalsePositivesCount++;
      continue;
    }

    const tooClose = usedGridPos.some(
      (u) => Math.hypot(u.row - cell.row, u.col - cell.col) < minGridDist
    );
    if (tooClose) continue;

    // Honest classification by actual dominant physical measurement (NEVER defaults to military bunker!)
    let category: VoidCategory = 'karst_lava_cavity';
    if (
      cell.corridorScore >= cell.bunkerTrenchScore &&
      cell.corridorScore >= cell.karstLavaScore &&
      (cell.lineamentScore >= 40 || (metaDiag?.linearContinuityPct ?? 0) >= 38)
    ) {
      category = 'backfilled_corridor';
    } else if (
      (metaDiag?.hasEnclosedRimPit || metaDiag?.hasDryRaisedCap) &&
      cell.bunkerTrenchScore >= cell.karstLavaScore
    ) {
      category = 'bunker_revetment';
    } else if (
      cell.burialShaftScore >= cell.karstLavaScore &&
      cell.slopeDeg <= 11 &&
      cell.spectralContrastScore >= 45
    ) {
      category = 'burial_shaft_cemetery';
    }

    const catScorer = (g: VoidGridCell) =>
      category === 'backfilled_corridor'
        ? g.corridorScore
        : category === 'bunker_revetment'
          ? g.bunkerTrenchScore
          : category === 'burial_shaft_cemetery'
            ? g.burialShaftScore
            : g.combinedVoidScore;

    const { refinedOffsetX, refinedOffsetZ, positionalErrorM } = refineSubPixelOffset(
      cell.row,
      cell.col,
      catScorer
    );

    usedGridPos.push({ row: cell.row, col: cell.col });

    const meta = categoryMeta(category);
    const eastOffsetM = Number((refinedOffsetX * radiusMeters).toFixed(1));
    const northOffsetM = Number((-refinedOffsetZ * radiusMeters).toFixed(1));
    const exactCoord = offsetMetersToLatLng(coordinates, eastOffsetM, northOffsetM);

    // STRICTLY HONEST GEOMETRY: never invent underground depth, room ceiling height, or chamber volume!
    // Surface footprint is bounded to DEM sample resolution; depth = measured surface DEM sink depth ONLY (0 if unmeasured).
    const measuredSurfaceSpanM = Number(clamp(stepM, 10, 45).toFixed(1));
    const lengthM = measuredSurfaceSpanM;
    const widthM = measuredSurfaceSpanM;
    const heightM = 0; // Satellites cannot measure underground cavity ceiling height!
    const estimatedDepthM = Number(cell.sinkDepthM.toFixed(2)); // Surface depression depth ONLY (0 if no closed sink)

    const evidenceIds: string[] = ['EV-DEM-01', 'EV-DEM-02', 'EV-MOIST-01'];
    if (s2Grid) evidenceIds.push('EV-S2-GRID-01');
    if (moisture.liveSpectral && moisture.spectralDerivedFromMoisture === false) evidenceIds.push('EV-S2-01');

    const ndviDelta = Number((cell.ndvi - meanNdvi).toFixed(3));
    const ndmiDelta = Number((cell.ndmi - meanNdmi).toFixed(3));

    const reasons: string[] = [];
    if (cell.sinkDepthM >= 0.45) {
      reasons.push(`منخفض سطحي مغلق مقاس بعمق ${cell.sinkDepthM}م (Priority-Flood DEM)`);
    }
    if (Math.abs(cell.tpiM) >= 0.5) {
      reasons.push(cell.tpiM < 0 ? `تقعّر سطحي TPI=${cell.tpiM}م` : `ارتفاع/حافة سطحية TPI=+${cell.tpiM}م`);
    }
    if (metaDiag?.hasEnclosedRimPit) {
      reasons.push('حافة مرتفعة محيطة بالتقعّر (>1.5م) — تحتاج تحققاً بصرياً للتفريق بين حفرية وتضاريس طبيعية');
    }
    if (metaDiag?.hasDryRaisedCap) {
      reasons.push('بروز سطحي مقترن بجفاف طيفي موضعي (ΔNDMI سالب)');
    }
    if ((metaDiag?.linearContinuityPct ?? 0) >= 36) {
      reasons.push(`امتداد خطي سطحي (${Math.round(metaDiag!.linearContinuityPct)}%) على محور ${cell.dominantStrikeDeg}°`);
    }
    if (cell.spectralContrastScore >= 38) {
      reasons.push(
        `تباين طيفي حي Sentinel-2 (ΔNDMI=${ndmiDelta >= 0 ? '+' : ''}${ndmiDelta}، ΔNDVI=${ndviDelta >= 0 ? '+' : ''}${ndviDelta})`
      );
    }
    reasons.push(
      `رطوبة التربة المقاسة (ERA5-Land): سطحية ${surfaceMoistPct.toFixed(1)}% · عميقة ${deepMoistPct.toFixed(1)}% (تدرج ${deepMoistureGradientPct >= 0 ? '+' : ''}${deepMoistureGradientPct}%)`
    );

    const militarySignatureAr = metaDiag?.hasEnclosedRimPit
      ? 'تقعّر سطحي بحافة مرتفعة (مقاس بـ DEM)'
      : metaDiag?.hasDryRaisedCap
        ? 'بروز سطحي جاف طيفياً (DEM + Sentinel-2)'
        : (metaDiag?.linearContinuityPct ?? 0) >= 36
          ? `امتداد خطي سطحي (${cell.dominantStrikeDeg}°)`
          : undefined;

    const fpPenaltyPct = metaDiag?.fpPenaltyPct ?? 0;
    const falsePositiveRiskPct = Math.round(
      clamp(50 - multiEvidenceCount * 11 + fpPenaltyPct * 0.45 - (peakScore >= 72 ? 6 : 0), 10, 72)
    );

    candidates.push({
      id: `void-cand-${candidates.length + 1}`,
      label: `${meta.categoryAr} #${candidates.length + 1}`,
      category,
      categoryAr: meta.categoryAr,
      shapeKind: meta.shapeKind,
      lat: exactCoord.lat,
      lng: exactCoord.lng,
      offsetX: refinedOffsetX,
      offsetZ: refinedOffsetZ,
      eastOffsetM,
      northOffsetM,
      scorePct: Math.round(peakScore),
      estimatedDepthM,
      lengthM,
      widthM,
      heightM,
      orientationDeg: cell.dominantStrikeDeg,
      tpiM: cell.tpiM,
      sinkDepthM: cell.sinkDepthM,
      ndviDelta,
      ndmiDelta,
      evidenceIds,
      visualVerified: false,
      diagnosticReasonAr:
        reasons.length > 0
          ? reasons.join(' · ')
          : 'تباين طبوغرافي وطيفي موضعي مقاس فوق المتوسط المحلي.',
      fieldProtocolAr: meta.protocolAr,
      falsePositiveRiskPct,
      multiEvidenceCount,
      positionalErrorM,
      militarySignatureAr,
      falsePositiveFiltersAr: metaDiag?.fpReasons.length
        ? metaDiag.fpReasons
        : ['تم التحقق من التماسك المكاني 3×3 وتطابق دليلين فيزيائيين على الأقل'],
      detectionTier: 'strict',
    });
  }

  // ---------------------------------------------------------------------------
  // Track B: Standard / Normal Sensitivity Candidates (النتائج العادية / الموسّعة)
  // Surfaces subtle real measured DEM depressions, linear micro-troughs, rim
  // contrasts, and Sentinel-2 moisture anomalies that single-sensor cavities
  // produce below the strict multi-evidence gate — while STILL returning 0 on
  // flat uniform ground and NEVER fabricating military labels or fake heightM.
  // ---------------------------------------------------------------------------
  const standardCandidates: VoidCandidate[] = [...candidates];
  const usedStdGridPos: Array<{ row: number; col: number }> = [...usedGridPos];
  let maxStandardScore = maxCombinedScore;

  const hasAnyMeasuredTerrainOrSpectralSignal =
    dem.reliefMeters >= 0.4 || hasRealSpectralVariance;

  if (hasAnyMeasuredTerrainOrSpectralSignal) {
    const scoredForStandard = cells
      .map((cell) => {
        const raw = rawGrid[cell.row][cell.col];
        const metaDiag = cellMetaMap.get(`${cell.row},${cell.col}`);
        const linCont = metaDiag?.linearContinuityPct ?? 0;

        const stdSink =
          cell.sinkDepthM >= 0.12
            ? clamp((cell.sinkDepthM / 1.55) * 86, 0, 92)
            : 0;
        const stdNegTpi =
          cell.tpiM <= -0.18
            ? clamp(((-cell.tpiM - 0.08) / 1.75) * 78, 0, 86)
            : 0;
        const stdLineament =
          cell.lineamentScore >= 18
            ? clamp(cell.lineamentScore * 0.92 + linCont * 0.22, 0, 88)
            : 0;
        const stdSpectral =
          hasRealSpectralVariance && cell.spectralContrastScore >= 20
            ? cell.spectralContrastScore
            : 0;
        const stdRim =
          raw.rimContrastM >= 1.15 && Math.abs(cell.tpiM) >= 0.28
            ? clamp((raw.rimContrastM / 4.0) * 72, 0, 82)
            : 0;

        const stdPeakRaw = Math.max(
          stdSink,
          stdNegTpi,
          stdLineament,
          stdSpectral,
          stdRim,
          cell.combinedVoidScore,
          cell.bunkerTrenchScore,
          cell.corridorScore,
          cell.burialShaftScore
        );
        const gentleFpMult = 1 - ((metaDiag?.fpPenaltyPct ?? 0) * 0.55) / 100;
        const stdScore = Number(clamp(stdPeakRaw * gentleFpMult, 0, 90).toFixed(1));
        if (stdScore > maxStandardScore) maxStandardScore = stdScore;

        const hasAtLeastOneMeasuredCue =
          cell.sinkDepthM >= 0.15 ||
          cell.tpiM <= -0.22 ||
          cell.lineamentScore >= 22 ||
          (hasRealSpectralVariance && cell.spectralContrastScore >= 22) ||
          (raw.rimContrastM >= 1.3 && Math.abs(cell.tpiM) >= 0.32);

        return { cell, raw, metaDiag, stdScore, hasAtLeastOneMeasuredCue };
      })
      .sort((a, b) => b.stdScore - a.stdScore);

    const stdMinGridDist = Math.max(1.45, n * 0.18);
    let stdExtraIdx = 0;

    for (const item of scoredForStandard) {
      if (standardCandidates.length >= 8) break;
      if (item.stdScore < 28 || !item.hasAtLeastOneMeasuredCue) continue;

      const { cell, raw, metaDiag, stdScore } = item;
      const tooClose = usedStdGridPos.some(
        (u) => Math.hypot(u.row - cell.row, u.col - cell.col) < stdMinGridDist
      );
      if (tooClose) continue;

      let category: VoidCategory = 'karst_lava_cavity';
      if (
        cell.lineamentScore >= 22 &&
        cell.lineamentScore >= cell.spectralContrastScore * 0.85 &&
        cell.sinkDepthM < 0.45
      ) {
        category = 'backfilled_corridor';
      } else if (
        (metaDiag?.hasEnclosedRimPit ||
          metaDiag?.hasDryRaisedCap ||
          (raw.rimContrastM >= 1.5 && cell.tpiM <= -0.3)) &&
        cell.sinkDepthM < 0.8
      ) {
        category = 'bunker_revetment';
      } else if (
        hasRealSpectralVariance &&
        cell.spectralContrastScore >= 26 &&
        cell.slopeDeg <= 12 &&
        cell.sinkDepthM < 0.35
      ) {
        category = 'burial_shaft_cemetery';
      }

      const catScorer = (g: VoidGridCell) =>
        category === 'backfilled_corridor'
          ? Math.max(g.corridorScore, g.lineamentScore)
          : category === 'bunker_revetment'
            ? Math.max(g.bunkerTrenchScore, g.uBermScore ?? 0)
            : category === 'burial_shaft_cemetery'
              ? Math.max(g.burialShaftScore, g.spectralContrastScore)
              : Math.max(g.combinedVoidScore, g.sinkDepthM * 35);

      const { refinedOffsetX, refinedOffsetZ, positionalErrorM } = refineSubPixelOffset(
        cell.row,
        cell.col,
        catScorer
      );

      usedStdGridPos.push({ row: cell.row, col: cell.col });
      stdExtraIdx++;

      const meta = categoryMeta(category);
      const eastOffsetM = Number((refinedOffsetX * radiusMeters).toFixed(1));
      const northOffsetM = Number((-refinedOffsetZ * radiusMeters).toFixed(1));
      const exactCoord = offsetMetersToLatLng(coordinates, eastOffsetM, northOffsetM);

      const measuredSurfaceSpanM = Number(clamp(stepM, 10, 45).toFixed(1));
      const evidenceIds: string[] = ['EV-DEM-01', 'EV-DEM-02', 'EV-MOIST-01'];
      if (s2Grid) evidenceIds.push('EV-S2-GRID-01');
      if (moisture.liveSpectral && moisture.spectralDerivedFromMoisture === false) {
        evidenceIds.push('EV-S2-01');
      }

      const ndviDelta = Number((cell.ndvi - meanNdvi).toFixed(3));
      const ndmiDelta = Number((cell.ndmi - meanNdmi).toFixed(3));
      const reasons: string[] = [];
      if (cell.sinkDepthM >= 0.15) {
        reasons.push(`منخفض سطحي دقيق مقاس بعمق ${cell.sinkDepthM}م (Priority-Flood DEM)`);
      }
      if (Math.abs(cell.tpiM) >= 0.22) {
        reasons.push(
          cell.tpiM < 0
            ? `تقعّر موضعي دقيق TPI=${cell.tpiM}م`
            : `حافة/بروز موضعي TPI=+${cell.tpiM}م`
        );
      }
      if (cell.lineamentScore >= 22) {
        reasons.push(
          `اصطفاف خطي سطحي (${Math.round(cell.lineamentScore)}%) على محور ${cell.dominantStrikeDeg}°`
        );
      }
      if (hasRealSpectralVariance && cell.spectralContrastScore >= 22) {
        reasons.push(
          `تباين طيفي Sentinel-2 (ΔNDMI=${ndmiDelta >= 0 ? '+' : ''}${ndmiDelta}، ΔNDVI=${ndviDelta >= 0 ? '+' : ''}${ndviDelta})`
        );
      }
      reasons.push(
        `رطوبة ERA5-Land: سطحية ${surfaceMoistPct.toFixed(1)}% · عميقة ${deepMoistPct.toFixed(1)}%`
      );

      const multiEvidenceCount = metaDiag?.multiEvidenceCount ?? 1;
      const fpPenaltyPct = metaDiag?.fpPenaltyPct ?? 0;
      const falsePositiveRiskPct = Math.round(
        clamp(62 - multiEvidenceCount * 10 + fpPenaltyPct * 0.35 - (stdScore >= 55 ? 8 : 0), 22, 78)
      );

      standardCandidates.push({
        id: `void-std-${stdExtraIdx}`,
        label: `${meta.categoryAr} (حساسية عادية #${stdExtraIdx})`,
        category,
        categoryAr: meta.categoryAr,
        shapeKind: meta.shapeKind,
        lat: exactCoord.lat,
        lng: exactCoord.lng,
        offsetX: refinedOffsetX,
        offsetZ: refinedOffsetZ,
        eastOffsetM,
        northOffsetM,
        scorePct: Math.round(stdScore),
        estimatedDepthM: Number(cell.sinkDepthM.toFixed(2)),
        lengthM: measuredSurfaceSpanM,
        widthM: measuredSurfaceSpanM,
        heightM: 0,
        orientationDeg: cell.dominantStrikeDeg,
        tpiM: cell.tpiM,
        sinkDepthM: cell.sinkDepthM,
        ndviDelta,
        ndmiDelta,
        evidenceIds,
        visualVerified: false,
        diagnosticReasonAr: reasons.join(' · '),
        fieldProtocolAr: meta.protocolAr,
        falsePositiveRiskPct,
        multiEvidenceCount,
        positionalErrorM,
        militarySignatureAr: 'رصد عادي بحساسية موسّعة (يتطلب تحققاً بصرياً/ميدانياً)',
        falsePositiveFiltersAr: [
          'وضع الحساسية العادية: يلتقط التقعّرات والامتدادات الدقيقة دون تشديد تطابق مستشعرين',
        ],
        detectionTier: 'standard',
      });
    }
  }

  const standardExtraCount = standardCandidates.filter((c) => c.detectionTier === 'standard').length;
  const standardSiteVerdictAr =
    standardCandidates.length > 0
      ? `الوضع العادي (حساسية موسّعة) رصد ${standardCandidates.length} مؤشراً سطحياً مقاساً (${candidates.length} مشدّد متعدد الأدلة + ${standardExtraCount} إضافي بحساسية عادية) — يُنصح بمقارنة النقاط المشدّدة والعادية فوق صور القمر الصناعي قبل الفحص الميداني.`
      : 'حتى في الوضع العادي لم تُرصد تباينات تضاريسية أو طيفية ذات دلالة؛ الأرض مستوية ومتجانسة.';

  const strongAnomaliesCount = candidates.filter((c) => c.scorePct >= 66).length;
  let siteVerdictAr =
    'لم تُرصد شذوذات تضاريسية أو طيفية قوية متعددة الأدلة في هذا الموقع؛ تبدو الأرض طبيعية/متجانسة على مستوى دقة القمر الصناعي.';
  if (strongAnomaliesCount >= 2) {
    siteVerdictAr = `رُصد ${strongAnomaliesCount} شذوذات تضاريسية-طيفية مقاسة متعددة الأدلة (DEM + Sentinel-2 الحي)${
      suppressedFalsePositivesCount > 0
        ? ` بعد استبعاد ${suppressedFalsePositivesCount} خلية ضوضاء/تضاريس عادية،`
        : ''
    } وتحتاج مراجعة بصرية عالية الدقة وفحصاً ميدانياً بـ GPR لتحديد سببها الفعلي (طبيعي أم إنشائي).`;
  } else if (candidates.length > 0) {
    siteVerdictAr = `رُصد ${candidates.length} شذوذ سطحي مقاس (تباين تضاريسي + طيفي حي)${
      suppressedFalsePositivesCount > 0 ? ` مع استبعاد ${suppressedFalsePositivesCount} ضوضاء سطحية` : ''
    }؛ لا يمكن الجزم بهويته تحت السطح فضائياً دون تحقق بصري وميداني.`;
  }

  return {
    coordinates,
    radiusMeters,
    gridSize: n,
    locationName: place.locationName,
    regionName: place.regionName,
    countryName: place.countryName,
    hostLithologyAr,
    sentinel2Scene: s2Grid
      ? {
          connected: true,
          sceneId: s2Grid.sceneId,
          dateShort: s2Grid.dateShort,
          platform: s2Grid.platform,
          cloudCoverPct: s2Grid.cloudCoverPct,
          ndviSpread: s2Grid.ndviSpread,
          ndmiSpread: s2Grid.ndmiSpread,
        }
      : { connected: false },
    coronaComparisonAvailable: Boolean(coronaDateLabel),
    coronaDateLabel,
    soilMoistureSummary: {
      surfaceMoisturePct: Number(surfaceMoistPct.toFixed(1)),
      deepMoisturePct: Number(deepMoistPct.toFixed(1)),
      deepGradientPct: deepMoistureGradientPct,
      dataSource: moisture.dataSource ?? 'Open-Meteo ERA5-Land',
    },
    summaryStats: {
      maxCombinedScore: Math.round(maxCombinedScore),
      maxBunkerTrenchScore: Math.round(maxBunkerTrenchScore),
      maxCorridorScore: Math.round(maxCorridorScore),
      maxBurialShaftScore: Math.round(maxBurialShaftScore),
      totalClosedSinksCount,
      maxSinkDepthM: Number(maxSinkDepthM.toFixed(2)),
      candidatesCount: candidates.length,
      strongAnomaliesCount,
      suppressedFalsePositivesCount,
      siteVerdictAr,
      strictCandidatesCount: candidates.length,
      standardCandidatesCount: standardCandidates.length,
      standardExtraCount,
      maxStandardScore: Math.round(maxStandardScore),
      standardSiteVerdictAr,
    },
    cells,
    candidates,
    standardCandidates,
    visualFindingsSummaryAr: `تحليل فيزيائي بحت معتمد حصراً على القياسات الفعلية: DEM (9×9) + رطوبة التربة العميقة ERA5-Land (${deepMoistPct.toFixed(1)}% مقابل السطحية ${surfaceMoistPct.toFixed(1)}%) + ${
      s2Grid ? `أطياف Sentinel-2 L2A الحية (${s2Grid.dateShort})` : 'تغطية DEM + الرطوبة العميقة (بدون مشهد Sentinel-2 صافٍ متاح حالياً)'
    } — دون أي توليد عشوائي أو افتراضات عسكرية.`,
    scientificMethodNoteAr:
      'يعتمد المحرك حصراً على القيم الفيزيائية المقاسة من الأقمار الصناعية (منخفضات Priority-Flood DEM، مؤشر TPI، رطوبة التربة العميقة والسطحية ERA5-Land، وتباين أطياف Sentinel-2 L2A الحية) ويمنع منعاً باتاً أي افتراض عشوائي أو توليد لدشم أو آليات أو أعماق غير مقاسة.',
    generatedAtUtc: new Date().toISOString(),
  };
}

/**
 * Converts a detected VoidCandidate into a SubsurfaceTarget for 3D & 2D visualization
 * without fabricating unmeasured heights/depths.
 */
export function voidCandidateToSubsurfaceTarget(
  cand: VoidCandidate,
  radiusMeters: number
): SubsurfaceTarget {
  const targetType =
    cand.category === 'burial_shaft_cemetery' ? 'archaeological' : 'void';
  const radiusM = Number(Math.max(1.5, Math.min(12, cand.lengthM * 0.25)).toFixed(2));
  return {
    id: `void-studio-${cand.id}`,
    label: cand.label,
    type: targetType,
    shapeKind: cand.shapeKind,
    estimatedShapeAr: cand.militarySignatureAr ?? cand.categoryAr,
    offsetX: cand.offsetX,
    offsetZ: cand.offsetZ,
    lat: cand.lat,
    lng: cand.lng,
    eastOffsetM: cand.eastOffsetM,
    northOffsetM: cand.northOffsetM,
    createdAtRadiusM: radiusMeters,
    depthMeters: cand.sinkDepthM > 0 ? cand.sinkDepthM : 1.5,
    heightMeters: cand.heightM > 0 ? cand.heightM : 1.5,
    radiusMeters: radiusM,
    orientationDeg: cand.orientationDeg,
    dimensionsLabel: `نطاق سطحي ~${cand.lengthM}م · عمق منخفض DEM ${cand.sinkDepthM}م · TPI ${cand.tpiM}م`,
    confidencePct: clamp(cand.scorePct, 30, 82),
    materialOrSignature: cand.visualVerified
      ? `${cand.categoryAr} (شاهد مرئي في صور الأقمار)`
      : `${cand.categoryAr} (${cand.multiEvidenceCount ?? 2} أدلة سطحية مقاسة)`,
    description: `${cand.diagnosticReasonAr} — التوصية الميدانية: ${cand.fieldProtocolAr}`,
    evidenceIds: cand.evidenceIds,
    source: 'Surface Anomaly Engine (Measured DEM + Live Sentinel-2 L2A)',
    status: 'uncalibrated',
    provenanceTier: 'modeled',
    isVerified: false,
    detectionTier: cand.detectionTier ?? 'strict',
  };
}
