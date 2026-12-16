import { parseProcurementProfile } from './procurement-profile';

const profile = { provinceId: 'test-1', modules: ['rewards', 'rfq', 'procurement'] };

it('preserves the full deployment selection without assuming module order', () => {
  expect(parseProcurementProfile(JSON.stringify(profile))).toEqual(profile);
});

it('distinguishes a valid empty selection from an invalid profile', () => {
  const empty = { ...profile, modules: [] };
  expect(parseProcurementProfile(JSON.stringify(empty))).toEqual(empty);
});

const modules = ['rfq', 'insurance', 'rewards', 'parts', 'procurement'];
const selections = modules.reduce<string[][]>(
  (sets, name) => [...sets, ...sets.map((set) => [...set, name])],
  [[]],
);

it.each(selections.map((modules) => ({ provinceId: 'آزمایشی-۱', modules })))(
  'requires procurement exactly when RFQ is selected in $modules',
  (selection) => {
    const enabled = new Set(selection.modules);
    const invalid = enabled.has('rfq') && !enabled.has('procurement');
    expect(parseProcurementProfile(JSON.stringify(selection))).toEqual(
      invalid ? undefined : selection,
    );
  },
);

it.each([
  undefined,
  '',
  '{',
  'null',
  JSON.stringify([profile]),
  JSON.stringify({ ...profile, provinceId: 'test/1' }),
  JSON.stringify({ ...profile, provinceId: 'آزمایشی\u202e' }),
  JSON.stringify({ ...profile, provinceId: ' ' }),
  JSON.stringify({ ...profile, modules: ['parts', 'rewards', 'parts'] }),
  JSON.stringify({ ...profile, modules: ['insurance', 'insurance', 'rewards'] }),
  JSON.stringify({ ...profile, organizationId: 'ORG-B' }),
  JSON.stringify({ ...profile, modules: [...profile.modules, 'rewards'] }),
  JSON.stringify({ ...profile, modules: [...profile.modules, 'unknown'] }),
])('rejects the entire invalid selection at index %#', (raw) => {
  expect(parseProcurementProfile(raw)).toBeUndefined();
});
