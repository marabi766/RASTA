import { createHash } from 'node:crypto';

export type PostingRange = Readonly<{
  page: Readonly<{ cursor?: string }> | null;
  count?: number | undefined;
}>;
export type PostingEvidence = Readonly<{ count: number; digest: string }>;

/** Pin the ordered history including the unprocessed tail. Later appends are safe.
 * Only offsets through the cursor are final. A retry may find new ones ahead of it. */
export function orderedPostingEvidence(
  ids: readonly string[],
  { page, count = ids.length }: PostingRange,
  read: (id: string, consumed: boolean) => readonly unknown[] | null,
): PostingEvidence | null {
  if (!Number.isSafeInteger(count) || count < 0 || count > ids.length) return null;
  const hash = createHash('sha256');
  let consumed = page === null || page.cursor !== undefined;
  for (let index = 0; index < count; index += 1) {
    const id = ids[index];
    if (!id) return null;
    const row = read(id, consumed);
    if (!row) return null;
    hash.update(JSON.stringify([id, ...row]));
    if (id === page?.cursor) consumed = false;
  }
  if (page && consumed) return null;
  return { count, digest: hash.digest('hex') };
}
