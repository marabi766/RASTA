import { Inject, Injectable } from '@nestjs/common';
import {
  runWithContext,
  withinDeadline,
  type OutboxStopOptions,
  type RequestContext,
} from '@rasta/nest-common';
import { withSpan } from '@rasta/observability';
import type { Logger } from '@rasta/logging';
import { ulid } from 'ulid';
import { PrismaService } from '../prisma/prisma.service';
import { EventPublisher } from '../events/publisher';
import { DOCUMENT_EVENTS } from '../events/events';
import { ENV, LOGGER, MALWARE_SCANNER, OBJECT_STORAGE } from '../tokens';
import { SERVICE_NAME, type DocumentEnv } from '../config/env';
import { DOCUMENT_CLASSES } from '../content/policy';
import { matchesSealedObjectKey } from '../storage/object-key';
import type { ObjectStorage } from '../storage/storage.port';
import {
  scanDurationSeconds,
  scanFailuresTotal,
  scanPendingOldestAgeSeconds,
  scanPendingTotal,
  scanRetriesTotal,
  scanSignatureAgeSeconds,
  scanVerdictsTotal,
  scannerUp,
} from '../observability/metrics';
import type { MalwareScanner, ScanResult } from './scanner.port';
import { ScanRepository, type ClaimedDocument } from './scan.repository';
import { backoffMs, decideTransition, stateOf } from './transitions';

/**
 * The part of a shutdown deadline kept for handing claims back when the scan
 * in flight has not finished by it: one `UPDATE` on this worker's own rows.
 */
export const SCAN_RELEASE_BOUND_MS = 1000;

/**
 * The asynchronous scan lifecycle (ADR-014 step 4, ADR-049).
 *
 * ## Why scanning is not part of finalization
 *
 * It used to be: `finalize` called the scanner inline and wrote the verdict
 * with the row. That was tolerable only because the scanner did nothing. A
 * real engine turns it into streaming tens of megabytes through clamd while an
 * HTTP client holds a connection open, which makes every registration as slow
 * as the slowest object queued ahead of it, ties the gateway's timeout to the
 * scanner's throughput, and loses the verdict entirely if the client hangs up.
 * ADR-014 specified an asynchronous scan from the start; a real scanner makes
 * it mandatory.
 *
 * The consequence a reader should hold onto: **a freshly registered document is
 * `PENDING` and is not downloadable**, for as long as the queue takes. That is
 * the fail-closed direction. A scanner outage makes new documents unavailable;
 * it never makes them available.
 *
 * ## Idempotency and concurrency, concretely
 *
 * Everything rests on two conditional writes in `ScanRepository`. A worker
 * claims with `FOR UPDATE SKIP LOCKED` and stamps a lease; every write-back
 * requires the state to still be `PENDING` **and** the lease to still be its
 * own. So:
 *
 *   - Two replicas never claim the same document in the same instant.
 *   - A worker that stalls past its lease loses the write, and the verdict
 *     reached by whoever took over stands. There is no last-writer-wins.
 *   - A document scanned twice — a stalled worker returning, a retry above
 *     the queue — records one verdict and enqueues its events once, because
 *     the second write matches zero rows and the events are enqueued inside
 *     the same transaction as the write that won.
 *
 * The events are the part that would be hard to fix after the fact: a second
 * `VIRUS_DETECTED` reaches notification-service, which treats it as critical.
 */
@Injectable()
export class ScanWorker {
  /**
   * This worker's lease identity, minted per process.
   *
   * A ULID rather than a hostname: two replicas on one host, or a pod that
   * restarted and kept its name, would otherwise share an identity and each
   * accept the other's stale write-back — the exact race the lease exists to
   * stop.
   */
  private readonly owner = `scan-${ulid()}`;

  private timer?: NodeJS.Timeout;
  /** A tick is in flight. Guards against overlapping polls. */
  private running = false;
  /** The batch in flight, for a stop to wait on. */
  private inFlight?: Promise<number>;
  /** The stop in progress or done, since the last `start()`. */
  private stopping?: Promise<void>;
  /** The poll timer is armed. */
  private polling = false;
  /**
   * `stop()` has been called and claimed work should be handed back.
   *
   * Deliberately **not** the inverse of `polling`. It started life as a
   * `stopped` flag initialised to `true`, which meant a worker that was never
   * `start()`ed — an operator draining the queue by hand, or a test driving
   * `tick()` directly, both of which this class documents as supported —
   * claimed a batch and immediately released every document without scanning
   * it. The queue never moved and the claim/release churned forever.
   */
  private shuttingDown = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly scans: ScanRepository,
    private readonly events: EventPublisher,
    @Inject(ENV) private readonly env: DocumentEnv,
    @Inject(OBJECT_STORAGE) private readonly storage: ObjectStorage,
    @Inject(MALWARE_SCANNER) private readonly scanner: MalwareScanner,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  start(): void {
    if (this.polling) return;
    if (!this.env.DOCUMENT_SCAN_WORKER_ENABLED) {
      this.logger.warn(
        { scanner: this.scanner.name },
        'The scan worker is disabled; documents will stay PENDING and undownloadable',
      );
      return;
    }

    this.polling = true;
    this.shuttingDown = false;
    this.stopping = undefined;
    this.timer = setInterval(() => {
      if (this.shuttingDown) return;
      void this.tick();
    }, this.env.DOCUMENT_SCAN_POLL_INTERVAL_MS);
    this.timer.unref?.();
  }

