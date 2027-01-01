/**
 * @jest-environment node
 */
import { GatewayRequestError } from './gateway';
import {
  DIRECTORY_BATCH_SIZE,
  fetchOfferSuppliers,
  MAX_BATCHES,
  MAX_PAGES_PER_BATCH,
} from './offer-suppliers';
import type { WebSession } from './session';
import type { SupplierSummary } from './suppliers';
import { supplierRecordHref, supplierRecordScope } from '@/app/suppliers/supplier-record-link';
import { offerSupplierStanding } from '@/lib/offer-supplier-standing';
import { actingAccessToken } from '@/test/session-token';

const mockCallGateway = jest.fn();
jest.mock('./gateway', () => ({
  ...jest.requireActual('./gateway'),
  callGateway: (...args: unknown[]) => mockCallGateway(...args),
}));

const session: WebSession = {
  subject: 'USR_1',
  username: 'buyer',
  organizationId: 'ORG_BUYER',
  accessToken: actingAccessToken('ORG_BUYER'),
  accessTokenExpiresAt: 2_000_000_000,
  refreshToken: 'refresh-token-value',
  csrfToken: 'csrf',
  issuedAt: 1_900_000_000,
};

const entry = (organizationId: string) => ({
  id: `SUP_${organizationId}`,
  organizationId,
  displayName: `نام ${organizationId}`,
  status: 'ACTIVE',
  capabilities: ['GOODS_SUPPLY'],
  qualifiedFor: ['GOODS_SUPPLY'],
  registeredAt: '2026-08-01T08:00:00.000Z',
});

const directoryPage = (items: SupplierSummary[], nextCursor: string | null = null) => ({
  data: { items, nextCursor, hasMore: nextCursor !== null },
  correlationId: 'COR_1',
});

const page = (ids: string[], nextCursor: string | null) =>
  directoryPage(ids.map(entry), nextCursor);

beforeEach(() => {
  Object.assign(process.env, {
    API_GATEWAY_URL: 'http://gateway.test:3000',
    OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
    WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
  });
  mockCallGateway.mockReset();
});

const ORG_A = 'ORG-OFFER-A';
const ORG_B = 'ORG-OFFER-B';
const org = (i: number) => `ORG-OFFER-${String(i).padStart(4, '0')}`;

/** The `organizationId` values one gateway call asked for. */
const pathOf = (call: number): string =>
  String((mockCallGateway.mock.calls[call]?.[0] as { path?: string } | undefined)?.path);
const askedIn = (call: number): string[] =>
  new URL(pathOf(call), 'http://x').searchParams.getAll('organizationId');

const reader: WebSession = {
  ...session,
  accessToken: actingAccessToken(session.organizationId, ['UNION_ADMIN']),
};

function recordLink(supplier: SupplierSummary | undefined, viewer = reader): string | null {
  return supplier ? supplierRecordHref(supplierRecordScope(viewer), supplier) : null;
}

function expectUnknown(found: ReadonlyMap<string, SupplierSummary>, organizationId: string): void {
  const supplier = found.get(organizationId);
  expect(supplier).toBeUndefined();
  expect(recordLink(supplier)).toBeNull();
  expect(offerSupplierStanding(organizationId, supplier)).toEqual({ name: null, state: 'UNKNOWN' });
}

