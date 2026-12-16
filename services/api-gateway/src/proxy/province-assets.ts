import {
  provinceAssetOperation,
  restrictedAssetDossier,
  restrictedAssetTimeline,
  type ProvinceProfile,
} from '@rasta/config';
import { RastaError } from '@rasta/nest-common';
import type { Request } from 'express';
import type { ProxyResponse } from './proxy.service';

type AssetProjection = (response: ProxyResponse) => ProxyResponse;

/** Shared asset routes stay available even when insurance is disabled. */
export function assetProjection(
  request: Request,
  profile: ProvinceProfile,
): AssetProjection | undefined {
  if (profile.modules.includes('insurance')) return undefined;
  const operation = provinceAssetOperation(request.path);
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
  if (request.method !== 'GET' && request.method !== 'HEAD') return undefined;
  if (operation !== 'dossier' && operation !== 'timeline') return undefined;
  if (
    operation === 'timeline' &&
    new URLSearchParams(request.originalUrl.slice(request.path.length))
      .getAll('category')
      .includes('INSURANCE')
  ) {
    throw RastaError.forbidden('This operation is disabled for this deployment');
  }
  const project = operation === 'dossier' ? restrictedAssetDossier : restrictedAssetTimeline;

  // Neither the owner nor Express may reuse a cached unrestricted representation.
  delete request.headers['if-none-match'];
  delete request.headers['if-modified-since'];
  return (response) => {
    if (response.status >= 400) return response;
    const headers: Record<string, string> = {
      ...response.headers,
      'cache-control': 'private, no-store',
    };
    delete headers['etag'];
    delete headers['last-modified'];
    delete headers['content-length'];
    if (request.method === 'HEAD') return { ...response, headers, body: undefined };
    const projected = project(response.body);
    if (!projected) throw RastaError.upstreamUnavailable('asset');
    return { ...response, headers, body: projected };
  };
}
