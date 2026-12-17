import { Inject, Injectable, Logger } from '@nestjs/common';
import { loadProvinceProfile, type ProvinceProfile } from '@rasta/config';
import { RastaError, getContext, getOrganizationId } from '@rasta/nest-common';
import type { Document } from '../generated/prisma';
import { PrismaService } from '../prisma/prisma.service';
import { EventPublisher, ID_PREFIX, newId } from '../events/publisher';
import { DOCUMENT_EVENTS } from '../events/events';
import { ENV, OBJECT_STORAGE, PROVINCE_PROFILE } from '../tokens';
import { SERVICE_NAME, type DocumentEnv } from '../config/env';
import { ObjectChangedError, type ObjectStorage } from '../storage/storage.port';
import {
  buildObjectKey,
  buildSealedObjectKey,
  matchesSealedObjectKey,
  matchesStagingObjectKey,
} from '../storage/object-key';
import { MAGIC_PREFIX_BYTES, declarationMatches, detectMime } from '../content/magic-number';
import {
  DOCUMENT_CLASSES,
  assertDeclarationAllowed,
  assertObjectAllowed,
  sanitizeFilename,
  type DocumentClass,
} from '../content/policy';
import {
  assertCanHandleDocuments,
  assertDocumentReadable,
  assertDocumentWritable,
  assertIntentRedeemable,
} from '../access/access';
import {
  documentsDeletedTotal,
  documentsFinalizedTotal,
  downloadUrlsIssuedTotal,
  downloadUrlsRefusedTotal,
  storageOperationSeconds,
  uploadUrlsIssuedTotal,
} from '../observability/metrics';
import type {
  DeleteDocumentDto,
  DocumentView,
  FinalizeDocumentDto,
  ListDocumentsQuery,
  RequestUploadUrlDto,
} from './dto';
import { DocumentRepository } from './document.repository';
import { canDownload, type DownloadDecision } from './download-policy';

/**
 * The document lifecycle.
 *
 * ## The file is never here
 *
 * ADR-014's central rule, and the reason this class has no upload method: the
 * client is handed a signed URL and uploads straight to storage. The only
 * bytes this service ever holds are the {@link MAGIC_PREFIX_BYTES}-byte header
 * it reads back to establish what the object actually is — a header, not a
 * document.
 *
 * ## Why finalize is a separate call
 *
 * Because the upload does not go through us, we cannot know it happened. The
 * client tells us, and we verify rather than believe: the object must exist,
 * its size comes from storage metadata, and its type comes from its bytes.
 * ADR-014 names the cost of this split honestly — an object can be uploaded
 * and never finalized, leaving it orphaned — and that is a cleanup job, not a
 * correctness problem, because an unfinalized object has no metadata row and
 * is therefore invisible and undownloadable.
 */
