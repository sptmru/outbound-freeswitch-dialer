#!/usr/bin/env bash
set -euo pipefail
# Disposable product-entrypoint FS + PostgreSQL. Never reads .env or app DB.
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="safarov/freeswitch@sha256:b31c743f4c911a19687c61e3214968f2a24f93f9d3d667cc26284192e158ffc6"
PG_IMAGE="postgres@sha256:18cfe3ef5e6815560c98237d6216d1e5119702fb0f3894c8785dd58b8bbe5d73"
NODE_BIN="$(command -v node)"
mode=()
rtp_end=20040
probe=scripts/e02-acceptance-probe.mjs
maxotel_args=()
timeout_seconds=600
pg_memory=256m
sustained=false
wal_dir=""
wal_parent="${I03_PG_WAL_PARENT:-}"
case "${1:-}" in
  "") ;;
  --maxotel|--maxotel-managed)
    probe=scripts/maxotel-pilot-probe.mjs
    rtp_end=20080
    ;;
  --i03-load|--i03-soak|--i03-mixed)
    mode=("$@")
    if [[ "$1" == --i03-soak ]]; then
      sustained=true
      case "${2:-}" in
        check|history) timeout_seconds=150 ;;
        normal) timeout_seconds=780 ;;
        soak) timeout_seconds=1980 ;;
        *) echo "Unknown I03 soak profile" >&2; exit 2 ;;
      esac
      rtp_end=20160
      pg_memory=512m
    fi
    unset H01_RECOVERY H01_MATRIX_ONLY H02_RECORDINGS G01_TRANSFERS G02_TRANSFERS G04_SUPERVISION
    if [[ "$1" == --i03-mixed ]]; then
      "${FFPROBE_PATH:-ffprobe}" -version >/dev/null
      rtp_end=20160
      export H02_RECORDINGS=1
    fi
    ;;
  *) echo "Unknown E02 fixture mode" >&2; exit 2 ;;
esac
if [[ -n "$wal_parent" ]]; then
  if [[ "$sustained" != true ]]; then
    echo 'I03_PG_WAL_PARENT requires an I03 sustained profile' >&2
    exit 2
  fi
  wal_parent="$(realpath -e -- "$wal_parent")"
  if [[ ! -d "$wal_parent" || "$wal_parent" == *,* ]]; then
    echo 'I03_PG_WAL_PARENT must be an existing directory without commas' >&2
    exit 2
  fi
  case "$(stat -f -c %T -- "$wal_parent")" in
    tmpfs|ramfs) echo 'I03_PG_WAL_PARENT must be on disk-backed storage' >&2; exit 2 ;;
  esac
fi
RUN_DIR="$(mktemp -d /tmp/outbound-e02.XXXXXXXX)"
maxotel_secrets=""
maxotel_runtime=""
maxotel_volume=""
restart_worker=""
if [[ "$probe" == scripts/maxotel-pilot-probe.mjs ]]; then
  maxotel_secrets="$(mktemp /tmp/outbound-maxotel-credentials.XXXXXXXX)"
  {
    printf '101|pilot-extension-a|%s\n' "$(openssl rand -hex 18)"
    printf '102|pilot-extension-b|%s\n' "$(openssl rand -hex 18)"
    printf '103|pilot-extension-unmapped|%s\n' "$(openssl rand -hex 18)"
  } > "$maxotel_secrets"
  maxotel_args=(
    --tmpfs /run/freeswitch-xml:rw,mode=0700,nosuid,nodev,noexec,size=16m
    --mount "type=bind,src=$maxotel_secrets,dst=/run/maxotel-extensions,readonly"
    -e MAXOTEL_ENABLED=true -e MAXOTEL_CREDENTIALS_FILE=/run/maxotel-extensions
    -e MAXOTEL_SIP_PROXY=127.0.0.2:5071 -e MAXOTEL_TRUSTED_CIDRS=127.0.0.2/32
    -e FREESWITCH_AGENT_OPUS_ENABLED=true
  )
  if [[ "${1:-}" == --maxotel-managed ]]; then
    maxotel_runtime="/run/maxotel-gateways"
    maxotel_volume="outbound-maxotel-$(basename "$RUN_DIR")"
    maxotel_args+=(
      --mount "type=volume,src=$maxotel_volume,dst=$maxotel_runtime,readonly"
      -e MAXOTEL_PROVISIONING=managed -e MAXOTEL_GATEWAY_DIR="$maxotel_runtime"
    )
  fi
