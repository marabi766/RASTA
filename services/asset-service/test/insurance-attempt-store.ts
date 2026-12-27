import type { IdempotencyKey } from '../src/generated/prisma';
import type { PrismaService } from '../src/prisma/prisma.service';
import { NewSaleAttemptStore } from '../src/insurance/new-sale-attempt-store';

export function attemptStore(): NewSaleAttemptStore {
  return new NewSaleAttemptStore({
    client: { idempotencyKey: attemptDelegate() },
  } as unknown as PrismaService);
}

export function attemptDelegate(): PrismaService['client']['idempotencyKey'] {
  type Row = Partial<IdempotencyKey>;
  const rows = new Map<string, Row>();
  const index = (row: Row): string => JSON.stringify([row.organizationId, row.endpoint, row.key]);
  const idempotencyKey = {
    async findMany({
      where,
      take,
      select,
    }: {
      where: Row;
      take: number;
      select?: { createdAt?: boolean };
    }) {
      return [...rows.values()]
        .filter(
          (row) => row.organizationId === where.organizationId && row.endpoint === where.endpoint,
        )
        .slice(0, take)
        .map(({ key, requestHash, createdAt }) => ({
          key,
          requestHash,
          ...(select?.createdAt && { createdAt }),
        }));
    },
    async findFirst({ where }: { where: Row }) {
      return rows.get(index(where)) ?? null;
    },
    async createMany({ data }: { data: Row }) {
      if (rows.has(index(data))) return { count: 0 };
      rows.set(index(data), { responseBody: null, responseStatus: null, ...data });
      return { count: 1 };
    },
    async updateMany({ where, data }: { where: Row; data: Row }) {
      const row = rows.get(index(where));
      if (
        !row ||
        row.state !== where.state ||
        row.claimToken !== where.claimToken ||
        row.requestHash !== where.requestHash
      )
        return { count: 0 };
      rows.set(index(where), { ...row, ...data });
      return { count: 1 };
    },
  };
  return idempotencyKey as unknown as PrismaService['client']['idempotencyKey'];
}
