'use strict';
// What happens to one query, from the packet that comes in to the packet that goes out.
//   allowed to ask? -> own names -> offline by schedule? -> rules, services, lists -> router's names -> cache -> lookup
//   -> is the real name behind it blocked? -> answer, and a line in the query log
const net = require('node:net');
const wire = require('./wire');
const { TYPES, RCODE } = wire;
const { Matcher, windowActive } = require('./matcher');
const { Cache } = require('./cache');
const { LocalNames } = require('./local');
const { Pool, askUdp, askTcp } = require('./upstream');
const { blockingActive } = require('./settings');
const { safeSearchTarget } = require('./catalog');
const { parseServer, NetSet, isIp } = require('./validate');
const { STATUS_ID } = require('./db');

const CHECK_ZONE = 'hr-check.home.arpa';
const PRIVATE = new NetSet(['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10', 'fc00::/7', 'fe80::/10']);
// What decides where a device connects. The rest of a name (mail, texts, ...) is another matter.
const ADDRESS = new Set([TYPES.A, TYPES.AAAA, TYPES.HTTPS, TYPES.SVCB, TYPES.CNAME, TYPES.ANY]);
const plainIp = (ip) => { const i = ip.indexOf('%'); const a = i === -1 ? ip : ip.slice(0, i); return a.startsWith('::ffff:') && net.isIPv4(a.slice(7)) ? a.slice(7) : a; };

class Core {
  // recursor: async (packet) => answer from Unbound. log: (row) => void. notice: (code, text, key) => void
  // renew: async (name) => a new entry for the automatic list, null when the name is gone, throws when that fails
  constructor({ recursor, renew = null, log = () => {}, notice = () => {}, now = () => new Date() }) {
    this.recursor = recursor;
    this.renew = renew;
    this.renewing = new Set();
    this.log = log;
    this.notice = notice;
    this.now = now;
    this.cache = new Cache();
    this.inflight = new Map();
    this.limits = new Map();
    this.checks = new Map();
    this.clients = new Map();
    this.macs = new Map(); // ip -> mac
    this.ips = new Map(); // mac -> Set of ip
    this.hostnames = new Map(); // ip -> name, found by reverse lookup
    this.forwardedBy = new Map();
    this.pools = new Map();
    this.nets = new NetSet([]);
    this.stats = { queries: 0, blocked: 0, cached: 0, started: Date.now() };
  }

  // Takes over settings and lists in one go. Lookups go on with the old state until everything is loaded.
  async configure(settings, { lists = [], leases = [], dns = [] } = {}) {
    const on = settings.blocking.lists.concat(settings.blocking.custom).filter((l) => l.enabled);
    // a pause or a new local name must not read a million names again
    const key = JSON.stringify([on.map((l) => [l.id, l.name, l.kind, l.groups, l.updatedAt, l.format]), settings.rules, settings.groups]);
    const matcher = key === this.matcherKey ? this.matcher : await Matcher.load({ lists: on.map((l) => ({ ...l, ...lists.find((x) => x.id === l.id) })), rules: settings.rules, groups: settings.groups });
    this.matcherKey = key;
    const lookupsChanged = !this.settings || JSON.stringify([this.settings.upstream, this.settings.forwardZones, this.settings.groups.map((g) => [g.safeSearch, g.upstream]), this.settings.rebindProtection, this.settings.rebindExceptions]) !== JSON.stringify([settings.upstream, settings.forwardZones, settings.groups.map((g) => [g.safeSearch, g.upstream]), settings.rebindProtection, settings.rebindExceptions]);
    this.settings = settings;
    this.matcher = matcher;
    this.dns = dns;
    this.setLeases(leases);
    this.cache.configure(settings.cache);
    if (lookupsChanged) { this.cache.clear(); for (const p of this.pools.values()) p.close(); this.pools.clear(); }
    this.zones = settings.forwardZones.map((z) => ({ ...z, server: parseServer(z.server), nets: z.network ? new NetSet([z.network]) : null })).sort((a, b) => b.domain.length - a.domain.length);
    this.matchers = settings.clients.map((c) => ({ ...c, kind: /^([0-9a-f]{2}:){5}/.test(c.match) ? 'mac' : isIp(c.match) ? 'ip' : c.match.includes('/') ? 'net' : 'name', nets: c.match.includes('/') ? new NetSet([c.match]) : null, bits: Number(c.match.split('/')[1]) }));
    this.clients.clear();
    this.setNetworks(this.subnets || []);
  }
  setLeases(leases) { this.leases = leases; this.local = new LocalNames(this.settings, leases, this.dns); this.clients.clear(); }
  setNetworks(subnets) {
    this.subnets = subnets;
    if (this.settings) this.nets = new NetSet([...(this.settings.access.local ? subnets : []), ...this.settings.access.networks]);
  }
  // neighbours: [{ ip, mac }]
  setDevices(neighbours) {
    this.macs = new Map(neighbours.map((n) => [n.ip, n.mac]));
    for (const l of this.leases || []) if (l.mac && !this.macs.has(l.ip)) this.macs.set(l.ip, l.mac);
    this.ips = new Map();
    for (const [ip, mac] of this.macs) { if (!this.ips.has(mac)) this.ips.set(mac, new Set()); this.ips.get(mac).add(ip); }
    this.clients.clear();
  }

