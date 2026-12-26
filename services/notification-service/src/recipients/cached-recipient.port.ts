import type { RecipientPort, RecipientQuery, RecipientResolution } from './recipient.port';

/**
 * A short cache in front of the recipient port (ADR-054 § 1).
 *
 * The insurance sweep publishes one event per policy in a burst, and a
 * tenant with 500 policies would otherwise cost 500 identical calls to
 * identity-service inside a second. The cache is keyed on the full query —
 * organization, the role list in order, the ceiling — and lives for
 * `NOTIFICATION_RECIPIENT_CACHE_TTL_SECONDS`.
 *
 * **Never the basis of an authorization decision.** What it caches is a list
 * of *who to address*; whether a message may be shown to them is decided by
 * the read API against the row's own `userId` at read time. Failures are not
 * cached: an identity outage is retried on the next attempt, not remembered.
 */
export class CachedRecipientPort implements RecipientPort {
  private readonly entries = new Map<string, { expiresAt: number; value: RecipientResolution }>();

  constructor(
    private readonly inner: RecipientPort,
    private readonly ttlMs: number,
    private readonly clock: () => number = Date.now,
  ) {}

  async resolve(query: RecipientQuery): Promise<RecipientResolution> {
    if (query.fresh || query.matchesUser || query.excludedRoles || this.ttlMs <= 0)
      return this.inner.resolve(query);

    const key = `${query.organizationId}\x00${query.roles.join(',')}\x00${query.limit}`;
    const now = this.clock();
    const hit = this.entries.get(key);
    if (hit && hit.expiresAt > now) return hit.value;

    const value = await this.inner.resolve(query);
    this.entries.set(key, { expiresAt: now + this.ttlMs, value });
    this.evictExpired(now);
    return value;
  }

  /** Bounded memory: expired entries go on every miss, so the map cannot grow forever. */
  private evictExpired(now: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(key);
    }
  }

  size(): number {
    return this.entries.size;
  }
}
