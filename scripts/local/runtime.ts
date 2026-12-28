import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { convertV4MiniflareOptions, Miniflare, type V4WorkerOptions } from 'miniflare';
import { unstable_readConfig as readConfig } from 'wrangler';
import { Fakes, signingSecret } from './fakes.ts';

const core = readConfig({ config: 'wrangler.jsonc' });
const web = readConfig({ config: 'wrangler.web.jsonc' });
const mcp = readConfig({ config: 'wrangler.mcp.jsonc' });
const email = 'owner@example.com';
export const mcpHost = 'mcp.example.com';

// 本番のmainとService Bindingを読む。ビルド結果やキー、ストレージはディスクに残さない。
async function bundle(config: typeof core): Promise<V4WorkerOptions> {
  assert(config.main && config.name);
  const result = await build({
    entryPoints: [config.main],
    bundle: true,
    write: false,
    format: 'esm',
    target: 'es2022',
    external: ['cloudflare:*'],
    conditions: ['workerd', 'worker'],
  });
  const output = result.outputFiles[0];
  assert(output);
  return {
    name: config.name,
    compatibilityDate: config.compatibility_date,
    modules: [{ type: 'ESModule', path: `${config.name}.js`, contents: output.text }],
    serviceBindings: Object.fromEntries(
      (config.services ?? []).map(({ binding, service, entrypoint }) => [
        binding,
        { name: service, entrypoint },
      ]),
    ),
  };
}

const [botWorker, webWorker, mcpWorker] = await Promise.all([bundle(core), bundle(web), bundle(mcp)]);
const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

export async function start() {
  const fakes = new Fakes();
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      host: '127.0.0.1',
      port: 0,
      cf: false,
      workers: [
        { ...webWorker, outboundService: fakes.fetch },
        {
          ...mcpWorker,
          routes: [mcpHost + '/*'],
          outboundService: fakes.fetch,
          access: { aud: 'local', identity: { email, user_uuid: 'local-user' } },
          bindings: { ACCESS_ALLOWED_EMAIL: email, ACCESS_AUD: 'local', MCP_HOSTNAME: '127.0.0.1' },
        },
        {
          ...botWorker,
          outboundService: fakes.fetch,
          bindings: {
            ...core.vars,
            SLACK_SIGNING_SECRET: signingSecret,
            SLACK_BOT_TOKEN: 'xoxb-local',
            SLACK_ALLOWED_TEAM_ID: 'T_LOCAL',
            SLACK_ALLOWED_USER_ID: 'U_LOCAL',
            CLOUDFLARE_ACCOUNT_ID: 'local',
            AI_GATEWAY_TOKEN: 'local',
            GITHUB_APP_ID: '123',
            GITHUB_INSTALLATION_ID: '123',
            GITHUB_REPO: 'example/clips',
            GITHUB_APP_PRIVATE_KEY: privateKey,
            FIRECRAWL_API_KEY: 'local',
            X_BEARER_TOKEN: 'local',
          },
          d1Databases: core.d1_databases.map(({ binding }) => binding),
          durableObjects: Object.fromEntries(
            core.durable_objects.bindings.map(({ name, class_name }) => [
              name,
              { className: class_name, useSQLite: true },
            ]),
          ),
          queueProducers: Object.fromEntries(
            (core.queues.producers ?? []).map(({ binding, queue }) => {
              assert(queue);
              return [binding, queue] as const;
            }),
          ),
          queueConsumers: Object.fromEntries(
            (core.queues.consumers ?? []).map((consumer) => [
              consumer.queue,
              {
                maxBatchSize: consumer.max_batch_size,
                maxRetries: consumer.max_retries,
                deadLetterQueue: consumer.dead_letter_queue,
              },
            ]),
          ),
        },
      ] satisfies V4WorkerOptions[],
    }),
  );
  try {
    const db = await mf.getD1Database('CLIPS', core.name);
    await db.prepare(readFileSync('schema.sql', 'utf8').replace(/--[^\n]*/g, '')).run();
    const bot = await mf.getWorker(core.name);

    const cron = core.triggers.crons?.[0];
    assert(cron);
    return { mf, db, fakes, bot, cron };
  } catch (error) {
    await mf.dispose();
    throw error;
  }
}

export type Runtime = Awaited<ReturnType<typeof start>>;