fi
FS_CONTAINER="outbound-e02-fs-$(basename "$RUN_DIR")"
PG_CONTAINER="outbound-e02-pg-$(basename "$RUN_DIR")"
NET_CONTAINER="outbound-e02-net-$(basename "$RUN_DIR")"
cleanup() {
  result=$?
  trap - EXIT
  if [[ -n "$restart_worker" ]]; then kill "$restart_worker" 2>/dev/null || true; fi
  if [[ -f "$RUN_DIR/journal-agent.pid" ]]; then
    read -r JOURNAL_PID < "$RUN_DIR/journal-agent.pid" || true
    if [[ "$JOURNAL_PID" =~ ^[0-9]+$ ]] && [[ -r "/proc/$JOURNAL_PID/environ" ]] && \
      tr '\0' '\n' < "/proc/$JOURNAL_PID/environ" | grep -Fxq "FREESWITCH_INGRESS_SOCKET=$RUN_DIR/agent.sock"; then
      kill -CONT "$JOURNAL_PID" 2>/dev/null || true
      kill -TERM "$JOURNAL_PID" 2>/dev/null || true
    fi
  fi
  if [[ "$sustained" == true ]]; then
    docker exec "$PG_CONTAINER" psql -X -U postgres -d e02 -c 'select * from pg_stat_wal' \
      > "$RUN_DIR/pg-wal-final.txt" 2>&1 || true
  fi
  if [[ -z "$maxotel_secrets" ]]; then
    docker logs "$FS_CONTAINER" > "$RUN_DIR/freeswitch-container.log" 2>&1 || true
  fi
  docker logs "$PG_CONTAINER" > "$RUN_DIR/postgres.log" 2>&1 || true
  if [[ -n "$wal_dir" ]]; then
    if docker rm -fv "$PG_CONTAINER" >> "$RUN_DIR/container-cleanup.txt" 2>&1 ||
      { existing_pg="$(docker ps -a --filter "name=^/${PG_CONTAINER}$" --format '{{.Names}}')" && [[ -z "$existing_pg" ]]; }; then
      if ! rm -rf -- "$wal_dir" >> "$RUN_DIR/container-cleanup.txt" 2>&1; then result=1; fi
    else
      echo "WAL directory retained at $wal_dir" >> "$RUN_DIR/container-cleanup.txt"
      result=1
    fi
    if ! docker rm -fv "$FS_CONTAINER" "$NET_CONTAINER" >> "$RUN_DIR/container-cleanup.txt" 2>&1; then result=1; fi
  elif ! docker rm -fv "$FS_CONTAINER" "$PG_CONTAINER" "$NET_CONTAINER" > "$RUN_DIR/container-cleanup.txt" 2>&1; then
    result=1
  fi
  if [[ -n "$maxotel_secrets" ]]; then
    rm -f -- "$maxotel_secrets"
    rm -rf -- "$RUN_DIR/conf" "$RUN_DIR/db" "$RUN_DIR/log" "$RUN_DIR/generated/directory" "$RUN_DIR/generated/dialplan"
  fi
  if [[ -n "$maxotel_volume" ]]; then docker volume rm "$maxotel_volume" > /dev/null || result=1; fi
  echo "E02 artifacts: $RUN_DIR"
  exit "$result"
}
trap cleanup EXIT
if [[ -n "$maxotel_volume" ]]; then
  docker volume create --driver local --opt type=tmpfs --opt device=tmpfs \
    --opt o=size=4m,mode=0700,nosuid,noexec,nodev "$maxotel_volume" > /dev/null
