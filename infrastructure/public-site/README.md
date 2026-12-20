# Public Rasta site

Install under /opt/rasta-public with the supplied systemd unit. Copy apps/web/src/app/fonts/vazirmatn-arabic.woff2 to font.woff2 with its OFL license. The portal serves /brand/rasta.svg.
Add the example locations inside the HTTPS virtual host, substituting port 3201 for 3200 on the IP host. Inherit Host, X-Real-IP and HTTPS headers. Verify nginx configuration before reload.

Session visitors keep the dashboard at / and can visit /site/ explicitly. Each management request checks SYSTEM_ADMIN through the host's local portal. Keep the workspace header and the rendered مدیریت سامانه heading in the /platform contract. The site relays host-only rasta_session renewal and expiry even when the portal denies access.

Keep /var/lib/rasta-public private. Back up the contact database using SQLite online backup. For rollback remove the locations and reload nginx before stopping the unit. Retain the data directory.

## Content and forms

The proxy must replace Host and X-Real-IP with trusted values. Writes require the exact HTTPS origin for the configured host. Contacts and form answers share a limit of five accepted submissions per client address in 15 minutes.

The validated host scopes contacts, documents, responses, summary counts and media. The documents table stores the host and content type together in kind. Responses inherit ownership from the form even after withdrawal. Existing unbound records and media stay in storage and are hidden until ownership is established. Each host displays the built-in landing text until it saves its own copy. The legacy content table remains private. Uploaded images are public by URL on that host, including images for drafts. Keep confidential RFQs and order data in the authenticated portal.

Install the distribution python3-pil package for the isolated image converter. The public media directory lives under the SQLite state directory and must be backed up with the database. The site uses the existing Keycloak session and checks SYSTEM_ADMIN for all editing and response views. Form category labels are for display. Restricted forms require active organization membership in a selected group or a selected role. When both filters are set both must match the same session scope. Draft forms are excluded from public reads and submissions. Each submission stores its original field definitions. The CSV button exports the current page.

Verify fresh login at /site/manage, guest denial of /site/summary and /site/answers, article and form preview, public rendering, submission, review, status persistence, withdrawal and logout.

## Audience service

The adapter loads `session.ts`, `session-organization.ts`, `realm-roles.ts`, `organization-directory-query.ts` and `pending-registration-query.ts` from the same portal revision under `apps/web/src/server`. Its working directory must resolve TypeScript, Zod and the built `@rasta/contracts` package.

From `apps/web`, run `python3 -B -m unittest discover -s ../../infrastructure/public-site -p test_audience.py` to verify startup, directory permissions and restricted listing and submission. The test uses a private Unix socket, synthetic sealed sessions, simulated upstream responses and a temporary site database.

Create the system group rasta-audience. Install audience.cjs under /opt/rasta-public. Configure the rasta-audience unit with the portal working directory and portal environment file for this deployment. The runtime must have TypeScript and the matching session modules. Start the audience service before restarting the public unit. The socket is private to the service group. A missing or expired identity never grants a restricted form. Test through /site/ with a signed-in role after upgrades.
