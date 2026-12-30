import type { JSX } from 'react';
import { redirect } from 'next/navigation';
import { assetIdSchema, ID_PREFIXES, seedIdSchema } from '@rasta/contracts';
import { AppShell, ButtonLink, PageHeader, TopBar } from '@/ui';
import { moduleEnabled } from '@/server/province';
import { currentSession } from '@/server/current-session';
import { fetchDossier, type AssetSummary, type ReadResult } from '@/server/assets';
import { fetchDemoMode } from '@/server/demo-mode';
import {
  CLAIM_FORM_ID,
  canRecordAssetCompliance,
  claimFormKey,
  claimPolicyOptions,
  sealClaimBaseline,
  sealClaimDocumentReturn,
  type ClaimOption,
  fetchInspections,
  fetchInsuranceClaims,
  canReadPolicyIssuance,
  fetchInsurancePolicies,
  fetchPolicyIssuance,
  fetchInsuranceQuotes,
  filingDocumentReturn,
  insuranceComparisonTarget,
  policyDocumentOptions,
  receiptSelectionHint,
  sealAssetRecordBaseline,
} from '@/server/asset-records';
import { RECORD_NOTICES } from '@/lib/asset-record-fields';
import { DOCUMENT_NOTICES } from '@/lib/asset-document-fields';
import { AVAILABILITY_NOTICES } from '@/lib/fleet-availability-fields';
import { canAttachAssetDocuments, sealAssetDocumentBaseline } from '@/server/asset-documents';
import {
  canManageAvailability,
  fetchAvailability,
  fetchAvailabilityWindows,
  sealAvailabilityBaseline,
} from '@/server/fleet-availability';
import type { UpdateAssetFormValues } from '@/lib/asset-form-fields';
import { canManageAssets, sealAssetBaseline } from '@/server/asset-commands';
import {
  canChangeAssetStatus,
  canDecommissionAsset,
  sealAssetLifecycleBaseline,
} from '@/server/asset-lifecycle-commands';
import {
  OPEN_WORK_NOTES,
  canActivateFrom,
  canDecommissionFrom,
  statusTargetsFrom,
  type AssetLifecycleCommand,
} from '@/lib/asset-lifecycle-fields';
import type { WebSession } from '@/server/session';
import { FLASH_PARAM } from '@/lib/form-fields';
import { readFlash } from '@/server/flash';
import { mintSubmissionId } from '@/server/submission';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { DossierScreen } from './DossierScreen';
import { UpdateAssetForm } from './UpdateAssetForm';
import { LifecycleControls, type LifecycleToken } from './LifecycleControls';
import { AssetRecords, type AssetRecordsProps } from './AssetRecords';
import {
  RecordClaimForm,
  RecordInspectionForm,
  RecordPolicyForm,
  type ClaimCorrection,
} from './AssetRecordForms';
import { AssetDocuments } from './AssetDocuments';
import { AttachDocumentForm } from './AssetDocumentForm';
import { AssetAvailability } from './AssetAvailability';
import { DeclareAvailabilityForm, RevokeAvailabilityForm } from './AvailabilityForms';
import { ownValue } from '@/lib/own-key';
import { contextHref } from '@/lib/page-context';
import {
  actingOrganizationId,
  actingScope,
  sessionWriteRoles,
} from '@/server/session-organization';
import { pageContext, pageHref, pageParamsWithContext } from '@/server/page-context';

// Only carry a canonical SHA-256 anchor. It is a selection hint, never a gateway ID.
const ANCHOR_DIGEST = /^[A-Za-z0-9_-]{43}$/;
const policyId = seedIdSchema(ID_PREFIXES.insurancePolicy);
const RETRYABLE_READ_ERRORS = new Set([408, 429]);

function retryableRead(result: ReadResult<unknown> | null | undefined): boolean {
  return (
    result?.kind === 'UNAVAILABLE' &&
    (result.status >= 500 || RETRYABLE_READ_ERRORS.has(result.status))
  );
}