  /**
   * Stops polling at once and waits for the batch in flight — at most until
   * `deadlineAt`, the shutdown's shared deadline (`OutboxShutdown`, which calls
   * this in Nest's destroy phase beside the relay and the purge; Codex r3 on
   * #247). A scan can take `DOCUMENT_SCAN_TIMEOUT_MS` (60 s by default), longer
   * than the whole shutdown, so waiting for it unbounded ran the process into
   * its forced exit mid-scan.
   *
   * At the deadline the batch is abandoned cleanly: every claim this worker
   * holds, the document being scanned included, goes back to the queue
   * ({@link ScanRepository.releaseAllHeld}), so another instance takes it at
   * once and this one's late write-back matches nothing. The release has its
   * own slice of the budget ({@link SCAN_RELEASE_BOUND_MS}) before the deadline;
   * if it does not finish, the lease still expires after
   * `DOCUMENT_SCAN_LEASE_SECONDS` and the document is claimable again — never
   * stranded.
   *
   * Without a deadline (an operator's or a test's own stop) it waits for the
   * batch, as before. One stop per `start()`: a second call joins the first.
   */
  stop(options: OutboxStopOptions = {}): Promise<void> {
    this.stopping ??= this.halt(options.deadlineAt);
    return this.stopping;
  }

  private async halt(deadlineAt: number | undefined): Promise<void> {
    this.shuttingDown = true;
    this.polling = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;

    const current = this.inFlight;
    if (!current) return;
    if (deadlineAt === undefined) {
      await current;
      return;
    }
    const waitMs = deadlineAt - Date.now() - SCAN_RELEASE_BOUND_MS;
    if ((await withinDeadline(current, waitMs)) === 'finished') return;

    let released: number | undefined;
    const release = this.scans.releaseAllHeld(this.owner).then(
      (count) => {
        released = count;
      },
      (error: unknown) => {
        this.logger.warn({ err: error }, 'The stopping scan worker could not release its claims');
      },
    );
    await withinDeadline(release, Math.min(SCAN_RELEASE_BOUND_MS, deadlineAt - Date.now()));
    this.logger.warn(
      {
        released: released ?? null,
        leaseSeconds: this.env.DOCUMENT_SCAN_LEASE_SECONDS,
      },
      'Scan still running at the shutdown deadline; abandoned. Its claims went back to the ' +
        'queue (released: null = not confirmed, the lease expires instead)',
    );
  }

  /**
   * Scans one batch.
   *
   * Guards only against *overlapping* ticks. It deliberately does not require
   * the worker to be started, so an operator can drain the queue by hand
   * during an incident and a test can drive it deterministically instead of
   * racing a poll interval.
   */
  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;

