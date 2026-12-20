import { loadProvinceProfile } from '@rasta/config';

import { test, expect, type Locator } from './expect';
import { installLayoutSession } from './layout/harness';

// The layout server reads its profile at startup. Leave the default all-module run untouched.
const modules =
  process.env.RASTA_PROVINCE_PROFILE === undefined ? [] : loadProvinceProfile().modules;
test.skip(modules.length !== 1 || modules[0] !== 'parts', 'Requires a parts-only province profile');
test.use({ viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true });

// Both buyer RFQs and supplier invitations use query variants of /procurement/discovery.
const disabledDestinations =
  'a[href^="/procurement"], a[href^="/rfq"], a[href^="/purchase-orders"]';

async function expectPartsOnly(surface: Locator): Promise<void> {
  await expect(surface.locator('a[href="/marketplace"]')).toBeVisible();
  await expect(surface.locator(disabledDestinations)).toHaveCount(0);
}

test('parts-only mobile portal keeps direct orders discoverable without grouped demands or RFQs', async ({
  context,
  page,
}) => {
  await installLayoutSession(context);
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  const main = page.getByRole('main');
  // The shortcut and the complete action list are distinct entry points.
  await expectPartsOnly(main.getByRole('region', { name: 'دسترسی سریع' }));
  await expect(main.locator('#organization-actions')).toBeVisible();
  await expect(main.locator(disabledDestinations)).toHaveCount(0);

  const nav = page.getByRole('navigation', { name: 'ناوبری اصلی' });
  const toggle = nav.getByRole('button', { name: 'منوی ناوبری' });
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expectPartsOnly(nav);
  await toggle.click();

  await page.getByRole('link', { name: 'جست‌وجوی سراسری' }).click();
  const query = main.getByRole('searchbox');
  await expect(query).toBeVisible();
  await expectPartsOnly(main);

  await query.fill('خرید تجمیعی');
  const noResults = main.getByText('نتیجه‌ای پیدا نشد', { exact: true });
  await expect(noResults).toBeVisible();
  await expect(main.locator(disabledDestinations)).toHaveCount(0);

  await query.fill('خرید مستقیم قطعات');
  await expectPartsOnly(main);

  await query.fill('RFQ');
  await expect(noResults).toBeVisible();
  await expect(main.locator(disabledDestinations)).toHaveCount(0);
});
