# Deploy, migrate and roll back MaxoTel extension management

This runbook is for the deployment owner. Administrators manage extensions in the [Dialler](../maxotel-extension-administration.md) after activation.

## Prepare a fresh installation

1. Provision the coordinated calling runtime and activate it following the [deployment runbook](deployment.md). Confirm the provider account supports FreeSWITCH registering dedicated Hosted PBX extensions. Obtain the SIP proxy and concrete provider source CIDRs through the approved provider onboarding process.
2. Keep the existing outbound trunk configuration. Set `MAXOTEL_ENABLED=true`, `MAXOTEL_PROVISIONING=managed`, `MAXOTEL_SIP_PROXY` and `MAXOTEL_TRUSTED_CIDRS`. Use a strong `SIP_SECRET_ENCRYPTION_KEY` and `PCAP_CAPTURE_ENABLED=false`. Keep unverified metadata headers blank. Leave `MAXOTEL_AGENT_EXTENSIONS` empty and `MAXOTEL_CREDENTIALS_FILE=/dev/null` for a fresh installation. [Environment configuration](../environment-configuration.md#maxotel-hosted-pbx)
3. Deploy through the existing image and Compose workflow. Verify readiness, native routes and an ordinary outbound call. The MaxoTel section starts empty and FreeSWITCH has no MaxoTel gateways until an administrator adds one.
4. Add one dedicated test extension through the UI. Require **Applied** and **Registered** before adding it to a MaxoTel test queue. Complete the [pilot acceptance](maxotel-hosted-pbx-pilot.md#run-acceptance) before expanding the route.

Deployments with `MAXOTEL_ENABLED=false` start with MaxoTel ingress disabled. The database retains any prior managed settings. Setting `MAXOTEL_PROVISIONING=legacy` selects file-backed registrations and read-only administration.

## Migrate staging extensions 802 and 804

1. On `stg.dialer.simdoar.net`, work in `/opt/outbound-dialer` under the normal deployment owner and change window. Record the running SHA and the previous image tags. Verify **Check MaxoTel registrations** for 802 and 804 and record the corresponding active agents. The legacy mapping must use `agents.id`.
2. Preserve the current `.env` and `/etc/outbound-dialer/maxotel-extensions` in the approved private configuration store. Take and verify the standard encrypted backup. Keep the queue `testqueuestaging` (20255), DID, Ring All strategy and voicemail configuration as the acceptance baseline. Record the fallback destination.
3. If the running release predates the MaxoTel deployment gate, run `bash scripts/call-coordination.sh pause` before the first deployment window so new MaxoTel offers cannot race the drain. Deploy the new release with `MAXOTEL_ENABLED=true` and `MAXOTEL_PROVISIONING=legacy`. Migration `055_maxotel_extensions.sql` installs the managed tables. Verify both legacy registrations. Resume any separate operator pause if the cutover will happen in a later window.
4. Import the private file and existing mappings inside the running API container. Import validates file permissions, one-to-one mappings, active agents and the full credentials inventory before committing. It prints counts and never prints credentials.

   ```bash
   APP_ENV_FILE="$PWD/.env" docker compose --env-file .env -f infra/docker/docker-compose.yml \
     exec -T api node apps/api/dist/maxotel-import-cli.js
   ```

   Expect `{"imported":2,"alreadyImported":0}`. Running the same command again returns `{"imported":0,"alreadyImported":2}`. Stop on any other result. Resolve the file, account or mapping error while legacy mode is still serving traffic. Import never overwrites managed changes.

5. Arrange a short cutover window. Enable the approved MaxoTel fallback for the window if the route carries traffic. Use the deployment drain and wait for open work to finish. For a release without the MaxoTel deployment gate, also pause new starts with `bash scripts/call-coordination.sh pause` before draining. Update `.env` to `MAXOTEL_PROVISIONING=managed`. Keep the private legacy configuration available for rollback. Use the normal release deployment to recreate API and FreeSWITCH under the new mode. Keep both services on the same mode and use one switch for the extensions. [Deployment runbook](deployment.md)
6. In the Dialler, verify that 802 and 804 show their original agents, **Applied** and **Registered**. Verify that each account has one current Contact. A stale Contact can persist until the provider acknowledges deregistration or the registration expires. Resolve contact behavior before routing the test DID back to the queue.
7. With separate Agent Desk sessions, verify Caller ID, manual Accept, decoded audio in both directions, hangup at both ends, Ignore, Pause, early CANCEL, Ring All pickup withdrawal and mailbox fallback. Check both channels and durable cleanup, and repeat outbound and native inbound acceptance. Leave `MAXOTEL_CALL_ID_HEADER` blank on the known route unless the provider establishes a trusted shared value.
8. After acceptance, clear `MAXOTEL_AGENT_EXTENSIONS` and set `MAXOTEL_CREDENTIALS_FILE=/dev/null` for a later ordinary deployment. The managed database is already authoritative. Retain the protected legacy snapshot for the rollback window. Reopen any separate operator pause after the route is verified.

Both software rollout and the one-time mode switch require the normal deployment window. Day-to-day operations on individual extensions use the UI and reconcile live.

## Promote to production

1. Record staging evidence for the exact release and imported extensions. Include a new extension provisioned by an administrator, observed registration, an active call during a change to another extension, and the recovery drill.
2. Verify a restorable production backup, the independent SIP key, provider CIDRs, plan restrictions, capacity and the configured fallback. Agree on the test route, acceptance window and rollback owner.
3. Deploy first in the existing mode. Import if the installation already has legacy mappings. Activate managed mode after the drain and confirm the initial cohort's registrations before enabling the pilot route.
4. Verify the same signaling, media and terminal outcomes on the authorized production test route. Increase the cohort after the pilot passes. Keep monitoring scope limited to status, outcome and sanitized signaling metadata.

## Roll back

1. Arrange provider-side fallback for the affected route. Stop new operations and let accepted calls finish. Use the existing drain procedure. Preserve the database and verified backup.
2. For a provisioning rollback on the same release, decide which legacy mappings are safe to activate. Compare them against current agent assignments, enablement and provider credential changes. Regenerated managed assignments and rotated passwords are absent from legacy configuration. Never re-enable an agent the customer disabled or restore an invalid provider password. When a safe legacy route is unavailable, keep MaxoTel disabled and use the provider fallback during recovery.
3. Restore the verified private legacy mappings and credentials through the normal protected configuration process and set `MAXOTEL_PROVISIONING=legacy`. Set `MAXOTEL_ENABLED` to match the verified route. Apply the mode change to API and FreeSWITCH together through the normal drained deployment. Confirm one Contact per intended extension and verify Agent Desk, outbound, native inbound and fallback before reopening traffic.
4. For a binary rollback, use the [application rollback runbook](deployment.md#application-rollback) and its coordinated-call constraints. The repository rollback script requires coordinated calling to be drained and deactivated. The MaxoTel integration also requires coordination, so this path uses `MAXOTEL_ENABLED=false` with provider fallback until coordination and a validated MaxoTel route are restored. Confirm the target predates no required durable history support.
5. Keep migration 055, call history, audit and the managed settings in PostgreSQL. Re-entering managed mode uses the saved rows. The legacy import marker prevents automatic overwrites. Verify later administrative changes before reactivating them.

## Backups, keys and diagnostics

The standard PostgreSQL backup contains the encrypted passwords and extension audit. Restore it with the original `SIP_SECRET_ENCRYPTION_KEY` from the independent secret store. The dedicated gateway volume and switch's expanded XML are tmpfs and are rebuilt from PostgreSQL. Keep SIP tracing, SIP capture and PCAP off while MaxoTel is enabled. Exclude temporary gateway XML, expanded FreeSWITCH XML, REGISTER packets, Authorization headers and raw XML configuration queries from exports.

MaxoTel passwords always use `v2` AES-256-GCM via the existing encryption module. `SIP_SECRET_WRITE_VERSION` controls the separate agent and supervisor credential migration. A JWT key change does not affect the MaxoTel ciphertext. Rotating the dedicated SIP key requires a coordinated re-encryption migration for every `v2` credential and retention of the old key for older backups. Changing the environment value alone makes existing credentials unreadable. Rotating one provider SIP password is supported directly in the UI.

To verify a rollout, use the admin status response, selected SIP transaction metadata, and the targeted gateway state. The API omits raw ESL output and audit stores only operation, actor, identity and result. Keep the diagnostics tied to the exact extension, call and timestamp.
