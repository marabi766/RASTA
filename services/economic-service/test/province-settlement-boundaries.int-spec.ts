import type { Server } from 'node:http';
import request from 'supertest';
import { admin, apiTenant, startApi, type ApiHarness } from './api-helpers';
import { asActor, cleanup, id } from './helpers';

// The actual provincial application. Deliberately no historical adapter.
describe('provincial settlement boundaries over HTTP', () => {
  let api: ApiHarness;
  let http: Server;
  const payer = apiTenant('SCOPE-PAYER');
  const payee = apiTenant('SCOPE-PAYEE');
  beforeAll(async () => {
    api = await startApi();
    http = api.app.getHttpServer() as Server;
  });
  afterAll(async () => {
    if (!api) return;
    await cleanup(api.prisma, [payer, payee]);
    await api.close();
  });

  const snapshot = () =>
    asActor({ organizationId: payer }, async () => {
      const where = { organizationId: payer };
      return {
        transactions: await api.prisma.client.transaction.count({ where }),
        holds: await api.prisma.client.walletHold.count({ where }),
        journals: await api.prisma.client.journal.count({ where }),
        settlements: await api.prisma.client.settlement.count({ where }),
      };
    });

  it.each([
    ['LOGISTICS', 'LOGISTICS', 403],
    ['MAINTENANCE_SERVICE', 'MAINTENANCE', 403],
    ['CONSTRUCTION_STATEMENT', 'CONSTRUCTION', 403],
    ['PROCUREMENT_ORDER', 'PROCUREMENT', 403],
    ['MARKETPLACE_ORDER', 'PARTS', 400],
  ] as const)(
    'refuses an unauthorized manual %s obligation without posting',
    async (transactionType, businessLine, status) => {
      const before = await snapshot();
      await request(http)
        .post('/v1/transactions')
        .set('authorization', 'Bearer ' + admin(payer))
        .set('idempotency-key', id('province-settlement'))
        .send({
          transactionType,
          businessLine,
          counterpartyOrganizationId: payee,
          grossAmountMinor: '9000',
          currency: 'IRR',
          holdFunds: true,
        })
        .expect(status);
      expect(await snapshot()).toEqual(before);
    },
  );
});
