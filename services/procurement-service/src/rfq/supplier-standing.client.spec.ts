import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { InternalTokenService, RastaError } from '@rasta/nest-common';
import type { ProcurementEnv } from '../config/env';
import {
  SupplierStandingClient,
  inviteeVerdictOf,
  type StandingOfOrganization,
} from './supplier-standing.client';

/**
 * The read of an invitee's standing (ADR-070 § 3, § 7): supplier-service's own answer, now, with a
 * tenant-less internal token in `X-Internal-Token` — and fail closed on anything else.
 */

const SECRET = randomBytes(24).toString('hex');
const ORG = 'ORG_01JABCDEFGHJKMNPQRSTVWXYZ0';
const AT = '2026-10-22T08:00:00.000Z';

const standing = (overrides: Partial<StandingOfOrganization> = {}): StandingOfOrganization => ({
  organizationId: ORG,
  contractingApprovedAt: null,
  goodsSupplyApprovedAt: AT,
  suspensions: [],
  asOf: AT,
  ...overrides,
});

const later = '2026-10-22T08:00:00.001Z';
const earlier = '2026-10-22T07:59:59.999Z';
const episode = { suspensionId: 'SUS_1', suspendedAt: AT, reinstatedAt: AT };
const first = { ...episode, suspendedAt: '2026-10-22T07:59:59.997Z', reinstatedAt: earlier };
const overlapping = { ...episode, suspensionId: 'SUS_2', suspendedAt: '2026-10-22T07:59:59.998Z' };
const active = { ...overlapping, reinstatedAt: null };
const malformed: [string, StandingOfOrganization][] = [
  ['overlapping closed episodes', standing({ suspensions: [first, overlapping] })],
  ['overlapping closed episodes newest first', standing({ suspensions: [overlapping, first] })],
  ['overlapping open and closed episodes', standing({ suspensions: [active, first] })],
  ['two open episodes', standing({ suspensions: [active, { ...episode, reinstatedAt: null }] })],
  [
    'a repeated ID across disjoint episodes',
    standing({ suspensions: [episode, { ...overlapping, suspendedAt: earlier }, first] }),
  ],
  ['future goods approval', standing({ goodsSupplyApprovedAt: later })],
  ['future contracting approval', standing({ contractingApprovedAt: later })],
  [
    'future suspension',
    standing({ suspensions: [{ ...episode, suspendedAt: later, reinstatedAt: null }] }),
  ],
  ['future reinstatement', standing({ suspensions: [{ ...episode, reinstatedAt: later }] })],
  [
    'reinstatement before suspension',
    standing({ suspensions: [{ ...episode, reinstatedAt: earlier }] }),
  ],
];

describe('inviteeVerdictOf', () => {
  const limits = {
    PROCUREMENT_SUPPLIER_STANDING_MAX_FUTURE_MS: 500,
    PROCUREMENT_SUPPLIER_STANDING_MAX_AGE_MS: 1000,
  };
  const verdict = (record: StandingOfOrganization, age = 0) =>
    inviteeVerdictOf(record, new Date(Date.parse(AT) + age), limits);

  it.each(malformed)('refuses %s even with clock tolerance', (_, record) => {
    expect(() => verdict(record)).toThrow(RastaError);
  });

  it('accepts both inclusive freshness boundaries and rejects one millisecond beyond', () => {
    for (const age of [-500, 1000]) expect(verdict(standing(), age)).toBe('ELIGIBLE');
    for (const age of [-501, 1001]) expect(() => verdict(standing(), age)).toThrow(RastaError);
  });

  it('an open suspension wins; then no GOODS_SUPPLY approval; otherwise eligible', () => {
    const open = { ...episode, suspensionId: 'SUS_2', reinstatedAt: null };
    expect(verdict(standing())).toBe('ELIGIBLE');
    expect(verdict(standing({ suspensions: [episode] }))).toBe('ELIGIBLE');
    expect(verdict(standing({ suspensions: [open, episode] }))).toBe('SUSPENDED');
    expect(verdict(standing({ goodsSupplyApprovedAt: null }))).toBe('NOT_QUALIFIED');
    // A contracting approval is construction's: it qualifies nobody to supply goods.
    expect(verdict(standing({ goodsSupplyApprovedAt: null, contractingApprovedAt: AT }))).toBe(
      'NOT_QUALIFIED',
    );
  });

  it('accepts touching intervals in either order without rearranging the snapshot', () => {
    const second = { ...overlapping, suspendedAt: earlier };
    const snapshot = standing({ suspensions: [second, first] });
    expect(verdict(snapshot)).toBe('ELIGIBLE');
    expect(snapshot.suspensions).toEqual([second, first]);
    expect(verdict(standing({ suspensions: [first, second] }))).toBe('ELIGIBLE');
  });
});

