import type {
  DemGridData,
  DataProvenanceTier,
  ProvenanceField,
  SiteProvenanceBundle,
  SoilMoistureProfile,
  SubsurfaceTarget,
} from '../types/geo.ts';

export const PROMPT_VERSION = 'v8-strict-measured-2026-12';

export interface EvidenceCatalogEntry {
  id: string;
  tier: DataProvenanceTier;
  source: string;
  summaryAr: string;
}

export interface EvidenceValidationSummary {
  validTargets: Record<string, unknown>[];
  validIndicators: Record<string, unknown>[];
  rejectedTargetsCount: number;
  rejectedIndicatorsCount: number;
  totalRejectedCount: number;
  allClaimsInvalid: boolean;
}

/**
 * Replaces overconfident unverified terminology («بؤرة» / «هدف مؤكد» / «هدف»)
 * with honest scientific estimation wording for uncalibrated LLM outputs.
 */
export function sanitizeUnverifiedLabel(text: string): string {
  if (!text) return 'احتمال تقديري غير مُعايَر';
  return text
    .replace(/بؤرة\s+مؤكدة/g, 'احتمال تقديري غير مُعايَر')
    .replace(/هدف\s+مؤكد/g, 'احتمال تقديري غير مُعايَر')
    .replace(/بؤرة/g, 'مؤشر تقديري')
    .replace(/الأهداف/g, 'الاحتمالات التقديرية')
    .replace(/أهداف/g, 'احتمالات تقديرية')
    .replace(/هدف/g, 'احتمال تقديري');
}

export function buildSiteEvidenceCatalog(params: {
  lat: number;
  lng: number;
  radiusMeters: number;
  place: { locationName: string; regionName: string; countryName: string };
  dem: DemGridData;
  geomorph: {
    landformClassAr: string;
    centerVsRimProminenceM: number;
    ruggednessIndexM: number;
    dominantAspectAr: string;
    depressions: Array<{ offsetX: number; offsetZ: number; residualM: number }>;
    mounds: Array<{ offsetX: number; offsetZ: number; residualM: number }>;
  };
  moisture: SoilMoistureProfile;
  visionImageLabels: string[];
  s2SpatialSummary?: {
    dateShort: string;
    ndviSpread: number;
    ndmiSpread: number;
    hotspotSummaryAr: string;
  } | null;
}): EvidenceCatalogEntry[] {
  const { lat, lng, radiusMeters, place, dem, geomorph, moisture, visionImageLabels, s2SpatialSummary } = params;
  const hasLiveS2 = Boolean(moisture.liveSpectral && moisture.spectralDerivedFromMoisture === false);
  const s2 = moisture.liveSpectral;

  const catalog: EvidenceCatalogEntry[] = [
    {
      id: 'EV-DEM-01',
      tier: 'measured',
      source: 'Open-Meteo Copernicus GLO-30 / SRTM DEM (9x9)',
      summaryAr: `الارتفاع المركزي ${dem.centerElevation}م (النطاق ${dem.minElevation}م–${dem.maxElevation}م، فارق تضاريس ${dem.reliefMeters}م، متوسط ميل ${dem.averageSlopeDeg}° ضمن نصف قطر ${radiusMeters}م).`,
    },
    {
      id: 'EV-DEM-02',
      tier: 'modeled',
      source: 'DEM Geomorphology Derivative (Slope/TRI/Curvature)',
      summaryAr: `الشكل التضاريسي: ${geomorph.landformClassAr}، بروز المركز ${geomorph.centerVsRimProminenceM}م، خشونة TRI=${geomorph.ruggednessIndexM}م، منخفضات محلية=${geomorph.depressions.length}، بروزات محلية=${geomorph.mounds.length}.`,
    },
    {
      id: 'EV-MOIST-01',
      tier: 'measured',
      source: 'Open-Meteo ERA5-Land Soil & Weather',
      summaryAr: `رطوبة سطحية ${moisture.surfaceMoisturePct}%، رطوبة عميقة (27–81سم) ${moisture.deepMoisturePct}%، حرارة الهواء ${moisture.airTemperatureC}°م، الرطوبة النسبية ${moisture.relativeHumidityPct}%.`,
    },
    hasLiveS2 && s2
      ? {
          id: 'EV-S2-01',
          tier: 'measured',
          source: `Copernicus Sentinel-2 L2A Live (${s2.platform.toUpperCase()} · ${s2.dateShort})`,
          summaryAr: `قياس طيفي فضائي حي بدقة 10–20م (مشهد ${s2.sceneId}، غيوم ${s2.cloudCoverPct}%، تصنيف البكسل: ${s2.sclLabelAr}): NDVI=${s2.ndvi}، NDMI=${s2.ndmi}، NDSI=${s2.ndsi}، نسبة الطين B11/B12=${s2.clayMineralRatio}، أكاسيد الحديد B4/B2=${s2.ironOxideRatio}.`,
        }
      : {
          id: 'EV-PROXY-01',
          tier: 'modeled',
          source: 'Moisture-Derived Proxy (Non-Spectral — NOT Sentinel-2 B08/B04)',
          summaryAr: `تقدير مشتق من الرطوبة (غير طيفي): NDMI≈${moisture.ndmiEstimate}، NDVI≈${moisture.ndviEstimate}.`,
        },
    ...(s2SpatialSummary
      ? [
          {
            id: 'EV-S2-GRID-01',
            tier: 'measured' as const,
            source: `Copernicus Sentinel-2 L2A 3×3 Spatial Contrast Grid (${s2SpatialSummary.dateShort})`,
            summaryAr: `شبكة تباين طيفي حي 10–20م عبر نطاق الموقع: مدى تباين NDVI=${s2SpatialSummary.ndviSpread.toFixed(3)}، مدى تباين NDMI=${s2SpatialSummary.ndmiSpread.toFixed(3)}. ${s2SpatialSummary.hotspotSummaryAr}`,
          },
        ]
      : []),
    {
      id: 'EV-PLACE-01',
      tier: 'measured',
      source: 'OpenStreetMap Nominatim Reverse Geocode',
      summaryAr: `الموقع الجغرافي: ${place.locationName}، ${place.regionName}، ${place.countryName} (${lat.toFixed(5)}, ${lng.toFixed(5)}).`,
    },
  ];

  visionImageLabels.forEach((lbl, idx) => {
    catalog.push({
      id: `EV-IMG-${String(idx + 1).padStart(2, '0')}`,
      tier: 'measured',
      source: 'Satellite RGB / Archive Tile Chip',
      summaryAr: `مشهد فضائي مرفق للمراجعة البصرية: ${lbl}.`,
    });
  });

  return catalog;
}

