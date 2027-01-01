import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { attemptDelegate } from '../../test/insurance-attempt-store';
import { hashRequest } from '../asset/idempotency';
import type { PrismaService } from '../prisma/prisma.service';
import { LocalFixtureAcknowledgements } from './fixture-acknowledgements';
import { saleAdapterBinding } from './insurance-quote-comparison';
import { fixtureOffers, fixtureSaleWindow, type InsuranceQuoteResponse } from './insurance-quotes';
import { NewSaleAttemptStore } from './new-sale-attempt-store';
import {
  FixtureNewSaleProvider,
  NewSaleIssuanceAdapter,
  type FixtureReply,
} from './new-sale-issuance';
import { RenewalIssuanceAdapter } from './renewal-issuance';

const actor: RequestContext = {
  requestId: 'req-test',
  correlationId: 'corr-test',
  startedAt: 0,
  authType: 'USER',
  roles: ['FLEET_MANAGER'],
  userId: 'USR-TEST',
  organizationId: 'ORG-A',
  organizationIds: ['ORG-A', 'ORG-B'],
};
const reviewedAt = new Date('2028-02-28T23:59:59Z');
const window = fixtureSaleWindow(reviewedAt);
const selection = { kind: 'REVIEWED', sample: 'sampleA', window, offer: fixtureOffers.sampleA };
const sale = { assetId: 'AST-A', idempotencyKey: 'sample-key', selection };
const renewal = { ...sale, renewalPolicyId: 'INS-A', ownershipBinding: 'a'.repeat(43) };
const timeoutMs = 2000;
const unverified = { status: 'UNVERIFIED' };

function candidate(key: string): FixtureReply {
  return { source: 'FIXTURE', binding: hashRequest(key), reference: randomUUID() };
}

