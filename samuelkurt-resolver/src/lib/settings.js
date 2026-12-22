'use strict';
// Settings: data/settings.json. Every value is checked here, so the engine can trust what it gets.
// strict (input from the panel): a bad value is refused with a message. Not strict (file on disk): it is dropped.
const fs = require('node:fs');
const crypto = require('node:crypto');
const { normDomain, isIp, normCidr, normMac, parseServer, formatServer, parseUpstream, lines, parseRegex, checkRegex, NetSet } = require('./validate');
const { LISTS, UPSTREAMS, SERVICES } = require('./catalog');
const { writeFile } = require('./lists');

const SCHEMA = 3;
const PRIVATE_NETS = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', 'fc00::/7', 'fe80::/10'];
const RECORD_TYPES = ['A', 'AAAA', 'CNAME', 'TXT', 'MX', 'SRV', 'PTR'];

function defaults() {
  return {
    schema: SCHEMA,
    timezone: '', // for schedules and the daily update; the panel fills in your browser's
    listen: { mode: 'auto', addresses: [] },
    access: { local: true, networks: [...PRIVATE_NETS] }, // local: every network the Umbrel itself is in
    upstream: { mode: 'recursive', servers: [], strategy: 'fastest', dnssec: true, fallback: false },
    ipv6: 'auto',
    cache: { size: 'medium', entries: 10000, minTtl: 0, maxTtl: 86400, prefetch: true, stale: true },
    rebindProtection: true,
    rebindExceptions: [],
    domain: { name: 'home.arpa', local: true, expand: true },
    domainNeeded: true,
    bogusPriv: true,
    ecs: false,
    routerNames: true, // ask the router what a device is called
    records: [],
    forwardZones: [],
    special: { mozilla: true, relay: true, ddr: true },
    rateLimit: { count: 1000, seconds: 60 },
    blocking: { enabled: true, answer: 'null', ip4: '', ip6: '', ttl: 10, ede: true, cname: true, pausedUntil: null, update: 'daily', updateHour: 4, lists: [], custom: [] },
    rules: [],
    groups: [{ id: 0, name: 'Default', enabled: true, comment: 'Every device that is in no other group', safeSearch: false, services: [], schedule: [], upstream: [] }],
    clients: [],
    privacy: { level: 0, database: true, days: 30, onlyAddresses: false, skipLocal: false, hideDomains: [], hideClients: [] },
    encrypted: { dot: false, dotPort: 853, doh: false, dohPort: 8453, hostname: '' },
    dhcp: { enabled: false, iface: '', start: '', end: '', netmask: '', router: '', lease: '24h', ipv6: false, rapidCommit: false, multiDns: false, ignoreUnknown: false, logging: false, hosts: [] },
    ntp: false,
    tokens: [],
  };
}

class SettingsError extends Error { constructor(m) { super(m); this.status = 400; } }
const bool = (v, d) => (typeof v === 'boolean' ? v : d);
const oneOf = (v, allowed, d) => (allowed.includes(v) ? v : d);
const text = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const int = (v, min, max, d) => { const n = Number(v); return v !== '' && v !== null && Number.isInteger(n) && n >= min && n <= max ? n : d; };
const arr = (v) => (Array.isArray(v) ? v : []);
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const newId = (prefix) => `${prefix}${crypto.randomBytes(6).toString('hex').slice(0, 11)}`;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

// Settings written by 0.1 and 0.2 (no "schema")
function migrate(s) {
  if (s.schema || (!s.localNames && !s.allow && !s.blocking)) return s;
  const o = { ...s, schema: SCHEMA };
  o.access = { local: true, networks: Array.isArray(s.allow) ? s.allow : [...PRIVATE_NETS] };
  o.cache = { size: s.cache, prefetch: s.prefetch, stale: s.serveExpired };
  o.records = arr(s.localNames).map((n) => ({ type: String(n.ip).includes(':') ? 'AAAA' : 'A', name: n.name, value: n.ip }));
  const b = obj(s.blocking);
  o.blocking = { ...b, update: b.autoUpdate === false ? 'off' : 'daily', lists: arr(b.lists), custom: arr(b.custom) };
  const skip = arr(b.bypass);
  if (skip.length) {
    o.groups = [defaults().groups[0], { id: 1, name: 'No blocking', enabled: true, comment: 'Devices that skipped blocking in version 0.2' }];
    o.clients = skip.map((c) => ({ match: c, name: '', groups: [1] }));
  }
  // 0.2 stored "query log off" for everyone who never looked at the setting, so it says nothing about what you want
  return o;
}

