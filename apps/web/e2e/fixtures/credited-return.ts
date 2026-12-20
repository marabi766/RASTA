import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadProvinceProfile, readUrl } from '@rasta/config';
import { z } from 'zod';

import { fundPortalWallet } from '../economic-fixture';
import type { APIRequestContext } from '../expect';

const organizationId = 'ORG-DEH-0001';
const supplierOrganizationId = 'ORG-DEH-0002';
const currency = 'IRR';
const unit = 5_000_000n;
const quantity = 2;
const total = unit * BigInt(quantity);
export const purchaseMinor = total.toString();
export const refundMinor = unit.toString();
export const purchasePoints = 7;
const timeout = 30_000;
const identifier = (prefix: string): z.ZodString =>
  z.string().regex(new RegExp(`^${prefix}_[0-9A-HJKMNP-TV-Z]{26}$`));
const actor = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const settlement = z.strictObject({
  orderId: identifier('ORD'),
  transactionId: identifier('TXN'),
  settlementId: identifier('STL'),
  grantId: identifier('RWD'),
  completedAt: z.iso.datetime(),
});
const line = z.strictObject({ orderLineId: identifier('OLN'), productId: identifier('PRD') });
const reversal = settlement.extend({ returnRequestId: identifier('RET') });
const appliedRefund = z.strictObject({ id: identifier('SRV'), journalId: identifier('JRN') });
type Settlement = z.infer<typeof settlement>;
export type Purchase = Settlement & z.infer<typeof line>;
type Service = 'economic' | 'marketplace';
type Action = 'check' | 'settle' | 'order' | 'reverse' | 'verify';

// Service test harnesses run separately. Only validated fixture identifiers and
// timestamps cross the process boundary. Never relay Prisma errors to a report.
function run<T>(service: Service, action: Action, input: unknown, schema: z.ZodType<T>): T {
  const key = service === 'economic' ? 'DATABASE_URL_ECONOMIC' : 'DATABASE_URL_MARKETPLACE';
  if (process.env.DATABASE_URL !== undefined || !process.env[key]) {
    throw new Error(`Missing isolated ${service} runtime configuration`);
  }
  const result = spawnSync(
    process.execPath,
    [
      '-r',
      '@swc-node/register',
      '-e',
      'require(process.argv[1]).runSeed().catch(() => { process.exitCode = 1 })',
      __filename,
      service,
      action,
    ],
    {
      cwd: join(__dirname, '../../../../services', service + '-service'),
      env: {
        NODE_ENV: 'test',
        API_GATEWAY_URL: process.env.API_GATEWAY_URL,
        WEB_LIVE_STACK_E2E: process.env.WEB_LIVE_STACK_E2E,
        WEB_LIVE_STACK_E2E_RETURNS: process.env.WEB_LIVE_STACK_E2E_RETURNS,
        RASTA_PROVINCIAL_E2E: process.env.RASTA_PROVINCIAL_E2E,
        RASTA_PROVINCE_PROFILE: process.env.RASTA_PROVINCE_PROFILE,
        [key]: process.env[key],
      },
      input: JSON.stringify(input),
      timeout,
      encoding: 'utf8',
      stdio: ['pipe', 'ignore', 'ignore', 'pipe'],
    },
  );
  const reply = result.output?.[3];
  if (result.status !== 0 || !reply)
    throw new Error(`Isolated ${service} fixture failed at ${action}`);
  return schema.parse(JSON.parse(reply));
}

export async function seedPurchase(
  request: APIRequestContext,
  buyer: { organizationId: string; accessToken: string },
  supplierId: string,
  userId: string,
): Promise<Purchase> {
  if (
    buyer.organizationId !== organizationId ||
    supplierId !== supplierOrganizationId ||
    process.env.WEB_E2E_ECONOMIC_DATABASE_URL !== process.env.DATABASE_URL_ECONOMIC
  ) {
    throw new Error('Unexpected isolated purchase scope');
  }
  actor.parse(userId);
  run('marketplace', 'check', null, z.literal(true));
  run('economic', 'check', null, z.literal(true));
  await fundPortalWallet(request, buyer.accessToken);
  const paid = run('economic', 'settle', userId, settlement);
  return { ...paid, ...run('marketplace', 'order', { paid, userId }, line) };
}

export function seedPartialReversal(paid: Purchase, returnRequestId: string): void {
  const data = { ...settlement.strip().parse(paid), returnRequestId };
  run('economic', 'reverse', reversal.parse(data), z.literal(true));
}

