'use strict';
// Home Resolver panel. Runs in host networking next to the Unbound container, bound to 127.0.0.1 only;
// umbrelOS's app gateway (umbreld, on the host) forwards the app tile to it and puts the Umbrel login in front.
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Settings, PRESETS, defaults, normalise, customId } = require('./lib/settings');
const { Resolver } = require('./lib/resolver');
const { Stats } = require('./lib/stats');
const { parseStats } = require('./lib/control');
const { query, TYPES } = require('./lib/dnsquery');
const blocklists = require('./lib/blocklists');
const { normDomain } = require('./lib/validate');
const activity = require('./lib/activity');
const { blockingActive, CHECK_ZONE } = require('./lib/confgen');

const VERSION = '0.2.0';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data-dev'));
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 3991);
const SOCKET = process.env.CONTROL_SOCKET || path.join(DATA_DIR, 'run', 'control.sock');
const LOG_FILE = process.env.UNBOUND_LOG || path.join(DATA_DIR, 'log', 'unbound.log');
const DNS_SERVER = process.env.DNS_SERVER || '127.0.0.1';
const DNS_PORT = Number(process.env.DNS_PORT || 53);
const PUBLIC = path.join(__dirname, 'public');

const settings = new Settings(path.join(DATA_DIR, 'settings.json'));
settings.load();
const resolver = new Resolver({ dataDir: DATA_DIR, socketPath: SOCKET, logFile: LOG_FILE, settings, dnsPort: DNS_PORT });
const stats = new Stats(path.join(DATA_DIR, 'stats.json'));

// --- blocklist downloads ------------------------------------------------------------------------------------------

let updating = null;
function updateLists(opts = {}) {
  if (!updating) updating = doUpdateLists(opts).finally(() => { updating = null; });
  return updating;
}

async function doUpdateLists({ ids = null, force = false } = {}) {
  const todo = settings.value.blocking.lists.filter((l) => (ids ? ids.includes(l.id) : l.enabled));
  const meta = new Map();
  let changed = false;
  for (const l of todo) {
    const now = new Date().toISOString();
    try {
      const cached = resolver.lists.read(l.id);
      const r = await blocklists.download(l.url, force || !cached ? {} : { etag: l.etag, lastModified: l.lastModified });
      if (r.notModified) { meta.set(l.id, { checkedAt: now, error: null }); continue; }
      const { domains } = blocklists.parse(r.text);
      const unique = [...new Set(domains)];
      if (!unique.length) throw new Error('no domain names found in this list');
      resolver.lists.write(l.id, unique);
      meta.set(l.id, { count: unique.length, updatedAt: now, checkedAt: now, error: null, etag: r.etag || null, lastModified: r.lastModified || null });
      changed = true;
    } catch (e) {
      meta.set(l.id, { checkedAt: now, error: e.message });
    }
  }
  // the settings may have been edited while downloading: patch only the download fields of lists that still exist
  const cur = settings.value;
  settings.save({ ...cur, blocking: { ...cur.blocking, lists: cur.blocking.lists.map((l) => (meta.has(l.id) ? { ...l, ...meta.get(l.id) } : l)) } });
  resolver.lists.prune(settings.value.blocking.lists.map((l) => l.id));
  let applied = null;
  if (changed && settings.value.blocking.enabled) applied = await resolver.apply();
  return { lists: settings.value.blocking.lists, applied };
}

function listsDue() {
  const b = settings.value.blocking;
  if (!b.enabled) return false;
  const dayAgo = Date.now() - 24 * 3600 * 1000;
  return b.lists.some((l) => l.enabled && (!fs.existsSync(resolver.lists.file(l.id)) || (b.autoUpdate && (!l.checkedAt || Date.parse(l.checkedAt) < dayAgo))));
}

// --- HTTP ---------------------------------------------------------------------------------------------------------

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