function normalise(input, { strict = false } = {}) {
  const s = migrate(obj(input));
  const d = defaults();
  const out = defaults();
  const bad = (msg) => { if (strict) throw new SettingsError(msg); };
  const each = (list, fn) => { const res = []; for (const x of arr(list)) { const r = fn(obj(x)); if (r) res.push(r); } return res; };

  const tz = text(s.timezone, 60);
  if (tz) { try { new Intl.DateTimeFormat('en', { timeZone: tz }); out.timezone = tz; } catch { bad(`Unknown time zone: ${tz}`); } }

  // --- network ---
  const L = obj(s.listen);
  out.listen.mode = oneOf(L.mode, ['auto', 'manual'], 'auto');
  out.listen.addresses = [...new Set(arr(L.addresses).map((a) => String(a).trim()).filter((a) => isIp(a.split('%')[0]) || (bad(`Not an IP address: ${a}`), false)))];
  if (out.listen.mode === 'manual' && !out.listen.addresses.length) bad('Pick at least one address to listen on, or use automatic.');
  const A = obj(s.access);
  out.access.local = bool(A.local, true);
  if (A.networks !== undefined) {
    out.access.networks = [];
    for (const l of lines(A.networks)) {
      const t = l.trim();
      if (!t || t[0] === '#') continue;
      const c = normCidr(t);
      if (!c) { bad(`Not a network (like 192.168.1.0/24): ${t}`); continue; }
      if (c.endsWith('/0')) { bad('0.0.0.0/0 or ::/0 would open the resolver to the whole internet. Such resolvers are found and abused within hours.'); continue; }
      out.access.networks.push(c);
    }
    out.access.networks = [...new Set(out.access.networks)];
  }
  out.ipv6 = oneOf(s.ipv6, ['auto', 'on', 'off'], 'auto');

  // --- upstream ---
  const U = obj(s.upstream);
  out.upstream.mode = oneOf(U.mode, ['recursive', 'forward'], 'recursive');
  out.upstream.strategy = oneOf(U.strategy, ['fastest', 'parallel', 'order', 'balance'], 'fastest');
  out.upstream.dnssec = bool(U.dnssec, true);
  out.upstream.fallback = bool(U.fallback, false);
  out.upstream.servers = each(U.servers, (x) => {
    const u = parseUpstream(x.address);
    if (!u) { bad(`Not a DNS server: ${x.address}. Examples: 9.9.9.9, tls://dns.quad9.net@9.9.9.9, https://dns.quad9.net/dns-query`); return null; }
    return { address: u.text, name: text(x.name, 60) || (u.proto === 'dns' ? u.text : u.host), enabled: bool(x.enabled, true) };
  }).filter((x, i, all) => all.findIndex((y) => y.address === x.address) === i);
  const usable = out.upstream.servers.some((x) => x.enabled);
  if (out.upstream.mode === 'forward' && !usable) { bad('Add at least one DNS server to forward to.'); out.upstream.mode = 'recursive'; }
  if (out.upstream.fallback && !usable) { bad('The fallback needs at least one DNS server that is switched on.'); out.upstream.fallback = false; }

  const C = obj(s.cache);
  out.cache = { size: oneOf(C.size, ['small', 'medium', 'large'], 'medium'), entries: int(C.entries, 0, 200000, d.cache.entries), minTtl: int(C.minTtl, 0, 3600, 0), maxTtl: int(C.maxTtl, 60, 604800, d.cache.maxTtl), prefetch: bool(C.prefetch, true), stale: bool(C.stale, true) };
  out.rebindProtection = bool(s.rebindProtection, true);
  const names = (list, opts) => { const r = []; for (const l of lines(list)) { const t = l.trim(); if (!t || t[0] === '#') continue; const n = normDomain(t.replace(/^\*\./, ''), opts); if (n) r.push(n); else bad(`Not a domain name: ${t}`); } return [...new Set(r)]; };
  out.rebindExceptions = names(s.rebindExceptions, { allowSingleLabel: true });

  // --- names at home ---
  const D = obj(s.domain);
  const dn = D.name === undefined ? d.domain.name : normDomain(String(D.name), { allowSingleLabel: true });
  if (!dn) bad(`Not a valid home domain: ${D.name}`);
  out.domain = { name: dn || d.domain.name, local: bool(D.local, true), expand: bool(D.expand, true) };
  out.domainNeeded = bool(s.domainNeeded, true);
  out.bogusPriv = bool(s.bogusPriv, true);
  out.ecs = bool(s.ecs, false);
  out.routerNames = bool(s.routerNames, true);
  out.records = each(s.records, (r) => {
    const type = String(r.type || '').toUpperCase();
    if (!RECORD_TYPES.includes(type)) { bad(`Records of type ${r.type} are not supported`); return null; }
    let raw = text(r.name, 260);
    if (type === 'PTR' && isIp(raw)) raw = require('./wire').reverseName(raw);
    const wild = raw.startsWith('*.');
    const name = normDomain(wild ? raw.slice(2) : raw, { allowSingleLabel: true });
    if (!name) { bad(`Not a valid name: ${r.name}`); return null; }
    let value = text(r.value, 2000);
    if ((type === 'A' && !(isIp(value) && !value.includes(':'))) || (type === 'AAAA' && !(isIp(value) && value.includes(':')))) { bad(`${r.name}: "${value}" is not an ${type === 'A' ? 'IPv4' : 'IPv6'} address`); return null; }
    if (type === 'CNAME' || type === 'PTR') { value = normDomain(value, { allowSingleLabel: true }); if (!value) { bad(`${r.name}: "${r.value}" is not a valid target name`); return null; } }
    if (type === 'CNAME' && value === name) { bad(`${r.name} cannot point to itself`); return null; }
    if (type === 'MX' && !/^\d{1,5}\s+\S+$/.test(value)) { bad(`${r.name}: write MX like "10 mail.home.arpa"`); return null; }
    if (type === 'SRV' && !/^\d{1,5}\s+\d{1,5}\s+\d{1,5}\s+\S+$/.test(value)) { bad(`${r.name}: write SRV like "0 5 5060 sip.home.arpa" (priority, weight, port, host)`); return null; }
    if ((type === 'MX' || type === 'SRV') && (value.split(/\s+/).slice(0, -1).some((n) => Number(n) > 65535) || !normDomain(value.split(/\s+/).pop(), { allowSingleLabel: true }))) { bad(`${r.name}: "${value}" is not valid`); return null; }
    if (type === 'TXT' && !value) { bad(`${r.name}: the text is empty`); return null; }
    return { type, name: wild ? `*.${name}` : name, value, ttl: int(r.ttl, 0, 604800, 300) };
  });
  for (const r of out.records) if (r.type === 'CNAME' && out.records.some((x) => x !== r && x.name === r.name)) { bad(`${r.name} has a CNAME, so it cannot have other records as well`); }
  out.forwardZones = each(s.forwardZones, (z) => {
    const domain = z.domain ? normDomain(String(z.domain), { allowSingleLabel: true }) : null;
    const cidr = z.network ? normCidr(String(z.network)) : null;
    const server = parseServer(String(z.server || ''));
    if (z.domain && !domain) { bad(`Not a valid domain: ${z.domain}`); return null; }
    if (z.network && !cidr) { bad(`Not a network: ${z.network}`); return null; }
    if (!domain && !cidr) { bad('Enter a domain or a network to forward'); return null; }
    if (!server) { bad(`Not a server address: ${z.server}`); return null; }
    return { domain: domain || '', network: cidr || '', server: formatServer(server) };
  });

  // --- blocking ---
  const S = obj(s.special);
  out.special = { mozilla: bool(S.mozilla, true), relay: bool(S.relay, true), ddr: bool(S.ddr, true) };
  const R = obj(s.rateLimit);
  out.rateLimit = { count: int(R.count, 0, 1000000, d.rateLimit.count), seconds: int(R.seconds, 1, 3600, d.rateLimit.seconds) };
  const B = obj(s.blocking);
  const ob = out.blocking;
  ob.enabled = bool(B.enabled, true);
  ob.answer = oneOf(B.answer, ['null', 'nxdomain', 'nodata', 'refused', 'ip'], 'null');
  for (const [k, v6] of [['ip4', false], ['ip6', true]]) { const v = text(B[k]); if (v && !(isIp(v) && v.includes(':') === v6)) bad(`Not an ${v6 ? 'IPv6' : 'IPv4'} address: ${v}`); else ob[k] = v; }
  if (ob.answer === 'ip' && !ob.ip4 && !ob.ip6) { bad('Enter the address blocked names should lead to.'); ob.answer = 'null'; }
  ob.ttl = int(B.ttl, 0, 86400, d.blocking.ttl);
  ob.ede = bool(B.ede, true);
  ob.cname = bool(B.cname, true);
  ob.update = oneOf(B.update, ['daily', 'weekly', 'off'], 'daily');
  ob.updateHour = int(B.updateHour, 0, 23, 4);
  ob.pausedUntil = B.pausedUntil === 'forever' ? 'forever' : (typeof B.pausedUntil === 'string' && Date.parse(B.pausedUntil) > 0 ? new Date(B.pausedUntil).toISOString() : null);

  out.groups = [];
  for (const g0 of [obj(arr(s.groups).find((g) => g && g.id === 0)), ...arr(s.groups).filter((g) => g && g.id !== 0)]) {
    const g = obj(g0);
    const id = out.groups.length === 0 ? 0 : g.id;
    if (!Number.isInteger(id) || id < 0 || out.groups.some((x) => x.id === id)) { bad('A group has no valid number'); continue; }
    const name = text(g.name, 60) || (id === 0 ? 'Default' : '');
    if (!name) { bad('Give the group a name'); continue; }
    if (out.groups.some((x) => x.name.toLowerCase() === name.toLowerCase())) { bad(`There is already a group "${name}"`); continue; }
    const schedule = each(g.schedule, (w) => {
      const days = [...new Set(arr(w.days).map(Number).filter((n) => n >= 0 && n <= 6 && Number.isInteger(n)))].sort();
      if (!days.length || !TIME.test(w.from) || !TIME.test(w.to)) { bad(`Schedule of "${name}": pick days and a time from and to`); return null; }
      return { days, from: w.from, to: w.to, action: oneOf(w.action, ['offline', 'services', 'pause'], 'offline') };
    });
    const upstream = lines(g.upstream).map((u) => u.trim()).filter(Boolean).map((u) => { const p = parseUpstream(u); if (!p) bad(`Group "${name}": not a DNS server: ${u}`); return p && p.text; }).filter(Boolean);
    out.groups.push({ id, name, enabled: bool(g.enabled, true), comment: g.comment === undefined && id === 0 ? d.groups[0].comment : text(g.comment), safeSearch: bool(g.safeSearch, false), services: [...new Set(arr(g.services))].filter((x) => SERVICES[x]), schedule, upstream });
  }
  const ids = new Set(out.groups.map((g) => g.id));
  const groupsOf = (x) => (Array.isArray(x.groups) ? [...new Set(x.groups.map(Number))].filter((g) => ids.has(g)) : [0]);

  ob.lists = each(B.lists, (l) => {
    let url;
    try { url = new URL(String(l.url).trim()); } catch { bad(`Not a web address: ${l.url}`); return null; }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') { bad(`Only http and https addresses work: ${url.href}`); return null; }
    return {
      id: /^[a-f0-9]{12}$/.test(l.id) ? l.id : crypto.createHash('sha256').update(url.href).digest('hex').slice(0, 12),
      url: url.href, name: text(l.name, 80) || url.hostname, kind: oneOf(l.kind, ['block', 'allow'], 'block'), enabled: bool(l.enabled, true),
      subdomains: oneOf(l.subdomains, ['auto', 'yes', 'no'], 'auto'), groups: groupsOf(l), comment: text(l.comment),
      count: Number.isFinite(l.count) ? l.count : null, skipped: Number.isFinite(l.skipped) ? l.skipped : 0, format: l.format === SCHEMA ? SCHEMA : null,
      updatedAt: text(l.updatedAt) || null, checkedAt: text(l.checkedAt) || null, error: text(l.error) || null, etag: text(l.etag) || null, lastModified: text(l.lastModified) || null,
    };
  });
  for (let i = ob.lists.length - 1; i > 0; i--) if (ob.lists.findIndex((x) => x.id === ob.lists[i].id) < i) { bad(`This list is already there: ${ob.lists[i].url}`); ob.lists.splice(i, 1); }
  ob.custom = each(B.custom, (c) => {
    if (!/^c[a-f0-9]{11}$/.test(c.id)) { bad('A list of your own has no valid id'); return null; }
    if (!text(c.name)) { bad('Give the list a name'); return null; }
    return { id: c.id, name: text(c.name, 80), kind: oneOf(c.kind, ['block', 'allow'], 'block'), enabled: bool(c.enabled, true), subdomains: oneOf(c.subdomains, ['auto', 'yes', 'no'], 'auto'), groups: groupsOf(c), comment: text(c.comment), count: int(c.count, 0, 1e9, 0), skipped: int(c.skipped, 0, 1e9, 0), format: c.format === SCHEMA ? SCHEMA : null, updatedAt: text(c.updatedAt) || null };
  });
  out.rules = each(s.rules, (r) => {
    const kind = oneOf(r.kind, ['allow', 'deny'], 'deny');
    let type = oneOf(r.type, ['exact', 'wildcard', 'regex'], 'exact');
    let value = text(r.value, 1000);
    if (type === 'regex') { try { (strict ? checkRegex : parseRegex)(value); } catch (e) { bad(`${value}: ${e.message}`); return null; } } else {
      if (value.startsWith('*.')) { type = 'wildcard'; value = value.slice(2); }
      const n = normDomain(value, { allowSingleLabel: true });
      if (!n) { bad(`Not a domain name: ${value}`); return null; }
      value = n;
    }
    return { id: /^r[a-f0-9]{11}$/.test(r.id) ? r.id : newId('r'), kind, type, value, enabled: bool(r.enabled, true), comment: text(r.comment), groups: groupsOf(r) };
  });
  for (let i = out.rules.length - 1; i > 0; i--) if (out.rules.findIndex((x) => x.kind === out.rules[i].kind && x.type === out.rules[i].type && x.value === out.rules[i].value) < i) { bad(`There is already a rule for ${out.rules[i].value}`); out.rules.splice(i, 1); }
  out.clients = each(s.clients, (c) => {
    const t = text(c.match || c.id, 260);
    let match = normMac(t);
    if (!match && normCidr(t)) match = normCidr(t).replace(/\/32$/, '').replace(/^(.*:.*)\/128$/, '$1');
    if (!match) match = normDomain(t, { allowSingleLabel: true });
    if (!match) { bad(`"${t}" is not an IP address, network, MAC address or device name`); return null; }
    return { match, name: text(c.name, 60), comment: text(c.comment), groups: groupsOf(c) };
  });
  for (let i = out.clients.length - 1; i > 0; i--) if (out.clients.findIndex((x) => x.match === out.clients[i].match) < i) { bad(`${out.clients[i].match} is listed twice`); out.clients.splice(i, 1); }

  // --- privacy, encrypted DNS, DHCP ---
  const P = obj(s.privacy);
  out.privacy = { level: int(P.level, 0, 3, 0), database: bool(P.database, true), days: int(P.days, 1, 3650, d.privacy.days), onlyAddresses: bool(P.onlyAddresses, false), skipLocal: bool(P.skipLocal, false), hideDomains: names(P.hideDomains, { allowSingleLabel: true }), hideClients: [] };
  for (const l of lines(P.hideClients)) { const t = l.trim(); if (!t) continue; if (isIp(t)) out.privacy.hideClients.push(t); else bad(`Not an IP address: ${t}`); }
  const E = obj(s.encrypted);
  const host = text(E.hostname, 253) ? normDomain(E.hostname) : '';
  if (host === null) bad(`Not a valid host name: ${E.hostname}`);
  out.encrypted = { dot: bool(E.dot, false), dotPort: int(E.dotPort, 1, 65535, 853), doh: bool(E.doh, false), dohPort: int(E.dohPort, 1, 65535, 8453), hostname: host || '' };
  if ([53, 80, 443, 3990].includes(out.encrypted.dohPort)) { bad(`Port ${out.encrypted.dohPort} is used by the Umbrel itself; pick another one`); out.encrypted.dohPort = 8453; }
  const H = obj(s.dhcp);
  const ip4 = (k, label) => { const v = text(H[k]); if (v && !(isIp(v) && !v.includes(':'))) { bad(`DHCP: ${label} is not an IPv4 address: ${v}`); return ''; } return v; };
  out.dhcp = {
    enabled: bool(H.enabled, false), iface: /^[a-zA-Z0-9_.-]{0,15}$/.test(text(H.iface)) ? text(H.iface) : '', start: ip4('start', 'first address'), end: ip4('end', 'last address'), netmask: ip4('netmask', 'netmask'), router: ip4('router', 'router'),
    lease: /^(\d{1,6}[smhdw]?|infinite)$/.test(text(H.lease)) ? text(H.lease) : (H.lease ? (bad(`DHCP: lease time like 24h, 45m or 7d, not "${H.lease}"`), '24h') : '24h'),
    ipv6: bool(H.ipv6, false), rapidCommit: bool(H.rapidCommit, false), multiDns: bool(H.multiDns, false), ignoreUnknown: bool(H.ignoreUnknown, false), logging: bool(H.logging, false),
    hosts: each(H.hosts, (h) => {
      const mac = normMac(h.mac); const ip = text(h.ip); const name = text(h.name) ? normDomain(h.name, { allowSingleLabel: true }) : '';
      if (!mac) { bad(`DHCP: not a MAC address: ${h.mac}`); return null; }
      if (ip && !(isIp(ip) && !ip.includes(':'))) { bad(`DHCP: not an IPv4 address: ${ip}`); return null; }
      if (name === null || (name && name.includes('.'))) { bad(`DHCP: "${h.name}" is not a simple device name (letters, digits, -)`); return null; }
      if (!ip && !name) { bad(`DHCP: enter an address or a name for ${mac}`); return null; }
      return { mac, ip, name };
    }),
  };
  for (const k of ['mac', 'ip']) { const seen = new Set(); for (const h of out.dhcp.hosts) { if (h[k] && seen.has(h[k])) bad(`DHCP: ${h[k]} is reserved twice`); seen.add(h[k]); } }
  if (out.dhcp.enabled) {
    const { start, end, router } = out.dhcp;
    const n = (ip) => ip.split('.').reduce((a, b) => a * 256 + Number(b), 0);
    if (!start || !end || !router) { bad('DHCP needs the first address, the last address and the router.'); out.dhcp.enabled = false; } else if (n(start) > n(end)) { bad('DHCP: the first address must be lower than the last one.'); out.dhcp.enabled = false; }
  }
  out.ntp = bool(s.ntp, false);
  out.tokens = each(s.tokens, (t) => (/^[a-f0-9]{64}$/.test(t.hash) && /^t[a-f0-9]{11}$/.test(t.id) ? { id: t.id, name: text(t.name, 60) || 'Token', hash: t.hash, write: bool(t.write, false), createdAt: text(t.createdAt) || null } : null));
  return out;
}

