import { isDeepStrictEqual } from 'node:util';
import { Injectable } from '@nestjs/common';
import { organizationIdSchema } from '@rasta/contracts';
import { assertWorkerActive, getContext, RastaError } from '@rasta/nest-common';
import { z } from 'zod';
import { SERVICE_NAME } from '../config/env';
import { ID_PREFIX, newId } from '../events/publisher';
import { PrismaService } from '../prisma/prisma.service';
import { DatabaseClock } from '../shared/clock';
import { IdempotencyStore, type IdempotentRequest } from '../shared/idempotency';
import { policyCommand, policyDraft, policyId, policyRejection, validate } from './dto';
import { PolicyRepository, type PolicyAudit, type PolicyTarget } from './policy.repository';
import { PurchaseOrderPolicies } from './policy.service';
import { UNION, type PolicyRecord } from './policy.state-machine';

const target = z.strictObject({
  organizationId: organizationIdSchema,
  id: policyId,
});
const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('draft'), input: policyDraft }),
  target.extend({ action: z.enum(['submit', 'approve', 'retire']), input: policyCommand }),
  target.extend({ action: z.literal('reject'), input: policyRejection }),
]);
type Command = z.infer<typeof command>;
type Receipt = Readonly<{ id: string; version: number }>;
type Decision = {
  before: PolicyRecord;
  active?: PolicyRecord | null;
  apply(now: Date): { changed: PolicyRecord; retired?: PolicyRecord | null };
};

/** Internal only. Receipts attest to one write, never current authority or permission to issue. */
@Injectable()
export class PolicyCommands {
  constructor(
    private readonly prisma: PrismaService,
    private readonly policies: PurchaseOrderPolicies,
    private readonly rows: PolicyRepository,
    private readonly clock: DatabaseClock,
    private readonly keys: IdempotencyStore,
  ) {}

  async execute(raw: unknown, request: IdempotentRequest): Promise<Receipt> {
    const cmd = validate(command, raw);
    const { action } = cmd;
    const caller = this.policies.commandActor(action === 'approve' || action === 'reject');
    const audit: PolicyAudit = {
      action,
      actorId: caller.actor.userId,
      actorOrganizationId: caller.organizationId,
    };
    const organizationId = cmd.action === 'draft' ? cmd.input.organizationId : cmd.organizationId;
    const authorFilter =
      caller.role === UNION || action === 'submit'
        ? { authorOrganizationId: caller.organizationId }
        : {};
    const { result } = await this.keys.execute<Receipt>(
      'purchase-order-policy.' + action,
      request,
      { cmd, caller },
      action === 'draft' ? 201 : 200,
      async (fence) => {
        const id = cmd.action === 'draft' ? newId(ID_PREFIX.policy) : cmd.id;
        const decision =
          cmd.action === 'draft'
            ? {
                draft: await this.policies.prepareDraft(cmd.input),
                before: null,
                active: undefined,
              }
            : await this.prepare(cmd, { organizationId, id, ...authorFilter });
        return this.prisma.transaction(async (tx) => {
          await fence.hold(tx);
          await this.rows.lock(tx, organizationId, decision.before, decision.active);
          const now = await this.clock.now(tx);
          let changed: PolicyRecord;
          if ('draft' in decision) {
            changed = decision.draft(
              { id, policyVersion: await this.rows.nextVersion(tx, organizationId) },
              now,
            );
            await this.rows.insert(tx, changed, audit, now);
          } else {
            const change = decision.apply(now);
            changed = change.changed;
            if (decision.active && change.retired)
              await this.rows.update(
                tx,
                decision.active,
                change.retired,
                { ...audit, action: 'replace' },
                now,
              );
            await this.rows.update(tx, decision.before, changed, audit, now);
          }
          return fence.complete(tx, { id, version: changed.view.version }, id);
        });
      },
      {
        project: async (stored, id) => {
          const version = cmd.action === 'draft' ? 1 : cmd.input.expectedVersion + 1;
          if (
            !id ||
            !policyId.safeParse(id).success ||
            (cmd.action !== 'draft' && cmd.id !== id) ||
            !isDeepStrictEqual(stored, { id, version })
          )
            throw RastaError.internal('Invalid policy command receipt');
          const row = await this.rows.get(this.prisma.client, {
            organizationId,
            id,
            ...authorFilter,
          });
          this.policies.read(row);
          if (
            row.view.version < version ||
            !(await this.rows.hasReceipt(this.prisma.client, organizationId, id, version, audit))
          )
            throw RastaError.internal('Unconfirmed policy command receipt');
          return { id, version };
        },
      },
    );
    return result;
  }

  private async prepare(
    cmd: Exclude<Command, { action: 'draft' }>,
    key: PolicyTarget,
  ): Promise<Decision> {
    const before = await this.rows.get(this.prisma.client, key);
    switch (cmd.action) {
      case 'submit': {
        const submit = await this.policies.prepareSubmit(before, cmd.input);
        return { before, apply: (now) => ({ changed: submit(now) }) };
      }
      case 'approve': {
        const active = await this.rows.active(this.prisma.client, key.organizationId);
        const approve = await this.policies.prepareApproval(before, cmd.input, active);
        return {
          before,
          active,
          apply: (now) => {
            const { activated, retired } = approve(now);
            return { changed: activated, retired };
          },
        };
      }
      case 'reject':
        return {
          before,
          apply: (now) => ({ changed: this.policies.reject(before, cmd.input, now) }),
        };
      case 'retire':
        return { before, apply: () => ({ changed: this.policies.retire(before, cmd.input) }) };
    }
  }

  /** For the local move/sweep worker only. Duplicate confirmations have no side effects. */
  async reconcile(raw: unknown): Promise<void> {
    const key = validate(target, raw);
    const ctx = getContext();
    if (
      ctx.authType !== 'SERVICE' ||
      ctx.callerService !== SERVICE_NAME ||
      !ctx.roles.includes('SYSTEM') ||
      ctx.organizationId !== key.organizationId
    )
      throw RastaError.forbidden();
    const before = await this.rows.get(this.prisma.client, key);
    const after = await this.policies.reconcile(before);
    assertWorkerActive();
    await this.prisma.transaction(async (tx) => {
      await this.rows.lock(tx, key.organizationId, before);
      if (before === after) return;
      await this.rows.update(
        tx,
        before,
        after,
        {
          action: 'reconcile',
          actorId: SERVICE_NAME,
          actorOrganizationId: key.organizationId,
        },
        await this.clock.now(tx),
      );
    });
  }
}
