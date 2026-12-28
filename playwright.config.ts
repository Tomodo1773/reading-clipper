import { defineConfig } from '@playwright/test';

const baseURL = 'http://127.0.0.1:8788';

export default defineConfig({
  testDir: './e2e',
  forbidOnly: true,
  // 1つのローカルD1を共有する。各テストの先頭で初期化する。
  workers: 1,
  webServer: {
    command: 'node --experimental-strip-types scripts/local/index.ts serve',
    url: baseURL + '/clips',
    reuseExistingServer: false,
  },
  use: {
    baseURL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    serviceWorkers: 'block',
  },
  projects: [
    { name: 'desktop', use: { viewport: { width: 1280, height: 800 } } },
    {
      name: 'mobile',
      use: { viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, colorScheme: 'dark' },
    },
  ],
});
