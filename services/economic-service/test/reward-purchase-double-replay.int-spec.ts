import 'reflect-metadata';
import { AUDIT_EVENT_RECORDED, AUDIT_TRAIL_TOPIC } from '@rasta/contracts';
import { createSystemContext, runWithContext } from '@rasta/nest-common';
import { ECONOMIC_EVENTS } from '../src/events/events';
import type { BusinessLine, Reward, TransactionType } from '../src/generated/prisma';
import { PrismaService, type ExtendedPrismaClient } from '../src/prisma/prisma.service';
import type { OrderPurchaseFact } from '../src/provenance/source-facts.client';
import { purchasePostingFixtureProvider } from '../src/reward/purchase-posting-simulation';
import { reservePurchasePoints } from '../src/reward/purchase-reservation';
import { inspectPurchaseReservationInTransaction } from '../src/reward/purchase-reservation-evidence';
import { PurchaseReservationRepository } from '../src/reward/purchase-reservation.repository';
import {
  readOwnedPurchaseByReversal,
  readOwnedPurchaseReversal,
  readPurchaseReversalGrants,
} from '../src/reward/purchase-reversal';
import {
  PLATFORM_ORGANIZATION_ID as platformOrganizationId,
  asActor,
  id,
  ITEST_ACTOR,
  ownerDatabaseUrl,
  tenants,
  testEnv,
  wire,
} from './helpers';
import {
  createPurchaseLedger,
  insertPurchasePosting,
  insertRefundPosting,
} from './reward-purchase-posting.fixture';

const { a: buyer, b: supplier, c: foreign } = tenants();
const member = { organizationId: buyer, userId: ITEST_ACTOR };
const profile = { provinceId: 'test', modules: ['parts', 'rewards'] };
const orderId = id('ORD');
const transactionId = id('TXN');
const settlementId = id('STL');
const reversalId = id('SRV');
const ruleId = id('RWR');
const points = 15;
const gross = 9007199254740993n;
const commission = 1n;
const net = gross - commission;
const at = new Date('2026-03-01T00:00:00.000Z');
const completedAt = at.toISOString();
const amounts = {
  commissionAmountMinor: commission.toString(),
  netAmountMinor: net.toString(),
  currency: 'IRR',
} as const;
const purchase = {
  buyerOrganizationId: buyer,
  supplierOrganizationId: supplier,
  totalAmountMinor: gross.toString(),
  currency: amounts.currency,
  completedAt,
} as const;
const ownerOrder: OrderPurchaseFact = {
  ...purchase,
  id: orderId,
  placedBy: ITEST_ACTOR,
  economicTransactionId: transactionId,
  economicSettlementId: settlementId,
  status: 'COMPLETED',
  confirmedAt: completedAt,
  receiptConfirmedAt: completedAt,
  cancelledAt: null,
  openDisputeId: null,
  returnClear: true,
};
const completion = {
  eventId: id('EVT'),
  eventName: 'ORDER_COMPLETED',
  eventVersion: 1,
  producer: 'marketplace-service',
  aggregateType: 'Order',
  aggregateId: orderId,
  tenantId: buyer,
  correlationId: id('COR'),
  occurredAt: completedAt,
  actor: { type: 'USER', id: 'USR-TEST-OTHER' },
  payload: { orderId, settlementId, ...purchase, ...amounts },
};
const settlement = {
  ...completion,
  eventId: id('EVT'),
  eventName: ECONOMIC_EVENTS.SETTLEMENT_COMPLETED,
  producer: 'economic-service',
  aggregateType: 'Settlement',
  aggregateId: settlementId,
  payload: {
    settlementId,
    transactionId,
    organizationId: buyer,
    payerOrganizationId: buyer,
    payeeOrganizationId: supplier,
    journalId: id('JRN'),
    grossAmountMinor: gross.toString(),
    ...amounts,
    settledAt: completedAt,
  },
};

function caller(organizationId: string): ReturnType<typeof createSystemContext> {
  return createSystemContext({
    organizationId,
    callerService: 'economic-service',
    correlationId: completion.correlationId,
  });
}

// Shadow settlement evidence and the cutover only. Keep the migrated reward
// constraints active and roll back all writes together after the last replay.
async function seedPurchase(tx: ExtendedPrismaClient): Promise<void> {
  await createPurchaseLedger(tx);
  await tx.$executeRaw`CREATE TEMP TABLE "transaction" ON COMMIT DROP AS TABLE public."transaction" WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE settlement ON COMMIT DROP AS TABLE public.settlement WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE settlement_reversal ON COMMIT DROP AS TABLE public.settlement_reversal WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE settlement_creation_quarantine ON COMMIT DROP AS TABLE public.settlement_creation_quarantine WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE journal ON COMMIT DROP AS TABLE public.journal WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE reward_evaluation_cutover ON COMMIT DROP AS TABLE public.reward_evaluation_cutover WITH NO DATA`;
  await tx.$executeRaw`INSERT INTO pg_temp.reward_evaluation_cutover (singleton, cutover_at) VALUES (true, ${at})`;
  await seedOrderSettlement(tx, buyer, 'MARKETPLACE_ORDER', 'PARTS', {
    transactionId,
    settlementId,
    journalId: settlement.payload.journalId,
  });
  await seedRule(tx, ruleId);
}

