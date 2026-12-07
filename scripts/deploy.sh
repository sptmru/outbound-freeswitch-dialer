#!/usr/bin/env bash
set -Eeuo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE_FILE="${ROOT_DIR}/infra/docker/docker-compose.yml"
ENV_FILE="${ENV_FILE:-${ROOT_DIR}/.env}"
STATE_FILE="${ROOT_DIR}/logs/deployment-state.env"
# shellcheck disable=SC1091
source "${ROOT_DIR}/scripts/deployment-state.sh"
# shellcheck disable=SC1091
source "${ROOT_DIR}/scripts/host-operation-lock.sh"
source "${ROOT_DIR}/scripts/call-coordination-state.sh"
acquire_host_operation_lock "${ROOT_DIR}" "deployment"

if [[ "${DEPLOY_PULL:-false}" == "true" ]]; then
  git -C "${ROOT_DIR}" pull --ff-only
  export DEPLOY_PULL=false
  exec "${BASH_SOURCE[0]}" "$@"
fi

if [[ -e "${ENV_FILE}" ]]; then
  chmod 600 "${ENV_FILE}"
fi
ENV_FILE="${ENV_FILE}" "${ROOT_DIR}/scripts/preflight.sh"

mkdir -p "${ROOT_DIR}/logs" "${ROOT_DIR}/monitoring/generated"

new_version="$(git -C "${ROOT_DIR}" rev-parse --short=12 HEAD)"
deployment_state_load "${STATE_FILE}"
current_version="${CURRENT_VERSION}"
previous_version="${PREVIOUS_VERSION}"
current_deployed_at="${DEPLOYED_AT}"
if [[ -f "${STATE_FILE}" && "${DEPLOYMENT_STATUS}" != "stable" ]]; then
  echo "Refusing a new deploy while deployment state is ${DEPLOYMENT_STATUS}; resolve PENDING_VERSION=${PENDING_VERSION:-none} first" >&2
  exit 1
fi

compose() {
  APP_ENV_FILE="${ENV_FILE}" APP_VERSION="${new_version}" docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" "$@"
}

npm --prefix "${ROOT_DIR}" ci
if [[ "${SKIP_DEPLOY_CHECKS:-false}" != "true" ]]; then
  npm --prefix "${ROOT_DIR}" run quality
fi

# Load deployment secrets only after source/dependency/quality commands have
# completed, so npm lifecycle processes never inherit the production secret set.
set -a
source "${ENV_FILE}"
set +a

check_active_calls() {
  local active_calls
  if curl -fsS --max-time 5 "http://127.0.0.1:${API_PUBLIC_PORT:-3000}/metrics" > "${ROOT_DIR}/logs/pre-deploy-metrics.prom" 2>/dev/null; then
    active_calls="$(awk '/^outbound_dialer_active_calls / { print $2 }' "${ROOT_DIR}/logs/pre-deploy-metrics.prom")"
    [[ "${active_calls:-}" =~ ^[0-9]+([.][0-9]+)?$ ]] || { echo "Could not verify active-call metric" >&2; exit 1; }
    if awk -v value="${active_calls}" 'BEGIN { exit !(value > 0) }' \
      && [[ "${ALLOW_ACTIVE_CALL_DEPLOY:-false}" != "true" ]]; then
      echo "Refusing to deploy with ${active_calls} active call(s)" >&2
      exit 1
    fi
  elif [[ -f "${STATE_FILE}" && "${ALLOW_UNVERIFIED_ACTIVE_CALL_STATE:-false}" != "true" ]]; then
    echo "Refusing an upgrade because the current API active-call state could not be verified" >&2
    exit 1
  fi
}

check_coordination_mode() {
  if [[ -n "${current_version}" ]]; then
    local active
    active="$(call_coordination_database_mode)" || return 1
    if [[ "${active}" != f && "${active}" != t ]]; then
      echo "Could not verify the call coordination mode" >&2
      return 1
    fi
    if [[ "${active}" == t && "${CALL_COORDINATION_ENABLED:-false}" != true ]]; then
      echo "Drain and deactivate call coordination before deploying with its flag off" >&2
      return 1
    fi
    if [[ "${active}" == f && "${CALL_COORDINATION_ENABLED:-false}" == true ]]; then
      echo "Complete the call coordination cutover on the deployed release before deploying with its flag on" >&2
      return 1
    fi
  fi
  if [[ "${CALL_COORDINATION_ENABLED:-false}" == true ]]; then
    [[ -n "${current_version}" ]] || {
      echo "Deploy a feature-off release before the first call coordination activation" >&2
      return 1
    }
  fi
}

check_coordination_mode
automatic_drain=false
if [[ "${CALL_COORDINATION_ENABLED:-false}" == true ]]; then
  drain_supported="$(compose exec -T api node -p "require('node:fs').existsSync('apps/api/dist/deployment-drain-cli.js')")"
  case "${drain_supported}" in
    true) automatic_drain=true ;;
    false) echo "Current release requires the coordinated upgrade drain for this update" ;;
    *) echo "Could not verify deployment drain support in the running API" >&2; exit 1 ;;
  esac
