// Project the audit copy from emitted events, independently of local receipt rows.
export function auditHandler({ scope, events, genesis }, tokens) {
  return async (req, res) => {
    try {
      if (req.method !== 'GET') return res.writeHead(405).end();
      const claims = await tokens.verify(req.headers['x-internal-token'], 'audit-service');
      if (
        req.url !== '/v1/internal/rfq-evidence/' + scope.rfqId + '/chain' ||
        claims.organizationId !== scope.organizationId ||
        claims.callerService !== 'procurement-service' ||
        claims.purpose !== 'SERVICE'
      )
        throw new Error('Invalid audit scope');
      const links = events('QUOTATION_SUBMITTED', 'QUOTATION_REVISED').map(
        ({ payload: { payload } }, index) => {
          const {
            quotationId,
            revision,
            receivedAt,
            contentCommitment,
            ciphertextSha256,
            previousReceipt,
            receipt,
          } = payload;
          return {
            seq: index + 1,
            quotationId,
            revision,
            receivedAt,
            contentCommitment,
            ciphertextSha256,
            previousReceipt,
            receipt,
          };
        },
      );
      const chain = { rfqId: scope.rfqId, genesis, head: links.at(-1)?.receipt ?? genesis, links };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(chain));
    } catch {
      res.writeHead(403).end();
    }
  };
}