class Settings {
  constructor(file) { this.file = file; this.value = defaults(); this.fresh = true; }

  load() {
    let raw;
    try { raw = JSON.parse(fs.readFileSync(this.file, 'utf8')); this.fresh = false; } catch (e) {
      if (e.code !== 'ENOENT') {
        // never lose the only copy: keep the unreadable file next to the new one
        console.error(`settings: ${this.file} could not be read (${e.message}); using defaults`);
        try { fs.copyFileSync(this.file, `${this.file}.broken`); } catch { /* nothing to keep */ }
      }
      this.value = defaults();
      return this.value;
    }
    if (!raw.schema && Object.keys(raw).length) { try { fs.copyFileSync(this.file, `${this.file}.v0.2`); } catch { /* read-only folder */ } }
    this.value = normalise(raw);
    return this.value;
  }

  save(next) {
    this.value = normalise(next);
    writeFile(this.file, `${JSON.stringify(this.value, null, 1)}\n`);
    return this.value;
  }

  // Takes whole sections from the panel, checks them strictly and stores the result.
  update(patch) { return this.save(normalise({ ...this.value, ...patch }, { strict: true })); }
}

// Blocking is on and not paused
function blockingActive(s, now = Date.now()) {
  const p = s.blocking.pausedUntil;
  return s.blocking.enabled && !(p && (p === 'forever' || Date.parse(p) > now));
}

module.exports = { Settings, normalise, defaults, blockingActive, newId, SettingsError, SCHEMA, PRIVATE_NETS, RECORD_TYPES, LISTS, UPSTREAMS, SERVICES, NetSet };
