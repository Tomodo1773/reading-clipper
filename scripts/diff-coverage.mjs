import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { relative } from 'node:path';

const base = process.argv[2] ?? 'origin/main';
const diff = execFileSync(
  'git',
  ['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-prefix', '--unified=0', base, '--', 'src'],
  { encoding: 'utf8' },
);

// LCOVのDAにある実行可能行だけを数える。コメント・型・削除行は分母に含めない。
const files = new Map();
let hits;
for (const line of readFileSync('coverage/lcov.info', 'utf8').split(/\r?\n/)) {
  if (line.startsWith('SF:')) {
    hits = new Map();
    files.set(relative('.', line.slice(3)).replaceAll('\\', '/'), hits);
  } else if (line.startsWith('DA:')) {
    const [number, count] = line.slice(3).split(',');
    hits.set(Number(number), Number(count));
  }
}
if (!files.size) throw new Error('LCOVにファイルがありません。test:coverage を実行してください。');

let file;
let total = 0;
const missed = [];
for (const line of diff.split('\n')) {
  if (line.startsWith('diff --git ')) file = undefined;
  // 追加されたソース行自体が「+++ 」で始まる場合もあるので、最初のヘッダーだけ読む。
  if (file === undefined && line.startsWith('+++ ')) file = line.slice(4).trimEnd();
  const hunk = /^@@ -[\d,]+ \+(\d+)(?:,(\d+))? @@/.exec(line);
  if (!hunk || !files.has(file)) continue;
  const start = Number(hunk[1]);
  const end = start + Number(hunk[2] ?? 1);
  for (let n = start; n < end; n++) {
    const count = files.get(file).get(n);
    if (count === undefined) continue;
    total++;
    if (count === 0) missed.push(`${file}:${n}`);
  }
}

const covered = total - missed.length;
const score = total
  ? `${((100 * covered) / total).toFixed(1)}%（${covered}/${total}行）`
  : '計測対象の変更行なし';
const report = [`差分行カバレッジ　${score}　目安80%`];
if (missed.length) report.push('未実行行（先頭30件）', ...missed.slice(0, 30));
const message = report.join('\n');
console.log(message);
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, message.replaceAll('\n', '  \n') + '\n');
}
if (covered < 0.8 * total) {
  console.warn('::warning::差分行カバレッジが80%未満です。未実行行をジョブのサマリーで確認してください。');
}
