import {
  restrictedAssetDossier,
  restrictedAssetRefusal,
  restrictedAssetTimeline,
} from './province-asset-views';

describe('restricted asset refusals', () => {
  it.each(['activate', 'status', 'transfer'])(
    'fails closed across both boundaries for %s',
    (op) => {
      const project = restrictedAssetRefusal(op)!;
      const publicMessage = project('New private reason');
      expect(publicMessage).toMatch(/[آ-ی]/);
      expect(project(publicMessage)).toBe(publicMessage);
    },
  );

  it('keeps actionable ownership guidance through a second projection', () => {
    const project = restrictedAssetRefusal('activate')!;
    const missing = project(
      'The asset cannot be activated without an ownership title or registration card.',
    );
    expect(missing).toContain('سند مالکیت');
    expect(project(missing)).toBe(missing);
  });

  it('leaves other operations alone', () => {
    expect(restrictedAssetRefusal('documents')).toBeUndefined();
  });
});

describe('restricted timeline disclosure', () => {
  const inspection = { id: 'public', category: 'INSPECTION' };
  const hidden = {
    id: 'private',
    category: 'DOCUMENT',
    detail: { kind: 'OTHER', documentClass: 'OTHER', claimId: null },
  };

  it.each([{ kind: 'OTHER' }, { kind: 'OTHER', documentClass: 'INSURANCE_POLICY' }, hidden.detail])(
    'discards a private cursor for %j',
    (detail) => {
      for (const visible of [[], [inspection]]) {
        expect(
          restrictedAssetTimeline({
            items: [...visible, { ...hidden, detail }],
            hasMore: true,
            nextCursor: hidden.id,
          }),
        ).toStrictEqual({ items: visible, hasMore: false, nextCursor: null });
      }
    },
  );

  it('preserves a visible continuation across repeated projections', () => {
    const page = { items: [inspection], nextCursor: inspection.id, hasMore: true };
    const filtered = restrictedAssetTimeline({ ...page, items: [hidden, inspection] });
    expect(restrictedAssetTimeline(filtered)).toStrictEqual(page);
  });
});

const restriction = 'اعزام این دستگاه محدود شده است';
const status = 'Asset status is OUT_OF_SERVICE';
const missingPolicy = 'No insurance policy is currently in force';

describe('restricted dossier disclosure', () => {
  it.each([
    'No technical inspection on record',
    'The most recent technical inspection failed',
    'The technical inspection certificate has expired',
  ])('preserves "%s" through repeated projection', (inspection) => {
    const blockers = [status, missingPolicy, inspection];
    const source = {
      asset: { status: 'OUT_OF_SERVICE' },
      compliance: { operable: false, blockers, activeInsurance: null },
      costs: { maintenanceMinor: '0', partsAndOrdersMinor: '0' },
    };
    const result = restrictedAssetDossier(source);
    expect(result?.compliance).toStrictEqual({
      operable: false,
      blockers: [status, restriction, inspection],
    });
    expect(restrictedAssetDossier(result)).toStrictEqual(result);
    expect(source.compliance.blockers[1]).toBe(missingPolicy);
  });

  it('does not echo new policy wording, status lookalikes or the number of hidden reasons', () => {
    const result = restrictedAssetDossier({
      asset: {},
      compliance: {
        operable: false,
        blockers: [
          'Policy expired',
          'Asset status is INSURANCE_EXPIRED',
          'No technical inspection on record (policy pending)',
        ],
      },
      costs: { maintenanceMinor: '0', partsAndOrdersMinor: '0' },
    });
    expect(result?.compliance).toStrictEqual({ operable: false, blockers: [restriction] });
  });
});
