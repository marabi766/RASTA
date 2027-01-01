/** Call only from a buyer's authenticated GET branch. A general order read
 * or a changed status must still fail the fixture's unexpected-request check.
 */
export function isHomeReceiptQueue(path: string, params: URLSearchParams): boolean {
  return (
    path === '/v1/orders' &&
    params.size === 3 &&
    params.get('role') === 'BUYER' &&
    params.get('status') === 'AWAITING_RECEIPT_CONFIRMATION' &&
    params.get('limit') === '20'
  );
}
