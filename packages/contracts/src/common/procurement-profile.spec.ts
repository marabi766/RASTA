import profiles from './__tests__/procurement-profiles.json';
import { parseProcurementProfile } from './procurement-profile';

const profile = { provinceId: 'test-1', modules: ['rewards', 'rfq', 'procurement'] };

it('preserves the full deployment selection without assuming module order', () => {
  expect(parseProcurementProfile(JSON.stringify(profile))).toEqual(profile);
});

const modules = [
  'rfq',
  'insurance',
  'rewards',
  'parts',
  'procurement',
  'inventory',
  'return-shipments',
];
const selections = modules.reduce<string[][]>(
  (sets, name) => [...sets, ...sets.map((set) => [...set, name])],
  [[]],
);

it.each(selections.map((modules) => ({ provinceId: 'آزمایشی-۱', modules })))(
  'validates the entire module selection $modules',
  (selection) => {
    const enabled = new Set(selection.modules);
    const invalid =
      enabled.size === 0 ||
      (enabled.has('rfq') && !enabled.has('procurement')) ||
      (enabled.has('return-shipments') && (!enabled.has('parts') || !enabled.has('inventory')));
    expect(parseProcurementProfile(JSON.stringify(selection))).toEqual(
      invalid ? undefined : selection,
    );
  },
);

it.each(['ir.yazd', 'Zone_42', '17', 'آزمایشی-۱'])('preserves opaque ID %s', (provinceId) => {
  const selection = { provinceId, modules: ['inventory', 'rewards'] };
  expect(parseProcurementProfile(JSON.stringify(selection))).toEqual(selection);
});

it.each(profiles.accepted)('preserves the opaque profile at index %#', (selection) => {
  expect(parseProcurementProfile(JSON.stringify(selection))).toEqual(selection);
});

it('allows escaped unique keys and key-like punctuation inside an opaque ID', () => {
  const provinceId = 'zone:"modules":\\';
  const raw = `{ "m\\u006fdules" : ["parts"], "province\\u0049d" : ${JSON.stringify(provinceId)} }`;
  expect(parseProcurementProfile(raw)).toEqual({ provinceId, modules: ['parts'] });
});

it.each(profiles.duplicateKeys)('rejects duplicate profile keys at index %#', (raw) => {
  expect(parseProcurementProfile(raw) === undefined).toBe(true);
});

it.each([
  ...profiles.rejected.map((selection) => JSON.stringify(selection)),
  undefined,
  '',
  '{',
  'null',
  JSON.stringify([profile]),
  JSON.stringify({ ...profile, provinceId: 'test 1' }),
  JSON.stringify({ ...profile, provinceId: 17 }),
  JSON.stringify({ ...profile, provinceId: ' ' }),
  JSON.stringify({ ...profile, modules: ['parts', 'rewards', 'parts'] }),
  JSON.stringify({ ...profile, modules: ['insurance', 'insurance', 'rewards'] }),
  JSON.stringify({ ...profile, modules: ['inventory', 'rewards', 'inventory'] }),
  JSON.stringify({ ...profile, organizationId: 'ORG-B' }),
  JSON.stringify({ ...profile, modules: [...profile.modules, 'rewards'] }),
  JSON.stringify({ ...profile, modules: [...profile.modules, 'unknown'] }),
])('rejects the entire invalid selection at index %#', (raw) => {
  expect(parseProcurementProfile(raw)).toBeUndefined();
});
