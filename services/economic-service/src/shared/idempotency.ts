import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { ERROR_STATUS, type ErrorCode } from '@rasta/contracts';
import { RastaError, getContext, getOrganizationId, runUnscoped } from '@rasta/nest-common';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { isUniqueViolation } from '../ledger/ledger.repository';
import { idempotentReplaysTotal } from '../observability/metrics';
import { ENV } from '../tokens';
import { SERVICE_NAME, type EconomicEnv } from '../config/env';
import {
  CLAIM_WAIT_MS,
  FENCE_COMMIT_IDLE_MS,
  WAIT_TRANSACTION_SLACK_MS,
} from '../config/operation-budgets';
import { databaseNow } from './database-clock';
import { canonicalForm } from './canonical';

export { CLAIM_WAIT_MS };

/**
 * What a claim writes and compares (`IdempotencyStore.claim`): `requestHash`,
 * the hash the previous release computes; `canonicalHash`, this release's.
 */
interface Fingerprints {
  readonly requestHash: string;
  readonly canonicalHash: string;
  readonly requireActor: boolean;
}

/**
 * On completion the reservation no longer needs a fence. Keep its nonce and
 * append a versioned digest outside the public JSON, in the same atomic write.
 * Old reservations are bare UUIDs (or null). The completed key is trusted
 * metadata, just like its request and actor fingerprints.
 */
function receiptToken(
  nonce: string,
  organizationId: string,
  endpoint: string,
  key: string,
  status: number | null,
  body: unknown,
  attribution?: string,
): string {
  const fields = [nonce, organizationId, endpoint, key, status, body];
  if (attribution !== undefined) fields.push(requestActor(), attribution);
  const digest = hashRequestBody(fields);
  return `${nonce}:receipt-v1:${digest}`;
}

function assertReceipt(
  receipt: string,
  endpoint: string,
  key: string,
  status: number | null,
  body: unknown,
  recordedActor?: string,
): void {
  const [nonce] = receipt.split(':');
  if (
    !nonce ||
    receipt !== receiptToken(nonce, getOrganizationId(), endpoint, key, status, body, recordedActor)
  ) {
    throw RastaError.internal('Inconsistent idempotency receipt');
  }
}

function assertSameRequest(
  existing: { requestHash: string; canonicalHash: string | null; actorHash: string | null },
  { requestHash, canonicalHash, requireActor }: Fingerprints,
  actorHash: string,
): void {
  // Another body, or another actor: a different request under the same key,
  // refused alike and with nothing of the record (review of #287, finding
  // 1). A record from before actors were bound has none; it is answered only
  // through the replay guard, and only until it expires. Commands requiring
  // actor attribution cannot accept those older records.
  //
  // The same body: the hash the previous release stored or compares, or —
  // in either column — this one's canonical hash. A record the previous
  // release wrote has no canonical hash: another spelling of it replays only
  // when the stored body was itself canonical. The previous release refuses
  // every other spelling; replaying one here is safe — what is replayed is
  // what was executed — and its unchanged retry replays on both.
  const sameBody =
    existing.requestHash === requestHash ||
    existing.requestHash === canonicalHash ||
    existing.canonicalHash === canonicalHash;
  if (
    !sameBody ||
    ((requireActor || existing.actorHash !== null) && existing.actorHash !== actorHash)
  ) {
    throw RastaError.idempotencyKeyReused();
  }
}

// Only an old reservation (a bare randomUUID or null) may lack a digest.
const LEGACY_NONCE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** A refusal has no success body or recorded transaction actor to authenticate it. */
function refusalRecord(
  nonce: string,
  endpoint: string,
  key: string,
  error: TerminalRefusalError,
): { responseStatus: number; responseBody: { refusal: string }; claimToken: string } {
  const responseBody = { refusal: error.refusal };
  const digest = hashRequestBody([
    nonce,
    getOrganizationId(),
    endpoint,
    key,
    requestActor(),
    error.status,
    responseBody,
  ]);
  return {
    responseStatus: error.status,
    responseBody,
    claimToken: `${nonce}:refusal-v1:${digest}`,
  };
}

