import { availableParallelism } from 'node:os';
import { defineConfig, devices } from '@playwright/test';

// The servers are started by each worker on free ports (tests/e2e/servers.ts, 2026-12-11): the files run in parallel,
// each worker with its own servers and data, and a second run elsewhere does not clash with this one. The tests of a
// file stay in order on one worker (they share its server's state). E2E_WORKERS sets how many (default: 4, fewer on
// a machine of fewer processors); fixed ports 5179–5183 and the webServer list are gone.

const workers = Number(process.env.E2E_WORKERS) || Math.max(1, Math.min(4, availableParallelism() - 2));

export default defineConfig({
  testDir: 'tests/e2e',
  fullyParallel: false,
  workers,
  retries: 0,
  reporter: [['list']],
  outputDir: '.tmp/playwright-results',
  use: {
    trace: 'off',
    screenshot: 'off',
    video: 'off',
    // The app's service worker (2026-12-04) stays out of the way of route mocks and request counts; tests/e2e/pwa.spec.ts allows it.
    serviceWorkers: 'block',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
