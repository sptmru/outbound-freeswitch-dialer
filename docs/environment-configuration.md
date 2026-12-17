# Environment Configuration

## Configuration Contract

`.env.example` is the canonical inventory and safe-value template for a deployment. Copy it to a protected file, replace every placeholder, and validate it before starting containers:

```bash
cp .env.example .env
chmod 600 .env
./scripts/preflight.sh
```

The deployment scripts use repository-root `.env` unless `ENV_FILE` points to another absolute file. They source the file as shell syntax and also pass it to Docker Compose with `--env-file`, so values must be valid in both contexts. Quote values that contain spaces or shell metacharacters, as `BACKUP_CRON_SCHEDULE` does. Never commit the populated file or paste it into logs, tickets, or chat.

`scripts/deploy.sh` enforces mode `0600` on the selected `ENV_FILE` before running preflight. Running `scripts/preflight.sh` directly remains read-only and rejects broader permissions instead of changing them.

The runtime contract has three layers:

1. `scripts/preflight.sh` rejects unsafe production topology, secrets, provider, alert, backup, image, and rollback settings.
2. `infra/docker/docker-compose.yml` maps deployment values into containers and supplies operational defaults.
3. `apps/api/src/config.ts` parses API values, applies bounds/defaults, and performs an additional production-safety check.

Run the Compose-only check when editing the model or template values:

```bash
APP_ENV_FILE="$(pwd)/.env.example" docker compose --env-file .env.example \
  -f infra/docker/docker-compose.yml config --quiet
```

This proves interpolation only. Production deployment still requires `./scripts/preflight.sh` because the example intentionally contains placeholder secrets and example addresses.

## Production-Critical Groups

### Public URLs and TLS

| Variable                          | Purpose and constraint                                                                                           |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `PUBLIC_APP_URL`                  | Canonical public application URL used by the API.                                                                |
| `CORS_ORIGINS`                    | Comma-separated allowed browser origins. Include the real public origin; do not use a wildcard with credentials. |
| `LETSENCRYPT_DOMAIN`              | Primary dialer hostname. nginx serves UI/API/WSS on its certificate.                                             |
| `GRAFANA_DOMAIN`                  | Separate Grafana hostname routed by the same nginx proxy.                                                        |
| `LETSENCRYPT_EMAIL`               | ACME registration/expiry contact.                                                                                |
| `FREESWITCH_WEBRTC_PUBLIC_WS_URL` | Browser SIP endpoint, normally `wss://<LETSENCRYPT_DOMAIN>/freeswitch-ws`.                                       |

Certificate automation issues one SAN certificate covering `LETSENCRYPT_DOMAIN` and `GRAFANA_DOMAIN`. Both DNS records must resolve to the deployment host before `scripts/ensure-cert.sh` runs.

### Secrets and identities

Production preflight requires independent, non-placeholder values for:

- `POSTGRES_PASSWORD` and the separately scoped `POSTGRES_EXPORTER_PASSWORD`;
- `JWT_SECRET` and `SIP_SECRET_ENCRYPTION_KEY`;
- `FREESWITCH_ESL_PASSWORD`;
- `TURN_SHARED_SECRET`;
- `GRAFANA_ADMIN_PASSWORD`;
- `BACKUP_ENCRYPTION_PASSPHRASE`;
- `BOOTSTRAP_ADMIN_PASSWORD` when `BOOTSTRAP_ADMIN_EMAIL` is set.

Do not reuse these values. `DATABASE_URL` must contain the same application database credentials as `POSTGRES_USER`/`POSTGRES_PASSWORD`. The exporter password is applied to the dedicated `outbound_dialer_exporter` role by deployment and restore workflows; it is not the application database password.