export function extractValidEvidenceIds(
  rawIds: unknown,
  validIdSet: Set<string>
): string[] {
  if (!Array.isArray(rawIds)) return [];
  const unique = new Set<string>();
  for (const item of rawIds) {
    if (typeof item === 'string') {
      const normalized = item.trim().toUpperCase();
      if (validIdSet.has(normalized)) {
        unique.add(normalized);
      }
    }
  }
  return Array.from(unique);
}

/**
 * Enforces P0-1 evidence binding: every LLM subsurface target and terrain indicator
 * MUST reference at least one valid EV-* ID from the real measured evidence catalog.
 * Claims without valid evidence_ids are rejected and counted.
 */
export function validateLlmEvidenceClaims(
  parsed: Record<string, unknown>,
  validEvidenceIds: Set<string>
): EvidenceValidationSummary {
  const subsurfaceRaw = (parsed.subsurface ?? {}) as Record<string, unknown>;
  const terrainRaw = (parsed.terrainChanges ?? {}) as Record<string, unknown>;

  const rawTargets = Array.isArray(subsurfaceRaw.targets)
    ? (subsurfaceRaw.targets as Record<string, unknown>[])
    : [];
  const rawIndicators = Array.isArray(terrainRaw.indicators)
    ? (terrainRaw.indicators as Record<string, unknown>[])
    : [];

  const validTargets: Record<string, unknown>[] = [];
  let rejectedTargetsCount = 0;

  for (const t of rawTargets) {
    const ids = extractValidEvidenceIds(t?.evidence_ids ?? t?.evidenceIds, validEvidenceIds);
    if (ids.length === 0) {
      rejectedTargetsCount++;
      continue;
    }
    validTargets.push({
      ...t,
      evidenceIds: ids,
    });
  }

  const validIndicators: Record<string, unknown>[] = [];
  let rejectedIndicatorsCount = 0;

  for (const ind of rawIndicators) {
    const ids = extractValidEvidenceIds(ind?.evidence_ids ?? ind?.evidenceIds, validEvidenceIds);
    if (ids.length === 0) {
      rejectedIndicatorsCount++;
      continue;
    }
    validIndicators.push({
      ...ind,
      title: typeof ind?.title === 'string' ? sanitizeUnverifiedLabel(ind.title) : 'مؤشر تقديري',
      evidenceIds: ids,
    });
  }

  const totalRawClaims = rawTargets.length + rawIndicators.length;
  const totalValidClaims = validTargets.length + validIndicators.length;
  const allClaimsInvalid = totalRawClaims > 0 && totalValidClaims === 0;

  return {
    validTargets,
    validIndicators,
    rejectedTargetsCount,
    rejectedIndicatorsCount,
    totalRejectedCount: rejectedTargetsCount + rejectedIndicatorsCount,
    allClaimsInvalid,
  };
}

