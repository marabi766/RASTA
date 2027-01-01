/** Serve an independent application, leaving the write/receipt probe to record only its own calls. */
export function withIndependentApplication(write: typeof fetch): typeof fetch {
  return async (url, init) => {
    if (
      (init?.method ?? 'GET') !== 'GET' ||
      String(url) !== 'http://gateway.test:3000/v1/suppliers/SUP_1'
    ) {
      return write(url, init);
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
}