describe('opt-in local insurance fixture evidence', () => {
  let directory: string;
  let snapshot: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(process.cwd(), '.insurance-test-'));
    snapshot = join(directory, 'acknowledgements.json');
  });
  afterEach(async () => {
    jest.useRealTimers();
    await rm(directory, { recursive: true, force: true });
  });

  it('linearizes competing stores and retains the winner even at capacity', async () => {
    const store = () => new LocalFixtureAcknowledgements(directory, 2);
    const first = candidate('same');
    const rival = candidate('same');
    const other = candidate('other');
    const [a, b, c] = await Promise.all(
      [first, rival, other].map((reply) => store().recordIfAbsent(reply)),
    );
    expect([first, rival]).toContainEqual(a);
    expect(b).toEqual(a);
    expect(c).toEqual(other);
    await expect(store().recordIfAbsent(candidate('overflow'))).rejects.toMatchObject({
      status: 503,
    });
    expect(await store().recordIfAbsent(candidate('same'))).toEqual(a);
    expect(await store().lookup(other.binding)).toEqual(other);
    expect(await readdir(directory)).toEqual(['acknowledgements.json']);
  });

  it('never promotes or removes an interrupted writer’s pending evidence', async () => {
    const reply = candidate('published');
    await new LocalFixtureAcknowledgements(directory).recordIfAbsent(reply);
    const pending = snapshot + '.pending';
    await writeFile(pending, '{', { mode: 0o600 });
    const restarted = new LocalFixtureAcknowledgements(directory);
    await expect(restarted.recordIfAbsent(candidate('new'))).rejects.toMatchObject({ status: 503 });
    expect(await restarted.lookup(reply.binding)).toEqual(reply);
    expect(await readFile(pending, 'utf8')).toBe('{');
  });

  it('rejects raw identifiers, extra data and invalid references without writing', async () => {
    const store = new LocalFixtureAcknowledgements(directory);
    const valid = candidate('valid');
    for (const invalid of [
      { ...valid, binding: '../ORG-A' },
      { ...valid, reference: 'customer' },
      { ...valid, policy: 'INS-A' },
    ]) {
      await expect(store.recordIfAbsent(invalid)).rejects.toMatchObject({ status: 400 });
    }
    expect(await store.lookup(valid.binding)).toBeUndefined();
    expect(await readdir(directory)).toEqual([]);
  });

  it('refuses oversized files, symlinks and snapshots copied from another directory', async () => {
    const reply = candidate('foreign');
    const foreign = await mkdtemp(join(directory, 'foreign-'));
    const source = join(foreign, 'acknowledgements.json');
    await new LocalFixtureAcknowledgements(foreign).recordIfAbsent(reply);
    const store = new LocalFixtureAcknowledgements(directory);
    await symlink(source, snapshot);
    await expect(store.lookup(reply.binding)).rejects.toMatchObject({ status: 503 });
    await unlink(snapshot);
    for (const bytes of [await readFile(source), Buffer.alloc(256 * 1024)]) {
      await writeFile(snapshot, bytes, { mode: 0o600 });
      await expect(store.lookup(reply.binding)).rejects.toMatchObject({ status: 503 });
      await expect(store.recordIfAbsent(reply)).rejects.toMatchObject({ status: 503 });
      expect((await readFile(snapshot)).equals(bytes)).toBe(true);
    }
  });

  it.each([
    ['sale', NewSaleIssuanceAdapter, sale],
    ['renewal', RenewalIssuanceAdapter, renewal],
  ] as const)(
    'recovers only the original %s receipt after a lost reply and restart',
    async (_, Adapter, command) => {
      // Dispatch rechecks the UTC sale day. Keep IO timeouts and the monotonic deadline real.
      jest.useFakeTimers({
        now: reviewedAt,
        doNotFake: [
          'clearImmediate',
          'clearTimeout',
          'nextTick',
          'performance',
          'queueMicrotask',
          'setImmediate',
          'setTimeout',
        ],
      });
      const saleBindings = {
        sampleA: saleAdapterBinding(renewal.ownershipBinding, 'sampleA', undefined),
        sampleB: saleAdapterBinding(renewal.ownershipBinding, 'sampleB', undefined),
      };
      const ownership = {
        ownershipBinding: renewal.ownershipBinding,
        receiptBinding: renewal.ownershipBinding,
      };
      const insurance = {
        compareQuotes: async (
          _assetId: string,
          _policyId?: string,
          _ownership?: string | number,
          _overlap?: boolean,
          bindOwnership?: boolean,
        ): Promise<InsuranceQuoteResponse> => ({
          source: 'FIXTURE',
          window,
          offers: fixtureOffers,
          ...(_overlap && { saleBindings }),
          ...(bindOwnership && { ownershipBinding: renewal.ownershipBinding }),
        }),
        newSaleStatusAccess: async () => ({
          ownershipBinding: renewal.ownershipBinding,
          ownershipGeneration: 0,
          saleBindings,
        }),
        renewalReceiptContext: async () => ({ window, ...ownership }),
        isCurrentRenewalAdapter: (_sample: string, pinned: unknown) => pinned === undefined,
        assertRenewalStatusAccess: jest.fn().mockResolvedValue(ownership),
      };
      // Only the simulated database rows and the directory survive replacement.
      const prisma = { client: { idempotencyKey: attemptDelegate() } } as unknown as PrismaService;
      const store = new LocalFixtureAcknowledgements(directory);
      const record = jest.spyOn(store, 'recordIfAbsent');
      const original = new FixtureNewSaleProvider(store, 'LOSE_REPLY_AFTER_ACCEPTANCE');
      const dispatch = jest.spyOn(original, 'simulate');
      const first = new Adapter(insurance, original, timeoutMs, new NewSaleAttemptStore(prisma));
      expect(await runWithContext(actor, () => first.issue(command))).toEqual(unverified);
      expect(dispatch).toHaveBeenCalledTimes(1);
      const [accepted] = record.mock.calls[0];
      const raw = await readFile(snapshot, 'utf8');
      expect(JSON.parse(raw)).toEqual({
        replies: [accepted],
        checksum: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      expect(accepted.binding).toMatch(/^[a-f0-9]{64}$/);

      const replacement = new FixtureNewSaleProvider(new LocalFixtureAcknowledgements(directory));
      const redispatch = jest.spyOn(replacement, 'simulate');
      const lookup = jest.spyOn(replacement, 'lookup');
      const restarted = new Adapter(
        insurance,
        replacement,
        timeoutMs,
        new NewSaleAttemptStore(prisma),
      );
      const status = (context = actor) => runWithContext(context, () => restarted.status(command));
      const retry = () => runWithContext(actor, () => restarted.issue(command));
      expect(await retry()).toEqual(unverified);
      expect(await status({ ...actor, organizationId: 'ORG-B' })).toEqual(unverified);
      await expect(status({ ...actor, userId: 'USR-OTHER' })).rejects.toMatchObject({
        code: 'IDEMPOTENCY_KEY_REUSED',
      });
      expect(lookup).not.toHaveBeenCalled();

      await unlink(snapshot);
      expect(await status()).toEqual(unverified);
      expect(await readdir(directory)).toEqual([]);
      await new LocalFixtureAcknowledgements(directory).recordIfAbsent(candidate('different'));
      expect(await status()).toEqual(unverified);
      for (const damaged of ['{', raw.replace(accepted.reference, randomUUID())]) {
        await writeFile(snapshot, damaged);
        expect(await status()).toEqual(unverified);
        expect(await readFile(snapshot, 'utf8')).toBe(damaged);
      }
      await writeFile(snapshot, raw);
      const expected = { status: 'SIMULATED', reference: 'SIM-' + accepted.reference };
      expect(await status()).toEqual(expected);
      expect(lookup).toHaveBeenLastCalledWith(accepted.binding);
      await unlink(snapshot);
      lookup.mockClear();
      expect(await retry()).toEqual(expected);
      expect(await status()).toEqual(expected);
      expect(lookup).not.toHaveBeenCalled();
      expect(redispatch).not.toHaveBeenCalled();
      expect(dispatch).toHaveBeenCalledTimes(1);
    },
  );
});
