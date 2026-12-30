// The service and the reconciler share one synthetic payment, wallet and ledger.
// The mock provider retains the actual outcome when its refund reply is lost.
import assert from 'node:assert/strict';
import {
  amount,
  economic,
  env,
  logger,
  outbox,
  purchase,
  supplier,
} from './province-purchase-fixtures.mjs';

const { getContext, runWithContext } = economic('@rasta/nest-common');
const { LedgerService } = economic('./dist/ledger/ledger.service.js');
const { MockPaymentProvider } = economic('./dist/payment/mock.provider.js');
const { PaymentReconciler } = economic('./dist/payment/payment-reconciler.js');
const { PaymentService } = economic('./dist/payment/payment.service.js');
const { withCommitReporting } = economic('./dist/prisma/commit-reporting.js');
const { createTransactionSchema } = economic('./dist/transaction/dto.js');
const { TransactionService } = economic('./dist/transaction/transaction.service.js');
const { balancesFrom } = economic('./dist/wallet/balances.js');
const { WalletService } = economic('./dist/wallet/wallet.service.js');
const { organizationId, orderId } = purchase;
const options = {
  ...env,
  OIDC_ISSUER_URL: 'https://test.invalid',
  ECONOMIC_PLATFORM_ORGANIZATION_ID: 'ORG-PLATFORM',
  ECONOMIC_SETTLEMENT_REQUIRE_COMMISSION_RULE: true,
  ECONOMIC_PAYMENT_RECONCILER_MAX_ATTEMPTS: 10,
  ECONOMIC_PAYMENT_RECONCILER_MAX_AGE_HOURS: 1,
  ECONOMIC_PAYMENT_RECONCILER_BACKOFF_SECONDS: 1,
  ECONOMIC_PAYMENT_RECONCILER_BACKOFF_MAX_SECONDS: 10,
};

function matches(row, where) {
  assert.equal(where.organizationId, organizationId);
  return row && Object.entries(where).every(([key, value]) => row[key] === value);
}

function paymentRows(payer, records) {
  const transactions = [];
  let intent;
  let interruptCredit = true;
  const paymentIntent = {
    async findUnique({ where }) {
      return matches(intent, where.organizationId_idempotencyKey ?? where) ? { ...intent } : null;
    },
    async findUniqueOrThrow(args) {
      const row = await this.findUnique(args);
      assert.ok(row);
      return row;
    },
    async aggregate({ where }) {
      assert.equal(where.organizationId, organizationId);
      assert.equal(intent, undefined);
      return { _sum: { amountMinor: null } };
    },
    async create({ data }) {
      assert.equal(intent, undefined);
      assert.equal(data.organizationId, organizationId);
      intent = { transactionId: null, failureReason: null, refundedAt: null, ...data };
    },
    async update({ where, data }) {
      assert.ok(matches(intent, where));
      intent = { ...intent, ...data };
      return { ...intent };
    },
  };
  return {
    ...outbox(records),
    paymentIntent,
    wallet: { findUnique: async ({ where }) => (matches(payer, where) ? payer : null) },
    async $queryRaw(segments, id, tenant) {
      assert.match(segments.join(''), /FROM payment_intent[\s\S]*FOR UPDATE/);
      assert.ok(matches(intent, { id, organizationId: tenant }));
      return [{ status: intent.status }];
    },
    transaction: {
      async create({ data }) {
        if (interruptCredit) {
          interruptCredit = false;
          // Before the first write, so there is no partial transaction to undo.
          throw new Error('test credit write unavailable');
        }
        assert.equal(transactions.length, 0);
        assert.equal(data.organizationId, organizationId);
        assert.equal(data.sourceReference, intent.id);
        transactions.push(data);
        return data;
      },
      async findFirst({ where }) {
        return transactions.find((row) => matches(row, where)) ?? null;
      },
    },
  };
}

