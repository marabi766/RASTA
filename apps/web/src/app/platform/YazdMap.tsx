import { toPersianDigits } from '@/lib/format';

// County seats, not village centroids. Coordinates rounded from the linked city articles.
// Projection x=68+112*(lon-52.7), y=24+132*(33.5-lat). Labels are offset to separate nearby seats.
// Province outline: geoBoundaries gbOpen IRN ADM1 (2017), OSM contributors / Wambacher, ODbL 1.0.
const outline =
  'M505,232 505,229 505,228 505,223 504,222 507,218 508,215 511,212 511,211 511,210 509,207 503,198 502,197 498,191 497,189 493,185 491,184 484,174 482,173 480,171 478,168 472,160 472,159 469,154 467,151 465,146 462,144 460,142 450,135 447,132 438,127 434,124 431,123 426,123 424,123 422,122 419,121 418,120 416,118 413,114 406,104 404,102 402,99 401,96 400,90 399,89 397,85 393,78 390,71 385,61 383,57 378,51 374,47 371,44 369,42 366,43 362,43 356,45 354,45 351,47 346,51 337,59 334,62 329,68 328,70 325,73 316,67 314,66 312,67 303,73 302,74 300,76 298,81 297,81 295,81 292,81 284,80 282,79 277,78 275,78 273,78 257,81 253,83 248,86 248,87 247,89 247,90 246,94 245,95 243,99 241,101 239,103 237,105 232,108 231,108 229,108 214,114 214,113 209,115 207,117 205,120 199,128 197,131 196,131 194,132 192,132 185,132 181,132 179,132 176,132 172,132 162,130 155,130 153,130 144,133 126,139 123,140 120,142 116,146 114,147 112,149 105,153 104,154 103,154 103,155 106,161 106,164 107,167 108,171 108,178 108,182 108,184 107,186 108,188 107,192 108,196 108,201 107,202 107,203 106,217 106,220 106,221 106,222 106,223 106,224 105,226 104,233 104,234 103,238 103,241 104,246 105,250 106,253 108,256 109,257 110,259 117,264 121,269 124,273 124,275 124,276 123,278 117,282 111,285 108,286 101,288 96,289 91,289 86,289 79,289 79,289 80,290 81,291 85,295 86,296 91,298 94,301 96,303 97,305 98,306 99,311 99,313 98,317 97,321 96,322 94,323 88,324 85,326 83,328 83,329 83,330 84,331 85,333 88,334 89,335 90,336 92,338 93,343 94,344 95,346 96,349 98,352 101,353 104,354 106,354 107,356 117,362 126,367 129,368 132,370 142,376 144,377 146,379 152,387 153,389 154,389 158,391 161,391 168,392 170,392 175,393 184,395 189,397 196,399 197,400 200,403 204,408 205,411 206,412 206,415 206,417 203,425 202,427 203,431 204,435 205,440 205,442 203,447 202,449 202,451 201,455 198,459 198,460 200,463 203,472 207,478 213,483 219,487 225,494 225,498 225,500 224,503 224,505 224,509 225,513 232,524 235,531 241,539 241,539 243,539 247,539 255,537 259,536 265,534 266,533 269,534 274,535 276,535 277,532 276,527 276,525 276,521 276,519 275,509 274,504 274,500 274,495 274,493 274,489 275,486 275,473 275,467 275,465 275,462 275,461 274,460 273,458 272,457 263,450 259,445 251,436 251,435 252,434 264,426 267,423 271,418 273,416 275,412 276,409 277,406 277,404 277,400 276,395 276,388 275,380 274,368 273,364 273,358 272,354 273,352 274,351 278,350 282,348 288,347 293,345 294,345 301,347 316,350 317,350 320,350 321,350 328,347 334,345 341,344 349,342 355,340 356,339 370,334 377,331 381,329 391,324 393,322 394,322 402,320 408,318 411,316 417,313 419,312 420,311 429,306 431,304 433,299 434,297 437,295 439,293 440,291 440,290 440,283 440,281 441,279 442,279 442,278 444,278 445,278 448,276 449,277 450,276 451,276 453,277 453,277 455,280 456,281 458,282 461,282 464,281 465,281 466,281 472,278 479,274 484,270 493,263 498,261 500,260 502,260 502,257 504,251 505,240 505,234 505,232Z';
