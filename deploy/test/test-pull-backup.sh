#!/usr/bin/env bash
# Tests deploy/pull-backup.sh offline: a stand-in `ssh` runs the remote side on
# this machine, so nothing here needs a server. Needs bash, gzip and python3.
#
#   bash deploy/test/test-pull-backup.sh
set -uo pipefail

SCRIPT="$(cd "$(dirname "$0")/.." && pwd)/pull-backup.sh"
T="$(mktemp -d)"
trap 'rm -rf "${T}"' EXIT
mkdir -p "${T}/bin" "${T}/remote"

cat > "${T}/bin/ssh" <<'EOF'
#!/usr/bin/env bash
# Runs the remote command locally. CORRUPT=1 cuts short whatever `cat` sends.
cmd="${@: -1}"
if [ "${CORRUPT:-}" = 1 ] && [[ "${cmd}" == cat* ]]; then sh -c "${cmd}" | head -c 200; exit 0; fi
exec sh -c "${cmd}"
EOF
chmod +x "${T}/bin/ssh"

# A real SQLite database in WAL mode, like the hub's backups.
python3 - "${T}/hub.sqlite" <<'EOF'
import sqlite3, sys
db = sqlite3.connect(sys.argv[1])
db.execute("PRAGMA journal_mode=WAL")
db.execute("CREATE TABLE sessions (id INTEGER PRIMARY KEY, title TEXT)")
db.executemany("INSERT INTO sessions (title) VALUES (?)", [("s%d" % i,) for i in range(500)])
db.commit()
db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
db.close()
EOF
NEWEST=context-hub-20261213T033000Z.sqlite.gz
gzip -c "${T}/hub.sqlite" > "${T}/remote/${NEWEST}"
gzip -c "${T}/hub.sqlite" > "${T}/remote/context-hub-20261212T033000Z.sqlite.gz"
echo "not ours" > "${T}/remote/n8n-20261213T031500Z.sql.gz"

fails=0
check() {
  if eval "$2"; then echo "  PASS $1"; else echo "  FAIL $1"; fails=$((fails + 1)); fi
}
run() {
  OUT="$(PATH="${T}/bin:${PATH}" HUB_SSH=test@server REMOTE_BACKUP_DIR="${T}/remote" DEST="${T}/dest" "$@" bash "${SCRIPT}" 2>&1)"
  RC=$?
}

echo "== first pull"
run env
check "exit 0" '[ "${RC}" -eq 0 ]'
check "pulled the newest backup only" '[ "$(ls "${T}/dest")" = "${NEWEST}" ]'
check "copy is byte for byte" 'cmp -s "${T}/dest/${NEWEST}" "${T}/remote/${NEWEST}"'
check "ran the integrity check" '[[ "${OUT}" == *"integrity check: ok"* ]]'
check "folder is private" '[ "$(stat -c %a "${T}/dest" 2>/dev/null || stat -f %Lp "${T}/dest")" = 700 ]'

echo "== second run"
run env
check "exit 0" '[ "${RC}" -eq 0 ]'
check "does not download again" '[[ "${OUT}" == *"already have ${NEWEST}"* ]]'

echo "== transfer cut short"
rm -f "${T}/dest/${NEWEST}"
run env CORRUPT=1
check "exit 1" '[ "${RC}" -eq 1 ]'
check "says the checksums differ" '[[ "${OUT}" == *"checksums differ"* ]]'
check "keeps no partial file" '[ -z "$(ls -A "${T}/dest")" ]'

echo "== damaged database on the server"
python3 -c "
import sys
b = bytearray(open(sys.argv[1], 'rb').read())
size = int.from_bytes(b[16:18], 'big')
b[size:] = b'\xab' * (len(b) - size)
open(sys.argv[2], 'wb').write(b)" "${T}/hub.sqlite" "${T}/damaged.sqlite"
gzip -c "${T}/damaged.sqlite" > "${T}/remote/context-hub-20261214T033000Z.sqlite.gz"
run env
check "exit 1" '[ "${RC}" -eq 1 ]'
check "says the integrity check failed" '[[ "${OUT}" == *"integrity check failed"* ]]'
check "keeps no copy of it" '[ ! -e "${T}/dest/context-hub-20261214T033000Z.sqlite.gz" ]'
rm -f "${T}/remote/context-hub-20261214T033000Z.sqlite.gz"

echo "== retention"
run env
for m in 09 10 11; do
  for d in $(seq -w 1 28); do : > "${T}/dest/context-hub-2026${m}${d}T033000Z.sqlite.gz"; done
done
echo "mine" > "${T}/dest/notes.txt"
run env KEEP_LATEST=14 KEEP_MONTHS=6
check "exit 0" '[ "${RC}" -eq 0 ]'
check "keeps the newest 14" '[ -e "${T}/dest/${NEWEST}" ] && [ -e "${T}/dest/context-hub-20261116T033000Z.sqlite.gz" ] && [ ! -e "${T}/dest/context-hub-20261115T033000Z.sqlite.gz" ]'
check "keeps the first of each month" '[ -e "${T}/dest/context-hub-20260901T033000Z.sqlite.gz" ] && [ -e "${T}/dest/context-hub-20261001T033000Z.sqlite.gz" ] && [ -e "${T}/dest/context-hub-20261101T033000Z.sqlite.gz" ]'
check "17 backups left" '[ "$(ls "${T}/dest" | grep -c "^context-hub-")" -eq 17 ]'
check "leaves other files alone" '[ -e "${T}/dest/notes.txt" ]'

echo "== settings"
OUT="$(DEST="${T}/dest" bash "${SCRIPT}" 2>&1)"; RC=$?
check "needs HUB_SSH" '[ "${RC}" -ne 0 ] && [[ "${OUT}" == *HUB_SSH* ]]'

echo "failures: ${fails}"
[ "${fails}" -eq 0 ]
