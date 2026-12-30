import 'reflect-metadata';
import { basename, join, relative } from 'node:path';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import { createSystemContext, runWithContext } from '@rasta/nest-common';
import {
  createTransactionSchema,
  disputeTransactionSchema,
  resolveDisputeSchema,
  type DisputeTransactionDto,
  type ResolveDisputeDto,
} from '../transaction/dto';
import { TransactionController } from '../transaction/transaction.controller';
import { TransactionService } from '../transaction/transaction.service';
import { WalletService } from '../wallet/wallet.service';
import { IdempotencyStore } from './idempotency';
import { canonicalBodyPipe, isCanonicalBodyPipe } from './canonical';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { authoredFiles } = require('../../../../scripts/authored-source-inventory.cjs') as {
  authoredFiles: (
    dir: string,
    options?: { skip?: (name: string) => boolean; optional?: boolean },
  ) => string[];
};

/**
 * The guard that closes the class (Codex PR-480 r1, R2; task 129): every
 * route that takes an `Idempotency-Key` hashes its body's canonical form too —
 * amounts, instants, line endings — beside the body validated and executed as
 * sent, so an equivalent retry replays rather than being refused as a key
 * reused.
 *
 * Read from Nest's own parameter metadata of every controller under `src/`,
 * found on disk: a route added later, in a new controller or an old one, is
 * checked without anyone listing it. A route with a key and a body whose body
 * pipe is not `canonicalBodyPipe` fails here.
 */

/**
 * The one route that parses its body in the handler, and why it may: its
 * legacy replay needs the raw body first. It canonicalizes with
 * `canonicalPipe` before both parses; `reward-rule-canonical.int-spec.ts`.
 */
const PARSED_IN_HANDLER = new Set(['RewardController.createRule']);

interface RouteArgument {
  index: number;
  data?: unknown;
  pipes: unknown[];
}

// Authored files only: `src/generated` (the Prisma client) is never opened (FU-102).
function controllerFiles(dir: string): string[] {
  return authoredFiles(dir).filter((path) => basename(path).endsWith('.controller.ts'));
}

const SRC = join(__dirname, '..');

/** Every handler of every controller class: `Class.method` → its arguments. */
function handlers(): Map<string, RouteArgument[]> {
  const found = new Map<string, RouteArgument[]>();
  for (const file of controllerFiles(SRC)) {
    const exports = jest.requireActual<Record<string, unknown>>(file);
    for (const value of Object.values(exports)) {
      if (typeof value !== 'function') continue;
      const prototype = (value as { prototype?: object }).prototype;
      if (!prototype) continue;
      for (const method of Object.getOwnPropertyNames(prototype)) {
        const args = Reflect.getMetadata(ROUTE_ARGS_METADATA, value, method) as
          Record<string, RouteArgument> | undefined;
        if (!args) continue;
        found.set(
          `${value.name}.${method}`,
          Object.entries(args).map(([type, arg]) => ({ ...arg, data: [type, arg.data] })),
        );
      }
    }
  }
  return found;
}

const isOf = (arg: RouteArgument, type: RouteParamtypes) =>
  (arg.data as [string, unknown])[0].split(':')[0] === String(type);

const idempotent = [...handlers()].filter(([, args]) =>
  args.some(
    (arg) =>
      isOf(arg, RouteParamtypes.HEADERS) &&
      (arg.data as [string, unknown])[1] === 'idempotency-key',
  ),
);

describe('every idempotent route canonicalizes its body (task 129)', () => {
  it('finds the controllers on disk, and the idempotent routes among them', () => {
    expect(controllerFiles(SRC).map((file) => relative(SRC, file))).toContain(
      join('wallet', 'wallet.controller.ts'),
    );
    // The sweep, pinned: a new idempotent route shows up here as well as
    // being checked below.
    expect(idempotent.map(([name]) => name).sort()).toEqual([
      'CommissionController.createRule',
      'CommissionController.updateRule',
      'PaymentController.recheck',
      'PaymentController.refund',
      'PaymentController.refundReceipt',
      'PaymentReconciliationController.approvalReceipt',
      'PaymentReconciliationController.approve',
      'PaymentReconciliationController.proposalReceipt',
      'PaymentReconciliationController.propose',
      'PaymentReconciliationController.reject',
      'PaymentReconciliationController.rejectionReceipt',
      'PaymentReconciliationController.requeue',
      'PaymentReconciliationController.requeueReceipt',
      'RewardController.createParticipationRule',
      'RewardController.createRecognitionRule',
      'RewardController.createRule',
      'RewardController.updateRule',
      'SettlementController.settle',
      'TransactionController.authorise',
      'TransactionController.cancel',
      'TransactionController.create',
      'TransactionController.dispute',
      'TransactionController.refund',
      'TransactionController.resolveDispute',
      'WalletController.topUp',
    ]);
  });

  it.each(idempotent)('%s', (name, args) => {
    const bodies = args.filter((arg) => isOf(arg, RouteParamtypes.BODY));
    expect(bodies.length).toBeLessThanOrEqual(1);
    const [body] = bodies;
    if (!body) return; // nothing sent, nothing to spell two ways (`targeted(id)`)
    if (PARSED_IN_HANDLER.has(name)) {
      expect(body.pipes).toEqual([]);
      return;
    }
    expect(body.pipes).toHaveLength(1);
    expect(isCanonicalBodyPipe(body.pipes[0])).toBe(true);
  });
});

