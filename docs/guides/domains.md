# Domains

A web service gets a **generated** domain with one click: **Generate Domain** on its overview, where
an app with no public address says so, or in Settings → Networking. Templates and imports add one
themselves. It is `<service>-<project>.<base domain>`, or `<project>.<base domain>` for a service named
as its project (a project made from one repository), unless another service already has that name;
outside production the environment follows (`-staging`). It works as soon as the service is deployed.
A **custom** domain (`api.example.com`) works once its DNS points at
Servera; until then Servera says so, shows what the domain points at now, and gives the record to
create.

Servera's own host names cannot be added to a service: the dashboard's, and `s3.<base domain>` of
the storage gateway, which every bucket's traffic goes through.

## What the states mean

Servera looks up every custom domain through public resolvers (1.1.1.1 and 8.8.8.8 by default),
right after it is added, then every 10 minutes until it is live, and every 6 hours after that.
**Check Again** in the domain's **Set Up** panel looks right away.

| State | Meaning | What to do |
|---|---|---|
| **Live** | DNS points here and the domain serves HTTPS with a valid certificate. The row shows when the certificate runs out; it renews by itself. | Nothing. |
| **Waiting for certificate** | DNS points here; the certificate is requested on the first HTTPS visit. | Open the domain once. |
| **Points to Railway** (or another host) | DNS still points at another platform, which keeps serving it. Normal right after an import. | Switch the record when you are ready (below). |
| **Points elsewhere** | DNS points at an address that is not this installation. | Check the record. |
| **Behind Cloudflare proxy** | The record is proxied (orange cloud): Servera sees Cloudflare's addresses and cannot tell where the requests go, and Cloudflare's HTTPS settings can block the first certificate. | Set the record to DNS only until the domain is live. |
| **No DNS record** | The name does not resolve. | Create the record. |
| **Check failed** | The resolvers did not answer. | Check Again later. |
| **Local** | A `*.localhost` address on a local installation. Needs no DNS. | Nothing. |

The state is information only: routing never depends on it. The edge serves a domain as soon as it
is added, so moving the DNS record is the only switch.

A domain in **No DNS record**, **Points to Railway** (or another host) or **Behind Cloudflare
proxy** is also listed under **Needs Attention** (the amber triangle on the service card, in its
Overview and in the top bar), with the next step; choosing it opens the service's domain settings.

## The record to create

- **A subdomain** (`api.example.com`): a `CNAME` to the service's generated domain. If the service
  moves between servers the record stays right.
- **An apex domain** (`example.com`): `A` (and `AAAA`) records to the server's public addresses,
  because most DNS providers do not allow a CNAME at the apex. Providers with CNAME flattening
  (Cloudflare) also accept the CNAME.

The Set Up panel lists the exact records. On a local installation the generated domain is a
`*.localhost` name the internet cannot resolve, so the panel asks for an `A` record to the server's
public IP instead.

Servera knows its public addresses from each server's public endpoint and from
`SERVERA_PUBLIC_IPS` (comma-separated; for a load balancer or floating IP in front of the servers).
`SERVERA_DNS_RESOLVERS` (default `1.1.1.1:53,8.8.8.8:53`) sets the resolvers used for the checks.

## Setting up with Cloudflare

When the domain's DNS is on Cloudflare, Servera can create the record itself
([ADR 0023](../adr/0023-cloudflare-dns.md)):

1. **Connect once:** Settings → Cloudflare. In Cloudflare, My Profile → API Tokens → Create Token →
   Create Custom Token, with the permissions **Zone → Zone → Read** and **Zone → DNS → Edit**, and
   Zone Resources limited to the domains you serve from Servera. Paste it; Servera lists the domains
   it can edit. The token is stored encrypted and never shown again.
2. **Per domain:** its Set Up panel says the domain is on Cloudflare. **Set Up with Cloudflare** shows
   the change record by record (what is there now, with its proxy state, and what it becomes);
   **Apply Change** makes it. Records of other types on the same name (TXT, MX, CAA…) are left alone.
   New records are DNS only, so the certificate can be issued.
3. **Move Back** removes what Servera created and restores the records it replaced, exactly. It
   refuses if the records were edited in Cloudflare since, and says what changed.
4. **Turn On Proxy** becomes available once the domain is Live. Set the zone's SSL/TLS mode to
   **Full (strict)** in Cloudflare first; Servera then checks the domain through the proxy, and shows
   it as Live while Cloudflare reaches this server.

**From the CLI and AI agents.** `servera domain shop.example.com` and the MCP tool
`generate-domain` set the records up in Cloudflare at once when the name has no address records
there yet: nothing that works changes. When it has some (it serves something else today), they are
left alone and the answer says what would change; `servera domain dns shop.example.com --replace`
or the MCP tool `setup-domain-dns` (which agents' clients ask you to approve) makes the change. Only
the installation's owner, with a token that is not limited to projects, can change DNS.

The target is a CNAME to the service's generated domain (also at the zone apex: Cloudflare flattens
it), so the record stays right when the service moves between servers.

## Moving a domain from Railway

After [importing from Railway](import-from-railway.md) the custom domains are already on the Servera
services, showing **Points to Railway**: Railway keeps serving them until the record moves. For each
domain, one at a time:

1. **Lower the TTL** of the record (to 60 or 300 seconds) a day ahead, so a move back is quick.
2. **Start with a domain nobody depends on** (a staging or admin subdomain).
3. **Change the record** to the one in the Set Up panel, or with **Set Up with Cloudflare** (above),
   which also keeps the old record for Move Back. On Cloudflare, set it to **DNS only** (grey
   cloud), so the first certificate request reaches the server directly and Servera can see the record.
4. **Wait for Live.** Check Again, then open the domain once if it says Waiting for certificate.
5. **Turn the Cloudflare proxy back on** if you want it, with SSL/TLS mode **Full (strict)**: the
   server has a valid certificate, so Cloudflare can verify it. Renewals use the HTTP challenge,
   which Cloudflare passes through to the server.
6. **Keep the Railway service** until the domain has been live for a while. Moving back is changing
   the record back.

Remove the domain on Railway only at the end: Railway stops serving it as soon as it is removed
there.

## Why a domain can only be tested for real on a public server

A certificate authority checks that the domain reaches the server that asks for the certificate.
A local installation is not reachable from the internet, so custom domains on it show where their DNS
points but never become Live. Test the switch on a public server with a domain you can afford to
break for a few minutes.

## Limits at the edge

The edge (Caddy, on every server) bounds what a client can hold open without making a request: a
request's headers must arrive within 15 seconds, so a client that trickles them in to tie up
connections (slowloris) is cut off, and an idle keep-alive connection closes after two minutes.
Request bodies and responses have no time limit, so uploads, server-sent events and WebSockets run as
long as they need.

There is no per-address request limit at the edge yet. For a service that needs one today, put
Cloudflare's proxy (orange cloud) in front of its domain and use Cloudflare's rate limiting rules, or
limit requests in the app.
