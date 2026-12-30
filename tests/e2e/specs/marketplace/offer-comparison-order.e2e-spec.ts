import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ID_PREFIXES, prefixedIdSchema, ULID_REGEX } from '@rasta/contracts';
import { errorCode, expect, idempotencyKey, minor, test, until, type Actor } from '../../src/api';
import { ORG } from '../../src/env';
import { qualifySeller } from './seller';

const currency = 'IRR';
const quantity = 3;
const holdPrefix = 'HLD_';
const workflowTimeoutMs = 30_000;

interface Terms {
  unitPriceMinor: string;
  minimumQuantity: number;
  availableQuantity: number;
}

interface Offer extends Terms {
  id: string;
  version: number;
  productId: string;
}

interface Order {
  id: string;
  status: string;
  economicTransactionId: string | null;
  lines: unknown[];
}

async function read<T>(actor: Actor, path: string): Promise<T> {
  const response = await actor.get(path);
  expect(response.status).toBe(200);
  return response.body as T;
}

// Keep amounts, free text and other tenants' fields out of assertion failures.
function checkFields(actual: unknown, expected: Record<string, unknown>): void {
  expect(typeof actual === 'object' && actual !== null, 'response record').toBe(true);
  for (const [name, value] of Object.entries(expected)) {
    expect(isDeepStrictEqual((actual as Record<string, unknown>)[name], value), name).toBe(true);
  }
}

async function publish(
  seller: Actor,
  productId: string,
  terms: Terms,
): Promise<Offer & { revision: string }> {
  const response = await seller.post('/v1/offers', {
    idempotencyKey: idempotencyKey('offer'),
    body: { productId, ...terms, currency, leadTimeDays: 2, publish: true },
  });
  expect(response.status).toBe(201);
  const offer = response.body as Offer & { revision: string };
  prefixedIdSchema(ID_PREFIXES.offer).parse(offer.id);
  expect(offer.version).toBeGreaterThan(0);
  expect(typeof offer.revision).toBe('string');
  checkFields(offer, {
    productId,
    ...terms,
    currency,
    status: 'PUBLISHED',
    supplierOrganizationId: ORG.b,
  });
  return offer;
}

// Compare the buyer's two views of this SKU, including the losing offer.
async function select(
  buyer: Actor,
  sku: string,
  requested: number,
  first: Offer,
  second: Offer,
  secondQualification: 'QUALIFIED' | 'UNAVAILABLE',
): Promise<Offer> {
  const query = `quantity=${requested}&sort=PRICE_ASC`;
  const search = await read<{ items: { id: string; offers: Offer[] }[] }>(
    buyer,
    `/v1/products?q=${encodeURIComponent(sku)}&${query}`,
  );
  expect(search.items.length).toBe(1);
  const product = search.items[0]!;
  checkFields(product, { id: first.productId, sku });
  const { items } = await read<{ items: Offer[] }>(
    buyer,
    `/v1/products/${first.productId}/offers?${query}`,
  );
  expect(items.length).toBe(2);
  expect(isDeepStrictEqual(product.offers, items), 'search and comparison agree').toBe(true);
  for (const [index, offer] of [first, second].entries()) {
    const { id, productId, version, unitPriceMinor, availableQuantity, minimumQuantity } = offer;
    checkFields(items[index], {
      id,
      productId,
      version,
      unitPriceMinor,
      availableQuantity,
      minimumQuantity,
      currency,
      supplierOrganizationId: ORG.b,
      status: 'PUBLISHED',
      supplierQualification: index === 0 ? 'QUALIFIED' : secondQualification,
    });
    expect(Object.hasOwn(items[index]!, 'revision')).toBe(false);
  }
  return items[0]!;
}

interface Account {
  organizationId: string;
  accountCode: string;
  currency: string;
  debitMinor: string;
  creditMinor: string;
}

function amount(value: unknown): bigint {
  expect(typeof value === 'string' && /^\d+$/.test(value), 'unsigned minor units').toBe(true);
  return minor(value);
}

