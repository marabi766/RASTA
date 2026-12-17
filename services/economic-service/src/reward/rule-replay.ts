import { isDeepStrictEqual } from 'node:util';
import { RastaError, getContext, getOrganizationId, runUnscoped } from '@rasta/nest-common';
import { z } from 'zod';
import { ECONOMIC_EVENTS, rewardRuleChangedPayload } from '../events/events';
import { Prisma } from '../generated/prisma';
import type { PrismaService } from '../prisma/prisma.service';
import { canonicalForm, canonicalText } from '../shared/canonical';
import { hashRequestBody, requestActor, targeted } from '../shared/idempotency';
import { toRewardRuleView } from '../shared/views';
import type {
  CreateParticipationRuleDto,
  CreateRecognitionRuleDto,
  ParticipationRuleApiView,
  RecognitionRuleApiView,
  RewardRuleApiView,
  UpdateRewardRuleDto,
  legacyCreateRewardRuleSchema,
} from './dto';
import { REWARD_FINGERPRINT_VERSION } from './dto';
import { toParticipationRuleApiView } from './participation-views';
import { toRecognitionRuleApiView } from './recognition-views';

import { RULE_ENDPOINT, rewardRuleCause } from './rule-reservation';
type RewardRequest = z.infer<typeof legacyCreateRewardRuleSchema>;

function requireMatch(matches: unknown): asserts matches {
  if (!matches) throw RastaError.idempotencyKeyReused();
}

// Return only a new API view. No field, even a nested one, is copied from the receipt.
function verified<T extends object>(stored: unknown, view: T): T {
  requireMatch(stored && typeof stored === 'object' && !Array.isArray(stored));
  for (const [field, value] of Object.entries(view)) {
    requireMatch(
      Object.hasOwn(stored, field) && isDeepStrictEqual(Reflect.get(stored, field), value),
    );
  }
  return view;
}

export function ruleReplay<T>(read: (stored: unknown) => Promise<T>): {
  mayReplay: (stored: unknown) => Promise<void>;
  stored: () => T;
} {
  let projection: T | undefined;
  return {
    mayReplay: async (stored) => {
      // The store handles recorded refusals itself.
      if (stored !== undefined) projection = await read(stored);
    },
    stored: () => {
      requireMatch(projection);
      return projection;
    },
  };
}

export class RuleReplay {
  constructor(private readonly prisma: PrismaService) {}

  private async receipt(endpoint: string, key: string, stored: unknown) {
    const organizationId = getOrganizationId();
    const receipt = await this.prisma.client.idempotencyKey.findUnique({
      where: { organizationId_endpoint_key: { organizationId, endpoint, key } },
    });
    requireMatch(
      receipt &&
        receipt.organizationId === organizationId &&
        receipt.endpoint === endpoint &&
        receipt.key === key &&
        receipt.expiresAt > new Date() &&
        receipt.state === 'COMPLETED' &&
        receipt.responseStatus === (endpoint === RULE_ENDPOINT.updateReward ? 200 : 201) &&
        receipt.actorHash === hashRequestBody(requestActor()) &&
        isDeepStrictEqual(receipt.responseBody, stored),
    );
    return receipt;
  }

  async recognition(
    key: string,
    dto: CreateRecognitionRuleDto,
    stored: unknown,
  ): Promise<RecognitionRuleApiView> {
    const receipt = await this.receipt(RULE_ENDPOINT.recognition, key, stored);
    const version = dto.expectedCurrentVersion + 1;
    const row = await this.prisma.client.recognitionRule.findUnique({ where: { version } });
    requireMatch(
      row &&
        row.createdBy === getContext().userId &&
        row.createdAt >= receipt.createdAt &&
        row.createdAt < receipt.expiresAt &&
        row.version === version,
    );
    const view = toRecognitionRuleApiView(row);
    // The fingerprint covers the as-executed spelling, even when the retry
    // uses equivalent line endings. Recover that spelling from the immutable version.
    requireMatch(view.levels.every((level, index) => level.rank === index + 1));
    requireMatch(
      receipt.requestHash ===
        hashRequestBody({
          expectedCurrentVersion: version - 1,
          basis: view.basis,
          levels: view.levels.map(({ name, threshold }) => ({ name, threshold })),
          badges: view.badges,
          label: view.label ?? undefined,
        }),
    );
    return verified(stored, view);
  }