`SIP_SECRET_WRITE_VERSION` defaults to `v1`. Moving to `v2` is a staged deployment operation, not a fresh-install toggle; follow the [two-stage encryption rollout](runbooks/deployment.md#two-stage-sip-credential-encryption-rollout).

### FreeSWITCH, SIP trunk, and browser WSS

| Variable group                                                                 | Configuration rule                                                                                    |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| `FREESWITCH_BASE_IMAGE`                                                        | Pin an immutable `@sha256` digest.                                                                    |
| `FREESWITCH_EXTERNAL_SIP_IP`, `FREESWITCH_EXTERNAL_RTP_IP`                     | Literal, matching public/Elastic IPv4 addresses for the current single-host topology.                 |
| `FREESWITCH_RTP_START_PORT`, `FREESWITCH_RTP_END_PORT`                         | Dedicated UDP media range; it must not overlap the TURN relay range.                                  |
| `FREESWITCH_INTERNAL_SIP_PORT`                                                 | Browser/internal SIP profile, default `5060`.                                                         |
| `FREESWITCH_EXTERNAL_PROFILE_SIP_PORT`, `FREESWITCH_EXTERNAL_PROFILE_TLS_PORT` | Provider-facing external profile, defaults `5080`/`5081`.                                             |
| `FREESWITCH_WEBRTC_WSS_PORT`                                                   | Host WSS listener, default `7443`; public browsers reach it through nginx.                            |
| `FREESWITCH_AGENT_OPUS_ENABLED`                                                | `true` prefers Opus on the browser agent leg; `false` keeps `PCMU,PCMA,G729`. Default `false`.        |
| `FREESWITCH_RINGBACK_TONE`                                                     | Valid TGML cadence used as the silent-early-media fallback; defaults to Australian ringback.          |
| `FREESWITCH_EARLY_MEDIA_FALLBACK_DELAY_MS`                                     | Wait before checking for inbound callee RTP and starting fallback; default `700`, range `100`-`5000`. |
| `FREESWITCH_TRUNK_JITTER_BUFFER_MSEC`                                          | Customer-leg RTP jitter buffer as `target:max:drift`; default `120:200:20`. Use `off` to disable.     |
| `FREESWITCH_WEBRTC_REWRITE_TIMESTAMPS`                                         | Regenerate continuous RTP timestamps toward the browser during bridge. Default `true`.                |
| `FREESWITCH_ESL_*`                                                             | API-to-FreeSWITCH control channel plus queue/retry/reconciliation bounds. ESL is not a public API.    |
| `SIP_TRUNK_MODE`                                                               | `registration` requires proxy, username, and password; `ip_auth` requires the proxy.                  |

nginx connects to the host-network FreeSWITCH listener using `FREESWITCH_WS_UPSTREAM_SCHEME` and `FREESWITCH_WS_UPSTREAM`. Prefer certificate verification with `FREESWITCH_WS_UPSTREAM_TLS_VERIFY=on` and the matching `FREESWITCH_WS_UPSTREAM_TLS_SERVER_NAME`. `ALLOW_UNVERIFIED_FREESWITCH_WS_UPSTREAM=true` is a recorded break-glass exception for an approved same-host/self-signed endpoint, not a general production default.

Keep `ALLOW_UNCONFIGURED_SIP_TRUNK=false` for a production dialer. Setting it to `true` acknowledges that customer calls cannot be accepted as working.

`FREESWITCH_AGENT_OPUS_ENABLED=true` changes only the `internal-webrtc` profile to `OPUS,PCMU,PCMA,G729`. The provider-facing external profile and each customer-leg originate remain pinned to `PCMU,PCMA,G729`; the per-leg pin prevents the bridged customer offer from inheriting an agent-side Opus negotiation. When the browser selects Opus and the trunk selects another codec, FreeSWITCH transcodes between the two call legs. Apply a change by recreating the FreeSWITCH service, then verify both profile codec lists and a real call's negotiated read/write codecs before comparing media quality and CPU usage.

The outbound bridge passes provider early media to the agent. After `FREESWITCH_EARLY_MEDIA_FALLBACK_DELAY_MS`, the API refreshes live RTP statistics. If `rtp_audio_in_media_packet_count` is still zero, it installs a customer-leg `api_on_answer` safety hook, starts active `uuid_broadcast` playback of `FREESWITCH_RINGBACK_TONE` toward the agent, and polls every 200 ms. The playback file timeout is capped by the remaining 45-second customer answer budget. The first inbound callee media packet stops the local tone with `uuid_break`, including when the announcement has later gaps. Answer, bridge, hangup and the answer deadline also stop the tone. FreeSWITCH applies the native customer-leg answer timeout. If the safety hook or RTP inspection fails, playback remains off.

The bridged customer leg enables the FreeSWITCH jitter buffer only when
`FREESWITCH_TRUNK_JITTER_BUFFER_MSEC` is not `off`; it remains active during the bridge, keeps
packet-loss concealment enabled, and leaves RTP autoflush disabled so burst-paced provider media can
be emitted at the negotiated packet cadence. The browser agent leg separately enables RTP timestamp
rewriting, bridge autoflush, and the configured soft timer when
`FREESWITCH_WEBRTC_REWRITE_TIMESTAMPS=true`. These controls add bounded latency in exchange for
stable playout; validate them with a real call, per-call PCAP, and `call_browser_media_stats`.

### STUN and TURN

| Variable                         | Purpose and constraint                                                                                          |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `ICE_STUN_URLS`                  | Comma-separated browser STUN URLs.                                                                              |
| `TURN_URLS`                      | Comma-separated `turn:`/`turns:` URLs returned to the browser; production values must use `LETSENCRYPT_DOMAIN`. |
| `TURN_SHARED_SECRET`             | Server-side HMAC secret used to issue short-lived credentials; never expose it as a Vite/browser variable.      |
| `TURN_RELAY_IP`                  | Address assigned to the host interface: private IPv4 on AWS/NAT, public IPv4 on a directly addressed server.    |
| `TURN_PORT`, `TURN_TLS_PORT`     | Coturn listener ports, defaults `3478` and `5349`.                                                              |
| `TURN_MIN_PORT`, `TURN_MAX_PORT` | Dedicated relay range, default `49152-49252`; it must not overlap FreeSWITCH RTP.                               |
| `COTURN_IMAGE`                   | Immutable `@sha256` image reference required by preflight.                                                      |

Use [AWS NAT, firewall, STUN, and TURN](runbooks/aws-networking.md) for address selection, firewall rules, DNS, and live verification.

### Monitoring and alerting

`GRAFANA_ADMIN_USER`, `GRAFANA_ADMIN_PASSWORD`, and the retention settings configure Grafana, Prometheus, Loki, and Alertmanager. At least one of the generic webhook, Slack Incoming Webhook, or Telegram destinations should route alerts off the host. Slack requires both `ALERTMANAGER_SLACK_WEBHOOK_URL` and `ALERTMANAGER_SLACK_CHANNEL`; its webhook URL must use HTTPS. `ALLOW_NO_ALERT_RECEIVER=true` is an explicit production risk acceptance.

`METRICS_REFRESH_INTERVAL_SECONDS` controls the bounded background refresh of database- and FreeSWITCH-backed metric snapshots (15 seconds by default). Prometheus scrapes serialize the latest completed snapshot and current PostgreSQL pool counters; they do not start new database or ESL work per request.

The private ingress journal status poll runs independently every five seconds
when `FREESWITCH_INGRESS_ENABLED=true`. The inbound SQL freshness budget is
twice the configured refresh interval plus 15 seconds. See
[Inbound Observability and Recovery](runbooks/inbound-observability.md) for
activation prerequisites and alert thresholds.

Monitoring is part of the main Compose deployment. `scripts/deploy.sh` renders `monitoring/generated/prometheus.yml` and `monitoring/generated/alertmanager/alertmanager.yml`, validates all monitoring configs with the pinned runtime images, then starts the stack. Do not edit generated files directly.

`LOKI_RETENTION_PERIOD` controls how long accepted logs remain queryable; it is separate from Loki's ingestion-age guard. Loki accepts entries up to 168 hours old, while Alloy drops entries older than 167 hours before batching them. The one-hour margin prevents an old Docker entry replayed after an Alloy restart from making Loki reject fresh entries in the same batch. Alloy exposes these intentional drops through `loki_process_dropped_lines_total` with the reason `outside_loki_ingestion_window`.

For upgrades, `scripts/deploy.sh` also submits a `DeploymentStarting` warning to the already-running Alertmanager immediately before it records the pending release and changes runtime services. The message announces up to five minutes of expected downtime and uses the configured webhook, Slack, or Telegram receiver independently of GitHub Actions. A first install has no existing Alertmanager and skips this notification.

Set `COMPOSE_PROJECT_NAME` when deploying under a non-default project name. Alloy maps it to `MONITORING_COMPOSE_PROJECT` and uses it to avoid collecting logs from unrelated Compose projects on the host.

### Fail2ban trusted proxy path

`FAIL2BAN_IGNORE_IPS` must contain `127.0.0.1/8`, `::1`, and the exact CIDR of the deployment's Compose default network. nginx proxies browser WSS registrations to the host-network FreeSWITCH listener, so FreeSWITCH sees the proxy container address rather than the browser address. Without this exemption, failed browser SIP authentication can make the SIP scanner jail ban nginx with `iptables-allports` and turn `/freeswitch-ws` into a `502` for every agent.

Find the current subnet before deployment:

```bash
docker network inspect "${COMPOSE_PROJECT_NAME:-docker}_default" \
  --format '{{(index .IPAM.Config 0).Subnet}}'
```

Trust only that deployment subnet; do not use `0.0.0.0/0`, `::/0`, or all private IPv4 ranges. Recreating the fail2ban service applies the rendered jail configuration, but an already installed ban still requires an explicit operator `unbanip` after the trusted path is verified.

### Backups, retention, and media

| Variable group                                                          | Purpose                                                                                                                        |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `BACKUP_*`                                                              | Encrypted backup destination, retention, quiescing, and cron schedule. Production normally requires `BACKUP_S3_URI`.           |
| `CALL_LOG_RETENTION_DAYS`, `CALL_RECORDING_RETENTION_DAYS`              | Database call/event and recording retention windows.                                                                           |
| `RETENTION_ENABLED`, `RETENTION_RUN_INTERVAL_SECONDS`                   | API retention scheduler control.                                                                                               |
| `VOICEMAIL_UPLOAD_MAX_BYTES`, `PROXY_MAX_REQUEST_BODY_SIZE`             | Voicemail upload limit and nginx request limit.                                                                                |
| `AUDIO_TRANSCRIPTION_PROVIDER`                                          | Provider for [audio transcription](audio-transcription.md). Accepts `groq` (default) or `openai`.                              |
| `GROQ_API_KEY`, `OPENAI_API_KEY`                                        | API-only secrets for audio transcription. Set the key for the selected provider.                                               |
| `PCAP_CAPTURE_ENABLED`, `PCAP_CAPTURE_INTERFACE`, `PCAP_RETENTION_DAYS` | Per-call SIP/RTP capture with terminal SIP/media isolation. Leave disabled unless approved; captures contain customer traffic. |
| `MEDIA_TICKET_TTL_SECONDS`, `MEDIA_TICKET_MAX_LIFETIME_SECONDS`         | Short-lived scoped browser access to recordings/captures.                                                                      |

### CSV and export bounds

`CSV_UPLOAD_MAX_BYTES` (5 MiB by default) and `CSV_IMPORT_MAX_ROWS` (25,000 by default) bound campaign-contact and suppression CSV imports before database work begins. Independent hard structural ceilings reject more than 128 columns, 2,000,000 cells, or 65,536 characters in one cell, plus duplicate/blank headers and rows wider than their header. Campaign-contact imports still require mapped `name` and `phone` values and preserve every additional source column in the existing contact/import JSON fields; suppression imports retain their existing `phone`/`reason` contract. These resource ceilings do not introduce a field-name whitelist. Valid rows and failure/audit records are written in sorted 1,000-row chunks to bound JSON parameters. Transaction-scoped advisory locks are acquired for normalized phone numbers in one deterministic order before unique-key writes, preventing reverse-order concurrent imports from deadlocking. `CALL_HISTORY_EXPORT_MAX_ROWS` remains a hard administrative row ceiling. The API emits accepted exports incrementally, anchors pagination to the newest row seen at request start, and never holds a database transaction or pool connection open for a slow download. Because the export deliberately avoids a long MVCC snapshot, concurrent updates/deletes may be reflected between chunks, but it never emits more rows than the initial bounded result count.

`ALLOW_LOCAL_ONLY_BACKUPS=true` and `ALLOW_NON_QUIESCED_BACKUP=true` are risk acknowledgements, not evidence of an accepted recovery design. Follow the [backup and restore runbook](runbooks/backup-restore.md).

## Admin Runtime Overrides

The Settings UI stores a bounded allowlist of product-policy overrides under `admin.runtime_settings` in PostgreSQL. The corresponding `.env` values remain defaults for a new database and fallback values when no override has been saved. The runtime-managed set is:

- `DEFAULT_PHONE_COUNTRY_CODE`, `CONTACT_MAX_ATTEMPTS`, `CONTACT_RETRY_DELAY_SECONDS`, and `CALL_HISTORY_EXPORT_MAX_ROWS`;
- `CALL_LOG_RETENTION_DAYS`, `CALL_RECORDING_RETENTION_DAYS`, `PCAP_RETENTION_DAYS`, and `RETENTION_ENABLED`;
- `PCAP_CAPTURE_ENABLED` and `SIP_TRUNK_CALLER_ID`;
- `ALERTMANAGER_REPEAT_INTERVAL` plus enablement of already configured webhook/Slack/Telegram receivers.

Alert receiver URLs/tokens remain deployment-managed secrets and are never returned by the settings API. Runtime alert changes atomically replace `monitoring/generated/alertmanager/alertmanager.yml` through the API's dedicated directory bind mount and use Alertmanager's lifecycle reload endpoint. The settings response reports whether that asynchronous runtime apply is pending, applied, failed, or not configured; saving the policy and applying it to Alertmanager are deliberately distinct states. Direct edits to generated files remain unsupported.

## Build-Time, Runtime, and Operator-Only Values

- `VITE_API_BASE_URL` and `VITE_SIP_DIAGNOSTICS` are baked into the web image during `docker compose build`; changing them requires rebuilding `web`.
- API, FreeSWITCH, Coturn, proxy, monitoring, and retention values are runtime container settings; `scripts/deploy.sh` recreates services as needed. The explicit admin override allowlist above is the exception and applies through the API.
- `APP_VERSION` is set by deploy/rollback scripts from the Git SHA and should not be maintained in `.env`.
- `ENV_FILE`, `DEPLOY_PULL`, `DEPLOY_NODE_VERSION`, `SKIP_DEPLOY_CHECKS`, `SKIP_PRE_DEPLOY_BACKUP`, and the `ALLOW_*` release overrides are operator controls. Pass them only for the documented procedure; do not normalize them into an ordinary production `.env`.
- `DEPLOY_DRAIN_TIMEOUT_SECONDS` sets the coordinated deployment's initial drain deadline. It defaults to 300 seconds and accepts integers from 1 through 1800.
- `HTTP_PORT`, `HTTPS_PORT`, `API_PUBLIC_PORT`, and `WEB_PUBLIC_PORT` are host publications. The public path should use nginx on 80/443; restrict direct API/web ports at the host/network layer until they are removed from the deployment shape.

## Change Checklist

When adding or changing an environment value:

1. update `.env.example` with a safe placeholder/default and a concise comment;
2. update `apps/api/src/config.ts` if the API consumes it, including validation bounds;
3. map it in `infra/docker/docker-compose.yml` for the consuming service;
4. add a preflight assertion when a wrong value can make production unsafe;
5. update this guide or the relevant runbook when operator behavior changes;
6. run `npm run quality`, the Compose interpolation check, and `git diff --check`.

## Versioned inbound FreeSWITCH configuration

D02 adds an opt-in configuration publisher and physical ingress guards; it does not enable product inbound. See [inbound-freeswitch-configuration.md](inbound-freeswitch-configuration.md) for the canonical variable table, shared-volume paths, desired/applied/error state, last-good recovery, and D03/I04/I05 activation boundaries. `.env.example` contains every new variable; Compose passes publisher policy to API and startup guards to FS. All replicas must share the same policy and generated-config volume.

### Durable ingress (D03)

`CALL_COORDINATION_ENABLED=false` keeps the I05 runtime in legacy mode.
`CALL_EXECUTOR_DATABASE_URL` supplies the bounded executor login on the API
database when coordination is active. Initialize and drain this mode through
the [I05 deployment procedure](runbooks/deployment.md#inbound-monitoring-and-staged-rollout).

`FREESWITCH_INGRESS_ENABLED=false` keeps FS-local capture/import off. Setting it
true alone does not admit, answer or enqueue calls. The [D04 coordinator](inbound-queue-admission.md)
requires an explicitly supplied native C03 executor; I05 owns bootstrap/activation.
`FREESWITCH_INGRESS_SOCKET` defaults to
`/var/lib/outbound-dialer/ingress/agent.sock`; API and the independent journal must
share this mounted private socket. `FREESWITCH_INGRESS_JOURNAL_SLOTS` defaults to
128 and accepts 1–128. Keep the `ingress_journal` volume across restarts; never
remove unresolved evidence to make space. Capture binds loopback port 18093 only;
there are no new host-published ports. Node 22.13+ and a compatible journal/API
filesystem identity are required. See [protocol, retention, alarms and loss
boundaries](inbound-durable-ingress.md). Actual deployment remains separately authorized.

## MaxoTel Hosted PBX

`MAXOTEL_ENABLED` defaults to `false`. Enabling it requires coordinated call
control, a working ESL listener, `PCAP_CAPTURE_ENABLED=false`, the provider's
`MAXOTEL_SIP_PROXY` and concrete comma-separated `MAXOTEL_TRUSTED_CIDRS`
without spaces. FreeSWITCH and the API check the network source and the exact
gateway Contact in the Request-URI. The existing `SIP_TRUNK_*` stack still
controls outbound calls.

| Mode                                    | Extension source                                          | Behavior                                                                                                                                                              |
| --------------------------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MAXOTEL_PROVISIONING=legacy` (default) | `MAXOTEL_AGENT_EXTENSIONS` and `MAXOTEL_CREDENTIALS_FILE` | Read-only administration and existing `gw+maxotel-<extension>` Contacts. Each mapping uses `extension:agents.id`.                                                     |
| `MAXOTEL_PROVISIONING=managed`          | PostgreSQL                                                | Administrative lifecycle and a Contact scoped to each registration version. Requires `SIP_SECRET_ENCRYPTION_KEY`. An empty database starts without any registrations. |

The legacy file is an absolute path outside the repository, with mode
`0600` and one `extension|SIP username|SIP password` row per extension.
The default mount source is `/dev/null` when no file is needed. The
read-only mount lets the API's explicit importer validate and encrypt the
legacy credentials. The managed worker takes settings from PostgreSQL
after the cutover. See the [extension management runbook](runbooks/maxotel-extension-management.md)
for import, rollout, rollback and backup requirements.

Compose mounts a private tmpfs gateway directory read-write into the API
and read-only into FreeSWITCH. The separate private FreeSWITCH XML tmpfs
contains the preprocessed switch configuration. Keep XML and SIP
registration signaling out of diagnostics and artifact collection.

Set `MAXOTEL_DID_HEADER`, `MAXOTEL_QUEUE_HEADER`, or
`MAXOTEL_CALL_ID_HEADER` only after confirming the corresponding provider
generated `X-*` header on the authorized test route. The DID value must be in
E.164 format. The call ID must be stable across attempts for the same provider
call and distinct for different calls across all mapped extensions and retained
history. Confirm the PBX overwrites any caller-supplied value. Leave the field
blank for unverified routes. Configuring the call ID enables cross-extension
Accept arbitration, withdrawal on confirmed bridge, and repeat suppression.
A wrong or reused ID can reject unrelated calls. Without this ID each new SIP
dialog is independent and only an exact cancellation can withdraw another
ringing leg on behalf of the PBX. See the [Ring All checks](runbooks/maxotel-hosted-pbx-pilot.md#ring-all-withdrawal).

Check the mappings in **Inbound routing → Check MaxoTel registrations** or
`GET /api/admin/maxotel/extensions`. Follow the
[MaxoTel pilot](maxotel-hosted-pbx-pilot.md) for provider verification and rollback.
