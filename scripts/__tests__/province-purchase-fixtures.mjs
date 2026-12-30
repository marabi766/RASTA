// Isolated storage for the two service builds. Only the HTTP response and outbox
// envelopes cross the owner boundary. There is no application bootstrap here.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';

const market = createRequire(
  new URL('../../services/marketplace-service/package.json', import.meta.url),
);
export const economic = createRequire(
  new URL('../../services/economic-service/package.json', import.meta.url),
);
const { Test } = market('@nestjs/testing');
const { APP_FILTER, APP_GUARD } = market('@nestjs/core');
const { VersioningType } = market('@nestjs/common');
const {
  AllExceptionsFilter,
  AUTH_OPTIONS,
  AuthGuard,
  EXCEPTION_FILTER_LOGGER,
  RequestContextMiddleware,
  RolesGuard,
  createSystemContext,
  getContext,
  runWithContext,
} = market('@rasta/nest-common');
const request = market('supertest');
const { OrderService } = market('./dist/order/order.service.js');
const { InternalOrderController } = market('./dist/order/internal-order.controller.js');
const { EventPublisher } = market('./dist/events/publisher.js');
const { ENV } = market('./dist/tokens.js');
const { SERVICE_NAME } = market('./dist/config/env.js');
const { TransactionService } = economic('./dist/transaction/transaction.service.js');
const { SettlementService } = economic('./dist/settlement/settlement.service.js');
const { LedgerService } = economic('./dist/ledger/ledger.service.js');
const { WalletService } = economic('./dist/wallet/wallet.service.js');
const { withCommitReporting } = economic('./dist/prisma/commit-reporting.js');
const { loadProvinceProfile } = economic('@rasta/config');
const { InternalTokenService } = economic('@rasta/nest-common');
const { SourceFactsClient } = economic('./dist/provenance/source-facts.client.js');

export const signer = () =>
  new InternalTokenService(randomBytes(32).toString('hex'), 'test-issuer', 60);
export const purchase = {
  organizationId: 'ORG-ALPHA',
  userId: 'USR-BUYER',
  orderId: 'ORD_01ARZ3NDEKTSV4RRFFQ69G5FAV',
};
const { organizationId, userId, orderId } = purchase;
export const supplier = 'ORG-SUPPLIER';
const fixtureTransactionId = 'TXN_00000000000000000000000001';
const correlationId = 'test-purchase-flow';
export const amount = 9_007_199_254_740_993n;
const currency = 'IRR';
export const logger = { debug() {}, info() {}, warn() {}, error() {} };
export const profile = (...modules) =>
  loadProvinceProfile({
    RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'purchase-test', modules }),
  });
export const env = {
  NODE_ENV: 'test',
  RASTA_PROVINCE_PROFILE: profile('parts', 'rewards'),
  SERVICE_VERSION: 'test',
  ECONOMIC_SOURCE_REQUEST_TIMEOUT_MS: 5000,
  ECONOMIC_PLATFORM_ORGANIZATION_ID: 'ORG-PLATFORM',
};

export function outbox(records) {
  return {
    $queryRawUnsafe: async () => [{ allocated: BigInt(records.length + 1) }],
    outboxMessage: { create: async ({ data }) => records.push(data) },
  };
}

function purchaseOrder(pending) {
  return {
    id: orderId,
    organizationId,
    supplierOrganizationId: supplier,
    status: pending ? 'PENDING' : 'FUNDS_HELD',
    linesSealed: true,
    lines: [
      {
        id: 'line-1',
        organizationId,
        orderId,
        productId: 'product-1',
        offerId: 'offer-1',
        quantity: 1,
        unitPriceMinor: amount,
        lineTotalMinor: amount,
        currency,
      },
    ],
    totalAmountMinor: amount,
    currency,
    economicTransactionId: pending ? null : fixtureTransactionId,
    economicSettlementId: null,
    placedBy: userId,
    createdBy: userId,
    createdAt: new Date(),
    confirmedAt: null,
    fulfilledAt: null,
    receiptConfirmedBy: null,
    receiptConfirmedAt: null,
    completedAt: null,
    cancelledAt: null,
    cancellationCause: null,
    cancellationReason: null,
    failureReason: null,
    fulfillment: null,
    disputes: [],
  };
}

function scopedOrder(row, where) {
  assert.ok(where.organizationId);
  return where.organizationId === row.organizationId && where.id === row.id
    ? structuredClone(row)
    : null;
}

