import {
  HttpStatus,
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import {
  isPublicAssetDocument,
  loadProvinceProfile,
  provinceApiModule,
  provinceAssetOperation,
  restrictedAssetDossier,
  restrictedAssetRefusal,
  restrictedAssetTimeline,
} from '@rasta/config';
import { isRastaError, RastaError } from '@rasta/nest-common';
import type { Request, Response } from 'express';
import { catchError, map, type Observable } from 'rxjs';

const DISABLED = 'This operation is disabled for this deployment';

/** Enforce selection after authentication and roles, before even an idempotency lookup. */
@Injectable()
export class ProvinceAssetInterceptor implements NestInterceptor {
  private readonly insuranceEnabled = loadProvinceProfile().modules.includes('insurance');

  constructor(private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (this.insuranceEnabled) return next.handle();

    // Classify the route Nest matched, independent of client spelling and asset IDs.
    const route = this.reflector.get<string>(PATH_METADATA, context.getHandler());
    const template = `/v1/assets/${route}`;
    if (provinceApiModule(template) === 'insurance') throw RastaError.forbidden(DISABLED);

    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    const operation = provinceAssetOperation(template);
    const body: unknown = request.body;
    if (
      operation === 'documents' &&
      typeof body === 'object' &&
      body !== null &&
      'kind' in body &&
      body.kind === 'INSURANCE_POLICY'
    ) {
      throw RastaError.forbidden(DISABLED);
    }

    // A cached result may predate class verification and bypass the service.
    if (operation === 'documents' && request.method === 'POST') {
      return next.handle().pipe(
        map((result: unknown) => {
          // A stored write already committed. Do not signal a write refusal.
          if (!isPublicAssetDocument(result)) throw RastaError.upstreamUnavailable('asset');
          return result;
        }),
      );
    }

    const refusal = request.method === 'POST' && restrictedAssetRefusal(operation);
    if (refusal) {
      return next.handle().pipe(
        catchError((error: unknown) => {
          if (!isRastaError(error) || error.status !== HttpStatus.UNPROCESSABLE_ENTITY) throw error;
          // Keep the diagnostic context server-side. Never relay field-level reasons.
          throw RastaError.businessRule(refusal(error.message), error.internalContext);
        }),
      );
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') return next.handle();
    // List membership itself can disclose a policy expiry.
    if (route === '/' && request.query.expiringWithinDays !== undefined) {
      throw RastaError.forbidden(DISABLED);
    }
    if (operation !== 'dossier' && operation !== 'timeline') return next.handle();
    const category = request.query.category;
    if (
      operation === 'timeline' &&
      (category === 'INSURANCE' || (Array.isArray(category) && category.includes('INSURANCE')))
    ) {
      throw RastaError.forbidden(DISABLED);
    }

    // Do not let Express return 304 for an earlier unrestricted representation.
    delete request.headers['if-none-match'];
    delete request.headers['if-modified-since'];
    http.getResponse<Response>().setHeader('Cache-Control', 'private, no-store');
    const project = operation === 'dossier' ? restrictedAssetDossier : restrictedAssetTimeline;
    return next.handle().pipe(
      map((value: unknown) => {
        const restricted = project(value);
        if (!restricted) throw RastaError.upstreamUnavailable('asset');
        return restricted;
      }),
    );
  }
}
