import { parseProcurementProfile } from './procurement-profile';

const profile = { provinceId: 'test-1', modules: ['rewards', 'rfq', 'procurement'] };

it('preserves the full deployment selection without assuming module order', () => {
  expect(parseProcurementProfile(JSON.stringify(profile))).toEqual(profile);
});

it('distinguishes a valid empty selection from an invalid profile', () => {
  const empty = { ...profile, modules: [] };
  expect(parseProcurementProfile(JSON.stringify(empty))).toEqual(empty);
});

it.each([
  undefined,
  '',
  '{',
  'null',
  JSON.stringify([profile]),
  JSON.stringify({ ...profile, provinceId: 'test/1' }),
  JSON.stringify({ ...profile, organizationId: 'ORG-B' }),
  JSON.stringify({ ...profile, modules: [...profile.modules, 'rewards'] }),
  JSON.stringify({ ...profile, modules: [...profile.modules, 'unknown'] }),
])('rejects the entire invalid selection at index %#', (raw) => {
  expect(parseProcurementProfile(raw)).toBeUndefined();
});
