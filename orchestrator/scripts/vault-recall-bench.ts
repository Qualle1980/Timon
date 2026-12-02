/**
 * Print a vault recall report for a local vault.
 *
 *   npx tsx scripts/vault-recall-bench.ts <vaultRoot> <cases.json>
 *
 * No real vault and no real case list are shipped with the repository.
 * The fixture under tests/fixtures is the committed yardstick.
 */
import { resolve } from 'node:path';
import { formatRecallReport, loadRecallCases, runRecallBench } from '../src/vault-recall-bench.js';

const root = process.argv[2];
const casesFile = process.argv[3];
if (!root || !casesFile) {
  console.error('usage: npx tsx scripts/vault-recall-bench.ts <vaultRoot> <cases.json>');
  process.exit(2);
}

try {
  const report = runRecallBench(resolve(root), loadRecallCases(resolve(casesFile)));
  console.log(formatRecallReport(report));
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