export async function marketplace(
  t,
  tokens,
  { pending = false, province = env.RASTA_PROVINCE_PROFILE } = {},
) {
  const row = purchaseOrder(pending);
  const records = [];
  const history = [];
  const steps = new Map();
  const reads = [];
  const owner = { available: true, foreignOnly: false, mismatch: false, attempts: 0 };
  const tx = {
    ...outbox(records),
    order: {
      findUnique: async ({ where }) => scopedOrder(row, where),
      update: async ({ where, data }) => {
        assert.equal(where.id, orderId);
        return Object.assign(row, data);
      },
    },
    fulfillment: { create: async ({ data }) => (row.fulfillment = data) },
  };
  const noCase = {
    findFirst: async ({ where }) => {
      assert.equal(where.organizationId, organizationId);
      assert.equal(where.orderId, orderId);
      return null;
    },
  };
  const evidence = {
    order: {
      findUnique: async ({ where }) => {
        reads.push(where);
        const source = owner.foreignOnly ? { ...row, organizationId: 'ORG-BETA' } : row;
        return scopedOrder(source, where);
      },
    },
    orderDispute: noCase,
    returnRequest: noCase,
  };
  const prisma = {
    transaction: (work) => work(tx),
    client: { $transaction: (work) => work(evidence) },
  };
  const repository = {
    lockOrder: async (_, id) => scopedOrder(row, { id, organizationId }),
    recordHistory: async (_, record) => history.push(record),
    findSagaStep: async (_, _order, saga) => steps.get(saga.key),
    recordSagaStep: async (_, _order, saga, activity, result) =>
      steps.set(saga.key, { activity, result }),
  };
  const options = {
    ...env,
    RASTA_PROVINCE_PROFILE: JSON.stringify(province),
    MARKETPLACE_RECEIPT_WINDOW_DAYS: 7,
  };
  const orders = new OrderService(
    prisma,
    repository,
    new EventPublisher(options),
    options,
    {},
    {},
    {
      assertSimulated: async (tenant) => assert.equal(tenant, organizationId),
    },
  );

  const ref = await Test.createTestingModule({
    controllers: [InternalOrderController],
    providers: [
      { provide: OrderService, useValue: orders },
      { provide: ENV, useValue: options },
      {
        provide: AUTH_OPTIONS,
        useValue: {
          serviceName: SERVICE_NAME,
          internalTokens: tokens,
          tokenVerifier: {
            verifyUserToken: async () => {
              throw new Error('No user tokens');
            },
          },
        },
      },
      { provide: APP_GUARD, useClass: AuthGuard },
      { provide: APP_GUARD, useClass: RolesGuard },
      { provide: APP_FILTER, useClass: AllExceptionsFilter },
      { provide: EXCEPTION_FILTER_LOGGER, useValue: logger },
    ],
  }).compile();
  const app = ref.createNestApplication();
  t.after(() => app.close());
  const middleware = new RequestContextMiddleware();
  app.use(middleware.use.bind(middleware));
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  await app.listen(0, '127.0.0.1');
  const path = `/v1/internal/orders/${orderId}/purchase-evidence`;
  const get = () => request(app.getHttpServer()).get(path);
  const responses = [];
  const asSupplier = (work) =>
    runWithContext(
      {
        authType: 'USER',
        organizationId: supplier,
        userId: 'USR-SUPPLIER',
        roles: ['SUPPLIER'],
        correlationId,
      },
      work,
    );
  const system = createSystemContext({
    organizationId,
    callerService: SERVICE_NAME,
    correlationId,
  });
  const completion = { key: 'test-complete', scheduledAt: new Date() };
  return {
    province,
    owner,
    reads,
    responses,
    records,
    history,
    unsigned: () => get().expect(401),
    async fetch(url, init) {
      assert.equal(String(url), `http://marketplace.invalid${path}`);
      assert.equal(init.method, 'GET');
      owner.attempts++;
      if (!owner.available) throw new Error('Isolated marketplace unavailable');
      const headers = new Headers(init.headers);
      if (owner.mismatch) headers.set('x-organization-id', 'ORG-BETA');
      const response = await get().set(Object.fromEntries(headers));
      responses.push({
        status: response.status,
        cache: response.headers['cache-control'],
        body: response.body,
      });
      return new Response(response.text, {
        status: response.status,
        headers: { 'content-type': response.headers['content-type'] },
      });
    },
    recordHold: (hold) =>
      runWithContext(system, () =>
        orders.markFundsHeld(orderId, hold.reference, {
          key: 'test-hold',
          scheduledAt: new Date(),
        }),
      ),
    async confirm() {
      await asSupplier(() => orders.confirm(orderId));
      await asSupplier(() =>
        orders.fulfill(orderId, { trackingReference: 'private-tracking', note: 'private-note' }),
      );
      await runWithContext(
        {
          authType: 'USER',
          organizationId,
          userId: 'USR-RECEIVER',
          roles: ['PROCUREMENT_USER'],
          correlationId,
        },
        () => orders.confirmReceipt(orderId, {}),
      );
      return runWithContext(system, () =>
        orders.markSettling(orderId, { key: 'test-settling', scheduledAt: new Date() }),
      );
    },
    complete: (settled) =>
      runWithContext(system, () =>
        orders.markCompleted(
          orderId,
          {
            settlementId: settled.settlementId,
            commissionAmountMinor: settled.commissionAmountMinor.toString(),
            netAmountMinor: settled.netAmountMinor.toString(),
          },
          completion,
        ),
      ),
  };
}