function historyAnchor(value: unknown, prefix: 'claim-' | 'policy-'): string | undefined {
  if (typeof value !== 'string' || !value.startsWith(prefix)) return undefined;
  const digest = value.slice(prefix.length);
  return ANCHOR_DIGEST.test(digest) &&
    Buffer.from(digest, 'base64url').toString('base64url') === digest
    ? value
    : undefined;
}

/**
 * The `/assets/[id]` route.
 *
 * The id is whatever was in the URL and is treated as such: it is encoded into
 * the gateway path rather than interpolated, and it is never used for a
 * decision here. asset-service answers `404` for an id in another tenant,
 * which is the answer this screen renders — the portal does not need to know
 * the difference, and could not be trusted with it if it did.
 */
export const dynamic = 'force-dynamic';

/** The machine's current record as the edit form's text — the one source for what it shows and what it signs. */
function editValuesOf(asset: AssetSummary): UpdateAssetFormValues {
  return {
    name: asset.name,
    assetTag: asset.assetTag ?? '',
    manufacturer: asset.manufacturer ?? '',
    model: asset.model ?? '',
    manufactureYear: asset.manufactureYear === null ? '' : String(asset.manufactureYear),
  };
}

/**
 * The lifecycle commands this person may use on this machine as it is now: a
 * role that admits the command **and** a status the transition table allows it
 * from, each with a baseline signed for it at the version and status shown.
 * Both checks are UX — asset-service decides again on every send.
 */
function lifecycleTokens(
  session: WebSession,
  roles: readonly string[],
  asset: AssetSummary & { version: number },
  assetId: string,
): Partial<Record<AssetLifecycleCommand, LifecycleToken>> {
  const offered: AssetLifecycleCommand[] = [];
  if (canChangeAssetStatus(roles)) {
    if (canActivateFrom(asset.status)) offered.push('activate');
    if (statusTargetsFrom(asset.status).length > 0) offered.push('status');
  }
  if (canDecommissionAsset(roles) && canDecommissionFrom(asset.status))
    offered.push('decommission');

  return Object.fromEntries(
    offered.map((command) => [
      command,
      {
        submissionId: mintSubmissionId(session),
        baseline: sealAssetLifecycleBaseline(session, {
          assetId,
          command,
          version: asset.version,
          status: asset.status,
          assetName: asset.name,
        }),
      },
    ]),
  );
}

