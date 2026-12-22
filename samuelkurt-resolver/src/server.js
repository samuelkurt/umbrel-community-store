'use strict';
// Home Resolver, the panel. An ordinary container like Blockhaus Solo's: umbrelOS puts its login in front. It changes the
// settings, keeps the lists up to date and reads the query log; everything about DNS itself it asks the engine.
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Settings, normalise, defaults, newId, SCHEMA, blockingActive } = require('./lib/settings');
const { LISTS, UPSTREAMS, SERVICES } = require('./lib/catalog');
const lists = require('./lib/lists');
const { checkRecord, parseRecords } = require('./lib/records');
const auto = require('./lib/auto');
const popular = require('./lib/popular');
const { QueryDb, STATUS } = require('./lib/db');
const { importPihole } = require('./lib/importer');
const { mobileconfig } = require('./lib/profile');
const { makeFetch } = require('./lib/fetcher');
const { normDomain } = require('./lib/validate');
const ipc = require('./lib/ipc');
const wire = require('./lib/wire');
const { VERSION } = require('./lib/version');

const DATA = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data-dev'));
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 3991);
const SOCKET = process.env.ENGINE_SOCKET || path.join(DATA, 'run', 'engine.sock');
const DB_FILE = path.join(DATA, 'queries.db');
const TLS = path.join(DATA, 'tls');
const PUBLIC = path.join(__dirname, 'public');

const settings = new Settings(path.join(DATA, 'settings.json'));
const store = new lists.ListStore(DATA);
const engine = (method, p, data, timeout) => ipc.call(SOCKET, method, p, data, timeout);
const fetchImpl = makeFetch(async (host) => (await engine('GET', `/lookup?host=${encodeURIComponent(host)}`)).addresses);

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
const need = (x, what) => { if (!x) throw new HttpError(404, `${what} is no longer there`); return x; };

// --- settings --------------------------------------------------------------------------------------------------------------

const shown = () => ({ ...settings.value, tokens: settings.value.tokens.map(({ hash: _, ...t }) => t) }); // never send token hashes to the page

// Save, then tell the engine. The engine may be starting; it reads the file anyway when it comes up.
async function change(fn) {
  const draft = structuredClone(settings.value);
  const next = fn(draft) || draft;
  settings.update(next);
  process.env.TZ = settings.value.timezone || process.env.HOST_TZ || 'UTC';
  try { await engine('POST', '/reload', {}, 60000); return { settings: shown() }; } catch (e) {
    if (e.code !== 'ENGINE_DOWN') throw e;
    return { settings: shown(), warning: 'Saved. The DNS engine is not running right now and will use it when it starts.' };
  }
}

// --- lists --------------------------------------------------------------------------------------------------------------------

let updating = null;
function updateLists(opts) { updating ||= doUpdate(opts).finally(() => { updating = null; }); return updating; }
async function doUpdate({ ids = null, force = false } = {}) {
  const todo = settings.value.blocking.lists.filter((l) => (ids ? ids.includes(l.id) : l.enabled));
  const news = new Map();
  let changed = false;
  const one = async (l) => {
    const now = new Date().toISOString();
    try {
      const known = store.has(l.id) && l.format === SCHEMA;
      const r = await lists.download(l.url, { ...(force || !known ? {} : { etag: l.etag, lastModified: l.lastModified }), fetchImpl });
      if (r.notModified) { news.set(l.id, { checkedAt: now, error: null }); return; }
      const p = lists.parse(r.text, l);
      if (!p.entries.length) throw new Error(/^\s*</.test(r.text) ? 'this is a web page, not a list' : 'no domain names found in this list');
      store.write(l.id, p.entries);
      news.set(l.id, { count: p.entries.length, skipped: p.skipped, format: SCHEMA, updatedAt: now, checkedAt: now, error: null, etag: r.etag, lastModified: r.lastModified });
      changed = true;
    } catch (e) { news.set(l.id, { checkedAt: now, error: e.message }); }
  };
  for (let i = 0; i < todo.length; i += 3) await Promise.all(todo.slice(i, i + 3).map(one));
  const cur = settings.value; // may have been edited meanwhile: only touch the download fields
  settings.save({ ...cur, blocking: { ...cur.blocking, lists: cur.blocking.lists.map((l) => (news.has(l.id) ? { ...l, ...news.get(l.id) } : l)) } });
  store.prune([...settings.value.blocking.lists, ...settings.value.blocking.custom].map((l) => l.id));
  if (changed) await engine('POST', '/reload', {}, 60000).catch(() => {});
  return { changed, lists: settings.value.blocking.lists, failed: [...news].filter(([, v]) => v.error).length };
}
// New lists at once, the others at the hour you chose, or as soon as possible when that was missed
function listsDue(now = new Date()) {
  const b = settings.value.blocking;
  const on = b.lists.filter((l) => l.enabled);
  const fresh = on.filter((l) => !(store.has(l.id) && l.format === SCHEMA) && !(l.checkedAt && now - Date.parse(l.checkedAt) < 3600e3));
  if (fresh.length) return { ids: fresh.map((l) => l.id) };
  if (b.update === 'off') return null;
  const [soon, late] = b.update === 'daily' ? [12 * 3600e3, 26 * 3600e3] : [6 * 864e5, 8 * 864e5];
  const due = on.filter((l) => { const age = now - Date.parse(l.checkedAt || 0); return (age > soon && now.getHours() === b.updateHour) || age > late; });
  return due.length ? { ids: due.map((l) => l.id) } : null;
}
const saveCustom = (l, text) => ({ ...l, ...store.writeCustom(l.id, text, l), samples: undefined, format: SCHEMA, updatedAt: new Date().toISOString() });

