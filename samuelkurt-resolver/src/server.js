'use strict';
// Home Resolver panel. Runs in host networking next to the Unbound container, bound to 127.0.0.1 only;
// umbrelOS's app gateway (umbreld, on the host) forwards the app tile to it and puts the Umbrel login in front.
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const { Settings, PRESETS, defaults } = require('./lib/settings');
const { Resolver } = require('./lib/resolver');
const { Stats } = require('./lib/stats');
const { parseStats } = require('./lib/control');
const { query, TYPES } = require('./lib/dnsquery');
const blocklists = require('./lib/blocklists');
const { normDomain } = require('./lib/validate');

const VERSION = '0.1.0';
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
  return b.lists.some((l) => l.enabled && (!resolver.lists.read(l.id) || (b.autoUpdate && (!l.checkedAt || Date.parse(l.checkedAt) < dayAgo))));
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
      'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'self'" });
    res.end(data);
  });
}

function lanIpv4(listen) { return listen.filter((ip) => !ip.includes(':')); }

async function overview() {
  const st = await resolver.status();
  const built = resolver.build();
  const s = settings.value;
  return {
    version: VERSION,
    unbound: st,
    stats: stats.summary(),
    series: stats.series(),
    listen: built.listen,
    dnsAddresses: lanIpv4(built.listen),
    ipv6: built.ipv6,
    blocking: { enabled: s.blocking.enabled, info: built.block, lists: s.blocking.lists.filter((l) => l.enabled).length },
    queryLog: s.queryLog,
    lastApply: resolver.lastApply,
  };
}

function recentQueries(limit = 300) {
  const out = [];
  const lines = resolver.logTail(512 * 1024).split('\n');
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    const m = /^(.*?)\s+unbound\[[\d:]+\] info: (\S+) (\S+)\. (\S+) IN\s*$/.exec(lines[i]);
    if (m) out.push({ time: m[1], client: m[2], name: m[3], type: m[4] });
  }
  return out;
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
    for (const k of ['enabled', 'answer', 'autoUpdate', 'allow', 'block']) if (k in body) next[k] = body[k];
    if (Array.isArray(body.lists)) {
      // keep download data of lists that stay
      const byUrl = new Map(cur.lists.map((l) => [l.url, l]));
      next.lists = body.lists.map((l) => {
        let url = l && l.url;
        try { url = new URL(String(url).trim()).href; } catch { /* settings.js reports it */ }
        return { ...(byUrl.get(url) || {}), url, name: l.name, enabled: l.enabled !== false };
      });
    }
    const result = await changeSettings({ blocking: next });
    // lists that are on but were never downloaded: fetch them now, then apply again
    const missing = settings.value.blocking.lists.filter((l) => l.enabled && !resolver.lists.read(l.id)).map((l) => l.id);
    if (settings.value.blocking.enabled && missing.length) result.download = await updateLists({ ids: missing });
    result.settings = settings.value;
    return result;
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
    try {
      return { name: n, type, ...(await query(n, type, { server: DNS_SERVER, port: DNS_PORT })) };
    } catch (e) { throw new HttpError(502, e.message); }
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
    const keep = settings.value.blocking.lists; // keep the list choices and their downloads
    const d = defaults();
    d.blocking.lists = keep.map((l) => ({ ...l, enabled: false }));
    const before = settings.value;
    settings.save(d);
    try { return { settings: settings.value, applied: await resolver.apply() }; } catch (e) { settings.save(before); throw e; }
  },

  'GET /api/log': async () => ({ log: resolver.logTail(48 * 1024), queryLog: settings.value.queryLog, queries: settings.value.queryLog ? recentQueries() : [] }),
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
      const handler = routes[`${req.method} ${url.pathname}`];
      if (!handler) throw new HttpError(404, 'Unknown API call');
      return send(res, 200, await handler(req));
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
  // A new or lost address (DHCP, Wi-Fi, Tailscale) changes what Unbound has to listen on.
  try {
    const built = resolver.build();
    const state = resolver.readState();
    const cur = resolver.readConfDir(resolver.confDir)['10-server.conf'];
    if (state.restartKey !== built.restartKey || cur !== built.files['10-server.conf']) {
      console.log(`network or settings changed, listening on: 127.0.0.1 ${built.listen.join(' ')}`);
      await resolver.apply();
    }
  } catch (e) { console.error(`apply: ${e.message}`); }
}

async function main() {
  resolver.ensureDirs();
  server.listen(PORT, HOST, () => console.log(`Home Resolver ${VERSION}: panel on http://${HOST}:${PORT}, data in ${DATA_DIR}`));
  try {
    const r = await resolver.apply();
    console.log(`Unbound config ${r.changed ? `applied (${r.how})` : 'unchanged'}; listening on 127.0.0.1 ${r.listen.join(' ')}`);
  } catch (e) { console.error(`first apply: ${e.message}`); }
  if (listsDue()) updateLists().catch((e) => console.error(`blocklists: ${e.message}`));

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

module.exports = { routes, reverseName, recentQueries, VERSION };
