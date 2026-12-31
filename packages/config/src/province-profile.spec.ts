import {
  EnvValidationError,
  PROVINCE_MODULE_REGISTRY,
  parseProvinceProfile,
  loadProvinceProfile,
  missingInstalledOperationModules,
  provinceApiModule,
  provinceNotificationAssetSetting,
  provinceServices,
  type ProvinceModule,
  type ProvinceProfile,
} from './index';

const provinceId = 'sample-north';

describe('provinceNotificationAssetSetting', () => {
  it.each([
    { modules: ['insurance'], setting: 'ASSET_SERVICE_URL' },
    { modules: ['parts', 'procurement', 'rfq', 'insurance'], setting: 'ASSET_SERVICE_URL' },
    { modules: ['parts', 'procurement', 'rfq'], setting: undefined },
  ])('selects the ownership check for $modules', ({ modules, setting }) => {
    const profile = parseProvinceProfile({ provinceId, modules });
    expect(provinceServices(profile).has('asset')).toBe(true);
    expect(provinceServices(profile).has('notification')).toBe(true);
    expect(provinceNotificationAssetSetting(profile)).toBe(setting);
  });
});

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
      inventory: [],
      'return-shipments': ['parts', 'inventory'],
      rewards: [],
      insurance: [],
    });
    expect(Object.isFrozen(PROVINCE_MODULE_REGISTRY)).toBe(true);
    expect(Object.isFrozen(PROVINCE_MODULE_REGISTRY.rfq)).toBe(true);
    expect(Object.isFrozen(PROVINCE_MODULE_REGISTRY['return-shipments'])).toBe(true);
    const input = { provinceId, modules: ['rfq', 'procurement'] };
    expect(parseProvinceProfile(input)).toStrictEqual(input);
  });

  it.each([['inventory'], ['insurance'], ['rewards'], ['return-shipments', 'inventory', 'parts']])(
    'accepts explicit selection of %s without enabling other modules',
    (...modules) => {
      expect(parseProvinceProfile({ provinceId, modules }).modules).toEqual(modules);
    },
  );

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
    { modules: ['parts', 'return-shipments'] },
    { modules: ['inventory', 'return-shipments'] },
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