// --- the automatic list -------------------------------------------------------------------------------------------------------

const autoState = { running: false, done: 0, total: 0, again: false, error: null, note: null };
const homeCountry = () => popular.countryOf(process.env.TZ);
// Where the names come from: what you entered, what your devices ask, and popular websites nobody may have asked for yet
async function autoNames() {
  const s = settings.value;
  const own = auto.namesFrom(store.readDns('auto')).names;
  let asked = [];
  if (s.auto.top) {
    // what your devices asked at least three times in the last 30 days and got an answer for
    const rows = await log('top', 'domains', { from: Date.now() - 30 * 864e5 }, s.auto.top + 200, s.privacy.hideDomains).catch(() => []);
    const mine = new Set(s.records.map((r) => r.name));
    const elsewhere = (n) => s.forwardZones.some((z) => z.domain && (n === z.domain || n.endsWith(`.${z.domain}`))); // the router's names
    asked = rows.filter((r) => r.n >= 3 && r.key.includes('.') && !r.key.endsWith('.arpa') && r.key !== s.domain.name && !r.key.endsWith(`.${s.domain.name}`) && !mine.has(r.key) && !elsewhere(r.key) && normDomain(r.key)).slice(0, s.auto.top).map((r) => r.key);
  }
  const web = s.auto.popular ? await popular.names({ dataDir: DATA, country: s.auto.country === 'auto' ? homeCountry() : s.auto.country, open: fetchImpl }) : { names: [], error: null };
  const all = new Map(); // name -> source; the first one counts
  for (const [source, names] of [['own', own], ['asked', asked], ['popular', web.names.slice(0, s.auto.popular)]]) for (const n of names) if (!all.has(n) && all.size < auto.MAX_NAMES) all.set(n, source);
  return { all, note: web.error };
}
async function runAuto() {
  if (autoState.running) { autoState.again = true; return; } // the running round stops and starts over with the new names
  autoState.running = true;
  const known = new Set(Object.keys((auto.read(DATA) || { names: {} }).names));
  const put = async (v) => { auto.write(DATA, v); await engine('POST', '/auto', {}); };
  let since = Infinity;
  do {
    Object.assign(autoState, { done: 0, total: 0, again: false, error: null, note: null });
    const started = Date.now();
    try {
      const { all, note } = await autoNames();
      Object.assign(autoState, { total: all.size, note });
      const v = await auto.collect({ names: [...all.keys()], old: auto.read(DATA), since, save: put, stop: () => autoState.again || !settings.value.auto.enabled, resolve: async (names) => (await engine('POST', '/resolve', { names }, 120000)).results, progress: (d) => { autoState.done = d; } });
      if (v.stopped) since = Math.min(since, started); // what this round already looked up need not be done again
      else {
        const stored = Object.keys(v.names);
        v.from = { own: 0, asked: 0, popular: 0, added: stored.filter((n) => !known.has(n)).length };
        for (const n of stored) v.from[all.get(n)]++;
      }
      delete v.stopped;
      await put(v);
    } catch (e) { autoState.error = e.message; }
  } while (autoState.again && settings.value.auto.enabled);
  Object.assign(autoState, { running: false, last: Date.now() });
}
function autoDue() {
  const a = settings.value.auto;
  if (!a.enabled || autoState.running) return false;
  const v = auto.read(DATA);
  // after a failed round try again in 5 minutes, not only at the next turn
  if (autoState.error) return Date.now() - autoState.last > 5 * 60000;
  return !v || Date.now() - v.at >= a.minutes * 60000 - 5000;
}

// --- query log ------------------------------------------------------------------------------------------------------------------

let db = null; let dbIno = 0;
async function log(fn, ...args) {
  if (!settings.value.privacy.database) return (await engine('POST', '/db', { fn, args })).result;
  let ino = 0;
  try { ino = fs.statSync(DB_FILE).ino; } catch { throw new HttpError(503, 'There is no query log yet. The DNS engine creates it when it starts.'); }
  if (!db || ino !== dbIno) { if (db) db.close(); db = new QueryDb(DB_FILE, { readOnly: true }); dbIno = ino; }
  return db[fn](...args);
}
const typed = (rows) => rows.map((r) => ({ ...r, key: wire.typeName(r.key) }));
let dash = null;
async function dashboard({ hours = 24, from, to }) {
  const range = from ? { from: Number(from), to: Number(to) || Date.now() } : { from: Date.now() - Math.min(720, Number(hours) || 24) * 3600e3 };
  const key = from ? `${range.from}-${range.to}` : `h${hours}`;
  if (dash && dash.key === key && Date.now() - dash.at < 5000) return dash.value;
  const span = (range.to || Date.now()) - range.from;
  const bucket = span <= 2 * 864e5 ? 6e5 : span <= 14 * 864e5 ? 36e5 : 864e5;
  const p = settings.value.privacy;
  const [summary, time, clients, domains, blocked, topClients, blockedClients, types, via, by] = [
    await log('summary', range), await log('overTime', range, bucket), await log('clientsOverTime', range, bucket, 8), await log('top', 'domains', range, 10, p.hideDomains), await log('top', 'blockedDomains', range, 10, p.hideDomains),
    await log('top', 'clients', range, 10, p.hideClients), await log('top', 'blockedClients', range, 10, p.hideClients), await log('top', 'types', range, 8), await log('top', 'via', range, 8), await log('top', 'blockedBy', range, 10)];
  const value = { from: range.from, to: range.to || Date.now(), bucket, summary, time, clients, top: { domains, blocked, clients: topClients, blockedClients, types: typed(types), via, by }, level: p.level };
  dash = { key, at: Date.now(), value };
  return value;
}
function filters(q) {
  const f = {};
  for (const k of ['from', 'to', 'before', 'after', 'limit']) if (Number(q[k]) > 0) f[k] = Number(q[k]);
  for (const k of ['client', 'domain', 'status', 'via']) if (q[k]) f[k] = String(q[k]).slice(0, 260);
  if (q.type) f.type = wire.TYPES[String(q.type).toUpperCase()] || Number(q.type) || undefined;
  return f;
}
const row = (r) => ({ ...r, status: STATUS[r.status].key, label: STATUS[r.status].label, blocked: !!STATUS[r.status].blocked, type: r.type ? wire.typeName(r.type) : '', rcode: r.rcode === null ? null : wire.rcodeName(r.rcode) });