export default async function AssetDossierPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<JSX.Element> {
  const { id } = await params;

  const session = await currentSession();
  if (!session) redirect(`/login?returnTo=${encodeURIComponent(`/assets/${id}`)}`);
  const page = await pageParamsWithContext(session, searchParams);
  // A rejected link also invalidates the asset ID in the path, even with no other query state.
  if (page.kind === 'rejected') {
    return (
      <AppShell
        key={actingScope(session)}
        topBar={
          <TopBar
            organizationName={<PortalTenantName session={session} />}
            logoutCsrfToken={session.csrfToken}
          />
        }
        sidebar={<PortalSidebar session={session} currentHref="/assets" />}
      >
        <PageHeader
          title="پروندهٔ دارایی"
          description="این پیوند برای سازمان فعلی معتبر نیست. دارایی را دوباره از فهرست انتخاب کنید."
        />
        <ButtonLink href="/assets" tone="quiet">
          بازگشت به فهرست دارایی‌ها
        </ButtonLink>
      </AppShell>
    );
  }
  const query = page.params;
  const context = pageContext(session);
  // What the forms are offered on: the token's roles in the pinned organization (`sessionWriteRoles`),
  // the set the service decides on — not `/v1/users/me`, which runs ahead of the
  // token until it is refreshed.
  const roles = sessionWriteRoles(session);

  // The server's clock, taken once: every record's "in force" on this page is
  // judged against this instant, here and not in the browser.
  const now = new Date();

  const insuranceEnabled = moduleEnabled('insurance');
  const [result, policies, inspections, availability, windows, demoMode] = await Promise.all([
    fetchDossier(session, id),
    insuranceEnabled ? fetchInsurancePolicies(session, id) : null,
    fetchInspections(session, id),
    fetchAvailability(session, id),
    fetchAvailabilityWindows(session, id),
    fetchDemoMode(session),
  ]);

  // A Route Guard as UX, not as security (`docs/16 § ۱۶٫۱۱`): a token whose roles
  // cannot be read shows no form rather than one that might not work, and asset-service
  // decides again on every submit.
  const manage = roles !== null && canManageAssets(roles);

  const lifecycleSource =
    roles !== null && result.kind === 'OK' && result.data.asset.version !== undefined
      ? {
          roles: roles,
          asset: { ...result.data.asset, version: result.data.asset.version },
        }
      : null;
  const tokens = lifecycleSource
    ? lifecycleTokens(session, lifecycleSource.roles, lifecycleSource.asset, id)
    : {};
  // Offered to somebody who could use it: with forms, or — for an asset another
  // service holds work on — with the note that says what to do first.
  const holdsOpenWork =
    lifecycleSource !== null &&
    ownValue(OPEN_WORK_NOTES, lifecycleSource.asset.status) !== undefined &&
    (canChangeAssetStatus(lifecycleSource.roles) || canDecommissionAsset(lifecycleSource.roles));
  const lifecycle =
    lifecycleSource && (Object.keys(tokens).length > 0 || holdsOpenWork) ? (
      <LifecycleControls
        assetId={id}
        assetName={lifecycleSource.asset.name}
        status={lifecycleSource.asset.status}
        csrfToken={session.csrfToken}
        tokens={tokens}
      />
    ) : undefined;

  // The record forms: a role asset-service admits for both POSTs, on a machine
  // that is still a live record. UX as everywhere — the service decides again.
  const canRecord = roles !== null && canRecordAssetCompliance(roles);
  const recordForms =
    canRecord && result.kind === 'OK' && result.data.asset.status !== 'DECOMMISSIONED';

  const scopedAsset = actingOrganizationId(session) && assetIdSchema.safeParse(id).success;
  const canRetryPolicies = scopedAsset && result.kind === 'OK' && retryableRead(policies);
  const canRetryDossier = scopedAsset && retryableRead(result);
  // Carry only selection hints. A failed dossier never authorizes a quote or a form.
  const selection =
    policies && (recordForms || (canRetryDossier && canRecord))
      ? insuranceComparisonTarget(page, policies)
      : undefined;
  const target = recordForms ? selection : undefined;
  const quoteLinks = target
    ? {
        context,
        assetId: id,
        requireSelection: target.requireSelection,
        expiredPolicyId: target.expiredPolicyId,
      }
    : undefined;
  const renewal = target?.renewal;
  const claimFocus = historyAnchor(query.claimFocus, 'claim-');
  // A correction selects a single row from this read. Never mix it with a
  // policy override, an attachment return or a different claim's retry.
  const requestedCorrection =
    query.claimCorrection === undefined
      ? undefined
      : query.claimPolicy === undefined &&
          query.claimDocument === undefined &&
          query.claimFocus === undefined &&
          query.claimRetry === undefined
        ? (historyAnchor(query.claimCorrection, 'claim-') ?? null)
        : null;
  const policyFocus = insuranceEnabled ? historyAnchor(query.policyFocus, 'policy-') : undefined;
  const retrySelection = {
    policyFocus,
    policyEvidence: policyFocus ? receiptSelectionHint(session, query.policyEvidence) : undefined,
    renewalPolicyId: selection ? policyId.safeParse(query.renewalPolicyId).data : undefined,
    expiredPolicyId: selection?.expiredPolicyId,
    recompare:
      selection?.requireSelection && typeof query.recompare === 'string'
        ? query.recompare
        : undefined,
  };
  // A same-URL fragment link only scrolls. Change the query on every retry.
  const dossierAnchor =
    retrySelection.renewalPolicyId || retrySelection.recompare
      ? '#insurance-quotes'
      : retrySelection.policyFocus
        ? '#policies'
        : '';
  const dossierRetryHref = canRetryDossier
    ? pageHref(session, `/assets/${encodeURIComponent(id)}${dossierAnchor}`, {
        ...retrySelection,
        dossierRetry: query.dossierRetry === '1' ? '2' : '1',
      })
    : undefined;
  const claimRetryHref =
    canRetryPolicies && claimFocus
      ? pageHref(session, `/assets/${encodeURIComponent(id)}#${claimFocus}`, {
          claimFocus,
          claimRetry: query.claimRetry === '1' ? undefined : '1',
        })
      : undefined;
  const policyRetryHref =
    canRetryPolicies && !claimFocus
      ? pageHref(session, `/assets/${encodeURIComponent(id)}#policies`, {
          ...retrySelection,
          policyRetry: query.policyRetry === '1' ? '2' : '1',
        })
      : undefined;
  const [quotes, claims] = await Promise.all([
    quoteLinks && renewal !== null ? fetchInsuranceQuotes(session, id, renewal) : undefined,
    result.kind === 'OK' && policies?.kind === 'OK' && policies.data.length > 0
      ? fetchInsuranceClaims(
          session,
          id,
          policies.data,
          claimFocus,
          recordForms ? result.data.documents : undefined,
          claimFocus && roles !== null && result.data.asset.status !== 'DECOMMISSIONED'
            ? mintSubmissionId(session)
            : undefined,
          recordForms ? (requestedCorrection ?? undefined) : undefined,
        )
      : undefined,
  ]);

  // Resolve only the requested history row. A simulation receipt or a renewal
  // source is never proof of a new policy for the current beneficiary.
  let issuance: AssetRecordsProps['issuance'];
  if (
    quoteLinks &&
    !quoteLinks.requireSelection &&
    renewal === undefined &&
    !claimFocus &&
    policies?.kind === 'OK' &&
    quotes &&
    quotes.kind !== 'FORBIDDEN' &&
    quotes.kind !== 'NOT_FOUND' &&
    quotes.kind !== 'RECEIPT_ONLY' &&
    canReadPolicyIssuance(session, id)
  ) {
    const { policyEvidence } = retrySelection;
    const selected = policyFocus
      ? await fetchPolicyIssuance(session, id, policies, policyFocus, policyEvidence)
      : undefined;
    issuance = {
      session,
      selected,
      missingReceiptPolicy: Boolean(policyEvidence && !selected),
      receiptRetryHref:
        policyEvidence && selected?.kind === 'UNAVAILABLE' && selected.retryable
          ? pageHref(session, `/assets/${encodeURIComponent(id)}#${selected.historyAnchor}`, {
              policyFocus: selected.historyAnchor,
              policyEvidence,
              policyRetry: query.policyRetry === '1' ? '2' : '1',
            })
          : undefined,
    };
  }
  const focusedClaim =
    claims?.kind === 'OK' ? claims.data.find(({ anchor }) => anchor === claimFocus) : undefined;
  const selectedDocument = focusedClaim?.attachmentOptions?.find(
    ({ value }) => value === query.claimDocument,
  )?.value;
  const policyOptions =
    recordForms && policies?.kind === 'OK' ? claimPolicyOptions(policies.data) : [];
  const requestedPolicy = historyAnchor(query.claimPolicy, 'policy-');
  const selectedPolicy =
    query.claimPolicy === undefined
      ? undefined
      : (policyOptions.find(({ value }) => value === requestedPolicy)?.value ?? null);
  const notice = readFlash(
    session,
    typeof query[FLASH_PARAM] === 'string' ? query[FLASH_PARAM] : undefined,
    id,
    [
      'created',
      'updated',
      'conflict',
      'activated',
      'statusChanged',
      'decommissioned',
      'lifecycleConflict',
      ...RECORD_NOTICES.filter((notice) => insuranceEnabled || notice !== 'policyRecorded'),
      ...DOCUMENT_NOTICES,
      ...AVAILABILITY_NOTICES,
    ],
  );
  // The service rechecks both the role and the asset at registration.
  const documentForm =
    roles !== null &&
    canAttachAssetDocuments(roles) &&
    result.kind === 'OK' &&
    result.data.asset.status !== 'DECOMMISSIONED';
  const attachDocument = (submissionId: string, claimReturn?: string): JSX.Element => (
    <AttachDocumentForm
      insuranceEnabled={insuranceEnabled}
      claimReturn={claimReturn}
      assetId={id}
      csrfToken={session.csrfToken}
      submissionId={submissionId}
      baseline={sealAssetDocumentBaseline(session, { assetId: id })}
    />
  );
  const canFile = insuranceEnabled && recordForms && claims?.kind === 'OK';
  const claimForm = (
    claimAnchor: string | null,
    options: readonly ClaimOption[],
    correction?: ClaimCorrection | null,
  ): JSX.Element | undefined => {
    if (!canFile || !options.length) return;
    const submissionId = mintSubmissionId(session);
    // Keep this upload distinct from the dossier form targeting an existing claim.
    const uploadId = claimAnchor === null && documentForm ? mintSubmissionId(session) : undefined;
    const filingKey = uploadId && claimFormKey(session, id, null, uploadId);
    return (
      <RecordClaimForm
        key={claimFormKey(session, id, claimAnchor)}
        submitKey={claimFormKey(session, id, claimAnchor, submissionId)}
        refreshKey={
          typeof query.claimRetry === 'string' && ANCHOR_DIGEST.test(query.claimRetry)
            ? query.claimRetry
            : undefined
        }
        assetId={id}
        claimAnchor={claimAnchor}
        options={options}
        documentOptions={claimAnchor === null ? claims.filingDocuments : undefined}
        registration={
          uploadId && filingKey
            ? {
                filingKey,
                form: attachDocument(uploadId, sealClaimDocumentReturn(session, id, { filingKey })),
              }
            : undefined
        }
        filingReturn={
          claimAnchor === null && notice === 'documentAttached'
            ? query.claimFocus === CLAIM_FORM_ID
              ? filingDocumentReturn(session, query.claimDocument, claims.filingDocuments ?? [])
              : null
            : undefined
        }
        correction={correction}
        initialSelection={
          claimAnchor
            ? selectedDocument
            : correction === undefined
              ? selectedPolicy
              : (correction?.policy ?? null)
        }
        csrfToken={session.csrfToken}
        submissionId={submissionId}
        baseline={sealClaimBaseline(
          session,
          {
            assetId: id,
            claimAnchor,
            submissionId,
            ...(correction && { correctionAnchor: correction.anchor }),
          },
          correction ? 'correction' : 'standard',
        )}
      />
    );
  };
  const claimPolicyLinks =
    canFile && policyOptions.length
      ? new Map(
          policyOptions.map(({ value }) => [
            value,
            contextHref(context, `/assets/${encodeURIComponent(id)}#${CLAIM_FORM_ID}`, {
              claimPolicy: value,
              claimFocus: focusedClaim?.anchor,
              claimDocument: selectedDocument,
            }),
          ]),
        )
      : undefined;

  // The availability forms: a role fleet-service admits for both POSTs, on a
  // machine that is still a live record **and that fleet-service knows** — a
  // declaration for a machine its replica has not received is answered "not
  // found", which would read as the person's mistake.
  const availabilityForms =
    roles !== null &&
    canManageAvailability(roles) &&
    result.kind === 'OK' &&
    result.data.asset.status !== 'DECOMMISSIONED' &&
    availability.kind === 'OK' &&
    availability.data !== null;

  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={<PortalTenantName session={session} />}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/assets" />}
    >
      <DossierScreen
        context={context}
        result={result}
        assetId={id}
        dossierRetryHref={dossierRetryHref}
        demoMode={demoMode}
        notice={notice}
        records={
          <AssetRecords
            issuance={issuance}
            policies={policies}
            claims={claims}
            claimPolicyLinks={claimPolicyLinks}
            claimForm={
              claimPolicyLinks && {
                assetId: id,
                context,
                requestedCorrection,
                render: (correction) => (
                  <div id={CLAIM_FORM_ID} tabIndex={-1} className="scroll-mt-24">
                    {claimForm(null, policyOptions, correction)}
                  </div>
                ),
              }
            }
            claimAttachment={
              focusedClaim?.attachmentOptions
                ? {
                    anchor: focusedClaim.anchor,
                    form: (
                      <>
                        {claimForm(focusedClaim.anchor, focusedClaim.attachmentOptions)}
                        {documentForm && (
                          <a
                            className="text-sm font-medium underline underline-offset-4"
                            href="#documents"
                          >
                            ثبت مدرک تازه در پروندهٔ دارایی
                          </a>
                        )}
                      </>
                    ),
                  }
                : undefined
            }
            policyRetryHref={policyRetryHref}
            claimRetryHref={claimRetryHref}
            quotes={quotes}
            quoteLinks={quoteLinks}
            renewal={renewal}
            inspections={inspections}
            now={now}
            policyForm={
              insuranceEnabled && recordForms && policies?.kind === 'OK' ? (
                <RecordPolicyForm
                  assetId={id}
                  documents={policyDocumentOptions(result.data.documents)}
                  policies={policies.data.map(
                    ({ policyNumber, insurerName, coverage, validFrom, validTo }) => ({
                      policyNumber,
                      insurerName,
                      coverage,
                      validFrom,
                      validTo,
                    }),
                  )}
                  csrfToken={session.csrfToken}
                  submissionId={mintSubmissionId(session)}
                  baseline={sealAssetRecordBaseline(session, { assetId: id, record: 'policy' })}
                />
              ) : undefined
            }
            inspectionForm={
              recordForms ? (
                <RecordInspectionForm
                  assetId={id}
                  csrfToken={session.csrfToken}
                  submissionId={mintSubmissionId(session)}
                  baseline={sealAssetRecordBaseline(session, { assetId: id, record: 'inspection' })}
                />
              ) : undefined
            }
          />
        }
        documents={
          <AssetDocuments
            documents={result.kind === 'OK' ? result.data.documents : []}
            now={now}
            attachForm={
              documentForm
                ? attachDocument(
                    mintSubmissionId(session),
                    focusedClaim?.attachmentOptions
                      ? sealClaimDocumentReturn(session, id, focusedClaim.anchor)
                      : undefined,
                  )
                : undefined
            }
          />
        }
        availability={
          <AssetAvailability
            availability={availability}
            windows={windows}
            assetStatus={result.kind === 'OK' ? result.data.asset.status : undefined}
            now={now}
            declareForm={
              availabilityForms ? (
                <DeclareAvailabilityForm
                  assetId={id}
                  csrfToken={session.csrfToken}
                  submissionId={mintSubmissionId(session)}
                  baseline={sealAvailabilityBaseline(session, { assetId: id, command: 'declare' })}
                />
              ) : undefined
            }
            revoke={
              availabilityForms
                ? (window) => (
                    <RevokeAvailabilityForm
                      assetId={id}
                      windowId={window.id}
                      csrfToken={session.csrfToken}
                      submissionId={mintSubmissionId(session)}
                      baseline={sealAvailabilityBaseline(session, {
                        assetId: id,
                        command: 'revoke',
                        windowId: window.id,
                      })}
                    />
                  )
                : undefined
            }
          />
        }
        lifecycle={lifecycle}
        editForm={
          // A decommissioned machine is a historical record: asset-service
          // refuses to edit it, so the form is not drawn.
          manage &&
          result.kind === 'OK' &&
          result.data.asset.version !== undefined &&
          result.data.asset.status !== 'DECOMMISSIONED' ? (
            <UpdateAssetForm
              assetId={id}
              csrfToken={session.csrfToken}
              submissionId={mintSubmissionId(session)}
              baseline={sealAssetBaseline(
                session,
                id,
                result.data.asset.version,
                editValuesOf(result.data.asset),
              )}
              initialValues={editValuesOf(result.data.asset)}
            />
          ) : undefined
        }
      />
    </AppShell>
  );
}