// The classified obligation is an explicit input. The marketplace client
// does not currently supply the business line required by purchase rewards.
async function createObligation({
  prisma,
  wallets,
  repository,
  ledger,
  provider,
  payer,
  currentHold,
}) {
  let staged;
  const transactions = {
    async create(_, data, legs) {
      assert.equal(data.organizationId, organizationId);
      assert.equal(staged, undefined);
      staged = { ...data, legs, settlementBarred: false, settlementAuthorisedAt: null };
    },
    async transition(_, id, from, to) {
      assert.equal(id, staged.id);
      assert.equal(staged.status, from);
      staged.status = to;
      return 1;
    },
    async findByIdForParty(id) {
      assert.ok(matches(staged, { id, organizationId: getContext().organizationId }));
      return staged;
    },
    async heldProven(ids) {
      const hold = currentHold();
      assert.ok(
        matches(hold, {
          organizationId: getContext().organizationId,
          reference: staged.id,
          walletId: payer.id,
          amountMinor: staged.grossAmountMinor,
          currency: staged.currency,
        }),
      );
      assert.equal(payer.pendingBalanceMinor, hold.amountMinor);
      return new Set(ids.filter((id) => id === hold.reference));
    },
  };
  const orders = new TransactionService(
    prisma,
    transactions,
    wallets,
    repository,
    options,
    ledger,
    { pricingOf: async () => ({ pricingOutcome: 'MATCHED', pricingRuleId: 'test-rule' }) },
    {},
    provider,
  );
  const dto = createTransactionSchema.parse({
    transactionType: 'MARKETPLACE_ORDER',
    sourceType: 'ORDER',
    sourceReference: orderId,
    counterpartyOrganizationId: supplier,
    businessLine: 'PARTS',
    grossAmountMinor: amount.toString(),
    currency: payer.currency,
    holdFunds: true,
    holdNotAfter: new Date(Date.now() + 60_000).toISOString(),
  });
  const caller = {
    authType: 'SERVICE',
    callerService: 'marketplace-service',
    roles: ['SERVICE'],
    organizationId,
    correlationId: 'test-purchase-flow',
  };
  return runWithContext(caller, () => orders.create({ ...dto, idempotencyKey: 'test-hold' }));
}

