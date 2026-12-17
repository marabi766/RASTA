import { HttpStatus } from '@nestjs/common';
import {
  isPublicAssetDocument,
  provinceAssetOperation,
  restrictedAssetDossier,
  restrictedAssetRefusal,
  restrictedAssetTimeline,
  type ProvinceProfile,
} from '@rasta/config';
import { apiErrorSchema, ERROR_CODES } from '@rasta/contracts';
import { getContext, RastaError } from '@rasta/nest-common';
import type { Request } from 'express';
import { z } from 'zod';
import type { ProxyResponse } from './proxy.service';

type AssetProjection = (response: ProxyResponse) => ProxyResponse;
const ASSET_LIST = /^\/v1\/+assets\/*$/i;
const dossierIdentity = z.object({
  asset: z.object({ id: z.string().min(1), organizationId: z.string().min(1) }),
});
const refusalEnvelope = apiErrorSchema.pick({
  message: true,
  correlationId: true,
  timestamp: true,
  traceId: true,
  path: true,
});

function restrictedHeaders(response: ProxyResponse): Record<string, string> {
  const headers: Record<string, string> = {
    ...response.headers,
    'cache-control': 'private, no-store',
  };
  delete headers['etag'];
  delete headers['last-modified'];
  delete headers['content-length'];
  return headers;
}

function privateAssetRead(request: Request, project?: (body: unknown) => unknown): AssetProjection {
  // Neither the owner nor Express may reuse a representation from another
  // tenant or a previous deployment profile.
  delete request.headers['if-none-match'];
  delete request.headers['if-modified-since'];
  return (response) => {
    if (response.status === HttpStatus.NOT_MODIFIED) throw RastaError.upstreamUnavailable('asset');
    const headers = restrictedHeaders(response);
    if (request.method === 'HEAD') return { ...response, headers, body: undefined };
    if (!project || response.status >= HttpStatus.BAD_REQUEST) return { ...response, headers };
    const projected = project(response.body);
    if (!projected) throw RastaError.upstreamUnavailable('asset');
    return { ...response, headers, body: projected };
  };
}

function dossierProjection(request: Request, insurance: boolean): AssetProjection {
  const { organizationId } = getContext();
  // Route matching folds case, while the asset ID must match the owner's
  // decoded path parameter exactly.
  let assetId: string;
  try {
    assetId = decodeURIComponent(request.path.split('/').filter(Boolean)[2] ?? '');
  } catch {
    throw RastaError.validation([{ path: 'id', message: 'Invalid asset ID', code: 'invalid_id' }]);
  }
  return privateAssetRead(request, (body) => {
    const identity = dossierIdentity.safeParse(body);
    if (
      !identity.success ||
      identity.data.asset.organizationId !== organizationId ||
      identity.data.asset.id !== assetId
    ) {
      throw RastaError.upstreamUnavailable('asset');
    }
    return insurance ? body : restrictedAssetDossier(body);
  });
}

/** Shared asset routes stay available even when insurance is disabled. */
export function assetProjection(
  request: Request,
  profile: ProvinceProfile,
  query: string,
): AssetProjection | undefined {
  const operation = provinceAssetOperation(request.path);
  const insurance = profile.modules.includes('insurance');
  const read = request.method === 'GET' || request.method === 'HEAD';
  if (read && operation === 'dossier') return dossierProjection(request, insurance);
  if (read && operation === 'insurance-quotes') return privateAssetRead(request);
  if (insurance) return undefined;
  const body: unknown = request.body;
  if (
    operation === 'documents' &&
    request.method === 'POST' &&
    typeof body === 'object' &&
    body !== null &&
    'kind' in body &&
    body.kind === 'INSURANCE_POLICY'
  ) {
    throw RastaError.forbidden('This operation is disabled for this deployment');
  }
  if (operation === 'documents' && request.method === 'POST') {
    return (response) => {
      if (response.status < HttpStatus.BAD_REQUEST && !isPublicAssetDocument(response.body)) {
        // The owner may have committed the write. Keep the outcome unconfirmed.
        throw RastaError.upstreamUnavailable('asset');
      }
      return response;
    };
  }
  const refusal = request.method === 'POST' && restrictedAssetRefusal(operation);
  if (refusal) {
    return (response) => {
      if (response.status !== HttpStatus.UNPROCESSABLE_ENTITY) return response;
      // Rebuild from safe metadata only, including when the owner sends a
      // legacy rule code or puts the missing items in details.
      const envelope = refusalEnvelope.safeParse(response.body);
      const { message, ...metadata } = envelope.success ? envelope.data : { message: '' };
      return {
        status: response.status,
        headers: restrictedHeaders(response),
        body: { ...metadata, code: ERROR_CODES.BUSINESS_RULE_VIOLATION, message: refusal(message) },
      };
    };
  }
  if (!read) return undefined;
  // The owner matches inspections OR active policies. Even membership and
  // cursors disclose policy expiry, so response projection would be too late.
  if (ASSET_LIST.test(request.path) && new URLSearchParams(query).has('expiringWithinDays')) {
    throw RastaError.forbidden('This operation is disabled for this deployment');
  }
  if (operation !== 'timeline') return undefined;
  if (new URLSearchParams(query).getAll('category').includes('INSURANCE')) {
    throw RastaError.forbidden('This operation is disabled for this deployment');
  }
  return privateAssetRead(request, restrictedAssetTimeline);
}
