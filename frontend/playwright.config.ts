import { defineConfig, devices } from '@playwright/test';
import { testApiPrefix, testOrigin } from './e2e/test-server';

export default defineConfig({
  testDir: './e2e',
  use: { baseURL: testOrigin, trace: 'retain-on-failure', serviceWorkers: 'block' },
  projects: [
    {
      name: 'desktop',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 1000 } },
    },
    { name: 'mobile', use: { ...devices['Pixel 7'] } },
    {
      name: 'tablet',
      use: {
        browserName: 'chromium',
        viewport: { width: 820, height: 1180 },
        deviceScaleFactor: 2,
        hasTouch: true,
        isMobile: true,
      },
    },
  ],
  webServer: {
    command: 'npm run dev -- --config e2e/vite.config.ts',
    url: testOrigin,
    env: { VITE_API_BASE_URL: testApiPrefix, API_PROXY_TARGET: '' },
    reuseExistingServer: false,
  },
});