/**
 * Idempotent financial writes (docs/06 § 6.8).
 *
 * The platform has declared this mechanism since the API architecture was
 * written — the `@Idempotent()` decorator, the gateway's
 * `requiresIdempotencyKey` routes, and an `idempotency_key` table asset-service
 * declares but never uses. **This is the service where it actually matters**,
 * because this is where a retried POST would charge twice, so this is where it
 * is implemented.
 *
 * ## The contract, exactly as docs/06 § 6.8 states it
 *
 * | situation                          | response                              |
 * | ---------------------------------- | ------------------------------------- |
 * | new key                            | execute, store the response, return   |
 * | same key, same body                | the stored response, no re-execution  |
 * | same key, different body           | `409 IDEMPOTENCY_KEY_REUSED`          |
 * | same key, different actor          | `409 IDEMPOTENCY_KEY_REUSED`          |
 * | key currently in flight            | `409 CONFLICT` + `Retry-After: 1`     |
 * | missing key on a required endpoint | `400 VALIDATION_FAILED`               |
 *
 * Retention is 24 hours, configurable. Body matching is SHA-256 over a
 * canonical form.
 *
 * ## Why the claim is its own committed transaction
 *
 * The reservation row is written and **committed** before the work begins,
 * rather than inside the work's transaction. If it shared that transaction,
 * two concurrent retries would each open a transaction, each insert the
 * reservation, and the loser would block until the winner committed — then
 * fail on the unique key having only just discovered the duplicate, after
 * doing all the work. Committing the claim first makes the second request find
 * `IN_PROGRESS` immediately and back off, which is the behaviour the table
 * above describes.
 *
 * The cost of that choice is stated honestly in {@link release}: a process that
 * dies mid-execution leaves an `IN_PROGRESS` row, and a retry gets `409
 * CONFLICT` rather than a re-execution until the record expires. For a
 * financial write that is the right way round — a caller retrying too early is
 * a nuisance, and a caller charged twice is an incident.
 *
 * ## Why the answer is stored inside the effect's transaction
 *
 * The work receives an {@link IdempotentAnswer} and stores its response — or
 * a declared terminal refusal — through it, inside the transaction that
 * applies its effect, from the rows that transaction wrote. The effect and its
 * completed key are one commit, so nothing that fails after that commit can
 * free the key: {@link release} only ever removes an `IN_PROGRESS` row, and the
 * row is `COMPLETED` by then. A retry with the same key replays the answer.
 *
 * The response used to be stored after the commit, and the work's own
 * post-commit steps — reading the transaction back for the response — ran
 * inside the `try` that releases the claim. A read that failed there freed the
 * key of an applied state change; the retry was judged against the moved state
 * and refused `INVALID_STATE_TRANSITION`, and the order saga never learnt that
 * its authorisation had succeeded (review of #283, finding 2; docs/23 D-054).
 *
 * ## Who may be answered from a record
 *
 * A record answers **the actor who made it, and only while that actor may
 * still reach its object** (review of #287, finding 1). The key was scoped to
 * the acting organization, the endpoint and — through the hash — the target,
 * but not to the person: a `SYSTEM_ADMIN` acting in A authorised a B↔C
 * transaction with key K, and an `ORGANIZATION_ADMIN` of A who sent the same
 * target and K was handed B and C's transaction, where a fresh key got
 * `NOT_FOUND`. Two rules close it:
 *
 *   - the record carries a hash of the actor who reserved it — the verified
 *     issuer and subject, or the calling service ({@link requestActor}); the
 *     same key from anyone else is `409
 *     IDEMPOTENCY_KEY_REUSED` — the answer to the same key with another body —
 *     and never a replay;
 *   - before any stored answer is returned, the endpoint's own object checks
 *     run again, as the caller now is ({@link ReplayGuard}) — not the
 *     transition, only who may see and act on its object. A caller who lost
 *     that access gets the `NOT_FOUND` (or `403`) a fresh request gets.
 *
 * ## Whose claim a completion completes
 *
 * Each reservation carries a random claim token, and completing, recording a
 * refusal and releasing all require it (review of #287, finding 2). Matching
 * by key and state alone let a request whose claim had expired and been
 * replaced complete the replacement: its effect committed under another
 * request's key, and that request's retries replayed the wrong answer. A stale
 * token matches nothing, so the late effect rolls back with a retryable
 * conflict and the replacement claim is left to its owner.
 *
 * ## A deadline the caller fixed (`notAfter`, D-132)
 *
 * A request can stall for any time before it reaches this store, and retention starts
 * only when it claims the key, so no retention can say that a late request will not act.
 * The caller's deadline can, and the database's clock judges it, twice: in the transaction
 * that writes the claim, where past it the row written IS the recorded refusal; and in the
 * transaction that applies the effect, as the last thing before its answer, since a
 * claim is committed apart from its work and that work can stall too. Past that second
 * check only an UPDATE and a COMMIT remain, and PostgreSQL ends a transaction idle longer
 * than {@link FENCE_COMMIT_IDLE_MS}. An expired or purged record is claimed anew and judged
 * again. The durable effect can outlive that record, so every deadline refusal must
 * be checked against it, even on replay. A stored success still replays.
 */