export function verifySingleRefund(
  paid: Purchase,
  returnRequestId: string,
): z.infer<typeof appliedRefund> {
  const data = { ...settlement.strip().parse(paid), returnRequestId };
  return run('economic', 'verify', reversal.parse(data), appliedRefund);
}

type Economic = typeof import('../../../../services/economic-service/test/helpers');
type Marketplace = typeof import('../../../../services/marketplace-service/test/helpers');
type EconomicPrisma = ReturnType<Economic['newPrisma']>;
type Wiring = ReturnType<Economic['wire']>;

export async function runSeed(): Promise<void> {
  const [, , service, action] = process.argv;
  if (service !== 'economic' && service !== 'marketplace') throw new Error('Unknown fixture owner');
  const profile = loadProvinceProfile();
  const url = readUrl(
    process.env[service === 'economic' ? 'DATABASE_URL_ECONOMIC' : 'DATABASE_URL_MARKETPLACE'] ??
      '',
  );
  if (
    process.env.NODE_ENV !== 'test' ||
    process.env.DATABASE_URL !== undefined ||
    process.env.API_GATEWAY_URL !== 'http://localhost:3000' ||
    process.env.WEB_LIVE_STACK_E2E !== 'true' ||
    process.env.WEB_LIVE_STACK_E2E_RETURNS !== 'true' ||
    process.env.RASTA_PROVINCIAL_E2E !== 'true' ||
    profile.provinceId !== 'ci-live-fixture' ||
    !(['parts', 'return-shipments', 'rewards'] as const).every((name) =>
      profile.modules.includes(name),
    ) ||
    url.protocol !== 'postgresql:' ||
    url.host !== 'localhost:5432' ||
    url.username !== 'rasta_' + service ||
    url.pathname !== '/rasta_' + service ||
    url.search !== '?schema=public' ||
    url.hash
  )
    throw new Error('Unsafe fixture target');
  const input: unknown = JSON.parse(readFileSync(0, 'utf8'));
  const output =
    service === 'marketplace'
      ? await marketplace(
          await import('../../../../services/marketplace-service/test/helpers'),
          action,
          input,
        )
      : await economic(
          await import('../../../../services/economic-service/test/helpers'),
          action,
          input,
        );
  writeFileSync(3, JSON.stringify(output));
}

async function marketplace(h: Marketplace, action: string, input: unknown): Promise<unknown> {
  const prisma = h.newPrisma();
  try {
    await prisma.assertRuntimeRole();
    return await h.asActor({ organizationId }, () =>
      prisma.transaction(async (tx) => {
        const base = await tx.orderLine.findFirstOrThrow({
          where: {
            organizationId,
            id: 'OLN_01JE2ERETVRNS00000000000A1',
            offerId: 'OFR_E2E_RETURNS_GRAVEL',
            currency,
            unitPriceMinor: unit,
          },
          select: { productName: true, productId: true, offerId: true, offerVersion: true },
        });
        if (action === 'check') return true;
        if (action !== 'order') throw new Error('Unexpected marketplace action');
        const { paid, userId } = z.strictObject({ paid: settlement, userId: actor }).parse(input);
        const at = new Date(paid.completedAt);
        const orderId = paid.orderId;
        await tx.order.create({
          data: {
            id: orderId,
            organizationId,
            supplierOrganizationId,
            placedBy: userId,
            status: 'COMPLETED',
            totalAmountMinor: total,
            currency,
            economicTransactionId: paid.transactionId,
            economicSettlementId: paid.settlementId,
            idempotencyKey: randomUUID(),
            correlationId: randomUUID(),
            createdBy: userId,
            createdAt: at,
            confirmedAt: at,
            fulfilledAt: at,
            receiptConfirmedAt: at,
            receiptConfirmedBy: userId,
            completedAt: at,
          },
        });
        const orderLineId = h.id('OLN');
        await tx.orderLine.create({
          data: {
            ...base,
            id: orderLineId,
            orderId,
            organizationId,
            quantity,
            lineTotalMinor: total,
            unitPriceMinor: unit,
            currency,
          },
        });
        return { orderLineId, productId: base.productId };
      }),
    );
  } finally {
    await prisma.stop();
  }
}

