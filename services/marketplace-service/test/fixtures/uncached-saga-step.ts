import type { OrderService } from '../../src/order/order.service';

/** Activity tests without a stored step or a provider restriction. */
export const uncachedSagaStep: OrderService['onceForSaga'] = async (
  _order,
  _step,
  _activity,
  call,
  reconcile,
) => {
  const prior = await reconcile?.();
  return prior ? prior.result : call();
};
