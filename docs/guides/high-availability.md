# High availability for Postgres

A Postgres database can have a **standby**: a copy on another server that follows it as it changes.
If the database's server is lost, one confirmed click makes the standby the database, under the
same name, address and variables, so apps reconnect on their own. Design:
[ADR 0032](../adr/0032-postgres-high-availability.md).

> Comes with v0.1.0-rc.7. Every server must run it.

It needs a second server ([Several servers](multi-node.md)). With one server, the protection is
backups: see [Backups](backups.md) and [Disaster recovery](disaster-recovery.md).

## Adding a standby

The database → Settings → Database → **High availability** → **Add Standby** (installation owner).
Servera:

1. gives the database a replication role with a generated password, allows it in `pg_hba.conf`, and
   creates a replication slot whose kept write-ahead log is capped at 10 GB, so a standby that is
   gone can never fill the database's disk. Nothing restarts.
2. creates `<name>-standby` on the least loaded other server, with the database's exact image and
   settings, copies the database there (`pg_basebackup`) and has it follow the database.

The standby is a service of its own on the canvas: read-only (you can browse and query it), with no
backups or restore drills (it is a copy; the database has them). It runs in its environment only.

## The standby follows the database

The standby runs the database's exact image, start command and extensions, and keeps doing so:

- **A new image** (an update, another version, a custom image): when the database deploys it, the
  standby moves to it **first**, then the database, as PostgreSQL asks for an update (a newer standby
  can follow an older database, not the other way round). If the standby cannot run it (its server
  cannot pull it, it does not start), the database's deployment fails **before the database stops**:
  it keeps running as it was, and the deploy log says why. Going back to an **older** release goes the
  other way: the database first, then the standby.
- **Settings and extensions:** a changed start command, or an extension that loads at start
  (`pg_cron`, TimescaleDB), reaches the standby the same way.
- **Settings a standby needs at least as high as its database** (`max_connections`,
  `max_worker_processes`, `max_wal_senders`, `max_prepared_transactions`,
  `max_locks_per_transaction`): every time the standby starts it reads the database's values and
  takes at least those. If the database raises one with `ALTER SYSTEM` and a restart, PostgreSQL
  pauses the standby's replay; Servera sees it within 30 seconds and restarts the standby, which then
  takes the new value and catches up.
- **The standby's server offline** during a deployment: the database deploys without it, and the
  standby follows once its server is back. The same happens after a database is restored to its
  previous deployment.

The deploy logs say each step: the database's says the standby went first, the standby's deployment
shows up as *to follow its database*.

## In sync

While the standby follows, **every commit waits for it** (synchronous replication), so a takeover
loses no committed write. When the standby stops following (its server is gone, the network between
them drops), the database's own server notices within about 10 seconds and stops waiting: commits
that were waiting complete, and the database keeps working on its own. Once the standby follows
again for 10 seconds, commits wait for it again. The database page says which it is, and how far
behind the standby is.

## When the database's server is lost

The database page shows **<server> is lost**, once the server has been gone for longer than a
restart (about 75 seconds after it lost power: 45 for the control plane to notice, then 30 more), and
offers **Make the Standby the Database**. Type the database's name to confirm.

**Only do it if that server is really off.** If it is running but cut off from the others, the
database there keeps taking writes from whatever reaches it, and those writes are lost: two
databases must never take writes at once, and Servera cannot tell from outside whether a server is
dead or only unreachable. That is also why, with two servers, it asks you instead of deciding.

Then Servera:

1. promotes the standby (it stops following and takes writes) and clears what tied it to the old
   database;
2. gives the standby's data to the database: the database now runs on the standby's server, with its
   usual image and settings; its name, address and variables do not change;
3. keeps the lost server's data as a detached volume, `<name>-previous-<date>`. The High
   availability setting lists it with the command that removes it on its server
   (`docker volume rm servera-vol-…`) once you no longer need anything from it; Servera never
   removes it on its own;
4. takes a base backup on the new server as soon as the database runs there (it shows in the
   Backups tab with the trigger `failover`).

**Backups after a takeover.** Point-in-time recovery starts from a base backup and replays the WAL
archived after it. The previous base backups and the WAL archive were on the lost server; the new
server archives from the promotion on. The base backup in step 4 is what lets you restore to any
time after the takeover right away, instead of after the next daily base backup.

To restore to a time **before** the takeover you need the older base backups and WAL, which only
their [off-site copies](backups.md) still have. The lost server ships its WAL off-site every minute,
so its last minute or so never got there; that is why **the standby keeps its own archive** of the
WAL it receives, pruned down to what the database has not shipped yet (and emptied when there is no
off-site storage). After a takeover, the new server ships that WAL first, and recovery reaches every
time up to the takeover: Point-in-time recovery takes the lost server's base backup from off-site,
replays its WAL, and crosses to the new timeline where the takeover started it.

Measured on the dev stack (`scripts/failover-test.sh`), with a client writing a row every 100 ms
through the database's name: after a power cut on the database's server, every commit the client was
told succeeded was in the promoted database, and the client wrote again 80 seconds after the power
cut, without a restart.

## Your application's connections

New connections reach the database wherever it runs: its name and address do not change. A
connection that was open to the lost server is dropped from the address at the takeover, and the
next packet it sends is answered with a reset, so the client sees an error and reconnects.

