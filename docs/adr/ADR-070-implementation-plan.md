# ADR-070 — برنامهٔ اجرا (COM-007)

> برش PR به PR برای [ADR-070](ADR-070-procurement-service-boundary-and-lifecycle.md). **هیچ‌کدام ساخته نشده است** (2026-10-15؛ بازبینی 2026-10-16
> با `main` @ `7da6e20`: PR 5، PR 11 و PR 12؛ بازبینی دوم 2026-10-16 پس از بازبینی PR-300 دور ۱: مرز PR 1/PR 2، سقف مقدار، PR 5، PR 6، PR 8،
> PR 11، PR 12، PR 14)؛ این سند وضعیت
> نیست، نقشه است. هر PR جداگانه با CI سبز ادغام می‌شود؛ هر PRی که مسیر کاربری می‌سازد آزمون جداسازی مستأجر و آزمون رد نقش دارد.

**اندازه:** `S` ≈ تا ۳۰۰ خط تغییر با آزمون؛ `M` ≈ ۳۰۰ تا ۹۰۰؛ `L` ≈ ۹۰۰ تا ۲۰۰۰ (مرجع: برش‌های CON-002 و CON-003 روی `main`). امتیاز
برآوردی کنار هر برش است؛ جمع آن (۷۰، با همین PR) از ۲۱ امتیاز COM-007 بسیار بیشتر است — **بازبرآورد پرسش باز مدیر پروژه و صاحب محصول است**
(همان یادداشت ADR-065 و ADR-068)؛ این سند آن را نمی‌بندد و `backlog.json` را تغییر نمی‌دهد. بازبینی 2026-10-16 کاری به برش‌ها افزود (پذیرش
procurement در organization-service در PR 11) ولی امتیازی را عوض نکرد.

## نقشه

| PR  | عنوان                                                                             | اندازه | امتیاز | وابسته به | معیار COM-007 |
| --- | --------------------------------------------------------------------------------- | ------ | ------ | --------- | ------------- |
| 0   | طراحی: ADR-070، OpenAPI طرح‌شده، Q-119 تا Q-124، D-055 (همین PR)                  | S      | ۲      | —         | —             |
| 1   | Skeleton سرویس + `DemandRequest` + پیوستن به تجمیع                                | L      | ۵      | 0         | (الف)         |
| 2   | پایان پنجره: جاروکننده، آستانه، سیاست کمبود                                       | M      | ۳      | 1         | (الف)         |
| 3   | تنظیمات تجمیع به‌ازای سازمان (نسخه‌دار، Snapshot)                                 | M      | ۳      | 2         | (الف)         |
| 4   | استخراج مهر و موم به Package بی‌دامنه (construction بی‌تغییر رفتار)               | M      | ۳      | 0         | (ب)           |
| 5   | پورت‌های خواندنی: supplier (`GOODS_SUPPLY`) و identity برای `procurement-service` | S      | ۲      | 0         | (ب)           |
| 6   | صدور RFQ، دعوت، معیار منجمد، بستن مهلت، ابطال                                     | L      | ۵      | 2، 4، 5   | (ب)           |
| 7   | audit-service: برآمد شواهد رسید RFQ و خواندن داخلی زنجیره                         | M      | ۵      | 0         | (ب)           |
| 8   | پیشنهاد قیمت مهرشده: ثبت، بازنگری، انصراف، رسید، لاگ دسترسی                       | L      | ۸      | 4، 6، 7   | (ب)           |
| 9   | بازگشایی چهارچشمی، تعارض منافع، مقایسه                                            | L      | ۵      | 8         | (ب)           |
| 10  | ارزیابی: صلاحیت، امتیاز، `evaluate`، ماتریس منجمد                                 | L      | ۵      | 9         | (ب)           |
| 11  | ماژول سیاست موافقت `procurement.purchase_order` + `ORGANIZATION_MOVED`            | L      | ۸      | 1         | (ب)           |
| 12  | صدور سفارش خرید: انتخاب، درخواست موافقت، اجرا، بررسی کشفی، خواندن داخلی           | L      | ۸      | 10، 11    | (ب)           |
| 13  | رسید، کنترل کیفیت، لغو سفارش                                                      | M      | ۳      | 12        | (ب)           |
| 14  | مسیرهای Gateway و E2E (دومی در مالکیت `tests/e2e`)                                | M      | ۵      | 13        | هر دو         |

برش‌های ۴، ۵ و ۷ به برش ۱ وابسته نیستند و می‌توانند موازی بروند (برش ۶ جفت‌کلید RFQ را با Package برش ۴ می‌سازد). برش ۱۱ فقط به Skeleton نیاز دارد.
**معیار (الف) COM-007 با برش‌های ۱ تا ۳ برآورده می‌شود** و پس از آن‌ها می‌تواند جدا گزارش شود؛ معیار (ب) با برش‌های ۶ تا ۱۳.

## برش‌ها

### PR 1 — Skeleton و نیاز (`L`)

- `services/procurement-service` (پورت ۳۱۰۷، `rasta_procurement`، Topic `rasta.procurement.v1`)، تقسیم نقش مالک/زمان‌اجرا (D-045)، Outbox (ADR-050) و
  پاک‌سازی (D-052)، Health/Metrics، OpenAPI تولیدشده، Compose، Matrix تصویر، `TOPIC_PRODUCERS`/`TOPIC_CONSUMERS`/ACL، Runbook راه‌اندازی پایگاه داده.
  `PROCUREMENT_SERVICE_URL` در Gateway از پیش هست و **مسیر Gateway هم**: `demand-requests` و `aggregations` از `76dfe7f5` به procurement می‌روند
  (بی `requiresIdempotencyKey`)، پس مسیرهای این برش با استقرار رسیدنی‌اند و خود سرویس `Idempotency-Key` را الزام می‌کند؛ پرچم Gateway در PR 14.
- جدول‌های `demand_request` و `demand_aggregation` (همهٔ وضعیت‌ها از همین PR در `CHECK` متنی، نه enum؛ ADR-068 § ۲ دربارهٔ برگشت‌ناپذیری enum)؛ شاخص یکتای
  جزئی «یک `OPEN` به‌ازای (سازمان، کالا)»؛ `CHECK` هم‌سازمانی (Q-119)؛ ستون‌های Snapshot (طول، آستانه، سیاست، `setting_version` تهی = پیش‌فرض محیطی)؛
  `total_quantity` از نوع `bigint` با `CHECK` تا `MAX_QUANTITY` (۲۱۴۷۴۸۳۶۴۷).
- `POST /v1/demand-requests`، `POST /v1/demand-requests/{id}/withdraw`، `GET /v1/demand-requests[/{id}]`، `GET /v1/aggregations[/{id}]`؛ پیوستن زیر قفل با
  ساعت پایگاه داده. **پایان پنجره در مسیر همزمان از همین برش است** (ADR-070 § ۲؛ تصمیم بازبینی PR-300 F1): نیازی که در `closes_at` یا پس از آن برسد
  پنجره را با تابع گذار و جدول گذار پایان پنجره (`READY`، `EXTEND`، `REFERRED`، `LAPSED`) و رویدادش پایان می‌دهد و به پنجرهٔ بعدی می‌پیوندد — با
  `EXTEND` همان ردیف، `k` طول جلوتر در یک گذار؛ وگرنه ردیف `OPEN` تازه. نیازی که مجموع را از سقف بگذراند `422 AGGREGATION_QUANTITY_LIMIT_EXCEEDED`.
- تنظیمات فقط از محیط (پیش‌فرض‌های Q-10)؛ رویدادها `DEMAND_SUBMITTED`، `DEMAND_WITHDRAWN`، `DEMAND_AGGREGATED`، `AGGREGATION_WINDOW_EXTENDED`،
  `AGGREGATION_REFERRED`، `AGGREGATION_LAPSED` (با `demandCount` و `demandIdsSha256`، بی فهرست شناسه؛ ADR-070 § ۹)؛ `totalQuantity` در API و رویداد
  عدد `int32`.
- آزمون: ماتریس گذار، مرز `closes_at`، هر چهار پایان پنجره از مسیر همزمان، `EXTEND` چند طول دیر ⇒ یک ردیف `OPEN`، سقف مجموع (`MAX_QUANTITY` پذیرفته،
  یک بیشتر ⇒ `422` و هیچ نوشتن)، دو نیاز هم‌زمان ⇒ یک تجمیع، جداسازی مستأجر، نقش‌ها (`AUDITOR` در پیکربندی ⇒ راه‌اندازی رد).

