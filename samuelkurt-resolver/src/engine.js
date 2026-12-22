'use strict';
// Home Resolver, the DNS engine. Host networking: answers port 53 on every address of the Umbrel, decides, caches, logs,
// and asks Unbound (127.0.0.1) for what it does not know. The panel is another process and may restart at any time.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Settings, blockingActive, normalise, SCHEMA } = require('./lib/settings');
const { Core, CHECK_ZONE } = require('./lib/core');
const { ListStore, writeFile, parse: parseList } = require('./lib/lists');
const { Listeners, forwardPort } = require('./lib/listeners');
const { Channel, askUdp, askTcp, Upstream } = require('./lib/upstream');
const { Unbound, config: unboundConfig } = require('./lib/unbound');
const { QueryDb } = require('./lib/db');
const { Notices } = require('./lib/notices');
const netinfo = require('./lib/netinfo');
const dhcp = require('./lib/dhcp');
const { parseRecords } = require('./lib/records');
const auto = require('./lib/auto');
const ntp = require('./lib/ntp');
const ipc = require('./lib/ipc');
const wire = require('./lib/wire');
const { VERSION } = require('./lib/version');

const env = process.env;
const DATA = path.resolve(env.DATA_DIR || path.join(__dirname, 'data-dev'));
const PORT = Number(env.DNS_PORT || 53);
const UNBOUND_PORT = Number(env.UNBOUND_PORT || 15335);
const FORWARD_PORT = Number(env.FORWARD_PORT || 15336);
const NTP_PORT = Number(env.NTP_PORT || 123);
const CONTROL = env.CONTROL_SOCKET || path.join(DATA, 'run', 'control.sock');
const SOCKET = env.ENGINE_SOCKET || path.join(DATA, 'run', 'engine.sock');
const DB_FILE = path.join(DATA, 'queries.db');
const LEASES = path.join(DATA, 'dhcp', 'leases');

const settings = new Settings(path.join(DATA, 'settings.json'));
const store = new ListStore(DATA);
const notices = new Notices(path.join(DATA, 'notices.json'));
const unbound = new Unbound({ confDir: path.join(DATA, 'unbound'), socket: CONTROL });
const channel = new Channel('127.0.0.1', UNBOUND_PORT);
const started = Date.now();

let db = null;
let rows = [];
let addresses = [];
let gateway = null;
let neighbours = [];
let leases = [];
let ntpSocks = [];
let applied = null; // { at, ms, error }

const core = new Core({
  recursor: (packet) => channel.ask(packet),
  renew: async (name) => { const r = await resolveName(name); if (r.status === 'failed') throw new Error('failed'); return r.status === 'ok' ? { a: r.a, aaaa: r.aaaa, cnames: r.cnames, ttl: r.ttl, at: Date.now() } : null; },
  notice: (code, text, key) => notices.add(code, text, key),
  log: (row) => {
    const p = settings.value.privacy;
    if (p.onlyAddresses && row.type !== 1 && row.type !== 28) return;
    if (p.skipLocal && (row.client === '127.0.0.1' || row.client === '::1')) return;
    if (p.level >= 1) { row.domain = 'hidden'; row.ref = null; }
    if (p.level >= 2) row.client = '0.0.0.0';
    if (p.level >= 3) { row.via = null; row.type = 0; }
    rows.push(row);
    if (rows.length > 20000) rows.splice(0, 10000); // the disk does not keep up; lookups matter more
  },
});
const listeners = new Listeners((packet, meta) => core.handle(packet, meta), PORT);

// --- query log ------------------------------------------------------------------------------------------------------------

function openDb() {
  const file = settings.value.privacy.database ? DB_FILE : ':memory:';
  if (db && db.file === file) return;
  if (db) { flush(); db.close(); }
  try { db = new QueryDb(file); } catch (e) {
    notices.add('DATABASE', `The query log could not be opened (${e.message}). It was set aside and a new one started.`);
    for (const x of ['', '-wal', '-shm']) try { fs.renameSync(file + x, `${file}.broken${x}`); } catch { /* not there */ }
    db = new QueryDb(file);
  }
}
function flush() {
  if (!rows.length || !db) return;
  const batch = rows;
  rows = [];
  try { db.insert(batch); notices.removeCode('DATABASE_WRITE'); } catch (e) { notices.add('DATABASE_WRITE', `The query log cannot be written: ${e.message}`); }
}
function saveNames() { try { for (const c of core.clients.values()) if (c.name || c.mac) db.setClient(c.ip, c.name, c.mac); } catch { /* next time */ } }
let lastSweep = Date.now();
function prune() {
  try {
    const days = settings.value.privacy.database ? settings.value.privacy.days : 1;
    if (db.prune(Date.now() - days * 864e5) >= 5000) { setTimeout(prune, 500); return; }
    if (Date.now() - lastSweep > 864e5) { lastSweep = Date.now(); db.sweep(); }
  } catch (e) { console.error(`prune: ${e.message}`); }
}

