# Secure telemetry Release rollout

## Local and staging validation

Use the isolated source checkout. Retain the existing demo profile and embedded JS workflow, and set these additional build variables only for an authorized secure backend:

- `EXPO_PUBLIC_DRIVESENSE_PROFILE=standalone-demo`
- `EXPO_PUBLIC_DRIVESENSE_TELEMETRY=secure-release`
- `EXPO_PUBLIC_TELEMETRY_SUPABASE_URL` and `EXPO_PUBLIC_TELEMETRY_SUPABASE_PUBLISHABLE_KEY` for the secure telemetry project.

Keep the original Ask Sensi endpoint and credentials separate. Use a staging Supabase project and synthetic drivers/accounts for the first end-to-end rehearsal. Deploying the isolated staging schema, installing an IPA, and production cutover each require separate approval. No service-role key belongs in a mobile or web bundle. A normal demo build omits the new toggle.

On launch a separate telemetry sign-in is required. The client preserves the existing SQLite hold, verifies a requested driver's ownership on the secured backend, and requires the driver to opt in through Settings → Data & Privacy → Cloud Synchronization. Sign-in is in memory and the hold is restored on restart. Sign-in or ownership failure leaves the cloud paused. Disabling sync revokes the local session for subsequent requests. An already accepted request may complete on the server. Local history and recording use the same schema-v8 files and UUIDs. Cloud deletion processing stays disabled; existing queue entries are retained.

## Production migration proposal

1. Coordinate mobile, dashboard, and any Raspberry Pi or support scripts using the telemetry endpoint. Inventory published tables, views, other SECURITY DEFINER routines, alternate REST/Storage paths and credentials in the actual project. Export policy definitions, grants, and view options and take protected database and object backups. Confirm the Storage object policies work through the deployed Storage service.
2. Review and apply `../supabase/release-review/secure-telemetry-v1.sql` in staging. The script stops if it encounters unexpected telemetry table policies. Assign only independently verified account and local driver UUID pairs in the private owner registry. Leave unassigned legacy rows and objects in place and inaccessible until reviewed. A UUID, username, and Ask Sensi consent are insufficient evidence of ownership.
3. Switch the dashboard to an authenticated session and load only visible owned profiles. On account changes clear all cached data, pass the session token to Realtime, unsubscribe the previous channels and seed fresh state under the new account before reconnecting. Subscribe to INSERT/UPDATE with authorized row reads; avoid unfiltered DELETE messages. The existing publications and table/view names remain in use, and views will enforce the caller's rights. Use authorized Storage downloads from returned metadata. The current anonymous browser bootstrap will stop working at cutover. Coordinate the paired dashboard rollout with its owners.
4. Rehearse under two owners, signed-out visitors, interrupted network, revoked ownership, inactive accounts, websocket token refresh, archive offset/Storage limits, and interrupted upload acknowledgments. The PostgreSQL fixture validates row access and RPC behavior, and cannot substitute for hosted Realtime, Storage or an iPhone test.
5. After approval, stage dashboard changes and apply ownership/RLS together before permitting real-data upload. Keep all cloud deletions blocked. Recheck broad access paths after migration with anonymous and unrelated authenticated accounts. No Ask Sensi functions, quotas or policies are part of this migration.

## Conflict and rollback

Use the local UUIDs. The RPC accepts exact replay, only allows a revision update from the last acknowledgment, and compares the remote snapshot to detect external edits. Unmanaged legacy rows are accepted only when submitted values agree. Explicitly reconcile differences before granting retries. Archive objects use content-addressed paths and remain pending until metadata is accepted. After interruption, retry the same bytes and verify an already existing object's contents. Limit how many backlog rows are tried at once during staging; observe representative long drives and Storage limits before cutover.

Pause uploads before rollback and preserve the data, backup and receipts. Keep restrictive access policies active while resolving a regression. Compare any already accepted remote revisions manually. An old app package cannot undo accepted remote writes. Do not roll back to anonymous policy defaults.

## Sideloadly procedure after separate approval

Rehearse in a spare container with synthetic schema-v8 data first. Reuse the exact effective signed ID and signing team recorded in the private backup, with the same saved Sideloadly account and bundle ID override. Verify entitlement and keychain group compatibility. Do not remove the installed app. Recheck data container continuity, local profile and drive counts and the personalized baseline before authorizing an upload. Keep the verified raw archive, portable database and original IPA available. Verify both Release hardware tools, standalone BLE and safety speech, and Ask Sensi independently. No IPA build or phone update is included in this phase.
