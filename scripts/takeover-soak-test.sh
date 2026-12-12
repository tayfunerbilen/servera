#!/usr/bin/env bash
# Automatic takeover (ADR 0033) under load for days, on real servers over the internet: a nemesis
# that keeps hitting the three servers at random while a writer and a load generator run, and checks
# after every fault that nothing acknowledged was lost and that only one server runs the database.
# The roadmap's "72 hours under load" and the three-node nemesis, together.
#
#   PANEL=https://servera.example.com TOKEN_FILE=... (or OWNER_EMAIL=... OWNER_PASSWORD_FILE=...) \
#   HOSTS="cp-node=203.0.113.1 db-node=203.0.113.2 witness=203.0.113.3" \
#   PRIMARY=db-node STANDBY=cp-node WITNESS=witness [DURATION=72h] [SEED=n] [LOG=file] [FAULTS=...] \
#   scripts/takeover-soak-test.sh
#
# The same three servers as scripts/takeover-real-test.sh: two that take work (they swap the
# database and its standby as it moves) and a witness. Every host is reached as root over SSH, from
# a machine that stays awake for the whole run (run it under `caffeinate -dims` on a Mac).
#
# Each round: wait until the database is protected again (a new standby on the server it left, in
# sync, automatic takeover on), then one fault, chosen at random:
#
#   power-db      the database's server loses power for 60-180 s      → taken over
#   cut-db        the database's server is cut off, still running      → it stops its database,
#                 for 45-150 s                                            taken over, stays stopped
#   blip-db       the database's server is cut off for 3-8 s           → nothing happens
#   power-standby the standby's server loses power for 60-180 s        → no takeover, back in sync
#   cut-standby   the standby's server is cut off for 30-180 s         → the database commits alone
#   reboot-witness / cut-witness (60-300 s)                            → no takeover
#
# The control plane carries a takeover out, so a database on the control plane's own server is not
# taken over when that server is lost (docs/guides/high-availability.md, "Not yet"). While the
# database runs there, power-db and cut-db check what does hold: no takeover, it stops when its
# server is cut off, it comes back with its server, and nothing acknowledged is lost. After a round
# there, the run moves it back as an operator would (automatic takeover off, the standby removed,
# Move, protected again), so takeovers keep being tested.
#   agent         an agent restarts, on any server                     → no takeover
#   control-plane the control plane restarts                           → no takeover
#
# and then the checks: every commit the writer was told succeeded since the last check is in the
# database, one server runs it, the load still runs. The first broken check stops the run and keeps
# everything as it is, for a look. Each round is a line in LOG; the end prints a summary.
set -uo pipefail

: "${PANEL:?}" "${TOKEN_FILE:-${OWNER_PASSWORD_FILE:?set TOKEN_FILE, or OWNER_EMAIL and OWNER_PASSWORD_FILE}}" "${HOSTS:?}" "${PRIMARY:?}" "${STANDBY:?}" "${WITNESS:?}"
cd "$(dirname "$0")/.." || exit 1
# shellcheck source=scripts/lib/real-cluster.sh
. scripts/lib/real-cluster.sh
WORK=$(mktemp -d)
JAR=$WORK/jar
CUT=()
DURATION=${DURATION:-72h}
SEED=${SEED:-$RANDOM}
LOG=${LOG:-$PWD/takeover-soak-$(date +%Y%m%d-%H%M).log}
RANDOM=$SEED
DATA_NODES="$PRIMARY $STANDBY"
DBN=$PRIMARY SBN=$STANDBY # where the database and its standby run now
CONTROL_PLANE=${CONTROL_PLANE:-$STANDBY} # the server the dashboard runs on
case $DURATION in *h) SECS=$((${DURATION%h} * 3600)) ;; *m) SECS=$((${DURATION%m} * 60)) ;; *) SECS=$DURATION ;; esac

