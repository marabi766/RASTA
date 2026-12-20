import { expectNotDisclosed } from '@rasta/testing';
import { randomUUID } from 'node:crypto';

import { test, type APIRequestContext, type Page } from './expect';
import { expect } from './expect';

import { installLiveSession, type LiveSession } from './live-session';
import { withContext } from '../src/lib/page-context';

/**
 * Tenant isolation through the real stack, in a real browser, at desktop and at
 * phone size (AGENTS.md § 5: "Tenant isolation — for every service with tenant
 * data"; EXP-002's second acceptance criterion).
 *
 * Component and server tests already show the portal *renders* a refusal
 * correctly. What only the live stack can show is that the services *give* one:
 * a real token for organization A, a real gateway, and real tenant-scoped
 * databases that hold organization B's rows.
 *
 * ## The data
 *
 * The demo seeds are built for exactly this. ORG-DEH-0001 and ORG-DEH-0002 each
 * own a machine, a driver and a maintenance schedule; the seeds' own headers say
 * the other organization's rows "must be invisible" to this one.
 *
 * - `AST-SEED-0001..0003` (tags `D1-…`) belong to ORG-DEH-0001,
 *   `DRV-SEED-0001/0002`, and maintenance requests `MNT-SEED-0001/0002`.
 * - `AST-SEED-0004` (tag `D2-GRD-001`) and `DRV-SEED-0003` belong to ORG-DEH-0002,
 *   which has no maintenance *request* at all, so its list is empty.
 *
 * Every test runs in both directions where it can, so a check that only ever
 * looked from one side would not pass for the wrong reason.
 *
 * ## Non-disclosure
 *
 * The platform answers "not yours" and "not there" identically, so an id cannot
 * be used to learn what another organization owns. The key assertion is
 * therefore **equality**: the answer for another tenant's id is byte for byte
 * the answer for an id that does not exist, not merely "some error".
 */

/**
 * ORG-DEH-0001's completed repair order (maintenance seed), on its approved
 * request `MNT-SEED-0001`. ORG-DEH-0002 has no repair order at all.
 */
const OWN_REPAIR_ORDER = 'RPO-SEED-0001';
const MISSING_REPAIR_ORDER = 'RPO-SEED-9999';

/**
 * A well-formed body for every repair-order write. The service validates a body
 * before it looks at the order, so a malformed one would answer 400 for *any*
 * id and hide whether the tenant boundary held — the reason the asset write
 * above sends a well-formed edit.
 */
const REPAIR_ORDER_WRITES: readonly { verb: string; body: Record<string, string> }[] = [
  { verb: 'start', body: {} },
  { verb: 'complete', body: { workPerformed: 'تلاش از مستأجر دیگر' } },
  { verb: 'cancel', body: { reason: 'تلاش از مستأجر دیگر' } },
  {
    verb: 'parts',
    body: { partName: 'فیلتر روغن', quantity: '1', unit: 'عدد', unitCostMinor: '1000' },
  },
  { verb: 'labour', body: { description: 'تعویض شیلنگ', hours: '1', hourlyRateMinor: '1000' } },
  { verb: 'costs', body: { category: 'SERVICE', amountMinor: '1000', description: 'ایاب و ذهاب' } },
];

const OTHER_TENANT_ASSET = 'AST-SEED-0004';
const OTHER_TENANT_ASSET_TAG = 'D2-GRD-001';
const OWN_ASSET = 'AST-SEED-0001';
const OWN_ASSET_TAG = 'D1-TRK-001';
const MISSING_ID = 'AST-SEED-9999';
/** What the driver list renders for each driver (fleet-service's seed). */
const OWN_DRIVER_NUMBERS = ['OP-104', 'OP-108'] as const;
const OTHER_TENANT_DRIVER_NUMBER = 'OP-201';