export async function settleConfirmedOrder(shop, funding) {
  assert.equal(await shop.confirm(), 'SETTLING');
  const { result, records, settlement, readRefund } = await settleHeldOrder(
    shop.records.at(-1).payload,
    funding,
    shop.province,
  );
  const matching = records.filter((row) => row.eventName === 'SETTLEMENT_COMPLETED');
  assert.equal(matching.length, 1);
  const [record] = matching;
  assert.equal(record.payload.payload.grossAmountMinor, amount.toString());
  return { result, record, settlement, readRefund };
}

// Read back the rows the real services wrote. Never infer a successful
// settlement from the request or the current wallet balance.
function postingReader({
  transaction,
  settlements,
  charges,
  payer,
  current,
  accounts,
  journals,
  entries,
}) {
  const match = (row, where) =>
    row && Object.entries(where).every(([key, value]) => row[key] === value);
  const legs = (id) =>
    entries
      .filter((entry) => entry.journalId === id)
      .map((entry) => ({
        ...entry,
        account: [...accounts.values()].find((a) => a.id === entry.accountId),
      }));
  return {
    transaction: {
      async findFirst({ where: { settlement, ...scope } }) {
        if (
          !match(transaction, scope) ||
          !settlements.some((s) => s.transactionId === transaction.id && match(s, settlement.is))
        )
          return null;
        const charge = charges.find((c) => c.transactionId === transaction.id);
        return { ...transaction, commission: charge ? { ...charge, ...charge.decision } : null };
      },
    },
    journal: {
      async findFirst({ where }) {
        const row = journals.find((j) => match(j, where));
        return row ? { ...row, entries: legs(row.id) } : null;
      },
    },
    walletHold: {
      async findMany({ where: { OR, wallet, ...scope } }) {
        const hold = current();
        if (
          !match(hold, scope) ||
          hold.walletId !== payer.id ||
          !match(payer, wallet) ||
          !OR.some((term) => match(hold, term))
        )
          return [];
        return [{ ...hold, wallet: payer }];
      },
    },
    ledgerEntry: {
      async findMany({ where: { OR }, take }) {
        return OR.flatMap(({ journal: scope, ...predicate }) => {
          const row = journals.find((j) => j.id === predicate.journalId && match(j, scope));
          if (!row) return [];
          const postings = legs(row.id);
          const journal = {
            ...row,
            reversedBy: journals.find((j) => j.reversesId === row.id) ?? null,
            _count: { entries: postings.length },
          };
          return postings.filter((e) => match(e, predicate)).map((e) => ({ ...e, journal }));
        }).slice(0, take);
      },
    },
  };
}

