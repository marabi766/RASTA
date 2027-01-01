/** A fresh, independent application for the gateway preflight in decision tests. */
export const independentApplication: typeof fetch = async (url, init) => {
  if (
    init?.method !== 'GET' ||
    init.body !== undefined ||
    String(url) !== 'http://gateway.test:3000/v1/suppliers/SUP_1'
  ) {
    throw new Error('Unexpected qualification preflight');
  }
  return Response.json({
    id: 'SUP_1',
    organizationId: 'ORG-SUP',
    displayName: 'تأمین‌کننده نمونه',
    status: 'ACTIVE',
    capabilities: ['GOODS_SUPPLY'],
    qualifiedFor: [],
    registeredAt: '2026-10-20T08:00:00.000Z',
    suspensions: [],
    qualifications: [
      {
        id: 'QUA_1',
        capability: 'GOODS_SUPPLY',
        state: 'SUBMITTED',
        submittedBy: 'USR_APPLICANT',
        submittedAt: '2026-10-21T08:00:00.000Z',
        statement: null,
        evidence: [],
        decidedBy: null,
        decidedAt: null,
        rejectionReason: null,
        current: false,
      },
    ],
  });
};
