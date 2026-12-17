import { Readable } from 'node:stream';
import type { Logger } from '@rasta/logging';
import type { DocumentEnv } from '../config/env';
import { DOCUMENT_EVENTS, documentScannedPayload } from '../events/events';
import type { EventPublisher } from '../events/publisher';
import type { PrismaService } from '../prisma/prisma.service';
import { buildObjectKey, buildSealedObjectKey, KEY_ROOT_SEALED } from '../storage/object-key';
import type { ObjectStorage } from '../storage/storage.port';
import type { ClaimedDocument, ScanRepository } from './scan.repository';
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
  const scans = {
    claim: jest.fn().mockResolvedValue([document]),
    completeIfHeld: jest.fn().mockResolvedValue(true),
    rescheduleIfHeld: jest.fn(),
  };
  const tx = {};
  const transaction = jest.fn((work: (client: typeof tx) => Promise<boolean>) => work(tx));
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
  const scanner = {
    name: engine,
    inspectsContent: true,
    health: jest.fn(),
    scan: jest.fn(async ({ open }: ScanRequest): Promise<ScanResult> => {
      const stream = await open();
      stream.resume();
      return {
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
    }),
  } satisfies MalwareScanner;
  const log = jest.fn();
  const worker = new ScanWorker(
    { transaction } as unknown as PrismaService,
    scans as unknown as ScanRepository,
    { enqueue } as unknown as EventPublisher,
    {
      DOCUMENT_SCAN_BATCH_SIZE: 1,
      DOCUMENT_SCAN_LEASE_SECONDS: 60,
      DOCUMENT_SCAN_MAX_ATTEMPTS: 3,
      DOCUMENT_SCAN_MAX_BYTES: maxBytes,
    } as DocumentEnv,
    storage,
    scanner,
    { error: log, warn: log, debug: log, info: log } as unknown as Logger,
  );
  return { worker, document, scans, scanner, storage, enqueue, tx, log };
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
    ['unknown claimed class', sealed.replace('/CONTRACT/', '/UNKNOWN/'), 'UNKNOWN'],
  ] as const)(
    'rejects %s before scanning or reading, with retries still available',
    async (_, key, claimedClass) => {
      const { worker, document, scans, scanner, storage, enqueue, tx, log } = setup(
        key,
        claimedClass,
      );
      await expect(worker.tick()).resolves.toBe(1);
      expect(scanner.scan).not.toHaveBeenCalled();
      expect(scanner.health).not.toHaveBeenCalled();
      for (const method of Object.values(storage)) expect(method).not.toHaveBeenCalled();
      expect(scans.rescheduleIfHeld).not.toHaveBeenCalled();
      const failure = {
        documentId: document.id,
        scanState: 'FAILED',
        failureReason: 'OBJECT_UNREADABLE',
        engine: scanner.name,
      };
      expect(scans.completeIfHeld).toHaveBeenCalledTimes(1);
      expect(scans.completeIfHeld).toHaveBeenCalledWith(tx, expect.objectContaining(failure));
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

  it('does not publish a rejected key after losing the lease', async () => {
    const { worker, scans, enqueue } = setup(buildObjectKey(organizationId, documentClass));
    scans.completeIfHeld.mockResolvedValue(false);
    await expect(worker.tick()).resolves.toBe(1);
    expect(scans.completeIfHeld).toHaveBeenCalledTimes(1);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('scans the matching sealed object once and records the scanner verdict', async () => {
    const { worker, scanner, storage, scans, tx } = setup(sealed);
    await expect(worker.tick()).resolves.toBe(1);
    expect(scanner.scan).toHaveBeenCalledTimes(1);
    expect(storage.openReadStream).toHaveBeenCalledTimes(1);
    expect(storage.openReadStream).toHaveBeenCalledWith({ objectKey: sealed, maxBytes });
    expect(scans.completeIfHeld).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        scanState: 'CLEAN',
        failureReason: null,
      }),
    );
  });
});
