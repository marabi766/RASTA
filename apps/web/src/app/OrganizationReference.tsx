import { Identifier } from '@/ui';

const GENERATED_ORGANIZATION_ID = /^ORG_[0-9A-HJKMNP-TV-Z]{26}$/;

/** Keeps complete system identifiers available when the party name cannot be resolved. */
export function OrganizationReference({ id }: { readonly id: string }) {
  if (!GENERATED_ORGANIZATION_ID.test(id)) return <Identifier>{id}</Identifier>;

  return (
    <bdi dir="ltr" className="text-sm" title={id}>
      <span aria-hidden="true">
        …<Identifier>{id.slice(-8)}</Identifier>
      </span>
      <span className="sr-only">{id}</span>
    </bdi>
  );
}
