# Public Rasta site

Install under /opt/rasta-public with the supplied systemd unit. Copy apps/web/src/app/fonts/vazirmatn-arabic.woff2 to font.woff2 with its OFL license. The portal serves /brand/rasta.svg.
Add the example locations inside the HTTPS virtual host, substituting port 3201 for 3200 on the IP host. Set RASTA_IP_HOST to the public IP in a systemd drop-in to enable the IP host. Inherit Host, X-Real-IP and HTTPS headers. Verify nginx configuration before reload.

Session visitors keep the dashboard at / and can visit /site/ explicitly. /site/manage checks SYSTEM_ADMIN via the local portal on each request. Verify the rendered heading contract again after upgrading /platform.

The local /platform check can spend a single-use refresh token even when access is denied. The site relays the portal's host-only rasta_session renewal or deletion on the same response, including errors. Keep the cookie filter aligned with the portal's base64url session format and Next.js cookie attributes (ADR-059). From this directory run `python3 -B -m unittest -v test_server` with Python 3.11+ to check the relay using an in-memory portal stub and temporary SQLite database.

Keep /var/lib/rasta-public private. Back up the contact database using SQLite online backup. For rollback remove the locations and reload nginx before stopping the unit. Retain the data directory.