async function network() {
  const [n, known, clients] = await Promise.all([engine('GET', '/network'), log('devices').catch(() => []), log('clientList').catch(() => [])]);
  const byMac = new Map();
  const at = (mac) => { if (!byMac.has(mac)) byMac.set(mac, { mac, ips: [], name: null, first: null, last: null, queries: 0, asked: null, groups: null, online: false }); return byMac.get(mac); };
  for (const d of known) Object.assign(at(d.mac), { name: d.name, first: d.first, last: d.last, ips: d.ip ? [d.ip] : [] });
  for (const x of n.neighbours) { const d = at(x.mac); if (!d.ips.includes(x.ip)) d.ips.push(x.ip); d.name = x.name || d.name; d.groups = x.groups; d.online = true; }
  for (const l of n.leases) if (l.mac) { const d = at(l.mac); if (!d.ips.includes(l.ip)) d.ips.push(l.ip); d.name ||= l.name; }
  const rest = [];
  for (const c of clients) {
    const d = c.mac ? at(c.mac) : [...byMac.values()].find((x) => x.ips.includes(c.ip));
    if (d) { if (!d.ips.includes(c.ip)) d.ips.push(c.ip); d.queries += c.queries; d.asked = Math.max(d.asked || 0, c.last); d.name ||= c.name; d.first = Math.min(d.first || c.first, c.first); d.last = Math.max(d.last || 0, c.last); } else rest.push({ mac: null, ips: [c.ip], name: c.name, first: c.first, last: c.last, queries: c.queries, asked: c.last, groups: null, online: false });
  }
  const conf = settings.value.clients;
  const all = [...byMac.values(), ...rest].map((d) => { const c = conf.find((x) => x.match === d.mac || d.ips.includes(x.match) || (d.name && (x.match === d.name || x.match === d.name.split('.')[0]))); return { ...d, name: (c && c.name) || d.name, match: c ? c.match : null, groups: d.groups || (c ? c.groups : [0]), router: n.gateway ? d.ips.includes(n.gateway.ip) : false }; });
  return { devices: all.sort((a, b) => (b.last || 0) - (a.last || 0)), gateway: n.gateway, leases: n.leases };
}

// --- searching the lists ----------------------------------------------------------------------------------------------------------

function searchLists(term, max = 200) {
  const t = term.toLowerCase().trim();
  if (t.length < 3) throw new HttpError(400, 'Enter at least 3 characters');
  const b = settings.value.blocking;
  const out = [];
  for (const l of [...b.lists, ...b.custom]) {
    let text; try { text = fs.readFileSync(store.file(l.id), 'latin1'); } catch { continue; }
    const hits = []; let n = 0;
    for (let i = text.indexOf(t); i !== -1;) {
      const from = text.lastIndexOf('\n', i) + 1; const to = text.indexOf('\n', i);
      n++;
      if (hits.length < 50) hits.push(text.slice(from, to));
      i = text.indexOf(t, to === -1 ? text.length : to);
    }
    if (n) out.push({ id: l.id, name: l.name, kind: l.kind, enabled: l.enabled, count: n, hits });
    if (out.reduce((a, x) => a + x.hits.length, 0) >= max) break;
  }
  const rules = settings.value.rules.filter((r) => r.value.includes(t) || (r.type === 'regex' && normDomain(t) && (() => { try { return require('./lib/validate').parseRegex(r.value).re.test(t); } catch { return false; } })()));
  return { term: t, lists: out, rules };
}

// --- the API the panel's pages use ---------------------------------------------------------------------------------------------------

const EDITABLE = ['timezone', 'listen', 'access', 'upstream', 'ipv6', 'cache', 'rebindProtection', 'rebindExceptions', 'domain', 'domainNeeded', 'bogusPriv', 'ecs', 'routerNames', 'records', 'forwardZones', 'special', 'rateLimit', 'privacy', 'encrypted', 'dhcp', 'ntp'];
const listBody = (b, old = {}) => { const o = { ...old }; for (const k of ['name', 'kind', 'enabled', 'subdomains', 'groups', 'comment']) if (k in b) o[k] = b[k]; return o; };

