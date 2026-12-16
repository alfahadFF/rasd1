import { useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Droplets,
  Filter,
  Mountain,
  RotateCcw,
  Satellite,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import {
  auditSiteReportPhysics,
  DEFAULT_MEASURED_PHYSICAL_FILTER,
  type MeasuredPhysicalFilterConfig,
  type PhysicalCrossSectionSample,
} from '../utils/physicalCalibration';
import type { SiteAnalysisReport } from '../types/geo';

interface PhysicalCalibrationPanelProps {
  report: SiteAnalysisReport;
  filter: MeasuredPhysicalFilterConfig;
  onChangeFilter: (next: MeasuredPhysicalFilterConfig) => void;
}

export function PhysicalCalibrationPanel({
  report,
  filter,
  onChangeFilter,
}: PhysicalCalibrationPanelProps) {
  const [selectedCellIdx, setSelectedCellIdx] = useState<number>(4);

  const summary = useMemo(
    () => auditSiteReportPhysics(report, filter),
    [report, filter]
  );

  const selectedCrossSample: PhysicalCrossSectionSample | null =
    summary.crossSectionEW[selectedCellIdx] ?? summary.crossSectionEW[0] ?? null;

  // Build SVG coordinates for the DEM elevation vs Deep Moisture Equilibrium cross-section
  const chartGeom = useMemo(() => {
    const samples = summary.crossSectionEW;
    const W = 540;
    const H = 190;
    const padL = 42;
    const padR = 42;
    const padT = 18;
    const padB = 26;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    if (samples.length === 0) {
      return {
        W,
        H,
        padL,
        padR,
        padT,
        padB,
        elevPath: '',
        elevArea: '',
        expectedMoistPath: '',
        measuredMoistY: padT + plotH / 2,
        points: [] as {
          idx: number;
          x: number;
          yElev: number;
          yExpMoist: number;
          sample: PhysicalCrossSectionSample;
        }[],
        minElev: 0,
        maxElev: 1,
        minMoist: 0,
        maxMoist: 60,
      };
    }

    const elevVals = samples.map((s) => s.elevationM);
    const minElevRaw = Math.min(...elevVals);
    const maxElevRaw = Math.max(...elevVals);
    const elevSpan = Math.max(2, maxElevRaw - minElevRaw);
    const minElev = minElevRaw - elevSpan * 0.15;
    const maxElev = maxElevRaw + elevSpan * 0.15;

    const moistVals = [
      summary.deepMoisturePct,
      summary.surfaceMoisturePct,
      ...samples.map((s) => s.expectedDeepMoisturePct),
    ];
    const minMoist = Math.max(0, Math.floor(Math.min(...moistVals) - 6));
    const maxMoist = Math.min(90, Math.ceil(Math.max(...moistVals) + 6));
    const moistSpan = Math.max(10, maxMoist - minMoist);

    const xFor = (i: number) =>
      padL + (samples.length > 1 ? (i / (samples.length - 1)) * plotW : plotW / 2);
    const yElevFor = (z: number) =>
      padT + plotH - ((z - minElev) / (maxElev - minElev)) * plotH;
    const yMoistFor = (m: number) =>
      padT + plotH - ((m - minMoist) / moistSpan) * plotH;

    const points = samples.map((s, idx) => ({
      idx,
      x: xFor(idx),
      yElev: yElevFor(s.elevationM),
      yExpMoist: yMoistFor(s.expectedDeepMoisturePct),
      sample: s,
    }));

    const elevPath = points
      .map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.yElev.toFixed(1)}`)
      .join(' ');
    const elevArea = `${elevPath} L ${points[points.length - 1].x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${points[0].x.toFixed(1)} ${(padT + plotH).toFixed(1)} Z`;
    const expectedMoistPath = points
      .map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.yExpMoist.toFixed(1)}`)
      .join(' ');

    return {
      W,
      H,
      padL,
      padR,
      padT,
      padB,
      elevPath,
      elevArea,
      expectedMoistPath,
      measuredMoistY: yMoistFor(summary.deepMoisturePct),
      points,
      minElev,
      maxElev,
      minMoist,
      maxMoist,
    };
  }, [summary]);

  const verdictStyle =
    summary.siteIntegrityStatus === 'clean_verified_anomalies'
      ? 'bg-emerald-950/35 border-emerald-500/45 text-emerald-100'
      : summary.siteIntegrityStatus === 'filtered_uncorroborated_estimates'
        ? 'bg-amber-950/35 border-amber-500/45 text-amber-100'
        : 'bg-sky-950/35 border-sky-500/45 text-sky-100';

  return (
    <div className="space-y-4">
      {/* 1. Anti-Hallucination & Physical Integrity Verdict Banner */}
      <section className={`rounded-md border p-4 space-y-3 ${verdictStyle}`}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1 max-w-3xl">
            <div className="flex items-center gap-2 text-sm font-bold">
              <ShieldCheck className="w-4 h-4 shrink-0" />
              <span>أداة المعايرة الفيزيائية — مقارنة الرطوبة العميقة (Deep Moisture) مع نموذج الارتفاعات (DEM)</span>
            </div>
            <p className="text-xs leading-relaxed opacity-95">
              {summary.siteIntegrityVerdictAr}
            </p>
          </div>

          <div className="flex items-center gap-3 shrink-0 bg-[#080C12]/70 border border-white/10 rounded px-3 py-2">
            <div className="text-right">
              <div className="text-[10px] text-slate-400">مؤشر سلامة القياس الفيزيائي</div>
              <div className="text-lg font-mono font-bold tabular-nums text-emerald-300">
                {summary.physicalIntegrityScorePct}%
              </div>
            </div>
            <div className="h-8 w-px bg-slate-700" />
            <div className="text-right">
              <div className="text-[10px] text-slate-400">نتيجة التصفية الصارمة</div>
              <div className="text-xs font-mono tabular-nums">
                <span className="text-emerald-300 font-bold">{summary.passedFilterCount}</span>
                <span className="text-slate-400"> مقبول</span>
                {summary.filteredOutCount > 0 && (
                  <>
                    <span className="text-slate-600 mx-1">·</span>
                    <span className="text-rose-300 font-bold">{summary.filteredOutCount}</span>
                    <span className="text-slate-400"> مُستبعد</span>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* 3 Measured Satellite Pillars Strip */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5 text-xs">
          <div className="bg-[#080C12]/75 border border-[#1E2A3C] rounded p-2.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Mountain className="w-4 h-4 text-sky-400 shrink-0" />
              <div className="min-w-0">
                <div className="text-[11px] font-semibold text-slate-200">نموذج الارتفاعات DEM (9×9)</div>
                <div className="text-[10.5px] text-slate-400 font-mono tabular-nums truncate">
                  فارق {summary.demReliefM}م · {summary.demClosedSinksCount} منخفض مغلق (أقصى {summary.demMaxSinkDepthM}م)
                </div>
              </div>
            </div>
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-500/35 shrink-0">
              مقاس
            </span>
          </div>

          <div className="bg-[#080C12]/75 border border-[#1E2A3C] rounded p-2.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Droplets className="w-4 h-4 text-cyan-400 shrink-0" />
              <div className="min-w-0">
                <div className="text-[11px] font-semibold text-slate-200">الرطوبة العميقة ERA5-Land</div>
                <div className="text-[10.5px] text-slate-400 font-mono tabular-nums truncate">
                  عميقة {summary.deepMoisturePct}% · سطحية {summary.surfaceMoisturePct}% (Δ {summary.deepGradientPct >= 0 ? '+' : ''}{summary.deepGradientPct}%)
                </div>
              </div>
            </div>
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-300 border border-cyan-500/35 shrink-0">
              مقاس
            </span>
          </div>

          <div className="bg-[#080C12]/75 border border-[#1E2A3C] rounded p-2.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Satellite className="w-4 h-4 text-emerald-400 shrink-0" />
              <div className="min-w-0">
                <div className="text-[11px] font-semibold text-slate-200">طيف Sentinel-2 L2A الحي</div>
                <div className="text-[10.5px] text-slate-400 font-mono tabular-nums truncate">
                  {summary.liveSentinel2Connected
                    ? `NDVI ${summary.measuredNdvi} · NDMI ${summary.measuredNdmi} (${summary.sentinel2DateShort})`
                    : 'غير متصل — يُمنع استخدام بدائل غير طيفية'}
                </div>
              </div>
            </div>
            <span
              className={`text-[10px] font-mono px-1.5 py-0.5 rounded border shrink-0 ${
                summary.liveSentinel2Connected
                  ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
                  : 'bg-amber-500/15 text-amber-300 border-amber-500/35'
              }`}
            >
              {summary.liveSentinel2Connected ? 'حي' : 'غير متاح'}
            </span>
          </div>
        </div>
      </section>

      {/* 2. Deep Moisture Depth Column vs DEM Cross-Section Interactive Calibration */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Left: ERA5-Land Soil Moisture Depth Column + Hydraulic Consistency */}
        <div className="lg:col-span-5 bg-[#0F1622] border border-[#223044] rounded-md p-4 space-y-3.5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-bold text-cyan-300 flex items-center gap-1.5">
              <Droplets className="w-4 h-4" />
              <span>عمود الرطوبة المقاسة حسب العمق (ERA5-Land)</span>
            </h3>
            <span className="font-mono text-[10.5px] text-slate-400 tabular-nums">
              نسبة الاحتباس ×{summary.retentionRatio}
            </span>
          </div>

          <div className="space-y-2.5">
            {summary.moistureLayers.length > 0 ? (
              summary.moistureLayers.map((layer) => {
                const widthPct = Math.max(4, Math.min(100, layer.moisturePct * 1.6));
                const isDeep = layer.depthCm >= 25;
                return (
                  <div key={layer.depthLabel} className="space-y-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-slate-200 font-medium">
                        {layer.depthLabel}
                        {isDeep && (
                          <span className="text-[10px] text-cyan-400 mr-1.5">(عميق)</span>
                        )}
                      </span>
                      <span className="font-mono tabular-nums text-slate-300">
                        <strong className={isDeep ? 'text-cyan-300' : 'text-sky-300'}>
                          {layer.moisturePct.toFixed(1)}%
                        </strong>
                        <span className="text-slate-500 mx-1">·</span>
                        <span className="text-slate-400">{layer.temperatureC.toFixed(1)}°C</span>
                      </span>
                    </div>
                    <div className="h-2.5 w-full bg-[#080C12] border border-[#1E2A3C] rounded-sm overflow-hidden">
                      <div
                        className={`h-full transition-all ${
                          isDeep ? 'bg-cyan-400' : 'bg-sky-500/80'
                        }`}
                        style={{ width: `${widthPct}%` }}
                      />
                    </div>
                  </div>
                );
              })
            ) : (
              <div className="text-xs text-slate-400 bg-[#080C12] border border-[#1E2A3C] rounded p-3">
                لا تتوفر طبقات رطوبة عمودية تفصيلية؛ القيمة العميقة المقاسة: {summary.deepMoisturePct}% والسطحية: {summary.surfaceMoisturePct}%.
              </div>
            )}
          </div>

          {/* Deep Moisture vs DEM Equilibrium Verdict */}
          <div className="bg-[#080C12] border border-[#1E2A3C] rounded p-3 space-y-2">
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="font-bold text-slate-200 flex items-center gap-1.5">
                <Activity className="w-3.5 h-3.5 text-amber-400" />
                <span>اتزان الرطوبة العميقة مع DEM (TWI={summary.demMeanTwi})</span>
              </span>
              <span
                className={`font-mono font-bold tabular-nums ${
                  summary.hydraulicConsistencyStatus === 'consistent'
                    ? 'text-emerald-300'
                    : 'text-amber-300'
                }`}
              >
                فارق {summary.moistureDemResidualPct >= 0 ? '+' : ''}
                {summary.moistureDemResidualPct}%
              </span>
            </div>
            <div className="text-[11px] font-semibold text-cyan-200">
              {summary.hydraulicConsistencyLabelAr}
            </div>
            <p className="text-[11px] text-slate-400 leading-relaxed">
              {summary.hydraulicConsistencyDetailAr}
            </p>
            <div className="grid grid-cols-3 gap-1.5 pt-1 text-[10.5px] font-mono tabular-nums">
              <div className="bg-[#0F1622] border border-[#1E2A3C] rounded px-2 py-1">
                <div className="text-slate-500">المقاس عميقاً</div>
                <div className="text-cyan-300 font-bold">{summary.deepMoisturePct}%</div>
              </div>
              <div className="bg-[#0F1622] border border-[#1E2A3C] rounded px-2 py-1">
                <div className="text-slate-500">المتوقع من DEM</div>
                <div className="text-amber-300 font-bold">{summary.expectedMoistureFromDemPct}%</div>
              </div>
              <div className="bg-[#0F1622] border border-[#1E2A3C] rounded px-2 py-1">
                <div className="text-slate-500">متوسط الميل</div>
                <div className="text-sky-300 font-bold">{summary.demAverageSlopeDeg}°</div>
              </div>
            </div>
          </div>
        </div>

        {/* Right: Interactive SVG DEM Elevation & Sinks vs Deep Moisture Equilibrium Cross-Section */}
        <div className="lg:col-span-7 bg-[#0F1622] border border-[#223044] rounded-md p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-bold text-slate-100">
                مقطع المعايرة الفيزيائية (غرب ← شرق): منسوب DEM والمنخفضات مقابل خط الرطوبة العميقة
              </h3>
              <p className="text-[11px] text-slate-400 mt-0.5">
                انقر على أي نقطة على المقطع لمقارنة الارتفاع المقاس وعمق المنخفض المغلق (Priority-Flood) مع التوازن الهيدرولوجي للرطوبة العميقة.
              </p>
            </div>
          </div>

          <div className="bg-[#080C12] border border-[#1E2A3C] rounded p-2 overflow-x-auto" dir="ltr">
            <svg
              viewBox={`0 0 ${chartGeom.W} ${chartGeom.H}`}
              className="w-full h-[200px] min-w-[420px] select-none"
            >
              <defs>
                <linearGradient id="demCalibFill" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#38BDF8" stopOpacity="0.28" />
                  <stop offset="100%" stopColor="#0F172A" stopOpacity="0.02" />
                </linearGradient>
              </defs>

              {/* Horizontal grid lines */}
              {[0, 0.5, 1].map((t) => {
                const y = chartGeom.padT + t * (chartGeom.H - chartGeom.padT - chartGeom.padB);
                const zVal = chartGeom.maxElev - t * (chartGeom.maxElev - chartGeom.minElev);
                const mVal = chartGeom.maxMoist - t * (chartGeom.maxMoist - chartGeom.minMoist);
                return (
                  <g key={t}>
                    <line
                      x1={chartGeom.padL}
                      x2={chartGeom.W - chartGeom.padR}
                      y1={y}
                      y2={y}
                      stroke="#1E293B"
                      strokeDasharray="3 3"
                    />
                    <text
                      x={chartGeom.padL - 5}
                      y={y + 3}
                      textAnchor="end"
                      fill="#7DD3FC"
                      fontSize="9"
                      fontFamily="monospace"
                    >
                      {zVal.toFixed(1)}m
                    </text>
                    <text
                      x={chartGeom.W - chartGeom.padR + 5}
                      y={y + 3}
                      textAnchor="start"
                      fill="#22D3EE"
                      fontSize="9"
                      fontFamily="monospace"
                    >
                      {mVal.toFixed(0)}%
                    </text>
                  </g>
                );
              })}

              {/* DEM Area + Profile */}
              {chartGeom.elevArea && (
                <path d={chartGeom.elevArea} fill="url(#demCalibFill)" />
              )}
              {chartGeom.elevPath && (
                <path
                  d={chartGeom.elevPath}
                  fill="none"
                  stroke="#38BDF8"
                  strokeWidth="2.2"
                />
              )}

              {/* Expected Deep Moisture from DEM TWI curve */}
              {chartGeom.expectedMoistPath && (
                <path
                  d={chartGeom.expectedMoistPath}
                  fill="none"
                  stroke="#F59E0B"
                  strokeWidth="1.8"
                  strokeDasharray="5 3"
                />
              )}

              {/* Measured ERA5-Land Deep Moisture horizontal reference line */}
              <line
                x1={chartGeom.padL}
                x2={chartGeom.W - chartGeom.padR}
                y1={chartGeom.measuredMoistY}
                y2={chartGeom.measuredMoistY}
                stroke="#22D3EE"
                strokeWidth="2"
              />

              {/* Interactive Sample Nodes & Sink Highlights */}
              {chartGeom.points.map((pt) => {
                const isSel = pt.idx === selectedCellIdx;
                const hasSink = pt.sample.sinkDepthM >= filter.minDemSinkM;
                return (
                  <g
                    key={pt.idx}
                    className="cursor-pointer"
                    onClick={() => setSelectedCellIdx(pt.idx)}
                  >
                    {isSel && (
                      <line
                        x1={pt.x}
                        x2={pt.x}
                        y1={chartGeom.padT}
                        y2={chartGeom.H - chartGeom.padB}
                        stroke="#FACC15"
                        strokeOpacity="0.45"
                        strokeWidth="1.2"
                      />
                    )}
                    {hasSink && (
                      <circle
                        cx={pt.x}
                        cy={pt.yElev}
                        r={8}
                        fill="#F43F5E"
                        fillOpacity="0.22"
                        stroke="#FB7185"
                        strokeWidth="1"
                      />
                    )}
                    <circle
                      cx={pt.x}
                      cy={pt.yElev}
                      r={isSel ? 5 : 3.5}
                      fill={hasSink ? '#FB7185' : isSel ? '#FACC15' : '#38BDF8'}
                      stroke="#080C12"
                      strokeWidth="1.2"
                    />
                    <text
                      x={pt.x}
                      y={chartGeom.H - 8}
                      textAnchor="middle"
                      fill={isSel ? '#FACC15' : '#64748B'}
                      fontSize="8.5"
                      fontFamily="monospace"
                    >
                      {pt.sample.offsetM > 0 ? `+${Math.round(pt.sample.offsetM)}` : Math.round(pt.sample.offsetM)}m
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-[10.5px] text-slate-400">
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-sky-300 font-medium">━━ منسوب DEM المقاس (م)</span>
              <span className="text-cyan-300 font-medium">━━ الرطوبة العميقة المقاسة ERA5 ({summary.deepMoisturePct}%)</span>
              <span className="text-amber-300 font-medium">┄┄ التوازن الهيدرولوجي المتوقع من DEM</span>
              <span className="text-rose-300 font-medium">● منخفض DEM مغلق فوق العتبة</span>
            </div>
          </div>

          {/* Selected Cross-Section Point Telemetry Readout */}
          {selectedCrossSample && (
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 bg-[#080C12] border border-[#1E2A3C] rounded p-2.5 text-[11px] font-mono tabular-nums">
              <div>
                <div className="text-[10px] text-slate-500">الإزاحة / المنسوب</div>
                <div className="text-sky-300 font-bold">
                  {selectedCrossSample.offsetM >= 0 ? `+${selectedCrossSample.offsetM}` : selectedCrossSample.offsetM}م · {selectedCrossSample.elevationM}م
                </div>
              </div>
              <div>
                <div className="text-[10px] text-slate-500">منخفض مغلق (Sink)</div>
                <div
                  className={
                    selectedCrossSample.sinkDepthM >= filter.minDemSinkM
                      ? 'text-rose-300 font-bold'
                      : 'text-slate-300'
                  }
                >
                  {selectedCrossSample.sinkDepthM} م
                </div>
              </div>
              <div>
                <div className="text-[10px] text-slate-500">مؤشر TPI / الميل</div>
                <div className="text-slate-200">
                  {selectedCrossSample.tpiM >= 0 ? '+' : ''}
                  {selectedCrossSample.tpiM}م · {selectedCrossSample.slopeDeg}°
                </div>
              </div>
              <div>
                <div className="text-[10px] text-slate-500">مؤشر البلل TWI</div>
                <div className="text-amber-300">{selectedCrossSample.twiIndex}</div>
              </div>
              <div>
                <div className="text-[10px] text-slate-500">فارق الرطوبة عن DEM</div>
                <div
                  className={
                    Math.abs(selectedCrossSample.residualPct) >= 6
                      ? 'text-amber-300 font-bold'
                      : 'text-emerald-300 font-bold'
                  }
                >
                  {selectedCrossSample.residualPct >= 0 ? '+' : ''}
                  {selectedCrossSample.residualPct}%
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* 3. Strict Measured-Only Satellite Filtering Controls */}
      <section className="bg-[#0F1622] border border-[#223044] rounded-md p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Filter className="w-4 h-4 text-emerald-400" />
            <h3 className="text-xs font-bold text-slate-100">
              نظام الفلترة والتصفية بالقياسات الفيزيائية المقاسة حصراً (DEM · الرطوبة العميقة · Sentinel-2)
            </h3>
          </div>
          <button
            type="button"
            onClick={() => onChangeFilter(DEFAULT_MEASURED_PHYSICAL_FILTER)}
            className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-amber-300 transition-colors"
          >
            <RotateCcw className="w-3 h-3" />
            <span>استعادة الضبط الصارم</span>
          </button>
        </div>

        {/* Strict Boolean Gates */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
          <button
            type="button"
            onClick={() =>
              onChangeFilter({ ...filter, strictMeasuredOnly: !filter.strictMeasuredOnly })
            }
            className={`flex items-center justify-between px-3 py-2 rounded border text-xs font-semibold transition-colors ${
              filter.strictMeasuredOnly
                ? 'bg-emerald-500/15 border-emerald-400/70 text-emerald-200'
                : 'bg-[#080C12] border-[#1E2A3C] text-slate-400'
            }`}
          >
            <span>تصفية صارمة بالقياسات فقط</span>
            <span>{filter.strictMeasuredOnly ? 'مُفعّل' : 'متوقف'}</span>
          </button>

          <button
            type="button"
            onClick={() =>
              onChangeFilter({
                ...filter,
                hideUncorroboratedEstimates: !filter.hideUncorroboratedEstimates,
              })
            }
            className={`flex items-center justify-between px-3 py-2 rounded border text-xs font-semibold transition-colors ${
              filter.hideUncorroboratedEstimates
                ? 'bg-amber-500/15 border-amber-400/70 text-amber-200'
                : 'bg-[#080C12] border-[#1E2A3C] text-slate-400'
            }`}
          >
            <span>إخفاء التقديرات غير المقاسة</span>
            <span>{filter.hideUncorroboratedEstimates ? 'مخفية' : 'معروضة'}</span>
          </button>

          <button
            type="button"
            onClick={() =>
              onChangeFilter({
                ...filter,
                requireLiveSentinel2: !filter.requireLiveSentinel2,
              })
            }
            className={`flex items-center justify-between px-3 py-2 rounded border text-xs font-semibold transition-colors ${
              filter.requireLiveSentinel2
                ? 'bg-sky-500/15 border-sky-400/70 text-sky-200'
                : 'bg-[#080C12] border-[#1E2A3C] text-slate-400'
            }`}
          >
            <span>اشتراط طيف Sentinel-2 الحي</span>
            <span>{filter.requireLiveSentinel2 ? 'إلزامي' : 'اختياري'}</span>
          </button>
        </div>

        {/* Measured Numeric Threshold Sliders */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 text-[11px]">
          <label className="bg-[#080C12] border border-[#1E2A3C] rounded p-2.5 space-y-1.5">
            <div className="flex justify-between">
              <span className="text-slate-300">أدنى منخفض DEM</span>
              <span className="font-mono text-sky-300 tabular-nums">{filter.minDemSinkM.toFixed(2)}م</span>
            </div>
            <input
              type="range"
              min={0.2}
              max={2.5}
              step={0.05}
              value={filter.minDemSinkM}
              onChange={(e) =>
                onChangeFilter({ ...filter, minDemSinkM: Number(e.target.value) })
              }
              className="w-full accent-sky-400"
            />
          </label>

          <label className="bg-[#080C12] border border-[#1E2A3C] rounded p-2.5 space-y-1.5">
            <div className="flex justify-between">
              <span className="text-slate-300">أدنى تباين |TPI|</span>
              <span className="font-mono text-sky-300 tabular-nums">{filter.minAbsTpiM.toFixed(2)}م</span>
            </div>
            <input
              type="range"
              min={0.3}
              max={3.0}
              step={0.05}
              value={filter.minAbsTpiM}
              onChange={(e) =>
                onChangeFilter({ ...filter, minAbsTpiM: Number(e.target.value) })
              }
              className="w-full accent-sky-400"
            />
          </label>

          <label className="bg-[#080C12] border border-[#1E2A3C] rounded p-2.5 space-y-1.5">
            <div className="flex justify-between">
              <span className="text-slate-300">أدنى رطوبة عميقة</span>
              <span className="font-mono text-cyan-300 tabular-nums">{filter.minDeepMoisturePct}%</span>
            </div>
            <input
              type="range"
              min={0}
              max={45}
              step={1}
              value={filter.minDeepMoisturePct}
              onChange={(e) =>
                onChangeFilter({ ...filter, minDeepMoisturePct: Number(e.target.value) })
              }
              className="w-full accent-cyan-400"
            />
          </label>

          <label className="bg-[#080C12] border border-[#1E2A3C] rounded p-2.5 space-y-1.5">
            <div className="flex justify-between">
              <span className="text-slate-300">أقصى NDVI مكشوف</span>
              <span className="font-mono text-emerald-300 tabular-nums">{filter.maxNdviBareRock.toFixed(2)}</span>
            </div>
            <input
              type="range"
              min={0.15}
              max={0.6}
              step={0.05}
              value={filter.maxNdviBareRock}
              onChange={(e) =>
                onChangeFilter({ ...filter, maxNdviBareRock: Number(e.target.value) })
              }
              className="w-full accent-emerald-400"
            />
          </label>

          <div className="bg-[#080C12] border border-[#1E2A3C] rounded p-2.5 space-y-1.5">
            <div className="flex justify-between">
              <span className="text-slate-300">أدنى أدلة متطابقة</span>
              <span className="font-mono text-amber-300 tabular-nums">{filter.minMeasuredChecks}/3</span>
            </div>
            <div className="grid grid-cols-3 gap-1">
              {([1, 2, 3] as const).map((cnt) => (
                <button
                  key={cnt}
                  type="button"
                  onClick={() => onChangeFilter({ ...filter, minMeasuredChecks: cnt })}
                  className={`py-1 rounded border font-mono text-[11px] font-bold transition-colors ${
                    filter.minMeasuredChecks === cnt
                      ? 'bg-amber-500/20 border-amber-400 text-amber-200'
                      : 'bg-[#0F1622] border-[#1E2A3C] text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {cnt}/3
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* 4. Target-by-Target Physical Verification Audit Table */}
      <section className="bg-[#0F1622] border border-[#223044] rounded-md overflow-hidden">
        <div className="px-4 py-3 bg-[#0C121C] border-b border-[#1E2A3C] flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-bold text-slate-100">
            سجل تدقيق النقاط والتقديرات مقابل القياسات الفضائية الفعلية ({summary.targetAudits.length})
          </h3>
          <div className="flex items-center gap-3 text-[11px] font-mono tabular-nums">
            <span className="text-emerald-300">مؤيّد: {summary.corroboratedTargetsCount}</span>
            <span className="text-amber-300">دليل مفرد: {summary.weakTargetsCount}</span>
            <span className="text-rose-300">مُستبعد: {summary.uncorroboratedTargetsCount}</span>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-right text-xs">
            <thead>
              <tr className="bg-[#080C12] border-b border-[#1E2A3C] text-slate-400">
                <th className="py-2.5 px-3 font-semibold">التقدير / النقطة</th>
                <th className="py-2.5 px-3 font-semibold">DEM المقاس (Sink / TPI)</th>
                <th className="py-2.5 px-3 font-semibold">الرطوبة العميقة ERA5</th>
                <th className="py-2.5 px-3 font-semibold">طيف Sentinel-2 الحي</th>
                <th className="py-2.5 px-3 font-semibold">الحكم الفيزيائي</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1A2434]">
              {summary.targetAudits.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-7 text-center text-slate-400">
                    لا توجد تقديرات مسجّلة في هذا التقرير — الموقع نظيف تماماً وخالٍ من أي افتراضات وهمية.
                  </td>
                </tr>
              ) : (
                summary.targetAudits.map((a) => (
                  <tr
                    key={a.targetId}
                    className={
                      a.rejectedByFilter
                        ? 'bg-rose-950/15 opacity-80'
                        : 'hover:bg-[#141E2E]/60'
                    }
                  >
                    <td className="py-2.5 px-3 min-w-[200px]">
                      <div className="font-semibold text-slate-100">{a.label}</div>
                      <div className="text-[10.5px] font-mono text-slate-500" dir="ltr">
                        {a.lat.toFixed(6)}, {a.lng.toFixed(6)}
                      </div>
                      {a.reasonsAr[0] && (
                        <div className="text-[10.5px] text-slate-400 mt-0.5 leading-snug">
                          {a.reasonsAr[0]}
                        </div>
                      )}
                    </td>
                    <td className="py-2.5 px-3 whitespace-nowrap font-mono text-[11px] tabular-nums">
                      <div className={a.demMeasuredPass ? 'text-emerald-300 font-semibold' : 'text-rose-300'}>
                        {a.demMeasuredPass ? '✓' : '✗'} Sink {a.demSinkM}م · TPI {a.demTpiM >= 0 ? '+' : ''}
                        {a.demTpiM}م
                      </div>
                      <div className="text-[10px] text-slate-500">
                        منسوب {a.demElevationM}م · ميل {a.demSlopeDeg}°
                      </div>
                    </td>
                    <td className="py-2.5 px-3 whitespace-nowrap font-mono text-[11px] tabular-nums">
                      <div
                        className={
                          a.deepMoistureMeasuredPass ? 'text-cyan-300 font-semibold' : 'text-slate-400'
                        }
                      >
                        {a.deepMoistureMeasuredPass ? '✓' : '✗'} عميقة {a.deepMoisturePct}%
                      </div>
                      <div className="text-[10px] text-slate-500">
                        سطحية {a.surfaceMoisturePct}% (Δ {a.deepGradientPct >= 0 ? '+' : ''}
                        {a.deepGradientPct}%)
                      </div>
                    </td>
                    <td className="py-2.5 px-3 whitespace-nowrap font-mono text-[11px] tabular-nums">
                      {a.liveSentinel2Connected ? (
                        <div
                          className={
                            a.sentinel2MeasuredPass ? 'text-emerald-300 font-semibold' : 'text-amber-300'
                          }
                        >
                          {a.sentinel2MeasuredPass ? '✓' : '✗'} NDVI {a.liveNdvi?.toFixed(2)} · NDMI{' '}
                          {a.liveNdmi?.toFixed(2)}
                        </div>
                      ) : (
                        <span className="text-slate-500">غير متصل</span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 whitespace-nowrap">
                      {a.status === 'measured_corroborated' && !a.rejectedByFilter ? (
                        <span className="inline-flex items-center gap-1 px-2 py-1 rounded border bg-emerald-500/15 border-emerald-400/50 text-emerald-300 text-[11px] font-semibold">
                          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                          <span>{a.statusLabelAr}</span>
                        </span>
                      ) : a.status === 'single_sensor_weak' && !a.rejectedByFilter ? (
                        <span className="inline-flex items-center gap-1 px-2 py-1 rounded border bg-amber-500/15 border-amber-400/50 text-amber-300 text-[11px] font-semibold">
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                          <span>{a.statusLabelAr}</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 px-2 py-1 rounded border bg-rose-500/15 border-rose-400/50 text-rose-300 text-[11px] font-semibold">
                          <XCircle className="w-3.5 h-3.5 shrink-0" />
                          <span>{a.rejectedByFilter ? 'مُستبعد بالفلتر الصارم' : a.statusLabelAr}</span>
                        </span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