function readJson(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, 'Too much data')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!size) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new HttpError(400, 'Not valid JSON')); }
    });
    req.on('error', reject);
  });
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin' });
  res.end(data);
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = path.join(PUBLIC, path.normalize(rel));
  if (!file.startsWith(PUBLIC + path.sep) || !MIME[path.extname(file)]) return send(res, 404, 'Not found', 'text/plain');
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, 'Not found', 'text/plain');
    res.writeHead(200, { 'content-type': MIME[path.extname(file)], 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'self'; img-src 'self' data: http://*.hr-check.home.arpa https://*.hr-check.home.arpa; style-src 'self'; script-src 'self'; frame-ancestors 'self'" });
    res.end(data);
  });
}

const isTailscale = (ip, iface) => /^tailscale|^ts\d/.test(iface || '') || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip) || /^fd7a:115c:a1e0:/i.test(ip);

// The addresses devices should use as DNS server, home network first, then IPv6, then Tailscale.
function dnsAddresses(built) {
  const byIp = new Map(built.addrs.map((a) => [a.address, a]));
  const out = built.listen.filter((ip) => ip !== '::1').map((ip) => {
    const a = byIp.get(ip) || { iface: null, family: ip.includes(':') ? 6 : 4 };
    const kind = isTailscale(ip, a.iface) ? 'tailscale' : a.family === 6 ? 'ipv6' : 'lan';
    return { address: ip, iface: a.iface, family: a.family, kind };
  });
  const rank = { lan: 0, ipv6: 1, tailscale: 2 };
  return out.sort((x, y) => rank[x.kind] - rank[y.kind]);
}

async function overview() {
  const st = await resolver.status();
  const built = resolver.build();
  const s = settings.value;
  const addrs = dnsAddresses(built);
  return {
    version: VERSION,
    unbound: st,
    stats: stats.summary(),
    series: stats.series(),
    listen: built.listen,
    addresses: addrs,
    primary: (addrs.find((a) => a.kind === 'lan') || addrs[0] || {}).address || null,
    ipv6: built.ipv6,
    blocking: {
      enabled: s.blocking.enabled, active: blockingActive(s), pausedUntil: s.blocking.pausedUntil, info: built.block,
      lists: s.blocking.lists.filter((l) => l.enabled).length + s.blocking.custom.filter((c) => c.enabled).length, bypass: s.blocking.bypass.length,
    },
    queryLog: s.queryLog,
    lastApply: resolver.lastApply,
  };
}

// Device names for client addresses: reverse lookups through Unbound (local names, the router's domain), kept 10 min.
const names = new Map();
async function clientName(ip) {
  const hit = names.get(ip);
  if (hit && hit.until > Date.now()) return hit.name;
  let name = null;
  try {
    const r = await query(reverseName(ip), 'PTR', { server: DNS_SERVER, port: DNS_PORT, timeout: 2500 });
    const ptr = r.answer.find((a) => a.type === 'PTR');
    if (ptr) name = ptr.data.replace(/\.$/, '');
  } catch { /* no name */ }
  names.set(ip, { name, until: Date.now() + 10 * 60 * 1000 });
  return name;
}
async function withNames(ips) {
  const uniq = [...new Set(ips)].slice(0, 60);
  const res = await Promise.all(uniq.map(async (ip) => [ip, await clientName(ip)]));
  return Object.fromEntries(res);
}

// Change settings and apply them; if Unbound refuses them, the previous settings are saved back.
async function changeSettings(patch) {
  const before = settings.value;
  settings.update(patch);
  try {
    return { settings: settings.value, applied: await resolver.apply() };
  } catch (e) {
    settings.save(before);
    throw e;
  }
}