async function economic(h: Economic, action: string, input: unknown): Promise<unknown> {
  const prisma = h.newPrisma();
  try {
    await prisma.assertRuntimeRole();
    const wiring = h.wire(prisma, h.testEnv(process.env.RASTA_PROVINCE_PROFILE));
    if (action === 'check') return true;
    if (action === 'verify') {
      const { orderId, transactionId, settlementId, returnRequestId } = reversal.parse(input);
      return await h.asActor({ organizationId }, () =>
        prisma.transaction(async (tx) => {
          const scope = { organizationId, transactionId };
          await tx.transaction.findFirstOrThrow({
            where: {
              organizationId,
              id: transactionId,
              sourceType: 'ORDER',
              sourceReference: orderId,
              status: 'PARTIALLY_REVERSED',
              grossAmountMinor: total,
              currency,
            },
            select: { id: true },
          });
          const refund = await tx.settlementReversal.findFirstOrThrow({
            where: {
              ...scope,
              settlementId,
              sourceType: 'RETURN_REQUEST',
              sourceReference: returnRequestId,
              status: 'APPLIED',
              grossMinor: unit,
            },
            select: { id: true, journalId: true },
          });
          const journals = await tx.journal.findMany({
            where: { ...scope, journalType: 'SETTLEMENT_REVERSAL' },
            select: { id: true },
          });
          if (
            journals.length !== 1 ||
            journals[0]?.id !== refund.journalId ||
            (await tx.settlementReversal.count({ where: scope })) !== 1
          ) {
            throw new Error('Expected exactly one compensating journal and reversal');
          }
          return appliedRefund.parse(refund);
        }),
      );
    }
    if (action === 'reverse') return await reverse(h, prisma, wiring, reversal.parse(input));
    if (action !== 'settle') throw new Error('Unexpected economic action');
    const userId = actor.parse(input);
    const orderId = h.id('ORD');
    const { runWithContext, createSystemContext } =
      await import('../../../../packages/nest-common');
    const context = createSystemContext({
      correlationId: randomUUID(),
      organizationId,
      callerService: 'marketplace-service',
      roles: [],
    });
    const transaction = await runWithContext(context, () =>
      wiring.transactions.create({
        transactionType: 'MARKETPLACE_ORDER',
        businessLine: 'PARTS',
        grossAmountMinor: purchaseMinor,
        counterpartyOrganizationId: supplierOrganizationId,
        currency,
        holdFunds: true,
        sourceType: 'ORDER',
        sourceReference: orderId,
        idempotencyKey: randomUUID(),
        holdNotAfter: h.ORDER_HOLD_DEADLINE,
      }),
    );
    const transactionId = identifier('TXN').parse(transaction.id);
    return await h.asActor({ organizationId, userId }, async () => {
      await wiring.transactions.authoriseSettlement(transactionId);
      const { settlementId } = await wiring.settlements.settle(transactionId, userId);
      const at = new Date();
      const grantId = h.id('RWD');
      const ruleId = h.id('RWR');
      const triggerEvent = 'ORDER_COMPLETED';
      // Historical rule, confined to this instant. No persistent active rule.
      await prisma.transaction(async (tx) => {
        await tx.rewardRule.create({
          data: {
            id: ruleId,
            label: 'آزمون بازگشت خرید',
            organizationId,
            createdBy: userId,
            updatedBy: userId,
            triggerEvent,
            points: purchasePoints,
            validFrom: at,
            validTo: new Date(at.getTime() + 1),
          },
        });
        await tx.reward.create({
          data: {
            organizationId,
            userId,
            id: grantId,
            ruleId,
            triggerEvent,
            sourceReference: orderId,
            points: purchasePoints,
            periodKey: 'ALL',
            occurredAt: at,
            grantedAt: at,
          },
        });
        await tx.rewardBalance.upsert({
          where: { organizationId_userId: { organizationId, userId } },
          create: { organizationId, userId, totalPoints: purchasePoints },
          update: { totalPoints: { increment: purchasePoints } },
        });
      });
      return { orderId, transactionId, settlementId, grantId, completedAt: at.toISOString() };
    });
  } finally {
    await prisma.stop();
  }
}

