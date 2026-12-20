# Public Rasta site

Install under /opt/rasta-public with the supplied systemd unit. Copy apps/web/src/app/fonts/vazirmatn-arabic.woff2 to font.woff2 with its OFL license. The portal serves /brand/rasta.svg.
For the iranrasta.com HTTPS virtual host, replace the corresponding locations (including the old exact /auth/callback block) with nginx.conf.example. Preserve inherited Host, X-Real-IP, forwarding headers, default portal location and issuer routes. Keep the IP host independent. These redirects intentionally name only the domain. Run the isolated routing test in a private network namespace and verify nginx configuration before reload.

A normal visit to / serves the public home, even with an existing portal cookie. /site/ remains an explicit public alias. /portal serves the authenticated dashboard. The existing /login and /auth/callback only redirect the exact default destination to /portal. Links with an explicit deeper return path retain it. Traditional Home links inside the old portal also lead to /portal. Its server actions and React server requests still reach the portal at /. None of these routing hints confer access. The portal authenticates requests as before.

Run the service with python3-jwt and python3-cryptography. Mount rasta-cms-1 as a Keycloak theme. In the rasta realm configure the public client rasta-content with standard flow only, PKCE S256, the exact HTTPS /site/callback on each served host and this login theme. Map the CONTENT_MANAGER client role to authorized editors only. The login at /admin uses its own HttpOnly cookie. Restarting the process clears these sessions. Do not expose Keycloak administration via the public proxy.

Users can share the membership code from /my-forms with an editor for direct inclusion in a custom group. Authenticated answers have a private tracking reference scoped to the current account, organization and site. Anonymous answers are never claimed by matching personal information.

Keep /varKeep /var/lib/rasta-public private. Back up the contact database using SQLite online backup. For rollback remove the locations and reload nginx before stopping the unit. Retain the data directory.

## Content and forms

The proxy must replace Host and X-Real-IP with trusted values. Writes require the exact HTTPS origin for the configured host. Contacts and form answers share a limit of five accepted submissions per client address in 15 minutes.

The validated host scopes contacts, documents, responses, summary counts and media. The documents table stores the host and content type together in kind. Responses inherit ownership from the form even after withdrawal. Existing unbound records and media stay in storage and are hidden until ownership is established. Each host displays the built-in landing text until it saves its own copy. The legacy content table remains private. Uploaded images are public by URL on that host, including images for drafts. Keep confidential RFQs and order data in the authenticated portal.

Install the distribution python3-pil package for the isolated image converter. The public media directory lives under the SQLite state directory and must be backed up with the database. Editing and response views require a separate CMS session. Form category labels are for display. Restricted forms require direct or organizational membership in a selected group or a selected role. When both filters are set both must match the same session scope. Draft forms are excluded from public reads and submissions. Each submission stores its original field definitions. The CSV button exports the current page.

Verify fresh login at /admin, guest denial of /site/summary and /site/answers, article and form preview, public rendering, submission, review, status persistence, withdrawal and logout.

## Audience service

Signed-in listings at `/site/mine` and `/site/forms` issue an opaque nonce per form. Return it unchanged with the answers to `/site/mine` or `/site/answers`. An identical retry with the same nonce returns the original receipt. The signature covers the host, person, active organization and published form including its access rules. Authorization is checked again on submission. A missing or mismatched nonce returns HTTP 409 with `STALE_FORM`. Discard the draft and reload before entering new answers. The threaded server keeps the signing key in memory, so a process restart also requires reloading open forms. Anonymous public submissions omit the nonce and create no personal receipt.

The adapter loads `session.ts`, `session-organization.ts`, `realm-roles.ts`, `organization-directory-query.ts` and `pending-registration-query.ts` from the same portal revision under `apps/web/src/server`. Its working directory must resolve TypeScript, Zod and the built `@rasta/contracts` package.

From `apps/web`, run `python3 -B -m unittest discover -s ../../infrastructure/public-site -p test_audience.py` to verify startup, directory permissions and restricted listing and submission. The test uses a private Unix socket, synthetic sealed sessions, simulated upstream responses and a temporary site database.

Create the system group rasta-audience. Install audience.cjs under /opt/rasta-public. Configure the rasta-audience unit with the portal working directory and portal environment file for this deployment. The runtime must have TypeScript and the matching session modules. Start the audience service before restarting the public unit. The socket is private to the service group. A missing or expired identity never grants a restricted form. Test through /site/ with a signed-in role after upgrades.

Give dedicated editors only the rasta-content client roles CONTENT_MANAGER and CONTENT_ONLY. Bind rasta-web to a browser flow containing the existing authentication steps as a required subflow followed by a conditional subflow that denies access to rasta-content.CONTENT_ONLY, including SSO. Install rasta-cms-directory.service and its timer on the Docker host. This supplies the group picker with active organization names and IDs without granting editors access to the portal API.
