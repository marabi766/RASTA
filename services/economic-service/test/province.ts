import type { ProvinceModule } from '@rasta/config';

/** Synthetic startup input shared by unit, service and HTTP fixtures. */
export function provinceJson(...modules: ProvinceModule[]): string {
  return JSON.stringify({ provinceId: 'economic-test', modules });
}

export const TEST_PROVINCE = provinceJson('parts', 'procurement', 'rfq', 'rewards');