// --- settings ---------------------------------------------------------------------------------------------------------------

let busy = Promise.resolve();
const reload = () => { busy = busy.catch(() => {}).then(load); return busy; };
async function load() {
  const t = Date.now();
  const s = settings.load();
  process.env.TZ = s.timezone || env.HOST_TZ || 'UTC';
  openDb();
  leases = readLeases();
  // your own lists from versions before 0.3 are still plain text; the panel converts them, but they have to work at once
  const custom = s.blocking.custom.map((l) => (l.format === SCHEMA ? { id: l.id, file: store.file(l.id) } : { id: l.id, entries: parseList(store.readCustom(l.id), l).entries }));
  await core.configure(s, { leases, dns: s.dnsLists.filter((l) => l.enabled).map(dnsList), lists: [...s.blocking.lists.map((l) => ({ id: l.id, file: store.file(l.id) })), ...custom] });
  loadAuto(s);
  notices.removeCode('RULE');
  for (const p of core.matcher.problems) notices.add('RULE', `${p.list ? `List "${p.list}"` : `Rule ${p.rule}`}: ${p.error}`, p.list || p.rule);
  await network(true);
  const state = await unbound.apply(unboundConfig(s, { ipv6: s.ipv6 === 'on' || (s.ipv6 === 'auto' && addresses.some((a) => a.kind === 'global')), forwardPort: FORWARD_PORT }));
  writeDhcp(s);
  applied = { at: Date.now(), ms: Date.now() - t, unbound: state };
  return applied;
}

// A DNS list as records; read again only when it changed
const dnsCache = new Map();
function dnsList(l) {
  const old = dnsCache.get(l.id);
  if (old && old.at === l.updatedAt) return { name: l.name, records: old.records };
  let records = [];
  try { records = parseRecords(fs.readFileSync(path.join(DATA, 'dns', `${l.id}.txt`), 'utf8')).records; } catch (e) { notices.add('DNS_LIST', `The DNS list "${l.name}" cannot be read: ${e.message}`, l.id); }
  dnsCache.set(l.id, { at: l.updatedAt, records });
  return { name: l.name, records };
}

function loadAuto(s) {
  const v = s.auto.enabled ? auto.read(DATA) : null;
  core.setAuto(v && v.names, s.auto.minutes * 60000 * 2 + 30 * 60000); // two rounds may fail before a real lookup goes first
}
// Addresses of one name straight from Unbound, past our own lists and cache (or the list would only ever confirm itself)
async function resolveName(name) {
  const one = async (type) => { const i = wire.inspect(await channel.ask(wire.buildQuery(name, type), 9000)); if (i.rcode !== 0 && i.rcode !== 3) throw new Error('failed'); return i; };
  try {
    const [a, aaaa] = await Promise.all([one('A'), one('AAAA')]);
    if (a.rcode === 3 || (!a.addresses.length && !aaaa.addresses.length)) return { name, status: 'missing' };
    return { name, status: 'ok', a: a.addresses, aaaa: aaaa.addresses, cnames: [...new Set([...a.cnames, ...aaaa.cnames])], ttl: Math.min(3600, a.minTtl, aaaa.minTtl) };
  } catch { return { name, status: 'failed' }; }
}

function readCert() {
  try { return { cert: fs.readFileSync(path.join(DATA, 'tls', 'cert.pem'), 'utf8'), key: fs.readFileSync(path.join(DATA, 'tls', 'key.pem'), 'utf8') }; } catch { return null; }
}