fi
cd "$ROOT_DIR"
if (( ${#mode[@]} )); then
  sha256sum scripts/i03-sip-rtp.mjs scripts/inbound-load-measurements.mjs \
    scripts/i03-sip-soak.mjs scripts/i03-soak-worker.mjs scripts/i03-sip-mixed.mjs \
    scripts/a06-budgets.mjs tests/fixtures/inbound/load-desk.mjs > "$RUN_DIR/i03-source-sha256.txt"
fi
"$NODE_BIN" -e 'if (Number(process.versions.node.split(".")[0]) < 22) process.exit(1)'
npm --workspace @outbound-dialer/shared run build
node node_modules/typescript/bin/tsc -p apps/api/tsconfig.test.json
if [[ -n "$maxotel_secrets" ]]; then
  npm --workspace @outbound-dialer/web run build
  sha256sum scripts/maxotel-pilot-probe.mjs apps/api/src/maxotel-*.ts \
    infra/freeswitch/templates/dialplan/maxotel-ingress.xml.tpl \
    infra/freeswitch/templates/sip_profiles/external/render-maxotel-legacy.awk \
    apps/web/dist/assets/* > "$RUN_DIR/maxotel-build-sha256.txt"
fi
mkdir "$RUN_DIR/socket"
chmod 777 "$RUN_DIR/socket"
git rev-parse HEAD > "$RUN_DIR/base-revision.txt"
sha256sum apps/api/src/call-recording*.ts apps/api/src/dashboard/campaign-recording-export.ts scripts/h02-recording-probe.mjs apps/api/src/command-recovery*.ts apps/api/src/recovery-cleanup.ts apps/api/src/lifecycle-recovery-runtime.ts scripts/h01-*.mjs apps/api/src/inbound-recovery*.ts apps/api/src/recovery-persistence-fence*.ts scripts/h01-quiescent-recovery.mjs apps/api/src/transfer-connection*.ts apps/api/src/supervisor-coordination*.ts scripts/g04-supervisor-handover.mjs scripts/g02-transfer-execution.mjs apps/api/src/transfer-offers.ts apps/api/src/call-offer-expiry.ts scripts/g01-transfer-continuity.mjs apps/api/src/service-invite*.ts apps/api/src/esl.ts apps/api/src/freeswitch/*.ts infra/freeswitch/entrypoint.sh infra/freeswitch/templates/inbound/* apps/api/src/ingress-*.ts apps/api/src/inbound-ingress*.ts apps/api/src/inbound-queue*.ts apps/api/src/esl-events.ts apps/api/src/call-cleanup.ts infra/freeswitch/templates/dialplan/inbound-wait.xml.tpl \
  apps/api/db/migrations/*.sql apps/api/src/call-executor.ts apps/api/src/call-admission.ts apps/api/src/call-capacity.ts apps/api/src/dashboard/recordings.ts apps/api/src/inbound-acceptance*.ts apps/api/src/inbound-connection.ts scripts/e02-acceptance-probe.mjs scripts/a02-ingress-probe.mjs scripts/a05-media.mjs tests/fixtures/inbound/cleanup.mjs tests/fixtures/inbound/supervisor.mjs "$0" > "$RUN_DIR/source-sha256.txt"
if [[ "${I05_RUNTIME:-0}" == 1 ]]; then
  sha256sum apps/api/src/{call-coordination-runtime,coordination-cutover,coordinated-outbound-execution,esl-events,server}.ts \
    apps/api/src/dashboard/{desk-coordination,responders,routes}.ts \
    scripts/{call-coordination,call-coordination-state,deploy,rollback}.sh >> "$RUN_DIR/source-sha256.txt"
fi
docker image inspect "$IMAGE" "$PG_IMAGE" --format '{{.Id}} {{json .RepoDigests}}' > "$RUN_DIR/images.txt"
docker run -d --name "$NET_CONTAINER" --network none --memory 32m --pids-limit 8 \
  --cap-drop ALL --entrypoint sleep "$IMAGE" 3600 > "$RUN_DIR/net-id.txt"
pg_storage=(--tmpfs /var/lib/postgresql/data:rw,size=128m,mode=0700)
if [[ "${H01_RECOVERY:-0}" == 1 || "${1:-}" == --i03-soak ]]; then
  # H01 deliberately stops/restarts PostgreSQL. Docker clears tmpfs on stop;
  # use the image's disposable anonymous data volume and remove it in cleanup.
  pg_storage=()
  echo volume > "$RUN_DIR/storage.txt"
else
  echo tmpfs > "$RUN_DIR/storage.txt"
fi
pg_settings=()
if [[ "$sustained" == true ]]; then
  pg_settings=(-c fsync=on -c synchronous_commit=on -c track_wal_io_timing=on)
fi
if [[ -n "$wal_parent" ]]; then
  wal_dir="$(mktemp -d -- "$wal_parent/outbound-i03-wal.XXXXXXXX")"
  pg_storage+=(--mount "type=bind,src=$wal_dir,dst=/test-wal" -e POSTGRES_INITDB_WALDIR=/test-wal)
  echo volume-with-wal-bind > "$RUN_DIR/storage.txt"
fi
docker run -d --name "$PG_CONTAINER" --network "container:$NET_CONTAINER" --memory "$pg_memory" --pids-limit 128 \
  "${pg_storage[@]}" \
  --mount "type=bind,src=$RUN_DIR/socket,dst=/db-socket" \
  -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=e02 "$PG_IMAGE" \
  -c unix_socket_directories=/var/run/postgresql,/db-socket -c listen_addresses= "${pg_settings[@]}" > "$RUN_DIR/pg-id.txt"
for ((i=0;i<100;i++)); do
  if docker exec "$PG_CONTAINER" sh -c 'test "$(cat /proc/1/comm)" = postgres && pg_isready -h /db-socket -U postgres -d e02' >/dev/null 2>&1; then break; fi
  sleep 0.1
done
if [[ "$sustained" == true ]]; then
  data_dir="$(docker inspect "$PG_CONTAINER" --format '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Source}}{{end}}{{end}}')"
  {
    printf 'PGDATA '; findmnt -fn -T "$data_dir" -o SOURCE,FSTYPE,MAJ:MIN
    printf 'WAL '; findmnt -fn -T "${wal_dir:-$data_dir}" -o SOURCE,FSTYPE,MAJ:MIN
    docker exec "$PG_CONTAINER" sh -c 'readlink -f "$PGDATA/pg_wal"'
    docker exec "$PG_CONTAINER" psql -X -U postgres -d e02 -c 'show fsync; show synchronous_commit; show wal_sync_method; show track_wal_io_timing;'
  } > "$RUN_DIR/pg-storage.txt"
fi
docker run -d --name "$FS_CONTAINER" --network "container:$NET_CONTAINER" --memory 768m --pids-limit 256 \
  --security-opt no-new-privileges --cap-drop ALL \
  --mount "type=bind,src=$RUN_DIR,dst=/a02" --mount "type=bind,src=$RUN_DIR,dst=$RUN_DIR" --mount "type=bind,src=$ROOT_DIR/infra/freeswitch,dst=/repo,readonly" \
  "${maxotel_args[@]}" \
  -e TEMPLATE_DIR=/repo/templates -e FREESWITCH_CONFIG_DIR=/a02/conf \
  -e FREESWITCH_GENERATED_CONFIG_DIR=/a02/generated -e FREESWITCH_LOG_DIR=/a02/log -e FREESWITCH_DB_DIR=/a02/db \
  -e FREESWITCH_ESL_PASSWORD=a02-disposable-only -e FREESWITCH_ESL_ACL=loopback.auto \
  -e FREESWITCH_DOMAIN=a04.invalid -e FREESWITCH_RTP_START_PORT=20000 -e FREESWITCH_RTP_END_PORT="$rtp_end" \
  -e FREESWITCH_EXTERNAL_SIP_IP=127.0.0.1 -e FREESWITCH_EXTERNAL_RTP_IP=127.0.0.1 \
  -e FREESWITCH_INTERNAL_SIP_PORT=5080 -e FREESWITCH_EXTERNAL_PROFILE_SIP_PORT=5090 \
  -e FREESWITCH_EXTERNAL_PROFILE_TLS_PORT=5091 -e FREESWITCH_WEBRTC_WSS_PORT=7443 \
  -e FREESWITCH_INGRESS_ENABLED=true -e FREESWITCH_INBOUND_CONFIG_ENABLED=true -e SIP_TRUNK_MODE=ip_auth \
  --entrypoint sh "$IMAGE" -c 'if [ ! -d /a02/conf ]; then cp -a /usr/share/freeswitch/conf/vanilla /a02/conf; fi; exec sh /repo/entrypoint.sh' > "$RUN_DIR/fs-id.txt"
docker inspect "$FS_CONTAINER" "$PG_CONTAINER" "$NET_CONTAINER" --format '{{.Name}} {{json .HostConfig.NetworkMode}} {{json .HostConfig.PortBindings}}' > "$RUN_DIR/isolation.txt"
if [[ -n "$maxotel_runtime" ]]; then
  (
    while [[ ! -f "$RUN_DIR/restart-switch" ]]; do sleep 0.1; done
    docker restart "$FS_CONTAINER" > "$RUN_DIR/switch-restart.txt"
    touch "$RUN_DIR/switch-restarted"
  ) &
  restart_worker="$!"
fi
PID="$(docker inspect "$NET_CONTAINER" --format '{{.State.Pid}}')"
if [[ -n "$maxotel_secrets" ]] && { [[ -n "$maxotel_volume" || "${MAXOTEL_BROWSER_DOCKER:-0}" == 1 ]] || ! nsenter --net="/proc/$PID/ns/net" true 2>/dev/null; }; then
  PLAYWRIGHT_IMAGE="mcr.microsoft.com/playwright@sha256:5b8f294aff9041b7191c34a4bab3ac270157a28774d4b0660e9743297b697e48"
  docker image inspect "$PLAYWRIGHT_IMAGE" --format '{{.Id}} {{json .RepoDigests}}' >> "$RUN_DIR/images.txt"
  browser_runtime=()
  if [[ -n "$maxotel_volume" ]]; then browser_runtime+=(--mount "type=volume,src=$maxotel_volume,dst=$maxotel_runtime"); fi
  timeout "$timeout_seconds" docker run --rm --init --cap-drop ALL --shm-size 256m \
    --network "container:$NET_CONTAINER" -w "$ROOT_DIR" \
    --mount "type=bind,src=$ROOT_DIR,dst=$ROOT_DIR,readonly" \
    --mount "type=bind,src=$RUN_DIR,dst=$RUN_DIR" \
    --mount "type=bind,src=$maxotel_secrets,dst=$maxotel_secrets,readonly" \
    "${browser_runtime[@]}" -e MAXOTEL_GATEWAY_DIR="$maxotel_runtime" \
    -e MAXOTEL_TEST_CREDENTIALS="$maxotel_secrets" --entrypoint node \
    "$PLAYWRIGHT_IMAGE" "$probe" "$RUN_DIR"
else
  MAXOTEL_TEST_CREDENTIALS="$maxotel_secrets" MAXOTEL_GATEWAY_DIR="$maxotel_runtime" E02_PG_CONTAINER="$PG_CONTAINER" E02_FS_CONTAINER="$FS_CONTAINER" \
    timeout "$timeout_seconds" nsenter --net="/proc/$PID/ns/net" "$NODE_BIN" "$probe" "$RUN_DIR" "${mode[@]}"
fi