fi

if [[ "${automatic_drain}" == false ]]; then
  check_active_calls
fi
compose pull --ignore-buildable
compose build api freeswitch pcap-capture web proxy
compose run --rm monitoring-config
ENV_FILE="${ENV_FILE}" "${ROOT_DIR}/scripts/validate-monitoring-config.sh"

deployment_drain() {
  compose run --rm -T --no-deps --pull never api node apps/api/dist/deployment-drain-cli.js "$@"
}

check_upgrade_drain() {
  if [[ "${automatic_drain}" == true ]]; then
    deployment_drain wait-drained "$1"
  elif [[ "${CALL_COORDINATION_ENABLED:-false}" == true ]]; then
    APP_ENV_FILE="${ENV_FILE}" APP_VERSION="${current_version}" docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" \
      run --rm -T --no-deps --pull never api node apps/api/dist/coordination-cutover-cli.js check-drained
  else
    check_active_calls
  fi
}

restore_admission_on_abort() {
  local status=$?
  if [[ "${runtime_replacement_started}" == false ]]; then
    if curl -fsS --max-time 5 "http://127.0.0.1:${API_PUBLIC_PORT:-3000}/health/ready" >/dev/null \
      && deployment_drain open; then
      echo "Reopened deployment admission on the current release"
    else
      echo "Could not restore admission after aborting deployment; verify the current runtime before resuming" >&2
      status=1
    fi
  else
    echo "Deployment admission requires recovery after the runtime change" >&2
  fi
  return "${status}"
}

runtime_replacement_started=false
if [[ "${automatic_drain}" == true ]]; then
  trap restore_admission_on_abort EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  echo "Pausing new calls and waiting for existing calls to finish"
  deployment_drain close
fi
check_upgrade_drain "${DEPLOY_DRAIN_TIMEOUT_SECONDS:-300}"
if [[ "${SKIP_PRE_DEPLOY_BACKUP:-false}" != "true" ]]; then
  ENV_FILE="${ENV_FILE}" APP_VERSION="${current_version:-${new_version}}" "${ROOT_DIR}/scripts/backup.sh"
fi
check_upgrade_drain 15
ENV_FILE="${ENV_FILE}" APP_VERSION="${new_version}" "${ROOT_DIR}/scripts/notify-deploy-start.sh" "${new_version}"

deployment_state_write \
  "${STATE_FILE}" \
  "pending_deploy" \
  "${current_version}" \
  "${previous_version}" \
  "${new_version}" \
  "" \
  "deploy" \
  "${current_deployed_at}"

mark_deploy_failed() {
  local exit_code=$?
  trap - ERR
  deployment_state_write \
    "${STATE_FILE}" \
    "failed_deploy" \
    "${current_version}" \
    "${previous_version}" \
    "${new_version}" \
    "${new_version}" \
    "deploy" \
    "${current_deployed_at}" || true
  echo "Deployment failed; ${STATE_FILE} records ${new_version} as an unconfirmed pending release" >&2
  exit "${exit_code}"
}
trap mark_deploy_failed ERR

runtime_replacement_started=true
compose up -d --wait postgres freeswitch
compose run --rm --no-deps api npm --workspace @outbound-dialer/api run migrate
ENV_FILE="${ENV_FILE}" "${ROOT_DIR}/scripts/configure-monitoring-db-role.sh"
if [[ "${CALL_COORDINATION_ENABLED:-false}" == true ]]; then
  compose up -d --no-deps --wait ingress-journal
fi
compose up -d --wait
# Generated monitoring files are bind-mounted, so Compose does not recreate an
# already-running Prometheus container when only their contents change.
compose exec -T prometheus wget -q -O /dev/null --post-data="" http://127.0.0.1:9090/-/reload
ENV_FILE="${ENV_FILE}" APP_VERSION="${new_version}" "${ROOT_DIR}/scripts/ensure-cert.sh"
ENV_FILE="${ENV_FILE}" "${ROOT_DIR}/scripts/install-cert-renew-cron.sh"
ENV_FILE="${ENV_FILE}" "${ROOT_DIR}/scripts/install-backup-cron.sh"
ENV_FILE="${ENV_FILE}" APP_VERSION="${new_version}" "${ROOT_DIR}/scripts/verify-runtime-services.sh"
WEB_SMOKE_URL="${WEB_SMOKE_URL:-https://${LETSENCRYPT_DOMAIN}}" "${ROOT_DIR}/scripts/smoke-web.sh"
if [[ "${automatic_drain}" == true ]]; then
  deployment_drain wait-ready
fi
compose ps

deployment_state_write \
  "${STATE_FILE}" \
  "stable" \
  "${new_version}" \
  "${current_version}" \
  "" \
  "" \
  "" \
  "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
trap - ERR
if [[ "${automatic_drain}" == true ]]; then
  if ! deployment_drain open; then
    echo "Release ${new_version} is stable but admission could not be verified open. Use bash scripts/call-coordination.sh resume-deploy." >&2
    exit 1
  fi
  trap - EXIT HUP INT TERM
fi
echo "Deployment completed for ${new_version}"
