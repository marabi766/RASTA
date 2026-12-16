import { SealingScheme } from '@rasta/sealing';
import { rfqChainSchema, type RfqChain } from '../rfq/rfq-evidence.client';
import { QUOTATION_SEALING } from './sealing';
import { verifyReceipts } from './verify-receipts';

const issuedAt = new Date('2026-03-19T10:00:00.123Z');
const rfq = {
  issuedAt,
  quotationClosingAt: new Date(issuedAt.getTime() + 10),
  id: `RFQ_${'1'.repeat(26)}`,
  organizationId: `ORG_${'2'.repeat(26)}`,
};
const otherRfq = `RFQ_${'3'.repeat(26)}`;
const first = `QOT_${'4'.repeat(26)}`;
const second = `QOT_${'5'.repeat(26)}`;
const genesis = QUOTATION_SEALING.genesisReceipt(rfq.id);
const differentDigest = 'f'.repeat(64);

/** Recompute even deliberately invalid histories so a digest check alone cannot reject them. */
function evidence(
  history: [string, number, number?][] = [
    [first, 1],
    [second, 1],
    [first, 2],
  ],
): RfqChain {
  let head = genesis;
  const links = history.map(([quotationId, revision, offset = 0], index) => {
    const previousReceipt = head;
    const receivedAt = new Date(issuedAt.getTime() + offset);
    const facts = {
      revision,
      ciphertextSha256: 'a'.repeat(64),
      contentCommitment: 'b'.repeat(64),
    };
    head = QUOTATION_SEALING.nextReceipt(rfq.id, previousReceipt, {
      ...facts,
      entryId: quotationId,
      receivedAt,
    });
    return {
      ...facts,
      seq: index + 1,
      quotationId,
      receivedAt: receivedAt.toISOString(),
      previousReceipt,
      receipt: head,
    };
  });
  return rfqChainSchema.parse({ rfqId: rfq.id, genesis, head, links });
}

function localRows(audit: RfqChain): Parameters<typeof verifyReceipts>[1] {
  return audit.links.map((link) => ({
    ...link,
    organizationId: rfq.organizationId,
    rfqId: rfq.id,
    receivedAt: new Date(link.receivedAt),
  }));
}

describe('verifyReceipts', () => {
  afterEach(() => jest.restoreAllMocks());

  it('accepts interleaved revisions without opening a quotation or changing either snapshot', () => {
    const audit = evidence();
    const local = localRows(audit);
    const before = structuredClone({ local, audit });
    const open = jest.spyOn(SealingScheme.prototype, 'open');
    expect(verifyReceipts(rfq, local, audit)).toBe(true);
    expect(open).not.toHaveBeenCalled();
    expect({ local, audit }).toEqual(before);
  });

  it('accepts an empty RFQ only with its own genesis and matching independent head', () => {
    const empty = evidence([]);
    expect(verifyReceipts(rfq, [], empty)).toBe(true);
    expect(verifyReceipts(rfq, [], { ...empty, head: differentDigest })).toBe(false);
    expect(verifyReceipts(rfq, [], { ...empty, genesis: differentDigest })).toBe(false);
    expect(verifyReceipts(rfq, [], { ...empty, rfqId: otherRfq })).toBe(false);
  });

  it.each([-1, 10])('rejects a rehashed receipt outside the window at offset %i ms', (offset) => {
    const audit = evidence([
      [first, 1, offset],
      [first, 2, 1],
    ]);
    expect(verifyReceipts(rfq, localRows(audit), audit)).toBe(false);
  });

  it('requires nondecreasing revision times per quotation even with interleaved suppliers', () => {
    for (const offset of [1, 2]) {
      const audit = evidence([
        [first, 1],
        [first, 2, 2],
        [second, 1],
        [first, 3, offset],
      ]);
      expect(verifyReceipts(rfq, localRows(audit), audit)).toBe(offset === 2);
    }
  });

  it('rejects a consistent replacement history even if its links also replace the audit links', () => {
    const original = evidence();
    const rewritten = evidence([
      [first, 1],
      [second, 1],
      [second, 2],
    ]);
    const local = localRows(rewritten);
    expect(verifyReceipts(rfq, local, rewritten)).toBe(true);
    expect(verifyReceipts(rfq, local, original)).toBe(false);
    expect(verifyReceipts(rfq, local, { ...rewritten, head: original.head })).toBe(false);
  });

  it('recomputes the digest when both copies agree on a modified commitment', () => {
    const audit = evidence();
    audit.links[1].contentCommitment = differentDigest;
    expect(verifyReceipts(rfq, localRows(audit), audit)).toBe(false);
  });

  it.each([
    ['buyer', { organizationId: `ORG_${'6'.repeat(26)}` }],
    ['RFQ', { rfqId: otherRfq }],
    ['invalid date', { receivedAt: new Date(NaN) }],
  ])('rejects a local row with a different %s', (_, change) => {
    const audit = evidence();
    const [a, b, c] = localRows(audit);
    expect(verifyReceipts(rfq, [a, { ...b, ...change }, c], audit)).toBe(false);
  });

  it('rejects missing, extra and reordered rows without sorting or matching only the tail', () => {
    const audit = evidence();
    const [a, b, c] = localRows(audit);
    expect(verifyReceipts(rfq, [a, c], audit)).toBe(false);
    expect(verifyReceipts(rfq, [a, b], audit)).toBe(false);
    expect(verifyReceipts(rfq, [a, b, c, c], audit)).toBe(false);
    expect(verifyReceipts(rfq, [b, a, c], audit)).toBe(false);
    audit.links.push(audit.links[2]);
    expect(verifyReceipts(rfq, [a, b, c], audit)).toBe(false);
  });

  it.each([
    ['missing initial', [2]],
    ['skipped', [1, 3]],
    ['repeated', [1, 1]],
    ['reordered', [1, 3, 2]],
  ] as const)('rejects matching, rehashed histories with %s revisions', (_, revisions) => {
    const audit = evidence(revisions.map((revision) => [first, revision]));
    expect(verifyReceipts(rfq, localRows(audit), audit)).toBe(false);
  });

  it.each([{ seq: 4 }, { previousReceipt: genesis }])(
    'checks metadata outside the digest even when both copies agree on %p',
    (change) => {
      const audit = evidence();
      Object.assign(audit.links[1], change);
      expect(verifyReceipts(rfq, localRows(audit), audit)).toBe(false);
    },
  );

  it.each([
    { seq: 3 },
    { quotationId: first },
    { revision: 2 },
    { receivedAt: '2026-03-19T10:00:00.124Z' },
    { ciphertextSha256: differentDigest },
    { contentCommitment: differentDigest },
    { previousReceipt: genesis },
    { receipt: differentDigest },
  ])('checks every audit link field independently of the head (%p)', (change) => {
    const audit = evidence();
    const local = localRows(audit);
    Object.assign(audit.links[1], change);
    expect(verifyReceipts(rfq, local, audit)).toBe(false);
  });
});
