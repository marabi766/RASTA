import { RastaError } from '@rasta/nest-common';
import { moduleSelected } from './province-profile';

export function returnShipmentsSelected(raw: string | undefined): boolean {
  return moduleSelected(raw, 'return-shipments');
}

export function assertReturnShipmentsEnabled(raw: string | undefined): void {
  if (!returnShipmentsSelected(raw)) {
    throw RastaError.forbidden('Return shipments are disabled for this deployment');
  }
}
