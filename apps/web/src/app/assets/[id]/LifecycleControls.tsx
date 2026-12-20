import type { ReactNode } from 'react';

import { Alert, ButtonLink } from '@/ui';
import { provincePageEnabled } from '@/server/province';
import {
  OPEN_WORK_NOTES,
  statusTargetsFrom,
  type AssetLifecycleCommand,
} from '@/lib/asset-lifecycle-fields';

import { ActivateAssetForm, ChangeStatusForm, DecommissionAssetForm } from './AssetLifecycleForms';
import { ownValue } from '@/lib/own-key';

/**
 * What the page offers to do to a machine's life: commission it, change its
 * status, retire it.
 *
 * The page decides **which** commands to offer — a role it may use and a status
 * the transition table allows from — and signs a baseline for each
 * (`sealAssetLifecycleBaseline`); this renders exactly the ones it was given a
 * baseline for. Open work always blocks local commands, even when the owning
 * service is outside the provincial profile (docs/24 Q-94).
 */

export interface LifecycleToken {
  /** Minted for this render and bound to this session. */
  readonly submissionId: string;
  /** Signed for this command, this machine, its version and its status. */
  readonly baseline: string;
}

export interface LifecycleControlsProps {
  /** The page's asset, which every form binds its action to. */
  readonly assetId: string;
  readonly assetName: string;
  /** The status the page shows, which the choices are drawn from. */
  readonly status: string;
  readonly csrfToken: string;
  readonly tokens: Readonly<Partial<Record<AssetLifecycleCommand, LifecycleToken>>>;
}

function Block({
  headingId,
  title,
  children,
}: {
  headingId: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <h3 id={headingId} className="text-base font-semibold text-content">
        {title}
      </h3>
      {children}
    </section>
  );
}

export function LifecycleControls({
  assetId,
  assetName,
  status,
  csrfToken,
  tokens,
}: LifecycleControlsProps) {
  const openWork = ownValue(OPEN_WORK_NOTES, status);
  if (openWork) {
    const ownerEnabled = provincePageEnabled(openWork.href);
    return (
      <Alert
        tone="info"
        title={openWork.title}
        actions={
          ownerEnabled ? (
            <ButtonLink tone="secondary" href={openWork.href}>
              رفتن به بخش مربوط
            </ButtonLink>
          ) : null
        }
      >
        {openWork.text}
        {ownerEnabled ? ` ${openWork.guidance}` : null}
      </Alert>
    );
  }

  const targets = statusTargetsFrom(status);
  return (
    <div className="flex flex-col gap-8">
      {tokens.activate ? (
        <Block headingId="lifecycle-activate" title="فعال‌سازی">
          <ActivateAssetForm assetId={assetId} csrfToken={csrfToken} {...tokens.activate} />
        </Block>
      ) : null}

      {tokens.status && targets.length > 0 ? (
        <Block headingId="lifecycle-status" title="تغییر وضعیت">
          <ChangeStatusForm
            assetId={assetId}
            csrfToken={csrfToken}
            currentStatus={status}
            targets={targets}
            {...tokens.status}
          />
        </Block>
      ) : null}

      {tokens.decommission ? (
        <Block headingId="lifecycle-decommission" title="اسقاط">
          <DecommissionAssetForm
            assetId={assetId}
            csrfToken={csrfToken}
            assetName={assetName}
            {...tokens.decommission}
          />
        </Block>
      ) : null}
    </div>
  );
}
