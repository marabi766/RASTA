import { parseProvinceProfile } from '@rasta/config';

export const testProfile = parseProvinceProfile({
  provinceId: 'gateway-test',
  modules: ['parts', 'procurement', 'rfq'],
});
