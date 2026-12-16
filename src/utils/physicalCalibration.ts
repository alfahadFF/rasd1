import { bilinearSampleDemAtLatLng, offsetMetersToLatLng } from './geodesy';
import type {
  DemGridData,
  GeoCoordinates,
  SiteAnalysisReport,
  SoilMoistureProfile,
  SubsurfaceTarget,
} from '../types/geo';

export interface MeasuredPhysicalFilterConfig {
  strictMeasuredOnly: boolean;
  hideUncorroboratedEstimates: boolean;
  minDemSinkM: number;
  minAbsTpiM: number;
  minDeepMoisturePct: number;
  maxNdviBareRock: number;
  requireLiveSentinel2: boolean;
  minMeasuredChecks: 1 | 2 | 3;
}

export const DEFAULT_MEASURED_PHYSICAL_FILTER: MeasuredPhysicalFilterConfig = {
  strictMeasuredOnly: false,
  hideUncorroboratedEstimates: true,
  minDemSinkM: 0.35,
  minAbsTpiM: 0.45,
  minDeepMoisturePct: 0,
  maxNdviBareRock: 0.4,
  requireLiveSentinel2: false,
  minMeasuredChecks: 2,
};

export type TargetPhysicalStatus =
  | 'measured_corroborated'
  | 'single_sensor_weak'
  | 'uncorroborated_estimate';

export interface PhysicalCrossSectionSample {
  index: number;
  offsetM: number;
  elevationM: number;
  sinkDepthM: number;
  tpiM: number;
  slopeDeg: number;
  twiIndex: number;
  expectedDeepMoisturePct: number;
  measuredDeepMoisturePct: number;
  residualPct: number;
}

export interface TargetPhysicalAudit {
  targetId: string;
  label: string;
  type: SubsurfaceTarget['type'];
  lat: number;
  lng: number;
  demElevationM: number;
  demSinkM: number;
  demTpiM: number;
  demSlopeDeg: number;
  demMeasuredPass: boolean;
  deepMoisturePct: number;
  surfaceMoisturePct: number;
  deepGradientPct: number;
  deepMoistureMeasuredPass: boolean;
  liveSentinel2Connected: boolean;
  liveNdvi: number | null;
  liveNdmi: number | null;
  sentinel2MeasuredPass: boolean;
  passedChecksCount: number;
  status: TargetPhysicalStatus;
  statusLabelAr: string;
  rejectedByFilter: boolean;
  reasonsAr: string[];
}

export interface DeepMoistureDemCalibrationSummary {
  // 1. ERA5-Land Measured Moisture Profile
  surfaceMoisturePct: number;
  deepMoisturePct: number;
  deepGradientPct: number;
  retentionRatio: number;
  moistureLayers: {
    depthLabel: string;
    depthCm: number;
    moisturePct: number;
    temperatureC: number;
  }[];
  moistureDataSource: string;

  // 2. Measured DEM 9x9 Metrics
  demMinElevationM: number;
  demMaxElevationM: number;
  demCenterElevationM: number;
  demReliefM: number;
  demAverageSlopeDeg: number;
  demClosedSinksCount: number;
  demMaxSinkDepthM: number;
  demMinTpiM: number;
  demMaxTpiM: number;
  demMeanTwi: number;

  // 3. Live Sentinel-2 L2A Spectral Status
  liveSentinel2Connected: boolean;
  sentinel2DateShort: string | null;
  sentinel2Platform: string | null;
  sentinel2CloudCoverPct: number | null;
  measuredNdvi: number | null;
  measuredNdmi: number | null;
  measuredNdsi: number | null;
  clayMineralRatio: number | null;
  ironOxideRatio: number | null;

  // 4. Deep Moisture × DEM Physical Consistency
  expectedMoistureFromDemPct: number;
  moistureDemResidualPct: number;
  hydraulicConsistencyStatus: 'consistent' | 'anomalous_wet_retention' | 'anomalous_dry_cap';
  hydraulicConsistencyLabelAr: string;
  hydraulicConsistencyDetailAr: string;
  crossSectionEW: PhysicalCrossSectionSample[];