async function seedOrderSettlement(
  tx: ExtendedPrismaClient,
  organizationId: string,
  transactionType: TransactionType,
  businessLine: BusinessLine,
  ids = { transactionId: id('TXN'), settlementId: id('STL'), journalId: id('JRN') },
): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO pg_temp."transaction" (id, organization_id, counterparty_organization_id,
      source_type, source_reference, transaction_type, business_line, status,
      gross_amount_minor, commission_amount_minor, net_amount_minor, currency, settled_at)
    VALUES (${ids.transactionId}, ${organizationId}, ${supplier}, 'ORDER', ${orderId},
      ${transactionType}::"TransactionType", ${businessLine}::"BusinessLine",
      'SETTLED', ${gross}, ${commission}, ${net}, 'IRR', ${at})
  `;
  await tx.$executeRaw`
    INSERT INTO pg_temp.settlement (id, organization_id, transaction_id,
      payer_organization_id, payee_organization_id, gross_amount_minor, commission_amount_minor,
      net_amount_minor, currency, journal_id, settled_by, settled_at)
    VALUES (${ids.settlementId}, ${organizationId}, ${ids.transactionId}, ${organizationId}, ${supplier},
      ${gross}, ${commission}, ${net}, 'IRR', ${ids.journalId}, ${ITEST_ACTOR}, ${at})
  `;
  await tx.$executeRaw`
    INSERT INTO pg_temp.journal (id, organization_id, transaction_id, journal_type, posted_by, posted_at)
    VALUES (${ids.journalId}, ${organizationId}, ${ids.transactionId}, 'SETTLEMENT', ${ITEST_ACTOR}, ${at})
  `;
  await insertPurchasePosting(tx, {
    journalId: ids.journalId,
    buyer: organizationId,
    supplier,
    gross,
    commission,
    at,
  });
}

function purchaseReservation(
  tx: ExtendedPrismaClient,
): Parameters<typeof reservePurchasePoints>[1] & { platformOrganizationId: string } {
  return {
    db: {
      transaction<T>(run: (client: ExtendedPrismaClient) => Promise<T>): Promise<T> {
        return run(tx);
      },
    },
    marketplace: {
      order: async (tenant, key) => (tenant === buyer && key === orderId ? ownerOrder : null),
    },
    profile,
    platformOrganizationId,
  };
}

async function seedRule(tx: ExtendedPrismaClient, grantRuleId: string): Promise<void> {
  await tx.rewardRule.create({
    data: {
      id: grantRuleId,
      organizationId: buyer,
      triggerEvent: completion.eventName,
      rewardType: 'POINTS',
      points,
      periodCap: 20,
      periodType: 'MONTH',
      validFrom: at,
      status: 'ACTIVE',
      createdBy: ITEST_ACTOR,
      updatedBy: ITEST_ACTOR,
      statusHistory: { create: { status: 'ACTIVE', effectiveAt: at } },
    },
  });
}

async function seedRefundJournal(tx: ExtendedPrismaClient, journalId: string): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO pg_temp.journal (id, organization_id, transaction_id, journal_type, posted_by, posted_at)
    VALUES (${journalId}, ${buyer}, ${transactionId}, 'SETTLEMENT_REVERSAL', ${ITEST_ACTOR}, ${at})
  `;
}

async function seedRefundCase(
  tx: ExtendedPrismaClient,
  journalId: string,
  refund = { reversalId, gross, commission, net, complete: true },
): Promise<void> {
  const status = refund.complete ? 'REVERSED' : 'PARTIALLY_REVERSED';
  await tx.$executeRaw`
    UPDATE pg_temp."transaction" SET status = ${status}::"TransactionStatus"
     WHERE organization_id = ${buyer} AND id = ${transactionId}
  `;
  await tx.$executeRaw`
    INSERT INTO pg_temp.settlement_reversal (id, organization_id, transaction_id, settlement_id,
      status, gross_minor, commission_minor, net_minor, journal_id)
    VALUES (${refund.reversalId}, ${buyer}, ${transactionId}, ${settlementId}, 'APPLIED',
      ${refund.gross}, ${refund.commission}, ${refund.net}, ${journalId})
  `;
  await insertRefundPosting(tx, {
    journalId,
    buyer,
    supplier,
    gross: refund.gross,
    commission: refund.commission,
    at,
  });
}

// Model a historical grant without enabling provincial issuance.
async function seedGrant(
  tx: ExtendedPrismaClient,
  sourceReference = orderId,
  grantRuleId = ruleId,
): Promise<Reward> {
  const original = await tx.reward.create({
    data: {
      ...member,
      id: id('RWD'),
      ruleId: grantRuleId,
      triggerEvent: completion.eventName,
      sourceReference,
      points,
      periodKey: '2026-03',
      occurredAt: at,
      grantedAt: at,
    },
  });
  expect(original).toMatchObject({ points, creditAmountMinor: 0n, monetised: false });
  await tx.rewardBalance.update({
    where: { organizationId_userId: member },
    data: { totalPoints: { increment: points } },
  });
  return original;
}

function offsets(tx: ExtendedPrismaClient, organizationId: string): Promise<unknown[]> {
  return tx.$queryRaw<unknown[]>`
    SELECT rule_id, reserved_points, compensation_points
      FROM reward_purchase_reservation_compensation_detail
     WHERE organization_id = ${organizationId} AND trigger_event = ${completion.eventName}
       AND source_reference = ${orderId}
  `;
}

