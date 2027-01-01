import { WITHOUT_BIDI_CONTROL } from '@rasta/contracts';
import { createWarehouseSchema } from '../warehouse/dto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import {
  RESPONSE_BODIES,
  buildDocumentationApp,
  buildInventoryOpenApiDocument,
  formatDocument,
} from './document';
import { REFUSAL_REASONS, refusal, type ReasonOf, type RefusalArea } from '../shared/refusal';
import { errorEnvelopeProblems } from '@rasta/nest-common';

/**
 * The committed contract is exactly what the generator produces.
 *
 * `docs/api/inventory-service.openapi.json` is checked in so an API change shows in a PR's diff;
 * this spec turns "remember to regenerate" into a failing test. That the document describes the
 * **real** application is `test/openapi.int-spec.ts`.
 */

type Operation = {
  security?: unknown;
  parameters: { name: string; in: string; required?: boolean }[];
  responses: Record<
    string,
    {
      headers?: Record<string, unknown>;
      content?: Record<string, { schema: { properties?: Record<string, unknown> } }>;
    }
  >;
};

describe('the committed OpenAPI document', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await buildDocumentationApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('omits transformed body constraints in the served document (FU-120)', () => {
    const body = JSON.parse(
      JSON.stringify(buildInventoryOpenApiDocument(app).paths['/v1/warehouses']!.post!.requestBody),
    );
    expect(body.content['application/json'].schema.properties.name).toEqual({
      type: 'string',
      pattern: WITHOUT_BIDI_CONTROL.source,
      description: expect.stringContaining('Constraints after a value-changing step are omitted'),
    });
    const field = createWarehouseSchema.shape.name;
    expect(field.safeParse(' ' + 'a'.repeat(200) + ' ').success).toBe(true);
    expect(field.safeParse('   ').success).toBe(false);
  });

  it('requires an order reference when opting into a full-order hold', () => {
    const operation = buildInventoryOpenApiDocument(app).paths['/v1/stock/reservations']!.post!;
    expect(operation.requestBody).toMatchObject({
      content: {
        'application/json': {
          schema: {
            properties: { requireUnreservedOrder: { type: 'boolean', enum: [true] } },
            required: ['lines'],
            anyOf: [
              { not: { required: ['requireUnreservedOrder'] } },
              { required: ['orderReference'] },
            ],
          },
        },
      },
    });
  });

  const committedPath = join(
    __dirname,
    '..',
    '..',
    '..',
    '..',
    'docs',
    'api',
    'inventory-service.openapi.json',
  );

  const allOperations = () =>
    Object.entries(buildInventoryOpenApiDocument(app).paths ?? {}).flatMap(([path, item]) =>
      Object.entries(item as Record<string, Operation>).map(([method, operation]) => ({
        key: `${method.toUpperCase()} ${path}`,
        operation,
      })),
    );
  const INTERNAL = ' /v1/internal/';
  /** The business routes: a user's bearer token, an Idempotency-Key on every command. */
  const operations = () => allOperations().filter((entry) => !entry.key.includes(INTERNAL));
  const operation = (key: string): Operation =>
    allOperations().find((entry) => entry.key === key)!.operation;

  it('matches the generator byte for byte (run `pnpm openapi:generate` after changing the API)', () => {
    const generated = formatDocument(buildInventoryOpenApiDocument(app), committedPath);
    expect(readFileSync(committedPath, 'utf8')).toBe(generated);
  });

  it('publishes the warehouse, stock, reservation (PR 1) and shipment (PR 2) routes, each closed', () => {
    expect(
      allOperations()
        .map((o) => o.key)
        .sort(),
    ).toEqual(Object.keys(RESPONSE_BODIES).sort());
    const keys = operations().map((o) => o.key);
    expect(keys.sort()).toEqual([
      'GET /v1/return-shipments',
      'GET /v1/return-shipments/{id}',
      'GET /v1/return-shipments/{id}/tracking',
      'GET /v1/shipments',
      'GET /v1/shipments/{id}',
      'GET /v1/shipments/{id}/tracking',
      'GET /v1/stock',
      'GET /v1/stock/movements',
      'GET /v1/stock/reservations',
      'GET /v1/stock/reservations/{id}',
      'GET /v1/stock/{id}',
      'GET /v1/warehouses',
      'GET /v1/warehouses/{id}',
      'POST /v1/return-shipments',
      'POST /v1/return-shipments/{id}/inspection',
      'POST /v1/return-shipments/{id}/receive',
      'POST /v1/return-shipments/{id}/resolution',
      'POST /v1/shipments',
      'POST /v1/shipments/{id}/deliver',
      'POST /v1/shipments/{id}/dispatch',
      'POST /v1/stock/adjustments',
      'POST /v1/stock/receipts',
      'POST /v1/stock/reservations',
      'POST /v1/stock/reservations/{id}/issue',
      'POST /v1/stock/reservations/{id}/release',
      'POST /v1/warehouses',
    ]);
    for (const { operation: op } of operations()) {
      expect(op.security).toEqual([{ bearer: [] }]);
    }
  });

  it('requires an Idempotency-Key on every command, offers its replay deadline (FU-171), and nothing else', () => {
    for (const { key, operation: op } of operations()) {
      const headers = op.parameters.filter((p) => p.in === 'header');
      if (key.startsWith('POST ')) {
        expect([key, headers]).toEqual([
          key,
          [
            expect.objectContaining({ name: 'Idempotency-Key', required: true }),
            expect.objectContaining({
              name: 'Idempotency-Replay-Deadline',
              required: false,
              schema: { type: 'string', pattern: '^[1-9][0-9]{0,15}$' },
            }),
          ],
        ]);
        expect(op.responses['409']?.headers).toHaveProperty('Retry-After');
      } else {
        expect([key, headers]).toEqual([key, []]);
        expect([key, op.responses['409']]).toEqual([key, undefined]);
      }
    }
  });

  it('types each stock command’s 422 and 409 with its closed reasons', () => {
    const codesOf = (key: string, status: string) => {
      const schema = operation(key).responses[status]?.content?.['application/json']?.schema as {
        properties: { details: { items: { properties: { code: { enum: string[] } } } } };
      };
      return schema.properties.details.items.properties.code.enum;
    };
    expect(codesOf('POST /v1/stock/reservations', '422')).toEqual([
      'INSUFFICIENT_AVAILABLE_STOCK',
      'LINES_SPAN_WAREHOUSES',
      'EXPIRY_OUT_OF_RANGE',
      'HOLDER_NOT_OWNER',
    ]);
    expect(codesOf('POST /v1/stock/reservations', '409')).toEqual(['ORDER_ALREADY_RESERVED']);
    expect(codesOf('POST /v1/stock/reservations/{id}/release', '409')).toEqual([
      'RESERVATION_NOT_ACTIVE',
    ]);
    expect(codesOf('POST /v1/stock/reservations/{id}/issue', '409')).toEqual([
      'RESERVATION_NOT_ACTIVE',
    ]);
    expect(codesOf('POST /v1/stock/adjustments', '422')).toEqual(
      Object.keys(REFUSAL_REASONS.stock),
    );
    expect(codesOf('POST /v1/shipments/{id}/deliver', '409')).toEqual([
      'SHIPMENT_NOT_CREATED',
      'SHIPMENT_NOT_DISPATCHED',
    ]);
  });

  it('answers 404 on a read by id and on a command whose body names a row, never on a list or on creating a warehouse', () => {
    expect(operation('GET /v1/stock/{id}').responses['404']).toBeDefined();
    expect(operation('POST /v1/stock/receipts').responses['404']).toBeDefined();
    expect(operation('POST /v1/shipments').responses['404']).toBeDefined();
    expect(operation('GET /v1/shipments/{id}/tracking').responses['404']).toBeDefined();
    expect(operation('GET /v1/stock').responses['404']).toBeUndefined();
    expect(operation('GET /v1/shipments').responses['404']).toBeUndefined();
    expect(operation('POST /v1/warehouses').responses['404']).toBeUndefined();
    expect(operation('POST /v1/warehouses').responses['422']).toBeUndefined();
  });

  it('gives a shipment command no 422: it breaks no stock rule, it can only be in the wrong state', () => {
    for (const key of [
      'POST /v1/shipments',
      'POST /v1/shipments/{id}/dispatch',
      'POST /v1/shipments/{id}/deliver',
    ]) {
      expect([key, operation(key).responses['422']]).toEqual([key, undefined]);
    }
  });

  it('lets a browser send every header a command publishes (PR-844 r1 F2)', () => {
    const policy = /allowedHeaders:\s*\[([^\]]*)\]/.exec(
      readFileSync(join(__dirname, '..', 'main.ts'), 'utf8'),
    )?.[1];
    const published = new Set(
      operations().flatMap(({ operation: op }) =>
        op.parameters.filter((p) => p.in === 'header').map((p) => p.name.toLowerCase()),
      ),
    );
    expect(published).toContain('idempotency-replay-deadline');
    for (const header of published) expect(policy).toContain(`'${header}'`);
  });

  it('publishes the internal routes for marketplace-service under the X-Internal-Token scheme, with no Idempotency-Key and no 404', () => {
    const document = buildInventoryOpenApiDocument(app);
    expect(document.components?.securitySchemes?.internalToken).toEqual(
      expect.objectContaining({ type: 'apiKey', in: 'header', name: 'X-Internal-Token' }),
    );
    expect(
      allOperations()
        .filter((entry) => entry.key.includes(INTERNAL))
        .map((entry) => entry.key)
        .sort(),
    ).toEqual([
      'GET /v1/internal/return-requests/{id}/receipt-evidence',
      'GET /v1/internal/return-requests/{id}/return-mirror',
      'GET /v1/internal/return-requests/{id}/return-shipment',
      'POST /v1/internal/return-requests/{id}/dispatch-withdrawal',
    ]);
    const proof = operation('GET /v1/internal/return-requests/{id}/receipt-evidence');
    const mirror = operation('GET /v1/internal/return-requests/{id}/return-mirror');
    const read = operation('GET /v1/internal/return-requests/{id}/return-shipment');
    const withdraw = operation('POST /v1/internal/return-requests/{id}/dispatch-withdrawal');
    for (const internal of [proof, mirror, read, withdraw]) {
      expect(internal.security).toEqual([{ internalToken: [] }]);
      expect(internal.parameters.filter((p) => p.in === 'header')).toEqual([]);
      expect(internal.responses['404']).toBeUndefined();
      expect(internal.responses['200']).toBeDefined();
    }
    const statuses = (op: Operation) => Object.keys(op.responses).sort();
    expect(statuses(read)).toEqual(['200', '400', '401', '403', '500']);
    expect(statuses(mirror)).toEqual(statuses(read));
    expect(statuses(proof)).toEqual(statuses(read));
    expect(proof.responses['200']?.content?.['application/json']?.schema).toMatchObject({
      additionalProperties: false,
      required: ['receipt'],
      properties: {
        receipt: {
          nullable: true,
          required: ['dispatchedAt', 'event'],
          properties: {
            dispatchedAt: { type: 'string', format: 'date-time' },
            dispatch: {
              additionalProperties: false,
              required: ['reservationId', 'event'],
              properties: {
                event: { properties: { payload: { properties: { lines: { type: 'array' } } } } },
              },
            },
            event: { properties: { payload: { properties: { lines: { type: 'array' } } } } },
          },
        },
      },
    });
    expect(mirror.responses['200']?.content?.['application/json']?.schema).toMatchObject({
      additionalProperties: false,
      required: ['receipt', 'resolution'],
      properties: {
        receipt: { nullable: true, properties: { lines: { type: 'array' } } },
        resolution: { nullable: true, properties: { dispositions: { type: 'array' } } },
      },
    });
    expect(statuses(withdraw)).toEqual(['200', '400', '401', '403', '409', '422', '500']);
    expect(
      Object.keys(
        withdraw.responses['200']?.content?.['application/json']?.schema.properties ?? {},
      ).sort(),
    ).toEqual(['outcome', 'reservationId', 'returnRequestId', 'returnShipment', 'withdrawnAt']);
  });

  it('types a dispatch refused for a withdrawn reservation as the 409 it is', () => {
    const codes = (
      operation('POST /v1/return-shipments').responses['409']?.content?.['application/json']
        ?.schema as {
        properties: { details: { items: { properties: { code: { enum: string[] } } } } };
      }
    ).properties.details.items.properties.code.enum;
    expect(codes).toContain('RETURN_DISPATCH_WITHDRAWN');
  });

  it('answers 201 when something is created, 200 otherwise', () => {
    for (const { key, operation: op } of operations()) {
      const created = RESPONSE_BODIES[key]?.status === '201';
      expect([key, op.responses['201'] !== undefined]).toEqual([key, created]);
      expect([key, op.responses['200'] !== undefined]).toEqual([key, !created]);
    }
  });

  it('accepts the error bodies the shared filter really sends, typed refusals included (audit 10-26 F3)', () => {
    const refusalOf = (area: string, code: string) =>
      refusal(area as RefusalArea, code as ReasonOf<RefusalArea>, 'Refused');
    expect(
      errorEnvelopeProblems(buildInventoryOpenApiDocument(app), { refusal: refusalOf }),
    ).toEqual([]);
  });
});
