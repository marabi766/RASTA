'use client';

import { toPersianDigits } from '@/lib/format';
import { Field, controlClassName } from '@/ui/form/Field';

// A server page can pass data to this component, but a Field render function
// must stay on the client side of the React Server Component boundary.
type SearchProps = {
  name: 'q' | 'offerQ';
  label: string;
  value: string;
  maxLength: number;
  required?: boolean;
};

export function CatalogueSearchField({ name, label, value, maxLength, required }: SearchProps) {
  return (
    <Field label={label} required={required ?? false}>
      {(control) => (
        <input
          {...control}
          key={value}
          type="search"
          dir="auto"
          name={name}
          required={required}
          maxLength={maxLength}
          defaultValue={value}
          className={controlClassName}
        />
      )}
    </Field>
  );
}

export function CatalogueLimitField({
  options,
  selected,
}: {
  options: readonly number[];
  selected: number;
}) {
  return (
    <Field label="تعداد نتایج">
      {(control) => (
        <select
          {...control}
          key={selected}
          name="limit"
          defaultValue={selected}
          className={controlClassName}
        >
          {options.map((value) => (
            <option key={value} value={value}>
              {toPersianDigits(String(value))}
            </option>
          ))}
        </select>
      )}
    </Field>
  );
}