// The obligation is explicitly classified as PARTS in this fixture. Creation
// through the marketplace client is a separate boundary. When funding is
// supplied, settlement must release the escrow created by WalletService.
export async function settleHeldOrder(started, funding, province = env.RASTA_PROVINCE_PROFILE) {
  const options = {
    ...env,
    RASTA_PROVINCE_PROFILE: province,
    ECONOMIC_SETTLEMENT_REQUIRE_COMMISSION_RULE: true,
  };
  const transaction = funding
    ? funding.obligation
    : {
        id: fixtureTransactionId,
        organizationId,
        counterpartyOrganizationId: supplier,
        sourceType: 'ORDER',
        sourceReference: orderId,
        transactionType: 'MARKETPLACE_ORDER',
        businessLine: 'PARTS',
        grossAmountMinor: amount,
        currency,
        status: 'HELD',
        settlementBarred: false,
        fundsHeld: true,
        settlementAuthorisedAt: null,
      };
  const transactionId = transaction.id;
  // Match the saga's actual settlement request to the independently held obligation.
  const { startedAt, ...parties } = started.payload;
  assert.equal(started.eventName, 'ORDER_SETTLEMENT_STARTED');
  assert.equal(started.tenantId, transaction.organizationId);
  assert.equal(started.aggregateId, transaction.sourceReference);
  assert.ok(Number.isFinite(Date.parse(startedAt)));
  assert.deepEqual(parties, {
    orderId: transaction.sourceReference,
    buyerOrganizationId: transaction.organizationId,
    supplierOrganizationId: transaction.counterpartyOrganizationId,
    totalAmountMinor: transaction.grossAmountMinor.toString(),
    currency: transaction.currency,
  });
  const payer = funding?.payer ?? {
    id: 'WAL-PAYER',
    organizationId,
    currency,
    status: 'ACTIVE',
    availableBalanceMinor: amount,
    pendingBalanceMinor: 0n,
  };
  const payee = { id: 'WAL-PAYEE', organizationId: supplier, currency, status: 'ACTIVE' };
  let hold = funding?.hold;
  if (funding) {
    assert.equal(funding.hold, hold);
    assert.equal(hold.walletId, payer.id);
    assert.equal(hold.reference, transaction.id);
    assert.equal(hold.organizationId, transaction.organizationId);
    assert.equal(hold.amountMinor, transaction.grossAmountMinor);
    assert.equal(payer.pendingBalanceMinor, hold.amountMinor);
  }
  const records = [];
  const allJournals = funding?.journals ?? [];
  const allEntries = funding?.entries ?? [];
  const accounts = funding?.accounts ?? new Map();
  const settlements = [];
  const releases = [];
  const charges = [];
  const tx = {
    ...outbox(records),
    $queryRaw: async ([sql]) => {
      assert.match(sql, /clock_timestamp/);
      return [{ now: new Date() }];
    },
    $executeRaw: async ([sql]) => {
      assert.match(sql, /SAVEPOINT settlement_priced/);
      return 0;
    },
    ...postingReader({
      transaction,
      settlements,
      charges,
      payer,
      current: () => hold,
      accounts,
      journals: allJournals,
      entries: allEntries,
    }),
    settlement: {
      create: async ({ data }) => {
        settlements.push(data);
        return data;
      },
    },
  };
  const client = withCommitReporting({ $transaction: (work) => work(tx) });
  const prisma = { transaction: (work) => client.$transaction(work) };
  function findTransaction(id) {
    assert.equal(getContext().organizationId, transaction.organizationId);
    assert.equal(id, transaction.id);
    return { ...transaction, settlementAuthorised: transaction.settlementAuthorisedAt !== null };
  }
  const transactions = {
    lockForUpdate: async (_, id) => findTransaction(id),
    findByIdForParty: async (id) => findTransaction(id),
    transition: async (_, id, from, to, data) => {
      assert.equal(id, transaction.id);
      assert.equal(from, transaction.status);
      Object.assign(transaction, data, { status: to });
      return 1;
    },
  };
  const ledger =
    funding?.ledger ??
    new LedgerService(
      {
        ensureAccount: async (_, data) => {
          const key = JSON.stringify([data.organizationId, data.accountCode]);
          if (!accounts.has(key)) accounts.set(key, data);
          return accounts.get(key);
        },
        createJournal: async (_, data) => allJournals.push(data),
        createEntries: async (_, data) => allEntries.push(...data),
      },
      prisma,
      options,
      logger,
    );
  const wallets = {
    resolveCounterpartyWallet: async (_, tenant, unit) => {
      assert.deepEqual([tenant, unit], [payee.organizationId, currency]);
      return payee;
    },
    async markHoldReleased(_, data) {
      assert.equal(hold.status, 'ACTIVE');
      assert.equal(hold.id, data.hold.id);
      assert.equal(hold.reference, data.transactionId);
      assert.equal(hold.walletId, data.hold.walletId);
      releases.push(data);
      hold = { ...hold, status: 'RELEASED', resolvedJournalId: data.settlementJournalId };
    },
  };
  const account = (purpose) =>
    [...accounts.values()].find(
      (row) => row.organizationId === payer.organizationId && row.purpose === purpose,
    )?.id;
  const walletRepository = {
    async createHold(_, data) {
      assert.equal(hold, undefined);
      hold = { ...data, status: 'ACTIVE' };
    },
    // The test double must prove this hold's own journal. A positive aggregate
    // escrow balance alone could belong to a different purchase.
    async isHoldFunded(_, id) {
      if (!hold || id !== hold.id || !hold.placedJournalId) return false;
      const placed = allJournals.filter((row) => row.id === hold.placedJournalId);
      const [journal] = placed;
      if (
        placed.length !== 1 ||
        journal.journalType !== 'FUNDS_HELD' ||
        journal.organizationId !== hold.organizationId ||
        journal.transactionId !== hold.reference ||
        allJournals.some((row) => row.reversesId === journal.id)
      )
        return false;
      const legs = allEntries.filter((row) => row.journalId === journal.id);
      const matches = (direction, accountId) =>
        Boolean(accountId) &&
        legs.some(
          (row) =>
            row.direction === direction &&
            row.accountId === accountId &&
            row.amountMinor === hold.amountMinor &&
            row.currency === hold.currency &&
            row.organizationId === hold.organizationId,
        );
      const from = funding ? payer.ledgerAccountId : account('WALLET');
      const to = funding ? funding.escrowAccountId : account('ESCROW');
      return legs.length === 2 && from !== to && matches('DEBIT', from) && matches('CREDIT', to);
    },
    findByOrganizationUnscoped: async (_, tenant, unit) => {
      assert.deepEqual([tenant, unit], [payer.organizationId, currency]);
      return payer;
    },
    lock: async (_, ids) => [payer, payee].filter((wallet) => ids.includes(wallet.id)),
    findActiveHold: async (_, where) => {
      assert.deepEqual(where, {
        walletId: payer.id,
        organizationId,
        reference: transactionId,
        referenceType: 'TRANSACTION',
      });
      return hold;
    },
    recomputeFromLedger:
      funding?.recomputeFromLedger ??
      (async (_, wallet) => assert.ok([payer, payee].includes(wallet))),
  };
  const commissions = {
    chargeFor: async () => ({
      matched: true,
      amountMinor: 1n,
      outcome: 'RULE_APPLIED',
      ruleId: 'RULE-PURCHASE',
    }),
    record: async (_, data) => charges.push(data),
  };
  const simulated = { simulated: true };
  const commands = new TransactionService(
    prisma,
    transactions,
    wallets,
    walletRepository,
    options,
    ledger,
    commissions,
    {},
    simulated,
  );
  const settlement = new SettlementService(
    prisma,
    ledger,
    wallets,
    walletRepository,
    transactions,
    commissions,
    {},
    options,
    simulated,
  );
  const context = {
    authType: 'SERVICE',
    callerService: SERVICE_NAME,
    roles: ['SERVICE'],
    organizationId,
    correlationId,
  };
  return runWithContext(context, async () => {
    if (!funding) {
      // Recovery tests start with a funded payer. Post a real placement through
      // the wallet and ledger services before authorising the purchase.
      const wallet = new WalletService(walletRepository, ledger, prisma, options);
      await prisma.transaction((managed) =>
        wallet.placeHold(managed, {
          wallet: payer,
          amountMinor: amount,
          reference: transactionId,
          referenceType: 'TRANSACTION',
          transactionId,
          placedBy: userId,
        }),
      );
    }
    const startJournals = allJournals.length;
    const startEntries = allEntries.length;
    const authorized = await commands.authoriseSettlement(
      transactionId,
      undefined,
      'test-authorise',
    );
    assert.equal(authorized.status, 'PENDING_SETTLEMENT');
    const result = await settlement.settle(transactionId, 'economic-service');
    await assert.rejects(() => settlement.settle(transactionId, 'economic-service'), {
      code: 'INVALID_STATE_TRANSITION',
    });
    assert.equal(transaction.status, 'SETTLED');
    const journals = allJournals.slice(startJournals);
    const entries = allEntries.slice(startEntries);
    assert.equal(settlements.length, 1);
    assert.equal(journals.length, 1);
    assert.equal(charges.length, 1);
    assert.equal(releases.length, 1);
    assert.equal(releases[0].settlementJournalId, journals[0].id);
    assert.equal(result.journalId, journals[0].id);
    assert.equal(result.settlementId, settlements[0].id);
    if (funding) {
      assert.equal(entries[0].accountId, funding.escrowAccountId);
      assert.equal(payer.pendingBalanceMinor, 0n);
      assert.equal(payer.availableBalanceMinor, 0n);
      assert.equal(payee.availableBalanceMinor, amount - 1n);
    }
    assert.deepEqual(
      entries.map(({ journalId, organizationId, direction, amountMinor, currency }) => [
        journalId,
        organizationId,
        direction,
        amountMinor,
        currency,
      ]),
      [
        [result.journalId, organizationId, 'DEBIT', amount, currency],
        [result.journalId, supplier, 'CREDIT', amount - 1n, currency],
        [result.journalId, options.ECONOMIC_PLATFORM_ORGANIZATION_ID, 'CREDIT', 1n, currency],
      ],
    );
    // Derive the projection from the persisted ledger used above. Counts
    // are bigint, like PostgreSQL COUNT, and include unmatched legs.
    function legCount(owner, direction, total, purpose, accountType) {
      return BigInt(
        entries.filter((entry) => {
          const a = [...accounts.values()].find((row) => row.id === entry.accountId);
          return (
            entry.organizationId === owner &&
            entry.direction === direction &&
            entry.currency === currency &&
            entry.amountMinor === total &&
            a?.purpose === purpose &&
            a.accountType === accountType &&
            a.organizationId === owner &&
            a.currency === currency
          );
        }).length,
      );
    }
    const { sourceReference, sourceType, businessLine, transactionType, status } = transaction;
    return {
      result,
      records,
      settlement: {
        ...settlements[0],
        legCount: BigInt(entries.length),
        payerLegs: legCount(
          organizationId,
          'DEBIT',
          settlements[0].grossAmountMinor,
          'ESCROW',
          'LIABILITY',
        ),
        payeeLegs: legCount(
          supplier,
          'CREDIT',
          settlements[0].netAmountMinor,
          'WALLET',
          'LIABILITY',
        ),
        commissionLegs: legCount(
          options.ECONOMIC_PLATFORM_ORGANIZATION_ID,
          'CREDIT',
          settlements[0].commissionAmountMinor,
          'COMMISSION_REVENUE',
          'REVENUE',
        ),
        sourceReference,
        sourceType,
        businessLine,
        transactionType,
        status,
      },
      readRefund: (journal) =>
        readRefund(settlements[0], transaction, journal, province, {
          tx,
          ledger,
          accounts,
          original: journals[0],
          entries,
        }),
    };
  });
}

