import { ArrowDown, ArrowDownLeft, BookOpen, Compass, LifeBuoy, ListChecks } from 'lucide-react';

import { PageHeader, Section, type SidebarItem } from '@/ui';

import styles from './help.module.css';

export type HelpScope = 'platform' | 'organization' | 'personal';

const SCOPE_GUIDE: Record<HelpScope, string> = {
  platform:
    'این ورود سازمان فعال ندارد. از بخش «مدیریت سامانه» وضعیت کلی را ببینید و از فهرست سازمان‌ها اطلاعات ثبت‌شده را بخوانید. برای ثبت یا پیگیری عملیات یک سازمان، با حساب عضو همان سازمان وارد شوید.',
  organization:
    'نام سازمان فعال را بالای صفحه بررسی کنید. فهرست‌ها و فرم‌ها در چارچوب همین سازمان و نقش‌های حساب شما کار می‌کنند.',
  personal:
    'حساب شما در این نشست سازمان فعال ندارد. برای کار با ناوگان، تدارکات یا پروژه‌ها، از مدیر سازمان بخواهید عضویت و نقش شما را بررسی کند. پس از فعال شدن دسترسی، دوباره وارد شوید.',
};

const ORGANIZATION_GUIDE: Record<HelpScope, string> = {
  platform: 'فهرست و اطلاعات ثبت‌شدهٔ سازمان‌ها را ببینید.',
  organization: 'مشخصات سازمان فعال، اعضا و نقش‌های در دسترس را بررسی کنید.',
  personal: 'وضعیت عضویت حساب و شرایط دسترسی به سازمان را بررسی کنید.',
};

const PRESENTATION_REVIEW: Record<HelpScope, string> = {
  platform: 'از فهرست سازمان‌ها، مشخصات ثبت‌شدهٔ یک سازمان را بازبینی کنید.',
  organization:
    'یک فهرست کاری را که برای حساب شما در دسترس است باز کنید و جزئیات یک رکورد واقعی را ببینید.',
  personal: 'وضعیت عضویت و دسترسی حساب را از صفحهٔ «سازمان و اعضا» بررسی کنید.',
};

const WORKFLOW_GUIDE: Readonly<Partial<Record<string, string>>> = {
  '/': 'وضعیت حساب، سازمان فعال و نقش‌های خود را ببینید.',
  '/platform': 'وضعیت سامانه و مسیرهای مدیریتی در دسترس را بررسی کنید.',
  '/assets': 'ماشین‌آلات را جست‌وجو کنید و مشخصات، وضعیت یا تاریخچهٔ دستگاه را ببینید.',
  '/drivers': 'رانندگان و تخصیص‌های ماشین‌آلات را دنبال کنید.',
  '/usage': 'کارکرد ماشین‌آلات منتخب را ثبت یا سوابق آن را بررسی کنید.',
  '/maintenance': 'سوابق و وضعیت نگهداری و تعمیر ماشین‌آلات را ببینید.',
  '/orders': 'جزئیات و وضعیت سفارش‌های سازمان را دنبال کنید.',
  '/returns': 'درخواست‌های بازگشت کالا و وضعیت رسیدگی به آن‌ها را ببینید.',
  '/marketplace': 'کالاها و خدمات موجود را جست‌وجو کنید.',
  '/inventory': 'انبارها، کالاها و وضعیت موجودی را بررسی کنید.',
  '/suppliers': 'اطلاعات تأمین‌کنندگان قابل دسترس را بررسی کنید.',
  '/procurement/demands': 'نیازهای تدارکاتی را از ثبت تا وضعیت رسیدگی دنبال کنید.',
  '/projects': 'اطلاعات پروژه‌های عمرانی و نیازهای ثبت‌شدهٔ هر پروژه را ببینید.',
  '/tenders': 'فهرست مناقصه‌ها، مهلت‌ها و وضعیت هر مورد را بررسی کنید.',
  '/contracts': 'قراردادهای قابل دسترس و وضعیت آن‌ها را بررسی کنید.',
  '/wallet': 'در صورت فعال بودن خدمات مالی، وضعیت کیف پول سازمان را بررسی کنید.',
  '/settlements': 'در صورت فعال بودن خدمات مالی، وضعیت تسویه‌های قابل دسترس را ببینید.',
};

