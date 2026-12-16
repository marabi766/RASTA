import { parseProvinceProfile } from '@rasta/config';
import { RastaError } from '@rasta/nest-common';
import type { AssetRepository } from '../asset/asset.repository';
import { reprojectInsurance } from './reproject.command';

describe('policy event re-projection', () => {
  const options = {
    dryRun: false,
    reissue: true,
    pageSize: 1,
    transferRule: { coveragesFollowingVehicle: [] },
  };
  const now = new Date('2026-09-17T06:00:00Z');

  it('refuses even a forced reissue before scanning any tenant when disabled', async () => {
    const query = jest.fn(async () => []);
    const repository = { client: { $queryRaw: query } } as unknown as AssetRepository;
    const profile = parseProvinceProfile({
      provinceId: 'example',
      modules: ['parts', 'procurement', 'rfq'],
    });
    await expect(reprojectInsurance(repository, options, now, profile)).rejects.toThrow(RastaError);
    expect(query).not.toHaveBeenCalled();
  });

  it('still scans for eligible policies when enabled', async () => {
    const query = jest.fn(async () => []);
    const repository = { client: { $queryRaw: query } } as unknown as AssetRepository;
    const profile = parseProvinceProfile({ provinceId: 'example', modules: ['insurance'] });
    await expect(reprojectInsurance(repository, options, now, profile)).resolves.toMatchObject({
      scanned: 0,
      emitted: 0,
    });
    expect(query).toHaveBeenCalledTimes(1);
  });
});