    const work = this.scanBatch();
    this.inFlight = work;
    try {
      return await work;
    } finally {
      this.running = false;
      this.inFlight = undefined;
    }
  }

  private async scanBatch(): Promise<number> {
    try {
      const batch = await this.scans.claim({
        owner: this.owner,
        limit: this.env.DOCUMENT_SCAN_BATCH_SIZE,
        leaseSeconds: this.env.DOCUMENT_SCAN_LEASE_SECONDS,
      });

      for (const document of batch) {
        if (this.shuttingDown) {
          // Shutting down. Put the rest back rather than holding leases until
          // they expire, so a rolling deploy does not pause the queue.
          await this.scans.releaseIfHeld(document.id, this.owner);
          continue;
        }
        await this.process(document);
      }

      return batch.length;
    } catch (error) {
      // A failure to *claim* is an infrastructure problem, not a document
      // problem. Logged and swallowed: the next tick retries, and throwing out
      // of a timer callback would take the process down over a transient
      // database blip.
      this.logger.error({ err: error }, 'The scan worker could not claim work');
      return 0;
    }
  }

  /** Refreshes the queue and scanner gauges. Never throws. */
  async sampleGauges(): Promise<void> {
    try {
      scanPendingTotal.set({ service: SERVICE_NAME }, await this.scans.pendingCount());
      scanPendingOldestAgeSeconds.set(
        { service: SERVICE_NAME },
        await this.scans.oldestPendingAgeSeconds(),
      );

      const health = await this.scanner.health();
      scannerUp.set({ service: SERVICE_NAME, engine: health.engine }, health.available ? 1 : 0);
      if (health.signatureAgeSeconds !== null) {
        scanSignatureAgeSeconds.set(
          { service: SERVICE_NAME, engine: health.engine },
          health.signatureAgeSeconds,
        );
      }
    } catch (error) {
      // Upkeep must never take the service down, and a metric that failed to
      // update is not a reason to stop scanning.
      this.logger.debug({ err: error }, 'Scan gauge sampling failed');
    }
  }

  // -------------------------------------------------------------------------
  // One document
  // -------------------------------------------------------------------------

  private async process(document: ClaimedDocument): Promise<void> {
    // A correlation id per scan, so the claim, the stream, the verdict and the
    // event it produced are one searchable thread. The worker has no incoming
    // request to inherit one from, so it mints its own and carries the tenant
    // the document belongs to — which is what makes a per-tenant investigation
    // possible without a per-tenant metric label.
    const context: RequestContext = {
      correlationId: `scan-${ulid()}`,
      requestId: `scan-${ulid()}`,
      organizationId: document.organizationId,
      // The scanner acts *for* a tenant; it is not a *member* of one. Empty is
      // the honest answer, and it is what keeps a background worker outside
      // every membership-based check (see `isMemberOfOrganization`).
      organizationIds: [],
      userId: SERVICE_NAME,
      roles: [],
      authType: 'SERVICE',
      callerService: SERVICE_NAME,
      startedAt: Date.now(),
    };

    await runWithContext(context, async () => {
      const startedAt = Date.now();

      const result = await withSpan('document.scan', async () => this.runScan(document), {
        attributes: {
          // Safe attributes only. No document id, no object key, no
          // filename: a trace is retained and searchable, and ADR-014 keeps
          // the object key inside this service on purpose.
          'rasta.document.class': document.documentClass,
          'rasta.document.size_bytes': document.sizeBytes,
          'rasta.scan.engine': this.scanner.name,
          'rasta.scan.attempt': document.scanAttempts + 1,
        },
      });

      const decision = decideTransition({
        result,
        scanner: this.scanner,
        previousAttempts: document.scanAttempts,
        maxAttempts: this.env.DOCUMENT_SCAN_MAX_ATTEMPTS,
      });

      await withSpan('document.scan.persist', async () => this.persist(document, result, decision));

      scanDurationSeconds.observe(
        { service: SERVICE_NAME, verdict: stateOf(decision) },
        (Date.now() - startedAt) / 1000,
      );
    });
  }

  /** A queue lease authorizes work on the row, not access to an arbitrary object. */
  private async runScan(document: ClaimedDocument): Promise<ScanResult> {
    const { objectKey, organizationId } = document;
    const documentClass = DOCUMENT_CLASSES.find((value) => value === document.documentClass);
    if (!documentClass || !matchesSealedObjectKey(objectKey, organizationId, documentClass)) {
      // Retrying cannot repair a mismatched key. Use the normal leased verdict and outbox.
      return {
        verdict: 'FAILED',
        engine: this.scanner.name,
        engineVersion: null,
        signatureVersion: null,
        signatureAgeSeconds: null,
        signature: null,
        failureReason: 'OBJECT_UNREADABLE',
        retryable: false,
        scannedAt: new Date(),
      };
    }

    return this.scanner.scan({
      // Opened lazily, inside its own span, and only if the scanner gets past
      // its size and freshness checks — so an oversized object is refused
      // without a byte leaving storage.
      open: () =>
        withSpan('document.scan.fetch', async () =>
          this.storage.openReadStream({
            objectKey,
            maxBytes: this.env.DOCUMENT_SCAN_MAX_BYTES,
          }),
        ),
      sizeBytes: document.sizeBytes,
      contentType: document.contentType,
    });
  }

  /**
   * Records the outcome and, if this worker won the write, its events.
   *
   * The events are enqueued inside the same transaction as the state change
   * and only when the conditional update matched, which is what makes
   * "duplicate processing has one domain effect" true rather than likely
   * (AGENTS.md A-08, A-09).
   */
  private async persist(
    document: ClaimedDocument,
    result: ScanResult,
    decision: ReturnType<typeof decideTransition>,
  ): Promise<void> {
    if (decision.kind === 'RETRY') {
      const delay = backoffMs(
        decision.attempt,
        this.env.DOCUMENT_SCAN_RETRY_BASE_MS,
        this.env.DOCUMENT_SCAN_RETRY_MAX_MS,
      );
      const reason = result.failureReason ?? 'PROTOCOL_ERROR';

      const won = await this.prisma.transaction((tx) =>
        this.scans.rescheduleIfHeld(tx, {
          documentId: document.id,
          owner: this.owner,
          nextAttemptAt: new Date(Date.now() + delay),
        }),
      );

      if (won) {
        scanRetriesTotal.inc({ service: SERVICE_NAME, reason });
        scanFailuresTotal.inc({ service: SERVICE_NAME, reason });
        this.logger.warn(
          {
            documentId: document.id,
            organizationId: document.organizationId,
            reason,
            attempt: decision.attempt,
            retryInMs: delay,
          },
          'Scan attempt failed and will be retried',
        );
      }
      return;
    }

    const scanState = stateOf(decision) as 'CLEAN' | 'INFECTED' | 'FAILED';
    const signature = decision.kind === 'INFECTED' ? decision.signature : null;
    const failureReason = decision.kind === 'FAILED' ? decision.reason : null;

    const won = await this.prisma.transaction(async (tx) => {
      const applied = await this.scans.completeIfHeld(tx, {
        documentId: document.id,
        owner: this.owner,
        scanState,
        engine: result.engine,
        engineVersion: result.engineVersion ?? null,
        signatureVersion: result.signatureVersion ?? null,
        signature,
        failureReason,
        // Written with the verdict, never after it. The database refuses an
        // INFECTED row that carries no quarantine record, so there is no
        // instant in which a document is known infected and undecided.
        quarantineReason:
          decision.kind === 'INFECTED'
            ? `Malware signature ${decision.signature} detected by ${result.engine}; ` +
              'the object is retained as evidence and is permanently undownloadable'
            : null,
        scannedAt: result.scannedAt,
      });

      // Lost the race, or the document already has a verdict. Nothing is
      // written and nothing is published — the worker that won did both.
      if (!applied) return false;

      await this.events.enqueue(tx, {
        eventName: DOCUMENT_EVENTS.DOCUMENT_SCANNED,
        aggregateId: document.id,
        organizationId: document.organizationId,
        payload: {
          documentId: document.id,
          organizationId: document.organizationId,
          documentClass: document.documentClass,
          scanState,
          engine: result.engine,
          // `?? null` rather than passed through. The published contract makes
          // these nullable, so "absent" and "null" mean the same thing — but
          // Zod distinguishes them, and an implementation of the port that
          // simply omitted an optional field would fail validation inside the
          // transaction and take the whole tick down with it. A scanner is
          // external code from this boundary's point of view; a field it left
          // out should degrade to a recorded verdict, not to a stalled queue.
          engineVersion: result.engineVersion ?? null,
          signatureVersion: result.signatureVersion ?? null,
          failureReason,
          scannedAt: result.scannedAt.toISOString(),
        },
      });

      if (decision.kind === 'INFECTED') {
        // `decideTransition` has already refused an infection reported by a
        // scanner that inspects nothing, so by construction only a real
        // finding reaches here. The assertion stays as the last thing between
        // a fabricated security finding and a topic notification-service
        // treats as critical — but it is deliberately not where the rule
        // lives: a throw inside this transaction rolls back the batch and
        // parks the document, which is why the decision was moved up.
        if (!this.scanner.inspectsContent) {
          throw new Error('An infection was reported by a scanner that inspects nothing');
        }

        await this.events.enqueue(tx, {
          eventName: DOCUMENT_EVENTS.VIRUS_DETECTED,
          aggregateId: document.id,
          organizationId: document.organizationId,
          payload: {
            documentId: document.id,
            organizationId: document.organizationId,
            engine: result.engine,
            engineVersion: result.engineVersion ?? null,
            signature: decision.signature,
            detectedAt: result.scannedAt.toISOString(),
          },
        });
      }

      return true;
    });

    if (!won) {
      this.logger.debug(
        { documentId: document.id, verdict: scanState },
        'A scan result was discarded because another worker had already recorded one',
      );
      return;
    }

    scanVerdictsTotal.inc({ service: SERVICE_NAME, verdict: scanState });
    if (failureReason) {
      scanFailuresTotal.inc({ service: SERVICE_NAME, reason: failureReason });
    }

    if (decision.kind === 'INFECTED') {
      // Logged at `warn` with the signature name and no file content: the
      // signature is a database entry name, and the filename, the object key
      // and the bytes are all deliberately absent (AGENTS.md S-09).
      this.logger.warn(
        {
          documentId: document.id,
          organizationId: document.organizationId,
          engine: result.engine,
          signature: decision.signature,
        },
        'Malware detected; the document is quarantined and permanently undownloadable',
      );
    } else if (decision.kind === 'FAILED') {
      this.logger.error(
        {
          documentId: document.id,
          organizationId: document.organizationId,
          reason: failureReason,
          attempts: document.scanAttempts + 1,
        },
        'Scanning failed terminally; the document stays undownloadable',
      );
    }
  }
}