const routes = {
  'GET /api/overview': async () => overview(),

  'GET /api/settings': async () => {
    const built = resolver.build();
    return { settings: settings.value, addresses: built.addrs, listen: built.listen, ipv6: built.ipv6, block: built.block, presets: PRESETS, defaults: defaults() };
  },

  'PUT /api/settings': async (req) => {
    const body = await readJson(req);
    const allowed = ['listen', 'allow', 'ipv6', 'cache', 'prefetch', 'serveExpired', 'rebindProtection', 'rebindExceptions', 'queryLog', 'localNames', 'forwardZones'];
    const patch = {};
    for (const k of allowed) if (k in body) patch[k] = body[k];
    return changeSettings(patch);
  },

  'PUT /api/blocking': async (req) => {
    const body = await readJson(req);
    const cur = settings.value.blocking;
    const next = { ...cur };
    for (const k of ['enabled', 'answer', 'autoUpdate', 'bypass']) if (k in body) next[k] = body[k];
    if (Array.isArray(body.lists)) {
      // keep download data of lists that stay
      const byUrl = new Map(cur.lists.map((l) => [l.url, l]));
      next.lists = body.lists.map((l) => {
        let url = l && l.url;
        try { url = new URL(String(url).trim()).href; } catch { /* settings.js reports it */ }
        return { ...(byUrl.get(url) || {}), url, name: l.name, kind: l.kind, enabled: l.enabled !== false };
      });
    }
    if (Array.isArray(body.custom)) {
      // only name, kind and on/off here; the entries have their own call
      const byId = new Map(cur.custom.map((c) => [c.id, c]));
      next.custom = body.custom.filter((c) => c && byId.has(c.id)).map((c) => ({ ...byId.get(c.id), name: c.name, kind: c.kind, enabled: c.enabled !== false }));
    }
    const result = await changeSettings({ blocking: next });
    // lists that are on but were never downloaded: fetch them now, then apply again
    const missing = settings.value.blocking.lists.filter((l) => l.enabled && !fs.existsSync(resolver.lists.file(l.id))).map((l) => l.id);
    if (settings.value.blocking.enabled && missing.length) result.download = await updateLists({ ids: missing });
    result.settings = settings.value;
    return result;
  },

  // --- your own lists ---
  'POST /api/custom': async (req) => {
    const body = await readJson(req, 32 * 1024 * 1024);
    const id = customId();
    const text = typeof body.text === 'string' ? body.text : '';
    resolver.writeCustom(id, text);
    const count = blocklists.parse(text).domains.length;
    const cur = settings.value.blocking;
    try {
      const r = await changeSettings({ blocking: { ...cur, custom: [...cur.custom, { id, name: body.name, kind: body.kind, enabled: body.enabled !== false, count, updatedAt: new Date().toISOString() }] } });
      return { ...r, id };
    } catch (e) { resolver.removeCustom(id); throw e; }
  },

  'GET /api/custom/:id': async (req, id) => {
    const meta = settings.value.blocking.custom.find((c) => c.id === id);
    if (!meta) throw new HttpError(404, 'No such list');
    const text = resolver.readCustom(id);
    const p = blocklists.parse(text);
    return { ...meta, text, count: p.domains.length, skipped: p.skipped };
  },

  'PUT /api/custom/:id': async (req, id) => {
    const body = await readJson(req, 32 * 1024 * 1024);
    const cur = settings.value.blocking;
    const meta = cur.custom.find((c) => c.id === id);
    if (!meta) throw new HttpError(404, 'No such list');
    const before = resolver.readCustom(id);
    const next = { ...meta };
    for (const k of ['name', 'kind', 'enabled']) if (k in body) next[k] = body[k];
    if (typeof body.text === 'string') {
      resolver.writeCustom(id, body.text);
      next.count = blocklists.parse(body.text).domains.length;
      next.updatedAt = new Date().toISOString();
    }
    try {
      return await changeSettings({ blocking: { ...cur, custom: cur.custom.map((c) => (c.id === id ? next : c)) } });
    } catch (e) { resolver.writeCustom(id, before); throw e; }
  },

  'DELETE /api/custom/:id': async (req, id) => {
    const cur = settings.value.blocking;
    if (!cur.custom.some((c) => c.id === id)) throw new HttpError(404, 'No such list');
    const r = await changeSettings({ blocking: { ...cur, custom: cur.custom.filter((c) => c.id !== id) } });
    resolver.removeCustom(id);
    return r;
  },

  // "Always allow this name", from the test page: goes into your own allowlist (made when missing)
  'POST /api/allow-name': async (req) => {
    const body = await readJson(req);
    const n = normDomain(String(body.name || ''));
    if (!n) throw new HttpError(400, 'Not a domain name');
    const cur = settings.value.blocking;
    let list = cur.custom.find((c) => c.kind === 'allow' && c.name === 'Allowed from the panel');
    let custom = cur.custom;
    if (!list) {
      list = { id: customId(), name: 'Allowed from the panel', kind: 'allow', enabled: true, count: 0 };
      custom = [...custom, list];
    }
    const text = resolver.readCustom(list.id);
    const has = text.split('\n').map((l) => l.trim()).includes(n);
    const newText = has ? text : `${text.replace(/\n*$/, '')}${text.trim() ? '\n' : ''}${n}\n`;
    resolver.writeCustom(list.id, newText);
    const updated = { ...list, enabled: true, count: blocklists.parse(newText).domains.length, updatedAt: new Date().toISOString() };
    try {
      return await changeSettings({ blocking: { ...cur, custom: custom.map((c) => (c.id === list.id ? updated : c)) } });
    } catch (e) { resolver.writeCustom(list.id, text); throw e; }
  },

  'POST /api/blocking/pause': async (req) => {
    const body = await readJson(req);
    const minutes = Number(body.minutes);
    if (!Number.isFinite(minutes) || minutes < 0 || minutes > 24 * 60) throw new HttpError(400, 'Pause for 0 to 1440 minutes');
    const until = minutes ? new Date(Date.now() + minutes * 60000).toISOString() : null;
    const r = await changeSettings({ blocking: { ...settings.value.blocking, pausedUntil: until } });
    schedulePauseEnd();
    return r;
  },

  'POST /api/blocking/update': async (req) => {
    const body = await readJson(req);
    const ids = Array.isArray(body.ids) ? body.ids : null;
    return updateLists({ ids, force: !!body.force });
  },

  'POST /api/test': async (req) => {
    const body = await readJson(req);
    const type = String(body.type || 'A').toUpperCase();
    if (!TYPES[type]) throw new HttpError(400, `Unknown record type ${type}`);
    let name = String(body.name || '').trim();
    if (type === 'PTR' && net.isIP(name)) name = reverseName(name);
    const n = normDomain(name, { allowSingleLabel: true });
    if (!n) throw new HttpError(400, 'Enter a domain name like example.com');
    let r;
    try { r = await query(n, type, { server: DNS_SERVER, port: DNS_PORT }); } catch (e) { throw new HttpError(502, e.message); }
    // which of your lists block or allow this name
    const lists = settings.value.blocking.enabled ? resolver.explain(n) : null;
    return { name: n, type, ...r, lists };
  },

  'POST /api/dnssec-check': async () => {
    // A correctly signed domain must come back with AD set; a deliberately broken one must fail with SERVFAIL.
    // The broken one takes Unbound 10 s or more the first time: it tries every name server before it gives up.
    const run = async (name) => { try { return await query(name, 'A', { server: DNS_SERVER, port: DNS_PORT, timeout: 30000 }); } catch (e) { return { error: e.message }; } };
    const [good, bad] = await Promise.all([run('nlnetlabs.nl'), run('dnssec-failed.org')]);
    const goodOk = good.rcode === 'NOERROR' && good.flags && good.flags.ad;
    const badOk = bad.rcode === 'SERVFAIL';
    return { ok: !!(goodOk && badOk), good: { name: 'nlnetlabs.nl', ok: !!goodOk, rcode: good.rcode, ad: good.flags && good.flags.ad, error: good.error },
      bad: { name: 'dnssec-failed.org', ok: badOk, rcode: bad.rcode, error: bad.error } };
  },

  'POST /api/flush': async () => { await resolver.flushCache(); return { ok: true }; },
  'POST /api/restart': async () => ({ ok: true, unbound: await resolver.restart() }),
  'POST /api/apply': async () => resolver.apply({ force: true }),

  'POST /api/reset': async () => {
    // keep the lists (switched off) and their contents
    const cur = settings.value.blocking;
    const d = defaults();
    d.blocking.lists = cur.lists.map((l) => ({ ...l, enabled: false }));
    d.blocking.custom = cur.custom.map((c) => ({ ...c, enabled: false }));
    const before = settings.value;
    settings.save(d);
    try { return { settings: settings.value, applied: await resolver.apply() }; } catch (e) { settings.save(before); throw e; }
  },

  // --- is this device using the resolver? ---
  // The page makes the browser look up <token>.hr-check.home.arpa; Unbound logs who asked (an "inform" zone).
  'POST /api/device-check': async () => ({ token: `t${crypto.randomBytes(8).toString('hex')}`, zone: CHECK_ZONE }),
  'GET /api/device-check': async (req) => {
    const token = new URL(req.url, 'http://x').searchParams.get('token') || '';
    if (!/^t[a-f0-9]{16}$/.test(token)) throw new HttpError(400, 'Bad token');
    const hit = activity.findCheck(resolver.logTail(256 * 1024), token, CHECK_ZONE);
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || null;
    if (!hit) return { seen: false, browser: fwd };
    return { seen: true, client: hit.client, name: await clientName(hit.client), browser: fwd };
  },

  // --- activity (needs the query log) ---
  'GET /api/activity': async () => {
    const text = resolver.logTail(4 * 1024 * 1024);
    const sum = activity.summary(text);
    const queries = settings.value.queryLog ? activity.recent(text, 200) : [];
    const ns = await withNames([...sum.topClients.map((c) => c.key), ...queries.map((q) => q.client)]);
    return { queryLog: settings.value.queryLog, summary: sum, queries, names: ns };
  },

  // --- backup ---
  'GET /api/backup': async () => {
    const s = settings.value;
    const custom = Object.fromEntries(s.blocking.custom.map((c) => [c.id, resolver.readCustom(c.id)]));
    return { app: 'home-resolver', version: VERSION, exportedAt: new Date().toISOString(), settings: s, custom };
  },
  'POST /api/restore': async (req) => {
    const body = await readJson(req, 64 * 1024 * 1024);
    if (!body || body.app !== 'home-resolver' || !body.settings) throw new HttpError(400, 'This is not a Home Resolver backup');
    const next = normalise(body.settings, { strict: true });
    const before = settings.value;
    const oldTexts = Object.fromEntries(before.blocking.custom.map((c) => [c.id, resolver.readCustom(c.id)]));
    for (const c of next.blocking.custom) resolver.writeCustom(c.id, typeof body.custom?.[c.id] === 'string' ? body.custom[c.id] : '');
    settings.save(next);
    try {
      const applied = await resolver.apply();
      // your own lists that are not in the backup are gone now
      for (const c of before.blocking.custom) if (!next.blocking.custom.some((x) => x.id === c.id)) resolver.removeCustom(c.id);
      const missing = next.blocking.lists.filter((l) => l.enabled && !fs.existsSync(resolver.lists.file(l.id))).map((l) => l.id);
      if (next.blocking.enabled && missing.length) updateLists({ ids: missing }).catch((e) => console.error(`blocklists: ${e.message}`));
      return { settings: settings.value, applied, downloading: missing.length };
    } catch (e) {
      settings.save(before);
      for (const [id, t] of Object.entries(oldTexts)) resolver.writeCustom(id, t);
      throw e;
    }
  },

  'GET /api/log': async () => ({ log: resolver.logTail(48 * 1024) }),
};

