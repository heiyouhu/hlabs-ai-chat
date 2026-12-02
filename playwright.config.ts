import { defineConfig } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A dedicated port and a throwaway data home: the suite must never touch the
// developer's `.hlabs-data`, and the embedded harness stays off so a run costs
// seconds instead of booting a 1.6 GB child process. Code mode's *entry* is a
// server flag of its own, so it is still exercised (see code-mode.spec.ts).
const PORT = Number(process.env.HLABS_E2E_PORT || 3987);
const DATA_HOME = mkdtempSync(join(tmpdir(), 'hlabs-e2e-'));

export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  expect: { timeout: 7_000 },
  // One server, one origin: parallel workers would fight over the sync store
  // and the single IndexedDB database behind it.
  fullyParallel: false,
  workers: 1,
  reporter: process.env.CI ? [['github'], ['list']] : [['list']],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: 'retain-on-failure',
    // Escape hatch for networks that cannot reach Playwright's browser CDN:
    // `HLABS_E2E_CHANNEL=chrome npm run e2e` drives the installed Chrome
    // instead of the pinned Chromium. Unset means the bundled browser, which is
    // what CI installs.
    channel: process.env.HLABS_E2E_CHANNEL || undefined,
  },
  webServer: {
    command: 'npx tsx src/server.ts',
    url: `http://127.0.0.1:${PORT}/api/health`,
    reuseExistingServer: false,
    timeout: 60_000,
    env: {
      PORT: String(PORT),
      HOST: '127.0.0.1',
      HLABS_DATA_HOME: DATA_HOME,
      HLABS_DSH_HOME: join(DATA_HOME, 'dsh-home'),
      HLABS_DSH_DISABLED: '1',
    },
  },
});
