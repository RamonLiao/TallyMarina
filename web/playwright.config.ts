import { defineConfig } from '@playwright/test';

// The API is the test entry point (in-memory DB, fake identity provider on :8788), never `npm start`.
// reuseExistingServer is false on purpose: a developer's real server on 8787/5173 must never be used by accident.
// One worker: all specs share the one API process and its in-memory state.
export default defineConfig({
  testDir: './e2e',
  workers: 1,
  use: {
    baseURL: 'http://localhost:5173',
    screenshot: 'only-on-failure',
  },
  webServer: [
    {
      command: 'npx tsx test/e2e/server.ts',
      cwd: '../services/api',
      port: 8787,
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: 'npm run dev',
      port: 5173,
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        // Dummy values: they only make the login button render. The real Enoki wallet they register is never used.
        VITE_ENOKI_API_KEY: 'e2e-dummy-enoki-key',
        VITE_GOOGLE_CLIENT_ID: 'e2e-dummy-google-client',
        VITE_API_BASE_URL: 'http://localhost:8787',
      },
    },
  ],
});