function reverseName(ip) {
  if (!ip.includes(':')) return ip.split('.').reverse().join('.') + '.in-addr.arpa';
  const [head, tail = ''] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = ip.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
  return groups.map((g) => g.padStart(4, '0')).join('').split('').reverse().join('.') + '.ip6.arpa';
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) {
      // A page on another site cannot send this header without a CORS preflight, which we never allow.
      if (req.method !== 'GET' && req.headers['x-resolver'] !== '1') throw new HttpError(403, 'Missing request header');
      let handler = routes[`${req.method} ${url.pathname}`];
      let param;
      const m = /^\/api\/custom\/(c[a-f0-9]{11})$/.exec(url.pathname);
      if (!handler && m) { handler = routes[`${req.method} /api/custom/:id`]; param = m[1]; }
      if (!handler) throw new HttpError(404, 'Unknown API call');
      return send(res, 200, await handler(req, param));
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    return serveStatic(req, res, url.pathname);
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error(`${req.method} ${url.pathname}: ${e.stack || e.message}`);
    return send(res, status, { error: e.message, problem: e.problem || null });
  }
});

// --- background work ----------------------------------------------------------------------------------------------

async function sampleStats() {
  try { stats.add(parseStats(await resolver.control('stats_noreset', { timeout: 5000 }))); } catch { /* Unbound down or reloading */ }
}

