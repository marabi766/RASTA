import { Readable } from 'node:stream';
import type { Logger } from '@rasta/logging';
import type { DocumentEnv } from '../config/env';
import { DOCUMENT_EVENTS, documentScannedPayload } from '../events/events';
import type { EventPublisher } from '../events/publisher';
import type { PrismaService } from '../prisma/prisma.service';
import { buildObjectKey, buildSealedObjectKey, KEY_ROOT_SEALED } from '../storage/object-key';
import type { ObjectStorage } from '../storage/storage.port';
import { type ClaimedDocument, ScanRepository } from './scan.repository';
import { ScanWorker } from './scan.worker';
import type { MalwareScanner, ScanRequest, ScanResult } from './scanner.port';

const organizationId = 'ORG-A';
const documentClass = 'CONTRACT';
const sealed = buildSealedObjectKey(organizationId, documentClass);
const maxBytes = 4096;

function setup(objectKey: string, claimedClass: string = documentClass) {
  const document: ClaimedDocument = {
    id: 'DOC_SAMPLE',
    organizationId,
    documentClass: claimedClass,
    objectKey,
    contentType: 'application/pdf',
    sizeBytes: 4,
    scanAttempts: 0,
  };
  const row: Record<string, unknown> = {
    ...document,
    scanState: 'PENDING',
    scanLeaseOwner: null,
    scanNextAttemptAt: null,
  };
  // Match Prisma's scalar equality filters, including omission of undefined fields.
  const updateMany = jest.fn(
    async ({
      where,
      data,
    }: {
      where: Record<string, unknown>;
      data: Record<string, unknown> & { scanAttempts: { increment: number } };
    }) => {
      if (
        !Object.entries(where).every(([key, value]) => value === undefined || row[key] === value)
      ) {
        return { count: 0 };
      }
      Object.assign(row, data, {
        scanAttempts: Number(row.scanAttempts) + data.scanAttempts.increment,
      });
      return { count: 1 };
    },
  );
  const tx = { document: { updateMany } };
  const transaction = jest.fn((work: (client: typeof tx) => Promise<boolean>) => work(tx));
  const prisma = { transaction } as unknown as PrismaService;
  const scans = new ScanRepository(prisma);
  jest.spyOn(scans, 'claim').mockImplementation(async ({ owner }) => {
    row.scanLeaseOwner = owner;
    return [document];
  });
  const enqueue = jest
    .fn<Promise<void>, [unknown, { payload: unknown }]>()
    .mockResolvedValue(undefined);
  const storage = {
    createUploadUrl: jest.fn(),
    createDownloadUrl: jest.fn(),
    head: jest.fn(),
    readPrefix: jest.fn(),
    copyToSealedKey: jest.fn(),
    remove: jest.fn(),
    openReadStream: jest.fn().mockResolvedValue(Readable.from([Buffer.from('%PDF')])),
    isHealthy: jest.fn(),
  } satisfies ObjectStorage;
  const engine = 'test-scanner';
  const result: ScanResult = {
    engine,
    verdict: 'CLEAN',
    engineVersion: null,
    signatureVersion: null,
    signatureAgeSeconds: null,
    signature: null,
    failureReason: null,
    retryable: false,
    scannedAt: new Date(),
  };
  const scanner = {
    name: engine,
    inspectsContent: true,
    health: jest.fn(),
    scan: jest.fn(async ({ open }: ScanRequest): Promise<ScanResult> => {
      const stream = await open();
      stream.resume();
      return result;
    }),
  } satisfies MalwareScanner;
  const log = jest.fn();
  const worker = new ScanWorker(
    prisma,
    scans,
    { enqueue } as unknown as EventPublisher,
    {
      DOCUMENT_SCAN_BATCH_SIZE: 1,
      DOCUMENT_SCAN_LEASE_SECONDS: 60,
      DOCUMENT_SCAN_MAX_ATTEMPTS: 3,
      DOCUMENT_SCAN_RETRY_BASE_MS: 1000,
      DOCUMENT_SCAN_RETRY_MAX_MS: 5000,
      DOCUMENT_SCAN_MAX_BYTES: maxBytes,
    } as DocumentEnv,
    storage,
    scanner,
    { error: log, warn: log, debug: log, info: log } as unknown as Logger,
  );
  return { worker, document, scanner, storage, enqueue, tx, log, row, updateMany, result };
}