  async participation(
    key: string,
    dto: CreateParticipationRuleDto,
    stored: unknown,
  ): Promise<ParticipationRuleApiView> {
    const receipt = await this.receipt(RULE_ENDPOINT.participation, key, stored);
    const version = dto.expectedCurrentVersion + 1;
    const row = await this.prisma.client.participationRule.findUnique({ where: { version } });
    requireMatch(
      row &&
        row.createdBy === getContext().userId &&
        row.createdAt >= receipt.createdAt &&
        row.createdAt < receipt.expiresAt &&
        row.version === version,
    );
    const view = toParticipationRuleApiView(row);
    requireMatch(
      receipt.requestHash ===
        hashRequestBody({
          expectedCurrentVersion: version - 1,
          windowDays: view.windowDays,
          contributions: view.contributions.map(({ triggerEvent, weight, maxPerWindow }) => ({
            triggerEvent,
            weight,
            maxPerWindow: maxPerWindow ?? undefined,
          })),
          label: view.label ?? undefined,
        }),
    );
    return verified(stored, view);
  }

  async updateReward(
    key: string,
    id: string,
    dto: UpdateRewardRuleDto,
    stored: unknown,
  ): Promise<RewardRuleApiView> {
    const receipt = await this.receipt(RULE_ENDPOINT.updateReward, key, stored);
    const actor = getContext().userId;
    const organizationId = getOrganizationId();
    const request = targeted(id, dto);
    requireMatch(
      actor && receipt.canonicalHash === hashRequestBody(canonicalForm(request) ?? request),
    );
    const cause = rewardRuleCause(receipt);
    const row = await runUnscoped('only a currently visible tenant or platform rule', () =>
      this.prisma.client.rewardRule.findFirst({
        where: { id, OR: [{ organizationId }, { organizationId: null }] },
      }),
    );
    requireMatch(
      row &&
        row.id === id &&
        (row.organizationId === null || row.organizationId === organizationId),
    );

    // An intervening PATCH may have replaced every editable field. Only this
    // reservation's unique update event can recover the original snapshot.
    const eventName = ECONOMIC_EVENTS.REWARD_RULE_CHANGED;
    const events = await this.prisma.client.outboxMessage.findMany({
      where: {
        organizationId,
        eventName,
        aggregateId: id,
        createdAt: { gte: receipt.createdAt, lt: receipt.expiresAt },
        payload: { path: ['causationId'], equals: cause },
      },
      select: { payload: true, aggregateId: true },
      take: 2,
    });
    const [event] = events;
    requireMatch(events.length === 1 && event?.aggregateId === id);
    const envelope = z
      .object({
        tenantId: z.literal(organizationId),
        aggregateId: z.literal(id),
        eventName: z.literal(eventName),
        causationId: z.literal(cause),
        payload: rewardRuleChangedPayload,
      })
      .safeParse(event.payload);
    requireMatch(envelope.success);
    const { ruleId, change, changedBy, changedAt, before, after } = envelope.data.payload;
    requireMatch(
      ruleId === id &&
        change === 'UPDATED' &&
        changedBy === actor &&
        before &&
        z.iso.datetime().safeParse(changedAt).success,
    );
    const applied = {
      ...before,
      ...dto,
      ...(typeof dto.validTo === 'string' ? { validTo: new Date(dto.validTo).toISOString() } : {}),
    };
    requireMatch(
      isDeepStrictEqual(
        { ...applied, label: canonicalText(applied.label) },
        { ...after, label: canonicalText(after.label) },
      ),
    );
    const view = {
      ...toRewardRuleView(row),
      status: after.status,
      label: after.label,
      validTo: after.validTo,
      updatedBy: actor,
      updatedAt: changedAt,
    };
    requireMatch(isDeepStrictEqual({ ...view, ...after }, view));
    return verified(stored, view);
  }