  // The automatic list. names: { name: { a, aaaa, cnames, at } } or null. Up to maxAge an entry is used straight away;
  // after that (nobody refreshes it any more) only when a real lookup fails.
  setAuto(names, maxAge = 0) {
    const old = this.auto;
    this.auto = names ? new Map(Object.entries(names)) : null;
    if (old && names) for (const [n, e] of this.auto) { const o = old.get(n); if (o && o.at > e.at) this.auto.set(n, o); } // renewed meanwhile
    this.autoAge = maxAge;
  }
  // Big sites move their addresses within minutes. Whoever asks gets the stored answer at once, and it is looked up again
  // in the background, so the next answer is current.
  renewAuto(name) {
    const e = this.auto.get(name);
    if (!this.renew || this.renewing.has(name) || this.renewing.size >= 50 || Date.now() - e.at < 1000 * Math.min(3600, Math.max(60, e.ttl || 300))) return;
    this.renewing.add(name);
    this.renew(name).then((n) => { if (this.auto && this.auto.has(name)) { if (n) this.auto.set(name, n); else this.auto.delete(name); } }, () => { /* the stored answer stays */ }).finally(() => this.renewing.delete(name));
  }
  fromAuto(q, p) {
    // not for groups with DNS servers of their own, nor for programs that check DNSSEC signatures themselves
    if (!this.auto || p.upstream || (q.type !== TYPES.A && q.type !== TYPES.AAAA)) return null;
    const e = this.auto.get(q.name);
    const ips = e && (q.type === TYPES.A ? e.a : e.aaaa);
    if (!ips || !ips.length) return null;
    return { ips, cnames: e.cnames || [], fresh: Date.now() - e.at < this.autoAge && !(q.edns && q.edns.dnssec) && !q.flags.cd };
  }

  mayAsk(ip) { return ip === '::1' || ip.startsWith('127.') || this.nets.check(ip); }

  // --- who is asking? -------------------------------------------------------------------------------------------

  client(ip) {
    let c = this.clients.get(ip);
    if (c) return c;
    const mac = this.macs.get(ip) || null;
    // one device, several addresses: IPv6 addresses change all the time, the MAC address ties them together
    const same = mac ? [ip, ...[...this.ips.get(mac) || []].filter((x) => x !== ip)] : [ip];
    const lease = (this.leases || []).find((l) => same.includes(l.ip) || (mac && l.mac === mac));
    const found = same.map((x) => this.local.nameOf(x) || this.hostnames.get(x)).find(Boolean) || (lease && lease.name) || null;
    const short = found ? found.split('.')[0] : null;
    const by = (kind, test) => this.matchers.filter((m) => m.kind === kind && test(m));
    const conf = by('ip', (m) => m.match === ip)[0] || by('mac', (m) => mac && m.match === mac)[0] || by('ip', (m) => same.includes(m.match))[0]
      || by('name', (m) => found && (m.match === found || m.match === short))[0] || by('net', (m) => same.some((x) => m.nets.check(x))).sort((a, b) => b.bits - a.bits)[0] || null;
    c = { ip, mac, conf, name: (conf && conf.kind !== 'net' && conf.name) || found || (conf && conf.name) || null, groups: conf ? conf.groups : [0], state: null, minute: -1 };
    if (this.clients.size > 5000) this.clients.clear();
    this.clients.set(ip, c);
    return c;
  }

