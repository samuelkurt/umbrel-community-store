# Home Resolver

Your own **recursive DNS resolver** on the Umbrel: [Unbound](https://nlnetlabs.nl/projects/unbound/) asks the root name
servers and each domain's own name servers itself, checks every answer with DNSSEC and keeps a cache. No DNS provider
(Google, Cloudflare, Quad9, your internet provider) sees the names your devices look up. Optional blocklists block ads,
trackers and malware for the whole network.

Packaged like Blockhaus Solo: a stock image, and the panel's code travels as `hooks/resolver-src.tar.gz`, which the
container unpacks into a tmpfs `/app` at every start (umbrelOS copies only `docker-compose.yml`, `hooks/` and
`umbrel-app.yml` when an app is updated, never `src/`). No script needs an executable bit.

## How it is built

| | |
|---|---|
| `dns` container | `klutchell/unbound:1.26.3` (pinned by digest; amd64, arm64, arm), host networking, port 53 UDP and TCP |
| `web` container | `node:22-alpine`, host networking, the panel on **127.0.0.1:3991** only |
| Tile | umbrelOS's app gateway (umbreld runs on the host) forwards port 3990 to 127.0.0.1:3991 and puts the Umbrel login in front |
| Base config | `hooks/unbound.conf`: fixed paths, root key, control socket. Includes `data/unbound/*.conf` |
| Panel config | `data/unbound/10-server.conf` (addresses, access, cache, local names) and `20-blocklist.conf` |
| Panel ↔ Unbound | Unbound's remote control over a unix socket in `data/run/` (no TCP port, no certificates) |

Why host networking: devices must reach port 53 directly, and Unbound must see their real addresses to decide who may
ask. Unbound listens **on each address of the Umbrel separately**, never on `0.0.0.0`. A wildcard bind on port 53
collides with anything that holds port 53 on one address (systemd-resolved's `127.0.0.53`, the dnsmasq of umbrelOS
Machines). The panel lists the addresses (`os.networkInterfaces()`, without Docker, VM and other bridges), checks them
every minute, and restarts Unbound when one comes or goes.

Changes from the panel are applied with `reload_keep_cache` (the cache stays). Unbound opens its sockets only at start,
so a change of listening address needs a restart: the panel sends `stop`, and Docker starts the container again
(`restart: unless-stopped`). If Unbound does not come back after a change, the panel puts the last working config back
and shows why (it checks port 53 itself: Unbound reports a busy port only in the container log).

## Install

1. Install **Home Resolver** from this store. App folder: `~/umbrel/app-data/samuelkurt-resolver/`.
2. Open the tile. **Overview** shows "Running" and the Umbrel's address.
3. In your router, give the Umbrel a **fixed address** (DHCP reservation).
4. In the router's DHCP or DNS settings, enter that address as the **only** DNS server. A second server (the router
   itself, 1.1.1.1) would answer some lookups past the resolver.
5. Reconnect a device; its queries show up on **Overview**. **Test a name → DNSSEC check** confirms validation works.

### Before you rely on it

- **Pi-hole and AdGuard Home** also need port 53. Only one of them can run. If another one has the port, the
  Overview says so.
- While the app is stopped or being updated, devices that use only this resolver cannot look up names. If the Umbrel
  gets its own DNS server from the router, it cannot either, and an umbrelOS or app update may fail to download.
  Pi-hole's Umbrel page warns about the same thing. Before such an update, set a backup DNS server (for example
  your router's own or 9.9.9.9) in the router for a moment, and remove it afterwards.
- Allowed networks: the private ranges, Tailscale (100.64.0.0/10) and IPv6 local addresses. Everything else is
  refused, so the resolver is not open to the internet even on a machine with a public address.

## Pages

