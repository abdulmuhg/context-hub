#!/usr/bin/env bash
# Check, fetch and restore context-hub backups made by backup.sh.
#
#   restore.sh check <file.sqlite.gz>      prove a backup can be restored; changes nothing
#   restore.sh fetch [primary|secondary]   download the newest off-site copy and check it
#   restore.sh restore <file.sqlite.gz>    put a backup back into the hub (asks first)
#
# `check` and `fetch` are safe to run any time, also from cron as a restore drill.
# `restore` stops the hub, saves the database it is replacing, writes the backup
# into the volume and starts the hub again. Add --yes to skip its question.
#
# Settings, all optional: STACK_DIR (default: this script's folder), COMPOSE_FILE
# (default ${STACK_DIR}/docker-compose.yml), BACKUP_DIR (default
# ${STACK_DIR}/backups), SERVICE (default context-hub). Off-site settings come
# from ${STACK_DIR}/.env.backup, the same file backup.sh reads.
set -euo pipefail

usage() {
  sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'
}

STACK_DIR="${STACK_DIR:-$(cd "$(dirname "$0")" && pwd)}"
if [ -f "${STACK_DIR}/.env.backup" ]; then
  set -a
  # shellcheck disable=SC1091
  . "${STACK_DIR}/.env.backup"
  set +a
fi
COMPOSE_FILE="${COMPOSE_FILE:-${STACK_DIR}/docker-compose.yml}"
BACKUP_DIR="${BACKUP_DIR:-${STACK_DIR}/backups}"
SERVICE="${SERVICE:-context-hub}"
COMPOSE=(docker compose -f "${COMPOSE_FILE}")
# Where the hub keeps its database inside the container (DATABASE_PATH).
DB_IN_CONTAINER="${DB_IN_CONTAINER:-/data/hub.sqlite}"

WORK="$(mktemp -d)"
trap 'rm -rf "${WORK}"' EXIT

die() {
  echo "FATAL: $*" >&2
  exit 1
}

# Unpacks a backup to ${WORK}/hub.sqlite and opens it with the hub's own
# check-backup in a throwaway container: integrity check, schema, core tables.
# The live database is never opened.
check_file() {
  local file="$1"
  [ -s "${file}" ] || die "${file} is missing or empty"
  gzip -t "${file}" 2>/dev/null || die "${file} is not a valid gzip file"
  gunzip -c "${file}" > "${WORK}/hub.sqlite"
  [ "$(head -c 15 "${WORK}/hub.sqlite")" = "SQLite format 3" ] || die "${file} does not hold a SQLite database"
  chmod 644 "${WORK}/hub.sqlite"
  chmod 755 "${WORK}"
  "${COMPOSE[@]}" run --rm --no-deps -T \
    -e DATABASE_PATH=/tmp/unused.sqlite \
    -v "${WORK}:/restore-check:ro" \
    --entrypoint node "${SERVICE}" /app/dist/admin-bin.js check-backup /restore-check/hub.sqlite ||
    die "${file} failed the restore check"
}

# Runs the AWS CLI against one bucket. $1 is S3 (primary) or S3_SECONDARY, then
# the CLI's own arguments. ${WORK} is mounted at /work, writable.
s3() {
  local prefix="$1"
  shift
  local endpoint_var="${prefix}_ENDPOINT" key_var="${prefix}_ACCESS_KEY"
  local secret_var="${prefix}_SECRET_KEY" region_var="${prefix}_REGION"
  if [ -z "${!endpoint_var:-}" ] || [ -z "${!key_var:-}" ] || [ -z "${!secret_var:-}" ]; then
    die "${prefix}_BUCKET is set but ${endpoint_var}, ${key_var} or ${secret_var} is not"
  fi
  docker run --rm \
    --user "$(id -u):$(id -g)" \
    -e HOME=/tmp \
    -e AWS_ACCESS_KEY_ID="${!key_var}" \
    -e AWS_SECRET_ACCESS_KEY="${!secret_var}" \
    -e AWS_DEFAULT_REGION="${!region_var:-auto}" \
    -e AWS_REQUEST_CHECKSUM_CALCULATION=when_required \
    -e AWS_RESPONSE_CHECKSUM_VALIDATION=when_required \
    -v "${WORK}:/work" \
    amazon/aws-cli:latest \
    --endpoint-url "${!endpoint_var}" "$@"
}

