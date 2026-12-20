import { InternalTokenService } from '@rasta/nest-common';
import { mintTestInternalToken } from '@rasta/testing';
import { randomBytes } from 'node:crypto';
import { loadMarketplaceEnv } from '../src/config/env';
import { EconomicClient } from '../src/economic/economic.client';
import { OrderSupplierStanding } from '../src/order/order-supplier-standing';
import { asActor } from './helpers';
import { startOrderUpstreams, type OrderUpstreams } from './order-upstreams';

describe('signed order placement probes', () => {
  const secret = randomBytes(32).toString('hex');
  const buyer = 'ORG-TEST-BUYER';
  const seller = 'ORG-TEST-SELLER';
  let upstreams: OrderUpstreams;
  let economic: EconomicClient;
  let standing: OrderSupplierStanding;

  beforeAll(async () => {
    upstreams = await startOrderUpstreams(secret, seller);
    const env = loadMarketplaceEnv({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://localhost/unused',
      KAFKA_BROKERS: 'localhost:9092',
      KAFKA_ALLOW_PLAINTEXT: 'true',
      OIDC_ISSUER_URL: 'http://apitest.invalid/realms/rasta',
      OIDC_JWKS_URI: 'http://apitest.invalid/realms/rasta/certs',
      OIDC_AUDIENCE: 'rasta-api',
      INTERNAL_TOKEN_SECRET: secret,
      ECONOMIC_SERVICE_URL: upstreams.url,
      SUPPLIER_SERVICE_URL: upstreams.url,
    });
    const tokens = new InternalTokenService(
      secret,
      env.INTERNAL_TOKEN_ISSUER,
      env.INTERNAL_TOKEN_TTL_SECONDS,
    );
    economic = new EconomicClient(env, tokens);
    standing = new OrderSupplierStanding(env, tokens);
  });
  beforeEach(() => upstreams.reset());
  afterAll(async () => upstreams?.close());

  it('uses the buyer for capability and only the signed seller for eligibility', async () => {
    await asActor({ organizationId: buyer }, async () => {
      await economic.assertSimulated(buyer);
      await standing.assertEligible(seller);
      await expect(standing.assertEligible(buyer)).rejects.toMatchObject({
        code: 'BUSINESS_RULE_VIOLATION',
        details: [expect.objectContaining({ code: 'SUPPLIER_NOT_ELIGIBLE' })],
      });
    });
    expect(upstreams.capabilityChecks).toEqual([buyer]);
    expect(upstreams.eligibilityChecks).toEqual([seller, buyer]);
  });

  it('rejects a valid approval naming a different supplier than the signed tenant', async () => {
    upstreams.supplier = 'wrong-tenant';
    await asActor({ organizationId: buyer }, async () => {
      await expect(standing.assertEligible(seller)).rejects.toMatchObject({
        code: 'UPSTREAM_UNAVAILABLE',
      });
    });
    expect(upstreams.eligibilityChecks).toEqual([seller]);
  });

  it('rechecks changes in simulation, suspension and availability without cached approvals', async () => {
    await asActor({ organizationId: buyer }, async () => {
      await economic.assertSimulated(buyer);
      await standing.assertEligible(seller);
      upstreams.economic = 'not-simulated';
      upstreams.supplier = 'suspended';
      await expect(economic.assertSimulated(buyer)).rejects.toMatchObject({
        code: 'UPSTREAM_UNAVAILABLE',
      });
      await expect(standing.assertEligible(seller)).rejects.toMatchObject({
        code: 'BUSINESS_RULE_VIOLATION',
      });
      upstreams.economic = 'unavailable';
      upstreams.supplier = 'unavailable';
      await expect(economic.assertSimulated(buyer)).rejects.toMatchObject({
        code: 'UPSTREAM_UNAVAILABLE',
      });
      await expect(standing.assertEligible(seller)).rejects.toMatchObject({
        code: 'UPSTREAM_UNAVAILABLE',
      });
    });
    expect(upstreams.capabilityChecks).toEqual([buyer, buyer, buyer]);
    expect(upstreams.eligibilityChecks).toEqual([seller, seller, seller]);
  });

  it.each([
    ['/v1/transactions/capabilities', 'economic-service'],
    ['/v1/suppliers/order-eligibility', 'supplier-service'],
  ] as const)(
    'rejects invalid credentials at %s before recording a check',
    async (path, target) => {
      const mint = (caller: string, audience: string, tenant?: string) =>
        mintTestInternalToken(
          { secret, issuer: 'rasta-internal', ttlSeconds: 300 },
          caller,
          audience,
          'SERVICE',
          tenant,
        );
      const caller = 'marketplace-service';
      const probe = async (token: string): Promise<number> => {
        const response = await fetch(upstreams.url + path, {
          headers: {
            'x-internal-token': token,
            'x-organization-id': seller,
          },
        });
        await response.body?.cancel();
        return response.status;
      };
      expect(await probe('unsigned')).toBe(401);
      expect(await probe(await mint(caller, 'inventory-service', seller))).toBe(401);
      expect(await probe(await mint('inventory-service', target, seller))).toBe(403);
      expect(await probe(await mint(caller, target))).toBe(403);
      expect(upstreams.capabilityChecks).toEqual([]);
      expect(upstreams.eligibilityChecks).toEqual([]);
    },
  );
});