export const reversalId = 'SRV_00000000000000000000000001';

// ADR-048. The approved case and reversing journal are synthetic persisted
// inputs. Exercise the economic owner's snapshot reader, never a refund command.
async function readRefund(settlement, transaction, withJournal, province, snapshot) {
  const transactionId = transaction.id;
  const returnRequestId = 'RET_00000000000000000000000001';
  const journalId = 'JRN_00000000000000000000000002';
  const amounts = {
    grossMinor: settlement.grossAmountMinor,
    commissionMinor: settlement.commissionAmountMinor,
    netMinor: settlement.netAmountMinor,
  };
  const reversal = {
    id: reversalId,
    organizationId,
    transactionId,
    settlementId: settlement.id,
    sourceType: 'RETURN_REQUEST',
    sourceReference: returnRequestId,
    status: 'APPLIED',
    journalId,
    ...amounts,
  };
  const journal = {
    id: journalId,
    organizationId,
    transactionId,
    journalType: 'SETTLEMENT_REVERSAL',
    reversesId: null,
    reversedBy: null,
    // A refund is credited to the payer's wallet, never back to escrow.
    entries: snapshot.entries.map((leg) => {
      const account = [...snapshot.accounts.values()].find(
        (a) =>
          a.organizationId === leg.organizationId &&
          (leg.organizationId === organizationId ? a.purpose === 'WALLET' : a.id === leg.accountId),
      );
      assert.ok(account);
      return {
        journalId,
        account,
        accountId: account.id,
        organizationId: leg.organizationId,
        currency: leg.currency,
        amountMinor: leg.amountMinor,
        direction: leg.direction === 'DEBIT' ? 'CREDIT' : 'DEBIT',
      };
    }),
  };
  function from(row) {
    return {
      findFirst: async ({ where }) => {
        assert.equal(where.organizationId, organizationId);
        return row &&
          Object.entries(where).every(([key, value]) =>
            value?.in ? value.in.includes(row[key]) : value === row[key],
          )
          ? row
          : null;
      },
    };
  }
  const tx = {
    settlement: from(settlement),
    transaction: from({ sourceQuarantine: null, ...transaction, status: 'REVERSED' }),
    async $queryRaw(sql, ...parameters) {
      assert.match(sql.join(''), /settlement_creation_quarantine/);
      assert.deepEqual(parameters, [snapshot.original.id, organizationId, transactionId]);
      return [{ ...snapshot.original, quarantined: false }];
    },
    walletHold: snapshot.tx.walletHold,
    ledgerEntry: snapshot.tx.ledgerEntry,
    journal: {
      findFirst(query) {
        return query.where.journalType === 'SETTLEMENT'
          ? snapshot.tx.journal.findFirst(query)
          : from(withJournal ? journal : null).findFirst(query);
      },
    },
    settlementReversal: {
      ...from(reversal),
      aggregate: async ({ where }) => {
        assert.deepEqual(where, {
          organizationId,
          transactionId,
          settlementId: settlement.id,
          status: 'APPLIED',
        });
        return { _count: 1, _sum: amounts };
      },
    },
  };
  const owner = new SettlementService(
    {
      client: {
        $transaction: (work, { isolationLevel }) => {
          assert.equal(isolationLevel, 'RepeatableRead');
          return work(tx);
        },
      },
    },
    snapshot.ledger,
    {},
    {},
    {},
    {},
    {},
    { RASTA_PROVINCE_PROFILE: province },
    { simulated: true },
  );
  const refund = await owner.returnReversal(organizationId, settlement.id, returnRequestId);
  assert.deepEqual(
    [
      refund.orderId,
      refund.payerOrganizationId,
      refund.payeeOrganizationId,
      refund.transactionId,
      refund.settlementId,
    ],
    [orderId, organizationId, supplier, transactionId, settlement.id],
  );
  assert.deepEqual(refund.outcome, {
    status: 'APPLIED',
    grossMinor: amount.toString(),
    reversalId,
  });
  return reversal;
}

