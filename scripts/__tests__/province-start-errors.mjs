import assert from 'node:assert/strict';

// Pin the entire public response for both startup and --check. A correct hint
// followed by a parser error, a setting value or a stack trace must also fail.
const hints = {
  usage: 'Run node start.mjs --check with no other arguments.',
  bundle:
    'Run from the application directory. Restore package.json, selection.json and @rasta/config from the same trusted bundle.',
  profile:
    'Set RASTA_PROVINCE_PROFILE to JSON with a provinceId and a nonempty modules array. Include each module once and include dependencies (rfq requires procurement).',
  mismatch:
    'Match RASTA_PROVINCE_PROFILE to the provinceId and modules used at build time or rebuild the bundle for the intended profile.',
  disabled:
    'Service disabled by RASTA_PROVINCE_PROFILE. Run only selected services or rebuild with the required modules.',
  credentials:
    'Remove privileged, migrator or malformed PostgreSQL credentials. Use only the assigned service runtime role.',
  inherited:
    'Remove inherited database settings such as DATABASE_URL and PGDATABASE. Keep only the service-specific URL and none for web or gateway.',
  database:
    'Set DATABASE_URL_<SERVICE> to a PostgreSQL URL with runtime role rasta_<service> and path /rasta_<service>. Remove fragments and target overrides.',
  supplier:
    'Set SUPPLIER_SERVICE_URL to an HTTP(S) origin without credentials, path, query or fragment.',
  asset: 'Set ASSET_SERVICE_URL to an HTTP(S) origin without credentials, path, query or fragment.',
};

/** @param {string} stderr @param {keyof typeof hints} issue @returns {void} */
export function assertLauncherError(stderr, issue) {
  const expected = 'Invalid province runtime configuration. ' + hints[issue] + '\n';
  // Keep the captured output out of the assertion report, even on regression.
  assert.ok(Object.hasOwn(hints, issue) && stderr === expected, 'Expected launcher hint: ' + issue);
}