  // 5. Anti-Hallucination & Target Audit Verdict
  totalInputTargets: number;
  corroboratedTargetsCount: number;
  weakTargetsCount: number;
  uncorroboratedTargetsCount: number;
  passedFilterCount: number;
  filteredOutCount: number;
  physicalIntegrityScorePct: number;
  siteIntegrityStatus:
    | 'clean_verified_anomalies'
    | 'clean_uniform_ground'
    | 'filtered_uncorroborated_estimates';
  siteIntegrityVerdictAr: string;
  targetAudits: TargetPhysicalAudit[];
}

const HALLUCINATED_LABEL_RE =
  /(?:دشمة\s*عسكرية|مربض\s*آليات|ساتر\s*U\s*عسكري|ملجأ\s*عسكري|مقبرة\s*عثمانية\s*مؤكدة)/i;

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function buildDemElevationMatrix(dem: DemGridData): {
  n: number;
  elev: number[][];
  sinks: number[][];
  tpi: number[][];
  slope: number[][];
  twi: number[][];
  stepM: number;
} {
  const n = Math.max(3, dem.gridSize || 9);
  const elev: number[][] = Array.from({ length: n }, () =>
    Array(n).fill(dem.centerElevation || 0)
  );

  for (const pt of dem.points ?? []) {
    if (pt.row >= 0 && pt.row < n && pt.col >= 0 && pt.col < n && Number.isFinite(pt.elevation)) {
      elev[pt.row][pt.col] = pt.elevation;
    }
  }

  const stepM = Math.max(5, (dem.radiusMeters * 2) / Math.max(1, n - 1));

  // Priority-Flood exact closed depression depth calculation (Barnes et al. 2014)
  const filled: number[][] = Array.from({ length: n }, () => Array(n).fill(Infinity));
  const visited: boolean[][] = Array.from({ length: n }, () => Array(n).fill(false));
  const pq: { r: number; c: number; z: number }[] = [];

  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (r === 0 || r === n - 1 || c === 0 || c === n - 1) {
        filled[r][c] = elev[r][c];
        visited[r][c] = true;
        pq.push({ r, c, z: elev[r][c] });
      }
    }
  }

  const dirs = [
    [-1, -1],
    [-1, 0],
    [-1, 1],
    [0, -1],
    [0, 1],
    [1, -1],
    [1, 0],
    [1, 1],
  ];

  while (pq.length > 0) {
    let minIdx = 0;
    for (let i = 1; i < pq.length; i++) {
      if (pq[i].z < pq[minIdx].z) minIdx = i;
    }
    const cur = pq.splice(minIdx, 1)[0];
    for (const [dr, dc] of dirs) {
      const nr = cur.r + dr;
      const nc = cur.c + dc;
      if (nr < 0 || nr >= n || nc < 0 || nc >= n || visited[nr][nc]) continue;
      visited[nr][nc] = true;
      const nz = Math.max(elev[nr][nc], cur.z);
      filled[nr][nc] = nz;
      pq.push({ r: nr, c: nc, z: nz });
    }
  }

  const sinks: number[][] = Array.from({ length: n }, (_, r) =>
    Array.from({ length: n }, (_, c) => Number(Math.max(0, filled[r][c] - elev[r][c]).toFixed(2)))
  );

  // Local TPI, Horn slope, and D8 flow accumulation -> TWI
  const tpi: number[][] = Array.from({ length: n }, () => Array(n).fill(0));
  const slope: number[][] = Array.from({ length: n }, () => Array(n).fill(0));
  const flowAcc: number[][] = Array.from({ length: n }, () => Array(n).fill(1));
  const downTarget: ({ r: number; c: number } | null)[][] = Array.from({ length: n }, () =>
    Array(n).fill(null)
  );

  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      let sumN = 0;
      let cntN = 0;
      let bestDrop = 0;
      let bestDir: { r: number; c: number } | null = null;

      for (const [dr, dc] of dirs) {
        const nr = r + dr;
        const nc = c + dc;
        if (nr < 0 || nr >= n || nc < 0 || nc >= n) continue;
        sumN += elev[nr][nc];
        cntN++;
        const dist = dr !== 0 && dc !== 0 ? stepM * Math.SQRT2 : stepM;
        const drop = (elev[r][c] - elev[nr][nc]) / dist;
        if (drop > bestDrop) {
          bestDrop = drop;
          bestDir = { r: nr, c: nc };
        }
      }

      tpi[r][c] = cntN > 0 ? Number((elev[r][c] - sumN / cntN).toFixed(2)) : 0;
      downTarget[r][c] = bestDir;

      const zL = elev[r][Math.max(0, c - 1)];
      const zR = elev[r][Math.min(n - 1, c + 1)];
      const zU = elev[Math.max(0, r - 1)][c];
      const zD = elev[Math.min(n - 1, r + 1)][c];
      const dzdx = (zR - zL) / (2 * stepM);
      const dzdy = (zD - zU) / (2 * stepM);
      slope[r][c] = Number(((Math.atan(Math.hypot(dzdx, dzdy)) * 180) / Math.PI).toFixed(2));
    }
  }

  // Sort cells high -> low to accumulate D8 flow cleanly
  const ordered: { r: number; c: number; z: number }[] = [];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      ordered.push({ r, c, z: elev[r][c] });
    }
  }
  ordered.sort((a, b) => b.z - a.z);
  for (const cell of ordered) {
    const dt = downTarget[cell.r][cell.c];
    if (dt) {
      flowAcc[dt.r][dt.c] += flowAcc[cell.r][cell.c];
    }
  }

  const twi: number[][] = Array.from({ length: n }, (_, r) =>
    Array.from({ length: n }, (_, c) => {
      const tanSlope = Math.max(0.015, Math.tan((slope[r][c] * Math.PI) / 180));
      const specificArea = flowAcc[r][c] * stepM;
      return Number(clamp(Math.log(specificArea / tanSlope), 1, 14).toFixed(2));
    })
  );

  return { n, elev, sinks, tpi, slope, twi, stepM };
}

