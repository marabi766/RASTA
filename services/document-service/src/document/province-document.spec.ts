import { parseProvinceProfile } from '@rasta/config';
import { runWithContext } from '@rasta/nest-common';
import type { DocumentEnv } from '../config/env';
import { DOCUMENT_CLASSES, type DocumentClass } from '../content/policy';
import { DOCUMENT_EVENTS } from '../events/events';
import type { EventPublisher } from '../events/publisher';
import type { Document } from '../generated/prisma';
import { downloadUrlsIssuedTotal } from '../observability/metrics';
import type { PrismaService } from '../prisma/prisma.service';
import {
  buildObjectKey,
  buildSealedObjectKey,
  KEY_ROOT,
  KEY_ROOT_SEALED,
} from '../storage/object-key';
import type { ObjectStorage } from '../storage/storage.port';
import { DocumentRepository } from './document.repository';
import { DocumentService } from './document.service';

const parts = parseProvinceProfile({ provinceId: 'example', modules: ['parts'] });
const insurance = parseProvinceProfile({ provinceId: 'example', modules: ['insurance'] });
const uploadIntentId = 'UPI_1';
const asset = { ownerResourceType: 'ASSET', ownerResourceId: 'ASSET_A' };
const policy = {
  id: 'DOC_2',
  uploadIntentId,
  ownerResourceType: null,
  ownerResourceId: null,
  organizationId: 'org-a',
  documentClass: 'INSURANCE_POLICY',
  filename: 'policy.pdf',
  contentType: 'application/pdf',
  sizeBytes: 512,
  objectKey: buildSealedObjectKey('org-a', 'INSURANCE_POLICY'),
  version: 1,
  status: 'REGISTERED',
  scanState: 'CLEAN',
  createdAt: new Date(0),
} as const;
const contract = {
  ...policy,
  id: 'DOC_1',
  documentClass: 'CONTRACT',
  objectKey: buildSealedObjectKey(policy.organizationId, 'CONTRACT'),
  filename: 'contract.pdf',
} as const;
const intent = {
  id: uploadIntentId,
  organizationId: policy.organizationId,
  documentClass: policy.documentClass,
  state: 'ISSUED',
  expiresAt: new Date('2100-01-01T00:00:00Z'),
};
const deletion = { reason: 'duplicate record' };
const page = { limit: 1, includeDeleted: true };

function asUser(fn: () => Promise<void>, role = 'ORGANIZATION_ADMIN'): Promise<void> {
  return runWithContext(
    {
      correlationId: 'test',
      requestId: 'test',
      userId: 'user-a',
      organizationId: 'org-a',
      roles: [role],
      organizationIds: [],
      authType: 'USER',
      startedAt: Date.now(),
    },
    fn,
  );
}

type IntentInsert = Parameters<DocumentRepository['createIntent']>[1];

function issuedIntent({ data }: { data: IntentInsert }) {
  return {
    ...data,
    expiresAt: new Date(data.expiresAt),
    createdAt: new Date(),
    state: 'ISSUED',
    consumedAt: null,
    consumedDocumentId: null,
  };
}

function setup(profile = parts) {
  const document = {
    create: jest.fn(),
    findUnique: jest.fn().mockResolvedValue(policy),
    findMany: jest.fn().mockResolvedValue([]),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    findUniqueOrThrow: jest.fn(),
  };
  const uploadIntent = {
    findUnique: jest.fn().mockResolvedValue(intent),
    updateMany: jest.fn(),
    create: jest.fn().mockImplementation(issuedIntent),
  };
  const client = { document, uploadIntent };
  const transaction = jest.fn((work: (tx: typeof client) => Promise<unknown>) => work(client));
  const prisma = { client, transaction } as unknown as PrismaService;
  const enqueue = jest.fn();
  const storage = {
    createUploadUrl: jest.fn().mockResolvedValue('signed-put'),
    createDownloadUrl: jest.fn().mockResolvedValue('signed-get'),
    head: jest.fn(),
    readPrefix: jest.fn(),
    copyToSealedKey: jest.fn(),
    remove: jest.fn(),
    openReadStream: jest.fn(),
    isHealthy: jest.fn(),
  } satisfies ObjectStorage;
  const service = new DocumentService(
    prisma,
    new DocumentRepository(prisma),
    { enqueue } as unknown as EventPublisher,
    {
      DOCUMENT_MAX_BYTES: 4096,
      DOCUMENT_SIGNED_URL_TTL_SECONDS: 60,
      DOCUMENT_UPLOAD_INTENT_TTL_SECONDS: 120,
    } as DocumentEnv,
    storage,
    profile,
  );
  function expectNoEffects(): void {
    for (const operation of Object.values(storage)) expect(operation).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    expect(document.create).not.toHaveBeenCalled();
    expect(document.updateMany).not.toHaveBeenCalled();
    expect(uploadIntent.updateMany).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  }
  return { service, document, uploadIntent, storage, transaction, enqueue, expectNoEffects };
}

