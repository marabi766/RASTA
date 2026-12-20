# Public Rasta site

Install under /opt/rasta-public with the supplied systemd unit. Copy apps/web/src/app/fonts/vazirmatn-arabic.woff2 to font.woff2 with its OFL license. The portal serves /brand/rasta.svg.
Add the example locations inside the HTTPS virtual host, substituting port 3201 for 3200 on the IP host. Inherit Host, X-Real-IP and HTTPS headers. Verify nginx configuration before reload.

Session visitors keep the dashboard at / and can visit /site/ explicitly. /site/manage checks SYSTEM_ADMIN via the local portal on each request. Verify the rendered heading contract again after upgrading /platform.

Keep /var/lib/rasta-public private. Back up the contact database using SQLite online backup. For rollback remove the locations and reload nginx before stopping the unit. Retain the data directory.

## Content and forms

Install the distribution python3-pil package for the isolated image converter. The public media directory lives under the SQLite state directory and must be backed up with the database. The site uses the existing Keycloak session and checks SYSTEM_ADMIN for all editing and response views. The form group is a public audience label. Only publish forms intended for public submissions. Draft forms are excluded from public reads and submissions. Each submission stores its original field definitions. The CSV button exports the current page.

Verify fresh login at /site/manage, guest denial of /site/summary and /site/answers, article and form preview, public rendering, submission, review, status persistence, withdrawal and logout.