A connection that was **waiting for an answer** when the server lost power sends nothing, though:
the query went out, the answer never comes, and the client waits as long as its own timeouts allow.
With none set, that is the operating system's TCP keepalive, two hours on Linux. Set a timeout in
your application, as for any database that can move:

- libpq and the drivers built on it (`psql`, psycopg, Ruby's `pg`, PHP's `pdo_pgsql`) take
  keepalives in the connection string:
  `?keepalives_idle=10&keepalives_interval=5&keepalives_count=3` gives up on a silent connection
  after about 25 seconds;
- otherwise use your driver's or pool's query timeout or keepalive setting (node-postgres
  `keepAlive` and `query_timeout`, JDBC `tcpKeepAlive` and `socketTimeout`, Go's `pgx`
  `ConnectConfig.KeepAlive` or a context deadline);
- or `statement_timeout`, which also bounds long queries on a healthy database.

The writer in `scripts/takeover-real-test.sh` uses the libpq settings above.

## When the lost server comes back

It does not start its old database: databases with a standby, and standbys, run with Docker's restart
policy `no`, so Docker does not start them after a power cut, and the agent starts only what the
control plane says runs there (measured: with `on-failure` or `always`, Docker starts the old
container on its own). Its old data stays, detached. To be protected again, **Add Standby**: a new
standby copies the database, on that server or another.

## Automatic takeover (three servers or more)

With three servers that can vote, the standby can take over **without anyone**: the database page →
High availability → **Take over automatically** (installation owner). A server that takes no work
counts as a voter, so two servers and a small third one are enough: join it with `--witness`
(1 GB of RAM and 10 GB of disk are enough; it never takes work):

```bash
sudo bash install.sh --join https://servera.example.com --node-token srvnode_... --witness
``` Design:
[ADR 0033](../adr/0033-automatic-takeover.md).

> Beta, off until you turn it on. Comes with v0.1.0-rc.7; every server must run it.

How it decides:

- **A majority of the servers decides**, not the control plane alone and not the database's own
  server. A small register, kept by every voter's agent (CASPaxos), says which server runs the
  database and whether it may commit without its standby.
- **Nothing acknowledged is lost.** The database stops waiting for its standby (its standby is
  gone) only after the majority agreed, and the standby is never promoted while the database may
  commit without it. So a server that is only cut off, still running, cannot acknowledge a write
  the standby lacks.
- **When:** the database's server has not been heard by a majority for 15 seconds, and the database
  was in sync. Measured on the dev stack: the standby took over 27 seconds after a power cut, and a
  client writing through the database's name wrote again a second later.
- **A server cut off but running** stops its database after 10 seconds without a majority, so its
  clients reconnect to the new one; it starts it again by itself if, once it hears the majority
  again, no takeover happened.
- **The standby's server lost:** the database commits without it after about 12 seconds (the time
  PostgreSQL takes to notice), and waits for it again once it has caught up. Meanwhile the page
  says *Not ready*, and no takeover can happen.
- **The control plane's server cut off** (it may be the standby's too): the page cannot ask the
  voters and says *Unknown right now*, with the time of the last answer, rather than show that
  answer as current. The servers decide among themselves without it.

What it needs and what it changes:

- Each server's agent is reached by the others on its mesh address, port 7600 (a small container,
  `servera-voter`, passes it to the agent). Only other servers can reach it; every request is
  signed.
- The voters are fixed when it is turned on. Adding or removing a server: turn it off and on again.
  A database with automatic takeover, or its standby, cannot be moved: turn it off first.
- While it is on, **Make the Standby the Database** goes through the majority too, and refuses when
  the database may have committed writes the standby lacks.
- Turning it off (or removing the standby) brings back the confirmed takeover above.
- It is not a protection against a database that does not start on a running server, nor against
  losing the control plane's server: while the control plane is down, no takeover happens.

## Removing a standby

**Remove Standby** deletes the standby and its copy, drops the replication slot, and the database
stops waiting for it. The database does not restart.

## Not yet

- Automatic takeover while the control plane's server is lost (it needs the control plane to carry
  the takeover out).
- Changing the database's major version while it has a standby: remove the standby, upgrade, add a
  standby again.

## Tests

```bash
scripts/standby-test.sh         # copy, follow, read-only, sync and its fallback, fencing, removal
scripts/failover-test.sh        # power cut, promotion, no acknowledged commit lost, point-in-time
                                # recovery after the takeover, the old server back
scripts/standby-follow-test.sh  # new images in both orders, an image the standby cannot get,
                                # settings, ALTER SYSTEM, extensions, the standby's server offline
scripts/takeover-pitr-test.sh   # recovery to times before a takeover, from off-site copies, with
                                # WAL the lost server never shipped
scripts/takeover-test.sh        # automatic takeover on three servers: the standby lost, a power
                                # cut, a server cut off but running, an agent restart, on and off
scripts/takeover-real-test.sh   # the same on three real servers in three countries, over the internet
scripts/takeover-soak-test.sh   # days under load on those servers: random power cuts, cuts and
                                # restarts, no acknowledged commit lost, one server runs the database
scripts/tla-check.sh            # the TLA+ models of the protocol (docs/formal)
go test ./internal/takeover/    # the protocol's code in a fault simulation
```