  // What applies to the device right now: its groups, and whether a schedule is on
  situation(c) {
    const now = this.now();
    const minute = Math.floor(now.getTime() / 60000);
    if (c.minute === minute) return c.state;
    const base = this.matcher.profile(c.groups);
    const on = base.schedules.filter((w) => windowActive(w, now));
    // services with times of their own are only blocked at these times
    const timed = base.schedules.some((w) => w.action === 'services');
    const servicesOn = !timed || on.some((w) => w.action === 'services');
    c.minute = minute;
    c.state = { profile: servicesOn ? base : this.withoutServices(base), offline: on.find((w) => w.action === 'offline') || null, pause: on.some((w) => w.action === 'pause') };
    return c.state;
  }
  withoutServices(p) { return p.bare ||= { ...p, services: new Map(), cache: new Map() }; }

  // --- one query -------------------------------------------------------------------------------------------------

  // meta: { ip, proto, local: our address the query came to }. Resolves to the answer packet, or null for silence.
  async handle(packet, meta) {
    let q;
    try { q = wire.parseQuery(packet); } catch { return null; } // garbage gets no answer
    if (q.flags.opcode !== 0) return wire.buildAnswer(q, { rcode: RCODE.NOTIMP });
    if (q.qdcount !== 1) return wire.buildAnswer({ ...q, question: null }, { rcode: RCODE.FORMERR });
    const from = plainIp(meta.ip);
    if (!this.mayAsk(from)) {
      this.notice('REFUSED_CLIENT', `${from} asked, but is in none of the allowed networks, so it was refused. If this is one of your devices, add its network under Settings, Who may ask.`, from);
      return wire.buildAnswer(q, { rcode: RCODE.REFUSED, options: [wire.edeOption(18, 'not in the allowed networks')] });
    }
    const t = performance.now();
    const ip = (this.settings.ecs && wire.ecsAddress(q)) || from;
    const c = this.client(ip);
    const st = this.situation(c);
    let r;
    if (this.limited(ip)) r = { status: 'ratelimit', reply: wire.buildAnswer(q, { rcode: RCODE.REFUSED, options: [wire.edeOption(14, 'too many queries')] }), rcode: RCODE.REFUSED };
    else {
      try { r = await this.answer(q, c, st, meta); } catch (e) {
        r = { status: 'failed', ref: e.message, reply: wire.buildAnswer(q, { rcode: RCODE.SERVFAIL, options: [wire.edeOption(23, 'lookup failed')] }), rcode: RCODE.SERVFAIL };
      }
    }
    this.stats.queries++;
    if (r.status === 'cache' || r.status === 'stale') this.stats.cached++;
    if (STATUS_ID[r.status] >= 5 && STATUS_ID[r.status] <= 12) this.stats.blocked++;
    if (!r.quiet) this.log({ ts: Date.now(), status: STATUS_ID[r.status], type: q.type, domain: q.name || '.', client: ip, via: r.via || null, ref: r.ref || null, rcode: r.rcode ?? null, ms: performance.now() - t, dnssec: r.dnssec ?? null });
    return meta.proto === 'udp' ? wire.truncate(r.reply, q) : r.reply;
  }

  limited(ip) {
    const { count, seconds } = this.settings.rateLimit;
    if (!count || ip === '::1' || ip.startsWith('127.')) return false;
    const now = Date.now();
    let l = this.limits.get(ip);
    if (!l || now - l.at >= seconds * 1000) { if (this.limits.size > 5000) this.limits.clear(); l = { at: now, n: 0 }; this.limits.set(ip, l); }
    if (++l.n <= count) return false;
    if (l.n === count + 1) this.notice('RATE_LIMIT', `${this.client(ip).name || ip} asked more than ${count} times in ${seconds} seconds and is refused until the time is over. Often a device that cannot reach something and keeps trying.`, ip);
    return true;
  }