/**
 * Under `CI`, this file must run, not skip. The "Portal in a browser" job
 * (`.github/workflows/ci.yml`, `web-browser`) is the one that provides the
 * evidence, and it sets both flags: `WEB_LIVE_STACK_E2E` for the whole file
 * and `WEB_LIVE_STACK_E2E_EXP004` for the EXP-004 block. If either is missing
 * there, this test fails the job instead of letting it go green with the
 * scenarios skipped.
 *
 * It sits at the top level, outside every `describe`, on purpose: a
 * `test.skip` in an enclosing block skips everything registered inside it,
 * guard included. The earlier guard lived inside the live-stack block, so
 * losing `WEB_LIVE_STACK_E2E` skipped it along with the scenarios it was
 * there to protect (PR #305 review rounds 1 and 2).
 * `src/test/tenant-isolation-gate.spec.ts` lists this file under every
 * combination of the two flags and pins the outcome.
 *
 * Locally, without `CI`, the plain skips below apply: nobody who has not
 * started the live stack is forced to.
 */
const LIVE_STACK_FLAGS = ['WEB_LIVE_STACK_E2E', 'WEB_LIVE_STACK_E2E_EXP004'] as const;
const missingLiveStackFlags = process.env.CI
  ? LIVE_STACK_FLAGS.filter((flag) => process.env[flag] !== 'true')
  : [];
if (missingLiveStackFlags.length > 0) {
  test('CI runs every live tenant-isolation scenario, none skipped', () => {
    throw new Error(
      `${missingLiveStackFlags.join(' and ')} must be 'true' in CI. The "Portal in a browser" ` +
        'job (.github/workflows/ci.yml, web-browser) starts the live stack, including ' +
        'construction-service and inventory-service, and sets both flags; without them the ' +
        'scenarios in this file would be skipped and the job would go green with no ' +
        'live-isolation evidence.',
    );
  });
}

