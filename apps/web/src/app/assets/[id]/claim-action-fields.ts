// Hydrated Next forms may still send React's server-rendered action reference.
// Never interpret those controls as claim data. Keep every business value,
// including duplicates, for the usual signed submission and retry checks.
export function claimActionFields(form: FormData): FormData {
  const fields = new FormData();
  for (const [name, value] of form) {
    if (typeof value === 'string' && /^\$ACTION_(?:KEY|REF_\d+|\d+:\d+)$/.test(name)) continue;
    fields.append(name, value);
  }
  return fields;
}