describe('deployment selection', () => {
  const purchasingModules = ['parts', 'procurement', 'rfq'];

  it.each([
    '{"provinceId":"sample-a","modules":["parts"],"provinceId":"sample-b"}',
    '{"provinceId":"sample-b","modules":["parts"],"provinceId":"sample-a"}',
    '{"provinceId":"sample-a","province\\u0049d":"sample-b","modules":["parts"]}',
    '{"\\u0070rovinceId":"sample-b","provinceId":"sample-a","modules":["parts"]}',
    '{"modules":["parts"],"provinceId":"sample-a","modules":["procurement","rfq"]}',
    '{"modules":["procurement","rfq"],"provinceId":"sample-a","modules":["parts"]}',
    '{"provinceId":"sample-a","modules":["parts"],"mod\\u0075les":["procurement","rfq"]}',
    '{"provinceId":"sample-a","\\u006dodules":["procurement","rfq"],"modules":["parts"]}',
    '{"provinceId":"sample-a","modules":["parts"],"sample-key":{},"sample-key":true}',
  ])('rejects duplicate top-level keys without disclosing keys or values (#%#)', (raw) => {
    expect.assertions(3);
    try {
      loadProvinceProfile({ RASTA_PROVINCE_PROFILE: raw });
    } catch (error) {
      expect(error).toBeInstanceOf(EnvValidationError);
      expect(error).toMatchObject({
        issues: [{ path: 'RASTA_PROVINCE_PROFILE', message: 'Duplicate province profile field' }],
      });
      expect(String(error)).not.toMatch(/sample|parts|procurement|rfq/);
    }
  });

  it('preserves key-like text, escaped quotes and backslashes in an opaque ID', () => {
    const profile = {
      provinceId: 'آزمایش-\\",{"modules":["parts"],"provinceId":"sample"}\\',
      modules: purchasingModules,
    };
    const raw = JSON.stringify(profile, null, 2);
    expect(loadProvinceProfile({ RASTA_PROVINCE_PROFILE: raw })).toStrictEqual(profile);
  });

  it.each([
    ['high', 'sample\uD800'],
    ['low', 'sample\uDC00'],
    ['embedded', 'sample\uDFFF-id'],
  ])('rejects a lone %s surrogate in the deployment ID without disclosing it', (_, id) => {
    const raw = JSON.stringify({ provinceId: id, modules: purchasingModules });
    const load = () => loadProvinceProfile({ RASTA_PROVINCE_PROFILE: raw });
    expect(load).toThrow(EnvValidationError);
    expect(load).not.toThrow(/sample/);
  });

  it('preserves a supplementary character encoded as a JSON surrogate pair', () => {
    const profile = loadProvinceProfile({
      RASTA_PROVINCE_PROFILE:
        '{"provinceId":"آزمایش-\\uD83D\\uDE9A","modules":["parts","procurement","rfq"]}',
    });
    expect(profile).toStrictEqual({ provinceId: 'آزمایش-🚚', modules: purchasingModules });
  });

  it.each([undefined, '', 'private-input', '{"provinceId":"private-input","modules":["rfq"]}'])(
    'rejects missing, malformed or inconsistent profiles without disclosing input (#%#)',
    (raw) => {
      const load = () => loadProvinceProfile({ RASTA_PROVINCE_PROFILE: raw });
      expect(load).toThrow(EnvValidationError);
      expect(load).not.toThrow(/private-input/);
    },
  );

  it('keeps only the explicitly enabled modules', () => {
    const profile = { provinceId, modules: ['procurement'] };
    expect(loadProvinceProfile({ RASTA_PROVINCE_PROFILE: JSON.stringify(profile) })).toEqual(
      profile,
    );
  });

  it.each([
    ['/v1/products', 'parts'],
    ['/v1/offers/a', 'parts'],
    ['/v1/cart', 'parts'],
    ['/v1/orders/a', 'parts'],
    ['/v1/returns', 'parts'],
    ['/v1/returns/R1', 'parts'],
    ['/v1/returns/R1/decisions', 'parts'],
    ['/v1/returns/R1/cancellation', 'parts'],
    ['/v1/returns/dispatch-reconciliation', 'parts'],
    ['/v1/returns/R1/dispatch-reconciliation', 'return-shipments'],
    ['/v1/returns/R1//%64ISPATCH%2DReconciliation/', 'return-shipments'],
    ['/v1/settlements/S1/returns/R1', 'parts'],
    ['/v1/settlements/S1//%72ETURNS/R1/', 'parts'],
    ['/v1/settlements', undefined],
    ['/v1/settlements/returns', undefined],
    ['/v1/settlements/S1/other/returns', undefined],
    ['/v1/demand-requests/a/withdraw', 'procurement'],
    ['/v1/aggregations/a/cancel', 'procurement'],
    ['/v1/aggregation-settings', 'procurement'],
    ['/v1//aggregations/a/%72FQ/', 'rfq'],
    ['/v1/rfqs/a/quotations/mine', 'rfq'],
    ['/v1/purchase-orders', 'rfq'],
    ['/v1/purchase-order-approvals', 'rfq'],
    ['/v1/purchase-order-approvals/POA_1', 'rfq'],
    ['/v1/warehouses/W1', 'inventory'],
    ['/v1/stock/reservations', 'inventory'],
    ['/v1/shipments/S1/tracking', 'inventory'],
    ['/v1/return-shipments', 'return-shipments'],
    ['/v1/rewards', 'rewards'],
    ['/v1/insurance-policies/P1', 'insurance'],
    ['/v1/assets/A1//%69nsurance-Policies/', 'insurance'],
    ['/v1/assets/A1/insurance-policies/issuance', 'insurance'],
    ['/v1/assets/A1%2FB/insurance-policies/issuance', 'insurance'],
    ['/v1/assets/A1//%69nsurance-Claims/C1/decision', 'insurance'],
    ['/v1/assets/A1/insurance-quotes', 'insurance'],
    ['/v1/assets/A1%2FB//%69nsurance%2DQuo%74es/', 'insurance'],
    ['/v1/assets/A1%2finsurance-quotes', 'insurance'],
    ['/v1/assets/:id/insurance-simulations', 'insurance'],
    ['/v1/assets/A1/insurance-simulations', 'insurance'],
    ['/v1/assets/A1%2FB//%69nsurance%2DSimulations/', 'insurance'],
    ['/v1/assets/A1%2finsurance-simulations', 'insurance'],
    ['/v1/assets/insurance-simulations', undefined],
    ['/v1/assets/insurance-quotes', undefined],
    ['/v1/assets/A1/%2569nsurance-quotes', undefined],
    ['/v1/assets/A1/dossier', undefined],
    ['/v1/assets/A1/inspections', undefined],
    ['/v1/assets/insurance-policies', undefined],
    ['/v1/repair-orders', undefined],
    ['/v1/suppliers', undefined],
  ])('classifies %s', (path, expected) => {
    expect(provinceApiModule(path)).toBe(expected);
  });
});

