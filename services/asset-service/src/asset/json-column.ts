import type { Prisma } from '../generated/prisma';

/**
 * Store an already validated JSON object as a single JSON column value. Prisma's
 * normal argument walk copies nested properties into a new argument object. It
 * is not lossless for every key allowed in the free-form specifications.
 * Keep the projected receipt and the original asset on the same encoding.
 */
export function jsonColumn(value: object): Prisma.InputJsonValue {
  return { toJSON: () => value };
}
