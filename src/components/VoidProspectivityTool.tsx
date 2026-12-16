import { ownerFetch } from '../firebase';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent,
} from 'react';
import {
  AlertCircle,
  Box,
  Compass,
  Crosshair,
  Download,
  Eye,
  Layers,
  Loader2,
  MapPin,
  Navigation,
  Radar,
  RefreshCw,
  RotateCcw,
  Satellite,
  ShieldAlert,
  Sliders,
  X,
} from 'lucide-react';
import { parseCoordinatePair, parseSingleCoordinate } from '../utils/coords';
import { DEFAULT_VOID_WEIGHTS } from '../utils/voidProspectivity';
import { safeParseJsonResponse } from '../utils/http';
import type {
  GeoCoordinates,
  ProjectedMapPoint,
  SiteAnalysisReport,
  VoidCalibrationWeights,
  VoidCandidate,
  VoidCategory,
  VoidDisplayLayer,
  VoidGridCell,
  VoidProspectivityResponse,
} from '../types/geo';

interface VoidProspectivityToolProps {
  coordinates: GeoCoordinates;
  radiusMeters: number;
  report: SiteAnalysisReport | null;
  onSelectCoordinates: (coords: GeoCoordinates) => void;
  onProjectPointToMap?: (pt: ProjectedMapPoint) => void;
  onProjectPointsBatch?: (pts: ProjectedMapPoint[]) => void;
  onSyncVoidsTo3D?: (
    candidates: VoidCandidate[],
    radiusMeters: number,
    focusCandidateId?: string
  ) => void;
}

interface HoveredVoidSample {
  lat: number;
  lng: number;
  elevationM: number;
  slopeDeg: number;
  tpiM: number;
  sinkDepthM: number;
  lineamentScore: number;
  ndvi: number;
  ndmi: number;
  spectralContrastScore: number;
  combinedVoidScore: number;
  bunkerTrenchScore: number;
  corridorScore: number;
  burialShaftScore: number;
}

const LAYER_META: Record<
  VoidDisplayLayer,
  { shortLabel: string; descriptionAr: string; accentClass: string }
> = {
  combined: {
    shortLabel: 'مركّب (شذوذ سطحي مقاس)',
    descriptionAr:
      'يدمج عمق المنخفضات المغلقة (Priority-Flood) مع التباين الطيفي الحي Sentinel-2 والامتداد الخطي المقاس.',
    accentClass: 'text-amber-300',
  },
  bunker_trench: {
    shortLabel: 'تقعّرات وحواف مرتفعة',
    descriptionAr:
      'يرصد المنخفضات المحاطة بحواف مرتفعة (>1.5م) أو البروزات الجافة طيفياً المقاسة في DEM و Sentinel-2.',
    accentClass: 'text-orange-300',
  },
  corridor_tunnel: {
    shortLabel: 'امتدادات خطية سطحية',
    descriptionAr:
      'يبرز الاصطفاف الخطي المتصل عبر 4 محاور مع تباين رطوبة التربة (ΔNDMI) — قد يكون ممرّاً مردوماً أو طريقاً قديماً أو شقاً صخرياً.',
    accentClass: 'text-cyan-300',
  },
  burial_shaft: {
    shortLabel: 'تباين طيفي موضعي للتربة',
    descriptionAr:
      'يرصد التباين الموضعي الحاد في رطوبة التربة والغطاء النباتي فوق الأراضي اللطيفة الانحدار.',
    accentClass: 'text-rose-300',
  },
  sentinel2_contrast: {
    shortLabel: 'تباين Sentinel-2 الحي',
    descriptionAr:
      'التباين المكاني الفعلي المقاس حياً من شبكة بكسلات Copernicus Sentinel-2 L2A (ΔNDMI و ΔNDVI و ΔNDSI).',
    accentClass: 'text-emerald-300',
  },
  dem_tpi_sink: {
    shortLabel: 'منخفضات DEM و TPI',
    descriptionAr:
      'شدة المنخفضات المغلقة المقاسة طبوغرافياً (Priority-Flood) ومؤشر الموضع التضاريسي السالب.',
    accentClass: 'text-sky-300',
  },
};

const CATEGORY_COLORS: Record<VoidCategory, string> = {
  bunker_revetment: '#f97316',
  backfilled_corridor: '#22d3ee',
  burial_shaft_cemetery: '#fb7185',
  karst_lava_cavity: '#f59e0b',
};

const CATEGORY_SHORT_AR: Record<VoidCategory, string> = {
  bunker_revetment: 'تقعّر وحافة مرتفعة',
  backfilled_corridor: 'امتداد خطي سطحي',
  burial_shaft_cemetery: 'تباين طيفي للتربة',
  karst_lava_cavity: 'منخفض سطحي مغلق',
};

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function lerpRgb(
  c1: [number, number, number],
  c2: [number, number, number],
  t: number
): [number, number, number] {
  const k = clamp(t, 0, 1);
  return [
    Math.round(c1[0] + (c2[0] - c1[0]) * k),
    Math.round(c1[1] + (c2[1] - c1[1]) * k),
    Math.round(c1[2] + (c2[2] - c1[2]) * k),
  ];
}

function heatRampRgb(layer: VoidDisplayLayer, score: number): [number, number, number] {
  const t = clamp(score / 100, 0, 1);
  if (layer === 'corridor_tunnel') {
    if (t < 0.4) return lerpRgb([10, 20, 34], [14, 116, 144], t / 0.4);
    if (t < 0.72) return lerpRgb([14, 116, 144], [34, 211, 238], (t - 0.4) / 0.32);
    return lerpRgb([34, 211, 238], [224, 242, 254], (t - 0.72) / 0.28);
  }
  if (layer === 'burial_shaft') {
    if (t < 0.4) return lerpRgb([18, 16, 28], [159, 18, 57], t / 0.4);
    if (t < 0.72) return lerpRgb([159, 18, 57], [251, 113, 133], (t - 0.4) / 0.32);
    return lerpRgb([251, 113, 133], [255, 228, 230], (t - 0.72) / 0.28);
  }
  if (layer === 'sentinel2_contrast') {
    if (t < 0.4) return lerpRgb([10, 22, 24], [5, 150, 105], t / 0.4);
    if (t < 0.72) return lerpRgb([5, 150, 105], [52, 211, 153], (t - 0.4) / 0.32);
    return lerpRgb([52, 211, 153], [209, 250, 229], (t - 0.72) / 0.28);
  }
  if (layer === 'dem_tpi_sink') {
    if (t < 0.4) return lerpRgb([12, 18, 34], [3, 105, 161], t / 0.4);
    if (t < 0.72) return lerpRgb([3, 105, 161], [56, 189, 248], (t - 0.4) / 0.32);
    return lerpRgb([56, 189, 248], [224, 242, 254], (t - 0.72) / 0.28);
  }
  // combined & bunker_trench: obsidian -> burnt orange -> amber -> bright gold
  if (t < 0.38) return lerpRgb([12, 18, 28], [154, 52, 18], t / 0.38);
  if (t < 0.72) return lerpRgb([154, 52, 18], [245, 158, 11], (t - 0.38) / 0.34);
  return lerpRgb([245, 158, 11], [254, 240, 138], (t - 0.72) / 0.28);
}

function pickCellLayerScore(cell: VoidGridCell, layer: VoidDisplayLayer): number {
  switch (layer) {
    case 'bunker_trench':
      return cell.bunkerTrenchScore;
    case 'corridor_tunnel':
      return cell.corridorScore;
    case 'burial_shaft':
      return cell.burialShaftScore;
    case 'sentinel2_contrast':
      return cell.spectralContrastScore;
    case 'dem_tpi_sink':
      return clamp(
        Math.max(
          cell.sinkDepthM > 0.1 ? (cell.sinkDepthM / 2.2) * 88 : 0,
          cell.tpiM < -0.2 ? (-cell.tpiM / 2.6) * 75 : 0
        ),
        0,
        96
      );
    case 'combined':
    default:
      return cell.combinedVoidScore;
  }
}

