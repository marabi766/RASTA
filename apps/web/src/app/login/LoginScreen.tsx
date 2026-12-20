import { ArrowLeft, Building2, KeyRound } from 'lucide-react';
import { Alert, ButtonLink, PageHeader, ThemeSwitch } from '@/ui';
import { PortalBrand } from '../PortalBrand';
import styles from '../portal-premium.module.css';
import { ownText } from '@/lib/own-key';

/**
 * What a signed-out visitor sees (docs/16 § 16.6, `/login`).
 *
 * Split from the route so it is a plain function of its props. The route reads
 * cookies and redirects — both of which need a request — and a component that
 * did either could only be tested by pretending to be a server. This one is
 * rendered in a test the same way a browser renders it.
 *
 * There is no form here, and that is the design rather than an omission: this
 * platform never handles anybody's password. The link hands the browser to
 * Keycloak, which is the only party that sees a credential, and the callback
 * returns a code the server exchanges (ADR-059).
 *
 * A link, not a scripted button. The page needs no JavaScript to work — which
 * is worth something on the connections docs/16 § 16.2 says this portal is for
 * — and a content security policy can forbid inline script without breaking
 * the way in.
 */

/** The refusals `auth/callback` can send back, in words a person can act on. */
export const LOGIN_REASONS: Record<string, string> = {
  provider_refused: 'ورود در سامانهٔ احراز هویت کامل نشد. اگر انصراف دادید، دوباره تلاش کنید.',
  no_attempt: 'این درخواست ورود دیگر معتبر نیست. از همین صفحه دوباره شروع کنید.',
  state_mismatch: 'پاسخ دریافتی با درخواست ورود شما نمی‌خواند. دوباره از همین صفحه شروع کنید.',
  id_token_rejected: 'پاسخ سامانهٔ احراز هویت تأیید نشد. اگر تکرار شد، با پشتیبانی تماس بگیرید.',
  token_request_failed: 'سامانهٔ احراز هویت در دسترس نبود. کمی بعد دوباره تلاش کنید.',
  malformed_response:
    'پاسخ سامانهٔ احراز هویت قابل خواندن نبود. اگر تکرار شد، با پشتیبانی تماس بگیرید.',
  login_failed: 'ورود کامل نشد. دوباره تلاش کنید.',
};

export function LoginScreen({ reason, returnTo }: { reason?: string; returnTo?: string }) {
  // An unknown code renders nothing rather than being echoed back. Whatever
  // arrives in a query string is somebody else's text until this map has
  // agreed to it.
  const message = ownText(LOGIN_REASONS, reason);

  // `returnTo` is already `safeReturnTo`'d by the route before it reaches
  // this component (this stays a plain function of its props, per the note
  // above). `/auth/login` re-validates it again on its own turn regardless —
  // this is only which link a signed-out visitor sees, never the check.
  // The default destination needs no query string at all, so a bare visit to
  // `/login` keeps linking straight to `/auth/login`.
  const loginHref =
    returnTo && returnTo !== '/'
      ? `/auth/login?returnTo=${encodeURIComponent(returnTo)}`
      : '/auth/login';

  return (
    <main className={styles.login}>
      <div className={styles.loginPanel}>
        <div className={styles.loginContent}>
          <span className={styles.iconTile} aria-hidden="true">
            <KeyRound />
          </span>
          <PageHeader
            title="ورود به رستا"
            description="برای ادامه با حساب سازمانی خود وارد شوید."
          />
          {message ? (
            <Alert tone="warning" title="ورود انجام نشد">
              {message}
            </Alert>
          ) : null}
          <ButtonLink href={loginHref} className={styles.loginAction}>
            ورود با حساب سازمانی
            <ArrowLeft size={20} aria-hidden="true" />
          </ButtonLink>
          <p className={styles.loginNote}>
            گذرواژهٔ شما هرگز به این پورتال وارد نمی‌شود؛ احراز هویت در سامانهٔ مرکزی سازمان انجام
            می‌گیرد.
          </p>
        </div>
        <div className={styles.loginHeader}>
          <PortalBrand />
          <ThemeSwitch iconOnly />
        </div>
      </div>
      <aside className={styles.editorial} aria-label="پورتال رستا">
        <div className={styles.editorialTop}>
          <Building2 size={22} aria-hidden="true" />
          <span>پورتال سازمانی</span>
        </div>
        <div className={styles.editorialBody}>
          <h2 className={styles.editorialTitle}>
            مدیریت ناوگان،
            <br />
            زنجیرهٔ تأمین
            <br />
            <span>و عملیات عمرانی</span>
          </h2>
          <div className={styles.editorialNetwork} aria-hidden="true" />
        </div>
      </aside>
    </main>
  );
}
