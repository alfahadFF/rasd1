/**
 * Automated Scientific Truthfulness & Provenance Verification Suite (P0-1, P1-1, P1-5)
 * Run with: npx tsx scripts/verify-site-truthfulness.ts
 *
 * Verifies:
 * 1. Negative test (featureless empty site): un-evidenced LLM claims are rejected by validateLlmEvidenceClaims,
 *    forbidden unverified terms ("بؤرة", "هدف") are stripped/sanitized into honest uncalibrated wording.
 * 2. Positive test (documented geological site): valid EV-* evidence citations pass, provenance separates
 *    measured / modeled / llm_estimate cleanly, and moisture-derived NDVI/NDMI is flagged as non-spectral.
 * 3. Zero-fallback contract verification: confirms no hardcoded static moisture/elevation defaults or
 *    circular hint injection exist in server.ts.
 * Saves JSON verification artifact to /docs/truthfulness-verification-report.json.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  buildSiteEvidenceCatalog,
  buildSiteProvenanceBundle,
  PROMPT_VERSION,
  sanitizeUnverifiedLabel,
  validateLlmEvidenceClaims,
} from '../src/utils/truthfulness';
import { buildVoidProspectivityAnalysis } from '../src/utils/voidProspectivity';
import { buildGoldProspectivityAnalysis } from '../src/utils/goldProspectivity';
import { runPhysicalCalibrationAudit } from '../src/utils/physicalCalibration';
import {
  DEFAULT_CALIBRATION_CONFIG,
  evaluateTargetsWithFusion,
  filterFusedTargetsStrictly,
} from '../src/utils/precisionSuite';
import type {
  DemGridData,
  Sentinel2SpatialGrid,
  SiteAnalysisReport,
  SoilMoistureProfile,
  SubsurfaceTarget,
} from '../src/types/geo';

interface CheckResult {
  id: string;
  category: 'negative' | 'positive' | 'contract';
  description: string;
  passed: boolean;
  details: string;
}

const checks: CheckResult[] = [];

function record(
  id: string,
  category: CheckResult['category'],
  description: string,
  passed: boolean,
  details: string
) {
  checks.push({ id, category, description, passed, details });
  console.log(`  [${passed ? 'PASS' : 'FAIL'}] (${category}) ${description} — ${details}`);
}

const sampleDem: DemGridData = {
  gridSize: 9,
  radiusMeters: 200,
  minElevation: 610,
  maxElevation: 612,
  centerElevation: 611,
  reliefMeters: 2,
  averageSlopeDeg: 0.4,
  points: [{ lat: 24.5, lng: 46.5, elevation: 611, row: 4, col: 4 }],
};

const sampleMoisture: SoilMoistureProfile = {
  surfaceMoisturePct: 8,
  deepMoisturePct: 12,
  relativeHumidityPct: 19,
  airTemperatureC: 34,
  precipitationMm: 0,
  surfacePressureHpa: 948,
  ndmiEstimate: -0.42,
  ndviEstimate: 0.08,
  ndviSource: 'moisture_proxy_non_spectral',
  ndmiSource: 'moisture_proxy_non_spectral',
  spectralDerivedFromMoisture: true,
  dataSource: 'Open-Meteo ERA5-Land Soil & Weather',
  dataStatus: 'ok',
  moistureVerdict: 'تربة صحراوية جافة جداً دون شواهد سطحية.',
  layers: [
    { depthLabel: '0–1 سم', depthCm: 1, moisturePct: 8, temperatureC: 36 },
    { depthLabel: '9–27 سم', depthCm: 18, moisturePct: 10, temperatureC: 31 },
    { depthLabel: '27–81 سم', depthCm: 54, moisturePct: 12, temperatureC: 27 },
  ],
};

console.log('=== 1. Negative Test: Featureless Desert Site & Un-Evidenced Claims ===');
{
  const emptyCatalog = buildSiteEvidenceCatalog({
    lat: 24.5,
    lng: 46.5,
    radiusMeters: 200,
    place: { locationName: 'سهل رملي مفتوح', regionName: 'الربع الخالي', countryName: 'المملكة العربية السعودية' },
    dem: sampleDem,
    geomorph: {
      landformClassAr: 'سهل رملي منبسط بلا تباين طبوغرافي',
      centerVsRimProminenceM: 0.1,
      ruggednessIndexM: 0.2,
      dominantAspectAr: 'مستوٍ',
      depressions: [],
      mounds: [],
    },
    moisture: sampleMoisture,
    visionImageLabels: [],
  });
  const validIds = new Set(emptyCatalog.map((e) => e.id));

  // 1a. Reject targets & indicators with missing or invented evidence_ids
  const fabricated = validateLlmEvidenceClaims(
    {
      subsurface: {
        targets: [
          { label: 'بؤرة ذهب عميقة', evidence_ids: [] },
          { label: 'هدف أثري مدفون', evidence_ids: ['EV-INVENTED-99'] },
        ],
      },
      terrainChanges: {
        indicators: [{ title: 'تغير غير موثق', evidence_ids: ['EV-FAKE-01'] }],
      },
    },
    validIds
  );
  record(
    'NEG-01',
    'negative',
    'Rejects LLM targets & indicators with missing or fabricated evidence_ids',
    fabricated.allClaimsInvalid &&
      fabricated.rejectedTargetsCount === 2 &&
      fabricated.rejectedIndicatorsCount === 1,
    `allClaimsInvalid=${fabricated.allClaimsInvalid}, rejectedTargets=${fabricated.rejectedTargetsCount}, rejectedIndicators=${fabricated.rejectedIndicatorsCount}`
  );

  // 1b. Sanitize forbidden unverified words ("بؤرة" / "هدف")
  const sanitized1 = sanitizeUnverifiedLabel('بؤرة تجويف أثري مؤكد');
  const sanitized2 = sanitizeUnverifiedLabel('هدف معدني رئيسي');
  const hasForbidden = /بؤرة|هدف/.test(`${sanitized1} ${sanitized2}`);
  record(
    'NEG-02',
    'negative',
    'Strips forbidden certainty words (بؤرة / هدف) from unverified LLM labels',
    !hasForbidden && sanitized1.length > 0 && sanitized2.length > 0,
    `"${sanitized1}" | "${sanitized2}"`
  );
}

console.log('\n=== 2. Positive Test: Documented Site Provenance & Valid Evidence Citations ===');
{
  const richCatalog = buildSiteEvidenceCatalog({
    lat: 32.2808,
    lng: 35.8914,
    radiusMeters: 150,
    place: { locationName: 'جرش الأثرية', regionName: 'محافظة جرش', countryName: 'الأردن' },
    dem: { ...sampleDem, minElevation: 580, maxElevation: 625, centerElevation: 598, reliefMeters: 45, averageSlopeDeg: 7.4 },
    geomorph: {
      landformClassAr: 'مرتفع كربوناتي متشقق',
      centerVsRimProminenceM: 3.4,
      ruggednessIndexM: 2.1,
      dominantAspectAr: 'جنوب شرق',
      depressions: [{ offsetX: 0.2, offsetZ: -0.1, residualM: -1.8 }],
      mounds: [{ offsetX: -0.15, offsetZ: 0.25, residualM: 2.2 }],
    },
    moisture: { ...sampleMoisture, surfaceMoisturePct: 24, deepMoisturePct: 31 },
    visionImageLabels: ['Esri World Imagery RGB', 'CAST CORONA 1968'],
  });
  const validIds = new Set(richCatalog.map((e) => e.id));

  const validCheck = validateLlmEvidenceClaims(
    {
      subsurface: {
        targets: [
          { label: 'احتمال تجويف كارستي', evidence_ids: ['EV-DEM-01', 'EV-DEM-02', 'EV-IMG-01'] },
        ],
      },
      terrainChanges: {
        indicators: [
          { title: 'منخفض موضعي مرصود في DEM', evidence_ids: ['EV-DEM-02'] },
        ],
      },
    },
    validIds
  );
  record(
    'POS-01',
    'positive',
    'Accepts claims backed strictly by real catalog evidence IDs',
    !validCheck.allClaimsInvalid &&
      validCheck.validTargets.length === 1 &&
      validCheck.validIndicators.length === 1 &&
      validCheck.totalRejectedCount === 0,
    `validIds=[${Array.from(validIds).join(', ')}]`
  );

  const sampleTarget: SubsurfaceTarget = {
    id: 'tgt-1',
    type: 'void',
    label: 'احتمال تجويف كارستي',
    depthMeters: 5.5,
    radiusMeters: 3.0,
    heightMeters: 2.5,
    offsetX: 0.2,
    offsetZ: -0.1,
    lat: 32.28066,
    lng: 35.89172,
    eastOffsetM: 30,
    northOffsetM: -15,
    createdAtRadiusM: 150,
    confidencePct: 48,
    materialOrSignature: 'فراغ هوائي كربوناتي تقديري',
    description: 'احتمال غير مُعايَر مبني على منخفض DEM.',
    evidenceIds: ['EV-DEM-01', 'EV-DEM-02'],
    source: 'Gemini (gemini-4-hydrogen)',
    status: 'uncalibrated',
    provenanceTier: 'llm_estimate',
    isVerified: false,
  };

  const bundle = buildSiteProvenanceBundle({
    dem: sampleDem,
    moisture: sampleMoisture,
    geologicalProvince: 'حزام كربوناتي متشقق',
    dominantLithology: 'حجر جيري كربوناتي',
    naturalPct: 72,
    unnaturalPct: 28,
    targets: [sampleTarget],
    modelUsed: 'gemini-4-hydrogen',
  });

  const measuredVals = Object.values(bundle.measured);
  const modeledVals = Object.values(bundle.modeled);
  const llmVals = Object.values(bundle.llm_estimate);

  const tiersCorrect =
    measuredVals.length > 0 &&
    measuredVals.every((m) => m.tier === 'measured') &&
    modeledVals.length > 0 &&
    modeledVals.every((m) => m.tier === 'modeled') &&
    llmVals.length > 0 &&
    llmVals.every((m) => m.tier === 'llm_estimate' && m.status === 'uncalibrated');

  const nonSpectralFlagged =
    Boolean(bundle.modeled.ndviEstimate?.source?.includes('غير طيفي')) &&
    Boolean(bundle.modeled.ndmiEstimate?.source?.includes('غير طيفي')) &&
    sampleMoisture.spectralDerivedFromMoisture === true;

  record(
    'POS-02',
    'positive',
    'Separates provenance cleanly into measured / modeled / llm_estimate',
    tiersCorrect,
    `measured=${measuredVals.length}, modeled=${modeledVals.length}, llm_estimate=${llmVals.length}`
  );
  record(
    'POS-03',
    'positive',
    'Explicitly flags moisture-derived NDVI/NDMI as non-spectral proxy when Sentinel-2 is unavailable',
    nonSpectralFlagged,
    `ndviSource=${sampleMoisture.ndviSource}, ndmiSource=${sampleMoisture.ndmiSource}`
  );

  // POS-04: Live Copernicus Sentinel-2 L2A measurements promote NDVI/NDMI to measured tier + EV-S2-01
  const liveMoisture: SoilMoistureProfile = {
    ...sampleMoisture,
    ndviEstimate: 0.148,
    ndmiEstimate: -0.066,
    ndviSource: 'قياس طيفي حي — Copernicus Sentinel-2 L2A B08/B04 (SENTINEL-2A · 2026-12-12)',
    ndmiSource: 'قياس طيفي حي — Copernicus Sentinel-2 L2A B08/B11 (SENTINEL-2A · 2026-12-12)',
    spectralDerivedFromMoisture: false,
    liveSpectral: {
      sceneId: 'S2A_MSIL2A_20261212T082541_R121_T37SBS_20261212T130639',
      acquisitionDate: '2026-12-12T08:25:41Z',
      dateShort: '2026-12-12',
      platform: 'sentinel-2a',
      cloudCoverPct: 8.5,
      sclClass: 5,
      sclLabelAr: 'تربة وصخور مكشوفة صافية (SCL-5)',
      pixelCloudFree: true,
      resolutionLabel: '10m (B02/B03/B04/B08) · 20m (B11/B12)',
      ndvi: 0.148,
      ndmi: -0.066,
      ndsi: 0.406,
      clayMineralRatio: 1.09,
      ironOxideRatio: 2.66,
      bands: { b2Blue: 0.0331, b3Green: 0.0572, b4Red: 0.0881, b8Nir: 0.1187, b11Swir1: 0.1355, b12Swir2: 0.1242 },
      dataSource: 'Copernicus Sentinel-2 L2A (Microsoft Planetary Computer Live)',
      fetchedAtUtc: new Date().toISOString(),
    },
  };
  const liveCatalog = buildSiteEvidenceCatalog({
    lat: 32.97836,
    lng: 36.11369,
    radiusMeters: 150,
    place: { locationName: 'موقع فحص', regionName: 'حوران', countryName: 'سوريا' },
    dem: sampleDem,
    geomorph: {
      landformClassAr: 'مرتفع بازلتي',
      centerVsRimProminenceM: 2.1,
      ruggednessIndexM: 1.5,
      dominantAspectAr: 'جنوب',
      depressions: [],
      mounds: [],
    },
    moisture: liveMoisture,
    visionImageLabels: [],
  });
  const liveBundle = buildSiteProvenanceBundle({
    dem: sampleDem,
    moisture: liveMoisture,
    geologicalProvince: 'حقل حوران البازلتي',
    dominantLithology: 'بازلت بركاني',
    naturalPct: 75,
    unnaturalPct: 25,
    targets: [sampleTarget],
    modelUsed: 'gemini-4-hydrogen',
  });
  const hasEvS2 = liveCatalog.some((e) => e.id === 'EV-S2-01' && e.tier === 'measured');
  const hasMeasuredS2Provenance =
    liveBundle.measured.ndviLiveSentinel2?.tier === 'measured' &&
    liveBundle.measured.ndmiLiveSentinel2?.tier === 'measured' &&
    !liveBundle.modeled.ndviEstimate;

  record(
    'POS-04',
    'positive',
    'Promotes live Copernicus Sentinel-2 L2A NDVI/NDMI to measured tier with EV-S2-01 catalog citation',
    hasEvS2 && hasMeasuredS2Provenance,
    `hasEvS2=${hasEvS2}, ndviLive=${liveBundle.measured.ndviLiveSentinel2?.value}, ndmiLive=${liveBundle.measured.ndmiLiveSentinel2?.value}`
  );

  // VOID-01: Featureless flat terrain + uniform Sentinel-2 grid returns 0 void candidates (no hallucination!)
  const flatPoints = [];
  for (let r = 0; r < 9; r++) {
    for (let c = 0; c < 9; c++) {
      flatPoints.push({ lat: 24.5 + (4 - r) * 0.0002, lng: 46.5 + (c - 4) * 0.0002, elevation: 610, row: r, col: c });
    }
  }
  const flatVoidRes = buildVoidProspectivityAnalysis({
    coordinates: { lat: 24.5, lng: 46.5 },
    radiusMeters: 120,
    dem: { ...sampleDem, minElevation: 610, maxElevation: 610, centerElevation: 610, reliefMeters: 0, averageSlopeDeg: 0, points: flatPoints },
    moisture: sampleMoisture,
    s2Grid: null,
    place: { locationName: 'سهل منبسط', regionName: 'الربع الخالي', countryName: 'السعودية' },
    hostLithologyAr: 'رمال صحراوية متجانسة',
  });
  record(
    'VOID-01',
    'negative',
    'Void Prospectivity Engine returns 0 candidates on completely flat uniform terrain',
    flatVoidRes.candidates.length === 0 && flatVoidRes.summaryStats.maxCombinedScore < 35,
    `candidates=${flatVoidRes.candidates.length}, maxCombined=${flatVoidRes.summaryStats.maxCombinedScore}%`
  );

  // VOID-02: Real DEM sink + berm + Sentinel-2 3x3 spatial variance emits EV-S2-GRID-01 and detects real candidates
  const anomPoints = flatPoints.map((p) => {
    let elev = 610;
    if (p.row === 4 && p.col === 4) elev = 607.2; // closed pit / sunken bunker interior (-2.8m)
    else if (p.row === 3 && (p.col === 3 || p.col === 4 || p.col === 5)) elev = 612.8; // raised defensive berm (+2.8m)
    else if (p.row === 6 && p.col >= 2 && p.col <= 6) elev = 608.6; // linear backfilled trench/corridor
    return { ...p, elevation: elev };
  });
  const anomS2Grid: Sentinel2SpatialGrid = {
    gridSize: 3,
    sceneId: 'S2A_TEST_SCENE',
    acquisitionDate: '2026-12-12T08:25:41Z',
    dateShort: '2026-12-12',
    platform: 'sentinel-2a',
    cloudCoverPct: 4.2,
    meanNdvi: 0.12,
    stdNdvi: 0.045,
    meanNdmi: -0.09,
    stdNdmi: 0.065,
    meanNdsi: 0.34,
    stdNdsi: 0.04,
    ndviSpread: 0.14,
    ndmiSpread: 0.21,
    samples: [
      { row: 0, col: 0, offsetX: -0.7, offsetZ: -0.7, lat: 32.979, lng: 36.113, ndvi: 0.15, ndmi: -0.04, ndsi: 0.32, clayRatio: 1.05, ironRatio: 2.3, b4Red: 0.09, b8Nir: 0.12, b11Swir1: 0.13, b12Swir2: 0.12 },
      { row: 0, col: 1, offsetX: 0, offsetZ: -0.7, lat: 32.979, lng: 36.1136, ndvi: 0.17, ndmi: -0.02, ndsi: 0.30, clayRatio: 1.06, ironRatio: 2.4, b4Red: 0.09, b8Nir: 0.12, b11Swir1: 0.13, b12Swir2: 0.12 },
      { row: 0, col: 2, offsetX: 0.7, offsetZ: -0.7, lat: 32.979, lng: 36.1142, ndvi: 0.13, ndmi: -0.08, ndsi: 0.34, clayRatio: 1.05, ironRatio: 2.3, b4Red: 0.09, b8Nir: 0.12, b11Swir1: 0.13, b12Swir2: 0.12 },
      { row: 1, col: 0, offsetX: -0.7, offsetZ: 0, lat: 32.9783, lng: 36.113, ndvi: 0.11, ndmi: -0.10, ndsi: 0.35, clayRatio: 1.05, ironRatio: 2.3, b4Red: 0.09, b8Nir: 0.12, b11Swir1: 0.13, b12Swir2: 0.12 },
      { row: 1, col: 1, offsetX: 0, offsetZ: 0, lat: 32.9783, lng: 36.1136, ndvi: 0.05, ndmi: -0.20, ndsi: 0.42, clayRatio: 1.12, ironRatio: 2.6, b4Red: 0.10, b8Nir: 0.11, b11Swir1: 0.16, b12Swir2: 0.14 },
      { row: 1, col: 2, offsetX: 0.7, offsetZ: 0, lat: 32.9783, lng: 36.1142, ndvi: 0.14, ndmi: -0.07, ndsi: 0.33, clayRatio: 1.05, ironRatio: 2.3, b4Red: 0.09, b8Nir: 0.12, b11Swir1: 0.13, b12Swir2: 0.12 },
      { row: 2, col: 0, offsetX: -0.7, offsetZ: 0.7, lat: 32.9776, lng: 36.113, ndvi: 0.12, ndmi: -0.09, ndsi: 0.34, clayRatio: 1.05, ironRatio: 2.3, b4Red: 0.09, b8Nir: 0.12, b11Swir1: 0.13, b12Swir2: 0.12 },
      { row: 2, col: 1, offsetX: 0, offsetZ: 0.7, lat: 32.9776, lng: 36.1136, ndvi: 0.19, ndmi: 0.01, ndsi: 0.28, clayRatio: 1.08, ironRatio: 2.2, b4Red: 0.08, b8Nir: 0.13, b11Swir1: 0.12, b12Swir2: 0.11 },
      { row: 2, col: 2, offsetX: 0.7, offsetZ: 0.7, lat: 32.9776, lng: 36.1142, ndvi: 0.11, ndmi: -0.11, ndsi: 0.35, clayRatio: 1.05, ironRatio: 2.3, b4Red: 0.09, b8Nir: 0.12, b11Swir1: 0.13, b12Swir2: 0.12 },
    ],
  };
  const anomVoidRes = buildVoidProspectivityAnalysis({
    coordinates: { lat: 32.97836, lng: 36.11369 },
    radiusMeters: 120,
    dem: { ...sampleDem, minElevation: 607.2, maxElevation: 612.8, centerElevation: 607.2, reliefMeters: 5.6, averageSlopeDeg: 4.5, points: anomPoints },
    moisture: liveMoisture,
    s2Grid: anomS2Grid,
    place: { locationName: 'موقع تحصينات', regionName: 'حوران', countryName: 'سوريا' },
    hostLithologyAr: 'بازلت حوران البركاني',
  });
  const gridCatalog = buildSiteEvidenceCatalog({
    lat: 32.97836,
    lng: 36.11369,
    radiusMeters: 120,
    place: { locationName: 'موقع تحصينات', regionName: 'حوران', countryName: 'سوريا' },
    dem: sampleDem,
    geomorph: {
      landformClassAr: 'مرتفع بازلتي',
      centerVsRimProminenceM: 2.1,
      ruggednessIndexM: 1.5,
      dominantAspectAr: 'جنوب',
      depressions: [],
      mounds: [],
    },
    moisture: liveMoisture,
    visionImageLabels: [],
    s2SpatialSummary: {
      dateShort: '2026-12-12',
      ndviSpread: 0.14,
      ndmiSpread: 0.21,
      hotspotSummaryAr: 'تباين رطوبي وطيفي حي واضح عبر شبكة 3×3',
    },
  });
  const hasEvS2Grid = gridCatalog.some((e) => e.id === 'EV-S2-GRID-01' && e.tier === 'measured');
  record(
    'VOID-02',
    'positive',
    'Emits EV-S2-GRID-01 and detects real measured surface anomalies on strong DEM sink + Sentinel-2 contrast',
    hasEvS2Grid && anomVoidRes.candidates.length >= 1 && anomVoidRes.candidates.every((c) => c.evidenceIds.includes('EV-S2-GRID-01')),
    `hasEvS2Grid=${hasEvS2Grid}, candidates=${anomVoidRes.candidates.length}, top=${anomVoidRes.candidates[0]?.category ?? 'none'} (${anomVoidRes.candidates[0]?.scorePct ?? 0}%)`
  );

  // VOID-03: Gentle natural rolling hillside (±0.8m slope/undulation) must return 0 candidates, and real candidates must NEVER invent military bunker labels or fake heightM
  const hillsidePoints = flatPoints.map((p) => {
    const slope = (p.row - 4) * 0.45 + Math.sin(p.col * 0.8) * 0.35;
    return { ...p, elevation: Number((620 + slope).toFixed(2)) };
  });
  const hillsideVoidRes = buildVoidProspectivityAnalysis({
    coordinates: { lat: 32.91467, lng: 36.12712 },
    radiusMeters: 120,
    dem: { ...sampleDem, minElevation: 618, maxElevation: 622, centerElevation: 620, reliefMeters: 4, averageSlopeDeg: 2.2, points: hillsidePoints },
    moisture: sampleMoisture,
    s2Grid: null,
    place: { locationName: 'أرض زراعية متموجة', regionName: 'درعا', countryName: 'سوريا' },
    hostLithologyAr: 'بازلت متجوّى وتربة زراعية',
  });
  const hasForbiddenFabricatedLabels = [...hillsideVoidRes.candidates, ...anomVoidRes.candidates].some(
    (c) => /دشمة|آليات|مربض|مقبرة|ملجأ/.test(`${c.label} ${c.categoryAr}`) || c.heightM > 0
  );
  record(
    'VOID-03',
    'negative',
    'Rolling hillside returns 0 candidates and no candidate ever fabricates military bunker/tomb labels or underground heightM',
    hillsideVoidRes.candidates.length === 0 && !hasForbiddenFabricatedLabels,
    `hillsideCandidates=${hillsideVoidRes.candidates.length}, hasForbiddenLabelsOrHeight=${hasForbiddenFabricatedLabels}`
  );

  // VOID-04: Real void candidates cite EV-MOIST-01 (ERA5-Land deep soil moisture) alongside DEM + Sentinel-2
  const citesDeepMoisture =
    anomVoidRes.candidates.length >= 1 &&
    anomVoidRes.candidates.every((c) => c.evidenceIds.includes('EV-MOIST-01'));
  record(
    'VOID-04',
    'positive',
    'Void Prospectivity Engine integrates measured ERA5-Land deep soil moisture (EV-MOIST-01) in candidate provenance',
    citesDeepMoisture,
    `citesDeepMoisture=${citesDeepMoisture}`
  );

  // GOLD-01: Without live Sentinel-2 spectral grid, Mineral Engine MUST return 0 fabricated targets and 0 veinGoldScore (no deterministicHash veins!)
  const offlineGoldRes = buildGoldProspectivityAnalysis({
    coordinates: { lat: 24.5, lng: 46.5 },
    radiusMeters: 150,
    locationName: 'موقع بدون مشهد Sentinel-2',
    dem: { ...sampleDem, minElevation: 610, maxElevation: 614, centerElevation: 611, reliefMeters: 4, averageSlopeDeg: 2.5, points: hillsidePoints },
    moisture: sampleMoisture,
    s2Grid: null,
  });
  record(
    'GOLD-01',
    'negative',
    'Mineral Engine returns 0 targets and 0 spectral vein score when live Sentinel-2 is unavailable (zero random/hash veins)',
    offlineGoldRes.targets.length === 0 && offlineGoldRes.summary.peakVeinGoldScore === 0,
    `targets=${offlineGoldRes.targets.length}, peakVein=${offlineGoldRes.summary.peakVeinGoldScore}%`
  );

  // GOLD-02: With real bare-rock high-alteration live Sentinel-2 L2A bands + DEM relief + deep moisture, detects measured mineral anomalies
  const highAltS2Grid: Sentinel2SpatialGrid = {
    ...anomS2Grid,
    meanNdvi: 0.06,
    meanNdmi: -0.14,
    samples: anomS2Grid.samples.map((s) =>
      (s.row === 0 && s.col === 1) || (s.row === 1 && s.col === 1)
        ? { ...s, ndvi: 0.04, ndmi: -0.18, clayRatio: 1.82, ironRatio: 2.48, b4Red: 0.16, b8Nir: 0.11, b11Swir1: 0.28, b12Swir2: 0.15 }
        : { ...s, ndvi: 0.08, ndmi: -0.12, clayRatio: 1.12, ironRatio: 1.35, b4Red: 0.10, b8Nir: 0.12, b11Swir1: 0.15, b12Swir2: 0.13 }
    ),
  };
  const liveGoldRes = buildGoldProspectivityAnalysis({
    coordinates: { lat: 24.5, lng: 40.5 },
    radiusMeters: 150,
    locationName: 'نطاق تحول طيني-حديدي حي',
    dem: { ...sampleDem, minElevation: 607.2, maxElevation: 612.8, centerElevation: 607.2, reliefMeters: 5.6, averageSlopeDeg: 4.5, points: anomPoints },
    moisture: liveMoisture,
    s2Grid: highAltS2Grid,
    macrostratLithologyAr: 'granite / metamorphic quartz schist',
  });
  record(
    'GOLD-02',
    'positive',
    'Mineral Engine detects real bare-rock alteration anomalies strictly from live Sentinel-2 L2A bands + DEM + deep moisture',
    Boolean(liveGoldRes.sentinel2LiveConnected) &&
      liveGoldRes.targets.length >= 1 &&
      liveGoldRes.summary.peakVeinGoldScore >= 56,
    `targets=${liveGoldRes.targets.length}, peakVein=${liveGoldRes.summary.peakVeinGoldScore}%, peakPlacer=${liveGoldRes.summary.peakPlacerGoldScore}%`
  );

  // CAL-01 (negative): On flat DEM + uniform moisture + no live Sentinel-2, Physical Calibrator & strict filtering reject fabricated/uncorroborated targets
  const fabricatedFlatTarget: SubsurfaceTarget = {
    ...sampleTarget,
    id: 'fake-flat-1',
    label: 'دشمة عسكرية أو مربض آليات',
    lat: 24.5,
    lng: 46.5,
    offsetX: 0,
    offsetZ: 0,
    confidencePct: 78,
  };
  const flatAudit = runPhysicalCalibrationAudit({
    dem: { ...sampleDem, minElevation: 610, maxElevation: 610, centerElevation: 610, reliefMeters: 0, averageSlopeDeg: 0, points: flatPoints },
    moisture: { ...sampleMoisture, surfaceMoisturePct: 12, deepMoisturePct: 13 },
    center: { lat: 24.5, lng: 46.5 },
    radiusMeters: 120,
    targets: [fabricatedFlatTarget],
  });
  record(
    'CAL-01',
    'negative',
    'Physical Calibration rejects fabricated/uncorroborated targets on flat uniform terrain (0 pass strict measured filter)',
    flatAudit.passedFilterCount === 0 &&
      flatAudit.filteredOutCount === 1 &&
      flatAudit.targetAudits[0]?.status === 'uncorroborated_estimate',
    `passed=${flatAudit.passedFilterCount}, filteredOut=${flatAudit.filteredOutCount}, status=${flatAudit.targetAudits[0]?.status}`
  );

  // CAL-02 (positive): On a real DEM closed depression (2.8m sink) + measured ERA5-Land deep moisture gradient (+4%) + live Sentinel-2 L2A, Physical Calibrator corroborates the measured anomaly
  const realAnomTarget: SubsurfaceTarget = {
    ...sampleTarget,
    id: 'real-sink-1',
    label: 'منخفض سطحي مغلق مقاس في DEM',
    lat: 24.5,
    lng: 46.5,
    offsetX: 0,
    offsetZ: 0,
    confidencePct: 64,
  };
  const realDem = { ...sampleDem, minElevation: 607.2, maxElevation: 612.8, centerElevation: 607.2, reliefMeters: 5.6, averageSlopeDeg: 4.5, points: anomPoints };
  const realAudit = runPhysicalCalibrationAudit({
    dem: realDem,
    moisture: { ...liveMoisture, surfaceMoisturePct: 8, deepMoisturePct: 14 },
    center: { lat: 24.5, lng: 46.5 },
    radiusMeters: 120,
    targets: [realAnomTarget],
  });
  record(
    'CAL-02',
    'positive',
    'Physical Calibration corroborates real measured DEM sink + ERA5-Land deep moisture + live Sentinel-2 anomaly',
    realAudit.passedFilterCount === 1 &&
      realAudit.corroboratedTargetsCount === 1 &&
      realAudit.targetAudits[0]?.demMeasuredPass === true &&
      realAudit.targetAudits[0]?.deepMoistureMeasuredPass === true &&
      realAudit.targetAudits[0]?.sentinel2MeasuredPass === true,
    `passed=${realAudit.passedFilterCount}, sink=${realAudit.targetAudits[0]?.demSinkM}m, checks=${realAudit.targetAudits[0]?.passedChecksCount}/3`
  );

  // CAL-03: Strict fusion filtering (evaluateTargetsWithFusion + filterFusedTargetsStrictly) blocks uncorroborated estimates without modeled shortcuts
  const fakeReportStub = {
    coordinates: { lat: 24.5, lng: 46.5 },
    radiusMeters: 120,
    dem: { ...sampleDem, minElevation: 610, maxElevation: 610, centerElevation: 610, reliefMeters: 0, averageSlopeDeg: 0, points: flatPoints },
    moisture: { ...sampleMoisture, surfaceMoisturePct: 12, deepMoisturePct: 13 },
    subsurface: { voidProbabilityPct: 85, targets: [fabricatedFlatTarget] },
    minerals: { dominantLithology: 'رمال', components: [{ name: 'حديد', percentage: 40 }] },
    terrainChanges: { unnaturalPercentage: 55 },
  } as unknown as SiteAnalysisReport;
  const fusedFlat = evaluateTargetsWithFusion({
    targets: [fabricatedFlatTarget],
    center: { lat: 24.5, lng: 46.5 },
    radiusMeters: 120,
    report: fakeReportStub,
    config: DEFAULT_CALIBRATION_CONFIG,
  });
  const strictlyFilteredFlat = filterFusedTargetsStrictly(fusedFlat, DEFAULT_CALIBRATION_CONFIG);
  record(
    'CAL-03',
    'negative',
    'Fusion filter strictly strips unmeasured targets even if report has high modeled voidProbabilityPct or mineral text',
    strictlyFilteredFlat.length === 0 && fusedFlat[0]?.layerMatches.thermal === false && fusedFlat[0]?.layerMatches.spectral === false,
    `strictFilteredCount=${strictlyFilteredFlat.length}, thermalMatch=${fusedFlat[0]?.layerMatches.thermal}, spectralMatch=${fusedFlat[0]?.layerMatches.spectral}`
  );
}

console.log('\n=== 3. Server Contract Static Audit (Zero-Fallback & Zero-Circularity) ===');
{
  const serverSrc = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf-8');
  const goldSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/utils/goldProspectivity.ts'), 'utf-8');
  const hasStaticMoistureFallback = /surfaceMoisturePct:\s*42\b/.test(serverSrc);
  const hasCircularHintBoost = /hintThermalBoost|voidSubsidence\s*\+=/.test(serverSrc);
  const hasTmpCachePath = /\/tmp\/site-analysis-cache|\/tmp\/corona-tile-cache/.test(serverSrc);
  const hasStrictErrorCodes =
    serverSrc.includes('UPSTREAM_DATA_UNAVAILABLE') &&
    serverSrc.includes('EVIDENCE_VALIDATION_FAILED') &&
    serverSrc.includes('LLM_NOT_CONFIGURED');
  const hasNoRandomHashInGold = !/deterministicHash/.test(goldSrc);
  const hasNoVoidLlmInjection = !/void-vis-/.test(serverSrc) && serverSrc.includes('FORBIDDEN_MILITARY_HALLUCINATION_RE');

  record(
    'CTR-01',
    'contract',
    'Eliminates silent static moisture fallback (42% / 23°C) in server.ts',
    !hasStaticMoistureFallback,
    `hasStaticMoistureFallback=${hasStaticMoistureFallback}`
  );
  record(
    'CTR-02',
    'contract',
    'Eliminates circular LLM hint injection into physical thermal/InSAR grids',
    !hasCircularHintBoost,
    `hasCircularHintBoost=${hasCircularHintBoost}`
  );
  record(
    'CTR-03',
    'contract',
    'Replaces ephemeral /tmp cache paths with persistent CACHE_DIR',
    !hasTmpCachePath,
    `hasTmpCachePath=${hasTmpCachePath}`
  );
  record(
    'CTR-04',
    'contract',
    'Implements structured API error codes (UPSTREAM_DATA_UNAVAILABLE, EVIDENCE_VALIDATION_FAILED, LLM_NOT_CONFIGURED)',
    hasStrictErrorCodes,
    `promptVersion=${PROMPT_VERSION}`
  );
  record(
    'CTR-05',
    'contract',
    'Eliminates deterministicHash fake veins in goldProspectivity.ts and LLM void-vis injection / military bunker fabrication in server.ts',
    hasNoRandomHashInGold && hasNoVoidLlmInjection,
    `hasNoRandomHashInGold=${hasNoRandomHashInGold}, hasNoVoidLlmInjection=${hasNoVoidLlmInjection}`
  );
}

const passedCount = checks.filter((c) => c.passed).length;
const failedCount = checks.length - passedCount;

const outPath = path.resolve(process.cwd(), 'docs', 'truthfulness-verification-report.json');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(
  outPath,
  JSON.stringify(
    {
      generated_at_utc: new Date().toISOString(),
      prompt_version: PROMPT_VERSION,
      summary: {
        total: checks.length,
        passed: passedCount,
        failed: failedCount,
        all_passed: failedCount === 0,
      },
      checks,
    },
    null,
    2
  ),
  'utf-8'
);

console.log(`\nTruthfulness Summary: ${passedCount}/${checks.length} passed. Report saved to ${outPath}`);
if (failedCount > 0) {
  process.exit(1);
}