const seats: [string, number, number, number, number, string][] = [
  ['اردکان', 216, 181, 157, 92, 'Ardakan'],
  ['میبد', 215, 190, 103, 145, 'Meybod'],
  ['اشکذر', 237, 222, 98, 203, 'Ashkezar'],
  ['زارچ', 240, 223, 320, 156, 'Zarach'],
  ['یزد', 252, 238, 325, 212, 'Yazd'],
  ['تفت', 237, 255, 124, 264, 'Taft,_Iran'],
  ['بافق', 371, 274, 463, 318, 'Bafq'],
  ['بهاباد', 440, 239, 505, 197, 'Bahabad'],
  ['ابرکوه', 131, 337, 111, 388, 'Abarkuh'],
  ['مهریز', 262, 277, 319, 342, 'Mehriz'],
  ['مروست', 237, 423, 345, 419, 'Marvast'],
  ['خاتم', 255, 479, 356, 499, 'Herat,_Iran'],
];

const width = 595;
const height = 575;

export function YazdMap({
  counts,
  selected,
  choose,
}: {
  counts: ReadonlyMap<string, number>;
  selected: string;
  choose: (county: string) => void;
}): React.JSX.Element {
  return (
    <figure>
      <div className="overflow-x-auto">
        <div
          role="group"
          aria-label="نقشه مراکز شهرستان‌های یزد"
          className="relative mx-auto min-w-[36rem] max-w-3xl text-accent-on-surface"
        >
          <svg aria-hidden className="w-full" viewBox={`0 0 ${width} ${height}`}>
            <path
              d={outline}
              fill="currentColor"
              fillOpacity=".1"
              stroke="currentColor"
              strokeLinejoin="round"
              strokeWidth="2"
            />
            {seats.map(([title, x, y, lx, ly]) => (
              <g key={title}>
                <line x1={x} y1={y} x2={lx} y2={ly} stroke="currentColor" />
                <circle
                  cx={x}
                  cy={y}
                  r={selected === title ? 7 : 4}
                  fill="currentColor"
                  stroke="var(--color-surface-raised)"
                />
              </g>
            ))}
          </svg>
          {seats.map(([title, , , x, y]) => (
            <button
              type="button"
              key={title}
              aria-pressed={selected === title}
              onClick={() => choose(title)}
              style={{ left: (100 * x) / width + '%', top: (100 * y) / height + '%' }}
              className="absolute -translate-x-1/2 -translate-y-1/2 rounded-lg border border-accent bg-surface-raised px-3 py-2 text-sm font-bold text-content hover:underline focus-visible:outline-2 focus-visible:outline-focus aria-pressed:bg-accent aria-pressed:text-accent-text"
            >
              {title} <span className="sr-only">تعداد دهیاری‌ها</span>{' '}
              {toPersianDigits(String(counts.get(title) ?? 0))}
            </button>
          ))}
        </div>
      </div>
      <figcaption className="text-sm text-content-muted">
        عدد کنار مرکز هر شهرستان، تعداد دهیاری‌های ثبت‌شده است. مرز استان در سال ۲۰۱۷ از{' '}
        <a
          className="underline"
          href="https://www.geoboundaries.org/api/current/gbOpen/IRN/ADM1/"
          rel="noreferrer"
          target="_blank"
        >
          geoBoundaries gbOpen IRN ADM1
        </a>
        {' · '}
        <a
          dir="ltr"
          className="underline"
          href="https://www.openstreetmap.org/copyright"
          target="_blank"
          rel="noreferrer"
        >
          © OpenStreetMap contributors / Wambacher · ODbL 1.0
        </a>
        <details>
          <summary>منابع موقعیت مراکز شهرستان‌ها</summary>
          {seats.map(([name, , , , , slug]) => (
            <a
              className="ms-2 underline"
              href={'https://en.wikipedia.org/wiki/' + slug}
              target="_blank"
              rel="noreferrer"
              key={slug}
            >
              {name}
            </a>
          ))}
        </details>
      </figcaption>
    </figure>
  );
}
