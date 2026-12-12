#!/usr/bin/env bash
# Automatic takeover (ADR 0033) on real servers, over the internet: hard reboots and network cuts
# instead of the dev stack's frozen containers. Three servers: the control plane's (which also runs
# the standby), the database's, and a witness. The servers' addresses and the dashboard's come from
# the environment, never from this file.
#
#   PANEL=https://servera.example.com OWNER_EMAIL=... OWNER_PASSWORD_FILE=... \
#   HOSTS="cp-node=203.0.113.1 db-node=203.0.113.2 witness=203.0.113.3" \
#   PRIMARY=db-node STANDBY=cp-node WITNESS=witness scripts/takeover-real-test.sh
#
# Node names are the dashboard's; every host is reached as root over SSH.
#
#   1. on: the register reaches "sync"; the commit latency over the WAN is measured
#   2. the witness reboots: nothing happens
#   3. the standby's server is cut off (it runs the control plane too): the database commits alone,
#      the register answers without the control plane, back in sync once healed
#   4. the database's server is hard-rebooted (no sync, like a power cut): the standby takes over,
#      every acknowledged commit is there, the old server does not start its database again
#   5. a second database on the same server, its standby on the control plane's: the database's
#      server is cut off but keeps running: it stops its database, the standby takes over
#   6. the agent of a primary restarts: no takeover
set -euo pipefail

: "${PANEL:?}" "${TOKEN_FILE:-${OWNER_PASSWORD_FILE:?set TOKEN_FILE, or OWNER_EMAIL and OWNER_PASSWORD_FILE}}" "${HOSTS:?}" "${PRIMARY:?}" "${STANDBY:?}" "${WITNESS:?}"
cd "$(dirname "$0")/.."
# shellcheck source=scripts/lib/real-cluster.sh
. scripts/lib/real-cluster.sh
WORK=$(mktemp -d)
# shellcheck disable=SC2034 # used by scripts/lib/real-cluster.sh
JAR=$WORK/jar
CREATED=() # "id|name"
CUT=()     # hosts with a cut to heal
cleanup() {
  local h
  for h in "${CUT[@]:-}"; do [ -n "$h" ] && heal "$h" || true; done
  # The setup keeps the standby's server from taking a database for a moment: give it back.
  [ -n "${NS:-}" ] && api PATCH "/nodes/$NS" '{"schedulable":true}' >/dev/null 2>&1 || true
  if [ "${SERVERA_KEEP_TEST_PROJECTS:-0}" != 1 ]; then
    local p
    for p in "${CREATED[@]:-}"; do
      [ -n "$p" ] || continue
      # api, not curl: it signs in with the token when there is one.
      api DELETE "/projects/${p%%|*}" "{\"confirmName\":\"${p#*|}\",\"skipFinalBackup\":true}" >/dev/null || true
    done
  fi
  [ -f "$WORK/acked.txt" ] && cp "$WORK/acked.txt" "${TMPDIR:-/tmp}/takeover-real-acked-$$.txt"
  rm -rf "$WORK"
}
trap cleanup EXIT
trap 'printf "\033[31m✖ stopped at line %s: %s\033[0m\n" "$LINENO" "$BASH_COMMAND" >&2' ERR


login
for n in "$PRIMARY" "$STANDBY" "$WITNESS"; do [ "$(online "$n")" = True ] || fail "$n is not online"; done
NP=$(node_id "$PRIMARY"); NS=$(node_id "$STANDBY"); NW=$(node_id "$WITNESS")
[ "$(nodes | json "[n['schedulable'] for n in d if n['id']=='$NW'][0]")" = False ] || fail "the witness takes work"

