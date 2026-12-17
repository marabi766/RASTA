import { loadProvinceProfile } from '@rasta/config';

import { SESSION_COOKIE } from '../src/server/session';
import { test, expect } from './expect';
import { LAYOUT_ORIGIN } from './layout/constants';
import { installLayoutSession } from './layout/harness';

const modules =
  process.env.RASTA_PROVINCE_PROFILE === undefined ? [] : loadProvinceProfile().modules;
test.skip(
  !modules.includes('procurement') || modules.includes('rfq'),
  'Requires procurement enabled and RFQ disabled',
);
test.use({ viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true });

const discovery = '/procurement/discovery';
const aggregationTitle = 'خریدهای تجمیعی';

test('aggregation discovery stays open while RFQ lists and details return private 404s', async ({
  context,
  page,
  request,
}) => {
  await installLayoutSession(context);
  for (const path of [discovery, `${discovery}?view=aggregations`]) {
    const response = await page.goto(path);
    expect(response?.status(), path).toBe(200);
    expect(response?.url(), path).toBe(new URL(path, LAYOUT_ORIGIN).href);
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(
      page.getByRole('heading', { level: 1, name: aggregationTitle, exact: true }),
    ).toBeVisible();
    const tabs = page.getByRole('navigation', { name: 'بخش تدارکات' });
    await expect(tabs.getByRole('link')).toHaveCount(1);
    const active = tabs.getByRole('link', { name: aggregationTitle, exact: true });
    await expect(active).toBeVisible();
    await expect(active).toHaveAttribute('aria-current', 'page');
    await expect(active).toHaveAttribute('href', /[?&]view=aggregations(?:&|$)/);
  }

  // The guarded request fixture has a separate cookie jar. Send the same layout session
  // so an anonymous denial cannot satisfy the RFQ checks.
  const session = (await context.cookies(LAYOUT_ORIGIN)).find(
    ({ name }) => name === SESSION_COOKIE,
  );
  if (!session) throw new Error('Missing layout session');
  const headers = { cookie: `${session.name}=${session.value}` };
  for (const suffix of ['?view=buyer', '?view=supplier', '/RFQ-1', '/RFQ-1?view=aggregations']) {
    const path = discovery + suffix;
    const response = await request.get(path, { headers, maxRedirects: 0 });
    expect(response.status(), path).toBe(404);
    expect(response.headers()['cache-control'], path).toBe('private, no-store');
    expect(response.headers()['location'], path).toBeUndefined();
  }
});