async function funds(buyer: Actor, platformAdmin: Actor) {
  const wallet = await read<{
    id: string;
    ledgerBalanceMinor: string;
    availableBalanceMinor: string;
    pendingBalanceMinor: string;
  }>(buyer, '/v1/wallets/me');
  const walletId = prefixedIdSchema(ID_PREFIXES.wallet).parse(wallet.id);
  checkFields(wallet, { organizationId: ORG.a, currency });
  const holds = await read<{ items: { id: string; reference: string }[] }>(
    buyer,
    `/v1/wallets/${walletId}/holds`,
  );
  const trial = await read<{
    accounts: Account[];
    totalDebitMinor: string;
    totalCreditMinor: string;
  }>(platformAdmin, `/v1/ledger/trial-balance?currency=${currency}`);
  checkFields(trial, { currency, balanced: true });
  expect(amount(trial.totalDebitMinor) === amount(trial.totalCreditMinor), 'balanced ledger').toBe(
    true,
  );
  const postings = (purpose: 'WALLET' | 'ESCROW') => {
    const accounts = trial.accounts.filter(
      (row) =>
        row.organizationId === ORG.a &&
        row.currency === currency &&
        row.accountCode === `LIAB-${ORG.a}-${purpose}`,
    );
    expect(accounts.length).toBeLessThanOrEqual(1);
    const account = accounts[0];
    if (account) checkFields(account, { accountType: 'LIABILITY' });
    return {
      debit: account ? amount(account.debitMinor) : 0n,
      credit: account ? amount(account.creditMinor) : 0n,
    };
  };
  const ledger = amount(wallet.ledgerBalanceMinor);
  const available = amount(wallet.availableBalanceMinor);
  const pending = amount(wallet.pendingBalanceMinor);
  const cash = postings('WALLET');
  const escrow = postings('ESCROW');
  expect(ledger === available + pending, 'wallet conservation').toBe(true);
  expect(cash.credit - cash.debit === available, 'available matches wallet account').toBe(true);
  expect(escrow.credit - escrow.debit === pending, 'pending matches escrow account').toBe(true);
  return { walletId, ledger, available, pending, holds: holds.items, cash, escrow };
}

async function newest(actor: Actor, path: string): Promise<string[]> {
  const { items } = await read<{ items: { id: string }[] }>(actor, path);
  return items.map(({ id }) => id);
}