// Addresses come and go (Wi-Fi, a new IPv6 prefix, Tailscale): follow them without a restart. One run at a time.
let netQueue = Promise.resolve();
const network = (force) => { netQueue = netQueue.catch(() => {}).then(() => followNetwork(force)); return netQueue; };
async function followNetwork(force = false) {
  const s = settings.value;
  addresses = netinfo.detect();
  gateway = netinfo.gateway();
  core.setNetworks(netinfo.subnets());
  const use = netinfo.listenAddresses(s, addresses);
  const all = [{ address: '127.0.0.1', bind: '127.0.0.1' }, ...use];
  await listeners.sync(all);
  await listeners.syncSecure(s.encrypted, s.encrypted.dot || s.encrypted.doh ? readCert() : null, all);
  if (s.dhcp.enabled) writeDhcp(s); // it hands out our addresses
  notices.removeCode('PORT');
  for (const l of listeners.state().plain) if (!l.ok) notices.add('PORT', `Port ${PORT} on ${l.address}: ${l.udp || l.tcp}.${l.code === 'EADDRINUSE' ? ' Pi-hole and AdGuard Home need the same port; only one of them can run.' : ''}`, l.address);
  const wantNtp = s.ntp ? all.filter((a) => a.bind !== '127.0.0.1').map((a) => a.bind) : [];
  for (const n of ntpSocks) if (!wantNtp.includes(n.bind)) { try { n.sock.close(); } catch { /* closed */ } }
  ntpSocks = ntpSocks.filter((n) => wantNtp.includes(n.bind) && !n.failed);
  for (const bind of wantNtp) if (!ntpSocks.some((n) => n.bind === bind)) { const n = { bind, failed: false }; n.sock = ntp.listen(bind, NTP_PORT, (e) => { n.failed = true; notices.add('NTP', `The time server cannot use port ${NTP_PORT} on ${bind}: ${e.message}`, bind); try { n.sock.close(); } catch { /* closed */ } }); ntpSocks.push(n); }
  if (force) await devices();
}

async function devices() {
  neighbours = await netinfo.neighbours();
  core.setDevices(neighbours);
  try { db.setDevices(dedupe(neighbours).map((n) => ({ ...n, name: core.client(n.ip).name }))); } catch { /* next time */ }
}
const dedupe = (list) => [...new Map(list.map((n) => [n.mac, n]).reverse()).values()]; // IPv4 first in the list wins

// What is this device called? Your names and DHCP know some; for the rest ask the router (or the server set for its network).
const asked = new Map();
async function names() {
  const s = settings.value;
  if (!core.zones) return;
  const ips = new Set([...core.clients.keys(), ...neighbours.map((n) => n.ip)]);
  const due = [...ips].filter((ip) => ip !== '127.0.0.1' && ip !== '::1' && !(asked.get(ip) > Date.now()) && !core.local.nameOf(ip)).slice(0, 30);
  await Promise.all(due.map(async (ip) => {
    asked.set(ip, Date.now() + 3600e3);
    const name = wire.reverseName(ip);
    const zone = core.zoneFor(name);
    const server = zone ? zone.server : s.routerNames && gateway && netinfo.subnets().length ? { ip: gateway.ip, port: 53 } : null;
    if (!server) return;
    try {
      const a = wire.describe(await askUdp(server.ip, server.port, wire.buildQuery(name, 'PTR'), 2000)).answer.find((x) => x.type === 'PTR');
      if (a && a.data) { core.hostnames.set(ip, a.data); core.clients.delete(ip); }
    } catch { asked.set(ip, Date.now() + 600e3); }
  }));
}

// --- DHCP ---------------------------------------------------------------------------------------------------------------------

function readLeases() { try { return dhcp.parseLeases(fs.readFileSync(LEASES, 'utf8')); } catch { return []; } }
function writeDhcp(s) {
  const file = path.join(DATA, 'dhcp', 'dnsmasq.conf');
  if (!s.dhcp.enabled) { fs.rmSync(file, { force: true }); return; }
  const lan = addresses.filter((a) => a.kind === 'lan');
  const iface = s.dhcp.iface || (gateway && gateway.iface) || (lan[0] || {}).iface;
  if (!iface) { notices.add('DHCP', 'DHCP is on, but no home network interface was found.'); return; }
  const on = (kinds) => addresses.filter((a) => a.iface === iface && kinds.includes(a.kind)).map((a) => a.address);
  const text = dhcp.config(s, { iface, ip4: on(['lan']), ip6: on(['ula', 'link']) });
  let old = ''; try { old = fs.readFileSync(file, 'utf8'); } catch { /* new */ }
  if (old !== text) writeFile(file, text);
}
let leaseStamp = 0;
function watchLeases() {
  let m = 0; try { m = fs.statSync(LEASES).mtimeMs; } catch { /* none */ }
  if (m !== leaseStamp) { leaseStamp = m; leases = readLeases(); if (core.settings) core.setLeases(leases); }
}

// --- is everything all right? ---------------------------------------------------------------------------------------------