// Reconstruct a historical case only after the two owners confirm resolution.
// Keep both approvals, the compensating journal and wallet projections atomic.
async function reverse(
  h: Economic,
  prisma: EconomicPrisma,
  wiring: Wiring,
  paid: z.infer<typeof reversal>,
): Promise<true> {
  const { transactionId, settlementId, orderId, grantId, returnRequestId } = paid;
  const proposedBy = 'USR-ITEST-RETURN-PROPOSER';
  const approvedBy = 'USR-ITEST-RETURN-APPROVER';
  await h.asActor({ organizationId, userId: approvedBy }, () =>
    prisma.transaction(async (tx) => {
      await tx.reward.findFirstOrThrow({
        where: {
          organizationId,
          id: grantId,
          sourceReference: orderId,
          triggerEvent: 'ORDER_COMPLETED',
          points: purchasePoints,
        },
      });
      await tx.transaction.findFirstOrThrow({
        where: {
          organizationId,
          id: transactionId,
          sourceType: 'ORDER',
          sourceReference: orderId,
          status: 'SETTLED',
        },
      });
      const original = await tx.settlement.findFirstOrThrow({
        where: {
          organizationId,
          id: settlementId,
          transactionId,
          payeeOrganizationId: supplierOrganizationId,
          grossAmountMinor: total,
          currency,
        },
      });
      const commissionMinor = original.commissionAmountMinor / BigInt(quantity);
      const netMinor = unit - commissionMinor;
      if (netMinor <= 0n || netMinor > original.netAmountMinor)
        throw new Error('Invalid settlement split');
      const id = h.id('SRV');
      await tx.settlementReversal.create({
        data: {
          id,
          organizationId,
          transactionId,
          settlementId,
          sourceType: 'RETURN_REQUEST',
          sourceReference: returnRequestId,
        },
      });
      await tx.settlementReversal.update({
        where: { id, organizationId, status: 'OPEN' },
        data: {
          status: 'PROPOSED',
          version: { increment: 1 },
          grossMinor: unit,
          commissionMinor,
          netMinor,
          reason: 'بازگشت یک واحد آسیب‌دیده در آزمون',
          evidenceReference: returnRequestId,
          proposedBy,
          proposedByIssuer: h.ITEST_ISSUER,
          proposedBySubject: proposedBy,
          proposedAt: new Date(),
        },
      });
      const { walletRepository, ledger } = wiring;
      const payer = await walletRepository.findByOrganizationUnscoped(tx, organizationId, currency);
      const payee = await walletRepository.findByOrganizationUnscoped(
        tx,
        supplierOrganizationId,
        currency,
      );
      if (!payer || !payee) throw new Error('Missing settlement wallets');
      const wallets = await walletRepository.lock(tx, [payer.id, payee.id]);
      if (wallets.length !== 2) throw new Error('Settlement wallets unavailable');
      const credit = await ledger.resolveAccount(
        tx,
        'WALLET',
        organizationId,
        currency,
        approvedBy,
      );
      const debit = await ledger.resolveAccount(
        tx,
        'WALLET',
        supplierOrganizationId,
        currency,
        approvedBy,
      );
      const entries = [
        {
          accountId: credit.id,
          organizationId: credit.organizationId,
          direction: 'CREDIT' as const,
          amountMinor: unit,
          currency,
        },
        {
          accountId: debit.id,
          organizationId: debit.organizationId,
          direction: 'DEBIT' as const,
          amountMinor: netMinor,
          currency,
        },
      ];
      if (commissionMinor > 0n) {
        const revenue = await ledger.resolveAccount(
          tx,
          'COMMISSION_REVENUE',
          organizationId,
          currency,
          approvedBy,
        );
        entries.push({
          accountId: revenue.id,
          organizationId: revenue.organizationId,
          direction: 'DEBIT',
          amountMinor: commissionMinor,
          currency,
        });
      }
      const journal = await ledger.post(
        tx,
        {
          organizationId,
          transactionId,
          journalType: 'SETTLEMENT_REVERSAL',
          description: 'بازگشت نمایشی یک واحد کالا',
          entries,
        },
        approvedBy,
      );
      for (const wallet of wallets) await walletRepository.recomputeFromLedger(tx, wallet);
      await tx.settlementReversal.update({
        where: { id, organizationId, status: 'PROPOSED' },
        data: {
          status: 'APPLIED',
          version: { increment: 1 },
          journalId: journal.id,
          approvedBy,
          approvedByIssuer: h.ITEST_ISSUER,
          approvedBySubject: approvedBy,
          approvedAt: new Date(),
        },
      });
      await tx.transaction.update({
        where: { id: transactionId, organizationId, status: 'SETTLED' },
        data: { status: 'PARTIALLY_REVERSED' },
      });
    }),
  );
  return true;
}
