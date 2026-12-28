import type { ReadResult } from '@/server/suppliers';

const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SERVER_ERROR_MIN = 500;

export function canRetrySupplierRead(result: ReadResult<unknown> | undefined): boolean {
  return (
    result?.kind === 'UNAVAILABLE' &&
    (result.status === HTTP_TOO_MANY_REQUESTS || result.status >= HTTP_SERVER_ERROR_MIN)
  );
}
