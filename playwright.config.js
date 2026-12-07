// Browser tests (Playwright, Chromium) against the built site, served
// locally. Open Library is faked in each test; no test reaches the network.
// PW_CHROMIUM_PATH can point at an installed Chrome where Playwright's own
// Chromium can't be downloaded.
const { defineConfig } = require('@playwright/test');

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
