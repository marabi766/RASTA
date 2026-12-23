import { createHash, createHmac } from 'node:crypto';
import {
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import {
  ORDER_PLACEMENT,
  orderPlacementMessage,
  RETURN_WRITE,
  returnReceiptMessage,
  returnReceiptSchema,
} from '@rasta/contracts';
import { getContext, getOrganizationId, RastaError, type RequestContext } from '@rasta/nest-common';
import { map, type Observable } from 'rxjs';
import { z } from 'zod';

// Keep public ReturnRequestView metadata only when the guard permits it. The
// canonical receipt excludes these fields, so a valid digest alone cannot
// prevent retired fields or old controller proofs escaping on a retry.
const nullableText = z.string().nullable().optional();
const returnReplayView = returnReceiptSchema.omit({ receiptProof: true }).extend({
  version: z.number().int().positive().optional(),
  requestedAt: z.string().optional(),
  requestedBy: z.string().optional(),
  authorizedAt: nullableText,
  authorizedBy: nullableText,
  rejectedAt: nullableText,
  rejectedBy: nullableText,
  cancelledAt: nullableText,
  cancelledBy: nullableText,
  returnShipmentId: nullableText,
  inTransitAt: nullableText,
  receivedAt: nullableText,
  inspectedAt: nullableText,
  inspectionReportDocumentId: nullableText,
  resolvedAt: nullableText,
  dispatchReservedAt: nullableText,
});

// An enumerable symbol survives the parts controller's object spread, but never JSON.
// Only the opaque handle travels with the view. A copy cannot change the confirmed
// response, move to another authenticated request or authorize a second emission.
const completionHandle = Symbol('write completion');
const completions = new WeakMap<
  object,
  {
    request: RequestContext;
    binding: string;
    snapshot: string;
    controllerProof: 'placementProof' | 'returnProof';
  }
>();

function consumeCompletion(value: object & { [completionHandle]: unknown }): {
  binding: string;
  view: object;
} {
  const handle = value[completionHandle];
  const view = { ...value };
  Reflect.deleteProperty(view, completionHandle);
  if (!handle || typeof handle !== 'object') throw RastaError.internal('Invalid write completion');
  const evidence = completions.get(handle);
  completions.delete(handle);
  if (!evidence || evidence.request !== getContext()) {
    throw RastaError.internal('Invalid write completion');
  }
  const original = { ...view };
  Reflect.deleteProperty(original, evidence.controllerProof);
  if (evidence.snapshot !== JSON.stringify(original)) {
    throw RastaError.internal('Invalid write completion');
  }
  return { binding: evidence.binding, view };
}

export class WriteCompletion {
  static appliesTo(endpoint: string): boolean {
    return (
      endpoint === ORDER_PLACEMENT ||
      Object.values(RETURN_WRITE).some((route) => route === endpoint)
    );
  }

  static forWrite(
    endpoint: string,
    key: string,
    body: unknown,
    status: number,
  ): WriteCompletion | undefined {
    if (!WriteCompletion.appliesTo(endpoint)) return undefined;
    return new WriteCompletion(endpoint, key, body, status, getOrganizationId());
  }

  private constructor(
    private readonly endpoint: string,
    private readonly key: string,
    private readonly body: unknown,
    private readonly status: number,
    private readonly organizationId: string,
  ) {}

  binding(view: unknown): string {
    const message =
      this.endpoint === ORDER_PLACEMENT
        ? orderPlacementMessage(this.organizationId, this.key, this.body, this.status, view)
        : returnReceiptMessage(
            this.endpoint,
            this.organizationId,
            this.key,
            this.body,
            this.status,
            view,
          );
    if (!message) throw RastaError.internal('Invalid write result');
    return createHash('sha256').update(message).digest('hex');
  }

  confirm<T>(view: T, binding: unknown): T {
    if (!view || typeof view !== 'object' || binding !== this.binding(view)) {
      throw RastaError.internal('Invalid write completion');
    }
    const result = { ...view };
    if ('binding' in result) Reflect.deleteProperty(result, 'binding');
    const handle = Object.freeze({});
    completions.set(handle, {
      request: getContext(),
      binding,
      snapshot: JSON.stringify(result),
      controllerProof: this.endpoint === ORDER_PLACEMENT ? 'placementProof' : 'returnProof',
    });
    return Object.assign(result, { [completionHandle]: handle });
  }

  async replay<T>(stored: unknown, status: number, authorize: (view: T) => Promise<T>): Promise<T> {
    if (status !== this.status || !stored || typeof stored !== 'object') {
      throw RastaError.internal('Unverified write completion');
    }
    // Keep evidence outside the guard's input and preserve its access refusal
    // even for legacy records that predate the digest.
    const { binding, ...view } = stored as { binding?: unknown };
    const authorized = await authorize(view as T);
    if (typeof binding !== 'string') throw RastaError.internal('Unverified write completion');
    if (binding !== this.binding(stored)) {
      throw RastaError.internal('Invalid write completion');
    }
    if (this.endpoint === ORDER_PLACEMENT) return this.confirm(authorized, binding);
    const projection = returnReplayView.safeParse(authorized);
    if (!projection.success) throw RastaError.internal('Invalid write completion');
    return this.confirm(projection.data as T, binding);
  }
}

/** Sign only at the HTTP boundary so an authorized retry can refresh its bearer. */
@Injectable()
export class ReturnReceiptInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(
      map((value: unknown) => {
        if (!value || typeof value !== 'object' || !(completionHandle in value)) return value;
        const { binding, view } = consumeCompletion(value);
        const { headers } = context
          .switchToHttp()
          .getRequest<{ headers: { authorization?: string } }>();
        const token = headers.authorization?.match(/^Bearer +([^\s,]+)$/i)?.[1];
        if (!token) throw RastaError.unauthenticated();
        return {
          ...view,
          receiptProof: createHmac('sha256', token).update(binding).digest('base64url'),
        };
      }),
    );
  }
}