> **وضعیت: ساخته شد (2026-10-16، COM-007 PR 1).** همان فهرست بالا (با تصمیم‌های F1 و F2 بازبینی PR-300)، با این تفاوت‌ها که هر کدام اینجا و
> در PR نام برده شده‌اند:
>
> 1. **پایان پنجره در مسیر همزمان** (F1): تابع `windowOutcome` و جدول گذارش در `demand.state-machine.ts` و چهار رویداد پایان پنجره؛ PR 2 همان
>    تابع را از جاروکننده صدا می‌زند؛ `AGGREGATION_CANCELLED` با لغو در PR 2 می‌ماند. نام‌های تازه همچنان با مدیر پروژه.
> 2. **سقف مقدار** (F2): `MAX_QUANTITY` (۲۱۴۷۴۸۳۶۴۷) برای نیاز و مجموع؛ `total_quantity` ستون `bigint` با `CHECK` تا سقف؛ نیازی که از سقف بگذرد
>    `422 BUSINESS_RULE_VIOLATION` با `details[].code = AGGREGATION_QUANTITY_LIMIT_EXCEEDED` (ناحیهٔ `submission`) و هیچ نوشتن؛ `totalQuantity` در
>    API و رویداد عدد. رویدادهای پایان پنجره `demandCount` و `demandIdsSha256` دارند، بی `demandIds[]`.
> 3. **شکل API در برابر OpenAPI طرح‌شده:** نیاز `note`، `withdrawnAt` و `withdrawReason` را هم برمی‌گرداند (یادداشت «فقط API» است) و تجمیع
>    `closedAt` را؛ صفحه‌ها `{ items, nextCursor }`.
> 4. تصمیم‌های موقت تازه در Q-119 (یادداشت PR 1: `SYSTEM_ADMIN` بیرون از سمت خریدار، پنجرهٔ تهی تا پایانش باز، تمدید چندطولی) و Q-120
>    (انصراف با هر نقش نیاز همان سازمان).
> 5. پایگاه داده نگهبان چرخه‌ها و مرز پنجره را خودش دارد (Trigger)، و جمع و شمار هر تجمیع با نیازهایش در Commit سنجیده می‌شود (Constraint
>    Trigger معوق). رویه راه‌اندازی پایگاه داده: `docs/runbooks/database-bootstrap.md` بخش procurement.
> 6. **بازبینی PR-327 r1:** (F1) بستن پنجرهٔ بزرگ خطی است: آن Constraint Trigger به‌روزرسانی‌ای را که مجموعهٔ شمرده را تغییر نمی‌دهد (گذار پایان
>    پنجره `SUBMITTED → REFERRED|LAPSED`، وضعیت یا تمدید تجمیع) بی بازشماری می‌پذیرد؛ آزمون: ۱۰٬۰۰۰ نیاز در یک ارسال، زیر بودجهٔ تراکنش. (F2) رد
>    مجوز در لاگ ساختاریافته ثبت می‌شود (`warn`، `Access denied: <code>`، بی بدنه و اعتبارنامه)، نه ممیزی ماندگار — مانند همهٔ سرویس‌ها؛ ممیزی
>    ماندگار رد، پیگیری سراسری S-06 است. (F3) طرح‌وارهٔ خطای منتشرشده همان پوشش پلتفرم (`@rasta/contracts`). (PR-300 r2 R2-1) آستانهٔ محیطی، نمای
>    Snapshot و `CHECK` آن تا `MAX_QUANTITY`.
> 7. **بازبینی PR-327 r2 (F1، حکم مدیر پروژه):** بستن خطی هنوز هم‌زمان است، پس پذیرش کران دارد: هر پنجره حداکثر
>    `PROCUREMENT_WINDOW_MAX_LIVE_DEMANDS` نیاز زنده (پیش‌فرض ۵٬۰۰۰، حداکثر ۱۰٬۰۰۰)، بیش از آن `422 AGGREGATION_DEMAND_LIMIT_REACHED` — حد فنی
>    در یادداشت Q-119، نه قاعدهٔ تجاری. آزمون: در حد، بستن زیر بودجه؛ یکی بیشتر رد؛ با بودجهٔ کاسته، بی حد همان Timeout برمی‌گردد. جاروکنندهٔ
>    دسته‌ای PR 2 وابستگی به بستن هم‌زمان را برمی‌دارد.

### PR 2 — پایان پنجره (`M`)

- `AggregationWindowSweeper` (اجاره، حصار، `SKIP LOCKED`، دستهٔ کران‌دار، الگوی `TenderCloseSweeper`) که **همان** تابع گذار پایان پنجرهٔ PR 1 را
  صدا می‌زند (گذارها و چهار رویدادش از PR 1 است)؛ `POST /v1/aggregations/{id}/cancel`.
- رویداد تازه: `AGGREGATION_CANCELLED`.
- متریک: سن قدیمی‌ترین تجمیع سررسیده، شمار تمدید؛ هشدار مانند `RastaConstructionTenderClose…`.
- آزمون: هر سه سیاست، آستانهٔ صفر، تجمیع بی نیاز زنده، دو جاروکنندهٔ هم‌زمان، Restart و بستن به‌دست جاروکننده، Rollback رویداد و گذار با هم.

> **وضعیت: ساخته شد (2026-10-17، COM-007 PR 2).** همان فهرست بالا، با این تفاوت‌ها که هر کدام اینجا و در PR نام برده شده‌اند:
>
> 1. **پایان پنجره کران‌دار است، هر اندازه که باشد** (بازبینی PR-327 r1 F1: بستن هم‌زمان PR 1 حدود ۳۵٬۰۰۰ نیاز را در بودجهٔ ۵ ثانیه‌ای
>    تراکنش جا می‌داد). `WindowEnd` (تابع گذار مشترک ثبت نیاز و جاروکننده) حداکثر `PROCUREMENT_WINDOW_FOLLOW_BATCH_SIZE` (پیش‌فرض ۲۰۰۰،
>    حداکثر ۱۰٬۰۰۰) نیاز زنده را با پنجرهٔ `REFERRED`/`LAPSED` در همان تراکنش جابه‌جا می‌کند؛ باقی در ستون `demands_to_follow` شمرده و
>    جاروکننده آن‌ها را دسته‌دسته، هر دسته در یک تراکنش، جابه‌جا می‌کند.
>    **Digest هم دسته‌ای است (بازبینی PR-338 r1 F1):** دور نخست شمار و Digest همهٔ نیازها را در تراکنش پایان حساب می‌کرد — همان پرتگاه،
>    دورتر (حدود ۲٫۵ میکروثانیه هر نیاز). اکنون هیچ تراکنشی با پنجره بزرگ نمی‌شود: تصمیم پایان از خود ردیف پنجره است (`demand_count` را
>    بررسی تأخیری مجموع‌ها برابر نیازهای زنده نگه می‌دارد)، پنجره همان دم از `OPEN` بیرون می‌رود، و پایان و هر گام جاروکننده یک دسته
>    (همان اندازه) از Digest را هم می‌سازند: شناسه‌های بعدی به ترتیب بایت (`ix_demand_request_window_ids`، بازه‌ای از Index؛ Sort برای
>    همین یک Statement خاموش است، چون روی جدول بی آمار برنامه‌ریز کل پنجره را در هر دسته مرتب می‌کرد: ۱٫۳ ثانیه در برابر ۲ تا ۴ میلی‌ثانیه
>    برای ۱٬۰۰۰٬۰۰۰ نیاز) به SHA-256ای داده می‌شوند که حالتش روی ردیف ذخیره می‌شود (`end_digest_state`، `end_digest_cursor`،
>    `end_digest_counted`؛ `ResumableSha256`، مقدارش همان `demandIdsDigest`). مجموعهٔ نیازها از پایان منجمد است، پس همهٔ دسته‌ها یک مجموعه
>    را می‌خوانند و Crash فقط دستهٔ در راه را از دست می‌دهد. تراکنشی که آخرین دسته را می‌خواند Digest را یک بار می‌نویسد
>    (`demand_ids_sha256`) و **تنها رویداد پایان** را با `occurredAt` همان لحظهٔ پایان می‌گذارد؛ پنجرهٔ تا یک دسته (پیش‌فرض ۲۰۰۰) آن را در
>    همان تراکنش پایان می‌گیرد. تا رویداد بیرون نرفته هیچ چیز پنجره را جلو نمی‌برد: ابطال `409 CONFLICT` با `Retry-After` است و
>    `ck_demand_aggregation_digest` ابطال یا Digest دوباره را رد می‌کند. پیشرفت Digest فقط مرحله‌به‌مرحله جلو می‌رود (PR-338 r2 F1):
>    پنجرهٔ `OPEN` هیچ پیشرفتی ندارد؛ پایان آن را از هیچ آغاز می‌کند (SHA-256 خالی، شمارش ۰، بی Cursor)؛ هر دسته دقیقاً شناسه‌های پس از
>    آخرین شناسهٔ گرفته‌شده تا Cursor تازه را، به همان تعداد که می‌شمارد، با بایت‌هایشان در حالت می‌گیرد (Trigger همه را جز هشت Word خود
>    SHA-256 دوباره می‌سنجد، با خواندن همان یک بازهٔ Index)؛ Digest را فقط دسته‌ای می‌نویسد که آخرین شناسه را می‌گیرد، با شمارش برابر
>    `demand_count`؛ و پس از آن هیچ چیزش تغییر نمی‌کند.
>    اندازه‌گیری rasta-dev (۱٬۰۰۰٬۰۰۰ نیاز): ۵۰۱ دسته، کندترین ۹۶ میلی‌ثانیه، مجموع ۱۱٫۹ ثانیه.
>    **حد فنی پذیرش (حکم مدیر پروژه، یادداشت Q-119):** `PROCUREMENT_WINDOW_MAX_LIVE_DEMANDS` می‌ماند تا هیچ پنجره بیش از آنچه یک بستن
>    Digest می‌کند نگیرد، و پیش‌فرضش از زمان سنجیدهٔ Digest می‌آید: Digest همهٔ پنجره در یک Statement برای ۱٬۰۰۰٬۰۰۰ نیاز ۱٫۸ تا ۲٫۵
>    ثانیه (حدود ۲٫۵ میکروثانیه هر نیاز، پس حدود ۲ میلیون در بودجهٔ ۵ ثانیه)؛ پیش‌فرض یک‌دهم آن، **۲۰۰٬۰۰۰** (ضریب اطمینان ۱۰)، بیشینه
>    نیم آن، ۱٬۰۰۰٬۰۰۰ (ضریب ۲). PR 1 به‌تنهایی ۵۰۰۰ و ۱۰٬۰۰۰ می‌ماند. آزمون `window-close-scale` بستن ۲۰۰٬۰۰۰ نیاز (همان پیش‌فرض) را
>    با هر گام زیر بودجه، و بستنی در حد پذیرش با بودجهٔ کاسته (که یک‌جا از آن می‌گذشت) نشان می‌دهد.
>    پیامد: در پنجرهٔ بزرگ‌تر از یک دسته، نیازهای باقی‌مانده تا چند دور جاروکننده `SUBMITTED` خوانده می‌شوند (انصرافشان مانند پیش
>    `422 AGGREGATION_WINDOW_ENDED` است) و رویداد پایان به همان شمار گام پس از وضعیت می‌آید. سقف تجاری شمار نیاز در پنجره ساخته نشد
>    (یادداشت Q-120).
> 2. **دفترداری جاروکننده روی ردیف پنجره** (`sweep_lease_until`، `sweep_fence`، `sweep_attempts`، `sweep_next_attempt_at`، الگوی
>    `tender`): `demand_aggregation_guard` تغییر فقط‌دفترداری را بی `version` می‌پذیرد، `demands_to_follow` را فقط پایان پنجره می‌گذارد و
>    پس از آن فقط کم می‌شود، و `closed_at` پنجرهٔ پایان‌یافته منجمد است. Migration برگشت‌پذیر است و روی تجمیع `CANCELLED` یا نیاز در
>    راه رد می‌شود.
> 3. **ابطال:** نقش‌ها از `PROCUREMENT_RFQ_ISSUER_ROLES` (پیش‌فرض `ORGANIZATION_ADMIN`، ADR-070 § ۳) که همین‌جا ساخته شد؛ ابطال فقط از
>    `READY` (پنجرهٔ `OPEN` حتی پس از پایانش `422 AGGREGATION_NOT_READY` است؛ ابطال پنجره را پایان نمی‌دهد)؛ نیازهای تجمیع باطل‌شده همان
>    `SUBMITTED` می‌مانند و با آن پایانی‌اند (یادداشت Q-119)؛ نما `cancelledAt` و `cancelReason` هم دارد (فقط API)؛ `AGGREGATION_CANCELLED`
>    شمار، Digest و `cancelledBy` دارد، نه دلیل.
> 4. **متریک و هشدار:** `rasta_procurement_window_sweep_total{result}`، Gaugeهای `…_window_sweep_due`، `…_oldest_due_age_seconds`،
>    `…_window_demands_to_follow`، `…_window_sweep_max_attempts`، `…_window_max_extension_count`، شمارندهٔ
>    `rasta_procurement_aggregation_extensions_total` و برچسب `trigger="sweeper"`؛ هشدارهای `RastaProcurementWindowSweepRetriesHigh` و
>    `RastaProcurementWindowSweepOverdue` با آزمون promtool و Runbook `aggregation-window-sweep-stuck`. جاروکننده در `OutboxShutdown` با همان
>    موعد Relay و Purge می‌ایستد (D-052). **Scrape (بازبینی PR-338 r1 F2):** Prometheus محلی procurement-service را در Job اختصاصی
>    `procurement-service` (`host.docker.internal:3107`) می‌خواند — پیش از این هیچ Target ای نداشت و هر دو هشدار بی Series می‌ماندند؛
>    `RastaProcurementServiceMetricsUnavailable` (`up == 0` یا `absent`، شکل هشدار audit) از دست رفتن آن را هشدار می‌کند، و
>    `alert-wiring.spec.ts` بارشدن فایل قاعده، Job و Port، ثبت هر Series خوانده‌شده در Registry سرویس و برچسب Job ورودی‌های promtool را
>    می‌سنجد.
> 5. **طول دلیل (بازبینی PR-338 r1 F3):** دلیل ابطال و انصراف ۸ تا ۵۰۰ **نویسه** به شمارش PostgreSQL (`char_length`، Code Point) است؛
>    Zod واحد UTF-16 می‌شمرد و چهار Emoji (هشت واحد) از `min(8)` می‌گذشت و `CHECK` با `500` ردش می‌کرد. اکنون همان `400` دلیل کوتاه.

