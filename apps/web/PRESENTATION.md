# Provincial report access

Use the deployment configuration to name the organization in `RASTA_VIEW_ORG` and the primary
presenter in `RASTA_VIEW_SUBJECT`. Both values are required. To authorize additional presenters
for **that same organization**, set `RASTA_VIEW_ADDITIONAL_SUBJECTS` to a JSON array of exact
Keycloak subject UUIDs. Keep all identifiers outside source control.

Each request requires a matching subject, that active organization and its organization
administrator role. Both the navigation link and the report use the same check. Invalid or
absent additional configuration leaves the primary assignment alone. To remove an additional
assignment, remove its UUID from the list and reload both portal instances.