describe('explicit companion installation', () => {
  const full = { provinceId, modules: ['parts', 'rfq', 'procurement', 'inventory'] };
  const env = { RASTA_PROVINCE_PROFILE: JSON.stringify(full) };
  it('keeps stand-alone deployments closed even when service URLs are set', () => {
    const profile = loadProvinceProfile({ ...env, FLEET_SERVICE_URL: 'http://localhost:3104' });
    expect(provinceServices(profile).has('fleet')).toBe(false);
    expect(provinceServices(profile).has('contract')).toBe(false);
  });
  it('preserves only the five named operational services on the original installation', () => {
    const base = provinceServices(loadProvinceProfile(env));
    const profile = loadProvinceProfile({ ...env, RASTA_INSTALLED_OPERATIONS_FOR: provinceId });
    expect([...provinceServices(profile)].filter((service) => !base.has(service)).sort()).toEqual([
      'analytics',
      'construction',
      'contract',
      'fleet',
      'maintenance',
    ]);
    expect(JSON.stringify(profile)).toBe(env.RASTA_PROVINCE_PROFILE);
    expect(profile.modules).not.toContain('rewards');
    expect(profile.modules).not.toContain('insurance');
    expect(
      provinceServices(parseProvinceProfile(JSON.parse(JSON.stringify(profile)))).has('fleet'),
    ).toBe(false);
  });
  it.each(['', 'other', 'sample-north '])('blocks a mismatched province %s', (value) => {
    expect(() => loadProvinceProfile({ ...env, RASTA_INSTALLED_OPERATIONS_FOR: value })).toThrow(
      EnvValidationError,
    );
  });
  it.each(['parts', 'procurement', 'rfq', 'inventory'])(
    'withholds companions from a copy missing %s until the deployment is complete',
    (removed) => {
      const installed = loadProvinceProfile({ ...env, RASTA_INSTALLED_OPERATIONS_FOR: provinceId });
      const modules = installed.modules.filter((id) => id !== removed);
      const draft = { ...installed, modules };
      expect(missingInstalledOperationModules(modules)).toEqual([removed]);
      expect(provinceServices(draft)).toEqual(provinceServices({ provinceId, modules }));
      expect(() =>
        loadProvinceProfile({
          RASTA_PROVINCE_PROFILE: JSON.stringify(draft),
          RASTA_INSTALLED_OPERATIONS_FOR: provinceId,
        }),
      ).toThrow(EnvValidationError);
      expect(missingInstalledOperationModules(installed.modules)).toEqual([]);
      expect(provinceServices({ ...draft, modules: installed.modules }).has('fleet')).toBe(true);
    },
  );
  it('does not transfer installed services to a different province with identical modules', () => {
    const installed = loadProvinceProfile({ ...env, RASTA_INSTALLED_OPERATIONS_FOR: provinceId });
    const foreign = { ...installed, provinceId: 'sample-south' };
    expect(provinceServices(foreign)).toEqual(provinceServices(parseProvinceProfile(foreign)));
  });
  it('refuses an incomplete deployment and an untrusted plan field', () => {
    expect(() =>
      loadProvinceProfile({
        RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId, modules: ['parts'] }),
        RASTA_INSTALLED_OPERATIONS_FOR: provinceId,
      }),
    ).toThrow(EnvValidationError);
    expect(() => parseProvinceProfile({ ...full, existingOperations: true })).toThrow(
      EnvValidationError,
    );
  });
});