  async answer(q, c, st, meta) {
    const { name, type } = q;
    if (q.cls !== 1) return { status: 'local', reply: wire.buildAnswer(q, { rcode: RCODE.REFUSED }), rcode: RCODE.REFUSED };
    if (name.endsWith(`.${CHECK_ZONE}`)) {
      this.checks.set(name.slice(0, -CHECK_ZONE.length - 1), { ip: c.ip, name: c.name, proto: meta.proto, at: Date.now() });
      if (this.checks.size > 200) this.checks.delete(this.checks.keys().next().value);
      return { status: 'local', quiet: true, reply: this.synth(q, 'null', 1), rcode: 0 };
    }

    let own = this.local.lookup(name, type, meta.local && plainIp(meta.local));
    // You set the address of a name on the internet: then it has exactly this address, but its mail servers, texts and so
    // on still come from the internet.
    if (own && !own.answers.length && !own.cname && !ADDRESS.has(type) && name.includes('.') && !this.local.isHome(name)) own = null;
    if (own && !own.cname) return { status: 'local', via: own.from, reply: this.localReply(q, own.answers), rcode: 0 };
    if (own) return this.follow(q, own.answers, own.cname, c, st, { status: 'local', via: own.from, ref: own.cname });

    if (st.offline && !this.local.isHome(name)) return this.block(q, { source: 'schedule', label: `${st.offline.group}: offline ${st.offline.from}–${st.offline.to}`, reply: 'nxdomain' });

    const decision = this.matcher.decide(name, type, st.profile);
    const allowed = decision && decision.action === 'allow';
    const active = blockingActive(this.settings) && !st.pause;
    if (!allowed) {
      const special = this.special(name);
      if (special) return this.block(q, special);
      if (active && decision) return this.block(q, decision);
    }

    const zone = this.zoneFor(name);
    if (zone) {
      const r = await this.cached(q, `z${zone.server.ip}#${zone.server.port}`, async (p) => ({ raw: await this.askPlain(zone.server, p), via: `${zone.domain || zone.network} → ${zone.server.ip}` }));
      return r;
    }
    if (this.local.isHome(name)) return { status: 'local', reply: this.none(q, RCODE.NXDOMAIN), rcode: RCODE.NXDOMAIN };
    if (this.settings.domainNeeded && !name.includes('.') && (type === TYPES.A || type === TYPES.AAAA)) return { status: 'local', reply: this.none(q, RCODE.NXDOMAIN), rcode: RCODE.NXDOMAIN };
    if (this.settings.bogusPriv && type === TYPES.PTR) {
      const ip = wire.reverseAddress(name);
      if (ip && PRIVATE.check(ip)) return { status: 'local', reply: this.none(q, RCODE.NXDOMAIN), rcode: RCODE.NXDOMAIN };
    }

    if (st.profile.safeSearch) {
      const safe = safeSearchTarget(name);
      if (safe) return this.follow(q, [{ name: null, type: 'CNAME', ttl: 300, data: wire.rdata('CNAME', safe) }], safe, c, st, { status: 'local', via: 'Safe search', ref: safe }, true);
    }

    const kept = this.fromAuto(q, st.profile);
    const keep = (status) => ({ status, via: 'Automatic list', info: { addresses: kept.ips, cnames: kept.cnames, minTtl: 60 }, rcode: 0, reply: wire.buildAnswer(q, { answers: kept.ips.map((ip) => ({ name: null, type: q.type, ttl: 60, data: wire.ipBytes(ip) })) }) });
    let r;
    if (kept && kept.fresh) { r = keep('local'); this.renewAuto(name); }
    else {
      try { r = await this.lookup(q, st.profile); } catch (e) { if (!kept) throw e; r = keep('stale'); }
      if (kept && r.status === 'failed' && r.dnssec !== 2) r = keep('stale'); // forged answers stay refused
    }
    if (r.info && !allowed && active && this.settings.blocking.cname) {
      for (const target of r.info.cnames) {
        const d = this.matcher.decide(target, type, st.profile);
        if (d && d.action === 'allow') break;
        if (d) return this.block(q, { ...d, source: 'cname', ref: target });
      }
    }
    return r;
  }

  // --- blocked and local answers -----------------------------------------------------------------------------------

  special(name) {
    const s = this.settings.special;
    if (s.mozilla && name === 'use-application-dns.net') return { source: 'special', label: 'Firefox: keep using this resolver', reply: 'nxdomain' };
    if (s.relay && /^mask(-h2)?\.icloud\.com$/.test(name)) return { source: 'special', label: 'iCloud Private Relay off in this network', reply: 'nxdomain' };
    if (s.ddr && (name === 'resolver.arpa' || name.endsWith('.resolver.arpa'))) return { source: 'special', label: 'No switch to another encrypted DNS server', reply: 'nodata' };
    return null;
  }

  block(q, d) {
    const b = this.settings.blocking;
    const mode = d.reply || b.answer;
    const options = b.ede ? [wire.edeOption(15, d.source === 'schedule' ? d.label : `${d.label || ''}`.slice(0, 120))] : [];
    const rcode = mode === 'nxdomain' ? RCODE.NXDOMAIN : mode === 'refused' ? RCODE.REFUSED : 0;
    return { status: d.source, via: d.label || null, ref: d.ref || (d.rule && d.rule !== q.name ? d.rule : null), rcode, reply: this.synth(q, mode, b.ttl, options) };
  }