test.describe('tenant isolation through the live stack', () => {
  test.skip(
    process.env.WEB_LIVE_STACK_E2E !== 'true',
    'needs the live stack the Portal in a browser job starts',
  );

  /** What the page says, without the chrome around it: the region a screen fills. */
  async function mainText(page: Page): Promise<string> {
    return (await page.locator('main').innerText()).trim();
  }

  function gatewayUrl(path: string): string {
    const base = process.env.API_GATEWAY_URL;
    if (!base) throw new Error('The live portal browser test requires API_GATEWAY_URL');
    return `${base.replace(/\/+$/, '')}${path}`;
  }

  async function assetName(
    request: APIRequestContext,
    token: string,
    id: string,
  ): Promise<{ status: number; name?: string }> {
    const response = await request.get(gatewayUrl(`/v1/assets/${id}`), {
      headers: { authorization: `Bearer ${token}` },
    });
    if (response.status() !== 200) return { status: response.status() };
    return { status: 200, name: ((await response.json()) as { name: string }).name };
  }

  test.describe('as ORG-DEH-0001', () => {
    let session: LiveSession;

    test.beforeEach(async ({ context }) => {
      session = await installLiveSession(context, 'orgAdmin');
    });

    test('the asset list holds its own machines and none of the other organization’s', async ({
      page,
    }) => {
      // The seeded machine is found by its tag, not by position: the list is one
      // page of twenty, ordered by id, and every browser scenario registers
      // machines of its own in this organization that sort ahead of the seeds
      // and are never deleted — so the seed's place on page one is not a fact.
      await page.goto(
        withContext(session.context, `/assets?q=${encodeURIComponent(OWN_ASSET_TAG)}`),
      );
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('ماشین‌آلات');
      expect(await mainText(page)).toContain(OWN_ASSET_TAG);

      // And the list itself, unfiltered, holds none of another tenant's.
      await page.goto('/assets');
      const text = await mainText(page);
      // Neither the other organization's tag nor the union's.
      expect(text).not.toContain(OTHER_TENANT_ASSET_TAG);
      expect(text).not.toContain('UN-WTR-001');
    });

    test('searching for the other organization’s tag finds nothing, and says nothing more', async ({
      page,
    }) => {
      await page.goto(
        withContext(session.context, `/assets?q=${encodeURIComponent(OTHER_TENANT_ASSET_TAG)}`),
      );

      await expect(page.getByText('چیزی با این پالایش پیدا نشد')).toBeVisible();
      expect(await mainText(page)).not.toContain(OTHER_TENANT_ASSET_TAG);
    });

    test('another organization’s machine is answered exactly as a machine that does not exist', async ({
      page,
    }) => {
      await page.goto(`/assets/${OTHER_TENANT_ASSET}`);
      await expect(page.getByText('این دارایی پیدا نشد')).toBeVisible();
      const foreign = await mainText(page);

      await page.goto(`/assets/${MISSING_ID}`);
      await expect(page.getByText('این دارایی پیدا نشد')).toBeVisible();
      const missing = await mainText(page);

      // Equality, not "an error": an id must not be usable to probe what
      // another organization owns.
      expect(foreign).toBe(missing);
      expect(foreign).not.toContain(OTHER_TENANT_ASSET_TAG);
      expect(foreign).not.toContain(OTHER_TENANT_ASSET);
    });

    test('its own machine is shown, so the refusal above is not simply a broken page', async ({
      page,
    }) => {
      await page.goto(`/assets/${OWN_ASSET}`);
      await expect(page.getByText(OWN_ASSET_TAG).first()).toBeVisible();
      await expect(page.getByText('این دارایی پیدا نشد')).toHaveCount(0);
    });

    test('the other organization’s machine history is answered as a missing one', async ({
      page,
    }) => {
      await page.goto(`/assets/${OTHER_TENANT_ASSET}/timeline`);
      await expect(page.getByText('این دارایی پیدا نشد')).toBeVisible();
      const foreign = await mainText(page);

      await page.goto(`/assets/${MISSING_ID}/timeline`);
      await expect(page.getByText('این دارایی پیدا نشد')).toBeVisible();
      const missing = await mainText(page);

      expect(foreign).toBe(missing);
      expect(foreign).not.toContain(OTHER_TENANT_ASSET_TAG);
    });

    test('another organization’s driver is answered exactly as a driver that does not exist @full-stack', async ({
      page,
    }) => {
      await page.goto('/drivers/DRV-SEED-0003');
      await expect(page.getByText('این راننده پیدا نشد')).toBeVisible();
      const foreign = await mainText(page);

      await page.goto('/drivers/DRV-SEED-9999');
      await expect(page.getByText('این راننده پیدا نشد')).toBeVisible();
      const missing = await mainText(page);

      expect(foreign).toBe(missing);
      expect(foreign).not.toContain('USR-SEED-DEHYARI2-ADMIN');
    });

    test('the driver list holds its own drivers and not the other organization’s @full-stack', async ({
      page,
    }) => {
      await page.goto('/drivers');
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('راننده و تخصیص');

      // The list shows each driver's employee number, not their user id, so an
      // absence of the other tenant's *user id* proves nothing: assert on what
      // is rendered. Both of this organization's drivers are there; the other
      // tenant's (seeded as OP-201) is not.
      const text = await mainText(page);
      expect(text).toContain(OWN_DRIVER_NUMBERS[0]);
      expect(text).toContain(OWN_DRIVER_NUMBERS[1]);
      expect(text).not.toContain(OTHER_TENANT_DRIVER_NUMBER);
      expect(text).not.toContain('USR-SEED-DEHYARI2-ADMIN');
    });

    test('a write to the other organization’s machine is refused and changes nothing', async ({
      request,
    }) => {
      // The token is this organization's own, from the same login the portal's
      // session holds; nothing here forges anything. It goes to the gateway, as
      // the portal's server would send it.
      const headers = {
        authorization: `Bearer ${session.accessToken}`,
        'content-type': 'application/json',
      };

      const edit = await request.patch(gatewayUrl(`/v1/assets/${OTHER_TENANT_ASSET}`), {
        headers,
        // A well-formed edit: since #158 a PATCH must carry expectedVersion, and
        // without it the gateway answers 400 for ANY id (no disclosure either
        // way) — which would hide whether the tenant boundary held. With it, the
        // request reaches the ownership check.
        data: { name: 'تغییر از مستأجر دیگر', expectedVersion: 1 },
      });
      // The same answer a machine that does not exist gets.
      expect(edit.status()).toBe(404);

      const status = await request.post(gatewayUrl(`/v1/assets/${OTHER_TENANT_ASSET}/status`), {
        headers,
        // Likewise since slice 5: every lifecycle command names its version.
        data: { status: 'OUT_OF_SERVICE', reason: 'تلاش از مستأجر دیگر', expectedVersion: 1 },
      });
      expect(status.status()).toBe(404);

      // And it really is untouched, asked of the owning tenant's own token in
      // the other describe below; here, asked with this one, it stays invisible.
      const read = await assetName(request, session.accessToken, OTHER_TENANT_ASSET);
      expect(read.status).toBe(404);
    });
  });

  test.describe('repair orders @full-stack', () => {
    // Every repair-order write needs an Idempotency-Key at the gateway; each
    // call here is its own request, so each gets its own.
    const headers = (token: string) => ({
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'idempotency-key': `e2e-${randomUUID()}`,
    });

    test('ORG-DEH-0001’s own completed order is refused by its state, so the 404s below are the tenant boundary', async ({
      context,
      request,
    }) => {
      const session = await installLiveSession(context, 'orgAdmin');

      const cancel = await request.post(
        gatewayUrl(`/v1/repair-orders/${OWN_REPAIR_ORDER}/cancel`),
        {
          headers: headers(session.accessToken),
          data: { reason: 'تلاش برای لغو کار تمام‌شده' },
        },
      );
      expect(cancel.status()).toBe(409);

      const cost = await request.post(gatewayUrl(`/v1/repair-orders/${OWN_REPAIR_ORDER}/costs`), {
        headers: headers(session.accessToken),
        data: { category: 'SERVICE', amountMinor: '1000', description: 'ایاب و ذهاب' },
      });
      expect(cost.status()).toBe(422);

      const read = await request.get(gatewayUrl(`/v1/repair-orders/${OWN_REPAIR_ORDER}`), {
        headers: headers(session.accessToken),
      });
      expect(read.status()).toBe(200);
      expect(((await read.json()) as { status: string }).status).toBe('COMPLETED');
    });

    test('ORG-DEH-0002 can neither read nor write it, and is answered as for an order that does not exist', async ({
      context,
      request,
    }) => {
      const session = await installLiveSession(context, 'orgAdminB');

      const answered = async (id: string, verb: string | null, body: Record<string, string>) => {
        const response =
          verb === null
            ? await request.get(gatewayUrl(`/v1/repair-orders/${id}`), {
                headers: headers(session.accessToken),
              })
            : await request.post(gatewayUrl(`/v1/repair-orders/${id}/${verb}`), {
                headers: headers(session.accessToken),
                data: body,
              });
        const text = await response.json();
        return { status: response.status(), code: (text as { code?: string }).code };
      };

      for (const { verb, body } of [{ verb: null, body: {} }, ...REPAIR_ORDER_WRITES]) {
        const foreign = await answered(OWN_REPAIR_ORDER, verb, body);
        const missing = await answered(MISSING_REPAIR_ORDER, verb, body);
        expect(foreign).toEqual({ status: 404, code: 'NOT_FOUND' });
        expect(foreign).toEqual(missing);
      }

      // And nothing moved: asked of the owning tenant's own token.
      const owner = await installLiveSession(context, 'orgAdmin');
      const read = await request.get(gatewayUrl(`/v1/repair-orders/${OWN_REPAIR_ORDER}`), {
        headers: headers(owner.accessToken),
      });
      expect(read.status()).toBe(200);
      expect(((await read.json()) as { status: string }).status).toBe('COMPLETED');
    });
  });

  test.describe('as ORG-DEH-0002, the other tenant', () => {
    let session: LiveSession;

    test.beforeEach(async ({ context }) => {
      session = await installLiveSession(context, 'orgAdminB');
    });

    test('sees its own machine and not ORG-DEH-0001’s', async ({ page }) => {
      // By tag, not by position (see the same scenario for ORG-DEH-0001): this
      // organization's seeded machine is not always on the first page of twenty.
      await page.goto(
        withContext(session.context, `/assets?q=${encodeURIComponent(OTHER_TENANT_ASSET_TAG)}`),
      );
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('ماشین‌آلات');
      expect(await mainText(page)).toContain(OTHER_TENANT_ASSET_TAG);

      await page.goto('/assets');
      const text = await mainText(page);
      expect(text).not.toContain(OWN_ASSET_TAG);
      // Rendered text has no independently verified metadata paths; keep all text searched.
      expectNotDisclosed(text, ['D1-']);
    });

    test('ORG-DEH-0001’s machine is answered as a missing one, from this side too', async ({
      page,
    }) => {
      await page.goto(`/assets/${OWN_ASSET}`);
      await expect(page.getByText('این دارایی پیدا نشد')).toBeVisible();
      const foreign = await mainText(page);

      await page.goto(`/assets/${MISSING_ID}`);
      await expect(page.getByText('این دارایی پیدا نشد')).toBeVisible();
      const missing = await mainText(page);

      expect(foreign).toBe(missing);
      expect(foreign).not.toContain(OWN_ASSET_TAG);
    });

    test('has no maintenance requests, and ORG-DEH-0001’s are answered as missing ones @full-stack', async ({
      page,
    }) => {
      await page.goto('/maintenance');
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('نگهداری و تعمیرات');
      await expect(page.getByText('هیچ درخواست نگهداری‌ای ثبت نشده')).toBeVisible();

      await page.goto('/maintenance/MNT-SEED-0001');
      await expect(page.getByText('این درخواست پیدا نشد')).toBeVisible();
      const foreign = await mainText(page);

      await page.goto('/maintenance/MNT-SEED-9999');
      await expect(page.getByText('این درخواست پیدا نشد')).toBeVisible();
      const missing = await mainText(page);
      expect(foreign).toBe(missing);
    });

    test('the driver list holds its own driver and not ORG-DEH-0001’s @full-stack', async ({
      page,
    }) => {
      await page.goto('/drivers');
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('راننده و تخصیص');

      const text = await mainText(page);
      expect(text).toContain(OTHER_TENANT_DRIVER_NUMBER);
      for (const number of OWN_DRIVER_NUMBERS) expect(text).not.toContain(number);
    });

    test('its machine is unchanged after ORG-DEH-0001 tried to write to it', async ({
      request,
    }) => {
      // Asserts what must be true at any time, so it does not depend on the
      // attempt above having run first: the machine is still there, still
      // serving, and still not renamed to the attacker's string.
      const after = await assetName(request, session.accessToken, OTHER_TENANT_ASSET);

      expect(after.status).toBe(200);
      expect(after.name).toEqual(expect.any(String));
      expect(after.name).not.toBe('تغییر از مستأجر دیگر');
    });
  });

  /**
   * EXP-004's read-only surfaces (`/projects`, `/tenders`, `/inventory`,
   * `/contracts`) had no live isolation coverage at all — every check above is
   * EXP-002. `/projects` and `/inventory` close that gap here.
   *
   * Unlike the fleet/maintenance seeds above, construction-service and
   * inventory-service have no pre-seeded two-tenant fixture on `main`
   * (neither service has a `prisma/seed.ts`): there is no `AST-SEED`-style
   * record of ORG-DEH-0002's to read. Each block below creates its own
   * fixture, live, through the gateway — the same pattern `orders.spec.ts`
   * and `settlements.spec.ts` already use for a read-only screen that needs
   * something to read before it can prove isolation on it. A fresh id per
   * run means the "must not contain" assertions cannot pass by accident of
   * a previous run having left nothing behind.
   *
   * `/tenders` and `/contracts` are **not** covered here — see the file-level
   * note after this block for why, and the PM-STATE this branch's PR carries.
   *
   * **Wired into the required "Portal in a browser" job.** It now starts
   * construction-service and inventory-service too (`.github/workflows/ci.yml`,
   * `web-browser`) and sets `WEB_LIVE_STACK_E2E_EXP004=true` alongside the
   * usual `WEB_LIVE_STACK_E2E`, so this block runs for real in CI, not merely
   * locally. The gate stays a second, separate variable (not folded into
   * `WEB_LIVE_STACK_E2E`) because someone running the rest of this suite
   * locally against the smaller EXP-002 set should not have to also start
   * these two services.
   *
   * Under `CI`, a skip of this block fails the job: see the guard at the top
   * of this file (`LIVE_STACK_FLAGS`), which checks both flags.
   */
  test.describe('EXP-004 — tenant isolation for enabled modules', () => {
    const projectsEnabled = process.env.RASTA_PROVINCIAL_E2E !== 'true';
    test.skip(
      process.env.WEB_LIVE_STACK_E2E_EXP004 !== 'true',
      'needs construction-service and inventory-service alongside the usual live stack — set ' +
        'WEB_LIVE_STACK_E2E_EXP004=true locally after starting them (the "Portal in a browser" ' +
        'CI job always does; see the guard at the top of this file)',
    );

    const RUN = randomUUID().slice(0, 8);

    async function createProject(
      request: APIRequestContext,
      token: string,
      title: string,
    ): Promise<string> {
      const response = await request.post(gatewayUrl('/v1/projects'), {
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'idempotency-key': `e2e-contracts-read-${randomUUID()}`,
        },
        data: {
          title,
          operationType: 'road',
          scopeOfWork: 'E2E tenant-isolation fixture (EXP-004)',
          locationDescription: 'E2E',
          estimatedCostMinor: '1000000',
        },
      });
      expect(response.status(), await response.text()).toBe(201);
      return ((await response.json()) as { id: string }).id;
    }

    async function createWarehouse(
      request: APIRequestContext,
      token: string,
      name: string,
    ): Promise<string> {
      const response = await request.post(gatewayUrl('/v1/warehouses'), {
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'idempotency-key': `e2e-contracts-read-${randomUUID()}`,
        },
        data: { name },
      });
      expect(response.status(), await response.text()).toBe(201);
      return ((await response.json()) as { id: string }).id;
    }

    const PROJECT_A_TITLE = `پروژهٔ ایزولاسیون ${RUN}-A`;
    const PROJECT_B_TITLE = `پروژهٔ ایزولاسیون ${RUN}-B`;
    const WAREHOUSE_A_NAME = `انبار ایزولاسیون ${RUN}-A`;
    const WAREHOUSE_B_NAME = `انبار ایزولاسیون ${RUN}-B`;
    /** Syntactically valid (`WHS_<ULID>`/the project id's own shape need not be guessed — a
     * missing project id just needs to be a string the router accepts), but not created by
     * anything: the non-disclosure check needs an absent id, not a malformed one. */
    const MISSING_WAREHOUSE = 'WHS_ZZZZZZZZZZZZZZZZZZZZZZZZZZ';
    const MISSING_PROJECT = `PRJ-E2E-MISSING-${RUN}`;

    let projectA: string;
    let projectB: string;
    let warehouseA: string;
    let warehouseB: string;

    test.beforeAll(async ({ request, browser }) => {
      const contextA = await browser.newContext();
      const sessionA = await installLiveSession(contextA, 'orgAdmin');
      const contextB = await browser.newContext();
      const sessionB = await installLiveSession(contextB, 'orgAdminB');

      if (projectsEnabled) {
        [projectA, projectB] = await Promise.all([
          createProject(request, sessionA.accessToken, PROJECT_A_TITLE),
          createProject(request, sessionB.accessToken, PROJECT_B_TITLE),
        ]);
      }
      [warehouseA, warehouseB] = await Promise.all([
        createWarehouse(request, sessionA.accessToken, WAREHOUSE_A_NAME),
        createWarehouse(request, sessionB.accessToken, WAREHOUSE_B_NAME),
      ]);

      await contextA.close();
      await contextB.close();
    });

    test('ORG-DEH-0001 sees its own entries, not ORG-DEH-0002’s', async ({ page }) => {
      await installLiveSession(page.context(), 'orgAdmin');

      if (projectsEnabled) {
        await page.goto('/projects');
        await expect(page.getByRole('heading', { level: 1 })).toHaveText('پروژه‌های عمرانی');
        const projects = await mainText(page);
        expect(projects).toContain(PROJECT_A_TITLE);
        expect(projects).not.toContain(PROJECT_B_TITLE);
      }

      await page.goto('/inventory');
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('انبار');
      const warehouses = await mainText(page);
      expect(warehouses).toContain(WAREHOUSE_A_NAME);
      expect(warehouses).not.toContain(WAREHOUSE_B_NAME);
    });

    test('ORG-DEH-0001’s own details are shown, not refused', async ({ page }) => {
      const live = await installLiveSession(page.context(), 'orgAdmin');

      if (projectsEnabled) {
        await page.goto(`/projects/${projectA}`);
        await expect(page.getByText('این پروژه پیدا نشد')).toHaveCount(0);
        expect(await mainText(page)).toContain(PROJECT_A_TITLE);
      }

      await page.goto(withContext(live.context, `/inventory?warehouse=${warehouseA}`));
      await expect(page.getByText('انبار یافت نشد')).toHaveCount(0);
      expect(await mainText(page)).toContain(WAREHOUSE_A_NAME);
    });

    test('ORG-DEH-0002’s project is answered exactly as a project that does not exist @full-stack', async ({
      page,
    }) => {
      await installLiveSession(page.context(), 'orgAdmin');

      await page.goto(`/projects/${projectB}`);
      await expect(page.getByText('این پروژه پیدا نشد')).toBeVisible();
      const foreign = await mainText(page);

      await page.goto(`/projects/${MISSING_PROJECT}`);
      await expect(page.getByText('این پروژه پیدا نشد')).toBeVisible();
      const missing = await mainText(page);

      expect(foreign).toBe(missing);
      expect(foreign).not.toContain(PROJECT_B_TITLE);
    });

    test('ORG-DEH-0002’s warehouse is answered exactly as a warehouse that does not exist', async ({
      page,
    }) => {
      const live = await installLiveSession(page.context(), 'orgAdmin');

      const settled = async (id: string): Promise<{ status: number | undefined; text: string }> => {
        const response = await page.goto(withContext(live.context, `/inventory?warehouse=${id}`));
        await expect(page.getByText('انبار یافت نشد', { exact: true })).toBeVisible();
        // The not-found message is server-rendered, but InventoryCommands renders
        // nothing until its storage check in useEffect. Wait for the complete
        // create form on BOTH navigations, including its restoration gate.
        // A foreign-only missing/extra form must fail, not be polled away.
        const create = page.getByRole('form', { name: 'ایجاد انبار', exact: true });
        await expect(
          create.getByRole('textbox', { name: 'نام انبار', exact: false }),
        ).toBeVisible();
        await expect(
          create.getByRole('button', { name: 'ایجاد انبار', exact: true }),
        ).toBeEnabled();
        return { status: response?.status(), text: await mainText(page) };
      };
      const foreign = await settled(warehouseB);
      const missing = await settled(MISSING_WAREHOUSE);

      expect(foreign.status).toBe(200);
      expect(foreign).toEqual(missing);
      expect(foreign.text).not.toContain(WAREHOUSE_B_NAME);
    });

    test('from the other side: ORG-DEH-0002 sees its own and not ORG-DEH-0001’s', async ({
      page,
    }) => {
      const live = await installLiveSession(page.context(), 'orgAdminB');

      if (projectsEnabled) {
        await page.goto('/projects');
        const projects = await mainText(page);
        expect(projects).toContain(PROJECT_B_TITLE);
        expect(projects).not.toContain(PROJECT_A_TITLE);

        await page.goto(`/projects/${projectA}`);
        await expect(page.getByText('این پروژه پیدا نشد')).toBeVisible();
        expect(await mainText(page)).not.toContain(PROJECT_A_TITLE);
      }

      await page.goto('/inventory');
      const warehouses = await mainText(page);
      expect(warehouses).toContain(WAREHOUSE_B_NAME);
      expect(warehouses).not.toContain(WAREHOUSE_A_NAME);

      await page.goto(withContext(live.context, `/inventory?warehouse=${warehouseA}`));
      await expect(page.getByText('انبار یافت نشد')).toBeVisible();
      expect(await mainText(page)).not.toContain(WAREHOUSE_A_NAME);
    });
  });
});

