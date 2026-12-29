import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        bindings: {
          CLOUDFLARE_ACCOUNT_ID: 'test-account',
          SLACK_SIGNING_SECRET: 'test-signing-secret',
          SLACK_BOT_TOKEN: 'xoxb-test',
          AI_GATEWAY_TOKEN: 'test-aig-token',
          GITHUB_APP_ID: '12345',
          GITHUB_APP_PRIVATE_KEY: 'test-private-key',
          GITHUB_INSTALLATION_ID: '67890',
          GITHUB_REPO: 'example/clips',
          FIRECRAWL_API_KEY: 'fc-test',
          X_BEARER_TOKEN: 'x-test',
        },
      },
    }),
  ],
  test: {
    include: ['test/**/*.test.ts'],
    setupFiles: ['./test/offline.ts'],
    coverage: {
      provider: 'istanbul',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.d.ts', 'src/types.ts'],
      reporter: ['text', 'json-summary', 'html', 'lcovonly'],
      thresholds: { lines: 90, statements: 90, functions: 90, branches: 80 },
    },
  },
});