  synth(q, mode, ttl, options = []) {
    if (mode === 'nxdomain') return this.none(q, RCODE.NXDOMAIN, ttl, options);
    if (mode === 'refused') return wire.buildAnswer(q, { rcode: RCODE.REFUSED, options });
    const v4 = q.type === TYPES.A; const v6 = q.type === TYPES.AAAA;
    let ip = null;
    if (mode === 'null') ip = v4 ? '0.0.0.0' : v6 ? '::' : null;
    else if (mode === 'ip') ip = (v4 && this.settings.blocking.ip4) || (v6 && this.settings.blocking.ip6) || null;
    else if (mode !== 'nodata') ip = mode.split(',').find((x) => (v4 && net.isIPv4(x)) || (v6 && net.isIPv6(x))) || null; // ";reply=1.2.3.4"
    if (!ip) return this.none(q, 0, ttl, options);
    return wire.buildAnswer(q, { answers: [{ name: null, type: q.type, ttl, data: wire.ipBytes(ip) }], options });
  }
  none(q, rcode, ttl = 60, options = []) { return wire.buildAnswer(q, { rcode, aa: true, authority: [wire.negativeSoa(ttl)], options }); }
  localReply(q, answers) { return answers.length ? wire.buildAnswer(q, { aa: true, answers }) : this.none(q, 0); }

  // The rest of an alias that leads out of the house (your CNAME records, safe search)
  async follow(q, answers, target, c, st, info, safe = false) {
    if (q.type !== TYPES.A && q.type !== TYPES.AAAA) return { ...info, reply: this.localReply(q, safe ? [] : answers), rcode: 0 };
    const packet = wire.buildQuery(target, q.type);
    const inner = wire.parseQuery(packet);
    const r = safe ? await this.lookup(inner, st.profile) : await this.answer(inner, c, st, {}); // your own alias: its target follows the rules too
    const more = r.info ? r.info.addresses.map((ip) => ({ name: target, type: q.type, ttl: Math.min(300, r.info.minTtl), data: wire.ipBytes(ip) })) : [];
    return { ...info, reply: wire.buildAnswer(q, { answers: [...answers, ...more] }), rcode: 0 };
  }

  // --- looking up -----------------------------------------------------------------------------------------------------

  zoneFor(name) {
    const ip = this.zones.some((z) => z.nets) ? wire.reverseAddress(name) : null;
    return this.zones.find((z) => (z.domain && (name === z.domain || name.endsWith(`.${z.domain}`))) || (ip && z.nets && z.nets.check(ip))) || null;
  }

  async askPlain(server, packet) {
    const a = await askUdp(server.ip, server.port, packet, 4000);
    return a[2] & 0x02 ? askTcp(server.ip, server.port, packet, 4000) : a;
  }

  pool(list) {
    const key = JSON.stringify(list);
    let p = this.pools.get(key);
    if (!p) { p = new Pool(list, this.settings.upstream.strategy); this.pools.set(key, p); }
    return p;
  }
  mainPool() { return this.pool(this.settings.upstream.servers.filter((s) => s.enabled).map(({ address, name }) => ({ address, name }))); }

  lookup(q, profile) {
    if (profile.upstream) return this.cached(q, profile.upstream.join(), async (p) => { const r = await this.pool(profile.upstream.map((address) => ({ address }))).ask(p); return { raw: r.answer, via: r.server.name }; });
    return this.cached(q, '', (p) => this.recurse(p, q));
  }

  // Unbound; the fallback servers when it fails or takes very long (only if you turned that on)
  async recurse(packet, q) {
    const direct = this.recursor(packet).then((raw) => {
      const info = wire.inspect(raw);
      const forged = info.ede.some((e) => e.code >= 5 && e.code <= 12);
      if (info.rcode === RCODE.SERVFAIL && !forged) throw Object.assign(new Error('the lookup failed'), { raw });
      const by = this.settings.upstream.mode === 'forward' ? this.forwardedBy.get(`${q.name} ${q.type}`) || 'Forwarded' : 'Recursive';
      return { raw, info, via: by, dnssec: info.flags.ad ? 1 : forged ? 2 : 0 };
    });
    if (!this.settings.upstream.fallback || this.settings.upstream.mode === 'forward') {
      return direct.catch((e) => { if (e.raw) return { raw: e.raw, via: 'Recursive' }; throw e; });
    }
    const backup = () => this.mainPool().ask(packet).then((r) => ({ raw: r.answer, via: `${r.server.name} (fallback)` }));
    let timer;
    const slow = new Promise((resolve) => { timer = setTimeout(resolve, 3000); }).then(backup);
    try { return await Promise.any([direct.catch((e) => { clearTimeout(timer); return backup().catch(() => { throw e; }); }), slow]); } catch (e) { throw e.errors ? e.errors[0] : e; } finally { clearTimeout(timer); slow.catch(() => {}); }
  }