function keyStore(now: Date, models: object = {}) {
  const record: Record<string, unknown> = {};
  function purge(): void {
    for (const field of Object.keys(record)) delete record[field];
  }
  const idempotencyKey = {
    create: jest.fn(({ data }: { data: object }) => {
      if (record.state) throw Object.assign(new Error('duplicate'), { code: 'P2002' });
      Object.assign(record, data);
    }),
    findUnique: jest.fn(async () => record),
    updateMany: jest.fn(({ where, data }: { where: object; data: object }) => {
      expect(record).toMatchObject(where);
      Object.assign(record, data);
      return { count: 1 };
    }),
    deleteMany: jest.fn(() => {
      purge();
      return { count: 1 };
    }),
  };
  const tx = {
    idempotencyKey,
    $queryRaw: jest.fn().mockResolvedValue([{ now }]),
  };
  const transaction = async (run: (client: typeof tx) => Promise<unknown>): Promise<unknown> => {
    const before = { ...record };
    try {
      return await run(tx);
    } catch (error) {
      purge();
      Object.assign(record, before);
      throw error;
    }
  };
  const prisma = {
    transaction,
    client: { ...models, idempotencyKey, $transaction: transaction },
  } as never;
  const env = {
    ECONOMIC_IDEMPOTENCY_TTL_HOURS: 24,
    RASTA_PROVINCE_PROFILE: JSON.stringify({
      provinceId: 'sample',
      modules: ['parts', 'procurement', 'rfq'],
    }),
  } as never;
  return { record, idempotencyKey, prisma, env, purge, tx };
}

