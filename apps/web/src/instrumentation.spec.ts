/**
 * @jest-environment node
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { webServers } from '../e2e/web-servers';
import { register } from './instrumentation';

/**
 * A production server does not come up half-configured (ADR-059): the check
 * runs at start, not at the first request that happens to need the value.
 */

const COMPLETE = {
  RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'example', modules: ['parts'] }),
  API_GATEWAY_URL: 'http://gateway:3000',
  OIDC_ISSUER_URL: 'http://keycloak:8080/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'https://portal.example',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
  WEB_REDIS_URL: 'redis://redis:6379',
};

const saved = { ...process.env };

function environment(values: Record<string, string | undefined>): void {
  for (const key of [...Object.keys(COMPLETE), 'NODE_ENV', 'NEXT_RUNTIME', 'NEXT_PHASE']) {
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) process.env[key] = value;
  }
}

let exit: jest.SpyInstance;
beforeEach(() => {
  jest.resetModules();
  exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
});

afterEach(() => {
  process.env = { ...saved };
  exit.mockRestore();
});

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('register', () => {
  it('boots the live CI portal with the same province as its services and enables the tested journeys', async () => {
    type Step = { run?: string; env?: Record<string, string> };
    const workflow = parse(
      readFileSync(join(__dirname, '../../../.github/workflows/ci.yml'), 'utf8'),
    ) as {
      jobs: Record<'web-browser' | 'e2e', { steps: Step[] }>;
    };
    const web = workflow.jobs['web-browser'].steps;
    const browser = web.find((step) => step.run?.includes('playwright test'))?.env;
    expect(browser?.WEB_LIVE_STACK_E2E).toBe('true');
    expect(browser?.RASTA_PROVINCIAL_E2E).toBe('true');
    const apiStep = workflow.jobs.e2e.steps.find((step) => step.run?.includes('playwright test'));
    expect(apiStep?.env?.RASTA_PROVINCIAL_E2E).toBe('true');
    const apiRun = apiStep?.run;
    expect(apiRun).toContain('--project=procurement-api');
    expect(apiRun).not.toMatch(/--project=(contract|construction)-api/);
    const profile = browser?.RASTA_PROVINCE_PROFILE;
    expect(typeof profile).toBe('string');
    for (const steps of [web, workflow.jobs.e2e.steps]) {
      const gateway = steps.find((step) => step.run?.includes('cd services/api-gateway'));
      expect(gateway?.env?.RASTA_PROVINCE_PROFILE).toBe(profile);
      const migration = steps.find((step) =>
        step.run?.includes('@rasta/procurement-service run db:migrate'),
      );
      expect(migration?.env?.DATABASE_URL_PROCUREMENT_MIGRATOR).toBeTruthy();
      const procurementUrl = gateway?.env?.PROCUREMENT_SERVICE_URL;
      expect(procurementUrl).toBe('http://localhost:3107');
      expect(gateway?.run).toContain('cd services/procurement-service');
      expect(gateway?.run).toContain('PROCUREMENT_RFQ_KEK_CURRENT=');
      expect(gateway?.run).toContain(procurementUrl + '/health/ready');
      expect(gateway?.run).toContain('[ "$procurement" = "200" ]');
    }
    const asset = web.find((step) => step.run?.includes('cd services/asset-service'));
    expect(asset?.env?.RASTA_PROVINCE_PROFILE).toBe(profile);

    environment({
      WEB_LIVE_STACK_E2E: browser?.WEB_LIVE_STACK_E2E,
      RASTA_PROVINCE_PROFILE: profile,
    });
    const portal = webServers(true)[0]!;
    expect(portal.env.RASTA_PROVINCE_PROFILE).toBe(profile);
    environment({ ...COMPLETE, ...portal.env, NODE_ENV: 'production', NEXT_RUNTIME: 'nodejs' });
    await expect(register()).resolves.toBeUndefined();
    await tick();
    expect(exit).not.toHaveBeenCalled();

    const { provincePageEnabled, provinceProfile } = await import('./server/province');
    expect(provinceProfile().provinceId).toBe('ci-live-fixture');
    const journeys = [
      '/orders',
      '/procurement/demands',
      '/procurement/discovery?view=aggregations',
      '/procurement/discovery?view=buyer',
      '/procurement/discovery?view=supplier',
      '/procurement/discovery/fixture-rfq',
      '/inventory',
      '/inventory/return-shipments',
      '/rewards',
      '/assets/fixture/insurance-policies',
    ];
    expect(journeys.filter((href) => !provincePageEnabled(href))).toEqual([]);
  });

  it.each([undefined, '{', JSON.stringify({ provinceId: 'sample', modules: ['rfq'] })])(
    'stops for an absent or invalid profile (%#)',
    async (value) => {
      environment({
        ...COMPLETE,
        RASTA_PROVINCE_PROFILE: value,
        NODE_ENV: 'production',
        NEXT_RUNTIME: 'nodejs',
      });
      await expect(register()).rejects.toThrow();
      await tick();
      expect(exit).toHaveBeenCalledWith(1);
    },
  );

  it('refuses to start a production server without WEB_REDIS_URL', async () => {
    environment({
      ...COMPLETE,
      WEB_REDIS_URL: undefined,
      NODE_ENV: 'production',
      NEXT_RUNTIME: 'nodejs',
    });
    await expect(register()).rejects.toThrow(/WEB_REDIS_URL/);
    // Stops, rather than staying up answering 500 to everything.
    await tick();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('refuses to start a production server missing anything else', async () => {
    environment({
      ...COMPLETE,
      WEB_SESSION_SECRET: undefined,
      NODE_ENV: 'production',
      NEXT_RUNTIME: 'nodejs',
    });
    await expect(register()).rejects.toThrow(/WEB_SESSION_SECRET/);
    await tick();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('starts a complete production server', async () => {
    environment({ ...COMPLETE, NODE_ENV: 'production', NEXT_RUNTIME: 'nodejs' });
    await expect(register()).resolves.toBeUndefined();
    await tick();
    expect(exit).not.toHaveBeenCalled();
  });

  it.each([
    [
      'a development server',
      {
        NODE_ENV: 'development',
        NEXT_RUNTIME: 'nodejs',
        RASTA_PROVINCE_PROFILE: COMPLETE.RASTA_PROVINCE_PROFILE,
      },
    ],
    [
      'a production build',
      { NODE_ENV: 'production', NEXT_RUNTIME: 'nodejs', NEXT_PHASE: 'phase-production-build' },
    ],
    ['the edge runtime', { NODE_ENV: 'production', NEXT_RUNTIME: 'edge' }],
  ])('allows %s without production credentials', async (_label, values) => {
    environment(values);
    await expect(register()).resolves.toBeUndefined();
    await tick();
    expect(exit).not.toHaveBeenCalled();
  });
});