// Capture the successful transaction's bound values. Replays and compensation
// must use the original decision, including the amount left under the cap.
export const ruleId = 'RWR_00000000000000000000000001';
export function reservations(settlement) {
  let event;
  const settlementId = settlement.id;
  const at = settlement.settledAt;
  const rule = {
    id: ruleId,
    organizationId,
    triggerEvent: 'ORDER_COMPLETED',
    rewardType: 'POINTS',
    points: 15,
    creditPerPointMinor: null,
    periodType: 'MONTH',
    periodCap: 20,
    condition: null,
    validFrom: at,
    validTo: null,
    historyId: 1n,
    effectiveAt: at,
    cutoverAt: at,
    evaluated: false,
    used: 15n,
    reservations: 0n,
  };
  const commits = [];
  const cases = [];
  const grants = [];
  const rewardRecords = [];
  const rewardBalance = { totalPoints: 0, levelId: null, lifetimeCreditMinor: 0n };
  const db = {
    async transaction(work) {
      assert.equal(getContext().organizationId, organizationId);
      // Only the shared configuration lock has no tenant parameter.
      const reads = [
        [[], []],
        [[organizationId, orderId], [{ id: settlement.transactionId }]],
        // The settlement reader excludes purchases with a non-rejected reversal.
        [
          [organizationId, orderId],
          cases.some(({ status }) => status !== 'REJECTED') ? [] : [settlement],
        ],
        [[organizationId, userId], [{ user_id: userId }]],
        [
          [organizationId, orderId, userId],
          [commits.length ? { ...rule, id: null, evaluated: true } : rule],
        ],
      ];
      const writes = [];
      const stagedGrants = [];
      const stagedRecords = [];
      const stagedBalance = { ...rewardBalance };
      const tx = {
        ...outbox(stagedRecords),
        reward: {
          create: async ({ data }) => {
            assert.deepEqual([data.organizationId, data.userId], [organizationId, userId]);
            stagedGrants.push(data);
            return data;
          },
        },
        rewardLevel: {
          findMany: async ({ where }) => {
            assert.deepEqual(where.OR, [{ organizationId: null }, { organizationId }]);
            return [];
          },
        },
        rewardBalance: {
          update: async ({ where, data }) => {
            assert.deepEqual(where.organizationId_userId, { organizationId, userId });
            stagedBalance.totalPoints = data.totalPoints;
            stagedBalance.lifetimeCreditMinor += data.lifetimeCreditMinor.increment;
            return stagedBalance;
          },
        },
        $queryRaw: async (segments, ...values) => {
          if (segments.join('').includes('"totalPoints"')) {
            assert.deepEqual(values, [organizationId, userId]);
            return [{ ...stagedBalance }];
          }
          const [scope, result] = reads.shift();
          for (const id of scope) assert.ok(values.includes(id));
          return result;
        },
        $executeRaw: async (segments, ...params) => {
          writes.push([segments.join(''), ...params]);
          return 1;
        },
      };
      const client = withCommitReporting({ $transaction: (work) => work(tx) });
      const result = await client.$transaction(work);
      assert.equal(reads.length, 0);
      assert.equal(writes.length, 3);
      const [balance, evaluation, details] = writes;
      assert.match(balance[0], /INSERT INTO reward_balance/);
      assert.deepEqual(balance.slice(1), [organizationId, userId]);
      assert.match(evaluation[0], /INSERT INTO reward_source_evaluation/);
      assert.match(details[0], /INSERT INTO reward_purchase_reservation_detail/);
      const [
        ,
        tenant,
        triggerEvent,
        sourceReference,
        eventId,
        outcome,
        ruleIds,
        subjectUserId,
        occurredAt,
      ] = evaluation;
      const [, detailTenant, trigger, reference, ids, amounts, periods] = details;
      assert.deepEqual(
        [tenant, triggerEvent, sourceReference, subjectUserId, eventId],
        [organizationId, event.eventName, orderId, userId, event.eventId],
      );
      assert.deepEqual(
        [detailTenant, trigger, reference, ids],
        [tenant, triggerEvent, sourceReference, ruleIds],
      );
      grants.push(...stagedGrants);
      rewardRecords.push(...stagedRecords);
      Object.assign(rewardBalance, stagedBalance);
      commits.push({
        evaluation: {
          organizationId: tenant,
          triggerEvent,
          sourceReference,
          eventId,
          origin: 'EVENT',
          outcome,
          ruleIds,
          subjectUserId,
          occurredAt,
        },
        details: ids.map((ruleId, index) => ({
          ruleId,
          points: amounts[index],
          periodKey: periods[index],
        })),
      });
      return result;
    },
  };
  const lookups = [];
  const reversalDb = {
    platformOrganizationId: env.ECONOMIC_PLATFORM_ORGANIZATION_ID,
    async $queryRaw(sql, { values }) {
      assert.ok(values.includes(organizationId));
      if (values.includes(reversalId)) {
        lookups.push('case');
        return cases.map(({ id, status, settlementId }) => ({
          reversalId: id,
          orderId,
          settlementId,
          status,
        }));
      }
      assert.ok(values.includes(orderId) && values.includes(settlementId));
      if (sql.join('').includes('"grossMinor"')) {
        lookups.push('applied');
        return cases.map(({ id, grossMinor, commissionMinor, netMinor }) => ({
          reversalId: id,
          grossMinor,
          commissionMinor,
          netMinor,
        }));
      }
      lookups.push('grants');
      return cases.map(({ status, grants }) => ({
        status: 'REVERSED',
        cases: [status],
        fullyReversed: true,
        grants,
        evaluation: {
          userId: commits[0].evaluation.subjectUserId,
          rules: commits[0].details.map(({ ruleId, points }) => ({
            ruleId,
            reservedPoints: points,
          })),
        },
      }));
    },
  };
  return {
    commits,
    lookups,
    grants,
    rewardBalance,
    rewardRecords,
    receiveCompletion(completion) {
      assert.equal(completion.eventName, 'ORDER_COMPLETED');
      assert.equal(completion.payload.settlementId, settlementId);
      event = structuredClone(completion);
    },
    recordRefund(refund, grants) {
      assert.deepEqual(
        [refund.organizationId, refund.settlementId, refund.id],
        [organizationId, settlementId, reversalId],
      );
      cases.push({ ...refund, grants: grants.map((grant) => ({ ...grant, userId })) });
    },
    createPurchase: () => ({
      reservation: { db },
      resolveSettlement: async (tenant, id) =>
        tenant === settlement.organizationId && id === settlementId
          ? {
              ...purchase,
              settlementId,
              journalId: settlement.journalId,
              settledAt: settlement.settledAt.toISOString(),
            }
          : null,
      readDelivery: async (scope) =>
        event && scope.organizationId === event.tenantId && scope.orderId === event.aggregateId
          ? { event, asOf: new Date() }
          : null,
      readFrozen: async (key) =>
        key.organizationId === organizationId &&
        key.sourceReference === orderId &&
        key.triggerEvent === event?.eventName
          ? structuredClone(commits[0] ?? null)
          : null,
      readReversal: (scope) =>
        scope.organizationId === organizationId &&
        scope.orderId === orderId &&
        scope.userId === userId &&
        scope.settlementId === settlementId
          ? {
              ...purchase,
              settlementId,
              status: cases.length ? 'REVERSED' : 'SETTLED',
              cases: cases.map(({ status }) => status),
              fullyReversed: cases.length === 1,
            }
          : null,
      reversalDb,
    }),
  };
}