step "Setup: Postgres on $PRIMARY, its standby on $STANDBY, a writer on both"
api PATCH "/nodes/$NS" '{"schedulable":false}' >/dev/null
NAME="real takeover $(date +%H%M%S)"
P=$(api POST /projects "{\"name\":\"$NAME\"}")
PID=$(echo "$P" | json 'd["project"]["id"]'); ENV=$(echo "$P" | json 'd["environment"]["id"]')
CREATED+=("$PID|$NAME")
PG=$(api POST "/projects/$PID/services" '{"template":"postgres","name":"postgres","deploy":true}' | json 'd["id"]')
D1=$(wait_active "$PG")
api PATCH "/nodes/$NS" '{"schedulable":true}' >/dev/null
[ "$(node_of "$PG")" = "$NP" ] || fail "Postgres is not on $PRIMARY"
for _ in $(seq 1 30); do q "$PG" "select 1" >/dev/null 2>&1 && break; sleep 2; done
qw "$PG" "create table acks (id text primary key, at timestamptz default now())"
SB=$(api POST "/services/$PG/standby?environment=$ENV" "{\"nodeId\":\"$NS\"}" | json 'd["standby"]["id"]')
wait_active "$SB" >/dev/null
# (The config is edited by a file: bash 3 cannot parse a here-document inside a command substitution.)
cat > "$WORK/writer.py" <<'PY'
import json, sys
cfg = json.load(sys.stdin)
cfg["deploy"]["startCommand"] = (
    'i=0; while :; do i=$((i+1)); id="$(hostname)-$i"; '
    'if psql "$DATABASE_URL?connect_timeout=3&keepalives_idle=5&keepalives_interval=2&keepalives_count=3" -qAtc "insert into acks (id) values (\'$id\')" >/dev/null 2>&1; '
    'then echo "ok $id"; else echo "fail $id"; fi; sleep 0.1; done')
cfg["deploy"]["replicas"] = 2
print(json.dumps(cfg))
PY
WRITER=$(api POST "/projects/$PID/services" '{"name":"writer","source":{"type":"image","image":"postgres:18-alpine","autoDeploy":false},"variables":{"DATABASE_URL":"${{postgres.DATABASE_URL}}"}}' | json 'd["id"]')
api GET "/services/$WRITER/config?environment=$ENV" | python3 "$WORK/writer.py" > "$WORK/writer.json"
api PUT "/services/$WRITER/config?environment=$ENV" "$(cat "$WORK/writer.json")" >/dev/null
api POST "/services/$WRITER/deployments?environment=$ENV" >/dev/null
wait_active "$WRITER" >/dev/null
for _ in $(seq 1 30); do [ "$(acked | grep -c .)" -ge 20 ] && break; sleep 2; done
[ "$(acked | grep -c .)" -ge 20 ] || fail "the writer does not write: $(writer_logs | tail -3)"
ok "database on $PRIMARY, standby on $STANDBY, the writer writing"

step "1. On: \"sync\", and what a commit costs over the WAN"
api POST "/services/$PG/standby/takeover?environment=$ENV" '{"automatic":true}' >/dev/null
wait_mode "$PG" sync 180
LAT=$(on "$PRIMARY" "c=\$(docker ps -q --filter label=dev.servera.service=$PG | head -1); docker exec \$c sh -c 'psql -U postgres -d app -qAt -c \"\\\\timing on\" -c \"insert into acks (id) values (gen_random_uuid()::text)\" 2>&1 | sed -n \"s/^Time: \\([0-9.]*\\) ms.*/\\1/p\"'")
ok "in sync at epoch $(tk "$PG" '["epoch"]'); a commit took ${LAT} ms (it waits for the standby across the WAN)"

step "2. The witness reboots: nothing happens"
hard_reboot "$WITNESS"
sleep 40
[ "$(tk "$PG" '["epoch"]')" = 1 ] || fail "a takeover when the witness rebooted"
wait_ssh "$WITNESS"
for _ in $(seq 1 60); do [ "$(online "$WITNESS")" = True ] && break; sleep 3; done
wait_mode "$PG" sync 120
writes_again 30
ok "no takeover; the witness is back"

step "3. The standby's server (and the control plane's) is cut off: the database commits alone"
cut "$STANDBY"
T0=$(date +%s)
# The control plane is cut off too: the writer on the database's server tells.
for _ in $(seq 1 30); do
  n=$(on "$PRIMARY" "for c in \$(docker ps -q --filter label=dev.servera.service=$WRITER); do docker logs --since 5s \$c 2>&1; done | grep -c '^ok' || true")
  [ "${n:-0}" -gt 0 ] && [ $(( $(date +%s) - T0 )) -ge 15 ] && break
  sleep 3
