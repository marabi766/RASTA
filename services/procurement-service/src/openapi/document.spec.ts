import { WITHOUT_BIDI_CONTROL } from '@rasta/contracts';
import { withdrawDemandSchema } from '../demand/dto';
import { errorEnvelopeProblems } from '@rasta/nest-common';
import { refusal, type RefusalArea, type ReasonOf, REFUSAL_REASONS } from '../shared/refusal';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import {
  RESPONSE_BODIES,
  buildProcurementOpenApiDocument,
  buildDocumentationApp,
  formatDocument,
} from './document';

/**
 * The committed contract is exactly what the generator produces.
 *
 * `docs/api/procurement-service.openapi.json` is checked in so an API change shows in a PR's
 * diff; this spec turns "remember to regenerate" into a failing test. That the document
 * describes the **real** application is `test/openapi.int-spec.ts`.
 */
describe('the committed OpenAPI document', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await buildDocumentationApp();
  });

  afterAll(async () => {
    await app.close();
  });

  const docs = join(__dirname, '..', '..', '..', '..', 'docs', 'api');
  it('omits transformed body constraints in the served document (FU-120)', () => {
    const body = JSON.parse(
      JSON.stringify(
        buildProcurementOpenApiDocument(app).paths['/v1/demand-requests/{id}/withdraw']!.post!
          .requestBody,
      ),
    );
    expect(body.content['application/json'].schema.properties.reason).toEqual({
      type: 'string',
      pattern: WITHOUT_BIDI_CONTROL.source,
      description: expect.stringContaining('Constraints after a value-changing step are omitted'),
    });
    const field = withdrawDemandSchema.shape.reason;
    expect(field.safeParse(' ' + 'a'.repeat(500) + ' ').success).toBe(true);
    expect(field.safeParse('   ').success).toBe(false);
  });

  it('distinguishes verification unavailability from a supplier standing timeout', () => {
    const { paths } = buildProcurementOpenApiDocument(app);
    for (const suffix of [
      'open-quotations',
      'evaluate',
      'evaluations',
      'purchase-order/approval-preview',
    ]) {
      const responses = paths['/v1/rfqs/{id}/' + suffix]!.post!.responses;
      expect(responses['503']).toBeDefined();
      expect(Object.hasOwn(responses, '504')).toBe(
        suffix === 'evaluations' || suffix === 'purchase-order/approval-preview',
      );
    }
  });

  it('publishes strict qualification, score and recusal commands and receipts', () => {
    const operation =
      buildProcurementOpenApiDocument(app).paths['/v1/rfqs/{id}/evaluations']!.post!;
    const variant = (required: string[]) =>
      expect.objectContaining({ additionalProperties: false, required });
    expect(operation.requestBody).toMatchObject({
      content: {
        'application/json': {
          schema: {
            anyOf: [
              variant(['kind', 'quotationId', 'qualified']),
              variant(['kind', 'quotationId', 'qualified', 'reasonCode']),
              variant(['kind', 'quotationId', 'criterionCode', 'scoreScaled']),
              variant(['kind', 'quotationId', 'reasonCode']),
            ],
          },
        },
      },
    });
    const fields = ['rfqId', 'quotationId', 'revision', 'decision', 'decidedAt'];
    expect(operation.responses['201']).toMatchObject({
      content: {
        'application/json': {
          schema: {
            anyOf: [
              variant([...fields, 'decisionCommandTag']),
              variant([...fields, 'scoreRevision', 'scoreCommandTag']),
              variant([...fields, 'decisionCommandTag']),
            ],
          },
        },
      },
    });
  });

  const committedPath = join(docs, 'procurement-service.openapi.json');
  const previewPath = '/v1/rfqs/{id}/purchase-order/approval-preview';
  const statusPath = '/v1/rfqs/{id}/purchase-order-approvals';
  const inboxPath = '/v1/purchase-order-approvals';
  const inboxDetailPath = inboxPath + '/{id}';
  const planned = JSON.parse(
    readFileSync(join(docs, 'procurement-service.planned.openapi.json'), 'utf8'),
  ) as { paths: Record<string, Record<string, { 'x-step'?: string }>> };

  type Operation = {
    security?: unknown;
    parameters?: { name: string; in: string; required?: boolean }[];
    responses: Record<string, unknown>;
  };
  const operations = () =>
    Object.entries(buildProcurementOpenApiDocument(app).paths ?? {}).flatMap(([path, item]) =>
      Object.entries(item as Record<string, Operation>).map(([method, operation]) => ({
        key: `${method.toUpperCase()} ${path}`,
        operation,
      })),
    );

  it('accepts real filter bodies and every listed typed refusal on every published error', () => {
    expect(
      errorEnvelopeProblems(buildProcurementOpenApiDocument(app), {
        refusal: (area, reason) => {
          const status = (REFUSAL_REASONS[area as RefusalArea] as Record<string, number>)[reason];
          return refusal(
            status === 403 ? 'FORBIDDEN' : status === 409 ? 'CONFLICT' : 'BUSINESS_RULE_VIOLATION',
            'Refused',
            area as RefusalArea,
            [reason as ReasonOf<RefusalArea>],
          );
        },
      }),
    ).toEqual([]);
  });

  it('matches the generator byte for byte (run `pnpm openapi:generate` after changing the API)', () => {
    const generated = formatDocument(buildProcurementOpenApiDocument(app), committedPath);
    expect(readFileSync(committedPath, 'utf8')).toBe(generated);
  });

  it('publishes only implemented ADR-070 operations including the private PR 12 reads, each closed', () => {
    const built = Object.entries(planned.paths)
      .flatMap(([path, item]) =>
        Object.entries(item)
          .filter(
            ([method, operation]) =>
              (path === previewPath && method === 'post' && operation['x-step'] === 'PR 12') ||
              ([statusPath, inboxPath, inboxDetailPath].includes(path) &&
                method === 'get' &&
                operation['x-step'] === 'PR 12') ||
              (((path === '/v1/rfqs/{id}/evaluate' && method === 'post') ||
                (path === '/v1/rfqs/{id}/evaluations' && method === 'post') ||
                (path === '/v1/rfqs/{id}/evaluation' && method === 'get')) &&
                operation['x-step'] === 'PR 10') ||
              (((path === '/v1/rfqs/{id}/open-quotations' && method === 'post') ||
                (path === '/v1/rfqs/{id}/quotations' && method === 'get')) &&
                operation['x-step'] === 'PR 9') ||
              ['PR 1', 'PR 2', 'PR 3', 'PR 6', 'PR 8'].includes(operation['x-step'] ?? ''),
          )
          .map(([method]) => `${method.toUpperCase()} ${path}`),
      )
      .sort();

    const published = operations();
    expect(published.map((o) => o.key).sort()).toEqual(built);
    expect(published.map((o) => o.key).sort()).toEqual(Object.keys(RESPONSE_BODIES).sort());
    for (const { key, operation } of published) {
      expect({ key, security: operation.security }).toEqual({ key, security: [{ bearer: [] }] });
      const created = [
        'POST /v1/demand-requests',
        'POST /v1/aggregation-settings',
        'POST /v1/aggregations/{id}/rfq',
        'POST /v1/rfqs/{id}/evaluations',
      ].includes(key);
      expect(operation.responses['200'] !== undefined).toBe(!created);
      expect(operation.responses['201'] !== undefined).toBe(created);
    }
  });

  it('requires an Idempotency-Key on every command, offers its replay deadline (FU-156), and nothing else', () => {
    for (const { key, operation } of operations()) {
      const header = (operation.parameters ?? []).filter((p) => p.in === 'header');
      expect({ key, header }).toEqual({
        key,
        header:
          key !== `POST ${previewPath}` && (key.startsWith('POST ') || key.startsWith('PUT '))
            ? [
                expect.objectContaining({ name: 'Idempotency-Key', required: true }),
                expect.objectContaining({
                  name: 'Idempotency-Replay-Deadline',
                  required: false,
                  schema: { type: 'string', pattern: '^[1-9][0-9]{0,15}$' },
                }),
              ]
            : [],
      });
    }
  });

  it('requires bearer auth but no replay headers for the private buyer preview', () => {
    const preview = buildProcurementOpenApiDocument(app).paths[previewPath]!.post!;
    expect(preview.security).toEqual([{ bearer: [] }]);
    expect(preview.parameters).toEqual([
      expect.objectContaining({ name: 'id', in: 'path', required: true }),
    ]);
    expect(preview.requestBody).toMatchObject({
      required: true,
      content: {
        'application/json': {
          schema: {
            required: ['expectedVersion', 'quotationId'],
            properties: { justification: { type: 'string' } },
            additionalProperties: false,
          },
        },
      },
    });
    const success = preview.responses['200'];
    const money = expect.objectContaining({ type: 'string', pattern: '^\\d{1,30}$' });
    const fields = {
      rfqId: expect.any(Object),
      rfqVersion: expect.any(Object),
      quotationId: expect.any(Object),
      revision: expect.any(Object),
      supplierOrganizationId: expect.any(Object),
      quantity: expect.any(Object),
      unitPriceMinor: money,
      amountMinor: money,
      steps: expect.any(Object),
    };
    const stepFields = {
      stepOrder: expect.any(Object),
      authorityOrganizationId: expect.any(Object),
      role: expect.any(Object),
      label: expect.any(Object),
    };
    // Exact keys also exclude optional rationale, policy thresholds and evidence.
    const properties = 'content.application/json.schema.properties';
    expect(success).toHaveProperty(properties, fields);
    expect(success).toHaveProperty(`${properties}.steps.items.properties`, stepFields);
    expect(success).toMatchObject({
      headers: { 'Cache-Control': { schema: { enum: ['private, no-store'] } } },
      content: {
        'application/json': {
          schema: {
            required: Object.keys(fields),
            additionalProperties: false,
            properties: {
              steps: {
                type: 'array',
                minItems: 1,
                items: { required: Object.keys(stepFields), additionalProperties: false },
              },
            },
          },
        },
      },
    });
    for (const status of ['400', '401', '403', '404', '409', '422', '503', '504']) {
      expect(preview.responses[status]).toBeDefined();
    }
    expect(preview.responses['409']).not.toHaveProperty('headers.Retry-After');
    expect(planned.paths[previewPath]!.post).toMatchObject({
      parameters: [{ $ref: '#/components/parameters/Id' }],
      requestBody: preview.requestBody,
      responses: { 200: success },
    });
    expect(planned.paths['/v1/rfqs/{id}/purchase-order']!.post).toMatchObject({
      parameters: expect.arrayContaining([
        { $ref: '#/components/parameters/IdempotencyKeyRequired' },
      ]),
    });
  });

  it('documents 400 on the lists and commands, 404 on every route by id, 409 and 422 on commands and verified review', () => {
    const byKey = new Map(operations().map((o) => [o.key, o.operation.responses]));
    const matrix = byKey.get('GET /v1/rfqs/{id}/evaluation')!;
    for (const code of ['200', '400', '403', '404', '409', '500', '503'])
      expect(matrix[code]).toBeDefined();
    expect(matrix['201']).toBeUndefined();
    const review = byKey.get('GET /v1/rfqs/{id}/quotations')!;
    expect(review['200']).toMatchObject({
      content: {
        'application/json': { schema: { anyOf: [expect.any(Object), expect.any(Object)] } },
      },
    });
    for (const code of ['400', '403', '404', '409', '422', '503'])
      expect(review[code]).toBeDefined();
    const list = byKey.get('GET /v1/demand-requests')!;
    const read = byKey.get('GET /v1/aggregations/{id}')!;
    expect(list['400']).toBeDefined();
    expect(list['404']).toBeUndefined();
    expect(read['400']).toBeUndefined();
    expect(read['404']).toBeDefined();
    for (const reader of [list, read]) {
      expect(reader['409']).toBeUndefined();
      expect(reader['422']).toBeUndefined();
    }
    for (const command of [
      'POST /v1/demand-requests/{id}/withdraw',
      'POST /v1/aggregations/{id}/cancel',
    ]) {
      const responses = byKey.get(command)!;
      for (const status of ['200', '400', '401', '403', '404', '409', '422']) {
        expect({ command, status, documented: responses[status] !== undefined }).toEqual({
          command,
          status,
          documented: true,
        });
      }
    }
    const submit = byKey.get('POST /v1/demand-requests')!;
    expect(submit['404']).toBeUndefined();
    expect(submit['409']).toBeDefined();
  });

  it.each([
    [
      'POST /v1/demand-requests',
      'submission',
      ['AGGREGATION_QUANTITY_LIMIT_EXCEEDED', 'AGGREGATION_DEMAND_LIMIT_REACHED'],
    ],
    [
      'POST /v1/demand-requests/{id}/withdraw',
      'withdrawal',
      ['DEMAND_NOT_SUBMITTED', 'AGGREGATION_WINDOW_ENDED'],
    ],
    ['POST /v1/aggregations/{id}/cancel', 'cancellation', ['AGGREGATION_NOT_READY']],
  ])('types the 422 of %s with its closed reasons', (key, area, codes) => {
    const responses = new Map(operations().map((o) => [o.key, o.operation.responses])).get(key)!;
    const schema = (
      responses['422'] as {
        content: Record<
          string,
          {
            schema: {
              properties: {
                details: {
                  items: { properties: { path: { const: string }; code: { enum: string[] } } };
                };
              };
            };
          }
        >;
      }
    ).content['application/json']!.schema;
    expect(schema.properties.details.items.properties.path.const).toBe(area);
    expect(schema.properties.details.items.properties.code.enum).toEqual(codes);
  });

  it('documents private approval history with redacted terms and a separate issued receipt', () => {
    const item = buildProcurementOpenApiDocument(app).paths[statusPath]!;
    expect(Object.keys(item)).toEqual(['get']);
    const history = item.get!;
    expect(history.requestBody).toBeUndefined();
    expect(Object.keys(history.responses)).toEqual([
      '200',
      '400',
      '401',
      '403',
      '404',
      '500',
      '503',
    ]);
    const success = history.responses['200'];
    expect(success).toMatchObject({
      headers: { 'Cache-Control': { schema: { enum: ['private, no-store'] } } },
    });
    const variants = 'content.application/json.schema.properties.items.items.anyOf';
    const money = expect.objectContaining({ type: 'string', pattern: '^\\d{1,30}$' });
    for (const variant of ['0.anyOf.0', '0.anyOf.1', '1']) {
      const terms = variants + '.' + variant + '.properties.terms';
      expect(success).toHaveProperty(terms + '.properties.amountMinor', money);
      expect(success).toHaveProperty(terms + '.properties.unitPriceMinor', money);
      if (variant !== '1') expect(success).toHaveProperty(terms + '.nullable', true);
    }
    expect(success).toHaveProperty(variants + '.1.properties.receipt.required', [
      'purchaseOrderId',
      'approvalRequestId',
      'issuedAt',
    ]);
  });

  it('publishes only private approver reads with exact monetary strings', () => {
    const document = buildProcurementOpenApiDocument(app);
    for (const path of [inboxPath, inboxDetailPath]) {
      const item = document.paths[path]!;
      expect(Object.keys(item)).toEqual(['get']);
      const read = item.get!;
      expect(read.requestBody).toBeUndefined();
      expect(Object.keys(read.responses)).toEqual([
        '200',
        '400',
        '401',
        '403',
        '404',
        '500',
        '503',
      ]);
      const success = read.responses['200'];
      expect(success).toMatchObject({
        headers: { 'Cache-Control': { schema: { enum: ['private, no-store'] } } },
      });
      const terms =
        'content.application/json.schema.properties.' +
        (path === inboxPath ? 'items.items.properties.' : '') +
        'terms';
      expect(success).toHaveProperty(terms + '.additionalProperties', false);
      for (const field of ['amountMinor', 'unitPriceMinor']) {
        expect(success).toHaveProperty(
          terms + '.properties.' + field,
          expect.objectContaining({
            type: 'string',
            pattern: '^\\d{1,30}$',
          }),
        );
      }
    }
  });

  it('limits money fields to sealed submission, opened buyer review and private approval reads', () => {
    const text = readFileSync(committedPath, 'utf8');
    // Count across the entire document, including components and error schemas.
    const named = [...text.matchAll(/"([^"]*(?:amount|price)[^"]*)"\s*:/gi)].map((m) => m[1]);
    // The preview, three history variants and both inbox reads include both amounts.
    const terms = ['amountMinor', 'unitPriceMinor'];
    expect(named.sort()).toEqual(
      [
        ...terms,
        ...terms,
        ...terms,
        ...terms,
        ...terms,
        ...terms,
        'unitPriceMinor',
        'unitPriceMinor',
      ].sort(),
    );
    const review = operations().find((o) => o.key === 'GET /v1/rfqs/{id}/quotations')!;
    const response = review.operation.responses['200'] as {
      content: { 'application/json': { schema: { anyOf: unknown[] } } };
    };
    const [sealed, opened] = response.content['application/json'].schema.anyOf;
    expect(sealed).toMatchObject({ properties: { opened: { const: false } } });
    expect(JSON.stringify(sealed)).not.toMatch(
      /unitPriceMinor|supplierOrganizationId|quotationId|content/,
    );
    expect(opened).toMatchObject({ properties: { opened: { const: true } } });
    expect(opened).toHaveProperty(
      'properties.items.items.properties.content.properties.unitPriceMinor.type',
      'string',
    );
    const sealedBody =
      buildProcurementOpenApiDocument(app).paths['/v1/rfqs/{id}/quotations/mine']!.put!.requestBody;
    expect(sealedBody).toHaveProperty(
      'content.application/json.schema.properties.content.properties.unitPriceMinor.type',
      'string',
    );
  });

  it('carries the setting snapshot and the total as a bounded integer on an aggregation', () => {
    const document = buildProcurementOpenApiDocument(app) as unknown as {
      paths: Record<
        string,
        Record<
          string,
          {
            responses: Record<
              string,
              {
                content: Record<
                  string,
                  { schema: { properties: Record<string, { type?: string; required?: string[] }> } }
                >;
              }
            >;
          }
        >
      >;
    };
    const aggregation =
      document.paths['/v1/aggregations/{id}']!.get!.responses['200']!.content['application/json']!
        .schema.properties;
    expect(aggregation.totalQuantity).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: 2147483647,
    });
    expect(aggregation.setting?.required).toEqual([
      'windowHours',
      'minQuantity',
      'shortfallPolicy',
      'settingVersion',
    ]);
  });

  it('keeps the health probes out of the contract', () => {
    const document = buildProcurementOpenApiDocument(app);
    expect(Object.keys(document.paths ?? {}).some((path) => path.startsWith('/health'))).toBe(
      false,
    );
  });
});