let unboundDown = 0;
async function watch() {
  const st = await unbound.status();
  if (st.running) { unboundDown = 0; notices.removeCode('UNBOUND'); } else if (++unboundDown === 4) notices.add('UNBOUND', `Unbound is not running (${st.error}). Names that are not in the cache cannot be looked up.`);
  try {
    const f = fs.statfsSync(DATA); const free = f.bavail / f.blocks;
    if (free < 0.05) notices.add('DISK', `Only ${Math.round((f.bavail * f.bsize) / 1e9)} GB (${Math.round(free * 100)} %) of the storage is free.`); else notices.removeCode('DISK');
  } catch { /* not supported */ }
  const load5 = os.loadavg()[1] / os.cpus().length;
  if (load5 > 2) notices.add('LOAD', `The Umbrel is very busy (load ${os.loadavg()[1].toFixed(1)} on ${os.cpus().length} cores). Lookups may be slow.`); else notices.removeCode('LOAD');
  notices.save();
}

const timed = async (fn) => { const t = performance.now(); try { const v = await fn(); return { ok: v.ok !== false, detail: v.detail || '', ms: Math.round(performance.now() - t) }; } catch (e) { return { ok: false, detail: e.message, ms: Math.round(performance.now() - t) }; } };
async function selftest() {
  const s = settings.value;
  const out = [];
  const test = (name, fn, hint) => out.push(timed(fn).then((r) => ({ name, ...r, hint: r.ok ? null : hint })));
  const l = listeners.state().plain;
  test('Port 53 is open for your devices', async () => ({ ok: l.length > 1 && l.every((x) => x.ok), detail: l.map((x) => `${x.address} ${x.ok ? 'ok' : x.udp || x.tcp}`).join(', ') }), 'Another program has the port (Pi-hole, AdGuard Home), or no home network address was found.');
  test('Unbound is running', async () => { const u = await unbound.status(); return { ok: u.running, detail: u.running ? `version ${u.version}` : u.error }; }, 'Restart the app. If it stays like this, look at the app\'s log on the Umbrel.');
  if (s.upstream.mode === 'recursive') {
    const root = wire.buildQuery('.', 'NS');
    test('The root name servers can be reached (UDP)', async () => { await Promise.any(['198.41.0.4', '199.7.83.42', '193.0.14.129'].map((ip) => askUdp(ip, 53, root, 4000))).catch(() => { throw new Error('no answer'); }); return {}; }, 'Your provider or router blocks or redirects DNS to the outside. Use "Forward" with an HTTPS server under Upstream, or turn on the fallback.');
    test('The root name servers can be reached (TCP)', async () => { await Promise.any(['198.41.0.4', '193.0.14.129'].map((ip) => askTcp(ip, 53, root, 4000))).catch(() => { throw new Error('no answer'); }); return {}; }, 'Large answers need TCP port 53 to the outside.');
  }
  test('A name can be looked up', async () => { const i = wire.describe(await channel.ask(wire.buildQuery('www.iana.org', 'A'), 9000)); return { ok: i.rcode === 'NOERROR' && i.answer.length > 0, detail: i.rcode === 'NOERROR' ? i.answer.map((a) => a.data).join(', ') : i.rcode }; }, 'Without this nothing works. Try another way under Upstream.');
  if (s.upstream.mode === 'recursive' || s.upstream.dnssec) {
    test('DNSSEC: signed names are verified', async () => { const i = wire.describe(await channel.ask(wire.buildQuery('nlnetlabs.nl', 'A'), 9000)); return { ok: i.flags.ad, detail: i.flags.ad ? 'nlnetlabs.nl verified' : `nlnetlabs.nl: ${i.rcode}, not verified` }; }, 'Is the clock of the Umbrel right? Some DNS servers and routers also drop the signatures.');
    test('DNSSEC: forged names are refused', async () => { const i = wire.describe(await channel.ask(wire.buildQuery('dnssec-failed.org', 'A'), 25000)); return { ok: i.rcode === 'SERVFAIL', detail: `dnssec-failed.org: ${i.rcode}` }; }, 'Answers are not being checked.');
  }
  for (const u of s.upstream.servers.filter((x) => x.enabled)) test(`DNS server ${u.name}`, async () => { const x = new Upstream(u.address, u.name); try { const i = wire.describe(await x.ask(wire.buildQuery('example.com', 'A'), 5000)); return { ok: i.rcode === 'NOERROR', detail: i.rcode }; } finally { x.close(); } }, 'This server cannot be reached from your network.');
  test('Your networks may ask', async () => ({ detail: netinfo.subnets().filter((c) => !/^(172\.1[7-9]\.|172\.2\d\.|10\.21\.|fe80)/i.test(c)).join(', ') || 'only the list under Settings' }));
  test('Other devices use it', async () => { flush(); const c = db.clientList().filter((x) => x.last > Date.now() - 864e5 && !/^(127\.|::1|0\.0\.0\.0|172\.(1[6-9]|2\d|3[01])\.|10\.21\.)/.test(x.ip)); return { ok: c.length > 0, detail: c.length ? `${c.length} in the last 24 hours` : 'no other device has asked in the last 24 hours' }; }, 'Enter the address of the Umbrel as DNS server in your router, then reconnect a device. See "Connect devices".');
  return Promise.all(out);
}