describe('SupplierStandingClient', () => {
  let server: Server;
  let url: string;
  let answer: (request: IncomingMessage, response: ServerResponse) => void;
  const seen: IncomingMessage[] = [];

  beforeAll(async () => {
    server = createServer((request, response) => {
      seen.push(request);
      answer(request, response);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    seen.length = 0;
  });

  const tokens = new InternalTokenService(SECRET, 'rasta-internal', 300);
  const client = (overrides: Partial<ProcurementEnv> = {}) =>
    new SupplierStandingClient(
      {
        SUPPLIER_SERVICE_URL: url,
        PROCUREMENT_SUPPLIER_REQUEST_TIMEOUT_MS: 2000,
        ...overrides,
      } as ProcurementEnv,
      tokens,
    );
  const json =
    (body: unknown, status = 200) =>
    (_: IncomingMessage, response: ServerResponse) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
  const codeOf = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      return error instanceof RastaError ? error.code : 'OTHER';
    }
    return 'NONE';
  };

  it('asks for one organization with a tenant-less service token in X-Internal-Token, never Authorization', async () => {
    answer = json(standing());

    await expect(client().fetchStanding(ORG)).resolves.toEqual(standing());

    const [request] = seen;
    expect(request?.url).toBe(`/v1/suppliers/standing-snapshot/${ORG}`);
    expect(request?.headers.authorization).toBeUndefined();
    const claims = await tokens.verify(
      String(request?.headers['x-internal-token']),
      'supplier-service',
    );
    expect(claims).toMatchObject({ callerService: 'procurement-service' });
    expect((claims as { organizationId?: string }).organizationId).toBeUndefined();
  });

  it.each<[string, typeof answer]>([
    ...malformed.map<[string, typeof answer]>(([label, record]) => [label, json(record)]),
    ['submillisecond event', json(standing({ goodsSupplyApprovedAt: AT.replace('Z', '1Z') }))],
    ['a status that is not 200', json(standing(), 404)],
    [
      'a body that is not JSON',
      (_: IncomingMessage, response: ServerResponse) => response.end('<html>'),
    ],
    ['a field the contract does not name', json({ ...standing(), reason: 'fraud' })],
    [
      'no GOODS_SUPPLY field (an older supplier-service)',
      json((({ goodsSupplyApprovedAt: _, ...rest }) => rest)(standing())),
    ],
    ['an answer about another organization', json(standing({ organizationId: 'ORG_OTHER' }))],
    ['a body over the size bound', json({ ...standing(), pad: 'x'.repeat(300 * 1024) })],
  ])('fails closed on %s: 503 UPSTREAM_UNAVAILABLE', async (_label, handler) => {
    answer = handler;
    expect(await codeOf(client().fetchStanding(ORG))).toBe('UPSTREAM_UNAVAILABLE');
  });

  it('past its timeout is 504 UPSTREAM_TIMEOUT; unreachable is 503', async () => {
    answer = (_, response) => setTimeout(() => json(standing())(_, response), 1000);
    expect(
      await codeOf(client({ PROCUREMENT_SUPPLIER_REQUEST_TIMEOUT_MS: 100 }).fetchStanding(ORG)),
    ).toBe('UPSTREAM_TIMEOUT');

    expect(
      await codeOf(client({ SUPPLIER_SERVICE_URL: 'http://127.0.0.1:1' }).fetchStanding(ORG)),
    ).toBe('UPSTREAM_UNAVAILABLE');
  });
});
