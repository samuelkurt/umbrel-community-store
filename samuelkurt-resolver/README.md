# Home Resolver

DNS for your whole home, on your Umbrel: it looks names up itself from the root servers (or forwards them encrypted to
servers you choose), blocks ads and trackers, gives devices different rules, and shows what they ask for.

## Install or update

1. Install **Home Resolver** from this store, or update it. Settings and lists from 0.2 are taken over; the old settings
   are kept as `data/settings.json.v0.2`.
2. Open the app. The dashboard shows the address to use. Follow **Connect devices**.
3. **Check-up → Run all tests.** If something is wrong, it says what. **Copy report** puts everything needed for help
   into the clipboard.

Pi-hole and AdGuard Home use port 53 too, so only one of them can run.

## Your own answers (Local DNS)

A device asks for `wikipedia.org` in A, your resolver returns `185.15.58.224`: write it down on the page **Local DNS** and
it does exactly that, without asking anybody.

- **Single entries:** name, type (A, AAAA, CNAME, TXT, MX, SRV, PTR), answer; with one click also for everything below the
  name. After saving, the page asks the resolver and shows what a device gets.
- **DNS lists:** many entries as text, as many lists as you like, each with a switch. Write them, paste them or import a
  file. Understood: `wikipedia.org 185.15.58.224`, `wikipedia.org A 185.15.58.224`, `wikipedia.org = 185.15.58.224`,
  output of `dig`, hosts files, tables (CSV), dnsmasq (`address=/…/…`), `*.example.org`, comments with `#`.
