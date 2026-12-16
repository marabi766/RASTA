import { parseProvinceProfile } from '@rasta/config';
import { runWithContext } from '@rasta/nest-common';
import type { DocumentEnv } from '../config/env';
import { DOCUMENT_CLASSES, type DocumentClass } from '../content/policy';
import type { EventPublisher } from '../events/publisher';
import type { PrismaService } from '../prisma/prisma.service';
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
  objectKey: 'private-key',
  status: 'REGISTERED',
  scanState: 'CLEAN',
  createdAt: new Date(0),
} as const;
const contract = {
  ...policy,
  id: 'DOC_1',
  documentClass: 'CONTRACT',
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

function setup(profile = parts) {
  const document = {
    findUnique: jest.fn().mockResolvedValue(policy),
    findMany: jest.fn().mockResolvedValue([]),
  };
  const uploadIntent = {
    findUnique: jest.fn().mockResolvedValue(intent),
    updateMany: jest.fn(),
    create: jest.fn().mockResolvedValue({ ...intent, createdAt: new Date(0) }),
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
    expect(uploadIntent.updateMany).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  }
  return { service, document, uploadIntent, storage, enqueue, expectNoEffects };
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
      await expect(service.list(page)).rejects.toMatchObject({ status: 403 });
      expectNoEffects();
    }, 'AUDITOR'));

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