export function assertCompensated(statement, grant) {
  assert.equal(statement.awardedPoints, 5n);
  assert.equal(statement.compensationPoints, -5n);
  assert.equal(statement.netPoints, 0n);
  assert.equal(statement.lines.length, 1);
  assert.equal(statement.lines[0].grantId, grant.id);
  assert.equal(statement.lines[0].ruleId, ruleId);
}

export async function completedPurchase(t, province) {
  const tokens = signer();
  const shop = await marketplace(t, tokens, { province });
  const { result, record, settlement, readRefund } = await settleConfirmedOrder(shop);
  const fixture = reservations(settlement);
  assert.equal(await shop.complete(result), 'COMPLETED');
  fixture.receiveCompletion(shop.records.at(-1).payload);
  return {
    tokens,
    shop,
    fixture,
    record,
    readRefund,
    scope: { ...purchase, settlementId: settlement.id },
    createPurchase(restorePurchases) {
      const readers = fixture.createPurchase();
      return {
        ...readers,
        restorePurchases,
        reservation: {
          ...readers.reservation,
          marketplace: new SourceFactsClient({
            marketplaceBaseUrl: 'http://marketplace.invalid',
            timeoutMs: env.ECONOMIC_SOURCE_REQUEST_TIMEOUT_MS,
            tokens,
            fetch: shop.fetch,
          }),
        },
      };
    },
  };
}
