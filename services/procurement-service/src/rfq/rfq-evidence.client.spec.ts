import { randomBytes } from 'node:crypto';
import { InternalHttpClient, InternalTokenService } from '@rasta/nest-common';
import { QUOTATION_RECEIPT_CHAIN_LIMIT } from '../config/env';
import { QUOTATION_SEALING } from '../quotation/sealing';
import { MAX_CHAIN_BYTES, RfqEvidenceClient, type RfqChain } from './rfq-evidence.client';

const buyer = `ORG_${'1'.repeat(26)}`;
const other = `ORG_${'2'.repeat(26)}`;
const rfqId = `RFQ_${'3'.repeat(26)}`;
const quotationId = `QOT_${'4'.repeat(26)}`;
const genesis = QUOTATION_SEALING.genesisReceipt(rfqId);
const empty: RfqChain = { rfqId, genesis, head: genesis, links: [] };

function link(revision: number, previousReceipt: string): RfqChain['links'][number] {
  const receivedAt = '2026-03-19T10:00:00.123Z';
  const facts = {
    revision,
    ciphertextSha256: 'a'.repeat(64),
    contentCommitment: 'b'.repeat(64),
  };
  return {
    ...facts,
    seq: revision,
    quotationId,
    receivedAt,
    previousReceipt,
    receipt: QUOTATION_SEALING.nextReceipt(rfqId, previousReceipt, {
      ...facts,
      entryId: quotationId,
      receivedAt: new Date(receivedAt),
    }),
  };
}

const first = link(1, genesis);
const second = link(2, first.receipt);
const chain: RfqChain = { rfqId, genesis, head: second.receipt, links: [first, second] };
const unavailable = { status: 503, code: 'UPSTREAM_UNAVAILABLE' };

describe('RfqEvidenceClient', () => {
  const tokens = new InternalTokenService(randomBytes(24).toString('hex'), 'rasta-internal', 300);
  const transport = jest.fn<Promise<Response>, Parameters<typeof fetch>>();
  const client = (timeoutMs = 5000): RfqEvidenceClient =>
    new RfqEvidenceClient(
      {
        AUDIT_SERVICE_URL: 'https://audit.test/',
        PROCUREMENT_AUDIT_REQUEST_TIMEOUT_MS: timeoutMs,
      },
      tokens,
      transport,
    );

  afterEach(() => {
    transport.mockReset();
    jest.restoreAllMocks();
  });

  it('gets each buyer’s own evidence for the same RFQ using only the signed service identity', async () => {
    const seen: string[] = [];
    transport.mockImplementation(async (url, init) => {
      expect(url).toBe(`https://audit.test/v1/internal/rfq-evidence/${rfqId}/chain`);
      expect(init).toMatchObject({ method: 'GET', redirect: 'manual' });
      const headers = new Headers(init?.headers);
      expect(headers.has('authorization')).toBe(false);
      expect(headers.has('x-organization-id')).toBe(false);
      expect(headers.get('x-correlation-id')).toBeTruthy();
      const claims = await tokens.verify(String(headers.get('x-internal-token')), 'audit-service');
      expect(claims).toMatchObject({ callerService: 'procurement-service', purpose: 'SERVICE' });
      seen.push(String(claims.organizationId));
      return Response.json(claims.organizationId === buyer ? chain : empty);
    });

    const source = client();
    await expect(source.fetchChain(buyer, rfqId)).resolves.toEqual(chain);
    await expect(source.fetchChain(other, rfqId)).resolves.toEqual(empty);
    expect(seen).toEqual([buyer, other]);
  });

  it.each(['', '  ', undefined, null])(
    'refuses missing buyer %p before signing or I/O',
    async (id) => {
      const authorize = jest.spyOn(InternalHttpClient.prototype, 'authorize');
      await expect(client().fetchChain(id as string, rfqId)).rejects.toMatchObject(unavailable);
      expect(authorize).not.toHaveBeenCalled();
      expect(transport).not.toHaveBeenCalled();
    },
  );

  it('refuses an invalid RFQ path before I/O', async () => {
    await expect(client().fetchChain(buyer, '..')).rejects.toMatchObject(unavailable);
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([
    ['another RFQ', { ...chain, rfqId: `RFQ_${'5'.repeat(26)}` }],
    ['wrong genesis', { ...empty, genesis: first.receipt, head: first.receipt }],
    ['truncated chain', { ...chain, links: [first] }],
    ['empty chain with a non-genesis head', { ...empty, head: first.receipt }],
    ['extra field', { ...chain, supplierOrganizationId: other }],
    ['extra link field', { ...chain, links: [first, { ...second, price: '10' }] }],
    ['sequence gap', { ...chain, links: [first, { ...second, seq: 3 }] }],
    [
      'revision gap',
      {
        ...chain,
        links: [first, { ...link(3, first.receipt), seq: 2 }],
        head: link(3, first.receipt).receipt,
      },
    ],
    ['wrong predecessor', { ...chain, links: [first, { ...second, previousReceipt: genesis }] }],
    ['edited commitment', { ...chain, links: [{ ...first, contentCommitment: genesis }, second] }],
    ['invalid timestamp', { ...chain, links: [first, { ...second, receivedAt: 'invalid' }] }],
    [
      'too many links',
      { ...chain, links: Array.from({ length: QUOTATION_RECEIPT_CHAIN_LIMIT + 1 }, () => null) },
    ],
  ])('refuses %s', async (_reason, body) => {
    transport.mockResolvedValueOnce(Response.json(body));
    await expect(client().fetchChain(buyer, rfqId)).rejects.toMatchObject(unavailable);
  });

  it.each([
    ['non-200', () => Response.json(empty, { status: 403 })],
    ['redirect', () => Response.redirect('https://elsewhere.test/', 307)],
    ['malformed JSON', () => new Response('{')],
    [
      'oversized valid JSON without a declared length',
      () => new Response(JSON.stringify(empty) + ' '.repeat(MAX_CHAIN_BYTES)),
    ],
  ])('fails closed on %s without another request', async (_reason, response) => {
    transport.mockResolvedValueOnce(response());
    await expect(client().fetchChain(buyer, rfqId)).rejects.toMatchObject(unavailable);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each(['headers', 'body'])('aborts stalled %s and reports unavailable', async (stage) => {
    transport.mockImplementationOnce(async () =>
      stage === 'headers' ? new Promise<Response>(() => {}) : new Response(new ReadableStream()),
    );
    await expect(client(100).fetchChain(buyer, rfqId)).rejects.toMatchObject(unavailable);
    expect(transport.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });
});