const routes = {
  'GET state': async () => { const s = await engine('GET', '/state'); return { ...s, updating: !!updating, lists: settings.value.blocking.lists.concat(settings.value.blocking.custom).filter((l) => l.enabled).length, listErrors: settings.value.blocking.lists.filter((l) => l.enabled && l.error).map((l) => ({ name: l.name, error: l.error })), upstream: settings.value.upstream.mode, timezoneSet: !!settings.value.timezone, privacy: settings.value.privacy }; },
  'GET settings': async () => ({ settings: shown(), catalog: { lists: LISTS, upstreams: UPSTREAMS, services: Object.entries(SERVICES).map(([id, s]) => ({ id, name: s.name })) }, defaults: defaults(), updating: !!updating, tls: tlsInfo() }),
  'PUT settings': async ({ body }) => change((s) => {
    for (const k of EDITABLE) if (k in body) s[k] = body[k];
    if (body.blocking) for (const k of ['enabled', 'answer', 'ip4', 'ip6', 'ttl', 'ede', 'cname', 'update', 'updateHour']) if (k in body.blocking) s.blocking[k] = body.blocking[k];
  }),

  'POST pause': async ({ body }) => change((s) => {
    const m = body.minutes;
    s.blocking.pausedUntil = m === 'forever' ? 'forever' : Number(m) > 0 ? new Date(Date.now() + Math.min(Number(m), 10080) * 60000).toISOString() : null;
    if (!m) s.blocking.enabled = true;
  }),

  // lists from the internet
  'POST lists': async ({ body }) => {
    const r = await change((s) => { for (const url of String(body.url || '').split(/\s+/).filter(Boolean)) s.blocking.lists.push({ ...listBody(body), url, name: body.name }); if (!String(body.url || '').trim()) throw new HttpError(400, 'Enter the address of the list'); });
    const due = listsDue();
    if (due) r.update = await updateLists(due);
    return { ...r, settings: shown() };
  },
  'PUT lists/:id': async ({ body, id }) => {
    const before = need(settings.value.blocking.lists.find((l) => l.id === id), 'The list');
    const r = await change((s) => { s.blocking.lists = s.blocking.lists.map((l) => (l.id === id ? listBody(body, l) : l)); });
    const now = settings.value.blocking.lists.find((l) => l.id === id);
    if (now.enabled && (!store.has(id) || now.subdomains !== before.subdomains)) r.update = await updateLists({ ids: [id], force: true });
    return { ...r, settings: shown() };
  },
  'DELETE lists/:id': async ({ id }) => { const r = await change((s) => { s.blocking.lists = s.blocking.lists.filter((l) => l.id !== id); }); store.remove(id); return r; },
  'POST lists-update': async ({ body }) => updateLists({ ids: Array.isArray(body.ids) ? body.ids : null, force: !!body.force }),
  'GET lists-search': async ({ query }) => searchLists(String(query.q || '')),

  // your own lists
  'POST custom': async ({ body }) => {
    if (!String(body.name || '').trim()) throw new HttpError(400, 'Give the list a name');
    const l = saveCustom({ ...listBody(body), id: newId('c') }, String(body.text || ''));
    try { return { ...(await change((s) => { s.blocking.custom.push(l); })), id: l.id }; } catch (e) { store.remove(l.id); throw e; }
  },
  'GET custom/:id': async ({ id }) => { const l = need(settings.value.blocking.custom.find((c) => c.id === id), 'The list'); const text = store.readCustom(id); return { ...l, text, samples: lists.parse(text, l).samples }; },
  'PUT custom/:id': async ({ body, id }) => {
    const old = need(settings.value.blocking.custom.find((c) => c.id === id), 'The list');
    const text = store.readCustom(id);
    let l = listBody(body, old);
    if (typeof body.text === 'string' || l.subdomains !== old.subdomains) l = saveCustom(l, typeof body.text === 'string' ? body.text : text);
    try { return await change((s) => { s.blocking.custom = s.blocking.custom.map((c) => (c.id === id ? l : c)); }); } catch (e) { store.writeCustom(id, text, old); throw e; }
  },
  'DELETE custom/:id': async ({ id }) => { const r = await change((s) => { s.blocking.custom = s.blocking.custom.filter((c) => c.id !== id); }); store.remove(id); return r; },

  // your own answers: single entries ...
  'POST records': async ({ body }) => {
    const names = String(body.name || '').split(/[\s,]+/).filter(Boolean);
    if (!names.length) throw new HttpError(400, 'Enter a name, for example wikipedia.org');
    let added;
    try { added = names.flatMap((n) => [n, ...(body.below && !n.startsWith('*.') ? [`*.${n}`] : [])]).flatMap((name) => (/^(A|AAAA)$/i.test(body.type) ? String(body.value || '').split(/[\s,]+/).filter(Boolean) : [body.value]).map((value) => checkRecord({ type: body.type, name, value, ttl: body.ttl }))); } catch (e) { throw new HttpError(400, e.message); }
    if (!added.length) throw new HttpError(400, 'Enter the answer, for example 185.15.58.224');
    const same = (a, b) => a.type === b.type && a.name === b.name && a.value === b.value;
    const r = await change((s) => {
      if (body.old) s.records = s.records.filter((x) => !same(x, body.old));
      // an alias and an address exclude each other: the new one counts
      s.records = s.records.filter((x) => !added.some((a) => same(a, x) || (a.name === x.name && (a.type === 'CNAME') !== (x.type === 'CNAME'))));
      s.records.push(...added);
    });
    return { ...r, added };
  },
  'POST records-remove': async ({ body }) => change((s) => { s.records = s.records.filter((x) => !(body.items || []).some((a) => a.type === x.type && a.name === x.name && a.value === x.value)); }),
  // ... and whole lists
  'POST dns-lists': async ({ body }) => {
    if (!String(body.name || '').trim()) throw new HttpError(400, 'Give the list a name');
    const id = newId('d'); const text = String(body.text || ''); const p = parseRecords(text);
    store.writeDns(id, text);
    try { return { ...(await change((s) => { s.dnsLists.push({ id, name: body.name, enabled: true, count: p.records.length, skipped: p.skipped, updatedAt: new Date().toISOString() }); })), id, samples: p.samples }; } catch (e) { store.removeDns(id); throw e; }
  },
  'GET dns-lists/:id': async ({ id }) => { const l = need(settings.value.dnsLists.find((x) => x.id === id), 'The list'); const text = store.readDns(id); const p = parseRecords(text); return { ...l, text, samples: p.samples, records: p.records.slice(0, 500), count: p.records.length }; },
  'PUT dns-lists/:id': async ({ body, id }) => {
    const l = { ...need(settings.value.dnsLists.find((x) => x.id === id), 'The list') };
    const before = store.readDns(id);
    for (const k of ['name', 'enabled']) if (k in body) l[k] = body[k];
    let samples = [];
    if (typeof body.text === 'string') { const p = parseRecords(body.text); store.writeDns(id, body.text); Object.assign(l, { count: p.records.length, skipped: p.skipped, updatedAt: new Date().toISOString() }); samples = p.samples; }
    try { return { ...(await change((s) => { s.dnsLists = s.dnsLists.map((x) => (x.id === id ? l : x)); })), samples }; } catch (e) { store.writeDns(id, before); throw e; }
  },
  'DELETE dns-lists/:id': async ({ id }) => { const r = await change((s) => { s.dnsLists = s.dnsLists.filter((x) => x.id !== id); }); store.removeDns(id); return r; },
  // the automatic list
  'GET auto': async ({ query }) => {
    const v = auto.read(DATA); const q = String(query.q || '').toLowerCase(); const text = store.readDns('auto');
    const names = v ? Object.entries(v.names).sort(([x], [y]) => x.localeCompare(y)) : [];
    const hits = q ? names.filter(([n, e]) => n.includes(q) || [...e.a, ...e.aaaa].some((ip) => ip.startsWith(q))) : names;
    return { ...settings.value.auto, home: homeCountry(), countries: popular.COUNTRIES, text, own: auto.namesFrom(text).names.length, state: autoState, from: (v && v.from) || null, at: v ? v.at : null, count: names.length, found: hits.length, entries: hits.slice(0, 300).map(([name, e]) => ({ name, a: e.a, aaaa: e.aaaa, at: e.at })), missing: v ? v.missing : [], failed: v ? v.failed : [], logged: settings.value.privacy.level === 0 };
  },
  'PUT auto': async ({ body }) => {
    if (typeof body.text === 'string') store.writeDns('auto', body.text);
    const r = await change((s) => { s.auto = { ...s.auto, ...Object.fromEntries(['enabled', 'popular', 'country', 'top', 'minutes'].filter((k) => k in body).map((k) => [k, body[k]])) }; });
    if (settings.value.auto.enabled) runAuto().catch(() => {});
    return { ...r, ...(typeof body.text === 'string' ? { names: auto.namesFrom(body.text) } : {}) };
  },
  'GET cache': async ({ query }) => engine('GET', `/cache?${new URLSearchParams({ q: String(query.q || '').toLowerCase(), limit: String(query.limit || 100) })}`),

  // rules, groups, devices
  'POST rules': async ({ body }) => change((s) => {
    const values = (body.type === 'regex' ? String(body.value || '').split(/\r?\n/) : String(body.value || '').split(/[\s,]+/)).map((v) => v.trim()).filter(Boolean);
    if (!values.length) throw new HttpError(400, body.type === 'regex' ? 'Enter an expression' : 'Enter a domain');
    for (const value of values) s.rules.push({ id: newId('r'), kind: body.kind, type: body.type, value, comment: body.comment, groups: body.groups || [0], enabled: true });
  }),
  'PUT rules/:id': async ({ body, id }) => change((s) => { const r = need(s.rules.find((x) => x.id === id), 'The rule'); for (const k of ['kind', 'type', 'value', 'comment', 'groups', 'enabled']) if (k in body) r[k] = body[k]; }),
  'DELETE rules/:id': async ({ id }) => change((s) => { s.rules = s.rules.filter((r) => r.id !== id); }),
  // "allow" or "block" from the query log and the test page; an opposite rule for the same name goes
  'POST quick': async ({ body }) => {
    const name = normDomain(String(body.name || ''), { allowSingleLabel: true });
    if (!name) throw new HttpError(400, 'Not a domain name');
    const kind = body.kind === 'allow' ? 'allow' : 'deny';
    const type = body.wildcard ? 'wildcard' : 'exact';
    const r = await change((s) => {
      s.rules = s.rules.filter((x) => !(x.type !== 'regex' && x.value === name && (x.kind !== kind || x.type === type)));
      s.rules.push({ id: newId('r'), kind, type, value: name, comment: String(body.comment || ''), groups: Array.isArray(body.groups) && body.groups.length ? body.groups : s.groups.map((g) => g.id), enabled: true });
    });
    // does it really work? A wider allow rule, for example, wins over a block
    const e = await engine('POST', '/explain', { name, type: 'A', client: body.client }).catch(() => null);
    const d = e && e.decision;
    if (d && d.action !== (kind === 'allow' ? 'allow' : 'block')) r.warning = `Saved, but ${name} is still ${d.action === 'allow' ? 'allowed' : 'blocked'} by ${d.source === 'list' ? 'the list' : 'the rule'} "${d.rule}". Remove that one first (Domains).`;
    return r;
  },
  'POST groups': async ({ body }) => change((s) => { s.groups.push({ ...body, id: Math.max(...s.groups.map((g) => g.id)) + 1 }); }),
  'PUT groups/:id': async ({ body, id }) => change((s) => { const g = need(s.groups.find((x) => x.id === Number(id)), 'The group'); for (const k of ['name', 'enabled', 'comment', 'safeSearch', 'services', 'schedule', 'upstream']) if (k in body) g[k] = body[k]; }),
  'DELETE groups/:id': async ({ id }) => change((s) => {
    const n = Number(id);
    if (n === 0) throw new HttpError(400, 'The default group cannot be deleted');
    s.groups = s.groups.filter((g) => g.id !== n);
    for (const x of [...s.rules, ...s.clients, ...s.blocking.lists, ...s.blocking.custom]) x.groups = x.groups.filter((g) => g !== n);
    s.clients = s.clients.map((c) => (c.groups.length ? c : { ...c, groups: [0] }));
  }),
  'POST clients': async ({ body }) => change((s) => {
    const c = { match: body.match, name: body.name, comment: body.comment, groups: Array.isArray(body.groups) ? body.groups : [0] };
    s.clients = s.clients.filter((x) => x.match !== (body.old || String(body.match || '').toLowerCase().trim()));
    s.clients.push(c);
  }),
  'POST clients-remove': async ({ body }) => change((s) => { s.clients = s.clients.filter((c) => c.match !== body.match); }),
  'GET network': network,

  // log and numbers
  'GET dashboard': async ({ query }) => dashboard(query),
  'GET queries': async ({ query }) => { await engine('POST', '/db/flush', {}).catch(() => {}); return { rows: (await log('search', filters(query))).map(row), statuses: STATUS.filter(Boolean).map(({ key, label, blocked }) => ({ key, label, blocked: !!blocked })) }; },
  'POST log-clear': async () => { dash = null; await engine('POST', '/db/clear', {}); return {}; },

  // tools
  'POST test': async ({ body }) => {
    const type = String(body.type || 'A').toUpperCase();
    if (!wire.TYPES[type]) throw new HttpError(400, `Unknown record type ${type}`);
    let name = String(body.name || '').trim();
    if (/^[\d.]+$|:/.test(name) && require('node:net').isIP(name)) name = wire.reverseName(name);
    try { name = /^https?:/.test(name) ? new URL(name).hostname : name; } catch { /* checked next */ }
    const n = normDomain(name, { allowSingleLabel: true });
    if (!n) throw new HttpError(400, 'Enter a name like example.com');
    return { name: n, type: name.endsWith('.arpa') && body.type !== 'PTR' ? 'PTR' : type, ...(await engine('POST', '/ask', { name: n, type: name.endsWith('.arpa') && !body.type ? 'PTR' : type, client: body.client || '127.0.0.1' }, 40000)) };
  },
  'POST selftest': async () => engine('POST', '/selftest', {}, 60000),
  'POST flush': async () => engine('POST', '/flush', {}),
  'POST notices-clear': async ({ body }) => engine('POST', '/notices/clear', { id: body.id }),
  'POST dhcp-probe': async () => engine('POST', '/dhcp/probe', {}, 20000),
  'POST device-check': async () => ({ token: `t${crypto.randomBytes(8).toString('hex')}`, ...(await engine('GET', '/check-zone')) }),
  'GET device-check': async ({ query, req }) => ({ ...(await engine('GET', `/check?token=${encodeURIComponent(query.token || '')}`)), browser: String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || null }),

  // backup, import, reset
  'GET backup': async () => ({ app: 'home-resolver', version: VERSION, exportedAt: new Date().toISOString(), settings: settings.value, custom: Object.fromEntries(settings.value.blocking.custom.map((c) => [c.id, store.readCustom(c.id)])), dns: Object.fromEntries([...settings.value.dnsLists.map((l) => l.id), 'auto'].map((id) => [id, store.readDns(id)])) }),
  'POST restore': async ({ body }) => {
    if (body.app !== 'home-resolver' || !body.settings) throw new HttpError(400, 'This is not a backup of Home Resolver');
    const next = normalise(body.settings);
    next.blocking.custom = next.blocking.custom.map((c) => saveCustom(c, String((body.custom || {})[c.id] || '')));
    next.blocking.lists = next.blocking.lists.map((l) => (store.has(l.id) ? l : { ...l, format: null, checkedAt: null }));
    next.dnsLists = next.dnsLists.map((l) => { store.writeDns(l.id, String((body.dns || {})[l.id] || '')); return { ...l, updatedAt: new Date().toISOString() }; });
    store.writeDns('auto', String((body.dns || {}).auto || ''));
    const r = await change(() => next);
    if (next.auto.enabled) runAuto().catch(() => {});
    const due = listsDue();
    if (due) updateLists(due).catch((e) => console.error(`lists: ${e.message}`));
    return { ...r, downloading: due ? due.ids.length : 0 };
  },
  'POST import': async ({ raw }) => {
    const { settings: next, report } = importPihole(raw, settings.value);
    const r = await change(() => normalise(next));
    const due = listsDue();
    if (due) updateLists(due).catch((e) => console.error(`lists: ${e.message}`));
    return { ...r, report };
  },
  'POST reset': async () => change(() => { const d = defaults(); const b = settings.value.blocking; const off = (l) => ({ ...l, enabled: false, groups: [0] }); return { ...d, timezone: settings.value.timezone, dnsLists: settings.value.dnsLists.map((l) => ({ ...l, enabled: false })), blocking: { ...d.blocking, lists: b.lists.map(off), custom: b.custom.map(off) } }; }),

  // encrypted DNS and access from outside the panel
  'PUT tls': async ({ body }) => {
    const cert = String(body.cert || '').trim(); const key = String(body.key || '').trim();
    let x; try { x = new crypto.X509Certificate(cert); } catch { throw new HttpError(400, 'The certificate is not readable. It starts with -----BEGIN CERTIFICATE-----'); }
    let k; try { k = crypto.createPrivateKey(key); } catch { throw new HttpError(400, 'The private key is not readable (or it has a password). It starts with -----BEGIN PRIVATE KEY-----'); }
    if (!x.checkPrivateKey(k)) throw new HttpError(400, 'Certificate and private key do not belong together');
    if (Date.parse(x.validTo) < Date.now()) throw new HttpError(400, `The certificate expired on ${x.validTo}`);
    lists.writeFile(path.join(TLS, 'cert.pem'), `${cert}\n`); lists.writeFile(path.join(TLS, 'key.pem'), `${key}\n`); fs.chmodSync(path.join(TLS, 'key.pem'), 0o600);
    const name = (x.subjectAltName || '').split(',').map((v) => v.trim()).filter((v) => v.startsWith('DNS:')).map((v) => v.slice(4)).find((v) => !v.startsWith('*'));
    const r = await change((s) => { if (name && !s.encrypted.hostname) s.encrypted.hostname = name; });
    return { ...r, tls: tlsInfo() };
  },
  'DELETE tls': async () => { fs.rmSync(TLS, { recursive: true, force: true }); return change((s) => { s.encrypted.dot = false; s.encrypted.doh = false; }); },
  'POST tokens': async ({ body }) => { const secret = `hr_${crypto.randomBytes(24).toString('base64url')}`; const r = await change((s) => { s.tokens.push({ id: newId('t'), name: body.name, write: !!body.write, hash: hash(secret), createdAt: new Date().toISOString() }); }); return { ...r, secret }; },
  'DELETE tokens/:id': async ({ id }) => change((s) => { s.tokens = s.tokens.filter((t) => t.id !== id); }),
};
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');
function tlsInfo() { try { const x = new crypto.X509Certificate(fs.readFileSync(path.join(TLS, 'cert.pem'))); return { names: x.subjectAltName || x.subject, until: new Date(x.validTo).toISOString(), issuer: x.issuer.split('\n').pop() }; } catch { return null; } }