/**
 * `/tenders` and `/contracts` are not covered by a live isolation test here.
 *
 * - **`/tenders`**: a tender is only accepted under a project whose status is
 *   `APPROVED` (`construction-service`'s `tender.service.ts`: "a tender is
 *   created only under an APPROVED project"), and a project reaches
 *   `APPROVED` only through a configured `project.execution` approval policy
 *   plus a *second* person's decision on it (ADR-063; see
 *   `tests/e2e/specs/construction/03-tender-lifecycle.e2e-spec.ts`, which
 *   provisions its own fresh organizations, policies and several accounts
 *   for exactly this reason). The Keycloak development realm's two seeded
 *   tenants (`dehyari.admin` / `dehyari.admin.b`) are single-admin fixtures
 *   with no such policy and no second approver — provisioning one here would
 *   mean this portal test writing construction-service governance data
 *   (policies, a second account's membership) well past what a read-only UI
 *   slice should set up, for a service-level concern `tests/e2e` already
 *   owns and tests directly.
 * - **`/contracts`**: `contract-service` has no route that creates a
 *   contract at all — one is drafted only by the system, consuming
 *   `TENDER_AWARDED` (ADR-068 § 3; the controller's own words: "Contracts are
 *   created by the system when a tender is awarded; there is no route that
 *   creates one"). Reaching that event live means publishing a tender,
 *   inviting and sealing bids from a second contractor organization, closing
 *   the bidding window, opening and evaluating, then awarding —
 *   `tests/e2e/specs/contract/01-contract-lifecycle.e2e-spec.ts` runs exactly
 *   that, at over 2000 lines and multiple timed waits, provisioning its own
 *   organizations and people rather than reusing the two seeded tenants.
 *   Reproducing it inside a browser-driven portal spec would duplicate a
 *   service-level suite that already exists, at a cost and flakiness risk
 *   far past what this read-only slice calls for.
 *
 * Both are listed as open gaps in this branch's STATUS/PM-STATE for the PM to
 * decide whether a service-level seed (a `prisma/seed.ts` for
 * construction-service and contract-service, or a shared fixture-provisioning
 * script outside this test run) is worth adding — that is a cross-cutting
 * decision this portal slice should not make unilaterally.
 */
