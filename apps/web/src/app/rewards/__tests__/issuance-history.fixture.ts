import {
  issuanceUrl,
  type issued,
  issuedStatement,
  reversedStatement,
  stubReads as stubRewardReads,
} from '@/test/reward-issuance';

export { revocationsUrl } from '@/test/reward-issuance';

export const issuedBreakdown = {
  ...issuedStatement,
  status: 'POSTED' as const,
  grantPoints: '15000',
  capReductionPoints: '2655',
};
export const issuedAfterCompensation = {
  ...issuedBreakdown,
  status: 'COMPENSATED' as const,
  compensationPoints: '-12345',
  remainingPoints: '0',
};
export const reversedBreakdown = {
  ...reversedStatement,
  status: 'COMPENSATED' as const,
  grantPoints: '5000',
  capReductionPoints: '2999',
};
export const beforeReversal = {
  ...reversedBreakdown,
  status: 'POSTED' as const,
  compensationPoints: '0',
  remainingPoints: '2001',
};
export const absentOutcome = { source: 'FIXTURE', outcome: null };
export const preAwardRevocation = {
  source: 'FIXTURE',
  outcome: { status: 'REVOKED_BEFORE_AWARD', addedPoints: '0' },
};
export const firstRevocations = {
  source: 'FIXTURE',
  revocations: Array.from({ length: 25 }, (_, index) => ({
    issuanceId: 'private-pre-award-' + (index + 1),
    ...preAwardRevocation.outcome,
  })),
  nextCursor: 'private-pre-award-25',
};
export const lastRevocations = {
  source: 'FIXTURE',
  revocations: [{ issuanceId: 'private-pre-award-26', ...preAwardRevocation.outcome }],
};

export const revokedOutcomesUrl = issuanceUrl + '/revoked-outcomes?limit=25';
export const firstRevokedOutcomes = {
  source: 'FIXTURE',
  items: Array.from({ length: 25 }, (_, index) => ({
    issuanceId: 'private-revoked-' + (index + 1),
    outcome: index % 2 === 0 ? preAwardRevocation.outcome : reversedBreakdown,
  })),
  nextCursor: 'private-revoked-25',
};
export const lastRevokedOutcomes = {
  source: 'FIXTURE',
  items: [{ issuanceId: 'private-revoked-26', outcome: issuedAfterCompensation }],
};

export const issuanceOutcomesUrl = issuanceUrl + '/outcomes?limit=25';
export const firstIssuanceOutcomes = {
  ...firstRevokedOutcomes,
  items: [
    { issuanceId: 'private-active-1', outcome: issuedBreakdown },
    ...firstRevokedOutcomes.items.slice(1),
  ],
};

export const issuancePageUrl = issuanceUrl + '?limit=25&sortDir=desc';

export const compensatedPageUrl = issuancePageUrl + '&compensatedOnly=true';
export const retainedPageUrl = issuancePageUrl + '&retainedOnly=true';
export const cappedPageUrl = issuancePageUrl + '&cappedOnly=true';
export const cappedRetainedPageUrl = cappedPageUrl + '&retainedOnly=true';
export const cappedCompensatedPageUrl = cappedPageUrl + '&compensatedOnly=true';

const pageUrls = [
  issuancePageUrl,
  compensatedPageUrl,
  retainedPageUrl,
  cappedPageUrl,
  cappedRetainedPageUrl,
  cappedCompensatedPageUrl,
];

// Keep the shared fixture's tenant checks and transport doubles. Only serve
// issuance pages to a reader that explicitly requests newest-first order.
export function stubReads(...args: Parameters<typeof stubRewardReads>): void {
  const [request] = args;
  stubRewardReads(...args);
  const read = request.getMockImplementation();
  if (!read) throw new Error('Missing fixture reader');
  request.mockImplementation((url, init) => {
    const path = String(url);
    if (path === issuanceUrl || path.startsWith(issuanceUrl + '?')) {
      if (!pageUrls.some((base) => path === base || path.startsWith(base + '&cursor=')))
        throw new Error('Expected a descending issuance page');
      return read(issuanceUrl, init);
    }
    return read(url, init);
  });
}

// Model the service's append order, exclusive cursor and whole-history totals.
export function issuanceResponse(
  postings: readonly (typeof issued)[],
  path: string,
  capped: ReadonlySet<string> = new Set(),
): Response {
  const { origin, pathname, searchParams } = new URL(path);
  const limit = Number(searchParams.get('limit'));
  const compensatedOnly = searchParams.get('compensatedOnly') === 'true';
  const retainedOnly = searchParams.get('retainedOnly') === 'true';
  const cappedOnly = searchParams.get('cappedOnly') === 'true';
  if (
    origin + pathname !== issuanceUrl ||
    searchParams.get('sortDir') !== 'desc' ||
    (compensatedOnly && retainedOnly) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    throw new Error('Invalid issuance read');
  const all = [...postings].reverse();
  const rows = all.filter(
    (row) =>
      (!cappedOnly || capped.has(row.issuanceId)) &&
      (!compensatedOnly || row.compensationPoints < 0) &&
      (!retainedOnly || row.compensationPoints === 0),
  );
  const cursor = searchParams.get('cursor');
  const start = cursor === null ? 0 : rows.findIndex((row) => row.issuanceId === cursor) + 1;
  if (cursor !== null && !start) return Response.json({}, { status: 400 });
  const history = rows.slice(start, start + limit);
  const total = (key: 'originalPoints' | 'remainingPoints' | 'compensationPoints'): string =>
    String(all.reduce((sum, row) => sum + BigInt(row[key]), 0n));
  return Response.json({
    source: 'FIXTURE',
    history,
    summary: {
      originalPoints: total('originalPoints'),
      remainingPoints: total('remainingPoints'),
      compensationPoints: total('compensationPoints'),
    },
    ...(start + history.length < rows.length && { nextCursor: history.at(-1)?.issuanceId }),
  });
}