export function purchaseFunding() {
  const payer = {
    id: 'WAL-PAYER',
    organizationId,
    currency: 'IRR',
    status: 'ACTIVE',
    ledgerAccountId: 'LEDGER-PAYER',
    ...balancesFrom(0n, 0n),
  };
  const records = [];
  const tx = paymentRows(payer, records);
  const client = withCommitReporting({ ...tx, $transaction: async (work) => work(tx) });
  const prisma = { client, transaction: (work) => client.$transaction(work) };
  const accounts = new Map();
  const journals = [];
  const entries = [];
  tx.journal = {
    async findMany({ where, select }) {
      const { journalType, ...scope } = where;
      const tenants = select.entries.where.organizationId.in;
      assert.deepEqual(tenants, [organizationId, options.ECONOMIC_PLATFORM_ORGANIZATION_ID]);
      return journals
        .filter((row) => matches(row, scope) && journalType.in.includes(row.journalType))
        .map((row) => {
          const legs = entries.filter((entry) => entry.journalId === row.id);
          return {
            ...row,
            reversedBy: null,
            _count: { entries: legs.length },
            entries: legs
              .filter((entry) => tenants.includes(entry.organizationId))
              .map((entry) => ({
                ...entry,
                account: [...accounts.values()].find((account) => account.id === entry.accountId),
              })),
          };
        });
    },
  };
  const ensureAccount = async (_, data) => {
    const key = JSON.stringify([data.organizationId, data.accountCode]);
    if (!accounts.has(key)) {
      const id =
        data.purpose === 'WALLET' && data.organizationId === organizationId
          ? payer.ledgerAccountId
          : data.id;
      accounts.set(key, { ...data, id });
    }
    return accounts.get(key);
  };
  const ledger = new LedgerService(
    {
      ensureAccount,
      createJournal: async (_, data) => journals.push(data),
      createEntries: async (_, data) => entries.push(...data),
    },
    prisma,
    options,
    logger,
  );
  const accountId = (purpose, tenant = organizationId) =>
    [...accounts.values()].find((row) => row.organizationId === tenant && row.purpose === purpose)
      ?.id;
  const balance = (purpose, tenant) =>
    entries
      .filter((entry) => entry.accountId === accountId(purpose, tenant))
      .reduce(
        (sum, entry) =>
          sum + (entry.direction === 'CREDIT' ? entry.amountMinor : -entry.amountMinor),
        0n,
      );

  let hold;
  let obligation;
  const repository = {
    findByOrganization: async (tenant, currency) =>
      matches(payer, { organizationId: tenant, currency }) ? payer : null,
    findById: async (id) =>
      matches(payer, { id, organizationId: getContext().organizationId }) ? payer : null,
    async lock(_, ids, tenant = getContext().organizationId) {
      assert.deepEqual(ids, [payer.id]);
      assert.equal(tenant, organizationId);
      return [payer];
    },
    async recomputeFromLedger(_, wallet) {
      const balances = balancesFrom(
        balance('WALLET', wallet.organizationId),
        balance('ESCROW', wallet.organizationId),
      );
      Object.assign(wallet, balances);
      return balances;
    },
    async findActiveHold(_, where) {
      return matches(hold, where) ? hold : null;
    },
    async createHold(_, data) {
      assert.equal(hold, undefined);
      assert.equal(data.organizationId, organizationId);
      // Prisma supplies this default on insert.
      hold = { ...data, status: 'ACTIVE' };
    },
  };
  const wallets = new WalletService(repository, ledger, prisma, options);

  let task;
  const outcomes = [];
  const resolutions = [];
  const tasks = {
    async open(_, data) {
      assert.equal(task, undefined);
      assert.equal(data.organizationId, organizationId);
      task = {
        ...data,
        id: 'test-task',
        leaseToken: 'test-lease',
        attempts: 0,
        createdAt: new Date(),
        correlationId: getContext().correlationId,
      };
    },
    ownershipOf(claim) {
      assert.equal(claim, task);
      return {
        verify: async () => resolutions.length === 0,
        async finish(_, resolution) {
          resolutions.push(resolution);
          return 1;
        },
      };
    },
    async recordOutcome(_, data) {
      assert.equal(data.organizationId, task.organizationId);
      assert.equal(data.paymentIntentId, task.paymentIntentId);
      outcomes.push(data.outcome);
    },
  };
  const provider = new MockPaymentProvider();
  const payments = new PaymentService(
    prisma,
    ledger,
    wallets,
    repository,
    provider,
    tasks,
    options,
  );
  const worker = new PaymentReconciler(
    prisma,
    payments,
    tasks,
    provider,
    ledger,
    repository,
    options,
  );
  const request = {
    idempotencyKey: 'test-purchase-funding',
    amountMinor: amount.toString(),
    instrument: 'fail-refund:NOT_PERMITTED,lose-refund:ISSUER_TIMEOUT',
  };
  return {
    payer,
    provider,
    records,
    journals,
    entries,
    outcomes,
    resolutions,
    ledger,
    wallets,
    accounts,
    recomputeFromLedger: repository.recomputeFromLedger,
    get hold() {
      return hold;
    },
    get obligation() {
      return obligation;
    },
    get escrowAccountId() {
      return accountId('ESCROW');
    },
    topUp: () => payments.topUp(payer.id, request),
    reconcile: () => worker.reconcile(task),
    intent: () =>
      tx.paymentIntent.findUniqueOrThrow({
        where: {
          organizationId_idempotencyKey: { organizationId, idempotencyKey: request.idempotencyKey },
        },
      }),
    async placeHold() {
      assert.equal(obligation, undefined);
      const created = await createObligation({
        prisma,
        wallets,
        repository,
        ledger,
        provider,
        payer,
        currentHold: () => hold,
      });
      obligation = { ...created, fundsHeld: created.heldProven };
      return created;
    },
  };
}