@Injectable()
export class DocumentService {
  private readonly logger = new Logger(DocumentService.name);
  private readonly visibleClasses: readonly DocumentClass[];

  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: DocumentRepository,
    private readonly events: EventPublisher,
    @Inject(ENV) private readonly env: DocumentEnv,
    @Inject(OBJECT_STORAGE) private readonly storage: ObjectStorage,
    @Inject(PROVINCE_PROFILE) profile: ProvinceProfile = loadProvinceProfile(),
    // No scanner here any more. Scanning left the request path with ADR-049,
    // and the view now derives "was this inspected" from the row rather than
    // from whichever implementation happens to be bound today.
  ) {
    const insurance = profile.modules.includes('insurance');
    this.visibleClasses = DOCUMENT_CLASSES.filter(
      (kind) => insurance || kind !== 'INSURANCE_POLICY',
    );
  }

  // =========================================================================
  // 1. Upload intent
  // =========================================================================

  /**
   * Issues permission to upload one object.
   *
   * The object key is generated here and never leaves this service in a form
   * the client can act on: the client receives a signed URL that already
   * contains it, and finalizes by intent id. That is what makes key
   * substitution structurally impossible rather than merely checked.
   */
  async requestUploadUrl(dto: RequestUploadUrlDto): Promise<{
    uploadIntentId: string;
    uploadUrl: string;
    expiresAt: Date;
    maxBytes: number;
  }> {
    assertCanHandleDocuments();

    const organizationId = getOrganizationId();
    const actor = getContext().userId ?? SERVICE_NAME;
    const { documentClass, sizeBytes: declaredSizeBytes } = dto;
    if (!this.visibleClasses.includes(documentClass)) {
      throw RastaError.forbidden('This document class is disabled');
    }

    // The client's claims, checked before a credential is issued.
    assertDeclarationAllowed(
      documentClass,
      dto.contentType,
      declaredSizeBytes,
      this.env.DOCUMENT_MAX_BYTES,
    );

    const objectKey = buildObjectKey(organizationId, documentClass);
    const expiresAt = new Date(Date.now() + this.env.DOCUMENT_UPLOAD_INTENT_TTL_SECONDS * 1000);

    const intentId = newId(ID_PREFIX.uploadIntent);
    const declaredContentType = dto.contentType.trim().toLowerCase();
    const declaredFilename = sanitizeFilename(dto.filename);

    // Signed first, recorded second (Codex #114 R1-5). Signing has no side
    // effect — the URL is not handed to anybody until the intent and its
    // audit record have committed — so a signer that fails leaves no intent
    // and no `UPLOAD_INTENT_ISSUED` claiming a permission nobody received.
    const uploadUrl = await this.timeStorage('createUploadUrl', () =>
      this.storage.createUploadUrl({
        objectKey,
        contentType: declaredContentType,
        // Bound into the signature, the same way the content type is: an
        // upload that sends a different number of bytes than this fails at
        // storage rather than being accepted and caught later at finalize.
        contentLength: declaredSizeBytes,
        // The URL is shorter-lived than the intent: a client that uploaded at
        // the last second can still finalize, but the credential itself is
        // gone.
        expiresInSeconds: this.env.DOCUMENT_SIGNED_URL_TTL_SECONDS,
      }),
    );

    // The intent row and its audit record commit together (AGENTS.md S-06,
    // A-08). If this fails, the signed URL above is simply never returned, and
    // `finalize` would refuse it anyway: it redeems intents, not keys.
    await this.prisma.transaction(async (tx) => {
      const created = await this.repository.createIntent(tx, {
        id: intentId,
        organizationId,
        objectKey,
        documentClass,
        declaredContentType,
        declaredSizeBytes,
        declaredFilename,
        expiresAt: new Date(expiresAt),
        createdBy: actor,
      });

      // Only a fresh, unredeemed row matching the signed request can authorize
      // the audit event and release of the credential after commit.
      if (
        !created ||
        created.id !== intentId ||
        created.organizationId !== organizationId ||
        created.createdBy !== actor ||
        created.objectKey !== objectKey ||
        created.documentClass !== documentClass ||
        created.declaredContentType !== declaredContentType ||
        created.declaredSizeBytes !== declaredSizeBytes ||
        created.declaredFilename !== declaredFilename ||
        !(created.expiresAt instanceof Date) ||
        created.expiresAt.getTime() !== expiresAt.getTime() ||
        expiresAt.getTime() <= Date.now() ||
        !(created.createdAt instanceof Date) ||
        !Number.isFinite(created.createdAt.getTime()) ||
        created.createdAt >= expiresAt ||
        created.state !== 'ISSUED' ||
        created.consumedAt !== null ||
        created.consumedDocumentId !== null
      ) {
        throw RastaError.internal('The upload intent does not match the request');
      }

      await this.events.enqueue(tx, {
        eventName: DOCUMENT_EVENTS.UPLOAD_INTENT_ISSUED,
        aggregateId: intentId,
        organizationId,
        payload: {
          uploadIntentId: intentId,
          organizationId,
          documentClass,
          declaredContentType,
          declaredSizeBytes,
          requestedBy: actor,
          issuedAt: created.createdAt.toISOString(),
          expiresAt: expiresAt.toISOString(),
        },
      });
    });

    uploadUrlsIssuedTotal.inc({ service: SERVICE_NAME, document_class: documentClass });

    return {
      uploadIntentId: intentId,
      uploadUrl,
      expiresAt,
      maxBytes: Math.min(
        this.env.DOCUMENT_MAX_BYTES,
        // Echoed so a client can enforce the same ceiling before uploading.
        declaredSizeBytes,
      ),
    };
  }

  // =========================================================================
  // 2. Finalize
  // =========================================================================

  /**
   * Confirms the object and registers the document.
   *
   * Everything the client told us at intent time is re-checked against what
   * storage actually holds. A client that declared a PDF and uploaded an HTML
   * page is refused here — which is the case the extension and the header
   * cannot catch, and the reason ADR-014 asks for magic-number inspection.
   */
  async finalize(dto: FinalizeDocumentDto): Promise<DocumentView> {
    assertCanHandleDocuments();

    const organizationId = getOrganizationId();
    const actor = getContext().userId ?? SERVICE_NAME;

    const intent = await this.repository.findIntent(dto.uploadIntentId);
    // The unrecognised id is the client's text: not logged (S-09).
    if (!intent || intent.id !== dto.uploadIntentId) throw RastaError.notFound('UploadIntent');

    // Object-level authorization before anything is read from storage.
    assertIntentRedeemable(intent);
    // A profile change also applies to outstanding intents and successful retries.
    if (!this.visibleClasses.includes(intent.documentClass))
      throw RastaError.notFound('UploadIntent');

    // Omission means an unowned document, including on retries.
    const owner = {
      ownerResourceType: dto.ownerResourceType ?? null,
      ownerResourceId: dto.ownerResourceId ?? null,
    };

    // Only replay the document linked back to this intent for the same owner.
    if (intent.state === 'CONSUMED') {
      if (!intent.consumedDocumentId) {
        throw RastaError.internal('A consumed upload intent names no document');
      }
      const existing = await this.repository.findById(intent.consumedDocumentId);
      if (!existing) throw RastaError.internal('The document this intent produced is missing');
      if (
        existing.organizationId !== intent.organizationId ||
        existing.documentClass !== intent.documentClass ||
        existing.uploadIntentId !== intent.id ||
        existing.ownerResourceType !== owner.ownerResourceType ||
        existing.ownerResourceId !== owner.ownerResourceId
      ) {
        throw RastaError.notFound('UploadIntent');
      }
      return toView(existing);
    }

    if (intent.state === 'EXPIRED' || intent.expiresAt.getTime() <= Date.now()) {
      // Marked rather than merely reported, so a later attempt sees the state
      // rather than re-deriving it from a clock that may have moved.
      await this.repository.markIntentExpired(intent.id);
      throw RastaError.businessRule('This upload intent has expired', {
        uploadIntentId: intent.id,
      });
    }

    if (!matchesStagingObjectKey(intent.objectKey, intent.organizationId, intent.documentClass)) {
      throw RastaError.forbidden('This upload intent cannot be finalized');
    }

    const metadata = await this.timeStorage('head', () => this.storage.head(intent.objectKey));
    if (!metadata) {
      throw RastaError.businessRule('No object was uploaded for this intent', {
        uploadIntentId: intent.id,
      });
    }

    if (!metadata.etag) {
      // Every object a normal PUT produces carries one; without it there is
      // nothing to pin the seal to, and sealing without that guarantee is
      // exactly the gap this method exists to close.
      throw RastaError.businessRule('The uploaded object carries no verifiable checksum', {
        uploadIntentId: intent.id,
      });
    }

    const prefix = await this.timeStorage('readPrefix', () =>
      this.storage.readPrefix(intent.objectKey, MAGIC_PREFIX_BYTES),
    );

    const detected = detectMime(prefix);
    if (!detected) {
      throw RastaError.businessRule('The uploaded content is not a supported document format', {
        uploadIntentId: intent.id,
      });
    }

    // The declared type is compared with the detected one and the mismatch is
    // reported as a mismatch — not silently corrected to the detected value.
    // A client that believes it uploaded a PDF and actually uploaded something
    // else has a bug worth learning about.
    if (!declarationMatches(intent.declaredContentType, detected)) {
      throw RastaError.businessRule(
        'The uploaded content does not match the declared content type',
        {
          uploadIntentId: intent.id,
          declared: intent.declaredContentType,
          detected,
        },
      );
    }

    assertObjectAllowed(
      intent.documentClass as DocumentClass,
      detected,
      metadata.sizeBytes,
      this.env.DOCUMENT_MAX_BYTES,
    );
    if (metadata.sizeBytes !== intent.declaredSizeBytes) {
      throw RastaError.businessRule('The uploaded size does not match the declared size');
    }

    // Seals the just-inspected bytes into a key the upload URL was never
    // signed for, before anything is registered, scanned or ever served.
    //
    // Without this, `intent.objectKey` is still live for as long as
    // `DOCUMENT_SIGNED_URL_TTL_SECONDS` runs — up to an hour — and that
    // credential does not expire early just because finalize already ran.
    // Everything downstream of this point (the scan worker, `createDownloadUrl`)
    // reads the sealed key exclusively, so a later PUT to the original key
    // lands on an object nothing ever reads again.
    //
    // `CopySourceIfMatch` is what makes this more than a relocation: the copy
    // is refused if the source no longer matches the ETag `head()` just
    // returned, so a write landing between that read and this copy is caught
    // here rather than silently becoming what gets sealed. Combined, the two
    // close both ends of the window — before the seal and after it.
    const sealedKey = buildSealedObjectKey(organizationId, intent.documentClass as DocumentClass);
    try {
      await this.timeStorage('copyToSealedKey', () =>
        this.storage.copyToSealedKey({
          sourceKey: intent.objectKey,
          destinationKey: sealedKey,
          ifMatchETag: metadata.etag as string,
        }),
      );
    } catch (error) {
      if (error instanceof ObjectChangedError) {
        throw RastaError.businessRule(
          'The uploaded object changed after it was inspected; upload again',
          { uploadIntentId: intent.id },
        );
      }
      throw error;
    }

    // Scanning does **not** happen here (ADR-014 step 4, ADR-049).
    //
    // It used to, and that was only tolerable while the scanner did nothing.
    // ClamAV means streaming the object through clamd, so doing it inline
    // would hold this HTTP request open for the length of the scan queue, make
    // every registration as slow as the largest object ahead of it, and lose
    // the verdict entirely if the client hung up.
    //
    // So the document is registered `PENDING` and the worker reaches it out of
    // band. The consequence is deliberate and it is the fail-closed direction:
    // a document is undownloadable from the instant it is registered until a
    // scan clears it, and a scanner outage extends that rather than lifting it.
    const documentId = newId(ID_PREFIX.document);
    const queuedAt = new Date();

    const created = await this.prisma.transaction(async (tx) => {
      const document = await this.repository.createDocument(tx, {
        id: documentId,
        organizationId,
        // The sealed key, never `intent.objectKey` — that key's upload URL
        // may still be a live credential for another
        // `DOCUMENT_SIGNED_URL_TTL_SECONDS`, and this row is what the scan
        // worker and every future download read from.
        objectKey: sealedKey,
        documentClass: intent.documentClass,
        contentType: detected,
        sizeBytes: metadata.sizeBytes,
        filename: intent.declaredFilename,
        checksum: metadata.etag,
        scanQueuedAt: new Date(queuedAt),
        ...owner,
        uploadIntentId: intent.id,
        createdBy: actor,
      });

      // Check the insert against the authorized upload before either durable
      // side effect. A mismatch rolls back the insert and keeps staging intact.
      if (
        !document ||
        document.id !== documentId ||
        document.uploadIntentId !== intent.id ||
        document.organizationId !== organizationId ||
        document.createdBy !== actor ||
        document.ownerResourceType !== owner.ownerResourceType ||
        document.ownerResourceId !== owner.ownerResourceId ||
        document.objectKey !== sealedKey ||
        document.documentClass !== intent.documentClass ||
        document.contentType !== detected ||
        document.sizeBytes !== metadata.sizeBytes ||
        document.filename !== intent.declaredFilename ||
        document.checksum !== metadata.etag ||
        !hasInitialDocumentState(document, queuedAt)
      ) {
        throw RastaError.internal('The registered document does not match the upload');
      }

      await this.repository.consumeIntent(tx, intent.id, documentId);

      await this.events.enqueue(tx, {
        eventName: DOCUMENT_EVENTS.DOCUMENT_UPLOADED,
        aggregateId: documentId,
        organizationId,
        payload: {
          documentId,
          organizationId,
          documentClass: intent.documentClass,
          contentType: detected,
          sizeBytes: metadata.sizeBytes,
          filename: intent.declaredFilename,
          // Carried so no consumer reads the event's existence as a clean bill
          // of health. Since ADR-049 it is always `PENDING`: registration and
          // verdict are separate facts now, and the second arrives as
          // `DOCUMENT_SCANNED`.
          scanState: 'PENDING',
          ...owner,
          uploadedBy: actor,
          uploadedAt: document.createdAt.toISOString(),
        },
      });

      // No VIRUS_DETECTED here any more, and there cannot be: nothing has
      // looked at the bytes at this point in the flow. The scan worker
      // publishes it when an engine that genuinely inspected content finds
      // something (`scan.worker.ts`).

      return document;
    });

    // After the transaction commits, never before — the row already names
    // the sealed key, so a failure here leaves an orphaned raw object rather
    // than a document that exists and cannot be sealed. The raw key still
    // being overwritable past this point is no longer a problem: nothing
    // reads it again, the same reasoning `remove()` applies to the object it
    // deletes.
    await this.timeStorage('remove', () => this.storage.remove(intent.objectKey)).catch(
      (error: unknown) => {
        this.logger.warn(
          { documentId, err: error },
          'Could not remove the raw upload object after sealing; it is orphaned, not readable',
        );
      },
    );

    documentsFinalizedTotal.inc({
      service: SERVICE_NAME,
      document_class: intent.documentClass,
      scan_state: 'PENDING',
    });

    return toView(created);
  }

  // =========================================================================
  // 3. Reads
  // =========================================================================

  private async visibleDocument(
    documentId: string,
    authorize: typeof assertDocumentReadable,
  ): Promise<Document> {
    const document = await this.repository.findById(documentId);
    if (!document || document.id !== documentId) throw RastaError.notFound('Document', documentId);

    authorize(document);
    if (!this.visibleClasses.includes(document.documentClass)) {
      throw RastaError.notFound('Document', documentId);
    }
    return document;
  }

  async get(documentId: string): Promise<DocumentView> {
    return toView(await this.visibleDocument(documentId, assertDocumentReadable));
  }

  async list(
    query: ListDocumentsQuery,
  ): Promise<{ items: DocumentView[]; nextCursor: string | null }> {
    assertCanHandleDocuments();

    const organizationId = getOrganizationId();
    const rows = await this.repository.list(organizationId, query, this.visibleClasses);

    // Even the lookahead discloses existence through nextCursor. Check the
    // whole result against the active tenant, including for platform roles.
    for (const row of rows) {
      const statusAllowed =
        row.status === 'REGISTERED' || (query.includeDeleted && row.status === 'DELETED');
      if (
        row.organizationId !== organizationId ||
        !this.visibleClasses.includes(row.documentClass) ||
        (query.documentClass !== undefined && row.documentClass !== query.documentClass) ||
        (query.ownerResourceType !== undefined &&
          row.ownerResourceType !== query.ownerResourceType) ||
        (query.ownerResourceId !== undefined && row.ownerResourceId !== query.ownerResourceId) ||
        !statusAllowed
      ) {
        throw RastaError.notFound('Document');
      }
    }

    const items = rows.slice(0, query.limit).map((row) => toView(row));
    const nextCursor = rows.length > query.limit ? (rows[query.limit - 1]?.id ?? null) : null;

    return { items, nextCursor };
  }

  // =========================================================================
  // 4. Download
  // =========================================================================

  private async downloadTarget(documentId: string): Promise<{
    document: Document;
    objectKey: string;
  }> {
    const document = await this.visibleDocument(documentId, assertDocumentReadable);

    // No policy argument, and no configuration reaches this call. Only a
    // `CLEAN` verdict authorizes a download (ADR-014, ADR-049) — a verdict a
    // worker writes only after an engine that genuinely inspected the bytes
    // returned a validated pass on a signature database within its freshness
    // window. Every other state, including the `PENDING` every document is
    // registered in, is refused here.
    const decision = canDownload(document);

    if (!decision.allowed) {
      downloadUrlsRefusedTotal.inc({ service: SERVICE_NAME, reason: decision.reason });
      throw refusalError(decision);
    }

    return { document, objectKey: requireSealedKey(document) };
  }

  /** Issues a short-lived signed GET URL for an authorized, clean document. */
  async createDownloadUrl(documentId: string): Promise<{
    downloadUrl: string;
    expiresInSeconds: number;
    filename: string;
    contentType: string;
  }> {
    const { document, objectKey } = await this.downloadTarget(documentId);
    const downloadUrl = await this.timeStorage('createDownloadUrl', () =>
      this.storage.createDownloadUrl({
        objectKey,
        expiresInSeconds: this.env.DOCUMENT_SIGNED_URL_TTL_SECONDS,
        downloadFilename: document.filename,
        contentType: document.contentType,
      }),
    );

    // Signing can race deletion, a new scan verdict or replacement of the
    // sealed object. Reauthorize the exact key before releasing the bearer URL.
    const current = await this.downloadTarget(documentId);
    if (current.objectKey !== objectKey) throw RastaError.notFound('Document', documentId);

    downloadUrlsIssuedTotal.inc({
      service: SERVICE_NAME,
      document_class: document.documentClass,
    });

    return {
      downloadUrl,
      expiresInSeconds: this.env.DOCUMENT_SIGNED_URL_TTL_SECONDS,
      filename: document.filename,
      contentType: document.contentType,
    };
  }

  // =========================================================================
  // 5. Deletion
  // =========================================================================

  /**
   * Records a deletion and removes the object.
   *
   * A tombstone, not a row removal: "who deleted this, when, and why" has no
   * answer if the row is gone, and that question is the whole reason
   * audit evidence exists (AGENTS.md S-06).
   *
   * Idempotent by design. Deleting an already-deleted document returns the
   * same tombstone rather than a 404 or a conflict — a client retrying a
   * request whose response it lost is asking for the same end state, and it
   * already holds.
   */
  async remove(documentId: string, dto: DeleteDocumentDto): Promise<DocumentView> {
    const document = await this.visibleDocument(documentId, assertDocumentWritable);

    if (document.status === 'DELETED') {
      return toView(document);
    }

    const objectKey = requireSealedKey(document);
    const actor = getContext().userId ?? SERVICE_NAME;
    const deletedAt = new Date();

    const tombstoned = await this.prisma.transaction(async (tx) => {
      const updated = await this.repository.markDeleted(tx, document, {
        deletedAt,
        deletedBy: actor,
        reason: dto.reason,
      });

      // Abort inside the transaction before the outbox records a deletion
      // or the post-commit cleanup can remove the authorized object.
      if (
        !updated ||
        updated.id !== documentId ||
        updated.organizationId !== document.organizationId ||
        updated.documentClass !== document.documentClass ||
        updated.objectKey !== objectKey ||
        updated.status !== 'DELETED' ||
        updated.version !== document.version + 1 ||
        updated.deletedBy !== actor ||
        updated.deletionReason !== dto.reason ||
        !(updated.deletedAt instanceof Date) ||
        updated.deletedAt.getTime() !== deletedAt.getTime()
      ) {
        throw RastaError.optimisticLockFailed('Document', documentId);
      }

      await this.events.enqueue(tx, {
        eventName: DOCUMENT_EVENTS.DOCUMENT_DELETED,
        aggregateId: document.id,
        organizationId: document.organizationId,
        payload: {
          documentId: document.id,
          organizationId: document.organizationId,
          documentClass: document.documentClass,
          reason: dto.reason,
          deletedBy: actor,
          deletedAt: deletedAt.toISOString(),
        },
      });

      return updated;
    });

    // After the tombstone commits, never before. If this fails the row still
    // says deleted and the document is already undownloadable; an orphaned
    // object is a cleanup problem, whereas a removed object with a live row
    // would be a document that exists and cannot be fetched.
    await this.timeStorage('remove', () => this.storage.remove(objectKey)).catch(() => undefined);

    documentsDeletedTotal.inc({
      service: SERVICE_NAME,
      document_class: document.documentClass,
    });

    return toView(tombstoned);
  }

  // =========================================================================
  // Internals
  // =========================================================================

  /** Times a storage call, so latency and failure are visible per operation. */
  private async timeStorage<T>(operation: string, fn: () => Promise<T>): Promise<T> {
    const startedAt = Date.now();
    try {
      return await fn();
    } finally {
      storageOperationSeconds.observe(
        { service: SERVICE_NAME, operation },
        (Date.now() - startedAt) / 1000,
      );
    }
  }
}