### PR 3 — تنظیمات به‌ازای سازمان (`M`)

- `aggregation_setting` الحاقی و نسخه‌دار (طول پنجره به ساعت، آستانهٔ مقدار، سیاست کمبود)؛ نویسنده طبق پاسخ موقت Q-119؛ Snapshot در گشودن پنجره
  (ستون‌ها از PR 1؛ اینجا `setting_version` پر می‌شود)؛
  رویداد `AGGREGATION_SETTING_CHANGED` (نام با مدیر پروژه).
- **کران‌های تنظیم** (بازبینی PR-300 r2 R2-1): `minQuantity` بین ۰ و `MAX_QUANTITY` (۲۱۴۷۴۸۳۶۴۷) — آستانه‌ای بالاتر از بیشترین مجموع پنجره هرگز
  `READY` نمی‌شود و با `EXTEND` بی‌پایان تمدید می‌شود، و چون Snapshot پنجرهٔ باز تغییرناپذیر است تنظیم بعدی درمانش نمی‌کند؛ `windowHours` بین ۱ و ۸۷۶۰.
  همان کران‌ها در ورودی `RecordAggregationSetting` (`400 VALIDATION_FAILED`)، در پیکربندی محیطی (`PROCUREMENT_AGGREGATION_MIN_QUANTITY` و
  `_WINDOW_HOURS`، از PR 1)، در `CHECK` ستون‌های `aggregation_setting` و Snapshot (`ck_demand_aggregation_snapshot`، از PR 1) و در OpenAPI طرح‌شده
  (`maximum`).
- آزمون: تغییر تنظیم پنجرهٔ باز را عوض نمی‌کند؛ نبود ردیف ⇒ پیش‌فرض محیطی؛ نقش‌های غیرمجاز رد و ممیزی؛ خود سقف پذیرفته و سقف + ۱ رد (ورودی و
  محیط).

