// 作業中のファイルに触れず、純粋関数に既知の誤りを1件ずつ入れる。
// 実行環境や構文のエラーでテストが落ちた場合は検出成功に数えない。
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const mutations = [
  ['url', 'total + size > maxBytes', 'total + size >= maxBytes'],
  ['url', "url.hash = '';", 'url.hash = url.hash;'],
  ['url', '.every((term)', '.some((term)'],
  ['excerpt', 'EXCERPT_CHARS = 100', 'EXCERPT_CHARS = 99'],
  ['excerpt', 'heading.trim() === title.trim()', 'heading.trim() !== title.trim()'],
];

const dir = mkdtempSync(resolve('.mutation-'));

let runNumber = 0;
function runTests() {
  const output = `results-${runNumber++}.json`;
  const result = spawnSync(
    process.execPath,
    [resolve('node_modules/vitest/vitest.mjs'), 'run', '--reporter=json', '--outputFile', output],
    {
      cwd: dir,
      encoding: 'utf8',
      timeout: 60_000,
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0 && result.status !== 1) throw new Error(result.stderr || 'Vitest terminated');
  if (result.stderr) console.error(result.stderr);
  const report = JSON.parse(readFileSync(join(dir, output), 'utf8'));
  if (
    report.testResults.length !== 3 ||
    report.testResults.some((suite) => !suite.assertionResults.length) ||
    report.numTotalTests !== report.numPassedTests + report.numFailedTests ||
    report.success !== (result.status === 0) ||
    report.success !== (report.numFailedTests === 0)
  ) {
    throw new Error(`Incomplete Vitest run: ${result.stderr}\n${result.stdout}`);
  }
  return report;
}

try {
  // 変異テストはNodeだけで実行し、Workers環境やsecretに依存させない。
  writeFileSync(join(dir, 'vitest.config.mjs'), 'export default {}');
  for (const folder of ['src', 'test']) mkdirSync(join(dir, folder));
  for (const file of [
    'src/errors.ts',
    'src/url.ts',
    'src/excerpt.ts',
    'test/url.test.ts',
    'test/excerpt.test.ts',
    'test/properties.test.ts',
  ]) {
    copyFileSync(file, join(dir, file));
  }
  const baseline = runTests();
  if (!baseline.success) throw new Error(`Baseline failed: ${JSON.stringify(baseline.testResults)}`);

  for (const [name, before, after] of mutations) {
    const file = join(dir, 'src', `${name}.ts`);
    const source = readFileSync(file, 'utf8');
    if (source.split(before).length !== 2) throw new Error(`Update mutation target: ${name}.ts ${before}`);
    writeFileSync(file, source.replace(before, after));
    const report = runTests();
    writeFileSync(file, source);
    if (report.numTotalTests !== baseline.numTotalTests) throw new Error('Test count changed');
    const failure = report.testResults
      .flatMap((suite) => suite.assertionResults)
      .find(
        (test) =>
          test.status === 'failed' &&
          test.failureMessages.some((message) => message.includes('AssertionError')),
      );
    if (!failure) throw new Error(`No assertion detected ${name}.ts: ${before} -> ${after}`);
    console.log(`Detected ${name}.ts: ${before} -> ${after} (${failure.fullName})`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
