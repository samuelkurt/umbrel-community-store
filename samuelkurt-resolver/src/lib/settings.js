'use strict';
// Settings: data/settings.json. Every value is checked here, so the config generator can trust what it gets.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { normDomain, isIp, normCidr, lines } = require('./validate');

const PRIVATE_NETS = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', 'fc00::/7', 'fe80::/10'];

const PRESETS = [
  { name: 'StevenBlack Unified hosts', url: 'https://raw.githubusercontent.com/StevenBlack/hosts/master/hosts', note: 'Ads and malware, about 90,000 domains' },
  { name: 'HaGeZi Light', url: 'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/light-onlydomains.txt', note: 'Basic protection, rarely breaks anything, about 90,000 domains' },
  { name: 'HaGeZi Normal', url: 'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/multi-onlydomains.txt', note: 'Ads, tracking, phishing, malware, about 180,000 domains' },
  { name: 'HaGeZi Pro', url: 'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/pro-onlydomains.txt', note: 'Stricter, about 240,000 domains' },
];

function defaults() {
  return {
    listen: { mode: 'auto', addresses: [] },
    allow: [...PRIVATE_NETS],
    ipv6: 'auto',
    cache: 'medium',
    prefetch: true,
    serveExpired: true,
    rebindProtection: true,
    rebindExceptions: [],
    queryLog: false,
    localNames: [],
    forwardZones: [],
    // lists: from the internet ({ url, kind: block|allow }); custom: your own lists (entries in data/custom/<id>.txt)
    blocking: { enabled: false, answer: 'null', autoUpdate: true, lists: [], custom: [], bypass: [], pausedUntil: null },
  };
}

class SettingsError extends Error {
  constructor(message) { super(message); this.status = 400; }
}
const fail = (m) => { throw new SettingsError(m); };

const bool = (v, d) => (typeof v === 'boolean' ? v : d);
const oneOf = (v, allowed, d) => (allowed.includes(v) ? v : d);