@Injectable()
export class IdempotencyStore {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(ENV) private readonly env: EconomicEnv,
  ) {}

  /** SHA-256 over the canonical form. See {@link hashRequestBody}. */
  hash(body: unknown): string {
    return hashRequestBody(body);
  }

  private fingerprints(
    body: unknown,
    requireActor: boolean,
    fingerprintVersion?: string,
  ): Fingerprints {
    const fingerprint = (value: unknown) =>
      fingerprintVersion ? `${fingerprintVersion}:${this.hash(value)}` : this.hash(value);
    // The request as it was validated and executed — the body as sent,
    // wherever in `body` it is wrapped — hashed as the previous release
    // hashes it. **Written** as `requestHash`, the one column that release
    // compares, so the unchanged retry replays on whichever release it
    // reaches during a rolling update or a rollback (Codex PR-747 r2, F3); and
    // compared, so a key that release stored replays here (r1).
    const requestHash = fingerprint(body);
    // The same request in canonical form, when canonicalization changed it
    // (`canonicalBodyPipe`): only hashed, never executed.
    const canonical = canonicalForm(body);
    return {
      requireActor,
      requestHash,
      canonicalHash: canonical === undefined ? requestHash : fingerprint(canonical),
    };
  }

  /**
   * Read a completed, actor-bound answer without reserving, expiring or executing
   * the command. Callers must preauthorize the target before lookup and opt in
   * to the specific terminal refusals they can prove from a receipt alone.
   * Neither a legacy response nor a matching domain record alone proves the key.
   */
  async readBoundReceipt<T, Evidence>(
    endpoint: string,
    key: string,
    body: unknown,
    options: BoundReceiptOptions<T, Evidence>,
  ): Promise<T> {
    const organizationId = getOrganizationId();
    const existing = await this.prisma.client.idempotencyKey.findUnique({
      where: { organizationId_endpoint_key: { organizationId, endpoint, key } },
    });
    if (
      !existing ||
      existing.expiresAt <= new Date() ||
      existing.state !== 'COMPLETED' ||
      existing.responseStatus === null ||
      (existing.responseStatus >= REFUSAL_STATUS_FLOOR && !options.terminalRefusals) ||
      !existing.claimToken ||
      LEGACY_NONCE.test(existing.claimToken)
    ) {
      throw RastaError.notFound('Receipt');
    }
    assertSameRequest(existing, this.fingerprints(body, true), this.hash(requestActor()));
    if (existing.responseStatus >= REFUSAL_STATUS_FLOOR) {
      await options.mayReplay(undefined);
      throw replayedRefusal(
        endpoint,
        key,
        {
          body: existing.responseBody,
          status: existing.responseStatus,
          receipt: existing.claimToken,
        },
        options.terminalRefusals,
      );
    }
    const stored = existing.responseBody as T;
    const evidence = await options.mayReplay(stored);
    assertReceipt(
      existing.claimToken,
      endpoint,
      key,
      existing.responseStatus,
      stored,
      options.bindResponse === true ? undefined : options.bindResponse.recordedActor(evidence),
    );
    return options.stored(stored, existing.responseStatus, evidence, true);
  }

  /**
   * Reserves the key, or reports what to do instead.
   *
   * Returns:
   *   `{ kind: 'PROCEED', token }` — the caller owns the key, under `token`,
   *                                  and should do the work
   *   `{ kind: 'REPLAY' }`         — a stored response, for {@link run} to
   *                                  return once its replay guard has passed
   *   `{ kind: 'REFUSED' }`        — a deadline refusal verified and recorded here
   *
   * and throws for the conflict cases — another body or another actor under
   * the key, or the key in flight — because they are errors rather than
   * outcomes.
   */
  async claim(
    endpoint: string,
    key: string,
    body: unknown,
    fingerprintVersion?: string,
    fence?: Fence,
    requireActor = false,
  ): Promise<Claim> {
    const fingerprints = this.fingerprints(body, requireActor, fingerprintVersion);
    const actorHash = this.hash(requestActor());
    const deadline = Date.now() + CLAIM_WAIT_MS;
    for (let attempt = 1; attempt <= CLAIM_ATTEMPTS; attempt += 1) {
      const outcome = await this.claimOnce(endpoint, key, fingerprints, actorHash, deadline, fence);
      if (outcome !== RETRY_CLAIM) return outcome;
    }
    // Every attempt found the key vanishing under it: other requests are
    // churning it right now. The same answer as a key in flight.
    throw inFlight(endpoint);
  }

  /** Replay-only compatibility: no claim, deletion, or work under an old algorithm.
   * The caller supplies the frozen legacy parser, and current route authorization
   * must already have run. New versioned records use the ordinary run path.
   */
  async replayLegacy<T>(
    endpoint: string,
    key: string,
    legacyBody: () => unknown,
    mayReplay: ReplayGuard<T>,
  ): Promise<{ body: T } | null> {
    const organizationId = getOrganizationId();
    const existing = await this.prisma.client.idempotencyKey.findUnique({
      where: { organizationId_endpoint_key: { organizationId, endpoint, key } },
    });
    if (!existing || existing.expiresAt <= new Date() || existing.requestHash.includes(':'))
      return null;
    // An unbound historical actor cannot prove this is the same caller.
    if (
      existing.actorHash !== this.hash(requestActor()) ||
      existing.requestHash !== this.hash(legacyBody())
    ) {
      throw RastaError.idempotencyKeyReused();
    }
    if (existing.state === 'IN_PROGRESS') throw inFlight(endpoint);
    await mayReplay(existing.responseBody as T);
    if ((existing.responseStatus ?? 200) >= REFUSAL_STATUS_FLOOR) {
      throw RastaError.internal('Legacy compatibility expects a stored success');
    }
    idempotentReplaysTotal.inc({ service: SERVICE_NAME, endpoint });
    return { body: existing.responseBody as T };
  }

  /**
   * One attempt at the reservation.
   *
   * **`PROCEED` is returned only by the insert that wrote the row.** A request
   * that lost the insert and then found no row, or an expired one, did not
   * reserve anything, so it tries again rather than proceeding (economic
   * batch 2, item g). Proceeding there let two requests run one key: the
   * row it lost to had been released or purged, and a third request could
   * insert and proceed alongside it.
   *
   * An expired row is removed **only while it is still expired**. Deleting by
   * key alone could remove the fresh claim a concurrent request had just put
   * in its place — and then both proceed — and a `delete` of a row a racer
   * had already removed threw a 500.
   */
  private async claimOnce(
    endpoint: string,
    key: string,
    fingerprints: Fingerprints,
    actorHash: string,
    deadline: number,
    fence?: Fence,
  ): Promise<Claim | typeof RETRY_CLAIM> {
    const { requestHash, canonicalHash } = fingerprints;
    const organizationId = getOrganizationId();
    const now = new Date();
    const expiresAt = new Date(
      now.getTime() + this.env.ECONOMIC_IDEMPOTENCY_TTL_HOURS * 60 * 60 * 1000,
    );
    const claimToken = randomUUID();

    try {
      // Waits behind an uncommitted removal of the same key — within the budget only.
      const refused = await this.withinBudget(endpoint, deadline, async (tx) => {
        // Read here, so the verdict and the row that records it are one commit.
        const refusal =
          fence !== undefined && (await databaseNow(tx)) > fence.notAfter
            ? refusalRecord(claimToken, endpoint, key, fence.refusal)
            : undefined;
        await tx.idempotencyKey.create({
          data: {
            key,
            organizationId,
            endpoint,
            requestHash,
            canonicalHash,
            actorHash,
            expiresAt,
            ...(refusal
              ? { state: 'COMPLETED' as const, ...refusal }
              : { state: 'IN_PROGRESS' as const, claimToken }),
          },
        });
        // Own the key first. A concurrent success must win the insert and replay,
        // or its durable transaction must rule out this refusal before commit.
        if (refusal && fence) {
          await fence.verifyRefusal(tx);
          return fence.refusal;
        }
        return undefined;
      });
      return refused ? { kind: 'REFUSED', error: refused } : { kind: 'PROCEED', token: claimToken };
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }

    const existing = await this.prisma.client.idempotencyKey.findUnique({
      where: { organizationId_endpoint_key: { organizationId, endpoint, key } },
    });

    // Released, purged or expired-and-removed between the failed insert and
    // this read: nothing is reserved yet.
    if (!existing) return RETRY_CLAIM;

    if (existing.expiresAt <= now) {
      // Waits for a cleanup or a request still holding the row — within the
      // budget only.
      await this.withinBudget(endpoint, deadline, (tx) =>
        tx.idempotencyKey.deleteMany({
          where: { organizationId, endpoint, key, expiresAt: { lte: now } },
        }),
      );
      return RETRY_CLAIM;
    }

    assertSameRequest(existing, fingerprints, actorHash);
    if (existing.state === 'IN_PROGRESS') throw inFlight(endpoint);

    idempotentReplaysTotal.inc({ service: SERVICE_NAME, endpoint });
    return {
      kind: 'REPLAY',
      status: existing.responseStatus,
      body: existing.responseBody,
      ...(existing.claimToken != null &&
        !LEGACY_NONCE.test(existing.claimToken) && {
          receipt: existing.claimToken,
        }),
    };
  }

  /**
   * Runs one claim-side statement — the insert or the removal of an expired
   * row, the two that can wait on another transaction's lock on the key — in a
   * short transaction of its own, whose `lock_timeout` is what is left of the
   * claim's {@link CLAIM_WAIT_MS} budget. A lock it cannot get in that time is
   * the retryable in-flight `409 CONFLICT` with `Retry-After`, never an
   * unbounded wait; a budget already spent refuses before asking.
   */
  private async withinBudget<R>(
    endpoint: string,
    deadline: number,
    statement: (tx: ExtendedPrismaClient) => Promise<R>,
  ): Promise<R> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw inFlight(endpoint);
    const waitMs = Math.max(1, Math.ceil(remaining));
    try {
      return await this.prisma.client.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT set_config('lock_timeout', ${`${waitMs}ms`}, true)`;
          return statement(tx as unknown as ExtendedPrismaClient);
        },
        { timeout: waitMs + WAIT_TRANSACTION_SLACK_MS },
      );
    } catch (error) {
      if (isLockTimeout(error)) throw inFlight(endpoint);
      throw error;
    }
  }

  /**
   * Records the answer so a retry can replay it — **inside the work's own
   * transaction** `tx`, the one that applies its effect.
   *
   * A failure here rolls the effect back with it: the claim is then released
   * and a retry with the same key runs the work, which never happened. A
   * claim that is no longer this request's `IN_PROGRESS` reservation — it
   * outlived its retention and was purged, or taken over by another request
   * under a new token — matches nothing, and that throws too, so the effect is
   * never committed without its key, nor under another request's.
   */
  private async complete(
    tx: ExtendedPrismaClient,
    endpoint: string,
    key: string,
    token: string,
    result: { responseStatus: number; responseBody: object; claimToken?: string },
  ): Promise<void> {
    const organizationId = getOrganizationId();
    const { count } = await tx.idempotencyKey.updateMany({
      where: { organizationId, endpoint, key, claimToken: token, state: 'IN_PROGRESS' },
      data: { state: 'COMPLETED', ...result },
    });
    if (count !== 1) throw claimLost(endpoint);
  }

  /**
   * Releases a claim whose work failed.
   *
   * A failed attempt must not block a corrected retry: a settlement refused
   * for insufficient balance should be retryable once the wallet is topped up,
   * with the same key. Only this request's own `IN_PROGRESS` reservation is
   * removed — never a completed response, and never the claim another request
   * took over after this one's expired.
   */
  async release(endpoint: string, key: string, token: string): Promise<void> {
    const organizationId = getOrganizationId();
    await this.prisma.client.idempotencyKey.deleteMany({
      where: { organizationId, endpoint, key, claimToken: token, state: 'IN_PROGRESS' },
    });
  }

  /**
   * Runs `work` at most once for this key.
   *
   * The wrapper every idempotent endpoint uses, so the claim/complete/release
   * sequence is written once. A handler that forgot the `release` on failure
   * would leave a key wedged until expiry, and that is exactly the kind of
   * detail that is got wrong when it is repeated per endpoint.
   *
   * `work` answers through `answer`, inside the transaction that applies its
   * effect, and what it answered is what this returns — the same body a
   * replay returns. A work that returns normally must have answered in a
   * transaction that committed.
   *
   * `options.mayReplay` is required: no endpoint can return a stored answer
   * without saying who may still have it (see the class comment).
   *
   * `options.stored` brings a stored success answer to the shape this release
   * documents before it is replayed: one stored by an earlier release lacks
   * what was added since, and is returned as it was otherwise (Codex on #352,
   * finding 2).
   *
   * `options.notAfter` is the deadline the caller fixed (see the class comment): its
   * `refusal` must be declared in `terminalRefusals`, and past `at` the work neither starts
   * nor commits.
   */
  async run<T, Evidence = void>(
    endpoint: string,
    key: string,
    body: unknown,
    successStatus: number,
    work: (answer: IdempotentAnswer<T>) => Promise<unknown>,
    options: {
      mayReplay: ReplayGuard<T, Evidence>;
      fingerprintVersion?: string;
      terminalRefusals?: TerminalRefusals;
      /** Bind the receipt and optionally verify the persisted command actor on retry. */
      bindResponse?: boolean | { recordedActor: (evidence: Evidence) => string };
      /** Project against the same object the guard just authorised, using the recorded status. */
      stored?: (answer: T, status: number | null, evidence: Evidence, verified?: true) => T;
      notAfter?: Deadline;
    },
  ): Promise<T> {
    const fence = fenceOf(options.notAfter, options.terminalRefusals);
    // Bind the original display ID alongside the stable principal. A refreshed
    // token can change the former without changing who owns the receipt.
    const binding = options.bindResponse;
    const attributed = typeof binding === 'object';
    const actor = attributed ? (getContext().userId ?? SERVICE_NAME) : undefined;
    const claim = await this.claim(
      endpoint,
      key,
      body,
      options.fingerprintVersion,
      fence,
      attributed,
    );
    if (claim.kind === 'REFUSED') {
      await options.mayReplay(undefined);
      throw claim.error;
    }
    if (claim.kind === 'REPLAY') {
      const refused = claim.status !== null && claim.status >= REFUSAL_STATUS_FLOOR;
      // Before anything of the record leaves: what a fresh request would be
      // refused, the replay is refused too.
      const evidence = await options.mayReplay(refused ? undefined : (claim.body as T));
      if (refused) {
        const error = replayedRefusal(endpoint, key, claim, options.terminalRefusals);
        if (fence && error.refusal === fence.refusal.refusal) {
          await fence.verifyRefusal(this.prisma.client);
        } else if (binding && claim.receipt === undefined) {
          // A legacy deadline can be proved independently above. Ownership
          // alone cannot establish that the provider declined this command.
          throw RastaError.internal('Missing idempotency refusal receipt');
        }
        throw error;
      }
      const recordedActor = attributed ? binding.recordedActor(evidence) : undefined;
      if (claim.receipt !== undefined) {
        if (!options.bindResponse || !options.stored) {
          throw RastaError.internal('Inconsistent idempotency receipt');
        }
        assertReceipt(claim.receipt, endpoint, key, claim.status, claim.body, recordedActor);
        return options.stored(claim.body as T, claim.status, evidence, true);
      }
      // Legacy keys have no receipt digest. Require direct attribution.
      if (attributed && recordedActor !== actor) {
        throw RastaError.internal('Inconsistent idempotency attribution');
      }
      return options.stored
        ? options.stored(claim.body as T, claim.status, evidence)
        : (claim.body as T);
    }
    const { token } = claim;

    let answered: { response: T } | undefined;
    const answer = new IdempotentAnswer<T>(
      async (tx, response) => {
        await refuseWhenPast(tx, fence);
        await this.complete(tx, endpoint, key, token, {
          responseStatus: successStatus,
          responseBody: response as object,
          ...(binding && {
            claimToken: receiptToken(
              token,
              getOrganizationId(),
              endpoint,
              key,
              successStatus,
              response,
              actor,
            ),
          }),
        });
        answered = { response };
      },
      async (tx, refusal) => {
        // An undeclared refusal is not one the store can replay: it is left
        // to the release below, and the effect it ends is never rolled back
        // for it.
        if (!declaredBy(options.terminalRefusals, refusal)) return;
        await refuseWhenPast(tx, fence);
        await this.complete(tx, endpoint, key, token, refusalRecord(token, endpoint, key, refusal));
      },
    );

    try {
      await work(answer);
    } catch (error) {
      if (fence && error === fence.refusal) {
        // The stalled work rolled back. Reacquire ownership before checking for
        // an earlier effect. Losing the claim cannot certify a deadline refusal.
        try {
          await this.withinBudget(endpoint, Date.now() + CLAIM_WAIT_MS, async (tx) => {
            const result = refusalRecord(token, endpoint, key, fence.refusal);
            await this.complete(tx, endpoint, key, token, result);
            await fence.verifyRefusal(tx);
          });
        } catch (failure) {
          await this.release(endpoint, key, token);
          throw failure;
        }
        throw error;
      }
      // Unconditional, and safe to be: an answer stored in a transaction that
      // committed left the row COMPLETED, which the release never removes —
      // whatever failed afterwards, a retry replays it. A transaction that
      // rolled back took its answer with it, and the key is freed.
      if (
        error instanceof TerminalRefusalError &&
        declaredBy(options.terminalRefusals, error) &&
        (await this.completeRefusal(endpoint, key, token, error))
      ) {
        throw error;
      }
      await this.release(endpoint, key, token);
      throw error;
    }
    if (!answered) {
      // A programming error: the work may have committed without its answer.
      // The claim stays IN_PROGRESS for its retention, so retries are refused
      // rather than run a second time.
      throw RastaError.internal(`Idempotent work for ${endpoint} did not store its answer`);
    }
    return answered.response;
  }

  /**
   * Records a terminal refusal as the key's completed outcome: its HTTP status
   * and the closed refusal name — nothing else (S-09). Returns whether it was
   * recorded; when not, the caller releases the key as it does for any other
   * error, because a refusal the store could not record is not one it can
   * replay.
   *
   * For a refusal that ends work with no effect. One that ends a transaction
   * which did change something — a declined refund returning its hold — is
   * recorded in that transaction through {@link IdempotentAnswer.refuse}, and
   * this then finds the row COMPLETED and matches nothing.
   */
  private async completeRefusal(
    endpoint: string,
    key: string,
    token: string,
    error: TerminalRefusalError,
  ): Promise<boolean> {
    const organizationId = getOrganizationId();
    try {
      const { count } = await this.prisma.client.idempotencyKey.updateMany({
        where: { organizationId, endpoint, key, claimToken: token, state: 'IN_PROGRESS' },
        data: { state: 'COMPLETED', ...refusalRecord(token, endpoint, key, error) },
      });
      return count === 1;
    } catch {
      return false;
    }
  }

  /**
   * Removes expired records. Called on the same timer as the other upkeep.
   *
   * Unscoped, and it has to be. The timer in `app.module.ts` runs outside any
   * request, so there is no tenant in context — and the tenant guard refuses a
   * `deleteMany` it cannot scope. Until this crossing was written the call
   * threw `Request has no organizationId` on every pass, into a `catch` that
   * exists so upkeep can never take the service down; the table therefore grew
   * without bound while the failure was invisible.
   *
   * Crossing the guard is safe here in a way it very rarely is: the predicate
   * is `expiresAt < now` and nothing else, so it can only ever remove records
   * that are already unusable — a key past its window is refused on read by
   * `claim()` regardless of who asks. It reads no tenant data and returns none.
   */
  async purgeExpired(): Promise<number> {
    const result = await runUnscoped(
      'expired idempotency records are platform upkeep, deleted by age alone and never by tenant',
      () =>
        this.prisma.client.idempotencyKey.deleteMany({
          where: { expiresAt: { lt: new Date() } },
        }),
    );
    return result.count;
  }
}

/**
 * A business refusal an endpoint treats as the final answer to its request: the
 * same key and body will never be answered otherwise, so the store records it
 * and replays it instead of releasing the key (docs/06 § 6.8).
 *
 * **Closed on purpose.** A refusal is a name this table declares, with the
 * error code and the fixed, author-written message it is answered with — the
 * store keeps the name and the status, never the thrown error's message,
 * context or any client input (S-09). Declare only a refusal that cannot turn
 * into success later: an insufficient balance can (a top-up), an unavailable
 * dependency can, a 5xx can — those stay released.
 */
export interface TerminalRefusal {
  code: ErrorCode;
  message: string;
}

export type TerminalRefusals = Readonly<Record<string, TerminalRefusal>>;

interface Deadline {
  readonly at: Date;
  readonly refusal: string;
  readonly verifyRefusal: (client: ExtendedPrismaClient) => Promise<void>;
}

/** A deadline for {@link IdempotencyStore.run}, with the refusal that answers past it. */
interface Fence {
  readonly notAfter: Date;
  readonly refusal: TerminalRefusalError;
  readonly verifyRefusal: Deadline['verifyRefusal'];
}

/** An undeclared refusal could never be replayed: a fault, before anything is claimed. */
function fenceOf(
  notAfter: Deadline | undefined,
  refusals: TerminalRefusals = {},
): Fence | undefined {
  if (!notAfter) return undefined;
  if (!isDeclared(refusals, notAfter.refusal) || Number.isNaN(notAfter.at.getTime())) {
    throw RastaError.internal('A deadline names a refusal its endpoint does not declare');
  }
  return {
    notAfter: notAfter.at,
    verifyRefusal: notAfter.verifyRefusal,
    refusal: new TerminalRefusalError(
      notAfter.refusal,
      refusals[notAfter.refusal] as TerminalRefusal,
    ),
  };
}

/** The check in the effect's transaction. Thrown, it rolls the effect back; the store records it. */
async function refuseWhenPast(tx: ExtendedPrismaClient, fence: Fence | undefined): Promise<void> {
  if (!fence) return;
  await tx.$queryRaw`SELECT set_config('idle_in_transaction_session_timeout', ${`${FENCE_COMMIT_IDLE_MS}ms`}, true)`;
  if ((await databaseNow(tx)) > fence.notAfter) throw fence.refusal;
}

/** A declared refusal: thrown by an endpoint's work, recorded and replayed by the store. */
export class TerminalRefusalError extends RastaError {
  constructor(
    readonly refusal: string,
    definition: TerminalRefusal,
    internalContext?: Record<string, unknown>,
  ) {
    super(definition.code, definition.message, { internalContext });
    this.name = 'TerminalRefusalError';
  }
}

/** Stores an answer in the transaction that applies the effect it answers for. */
type Store<A> = (tx: ExtendedPrismaClient, answer: A) => Promise<void>;

/**
 * How an idempotent command answers its key: **inside the transaction that
 * applies its effect**, built from the rows that transaction wrote (review of
 * #283, finding 2). The effect and the completed key then commit together, so
 * a failure after the commit — a read, a serialisation, a lost connection —
 * can only ever be answered by replaying what was applied, never by freeing
 * the key as if nothing had been.
 *
 * Call it as late in the transaction as possible: anything after it that fails
 * rolls the answer back with the effect, which is correct, but is wasted work.
 * A work that answers twice — a first transaction that rolled back, a second
 * that committed — leaves the later answer, which is the committed one.
 */
export class IdempotentAnswer<T> {
  constructor(
    private readonly storeResponse: Store<T>,
    private readonly storeRefusal: Store<TerminalRefusalError>,
  ) {}

  /** The success response — exactly what this request and every replay return. */
  respond(tx: ExtendedPrismaClient, response: T): Promise<void> {
    return this.storeResponse(tx, response);
  }

  /**
   * A declared terminal refusal the work throws **after** this transaction
   * commits, recorded with the effect that ended in it. An undeclared one is
   * ignored: the store releases the key for it as for any other error.
   */
  refuse(tx: ExtendedPrismaClient, refusal: TerminalRefusalError): Promise<void> {
    return this.storeRefusal(tx, refusal);
  }

  /**
   * The same answer for a service that returns its own result type: `view`
   * turns that result into the response, inside the same transaction.
   */
  map<R>(view: (result: R) => T): IdempotentAnswer<R> {
    return new IdempotentAnswer<R>(
      (tx, result) => this.storeResponse(tx, view(result)),
      this.storeRefusal,
    );
  }
}

/** What {@link IdempotencyStore.claim} reserved, or the stored answer it found. */
export type Claim =
  | { kind: 'PROCEED'; token: string }
  | { kind: 'REFUSED'; error: TerminalRefusalError }
  | { kind: 'REPLAY'; status: number | null; body: unknown; receipt?: string };

/**
 * The endpoint's own object checks, run again before a stored answer is
 * returned — as the caller now is, against the object as it now is (review of
 * #287, finding 1). Throws what a fresh request would be refused with: the
 * `NOT_FOUND` of an object the caller cannot see, the `403` of one it may see
 * but not act on. It never re-runs the transition: whether the command could
 * be applied again is not the question, who may see what it did is.
 *
 * `stored` is the success response being replayed, or `undefined` for a
 * recorded refusal. A route with no target in its path (creating a
 * transaction) has only the response to name its object.
 */
export type ReplayGuard<T, Evidence = void> = (stored: T | undefined) => Promise<Evidence>;

export interface BoundReceiptOptions<T, Evidence> {
  mayReplay: ReplayGuard<T, Evidence>;
  bindResponse: true | { recordedActor: (evidence: Evidence) => string };
  terminalRefusals?: TerminalRefusals;
  stored: (answer: T, status: number | null, evidence: Evidence, verified?: true) => T;
}

/**
 * Who sent this request, as the record binds it: for a person the verified
 * token's stable identity — issuer and subject — and for a service call the
 * calling service. The acting organization and the endpoint are the record's
 * primary key; the target is in the request hash ({@link targeted}). Roles are
 * not part of it: they are what the replay guard asks about, as they are now.
 *
 * **Not the platform user id** (review of #287 r2, finding 1). `userId` is
 * `rasta_uid` when the token carries it and the IdP subject when it does not
 * (`AuthGuard`), so the same person's token gaining or losing that claim on a
 * refresh made two actors of one, and their retry was refused `409
 * IDEMPOTENCY_KEY_REUSED` instead of answered. The platform id stays what it
 * was: the attribution an endpoint writes (`settledBy`, `postedBy`, …).
 */
export function requestActor(): Record<string, string | null> {
  const context = getContext();
  if (context.authType === 'SERVICE') {
    return { authType: context.authType, callerService: context.callerService ?? null };
  }
  return {
    authType: context.authType,
    issuer: context.issuer ?? null,
    subject: context.subject ?? null,
  };
}

/** A stored status at or above this is a recorded refusal, not a response body. */
const REFUSAL_STATUS_FLOOR = 400;

function isDeclared(refusals: TerminalRefusals, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(refusals, name);
}

function declaredBy(refusals: TerminalRefusals | undefined, error: TerminalRefusalError): boolean {
  return refusals !== undefined && isDeclared(refusals, error.refusal);
}

/**
 * The error a recorded refusal is answered with. A stored name the endpoint no
 * longer declares is a fault, answered as a server error — never as a success
 * and never as a refusal nobody can name.
 */
function replayedRefusal(
  endpoint: string,
  key: string,
  { body: stored, status, receipt }: { body: unknown; status: number | null; receipt?: string },
  refusals: TerminalRefusals = {},
): TerminalRefusalError {
  const name =
    typeof stored === 'object' &&
    stored !== null &&
    Object.keys(stored).length === 1 &&
    Object.hasOwn(stored, 'refusal')
      ? (stored as { refusal?: unknown }).refusal
      : undefined;
  if (typeof name === 'string' && isDeclared(refusals, name)) {
    const definition = refusals[name] as TerminalRefusal;
    if (ERROR_STATUS[definition.code] === status) {
      const error = new TerminalRefusalError(name, definition);
      if (receipt !== undefined) {
        const [nonce] = receipt.split(':');
        if (!nonce || receipt !== refusalRecord(nonce, endpoint, key, error).claimToken) {
          throw RastaError.internal('Inconsistent idempotency refusal receipt');
        }
      }
      return error;
    }
  }
  throw RastaError.internal('Inconsistent recorded refusal');
}

/**
 * How many times one `claim` tries to reserve a key it keeps finding vanished
 * or expired. A few is plenty: each retry means another request changed the
 * row in between, and the answer after the last is the in-flight 409.
 */
const CLAIM_ATTEMPTS = 3;

/** PostgreSQL's `lock_not_available`, raised when `lock_timeout` elapses. */
const LOCK_NOT_AVAILABLE = '55P03';

/** An attempt that reserved nothing and must be made again. */
const RETRY_CLAIM = Symbol('retry-claim');

/** `Retry-After` on the in-flight 409, as docs/06 § 6.8 states it. */
const IN_FLIGHT_RETRY_AFTER_SECONDS = 1;

/**
 * Nothing derived from the key (S-09, review of #135): a truncated SHA-256 of
 * a client-chosen key is guessable when the key has little entropy. The
 * endpoint and the request's correlationId locate the clash. The wait is the
 * typed field the exception filter sends as `Retry-After`, not context.
 */
function inFlight(endpoint: string): RastaError {
  return new RastaError('CONFLICT', 'This request is already being processed; retry shortly', {
    internalContext: { endpoint },
    retryAfterSeconds: IN_FLIGHT_RETRY_AFTER_SECONDS,
  });
}

/**
 * The claim this request took is no longer `IN_PROGRESS` — it outlived its
 * retention and was purged, perhaps taken over by a retry — so its work must
 * not commit. Retryable: the key is either free again or another request's,
 * and a retry learns which.
 */
function claimLost(endpoint: string): RastaError {
  return new RastaError(
    'CONFLICT',
    'This request took too long and its Idempotency-Key lapsed; retry shortly',
    { internalContext: { endpoint }, retryAfterSeconds: IN_FLIGHT_RETRY_AFTER_SECONDS },
  );
}

/**
 * The request identity of a route that acts on one resource.
 *
 * The endpoint a key is stored under is the route **template** —
 * `POST /v1/transactions/:id/refund` — so that the replay metric's label set
 * stays bounded. That leaves the target id to the body hash, and a route that
 * hashed only its DTO made two different resources the same request: key K
 * with the same reason, reused on a second transaction, replayed the first
 * transaction's response and never touched the second. Folding the id in
 * turns that into the documented `409 IDEMPOTENCY_KEY_REUSED` (docs/06 § 6.8).
 *
 * With no body it is `{ id }` exactly, which is what `authorise-settlement`
 * already hashed — so its stored keys still match after this change.
 */
export function targeted(id: string, body?: unknown): { id: string; body?: unknown } {
  return body === undefined ? { id } : { id, body };
}

/**
 * Canonical hash of a request body.
 *
 * Keys are sorted recursively so that `{a:1,b:2}` and `{b:2,a:1}` — the same
 * request, serialised by two different clients — produce the same hash and are
 * therefore recognised as a retry rather than refused as a key reused with a
 * different body (docs/06 § 6.8).
 *
 * Exported as a free function so the canonicalisation can be tested without a
 * database: it is the part most likely to be quietly wrong, and the failure
 * mode is a legitimate retry being rejected with 409.
 */
export function hashRequestBody(body: unknown): string {
  return createHash('sha256').update(canonicalise(body)).digest('hex');
}

/**
 * Stable JSON with recursively sorted object keys.
 *
 * `bigint` cannot appear in a parsed request body, and every amount in this
 * API is a string, so no BigInt-aware replacer is needed here.
 *
 * Every own key is kept, whatever its name: the sorted copies have no
 * prototype (`Object.create(null)`). Assigned into a plain `{}`, a
 * `"__proto__"` key would set the copy's prototype instead of becoming a key,
 * `JSON.stringify` would drop it, and two different bodies would hash alike —
 * the second replaying the first's response instead of being refused as
 * `IDEMPOTENCY_KEY_REUSED` (#194).
 */
function canonicalise(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const sorted = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(source).sort()) sorted[key] = sortKeys(source[key]);
    return sorted;
  }
  return value;
}

/** A `lock_timeout` that elapsed, as Prisma reports it. */
function isLockTimeout(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const meta = (error as { meta?: { code?: unknown } }).meta;
  if (meta?.code === LOCK_NOT_AVAILABLE) return true;
  const message = (error as { message?: unknown }).message;
  return typeof message === 'string' && message.includes('lock timeout');
}