async function watchNetwork() {
  // A new or lost address (DHCP, Wi-Fi, Tailscale) changes what Unbound has to listen on; a pause may have ended.
  try {
    const built = resolver.build();
    const state = resolver.readState();
    if (state.restartKey !== built.restartKey || !Resolver.same(resolver.readConfDir(resolver.confDir), built.files)) {
      console.log(`network or settings changed, listening on: 127.0.0.1 ${built.listen.join(' ')}`);
      await resolver.apply();
    }
  } catch (e) { console.error(`apply: ${e.message}`); }
}

// When a pause ends, put the blocklists back at that minute (the watcher would only notice within a minute).
let pauseTimer = null;
function schedulePauseEnd() {
  clearTimeout(pauseTimer);
  const until = settings.value.blocking.pausedUntil;
  if (!until) return;
  const ms = Date.parse(until) - Date.now();
  pauseTimer = setTimeout(async () => {
    try {
      const cur = settings.value.blocking;
      if (cur.pausedUntil && Date.parse(cur.pausedUntil) <= Date.now()) settings.save({ ...settings.value, blocking: { ...cur, pausedUntil: null } });
      await resolver.apply();
    } catch (e) { console.error(`pause end: ${e.message}`); }
  }, Math.max(0, Math.min(ms, 2 ** 31 - 1)) + 500);
}