test('quantity selects stocked parts at current terms and cancellation refunds one hold once', async ({
  tenantA: buyer,
  tenantB: seller,
  systemAdmin,
  platformAdmin,
}) => {
  await qualifySeller(seller, systemAdmin);
  // Two listings from the isolated stack's qualified supplier share only this run's product.
  const sku = `E2E-SKU-${randomUUID()}`;
  const product = await seller.post('/v1/products', {
    idempotencyKey: idempotencyKey('product'),
    body: { sku, name: 'فیلتر روغن موتور', category: 'PARTS', kind: 'GOOD', unit: 'عدد' },
  });
  expect(product.status).toBe(201);
  const productId = prefixedIdSchema(ID_PREFIXES.product).parse(
    (product.body as { id: string }).id,
  );
  const small = await publish(seller, productId, {
    unitPriceMinor: '200000',
    minimumQuantity: 1,
    availableQuantity: 2,
  });
  const bulk = await publish(seller, productId, {
    unitPriceMinor: '250000',
    minimumQuantity: 2,
    availableQuantity: 10,
  });
  expect(small.id === bulk.id).toBe(false);
  await select(buyer, sku, 1, small, bulk, 'UNAVAILABLE');
  await select(buyer, sku, 2, small, bulk, 'QUALIFIED');
  const selected = await select(buyer, sku, quantity, bulk, small, 'UNAVAILABLE');
  const unitPriceMinor = '280000';
  const update = await seller.patch(`/v1/offers/${bulk.id}`, {
    idempotencyKey: idempotencyKey('reprice'),
    body: { unitPriceMinor, expectedRevision: bulk.revision, expectedVersion: bulk.version },
  });
  expect(update.status).toBe(200);
  const repriced = { ...bulk, unitPriceMinor, version: bulk.version + 1 };
  checkFields(update.body, { id: selected.id, version: repriced.version, unitPriceMinor });

  const snapshot = async () => ({
    orders: await newest(buyer, '/v1/orders?role=BUYER&limit=1'),
    transactions: await newest(
      buyer,
      '/v1/transactions?sourceType=ORDER&includeIncoming=false&limit=1',
    ),
    funds: await funds(buyer, platformAdmin),
  });
  const before = await snapshot();
  const total = amount(unitPriceMinor) * BigInt(quantity);
  expect(before.funds.available >= total, 'funded buyer fixture').toBe(true);
  const orderBody = (offer: Offer) => ({
    lines: [{ offerId: offer.id, offerVersion: offer.version, quantity }],
  });
  const stale = await buyer.post('/v1/orders', {
    idempotencyKey: idempotencyKey('stale'),
    body: orderBody(selected),
  });
  expect(stale.status).toBe(409);
  expect(errorCode(stale.body)).toBe('OPTIMISTIC_LOCK_FAILED');
  checkFields((stale.body as { details: unknown[] }).details[0], {
    path: 'lines[0].offerVersion',
    code: 'OFFER_VERSION_CHANGED',
  });
  expect(
    isDeepStrictEqual(await snapshot(), before),
    'no order, transaction, hold or posting',
  ).toBe(true);

  const refreshed = await select(buyer, sku, quantity, repriced, small, 'UNAVAILABLE');
  const place = { idempotencyKey: idempotencyKey('order'), body: orderBody(refreshed) };
  const placed = await buyer.post('/v1/orders', place);
  expect(placed.status).toBe(201);
  const orderId = prefixedIdSchema(ID_PREFIXES.order).parse((placed.body as Order).id);
  const receipt = { id: orderId, status: 'PENDING', totalAmountMinor: total.toString() };
  checkFields(placed.body, receipt);
  const path = `/v1/orders/${orderId}`;
  const waitFor = (status: 'FUNDS_HELD' | 'CANCELLED'): Promise<Order> =>
    until(
      `parts order to reach ${status}`,
      async () => {
        const order = await read<Order>(buyer, path);
        return order.id === orderId && order.status === status ? order : undefined;
      },
      workflowTimeoutMs,
    );
  const held = await waitFor('FUNDS_HELD');
  const transactionId = prefixedIdSchema(ID_PREFIXES.transaction).parse(held.economicTransactionId);
  const opening = before.funds;
  const previous = new Set(opening.holds.map(({ id }) => id));
  const verify = async (order: Order, status: 'FUNDS_HELD' | 'CANCELLED'): Promise<string> => {
    checkFields(order, {
      id: orderId,
      status,
      buyerOrganizationId: ORG.a,
      supplierOrganizationId: ORG.b,
      currency,
      totalAmountMinor: total.toString(),
      economicTransactionId: transactionId,
      economicSettlementId: null,
    });
    expect(order.lines.length).toBe(1);
    checkFields(order.lines[0], {
      ...place.body.lines[0],
      productId,
      unitPriceMinor,
      currency,
      lineTotalMinor: total.toString(),
    });
    const active = status === 'FUNDS_HELD';
    const transactions = await read<{ items: unknown[] }>(
      buyer,
      `/v1/transactions?sourceType=ORDER&sourceReference=${orderId}&includeIncoming=false`,
    );
    checkFields(transactions, { hasMore: false, nextCursor: null });
    expect(transactions.items.length).toBe(1);
    checkFields(transactions.items[0], {
      id: transactionId,
      transactionType: 'MARKETPLACE_ORDER',
      organizationId: ORG.a,
      counterpartyOrganizationId: ORG.b,
      currency,
      sourceType: 'ORDER',
      sourceReference: orderId,
      grossAmountMinor: total.toString(),
      status: active ? 'HELD' : 'REFUNDED',
      heldProven: active,
    });
    const current = await funds(buyer, platformAdmin);
    const added = current.holds.filter(({ id }) => !previous.has(id));
    expect(added.length).toBe(1);
    expect(current.holds.filter((row) => row.reference === transactionId).length).toBe(1);
    checkFields(added[0], {
      walletId: opening.walletId,
      currency,
      referenceType: 'TRANSACTION',
      reference: transactionId,
      status: active ? 'ACTIVE' : 'REFUNDED',
      amountMinor: total.toString(),
    });
    // Both cumulative sides must move exactly once, even when a duplicate pair would net to zero.
    const reserved = active ? total : 0n;
    const returned = active ? 0n : total;
    checkFields(current, {
      walletId: opening.walletId,
      ledger: opening.ledger,
      available: opening.available - reserved,
      pending: opening.pending + reserved,
      cash: { debit: opening.cash.debit + total, credit: opening.cash.credit + returned },
      escrow: { debit: opening.escrow.debit + returned, credit: opening.escrow.credit + total },
    });
    const availableQuantity = repriced.availableQuantity - (active ? quantity : 0);
    await select(buyer, sku, quantity, { ...repriced, availableQuantity }, small, 'UNAVAILABLE');
    return added[0]!.id;
  };
  const holdId = await verify(held, 'FUNDS_HELD');
  expect(
    typeof holdId === 'string' &&
      holdId.startsWith(holdPrefix) &&
      ULID_REGEX.test(holdId.slice(holdPrefix.length)),
    'wallet hold id',
  ).toBe(true);
  expect((await seller.get(`/v1/wallets/${opening.walletId}/holds`)).status).toBe(404);
  const replay = await buyer.post('/v1/orders', place);
  expect(replay.status).toBe(201);
  checkFields(replay.body, receipt);
  expect((await verify(await read<Order>(buyer, path), 'FUNDS_HELD')) === holdId).toBe(true);

  const cancel = {
    idempotencyKey: idempotencyKey('cancel'),
    body: { reason: 'دیگر نیازی به قطعه نیست' },
  };
  for (const replaying of [false, true]) {
    const response = await buyer.post(`${path}/cancel`, cancel);
    expect(response.status).toBe(200);
    checkFields(response.body, { id: orderId, status: 'CANCELLING' });
    const closed = replaying ? await read<Order>(buyer, path) : await waitFor('CANCELLED');
    expect((await verify(closed, 'CANCELLED')) === holdId).toBe(true);
  }
});
