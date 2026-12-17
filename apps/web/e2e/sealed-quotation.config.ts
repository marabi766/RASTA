import { defineConfig, devices } from '@playwright/test';

// The spec owns three ephemeral listeners and requires prebuilt web, gateway and procurement.
export default defineConfig({
  testDir: '.',
  testMatch: 'sealed-quotation.spec.ts',
  workers: 1,
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], locale: 'fa-IR', timezoneId: 'Asia/Tehran' },
    },
  ],
});
