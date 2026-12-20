import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { listQuery, pendingQuery, policyId, validate, type PolicyQuery } from './dto';
import { PolicyRepository } from './policy.repository';
import { PurchaseOrderPolicies, type PolicyScope } from './policy.service';
import type { PolicyView } from './policy.state-machine';

export interface PolicyPage {
  readonly items: readonly PolicyView[];
  readonly nextCursor: string | null;
}

@Injectable()
export class PolicyQueries {
  constructor(
    private readonly prisma: PrismaService,
    private readonly policies: PurchaseOrderPolicies,
    private readonly rows: PolicyRepository,
  ) {}

  list(input: unknown): Promise<PolicyPage> {
    return this.page(this.policies.listScope(), validate(listQuery, input));
  }

  pending(input: unknown): Promise<PolicyPage> {
    return this.page(this.policies.pendingScope(), validate(pendingQuery, input));
  }

  async detail(input: unknown): Promise<PolicyView> {
    const scope = this.policies.detailScope();
    const row = await this.rows.detail(this.prisma.client, scope, validate(policyId, input));
    return this.policies.read(row);
  }

  private async page(
    scope: PolicyScope | ReturnType<PurchaseOrderPolicies['pendingScope']>,
    query: PolicyQuery,
  ): Promise<PolicyPage> {
    const rows = await this.rows.page(this.prisma.client, scope, query);
    const items = rows.slice(0, query.limit).map((row) => this.policies.read(row));
    const last = items.at(-1);
    return {
      items,
      nextCursor: rows.length > query.limit && last ? `${last.id}.${last.organizationId}` : null,
    };
  }
}
