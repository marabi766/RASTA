import { reviewedRfqRegistration } from '../src/province-rfq';
import { QUOTATION_SEALING } from '../src/quotation/sealing';
import { rfqViewSchema } from '../src/rfq/dto';
import { HOUR, PAST, startRfqApi } from './rfq-helpers';

// This is a release gate for the enabled profile. The application owns the command,
// transition and idempotency records. Only the two external read contracts are stubbed.
const openingContract = reviewedRfqRegistration() ? it : it.skip;
openingContract(
  'opens a closed provincial RFQ with two distinct buyers and an empty receipt chain',
  async () => {
    const identity = 'http://identity.test';
    const audit = 'http://audit.test';
    const h = await startRfqApi({
      RASTA_PROVINCE_PROFILE: JSON.stringify({
        provinceId: 'آزمایش',
        modules: ['parts', 'procurement', 'rfq'],
      }),
      IDENTITY_SERVICE_URL: identity,
      AUDIT_SERVICE_URL: audit,
      PROCUREMENT_RFQ_OPEN_FOUR_EYES: 'true',
    });
    const originalFetch = globalThis.fetch;
    try {
      const { organizationId, aggregation } = await h.readyAggregation(undefined, PAST);
      const actors = ['U1', 'U2'] as const;
      const reads = new Set<string>();
      let chainRead = false;
      const chains = new Map<string, string>();
      jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const req = new Request(input, init);
        if (new URL(req.url).origin === h.supplier.url) return originalFetch(req);
        if (
          req.method !== 'GET' ||
          !req.headers.get('x-internal-token') ||
          req.headers.has('authorization')
        ) {
          throw new Error('Expected authenticated internal read');
        }
        const userId = actors.find(
          (id) => req.url === identity + '/v1/users/' + id + '/organizations',
        );
        if (userId) {
          reads.add(userId);
          return Response.json({
            userId,
            memberships: [{ organizationId, roles: ['ORGANIZATION_ADMIN'] }],
            asOf: (await h.clock.now(h.api.prisma.client)).toISOString(),
          });
        }
        const issuedId = chains.get(req.url);
        if (issuedId) {
          chainRead = true;
          const genesis = QUOTATION_SEALING.genesisReceipt(issuedId);
          return Response.json({ rfqId: issuedId, genesis, head: genesis, links: [] });
        }
        throw new Error('Unexpected RFQ dependency');
      });
      const first = h.admin(organizationId, actors[0]);
      const second = h.admin(organizationId, actors[1]);
      const deadline = new Date(PAST.getTime() + 36 * HOUR);
      const body = h.issueBody(aggregation, { quotationClosingAt: deadline.toISOString() });
      const issued = await first.issueRfq(aggregation.id, body).expect(201);
      const { id } = rfqViewSchema.parse(issued.body);
      chains.set(audit + '/v1/internal/rfq-evidence/' + id + '/chain', id);
      h.clock.set(deadline);
      const closed = await first.closeRfq(id).expect(200);
      const { version } = rfqViewSchema.parse(closed.body);
      reads.clear();
      chainRead = false;
      const command = { expectedVersion: version };
      const proposal = await first.openQuotations(id, command).expect(202);
      await second.openQuotations(id, { ...command, proposal: proposal.body }).expect(200);
      expect(reads).toEqual(new Set(actors));
      expect(chainRead).toBe(true);
      const result = await second.rfq(id).expect(200);
      expect(result.body).toMatchObject({ id, organizationId, status: 'EVALUATING' });
    } finally {
      jest.restoreAllMocks();
      await h.close();
    }
  },
);
