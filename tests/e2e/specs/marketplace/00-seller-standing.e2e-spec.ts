import { isDeepStrictEqual } from 'node:util';
import { test, expect, errorCode, idempotencyKey, minor, type Actor } from '../../src/api';
import { ORG } from '../../src/env';
import { activeSeller, GOODS, publishedOffer, qualifySeller, type Seller } from './seller';

interface PartyState {
  orders: string[];
  transactions: string[];
  holds: string[];
  balances: bigint[];
}

// Both lists are newest first. Even on a reused stack a new row changes the
// first page. Read each party's own view, including the supplier's incoming side.
async function newest(actor: Actor, path: string): Promise<string[]> {
  const response = await actor.get(path);
  expect(response.status).toBe(200);
  const { items } = response.body as { items: { id: string }[] };
  return items.map(({ id }) => id);
}

async function partyState(actor: Actor, role: 'BUYER' | 'SUPPLIER'): Promise<PartyState> {
  const [orders, transactions, response] = await Promise.all([
    newest(actor, `/v1/orders?role=${role}&limit=1`),
    newest(actor, `/v1/transactions?includeIncoming=${role === 'SUPPLIER'}&limit=1`),
    actor.get('/v1/wallets/me'),
  ]);
  expect(response.status).toBe(200);
  const wallet = response.body as {
    id: string;
    ledgerBalanceMinor: string;
    availableBalanceMinor: string;
    pendingBalanceMinor: string;
  };
  const holds = await actor.get(`/v1/wallets/${wallet.id}/holds?status=ACTIVE`);
  expect(holds.status).toBe(200);
  const { items } = holds.body as { items: { reference: string }[] };
  return {
    orders,
    transactions,
    holds: items.map((hold) => hold.reference).sort(),
    balances: [
      wallet.ledgerBalanceMinor,
      wallet.availableBalanceMinor,
      wallet.pendingBalanceMinor,
    ].map((value) => {
      expect(typeof value).toBe('string');
      return minor(value);
    }),
  };
}

async function expectRefusal(
  buyer: Actor,
  seller: Actor,
  line: Awaited<ReturnType<typeof publishedOffer>>,
): Promise<void> {
  const snapshot = async () => {
    const [buyerState, sellerState, offers] = await Promise.all([
      partyState(buyer, 'BUYER'),
      partyState(seller, 'SUPPLIER'),
      seller.get('/v1/offers'),
    ]);
    expect(offers.status).toBe(200);
    const { items } = offers.body as {
      items: { id: string; version: number; status: string; availableQuantity: number }[];
    };
    const stock = items.find((offer) => offer.id === line.offerId);
    expect(stock?.status).toBe('PUBLISHED');
    expect(stock?.version).toBe(line.offerVersion);
    expect(stock?.availableQuantity).toBeGreaterThan(0);
    return { buyerState, sellerState, quantity: stock?.availableQuantity };
  };
  const before = await snapshot();
  const request = {
    idempotencyKey: idempotencyKey('seller-standing'),
    body: { lines: [{ ...line, quantity: 1 }] },
  };
  for (const attempt of ['placement', 'same-key retry']) {
    const refused = await buyer.post('/v1/orders', request);
    expect(refused.status, attempt).toBe(422);
    expect(errorCode(refused.body)).toBe('BUSINESS_RULE_VIOLATION');
    expect(Object.hasOwn(refused.body as object, 'id')).toBe(false);

    // Keep financial amounts and hold references out of failure diffs.
    const after = await snapshot();
    expect(after.quantity).toBe(before.quantity);
    for (const party of ['buyerState', 'sellerState'] as const) {
      for (const field of ['orders', 'transactions', 'holds', 'balances'] as const) {
        expect(
          isDeepStrictEqual(after[party][field], before[party][field]),
          `${attempt} changed ${party} ${field}`,
        ).toBe(true);
      }
    }
  }
}

test('claiming goods supply without approval cannot create a parts order', async ({
  tenantA,
  tenantB,
}) => {
  // A remains unqualified across reruns. B is the approved seller in the other specs.
  const profile = await activeSeller(tenantA, ORG.a);
  expect(profile.qualifiedFor).not.toContain(GOODS);
  await expectRefusal(tenantB, tenantA, await publishedOffer(tenantA));
});

test('suspending an approved seller blocks an already published offer', async ({
  tenantA,
  tenantB,
  systemAdmin,
}) => {
  const profile = await qualifySeller(tenantB, systemAdmin);
  const line = await publishedOffer(tenantB);
  const path = `/v1/suppliers/${profile.id}`;
  const suspended = await systemAdmin.post(`${path}/suspend`, {
    body: {
      reason: 'E2E marketplace standing at placement',
      latestSuspensionId: profile.suspensions[0]?.id ?? null,
    },
  });
  expect(suspended.status).toBe(200);
  const detail = suspended.body as Seller;
  const opened = detail.suspensions.find((episode) => episode.open);
  if (!opened?.id) throw new Error('Supplier suspension did not return an open episode');
  try {
    expect(detail.status).toBe('SUSPENDED');
    expect(detail.qualifiedFor).not.toContain(GOODS);
    await expectRefusal(tenantA, tenantB, line);
  } finally {
    // Close only the episode opened above, even if placement unexpectedly succeeded.
    const restored = await systemAdmin.post(`${path}/reinstate`, {
      body: { reason: 'E2E marketplace standing check finished', suspensionId: opened.id },
    });
    expect(restored.status).toBe(200);
    expect((restored.body as Seller).status).toBe('ACTIVE');
    expect((restored.body as Seller).qualifiedFor).toContain(GOODS);
  }
});
