#!/usr/bin/env bash
# Keep a second copy of context-hub's backups on your own computer.
#
# Run this on your computer, not the server. It copies the server's newest
# nightly backup over SSH, checks that it arrived intact and can be opened,
# and keeps a rolling set. The copy is pulled, so nothing on the server holds a
# key that could change or delete it, and it needs no storage account.
#
#   HUB_SSH=you@your-server deploy/pull-backup.sh
#
# Settings:
#   HUB_SSH            required: the SSH destination of the server
#   REMOTE_BACKUP_DIR  the server's backup folder (default /opt/stack/backups)
#   DEST               where copies are kept here (default ~/context-hub-backups)
#   KEEP_LATEST        newest copies always kept (default 14)
#   KEEP_MONTHS        months for which the first copy of the month is also kept (default 6)
#
# Exit 0 means DEST holds a checked copy of the server's newest backup.
set -euo pipefail
umask 077

: "${HUB_SSH:?set HUB_SSH to the server, for example HUB_SSH=ubuntu@hub.example.com}"
REMOTE_BACKUP_DIR="${REMOTE_BACKUP_DIR:-/opt/stack/backups}"
DEST="${DEST:-${HOME}/context-hub-backups}"
KEEP_LATEST="${KEEP_LATEST:-14}"
KEEP_MONTHS="${KEEP_MONTHS:-6}"
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=20 "${HUB_SSH}")
NAME_RE='^context-hub-[0-9]{8}T[0-9]{6}Z\.sqlite\.gz$'

die() {
  echo "FATAL: $*" >&2
  exit 1
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

# Opens an unpacked copy with SQLite's own integrity check, using whichever of
# sqlite3 or python3 this computer has.
integrity() {
  local db="$1" result
  if command -v sqlite3 >/dev/null 2>&1; then
    result="$(sqlite3 "${db}" 'PRAGMA integrity_check;' 2>&1)" || true
  elif command -v python3 >/dev/null 2>&1; then
    result="$(python3 -c 'import sqlite3,sys; print(sqlite3.connect(sys.argv[1]).execute("PRAGMA integrity_check").fetchone()[0])' "${db}" 2>&1)" || true
  else
    echo "integrity check: skipped (install sqlite3 or python3 for it)"
    return 0
  fi
  [ "${result}" = ok ] || die "integrity check failed: ${result}"
  echo "integrity check: ok"
}

mkdir -p "${DEST}"
chmod 700 "${DEST}"
WORK="$(mktemp -d "${DEST}/.pull.XXXXXX")"
trap 'rm -rf "${WORK}"' EXIT

# Quoted for the remote shell, which sees the folder as one word.
remote_dir="$(printf '%q' "${REMOTE_BACKUP_DIR}")"
newest="$("${SSH[@]}" "ls -1 ${remote_dir}" | grep -E "${NAME_RE}" | sort | tail -n 1)" ||
  die "found no context-hub backups in ${HUB_SSH}:${REMOTE_BACKUP_DIR}"
remote_sha="$("${SSH[@]}" "sha256sum ${remote_dir}/${newest}" | cut -d' ' -f1)"

if [ -f "${DEST}/${newest}" ] && [ "$(sha256 "${DEST}/${newest}")" = "${remote_sha}" ]; then
  echo "already have ${newest}"
else
  "${SSH[@]}" "cat ${remote_dir}/${newest}" > "${WORK}/${newest}"
  [ "$(sha256 "${WORK}/${newest}")" = "${remote_sha}" ] || die "${newest} changed on the way: checksums differ"
  gzip -t "${WORK}/${newest}" || die "${newest} is not a valid gzip file"
  gunzip -c "${WORK}/${newest}" > "${WORK}/check.sqlite"
  [ "$(head -c 15 "${WORK}/check.sqlite")" = "SQLite format 3" ] || die "${newest} does not hold a SQLite database"
  integrity "${WORK}/check.sqlite"
  mv -f "${WORK}/${newest}" "${DEST}/${newest}"
  echo "pulled ${newest} to ${DEST}"
fi

# Keeps the newest KEEP_LATEST copies, plus the first copy of each of the newest
# KEEP_MONTHS months, so damage noticed weeks later still has a good copy to go
# back to. Only names this script writes are ever deleted.
all="$(cd "${DEST}" && for f in context-hub-*.sqlite.gz; do
  if [[ "${f}" =~ ${NAME_RE} ]]; then echo "${f}"; fi
done | sort)"
keep="$(
  printf '%s\n' "${all}" | tail -n "${KEEP_LATEST}"
  printf '%s\n' "${all}" | awk '{ m = substr($0, 13, 6); if (!(m in seen)) { seen[m] = 1; print } }' | tail -n "${KEEP_MONTHS}"
)"
while IFS= read -r f; do
  [ -n "${f}" ] || continue
  if ! grep -qxF "${f}" <<< "${keep}"; then
    rm -f "${DEST}/${f}"
    echo "pruned ${f}"
  fi
done <<< "${all}"