describe('ScanWorker sealed object boundary', () => {
  it.each([
    [
      'foreign tenant with a shared prefix',
      buildSealedObjectKey('ORG-AB', documentClass),
      documentClass,
    ],
    ['wrong class', buildSealedObjectKey(organizationId, 'STATEMENT'), documentClass],
    [
      'malformed suffix',
      `${KEY_ROOT_SEALED}/${organizationId}/${documentClass}/invalid`,
      documentClass,
    ],
    ['extra segment', `${sealed}/extra`, documentClass],
    ['staging', buildObjectKey(organizationId, documentClass), documentClass],
  ] as const)(
    'rejects %s before scanning or reading, with retries still available',
    async (_, key, claimedClass) => {
      const { worker, document, row, scanner, storage, enqueue, tx, log } = setup(
        key,
        claimedClass,
      );
      await expect(worker.tick()).resolves.toBe(1);
      expect(scanner.scan).not.toHaveBeenCalled();
      expect(scanner.health).not.toHaveBeenCalled();
      for (const method of Object.values(storage)) expect(method).not.toHaveBeenCalled();

      const failure = {
        documentId: document.id,
        scanState: 'FAILED',
        failureReason: 'OBJECT_UNREADABLE',
        engine: scanner.name,
      };
      expect(row).toMatchObject({
        scanState: failure.scanState,
        scanFailureReason: failure.failureReason,
        scanEngine: failure.engine,
        scanNextAttemptAt: null,
      });
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(enqueue).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          eventName: DOCUMENT_EVENTS.DOCUMENT_SCANNED,
          organizationId,
          aggregateId: document.id,
        }),
      );
      expect(documentScannedPayload.parse(enqueue.mock.calls[0]?.[1].payload)).toMatchObject({
        ...failure,
        organizationId,
        documentClass: claimedClass,
      });
      expect(JSON.stringify([log.mock.calls, enqueue.mock.calls])).not.toContain(key);
    },
  );

  it('refuses an unknown claimed class without reading, writing or publishing', async () => {
    const { worker, scanner, storage, updateMany, enqueue } = setup(
      sealed.replace('/CONTRACT/', '/UNKNOWN/'),
      'UNKNOWN',
    );
    await expect(worker.tick()).resolves.toBe(1);
    expect(scanner.scan).not.toHaveBeenCalled();
    for (const method of Object.values(storage)) expect(method).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('does not publish a rejected key after losing the lease', async () => {
    const { worker, updateMany, enqueue } = setup(buildObjectKey(organizationId, documentClass));
    updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(worker.tick()).resolves.toBe(1);
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('scans the matching sealed object once and records the scanner verdict', async () => {
    const { worker, scanner, storage, row, enqueue } = setup(sealed);
    await expect(worker.tick()).resolves.toBe(1);
    expect(scanner.scan).toHaveBeenCalledTimes(1);
    expect(storage.openReadStream).toHaveBeenCalledTimes(1);
    expect(storage.openReadStream).toHaveBeenCalledWith({ objectKey: sealed, maxBytes });
    expect(row).toMatchObject({ scanState: 'CLEAN', scanFailureReason: null });
    expect(enqueue).toHaveBeenCalledTimes(1);
  });
});

describe('ScanWorker conditional writes', () => {
  const infected = { verdict: 'INFECTED', signature: 'sample-signature' } as const;
  const retry = { verdict: 'FAILED', failureReason: 'TIMEOUT', retryable: true } as const;

  describe.each([infected, retry])('$verdict', (outcome) => {
    it.each([
      ['organizationId', 'ORG-B'],
      ['objectKey', buildSealedObjectKey(organizationId, documentClass)],
      ['documentClass', 'STATEMENT'],
      ['scanLeaseOwner', 'another-worker'],
      ['scanState', 'CLEAN'],
      ['id', 'DOC_OTHER'],
    ])('discards the result when %s differs', async (field, replacement) => {
      const { worker, row, scanner, result, updateMany, enqueue } = setup(sealed);
      const before: Record<string, unknown> = {};
      scanner.scan.mockImplementationOnce(async () => {
        row[field] = replacement;
        Object.assign(before, row);
        return { ...result, ...outcome };
      });

      await expect(worker.tick()).resolves.toBe(1);
      expect(updateMany).toHaveBeenCalledTimes(1);
      expect(row).toEqual(before);
      expect(enqueue).not.toHaveBeenCalled();
    });
  });

  it('quarantines the matching object and enqueues both facts once', async () => {
    const { worker, row, scanner, result, enqueue, tx } = setup(sealed);
    scanner.scan.mockResolvedValueOnce({ ...result, ...infected });
    await expect(worker.tick()).resolves.toBe(1);
    expect(row).toMatchObject({
      scanState: 'INFECTED',
      quarantinedAt: result.scannedAt,
      scanAttempts: 1,
      scanLeaseOwner: null,
    });
    expect(enqueue).toHaveBeenCalledTimes(2);
    for (const eventName of [DOCUMENT_EVENTS.DOCUMENT_SCANNED, DOCUMENT_EVENTS.VIRUS_DETECTED]) {
      expect(enqueue).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({ eventName, organizationId }),
      );
    }
    expect(JSON.stringify(enqueue.mock.calls.map(([, event]) => event))).not.toContain(sealed);
  });

  it('schedules a matching retry without publishing a verdict', async () => {
    const { worker, row, scanner, result, enqueue } = setup(sealed);
    scanner.scan.mockResolvedValueOnce({ ...result, ...retry });
    await expect(worker.tick()).resolves.toBe(1);
    expect(row).toMatchObject({
      scanState: 'PENDING',
      scanAttempts: 1,
      scanNextAttemptAt: expect.any(Date),
      scanLeaseOwner: null,
    });
    expect(enqueue).not.toHaveBeenCalled();
  });
});