async function main() {
  resolver.ensureDirs();
  server.listen(PORT, HOST, () => console.log(`Home Resolver ${VERSION}: panel on http://${HOST}:${PORT}, data in ${DATA_DIR}`));
  try {
    const r = await resolver.apply();
    console.log(`Unbound config ${r.changed ? `applied (${r.how})` : 'unchanged'}; listening on 127.0.0.1 ${r.listen.join(' ')}`);
  } catch (e) { console.error(`first apply: ${e.message}`); }
  if (listsDue()) updateLists().catch((e) => console.error(`blocklists: ${e.message}`));
  schedulePauseEnd();

  sampleStats();
  const timers = [
    setInterval(sampleStats, 30 * 1000),
    setInterval(() => stats.save(), 5 * 60 * 1000),
    setInterval(watchNetwork, 60 * 1000),
    setInterval(() => resolver.rotateLog(), 5 * 60 * 1000),
    setInterval(() => { if (listsDue()) updateLists().catch((e) => console.error(`blocklists: ${e.message}`)); }, 15 * 60 * 1000),
  ];
  const bye = () => { timers.forEach(clearInterval); stats.save(); server.close(); process.exit(0); };
  process.on('SIGTERM', bye);
  process.on('SIGINT', bye);
}

if (require.main === module) main();

module.exports = { routes, reverseName, dnsAddresses, VERSION };