/** A new registration cannot already have a scan, lease, quarantine or deletion. */
function hasInitialDocumentState(document: Document, queuedAt: Date): boolean {
  return (
    document.createdAt instanceof Date &&
    Number.isFinite(document.createdAt.getTime()) &&
    document.version === 1 &&
    document.status === 'REGISTERED' &&
    document.deletedAt === null &&
    document.deletedBy === null &&
    document.deletionReason === null &&
    document.scanState === 'PENDING' &&
    document.scanQueuedAt instanceof Date &&
    document.scanQueuedAt.getTime() === queuedAt.getTime() &&
    document.scanAttempts === 0 &&
    document.scanEngine === null &&
    document.scanVersion === null &&
    document.scanSignature === null &&
    document.scanSignatureVersion === null &&
    document.scanFailureReason === null &&
    document.scanNextAttemptAt === null &&
    document.scanLeaseOwner === null &&
    document.scanLeaseExpiresAt === null &&
    document.scannedAt === null &&
    document.quarantinedAt === null &&
    document.quarantineReason === null
  );
}

function requireSealedKey(document: Document): string {
  const { objectKey, organizationId, documentClass } = document;
  if (!matchesSealedObjectKey(objectKey, organizationId, documentClass)) {
    throw RastaError.notFound('Document', document.id);
  }
  return objectKey;
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

/**
 * The shape a caller sees.
 *
 * Re-exported from `dto.ts`, where it is inferred from the very Zod schema the
 * OpenAPI document publishes — so the contract and the return value are one
 * definition rather than two that agree until somebody edits one of them.
 */
export type { DocumentView };

interface DocumentRow {
  id: string;
  organizationId: string;
  documentClass: string;
  // The two enum columns are typed as their literal unions rather than as
  // `string`, so `toView` cannot widen them past what `documentViewSchema`
  // publishes. A row whose state is outside the union is a schema change the
  // compiler should stop, not one the view should pass through.
  status: DocumentView['status'];
  contentType: string;
  sizeBytes: number;
  filename: string;
  scanState: DocumentView['scanState'];
  scanEngine: string | null;
  scanSignatureVersion: string | null;
  scanSignature: string | null;
  scanFailureReason: string | null;
  quarantinedAt: Date | null;
  scannedAt: Date | null;
  ownerResourceType: string | null;
  ownerResourceId: string | null;
  createdAt: Date;
  createdBy: string;
  deletedAt: Date | null;
  deletionReason: string | null;
}

/** States in which an engine reached a conclusion about the content. */
const INSPECTED_STATES: readonly DocumentView['scanState'][] = ['CLEAN', 'INFECTED'];

/**
 * The shape a caller sees.
 *
 * Note what is missing: no object key, no bucket, no signed URL, no storage
 * endpoint. A caller who could read the key could try to reach the object
 * with credentials obtained elsewhere, bypassing every check above — so the
 * key never crosses the API boundary at all (AGENTS.md S-09).
 */
function toView(row: DocumentRow): DocumentView {
  return {
    id: row.id,
    organizationId: row.organizationId,
    documentClass: row.documentClass,
    status: row.status,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    filename: row.filename,
    scanState: row.scanState,
    scanInspectedContent: INSPECTED_STATES.includes(row.scanState),
    scanEngine: row.scanEngine,
    scanSignatureVersion: row.scanSignatureVersion,
    scanSignature: row.scanSignature,
    scanFailureReason: row.scanFailureReason,
    quarantinedAt: row.quarantinedAt?.toISOString() ?? null,
    scannedAt: row.scannedAt?.toISOString() ?? null,
    ownerResourceType: row.ownerResourceType,
    ownerResourceId: row.ownerResourceId,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
    deletedAt: row.deletedAt?.toISOString() ?? null,
    deletionReason: row.deletionReason,
  };
}

/**
 * Turns a refusal into the right status code.
 *
 * A deleted document is `404` — it is gone, and saying "you may not download
 * the deleted document" confirms it existed. An unsafe one is `422`: it
 * exists, the caller may see its metadata, and the refusal is a business rule
 * they can act on by waiting or replacing the file.
 */
function refusalError(decision: DownloadDecision & { allowed: false }): RastaError {
  if (decision.reason === 'DELETED') {
    return RastaError.notFound('Document', decision.documentId);
  }
  return RastaError.businessRule(decision.message, {
    documentId: decision.documentId,
    reason: decision.reason,
  });
}