- **Automatic list:** looks up names before anyone asks, stores where they lead and does so again every 15 minutes to once
  a day. The names come from three sources: popular websites (of your country, other countries or worldwide, up to 10
  lists together; any amount up to all of them, without adult and gambling sites), what your devices ask most (from the
  query log), and names, web addresses or a file you enter (up to 10,000 each). It only looks up addresses, it never opens
  the websites. A name in use is looked up again in the background as soon as its answer runs out. The list of popular websites is the Chrome User Experience Report (Google, CC
  BY 4.0), downloaded weekly from GitHub ([world](https://github.com/zakird/crux-top-lists),
  [countries](https://github.com/InternetHealthReport/crux-top-lists-country)). If a name cannot be looked up, its last known answer stays; if nobody
  refreshes the list any more, a real lookup goes first and the list only helps out when that fails.
  Your own names, what your devices ask and the top 5,000 websites (shared equally between the lists) are looked up in
  every round. Beyond that, websites follow in the background, and then once every 30 days. All websites of one large
  country (nearly a million) take about 130 MB and roughly 6 GB of data for the first pass. Germany, Austria, Switzerland
  and worldwide together are 1.87 million websites, because many are on several lists: about 215 MB and roughly 11 GB. At
  100 names a second that takes 5 hours, at 10 a second 52 hours.
  An answer older than two rounds only helps out when a real lookup fails; as soon as someone uses such a name, it is
  kept current.
- **Speed of the automatic list:** "as fast as possible" speeds up until clearly more lookups fail than usual or answers get
  slow, because a DNS server, the provider or the router limits them or the line is full. It then stays 10% below the
  highest speed that worked, between 1 and 100 names a second, and looks again after 10 minutes, later up to 6 hours,
  whether more is possible. Every name takes about a dozen small connections, and routers remember each for a while, so
  above 20 names a second it goes up only 10% every 20 seconds, and it stops at once when no answers arrive. Names that
  failed only because of the speed get a second try. "Gentle" is the default: at most 10 a second (20 for the names of a
  round); it slows down in the same way.
- **What the resolver remembers:** the answers in the cache; "Keep" makes one an entry of your own.

Order: single entries, then the lists from top to bottom, then blocking, then the automatic list, then a lookup. Your own
answers win over every blocklist; the automatic list never brings back a blocked name and leaves safe search alone. If a
name has only an IPv4 address here, devices get no IPv6 address for it, so nothing leads past your answer; mail and other
records of a name on the internet still come from there. This is separate from the block and allow lists on **Lists**.

### If devices got no internet with 0.2

Version 0.2 listened on the Umbrel's IPv6 address and told you to enter it in the router, but refused devices that ask
over IPv6, because at home they have public addresses. Phones prefer IPv6, so they were hit first. Since 0.3 every device
in the Umbrel's own networks may ask, and refused devices show up on the dashboard. For the router, use the IPv6 address
marked "stays the same" on **Connect devices**; the public one changes when your provider gives you a new prefix.

## How it is built

| Container | What it does | Network |
|---|---|---|
| `web` | The panel, an ordinary container like Blockhaus Solo's. umbrelOS puts its login in front (umbrelOS 1 and 2) | bridge |
| `dns` | The engine: port 53 on every address of the Umbrel, rules, cache, query log, encrypted DNS, time server | host |
| `unbound` | Recursion, DNSSEC, large cache. Only on 127.0.0.1:15335 | host |
| `dhcp` | dnsmasq, DHCP only. Idle until you turn it on | host |

- Panel and engine are the same archive, `hooks/resolver-src.tar.gz`, unpacked into a tmpfs at every start (umbrelOS copies
  only `docker-compose.yml`, `hooks/` and `umbrel-app.yml` on updates, never `src/`).
- They talk over unix sockets in `data/run/`: panel → engine → Unbound. No open ports, no Docker socket.
- The engine binds every address separately, never `0.0.0.0`, and follows changes without a restart. If the panel is
  updated or crashes, DNS goes on. If Unbound is gone, cached, blocked and local names still work.
- A query: allowed to ask? → names at home → schedule → rules, services, lists → forwarded domains → cache → Unbound →
  is the real name behind an alias blocked? → answer and log. Order of rules as in Pi-hole: allow rules, deny rules,
  allow lists, block lists, deny regex.

Other apps on the Umbrel can reach the panel inside Docker's network without the Umbrel login, as with every Umbrel app.

## Compared with Pi-hole 6

| Pi-hole | Here |
|---|---|
| Dashboard, query log with filters, long-term data | ✓ SQLite, 1 to 3650 days, or in memory only |
| Lists (block and allow), hosts/domain/AdBlock formats, search | ✓ plus your own lists with an editor |
| Domains: exact, wildcard, regex with `;querytype=`, `;invert`, `;reply=` | ✓ patterns that could freeze DNS are refused |
| Groups, clients by IP, network, MAC address, name | ✓ IPv6 addresses of a device are recognised by its MAC address |
| Pause blocking, blocking modes NULL, IP, NXDOMAIN, NODATA, reason in the answer (EDE) | ✓ plus "refused" |
| CNAME inspection, Firefox and iCloud Private Relay, designated resolvers | ✓ |
| Local DNS and CNAME records (single, as lists, or collected automatically), conditional forwarding, never forward non-FQDN / private ranges | ✓ plus wildcard, TXT, MX, SRV, PTR |
| Upstream servers, DNSSEC, cache settings, stale answers | ✓ plus own recursion, HTTPS, TLS, four strategies, fallback |
| DHCP with reservations, IPv6 announcements, rapid commit, only known devices; `dhcp-discover` | ✓ the search also runs before DHCP is switched on |
| Rate limit, privacy levels 0–3, hide names and devices, EDNS client subnet | ✓ |
| Network overview, diagnosis messages, debug log | ✓ Tools and Check-up |
| Teleporter, API with app passwords | ✓ backup, import of Pi-hole 5 and 6 exports, `/api/v1` with tokens |
| NTP server | ✓ (umbrelOS keeps the clock itself) |

**Not here, on purpose or because it makes no sense on an Umbrel:** own login, 2FA and web server settings (umbrelOS does
that), the `pihole` command line, restart/power off, setting the system clock, custom dnsmasq lines, clients by network
interface, device makers from MAC addresses, ESNI blocking (that technique is dead).

**Not in Pi-hole:** safe search, 25 services to block with one click, times without internet, DNS servers per group,
DNS over HTTPS and TLS both to servers and for your devices (with profiles for Apple devices), device check, setup guides,
self-test, Prometheus metrics.

**Not built:** DNS over QUIC and HTTP/3 (not stable in Node yet), parental filtering by content.

## API

`http://umbrel.local:3990/api/v1/…` with `Authorization: Bearer <token>` (Settings → For other programs).

| | |
|---|---|
| `GET status` | version, blocking on or off, number of blocked names |
| `GET summary?hours=24` | queries, blocked, cached, top names and devices |
| `GET queries?domain=&client=&status=&type=&limit=` | the query log |
| `POST blocking` | `{"enabled": false, "minutes": 30}` or `{"enabled": true}`; the token must be allowed to |
| `GET metrics` | Prometheus |

umbrelOS lets only this path through without its login.

## Data folder

`settings.json`, `queries.db` (query log), `blocklists/` (lists, ready for the engine), `custom/` (your own block and allow
lists as you wrote them), `dns/` (your DNS lists; the
automatic list is `auto.db`), `notices.json`, `tls/` (your certificate), `unbound/` and `dhcp/` (config the engine writes, DHCP leases),
`run/` (sockets).

## Development

```bash
cd samuelkurt-resolver/src && node --test test/*.test.js
node scripts/pack-resolver.js   # from the store root, after every change in src/; a test fails when you forget
```

Needs Node 26 (the version in the containers). `engine.js` and `server.js` run on any computer with `DATA_DIR`,
`DNS_PORT`, `UNBOUND_PORT`, `FORWARD_PORT` and `PORT` set to free ports.

## Verified and not verified

Verified on a Mac with Node 26 and the real Unbound 1.26.3, from the packed archive:
- 43 automated tests, among them panel and engine as two processes with real sockets.
- Recursion, DNSSEC (signed, forged), forwarding to all 16 suggested servers over plain DNS, TLS and HTTPS, a dead server
  first in the list, Unbound killed and started again.
- Groups, regex, services, safe search, CNAME inspection, schedules, encrypted DNS for devices, time server.
- About 80,000 lookups per second from the cache; 1.3 million blocked names load in 0.4 s with pauses of at most 15 ms.
- Every page in the browser, desktop and phone width, light and dark.
- Settings written by the real 0.2.0 code are taken over.

Verified on an Umbrel with umbrelOS 2 (check-up report of version 0.4.0, all tests passed): panel, engine and Unbound run, port 53 on IPv4,
IPv6 (also link-local) and Tailscale, recursion over UDP and TCP, DNSSEC, a device using it.

Not verified: DHCP with real devices (the config is written from dnsmasq's documentation), encrypted DNS with a real
certificate and phone, umbrelOS 1.
