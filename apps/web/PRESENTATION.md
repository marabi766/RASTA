# Provincial report access

Use the deployment configuration to name the organization in `RASTA_VIEW_ORG` and the primary
presenter in `RASTA_VIEW_SUBJECT`. Both values are required. To authorize additional presenters
for **that same organization**, set `RASTA_VIEW_ADDITIONAL_SUBJECTS` to a JSON array of exact
Keycloak subject UUIDs. Keep all identifiers outside source control.

Each request requires a matching subject and the `ORGANIZATION_ADMIN` role in the configured
active organization. The `AUDITOR` role in that organization disqualifies even a configured
administrator. The portal hides the navigation entry and returns 404 for direct requests
before reading the report file. The purchase insights link also requires buyer access.

Invalid or absent additional configuration leaves the primary assignment alone. To remove an
additional assignment, remove its UUID from the list and reload both portal instances.
