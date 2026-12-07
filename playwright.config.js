// Browser tests (Playwright, Chromium) against the built site, served
// locally. Open Library is faked in each test; no test reaches the network.
// PW_CHROMIUM_PATH can point at an installed Chrome where Playwright's own
// Chromium can't be downloaded.
const { defineConfig } = require('@playwright/test');

// Lets the tests' faked sites answer the service worker's own requests too
// (offline.spec.js); without it they would go past the fakes.
process.env.PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS = '1';

module.exports = defineConfig({
  testDir: 'e2e',
  timeout: 30000,
  retries: 0,
  reporter: 'list',
  use: {
    baseURL: 'http://localhost:4173',
    browserName: 'chromium',
    launchOptions: process.env.PW_CHROMIUM_PATH ? { executablePath: process.env.PW_CHROMIUM_PATH } : {},
  },
  webServer: {
    command: 'bash scripts/build-site.sh && node e2e/server.js 4173',
    url: 'http://localhost:4173/mybooks/',
    reuseExistingServer: false,
    timeout: 20000,
  },
});