describe.each(['dispute', 'resolveDispute'] as const)('transaction %s retries', (command) => {
  const resolving = command === 'resolveDispute';
  const id = 'TX_1';
  const key = 'dispute-command-key';
  const payer = 'ORG_PAYER';
  const payee = 'ORG_PAYEE';
  const gross = 9_007_199_254_740_993n;
  const opened = new Date('2026-10-01T10:00:00Z');
  const decided = new Date('2026-10-02T10:00:00Z');
  const later = new Date('2026-10-03T10:00:00Z');
  const text = 'پاسخ\r\nثبت شده';
  const caller = createSystemContext({
    organizationId: payer,
    correlationId: 'COR_1',
    callerService: 'marketplace-service',
  });
  const admin = {
    ...caller,
    authType: 'USER' as const,
    callerService: undefined,
    userId: 'USR_ADMIN',
    issuer: 'issuer',
    subject: 'subject',
    roles: ['SYSTEM_ADMIN'],
  };
  const invalid = { code: 'INTERNAL_ERROR' };
  const conflict = { code: 'IDEMPOTENCY_KEY_REUSED' };

  // Real authorization, transition, outbox call and key lifecycle. Only the
  // persistence boundary is in memory. Model the dispute IDs set by the DB.
  async function fixture(authorised = false, principal = caller, named = true) {
    const row = {
      id,
      organizationId: payer,
      counterpartyOrganizationId: payee,
      transactionType: principal === caller ? 'MARKETPLACE_ORDER' : 'PROCUREMENT_ORDER',
      businessLine: null,
      status: resolving ? 'DISPUTED' : 'HELD',
      fundsHeld: true,
      settlementBarred: false,
      grossAmountMinor: gross,
      commissionAmountMinor: 0n,
      netAmountMinor: 0n,
      currency: 'IRR',
      occurredAt: opened,
      createdAt: opened,
      createdBy: 'economic-service',
      sourceType: principal === caller ? 'ORDER' : null,
      sourceReference: principal === caller ? 'ORD_1' : null,
      disputeId: resolving ? 'DSP_1' : null,
      disputedAt: resolving ? opened : null,
      disputedBy: resolving ? 'economic-service' : null,
      disputeReason: resolving ? 'کسری سفارش' : null,
      resolvedDisputeId: null,
      disputeResolvedAt: null,
      disputeResolvedBy: null,
      disputeResolution: null,
      settlementAuthorised: authorised,
      settlementAuthorisedAt: authorised ? new Date(opened.getTime() - 1) : null,
      settlementAuthorisedBy: authorised ? 'economic-service' : null,
      settlementAuthorisedService: authorised ? caller.callerService : null,
      settlementAuthorisationKey: authorised ? 'confirmation-key' : null,
      settledAt: null,
      failureReason: null,
      settlement: null,
      commission: null,
      legs: [
        { role: 'PAYER', organizationId: payer, amountMinor: gross, currency: 'IRR' },
        { role: 'PAYEE', organizationId: payee, amountMinor: gross, currency: 'IRR' },
      ],
    };
    const { record, idempotencyKey, prisma, env } = keyStore(resolving ? decided : opened);
    const repository = {
      findByIdForParty: jest.fn(async (): Promise<typeof row | null> => row),
      heldProven: async () => new Set([id]),
      lockForUpdate: jest.fn(async () => row),
      transition: jest.fn((_tx, _id, _from, status: string, data: object) => {
        Object.assign(row, data, {
          status,
          disputeId: 'DSP_1',
          resolvedDisputeId: resolving ? 'DSP_1' : null,
        });
        return 1;
      }),
    };
    const enqueue = jest.fn();
    const unused = {} as never;
    const service = new TransactionService(
      prisma,
      repository as never,
      unused,
      unused,
      env,
      { enqueue } as never,
      unused,
      unused,
      { simulated: true },
    );
    const controller = new TransactionController(service, new IdempotencyStore(prisma, env));
    const issue = (
      actor = principal,
      value = text,
      target = id,
      disputeId = named ? 'DSP_1' : undefined,
    ) =>
      runWithContext(actor, () =>
        resolving
          ? controller.resolveDispute(
              target,
              key,
              canonicalBodyPipe(resolveDisputeSchema).transform(
                { resolution: value, ...(disputeId === undefined ? {} : { disputeId }) },
                { type: 'body' },
              ) as ResolveDisputeDto,
            )
          : controller.dispute(
              target,
              key,
              canonicalBodyPipe(disputeTransactionSchema).transform(
                { reason: value },
                { type: 'body' },
              ) as DisputeTransactionDto,
            ),
      );
    const original = await issue();
    expect(original.status).toBe(
      resolving ? (authorised ? 'PENDING_SETTLEMENT' : 'HELD') : 'DISPUTED',
    );
    expect(original.disputeId).toBe('DSP_1');
    expect(record.claimToken).toEqual(expect.stringContaining(':'));
    function expectOneEffect(): void {
      for (const effect of [
        repository.lockForUpdate,
        repository.transition,
        enqueue,
        idempotencyKey.updateMany,
      ]) {
        expect(effect).toHaveBeenCalledTimes(1);
      }
      expect(idempotencyKey.deleteMany).not.toHaveBeenCalled();
    }
    return { row, record, repository, idempotencyKey, issue, original, expectOneEffect };
  }

  if (resolving) {
    async function settledResolution({ authorised = true, named = true } = {}) {
      const subject = await fixture(authorised, caller, named);
      if (authorised) subject.record.claimToken = null;
      else {
        Object.assign(subject.row, {
          settlementAuthorisedAt: later,
          settlementAuthorisedBy: 'economic-service',
          settlementAuthorisedService: caller.callerService,
          settlementAuthorisationKey: 'later-confirmation-key',
        });
      }
      const settlement = {
        id: 'STL_1',
        journalId: 'JRN_1',
        transactionId: id,
        organizationId: payer,
        payerOrganizationId: payer,
        payeeOrganizationId: payee,
        settledAt: later,
        settledBy: 'economic-service',
        currency: 'IRR',
        grossAmountMinor: gross,
        commissionAmountMinor: 1n,
        netAmountMinor: gross - 1n,
      };
      const commission = {
        id: 'COM_1',
        organizationId: payee,
        transactionId: id,
        journalId: settlement.journalId,
        appliedAt: later,
        currency: settlement.currency,
        businessLine: subject.row.businessLine,
        grossAmountMinor: gross,
        amountMinor: settlement.commissionAmountMinor,
        ruleId: 'RULE_1',
        outcome: 'RULE_APPLIED',
      };
      Object.assign(subject.row, {
        status: 'SETTLED',
        settledAt: later,
        settlement,
        commission,
        netAmountMinor: settlement.netAmountMinor,
        commissionAmountMinor: settlement.commissionAmountMinor,
      });
      for (const leg of subject.row.legs) {
        if (leg.role === 'PAYEE') leg.amountMinor = settlement.netAmountMinor;
      }
      return { ...subject, settlement, commission };
    }

    it('recovers a lost legacy resolution after settlement without exposing later money or private fields', async () => {
      const { record, original, issue, expectOneEffect } = await settledResolution();
      record.responseBody = { ...original, settlementAuthorisationKey: 'private' };
      await expect(issue()).resolves.toStrictEqual(original);
      await expect(issue(caller, text, id, 'DSP_2')).rejects.toMatchObject(conflict);
      expectOneEffect();
    });

    it('replays a bound HELD decision without disclosing later authorisation or guessing escrow history', async () => {
      const { record, original, issue, expectOneEffect } = await settledResolution({
        authorised: false,
      });
      await expect(issue()).resolves.toStrictEqual(original);
      record.claimToken = null;
      await expect(issue()).rejects.toMatchObject(invalid);
      expectOneEffect();
    });

    it('rejects later authority even if a legacy receipt claims it was already recorded', async () => {
      const { record, row, original, issue, expectOneEffect } = await settledResolution();
      row.settlementAuthorisedAt = later;
      record.responseBody = {
        ...original,
        settlementAuthorisation: {
          ...original.settlementAuthorisation,
          authorisedAt: later.toISOString(),
        },
      };
      await expect(issue()).rejects.toMatchObject(invalid);
      expectOneEffect();
    });

    it('requires a settlement for the same transaction, parties and balanced terms', async () => {
      const { row, settlement, issue, expectOneEffect } = await settledResolution();
      for (const change of [
        { transactionId: 'TX_OTHER' },
        { organizationId: 'ORG_OTHER' },
        { payerOrganizationId: 'ORG_OTHER' },
        { payeeOrganizationId: 'ORG_OTHER' },
        { currency: 'USD' },
        { grossAmountMinor: gross - 1n },
        { commissionAmountMinor: 2n },
        { netAmountMinor: gross },
        { journalId: '' },
        { settledAt: opened },
      ]) {
        Object.assign(row, { settlement: { ...settlement, ...change } });
        await expect(issue()).rejects.toMatchObject(invalid);
      }
      Object.assign(row, { settlement: null });
      await expect(issue()).rejects.toMatchObject(invalid);
      expectOneEffect();
    });

    it('rejects a posting that predates the decision even when all posting dates match', async () => {
      const { row, settlement, commission, issue, expectOneEffect } = await settledResolution();
      Object.assign(row, { settledAt: opened });
      settlement.settledAt = opened;
      commission.appliedAt = opened;
      await expect(issue()).rejects.toMatchObject(invalid);
      expectOneEffect();
    });

    it('refuses a commission from another journal or tenant and a missing commission', async () => {
      const { row, commission, issue, expectOneEffect } = await settledResolution();
      for (const change of [{ journalId: 'JRN_OTHER' }, { organizationId: 'ORG_OTHER' }]) {
        Object.assign(row, { commission: { ...commission, ...change } });
        await expect(issue()).rejects.toMatchObject(invalid);
      }
      Object.assign(row, { commission: null });
      await expect(issue()).rejects.toMatchObject(invalid);
      expectOneEffect();
    });

    it('requires the very dispute decided, even for identical words, actors and instants', async () => {
      const { row, issue, expectOneEffect } = await settledResolution();
      for (const [disputeId, resolvedDisputeId] of [
        ['DSP_1', null],
        ['DSP_1', 'DSP_2'],
        ['DSP_2', 'DSP_2'],
      ]) {
        Object.assign(row, { disputeId, resolvedDisputeId });
        await expect(issue()).rejects.toMatchObject(invalid);
      }
      expectOneEffect();
    });

    it('refuses to attribute an unnamed legacy command to the last resolved dispute', async () => {
      const { issue, expectOneEffect } = await settledResolution({ named: false });
      await expect(issue()).rejects.toMatchObject(invalid);
      expectOneEffect();
    });

    it('refuses foreign tenants before inspecting a settled resolution receipt', async () => {
      const { issue, idempotencyKey, expectOneEffect } = await settledResolution();
      await expect(issue({ ...caller, organizationId: 'ORG_OTHER' })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      expect(idempotencyKey.findUnique).not.toHaveBeenCalled();
      expectOneEffect();
    });
  }

  it('replays the exact original outcome after another decision and settlement', async () => {
    const { row, issue, original, expectOneEffect } = await fixture();
    Object.assign(row, {
      status: 'SETTLED',
      disputeId: 'DSP_2',
      disputedAt: later,
      disputeReason: 'private',
      resolvedDisputeId: 'DSP_2',
      disputeResolvedAt: later,
      disputeResolution: 'private decision',
      disputeResolvedBy: 'USR_OTHER',
      settlementAuthorisedAt: later,
      settlementAuthorisationKey: 'private key',
      settledAt: later,
      netAmountMinor: gross - 1n,
      commissionAmountMinor: 1n,
      settlement: { id: 'SET_1', journalId: 'JRN_1', settledAt: later },
    });
    for (const leg of row.legs) if (leg.role === 'PAYEE') leg.amountMinor -= 1n;
    await expect(issue(caller, text.replace('\r\n', '\n'))).resolves.toStrictEqual(original);
    expectOneEffect();
  });

  it('preserves the original evidence when the same dispute progresses', async () => {
    const { row, issue, original, expectOneEffect } = await fixture();
    if (resolving) {
      Object.assign(row, {
        status: 'PENDING_SETTLEMENT',
        settlementAuthorisedAt: later,
        settlementAuthorisationKey: 'later key',
      });
    } else {
      Object.assign(row, {
        status: 'HELD',
        resolvedDisputeId: row.disputeId,
        disputeResolvedAt: decided,
        disputeResolution: 'later decision',
        disputeResolvedBy: 'USR_OTHER',
      });
    }
    await expect(issue()).resolves.toStrictEqual(original);
    Object.assign(row, {
      status: 'DISPUTED',
      disputeId: 'DSP_2',
      disputedAt: later,
      disputeReason: 'private',
    });
    await expect(issue()).resolves.toStrictEqual(original);
    expectOneEffect();
  });

  it('rejects a changed receipt even when the live transaction agrees with the change', async () => {
    const { row, record, issue, original, expectOneEffect } = await fixture(true);
    await expect(issue()).resolves.toStrictEqual(original);
    const changed = resolving ? { disputeResolvedAt: later } : { disputedAt: later };
    Object.assign(row, changed);
    await expect(issue()).rejects.toMatchObject(invalid);
    record.responseBody = {
      ...original,
      [resolving ? 'disputeResolvedAt' : 'disputedAt']: later.toISOString(),
    };
    await expect(issue()).rejects.toMatchObject(invalid);
    expectOneEffect();
  });

  it('binds the key to its caller, target and canonical command', async () => {
    const { record, issue, expectOneEffect } = await fixture();
    await expect(issue(caller, 'another valid reason')).rejects.toMatchObject(conflict);
    await expect(issue(caller, text, 'TX_OTHER')).rejects.toMatchObject(conflict);
    if (resolving) await expect(issue(caller, text, id, 'DSP_2')).rejects.toMatchObject(conflict);
    record.actorHash = null;
    await expect(issue()).rejects.toMatchObject(conflict);
    expectOneEffect();
  });

  it('checks the principal across token refreshes and refuses revoked authority', async () => {
    const { issue, original, expectOneEffect } = await fixture(false, admin);
    await expect(issue({ ...admin, subject: 'another' })).rejects.toMatchObject(conflict);
    await expect(issue({ ...admin, userId: 'USR_REFRESHED' })).resolves.toStrictEqual(original);
    await expect(issue({ ...admin, roles: [] })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expectOneEffect();
  });

  it('refuses other tenants before key lookup and checks party access again after lookup', async () => {
    const { row, repository, idempotencyKey, issue, expectOneEffect } = await fixture();
    await expect(issue({ ...caller, organizationId: 'ORG_OTHER' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(idempotencyKey.findUnique).not.toHaveBeenCalled();
    repository.findByIdForParty.mockResolvedValueOnce(row).mockResolvedValueOnce(null);
    await expect(issue()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(idempotencyKey.findUnique).toHaveBeenCalledTimes(1);
    expectOneEffect();
  });

  it('rejects a substituted live transaction and changed financial terms', async () => {
    const { row, issue, expectOneEffect } = await fixture();
    row.id = 'TX_OTHER';
    await expect(issue()).rejects.toMatchObject(invalid);
    row.id = id;
    row.counterpartyOrganizationId = 'ORG_OTHER';
    await expect(issue()).rejects.toMatchObject(invalid);
    row.counterpartyOrganizationId = payee;
    row.disputeId = 'DSP_OTHER';
    await expect(issue()).rejects.toMatchObject(invalid);
    row.disputeId = 'DSP_1';
    row.netAmountMinor = 1n;
    await expect(issue()).rejects.toMatchObject(invalid);
    row.netAmountMinor = 0n;
    row.grossAmountMinor -= 1n;
    await expect(issue()).rejects.toMatchObject(invalid);
    expectOneEffect();
  });

  it('projects only corroborated public fields for a legacy key', async () => {
    const { record, issue, original, expectOneEffect } = await fixture(true);
    record.claimToken = null;
    const { resolvedDisputeId: _omitted, ...legacy } = original;
    const legs = original.legs.slice().reverse();
    record.responseBody = {
      ...legacy,
      internal: 'private',
      legs: legs.map((leg) => ({ ...leg, internal: 'private' })),
      settlementAuthorisation: { ...original.settlementAuthorisation, secret: 'private' },
    };
    await expect(issue()).resolves.toStrictEqual({ ...original, resolvedDisputeId: null, legs });
    expectOneEffect();
  });

  it('refuses matching legacy and live evidence for a different command', async () => {
    const { row, record, issue, original, expectOneEffect } = await fixture();
    record.claimToken = null;
    const field = resolving ? 'disputeResolution' : 'disputeReason';
    const change = { [field]: 'a different command' };
    Object.assign(row, change);
    record.responseBody = { ...original, ...change };
    await expect(issue()).rejects.toMatchObject(invalid);
    expectOneEffect();
  });

  it('checks status, parties, amounts, attribution and command evidence without a digest', async () => {
    const { record, issue, original, expectOneEffect } = await fixture();
    record.claimToken = null;
    record.responseStatus = 201;
    await expect(issue()).rejects.toMatchObject(invalid);
    record.responseStatus = 200;
    for (const change of [
      { id: 'TX_OTHER' },
      { organizationId: 'ORG_OTHER' },
      { counterpartyOrganizationId: 'ORG_OTHER' },
      { grossAmountMinor: String(gross - 1n) },
      { netAmountMinor: '1' },
      { commissionAmountMinor: '1' },
      { currency: 'USD' },
      { legs: original.legs.map((leg) => ({ ...leg, amountMinor: '1' })) },
      { legs: original.legs.map((leg) => ({ ...leg, organizationId: 'ORG_OTHER' })) },
      { sourceReference: 'ORD_OTHER' },
      { disputeId: 'DSP_OTHER' },
      { resolvedDisputeId: 'DSP_OTHER' },
      { disputeReason: 'private' },
      { disputedBy: 'USR_OTHER' },
      { disputedAt: later.toISOString() },
      { disputeResolution: 'private' },
      { disputeResolvedBy: 'USR_OTHER' },
      { disputeResolvedAt: later.toISOString() },
      { status: 'PENDING_SETTLEMENT' },
      { heldProven: !original.heldProven },
      { failureReason: 'private' },
    ]) {
      record.responseBody = { ...original, ...change };
      await expect(issue()).rejects.toMatchObject(invalid);
    }
    expectOneEffect();
  });
});

describe('transaction creation retries', () => {
  const payer = 'ORG-PAYER';
  const payee = 'ORG-PAYEE';
  const key = 'order-creation-key';
  const gross = 9_007_199_254_740_993n;
  const now = new Date('2026-10-01T10:00:00Z');
  const caller = createSystemContext({
    organizationId: payer,
    correlationId: 'COR_1',
    callerService: 'marketplace-service',
  });
  const order = createTransactionSchema.parse({
    transactionType: 'MARKETPLACE_ORDER',
    counterpartyOrganizationId: payee,
    grossAmountMinor: gross.toString(),
    sourceType: 'ORDER',
    sourceReference: 'ORD_1',
    holdFunds: true,
    holdNotAfter: '2026-10-01T11:00:00Z',
  });
  const invalid = { code: 'INTERNAL_ERROR' };

  // Run the real key, creation and hold paths up to the journal boundary.
  function fixture() {
    const wallet = {
      id: 'WAL_1',
      organizationId: payer,
      status: 'ACTIVE',
      currency: 'IRR',
      availableBalanceMinor: gross,
      pendingBalanceMinor: 0n,
    };
    const hold: Record<string, unknown> = { wallet, status: 'ACTIVE' };
    const walletHold = { findMany: jest.fn().mockResolvedValue([hold]) };
    const { prisma, env, record, idempotencyKey, purge, tx } = keyStore(now, { walletHold });
    const wallets = {
      findByOrganization: async () => wallet,
      lock: async () => [wallet],
      findActiveHold: async () => null,
      createHold: jest.fn((_tx: unknown, data: object) => {
        Object.assign(hold, data);
      }),
      isHoldFunded: jest.fn().mockResolvedValue(true),
      recomputeFromLedger: jest.fn(),
    };
    const ledger = {
      resolveAccount: async (_tx: unknown, id: string) => ({ id, organizationId: payer }),
      post: jest.fn().mockResolvedValue({ id: 'JRN_1' }),
      enqueue: jest.fn(),
    };
    const row: Record<string, unknown> = {
      createdAt: now,
      heldAt: null,
      commissionAmountMinor: 0n,
      netAmountMinor: 0n,
      disputedBy: null,
      disputeReason: null,
      disputeResolvedBy: null,
      disputeResolution: null,
      failureReason: null,
    };
    const repository = {
      create: jest.fn((_tx, data: object, legs: object[]) => Object.assign(row, data, { legs })),
      transition: jest.fn((_tx, _id, _from, status: string) => {
        row.status = status;
        if (status === 'HELD') row.heldAt = now;
        return 1;
      }),
      findByIdForParty: jest.fn(async (id: string) => ({ ...row, id })),
      findByIdempotencyKey: jest.fn(
        async (organizationId: string, idempotencyKey: string): Promise<typeof row | null> =>
          row.organizationId === organizationId && row.idempotencyKey === idempotencyKey
            ? row
            : null,
      ),
      heldProven: async () => new Set(row.status === 'HELD' ? [row.id] : []),
    };
    const service = new TransactionService(
      prisma,
      repository as never,
      new WalletService(wallets as never, ledger as never, prisma, env),
      wallets as never,
      env,
      ledger as never,
      { pricingOf: async () => ({}) } as never,
      {} as never,
      { simulated: true },
    );
    const controller = new TransactionController(service, new IdempotencyStore(prisma, env));
    const issue = (dto = order, actor = caller) =>
      runWithContext(actor, () => controller.create(key, dto));
    function expectOneEffect(expiredClaims = 0): void {
      for (const effect of [
        repository.create,
        repository.transition,
        wallets.createHold,
        ledger.post,
        idempotencyKey.updateMany,
      ]) {
        expect(effect).toHaveBeenCalledTimes(1);
      }
      expect(ledger.enqueue).toHaveBeenCalledTimes(2);
      expect(idempotencyKey.deleteMany).toHaveBeenCalledTimes(expiredClaims);
    }
    return {
      issue,
      row,
      record,
      repository,
      ledger,
      wallets,
      hold,
      walletHold,
      expectOneEffect,
      purge,
      tx,
      env,
    };
  }

  it('replays the original 201 after settlement with just one hold and balanced journal', async () => {
    const { issue, row, record, repository, ledger, wallets, hold, walletHold, expectOneEffect } =
      fixture();
    const original = await issue();
    expect(record).toMatchObject({
      responseStatus: 201,
      claimToken: expect.stringContaining(':receipt-v1:'),
    });
    expect(original).toMatchObject({
      status: 'HELD',
      heldProven: true,
      grossAmountMinor: gross.toString(),
    });
    hold.status = 'RELEASED';
    Object.assign(row, {
      status: 'SETTLED',
      settledAt: now,
      commissionAmountMinor: 1n,
      netAmountMinor: gross - 1n,
      disputeId: 'DSP_1',
      disputeReason: 'private',
      settlementAuthorisedAt: now,
      settlementAuthorisationKey: 'private',
      legs: [],
    });
    await expect(issue()).resolves.toStrictEqual(original);
    expect(repository.findByIdempotencyKey).toHaveBeenCalledWith(payer, key);
    expect(walletHold.findMany.mock.calls[0][0].where).toEqual({
      organizationId: payer,
      wallet: { organizationId: payer },
      reference: original.id,
      referenceType: 'TRANSACTION',
    });
    expect(wallets.isHoldFunded.mock.calls).toEqual([[expect.anything(), hold.id]]);
    expect(repository.findByIdForParty).toHaveBeenCalledTimes(1);
    expect(wallets.createHold).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        reference: original.id,
        referenceType: 'TRANSACTION',
        amountMinor: gross,
        currency: 'IRR',
        placedJournalId: 'JRN_1',
      }),
    );
    expect(ledger.post.mock.calls[0][1]).toMatchObject({
      transactionId: original.id,
      journalType: 'FUNDS_HELD',
      entries: [
        { direction: 'DEBIT', amountMinor: gross, currency: 'IRR' },
        { direction: 'CREDIT', amountMinor: gross, currency: 'IRR' },
      ],
    });
    expectOneEffect();
  });

  it('replays the original HELD receipt after a refund without disclosing its reason', async () => {
    const { issue, row, hold, wallets, expectOneEffect } = fixture();
    const original = await issue();
    Object.assign(row, { status: 'REFUNDED', failureReason: 'private' });
    hold.status = 'REFUNDED';
    await expect(issue()).resolves.toStrictEqual(original);
    expect(wallets.isHoldFunded.mock.calls).toEqual([[expect.anything(), hold.id]]);
    expectOneEffect();
  });

  it.each(['missing', 'ambiguous', 'never held'])(
    'rejects a signed HELD receipt with %s placement evidence',
    async (fault) => {
      const { issue, row, hold, walletHold, wallets, expectOneEffect } = fixture();
      await issue();
      if (fault === 'missing') walletHold.findMany.mockResolvedValue([]);
      if (fault === 'ambiguous')
        walletHold.findMany.mockResolvedValue([hold, { ...hold, id: 'HLD_2' }]);
      if (fault === 'never held') row.heldAt = null;
      await expect(issue()).rejects.toMatchObject(invalid);
      expect(wallets.isHoldFunded).not.toHaveBeenCalled();
      expectOneEffect();
    },
  );

  it.each<[string, Record<string, unknown>]>([
    ['payer', { organizationId: payee }],
    ['transaction', { reference: 'TX_OTHER' }],
    ['purpose', { referenceType: 'PAYMENT_REFUND' }],
    ['wallet', { walletId: 'WAL_OTHER' }],
    ['wallet owner', { wallet: { id: 'WAL_1', organizationId: payee, currency: 'IRR' } }],
    ['wallet currency', { wallet: { id: 'WAL_1', organizationId: payer, currency: 'USD' } }],
    ['amount', { amountMinor: gross - 1n }],
    ['currency', { currency: 'USD' }],
    ['placement journal', { placedJournalId: null }],
  ])('rejects a hold with the wrong %s before checking its funding', async (_field, change) => {
    const { issue, hold, wallets, expectOneEffect } = fixture();
    await issue();
    Object.assign(hold, change);
    await expect(issue()).rejects.toMatchObject(invalid);
    expect(wallets.isHoldFunded).not.toHaveBeenCalled();
    expectOneEffect();
  });

  it.each(['signed', 'legacy'])('rejects an unfunded %s HELD receipt', async (kind) => {
    const { issue, record, hold, wallets, expectOneEffect } = fixture();
    await issue();
    if (kind === 'legacy') record.claimToken = null;
    wallets.isHoldFunded.mockResolvedValue(false);
    await expect(issue()).rejects.toMatchObject(invalid);
    expect(wallets.isHoldFunded.mock.calls).toEqual([[expect.anything(), hold.id]]);
    expectOneEffect();
  });

  it.each([
    ['SETTLED', 'RELEASED'],
    ['REFUNDED', 'REFUNDED'],
  ])(
    'rechecks funding on every retry after %s and preserves the receipt',
    async (status, resolution) => {
      const { issue, row, hold, record, wallets, expectOneEffect } = fixture();
      const original = await issue();
      const receipt = { ...record };
      row.status = status;
      hold.status = resolution;
      await expect(issue()).resolves.toStrictEqual(original);
      wallets.isHoldFunded.mockResolvedValueOnce(false);
      await expect(issue()).rejects.toMatchObject(invalid);
      expect(record).toStrictEqual(receipt);
      await expect(issue()).resolves.toStrictEqual(original);
      expect(wallets.isHoldFunded).toHaveBeenCalledTimes(3);
      expectOneEffect();
    },
  );

  it('replays an unheld creation without a hold lookup or a posting', async () => {
    const { issue, walletHold, wallets, ledger, repository } = fixture();
    const dto = createTransactionSchema.parse({
      ...order,
      holdFunds: false,
      holdNotAfter: undefined,
    });
    const original = await issue(dto);
    expect(original).toMatchObject({ status: 'CREATED', heldProven: false });
    await expect(issue(dto)).resolves.toStrictEqual(original);
    expect(repository.create).toHaveBeenCalledTimes(1);
    expect(walletHold.findMany).not.toHaveBeenCalled();
    expect(wallets.isHoldFunded).not.toHaveBeenCalled();
    expect(wallets.createHold).not.toHaveBeenCalled();
    expect(ledger.post).not.toHaveBeenCalled();
  });

  it.each([
    { id: 'TX_OTHER_VISIBLE' },
    { grossAmountMinor: (gross - 1n).toString() },
    { createdBy: 'USR_OTHER' },
    { currency: 'USD' },
    { counterpartyOrganizationId: 'ORG-OTHER' },
    { heldProven: false },
    { status: 'SETTLED' },
    { settlement: { journalId: 'private' } },
  ])('rejects a substituted legacy receipt %j even if its ID is visible', async (edit) => {
    const { issue, record, repository, expectOneEffect } = fixture();
    const original = await issue();
    Object.assign(record, { claimToken: null, responseBody: { ...original, ...edit } });
    await expect(issue()).rejects.toMatchObject(invalid);
    expect(repository.findByIdForParty).toHaveBeenCalledTimes(1);
    expectOneEffect();
  });

  it.each([
    { organizationId: 'ORG-OTHER' },
    { idempotencyKey: 'another-key' },
    { createdBy: 'USR_OTHER' },
    { counterpartyOrganizationId: 'ORG-OTHER' },
    { currency: 'USD' },
    { grossAmountMinor: gross - 1n },
    { sourceReference: 'ORD_2' },
  ])('rejects mismatched creation evidence %#', async (edit) => {
    const { issue, row, record, expectOneEffect } = fixture();
    const original = await issue();
    Object.assign(row, edit);
    Object.assign(record, {
      claimToken: null,
      responseBody: { ...original, ...edit, grossAmountMinor: String(row.grossAmountMinor) },
    });
    await expect(issue()).rejects.toMatchObject(invalid);
    expectOneEffect();
  });

  it('projects only public legacy fields and requires a complete 201 and a payer row', async () => {
    const { issue, record, repository, expectOneEffect } = fixture();
    const original = await issue();
    const { resolvedDisputeId: _missing, ...legacy } = original;
    const legs = original.legs.slice().reverse();
    record.responseBody = {
      ...legacy,
      correlationId: 'private',
      legs: legs.map((leg) => ({ ...leg, id: 'private' })),
    };
    await expect(issue()).rejects.toMatchObject(invalid);
    record.claimToken = null;
    await expect(issue()).resolves.toStrictEqual({ ...original, legs });
    record.responseStatus = 200;
    await expect(issue()).rejects.toMatchObject(invalid);
    record.responseStatus = 201;
    record.responseBody = { ...original, legs: [{ ...legs[0], amountMinor: '1' }, legs[1]] };
    await expect(issue()).rejects.toMatchObject(invalid);
    record.responseBody = original;
    repository.findByIdempotencyKey.mockResolvedValueOnce(null);
    await expect(issue()).rejects.toMatchObject(invalid);
    expectOneEffect();
  });

  it('refuses changed requests and unattributed keys before disclosing the row', async () => {
    const { issue, record, repository, expectOneEffect } = fixture();
    await issue();
    const conflict = { code: 'IDEMPOTENCY_KEY_REUSED' };
    await expect(
      issue({ ...order, grossAmountMinor: (gross - 1n).toString() }),
    ).rejects.toMatchObject(conflict);
    record.actorHash = null;
    await expect(issue()).rejects.toMatchObject(conflict);
    expect(repository.findByIdempotencyKey).not.toHaveBeenCalled();
    expectOneEffect();
  });

  it('rejects a foreign payer row even when storage returns the same key', async () => {
    const { issue, repository, expectOneEffect, row } = fixture();
    await issue();
    repository.findByIdempotencyKey.mockResolvedValueOnce(row);
    await expect(issue(order, { ...caller, organizationId: 'ORG-OTHER' })).rejects.toMatchObject(
      invalid,
    );
    expect(repository.findByIdempotencyKey).toHaveBeenLastCalledWith('ORG-OTHER', key);
    expectOneEffect();
  });

  it('rechecks Parts selection before replaying a retained direct order receipt', async () => {
    const { issue, record, env, repository, expectOneEffect } = fixture();
    const original = await issue();
    const receipt = { ...record };
    Object.assign(env, {
      RASTA_PROVINCE_PROFILE: JSON.stringify({
        provinceId: 'sample',
        modules: ['procurement', 'rfq'],
      }),
    });
    await expect(issue()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(record).toStrictEqual(receipt);
    expect(repository.findByIdempotencyKey).not.toHaveBeenCalled();
    Object.assign(env, {
      RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'sample', modules: ['parts'] }),
    });
    await expect(issue()).resolves.toStrictEqual(original);
    expectOneEffect();
  });

  it('refuses grouped origination before accessing a retained key even with RFQ', async () => {
    const { issue, wallets, ledger, repository, env, record, tx } = fixture();
    const admin = {
      ...caller,
      authType: 'USER' as const,
      callerService: undefined,
      userId: 'USR_ADMIN',
      issuer: 'issuer',
      subject: 'subject',
      roles: ['SYSTEM_ADMIN'],
    };
    const dto = createTransactionSchema.parse({
      transactionType: 'PROCUREMENT_ORDER',
      grossAmountMinor: '100',
    });
    const receipt = { state: 'COMPLETED', responseStatus: 201, responseBody: { id: 'TX_OLD' } };
    Object.assign(record, receipt);
    for (const modules of [
      ['rewards'],
      ['parts'],
      ['parts', 'procurement'],
      ['rewards', 'procurement'],
      ['procurement', 'rfq'],
      ['parts', 'procurement', 'rfq'],
    ]) {
      Object.assign(env, {
        RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'sample', modules }),
      });
      await expect(issue(dto, admin)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(record).toStrictEqual(receipt);
      expect(repository.findByIdempotencyKey).not.toHaveBeenCalled();
    }
    expect(tx.idempotencyKey.create).not.toHaveBeenCalled();
    expect(tx.idempotencyKey.findUnique).not.toHaveBeenCalled();
    expect(repository.create).not.toHaveBeenCalled();
    expect(wallets.createHold).not.toHaveBeenCalled();
    expect(ledger.post).not.toHaveBeenCalled();
  });

  const expired = { ...order, holdNotAfter: '2026-10-01T09:00:00Z' };
  const deadlineRefusal = { code: 'HOLD_DEADLINE_PASSED' };

  it('rejects a deadline refusal substituted for HELD with the success receipt intact', async () => {
    const { issue, record, expectOneEffect } = fixture();
    await expect(issue()).resolves.toMatchObject({ status: 'HELD' });
    Object.assign(record, { responseStatus: 422, responseBody: { refusal: deadlineRefusal.code } });
    await expect(issue()).rejects.toMatchObject(invalid);
    expectOneEffect();
  });

  it.each(['expired', 'purged'])(
    'rejects a late refusal after the successful hold claim was %s',
    async (lapse) => {
      const { issue, record, repository, expectOneEffect, purge, tx } = fixture();
      await expect(issue()).resolves.toMatchObject({ status: 'HELD' });
      tx.$queryRaw.mockResolvedValue([{ now: new Date('2026-10-01T12:00:00Z') }]);
      if (lapse === 'expired') record.expiresAt = new Date(0);
      else purge();
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(issue()).rejects.toMatchObject(invalid);
        expect(record).toEqual({});
      }
      expect(repository.findByIdempotencyKey).toHaveBeenCalledTimes(2);
      expect(repository.findByIdempotencyKey).toHaveBeenCalledWith(payer, key, tx);
      expectOneEffect(lapse === 'expired' ? 1 : 0);
    },
  );

  it('allows a genuine late refusal for another payer using the same key', async () => {
    const { issue, purge, repository, expectOneEffect } = fixture();
    await issue();
    purge();
    const other = { ...caller, organizationId: 'ORG-OTHER' };
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(issue(expired, other)).rejects.toMatchObject(deadlineRefusal);
    }
    expect(repository.findByIdempotencyKey.mock.calls.map(([org, k]) => [org, k])).toEqual([
      [other.organizationId, key],
      [other.organizationId, key],
    ]);
    expectOneEffect();
  });

  it('rechecks a signed deadline refusal against durable creation evidence', async () => {
    const { issue, repository, row } = fixture();
    await expect(issue(expired)).rejects.toMatchObject(deadlineRefusal);
    repository.findByIdempotencyKey.mockResolvedValueOnce(row);
    await expect(issue(expired)).rejects.toMatchObject(invalid);
    expect(repository.create).not.toHaveBeenCalled();
  });

  it.each(['nonce', 'null'])(
    'checks a legacy %s deadline refusal against the payer key',
    async (kind) => {
      const { issue, record, repository, expectOneEffect } = fixture();
      await issue();
      Object.assign(record, {
        claimToken: kind === 'nonce' ? String(record.claimToken).split(':')[0] : null,
        responseStatus: 422,
        responseBody: { refusal: deadlineRefusal.code },
      });
      await expect(issue()).rejects.toMatchObject(invalid);
      expect(repository.findByIdempotencyKey).toHaveBeenCalledWith(payer, key, expect.anything());
      expectOneEffect();
    },
  );

  it('replays a legacy deadline refusal only after confirming no transaction exists', async () => {
    const { issue, record, repository, wallets, ledger } = fixture();
    repository.findByIdempotencyKey.mockResolvedValue(null);
    await expect(issue(expired)).rejects.toMatchObject(deadlineRefusal);
    record.claimToken = String(record.claimToken).split(':')[0];
    await expect(issue(expired)).rejects.toMatchObject(deadlineRefusal);
    expect(repository.findByIdempotencyKey).toHaveBeenCalledWith(payer, key, expect.anything());
    expect(repository.create).not.toHaveBeenCalled();
    expect(wallets.createHold).not.toHaveBeenCalled();
    expect(ledger.post).not.toHaveBeenCalled();
    expect(ledger.enqueue).not.toHaveBeenCalled();
  });

  it('rejects a deadline refusal copied from another payer', async () => {
    const { issue, repository } = fixture();
    await expect(issue(expired)).rejects.toMatchObject(deadlineRefusal);
    await expect(issue(expired, { ...caller, organizationId: 'ORG-OTHER' })).rejects.toMatchObject(
      invalid,
    );
    expect(repository.create).not.toHaveBeenCalled();
  });

  it.each([
    { responseStatus: 409 },
    { responseBody: { refusal: deadlineRefusal.code, unexpected: true } },
    { claimToken: 'invalid' },
  ])('fails closed on inconsistent legacy refusal metadata %j', async (edit) => {
    const { issue, record, repository } = fixture();
    repository.findByIdempotencyKey.mockResolvedValue(null);
    await expect(issue(expired)).rejects.toMatchObject(deadlineRefusal);
    Object.assign(record, { claimToken: null }, edit);
    await expect(issue(expired)).rejects.toMatchObject(invalid);
  });

  it('rejects a damaged deadline refusal receipt even without a transaction', async () => {
    const { issue, record, repository } = fixture();
    repository.findByIdempotencyKey.mockResolvedValue(null);
    await expect(issue(expired)).rejects.toMatchObject(deadlineRefusal);
    record.claimToken = String(record.claimToken) + ':damaged';
    await expect(issue(expired)).rejects.toMatchObject(invalid);
  });

  it('retains the deadline refusal without requiring a transaction or touching funds', async () => {
    const { issue, record, repository, wallets, ledger } = fixture();
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(issue(expired)).rejects.toMatchObject(deadlineRefusal);
      expect(record.claimToken).toMatch(/^[^:]+:refusal-v1:[a-f0-9]{64}$/);
      expect(repository.create).toHaveBeenCalledTimes(0);
    }
    expect(repository.findByIdempotencyKey).toHaveBeenCalledTimes(2);
    expect(wallets.createHold).not.toHaveBeenCalled();
    expect(ledger.post).not.toHaveBeenCalled();
    expect(ledger.enqueue).not.toHaveBeenCalled();
  });
});