> **وضعیت: ساخته شد (2026-10-20، COM-007 PR 3).** همان فهرست بالا، با این تفاوت‌ها:
>
> 1. **پیش‌شرط نسخه:** `POST /v1/aggregation-settings` میدان `expectedCurrentVersion` (نسخه‌ای که فراخواننده در حال اجرا دید؛ `null` یعنی
>    هیچ) را الزامی دارد و نسخهٔ جاری دیگر `409 OPTIMISTIC_LOCK_FAILED` است و هیچ نوشتن (درس بازبینی #328 r1)؛ دو نویسنده‌ای که هر دو نسخهٔ
>    n را دیدند روی کلید اصلی `(organization_id, version)` برخورد می‌کنند و یکی `409` می‌گیرد. قرارداد طرح‌شده هم همین میدان را گرفت.
> 2. **نگهبان پایگاه داده:** نسخه‌ها ۱، ۲، ۳… بی شکاف به‌ازای سازمان (`aggregation_setting_guard`)، الحاقی (تغییر، حذف و Truncate رد)؛
>    پنجره‌ای که نسخه نام می‌برد نسخهٔ همان سازمان را نام می‌برد (`fk_demand_aggregation_setting`) و Snapshot آن دقیقاً مقادیر همان نسخه است
>    (`demand_aggregation_snapshot_guard`). Migration برگشت‌پذیر است و تا یک نسخه هست رد می‌شود.
> 3. **خواندن:** `GET /v1/aggregation-settings` تنظیم در حال اجرا را (یا پیش‌فرض محیطی با `settingVersion` و `recordedAt` تهی) به نقش‌های
>    نویسنده و نقش‌های نیاز همان سازمان نشان می‌دهد — پنجره‌ای که نیاز می‌گشاید همین را می‌گیرد (یادداشت Q-119).
> 4. **رویداد:** `AGGREGATION_SETTING_CHANGED` (سه مقدار، `settingVersion`، `previousVersion`، `recordedBy`، `recordedAt`؛ کلید پارتیشن
>    سازمان) در همان تراکنش، رکورد ممیزی (S-06، مسیر A).

### PR 4 — استخراج مهر و موم (`M`)

- انتقال توابع خالص `sealBid`/`openBid`، تعهد، زنجیرهٔ رسید و `trustedReceiptsOf` از `construction-service/src/tender/sealing` به یک Package بی‌دامنه
  (Utility رمزنگاری؛ A-03 فقط Business Logic را منع می‌کند)؛ construction همان را import می‌کند؛ آزمون‌های بردار شناخته بی‌تغییر می‌گذرند.
- **تصمیم مدیر پروژه:** استخراج (پیشنهاد) یا کپی. اگر کپی، این برش حذف و PR 8 بزرگ‌تر می‌شود و دو نسخه باید هم‌زمان نگه داشته شوند.
- **تصمیم (مدیر پروژه، 2026-10-17): استخراج**، نه کپی — یک پیاده‌سازی، تا اصلاحی در مهر و موم هرگز فقط به یک نسخه نرسد.
- **پیاده‌سازی:** `packages/sealing` (`@rasta/sealing`). `SealingScheme` با پنج برچسب جداسازی دامنه (`SealingLabels`) این‌ها را دارد:
  `seal`/`open`، `commitmentOf`، `ciphertextDigest`، `associatedDataOf`، زنجیرهٔ رسید (`genesisReceipt`، `nextReceipt`، `verifyReceiptChain`،
  `verifyReceipts` ⇒ `VerifiedReceipts`) و `trustedReceiptsOf`. بیرون از آن `canonicalize`، `lengthPrefixed`، AEAD، `generateSealingKeyPair`،
  `privateKeyFromDer` و `SealingError` هست. نام‌ها بی‌دامنه‌اند: Tender ⇐ **scope**، Bid ⇐ **entry**، سازمان پیشنهاددهنده ⇐ **submitter**
  (`EnvelopeBinding { scopeId, entryId, submitterId, revision, keyId }`)؛ `sealBid`/`openBid` ⇐ `seal`/`open`، `SealedBid` ⇐ `SealedEnvelope`،
  `TenderKeyPair` ⇐ `SealingKeyPair`. `construction-service/src/tender/sealing/sealing.ts` نام‌های پیشین را نگه می‌دارد و فقط ترجمه می‌کند؛
  برچسب‌های `rasta.bid.*` هم همان‌جاست (`BID_SEALING_LABELS`). بایت‌ها با بردارهای پیش از انتقال یکی‌اند (`bid-sealing-vectors.spec.ts`).
  `open` رسیدی را که زیر Scheme دیگری سنجیده شده نمی‌پذیرد. procurement برچسب‌های خودش را می‌گذارد، پس بایت یک پیشنهاد قیمت هرگز بایت یک
  Bid نیست. **ماند:** `TenderKeyProvider`/`EnvKekProvider` (پیچیدن کلید با KEK و Digest درخواست) در construction است و فقط AEAD را از
  Package می‌گیرد. PR 6 برای `PROCUREMENT_RFQ_KEKS` به آن نیاز دارد. تابع `genesisReceipt` در audit-service هم عمداً مستقل است.

### PR 5 — پورت‌های خواندنی (`S`)

- supplier-service: `GET /v1/suppliers/standing-snapshot/:organizationId` امروز فقط `construction-service` و فقط `contractingApprovedAt` دارد. برش
  `procurement-service` را به `@AllowService` و بررسی فراخوانندهٔ سرویس (`assertCallerIsConstructionService` امروز) می‌افزاید و لحظهٔ تأیید
  `GOODS_SUPPLY` را میدان **افزایشی** پاسخ می‌کند (شکل `.strict()` construction با آن بازبینی می‌شود)؛ قرارداد توکن بی‌تغییر: **بی مستأجر**، توکن
  مستأجردار `403`. رفتار و آزمون موجود construction بی‌تغییر.
- identity-service: `GET /v1/users/:id/organizations` (امروز فقط `construction-service`، توکن **بی مستأجر**) ـ گسترش `@AllowService` **و** بررسی
  فراخوانندهٔ لایهٔ سرویس (`identity.service.ts`، امروز `callerService === 'construction-service'`؛ فقط Decorator ⇒ procurement `403`) به
  `procurement-service`، همان قرارداد توکن.
- آزمون در هر دو سرویس: سرویس دیگر و شخص ⇒ `403`؛ توکن مستأجردار ⇒ `403`؛ procurement و construction ⇒ `200`.

### PR 6 — صدور RFQ (`L`)

- `rfq`، `rfq_invitation`، `rfq_criterion` (منجمد با Trigger)، کلید RFQ (KEK جدا: `PROCUREMENT_RFQ_KEKS`)؛ `POST /v1/aggregations/{id}/rfq` (اتمیک با
  `READY → RFQ_ISSUED`)، `procurementNature` اجباری، دعوت صریح با پرسش مرجع supplier (Fail Closed)، `PROCUREMENT_RFQ_MAX_INVITEES`.
- `RfqCloseSweeper` و `POST /v1/rfqs/{id}/close` (نقش‌های `PROCUREMENT_RFQ_ISSUER_ROLES` خریدار؛ نقش دیگر `403`، تأمین‌کننده و سازمان سوم `404`)؛ `POST /v1/rfqs/{id}/cancel`؛ خواندن سمت خریدار و سمت تأمین‌کنندهٔ دعوت‌شده (`runUnscoped` با دلیل).
- رویدادها: `RFQ_ISSUED`، `RFQ_CLOSED`، `RFQ_CANCELLED`.
- آزمون: دعوت تأمین‌کنندهٔ معلق/ناواجد ⇒ `422`؛ supplier ناپیدا ⇒ `503` و هیچ ردیف؛ دعوت‌نشده ⇒ `404`؛ مرز مهلت.

> **وضعیت: ساخته شد (2026-10-22، COM-007 PR 6).** همان فهرست بالا، با این تفاوت‌ها که هر کدام اینجا و در PR نام برده شده‌اند:
>
> 1. **صدور، همهٔ خواندن‌های بیرونی پیش از تراکنش:** تجمیع همان‌طور که فراخواننده دیده (نسخه، سپس `READY`)، وضعیت هر دعوت‌شده از
>    supplier-service (`GET /v1/suppliers/standing-snapshot/{organizationId}` برش PR 5، توکن بی مستأجر؛ بی تأیید `GOODS_SUPPLY` یا با تعلیق باز
>    ⇒ `422 INVITEE_NOT_ELIGIBLE` بی نام بردن کدام و چرا؛ ناپیدا یا پاسخ بیرون از قرارداد ⇒ `503`، کندتر از
>    `PROCUREMENT_SUPPLIER_REQUEST_TIMEOUT_MS` ⇒ `504`؛ هیچ ردیف)، و جفت‌کلید (`@rasta/sealing`، کلید خصوصی پیچیده با `PROCUREMENT_RFQ_KEKS`،
>    برچسب `rasta.rfqkey.aad.v1` جدا از construction؛ بی KEK ⇒ `503`). سپس یک تراکنش زیر قفل تجمیع: همان سنجش‌ها دوباره، مهلت در برابر ساعت
>    پایگاه داده (`422 QUOTATION_CLOSING_NOT_IN_FUTURE`)، و RFQ، معیارها، دعوت‌ها، `READY → RFQ_ISSUED` و `RFQ_ISSUED` با هم.
> 2. **نسخهٔ جابه‌جاشده `409`، هر فرمانی که برده باشد (درس PR-348 r1):** `expectedVersion` پیش از وضعیت سنجیده می‌شود — در صدور، ابطال
>    RFQ و (تغییر رفتار PR 2) ابطال تجمیع؛ پس بازندهٔ صدور در برابر صدور یا ابطال تجمیع، و بازندهٔ ابطال RFQ در برابر بستن (شخص یا
>    جاروکننده)، در هر ترتیب `409 OPTIMISTIC_LOCK_FAILED` است نه `422`. **استثنا (PR-349 r1):** بستن نسخه نمی‌برد، پس کهنه نیست — بستنی
>    که پس از ابطال برسد `422 RFQ_CANCELLED` است و بستنی که RFQ را بسته بیابد همان را پاسخ می‌دهد (Idempotent)؛ جاروکننده در هر دو `NOOP`.
>    ردِ پایگاه داده برای صدوری که قفل را دور بزند هم `409` است: `ck_rfq_from_ready_aggregation`، گذار تجمیع، و از نقض‌های یکتایی **فقط**
>    `ux_rfq_aggregation` (مدل و ستون‌های Prisma)؛ هر P2002 دیگری در همان تراکنش (`rfq.key_id`، شناسهٔ outbox) همان خطایی است که هست، نه
>    `409` (PR-349 r1 F1). آزمون‌ها هر ترتیب را با مانع و انتظار قفل در `pg_stat_activity` اجبار می‌کنند، از جمله نوشتنی که قفل نمی‌گیرد و
>    هر چهار ترتیب جاروکننده در برابر بستن و ابطال شخص.
> 3. **پایگاه داده:** یک RFQ به‌ازای تجمیع؛ RFQ و تجمیع یکدیگر را نام می‌برند (`fk_rfq_aggregation`، `fk_demand_aggregation_rfq`) و در Commit هر
>    کدام دیگری را (`tg_rfq_issue_check`)؛ معیار و دعوت منجمد: فقط با صدور، هرگز تغییر و حذف، و در Commit شمارشان همان شمار بیان‌شدهٔ RFQ (ردیف
>    دیرهنگام رد می‌شود)؛ بستن پیش از مهلت **با ساعت خود پایگاه داده** در لحظهٔ گذار (`clock_timestamp()`، نه `closed_at` که نویسنده می‌دهد؛
>    `closed_at` میان مهلت و همان ساعت) از هر مسیری رد (`ck_rfq_deadline`، PR-349 r1 F3). Migration برگشت‌پذیر است و تا RFQ ای هست رد می‌شود.
> 4. **بستن:** `RfqCloseSweeper` (اجاره، حصار، `SKIP LOCKED`، Backoff) و `POST /v1/rfqs/{id}/close` یک فرمان‌اند (`RfqClose`)؛ مهلت نیم‌باز
>    (۱ میلی‌ثانیه پیش از آن `422 QUOTATION_DEADLINE_NOT_REACHED`، دقیقاً در آن بسته)؛ Idempotent؛ RFQ باطل‌شده `422 RFQ_CANCELLED`. نقش پس
>    از یافتن RFQ در سازمان فراخواننده سنجیده می‌شود: نقش دیگر خریدار `403`، تأمین‌کننده و سازمان سوم همان `404`.
> 5. **ابطال RFQ، همان قرارداد طرح‌شدهٔ `CancelRfq` (PR-349 r1 F2):** `expectedVersion` و `reasonCode` از فهرست بستهٔ پیکربندی
>    `PROCUREMENT_RFQ_CANCELLATION_CODES` (پیش‌فرض `BUYER_REQUEST`؛ کد بیرون از فهرست `422 CANCELLATION_CODE_NOT_ALLOWED`)، و `reason`
>    اختیاری تا ۵۰۰ نویسه (خالی یعنی هیچ). پایگاه داده پیکربندی را نمی‌بیند: شکل کد را نگه می‌دارد (`RFQ_CANCELLATION_CODE_PATTERN` قرارداد
>    رویداد) و فهرست با سرویس است. `NO_QUALIFIED_QUOTATION` تا ارزیابی (PR 10) که آن را می‌سنجد هم در پیکربندی (توقف راه‌اندازی) و هم در
>    `ck_rfq_cancelled` رد است. تجمیع `RFQ_ISSUED` می‌ماند.
> 6. **خواندن:** خریدار با `PROCUREMENT_DEMAND_ROLES` و `PROCUREMENT_RFQ_ISSUER_ROLES`؛ تأمین‌کنندهٔ دعوت‌شده با `PROCUREMENT_SUPPLIER_ROLES`
>    (تازه، پیش‌فرض `SUPPLIER`) و `runUnscoped` با دلیل و Predicate دعوت خودش؛ نمای تأمین‌کننده بی فهرست دعوت و بی متن دلیل؛ `side` در فهرست
>    الزامی. `quotationCount` و `openedAt` قرارداد طرح‌شده با PR 8 و PR 9 می‌آیند. `AUDITOR`، `SYSTEM_ADMIN` و توکن سرویس پیش از خواندن `403`.
> 7. **رویدادها** قرارداد `@rasta/contracts` (`events/procurement-rfq.ts`)، کلید پارتیشن `rfqId`؛ `RFQ_CLOSED` با `trigger` و `closedBy` (تهی برای
>    جاروکننده) **و** `quotationCount` که ADR-070 § 9 وعده داده (تا PR 8 صفر، پیش از انجماد قرارداد). متریک‌های `rasta_procurement_rfq_*` بی قاعدهٔ هشدار (پیگیری). `SUPPLIER_SERVICE_URL`
>    در turbo اعلام و از فهرست withheld construction برداشته شد. تصمیم‌های موقت تازه در یادداشت Q-121.

### PR 7 — شواهد در audit-service (`M`)

- مصرف‌کنندهٔ `audit-service.rfq-evidence` روی `rasta.procurement.v1` و جدول الحاقی پیوند رسید (همان قواعد `tender_receipt_link`: Genesis، پیوستگی،
  نگه‌داشتن تحویل نامرتب، `FORK`، ناسازگاری هویت، هشدار شکاف)؛ `GET /v1/internal/rfq-evidence/{rfqId}/chain` با `@AllowService('procurement-service')`.
- رویدادهای `QUOTATION_*` هنوز تولید نمی‌شوند؛ آزمون با رویدادهای ساختگی هم‌شکل قرارداد `@rasta/contracts` (همان ترتیب CON-002 PR 6).

> **وضعیت: ساخته شد (2026-11-02، COM-007 PR 7).** همان فهرست بالا، با این تفاوت‌ها:
>
> 1. **قرارداد رویداد هنوز در `@rasta/contracts` نیست:** رویدادهای `QUOTATION_*` را PR 8 تولید می‌کند (و کار هم‌زمان قرارداد آن را می‌سازد). مصرف‌کننده
>    Schema خودش را دارد (`quotationReceiptPayloadSchema` در `audit/rfq-evidence.ts`، بی `.strict()` مانند `receiptPayloadSchema`) با میدان‌های ADR-070 § ۹ و
>    قالب `BID_SUBMITTED`: `rfqId`، `quotationId`، `organizationId` (خریدار)، `supplierOrganizationId`، `revision`، `receivedAt`، `contentCommitment`،
>    `ciphertextSha256`، `previousReceipt`، `receipt`. **PR 8 باید** قرارداد را با این میدان‌ها (و `.strict()` سمت تولیدکننده) بنویسد و آزمونی بیاورد که
>    Schema تولیدکننده رویداد ساختگی این مصرف‌کننده را می‌پذیرد؛ نام یا نوع میدانی که تغییر کند، این PR را می‌شکند.
> 2. **Genesis:** `SHA-256` روی برچسب و `rfqId` (هرکدام با پیشوند طول)، برچسب `rasta.quotation.receipt.genesis.v1` (دوقلوی `rasta.bid.receipt.genesis.v1`).
>    `SealingLabels.receiptGenesis` برش PR 8 باید دقیقاً همین باشد وگرنه نخستین رسید زنجیره را ادامه نمی‌دهد؛ بایت‌ها با یک بردار در `rfq-evidence.spec.ts`
>    سنجاق شده‌اند. پیاده‌سازی Genesis عمداً مستقل از `@rasta/sealing` است (همان قاعدهٔ audit-service در PR 4).
> 3. **فقط رسیدها:** `QUOTATION_SUBMITTED` و `QUOTATION_REVISED` زنجیره را می‌افزایند. `QUOTATION_WITHDRAWN` و `QUOTATION_ACCESSED` زنجیره را نمی‌افزایند
>    و جدول شاهد هم ندارند (ردیف ممیزی Projector هستند؛ ثبت الحاقی خواندن `quotation_access_log` در procurement-service و PR 8 است، نه جدول دوم اینجا).
> 4. **سخت‌گیری افزوده نسبت به `tender_receipt_link`:** پاکتی که `producer`اش `procurement-service` نباشد، همانند ناسازگاری مستأجر یا شناسه، با
>    `rfq_evidence_mismatch` رد می‌شود (ACL موضوع هم همین را می‌گوید؛ زنجیره لنگر اعتماد است).
> 5. **پایگاه داده:** `rfq_receipt_link` (الحاقی با Trigger برای همه، نقش اجرا فقط `SELECT, INSERT`) و `rfq_receipt_pending` (صف کار با `SELECT, INSERT, DELETE`)،
>    یکتایی `(rfq_id, receipt)` و `(rfq_id, previous_receipt)` برای FORK. Migration برگشت‌پذیر است و تا یک رسید یا رسید نگه‌داشته‌شده هست رد می‌شود.
> 6. **مصرف‌کننده:** گروه `audit-service.rfq-evidence` (در `TOPIC_CONSUMERS`)، موضوع `rasta.procurement.v1` فقط، `fromBeginning`، DLQ همان `rasta.audit.v1.dlq`؛
>    پیکربندی `AUDIT_RFQ_GAP_ALERT_SECONDS` (پیش‌فرض ۳۰۰)، سنج‌های `rasta_audit_rfq_{pending_links,overdue_links,pending_oldest_age_seconds}` و هشدار
>    `RastaAuditRfqChainGapOpen`؛ دلیل‌های شمارندهٔ ورود `rfq_chain_fork`، `rfq_chain_gap_overdue`، `rfq_evidence_mismatch`.
> 7. **خواندن:** `GET /v1/internal/rfq-evidence/{rfqId}/chain`، `@AllowService('procurement-service')` **و** بررسی فراخواننده در سرویس
>    (`assertRfqEvidenceCaller`: توکن سرویس، فراخوانندهٔ `procurement-service`، سازمان امضاشده الزامی) ⇒ هر شخص، هر سرویس دیگر (از جمله `construction-service`)
>    و توکن بی مستأجر `403`؛ جستجو با سازمان توکن **و** RFQ، پس RFQ سازمان دیگر یا RFQ ناشناخته همان زنجیرهٔ تهی با سر = Genesis است. خروجی OpenAPI سرویس
>    را می‌گیرد. مصرف‌کنندهٔ این خواندن (`RfqEvidenceClient` و مقایسهٔ حلقه‌به‌حلقه) با PR 9 می‌آید.
> 8. **آزمون:** `test/rfq-evidence.int-spec.ts` مجموعهٔ `tender-evidence.int-spec.ts` را مورد به مورد دنبال می‌کند (مورد‌های `BID_ACCESSED` ندارند)، و
>    `src/audit/rfq-evidence.spec.ts` نگاشت و Genesis را.

### PR 8 — پیشنهاد قیمت مهرشده (`L`)

- `quotation`، `quotation_receipt`، `quotation_access_log` (الحاقی)؛ ثبت/بازنگری/انصراف پیش از مهلت با `FOR SHARE`، پرسش مرجع صلاحیت و `eligible_as_of`،
  محتوا طبق Q-120/Q-86؛ `unitPriceMinor × quantity ≤ 2^63 − 1` پیش از مهر (`422 QUOTATION_AMOUNT_OUT_OF_RANGE`)؛ رسید به تأمین‌کننده؛ هر خواندن
  مرتبط و ردش در همان تراکنش ممیزی (`QUOTATION_ACCESSED`؛ سازمان دیگر `404` بی ردیف، ADR-070 § ۴).
- آزمون: مهلت (`−1ms` و دقیقاً مهلت)، انتظار قفل از مهلت می‌گذرد، انصراف در برابر بستن، ماتریس خواندن پیش از بازگشایی (هر خانهٔ جدول ADR-066 § ۴)،
  «رشتهٔ ساختگی در محتوا و قیمت هیچ‌جا در لاگ و رویداد نیست».

> **وضعیت: بخش الف ساخته شد (2026-11-03، COM-007 PR 8A)؛ بخش ب (ماتریس خواندن) برش جدای پشته‌ای است (قاعدهٔ اندازهٔ D-117).**
> بخش الف: جدول‌های `quotation` و `quotation_receipt`، ثبت/بازنگری/انصراف، رسید، قرارداد `QUOTATION_*` و `quotationCount`. **بخش ب** (PR 8B):
> `quotation_access_log` (الحاقی)، `QUOTATION_ACCESSED`، خواندن رسید خود تأمین‌کننده و شمار و مهر زمانی سمت خریدار، و ماتریس کامل ADR-066 § ۴ با
> ثبت هر خواندن و ردش در همان تراکنش (سازمان دیگر `404` بی ردیف). تفاوت‌ها با فهرست بالا:
>
> 1. **دو مسیر:** `PUT /v1/rfqs/{id}/quotations/mine` (بی `expectedRevision` نخستین پیشنهاد — یکی به‌ازای هر سازمان و RFQ، دومی `409`؛ با آن
>    بازنگری بعدی، جابه‌جاشده `409`، پس‌گرفته `422 QUOTATION_NOT_SUBMITTED`) و `POST /v1/rfqs/{id}/quotations/mine/withdraw` (`expectedRevision`).
>    بدنه `{ expectedRevision?, content }` است، نه خود `QuotationContent` طرح‌شده، تا فرمان و محتوای مهرشده از هم جدا بمانند. `content`: `unitPriceMinor`
>    (رشتهٔ عدد صحیح مثبت تا ۲^۶۳−۱)، `answers[]` با `answer` (تا ۲۰۰۰ نویسه) و `note` (تا ۲۰۰۰)؛ متن پیش از سنجش طول و مهر به LF و NFC برده می‌شود.
>    **هر معیار دقیقاً یک پاسخ** (Q-120 موقت): کد ناشناخته `422 UNKNOWN_CRITERION`، معیار بی‌پاسخ `422 CRITERION_UNANSWERED`.
> 2. **ترتیب:** نقش (`PROCUREMENT_SUPPLIER_ROLES`؛ `AUDITOR`، `SYSTEM_ADMIN` حتی کنار `SUPPLIER`، و توکن سرویس `403`) پیش از هر خواندن؛ سپس RFQ
>    فقط از راه دعوت سازمان خود فراخواننده (بی دعوت، سازمان دیگر، ناموجود: همان `404`، بی پرسش و بی نوشتن)؛ سپس سنجش محتوا در برابر RFQ منجمد —
>    `unitPriceMinor × totalQuantity ≤ 2^63 − 1` در `bigint`، وگرنه `422 QUOTATION_AMOUNT_OUT_OF_RANGE` **پیش از مهر، پیش از پرسش supplier-service و بی
>    هیچ نوشتن**؛ سپس صلاحیت از supplier-service (`GOODS_SUPPLY` تأییدشده و بی تعلیق باز، `422 SUPPLIER_NOT_ELIGIBLE`؛ ناپیدا `503`، کند `504`) و
>    `eligible_as_of` = لحظهٔ پاسخ آن، کنار هر حلقهٔ رسید. انصراف صلاحیت نمی‌پرسد. سپس یک تراکنش: RFQ `FOR SHARE` از راه دعوت، ساعت پایگاه داده پس
>    از قفل، مهلت نیم‌باز (`422 QUOTATION_WINDOW_CLOSED`)، پیشنهاد خود `FOR UPDATE`، مهر، حلقهٔ بعدی زنجیره زیر قفل Advisory، رویداد و پاسخ Idempotent.
> 3. **پایگاه داده:** `quotation` زیر سازمان خریدار با `fk_quotation_invitation` (بی دعوت، بی پیشنهاد)؛ `tg_quotation_guard` ثبت، بازنگری و انصراف را
>    فقط وقتی RFQ `PUBLISHED` است و **ساعت خود پایگاه داده** پیش از مهلت است می‌پذیرد (`ck_quotation_window`؛ ردی که پس از «بله»ی سرویس برسد همان
>    `422` است)، بایت مهرشده فقط با بازنگری بعدی عوض می‌شود و پیشنهاد پس‌گرفته دیگر عوض نمی‌شود. `quotation_receipt` الحاقی است، `seq` پیوسته تا
>    ۱۰٬۰۰۰ (همان بیشینهٔ زنجیره‌ای که audit-service برمی‌گرداند)، نخستین حلقه از Genesis که Trigger با همان برچسب از نو حساب می‌کند، و هیچ دو حلقه‌ای
>    یک پیشین ندارند؛ در Commit هر بازنگری رسید خودش را دارد (`tg_quotation_receipt_check`). Migration برگشت‌پذیر است و تا پیشنهاد یا رسیدی هست رد می‌شود.
>    هنگام تأیید ثبت، بازنگری و انصراف و در بازپخش رسیدهای پیشین، هر حلقه پس از حلقهٔ نخست باید به رسید شمارهٔ قبل در همان سازمان خریدار و همان RFQ
>    اشاره کند. تأمین‌کنندهٔ حلقهٔ قبل می‌تواند متفاوت باشد.
> 4. **کران‌ها:** `PROCUREMENT_QUOTATION_MAX_REVISIONS` (پیش‌فرض ۱۰، بیشینه ۲۰ = ۱۰٬۰۰۰ ÷ ۵۰۰ دعوت) `422 QUOTATION_REVISION_LIMIT`؛ حلقهٔ بیش از ۱۰٬۰۰۰
>    `422 QUOTATION_RECEIPT_LIMIT` (پشتیبان؛ با کران‌های پیکربندی دست‌نیافتنی).
> 5. **Idempotency با Digest کلیددار:** بدنهٔ این فرمان‌ها قیمت است، پس `request_hash` آن‌ها SHA-256 ساده نیست (حدس قیمت از نسخهٔ پشتیبان) بلکه
>    HMAC نمک‌دار زیر کلید مشتق از KEK و بسته به سازمان و کاربر (`hmac-v1:<kekId>:<salt>:<mac>`، الگوی construction در #250 r1)؛ `IdempotencyStore`
>    یک `RequestHasher` اختیاری گرفت که پیش‌فرضش همان SHA-256 فرمان‌های دیگر است.
> 6. **رویدادها:** `QUOTATION_SUBMITTED`/`QUOTATION_REVISED`/`QUOTATION_WITHDRAWN` در `@rasta/contracts` (`events/procurement-quotation.ts`) با همان نام و
>    نوع میدان‌های مصرف‌کنندهٔ PR 7، به‌علاوهٔ `submittedBy`؛ `QUOTATION_WITHDRAWN` رسید ندارد. شناسه‌ها به شکل ضرب‌شدهٔ سرویس (`RFQ_<ULID>`،
>    `QOT_<ULID>`) سنجیده می‌شوند، پس Fixtureهای `rfq-evidence.spec.ts` به همین شکل درآمدند (نام و نوع میدان بی‌تغییر). `RFQ_CLOSED.quotationCount` اکنون
>    شمار پیشنهادهای `SUBMITTED` زیر قفل `FOR UPDATE` بستن است: انصرافی که پیش‌تر Commit شده بیرون، انصرافی که پشت بستن مانده رد و درون شمار.
> 7. **آزمون:** `test/quotation.int-spec.ts` — مهلت `−1ms` پذیرفته، دقیقاً مهلت و پس از آن رد؛ انتظار قفلی که از مهلت می‌گذرد؛ رد پایگاه داده بر ساعت
>    خودش؛ انصراف و بستن در هر دو ترتیب؛ کران مبلغ در مرز دقیق؛ ثبت هم‌زمان؛ بازپخش با کلید؛ سازمان دیگر و نقش‌های ممنوع؛ و نشانگر ساختگی در
>    قیمت، پاسخ و یادداشت که در رویداد، لاگ، انبار Idempotency و رمزنوشته نیست.

### PR 9 — بازگشایی (`L`)

- `POST /v1/rfqs/{id}/open-quotations` با پیشنهاد/تأیید چهارچشمی، خواندن زنجیره از audit-service و مقایسهٔ حلقه‌به‌حلقه، تعارض منافع با identity (توکن
  و عضویت زنده)، بررسی کشفی پس از Commit؛ `GET /v1/rfqs/{id}/quotations` و `GET /v1/rfqs/{id}/comparison` (مقایسهٔ قیمت‌ها پس از بازگشایی).
- آزمون: سرِ محلیِ بازنویسی‌شده ⇒ رد؛ audit ناپیدا ⇒ رد بی‌اثر؛ عضو سازمان پیشنهاددهنده ⇒ `403 CONFLICT_OF_INTEREST`؛ بازگشایی تکراری Idempotent؛ اندازهٔ
  بدترین حالت زیر مهلت بازگشایی (الگوی `tender-open-scale.int-spec.ts`).

### PR 10 — ارزیابی (`L`)

بخش پیاده‌شدهٔ احراز صلاحیت در `POST /v1/rfqs/{id}/evaluations` با `kind=QUALIFICATION` فقط
پیشنهاد بازگشایی‌شده و پس‌گرفته‌نشده را در `EVALUATING` می‌پذیرد. نقش ارزیاب خریدار
(`PROCUREMENT_RFQ_EVALUATOR_ROLES`، پیش‌فرض `ORGANIZATION_ADMIN`) و تعارض با پیشنهاددهندگان
هم در توکن و هم در عضویت جاری بررسی می‌شود. `EVALUATOR_NOT_RFQ_ISSUER` در
`PROCUREMENT_COI_RULES` صادرکننده را نیز کنار می‌گذارد. سرویس در تراکنش صدور، حتی اگر این قاعده
غیرفعال باشد، اثرانگشت کلیددار `iss` و `sub` را در `internal:rfq-issuer:v1` ثبت می‌کند.
امضای رکورد آن را به مستأجر، استعلام، شناسهٔ صادرکننده و زمان صدور مقید می‌کند.
با فعال بودن قاعده، پیش از بررسی کلید تکرار، زیر قفل و هنگام بازپخش، فقط نتیجهٔ
`DISTINCT` از `compareActors` پذیرفته می‌شود. استعلام قدیمی بدون مدرک معتبر قابل ارزیابی نیست.
برای احراز مثبت، استعلام جاری
`GOODS_SUPPLY` پیش از تراکنش انجام می‌شود. زیر قفل استعلام خرید، وضعیت، نسخه و تازگی
پاسخ‌ها دوباره بررسی می‌شود. رد پیشنهاد به کد دلیل از فهرست بسته نیاز دارد.

تا ایجاد جدول اختصاصی، سرویس برای هر پیشنهاد یک رسید امضاشده در فضای داخلی
`internal:rfq-qualification:v1` جدول `IdempotencyKey` درج می‌کند و آن را تغییر نمی‌دهد.
هنگام بازگشایی، در همان تراکنش برای هر پیشنهاد ارسال‌شده و پس‌گرفته‌نشده، یک گواه امضاشدهٔ
`PENDING` در `internal:rfq-qualification-head:v1` می‌سازد. گواه به سازمان، استعلام، نسخه و
زمان بازگشایی، پیشنهاد، تأمین‌کننده، ویرایش و تعهد محتوای آن مقید است. زیر قفل استعلام،
نخستین تأیید یا رد تنها با تطبیق امضای قبلی، گواه را به `DECIDED` مقید به امضای همان رسید
تغییر می‌دهد. تغییر گواه، درج رسید، ثبت رویداد و تکمیل کلید درخواست در یک تراکنش‌اند.
در ثبت، بازپخش، امتیازدهی و کناره‌گیری، نبود گواه یا ناسازگاری آن با رسید عملیات را متوقف می‌کند.
استعلام‌های بازگشایی‌شدهٔ قدیمی بدون گواه نیازمند تطبیق مستقل‌اند و سرویس برایشان گواه نمی‌سازد.
بازگردانی هماهنگ داده‌ها به یک وضعیت معتبر پیشین با این سازوکار قابل تشخیص نیست.
جلوگیری مستقل از ویرایش یا حذف مستقیم در پایگاه داده به تغییر طرح و تریگر نیاز دارد.
رویداد `RFQ_QUALIFICATION` برای تصمیم، شناسهٔ پیشنهاد و نتیجه و برای منع عملیات،
کد خطا را همراه شناسه‌های خریدار، کاربر و استعلام و نسخهٔ آن ثبت می‌کند. قیمت و دلیل رد منتشر نمی‌شوند.

همین مسیر برای پیشنهاد دارای رسید معتبر `QUALIFIED` دو فرمان دیگر می‌پذیرد. در `SCORE`، مقدار صحیح
`scoreScaled` نمره ضرب در ۱۰۰ است. سقف و روش از معیار منجمد می‌آیند. برای نخستین نمرهٔ هر ارزیاب و معیار،
`expectedRevision` صفر یا غایب است. برای اصلاح باید `scoreRevision` آخرین رسید همان خانه را فرستاد.
نسخهٔ کهنه با `409` رد می‌شود. `RECUSAL` با کد دلیل بسته، کناره‌گیری قطعی شخص از همان پیشنهاد است.
تنها کناره‌گیری ارزیاب فعال جای او را برای شخص دیگری آزاد می‌کند.

رسید `SCORED` پس از ثبت یا بازپخش معتبر، در پاسخ HTTP حاوی `scoreCommandTag` است.
این مقدار خروجی هگز کوچک `HMAC-SHA256` با کلید تصادفی و یکتای `Idempotency-Key` همان ارسال
روی JSON فشردهٔ UTF-8 آرایهٔ زیر است. نسخهٔ غایب با `null` نمایش داده می‌شود.

`["rfq-score:v1", organizationId, rfqId, quotationId, criterionCode, scoreScaled, expectedRevision]`

وب پیش از تأیید، این مقدار و نسخهٔ بعدی همان خانه را تطبیق می‌دهد. نبود یا مغایرت هرکدام
نتیجه را نامعلوم نگه می‌دارد. بازپخش همان فرمان با همان کلید، همان برچسب را می‌دهد.
برچسب فقط برای تطبیق پاسخ است و مجوز ایجاد نمی‌کند. برای جلوگیری از حدس نمره، کلید و
برچسب را با هم منتشر نکنید. برچسب در سابقه، رویداد و وضعیت فرم قرار نمی‌گیرد.

برای تأیید صلاحیت، رد صلاحیت و کناره‌گیری، پاسخ HTTP پس از ثبت یا بازپخش معتبر
`decisionCommandTag` را با همان روش و کلید همان ارسال روی آرایهٔ زیر می‌سازد.

`["rfq-decision:v1", organizationId, evaluatorId, rfqId, quotationId, decision, reasonCode]`

شناسهٔ ارزیاب از `rasta_uid` احرازشده می‌آید و دلیل تأیید صلاحیت `null` است.
وب امضای فرم را به همان ارزیاب مقید می‌کند و پیش از تأیید، برچسب را با فرمان ارسالی
می‌سنجد. نبود یا مغایرت برچسب نتیجه را نامعلوم نگه می‌دارد. شناسهٔ ارزیاب و دلیل
در رسید نمی‌آیند و برچسب در سابقه، رویداد یا وضعیت فرم ذخیره نمی‌شود.

تا ایجاد جدول‌ها و تریگرها، سرویس زیر قفل استعلام در وضعیت `EVALUATING`، هر تصمیم را به‌ترتیب
در فضای دائمی `internal:rfq-scoring:v1` جدول `IdempotencyKey` درج می‌کند. امضا تصمیم را به نسخهٔ
استعلام، معیارها، پیشنهاد و هویت ارزیاب پیوند می‌دهد. تضمین الحاقی بودن در این مرحله در لایهٔ سرویس است.

هنگام نخستین تأیید صلاحیت هر پیشنهاد، در همان تراکنش یک رکورد دائمی و مستقل در
`internal:rfq-scoring-head:v1` با شمار صفر و چکیدهٔ تهی ساخته می‌شود. امضای این رکورد، شمار تصمیم‌ها
و چکیدهٔ زنجیرهٔ امضاهای آن‌ها را به مستأجر، استعلام، پیشنهاد و تأیید صلاحیت پیوند می‌دهد.
پیش از ثبت تصمیم یا بازپخش پاسخ امتیازدهی و کناره‌گیری، سرویس زیر قفل استعلام کل زنجیره را با این
رکورد می‌سنجد. به‌روزرسانی مشروط رکورد، درج تصمیم و ثبت رویداد در صندوق خروجی در یک تراکنش انجام می‌شوند.
اگر رکورد وجود نداشته باشد، حتی برای تأییدهای قدیمی، امتیازدهی و بازپخش آن تا تطبیق با شواهد معتبر
متوقف می‌شوند. بازگردانی هم‌زمان رکورد و تصمیم‌ها به یک نسخهٔ معتبر پیشین با این سازوکار قابل تشخیص نیست.

رویداد `RFQ_SCORING` در موفقیت شناسهٔ پیشنهاد و نتیجهٔ `SCORED` یا `RECUSED` و هنگام منع عملیات
کد خطا را همراه شناسه‌های ممیزی ثبت می‌کند. نمره، قیمت، تأمین‌کننده و دلیل کناره‌گیری منتشر نمی‌شوند.

`GET /v1/rfqs/{id}/evaluation` در وضعیت `EVALUATING` برای ارزیاب مجاز خریدار است. کنترل تعارض منافع
شامل پیشنهادهای پس‌گرفته‌شده هم می‌شود. زیر قفل استعلام، گواه گشایش، معیارها و سوابق صلاحیت،
امتیاز و کناره‌گیری بررسی می‌شوند. خرابی شواهد مانع بازگشت کل ماتریس است. خواندن با
`READ_BUYER_QUOTATIONS` ممیزی می‌شود. فقط شناسهٔ پیشنهادهای واجد صلاحیت با امتیاز کامل،
جمع وزنی به‌صورت رشته، رتبه و نشان تساوی برمی‌گردد. رتبه‌های مساوی مشترک‌اند و برنده تعیین نمی‌شود.

تا تعیین تکلیف همهٔ پیشنهادهای باقی‌مانده، `readinessBlockedBy` برابر `PENDING_QUALIFICATION` است.
پس از آن، نبود پیشنهاد واجد صلاحیت با `NO_QUALIFIED_QUOTATIONS` و ناقص بودن امتیاز ارزیاب
کناره‌نگرفته با `INCOMPLETE_SCORING` مشخص می‌شود. در غیر این صورت `ready=true` و مانع `null` است.
این خواندن رتبه‌ها را نهایی نمی‌کند و مجوز واگذاری یا صدور سفارش نیست.

فرمان `POST /v1/rfqs/{id}/evaluate` با کلید تکرارناپذیری و `expectedVersion`، پس از بررسی دوبارهٔ مجوز،
تعارض منافع و آمادگی زیر قفل استعلام، رتبه‌های مشترک را مستقل از ارزیاب در رکورد داخلی دائمی
`internal:rfq-evaluation:v1` ثبت می‌کند. گذار به `EVALUATED` و ثبت `QUOTATIONS_EVALUATED`
با چکیدهٔ کلیددار ماتریس و بدون امتیاز یا برنده، در همان تراکنش است. پس از آن تغییر صلاحیت، امتیاز
و کناره‌گیری بسته است. خواندن مجاز فقط رتبه‌های ثبت‌شده را با `ownScoring=[]` برمی‌گرداند.

- جداول مستقل `quotation_qualification`، `quotation_evaluation`، `quotation_evaluation_score` و کناره‌گیری (الحاقی، Trigger با `FOR SHARE`) در برنامه‌اند.
- آزمون: همان مجموعهٔ CON-002 PR 9 (یک شخص یک ارزیاب، هویت نامعلوم، جمع بیش از 2^53، تساوی).

### PR 11 — سیاست موافقت سفارش (`L`)

- کپی ماژول سیاست contract-service **همان‌گونه که روی `main` است** با کلید `procurement.purchase_order`: نویسنده طبق Q-70 (۷)،
  `DRAFT → PENDING_PLATFORM_APPROVAL → ACTIVE | REJECTED`، چهارچشمی `SYSTEM_ADMIN`، Snapshot، پرسش سلسله‌مراتب از organization-service، Consumer
  `ORGANIZATION_MOVED` (فقط محرک) و جاروکنندهٔ آشتی (D-041)؛ مرجع گام هر (سازمان، نقش) جز `AUDITOR` و `SYSTEM_ADMIN` (`400`)، دو گام با یک
  (سازمان، نقش) مجاز، کران مبلغ گام فقط پس از اعتبارسنجی هر دو کران مقایسه می‌شود (ADR-068 § ۵ و بازبینی #312).
- مسیرها، همان هشت مسیر `/v1/contract-approval-policies` زیر `/v1/purchase-order-policies` (OpenAPI طرح‌شده): `POST /`، `GET /`،
  `GET /pending-platform-approval` (فقط `SYSTEM_ADMIN`)، `GET /{id}` (نویسنده، سازمان حاکم‌شده، مدیر پلتفرم؛ دیگران `404`)، `POST /{id}/submit`،
  `POST /{id}/approve` (چهارچشمی)، `POST /{id}/reject` (دلیل)، `POST /{id}/retire`.
- organization-service: `procurement-service` به `@AllowService` ـ `GET /v1/organizations/{id}` (امروز construction و contract) و آزمون Provider
  همان پاسخ `{ id }`/`404` برای procurement (الگوی `construction-hierarchy-contract.int-spec.ts`).
- آزمون: همان مجموعهٔ contract-service (سیاست اتحادیه برای سازمان بیرون از زیردرخت، تعلیق پس از جابه‌جایی، چهارچشمی، `SYSTEM_ADMIN` و
  `AUDITOR` به‌عنوان مرجع گام ⇒ `400`).

### PR 12 — صدور سفارش خرید (`L`)

- `purchase_order`، `purchase_order_line`، `purchase_order_approval_request`، `purchase_order_standing_check`؛ `POST /v1/rfqs/{id}/purchase-order`
  (`422 APPROVAL_POLICY_REQUIRED` بی سیاست؛ `202` با سیاست؛ اجرا در یک تراکنش پس از تصویب؛ `409 APPROVAL_STALE`)؛ مسیرهای موافقت:
  `GET /v1/purchase-order-approvals` (صندوق مرجع)، `GET /v1/purchase-order-approvals/{id}`، `GET /v1/rfqs/{id}/purchase-order-approvals` (خریدار: وضعیت و
  گام‌ها) و `POST /v1/purchase-order-approvals/{id}/decision`، با قاعدهٔ خواندن میان‌مستأجری مرجع ADR-070 § ۶ (`runUnscoped` با Predicate گام؛ دیگران
  `404`)؛ بازسنجی شایستگی برنده، عضویت identity و **زنجیرهٔ رسید audit پیش از تراکنش**، زیر قفل فقط سنجش نسخه/رسید (`409
PURCHASE_ORDER_INPUT_CHANGED`) و مبلغ از محتوای مهرشده (`bigint`، کران سرریز) — همین ترتیب در تصمیم آخرین گام؛ `GET /v1/purchase-orders[/{id}]`
  برای خریدار و تأمین‌کننده،
  `GET /v1/internal/purchase-orders/{id}` به الگوی `GET /v1/internal/statements/{id}` contract-service (#320؛ ADR-070 § ۸): فقط
  `@AllowService('economic-service')` و بررسی فراخواننده در سرویس (هر توکن کاربر `403`)، مستأجر = سازمان امضاشده در توکن (خریدار)، پاسخ فقط از ردیف
  با هر وضعیت (`PurchaseOrderSourceFact`)، OpenAPI تولیدشده با طرح `internalToken` فقط روی `/v1/internal/` (`enrichOpenApiDocument` و `document.spec`
  به‌ازای عملیات، همان #320). `inventory-service` اینجا افزوده نمی‌شود (Q-123).
- رویدادها: `PURCHASE_ORDER_APPROVAL_ACTION`، `PURCHASE_ORDER_ISSUED` (بی مبلغ)، `QUOTATION_NOT_SELECTED`، `PURCHASE_ORDER_STANDING_CONFLICT_DETECTED`.
- آزمون: دو صدور هم‌زمان ⇒ یکی؛ برندهٔ معلق ⇒ `422`؛ supplier ناپیدا ⇒ `503`؛ audit کند هیچ قفل RFQ ای نگه نمی‌دارد و RFQ تغییرکرده میان خواندن و
  قفل ⇒ `409`؛ مرجع گام از سازمان دیگر درخواست را می‌خواند و تصمیم می‌گیرد، نقش دیگرِ همان سازمان و سازمان سوم `404`؛ درخواست‌دهنده تصویب‌کنندهٔ خودش نیست؛ هیچ رویدادی میدان مبلغ ندارد؛
  خواندن داخلی: خریدار `200`، تأمین‌کننده/بیگانه/ناموجود همان `404`، کاربر و سرویس دیگر `403`، توکن بی سازمان `403`، بی توکن `401`، توکن سرویس در
  `Authorization` ⇒ `401` (الگوی `statement-settlement-read.int-spec.ts`).

### PR 13 — رسید، کنترل کیفیت، لغو (`M`)

- `receipt`، `quality_check`؛ `POST /v1/purchase-orders/{id}/receipts`، `POST /v1/receipts/{id}/quality-check`، `POST /v1/purchase-orders/{id}/cancel`
  (فقط پیش از هر رسید، همان دروازهٔ سیاست)؛ شمارندهٔ مقدار دریافت‌شده با `CHECK` و قفل سفارش؛ جدایی ثبت‌کننده و بازرس (`PROCUREMENT_SOD_RULES`).
- رویدادها: `GOODS_RECEIVED`، `QUALITY_CHECK_RECORDED`، `PURCHASE_ORDER_CANCELLED`.
- آزمون: رسید بیش از سفارش ⇒ `422`؛ دو رسید هم‌زمان؛ کنترل کیفیت `FAIL` هیچ وضعیتی را عوض نمی‌کند؛ لغو پس از رسید ⇒ `422`.

### PR 14 — Gateway و E2E (`M`)

- جدول مسیر Gateway: چهار Prefix موجود (`demand-requests`، `aggregations`، `rfqs`، `purchase-orders`، از `76dfe7f5`) `requiresIdempotencyKey` می‌گیرند
  (امروز فقط `purchase-orders`)، و `aggregation-settings`، `purchase-order-policies`، `purchase-order-approvals` و `receipts` افزوده می‌شوند (بی هیچ
  Prefix برای `AUDITOR`، آزمون `routes.spec.ts`)؛ مهلت Gateway برای بازگشایی هم‌اندازهٔ `GATEWAY_TENDER_OPEN_TIMEOUT_MS`.
- E2E (در مالکیت `tests/e2e`): نیاز → تجمیع → RFQ → پیشنهاد → بازگشایی → ارزیابی → سفارش (با سیاست) → رسید؛ و منفی‌ها (سازمان سوم، دعوت‌نشده، تعارض
  منافع، بی سیاست).

## بیرون از COM-007 (نام‌دار، ساخته نمی‌شوند)

| چه                                                                                  | چرا                                               | مالک تصمیم             |
| ----------------------------------------------------------------------------------- | ------------------------------------------------- | ---------------------- |
| مصرف `PURCHASE_ORDER_ISSUED`/`GOODS_RECEIVED` در economic                           | Q-124 باز؛ ADR-032 موکول                          | economic + صاحب محصول  |
| `PurchaseOrderReceiptConsumer` در inventory                                         | Q-123؛ ADR-056 § ۷                                | inventory + صاحب محصول |
| قاعدهٔ اعلان دعوت تأمین‌کننده                                                       | پیکربندی notification؛ نه کد procurement          | notification           |
| قالب معیار سازمانی، روش قیمتی، چند ارزیاب                                           | ADR-067، Q-88، Q-92                               | صاحب محصول             |
| تجمیع میان سازمان‌ها، RFQ عمومی، خرید چندتأمین‌کننده‌ای                             | Q-119، Q-121، Q-122                               | صاحب محصول + کارفرما   |
| Temporal برای پنجره و مهلت                                                          | ADR-070 § ۱۱؛ D-055                               | معماری (ADR جدا)       |
| برداشتن `procurement-service` از `@AllowService` economic (تراکنش‌ها، `wallets/me`) | بی‌مصرف از 2026-08-29 و با PR 1 زنده؛ ADR-070 § ۷ | economic               |
| صفحه‌های `/procurement/*` در `apps/web`                                             | `EXP-004`، پس از PR 14                            | Frontend               |