// strict: throw on bad entries (input from the panel); not strict: drop them (file from an older version or edited by hand)
function normalise(input, { strict = false } = {}) {
  const d = defaults();
  const s = input && typeof input === 'object' ? input : {};
  const out = defaults();
  const bad = (msg) => { if (strict) fail(msg); };

  const listen = s.listen || {};
  out.listen.mode = oneOf(listen.mode, ['auto', 'manual'], d.listen.mode);
  out.listen.addresses = [];
  for (const a of Array.isArray(listen.addresses) ? listen.addresses : []) {
    if (isIp(a)) out.listen.addresses.push(String(a).trim());
    else bad(`Not an IP address: ${a}`);
  }
  out.listen.addresses = [...new Set(out.listen.addresses)];
  if (out.listen.mode === 'manual' && out.listen.addresses.length === 0) bad('Pick at least one address to listen on, or use automatic.');

  if (Array.isArray(s.allow) || typeof s.allow === 'string') {
    out.allow = [];
    for (const l of lines(s.allow)) {
      if (!l.trim() || l.trim().startsWith('#')) continue;
      const c = normCidr(l);
      if (c) out.allow.push(c); else bad(`Not a network (like 192.168.1.0/24): ${l.trim()}`);
    }
    out.allow = [...new Set(out.allow)];
  }

  out.ipv6 = oneOf(s.ipv6, ['auto', 'on', 'off'], d.ipv6);
  out.cache = oneOf(s.cache, ['small', 'medium', 'large'], d.cache);
  out.prefetch = bool(s.prefetch, d.prefetch);
  out.serveExpired = bool(s.serveExpired, d.serveExpired);
  out.rebindProtection = bool(s.rebindProtection, d.rebindProtection);
  out.queryLog = bool(s.queryLog, d.queryLog);

  out.rebindExceptions = [];
  for (const l of lines(s.rebindExceptions)) {
    if (!l.trim()) continue;
    const dom = normDomain(l, { allowSingleLabel: true });
    if (dom) out.rebindExceptions.push(dom); else bad(`Not a domain name: ${l.trim()}`);
  }
  out.rebindExceptions = [...new Set(out.rebindExceptions)];

  out.localNames = [];
  const seenNames = new Set();
  for (const e of Array.isArray(s.localNames) ? s.localNames : []) {
    const name = normDomain(e && e.name, { allowSingleLabel: true });
    const ip = e && isIp(e.ip) ? String(e.ip).trim() : null;
    if (!name) { bad(`Not a valid name: ${e && e.name}`); continue; }
    if (!ip) { bad(`Not an IP address for ${name}: ${e && e.ip}`); continue; }
    const key = `${name} ${ip}`;
    if (seenNames.has(key)) continue;
    seenNames.add(key);
    out.localNames.push({ name, ip });
  }

  out.forwardZones = [];
  for (const e of Array.isArray(s.forwardZones) ? s.forwardZones : []) {
    const domain = normDomain(e && e.domain, { allowSingleLabel: true });
    const server = e && isIp(e.server) ? String(e.server).trim() : null;
    if (!domain) { bad(`Not a valid domain: ${e && e.domain}`); continue; }
    if (!server) { bad(`Not an IP address for ${domain}: ${e && e.server}`); continue; }
    if (out.forwardZones.some((z) => z.domain === domain)) { bad(`${domain} is listed twice`); continue; }
    out.forwardZones.push({ domain, server });
  }

  const b = s.blocking || {};
  out.blocking.enabled = bool(b.enabled, d.blocking.enabled);
  out.blocking.answer = oneOf(b.answer, ['null', 'nxdomain'], d.blocking.answer);
  out.blocking.autoUpdate = bool(b.autoUpdate, d.blocking.autoUpdate);
  out.blocking.pausedUntil = typeof b.pausedUntil === 'string' && Date.parse(b.pausedUntil) > 0 ? new Date(b.pausedUntil).toISOString() : null;
  out.blocking.lists = [];
  for (const l of Array.isArray(b.lists) ? b.lists : []) {
    let url;
    try { url = new URL(String(l && l.url).trim()); } catch { bad(`Not a web address: ${l && l.url}`); continue; }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') { bad(`Only http and https addresses work: ${url.href}`); continue; }
    if (out.blocking.lists.some((x) => x.url === url.href)) { bad(`This list is already there: ${url.href}`); continue; }
    const id = typeof l.id === 'string' && /^[a-f0-9]{12}$/.test(l.id) ? l.id : crypto.createHash('sha256').update(url.href).digest('hex').slice(0, 12);
    out.blocking.lists.push({
      id,
      url: url.href,
      name: (typeof l.name === 'string' && l.name.trim() ? l.name.trim() : url.hostname).slice(0, 80),
      kind: oneOf(l.kind, ['block', 'allow'], 'block'),
      enabled: bool(l.enabled, true),
      // filled in by the downloader
      count: Number.isFinite(l.count) ? l.count : null,
      updatedAt: typeof l.updatedAt === 'string' ? l.updatedAt : null,
      checkedAt: typeof l.checkedAt === 'string' ? l.checkedAt : null,
      error: typeof l.error === 'string' ? l.error : null,
      etag: typeof l.etag === 'string' ? l.etag : null,
      lastModified: typeof l.lastModified === 'string' ? l.lastModified : null,
    });
  }
  out.blocking.custom = [];
  for (const c of Array.isArray(b.custom) ? b.custom : []) {
    if (!c || typeof c.id !== 'string' || !/^c[a-f0-9]{11}$/.test(c.id)) { bad('A custom list has no valid id'); continue; }
    if (out.blocking.custom.some((x) => x.id === c.id)) continue;
    const name = typeof c.name === 'string' ? c.name.trim().slice(0, 80) : '';
    if (!name) { bad('Give the list a name'); continue; }
    out.blocking.custom.push({
      id: c.id,
      name,
      kind: oneOf(c.kind, ['block', 'allow'], 'block'),
      enabled: bool(c.enabled, true),
      count: Number.isFinite(c.count) ? c.count : 0,
      updatedAt: typeof c.updatedAt === 'string' ? c.updatedAt : null,
    });
  }
  // Devices that skip the blocklists. Each must lie inside an allowed network: a bypass entry is also an access rule,
  // and must never let in an address that the allowed networks keep out.
  out.blocking.bypass = [];
  const allowed = new net.BlockList();
  for (const a of out.allow) { const [ip, bits] = a.split('/'); allowed.addSubnet(ip, Number(bits), ip.includes(':') ? 'ipv6' : 'ipv4'); }
  for (const l of lines(b.bypass)) {
    const t = l.trim();
    if (!t || t.startsWith('#')) continue;
    const c = normCidr(t);
    if (!c) { bad(`Not an address or network: ${t}`); continue; }
    const [ip] = c.split('/');
    if (!allowed.check(ip, ip.includes(':') ? 'ipv6' : 'ipv4')) { bad(`${t} is not in the allowed networks (Settings)`); continue; }
    if (!out.blocking.bypass.includes(c)) out.blocking.bypass.push(c);
  }
  return out;
}

class Settings {
  constructor(file) {
    this.file = file;
    this.value = defaults();
  }

  load() {
    try {
      this.value = normalise(JSON.parse(fs.readFileSync(this.file, 'utf8')));
    } catch (e) {
      if (e.code !== 'ENOENT') console.error(`settings: ${this.file} could not be read (${e.message}); using defaults`);
      this.value = defaults();
    }
    return this.value;
  }

  save(next) {
    this.value = normalise(next);
    const tmp = `${this.file}.tmp`;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(this.value, null, 2) + '\n');
    fs.renameSync(tmp, this.file);
    return this.value;
  }

  // Merge a partial update from the panel (checked strictly) into the current settings.
  update(patch) {
    const merged = { ...this.value, ...patch };
    if (patch.blocking) merged.blocking = { ...this.value.blocking, ...patch.blocking };
    if (patch.listen) merged.listen = { ...this.value.listen, ...patch.listen };
    const checked = normalise(merged, { strict: true });
    return this.save(checked);
  }
}

// a new id for a custom list
function customId() { return `c${crypto.randomBytes(6).toString('hex').slice(0, 11)}`; }

module.exports = { Settings, normalise, defaults, SettingsError, PRESETS, PRIVATE_NETS, customId };
