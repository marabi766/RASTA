/**
 * The historical suites also exercise logistics, maintenance and construction.
 * No provincial profile selects those domains. Limit this fixture to this Jest
 * module registry and the historical dimensions only. Authorization, source
 * validation, amount checks, settlement, database and audit remain real.
 * Province restrictions have their own tests without this fixture.
 */
jest.mock('../src/config/province-profile', () => {
  const actual = jest.requireActual<typeof import('../src/config/province-profile')>(
    '../src/config/province-profile',
  );
  type Input = Parameters<typeof actual.visibleTransactionTypes>[0];
  const visibleTransactionTypes: typeof actual.visibleTransactionTypes = (profile: Input) => [
    ...actual.visibleTransactionTypes(profile),
    'LOGISTICS',
    'MAINTENANCE_SERVICE',
    'CONSTRUCTION_STATEMENT',
  ];
  const visibleHistoryDimensions: typeof actual.visibleHistoryDimensions = (profile: Input) => ({
    types: visibleTransactionTypes(profile),
    lines: [
      ...actual.visibleHistoryDimensions(profile).lines,
      'LOGISTICS',
      'MAINTENANCE',
      'CONSTRUCTION',
    ],
  });
  return { ...actual, visibleTransactionTypes, visibleHistoryDimensions };
});

export {};