// --- /api/v1: for Home Assistant and scripts, with a token. umbrelOS lets this path through without its login. ---------------------------

const v1 = {
  'GET status': async () => { const s = settings.value; return { version: VERSION, blocking: blockingActive(s), paused_until: s.blocking.pausedUntil, blocked_names: (await engine('GET', '/state')).size.block }; },
  'GET summary': async ({ query }) => { const d = await dashboard(query); const s = d.summary; return { queries: s.total, blocked: s.blocked, blocked_percent: s.total ? Math.round((s.blocked / s.total) * 1000) / 10 : 0, cached: s.cached, clients: s.clients, domains: s.domains, top_domains: d.top.domains, top_blocked: d.top.blocked, top_clients: d.top.clients }; },
  'GET queries': async ({ query }) => ({ queries: (await log('search', filters(query))).map(row) }),
  'POST blocking': async ({ body }) => { await routes['POST pause']({ body: { minutes: body.enabled === false ? body.minutes || 'forever' : 0 } }); return v1['GET status'](); },
  'GET metrics': async () => {
    const st = await engine('GET', '/state');
    const m = [['queries_total', 'counter', st.stats.queries], ['blocked_total', 'counter', st.stats.blocked], ['cached_total', 'counter', st.stats.cached], ['blocked_names', 'gauge', st.size.block], ['cache_entries', 'gauge', st.cache.size], ['blocking', 'gauge', st.blocking.active ? 1 : 0], ['unbound_up', 'gauge', st.unbound.running ? 1 : 0]];
    return m.map(([n, t, v]) => `# TYPE home_resolver_${n} ${t}\nhome_resolver_${n} ${v}\n`).join('');
  },
};
function authorise(req, write) {
  const secret = /^Bearer (\S+)$/.exec(req.headers.authorization || '');
  const h = secret && Buffer.from(hash(secret[1]));
  const t = h && settings.value.tokens.find((x) => crypto.timingSafeEqual(Buffer.from(x.hash), h));
  if (!t) throw new HttpError(401, 'Send a token from Settings, API: "Authorization: Bearer hr_..."');
  if (write && !t.write) throw new HttpError(403, 'This token may only read');
}