cmd_check() {
  [ $# -eq 1 ] || die "give one backup file, for example: restore.sh check backups/context-hub-<stamp>.sqlite.gz"
  check_file "$1"
  echo "OK: $1 can be restored"
}

cmd_fetch() {
  local which="${1:-primary}" prefix
  case "${which}" in
    primary) prefix=S3 ;;
    secondary) prefix=S3_SECONDARY ;;
    *) die "fetch takes primary or secondary, not ${which}" ;;
  esac
  local bucket_var="${prefix}_BUCKET"
  [ -n "${!bucket_var:-}" ] || die "${bucket_var} is not set in ${STACK_DIR}/.env.backup"
  local bucket="${!bucket_var}"

  chmod 777 "${WORK}"
  # Names carry a UTC timestamp, so the last one in name order is the newest.
  local listing newest
  # The CLI also fails on an empty folder, so both cases get one message.
  listing="$(s3 "${prefix}" s3 ls "s3://${bucket}/context-hub/")" ||
    die "could not list s3://${bucket}/context-hub/ (check the ${prefix}_ settings, or there are no backups yet)"
  newest="$(printf '%s\n' "${listing}" | awk '{print $4}' |
    grep -E '^context-hub-[0-9]{8}T[0-9]{6}Z\.sqlite\.gz$' | sort | tail -n 1)" ||
    die "no context-hub backups found in s3://${bucket}/context-hub/"
  s3 "${prefix}" s3 cp --only-show-errors "s3://${bucket}/context-hub/${newest}" "/work/${newest}"

  mkdir -p "${BACKUP_DIR}/fetched"
  local dest="${BACKUP_DIR}/fetched/${newest}"
  mv -f "${WORK}/${newest}" "${dest}"
  echo "fetched ${newest} from the ${which} bucket"
  check_file "${dest}"
  echo "OK: ${dest} can be restored"
}

cmd_restore() {
  local yes=false file=""
  for a in "$@"; do
    case "${a}" in
      --yes) yes=true ;;
      -*) die "unknown option ${a}" ;;
      *) [ -z "${file}" ] || die "give one backup file"; file="${a}" ;;
    esac
  done
  [ -n "${file}" ] || die "give the backup file to restore, for example: restore.sh restore backups/context-hub-<stamp>.sqlite.gz"

  check_file "${file}"

  if [ "${yes}" != true ]; then
    echo "This replaces the hub's database with ${file}."
    echo "Everything written to the hub after that backup was taken is lost,"
    echo "though the current database is saved first if the hub is running."
    printf 'Type RESTORE to go on: '
    local answer=""
    read -r answer || true
    [ "${answer}" = RESTORE ] || die "nothing changed"
  fi

  mkdir -p "${BACKUP_DIR}"
  local stamp saved=""
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  if [ -n "$("${COMPOSE[@]}" ps -q --status running "${SERVICE}")" ]; then
    saved="${BACKUP_DIR}/pre-restore-context-hub-${stamp}.sqlite.gz"
    "${COMPOSE[@]}" exec -T "${SERVICE}" rm -f /tmp/pre-restore.sqlite
    "${COMPOSE[@]}" exec -T "${SERVICE}" node /app/dist/admin-bin.js backup /tmp/pre-restore.sqlite
    "${COMPOSE[@]}" exec -T "${SERVICE}" cat /tmp/pre-restore.sqlite | gzip > "${saved}"
    "${COMPOSE[@]}" exec -T "${SERVICE}" rm -f /tmp/pre-restore.sqlite
    gzip -t "${saved}" || die "could not save the current database; nothing changed"
    echo "saved the current database to ${saved}"
  else
    echo "the hub is not running, so there is no current database to save"
  fi

  "${COMPOSE[@]}" stop "${SERVICE}"
  # Written next to the database, then renamed over it, so a failed copy never
  # leaves half a database. The old WAL files belong to the old database.
  if ! "${COMPOSE[@]}" run --rm --no-deps -T --entrypoint sh "${SERVICE}" -c \
    "cat > '${DB_IN_CONTAINER}.restoring' && rm -f '${DB_IN_CONTAINER}-wal' '${DB_IN_CONTAINER}-shm' && mv -f '${DB_IN_CONTAINER}.restoring' '${DB_IN_CONTAINER}'" \
    < "${WORK}/hub.sqlite"; then
    "${COMPOSE[@]}" up -d "${SERVICE}"
    die "could not write the backup into the volume; the hub was started again on its old database"
  fi
  "${COMPOSE[@]}" up -d "${SERVICE}"

  local i
  for i in $(seq 1 30); do
    if "${COMPOSE[@]}" exec -T "${SERVICE}" node -e \
      "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then
      echo "OK: restored ${file}; the hub is up"
      return 0
    fi
    sleep 2
  done
  if [ -n "${saved}" ]; then
    die "the hub did not come up after the restore; to go back: restore.sh restore ${saved}"
  fi
  die "the hub did not come up after the restore"
}

command="${1:-}"
[ $# -gt 0 ] && shift
case "${command}" in
  check) cmd_check "$@" ;;
  fetch) cmd_fetch "$@" ;;
  restore) cmd_restore "$@" ;;
  -h | --help) usage ;;
  *) usage >&2; exit 2 ;;
esac
