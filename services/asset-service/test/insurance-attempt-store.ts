import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { IdempotencyKey, Prisma } from '../src/generated/prisma';
import type { PrismaService } from '../src/prisma/prisma.service';
import { NewSaleAttemptStore } from '../src/insurance/new-sale-attempt-store';

export const recoveryHistorySize = 1025;

// Inert, unacknowledged claims. Keep their keys together in the index so
// the tests can put a real receipt before, after or across this entire block.
export function recoveryHistory(
  organizationId: string,
  endpoint: 'insurance:new-sale:fixture:v1' | 'insurance:renewal:fixture:v1',
  prefix = '0',
): Prisma.IdempotencyKeyCreateManyInput[] {
  const createdAt = new Date();
  return Array.from({ length: recoveryHistorySize }, (_, index) => ({
    organizationId,
    endpoint,
    key: prefix + (index + 1).toString(16).padStart(63, '0'),
    requestHash: '0'.repeat(64),
    claimToken: randomUUID(),
    state: 'IN_PROGRESS',
    createdAt,
    expiresAt: new Date('9999-12-31T23:59:59.999Z'),
  }));
}

// Exercise the real scoped index. The partial reader loses one unrelated
// row on the last page, leaving the matching row visible but inconclusive.
export async function seedRecoveryHistory(
  client: PrismaService['client'],
  organizationId: string,
  endpoint: Parameters<typeof recoveryHistory>[1],
  target: string,
): Promise<{ incomplete: NewSaleAttemptStore; conflict: Prisma.IdempotencyKeyCreateManyInput }> {
  const data = recoveryHistory(organizationId, endpoint);
  const where = { organizationId, endpoint };
  await expect(client.idempotencyKey.createMany({ data })).resolves.toEqual({ count: data.length });
  await expect(
    client.idempotencyKey.count({ where: { ...where, key: { lt: target } } }),
  ).resolves.toBe(data.length);
  const omit = data.at(-1)!.key;
  const partial = client.$extends({
    query: {
      idempotencyKey: {
        async findMany({ args, query }) {
          const page = await query(args);
          return page.filter((row) => row.key !== omit);
        },
      },
    },
  });
  return {
    incomplete: new NewSaleAttemptStore({ client: partial }),
    conflict: { ...data[0]!, key: '0'.repeat(64), claimToken: randomUUID() },
  };
}

export function attemptStore(): NewSaleAttemptStore {
  return new NewSaleAttemptStore({
    client: { idempotencyKey: attemptDelegate() },
  } as unknown as PrismaService);
}

export function attemptDelegate(): PrismaService['client']['idempotencyKey'] {
  type Row = Pick<IdempotencyKey, 'organizationId' | 'endpoint' | 'key'> & Partial<IdempotencyKey>;
  type Scope = Pick<Row, 'organizationId' | 'endpoint'> & { key?: { gt: string } };
  type CompletedScope = Scope & {
    OR: Pick<IdempotencyKey, 'key' | 'requestHash' | 'claimToken'>[];
    state: string;
    responseStatus: number;
    responseBody: { equals: Prisma.InputJsonValue };
  };
  const rows = new Map<string, Row>();
  const index = (row: Row): string => JSON.stringify([row.organizationId, row.endpoint, row.key]);
  const scoped = (where: Scope): Row[] =>
    [...rows.values()].filter(
      (row) =>
        row.organizationId === where.organizationId &&
        row.endpoint === where.endpoint &&
        (!where.key || row.key > where.key.gt),
    );
  const idempotencyKey = {
    async count({ where }: { where: Scope | CompletedScope }) {
      const selected = scoped(where);
      if (!('OR' in where)) return selected.length;
      return selected.filter(
        (row) =>
          row.state === where.state &&
          row.responseStatus === where.responseStatus &&
          isDeepStrictEqual(row.responseBody, where.responseBody.equals) &&
          where.OR.some(
            (match) =>
              row.key === match.key &&
              row.requestHash === match.requestHash &&
              row.claimToken === match.claimToken,
          ),
      ).length;
    },
    async findMany({
      where,
      take,
      select,
      orderBy,
    }: {
      where: Scope;
      take: number;
      select?: { claimToken?: boolean; createdAt?: boolean };
      orderBy?: { key: 'asc' };
    }) {
      const page = scoped(where);
      if (orderBy?.key === 'asc') page.sort((a, b) => a.key.localeCompare(b.key));
      if (!select) return page.slice(0, take);
      return page.slice(0, take).map(({ key, requestHash, claimToken, createdAt }) => ({
        key,
        requestHash,
        ...(select.claimToken && { claimToken }),
        ...(select.createdAt && { createdAt }),
      }));
    },
    async findFirst({ where }: { where: Row }) {
      return rows.get(index(where)) ?? null;
    },
    async createMany({ data }: { data: Row | Row[] }) {
      let count = 0;
      for (const row of Array.isArray(data) ? data : [data]) {
        if (rows.has(index(row))) continue;
        rows.set(index(row), {
          createdAt: new Date(),
          responseBody: null,
          responseStatus: null,
          ...row,
        });
        count += 1;
      }
      return { count };
    },
    async updateMany({ where, data }: { where: Row; data: Partial<Row> }) {
      const row = rows.get(index(where));
      if (
        !row ||
        row.state !== where.state ||
        row.claimToken !== where.claimToken ||
        (where.createdAt !== undefined && row.createdAt?.getTime() !== where.createdAt.getTime()) ||
        row.requestHash !== where.requestHash
      )
        return { count: 0 };
      rows.set(index(where), { ...row, ...data });
      return { count: 1 };
    },
  };
  return idempotencyKey as unknown as PrismaService['client']['idempotencyKey'];
}