done
[ "${n:-0}" -gt 0 ] || fail "the database did not commit alone with its standby and the control plane cut off"
TA=$(( $(date +%s) - T0 ))
heal "$STANDBY"; CUT=()
for _ in $(seq 1 60); do [ "$(online "$PRIMARY")" = True ] && [ "$(online "$WITNESS")" = True ] && break; sleep 3; done
[ "$(tk "$PG" '["epoch"]')" = 1 ] || fail "a takeover while the standby's server was cut off"
wait_mode "$PG" sync 180
ok "committing alone ${TA}s after the cut, without the control plane; back in sync once healed"

step "4. Power cut on the database's server, out for 90 s: the standby takes over"
power_cut "$PRIMARY" 90
T0=$(date +%s)
for _ in $(seq 1 60); do [ "$(tk "$PG" '["epoch"]' 2>/dev/null || true)" = 2 ] && break; sleep 3; done
[ "$(tk "$PG" '["epoch"]')" = 2 ] || fail "no takeover: $(standby "$PG" | json 'd["takeover"]')"
wait_active "$PG" "$D1" >/dev/null
TT=$(( $(date +%s) - T0 ))
[ "$(node_of "$PG")" = "$NS" ] || fail "the database does not run on $STANDBY"
writes_again 120
TW=$(( $(date +%s) - T0 ))
wait_ssh "$PRIMARY"
for _ in $(seq 1 60); do [ "$(online "$PRIMARY")" = True ] && break; sleep 3; done
sleep 20
[ -z "$(on "$PRIMARY" "docker ps -q --filter label=dev.servera.service=$PG")" ] || fail "$PRIMARY started its old database"
N=$(check_acked "$PG")
ok "taken over ${TT}s after the power cut, writing again after ${TW}s; $PRIMARY kept its old database stopped; all $N acknowledged commits there"

step "5. A second database on $PRIMARY; its server is cut off but keeps running"
api PATCH "/nodes/$NS" '{"schedulable":false}' >/dev/null
PG2=$(api POST "/projects/$PID/services" '{"template":"postgres","name":"orders","deploy":true}' | json 'd["id"]')
D2=$(wait_active "$PG2")
api PATCH "/nodes/$NS" '{"schedulable":true}' >/dev/null
[ "$(node_of "$PG2")" = "$NP" ] || fail "orders is not on $PRIMARY"
for _ in $(seq 1 30); do q "$PG2" "select 1" >/dev/null 2>&1 && break; sleep 2; done
qw "$PG2" "create table t (id int primary key)"
SB2=$(api POST "/services/$PG2/standby?environment=$ENV" "{\"nodeId\":\"$NS\"}" | json 'd["standby"]["id"]')
wait_active "$SB2" >/dev/null
api POST "/services/$PG2/standby/takeover?environment=$ENV" '{"automatic":true}' >/dev/null
wait_mode "$PG2" sync 180
for i in $(seq 1 50); do qw "$PG2" "insert into t values ($i)"; done
cut "$PRIMARY"
T0=$(date +%s)
for _ in $(seq 1 40); do
  [ -z "$(on "$PRIMARY" "docker ps -q --filter label=dev.servera.service=$PG2")" ] && break
  sleep 2
done
[ -z "$(on "$PRIMARY" "docker ps -q --filter label=dev.servera.service=$PG2")" ] || fail "cut off, $PRIMARY kept orders running"
TF=$(( $(date +%s) - T0 ))
for _ in $(seq 1 60); do [ "$(tk "$PG2" '["epoch"]' 2>/dev/null || true)" = 2 ] && break; sleep 3; done
[ "$(tk "$PG2" '["epoch"]')" = 2 ] || fail "no takeover of orders"
wait_active "$PG2" "$D2" >/dev/null
[ "$(q "$PG2" "select count(*) from t")" = 50 ] || fail "orders lost rows"
heal "$PRIMARY"; CUT=()
sleep 30
[ -z "$(on "$PRIMARY" "docker ps -q --filter label=dev.servera.service=$PG2")" ] || fail "$PRIMARY started orders again"
ok "$PRIMARY stopped orders ${TF}s after it was cut off; taken over, all 50 rows there; it stays stopped once healed"

step "6. The agent of a primary restarts: no takeover"
on "$STANDBY" "docker restart servera-agent" >/dev/null
sleep 40
login
[ "$(tk "$PG" '["epoch"]')" = 2 ] || fail "a takeover after an agent restart"
writes_again 30
ok "no takeover"

printf '\n\033[1;32mAutomatic takeover works on real servers.\033[0m\n'