describe('fetchOfferSuppliers', () => {
  const active = entry(ORG_A);
  const suspended = { ...active, status: 'SUSPENDED' };

  it('asks the directory for exactly the wanted organizations, once', async () => {
    mockCallGateway.mockResolvedValueOnce(page([ORG_A, ORG_B], null));
    const found = await fetchOfferSuppliers(session, [ORG_A, ORG_B, ORG_A]);
    expect([...found.keys()].sort()).toEqual([ORG_A, ORG_B]);
    expect(mockCallGateway).toHaveBeenCalledTimes(1);
    expect(askedIn(0)).toEqual([ORG_A, ORG_B]);
    expect(pathOf(0)).toMatch(/^\/v1\/suppliers\?/);
  });

  it('asks for nothing when there are no offers', async () => {
    expect((await fetchOfferSuppliers(session, [])).size).toBe(0);
    expect(mockCallGateway).not.toHaveBeenCalled();
  });

  it(`splits more than ${DIRECTORY_BATCH_SIZE} organizations into batches of at most that`, async () => {
    const ids = Array.from({ length: DIRECTORY_BATCH_SIZE + 1 }, (_, i) => org(i));
    mockCallGateway.mockImplementation(({ path }: { path: string }) => {
      const asked = new URL(path, 'http://x').searchParams.getAll('organizationId');
      return Promise.resolve(page(asked, null));
    });
    const found = await fetchOfferSuppliers(session, ids);
    expect(found.size).toBe(ids.length);
    expect(mockCallGateway).toHaveBeenCalledTimes(2);
    expect(askedIn(0)).toHaveLength(DIRECTORY_BATCH_SIZE);
    expect(askedIn(1)).toEqual([org(DIRECTORY_BATCH_SIZE)]);
  });

  it('bounds the number of batches; the rest stays unknown', async () => {
    const ids = Array.from({ length: DIRECTORY_BATCH_SIZE * (MAX_BATCHES + 1) }, (_, i) => org(i));
    mockCallGateway.mockResolvedValue(page([], null));
    await fetchOfferSuppliers(session, ids);
    expect(mockCallGateway).toHaveBeenCalledTimes(MAX_BATCHES);
  });

  it('never sends an id the service would refuse, and leaves it unknown', async () => {
    mockCallGateway.mockResolvedValueOnce(page([ORG_A], null));
    const found = await fetchOfferSuppliers(session, [ORG_A, 'not an org', 'ORG_1']);
    expect([...found.keys()]).toEqual([ORG_A]);
    expect(askedIn(0)).toEqual([ORG_A]);
  });

  it('leaves an unlisted organization out rather than guessing', async () => {
    mockCallGateway.mockResolvedValueOnce(page([ORG_A], null));
    const found = await fetchOfferSuppliers(session, [ORG_A, 'ORG-GONE']);
    expect([...found.keys()]).toEqual([ORG_A]);
  });

  it('ignores an entry for an organization it did not ask for', async () => {
    mockCallGateway.mockResolvedValueOnce(page([ORG_A, ORG_B], null));
    const found = await fetchOfferSuppliers(session, [ORG_A]);
    expect([...found.keys()]).toEqual([ORG_A]);
  });

  it.each([
    ['active then suspended', active, suspended],
    ['suspended then active', suspended, active],
    ['different profiles with the same status', active, { ...active, id: 'SUP_OTHER' }],
    ['identical entries', active, active],
  ])('leaves only the repeated organization unknown for %s', async (_case, first, second) => {
    mockCallGateway.mockResolvedValueOnce(directoryPage([first, entry(ORG_B), second]));
    const found = await fetchOfferSuppliers(session, [ORG_A, ORG_B]);
    expect(found.has(ORG_A)).toBe(false);
    expect(found.get(ORG_B)).toEqual(entry(ORG_B));
  });

  it('detects a conflict across pages and keeps a uniquely suspended peer', async () => {
    const peer = { ...entry(ORG_B), status: 'SUSPENDED' };
    mockCallGateway
      .mockResolvedValueOnce(directoryPage([suspended, peer], 'NEXT'))
      .mockResolvedValueOnce(directoryPage([active]));
    const found = await fetchOfferSuppliers(session, [ORG_A, ORG_B]);
    expect(found.has(ORG_A)).toBe(false);
    expect(found.get(ORG_B)).toEqual(peer);
  });

  it('ignores a third entry on a later page but recovers on a clean fetch', async () => {
    mockCallGateway
      .mockResolvedValueOnce(directoryPage([active, suspended], 'NEXT'))
      .mockResolvedValueOnce(directoryPage([active]))
      .mockResolvedValueOnce(directoryPage([suspended]));
    expect((await fetchOfferSuppliers(session, [ORG_A])).has(ORG_A)).toBe(false);
    expect((await fetchOfferSuppliers(session, [ORG_A])).get(ORG_A)).toEqual(suspended);
    expect(mockCallGateway).toHaveBeenCalledTimes(3);
  });

  it('ignores a conflicting entry from a batch that did not ask for the organization', async () => {
    const ids = Array.from({ length: DIRECTORY_BATCH_SIZE }, (_, i) => org(i));
    mockCallGateway
      .mockResolvedValueOnce(directoryPage([active]))
      .mockResolvedValueOnce(directoryPage([suspended]));
    const found = await fetchOfferSuppliers(session, [...ids, ORG_A]);
    expect(askedIn(1)).toEqual([ORG_A]);
    expect(found.get(ORG_A)).toEqual(suspended);
  });

  it('retries the same scoped first page on 503 and restores only exact, readable links', async () => {
    const peer = { ...entry(ORG_B), id: 'SUP_2?#', status: 'SUSPENDED' };
    mockCallGateway
      .mockRejectedValueOnce(new GatewayRequestError(503, 'COR_1'))
      .mockResolvedValueOnce(directoryPage([peer, entry('ORG-OTHER'), active]));

    const found = await fetchOfferSuppliers(reader, [ORG_A, 'not an org', ORG_B, ORG_A]);

    expect(mockCallGateway).toHaveBeenCalledTimes(2);
    expect(askedIn(0)).toEqual([ORG_A, ORG_B]);
    expect(pathOf(0)).not.toContain('cursor=');
    for (const call of [1, 2]) {
      expect(mockCallGateway).toHaveBeenNthCalledWith(
        call,
        expect.objectContaining({
          path: pathOf(0),
          credential: { organizationId: reader.organizationId, accessToken: reader.accessToken },
        }),
      );
    }
    expect(found.size).toBe(2);
    expect(found.get(ORG_A)).toEqual(active);
    expect(recordLink(found.get(ORG_A))).toBe('/suppliers/SUP_ORG-OFFER-A');
    expect(recordLink(found.get(ORG_B))).toBe('/suppliers/SUP_2%3F%23');
    expect(offerSupplierStanding(ORG_B, found.get(ORG_B)).state).toBe('SUSPENDED');
    const buyer = {
      ...session,
      accessToken: actingAccessToken(session.organizationId, ['PROCUREMENT_USER']),
    };
    expect(recordLink(found.get(ORG_A), buyer)).toBeNull();
    expectUnknown(found, 'ORG-OTHER');
  });

  it('shares the two-call budget between retry and pagination', async () => {
    mockCallGateway
      .mockRejectedValueOnce(new GatewayRequestError(503, 'COR_1'))
      .mockResolvedValueOnce(page([ORG_A], 'MORE'));
    const found = await fetchOfferSuppliers(session, [ORG_A, ORG_B]);
    expect(mockCallGateway).toHaveBeenCalledTimes(2);
    expect(pathOf(1)).toBe(pathOf(0));
    expect(found.get(ORG_A)).toEqual(active);
    expectUnknown(found, ORG_B);
  });

  it('keeps a seller’s own performance lookup single-attempt on 503', async () => {
    const seller = {
      ...session,
      organizationId: ORG_A,
      accessToken: actingAccessToken(ORG_A, ['SUPPLIER']),
    };
    mockCallGateway.mockRejectedValueOnce(new GatewayRequestError(503, 'COR_1'));
    const found = await fetchOfferSuppliers(seller, [ORG_A]);
    expect(mockCallGateway).toHaveBeenCalledTimes(1);
    expectUnknown(found, ORG_A);
  });

  it('retries a comparison even when its last batch contains only the acting organization', async () => {
    const ids = Array.from({ length: DIRECTORY_BATCH_SIZE }, (_, i) => org(i));
    const buyer = {
      ...session,
      organizationId: ORG_A,
      accessToken: actingAccessToken(ORG_A, ['PROCUREMENT_USER']),
    };
    mockCallGateway
      .mockResolvedValueOnce(page([org(0)], null))
      .mockRejectedValueOnce(new GatewayRequestError(503, 'COR_2'))
      .mockResolvedValueOnce(page([ORG_A], null));
    const found = await fetchOfferSuppliers(buyer, [...ids, ORG_A]);
    expect(mockCallGateway).toHaveBeenCalledTimes(3);
    expect(askedIn(1)).toEqual([ORG_A]);
    expect(pathOf(2)).toBe(pathOf(1));
    expect(found.get(org(0))).toEqual(entry(org(0)));
    expect(recordLink(found.get(ORG_A), buyer)).toBe('/suppliers/SUP_ORG-OFFER-A');
  });

  it('keeps what one batch found when another fails twice', async () => {
    const ids = Array.from({ length: DIRECTORY_BATCH_SIZE + 1 }, (_, i) => org(i));
    mockCallGateway
      .mockResolvedValueOnce(page([org(0)], null))
      .mockRejectedValueOnce(new GatewayRequestError(503, 'COR_2'))
      .mockRejectedValueOnce(new GatewayRequestError(503, 'COR_3'));
    const found = await fetchOfferSuppliers(session, ids);
    expect([...found.keys()]).toEqual([org(0)]);
    expect(mockCallGateway).toHaveBeenCalledTimes(3);
    expect(askedIn(1)).toEqual([org(DIRECTORY_BATCH_SIZE)]);
    expect(pathOf(2)).toBe(pathOf(1));
    expectUnknown(found, org(DIRECTORY_BATCH_SIZE));
  });

  it('does not retry a 503 on a continuation page', async () => {
    mockCallGateway
      .mockResolvedValueOnce(page([ORG_A], 'MORE'))
      .mockRejectedValueOnce(new GatewayRequestError(503, 'COR_2'));
    const found = await fetchOfferSuppliers(session, [ORG_A, ORG_B]);
    expect(mockCallGateway).toHaveBeenCalledTimes(2);
    expect(pathOf(1)).toContain('cursor=MORE');
    expect(found.get(ORG_A)).toEqual(active);
    expectUnknown(found, ORG_B);
  });

  it.each([
    ['a refusal', new GatewayRequestError(403, 'COR_3')],
    ['a 400', new GatewayRequestError(400, 'COR_4')],
    ['a 401', new GatewayRequestError(401, 'COR_5')],
    ['a 404', new GatewayRequestError(404, 'COR_6')],
    ['a 502', new GatewayRequestError(502, 'COR_7')],
    ['an unexpected error', new Error('socket hang up')],
  ])('answers nothing (unknown) on %s, never throws', async (_name, error) => {
    mockCallGateway.mockRejectedValueOnce(error);
    const found = await fetchOfferSuppliers(session, [ORG_A]);
    expect(found.size).toBe(0);
    expectUnknown(found, ORG_A);
    expect(mockCallGateway).toHaveBeenCalledTimes(1);
  });

  it('treats a malformed page as unknown', async () => {
    mockCallGateway.mockResolvedValueOnce({ data: { items: [{ id: 1 }] }, correlationId: 'C' });
    expect((await fetchOfferSuppliers(session, [ORG_A])).size).toBe(0);
    expect(mockCallGateway).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['denied', new GatewayRequestError(403, 'COR_2')],
    ['malformed', { data: { items: [active] }, correlationId: 'COR_2' }],
    ['ambiguous', directoryPage([active, suspended])],
  ])('leaves no link or qualification when the retry is %s', async (_reason, response) => {
    mockCallGateway.mockRejectedValueOnce(new GatewayRequestError(503, 'COR_1'));
    if (response instanceof Error) mockCallGateway.mockRejectedValueOnce(response);
    else mockCallGateway.mockResolvedValueOnce(response);
    const found = await fetchOfferSuppliers(reader, [ORG_A]);
    expect(mockCallGateway).toHaveBeenCalledTimes(2);
    expectUnknown(found, ORG_A);
  });

  it('follows a batch for a bounded number of pages, with the same ids', async () => {
    mockCallGateway.mockResolvedValue(page([], 'MORE'));
    await fetchOfferSuppliers(session, [ORG_A]);
    expect(mockCallGateway).toHaveBeenCalledTimes(MAX_PAGES_PER_BATCH);
    expect(askedIn(1)).toEqual([ORG_A]);
    expect(pathOf(1)).toContain('cursor=MORE');
  });
});