describe('provincial document selection', () => {
  it('scopes the cursor and lookahead query to visible classes and the caller', () =>
    asUser(async () => {
      const { service, document } = setup();
      document.findMany.mockResolvedValue([contract, { ...contract, id: 'DOC_0' }]);
      await expect(
        service.list({ ...page, includeDeleted: false, cursor: 'DOC_3' }),
      ).resolves.toMatchObject({
        items: [{ id: contract.id }],
        nextCursor: contract.id,
      });
      expect(document.findMany).toHaveBeenCalledWith({
        where: {
          organizationId: 'org-a',
          status: 'REGISTERED',
          id: { lt: 'DOC_3' },
          documentClass: { in: DOCUMENT_CLASSES.filter((kind) => kind !== 'INSURANCE_POLICY') },
        },
        orderBy: { id: 'desc' },
        take: 2,
      });
    }));

  describe.each([
    { position: 'page', limit: 2, role: 'ORGANIZATION_ADMIN' },
    { position: 'lookahead', limit: 1, role: 'SYSTEM_ADMIN' },
  ])('out-of-scope $position row', ({ limit, role }) => {
    it.each([
      { reason: 'another tenant', filter: {}, mismatch: { organizationId: 'org-b' } },
      { reason: 'disabled class', filter: {}, mismatch: { documentClass: policy.documentClass } },
      {
        reason: 'another enabled class',
        filter: { documentClass: contract.documentClass },
        mismatch: { documentClass: 'STATEMENT' },
      },
      {
        reason: 'another owner type',
        filter: { ownerResourceType: asset.ownerResourceType },
        mismatch: { ownerResourceType: 'ORDER' },
      },
      {
        reason: 'missing owner id',
        filter: { ownerResourceId: asset.ownerResourceId },
        mismatch: { ownerResourceId: null },
      },
      { reason: 'tombstone', filter: { includeDeleted: false }, mismatch: { status: 'DELETED' } },
    ])('rejects the whole page before projection for $reason', ({ filter, mismatch }) =>
      asUser(async () => {
        const { service, document, expectNoEffects } = setup();
        const first = { ...contract, ...asset, createdAt: new Date(0) };
        const projectDate = jest.spyOn(first.createdAt, 'toISOString');
        document.findMany.mockResolvedValue([
          first,
          { ...contract, ...asset, id: 'DOC_0', ...mismatch },
        ]);

        const result = service.list({ ...page, limit, ...filter });
        await expect(result).rejects.toMatchObject({
          status: 404,
          message: 'Document not found',
          details: undefined,
          internalContext: { resourceType: 'Document' },
        });
        await expect(result).rejects.not.toHaveProperty('items');
        await expect(result).rejects.not.toHaveProperty('nextCursor');
        expect(projectDate).not.toHaveBeenCalled();
        expectNoEffects();
      }, role),
    );
  });

  it('paginates matching owners and classes with explicitly included tombstones', () =>
    asUser(async () => {
      const { service, document } = setup(insurance);
      const query = { ...page, ...asset, documentClass: policy.documentClass };
      const first = { ...policy, ...asset };
      const last = { ...first, id: 'DOC_1', status: 'DELETED', deletedAt: new Date(0) };
      document.findMany.mockResolvedValueOnce([first, last]).mockResolvedValueOnce([last]);

      const { items, nextCursor } = await service.list(query);
      expect(items).toMatchObject([{ id: first.id, ...asset }]);
      expect(items[0]).not.toHaveProperty('objectKey');
      expect(nextCursor).toBe(first.id);
      await expect(service.list({ ...query, cursor: first.id })).resolves.toMatchObject({
        items: [{ id: last.id, status: last.status, ...asset }],
        nextCursor: null,
      });
      expect(document.findMany).toHaveBeenLastCalledWith({
        where: {
          organizationId: first.organizationId,
          ...asset,
          documentClass: { in: [first.documentClass] },
          id: { lt: first.id },
        },
        orderBy: { id: 'desc' },
        take: 2,
      });
    }));

  it.each<[DocumentClass, DocumentClass[]]>([
    ['INSURANCE_POLICY', []],
    ['CONTRACT', ['CONTRACT']],
  ])('intersects an explicit %s filter even when including tombstones', (documentClass, allowed) =>
    asUser(async () => {
      const { service, document } = setup();
      await service.list({ ...page, documentClass });
      expect(document.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { organizationId: 'org-a', documentClass: { in: allowed } },
        }),
      );
    }),
  );

  it.each(['REGISTERED', 'DELETED'])(
    'conceals a retained %s policy before reads, signing and deletion',
    (status) =>
      asUser(async () => {
        const { service, document, expectNoEffects } = setup();
        document.findUnique.mockResolvedValue({ ...policy, status });
        await expect(service.get(policy.id)).rejects.toMatchObject({ status: 404 });
        await expect(service.createDownloadUrl(policy.id)).rejects.toMatchObject({ status: 404 });
        await expect(service.remove(policy.id, deletion)).rejects.toMatchObject({ status: 404 });
        expectNoEffects();
      }),
  );

  it('refuses a policy declaration before issuing credentials or recording an intent', () =>
    asUser(async () => {
      const { service, expectNoEffects } = setup();
      await expect(service.requestUploadUrl(policy)).rejects.toMatchObject({ status: 403 });
      expectNoEffects();
    }));

  const declaration = {
    documentClass: contract.documentClass,
    contentType: ' Application/PDF ',
    sizeBytes: contract.sizeBytes,
    filename: 'folder/contract.pdf',
  };

  it.each([
    ['missing row', null],
    ['id', 'UPI_other'],
    ['organizationId', 'org-b'],
    ['createdBy', 'user-b'],
    ['objectKey', buildObjectKey(contract.organizationId, contract.documentClass)],
    ['documentClass', 'STATEMENT'],
    ['declaredContentType', declaration.contentType],
    ['declaredSizeBytes', declaration.sizeBytes + 1],
    ['declaredFilename', declaration.filename],
    ['expiresAt', intent.expiresAt],
    ['expiresAt', new Date(NaN)],
    ['expiresAt', null],
    ['createdAt', new Date(NaN)],
    ['createdAt', null],
    ['createdAt', intent.expiresAt],
    ['state', 'CONSUMED'],
    ['state', 'EXPIRED'],
    ['consumedAt', new Date(0)],
    ['consumedDocumentId', contract.id],
  ] as const)(
    'aborts issuance on inconsistent %s without disclosing the URL (#%#)',
    (field, value) =>
      asUser(async () => {
        const { service, uploadIntent, storage, transaction, enqueue } = setup();
        uploadIntent.create.mockImplementationOnce((input: { data: IntentInsert }) =>
          field === 'missing row' ? null : { ...issuedIntent(input), [field]: value },
        );
        const failure = {
          code: 'INTERNAL_ERROR',
          message: 'The upload intent does not match the request',
          details: undefined,
        };
        await expect(service.requestUploadUrl(declaration)).rejects.toMatchObject(failure);
        expect(storage.createUploadUrl).toHaveBeenCalledTimes(1);
        expect(uploadIntent.create).toHaveBeenCalledTimes(1);
        expect(transaction).toHaveBeenCalledTimes(1);
        await expect(transaction.mock.results[0]?.value).rejects.toMatchObject(failure);
        expect(enqueue).not.toHaveBeenCalled();
      }),
  );

  it('withholds the URL if the matching intent expires during insertion', () =>
    asUser(async () => {
      const { service, uploadIntent, enqueue } = setup();
      jest.useFakeTimers();
      try {
        uploadIntent.create.mockImplementationOnce((input: { data: IntentInsert }) => {
          const row = issuedIntent(input);
          jest.setSystemTime(row.expiresAt);
          return row;
        });
        await expect(service.requestUploadUrl(declaration)).rejects.toMatchObject({
          code: 'INTERNAL_ERROR',
          details: undefined,
        });
        expect(enqueue).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    }));

  it('audits the matching, normalized issuance once and returns the signed URL', () =>
    asUser(async () => {
      const { service, uploadIntent, storage, document, enqueue } = setup();
      const result = await service.requestUploadUrl(declaration);
      expect(uploadIntent.create).toHaveBeenCalledTimes(1);
      const row = uploadIntent.create.mock.results[0]?.value as ReturnType<typeof issuedIntent>;
      expect(row).toMatchObject({
        id: expect.stringMatching(/^UPI_/),
        organizationId: contract.organizationId,
        createdBy: 'user-a',
        documentClass: contract.documentClass,
        declaredContentType: contract.contentType,
        declaredSizeBytes: contract.sizeBytes,
        declaredFilename: contract.filename,
      });
      expect(storage.createUploadUrl).toHaveBeenCalledTimes(1);
      expect(storage.createUploadUrl).toHaveBeenCalledWith({
        objectKey: row.objectKey,
        contentType: contract.contentType,
        contentLength: contract.sizeBytes,
        expiresInSeconds: 60,
      });
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(enqueue).toHaveBeenCalledWith(
        { document, uploadIntent },
        {
          eventName: DOCUMENT_EVENTS.UPLOAD_INTENT_ISSUED,
          aggregateId: row.id,
          organizationId: contract.organizationId,
          payload: {
            uploadIntentId: row.id,
            organizationId: contract.organizationId,
            documentClass: contract.documentClass,
            declaredContentType: contract.contentType,
            declaredSizeBytes: contract.sizeBytes,
            requestedBy: 'user-a',
            issuedAt: row.createdAt.toISOString(),
            expiresAt: row.expiresAt.toISOString(),
          },
        },
      );
      expect(result).toEqual({
        uploadIntentId: row.id,
        uploadUrl: 'signed-put',
        expiresAt: row.expiresAt,
        maxBytes: contract.sizeBytes,
      });
    }));

  it.each(['ISSUED', 'EXPIRED', 'CONSUMED'])(
    'blocks a retained %s intent before storage, expiry writes or replay',
    (state) =>
      asUser(async () => {
        const { service, uploadIntent, document, expectNoEffects } = setup();
        uploadIntent.findUnique.mockResolvedValue({
          ...intent,
          state,
          consumedDocumentId: policy.id,
        });
        await expect(service.finalize({ uploadIntentId: intent.id })).rejects.toMatchObject({
          status: 404,
        });
        expect(document.findUnique).not.toHaveBeenCalled();
        expectNoEffects();
      }),
  );

  const active = {
    ...intent,
    documentClass: contract.documentClass,
    declaredContentType: contract.contentType,
    declaredSizeBytes: contract.sizeBytes,
    declaredFilename: contract.filename,
    objectKey: buildObjectKey(contract.organizationId, contract.documentClass),
  };
  const stagingPrefix = `${KEY_ROOT}/${active.organizationId}/${active.documentClass}/`;
  const sealedPrefix = `${KEY_ROOT_SEALED}/${contract.organizationId}/${contract.documentClass}/`;
  it.each([
    ['foreign organization', buildObjectKey('org-ab', active.documentClass)],
    ['wrong enabled class', buildObjectKey(active.organizationId, 'STATEMENT')],
    ['sealed object', contract.objectKey],
    ['empty suffix', stagingPrefix],
    ['short ULID', `${stagingPrefix}${'0'.repeat(25)}`],
    ['long ULID', `${stagingPrefix}${'0'.repeat(27)}`],
    ['overflowing ULID', `${stagingPrefix}8${'0'.repeat(25)}`],
    ['invalid alphabet', `${stagingPrefix}0${'O'.repeat(25)}`],
    ['lowercase ULID', `${stagingPrefix}0${'a'.repeat(25)}`],
    ['extra segment', `${active.objectKey}/extra`],
  ])('rejects an active intent with a %s before storage or consumption', (_, objectKey) =>
    asUser(async () => {
      const { service, uploadIntent, expectNoEffects } = setup();
      uploadIntent.findUnique.mockResolvedValue({ ...active, objectKey });
      await expect(service.finalize({ uploadIntentId })).rejects.toMatchObject({
        status: 403,
        details: undefined,
      });
      expectNoEffects();
    }),
  );

  function setupUpload(patch: Partial<Document> | null = {}): ReturnType<typeof setup> {
    const fixture = setup();
    const { uploadIntent, storage, document } = fixture;
    uploadIntent.findUnique.mockResolvedValue(active);
    uploadIntent.updateMany.mockResolvedValue({ count: 1 });
    storage.head.mockResolvedValue({ sizeBytes: contract.sizeBytes, etag: 'test-etag' });
    storage.readPrefix.mockResolvedValue(Buffer.from('%PDF-1.7'));
    document.create.mockImplementation(({ data }: { data: object }) => {
      if (!patch) return null;
      const row = {
        ...data,
        createdAt: new Date(0),
        status: 'REGISTERED',
        version: 1,
        scanState: 'PENDING',
        scanAttempts: 0,
        scanEngine: null,
        scanVersion: null,
        scanSignature: null,
        scanSignatureVersion: null,
        scanFailureReason: null,
        scanNextAttemptAt: null,
        scanLeaseOwner: null,
        scanLeaseExpiresAt: null,
        scannedAt: null,
        quarantinedAt: null,
        quarantineReason: null,
        deletedAt: null,
        deletedBy: null,
        deletionReason: null,
        ...patch,
      };
      document.findUnique.mockResolvedValue(row);
      return row;
    });
    return fixture;
  }

  describe('intent expiry during sealing', () => {
    const expiresAt = active.expiresAt.getTime();
    const remainingMs = 1_000;

    beforeEach(() => {
      jest.useFakeTimers({ now: expiresAt - remainingMs });
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it.each([
      { offsetMs: -1, accepted: true },
      { offsetMs: 0, accepted: false },
      { offsetMs: 1, accepted: false },
    ])('finishes sealing with a $offsetMs ms offset from expiry', ({ offsetMs, accepted }) =>
      asUser(async () => {
        const { service, uploadIntent, storage, document, enqueue } = setupUpload();
        const consumedAt = new Date(expiresAt + offsetMs);
        storage.copyToSealedKey.mockImplementation(() => {
          jest.advanceTimersByTime(remainingMs + offsetMs);
        });
        // Model the database comparison against the actual update predicate.
        uploadIntent.updateMany.mockImplementation(
          ({ where }: { where: { expiresAt?: { gt: Date } } }) => ({
            count: !where.expiresAt || active.expiresAt > where.expiresAt.gt ? 1 : 0,
          }),
        );

        const result = service.finalize({ uploadIntentId });
        if (accepted) {
          const registered = await result;
          expect(enqueue).toHaveBeenCalledTimes(1);
          expect(enqueue).toHaveBeenCalledWith(
            expect.objectContaining({ document, uploadIntent }),
            expect.objectContaining({
              eventName: DOCUMENT_EVENTS.DOCUMENT_UPLOADED,
              aggregateId: registered.id,
            }),
          );
          expect(storage.remove).toHaveBeenCalledTimes(1);
          expect(storage.remove).toHaveBeenCalledWith(active.objectKey);
        } else {
          await expect(result).rejects.toMatchObject({ code: 'BUSINESS_RULE_VIOLATION' });
          expect(enqueue).not.toHaveBeenCalled();
          expect(storage.remove).not.toHaveBeenCalled();
        }
        expect(storage.copyToSealedKey).toHaveBeenCalledTimes(1);
        expect(document.create).toHaveBeenCalledTimes(1);
        expect(uploadIntent.updateMany).toHaveBeenCalledTimes(1);
        expect(uploadIntent.updateMany).toHaveBeenCalledWith({
          where: {
            id: uploadIntentId,
            organizationId: active.organizationId,
            state: 'ISSUED',
            expiresAt: { gt: consumedAt },
          },
          data: { state: 'CONSUMED', consumedAt, consumedDocumentId: expect.any(String) },
        });
      }),
    );
  });

  it.each([0, 2, -1, 0.5, '1', undefined])(
    'does not publish or remove staging for intent consumption count %p',
    (count) =>
      asUser(async () => {
        const { service, uploadIntent, storage, enqueue } = setupUpload();
        uploadIntent.updateMany.mockResolvedValue({ count });
        await expect(service.finalize({ uploadIntentId })).rejects.toMatchObject({
          code: 'BUSINESS_RULE_VIOLATION',
        });
        expect(uploadIntent.updateMany).toHaveBeenCalledTimes(1);
        expect(enqueue).not.toHaveBeenCalled();
        expect(storage.remove).not.toHaveBeenCalled();
      }),
  );

  it('rejects a different intent returned for the requested ID before storage', () =>
    asUser(async () => {
      const { service, uploadIntent, expectNoEffects } = setupUpload();
      uploadIntent.findUnique.mockResolvedValue({ ...active, id: 'UPI_2' });
      await expect(service.finalize({ uploadIntentId })).rejects.toMatchObject({ status: 404 });
      expectNoEffects();
    }));

  it('rejects storage size drift from the signed declaration before sealing', () =>
    asUser(async () => {
      const { service, uploadIntent, storage, document, enqueue } = setupUpload();
      uploadIntent.findUnique.mockResolvedValue({
        ...active,
        declaredSizeBytes: contract.sizeBytes + 1,
      });
      await expect(service.finalize({ uploadIntentId })).rejects.toMatchObject({ status: 422 });
      expect(storage.copyToSealedKey).not.toHaveBeenCalled();
      expect(document.create).not.toHaveBeenCalled();
      expect(uploadIntent.updateMany).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
      expect(storage.remove).not.toHaveBeenCalled();
    }));

  it.each<[keyof Document, unknown]>([
    ['id', 'DOC_OTHER'],
    ['uploadIntentId', 'UPI_2'],
    ['organizationId', 'org-b'],
    ['createdBy', 'user-b'],
    ['ownerResourceId', 'ASSET_B'],
    ['ownerResourceType', 'ORDER'],
    ['objectKey', buildSealedObjectKey(active.organizationId, contract.documentClass)],
    ['objectKey', active.objectKey],
    ['documentClass', policy.documentClass],
    ['contentType', 'image/png'],
    ['sizeBytes', contract.sizeBytes + 1],
    ['filename', 'other.pdf'],
    ['checksum', 'other-etag'],
    ['createdAt', new Date(NaN)],
    ['version', 2],
    ['status', 'DELETED'],
    ['deletedAt', new Date(0)],
    ['deletedBy', 'user-b'],
    ['deletionReason', 'duplicate record'],
    ['scanState', 'CLEAN'],
    ['scanQueuedAt', new Date(0)],
    ['scanAttempts', 1],
    ['scanEngine', 'scanner'],
    ['scanVersion', 'v1'],
    ['scanSignature', 'signature'],
    ['scanSignatureVersion', 'v1'],
    ['scanFailureReason', 'failure'],
    ['scanNextAttemptAt', new Date(0)],
    ['scanLeaseOwner', 'worker'],
    ['scanLeaseExpiresAt', new Date(0)],
    ['scannedAt', new Date(0)],
    ['quarantinedAt', new Date(0)],
    ['quarantineReason', 'reason'],
  ])('rejects a created row with inconsistent %s before consumption (#%#)', (field, value) =>
    asUser(async () => {
      const { service, uploadIntent, storage, document, enqueue } = setupUpload({ [field]: value });
      await expect(service.finalize({ uploadIntentId, ...asset })).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
        details: undefined,
      });
      expect(document.create).toHaveBeenCalledTimes(1);
      expect(uploadIntent.updateMany).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
      expect(storage.remove).not.toHaveBeenCalled();
    }),
  );

  it.each([
    { mismatch: 'missing row', patch: null },
    { mismatch: 'unexpected owner', patch: asset },
  ])('rejects an unowned upload with $mismatch', ({ patch }) =>
    asUser(async () => {
      const { service, uploadIntent, storage, document, enqueue } = setupUpload(patch);
      await expect(service.finalize({ uploadIntentId })).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
        details: undefined,
      });
      expect(document.create).toHaveBeenCalledTimes(1);
      expect(uploadIntent.updateMany).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
      expect(storage.remove).not.toHaveBeenCalled();
    }),
  );

  it.each([
    { name: 'owned', request: asset, owner: asset },
    { name: 'unowned', request: {}, owner: { ownerResourceId: null, ownerResourceType: null } },
  ])('seals and consumes an $name upload once across a retry', ({ request, owner }) =>
    asUser(async () => {
      const { service, uploadIntent, document, storage, enqueue } = setupUpload();
      const result = await service.finalize({ uploadIntentId, ...request });
      expect(result).toMatchObject({
        ...owner,
        documentClass: active.documentClass,
        status: 'REGISTERED',
        scanState: 'PENDING',
        createdBy: 'user-a',
      });
      expect(result).not.toHaveProperty('objectKey');
      uploadIntent.findUnique.mockResolvedValue({
        ...active,
        state: 'CONSUMED',
        consumedDocumentId: result.id,
      });
      await expect(service.finalize({ uploadIntentId, ...request })).resolves.toEqual(result);
      expect(document.create).toHaveBeenCalledTimes(1);
      expect(storage.copyToSealedKey).toHaveBeenCalledTimes(1);
      expect(storage.head).toHaveBeenCalledWith(active.objectKey);
      expect(storage.copyToSealedKey).toHaveBeenCalledWith({
        sourceKey: active.objectKey,
        destinationKey: expect.stringMatching(new RegExp(`^${sealedPrefix}`)),
        ifMatchETag: 'test-etag',
      });
      expect(storage.remove).toHaveBeenCalledTimes(1);
      expect(storage.remove).toHaveBeenCalledWith(active.objectKey);
      expect(uploadIntent.updateMany).toHaveBeenCalledTimes(1);
      expect(uploadIntent.updateMany).toHaveBeenCalledWith({
        where: {
          id: uploadIntentId,
          organizationId: active.organizationId,
          state: 'ISSUED',
          expiresAt: { gt: expect.any(Date) },
        },
        data: expect.objectContaining({ state: 'CONSUMED', consumedDocumentId: result.id }),
      });
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(enqueue).toHaveBeenCalledWith(
        expect.objectContaining({ document, uploadIntent }),
        expect.objectContaining({
          eventName: DOCUMENT_EVENTS.DOCUMENT_UPLOADED,
          aggregateId: result.id,
          organizationId: active.organizationId,
          payload: expect.objectContaining({
            ...owner,
            documentId: result.id,
            organizationId: active.organizationId,
            documentClass: active.documentClass,
            contentType: active.declaredContentType,
            sizeBytes: active.declaredSizeBytes,
            filename: active.declaredFilename,
            uploadedBy: 'user-a',
            scanState: 'PENDING',
          }),
        }),
      );
    }),
  );

  const owned = { ...contract, ...asset };
  it.each([
    { mismatch: 'hidden class', row: { ...policy, id: contract.id }, request: {} },
    { mismatch: 'foreign tenant', row: { ...contract, organizationId: 'org-b' }, request: {} },
    { mismatch: 'different intent', row: { ...owned, uploadIntentId: 'UPI_2' }, request: asset },
    { mismatch: 'changed owner ID', row: owned, request: { ...asset, ownerResourceId: 'ASSET_B' } },
    {
      mismatch: 'changed owner type',
      row: owned,
      request: { ...asset, ownerResourceType: 'ORDER' },
    },
    { mismatch: 'omitted owner', row: owned, request: {} },
    { mismatch: 'added owner', row: contract, request: asset },
  ])('conceals the consumed document on replay with $mismatch', ({ row, request }) =>
    asUser(async () => {
      const { service, uploadIntent, document, expectNoEffects } = setup();
      uploadIntent.findUnique.mockResolvedValue({
        ...intent,
        documentClass: contract.documentClass,
        state: 'CONSUMED',
        consumedDocumentId: contract.id,
      });
      document.findUnique.mockResolvedValue(row);
      await expect(service.finalize({ uploadIntentId, ...request })).rejects.toMatchObject({
        status: 404,
      });
      expectNoEffects();
    }),
  );

  it('still enforces tenant ownership with insurance enabled', () =>
    asUser(async () => {
      const { service, document, uploadIntent, expectNoEffects } = setup(insurance);
      document.findUnique.mockResolvedValue({ ...policy, organizationId: 'org-b' });
      uploadIntent.findUnique.mockResolvedValue({ ...intent, organizationId: 'org-b' });
      await expect(service.get(policy.id)).rejects.toMatchObject({ status: 404 });
      await expect(service.createDownloadUrl(policy.id)).rejects.toMatchObject({ status: 404 });
      await expect(service.remove(policy.id, deletion)).rejects.toMatchObject({ status: 404 });
      await expect(service.finalize({ uploadIntentId: intent.id })).rejects.toMatchObject({
        status: 404,
      });
      expectNoEffects();
    }));

  it('does not exempt platform operators from selection', () =>
    asUser(async () => {
      const { service, expectNoEffects } = setup();
      await expect(service.createDownloadUrl(policy.id)).rejects.toMatchObject({ status: 404 });
      expectNoEffects();
    }, 'SYSTEM_ADMIN'));

  it('does not grant auditors access when selected', () =>
    asUser(async () => {
      const { service, expectNoEffects } = setup(insurance);
      await expect(service.get(policy.id)).rejects.toMatchObject({ status: 403 });
      await expect(service.createDownloadUrl(policy.id)).rejects.toMatchObject({ status: 403 });
      await expect(service.remove(policy.id, deletion)).rejects.toMatchObject({ status: 403 });
      await expect(service.list(page)).rejects.toMatchObject({ status: 403 });
      expectNoEffects();
    }, 'AUDITOR'));

  it.each([
    ['foreign organization', buildSealedObjectKey('org-ab', contract.documentClass)],
    ['wrong class', buildSealedObjectKey(contract.organizationId, 'STATEMENT')],
    ['staging', buildObjectKey(contract.organizationId, contract.documentClass)],
    ['empty suffix', sealedPrefix],
    ['invalid ULID', `${sealedPrefix}not-a-ulid`],
    ['overflowing ULID', `${sealedPrefix}8${'0'.repeat(25)}`],
    ['invalid alphabet', `${sealedPrefix}0${'O'.repeat(25)}`],
    ['extra segment', `${contract.objectKey}/extra`],
    ['traversal', `${sealedPrefix}../${contract.objectKey}`],
  ])('refuses a %s key on an authorized CLEAN row before any effects', (_, objectKey) =>
    asUser(async () => {
      const { service, document, expectNoEffects } = setup();
      document.findUnique.mockResolvedValue({ ...contract, objectKey });
      await expect(service.createDownloadUrl(contract.id)).rejects.toMatchObject({ status: 404 });
      await expect(service.remove(contract.id, deletion)).rejects.toMatchObject({ status: 404 });
      expectNoEffects();
    }),
  );

  it('rejects a platform operator’s own key on a different organization’s row', () =>
    asUser(async () => {
      const { service, document, expectNoEffects } = setup();
      document.findUnique.mockResolvedValue({ ...contract, organizationId: 'org-b' });
      await expect(service.createDownloadUrl(contract.id)).rejects.toMatchObject({ status: 404 });
      await expect(service.remove(contract.id, deletion)).rejects.toMatchObject({ status: 404 });
      expectNoEffects();
    }, 'SYSTEM_ADMIN'));

  describe('download issuance after signing', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it.each([
      { change: 'deletion', row: { ...contract, status: 'DELETED' }, status: 404 },
      { change: 'disappearance', row: null, status: 404 },
      { change: 'different document', row: { ...contract, id: 'DOC_OTHER' }, status: 404 },
      { change: 'tenant change', row: { ...contract, organizationId: 'org-b' }, status: 404 },
      { change: 'disabled class', row: { ...policy, id: contract.id }, status: 404 },
      {
        change: 'another valid sealed key',
        row: {
          ...contract,
          objectKey: buildSealedObjectKey(contract.organizationId, contract.documentClass),
        },
        status: 404,
      },
      { change: 'scan downgrade', row: { ...contract, scanState: 'INFECTED' }, status: 422 },
    ])('withholds the URL and issuance count on $change', ({ row, status }) =>
      asUser(async () => {
        const { service, document, storage } = setup();
        const issued = jest.spyOn(downloadUrlsIssuedTotal, 'inc');
        document.findUnique.mockResolvedValue(contract);
        storage.createDownloadUrl.mockImplementationOnce(async () => {
          document.findUnique.mockResolvedValue(row);
          return 'signed-get';
        });

        const result = service.createDownloadUrl(contract.id);
        await expect(result).rejects.toMatchObject({ status });
        await expect(result).rejects.not.toHaveProperty('downloadUrl');
        expect(storage.createDownloadUrl).toHaveBeenCalledTimes(1);
        expect(issued).not.toHaveBeenCalled();
      }),
    );

    it('issues once after rechecking an unchanged document', () =>
      asUser(async () => {
        const { service, document, storage } = setup();
        const issued = jest.spyOn(downloadUrlsIssuedTotal, 'inc');
        document.findUnique.mockResolvedValue(contract);

        await expect(service.createDownloadUrl(contract.id)).resolves.toMatchObject({
          downloadUrl: 'signed-get',
        });
        expect(document.findUnique).toHaveBeenCalledTimes(2);
        expect(storage.createDownloadUrl).toHaveBeenCalledTimes(1);
        expect(issued).toHaveBeenCalledTimes(1);
      }));
  });

  it('refuses a different document returned for the requested ID before deletion', () =>
    asUser(async () => {
      const { service, document, expectNoEffects } = setup();
      document.findUnique.mockResolvedValue(contract);
      await expect(service.remove('DOC_OTHER', deletion)).rejects.toMatchObject({ status: 404 });
      expectNoEffects();
    }));

  it.each([0, 2, -1, 0.5, '1', undefined])(
    'does not reload, publish or remove a blob for deletion count %p',
    (count) =>
      asUser(async () => {
        const { service, document, storage, enqueue } = setup();
        document.findUnique.mockResolvedValue(contract);
        document.updateMany.mockResolvedValue({ count });
        await expect(service.remove(contract.id, deletion)).rejects.toMatchObject({
          code: 'OPTIMISTIC_LOCK_FAILED',
        });
        expect(document.findUniqueOrThrow).not.toHaveBeenCalled();
        expect(enqueue).not.toHaveBeenCalled();
        expect(storage.remove).not.toHaveBeenCalled();
      }),
  );

  describe('deletion tombstone', () => {
    const deletedAt = new Date('2026-01-02T03:04:05.678Z');
    const tombstone = {
      status: 'DELETED',
      deletedBy: 'user-a',
      deletedAt,
      deletionReason: deletion.reason,
      version: contract.version + 1,
    };
    beforeEach(() => {
      jest.useFakeTimers({ now: deletedAt });
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it.each([
      { mismatch: 'unchanged row', patch: contract },
      { mismatch: 'another tenant', patch: { organizationId: 'org-b' } },
      { mismatch: 'another document', patch: { id: 'DOC_OTHER' } },
      { mismatch: 'another class', patch: { documentClass: policy.documentClass } },
      {
        mismatch: 'another valid sealed key',
        patch: { objectKey: buildSealedObjectKey(contract.organizationId, contract.documentClass) },
      },
      { mismatch: 'live status', patch: { status: 'REGISTERED' } },
      { mismatch: 'another actor', patch: { deletedBy: 'user-b' } },
      { mismatch: 'another reason', patch: { deletionReason: 'other reason' } },
      { mismatch: 'missing timestamp', patch: { deletedAt: null } },
      { mismatch: 'non-Date timestamp', patch: { deletedAt: deletedAt.toISOString() } },
      { mismatch: 'wrong timestamp', patch: { deletedAt: new Date(deletedAt.getTime() + 1) } },
      { mismatch: 'stale version', patch: { version: contract.version } },
      { mismatch: 'skipped version', patch: { version: contract.version + 2 } },
    ])('does not publish or remove a blob after reloading $mismatch', ({ patch }) =>
      asUser(async () => {
        const { service, document, storage, enqueue } = setup();
        document.findUnique.mockResolvedValue(contract);
        document.findUniqueOrThrow.mockResolvedValue({ ...contract, ...tombstone, ...patch });
        await expect(service.remove(contract.id, deletion)).rejects.toMatchObject({
          code: 'OPTIMISTIC_LOCK_FAILED',
        });
        expect(document.findUniqueOrThrow).toHaveBeenCalledTimes(1);
        expect(enqueue).not.toHaveBeenCalled();
        expect(storage.remove).not.toHaveBeenCalled();
      }),
    );

    it.each([
      ['ORGANIZATION_ADMIN', contract.organizationId],
      ['SYSTEM_ADMIN', 'org-b'],
    ])('uses the authorized row key and deletes only once for %s', (role, organizationId) =>
      asUser(async () => {
        const { service, document, storage, enqueue } = setup();
        const objectKey = buildSealedObjectKey(organizationId, contract.documentClass);
        const identity = {
          id: contract.id,
          organizationId,
          objectKey,
          documentClass: contract.documentClass,
        };
        const row = { ...contract, ...identity };
        const deleted = { ...row, ...tombstone };
        document.findUnique.mockResolvedValue(row);
        document.findUniqueOrThrow.mockResolvedValue(deleted);

        await service.createDownloadUrl(row.id);
        expect(storage.createDownloadUrl).toHaveBeenCalledWith(
          expect.objectContaining({ objectKey }),
        );
        const result = await service.remove(row.id, deletion);
        expect(result).toMatchObject({
          status: 'DELETED',
          deletedAt: deletedAt.toISOString(),
          deletionReason: deletion.reason,
        });
        expect(result).not.toHaveProperty('objectKey');
        document.findUnique.mockResolvedValue(deleted);
        await expect(service.remove(row.id, deletion)).resolves.toEqual(result);
        expect(document.updateMany).toHaveBeenCalledTimes(1);
        expect(document.updateMany).toHaveBeenCalledWith({
          where: { ...identity, status: 'REGISTERED', version: row.version },
          data: { ...tombstone, version: { increment: 1 } },
        });
        expect(document.findUniqueOrThrow).toHaveBeenCalledWith({ where: identity });
        expect(enqueue).toHaveBeenCalledTimes(1);
        expect(enqueue).toHaveBeenCalledWith(
          expect.objectContaining({ document }),
          expect.objectContaining({
            eventName: DOCUMENT_EVENTS.DOCUMENT_DELETED,
            aggregateId: row.id,
            organizationId,
            payload: {
              documentId: row.id,
              organizationId,
              documentClass: row.documentClass,
              deletedBy: 'user-a',
              deletedAt: deletedAt.toISOString(),
              reason: deletion.reason,
            },
          }),
        );
        expect(storage.remove).toHaveBeenCalledTimes(1);
        expect(storage.remove).toHaveBeenCalledWith(objectKey);
      }, role),
    );
  });

  it.each([
    { row: owned, profile: parts, request: asset },
    { row: policy, profile: insurance, request: {} },
  ])(
    'keeps $row.documentClass readable, signable and replayable when available',
    ({ row, profile, request }) =>
      asUser(async () => {
        const { service, document, uploadIntent, storage, enqueue, expectNoEffects } =
          setup(profile);
        document.findUnique.mockResolvedValue(row);
        uploadIntent.findUnique.mockResolvedValue({
          ...intent,
          documentClass: row.documentClass,
          state: 'CONSUMED',
          consumedDocumentId: row.id,
        });
        await expect(service.get(row.id)).resolves.toMatchObject({ filename: row.filename });
        await expect(service.finalize({ uploadIntentId, ...request })).resolves.toMatchObject({
          id: row.id,
          ownerResourceType: row.ownerResourceType,
          ownerResourceId: row.ownerResourceId,
        });
        expectNoEffects();
        await expect(service.createDownloadUrl(row.id)).resolves.toMatchObject({
          downloadUrl: 'signed-get',
        });
        await expect(service.requestUploadUrl(row)).resolves.toMatchObject({
          uploadUrl: 'signed-put',
        });
        expect(storage.createDownloadUrl).toHaveBeenCalledTimes(1);
        expect(storage.createUploadUrl).toHaveBeenCalledTimes(1);
        expect(enqueue).toHaveBeenCalledTimes(1);
      }),
  );
});