cleanup() {
  local h
  for h in "${CUT[@]:-}"; do [ -n "$h" ] && heal "$h" || true; done
  rm -rf "$WORK"
}
trap cleanup EXIT
# A broken check stops the run (fail exits); the project stays for a look.
log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" | tee -a "$LOG"; }
die() { log "FAIL round $ROUND ($FAULT): $*"; fail "$*"; }
rand() { echo $(($1 + RANDOM % ($2 - $1 + 1))); }
other() { [ "$1" = "$PRIMARY" ] && echo "$STANDBY" || echo "$PRIMARY"; }
epoch() { tk "$PG" '["epoch"]' 2>/dev/null || true; }
# relogin: the session outlives most faults, not a control plane that lost power.
relogin() { for _ in $(seq 1 60); do login 2>/dev/null && return 0; sleep 5; done; die "cannot sign in to $PANEL"; }
api_up() { for _ in $(seq 1 120); do api GET /nodes >/dev/null 2>&1 && return 0; relogin; sleep 5; done; die "the control plane did not come back"; }
all_online() {
  local n up
  for _ in $(seq 1 120); do
    up=1
    for n in $PRIMARY $STANDBY $WITNESS; do [ "$(online "$n" 2>/dev/null)" = True ] || up=0; done
    [ $up = 1 ] && return 0
    sleep 5
  done
  die "not every server is online again"
}
# db_containers NODE: how many containers of the database run there.
db_containers() { on "$1" "docker ps -q --filter label=dev.servera.service=$PG | wc -l" 2>/dev/null | tr -d ' '; }
one_runs() { # exactly one server runs the database: $DBN
  local a b
  a=$(db_containers "$DBN"); b=$(db_containers "$(other "$DBN")")
  [ "$a" = 1 ] && [ "$b" = 0 ] || die "the database runs on $DBN: ${a:-?} and on $(other "$DBN"): ${b:-?}"
}

