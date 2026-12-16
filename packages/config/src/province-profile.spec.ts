import {
  EnvValidationError,
  PROVINCE_MODULE_REGISTRY,
  parseProvinceProfile,
  type ProvinceModule,
  type ProvinceProfile,
} from './index';

const provinceId = 'sample-north';

describe('parseProvinceProfile', () => {
  it('isolates direct orders from a second profile with grouped demands and RFQ', () => {
    const modules: ProvinceModule[] = ['parts'];
    const north: ProvinceProfile = parseProvinceProfile({ provinceId, modules });
    modules.push('rfq', 'procurement');
    const south = parseProvinceProfile({ provinceId: 'sample-south', modules });
    modules.length = 0;

    expect(north).toStrictEqual({ provinceId, modules: ['parts'] });
    expect(south).toStrictEqual({
      provinceId: 'sample-south',
      modules: ['parts', 'rfq', 'procurement'],
    });
    expect(Object.isFrozen(north)).toBe(true);
    expect(Object.isFrozen(north.modules)).toBe(true);
    expect(Object.isFrozen(south.modules)).toBe(true);
  });

  it('permits grouped demands without enabling direct orders or RFQs', () => {
    const input = { provinceId, modules: ['procurement'] };
    expect(parseProvinceProfile(input)).toStrictEqual(input);
  });

  it('requires only the declared dependencies regardless of selection order', () => {
    expect(PROVINCE_MODULE_REGISTRY).toStrictEqual({
      parts: [],
      procurement: [],
      rfq: ['procurement'],
    });
    expect(Object.isFrozen(PROVINCE_MODULE_REGISTRY)).toBe(true);
    expect(Object.isFrozen(PROVINCE_MODULE_REGISTRY.rfq)).toBe(true);
    const input = { provinceId, modules: ['rfq', 'procurement'] };
    expect(parseProvinceProfile(input)).toStrictEqual(input);
  });

  it('refuses an incomplete selection without modifying it or borrowing a previous selection', () => {
    parseProvinceProfile({ provinceId, modules: ['procurement', 'rfq'] });
    const input = { provinceId: 'sample-south', modules: ['parts', 'rfq'] };
    expect(() => parseProvinceProfile(input)).toThrow('rfq requires procurement');
    expect(input.modules).toStrictEqual(['parts', 'rfq']);
  });

  it.each([
    null,
    {},
    { modules: ['parts'] },
    { provinceId },
    Object.create({ provinceId, modules: ['parts'] }) as unknown,
    { provinceId, modules: ['parts'], extra: true },
  ])('refuses malformed or implicit profiles (%#)', (input) => {
    expect(() => parseProvinceProfile(input)).toThrow(EnvValidationError);
  });

  it.each(['', '  ', ' sample', 'sample\n', 'sample\u0000', '\u200b', null, 1])(
    'refuses invalid province IDs (%#)',
    (id) => {
      expect(() => parseProvinceProfile({ provinceId: id, modules: ['parts'] })).toThrow(
        EnvValidationError,
      );
    },
  );

  it.each([
    { modules: [] },
    { modules: null },
    { modules: 'parts' },
    { modules: ['parts', false] },
    { modules: ['parts', 'unknown'] },
    { modules: ['constructor'] },
    { modules: ['__proto__'] },
    { modules: ['Parts'] },
    { modules: ['parts '] },
    { modules: ['parts', 'procurement', 'parts'] },
    { modules: ['rfq'] },
  ])('rejects invalid selections as a whole (%#)', ({ modules }) => {
    expect(() => parseProvinceProfile({ provinceId, modules })).toThrow(EnvValidationError);
  });

  it('keeps untrusted IDs, keys and selections out of configuration errors', () => {
    const input = { provinceId: 'sample id', modules: ['sample-module'], 'sample-key': true };
    expect.assertions(2);
    try {
      parseProvinceProfile(input);
    } catch (error) {
      expect(error).toBeInstanceOf(EnvValidationError);
      expect(String(error)).not.toContain('sample');
    }
  });
});