// --- HTTP ---------------------------------------------------------------------------------------------------------------------------------

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const HEAD = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin' };
const CSP = "default-src 'self'; img-src 'self' data: http://*.hr-check.home.arpa https://*.hr-check.home.arpa; style-src 'self'; script-src 'self'; frame-ancestors 'self'";
function serveStatic(res, pathname) {
  const file = path.join(PUBLIC, path.normalize(pathname === '/' ? 'index.html' : pathname.slice(1)));
  const type = MIME[path.extname(file)];
  if (!file.startsWith(PUBLIC + path.sep) || !type) { res.writeHead(404, HEAD); res.end('Not found'); return; }
  fs.readFile(file, (e, data) => { if (e) { res.writeHead(404, HEAD); res.end('Not found'); return; } res.writeHead(200, { ...HEAD, 'content-type': type, 'cache-control': 'no-cache', 'content-security-policy': CSP }); res.end(data); });
}
function rawBody(req, limit) {
  return new Promise((resolve, reject) => { const c = []; let n = 0; req.on('data', (x) => { n += x.length; if (n > limit) { reject(new HttpError(413, 'The file is too large')); req.destroy(); } else c.push(x); }); req.on('end', () => resolve(Buffer.concat(c))); req.on('error', reject); });
}
function find(table, method, p) {
  if (table[`${method} ${p}`]) return { fn: table[`${method} ${p}`] };
  const m = /^([a-z-]+)\/([A-Za-z0-9]+)$/.exec(p);
  return m && table[`${method} ${m[1]}/:id`] ? { fn: table[`${method} ${m[1]}/:id`], id: m[2] } : null;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    // umbrelOS lets /api/v1/ through without its login. "/api/v1/../settings" would match that rule too, so a path that
    // is not already in its plain form is refused.
    if (url.pathname !== req.url.split('?')[0] || /%2e|%2f|%5c|\/\//i.test(url.pathname)) throw new HttpError(400, 'Bad path');
    if (url.pathname === '/profile.mobileconfig') {
      const e = settings.value.encrypted;
      const proto = url.searchParams.get('proto') === 'dot' ? 'dot' : 'doh';
      if (!e.hostname) throw new HttpError(400, 'Enter the host name of your certificate first (Settings, Encrypted DNS)');
      res.writeHead(200, { ...HEAD, 'content-type': 'application/x-apple-aspen-config', 'content-disposition': `attachment; filename="home-resolver-${proto}.mobileconfig"` });
      res.end(mobileconfig({ hostname: e.hostname, proto, port: proto === 'doh' ? e.dohPort : e.dotPort }));
      return;
    }
    if (!url.pathname.startsWith('/api/')) { if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed'); serveStatic(res, url.pathname); return; }
    const outside = url.pathname.startsWith('/api/v1/');
    const hit = outside ? find(v1, req.method, url.pathname.slice(8)) : find(routes, req.method, url.pathname.slice(5));
    if (outside) authorise(req, req.method !== 'GET');
    // a page on another site cannot send this header, so it cannot change anything with your Umbrel login
    else if (req.method !== 'GET' && req.headers['x-resolver'] !== '1') throw new HttpError(403, 'Missing request header');
    if (!hit) throw new HttpError(404, 'Unknown API call');
    const isImport = url.pathname === '/api/import';
    const ctx = { req, id: hit.id, query: Object.fromEntries(url.searchParams), body: req.method === 'GET' || isImport ? {} : await ipc.body(req, 96 * 1024 * 1024), raw: isImport ? await rawBody(req, 256 * 1024 * 1024) : null };
    const out = await hit.fn(ctx);
    const text = typeof out === 'string';
    res.writeHead(200, { ...HEAD, 'cache-control': 'no-store', 'content-type': text ? 'text/plain; version=0.0.4' : 'application/json; charset=utf-8' });
    res.end(text ? out : JSON.stringify(out ?? {}));
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error(`${req.method} ${url.pathname}: ${e.stack || e.message}`);
    if (res.headersSent) { res.end(); return; }
    res.writeHead(status, { ...HEAD, 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: e.message, code: e.code }));
  }
});