function bilinearSampleVoidGrid(
  cells: VoidGridCell[],
  gridSize: number,
  uNorm: number,
  vNorm: number
): HoveredVoidSample {
  const n = Math.max(2, gridSize);
  const gx = clamp(uNorm, 0, 1) * (n - 1);
  const gy = clamp(vNorm, 0, 1) * (n - 1);
  const x0 = Math.floor(gx);
  const y0 = Math.floor(gy);
  const x1 = Math.min(n - 1, x0 + 1);
  const y1 = Math.min(n - 1, y0 + 1);
  const fx = gx - x0;
  const fy = gy - y0;

  const c00 = cells[y0 * n + x0] ?? cells[0];
  const c10 = cells[y0 * n + x1] ?? c00;
  const c01 = cells[y1 * n + x0] ?? c00;
  const c11 = cells[y1 * n + x1] ?? c00;

  const interp = (pick: (c: VoidGridCell) => number) => {
    const top = pick(c00) * (1 - fx) + pick(c10) * fx;
    const bot = pick(c01) * (1 - fx) + pick(c11) * fx;
    return top * (1 - fy) + bot * fy;
  };

  return {
    lat: interp((c) => c.lat),
    lng: interp((c) => c.lng),
    elevationM: interp((c) => c.elevationM),
    slopeDeg: interp((c) => c.slopeDeg),
    tpiM: interp((c) => c.tpiM),
    sinkDepthM: interp((c) => c.sinkDepthM),
    lineamentScore: interp((c) => c.lineamentScore),
    ndvi: interp((c) => c.ndvi),
    ndmi: interp((c) => c.ndmi),
    spectralContrastScore: interp((c) => c.spectralContrastScore),
    combinedVoidScore: interp((c) => c.combinedVoidScore),
    bunkerTrenchScore: interp((c) => c.bunkerTrenchScore),
    corridorScore: interp((c) => c.corridorScore),
    burialShaftScore: interp((c) => c.burialShaftScore),
  };
}

/**
 * Re-weights combinedVoidScore live on the client from measured per-cell channels.
 */
function recalibrateVoidCells(
  cells: VoidGridCell[],
  w: VoidCalibrationWeights
): VoidGridCell[] {
  const totalW = Math.max(
    0.01,
    w.demSinkWeight + w.spectralWeight + w.lineamentWeight + w.bermReliefWeight
  );
  return cells.map((cell) => {
    const demComp = clamp(
      Math.max(
        cell.sinkDepthM > 0.15 ? (cell.sinkDepthM / 2.2) * 85 : 0,
        cell.tpiM < -0.25 ? (-cell.tpiM / 2.8) * 70 : 0
      ),
      0,
      95
    );
    const bermComp = clamp(
      Math.abs(cell.tpiM) >= 0.4 ? Math.abs(cell.tpiM) * 28 + cell.slopeDeg * 1.4 : cell.slopeDeg * 0.9,
      0,
      92
    );
    const combinedVoidScore = Number(
      clamp(
        (demComp * w.demSinkWeight +
          cell.spectralContrastScore * w.spectralWeight +
          cell.lineamentScore * w.lineamentWeight +
          bermComp * w.bermReliefWeight) /
          totalW,
        0,
        96
      ).toFixed(1)
    );
    return { ...cell, combinedVoidScore };
  });
}

function latLngToWebMercator(lat: number, lng: number): { x: number; y: number } {
  const x = (lng * 20037508.34) / 180;
  const sinLat = Math.sin((clamp(lat, -85.05, 85.05) * Math.PI) / 180);
  const y = (Math.log((1 + sinLat) / (1 - sinLat)) * 20037508.34) / (2 * Math.PI);
  return { x, y };
}

