import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseSync } from 'oxc-parser';
import { unstable_readConfig as readConfig } from 'wrangler';

function parse(file: string) {
  const result = parseSync(file, readFileSync(file, 'utf8'));
  assert.equal(result.errors.length, 0, `${file}: ${result.errors[0]?.message}`);
  return result;
}

// 通常のimportのほか、別ファイルからの再exportも依存として数える。
function checkImports(file: string, allowed: string[], allowTypes = false) {
  const { staticImports, staticExports, dynamicImports } = parse(file).module;
  assert.equal(dynamicImports.length, 0, `${file}: 境界を迂回する動的importは禁止`);
  const dependencies = [
    ...staticImports
      .filter(({ entries }) => !allowTypes || !entries.length || entries.some((entry) => !entry.isType))
      .map((item) => item.moduleRequest.value),
    ...staticExports.flatMap(({ entries }) =>
      entries.flatMap((entry) =>
        entry.moduleRequest && !(allowTypes && entry.isType) ? [entry.moduleRequest.value] : [],
      ),
    ),
  ];
  for (const name of dependencies) {
    assert(
      allowed.includes(name),
      `${file}: ${name} は参照不可。許可する依存は ${allowed.join(', ') || 'なし'}`,
    );
  }
}

// NodeでのバックフィルとWorkersのどちらからも変換器を単独で利用できること。
checkImports('src/excerpt.ts', []);
checkImports('src/html.ts', []);

const core = readConfig({ config: 'wrangler.jsonc' });
assert(core.main && core.name, 'wrangler.jsonc: Coreのmainとnameが必要');
const exports = parse(core.main).module.staticExports.flatMap(({ entries }) =>
  entries.filter((entry) => !entry.isType).map((entry) => entry.exportName.name),
);

// ADR 0036。公開境界から実処理を呼ぶ経路は、用途ごとに分けたCore RPCだけにする。
for (const [config, entrypoint] of [
  ['wrangler.web.jsonc', 'CoreWebEntrypoint'],
  ['wrangler.mcp.jsonc', 'CoreMcpEntrypoint'],
] as const) {
  const edge = readConfig({ config });
  assert(edge.main, `${config}: Workerのmainが必要`);
  assert(exports.includes(entrypoint), `${core.main}: ${entrypoint} をexportすること`);
  assert.deepEqual(
    edge.services,
    [{ binding: 'CORE', service: core.name, entrypoint }],
    `${config}: COREを${entrypoint}に接続すること`,
  );
  assert(
    !edge.d1_databases.length &&
      !edge.durable_objects.bindings.length &&
      !edge.queues.producers?.length &&
      !edge.queues.consumers?.length,
    `${config}: D1・DO・QueueはCoreにのみ置くこと`,
  );
  if (entrypoint === 'CoreMcpEntrypoint') {
    assert(!edge.assets, `${config}: Static Assetsはctx.accessと両立しないためWebに置くこと`);
    checkImports(edge.main, ['@modelcontextprotocol/server', './tool-contract'], true);
  } else {
    assert(edge.assets?.directory, 'WebのStatic Assetsが未設定');
    assert.equal(resolve(edge.assets.directory), resolve('public'), 'Webの配信元はpublicにすること');
    checkImports(edge.main, [], true);
  }
}
checkImports('src/tool-contract.ts', ['zod'], true);

// Queueの振り分け・再試行の上限は実装と設定の両方に現れる。コメントや書式に依存せず比較する。
function constant(file: string, name: string) {
  for (const statement of parse(file).program.body) {
    const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
    if (declaration?.type !== 'VariableDeclaration' || declaration.kind !== 'const') continue;
    for (const { id, init } of declaration.declarations) {
      if (id.type === 'Identifier' && id.name === name && init?.type === 'Literal') return init.value;
    }
  }
  throw new Error(`${file}: 定数 ${name} を検査できない`);
}

const { producers = [], consumers = [] } = core.queues;
assert.deepEqual(producers.map(({ binding }) => binding).sort(), ['CLIP_QUEUE', 'TRANSLATE_QUEUE']);
assert.equal(consumers.length, producers.length, 'wrangler.jsonc: 各Queueにconsumerを1つずつ設定すること');
assert.equal(new Set(producers.map(({ queue }) => queue)).size, 2, '会話と翻訳は別Queueにすること');
for (const { binding, queue } of producers) {
  const consumer = consumers.find((candidate) => candidate.queue === queue);
  assert(consumer, `wrangler.jsonc: ${binding} の送信先 ${queue} にconsumerがない`);
  assert(
    consumer.max_concurrency === 1 && consumer.max_batch_size === 1,
    `${queue}: 1件ずつ直列で処理すること`,
  );
  if (binding === 'TRANSLATE_QUEUE') {
    assert.equal(
      queue,
      constant('src/translate.ts', 'TRANSLATION_QUEUE'),
      '翻訳Queue名と振り分け条件が不一致',
    );
  } else {
    assert.equal(
      consumer.max_retries,
      constant('src/processor.ts', 'MAX_QUEUE_RETRIES'),
      '会話Queueの再試行上限と失敗通知の条件が不一致',
    );
  }
}

const schema = readFileSync('schema.sql', 'utf8')
  .replace(/--[^\n]*/g, '')
  .trim();
assert.match(
  schema,
  /^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+clips\s*\([^;]+\)\s*;?$/i,
  'schema.sql: CREATE TABLE IF NOT EXISTS clips の1文だけを置くこと',
);
