import { redirect } from 'next/navigation';
import type { ReactElement } from 'react';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { FLASH_PARAM } from '@/lib/form-fields';
import { currentSession } from '@/server/current-session';
import { readFlash } from '@/server/flash';
import { fetchProduct } from '@/server/marketplace';
import { pageHref, pageParams } from '@/server/page-context';
import {
  canRegisterProduct,
  mintProductForm,
  NEW_PRODUCT_PATH,
  PRODUCT_CREATED,
} from '@/server/seller-products';
import type { WebSession } from '@/server/session';
import { actingScope } from '@/server/session-organization';
import {
  Alert,
  AppShell,
  ButtonLink,
  Identifier,
  IsolatedText,
  NoAccessState,
  PageHeader,
  Section,
  TopBar,
} from '@/ui';
import { ProductForm } from './ProductForm';

export const dynamic = 'force-dynamic';

async function confirmation(session: WebSession, id: string): Promise<ReactElement> {
  const product = await fetchProduct(session, id);
  return (
    <div className="grid justify-items-start gap-4">
      <Alert tone="success" title="محصول در فهرست ثبت شد">
        شناسهٔ محصول <Identifier>{id}</Identifier>
        {product.kind === 'OK' && product.data.id === id ? (
          <p>
            کد کالا یا خدمت <IsolatedText>{product.data.sku}</IsolatedText>
          </p>
        ) : (
          <p>بازیابی مشخصات ممکن نشد. شناسه را نگه دارید و محصول را دوباره ثبت نکنید.</p>
        )}
      </Alert>
      <p>پیشنهادی منتشر نشد. تا پیش از انتشار اولین پیشنهاد، محصول را با شناسهٔ بالا پیدا کنید.</p>
      <ButtonLink href={pageHref(session, '/marketplace/offers', { q: id })}>
        تنظیم پیشنهاد فروش
      </ButtonLink>
      <ButtonLink tone="quiet" href={NEW_PRODUCT_PATH}>
        ثبت محصول دیگر
      </ButtonLink>
    </div>
  );
}

export default async function NewProductPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<ReactElement> {
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/marketplace/products/new');
  const params = await pageParams(session, searchParams);
  const id =
    typeof params.id === 'string' &&
    readFlash(session, params[FLASH_PARAM], params.id, [PRODUCT_CREATED])
      ? params.id
      : null;
  let content: ReactElement;
  if (!canRegisterProduct(session)) content = <NoAccessState />;
  else if (id) content = await confirmation(session, id);
  else {
    const form = mintProductForm(session);
    content = (
      <Section headingId="new-product" title="مشخصات محصول">
        <ProductForm key={form.submissionId} csrfToken={session.csrfToken} {...form} />
        <ButtonLink tone="quiet" href="/marketplace/offers">
          جست‌وجوی محصول موجود
        </ButtonLink>
      </Section>
    );
  }

  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={<PortalTenantName session={session} />}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/marketplace" />}
    >
      <PageHeader
        title="ثبت کالا یا خدمت جدید"
        description="این مشخصات در فهرست مشترک سازمان‌ها قرار می‌گیرد. اطلاعات محرمانه، قیمت و موجودی را وارد نکنید."
      />
      {content}
    </AppShell>
  );
}