export function VoidProspectivityTool({
  coordinates,
  radiusMeters,
  report,
  onSelectCoordinates,
  onProjectPointToMap,
  onProjectPointsBatch,
  onSyncVoidsTo3D,
}: VoidProspectivityToolProps) {
  const [rawData, setRawData] = useState<VoidProspectivityResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [scanRadius, setScanRadius] = useState<number>(() =>
    clamp(radiusMeters || 120, 50, 500)
  );
  const [includeVisual, setIncludeVisual] = useState<boolean>(true);
  const [displayLayer, setDisplayLayer] = useState<VoidDisplayLayer>('combined');
  const [heatmapOpacity, setHeatmapOpacity] = useState<number>(0.58);
  const [weights, setWeights] = useState<VoidCalibrationWeights>(DEFAULT_VOID_WEIGHTS);
  const [categoryFilter, setCategoryFilter] = useState<'all' | VoidCategory>('all');
  const [resultMode, setResultMode] = useState<'both' | 'strict' | 'standard'>('both');
  const [minMeasuredSinkM, setMinMeasuredSinkM] = useState<number>(0);
  const [minMeasuredAbsTpiM, setMinMeasuredAbsTpiM] = useState<number>(0);
  const [onlyMultiEvidence, setOnlyMultiEvidence] = useState<boolean>(false);
  const [onlyLiveSentinel2Backed, setOnlyLiveSentinel2Backed] = useState<boolean>(false);
  const [selectedCandidateId, setSelectedCandidateId] = useState<string | null>(null);
  const [projectedFeedbackId, setProjectedFeedbackId] = useState<string | null>(null);
  const [hoveredSample, setHoveredSample] = useState<HoveredVoidSample | null>(null);
  const [pinnedSample, setPinnedSample] = useState<HoveredVoidSample | null>(null);

  const [latInput, setLatInput] = useState(coordinates.lat.toFixed(6));
  const [lngInput, setLngInput] = useState(coordinates.lng.toFixed(6));
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const bgImageRef = useRef<HTMLImageElement | null>(null);
  const [bgReadyTick, setBgReadyTick] = useState(0);

  useEffect(() => {
    setLatInput(coordinates.lat.toFixed(6));
    setLngInput(coordinates.lng.toFixed(6));
  }, [coordinates.lat, coordinates.lng]);

  const fetchVoidScan = useCallback(
    async (opts?: { forceRefresh?: boolean; customRadius?: number; visual?: boolean }) => {
      setLoading(true);
      setErrorMsg(null);
      const r = opts?.customRadius ?? scanRadius;
      const vis = opts?.visual ?? includeVisual;
      try {
        const resp = await ownerFetch('/api/void-prospectivity', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            lat: coordinates.lat,
            lng: coordinates.lng,
            radiusMeters: clamp(r, 40, 600),
            includeVisual: vis,
            includeVisualVerify: vis,
            forceRefresh: Boolean(opts?.forceRefresh),
          }),
        });
        const parsed = await safeParseJsonResponse<VoidProspectivityResponse>(
          resp,
          'تعذّر إتمام فحص الفراغات والتجاويف.'
        );
        if (!parsed.ok || !parsed.data) {
          throw new Error(parsed.errorMessage || `HTTP ${resp.status}`);
        }
        setRawData(parsed.data);
        const firstCand =
          parsed.data.candidates[0] ?? parsed.data.standardCandidates?.[0] ?? null;
        setSelectedCandidateId(firstCand?.id ?? null);
        setPinnedSample(null);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'تعذّر إتمام فحص الفراغات والتجاويف.');
      } finally {
        setLoading(false);
      }
    },
    [coordinates.lat, coordinates.lng, scanRadius, includeVisual]
  );

  useEffect(() => {
    void fetchVoidScan();
  }, [fetchVoidScan]);

  // Load real high-resolution Esri World Imagery chip behind the void heatmap
  useEffect(() => {
    const centerLat = rawData?.coordinates.lat ?? coordinates.lat;
    const centerLng = rawData?.coordinates.lng ?? coordinates.lng;
    const radM = rawData?.radiusMeters ?? scanRadius;
    const dLat = radM / 111320;
    const dLng = radM / (111320 * Math.max(0.2, Math.cos((centerLat * Math.PI) / 180)));
    const sw = latLngToWebMercator(centerLat - dLat, centerLng - dLng);
    const ne = latLngToWebMercator(centerLat + dLat, centerLng + dLng);

    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      bgImageRef.current = img;
      setBgReadyTick((t) => t + 1);
    };
    img.onerror = () => {
      bgImageRef.current = null;
      setBgReadyTick((t) => t + 1);
    };
    img.src = `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/export?bbox=${sw.x},${sw.y},${ne.x},${ne.y}&bboxSR=3857&imageSR=3857&size=512,512&format=jpg&f=image`;
  }, [rawData?.coordinates.lat, rawData?.coordinates.lng, rawData?.radiusMeters, coordinates.lat, coordinates.lng, scanRadius]);

  const recalibratedCells = useMemo(() => {
    if (!rawData) return [];
    return recalibrateVoidCells(rawData.cells, weights);
  }, [rawData, weights]);

  const strictCount = useMemo(() => {
    if (!rawData) return 0;
    return rawData.candidates.filter((c) => {
      if (c.scorePct < weights.minThresholdPct) return false;
      if (categoryFilter !== 'all' && c.category !== categoryFilter) return false;
      if (minMeasuredSinkM > 0 && c.sinkDepthM < minMeasuredSinkM) return false;
      if (minMeasuredAbsTpiM > 0 && Math.abs(c.tpiM) < minMeasuredAbsTpiM) return false;
      if (onlyMultiEvidence && (c.multiEvidenceCount ?? 0) < 2) return false;
      if (onlyLiveSentinel2Backed && !c.evidenceIds.includes('EV-S2-GRID-01')) return false;
      return true;
    }).length;
  }, [
    rawData,
    weights.minThresholdPct,
    categoryFilter,
    minMeasuredSinkM,
    minMeasuredAbsTpiM,
    onlyMultiEvidence,
    onlyLiveSentinel2Backed,
  ]);

  const standardTotalPool = useMemo(() => {
    if (!rawData) return [];
    if (Array.isArray(rawData.standardCandidates) && rawData.standardCandidates.length > 0) {
      return rawData.standardCandidates;
    }
    return rawData.candidates;
  }, [rawData]);

  const standardExtraCount = useMemo(() => {
    const stdMinThresh = Math.max(24, weights.minThresholdPct - 16);
    return standardTotalPool.filter((c) => {
      if (c.detectionTier !== 'standard') return false;
      if (c.scorePct < stdMinThresh) return false;
      if (categoryFilter !== 'all' && c.category !== categoryFilter) return false;
      if (minMeasuredSinkM > 0 && c.sinkDepthM < minMeasuredSinkM) return false;
      if (minMeasuredAbsTpiM > 0 && Math.abs(c.tpiM) < minMeasuredAbsTpiM) return false;
      if (onlyLiveSentinel2Backed && !c.evidenceIds.includes('EV-S2-GRID-01')) return false;
      return true;
    }).length;
  }, [
    standardTotalPool,
    weights.minThresholdPct,
    categoryFilter,
    minMeasuredSinkM,
    minMeasuredAbsTpiM,
    onlyLiveSentinel2Backed,
  ]);

  const filteredCandidates = useMemo(() => {
    if (!rawData) return [];
    const stdMinThresh = Math.max(24, weights.minThresholdPct - 16);
    const sourceList =
      resultMode === 'strict'
        ? rawData.candidates
        : resultMode === 'standard'
          ? standardTotalPool.filter((c) => c.detectionTier === 'standard')
          : standardTotalPool;

    return sourceList.filter((c) => {
      const isStdTier = c.detectionTier === 'standard';
      const minScore = isStdTier ? stdMinThresh : weights.minThresholdPct;
      if (c.scorePct < minScore) return false;
      if (categoryFilter !== 'all' && c.category !== categoryFilter) return false;
      if (minMeasuredSinkM > 0 && c.sinkDepthM < minMeasuredSinkM) return false;
      if (minMeasuredAbsTpiM > 0 && Math.abs(c.tpiM) < minMeasuredAbsTpiM) return false;
      if (!isStdTier && onlyMultiEvidence && (c.multiEvidenceCount ?? 0) < 2) return false;
      if (onlyLiveSentinel2Backed && !c.evidenceIds.includes('EV-S2-GRID-01')) return false;
      return true;
    });
  }, [
    rawData,
    resultMode,
    standardTotalPool,
    weights.minThresholdPct,
    categoryFilter,
    minMeasuredSinkM,
    minMeasuredAbsTpiM,
    onlyMultiEvidence,
    onlyLiveSentinel2Backed,
  ]);

  // Draw Satellite + Bilinear Void Heatmap + Candidate Overlays on Canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !rawData || recalibratedCells.length === 0) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const size = 480;
    if (canvas.width !== size || canvas.height !== size) {
      canvas.width = size;
      canvas.height = size;
    }

    ctx.clearRect(0, 0, size, size);

    // 1. Real High-Res Satellite Background
    if (bgImageRef.current && bgImageRef.current.complete && bgImageRef.current.naturalWidth > 0) {
      ctx.drawImage(bgImageRef.current, 0, 0, size, size);
    } else {
      ctx.fillStyle = '#090F18';
      ctx.fillRect(0, 0, size, size);
    }

    // 2. Bilinear Anomaly Heatmap Overlay with User Opacity
    if (heatmapOpacity > 0.01) {
      const off = document.createElement('canvas');
      const res = 120;
      off.width = res;
      off.height = res;
      const octx = off.getContext('2d');
      if (octx) {
        const imgData = octx.createImageData(res, res);
        const n = rawData.gridSize;
        for (let py = 0; py < res; py++) {
          const v = py / (res - 1);
          for (let px = 0; px < res; px++) {
            const u = px / (res - 1);
            const gx = u * (n - 1);
            const gy = v * (n - 1);
            const x0 = Math.floor(gx);
            const y0 = Math.floor(gy);
            const x1 = Math.min(n - 1, x0 + 1);
            const y1 = Math.min(n - 1, y0 + 1);
            const fx = gx - x0;
            const fy = gy - y0;

            const s00 = pickCellLayerScore(recalibratedCells[y0 * n + x0], displayLayer);
            const s10 = pickCellLayerScore(recalibratedCells[y0 * n + x1], displayLayer);
            const s01 = pickCellLayerScore(recalibratedCells[y1 * n + x0], displayLayer);
            const s11 = pickCellLayerScore(recalibratedCells[y1 * n + x1], displayLayer);
            const score = (s00 * (1 - fx) + s10 * fx) * (1 - fy) + (s01 * (1 - fx) + s11 * fx) * fy;

            const [r, g, b] = heatRampRgb(displayLayer, score);
            // Make low background scores semi-transparent so the actual ground features shine through
            const strengthAlpha = clamp((score - 18) / 52, 0.14, 1);
            const idx = (py * res + px) * 4;
            imgData.data[idx] = r;
            imgData.data[idx + 1] = g;
            imgData.data[idx + 2] = b;
            imgData.data[idx + 3] = Math.round(255 * heatmapOpacity * strengthAlpha);
          }
        }
        octx.putImageData(imgData, 0, 0);
        ctx.save();
        ctx.imageSmoothingEnabled = true;
        ctx.drawImage(off, 0, 0, size, size);
        ctx.restore();
      }
    }

    // 3. Subtle Measurement Grid & Center Crosshair
    ctx.strokeStyle = 'rgba(226, 232, 240, 0.18)';
    ctx.lineWidth = 1;
    for (let i = 1; i < 4; i++) {
      const p = (size / 4) * i;
      ctx.beginPath();
      ctx.moveTo(p, 0);
      ctx.lineTo(p, size);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, p);
      ctx.lineTo(size, p);
      ctx.stroke();
    }

    // Center crosshair
    const mid = size / 2;
    ctx.strokeStyle = 'rgba(245, 158, 11, 0.85)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(mid - 11, mid);
    ctx.lineTo(mid + 11, mid);
    ctx.moveTo(mid, mid - 11);
    ctx.lineTo(mid, mid + 11);
    ctx.stroke();

    // 4. Detected Void/Corridor/Depression Candidate Markers (Solid = Strict, Dashed = Standard)
    let strictNum = 0;
    let stdNum = 0;
    filteredCandidates.forEach((cand) => {
      const isStdTier = cand.detectionTier === 'standard';
      const badgeLabel = isStdTier ? `ع${++stdNum}` : String(++strictNum);
      const px = ((cand.offsetX + 1) / 2) * size;
      const py = ((cand.offsetZ + 1) / 2) * size;
      const col = isStdTier ? '#38bdf8' : (CATEGORY_COLORS[cand.category] ?? '#f59e0b');
      const isSel = cand.id === selectedCandidateId;

      // Directional orientation axis for linear corridors / rim depressions
      const rad = ((cand.orientationDeg - 90) * Math.PI) / 180;
      const halfBar = cand.category === 'backfilled_corridor' ? 24 : cand.category === 'bunker_revetment' ? 16 : 10;
      ctx.save();
      ctx.strokeStyle = col;
      ctx.lineWidth = isSel ? 3 : 2;
      if (isStdTier) ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(px - Math.cos(rad) * halfBar, py - Math.sin(rad) * halfBar);
      ctx.lineTo(px + Math.cos(rad) * halfBar, py + Math.sin(rad) * halfBar);
      ctx.stroke();

      // Outer precision ring (solid = strict verified, dashed = standard sensitivity)
      ctx.beginPath();
      ctx.arc(px, py, isSel ? 15 : isStdTier ? 10.5 : 11.5, 0, Math.PI * 2);
      ctx.fillStyle = isSel
        ? 'rgba(8, 12, 18, 0.94)'
        : isStdTier
          ? 'rgba(8, 22, 36, 0.8)'
          : 'rgba(8, 12, 18, 0.84)';
      ctx.fill();
      ctx.strokeStyle = isSel ? '#fef08a' : col;
      ctx.lineWidth = isSel ? 2.6 : 1.8;
      ctx.stroke();
      ctx.setLineDash([]);

      // Number badge
      ctx.fillStyle = isStdTier ? '#bae6fd' : '#f8fafc';
      ctx.font = 'bold 10.5px ui-monospace, SFMono-Regular, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(badgeLabel, px, py + 0.5);
      ctx.restore();
    });
  }, [rawData, recalibratedCells, displayLayer, heatmapOpacity, filteredCandidates, selectedCandidateId, bgReadyTick]);

  const handleCanvasMouseMove = (e: MouseEvent<HTMLCanvasElement>) => {
    if (!canvasRef.current || !rawData || recalibratedCells.length === 0) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const u = clamp((e.clientX - rect.left) / rect.width, 0, 1);
    const v = clamp((e.clientY - rect.top) / rect.height, 0, 1);
    setHoveredSample(bilinearSampleVoidGrid(recalibratedCells, rawData.gridSize, u, v));
  };

  const handleCanvasClick = (e: MouseEvent<HTMLCanvasElement>) => {
    if (!canvasRef.current || !rawData) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const u = clamp((e.clientX - rect.left) / rect.width, 0, 1);
    const v = clamp((e.clientY - rect.top) / rect.height, 0, 1);
    const cx = u * 480;
    const cy = v * 480;
    let closest: VoidCandidate | null = null;
    let bestD = 26;
    for (const c of filteredCandidates) {
      const px = ((c.offsetX + 1) / 2) * 480;
      const py = ((c.offsetZ + 1) / 2) * 480;
      const d = Math.hypot(cx - px, cy - py);
      if (d < bestD) {
        bestD = d;
        closest = c;
      }
    }
    if (closest) {
      setSelectedCandidateId(closest.id);
    }
    // Pin clicked pixel telemetry so it stays visible even after moving the mouse until closed
    if (recalibratedCells.length > 0) {
      setPinnedSample(bilinearSampleVoidGrid(recalibratedCells, rawData.gridSize, u, v));
    }
  };

  const handleCoordsSubmit = (e: FormEvent) => {
    e.preventDefault();
    const combined = parseCoordinatePair(`${latInput}, ${lngInput}`);
    if (combined) {
      onSelectCoordinates(combined);
      return;
    }
    const lat = parseSingleCoordinate(latInput, 'lat');
    const lng = parseSingleCoordinate(lngInput, 'lng');
    if (lat !== null && lng !== null) {
      onSelectCoordinates({ lat, lng });
    }
  };

  const handleExportCsv = () => {
    if (!rawData) return;
    const header = [
      'ID',
      'DetectionTier',
      'Category',
      'Label',
      'Lat',
      'Lng',
      'ScorePct',
      'EstimatedDepthM',
      'LengthM',
      'WidthM',
      'HeightM',
      'OrientationDeg',
      'TPI_M',
      'SinkDepthM',
      'dNDMI',
      'dNDVI',
      'VisualVerified',
      'Reason',
    ].join(',');
    const rows = filteredCandidates.map((c) =>
      [
        c.id,
        c.detectionTier === 'standard' ? 'STANDARD' : 'STRICT',
        c.category,
        `"${c.label.replace(/"/g, '""')}"`,
        c.lat.toFixed(6),
        c.lng.toFixed(6),
        c.scorePct,
        c.estimatedDepthM,
        c.lengthM,
        c.widthM,
        c.heightM,
        c.orientationDeg,
        c.tpiM,
        c.sinkDepthM,
        c.ndmiDelta,
        c.ndviDelta,
        c.visualVerified ? 'YES' : 'NO',
        `"${c.diagnosticReasonAr.replace(/"/g, '""')}"`,
      ].join(',')
    );
    const blob = new Blob([`\uFEFF${header}\n${rows.join('\n')}`], {
      type: 'text/csv;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `void-prospectivity-${rawData.coordinates.lat.toFixed(5)}-${rawData.coordinates.lng.toFixed(5)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const buildProjectedFromCandidate = (cand: VoidCandidate): ProjectedMapPoint => {
    const nearestCell = rawData?.cells.reduce((best, cur) =>
      Math.hypot(cur.lat - cand.lat, cur.lng - cand.lng) <
      Math.hypot(best.lat - cand.lat, best.lng - cand.lng)
        ? cur
        : best
    );
    return {
      id: `void-pt-${cand.id}`,
      lat: cand.lat,
      lng: cand.lng,
      label: cand.label,
      elevationM: nearestCell?.elevationM ?? 0,
      depthMeters: cand.sinkDepthM,
      stratumName: cand.militarySignatureAr ?? cand.categoryAr,
      kind: 'target',
      originCenter: rawData?.coordinates ?? coordinates,
      dimensionsLabel: `نطاق DEM ~${cand.lengthM}م · TPI ${cand.tpiM}م · ΔNDMI ${cand.ndmiDelta >= 0 ? '+' : ''}${cand.ndmiDelta}`,
      positionalErrorM: cand.positionalErrorM,
    };
  };

  const handleProjectCandidate = (cand: VoidCandidate) => {
    if (!onProjectPointToMap) return;
    onProjectPointToMap(buildProjectedFromCandidate(cand));
    setProjectedFeedbackId(cand.id);
    window.setTimeout(() => setProjectedFeedbackId(null), 2200);
  };

  const handleProjectAllCandidates = () => {
    if (filteredCandidates.length === 0) return;
    const batch = filteredCandidates.map(buildProjectedFromCandidate);
    if (onProjectPointsBatch) {
      onProjectPointsBatch(batch);
    } else if (onProjectPointToMap) {
      onProjectPointToMap(batch[0]);
    }
  };

  const selectedCandidate = useMemo(
    () => filteredCandidates.find((c) => c.id === selectedCandidateId) ?? filteredCandidates[0] ?? null,
    [filteredCandidates, selectedCandidateId]
  );

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 py-6 space-y-6" dir="rtl">
      {/* Header & Controls */}
      <div className="bg-[#101622] border border-[#223044] rounded-lg p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded bg-orange-500/15 border border-orange-500/40 text-orange-300 font-semibold">
                <Radar className="w-3.5 h-3.5" />
                <span>محرك رصد الشذوذات السطحية والمنخفضات (DEM + Sentinel-2)</span>
              </span>
              {rawData?.sentinel2Scene.connected ? (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 font-mono text-[11px]" dir="ltr">
                  <Satellite className="w-3 h-3" />
                  <span>
                    {rawData.sentinel2Scene.platform ?? 'Sentinel-2'} · {rawData.sentinel2Scene.dateShort} · ΔNDMI=
                    {rawData.sentinel2Scene.ndmiSpread?.toFixed(2)} · ΔNDVI=
                    {rawData.sentinel2Scene.ndviSpread?.toFixed(2)}
                  </span>
                </span>
              ) : (
                <span className="px-2 py-0.5 rounded bg-slate-800 border border-slate-700 text-slate-400 text-[11px]">
                  DEM + رطوبة + تحليل بصري
                </span>
              )}
              {rawData?.coronaComparisonAvailable && (
                <span className="px-2 py-0.5 rounded bg-amber-500/15 border border-amber-500/35 text-amber-300 text-[11px]">
                  CORONA {rawData.coronaDateLabel ?? '1968'} متاحة
                </span>
              )}
            </div>
            <h1 className="text-xl sm:text-2xl font-bold text-slate-100">
              تحليل الشذوذات التضاريسية والطيفية السطحية —{' '}
              <span className="text-amber-300">{rawData?.locationName ?? report?.locationName ?? 'الموقع الحالي'}</span>
            </h1>
            <p className="text-xs text-slate-400 max-w-4xl leading-relaxed">
              فحص سطحي مقاس يدمج خوارزمية المنخفضات المغلقة (Priority-Flood DEM) وتباين الحافة/التقعّر (TPI)
              مع شبكة التباين الطيفي الحي Sentinel-2 L2A (3×3 بكسل). لا تُفترض أي تجاويف أو أعماق تحت السطح
              دون قياس ميداني (GPR / ERT).
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {(onProjectPointsBatch || onProjectPointToMap) && filteredCandidates.length > 0 && (
              <button
                type="button"
                onClick={handleProjectAllCandidates}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-bold rounded-md bg-rose-500 hover:bg-rose-400 text-slate-950 transition-colors shadow-sm"
              >
                <MapPin className="w-4 h-4" />
                <span>إسقاط جميع النقاط ({filteredCandidates.length}) على 2D</span>
              </button>
            )}
            {onSyncVoidsTo3D && filteredCandidates.length > 0 && (
              <button
                type="button"
                onClick={() => onSyncVoidsTo3D(filteredCandidates, rawData?.radiusMeters ?? scanRadius)}
                className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-bold rounded-md bg-amber-500 hover:bg-amber-400 text-slate-950 transition-colors shadow-sm"
              >
                <Box className="w-4 h-4" />
                <span>عرض {filteredCandidates.length} فراغات في المجسم ثلاثي الأبعاد</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => void fetchVoidScan({ forceRefresh: true })}
              disabled={loading}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-md bg-[#162032] hover:bg-[#1E2E47] border border-[#2A3B54] text-slate-200 disabled:opacity-50"
            >
              {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5 text-amber-400" />}
              <span>إعادة الفحص الحي</span>
            </button>
            {filteredCandidates.length > 0 && (
              <button
                type="button"
                onClick={handleExportCsv}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md bg-[#080C12] hover:bg-[#162032] border border-[#223044] text-slate-300"
              >
                <Download className="w-3.5 h-3.5 text-emerald-400" />
                <span>تصدير CSV</span>
              </button>
            )}
          </div>
        </div>

        {/* Coordinates + Radius + Visual Verification Bar */}
        <form
          onSubmit={handleCoordsSubmit}
          className="flex flex-wrap items-center gap-2.5 pt-3 border-t border-[#1D2A3D]"
        >
          <div className="flex items-center gap-1.5">
            <label className="text-[11px] text-slate-400">خط العرض</label>
            <input
              type="text"
              value={latInput}
              onChange={(e) => {
                const pair = parseCoordinatePair(e.target.value);
                if (pair) {
                  setLatInput(pair.lat.toFixed(6));
                  setLngInput(pair.lng.toFixed(6));
                } else {
                  setLatInput(e.target.value);
                }
              }}
              dir="ltr"
              className="w-32 px-2.5 py-1.5 text-xs font-mono bg-[#080C12] border border-[#223044] rounded text-slate-100 focus:border-amber-400 focus:outline-none"
            />
          </div>
          <div className="flex items-center gap-1.5">
            <label className="text-[11px] text-slate-400">خط الطول</label>
            <input
              type="text"
              value={lngInput}
              onChange={(e) => setLngInput(e.target.value)}
              dir="ltr"
              className="w-32 px-2.5 py-1.5 text-xs font-mono bg-[#080C12] border border-[#223044] rounded text-slate-100 focus:border-amber-400 focus:outline-none"
            />
          </div>
          <button
            type="submit"
            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold rounded bg-[#162032] hover:bg-[#1F2F47] border border-amber-500/40 text-amber-300"
          >
            <Crosshair className="w-3.5 h-3.5" />
            <span>تطبيق</span>
          </button>

          <div className="h-5 w-px bg-[#223044] mx-1 hidden sm:block" />

          <div className="flex items-center gap-1.5">
            <span className="text-[11px] text-slate-400">نطاق الفحص:</span>
            {[60, 100, 150, 250, 400].map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => setScanRadius(r)}
                className={`px-2 py-1 text-[11px] font-mono rounded border transition-colors ${
                  scanRadius === r
                    ? 'bg-amber-500/20 border-amber-400 text-amber-200 font-bold'
                    : 'bg-[#080C12] border-[#223044] text-slate-400 hover:text-slate-200'
                }`}
              >
                {r}م
              </button>
            ))}
          </div>

          <label className="inline-flex items-center gap-2 mr-auto cursor-pointer select-none text-xs text-slate-300">
            <input
              type="checkbox"
              checked={includeVisual}
              onChange={(e) => setIncludeVisual(e.target.checked)}
              className="rounded border-slate-600 bg-slate-900 text-amber-500 focus:ring-amber-400"
            />
            <Eye className="w-3.5 h-3.5 text-cyan-400" />
            <span>تحقق بصري للصور عالية الدقة (RGB + CORONA)</span>
          </label>
        </form>
      </div>

      {errorMsg && (
        <div className="bg-rose-950/40 border border-rose-500/50 rounded-lg p-4 flex items-center gap-3 text-rose-200 text-sm">
          <AlertCircle className="w-5 h-5 text-rose-400 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {loading && !rawData && (
        <div className="bg-[#101622] border border-[#223044] rounded-lg p-12 flex flex-col items-center justify-center gap-3 text-slate-300">
          <Loader2 className="w-8 h-8 text-amber-400 animate-spin" />
          <p className="text-sm font-medium">
            جارٍ سحب شبكة Sentinel-2 L2A المكانية (3×3) وحساب منخفضات DEM والتحقق البصري عالي الدقة...
          </p>
        </div>
      )}

      {rawData && (
        <>
          {/* Summary KPI Strip */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="bg-[#101622] border border-[#223044] rounded-lg p-4">
              <div className="text-[11px] text-slate-400 mb-1">أعلى مؤشر شذوذ سطحي مركّب</div>
              <div className="text-2xl font-bold font-mono text-amber-300 tabular-nums">
                {rawData.summaryStats.maxCombinedScore}%
              </div>
              <div className="text-[11px] text-slate-500 mt-1">
                {filteredCandidates.length} شذوذات مرصودة · {rawData.summaryStats.totalClosedSinksCount} منخفضات مغلقة
              </div>
            </div>
            <div className="bg-[#101622] border border-[#223044] rounded-lg p-4">
              <div className="text-[11px] text-slate-400 mb-1">مؤشر التقعّر والحواف المرتفعة</div>
              <div className="text-2xl font-bold font-mono text-orange-300 tabular-nums">
                {rawData.summaryStats.maxBunkerTrenchScore}%
              </div>
              <div className="text-[11px] text-slate-500 mt-1">
                أعمق منخفض DEM: {rawData.summaryStats.maxSinkDepthM}م
              </div>
            </div>
            <div className="bg-[#101622] border border-[#223044] rounded-lg p-4">
              <div className="text-[11px] text-slate-400 mb-1">مؤشر الامتدادات الخطية السطحية</div>
              <div className="text-2xl font-bold font-mono text-cyan-300 tabular-nums">
                {rawData.summaryStats.maxCorridorScore}%
              </div>
              <div className="text-[11px] text-slate-500 mt-1">
                اصطفاف تضاريسي + تباين رطوبي ΔNDMI
              </div>
            </div>
            <div className="bg-[#101622] border border-[#223044] rounded-lg p-4">
              <div className="text-[11px] text-slate-400 mb-1">مؤشر التباين الطيفي والرطوبي</div>
              <div className="text-2xl font-bold font-mono text-rose-300 tabular-nums">
                {rawData.summaryStats.maxBurialShaftScore}%
              </div>
              <div className="text-[11px] text-slate-500 mt-1 truncate" title={rawData.hostLithologyAr}>
                الصخر المضيف: {rawData.hostLithologyAr}
              </div>
            </div>
          </div>

          {/* Dual-Mode Switcher & Side-by-Side Comparison: Strict vs Standard */}
          <div className="bg-[#0D1420] border border-amber-500/30 rounded-lg p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-xs font-bold text-amber-300">
                <Compass className="w-4 h-4" />
                <span>مقارنة النتيجتين: المشدّدة (متعددة الأدلة) والعادية (الحساسية الموسّعة)</span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setResultMode('both')}
                  className={`px-3 py-1.5 text-xs font-bold rounded border transition-colors ${
                    resultMode === 'both'
                      ? 'bg-amber-500/20 border-amber-400 text-amber-200'
                      : 'bg-[#080C12] border-[#223044] text-slate-400 hover:text-slate-200'
                  }`}
                >
                  كلاهما معاً ({strictCount + standardExtraCount})
                </button>
                <button
                  type="button"
                  onClick={() => setResultMode('strict')}
                  className={`px-3 py-1.5 text-xs font-bold rounded border transition-colors ${
                    resultMode === 'strict'
                      ? 'bg-emerald-500/20 border-emerald-400 text-emerald-200'
                      : 'bg-[#080C12] border-[#223044] text-slate-400 hover:text-slate-200'
                  }`}
                >
                  النتائج المشدّدة فقط ({strictCount})
                </button>
                <button
                  type="button"
                  onClick={() => setResultMode('standard')}
                  className={`px-3 py-1.5 text-xs font-bold rounded border transition-colors ${
                    resultMode === 'standard'
                      ? 'bg-sky-500/20 border-sky-400 text-sky-200'
                      : 'bg-[#080C12] border-[#223044] text-slate-400 hover:text-slate-200'
                  }`}
                >
                  النتائج العادية الإضافية ({standardExtraCount})
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div className="bg-[#080C12] border border-emerald-500/30 rounded-md p-3 space-y-1">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-bold text-emerald-300">
                    1) النتيجة المشدّدة (تطابق متعدد الأدلة)
                  </span>
                  <span className="font-mono text-emerald-200 font-bold tabular-nums">
                    {strictCount} نقطة · ذروة {rawData.summaryStats.maxCombinedScore}%
                  </span>
                </div>
                <p className="text-xs text-slate-300 leading-relaxed">
                  {rawData.summaryStats.siteVerdictAr}
                </p>
              </div>
              <div className="bg-[#080C12] border border-sky-500/30 rounded-md p-3 space-y-1">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-bold text-sky-300">
                    2) النتيجة العادية (حساسية عالية للفراغات الدقيقة)
                  </span>
                  <span className="font-mono text-sky-200 font-bold tabular-nums">
                    {strictCount + standardExtraCount} نقطة (+{standardExtraCount} إضافية) · ذروة{' '}
                    {rawData.summaryStats.maxStandardScore ?? rawData.summaryStats.maxCombinedScore}%
                  </span>
                </div>
                <p className="text-xs text-slate-300 leading-relaxed">
                  {rawData.summaryStats.standardSiteVerdictAr ??
                    'تُظهر جميع التقعّرات والامتدادات الخطية والتباينات الطيفية الدقيقة المقاسة دون تشديد تطابق مستشعرين.'}
                </p>
              </div>
            </div>

            {rawData.visualFindingsSummaryAr && (
              <p className="text-xs text-cyan-200/90 leading-relaxed border-t border-[#1D2A3D] pt-2">
                <strong className="text-cyan-300">المصادر الفيزيائية المقاسة: </strong>
                {rawData.visualFindingsSummaryAr}
              </p>
            )}
          </div>

          {/* Main 2-Column Workspace: Left Interactive Satellite+Heatmap, Right Calibration & Selected Target */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            {/* Map Canvas Column */}
            <div className="lg:col-span-7 bg-[#101622] border border-[#223044] rounded-lg p-4 space-y-3">
              {/* Layer Tabs */}
              <div className="flex flex-wrap items-center gap-1.5">
                {(Object.keys(LAYER_META) as VoidDisplayLayer[]).map((layerKey) => (
                  <button
                    key={layerKey}
                    type="button"
                    onClick={() => setDisplayLayer(layerKey)}
                    className={`px-2.5 py-1.5 text-xs font-semibold rounded border transition-colors ${
                      displayLayer === layerKey
                        ? 'bg-amber-500/20 border-amber-400 text-amber-200'
                        : 'bg-[#080C12] border-[#223044] text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {LAYER_META[layerKey].shortLabel}
                  </button>
                ))}
              </div>

              <p className="text-[11px] text-slate-400 leading-relaxed">
                {LAYER_META[displayLayer].descriptionAr}
              </p>

              {/* Opacity Slider (lets user see actual terrain/berms/trenches directly underneath!) */}
              <div className="flex items-center gap-3 bg-[#080C12] border border-[#1E2A3C] rounded px-3 py-2">
                <Layers className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                <span className="text-[11px] text-slate-300 whitespace-nowrap">
                  شفافية طبقة الشذوذ فوق القمر الصناعي
                </span>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={Math.round(heatmapOpacity * 100)}
                  onChange={(e) => setHeatmapOpacity(Number(e.target.value) / 100)}
                  className="flex-1 accent-amber-400"
                />
                <span className="text-xs font-mono text-amber-300 w-10 text-left tabular-nums" dir="ltr">
                  {Math.round(heatmapOpacity * 100)}%
                </span>
              </div>

              {/* Interactive Canvas */}
              <div className="relative w-full aspect-square max-w-[520px] mx-auto rounded-lg overflow-hidden border border-[#28374E] bg-[#080C12]">
                <canvas
                  ref={canvasRef}
                  onMouseMove={handleCanvasMouseMove}
                  onMouseLeave={() => setHoveredSample(null)}
                  onClick={handleCanvasClick}
                  className="w-full h-full cursor-crosshair block"
                />
                <div className="absolute top-2 right-2 bg-slate-950/80 border border-slate-700/80 px-2 py-0.5 rounded text-[10px] font-mono text-slate-300">
                  {rawData.radiusMeters * 2}م × {rawData.radiusMeters * 2}م · N ↑
                </div>
                <div className="absolute top-2 left-2 bg-slate-950/85 border border-slate-700/80 px-2 py-0.5 rounded text-[10px] flex items-center gap-2 text-slate-200">
                  <span className="inline-flex items-center gap-1">
                    <span className="w-2.5 h-2.5 rounded-full border-2 border-amber-400 bg-slate-900 inline-block" />
                    <span>مشدّد ({strictCount})</span>
                  </span>
                  <span className="inline-flex items-center gap-1 text-sky-300">
                    <span className="w-2.5 h-2.5 rounded-full border border-dashed border-sky-400 bg-slate-900 inline-block" />
                    <span>عادي (+{standardExtraCount})</span>
                  </span>
                </div>
                {(pinnedSample || hoveredSample) && (() => {
                  const activeSample = pinnedSample ?? hoveredSample!;
                  const isPinned = Boolean(pinnedSample);
                  return (
                    <div
                      className={`absolute bottom-2 inset-x-2 rounded px-2.5 py-1.5 text-[11px] font-mono text-slate-200 flex flex-wrap items-center justify-between gap-2 ${
                        isPinned
                          ? 'bg-slate-950/95 border border-amber-400/80 shadow-lg'
                          : 'bg-slate-950/88 border border-slate-700/80'
                      }`}
                      dir="ltr"
                    >
                      <span className="inline-flex items-center gap-1.5">
                        {isPinned && (
                          <span className="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 text-[9px] font-sans font-bold">
                            مثبّت
                          </span>
                        )}
                        <span>
                          {activeSample.lat.toFixed(5)}, {activeSample.lng.toFixed(5)}
                        </span>
                      </span>
                      <span className="text-amber-300">
                        Elev {activeSample.elevationM.toFixed(1)}m · TPI {activeSample.tpiM.toFixed(2)}m · Sink{' '}
                        {activeSample.sinkDepthM.toFixed(2)}m
                      </span>
                      <span className="inline-flex items-center gap-2">
                        <span className="text-emerald-300">
                          NDMI {activeSample.ndmi.toFixed(2)} · NDVI {activeSample.ndvi.toFixed(2)}
                        </span>
                        {isPinned && (
                          <button
                            type="button"
                            onClick={(ev) => {
                              ev.stopPropagation();
                              setPinnedSample(null);
                            }}
                            title="إغلاق القراءة المثبتة"
                            className="p-0.5 rounded bg-slate-800 hover:bg-rose-500/30 text-slate-300 hover:text-rose-200"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </span>
                    </div>
                  );
                })()}
              </div>
            </div>

            {/* Right Column: Live Calibration Sliders + Selected Candidate Deep Card */}
            <div className="lg:col-span-5 space-y-4">
              {/* Weight Calibration */}
              <div className="bg-[#101622] border border-[#223044] rounded-lg p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 text-xs font-bold text-slate-200">
                    <Sliders className="w-4 h-4 text-amber-400" />
                    <span>معايرة أوزان الكشف والحساسية (فوري)</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setWeights(DEFAULT_VOID_WEIGHTS)}
                    className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-amber-300"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>افتراضي</span>
                  </button>
                </div>

                {[
                  {
                    key: 'demSinkWeight' as const,
                    label: 'وزن المنخفضات المغلقة (DEM Priority-Flood)',
                    min: 0,
                    max: 0.7,
                    step: 0.02,
                    display: `${Math.round(weights.demSinkWeight * 100)}%`,
                  },
                  {
                    key: 'spectralWeight' as const,
                    label: 'وزن التباين الطيفي الحي (Sentinel-2 ΔNDMI/ΔNDVI)',
                    min: 0,
                    max: 0.7,
                    step: 0.02,
                    display: `${Math.round(weights.spectralWeight * 100)}%`,
                  },
                  {
                    key: 'lineamentWeight' as const,
                    label: 'وزن الاصطفاف الخطي التضاريسي/الطيفي',
                    min: 0,
                    max: 0.6,
                    step: 0.02,
                    display: `${Math.round(weights.lineamentWeight * 100)}%`,
                  },
                  {
                    key: 'bermReliefWeight' as const,
                    label: 'وزن تباين الحافة والتقعّر (TPI)',
                    min: 0,
                    max: 0.5,
                    step: 0.02,
                    display: `${Math.round(weights.bermReliefWeight * 100)}%`,
                  },
                  {
                    key: 'minThresholdPct' as const,
                    label: 'عتبة إظهار الشذوذات السطحية',
                    min: 30,
                    max: 75,
                    step: 1,
                    display: `${weights.minThresholdPct}%`,
                  },
                ].map((slider) => (
                  <div key={slider.key} className="space-y-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-slate-300">{slider.label}</span>
                      <span className="font-mono text-amber-300 tabular-nums">{slider.display}</span>
                    </div>
                    <input
                      type="range"
                      min={slider.min}
                      max={slider.max}
                      step={slider.step}
                      value={weights[slider.key]}
                      onChange={(e) =>
                        setWeights((prev) => ({
                          ...prev,
                          [slider.key]: Number(e.target.value),
                        }))
                      }
                      className="w-full accent-amber-400"
                    />
                  </div>
                ))}

                {/* Strictly Measured Satellite Filter Controls (DEM + Deep Moisture + Live Sentinel-2) */}
                <div className="pt-3 border-t border-[#1E2A3C] space-y-2.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="font-bold text-emerald-300">
                      تصفية صارمة بالقياسات الفيزيائية فقط
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setMinMeasuredSinkM(0);
                        setMinMeasuredAbsTpiM(0);
                        setOnlyMultiEvidence(true);
                        setOnlyLiveSentinel2Backed(false);
                      }}
                      className="text-[10.5px] text-slate-400 hover:text-amber-300"
                    >
                      ضبط قياسي
                    </button>
                  </div>

                  {rawData.soilMoistureSummary && (
                    <div className="bg-[#080C12] border border-cyan-500/30 rounded p-2 text-[11px] flex items-center justify-between gap-2 font-mono tabular-nums">
                      <span className="text-cyan-300 font-sans">الرطوبة العميقة ERA5-Land:</span>
                      <span className="text-slate-200">
                        عميقة <strong className="text-cyan-300">{rawData.soilMoistureSummary.deepMoisturePct}%</strong> · سطحية {rawData.soilMoistureSummary.surfaceMoisturePct}% (Δ{' '}
                        {rawData.soilMoistureSummary.deepGradientPct >= 0 ? '+' : ''}
                        {rawData.soilMoistureSummary.deepGradientPct}%)
                      </span>
                    </div>
                  )}

                  <div className="grid grid-cols-2 gap-2 text-[11px]">
                    <label className="space-y-1">
                      <div className="flex justify-between">
                        <span className="text-slate-400">أدنى منخفض DEM</span>
                        <span className="font-mono text-sky-300 tabular-nums">{minMeasuredSinkM.toFixed(1)}م</span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={2.5}
                        step={0.1}
                        value={minMeasuredSinkM}
                        onChange={(e) => setMinMeasuredSinkM(Number(e.target.value))}
                        className="w-full accent-sky-400"
                      />
                    </label>
                    <label className="space-y-1">
                      <div className="flex justify-between">
                        <span className="text-slate-400">أدنى تباين |TPI|</span>
                        <span className="font-mono text-sky-300 tabular-nums">{minMeasuredAbsTpiM.toFixed(1)}م</span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={3.0}
                        step={0.1}
                        value={minMeasuredAbsTpiM}
                        onChange={(e) => setMinMeasuredAbsTpiM(Number(e.target.value))}
                        className="w-full accent-sky-400"
                      />
                    </label>
                  </div>

                  <div className="grid grid-cols-2 gap-1.5 text-[10.5px]">
                    <button
                      type="button"
                      onClick={() => setOnlyMultiEvidence((v) => !v)}
                      className={`px-2 py-1.5 rounded border font-semibold transition-colors ${
                        onlyMultiEvidence
                          ? 'bg-emerald-500/15 border-emerald-400/60 text-emerald-200'
                          : 'bg-[#080C12] border-[#1E2A3C] text-slate-400'
                      }`}
                    >
                      متعدد الأدلة (≥2/4): {onlyMultiEvidence ? 'نعم' : 'الكل'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setOnlyLiveSentinel2Backed((v) => !v)}
                      className={`px-2 py-1.5 rounded border font-semibold transition-colors ${
                        onlyLiveSentinel2Backed
                          ? 'bg-sky-500/15 border-sky-400/60 text-sky-200'
                          : 'bg-[#080C12] border-[#1E2A3C] text-slate-400'
                      }`}
                    >
                      Sentinel-2 حي فقط: {onlyLiveSentinel2Backed ? 'إلزامي' : 'اختياري'}
                    </button>
                  </div>
                </div>
              </div>

              {/* Selected Candidate Detailed Inspector */}
              {selectedCandidate ? (
                <div className="bg-[#101622] border border-amber-500/40 rounded-lg p-4 space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-2 mb-1">
                        <span
                          className="w-2.5 h-2.5 rounded-full inline-block"
                          style={{ backgroundColor: CATEGORY_COLORS[selectedCandidate.category] }}
                        />
                        <span className="text-[11px] font-semibold text-slate-300">
                          {CATEGORY_SHORT_AR[selectedCandidate.category]}
                        </span>
                        <span
                          className={`px-1.5 py-0.5 rounded border text-[10px] font-bold ${
                            selectedCandidate.detectionTier === 'standard'
                              ? 'bg-sky-500/15 border-sky-400/50 text-sky-200'
                              : 'bg-emerald-500/15 border-emerald-400/50 text-emerald-200'
                          }`}
                        >
                          {selectedCandidate.detectionTier === 'standard'
                            ? 'عادي · حساسية عالية'
                            : 'مشدّد · متعدد الأدلة'}
                        </span>
                        {selectedCandidate.visualVerified && (
                          <span className="px-1.5 py-0.5 rounded bg-cyan-500/20 border border-cyan-400/40 text-cyan-200 text-[10px] font-semibold">
                            متطابق بصرياً RGB/CORONA
                          </span>
                        )}
                      </div>
                      <h3 className="text-base font-bold text-slate-100">{selectedCandidate.label}</h3>
                    </div>
                    <span className="px-2.5 py-1 rounded bg-amber-500/20 border border-amber-400/50 text-amber-200 font-mono text-sm font-bold">
                      {selectedCandidate.scorePct}%
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-2 text-xs">
                    <div className="bg-[#080C12] border border-[#1E2A3C] rounded p-2">
                      <div className="text-[10px] text-slate-500">الإحداثيات الدقيقة (منعّمة دون-البكسل)</div>
                      <div className="font-mono text-slate-200 text-[11px]" dir="ltr">
                        {selectedCandidate.lat.toFixed(6)}, {selectedCandidate.lng.toFixed(6)}
                        {typeof selectedCandidate.positionalErrorM === 'number'
                          ? ` (±${selectedCandidate.positionalErrorM}m)`
                          : ''}
                      </div>
                    </div>
                    <div className="bg-[#080C12] border border-[#1E2A3C] rounded p-2">
                      <div className="text-[10px] text-slate-500">القياسات السطحية (DEM + طيف)</div>
                      <div className="font-mono text-amber-300 text-[11px]">
                        منخفض سطحي {selectedCandidate.sinkDepthM}م · TPI {selectedCandidate.tpiM}م · نطاق ~{selectedCandidate.lengthM}م
                      </div>
                    </div>
                  </div>

                  {(selectedCandidate.militarySignatureAr ||
                    typeof selectedCandidate.multiEvidenceCount === 'number' ||
                    typeof selectedCandidate.falsePositiveRiskPct === 'number') && (
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      {selectedCandidate.militarySignatureAr && (
                        <span className="px-2 py-0.5 rounded bg-amber-500/15 border border-amber-500/40 text-amber-200 font-semibold">
                          {selectedCandidate.militarySignatureAr}
                        </span>
                      )}
                      {typeof selectedCandidate.multiEvidenceCount === 'number' && (
                        <span className="px-2 py-0.5 rounded bg-cyan-500/15 border border-cyan-500/40 text-cyan-200 font-mono">
                          تطابق {selectedCandidate.multiEvidenceCount}/4 أدلة فيزيائية
                        </span>
                      )}
                      {typeof selectedCandidate.falsePositiveRiskPct === 'number' && (
                        <span
                          className={`px-2 py-0.5 rounded border font-mono ${
                            selectedCandidate.falsePositiveRiskPct <= 24
                              ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                              : 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                          }`}
                        >
                          احتمال إيجابية كاذبة: {selectedCandidate.falsePositiveRiskPct}%
                        </span>
                      )}
                    </div>
                  )}

                  <p className="text-xs text-slate-300 leading-relaxed">
                    <strong className="text-slate-100">سبب الرصد المقاس: </strong>
                    {selectedCandidate.diagnosticReasonAr}
                  </p>
                  <p className="text-xs text-emerald-300/90 leading-relaxed bg-emerald-950/25 border border-emerald-500/25 rounded p-2.5">
                    <strong>بروتوكول التحقق الميداني: </strong>
                    {selectedCandidate.fieldProtocolAr}
                  </p>

                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    {onSyncVoidsTo3D && (
                      <button
                        type="button"
                        onClick={() =>
                          onSyncVoidsTo3D(
                            filteredCandidates,
                            rawData.radiusMeters,
                            selectedCandidate.id
                          )
                        }
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold rounded bg-amber-500 hover:bg-amber-400 text-slate-950"
                      >
                        <Box className="w-3.5 h-3.5" />
                        <span>فحص في 3D</span>
                      </button>
                    )}
                    {onProjectPointToMap && (
                      <button
                        type="button"
                        onClick={() => handleProjectCandidate(selectedCandidate)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded bg-[#162032] hover:bg-[#1E2E47] border border-cyan-500/40 text-cyan-200"
                      >
                        <MapPin className="w-3.5 h-3.5" />
                        <span>
                          {projectedFeedbackId === selectedCandidate.id
                            ? 'تم الإسقاط على 2D ✓'
                            : 'إسقاط على الخريطة 2D'}
                        </span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() =>
                        onSelectCoordinates({
                          lat: selectedCandidate.lat,
                          lng: selectedCandidate.lng,
                        })
                      }
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded bg-[#080C12] hover:bg-[#162032] border border-[#223044] text-slate-300"
                    >
                      <Navigation className="w-3.5 h-3.5 text-amber-400" />
                      <span>توسيط الموقع</span>
                    </button>
                  </div>
                </div>
              ) : (
                <div className="bg-[#101622] border border-[#223044] rounded-lg p-6 text-center space-y-2">
                  <ShieldAlert className="w-7 h-7 text-slate-500 mx-auto" />
                  <p className="text-sm font-semibold text-slate-300">
                    لا توجد شذوذات مقاسة تتجاوز عتبة {weights.minThresholdPct}% وفلاتر DEM/الطيف النشطة
                  </p>
                  <p className="text-xs text-slate-500">
                    الأرض متجانسة فيزيائياً ضمن هذه العتبات الصارمة ولا توجد مؤشرات فضائية كافية لتسجيل شذوذ سطحي حقيقي.
                  </p>
                </div>
              )}
            </div>
          </div>

          {/* Ranked Candidates Grid */}
          <div className="bg-[#101622] border border-[#223044] rounded-lg p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-base font-bold text-slate-100">
                قائمة الفراغات والممرات والشذوذات المرتبة ({filteredCandidates.length})
              </h2>
              <div className="flex flex-wrap items-center gap-1.5">
                {(
                  [
                    ['all', 'الكل'],
                    ['bunker_revetment', 'تقعّرات وحواف'],
                    ['backfilled_corridor', 'امتدادات خطية'],
                    ['burial_shaft_cemetery', 'تباينات طيفية'],
                    ['karst_lava_cavity', 'منخفضات مغلقة'],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setCategoryFilter(key)}
                    className={`px-2.5 py-1 text-xs rounded border transition-colors ${
                      categoryFilter === key
                        ? 'bg-amber-500/20 border-amber-400 text-amber-200 font-semibold'
                        : 'bg-[#080C12] border-[#223044] text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {filteredCandidates.length === 0 ? (
              <div className="text-center py-8 text-xs text-slate-400">
                لا توجد نتائج مطابقة لهذا التصنيف ضمن العتبة الحالية.
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
                {filteredCandidates.map((cand, idx) => {
                  const isSel = cand.id === selectedCandidate?.id;
                  return (
                    <div
                      key={cand.id}
                      onClick={() => setSelectedCandidateId(cand.id)}
                      className={`cursor-pointer rounded-lg p-3.5 border transition-colors space-y-2.5 ${
                        isSel
                          ? 'bg-[#162032] border-amber-400/70'
                          : 'bg-[#0B111C] border-[#1F2C40] hover:border-slate-600'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <span
                            className={`w-6 h-6 rounded-full flex items-center justify-center text-[10.5px] font-mono font-bold shrink-0 ${
                              cand.detectionTier === 'standard'
                                ? 'bg-sky-500/25 border border-dashed border-sky-400 text-sky-200'
                                : 'text-slate-950'
                            }`}
                            style={
                              cand.detectionTier === 'standard'
                                ? undefined
                                : { backgroundColor: CATEGORY_COLORS[cand.category] }
                            }
                          >
                            {cand.detectionTier === 'standard' ? `ع${idx + 1}` : idx + 1}
                          </span>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="text-xs font-bold text-slate-100 truncate">
                                {cand.label}
                              </span>
                              <span
                                className={`px-1.5 py-0.5 rounded border text-[9.5px] font-bold shrink-0 ${
                                  cand.detectionTier === 'standard'
                                    ? 'bg-sky-500/15 border-sky-400/40 text-sky-300'
                                    : 'bg-emerald-500/15 border-emerald-400/40 text-emerald-300'
                                }`}
                              >
                                {cand.detectionTier === 'standard' ? 'عادي' : 'مشدّد'}
                              </span>
                            </div>
                            <div className="text-[10px] text-slate-400">
                              {CATEGORY_SHORT_AR[cand.category]} · محور {cand.orientationDeg}°
                            </div>
                          </div>
                        </div>
                        <span className="font-mono text-xs font-bold text-amber-300 shrink-0">
                          {cand.scorePct}%
                        </span>
                      </div>

                      <div className="flex flex-wrap gap-1.5 text-[10px] font-mono">
                        <span className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700 text-slate-300">
                          نطاق ~{cand.lengthM}م
                        </span>
                        <span className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700 text-amber-300">
                          {cand.sinkDepthM > 0 ? `منخفض DEM ${cand.sinkDepthM}م` : 'بدون منخفض DEM'}
                        </span>
                        <span className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700 text-sky-300">
                          TPI {cand.tpiM}م
                        </span>
                        <span className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700 text-emerald-300">
                          ΔNDMI {cand.ndmiDelta >= 0 ? '+' : ''}
                          {cand.ndmiDelta}
                        </span>
                        {cand.visualVerified && (
                          <span className="px-1.5 py-0.5 rounded bg-cyan-500/20 border border-cyan-400/40 text-cyan-200">
                            بصري ✓
                          </span>
                        )}
                      </div>

                      <p className="text-[11px] text-slate-400 line-clamp-2 leading-relaxed">
                        {cand.diagnosticReasonAr}
                      </p>

                      <div className="flex items-center justify-between pt-1 border-t border-[#1D2A3D]">
                        <span className="font-mono text-[10px] text-slate-500" dir="ltr">
                          {cand.lat.toFixed(5)}, {cand.lng.toFixed(5)}
                        </span>
                        <div className="flex items-center gap-1.5">
                          {onProjectPointToMap && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleProjectCandidate(cand);
                              }}
                              className="px-2 py-0.5 text-[10px] font-semibold rounded bg-[#162032] border border-cyan-500/40 text-cyan-300 hover:bg-cyan-500/15"
                            >
                              {projectedFeedbackId === cand.id ? 'تم ✓' : 'إسقاط 2D'}
                            </button>
                          )}
                          {onSyncVoidsTo3D && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onSyncVoidsTo3D(filteredCandidates, rawData.radiusMeters, cand.id);
                              }}
                              className="px-2 py-0.5 text-[10px] font-semibold rounded bg-amber-500/20 border border-amber-400/50 text-amber-200 hover:bg-amber-500/30"
                            >
                              عرض 3D
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