function temperature() { try { return Math.round(Number(fs.readFileSync('/sys/class/thermal/thermal_zone0/temp', 'utf8')) / 1000); } catch { return null; } }

// --- what the panel can ask --------------------------------------------------------------------------------------------------

const routes = {
  'GET /state': async () => {
    const [u, us] = await Promise.all([unbound.status(), unbound.stats()]);
    const s = settings.value;
    const f = (() => { try { return fs.statfsSync(DATA); } catch { return null; } })();
    return {
      version: VERSION, started, applied, unbound: { ...u, cached: us ? { records: us['rrset.cache.count'] || 0, bytes: (us['mem.cache.rrset'] || 0) + (us['mem.cache.message'] || 0) } : null },
      listeners: listeners.state(), addresses, using: netinfo.listenAddresses(s, addresses), subnets: netinfo.subnets(), gateway,
      blocking: { enabled: s.blocking.enabled, active: blockingActive(s), pausedUntil: s.blocking.pausedUntil }, size: core.matcher ? core.matcher.size : { block: 0, allow: 0 },
      cache: { size: core.cache.size, max: core.cache.max, evicted: core.cache.evicted }, upstreams: [...core.pools.values()].flatMap((p) => p.servers.map((x) => x.stats())),
      stats: core.stats, notices: notices.all(), database: db ? { ...db.range(), file: db.file !== ':memory:', bytes: (() => { try { return fs.statSync(DB_FILE).size; } catch { return 0; } })() } : null,
      system: { load: os.loadavg(), cores: os.cpus().length, memory: { total: os.totalmem(), free: os.freemem() }, engineMemory: process.memoryUsage().rss, uptime: os.uptime(), temperature: temperature(), disk: f ? { total: f.blocks * f.bsize, free: f.bavail * f.bsize } : null, host: os.hostname(), node: process.version },
      dhcp: { leases: leases.length }, now: Date.now(), timezone: process.env.TZ,
    };
  },
  'POST /reload': async () => reload(),
  'POST /flush': async () => { const n = core.cache.clear(); await unbound.flush(); return { cleared: n }; },
  // the full way a query of that device would take, without counting it
  'POST /ask': async ({ name, type = 'A', client = '127.0.0.1' }) => {
    const explain = core.explain(name, type, client);
    const c = core.client(client);
    const q = wire.parseQuery(wire.buildQuery(name, type, { dnssec: false }));
    const t = performance.now();
    let r;
    try { r = await core.answer(q, c, core.situation(c), { local: '127.0.0.1' }); } catch (e) { return { explain, error: e.message, ms: performance.now() - t }; }
    return { explain, status: r.status, via: r.via || null, ref: r.ref || null, ms: performance.now() - t, answer: wire.describe(r.reply), dnssec: r.dnssec ?? null };
  },
  'POST /explain': async ({ name, type, client }) => core.explain(name, type, client || '127.0.0.1'),
  // what the resolver remembers right now, newest first
  'GET /cache': async ({ q = '', limit = '100' }) => {
    const out = []; const seen = new Set(); let total = 0;
    for (const [key, e] of [...core.cache.map].reverse()) {
      const [name, type] = key.split(' ');
      if (e.info.rcode !== 0 || !e.info.answers || (q && !name.includes(q)) || seen.has(`${name} ${type}`)) continue;
      seen.add(`${name} ${type}`);
      total++;
      if (out.length < Math.min(500, Number(limit) || 100)) out.push({ name, type: wire.typeName(Number(type)), answers: wire.describe(e.raw).answer.filter((a) => a.type !== 'RRSIG').map((a) => ({ type: a.type, data: a.data })), left: Math.max(0, e.ttl - Math.floor((Date.now() - e.at) / 1000)) });
    }
    return { total, entries: out };
  },
  'POST /resolve': async ({ names = [] }) => {
    const todo = names.slice(0, 200); const out = []; let bad = 0;
    // 12 at a time: devices come first. After 12 failures in a row nothing works right now; no need to wait for the rest.
    await Promise.all(Array.from({ length: 12 }, async () => { while (todo.length) { const name = todo.shift(); const r = bad < 12 ? await resolveName(name) : { name, status: 'failed' }; bad = r.status === 'failed' ? bad + 1 : 0; out.push(r); } }));
    return { results: out };
  },
  'POST /auto': async () => { loadAuto(settings.value); return { names: core.auto ? core.auto.size : 0 }; },
  'GET /lookup': async ({ host }) => { const a = wire.inspect(await channel.ask(wire.buildQuery(host, 'A'), 8000)); return { addresses: a.addresses }; },
  'GET /network': async () => { await devices(); return { neighbours: neighbours.map((n) => ({ ...n, name: core.client(n.ip).name, groups: core.client(n.ip).groups })), leases, gateway }; },
  'GET /client': async ({ ip }) => { const c = core.client(ip); return { ip: c.ip, mac: c.mac, name: c.name, groups: c.groups }; },
  'GET /check': async ({ token }) => core.checks.get(token) || {},
  'GET /check-zone': async () => ({ zone: CHECK_ZONE }),
  'POST /selftest': async () => ({ tests: await selftest(), at: Date.now(), version: VERSION }),
  'POST /dhcp/probe': async () => ({ servers: await dhcp.probe({ wait: 5000 }) }),
  'POST /notices/clear': async ({ id }) => { notices.remove(id); return {}; },
  'POST /db/flush': async () => { flush(); return {}; },
  'POST /db/clear': async () => { rows = []; db.clear(); if (db.file === ':memory:') for (const x of ['', '-wal', '-shm']) fs.rmSync(DB_FILE + x, { force: true }); return {}; },
  // only when the log is kept in memory: then the panel has no file to read
  'POST /db': async ({ fn, args }) => { flush(); if (!['search', 'summary', 'overTime', 'clientsOverTime', 'top', 'range', 'clientList', 'devices'].includes(fn)) throw Object.assign(new Error('Unknown call'), { status: 400 }); return { result: db[fn](...args) }; },
};