# acked_since T: the ids the writers were told were committed since T (RFC 3339), on every server.
acked_since() {
  local n
  for n in $DATA_NODES; do
    on "$n" "for c in \$(docker ps -aq --filter label=dev.servera.service=$WRITER); do docker logs --since $1 \$c 2>&1; done" 2>/dev/null || true
  done | sed -n 's/^ok //p' | sort -u
}
# check_window: every commit acknowledged since the last check is in the database. Windows overlap
# by a minute so nothing between two checks goes unchecked.
# It sets CHECKED (this window's count); call it directly, not in $(...), which would lose its state.
CHECKED_FROM=""
TOTAL_ACKED=0
CHECKED=0
check_window() {
  local now ids n have chunk
  now=$(date -u -v-60S +%FT%TZ 2>/dev/null || date -u -d '-60 sec' +%FT%TZ)
  ids=$(acked_since "$CHECKED_FROM")
  n=$(echo "$ids" | grep -c .)
  [ "$n" -gt 0 ] || die "no acknowledged commit since $CHECKED_FROM: the writer is not writing"
  for _ in $(seq 1 60); do q "$PG" "select 1" >/dev/null 2>&1 && break; sleep 3; done
  have=0
  while read -r chunk; do
    have=$((have + $(q "$PG" "select count(*) from acks where id in ($chunk)")))
  done < <(echo "$ids" | sed "s/.*/'&'/" | paste -sd, - | python3 -c "
import sys
ids = sys.stdin.read().strip().split(',')
for i in range(0, len(ids), 800): print(','.join(ids[i:i+800]))")
  if [ "$have" != "$n" ]; then
    echo "$ids" > "${LOG%.log}-acked-round-$ROUND.txt"
    die "$((n - have)) of $n commits acknowledged since $CHECKED_FROM are missing (ids in ${LOG%.log}-acked-round-$ROUND.txt)"
  fi
  TOTAL_ACKED=$((TOTAL_ACKED + n))
  CHECKED_FROM=$now
  CHECKED=$n
}
writing() { # the writer was told a commit succeeded in the last $1 seconds
  local since
  since=$(date -u -v-"$1"S +%FT%TZ 2>/dev/null || date -u -d "-$1 sec" +%FT%TZ)
  [ "$(acked_since "$since" | grep -c .)" -gt 0 ]
}
# db_commits SECONDS: the database commits on its own server within SECONDS, asked there directly:
# with its standby's server cut off it must commit alone, whichever server the writers run on.
db_commits() {
  local c
  for _ in $(seq 1 $(($1 / 3))); do
    c=$(on "$DBN" "docker ps -q --filter label=dev.servera.service=$PG | head -1" 2>/dev/null)
    [ -n "$c" ] && on "$DBN" "timeout 5 docker exec $c psql -U postgres -d app -qAtc \"insert into acks (id) values ('probe-' || gen_random_uuid())\"" >/dev/null 2>&1 && return 0
    sleep 3
  done
  die "the database on $DBN did not commit within $1 s"
}
wait_writing() { for _ in $(seq 1 $(($1 / 5))); do writing 10 && return 0; sleep 5; done; die "the writer did not write again within $1 s"; }
load_runs() { # the load generator commits
  for _ in $(seq 1 40); do [ "$(q "$PG" "select count(*) from pgbench_history where mtime > now() - interval '2 minutes'" 2>/dev/null || echo 0)" -gt 0 ] && return 0; sleep 6; done
  die "the load generator stopped"
}
disk_ok() {
  local n use
  for n in $PRIMARY $STANDBY $WITNESS; do
    use=$(on "$n" "df --output=pcent / | tail -1 | tr -dc 0-9" 2>/dev/null || echo 0)
    [ "${use:-0}" -lt 90 ] || die "$n's disk is ${use}% full"
  done
}

# protect: a standby on the server the database does not run on, in sync, automatic takeover on, and
# the data volumes earlier takeovers left behind removed.
protect() {
  local st sb
  st=$(standby "$PG")
  sb=$(echo "$st" | json 'd["standby"]["id"] if d.get("standby") else ""')
  if [ -z "$sb" ]; then
    for _ in $(seq 1 60); do [ "$(standby "$PG" | json 'd["canAdd"]')" = True ] && break; sleep 5; done
    sb=$(api POST "/services/$PG/standby?environment=$ENV" "{\"nodeId\":\"$(node_id "$SBN")\"}" | json 'd["standby"]["id"]') ||
      die "a standby could not be added on $SBN: $(standby "$PG" | json 'd.get("reason","")')"
    wait_active "$sb" >/dev/null
  fi
  [ "$(tk "$PG" '["automatic"]')" = True ] || api POST "/services/$PG/standby/takeover?environment=$ENV" '{"automatic":true}' >/dev/null
  wait_mode "$PG" sync 900
  standby "$PG" | json '"\n".join(p["node"]+" "+p["docker"] for p in d["previous"])' | while read -r node vol; do
    [ -n "$vol" ] && on "$node" "docker volume rm $vol" >/dev/null 2>&1 || true
  done
}

# rebalance: the database back off the control plane's server, as an operator would move it.
rebalance() {
  local target t0
  target=$(other "$DBN")
  t0=$(date +%s)
  api POST "/services/$PG/standby/takeover?environment=$ENV" '{"automatic":false}' >/dev/null || die "automatic takeover could not be turned off"
  api DELETE "/services/$PG/standby?environment=$ENV" >/dev/null || die "the standby could not be removed"
  # A copy over the WAN outlasts api's two minutes.
  local auth=()
  [ -n "${TOKEN_FILE:-}" ] && auth=(-H "Authorization: Bearer $(cat "$TOKEN_FILE")")
  curl -sS --fail-with-body -m 3600 -b "$JAR" -c "$JAR" ${auth[@]+"${auth[@]}"} -X POST "$PANEL/api/v1/services/$PG/move?environment=$ENV" \
    -H "Content-Type: application/json" -H "Origin: $PANEL" -d "{\"nodeId\":\"$(node_id "$target")\"}" >/dev/null || die "the database could not be moved to $target"
  wait_active "$PG" >/dev/null
  [ "$(node_of "$PG")" = "$(node_id "$target")" ] || die "the database is not on $target after the move"
  DBN=$target; SBN=$(other "$DBN")
  protect
  wait_writing 300
  one_runs
  check_window
  log "moved the database off the control plane's server to $DBN in $(($(date +%s) - t0))s; $CHECKED commits checked, $TOTAL_ACKED in all"
}
ON_CP=0 # rounds the database has spent on the control plane's server since it last moved there

# took_over SECONDS: the database moved within SECONDS of the fault; it now runs on the other server.
took_over() {
  local e0=$1 t0=$2 limit=$3 e
  for _ in $(seq 1 $((limit / 3))); do
    e=$(epoch)
    [ -n "$e" ] && [ "$e" -gt "$e0" ] && break
    sleep 3
  done
  [ -n "$e" ] && [ "$e" -gt "$e0" ] || die "no takeover within $limit s (epoch $e0 → ${e:-?})"
  TT=$(($(date +%s) - t0))
  DBN=$(other "$DBN"); SBN=$(other "$DBN")
}
no_takeover() { [ "$(epoch)" = "$1" ] || die "a takeover (epoch $1 → $(epoch))"; }

# ---- setup ----------------------------------------------------------------------------------------
relogin
for n in $PRIMARY $STANDBY $WITNESS; do [ "$(online "$n")" = True ] || fail "$n is not online"; done
NP=$(node_id "$PRIMARY"); NS=$(node_id "$STANDBY")
[ "$(nodes | json "[n['schedulable'] for n in d if n['name']=='$WITNESS'][0]")" = False ] || fail "the witness takes work"
log "start: seed $SEED, $DURATION, database on $PRIMARY, standby on $STANDBY, witness $WITNESS"
api PATCH "/nodes/$NS" '{"schedulable":false}' >/dev/null
NAME="takeover soak $(date +%m%d-%H%M)"
P=$(api POST /projects "{\"name\":\"$NAME\"}")
PID=$(echo "$P" | json 'd["project"]["id"]'); ENV=$(echo "$P" | json 'd["environment"]["id"]')
PG=$(api POST "/projects/$PID/services" '{"template":"postgres","name":"postgres","deploy":true}' | json 'd["id"]')
wait_active "$PG" >/dev/null
api PATCH "/nodes/$NS" '{"schedulable":true}' >/dev/null
[ "$(node_of "$PG")" = "$NP" ] || fail "Postgres is not on $PRIMARY"
for _ in $(seq 1 30); do q "$PG" "select 1" >/dev/null 2>&1 && break; sleep 2; done
qw "$PG" "create table acks (id text primary key, at timestamptz default now())"
# The writer: two replicas, one per server, a row every 100 ms, ids unique across restarts.
cat > "$WORK/writer.py" <<'PY'
import json, sys
cfg = json.load(sys.stdin)
cfg["deploy"]["startCommand"] = (
    'while :; do id="$(cat /proc/sys/kernel/random/uuid)"; '
    'if psql "$DATABASE_URL?connect_timeout=3&keepalives_idle=5&keepalives_interval=2&keepalives_count=3" -qAtc "insert into acks (id) values (\'$id\')" >/dev/null 2>&1; '
    'then echo "ok $id"; else echo "fail $id"; fi; sleep 0.1; done')
cfg["deploy"]["replicas"] = 2
print(json.dumps(cfg))
PY
# The load: pgbench at a steady 20 transactions a second, its tables made once.
cat > "$WORK/load.py" <<'PY'
import json, sys
cfg = json.load(sys.stdin)
cfg["deploy"]["startCommand"] = (
    'U="$DATABASE_URL?connect_timeout=3&keepalives_idle=5&keepalives_interval=2&keepalives_count=3"; '
    'until psql "$U" -qAtc "select 1 from pgbench_branches limit 1" >/dev/null 2>&1 || pgbench -i -s 10 "$U"; do sleep 5; done; '
    'while :; do pgbench -n -c 4 -j 2 -R 20 -T 300 "$U" >/dev/null 2>&1; sleep 2; done')
print(json.dumps(cfg))
PY
for svc in writer load; do
  id=$(api POST "/projects/$PID/services" "{\"name\":\"$svc\",\"source\":{\"type\":\"image\",\"image\":\"postgres:18-alpine\",\"autoDeploy\":false},\"variables\":{\"DATABASE_URL\":\"\${{postgres.DATABASE_URL}}\"}}" | json 'd["id"]')
  api GET "/services/$id/config?environment=$ENV" | python3 "$WORK/$svc.py" > "$WORK/$svc.json"
  api PUT "/services/$id/config?environment=$ENV" "$(cat "$WORK/$svc.json")" >/dev/null
  api POST "/services/$id/deployments?environment=$ENV" >/dev/null
  wait_active "$id" >/dev/null
  [ "$svc" = writer ] && WRITER=$id
done
CHECKED_FROM=$(date -u +%FT%TZ)
protect
wait_writing 60
load_runs
log "ready: project \"$NAME\", database $PG, writer $WRITER; in sync at epoch $(epoch)"

# ---- rounds ---------------------------------------------------------------------------------------
# FAULTS="cut-db power-db" narrows the run to some faults (each listed once is as likely as another).
FAULTS=${FAULTS:-"power-db power-db power-db cut-db cut-db cut-db blip-db blip-db power-standby power-standby cut-standby cut-standby reboot-witness reboot-witness cut-witness cut-witness agent agent control-plane control-plane"}
START=$(date +%s)
ROUND=0
TAKEOVERS=0
TIMES=""
while [ $(($(date +%s) - START)) -lt "$SECS" ]; do
  ROUND=$((ROUND + 1))
  set -- $FAULTS
  shift $((RANDOM % $#))
  FAULT=$1
  e0=$(epoch)
  T0=$(date +%s)
  TT="" note=""
  # The database on the control plane's server: losing it is not taken over (not yet). One round
  # there, then it moves back.
  if [ "$DBN" = "$CONTROL_PLANE" ] && [ "$ON_CP" -ge 1 ]; then rebalance; ON_CP=0; e0=$(epoch); T0=$(date +%s); fi
  STARTED_ON_CP=0
  if [ "$DBN" = "$CONTROL_PLANE" ]; then
    STARTED_ON_CP=1
    case $FAULT in power-db) FAULT=power-db-on-cp ;; cut-db) FAULT=cut-db-on-cp ;; esac
  fi
  case $FAULT in
    power-db-on-cp)
      d=$(rand 60 180)
      power_cut "$DBN" "$d"
      sleep 30
      wait_ssh "$DBN"; api_up; relogin; all_online
      wait_writing 600
      no_takeover "$e0"; note="out ${d}s with the control plane: no takeover, back with its server" ;;
    cut-db-on-cp)
      d=$(rand 45 150)
      cut "$DBN"
      for _ in $(seq 1 30); do [ "$(db_containers "$DBN")" = 0 ] && break; sleep 2; done
      tf=$(($(date +%s) - T0))
      [ "$(db_containers "$DBN")" = 0 ] || die "$DBN, cut off, kept its database running after ${tf}s"
      left=$((d - ($(date +%s) - T0)))
      [ "$left" -gt 0 ] && sleep "$left"
      heal "$DBN"; CUT=()
      api_up; all_online
      wait_writing 300
      no_takeover "$e0"; note="cut ${d}s with the control plane: stopped its database in ${tf}s, started it again once healed" ;;
    power-db)
      d=$(rand 60 180)
      power_cut "$DBN" "$d"
      took_over "$e0" "$T0" 240
      wait_writing 300
      wait_ssh "$(other "$DBN")"; api_up; all_online
      sleep 30
      [ "$(db_containers "$SBN")" = 0 ] || die "$SBN started its old database after the power cut"
      TAKEOVERS=$((TAKEOVERS + 1)); TIMES="$TIMES $TT"; note="out ${d}s, taken over in ${TT}s" ;;
    cut-db)
      d=$(rand 45 150)
      old=$DBN
      cut "$old"
      for _ in $(seq 1 30); do [ "$(db_containers "$old")" = 0 ] && break; sleep 2; done
      tf=$(($(date +%s) - T0))
      [ "$(db_containers "$old")" = 0 ] || die "$old, cut off, kept its database running after ${tf}s"
      took_over "$e0" "$T0" 240
      wait_writing 300
      left=$((d - ($(date +%s) - T0)))
      [ "$left" -gt 0 ] && sleep "$left"
      heal "$old"; CUT=()
      api_up; all_online
      sleep 30
      [ "$(db_containers "$old")" = 0 ] || die "$old started its database again once healed"
      TAKEOVERS=$((TAKEOVERS + 1)); TIMES="$TIMES $TT"; note="cut ${d}s, stopped its database in ${tf}s, taken over in ${TT}s" ;;
    blip-db)
      d=$(rand 3 8)
      cut "$DBN"; sleep "$d"; heal "$DBN"; CUT=()
      sleep 60
      no_takeover "$e0"; note="cut ${d}s" ;;
    power-standby)
      d=$(rand 60 180)
      power_cut "$SBN" "$d"
      sleep 20
      db_commits 120
      wait_ssh "$SBN"; api_up; all_online
      no_takeover "$e0"; note="out ${d}s" ;;
    cut-standby)
      d=$(rand 30 180)
      cut "$SBN"
      db_commits 90
      left=$((d - ($(date +%s) - T0)))
      [ "$left" -gt 0 ] && sleep "$left"
      heal "$SBN"; CUT=()
      api_up; all_online
      no_takeover "$e0"; note="cut ${d}s, the database committed alone" ;;
    reboot-witness)
      hard_reboot "$WITNESS"; sleep 40
      wait_ssh "$WITNESS"; all_online
      no_takeover "$e0" ;;
    cut-witness)
      d=$(rand 60 300)
      cut "$WITNESS"; sleep "$d"; heal "$WITNESS"; CUT=()
      all_online
      no_takeover "$e0"; note="cut ${d}s" ;;
    agent)
      set -- $PRIMARY $STANDBY $WITNESS
      shift $((RANDOM % 3)); n=$1
      on "$n" "docker restart servera-agent" >/dev/null
      sleep 40; api_up; all_online
      no_takeover "$e0"; note="on $n" ;;
    control-plane)
      on "$STANDBY" "docker restart servera-server" >/dev/null 2>&1 || on "$PRIMARY" "docker restart servera-server" >/dev/null 2>&1
      sleep 20; api_up; relogin; all_online
      no_takeover "$e0" ;;
  esac
  protect
  wait_writing 120
  one_runs
  load_runs
  disk_ok
  check_window
  # A round counts once it started there: the round that took the database there does not.
  if [ "$DBN" = "$CONTROL_PLANE" ]; then ON_CP=$((ON_CP + STARTED_ON_CP)); else ON_CP=0; fi
  log "round $ROUND: $FAULT ok${note:+ ($note)}; epoch $(epoch), database on $DBN; $CHECKED commits checked, $TOTAL_ACKED in all"
  sleep "$(rand 60 300)"
done

# ---- summary --------------------------------------------------------------------------------------
sorted=$(echo "$TIMES" | tr ' ' '\n' | grep . | sort -n)
pct() { echo "$sorted" | awk -v p="$1" '{a[NR]=$1} END {if (NR==0) {print "-"; exit}; i=int((NR-1)*p)+1; print a[i]}'; }
log "done: $ROUND rounds in $(( ($(date +%s) - START) / 3600 )) h, $TAKEOVERS takeovers (median $(pct 0.5) s, p95 $(pct 0.95) s, max $(pct 1) s), $TOTAL_ACKED acknowledged commits checked, none lost"
printf '\n\033[1;32mAutomatic takeover held for %s under load.\033[0m\n' "$DURATION"
