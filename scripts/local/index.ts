import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { buffer } from 'node:stream/consumers';
import { Response } from 'miniflare';
import { mcpHost, start, type Runtime } from './runtime.ts';
import { scenarios, seed } from './scenarios.ts';

const host = '127.0.0.1:8788';
const origin = `http://${host}`;

async function environment(seeded: boolean) {
  const rt = await start();
  try {
    if (seeded) assert.equal((await seed(rt)).saved, true);
    return rt;
  } catch (error) {
    await rt.mf.dispose();
    throw error;
  }
}

async function serve() {
  let runtime = await environment(true);
  async function route(request: IncomingMessage): Promise<Response> {
    const url = new URL(request.url ?? '/', origin);
    const { pathname } = url;
    if (
      request.headers.host !== host ||
      url.origin !== origin ||
      (request.headers.origin && request.headers.origin !== origin)
    ) {
      return new Response('Forbidden', { status: 403 });
    }
    if (pathname === '/__local/reset' || pathname === '/__local/empty') {
      if (request.method !== 'POST' || request.headers['x-local-test'] !== '1') {
        return new Response('Forbidden', { status: 403 });
      }
      const next = await environment(pathname === '/__local/reset');
      const previous = runtime;
      runtime = next;
      await previous.mf.dispose();
      return new Response(null, { status: 204 });
    }
    if (/^\/assets\/(icons\/)?[\w-]+\.(png|svg|webmanifest)$/.test(pathname)) {
      const file = await readFile(`public${pathname}`).catch(() => undefined);
      if (!file) return new Response(null, { status: 404 });
      const type = pathname.endsWith('.png')
        ? 'image/png'
        : pathname.endsWith('.svg')
          ? 'image/svg+xml'
          : 'application/manifest+json';
      return new Response(file, { headers: { 'content-type': type } });
    }
    const headers: Record<string, string> = {};
    for (const key of ['accept', 'content-type', 'origin', 'mcp-protocol-version']) {
      const value = request.headers[key];
      if (typeof value === 'string') headers[key] = value;
    }
    const target = pathname === '/mcp' ? `https://${mcpHost}/mcp` : url.href;
    return runtime.mf.dispatchFetch(target, {
      method: request.method,
      headers,
      redirect: 'manual',
      body: request.method === 'POST' ? await buffer(request) : undefined,
    });
  }

  const server = createServer((req, res) => {
    void route(req)
      .then(async (response) => {
        const content = Buffer.from(await response.arrayBuffer());
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(content);
      })
      .catch((error: unknown) => {
        console.error(error);
        res.writeHead(500).end();
      });
  });
  server.listen(8788, '127.0.0.1', () => console.log(`${origin}/clips  ${origin}/mcp`));
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => server.close(() => void runtime.mf.dispose()));
  }
}

async function run(name: string, scenario: (rt: Runtime) => Promise<void>) {
  const rt = await start();
  try {
    await scenario(rt);
    assert.deepEqual(rt.fakes.blocked, []);
    console.log(`PASS ${name}`);
  } finally {
    await rt.mf.dispose();
  }
}

const command = process.argv[2];
if (command === 'serve') await serve();
else if (command === 'reset' || command === 'seed') {
  const path = command === 'reset' ? 'empty' : 'reset';
  const response = await fetch(`${origin}/__local/${path}`, {
    method: 'POST',
    headers: { 'x-local-test': '1' },
    redirect: 'error',
  });
  assert.equal(response.status, 204);
} else if (command === 'test') {
  for (const [name, scenario] of Object.entries(scenarios)) await run(name, scenario);
} else if (command === 'clip' || command === 'digest' || command === 'mcp') {
  await run(command, scenarios[command]);
} else throw new Error('Expected serve, reset, seed, test, clip, digest or mcp');