async function main() {
  for (const d of ['run', 'unbound', 'blocklists', 'custom', 'dns', 'dhcp', 'tls']) fs.mkdirSync(path.join(DATA, d), { recursive: true });
  // left over from versions before 0.3; the old log could hold queries
  for (const d of ['log', 'unbound-good', 'state.json', 'stats.json']) fs.rmSync(path.join(DATA, d), { recursive: true, force: true });
  const api = ipc.serve(SOCKET, routes);
  await forwardPort(FORWARD_PORT, async (packet, q) => {
    const r = await core.mainPool().ask(packet);
    if (core.forwardedBy.size > 5000) core.forwardedBy.clear();
    core.forwardedBy.set(`${q.name} ${q.type}`, r.server.name);
    return r.answer;
  });
  await reload();
  console.log(`Home Resolver ${VERSION}: ${core.matcher.size.block} blocked names, listening on ${listeners.state().plain.map((l) => `${l.address}${l.ok ? '' : ` (${l.udp || l.tcp})`}`).join(', ')}`);

  const every = (s, fn) => setInterval(() => { Promise.resolve().then(fn).catch((e) => console.error(`${fn.name || 'timer'}: ${e.message}`)); }, s * 1000);
  every(2, flush); every(15, () => network()); every(60, devices); every(20, names); every(60, saveNames); every(5, watchLeases); every(30, watch); every(3600, prune);
  setTimeout(() => { names().catch(() => {}); watch().catch(() => {}); prune(); }, 3000);

  const bye = () => { flush(); saveNames(); notices.dirty = true; notices.save(); listeners.stop(); api.close(); try { db.close(); } catch { /* closed */ } process.exit(0); };
  process.on('SIGTERM', bye);
  process.on('SIGINT', bye);
}
// One bad packet must never end DNS for the house
process.on('uncaughtException', (e) => { console.error(`unexpected: ${e.stack}`); notices.add('ERROR', `Internal error: ${e.message}`, e.message); });
process.on('unhandledRejection', (e) => { console.error(`unexpected: ${(e && e.stack) || e}`); });

if (require.main === module) main().catch((e) => { console.error(e.stack); process.exit(1); });
module.exports = { routes, normalise };