- **Overview**: **Your DNS server**, the address to enter (big, with a copy button), plus the other addresses
  (IPv6, Tailscale), the same address under the app name on every page, setup guides (router with FRITZ!Box hints,
  Windows, macOS, iPhone/iPad, Android, Linux, Tailscale, browsers with "secure DNS"), and **Is this device using
  it?**: the browser looks up a random name under `hr-check.home.arpa`; Unbound logs who asked (an `inform` zone), so
  the panel can say yes or no and from which address the lookups arrive (the router's, when it forwards them).
  Below: running or not (with the reason), queries, cache share, lookup time, DNSSEC, blocked domains, pause, a 24 h chart.
- **Test a name**: any record type, response code, DNSSEC flag, time, and **which of your lists block or allow it**
  (with the rule that matched, also a parent domain), with a button **Always allow this name** (goes into your own
  list "Allowed from the panel"). DNSSEC check.
- **Blocklists**: off by default.
  - **Your own lists**: as many as you like, each a block list or an allow list, written in the panel or imported
    from a file (one domain per line, `*.example.com`, hosts-file lines, `||domain^`; `#` comments are kept).
  - **Lists from the internet**: suggested StevenBlack Unified and HaGeZi Light / Normal / Pro, or any URL, each as
    block list or allow list. Daily update with `If-None-Match`, at most 1,000,000 domains and 64 MB per list.
  - Each entry covers its subdomains; an allowed name frees its subdomains. Blocked names get 0.0.0.0 / :: or
    "does not exist".
  - **Pause** for 5 min to 4 h (it switches itself back on), and **devices that skip blocking** (addresses or
    networks; done with Unbound tags, the devices still use the resolver for everything else).
- **Local names**: `nas.home.arpa → 192.168.1.20` (with reverse lookup), and forwarding of the router's own domain
  (`fritz.box`, `lan`) to the router.
- **Activity** (with the query log on): queries and blocked ones in the log, most asked, most blocked, devices (named
  by reverse lookup), recent queries with a "blocked" mark, and Unbound's own log.
- **Settings**: listening addresses, allowed networks, IPv6, cache size, prefetch, serve-expired, DNS rebinding
  protection with exceptions (`plex.direct`), query log (off by default), **backup and restore** (one JSON file with
  every setting and your own lists), reset.

## Data folder

`data/settings.json` (settings), `data/stats.json` (24 h of counts), `data/blocklists/*.txt` (downloaded lists, one
domain per line), `data/custom/*.txt` (your own lists, as you wrote them), `data/unbound/` (config the panel writes), `data/unbound-good/` (the last config Unbound accepted),
`data/log/unbound.log` (rotated at 8 MB), `data/run/control.sock`.

## Development

```bash
cd samuelkurt-resolver/src && node --test test/*.test.js
node scripts/pack-resolver.js   # from the store root, after every change in src/; a test fails when you forget
```

Running the panel on a computer, against a local Unbound on a high port:
`DATA_DIR=… CONTROL_SOCKET=… UNBOUND_LOG=… DNS_PORT=15353 node server.js`.

## Verified and not verified

Verified (real, not mocked), with Unbound 1.26.3 from Homebrew on macOS and the panel's real code:
- `unbound-checkconf` accepts the base config (also with no included files yet) and a generated config with every
  feature on and a 91,597-domain blocklist.
- Remote control over the unix socket (`status`, `stats_noreset`, `reload_keep_cache`, `stop`, `flush_zone`).
- First start: the panel writes its files, stops Unbound, the restart loop starts it, it listens on each address.
- Reload keeps the cache (243 cached records before and after). Local names, reverse lookups, router domain.
- Recursive lookups with DNSSEC (A, AAAA, MX, TXT, PTR, HTTPS, NXDOMAIN); DNSSEC check passes.
- Blocklists: HaGeZi Light and StevenBlack downloaded, 129,719 zones loaded by reload in seconds, 0.0.0.0 and
  NXDOMAIN answers, allowlist with subdomains, own block list, conditional re-download (304).
- Port 53 held by another program: the panel names it; Unbound recovers on its own when the port is free.
- A config Unbound refuses: the panel restores the last working one (with a simulated Unbound; the real one was
  tested with an address that does not exist).
- The panel in a browser: every page, no console errors apart from the device check's own lookup; strict
  Content-Security-Policy.
- 0.2.0, also with the real Unbound: your own block and allow lists (domains, `*.`, hosts lines, `||domain^`), the
  "blocked by" explanation, "always allow" (no duplicates), editing, deleting, backup and restore; allow lists only
  add zones where needed; a device on the bypass list gets real answers while others are blocked (`define-tag`,
  `access-control-tag`, `local-zone-tag`; `unbound-checkconf` accepts it with 91,597 tagged zones); pause and resume;
  the device check finds the asking address in the log; Activity counts, top lists and names.
  Not tried from another device: the Mac's firewall blocks incoming connections, so every query came from 127.0.0.1.

Not verified (no Docker here): anything inside umbrelOS. In particular, that umbreld's gateway accepts
`APP_HOST: 127.0.0.1` (its source says IP addresses are used as they are; not tried), the `klutchell/unbound` image
itself (paths, uid 101, root key), Docker restarting the container after Unbound's clean exit, `ip-freebind` (Linux
only), Alpine's tar with the archive, ARM, and the router setup with real devices.