async function main() {
  settings.load();
  process.env.TZ = settings.value.timezone || process.env.HOST_TZ || 'UTC';
  // take over lists of your own written before 0.3
  const old = settings.value.blocking.custom.filter((c) => c.format !== SCHEMA);
  if (old.length || !settings.fresh) settings.save({ ...settings.value, blocking: { ...settings.value.blocking, custom: settings.value.blocking.custom.map((c) => (c.format === SCHEMA ? c : saveCustom(c, store.readCustom(c.id)))) } });
  if (old.length) engine('POST', '/reload', {}).catch(() => {});
  server.listen(PORT, HOST, () => console.log(`Home Resolver ${VERSION}: panel on port ${PORT}`));
  const tick = () => { const due = listsDue(); if (due && !updating) updateLists(due).catch((e) => console.error(`lists: ${e.message}`)); };
  setTimeout(tick, 5000);
  setInterval(tick, 10 * 60 * 1000);
  setTimeout(() => { if (autoDue()) runAuto().catch(() => {}); }, 15000);
  setInterval(() => { if (autoDue()) runAuto().catch(() => {}); }, 60000);
  setInterval(() => { // a pause that is over leaves no trace in the settings
    const p = settings.value.blocking.pausedUntil;
    if (p && p !== 'forever' && Date.parse(p) < Date.now()) settings.save({ ...settings.value, blocking: { ...settings.value.blocking, pausedUntil: null } });
  }, 60000);
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => process.exit(0));
}

if (require.main === module) main().catch((e) => { console.error(e.stack); process.exit(1); });
module.exports = { routes, v1, listsDue, settings, store, find };
