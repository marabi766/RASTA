import { isDeepStrictEqual } from 'node:util';
import { RastaError, getContext, getOrganizationId, runUnscoped } from '@rasta/nest-common';
import { z } from 'zod';
import { ECONOMIC_EVENTS, rewardRuleChangedPayload } from '../events/events';
import { Prisma } from '../generated/prisma';
import type { PrismaService } from '../prisma/prisma.service';
import { canonicalForm, canonicalText } from '../shared/canonical';
import { hashRequestBody, requestActor, targeted } from '../shared/idempotency';
import { nextValidTo } from '../shared/rule-validity';
import { toRewardRuleView, type RewardRuleRow } from '../shared/views';
import type {
  CreateParticipationRuleDto,
  CreateRecognitionRuleDto,
  CreateRewardRuleDto,
  ParticipationRuleApiView,
  RecognitionRuleApiView,
  RewardRuleApiView,
  UpdateRewardRuleDto,
  legacyCreateRewardRuleSchema,
} from './dto';
import { REWARD_FINGERPRINT_VERSION, updateRewardRuleSchema } from './dto';
import { toParticipationRuleApiView } from './participation-views';
import { toRecognitionRuleApiView } from './recognition-views';
import { isPurchaseDraft, type RuleUpdateScope } from './reward.service';

import { RULE_ENDPOINT, rewardChangeCause } from './rule-reservation';
type RewardRequest = CreateRewardRuleDto | z.infer<typeof legacyCreateRewardRuleSchema>;

function requireMatch(matches: unknown): asserts matches {
  if (!matches) throw RastaError.idempotencyKeyReused();
}

function auditInstant(value: string): Date {
  const instant = new Date(value);
  requireMatch(Number.isFinite(instant.getTime()) && instant.toISOString() === value);
  return instant;
}

function verifyPatch(
  dto: UpdateRewardRuleDto,
  { ruleId, before, after, changedAt }: z.infer<typeof rewardRuleChangedPayload>,
  receipt: { requestHash: string; canonicalHash: string | null; createdAt: Date; expiresAt: Date },
): void {
  const at = auditInstant(changedAt);
  requireMatch(at >= receipt.createdAt && at < receipt.expiresAt);
  requireMatch(before && updateRewardRuleSchema.shape.status.safeParse(before.status).success);
  const current = {
    validFrom: auditInstant(before.validFrom),
    validTo: before.validTo === null ? null : auditInstant(before.validTo),
  };
  let validTo = before.validTo;
  if (dto.validTo !== undefined) {
    // Apply the original window rules at the time of the write, even on a delayed retry.
    try {
      validTo = nextValidTo(current, dto.validTo, at)?.toISOString() ?? null;
    } catch (error) {
      if (error instanceof RastaError) throw RastaError.idempotencyKeyReused();
      throw error;
    }
  }

  // Only an explicitly patched label can have equivalent line endings on retry.
  let label = before.label;
  if (dto.label !== undefined) {
    requireMatch(canonicalText(after.label) === canonicalText(dto.label));
    label = after.label;
    if (receipt.requestHash === hashRequestBody(targeted(ruleId, dto))) {
      requireMatch(label === dto.label);
    } else if (receipt.requestHash === receipt.canonicalHash) {
      requireMatch(label === canonicalText(dto.label));
    }
  }
  // A timestamp's original spelling is lost in storage. Otherwise we can also
  // recover and check the exact as-executed request from the audited label.
  if (typeof dto.validTo !== 'string') {
    const original = dto.label === undefined ? dto : { ...dto, label };
    requireMatch(receipt.requestHash === hashRequestBody(targeted(ruleId, original)));
  }
  requireMatch(
    isDeepStrictEqual(after, { ...before, status: dto.status ?? before.status, validTo, label }),
  );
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
        receipt.responseStatus === (endpoint === RULE_ENDPOINT.update ? 200 : 201) &&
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
    const cause = receipt.claimToken ? rewardChangeCause(receipt) : undefined;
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
    const { ruleId, change, changedBy, after } = envelope.data.payload;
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
        row.createdBy === actor &&
        row.createdAt >= receipt.createdAt &&
        row.createdAt < receipt.expiresAt &&
        isDeepStrictEqual(after, { validFrom: row.validFrom.toISOString(), ...terms }),
    );
    return this.verifiedChange(stored, row, envelope.data.payload);
  }

  async update(
    key: string,
    id: string,
    dto: UpdateRewardRuleDto,
    stored: unknown,
    scope: RuleUpdateScope,
  ): Promise<RewardRuleApiView> {
    const receipt = await this.receipt(RULE_ENDPOINT.update, key, stored);
    const request = targeted(id, dto);
    requireMatch(receipt.canonicalHash === hashRequestBody(canonicalForm(request) ?? request));
    const organizationId = getOrganizationId();
    const actor = getContext().userId;
    const row = await runUnscoped('recheck access to the tenant or platform rule', () =>
      this.prisma.client.rewardRule.findFirst({
        where:
          scope === 'purchase-draft'
            ? { id, organizationId }
            : { id, OR: [{ organizationId }, { organizationId: null }] },
      }),
    );
    requireMatch(
      actor &&
        row &&
        row.id === id &&
        (scope === 'purchase-draft'
          ? isPurchaseDraft(row, organizationId)
          : row.organizationId === null || row.organizationId === organizationId),
    );

    const cause = rewardChangeCause(receipt);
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
        eventName: z.literal(ECONOMIC_EVENTS.REWARD_RULE_CHANGED),
        causationId: z.literal(cause),
        payload: rewardRuleChangedPayload,
      })
      .safeParse(event.payload);
    requireMatch(envelope.success);
    const { ruleId, change, changedBy } = envelope.data.payload;
    requireMatch(change === 'UPDATED' && ruleId === id && changedBy === actor);
    // The current status may differ from the original audit after another PATCH.
    if (scope === 'purchase-draft') requireMatch(envelope.data.payload.after.status === 'INACTIVE');
    verifyPatch(dto, envelope.data.payload, receipt);
    return this.verifiedChange(stored, row, envelope.data.payload);
  }

  private verifiedChange(
    stored: unknown,
    row: RewardRuleRow,
    { ruleId, changedAt, after, changedBy: actor }: z.infer<typeof rewardRuleChangedPayload>,
  ): RewardRuleApiView {
    // A later PATCH may only change these three terms and the update metadata.
    const expected = {
      id: ruleId,
      ...after,
      createdAt: row.createdAt.toISOString(),
      createdBy: row.createdBy,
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
