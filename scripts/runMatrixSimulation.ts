import { loadWorkspace } from '../server/store.ts';
import { runMatrixSimulation } from '../server/matrixSimulation.ts';

const liveState = loadWorkspace();
const report = runMatrixSimulation(liveState);

console.log(`\n=== FlimfyBox 3-Layer Memory & Decision Matrix Simulation ===`);
console.log(`Timestamp: ${report.generatedAt}`);
console.log(`Dimensions: ${report.dimensionsCovered.join(' | ')}`);
console.log(`Score: ${report.passedCount}/${report.totalScenarios} passed (${report.passRatePct}%)\n`);

for (const s of report.scenarios) {
  const badge = s.passed ? 'PASS' : 'FAIL';
  console.log(`[${badge}] ${s.id} (${s.dimension}) — ${s.title}`);
  console.log(`       Expected: ${s.expected}`);
  console.log(`       Actual:   ${s.actual}`);
}

console.log('\nMatrix Possibilities Summary:');
for (const line of report.possibilitiesSummary) {
  console.log(`- ${line}`);
}

if (report.failedCount > 0) {
  process.exit(1);
}