async function writes(tx: ExtendedPrismaClient): Promise<bigint> {
  const [row] = await tx.$queryRaw<{ count: bigint }[]>`
    SELECT COALESCE(sum(n_tup_ins + n_tup_upd + n_tup_del), 0)::bigint AS count
    FROM pg_stat_xact_user_tables
  `;
  return row!.count;
}

describe('Fully compensated parts purchase redelivery (PostgreSQL)', () => {
  const service = new PrismaService(ownerDatabaseUrl());
  afterAll(async () => service.stop());

  // Keep service reads on the transaction that owns the temporary settlement evidence.
  function rewardsInTransaction(tx: ExtendedPrismaClient): ReturnType<typeof wire>['rewards'] {
    const scoped = new Proxy(service, {
      get(target, key, receiver): unknown {
        if (key !== 'client') return Reflect.get(target, key, receiver);
        return {
          $queryRaw: tx.$queryRaw.bind(tx),
          $transaction: (
            read: (client: typeof tx) => Promise<unknown>,
            options: { isolationLevel: string },
          ) => {
            expect(options.isolationLevel).toBe('RepeatableRead');
            return read(tx);
          },
        };
      },
    });
    return wire(scoped, {
      ...testEnv(profile.modules),
      MARKETPLACE_SERVICE_URL: 'http://127.0.0.1:9',
      ECONOMIC_PURCHASE_REWARD_MODE: 'POINTS',
    }).rewards;
  }

  // The settlement can already be reversed before rewards have been offset.
  // The offset takes a read-committed guard (FU-268). Run the same lookups on
  // both sides of that transition, keeping all temporary evidence local.
  async function replayMixedLookup(
    isolationLevel: 'ReadCommitted' | 'RepeatableRead',
  ): Promise<void> {
    const rollback = new Error('rollback mixed purchase lookup');
    await expect(
      runWithContext(caller(buyer), () =>
        service.client.$transaction(
          async (client) => {
            const tx = client as ExtendedPrismaClient;
            await seedPurchase(tx);
            await tx.rewardBalance.create({ data: member });
            const rewards = rewardsInTransaction(tx);
            const reservations = new PurchaseReservationRepository(tx);
            const reserve = async (
              sourceReference: string,
              owner: typeof member,
              amount: number,
            ): Promise<void> => {
              const source = {
                organizationId: owner.organizationId,
                triggerEvent: 'ORDER_COMPLETED' as const,
                sourceReference,
              };
              const details = amount ? [{ ruleId, points: amount, periodKey: '2026-03' }] : [];
              await expect(
                runWithContext(caller(owner.organizationId), () =>
                  reservations.insert([source, owner.userId, at], id('EVT'), details),
                ),
              ).resolves.toBe(true);
            };
            const actor = { ...member, subject: 'fixture-subject' };
            // Capture the public key while each purchase is the only unposted one.
            const pendingKey = async (): Promise<{
              evaluatedAt: string;
              evaluationRef: string;
            }> => {
              const history = await asActor(actor, () =>
                rewards.myRewards(1, undefined, 'ORDER_COMPLETED'),
              );
              const pending = history.outstandingPurchases?.[0];
              if (!pending?.evaluationRef) throw new Error('Expected pending purchase reference');
              return { evaluatedAt: pending.evaluatedAt, evaluationRef: pending.evaluationRef };
            };
            await reserve(orderId, member, points);
            const reversedKey = await pendingKey();
            const reversed = await seedGrant(tx);
            const journalId = id('JRN');
            await seedRefundJournal(tx, journalId);
            await seedRefundCase(tx, journalId);
            if (isolationLevel === 'ReadCommitted') {
              await expect(
                rewards.reconcilePurchaseReversalInTransaction(tx, {
                  organizationId: buyer,
                  reversalId,
                }),
              ).resolves.toBe('COMPENSATED');
            }

            const postedId = id('ORD');
            const reservedId = id('ORD');
            const foreignId = id('ORD');
            const peerId = id('ORD');
            const stranger = { ...member, organizationId: foreign };
            const peer = { ...member, userId: 'USR-TEST-OTHER' };
            const remainder = 5;
            await reserve(postedId, member, points);
            const postedKey = await pendingKey();
            const posted = await seedGrant(tx, postedId);
            await reserve(reservedId, member, remainder);
            const reservedKey = await pendingKey();
            const expectedBalance = isolationLevel === 'ReadCommitted' ? points : 2 * points;
            await reserve(foreignId, stranger, 0);
            await reserve(peerId, peer, 0);
            const orderIds = [reservedId, foreignId, orderId, peerId, postedId];
            const read = (owner: typeof member, includePoints = false) =>
              asActor({ ...owner, subject: 'fixture-subject' }, () =>
                rewards.lookupPurchases(orderIds, includePoints),
              );
            const miss = { grantId: null };
            const noRule = { ...miss, evaluation: 'NO_RULE' };
            const evaluations = [
              postedKey,
              { ...reservedKey, evaluationRef: '0'.repeat(64) },
              reversedKey,
              { ...postedKey, evaluatedAt: '2000-01-01T00:00:00.000Z' },
              reservedKey,
            ];
            const readEvaluations = (owner: typeof member, includePoints: boolean) =>
              asActor({ ...owner, subject: 'fixture-subject' }, () =>
                rewards.lookupPurchases(evaluations, includePoints),
              );
            const before = await writes(tx);
            const balance = () =>
              tx.rewardBalance.findUnique({ where: { organizationId_userId: member } });
            const saved = await balance();
            expect(saved).toMatchObject({ totalPoints: expectedBalance });
            const recover = () =>
              asActor(actor, () => rewards.myPurchaseDetails([posted.id, reversed.id], true));
            const batch = await recover();
            const detail = {
              ...member,
              totalPoints: expectedBalance,
              grossPoints: points,
              outstandingPoints: 0,
            };
            const applied = { status: 'APPLIED', hasPendingCase: false };
            expect(batch).toMatchObject({
              ...member,
              items: [
                {
                  grantId: posted.id,
                  detail: { ...detail, grants: [{ id: posted.id, reservedPoints: points }] },
                },
                {
                  grantId: reversed.id,
                  detail: {
                    ...detail,
                    reversal: applied,
                    grants: [{ id: reversed.id, reservedPoints: points }],
                  },
                },
              ],
            });
            expect(batch.items[0]!.detail).not.toHaveProperty('reversal');
            expect(await recover()).toStrictEqual(batch);
            const byGrant = batch.items[1]!.detail;
            const byReversal = await asActor(actor, () =>
              rewards.myPurchaseReversalDetails([reversalId], true),
            );
            expect(byReversal).toStrictEqual({
              ...member,
              items: [
                {
                  grantId: reversed.id,
                  detail: {
                    ...byGrant,
                    grants: byGrant.grants.map((grant) => ({
                      ...grant,
                      compensationPoints: isolationLevel === 'ReadCommitted' ? -points : null,
                    })),
                  },
                },
              ],
            });
            expect(await balance()).toStrictEqual(saved);
            for (const includePoints of [false, true, true]) {
              const byOrder = await read(member, includePoints);
              expect(byOrder).toStrictEqual({
                ...member,
                items: [
                  {
                    ...miss,
                    evaluation: 'EVALUATED',
                    outstandingRuleCount: 1,
                    ...(includePoints && { outstandingPoints: remainder }),
                  },
                  miss,
                  {
                    grantId: reversed.id,
                    reversal: { status: 'APPLIED', hasPendingCase: false },
                  },
                  miss,
                  { grantId: posted.id },
                ],
              });
              const [unpostedItem, , reversedItem, , postedItem] = byOrder.items;
              expect(await readEvaluations(member, includePoints)).toStrictEqual({
                ...member,
                items: [postedItem, miss, reversedItem, miss, unpostedItem],
              });
            }
            for (const other of [stranger, peer]) {
              expect(await readEvaluations(other, true)).toStrictEqual({
                ...other,
                items: evaluations.map(() => miss),
              });
            }
            await expect(
              asActor(actor, () =>
                rewards.lookupPurchases([postedKey, { ...reservedKey, evaluationRef: 'invalid' }]),
              ),
            ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
            expect(await read(stranger, true)).toStrictEqual({
              ...stranger,
              items: [miss, noRule, miss, miss, miss],
            });
            expect(await read(peer, true)).toStrictEqual({
              ...peer,
              items: [miss, miss, miss, noRule, miss],
            });
            expect(await writes(tx)).toBe(before);
            expect(await balance()).toStrictEqual(saved);
            throw rollback;
          },
          { isolationLevel },
        ),
      ),
    ).rejects.toBe(rollback);
  }

  it('replays a mixed order lookup before compensation in a repeatable snapshot', () =>
    replayMixedLookup('RepeatableRead'));

  it('replays a mixed order lookup on owned durable grants and evaluations without writes', () =>
    replayMixedLookup('ReadCommitted'));

  it('recovers sibling grants through each applied refund before and after the recorded offset, without writes', async () => {
    const rollback = new Error('rollback reversal detail fixture');
    await expect(
      runWithContext(caller(buyer), () =>
        service.transaction(async (tx) => {
          await seedPurchase(tx);
          await tx.rewardBalance.create({ data: member });
          const secondRule = id('RWR');
          await seedRule(tx, secondRule);
          const source = {
            organizationId: buyer,
            triggerEvent: 'ORDER_COMPLETED' as const,
            sourceReference: orderId,
          };
          const rules = [ruleId, secondRule].sort();
          await expect(
            new PurchaseReservationRepository(tx).insert(
              [source, member.userId, at],
              completion.eventId,
              rules.map((ruleId) => ({ ruleId, points, periodKey: '2026-03' })),
            ),
          ).resolves.toBe(true);
          const grants = [await seedGrant(tx), await seedGrant(tx, orderId, secondRule)];
          // Both were posted at the same instant, so grant id breaks the tie.
          const ids = grants
            .map((grant) => grant.id)
            .sort()
            .reverse();
          const lastId = id('SRV');
          const unknownId = id('SRV');
          const rewards = rewardsInTransaction(tx);
          const read = (scope: typeof member) =>
            asActor({ ...scope, subject: 'fixture-subject' }, () =>
              rewards.myPurchaseReversalDetails([lastId, unknownId, reversalId], true),
            );
          const miss = { grantId: null };
          const check = async (complete: boolean, compensated: boolean): Promise<void> => {
            const before = await writes(tx);
            const item = {
              grantId: ids[0],
              detail: {
                ...member,
                reversal: {
                  status: complete ? 'APPLIED' : 'PARTIALLY_APPLIED',
                  hasPendingCase: false,
                },
                totalPoints: compensated ? 0 : points * ids.length,
                grossPoints: points * ids.length,
                outstandingRuleCount: 0,
                outstandingPoints: 0,
                reservationShortfallPoints: 0,
                reservationExcessPoints: 0,
                grants: ids.map((id) => ({
                  ...member,
                  id,
                  points,
                  triggerEvent: completion.eventName,
                  grantedAt: completedAt,
                  matchesEvaluation: true,
                  matchesReservationPoints: true,
                  reservedPoints: points,
                  compensationPoints: compensated ? -points : null,
                })),
              },
            };
            const expected = { ...member, items: [complete ? item : miss, miss, item] };
            expect(await read(member)).toStrictEqual(expected);
            expect(await read(member)).toStrictEqual(expected);
            for (const peer of [
              { ...member, userId: 'USR-TEST-OTHER' },
              { ...member, organizationId: foreign },
            ]) {
              expect(await read(peer)).toStrictEqual({ ...peer, items: [miss, miss, miss] });
            }
            expect(await writes(tx)).toBe(before);
          };
          const firstJournal = id('JRN');
          const firstGross = gross / 2n;
          await seedRefundJournal(tx, firstJournal);
          await seedRefundCase(tx, firstJournal, {
            reversalId,
            gross: firstGross,
            commission: 0n,
            net: firstGross,
            complete: false,
          });
          await check(false, false);
          const lastJournal = id('JRN');
          await seedRefundJournal(tx, lastJournal);
          await seedRefundCase(tx, lastJournal, {
            reversalId: lastId,
            gross: gross - firstGross,
            commission,
            net: net - firstGross,
            complete: true,
          });
          await check(true, false);
          const reconcile = (caseId: string) =>
            rewards.reconcilePurchaseReversalInTransaction(tx, {
              organizationId: buyer,
              reversalId: caseId,
            });
          await expect(reconcile(lastId)).resolves.toBe('COMPENSATED');
          await expect(reconcile(reversalId)).resolves.toBe('ALREADY_COMPENSATED');
          await check(true, true);
          throw rollback;
        }),
      ),
    ).rejects.toBe(rollback);
  });

  it.each([
    'missing reservation',
    'missing journal',
    'ambiguous settlement',
    'orphan offset',
    'delayed posting',
  ])('looks up a refund before the first grant without writes – %s', async (scenario) => {
    const rollback = new Error('rollback pre-grant refund fixture');
    await expect(
      runWithContext(caller(buyer), () =>
        service.transaction(async (tx) => {
          await seedPurchase(tx);
          await tx.rewardBalance.create({ data: member });
          await tx.rewardSourceEvaluation.create({
            data: {
              organizationId: buyer,
              subjectUserId: member.userId,
              triggerEvent: completion.eventName,
              sourceReference: orderId,
              origin: 'EVENT',
              eventId: completion.eventId,
              outcome: 'EVALUATED',
              ruleIds: [ruleId],
              occurredAt: at,
              evaluatedAt: at,
            },
          });
          if (scenario !== 'missing reservation') {
            await tx.$executeRaw`
              INSERT INTO reward_purchase_reservation_detail
                (organization_id, trigger_event, source_reference, rule_id, points, period_key)
              VALUES (${buyer}, ${completion.eventName}, ${orderId}, ${ruleId}, ${points}, '2026-03')
            `;
          }
          const rewards = rewardsInTransaction(tx);
          const owner = { ...member, subject: 'fixture-subject' };
          const history = await asActor(owner, () =>
            rewards.myRewards(1, undefined, 'ORDER_COMPLETED'),
          );
          const pending = history.outstandingPurchases?.[0];
          if (!pending?.evaluationRef) throw new Error('Expected pending purchase reference');
          const reference = {
            evaluatedAt: pending.evaluatedAt,
            evaluationRef: pending.evaluationRef,
          };
          const evaluated = {
            ...member,
            grantId: null,
            evaluation: 'EVALUATED',
            outstandingRuleCount: 1,
            ...(scenario !== 'missing reservation' && { outstandingPoints: points }),
          };
          const reversal = { status: 'APPLIED', hasPendingCase: false };
          const miss = { ...member, grantId: null };
          const lookup = async (
            expected: object,
            byReversal: object = miss,
            detail: object = { grantId: null },
          ): Promise<void> => {
            const before = await writes(tx);
            const peers = [
              { ...member, userId: 'USR-TEST-OTHER' },
              { ...member, organizationId: foreign },
            ];
            for (const input of [orderId, reference]) {
              for (let attempt = 0; attempt < 2; attempt++) {
                expect(await asActor(owner, () => rewards.lookupPurchase(input, true))).toEqual(
                  expected,
                );
              }
              for (const peer of peers) {
                expect(
                  await asActor({ ...peer, subject: 'fixture-peer' }, () =>
                    rewards.lookupPurchase(input, true),
                  ),
                ).toEqual({
                  ...peer,
                  grantId: null,
                });
              }
            }
            expect(
              await asActor(owner, () => rewards.lookupPurchaseReversal(reversalId, true)),
            ).toStrictEqual(byReversal);
            expect(
              await asActor(owner, () => rewards.myPurchaseReversalDetails([reversalId])),
            ).toStrictEqual({ ...member, items: [detail] });
            for (const peer of peers) {
              expect(
                await asActor({ ...peer, subject: 'fixture-peer' }, () =>
                  rewards.lookupPurchaseReversal(reversalId, true),
                ),
              ).toStrictEqual({ ...peer, grantId: null });
              expect(
                await asActor({ ...peer, subject: 'fixture-peer' }, () =>
                  rewards.myPurchaseReversalDetails([reversalId]),
                ),
              ).toStrictEqual({ ...peer, items: [{ grantId: null }] });
            }
            expect(await writes(tx)).toBe(before);
          };
          await lookup(evaluated);
          const journalId = id('JRN');
          await seedRefundCase(tx, journalId);
          if (scenario !== 'missing journal') await seedRefundJournal(tx, journalId);
          if (scenario === 'orphan offset') {
            await tx.$executeRaw`
              INSERT INTO reward_purchase_reservation_compensation_detail
                (organization_id, trigger_event, source_reference, rule_id, reserved_points, compensation_points)
              VALUES (${buyer}, ${completion.eventName}, ${orderId}, ${ruleId}, ${points}, ${-points})
            `;
          }
          if (scenario === 'ambiguous settlement') {
            // A second settlement must block attribution even if its amounts do not match.
            await tx.$executeRaw`
              INSERT INTO pg_temp.settlement (id, organization_id, transaction_id,
                payer_organization_id, payee_organization_id, gross_amount_minor,
                commission_amount_minor, net_amount_minor, currency)
              VALUES (${id('STL')}, ${buyer}, ${transactionId}, ${buyer}, ${supplier},
                ${gross + 1n}, ${commission}, ${net + 1n}, 'IRR')
            `;
          }
          if (scenario !== 'delayed posting') {
            await lookup(evaluated);
            if (scenario === 'missing journal' || scenario === 'ambiguous settlement') {
              // Posting cannot turn an unverified refund into proof of ownership.
              await seedGrant(tx);
              const before = await writes(tx);
              expect(
                await asActor(owner, () => rewards.myPurchaseReversalDetails([reversalId], true)),
              ).toStrictEqual({ ...member, items: [{ grantId: null }] });
              expect(await writes(tx)).toBe(before);
            }
            throw rollback;
          }
          const reserved = { ...member, grantId: null, evaluation: 'EVALUATED', reversal };
          await lookup({ ...evaluated, reversal }, reserved);
          const reconcile = () =>
            rewards.reconcilePurchaseReversalInTransaction(tx, {
              organizationId: buyer,
              reversalId,
            });
          const beforeDelivery = await writes(tx);
          for (let attempt = 0; attempt < 2; attempt++) {
            await expect(reconcile()).resolves.toBe('NO_GRANTS');
            expect(
              await asActor(owner, () => rewards.lookupPurchaseReversal(reversalId)),
            ).toStrictEqual(miss);
            expect(
              await asActor(owner, () => rewards.lookupPurchaseReversal(reversalId, true)),
            ).toStrictEqual(reserved);
          }
          expect(await writes(tx)).toBe(beforeDelivery);
          expect(
            await tx.reward.count({ where: { organizationId: buyer, sourceReference: orderId } }),
          ).toBe(0);
          expect(
            await tx.$queryRaw`
            SELECT rule_id FROM reward_purchase_reservation_compensation_detail
            WHERE organization_id = ${buyer} AND trigger_event = ${completion.eventName}
              AND source_reference = ${orderId}
          `,
          ).toEqual([]);
          expect(
            await tx.rewardBalance.findUnique({ where: { organizationId_userId: member } }),
          ).toMatchObject({ totalPoints: 0, lifetimeCreditMinor: 0n });
          const grant = await seedGrant(tx);
          await expect(reconcile()).resolves.toBe('COMPENSATED');
          await expect(reconcile()).resolves.toBe('ALREADY_COMPENSATED');
          const posted = { ...member, grantId: grant.id, reversal };
          await lookup(
            posted,
            {
              ...posted,
              grants: [{ grantId: grant.id, points, compensationPoints: -points }],
            },
            {
              grantId: grant.id,
              detail: {
                ...member,
                reversal,
                totalPoints: 0,
                grossPoints: points,
                outstandingRuleCount: 0,
                grants: [
                  {
                    ...member,
                    id: grant.id,
                    points,
                    compensationPoints: -points,
                    triggerEvent: completion.eventName,
                    grantedAt: completedAt,
                    matchesEvaluation: true,
                    matchesReservationPoints: true,
                  },
                ],
              },
            },
          );
          const before = await writes(tx);
          for (let attempt = 0; attempt < 2; attempt++) {
            expect(await asActor(owner, () => readOwnedPurchaseByReversal(tx, reversalId))).toEqual(
              {
                grantId: grant.id,
                reversal,
                grants: [{ grantId: grant.id, points, compensationPoints: -points }],
              },
            );
          }
          expect(await writes(tx)).toBe(before);
          expect(await tx.reward.findMany({ where: member })).toEqual([grant]);
          expect(
            await tx.rewardBalance.findUnique({ where: { organizationId_userId: member } }),
          ).toMatchObject({ totalPoints: 0, lifetimeCreditMinor: 0n });
          throw rollback;
        }),
      ),
    ).rejects.toBe(rollback);
  });

  it.each([
    ['PROCUREMENT_ORDER', 'PARTS'],
    ['MARKETPLACE_ORDER', 'PROCUREMENT'],
    ['MARKETPLACE_ORDER', 'PARTS'],
  ] as const)(
    'refuses compensation when a second %s/%s settlement appears after the grant',
    async (transactionType, businessLine) => {
      const rollback = new Error('rollback ambiguous order fixture');
      await expect(
        runWithContext(caller(buyer), () =>
          service.transaction(async (tx) => {
            await seedPurchase(tx);
            await expect(
              reservePurchasePoints(completion, purchaseReservation(tx), at),
            ).resolves.toMatchObject({
              eligible: true,
              userId: member.userId,
              candidates: [{ ruleId, points, periodKey: '2026-03' }],
            });
            const original = await seedGrant(tx);
            const journalId = id('JRN');
            await seedRefundJournal(tx, journalId);
            await seedRefundCase(tx, journalId);
            const owner = { ...member, subject: 'fixture-subject' };
            const byCase = () => asActor(owner, () => readOwnedPurchaseByReversal(tx, reversalId));
            const byGrant = () =>
              asActor(owner, () => readOwnedPurchaseReversal(tx, original.id, orderId));
            await expect(byCase()).resolves.toMatchObject({ grantId: original.id });
            await expect(byGrant()).resolves.toEqual({ status: 'APPLIED', hasPendingCase: false });

            await seedOrderSettlement(tx, buyer, transactionType, businessLine);
            const before = await writes(tx);
            await expect(byCase()).resolves.toBeNull();
            await expect(byGrant()).resolves.toBeNull();
            await expect(readPurchaseReversalGrants(tx, buyer, orderId)).resolves.toBeNull();
            // A pinned settlement can be inspected, but cannot establish sole ownership of the grant.
            await expect(
              readPurchaseReversalGrants(tx, buyer, orderId, settlementId),
            ).resolves.toMatchObject({
              status: 'APPLIED',
              grants: [{ id: original.id, points }],
            });
            const rewards = rewardsInTransaction(tx);
            const reconcile = () =>
              rewards.reconcilePurchaseReversalInTransaction(tx, {
                organizationId: buyer,
                reversalId,
              });
            await expect(reconcile()).resolves.toBe('SOURCE_UNCONFIRMED');
            await expect(reconcile()).resolves.toBe('SOURCE_UNCONFIRMED');
            expect(await writes(tx)).toBe(before);
            expect(await offsets(tx, buyer)).toEqual([]);
            expect(
              await tx.rewardBalance.findMany({ where: { organizationId: buyer } }),
            ).toMatchObject([{ ...member, totalPoints: points, lifetimeCreditMinor: 0n }]);
            throw rollback;
          }),
        ),
      ).rejects.toBe(rollback);
    },
  );

  it('keeps one grant and one offset across interleaved order, settlement and refund replays', async () => {
    const { rewards } = wire(service, {
      ...testEnv(profile.modules),
      MARKETPLACE_SERVICE_URL: 'http://127.0.0.1:9',
      ECONOMIC_PURCHASE_REWARD_MODE: 'POINTS',
    });
    expect(rewards.grantsEnabled).toBe(false);
    expect(rewards.purchasePostingAvailable).toBe(false);
    const rollback = new Error('rollback double replay fixture');
    await runWithContext(caller(buyer), () =>
      service.transaction(async (tx) => {
        await seedPurchase(tx);
        // The same order reference in another tenant must not block a unique local reversal.
        await seedOrderSettlement(tx, foreign, 'MARKETPLACE_ORDER', 'PARTS');
        const reservation = purchaseReservation(tx);
        const order = jest.spyOn(reservation.marketplace, 'order');
        const inspect = () =>
          inspectPurchaseReservationInTransaction(tx, completion, ruleId, reservation, at);
        await expect(reservePurchasePoints(completion, reservation, at)).resolves.toMatchObject({
          eligible: true,
          userId: member.userId,
          candidates: [{ ruleId, points, periodKey: '2026-03' }],
        });
        await expect(inspect()).resolves.toMatchObject({
          status: 'RESERVATION_VERIFIED',
          eventId: completion.eventId,
          ruleId,
          points,
        });
        expect(await tx.reward.count({ where: { organizationId: buyer } })).toBe(0);
        const evaluations = () =>
          tx.rewardSourceEvaluation.findMany({
            where: { organizationId: buyer },
          });
        const frozen = await evaluations();
        expect(frozen).toMatchObject([
          {
            eventId: completion.eventId,
            sourceReference: orderId,
            ruleIds: [ruleId],
            outcome: 'EVALUATED',
          },
        ]);

        const original = await seedGrant(tx);
        await expect(inspect()).resolves.toBe('ALREADY_GRANTED');
        const refund = (organizationId: string) =>
          rewards.reconcilePurchaseReversalInTransaction(tx, { organizationId, reversalId });
        await expect(refund(buyer)).resolves.toBe('SOURCE_UNCONFIRMED');
        const journalId = id('JRN');
        await seedRefundJournal(tx, journalId);
        await seedRefundCase(tx, journalId);
        await expect(inspect()).resolves.toBe('SOURCE_UNCONFIRMED');
        const moneyRows = (organizationId: string) => {
          const where = { organizationId };
          return Promise.all([
            tx.wallet.count({ where }),
            tx.journal.count({ where }),
            tx.ledgerEntry.count({ where }),
          ]);
        };
        const moneyBefore = await moneyRows(buyer);
        await expect(refund(buyer)).resolves.toBe('COMPENSATED');
        const messages = () =>
          tx.outboxMessage.findMany({
            where: { organizationId: buyer },
            orderBy: { id: 'asc' },
            select: { id: true, topic: true, eventName: true, payload: true },
          });
        const outbox = await messages();
        // A configured base level can also be reached at zero points.
        expect(
          outbox.filter((row) => row.eventName !== ECONOMIC_EVENTS.REWARD_LEVEL_CHANGED),
        ).toMatchObject([
          {
            topic: AUDIT_TRAIL_TOPIC,
            eventName: AUDIT_EVENT_RECORDED,
            payload: {
              tenantId: buyer,
              payload: {
                action: 'reward.purchase.compensate',
                resourceId: reversalId,
                changes: expect.arrayContaining([{ field: 'totalPoints', from: points, to: 0 }]),
              },
            },
          },
        ]);

        const ownedPurchase = (organizationId: string) =>
          asActor({ ...member, organizationId, subject: 'fixture-subject' }, () =>
            readOwnedPurchaseByReversal(tx, reversalId),
          );
        async function expectCompensated(): Promise<void> {
          const where = { organizationId: buyer };
          expect(await evaluations()).toEqual(frozen);
          expect(await tx.reward.findMany({ where })).toEqual([original]);
          expect(await offsets(tx, buyer)).toEqual([
            { rule_id: ruleId, reserved_points: points, compensation_points: -points },
          ]);
          expect(await tx.rewardBalance.findMany({ where })).toMatchObject([
            { ...member, totalPoints: 0, lifetimeCreditMinor: 0n },
          ]);
          await expect(ownedPurchase(buyer)).resolves.toEqual({
            grantId: original.id,
            reversal: { status: 'APPLIED', hasPendingCase: false },
            grants: [{ grantId: original.id, points, compensationPoints: -points }],
          });
          expect(await messages()).toEqual(outbox);
          expect(await moneyRows(buyer)).toEqual(moneyBefore);
        }
        await expectCompensated();

        // Start with an empty delivery cache so a stale settlement has to
        // revalidate the order against the same reversed PostgreSQL evidence.
        const readFrozen = jest.fn(async () => null);
        const worker = await purchasePostingFixtureProvider(() => ({
          reservation,
          reversalDb: { $queryRaw: tx.$queryRaw.bind(tx), platformOrganizationId },
          resolveSettlement: async (tenant, key) =>
            tenant === buyer && key === settlementId
              ? {
                  ...member,
                  orderId,
                  settlementId,
                  journalId: settlement.payload.journalId,
                  settledAt: completedAt,
                }
              : null,
          readDelivery: async () => ({ event: completion, asOf: at }),
          readFrozen,
          readReversal: () => null,
        })).useFactory();
        async function lateOrder(eventId: string): Promise<void> {
          order.mockClear();
          await expect(
            reservePurchasePoints({ ...completion, eventId }, reservation, at),
          ).resolves.toEqual({ eligible: false, reason: 'SOURCE_UNCONFIRMED' });
          expect(order).toHaveBeenCalledWith(buyer, orderId);
          await expectCompensated();
        }
        async function lateSettlement(eventId: string): Promise<void> {
          order.mockClear();
          await expect(worker.deliver({ ...settlement, eventId })).resolves.toBeNull();
          expect(order).toHaveBeenCalledWith(buyer, orderId);
          expect(readFrozen).not.toHaveBeenCalled();
          await expectCompensated();
        }
        async function lateRefund(): Promise<void> {
          await expect(refund(buyer)).resolves.toBe('ALREADY_COMPENSATED');
          await expectCompensated();
        }
        await lateOrder(completion.eventId);
        await lateSettlement(settlement.eventId);
        await lateRefund();
        await lateSettlement(id('EVT'));
        await lateRefund();
        await lateOrder(id('EVT'));

        await expect(ownedPurchase(foreign)).resolves.toBeNull();
        await runWithContext(caller(foreign), async () => {
          order.mockClear();
          await expect(refund(foreign)).resolves.toBe('SOURCE_UNCONFIRMED');
          await expect(refund(buyer)).resolves.toBe('SOURCE_UNCONFIRMED');
          await expect(worker.deliver(settlement)).resolves.toBeNull();
          await expect(reservePurchasePoints(completion, reservation, at)).resolves.toEqual({
            eligible: false,
            reason: 'SOURCE_UNCONFIRMED',
          });
          expect(order).not.toHaveBeenCalled();
          const where = { organizationId: foreign };
          expect(await offsets(tx, foreign)).toEqual([]);
          expect(await tx.rewardSourceEvaluation.count({ where })).toBe(0);
          expect(await tx.reward.count({ where })).toBe(0);
          expect(await tx.rewardBalance.count({ where })).toBe(0);
          expect(await tx.outboxMessage.count({ where })).toBe(0);
          expect(await moneyRows(foreign)).toEqual([0, 0, 0]);
        });
        await expectCompensated();
        throw rollback;
      }),
    ).catch((error: unknown) => {
      if (error !== rollback) throw error;
    });
  });
});
