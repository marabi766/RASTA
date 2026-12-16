import request from 'supertest';
import type { Server } from 'node:http';
import type { JsonSchema } from '@rasta/nest-common';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';
import { enrichOpenApiDocument } from '../src/openapi/document';
import { schemaMismatches } from '../src/openapi/schema-mismatches';
import { TRANSACTION_RESPONSES } from '../src/openapi/transaction-view';
import { admin, apiTenant, startApi, type ApiHarness } from './api-helpers';
import { asActor, cleanup, id } from './helpers';

/**
 * Every transaction route's documented success against what the route sends,
 * in the document generated from the real controllers (Codex on #322).
 *
 * The routes are called for real, and each answer is looked up in the
 * document under the status it actually came with: that status must be the
 * route's one documented success, and its body must be the documented view.
 * The enrichment used to guess the status from the request — a POST with a
 * body creates — and put the view under a 201 that `dispute`,
 * `resolve-dispute`, `refund` and `cancel` never send, leaving their real 200
 * with no schema.
 */
describe('the documented transaction responses, against the routes', () => {
  let harness: ApiHarness;
  let http: Server;
  let document: OpenAPIObject;

  const payer = apiTenant('OAS-PAYER');
  const payee = apiTenant('OAS-PAYEE');
  const platform = apiTenant('OAS-PLATFORM');
  const asPayer = () => `Bearer ${admin(payer)}`;
  const asPayee = () => `Bearer ${admin(payee)}`;

  /** What each route answered, by `METHOD /path` as the document names it. */
  const answered = new Map<string, { status: number; body: unknown }>();
  /** Each command route's last request, sent again: a retry under the same key. */
  type Retry = { organizationId: string; key: string; send: () => request.Test };
  const retries = new Map<string, Retry>();
  const createRoute = 'POST /v1/transactions';
  const commands = Object.keys(TRANSACTION_RESPONSES).filter((route) => route.startsWith('POST '));
  const receiptBound = commands.filter((route) => route !== createRoute);

  beforeAll(async () => {
    harness = await startApi();
    http = harness.app.getHttpServer() as Server;
    document = enrichOpenApiDocument(
      SwaggerModule.createDocument(
        harness.app,
        new DocumentBuilder().setTitle('t').setVersion('0.0.0').build(),
      ),
    );

    const wallet = await request(http).get('/v1/wallets/me').set('authorization', asPayer());
    await request(http)
      .post(`/v1/wallets/${wallet.body.id}/top-up`)
      .set('authorization', asPayer())
      .set('idempotency-key', id('oas-fund'))
      .send({ amountMinor: '10000000' })
      .expect(201);
    await request(http).get('/v1/wallets/me').set('authorization', asPayee()).expect(200);

    // The last command sent, as a retry with the same key and body would send it.
    let lastSent: Retry | undefined;
    const sent = (organizationId: string, key: string, send: () => request.Test) => {
      lastSent = { organizationId, key, send };
      return send();
    };
    const record = (route: string, response: request.Response) => {
      answered.set(route, { status: response.status, body: response.body });
      if (route.startsWith('POST ')) retries.set(route, lastSent!);
      return response.body as { id: string };
    };
    const create = (holdFunds: boolean) => {
      const key = id('oas-create');
      return sent(payer, key, () =>
        request(http)
          .post('/v1/transactions')
          .set('authorization', asPayer())
          .set('idempotency-key', key)
          .send({
            transactionType: 'LOGISTICS',
            counterpartyOrganizationId: payee,
            grossAmountMinor: '5000',
            currency: 'IRR',
            holdFunds,
          }),
      );
    };
    const command = (
      transactionId: string,
      verb: string,
      organizationId: string,
      body?: object,
    ) => {
      const key = id(`oas-${verb}`);
      const roles = organizationId === platform ? ['SYSTEM_ADMIN'] : undefined;
      return sent(organizationId, key, () =>
        request(http)
          .post(`/v1/transactions/${transactionId}/${verb}`)
          .set('authorization', `Bearer ${admin(organizationId, roles)}`)
          .set('idempotency-key', key)
          .send(body ?? {}),
      );
    };

    // A pre-receipt dispute needs the open dispute as independent evidence.
    const open = await create(true).expect(201);
    record(
      'POST /v1/transactions/{id}/dispute',
      await command(open.body.id, 'dispute', payer, { reason: 'Short by two pallets.' }),
    );
    const disputed = await create(true).expect(201);
    await command(disputed.body.id, 'dispute', payer, { reason: 'Missing pallet.' }).expect(200);
    record(
      'POST /v1/transactions/{id}/resolve-dispute',
      await command(disputed.body.id, 'resolve-dispute', platform, {
        resolution: 'The delivery note shows every pallet.',
      }),
    );
    // Held, authorised.
    const authorised = await create(true).expect(201);
    record(
      'POST /v1/transactions/{id}/authorise-settlement',
      await command(authorised.body.id, 'authorise-settlement', payer),
    );
    // Held, returned by the payee.
    const refunded = await create(true).expect(201);
    record(
      'POST /v1/transactions/{id}/refund',
      await command(refunded.body.id, 'refund', payee, { reason: 'Not dispatched.' }),
    );
    // Nothing held, withdrawn.
    const cancelled = record(createRoute, await create(false).expect(201));
    record(
      'POST /v1/transactions/{id}/cancel',
      await command(cancelled.id, 'cancel', payer, { reason: 'Withdrawn.' }),
    );

    record(
      'GET /v1/transactions/{id}',
      await request(http)
        .get(`/v1/transactions/${disputed.body.id}`)
        .set('authorization', asPayer()),
    );
    record(
      'GET /v1/transactions',
      await request(http).get('/v1/transactions?limit=5').set('authorization', asPayer()),
    );
  });

  afterAll(async () => {
    if (!harness) return;
    await cleanup(harness.prisma, [payer, payee, platform]);
    await harness.close();
  });

  type Responses = Record<string, { content?: { 'application/json'?: { schema?: JsonSchema } } }>;
  const responsesOf = (route: string): Responses => {
    const [method, path] = route.split(' ') as [string, string];
    const item = document.paths[path] as unknown as Record<string, { responses: Responses }>;
    return item[method.toLowerCase()]?.responses ?? {};
  };

  it('called every documented transaction route', () => {
    expect([...answered.keys()].sort()).toEqual(Object.keys(TRANSACTION_RESPONSES).sort());
  });

  it.each(Object.entries(TRANSACTION_RESPONSES))(
    '%s: the status it answers is its one documented success, carrying %s',
    (route, view) => {
      const { status, body } = answered.get(route)!;
      const responses = responsesOf(route);

      expect([route, Object.keys(responses).filter((s) => s.startsWith('2'))]).toEqual([
        route,
        [String(status)],
      ]);
      const schema = responses[String(status)]?.content?.['application/json']?.schema;
      expect(schema).toEqual({ $ref: `#/components/schemas/${view}` });

      const components = (document.components?.schemas ?? {}) as Record<string, JsonSchema>;
      expect(schemaMismatches(schema!, body, route, components)).toEqual([]);
    },
  );

  it('documents the four that answer 200 under 200, and no 201', () => {
    for (const verb of ['dispute', 'resolve-dispute', 'refund', 'cancel']) {
      const route = `POST /v1/transactions/{id}/${verb}`;
      expect([route, answered.get(route)?.status]).toEqual([route, 200]);
      expect([route, Object.keys(responsesOf(route)).includes('201')]).toEqual([route, false]);
    }
  });

  it('captures a retry for every command', () => {
    expect([...retries.keys()].sort()).toEqual([...commands].sort());
  });

  // Preserve the actual actor, request hashes and committed domain evidence.
  // Change only this completed key and restore it even if the request fails.
  async function replayWithoutField(
    route: string,
    mode: 'pre-receipt' | 'tampered',
  ): Promise<request.Response> {
    const { organizationId, key, send } = retries.get(route)!;
    const endpoint = route.replace('{id}', ':id');
    const where = { organizationId, endpoint, key, state: 'COMPLETED' as const };
    const keys = harness.prisma.client.idempotencyKey;
    const row = await asActor({ organizationId }, () =>
      keys.findFirstOrThrow({
        where,
        select: { responseBody: true, responseStatus: true, claimToken: true, actorHash: true },
      }),
    );
    const fresh = answered.get(route)!;
    expect(row.responseBody).toEqual(fresh.body);
    expect(row.responseStatus).toBe(fresh.status);
    expect(row.actorHash).toBeTruthy();
    expect(row.responseBody).toHaveProperty('resolvedDisputeId');
    expect(row.claimToken).toMatch(
      route === createRoute ? /^[^:]+$/ : /^[^:]+:receipt-v1:[a-f0-9]{64}$/,
    );
    const { resolvedDisputeId: _dropped, ...legacy } = fresh.body as Record<string, unknown>;
    const write = async (responseBody: object, claimToken: string | null): Promise<void> => {
      const result = await asActor({ organizationId }, () =>
        keys.updateMany({
          where,
          data: { responseBody, ...(mode === 'pre-receipt' && { claimToken }) },
        }),
      );
      expect(result.count).toBe(1);
    };
    // Old reservations kept just the nonce. A modified modern answer must
    // retain its original digest so verification sees the mismatch.
    await write(legacy, row.claimToken!.split(':')[0]!);
    try {
      return await send();
    } finally {
      await write(row.responseBody as object, row.claimToken);
    }
  }

  it.each(commands)(
    '%s replays a corroborated pre-receipt answer as the documented view',
    async (route) => {
      const fresh = answered.get(route)!;
      const schema =
        responsesOf(route)[String(fresh.status)]!.content!['application/json']!.schema!;
      const components = (document.components?.schemas ?? {}) as Record<string, JsonSchema>;
      const { resolvedDisputeId: _dropped, ...asStored } = fresh.body as Record<string, unknown>;
      expect(schemaMismatches(schema, asStored, route, components)).not.toEqual([]);

      const replayed = await replayWithoutField(route, 'pre-receipt');
      expect(replayed.status).toBe(fresh.status);
      expect(schemaMismatches(schema, replayed.body, route, components)).toEqual([]);
      expect(replayed.body).toEqual({ ...asStored, resolvedDisputeId: null });
    },
  );

  it.each(receiptBound)('%s rejects the same edit under an intact receipt', async (route) => {
    const fresh = answered.get(route)!;
    const intact = await retries.get(route)!.send();
    expect(intact.status).toBe(fresh.status);
    expect(intact.body).toEqual(fresh.body);

    const rejected = await replayWithoutField(route, 'tampered');
    expect(rejected.status).toBe(500);
    expect(rejected.body).toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred',
    });
    expect(rejected.text).not.toContain('grossAmountMinor');
    expect(rejected.text).not.toContain('resolvedDisputeId');
  });
});
