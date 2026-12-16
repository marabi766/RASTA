import { restrictedAssetDossier } from './province-asset-views';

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
