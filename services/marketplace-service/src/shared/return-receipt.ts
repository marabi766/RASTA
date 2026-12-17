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
} from '@rasta/contracts';
import { getOrganizationId, RastaError } from '@rasta/nest-common';
import { map, type Observable } from 'rxjs';

// Only a verified completion is eligible for signing. Neither the stored digest
// nor the credential is a serializable property of the returned view.
const verified = new WeakMap<object, string>();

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
    verified.set(result, binding);
    return result;
  }

  replay<T>(stored: T, status: number): T {
    if (status !== this.status || !stored || typeof stored !== 'object' || !('binding' in stored)) {
      throw RastaError.internal('Unverified write completion');
    }
    return this.confirm(stored, stored.binding);
  }
}

/** Sign only at the HTTP boundary so an authorized retry can refresh its bearer. */
@Injectable()
export class ReturnReceiptInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(
      map((value: unknown) => {
        if (!value || typeof value !== 'object') return value;
        const binding = verified.get(value);
        if (!binding) return value;
        const { headers } = context
          .switchToHttp()
          .getRequest<{ headers: { authorization?: string } }>();
        const token = headers.authorization?.match(/^Bearer +([^\s,]+)$/i)?.[1];
        if (!token) throw RastaError.unauthenticated();
        return {
          ...value,
          receiptProof: createHmac('sha256', token).update(binding).digest('base64url'),
        };
      }),
    );
  }
}