const TROUBLESHOOTING = [
  {
    title: 'یک بخش در منو نیست',
    detail:
      'ابتدا سازمان فعال را بررسی کنید. اگر برای انجام کار دسترسی لازم را ندارید، موضوع را با مدیر سازمان مطرح کنید.',
  },
  {
    title: 'فهرست خالی است',
    detail:
      'جست‌وجو و فیلترها را پاک کنید و سازمان فعال را بررسی کنید. فهرست ممکن است هنوز رکوردی نداشته باشد.',
  },
  {
    title: 'خطا یا نتیجهٔ نامشخص می‌بینید',
    detail:
      'اگر پیام کد پیگیری دارد، آن را برای پشتیبانی بفرستید. اگر نتیجهٔ ثبت مشخص نیست، پیش از ارسال دوباره وضعیت همان رکورد را بررسی کنید.',
  },
] as const;

export function HelpScreen({
  scope,
  navigation,
}: {
  scope: HelpScope;
  navigation: readonly SidebarItem[];
}): React.JSX.Element {
  const routes = navigation.flatMap(({ href, label }) => {
    const description =
      href === '/organizations'
        ? ORGANIZATION_GUIDE[scope]
        : Object.hasOwn(WORKFLOW_GUIDE, href)
          ? WORKFLOW_GUIDE[href]
          : undefined;
    return description ? [{ href, label, description }] : [];
  });

  return (
    <div className={styles.page}>
      <div className={styles.intro}>
        <BookOpen aria-hidden="true" className={styles.introIcon} size={26} />
        <div>
          <PageHeader
            title="راهنمای کار با رستا"
            description="مسیر کارها و راه‌حل مشکلات رایج را اینجا پیدا کنید."
          />
          <p className={styles.scope}>{SCOPE_GUIDE[scope]}</p>
        </div>
        <a className={styles.jump} href="#help-workflows">
          مسیرهای در دسترس
          <ArrowDown size={16} aria-hidden="true" />
        </a>
      </div>

      <Section
        headingId="help-workflows"
        title={<Heading icon={<Compass size={20} aria-hidden="true" />}>مسیرهای در دسترس</Heading>}
      >
        <ul className={styles.routes}>
          {routes.map(({ href, label, description }) => (
            <li key={href}>
              <a className={styles.route} href={href}>
                <span>
                  <span className={styles.routeName}>{label}</span>
                  <span className={styles.routeDescription}>{description}</span>
                </span>
                <ArrowDownLeft className={styles.routeArrow} size={18} aria-hidden="true" />
              </a>
            </li>
          ))}
        </ul>
      </Section>

      <div className={styles.lower}>
        <Section
          headingId="help-troubleshooting"
          title={
            <Heading icon={<LifeBuoy size={20} aria-hidden="true" />}>رفع مشکلات رایج</Heading>
          }
        >
          <dl className={styles.itinerary}>
            {TROUBLESHOOTING.map(({ title, detail }) => (
              <div key={title}>
                <dt>{title}</dt>
                <dd>{detail}</dd>
              </div>
            ))}
          </dl>
        </Section>

        <Section
          headingId="help-presentation"
          title={<Heading icon={<ListChecks size={20} aria-hidden="true" />}>پیش از ارائه</Heading>}
        >
          <ol className={styles.steps}>
            <li>وارد شوید و سازمان فعال و نقش خود را در خانه بررسی کنید.</li>
            <li>{PRESENTATION_REVIEW[scope]}</li>
            <li>اگر رکوردی وجود ندارد یا حساب دسترسی ندارد، وضعیت همان صفحه را نشان دهید.</li>
          </ol>
        </Section>
      </div>
    </div>
  );
}

function Heading({
  icon,
  children,
}: {
  icon: React.JSX.Element;
  children: string;
}): React.JSX.Element {
  return (
    <span className={styles.heading}>
      {icon}
      {children}
    </span>
  );
}