function resolveTargetLatLng(
  target: SubsurfaceTarget,
  center: GeoCoordinates,
  radiusMeters: number
): GeoCoordinates {
  if (
    typeof target.lat === 'number' &&
    Number.isFinite(target.lat) &&
    typeof target.lng === 'number' &&
    Number.isFinite(target.lng)
  ) {
    return { lat: target.lat, lng: target.lng };
  }
  const baseR = target.createdAtRadiusM ?? radiusMeters;
  return offsetMetersToLatLng(center, target.offsetX * baseR, target.offsetZ * baseR);
}

/**
 * Pure deterministic physical calibration comparing ERA5-Land Deep Soil Moisture
 * against measured DEM 9×9 topography and live Copernicus Sentinel-2 L2A bands.
 * Audits every candidate target to guarantee zero fabricated/uncorroborated estimates pass.
 */
export function runPhysicalCalibrationAudit(params: {
  dem: DemGridData;
  moisture: SoilMoistureProfile;
  center: GeoCoordinates;
  radiusMeters: number;
  targets: SubsurfaceTarget[];
  filter?: Partial<MeasuredPhysicalFilterConfig>;
}): DeepMoistureDemCalibrationSummary {
  const { dem, moisture, center, radiusMeters, targets } = params;
  const cfg: MeasuredPhysicalFilterConfig = {
    ...DEFAULT_MEASURED_PHYSICAL_FILTER,
    ...(params.filter ?? {}),
  };

  const surfaceMoisturePct = Number((moisture.surfaceMoisturePct ?? 0).toFixed(1));
  const deepMoisturePct = Number((moisture.deepMoisturePct ?? 0).toFixed(1));
  const deepGradientPct = Number((deepMoisturePct - surfaceMoisturePct).toFixed(1));
  const retentionRatio = Number((deepMoisturePct / Math.max(1, surfaceMoisturePct)).toFixed(2));

  const matrix = buildDemElevationMatrix(dem);
  const { n, elev, sinks, tpi, slope, twi, stepM } = matrix;

  let demClosedSinksCount = 0;
  let demMaxSinkDepthM = 0;
  let demMinTpiM = Infinity;
  let demMaxTpiM = -Infinity;
  let sumTwi = 0;
  let cellCount = 0;

  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (sinks[r][c] >= 0.35) demClosedSinksCount++;
      if (sinks[r][c] > demMaxSinkDepthM) demMaxSinkDepthM = sinks[r][c];
      if (tpi[r][c] < demMinTpiM) demMinTpiM = tpi[r][c];
      if (tpi[r][c] > demMaxTpiM) demMaxTpiM = tpi[r][c];
      sumTwi += twi[r][c];
      cellCount++;
    }
  }

  if (!Number.isFinite(demMinTpiM)) demMinTpiM = 0;
  if (!Number.isFinite(demMaxTpiM)) demMaxTpiM = 0;
  const demMeanTwi = Number((sumTwi / Math.max(1, cellCount)).toFixed(2));

  // Live Sentinel-2 L2A strict verification (never mistake moisture proxy for live Sentinel-2!)
  const liveSpectral =
    moisture.liveSpectral && moisture.spectralDerivedFromMoisture === false
      ? moisture.liveSpectral
      : null;
  const liveSentinel2Connected = Boolean(liveSpectral);

  // Physical Deep Moisture × DEM hydraulic equilibrium comparison:
  // On sloped/steep terrain (low TWI), deep moisture tends to drain faster relative to surface;
  // in closed sinks/low-slope convergence zones (high TWI), deep soil retains higher moisture.
  const twiDelta = demMeanTwi - 6.5;
  const sinkRetentionBoost = clamp(demMaxSinkDepthM * 2.4, 0, 7.5);
  const slopeDrainageDrop = clamp((dem.averageSlopeDeg - 4) * 0.45, 0, 6.0);
  const expectedMoistureFromDemPct = Number(
    clamp(
      surfaceMoisturePct + 2.5 + twiDelta * 1.15 + sinkRetentionBoost - slopeDrainageDrop,
      2,
      78
    ).toFixed(1)
  );
  const moistureDemResidualPct = Number(
    (deepMoisturePct - expectedMoistureFromDemPct).toFixed(1)
  );

  let hydraulicConsistencyStatus: DeepMoistureDemCalibrationSummary['hydraulicConsistencyStatus'] =
    'consistent';
  let hydraulicConsistencyLabelAr = 'تطابق فيزيائي طبيعي بين الرطوبة العميقة وطبوغرافية DEM';
  let hydraulicConsistencyDetailAr = `الرطوبة العميقة المقاسة (${deepMoisturePct}%) متسقة ضمن الهامش الطبيعي (±${Math.abs(moistureDemResidualPct)}%) مع التوازن الهيدرولوجي للتضاريس (TWI=${demMeanTwi}، أقصى منخفض مغلق ${demMaxSinkDepthM}م).`;

  if (moistureDemResidualPct >= 6.5) {
    hydraulicConsistencyStatus = 'anomalous_wet_retention';
    hydraulicConsistencyLabelAr = 'احتباس رطوبة عميقة أعلى من المتوقع طبوغرافياً';
    hydraulicConsistencyDetailAr = `الرطوبة العميقة المقاسة (${deepMoisturePct}%) تفوق التوازن الطبوغرافي المتوقع (${expectedMoistureFromDemPct}%) بفارق +${moistureDemResidualPct}% — قد يشير إلى نطاق ردم مسامي، طبقة طينية حافظة للمياه، أو مصيدة تصريف موضعية.`;
  } else if (moistureDemResidualPct <= -6.5) {
    hydraulicConsistencyStatus = 'anomalous_dry_cap';
    hydraulicConsistencyLabelAr = 'جفاف عميق/تصريف أسرع من المتوقع طبوغرافياً';
    hydraulicConsistencyDetailAr = `الرطوبة العميقة المقاسة (${deepMoisturePct}%) أقل من التوازن الطبوغرافي المتوقع (${expectedMoistureFromDemPct}%) بفارق ${moistureDemResidualPct}% — قد يعكس صخراً عالي النفاذية/التشقق أو غطاءً جافاً سريع التصريف.`;
  }

  // East-West central DEM × Deep Moisture calibration profile across the 9×9 grid
  const midRow = Math.floor(n / 2);
  const crossSectionEW: PhysicalCrossSectionSample[] = [];
  for (let c = 0; c < n; c++) {
    const offsetM = Number(((c - Math.floor(n / 2)) * stepM).toFixed(1));
    const cellExpected = Number(
      clamp(
        surfaceMoisturePct +
          2.2 +
          (twi[midRow][c] - 6.5) * 1.35 +
          clamp(sinks[midRow][c] * 2.8, 0, 8) -
          clamp((slope[midRow][c] - 4) * 0.45, 0, 6),
        2,
        78
      ).toFixed(1)
    );
    crossSectionEW.push({
      index: c,
      offsetM,
      elevationM: Number(elev[midRow][c].toFixed(2)),
      sinkDepthM: sinks[midRow][c],
      tpiM: tpi[midRow][c],
      slopeDeg: slope[midRow][c],
      twiIndex: twi[midRow][c],
      expectedDeepMoisturePct: cellExpected,
      measuredDeepMoisturePct: deepMoisturePct,
      residualPct: Number((deepMoisturePct - cellExpected).toFixed(1)),
    });
  }

  // Audit every target strictly against measured DEM + Deep Moisture + Live Sentinel-2
  const targetAudits: TargetPhysicalAudit[] = targets.map((target) => {
    const coord = resolveTargetLatLng(target, center, radiusMeters);
    const demElevationM = Number(
      bilinearSampleDemAtLatLng(dem, coord.lat, coord.lng, center).toFixed(2)
    );

    // Locate closest 9x9 DEM cell to sample exact Priority-Flood sink, TPI, slope
    let bestR = midRow;
    let bestC = Math.floor(n / 2);
    let bestD = Infinity;
    for (const pt of dem.points ?? []) {
      const d = (pt.lat - coord.lat) ** 2 + (pt.lng - coord.lng) ** 2;
      if (d < bestD && pt.row >= 0 && pt.row < n && pt.col >= 0 && pt.col < n) {
        bestD = d;
        bestR = pt.row;
        bestC = pt.col;
      }
    }

    const demSinkM = sinks[bestR]?.[bestC] ?? 0;
    const demTpiM = tpi[bestR]?.[bestC] ?? 0;
    const demSlopeDeg = slope[bestR]?.[bestC] ?? dem.averageSlopeDeg;

    const reasonsAr: string[] = [];
    const hasHallucinatedText = HALLUCINATED_LABEL_RE.test(
      `${target.label} ${target.materialOrSignature ?? ''}`
    );
    if (hasHallucinatedText) {
      reasonsAr.push('رُفض تلقائياً لاحتوائه تصنيفاً افتراضياً غير قابل للإثبات فضائياً');
    }

    // Check 1: Strictly Measured DEM check above noise floor
    let demMeasuredPass = false;
    if (target.type === 'void' || target.type === 'groundwater') {
      demMeasuredPass = demSinkM >= cfg.minDemSinkM || demTpiM <= -cfg.minAbsTpiM;
    } else if (target.type === 'archaeological' || target.type === 'non_metallic') {
      demMeasuredPass = demSinkM >= cfg.minDemSinkM || Math.abs(demTpiM) >= cfg.minAbsTpiM;
    } else {
      // metallic / mineral_vein: require genuine local structural relief, never flat terrain
      demMeasuredPass =
        dem.reliefMeters >= 2.5 &&
        (Math.abs(demTpiM) >= cfg.minAbsTpiM ||
          demSinkM >= cfg.minDemSinkM ||
          demSlopeDeg >= 3.5);
    }

    if (demMeasuredPass) {
      reasonsAr.push(
        demSinkM >= cfg.minDemSinkM
          ? `DEM مقاس: منخفض مغلق ${demSinkM}م (TPI ${demTpiM}م)`
          : `DEM مقاس: تباين تضاريسي موضعي TPI=${demTpiM >= 0 ? '+' : ''}${demTpiM}م (ميل ${demSlopeDeg}°)`
      );
    } else {
      reasonsAr.push(
        `لا يوجد شذوذ DEM كافٍ عند الإحداثي (منخفض ${demSinkM}م، TPI ${demTpiM}م أقل من العتبة)`
      );
    }

    // Check 2: Strictly Measured ERA5-Land Deep Soil Moisture physical consistency
    let deepMoistureMeasuredPass = false;
    const meetsDeepMin = deepMoisturePct >= cfg.minDeepMoisturePct;
    if (meetsDeepMin) {
      if (target.type === 'groundwater') {
        deepMoistureMeasuredPass = deepMoisturePct >= 18 && deepGradientPct >= 2.0;
      } else if (target.type === 'void' || target.type === 'archaeological') {
        // Requires either a genuine vertical moisture contrast (|ΔM| >= 2.5%) OR hydraulic residual OR real DEM anomaly with measurable deep moisture retention
        deepMoistureMeasuredPass =
          Math.abs(deepGradientPct) >= 2.5 ||
          Math.abs(moistureDemResidualPct) >= 4.0 ||
          (demMeasuredPass && surfaceMoisturePct <= 28 && deepGradientPct >= 0.5 && deepMoisturePct >= 12);
      } else {
        // mineral_vein / metallic: dry enough surface so SWIR isn't saturated, AND real structural or spectral signal
        deepMoistureMeasuredPass =
          surfaceMoisturePct <= 32 &&
          (demMeasuredPass ||
            (liveSentinel2Connected &&
              (liveSpectral!.clayMineralRatio >= 1.14 || liveSpectral!.ironOxideRatio >= 1.55)));
      }
    }

    if (deepMoistureMeasuredPass) {
      reasonsAr.push(
        `رطوبة عميقة ERA5-Land مقاسة: ${deepMoisturePct}% (السطحية ${surfaceMoisturePct}%، تدرج ${deepGradientPct >= 0 ? '+' : ''}${deepGradientPct}%)`
      );
    } else {
      reasonsAr.push(
        `قراءة الرطوبة العميقة (${deepMoisturePct}% · تدرج ${deepGradientPct >= 0 ? '+' : ''}${deepGradientPct}%) لا تؤكد هذا التقدير`
      );
    }

    // Check 3: Strictly Measured Live Copernicus Sentinel-2 L2A bands (NEVER moisture proxy!)
    let sentinel2MeasuredPass = false;
    if (liveSpectral) {
      const bareEnough = liveSpectral.ndvi <= cfg.maxNdviBareRock;
      if (bareEnough) {
        if (target.type === 'metallic' || target.type === 'mineral_vein') {
          sentinel2MeasuredPass =
            liveSpectral.clayMineralRatio >= 1.14 || liveSpectral.ironOxideRatio >= 1.55;
        } else {
          sentinel2MeasuredPass =
            Math.abs(liveSpectral.ndmi) >= 0.04 || liveSpectral.ndsi >= 0.1;
        }
      }
      if (sentinel2MeasuredPass) {
        reasonsAr.push(
          `طيف Sentinel-2 الحي (${liveSpectral.dateShort}): NDVI=${liveSpectral.ndvi.toFixed(2)} · NDMI=${liveSpectral.ndmi.toFixed(2)}`
        );
      } else if (!bareEnough) {
        reasonsAr.push(
          `تغطية نباتية/زراعية عالية (NDVI=${liveSpectral.ndvi.toFixed(2)} > ${cfg.maxNdviBareRock}) تحجب القياس الطيفي`
        );
      } else {
        reasonsAr.push(
          `طيف Sentinel-2 الحي متجانس دون تباين معدني/رطوبي دال (NDMI=${liveSpectral.ndmi.toFixed(2)})`
        );
      }
    } else {
      reasonsAr.push('طيف Sentinel-2 الحي غير متصل حالياً (تم استبعاد التقدير البديل غير الطيفي)');
    }

    const passedChecksCount =
      (demMeasuredPass ? 1 : 0) +
      (deepMoistureMeasuredPass ? 1 : 0) +
      (sentinel2MeasuredPass ? 1 : 0);

    let status: TargetPhysicalStatus = 'uncorroborated_estimate';
    let statusLabelAr = 'تقدير غير مدعوم بقياس فيزيائي (مُستبعد)';
    if (!hasHallucinatedText) {
      const meetsLiveS2 = !cfg.requireLiveSentinel2 || sentinel2MeasuredPass;
      if (passedChecksCount >= cfg.minMeasuredChecks && meetsLiveS2) {
        status = 'measured_corroborated';
        statusLabelAr = `مؤيّد بقياسات الأقمار (${passedChecksCount}/3)`;
      } else if (passedChecksCount >= 1 && meetsLiveS2) {
        status = 'single_sensor_weak';
        statusLabelAr = `دليل فيزيائي مفرد فقط (${passedChecksCount}/3 — يحتاج تحققاً)`;
      }
    }

    const rejectedByFilter =
      hasHallucinatedText ||
      (cfg.requireLiveSentinel2 && !sentinel2MeasuredPass) ||
      (cfg.strictMeasuredOnly && status !== 'measured_corroborated') ||
      (cfg.hideUncorroboratedEstimates && status === 'uncorroborated_estimate');

    return {
      targetId: target.id,
      label: target.label,
      type: target.type,
      lat: Number(coord.lat.toFixed(6)),
      lng: Number(coord.lng.toFixed(6)),
      demElevationM,
      demSinkM,
      demTpiM,
      demSlopeDeg,
      demMeasuredPass,
      deepMoisturePct,
      surfaceMoisturePct,
      deepGradientPct,
      deepMoistureMeasuredPass,
      liveSentinel2Connected,
      liveNdvi: liveSpectral ? liveSpectral.ndvi : null,
      liveNdmi: liveSpectral ? liveSpectral.ndmi : null,
      sentinel2MeasuredPass,
      passedChecksCount,
      status,
      statusLabelAr,
      rejectedByFilter,
      reasonsAr,
    };
  });

  const corroboratedTargetsCount = targetAudits.filter(
    (a) => a.status === 'measured_corroborated'
  ).length;
  const weakTargetsCount = targetAudits.filter((a) => a.status === 'single_sensor_weak').length;
  const uncorroboratedTargetsCount = targetAudits.filter(
    (a) => a.status === 'uncorroborated_estimate'
  ).length;
  const passedFilterCount = targetAudits.filter((a) => !a.rejectedByFilter).length;
  const filteredOutCount = targetAudits.length - passedFilterCount;

  // Physical integrity score (0..100): reflects real sensor coverage + absence of uncorroborated noise
  const sensorCoveragePts =
    (dem.points.length >= 9 ? 35 : 15) +
    (moisture.layers && moisture.layers.length >= 2 ? 35 : 20) +
    (liveSentinel2Connected ? 30 : 12);
  const hallucinationPenalty =
    targets.length > 0 ? Math.round((uncorroboratedTargetsCount / targets.length) * 35) : 0;
  const physicalIntegrityScorePct = clamp(sensorCoveragePts - hallucinationPenalty, 25, 100);

  let siteIntegrityStatus: DeepMoistureDemCalibrationSummary['siteIntegrityStatus'] =
    'clean_uniform_ground';
  let siteIntegrityVerdictAr =
    'الموقع متجانس فيزيائياً وخالٍ تماماً من التقديرات الوهمية؛ لا توجد شذوذات DEM أو رطوبة عميقة غير طبيعية تتجاوز هامش الضوضاء الفضائية.';

  if (filteredOutCount > 0 && corroboratedTargetsCount === 0) {
    siteIntegrityStatus = 'filtered_uncorroborated_estimates';
    siteIntegrityVerdictAr = `تم اكتشاف واستبعاد ${filteredOutCount} تقدير/تقديرات غير مدعومة بقراءات DEM أو الرطوبة العميقة المقاسة؛ الموقع خالٍ من الشواهد الفيزيائية المؤكدة على مستوى دقة القمر الصناعي.`;
  } else if (corroboratedTargetsCount > 0) {
    siteIntegrityStatus = 'clean_verified_anomalies';
    siteIntegrityVerdictAr = `اجتاز ${corroboratedTargetsCount} شذوذ/شذوذات المعايرة الفيزيائية الصارمة (تطابق DEM + الرطوبة العميقة${
      liveSentinel2Connected ? ' + Sentinel-2 الحي' : ''
    })${
      filteredOutCount > 0 ? ` بعد استبعاد ${filteredOutCount} تقدير غير مؤيّد قياسياً` : ''
    }.`;
  }

  return {
    surfaceMoisturePct,
    deepMoisturePct,
    deepGradientPct,
    retentionRatio,
    moistureLayers: moisture.layers ?? [],
    moistureDataSource: moisture.dataSource ?? 'Open-Meteo ERA5-Land Soil Moisture',
    demMinElevationM: Number(dem.minElevation.toFixed(1)),
    demMaxElevationM: Number(dem.maxElevation.toFixed(1)),
    demCenterElevationM: Number(dem.centerElevation.toFixed(1)),
    demReliefM: Number(dem.reliefMeters.toFixed(1)),
    demAverageSlopeDeg: Number(dem.averageSlopeDeg.toFixed(1)),
    demClosedSinksCount,
    demMaxSinkDepthM: Number(demMaxSinkDepthM.toFixed(2)),
    demMinTpiM: Number(demMinTpiM.toFixed(2)),
    demMaxTpiM: Number(demMaxTpiM.toFixed(2)),
    demMeanTwi,
    liveSentinel2Connected,
    sentinel2DateShort: liveSpectral?.dateShort ?? null,
    sentinel2Platform: liveSpectral?.platform ?? null,
    sentinel2CloudCoverPct: liveSpectral ? Number(liveSpectral.cloudCoverPct.toFixed(1)) : null,
    measuredNdvi: liveSpectral ? Number(liveSpectral.ndvi.toFixed(3)) : null,
    measuredNdmi: liveSpectral ? Number(liveSpectral.ndmi.toFixed(3)) : null,
    measuredNdsi: liveSpectral ? Number(liveSpectral.ndsi.toFixed(3)) : null,
    clayMineralRatio: liveSpectral ? Number(liveSpectral.clayMineralRatio.toFixed(2)) : null,
    ironOxideRatio: liveSpectral ? Number(liveSpectral.ironOxideRatio.toFixed(2)) : null,
    expectedMoistureFromDemPct,
    moistureDemResidualPct,
    hydraulicConsistencyStatus,
    hydraulicConsistencyLabelAr,
    hydraulicConsistencyDetailAr,
    crossSectionEW,
    totalInputTargets: targets.length,
    corroboratedTargetsCount,
    weakTargetsCount,
    uncorroboratedTargetsCount,
    passedFilterCount,
    filteredOutCount,
    physicalIntegrityScorePct,
    siteIntegrityStatus,
    siteIntegrityVerdictAr,
    targetAudits,
  };
}

/**
 * Helper to run the physical audit directly on a full SiteAnalysisReport.
 */
export function auditSiteReportPhysics(
  report: SiteAnalysisReport,
  filter?: Partial<MeasuredPhysicalFilterConfig>
): DeepMoistureDemCalibrationSummary {
  return runPhysicalCalibrationAudit({
    dem: report.dem,
    moisture: report.moisture,
    center: report.coordinates,
    radiusMeters: report.radiusMeters,
    targets: report.subsurface.targets,
    filter,
  });
}