  // Cache, one lookup for several askers, old answers when the new one does not come
  async cached(q, where, ask) {
    const dnssec = !!(q.edns && q.edns.dnssec);
    const key = `${q.name} ${q.type} ${dnssec ? 1 : 0}${q.flags.cd ? 1 : 0} ${where}`;
    const { prefetch, stale } = this.settings.cache;
    const hit = this.cache.get(key);
    const serve = (e, age, status) => ({ status, via: e.via, info: e.info, dnssec: e.dnssec, rcode: e.info.rcode, reply: wire.adapt(e.raw, e.info, q, { age, minTtl: age ? 1 : 0, options: status === 'stale' ? [wire.edeOption(3)] : [] }) });
    if (hit && hit.state === 'fresh') {
      if (prefetch && hit.entry.hits > 1 && hit.age > hit.entry.ttl * 0.9 && !this.inflight.has(key)) this.fetch(q, key, dnssec, ask).catch(() => {});
      return serve(hit.entry, hit.age, 'cache');
    }
    const fresh = this.fetch(q, key, dnssec, ask);
    const usable = hit && stale && hit.entry.info.rcode === 0;
    try {
      const e = await (usable ? Promise.race([fresh, new Promise((_, no) => { setTimeout(() => no(new Error('slow')), 1800).unref(); })]) : fresh);
      if (usable && e.info.rcode === RCODE.SERVFAIL && e.dnssec !== 2) return serve(shorten(hit.entry), 0, 'stale');
      return { ...serve(e, 0, 'forwarded'), status: this.upstreamBlocked(e.info) ? 'upstream' : e.info.rcode === RCODE.SERVFAIL ? 'failed' : 'forwarded' };
    } catch (err) {
      fresh.catch(() => {});
      if (usable) return serve(shorten(hit.entry), 0, 'stale');
      throw err;
    }
  }

  fetch(q, key, dnssec, ask) {
    let p = this.inflight.get(key);
    if (p) return p;
    const packet = wire.buildQuery(q.name, q.type, { cd: q.flags.cd, dnssec });
    p = ask(packet).then((r) => {
      const info = r.info || wire.inspect(r.raw);
      const extra = { via: r.via, dnssec: r.dnssec ?? (info.flags.ad ? 1 : 0) };
      return this.cache.put(key, r.raw, info, extra) || { raw: r.raw, info, ...extra };
    }).finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  // Filtering servers answer 0.0.0.0 or say so in an extended error
  upstreamBlocked(info) { return info.ede.some((e) => e.code >= 15 && e.code <= 17) || (info.addresses.length > 0 && info.addresses.every((a) => a === '0.0.0.0' || a === '::')); }

  // Same decision a query would get, with every reason, for "Test a name"
  explain(name, type, ip) {
    const c = this.client(ip);
    const st = this.situation(c);
    const t = TYPES[type] || TYPES.A;
    return {
      client: { ip, name: c.name, mac: c.mac, groups: c.groups.map((g) => (this.settings.groups.find((x) => x.id === g) || {}).name).filter(Boolean) },
      active: blockingActive(this.settings) && !st.pause, offline: st.offline ? `${st.offline.from}–${st.offline.to}` : null,
      local: (this.local.records(name) || {}).from || null, auto: !!(this.auto && this.auto.has(name)), zone: (this.zoneFor(name) || {}).server || null, special: (this.special(name) || {}).label || null,
      decision: this.matcher.decide(name, t, st.profile), reasons: this.matcher.explain(name, wire.typeName(t), st.profile),
      safeSearch: st.profile.safeSearch ? safeSearchTarget(name) : null,
    };
  }
}

// An expired answer goes out with 30 seconds to live, so the client asks again soon
function shorten(e) {
  if (e.short) return e.short;
  const raw = Buffer.from(e.raw);
  for (const at of e.info.ttlAt) raw.writeUInt32BE(30, at);
  e.short = { ...e, raw };
  return e.short;
}

module.exports = { Core, CHECK_ZONE, plainIp };
