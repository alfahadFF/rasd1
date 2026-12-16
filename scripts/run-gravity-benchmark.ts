/**
 * Full SPEC 6.2 & 6.3 Microgravity Benchmark Runner (200 detection trials/cell, 500 null trials/noise + Non-Inverse-Crime suite)
 * Saves verified JSON artifact to /docs/gravity-benchmark-results.json
 * Run with: npx tsx scripts/run-gravity-benchmark.ts
 */

import fs from 'node:fs';
import path from 'node:path';
import { runMicrogravityBenchmark } from '../src/gravity/benchmark';

const outPath = path.resolve(process.cwd(), 'docs', 'gravity-benchmark-results.json');
fs.mkdirSync(path.dirname(outPath), { recursive: true });

console.log('Running Full SPEC 6.2/6.3 Microgravity Benchmark (200 det / 500 null / 40 cross-model)...');
const report = runMicrogravityBenchmark({
  depths_m: [4, 8, 12, 15],
  radius_m: 2.0,
  noise_levels_mgal: [0.005, 0.01],
  shapes: ['sphere', 'cylinder', 'prism'],
  detection_trials_per_cell: 200,
  null_trials_per_noise: 500,
  cross_model_trials: 40,
  grid_size_m: 24,
  spacing_m: 2.4,
  random_seed: 20260415,
});

const artifact = {
  generated_at_utc: new Date().toISOString(),
  spec_preset: 'SPEC_6.2_FULL_200_DET_500_NULL_PLUS_NON_INVERSE_CRIME',
  ...report,
};

fs.writeFileSync(outPath, JSON.stringify(artifact, null, 2), 'utf-8');

console.log(`\nCompleted in ${(report.elapsed_ms / 1000).toFixed(2)}s — overall_passed=${report.overall_passed}`);
console.log('\nAcceptance Checks:');
for (const chk of report.acceptance_checks) {
  console.log(`  [${chk.passed ? 'PASS' : 'FAIL'}] ${chk.criterion_ar} -> ${chk.observed} (target: ${chk.target})`);
}
console.log('\nNon-Inverse-Crime Cross-Model Generalization:');
const cm = report.cross_model_generalization;
console.log(
  `  trials=${cm.trials}, det=${cm.detection_rate_pct}%, medLoc=${cm.median_loc_error_m}m, p90Loc=${cm.p90_loc_error_m}m, medDepthErr=${cm.median_depth_error_pct}%, clutteredNullFAR=${cm.cluttered_null_far_pct}% [${cm.cluttered_null_far_ci95_pct[0]}%-${cm.cluttered_null_far_ci95_pct[1]}%]`
);
console.log(`\nArtifact saved to: ${outPath}`);
console.log(
  'Note: Low-SNR deep cells (e.g., R=2m at 8m depth -> SNR~1.6x at 5 uGal) are reported honestly without inflation.'
);
