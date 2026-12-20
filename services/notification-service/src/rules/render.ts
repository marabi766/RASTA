import { z } from 'zod';
import type { ContextData, ContextValue } from './context-sanitiser';

/**
 * Strict plain-text rendering for the in-app channel (ADR-054 § 10).
 *
 * Two rules, both deliberate:
 *
 *   1. **A missing required variable throws.** A template that silently
 *      produced "بیمه‌نامهٔ شما تا  روز دیگر منقضی می‌شود" is worse than one
 *      that fails loudly, and the failure is a `PERMANENT_FAILURE` on the
 *      delivery — never a dead-lettered event, because the event was fine and
 *      the template was wrong (ADR § 9).
 *   2. **Nothing is interpreted.** The output is plain text. Markup in a value
 *      is inert because the in-app API serves text, not HTML; it is still
 *      neutralised here so a later renderer that *does* emit HTML inherits
 *      safe strings rather than trusting its caller.
 *
 * Digits stay Latin. Persian digits are a presentation concern, and for the
 * in-app channel the presentation layer is the web app (CLAUDE.md).
 */

export class RenderError extends Error {
  constructor(
    readonly templateKey: string,
    readonly missing: readonly string[],
  ) {
    super(`Template ${templateKey} is missing required variables: ${missing.join(', ')}`);
    this.name = 'RenderError';
  }
}

export interface InAppTemplate {
  readonly key: string;
  readonly version: number;
  readonly title: string;
  readonly body: string;
  readonly requiredVariables: readonly string[];
  /** Display a recorded date in the inbox without changing the stored context. */
  readonly dateVariable?: string;
  /** Use only when an optional date was omitted from the source event. */
  readonly bodyWithoutDate?: string;
  /** Display only known labels for a closed set of context codes. */
  readonly choice?: {
    readonly variable: string;
    readonly labels: ReadonlyMap<string, string>;
    readonly labelWhenAbsent?: string;
  };
  /** A relative path template, resolved by the web app against its origin. */
  readonly actionPath?: string;
}

export interface RenderedInApp {
  readonly title: string;
  readonly body: string;
  readonly actionPath: string | null;
}

/** `{{name}}` — one token shape, no expressions, no filters. */
const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

const MAX_TITLE_LENGTH = 200;
const MAX_BODY_LENGTH = 2000;

// Producers emit UTC instants. Older contexts can carry a calendar date alone.
// Validate before converting, since Date rolls some impossible days into the next month.
export const recordedDateSchema = z.union([z.iso.datetime(), z.iso.date()]);

// One inbox rendering is shared by the recipients of an intent (ADR-054).
const inboxDate = new Intl.DateTimeFormat('fa-IR-u-ca-persian-nu-latn', {
  timeZone: 'Asia/Tehran',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function renderInApp(template: InAppTemplate, context: ContextData): RenderedInApp {
  const missing = template.requiredVariables.filter((name) => !isPresent(context[name]));
  if (missing.length > 0) {
    throw new RenderError(template.key, missing);
  }

  let display = context;
  let bodyTemplate = template.body;
  const { dateVariable } = template;
  if (dateVariable && context[dateVariable] === undefined && template.bodyWithoutDate) {
    bodyTemplate = template.bodyWithoutDate;
  } else if (dateVariable) {
    const date = recordedDateSchema.safeParse(context[dateVariable]);
    if (!date.success) throw new RenderError(template.key, [dateVariable]);
    display = { ...context, [dateVariable]: inboxDate.format(new Date(date.data)) };
  }

  if (template.choice) {
    const { variable, labels, labelWhenAbsent } = template.choice;
    const code = context[variable];
    if (code !== undefined && typeof code !== 'string')
      throw new RenderError(template.key, [variable]);
    const label = code === undefined ? labelWhenAbsent : labels.get(code);
    if (!label) throw new RenderError(template.key, [variable]);
    display = { ...display, [variable]: label };
  }

  const title = clamp(interpolate(template.title, display, template.key), MAX_TITLE_LENGTH);
  const body = clamp(interpolate(bodyTemplate, display, template.key), MAX_BODY_LENGTH);
  const actionPath = template.actionPath
    ? toRelativePath(interpolate(template.actionPath, context, template.key, encodePathSegment))
    : null;

  return { title, body, actionPath };
}

function isPresent(value: ContextValue | undefined): boolean {
  return value !== undefined && value !== null && value !== '';
}

function interpolate(
  source: string,
  context: ContextData,
  templateKey: string,
  encode: (value: string) => string = neutralise,
): string {
  return source.replace(PLACEHOLDER, (_match, name: string) => {
    const value = context[name];
    if (!isPresent(value)) {
      // Reachable only for a placeholder the template forgot to declare as
      // required — a template defect, reported as one.
      throw new RenderError(templateKey, [name]);
    }
    return encode(String(value));
  });
}

/**
 * Removes the characters that would carry meaning in a markup or header
 * context. The in-app channel never interprets them, so nothing legitimate
 * is lost; a value that needs angle brackets to be understood is not a value
 * a notification should carry.
 */
function neutralise(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[<>\x00-\x1f\x7f]/g, '');
}

/** URL-encodes one path segment (ADR § 10: URL-encode every embedded link part). */
function encodePathSegment(value: string): string {
  return encodeURIComponent(value);
}

/**
 * A rendered link is accepted only as an origin-relative path.
 *
 * The database refuses an absolute URL too (`ck_in_app_action_path_relative`);
 * refusing it here as well turns that constraint violation into a render
 * failure with a name, rather than a transaction rollback with a code.
 */
function toRelativePath(path: string): string {
  if (!path.startsWith('/') || path.startsWith('//')) {
    throw new Error(`Rendered action path is not origin-relative: ${path.slice(0, 32)}`);
  }
  return path;
}

function clamp(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}
