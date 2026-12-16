import { Alert, EmptyState } from '@/ui';
import type { DemoMode } from '@/lib/demo-mode';

/** Label simulated balances and transactions as such wherever they are displayed. */
export function DemoModeNotice({ mode }: { readonly mode: DemoMode }) {
  return mode === 'SIMULATED' ? (
    <Alert tone="info" title="حالت نمایشی">
      پلتفرم به هیچ بانک یا درگاه واقعی متصل نیست و پولی جابه‌جا نمی‌شود.
    </Alert>
  ) : null;
}

/**
 * What a form that moves money says when its server action refused it because
 * the provider could not be read when it came back (`mayDispatch`,
 * `PROVIDER_UNKNOWN`): the page's own "not known" words, and that nothing was
 * sent. One notice for every such form, whatever the read failed with.
 */
export function ProviderUnknownRefusal() {
  return (
    <Alert tone="warning" title="درخواست ارسال نشد">
      خوانده نشد که پرداخت‌ها شبیه‌سازی‌شده‌اند یا واقعی، پس این فرم فرستاده نشد و چیزی تغییر نکرد.
      بعداً صفحه را تازه کنید.
    </Alert>
  );
}

/**
 * In place of an action that moves money while the provider is `UNKNOWN`
 * (`mayOffer`): the wallet's own "withheld" state for its top-up form, so
 * every screen withholds the same way.
 */
export function MoneyActionWithheld({ title }: { readonly title: string }) {
  return (
    <EmptyState title={title} description="اطلاعات روش پرداخت خوانده نشد. بعداً دوباره سر بزنید." />
  );
}