  async reward(key: string, dto: RewardRequest, stored: unknown): Promise<RewardRuleApiView> {
    const receipt = await this.receipt(RULE_ENDPOINT.reward, key, stored);
    const actor = getContext().userId;
    const fingerprint = hashRequestBody(dto);
    requireMatch(
      actor &&
        (receipt.requestHash === fingerprint ||
          receipt.requestHash === REWARD_FINGERPRINT_VERSION + ':' + fingerprint),
    );
    const organizationId = dto.organizationId ?? getOrganizationId();
    const terms = {
      organizationId: dto.organizationId ?? null,
      triggerEvent: dto.triggerEvent,
      rewardType: dto.rewardType,
      condition: dto.condition ?? null,
      points: dto.points,
      creditPerPointMinor: dto.creditPerPointMinor ?? null,
      periodCap: dto.periodCap ?? null,
      periodType: dto.periodType ?? null,
      ...(dto.validFrom ? { validFrom: dto.validFrom } : {}),
      validTo: dto.validTo ?? null,
      status: dto.status,
      label: dto.label ?? null,
    };
    const scope = {
      organizationId,
      eventName: ECONOMIC_EVENTS.REWARD_RULE_CHANGED,
      createdAt: { gte: receipt.createdAt, lt: receipt.expiresAt },
    };
    const cause = receipt.claimToken ? rewardRuleCause(receipt) : undefined;
    const events = await runUnscoped(
      'creation audit scoped to the requested target or acting organization',
      async () => {
        const outbox = this.prisma.client.outboxMessage;
        if (cause) {
          const linked = await outbox.findMany({
            where: { ...scope, payload: { path: ['causationId'], equals: cause } },
            select: { payload: true, aggregateId: true },
            take: 2,
          });
          if (linked.length) return linked;
        }
        // Older writes had no causation id. Require exactly one possible creation.
        // Never use a receipt-supplied id or a server-defaulted start time to break ties.
        return outbox.findMany({
          where: {
            ...scope,
            AND: [
              { payload: { path: ['payload', 'change'], equals: 'CREATED' } },
              { payload: { path: ['payload', 'changedBy'], equals: actor } },
              ...Object.entries(terms).map(([field, value]) => ({
                payload: { path: ['payload', 'after', field], equals: value ?? Prisma.JsonNull },
              })),
            ],
          },
          select: { payload: true, aggregateId: true },
          take: 2,
        });
      },
    );
    const [event] = events;
    requireMatch(events.length === 1 && event);
    const envelope = z
      .object({
        tenantId: z.literal(organizationId),
        aggregateId: z.literal(event.aggregateId),
        eventName: z.literal(scope.eventName),
        causationId: z.string().optional(),
        payload: rewardRuleChangedPayload,
      })
      .safeParse(event.payload);
    requireMatch(
      envelope.success &&
        (!('causationId' in envelope.data) || envelope.data.causationId === cause),
    );
    const { ruleId, change, changedBy, changedAt, after } = envelope.data.payload;
    requireMatch(change === 'CREATED' && ruleId === event.aggregateId && changedBy === actor);
    const row = await runUnscoped(
      'only the audited rule in the requested scope, including platform rules',
      () =>
        this.prisma.client.rewardRule.findFirst({
          where: { id: ruleId, organizationId: terms.organizationId, createdBy: actor },
        }),
    );
    requireMatch(
      row &&
        row.createdAt >= receipt.createdAt &&
        row.createdAt < receipt.expiresAt &&
        isDeepStrictEqual(after, { validFrom: row.validFrom.toISOString(), ...terms }),
    );
    // A later PATCH may only change these three terms and the update metadata.
    const expected = {
      id: ruleId,
      ...after,
      createdAt: row.createdAt.toISOString(),
      createdBy: actor,
      updatedAt: changedAt,
      updatedBy: actor,
    };
    requireMatch(
      isDeepStrictEqual(expected, {
        ...toRewardRuleView(row),
        status: after.status,
        label: after.label,
        validTo: after.validTo,
        updatedAt: changedAt,
        updatedBy: actor,
      }),
    );
    return verified(stored, expected);
  }
}