export function buildSiteProvenanceBundle(params: {
  dem: DemGridData;
  moisture: SoilMoistureProfile;
  geologicalProvince: string;
  dominantLithology: string;
  naturalPct: number;
  unnaturalPct: number;
  targets: SubsurfaceTarget[];
  modelUsed: string;
}): SiteProvenanceBundle {
  const { dem, moisture, geologicalProvince, dominantLithology, naturalPct, unnaturalPct, targets, modelUsed } =
    params;

  const hasLiveS2 = Boolean(moisture.liveSpectral && moisture.spectralDerivedFromMoisture === false);
  const s2 = moisture.liveSpectral;

  const measured: Record<string, ProvenanceField<unknown>> = {
    demCenterElevationM: {
      value: dem.centerElevation,
      tier: 'measured',
      source: 'Open-Meteo Elevation API (Copernicus GLO-30 / SRTM)',
      status: 'ok',
    },
    demReliefM: {
      value: dem.reliefMeters,
      tier: 'measured',
      source: 'Open-Meteo Elevation API (9x9 DEM)',
      status: 'ok',
    },
    soilMoistureSurfacePct: {
      value: moisture.surfaceMoisturePct,
      tier: 'measured',
      source: 'Open-Meteo ERA5-Land Soil Moisture (0–3cm)',
      status: 'ok',
    },
    soilMoistureDeepPct: {
      value: moisture.deepMoisturePct,
      tier: 'measured',
      source: 'Open-Meteo ERA5-Land Soil Moisture (9–81cm)',
      status: 'ok',
    },
    airTemperatureC: {
      value: moisture.airTemperatureC,
      tier: 'measured',
      source: 'Open-Meteo Current Weather API',
      status: 'ok',
    },
    ...(hasLiveS2 && s2
      ? {
          ndviLiveSentinel2: {
            value: s2.ndvi,
            tier: 'measured' as const,
            source: `Copernicus Sentinel-2 L2A B08/B04 (${s2.platform.toUpperCase()} · ${s2.dateShort})`,
            status: 'ok' as const,
            noteAr: `قياس فضائي حي بدقة 10م (مشهد ${s2.sceneId}، نسبة الغيوم ${s2.cloudCoverPct}%).`,
          },
          ndmiLiveSentinel2: {
            value: s2.ndmi,
            tier: 'measured' as const,
            source: `Copernicus Sentinel-2 L2A B08/B11 (${s2.platform.toUpperCase()} · ${s2.dateShort})`,
            status: 'ok' as const,
            noteAr: `قياس رطوبة طيفي حي بدقة 10–20م من نطاقي NIR/SWIR1.`,
          },
        }
      : {}),
  };

  const modeled: Record<string, ProvenanceField<unknown>> = {
    averageSlopeDeg: {
      value: dem.averageSlopeDeg,
      tier: 'modeled',
      source: 'Finite-Difference Slope from 9x9 DEM',
      status: 'ok',
    },
    ...(!hasLiveS2
      ? {
          ndviEstimate: {
            value: moisture.ndviEstimate,
            tier: 'modeled' as const,
            source: 'Moisture-Derived Proxy (غير طيفي — ليس Sentinel-2 B08/B04)',
            status: 'uncalibrated' as const,
            noteAr: 'تقدير مشتق من رطوبة التربة لعدم توفر مشهد Sentinel-2 خالٍ من الغيوم حالياً.',
          },
          ndmiEstimate: {
            value: moisture.ndmiEstimate,
            tier: 'modeled' as const,
            source: 'Moisture-Derived Proxy (غير طيفي — ليس Sentinel-2 B08/B11)',
            status: 'uncalibrated' as const,
            noteAr: 'تقدير مشتق من رطوبة التربة العميقة لعدم توفر مشهد Sentinel-2 خالٍ من الغيوم حالياً.',
          },
        }
      : {}),
  };

  const llm_estimate: Record<string, ProvenanceField<unknown>> = {
    geologicalProvince: {
      value: geologicalProvince,
      tier: 'llm_estimate',
      source: `Gemini (${modelUsed})`,
      status: 'uncalibrated',
      noteAr: 'تقدير غير مُعايَر بالذكاء الاصطناعي — يستلزم تحققاً ببيانات جيولوجية ميدانية.',
    },
    dominantLithology: {
      value: dominantLithology,
      tier: 'llm_estimate',
      source: `Gemini (${modelUsed})`,
      status: 'uncalibrated',
      noteAr: 'تقدير غير مُعايَر؛ للبيانات الصخرية المرجعية المباشرة استخدم تبويب استوديو الأرض الحقيقي (Macrostrat).',
    },
    terrainNaturalVsUnnaturalPct: {
      value: { naturalPercentage: naturalPct, unnaturalPercentage: unnaturalPct },
      tier: 'llm_estimate',
      source: `Gemini (${modelUsed})`,
      status: 'uncalibrated',
      noteAr: 'تقدير غير مُعايَر مبني على التضاريس والمشاهد الفضائية.',
    },
    subsurfaceIndicativeTargetsCount: {
      value: targets.length,
      tier: 'llm_estimate',
      source: `Gemini (${modelUsed})`,
      status: 'uncalibrated',
      noteAr: 'احتمالات تقديرية غير مُعايَرة وليست أهدافاً مؤكدة؛ تتطلب مسحاً ميدانياً (GPR / جاذبية دقيقة / ERT).',
    },
  };

  return { measured, modeled, llm_estimate };
}
