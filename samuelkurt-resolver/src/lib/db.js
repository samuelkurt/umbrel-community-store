'use strict';
// The query log: SQLite in data/queries.db (or in memory, when nothing may be written to disk). The engine writes in
// small batches; the panel opens the same file read-only, so a long search never holds up lookups.
const { DatabaseSync } = require('node:sqlite');

// What happened to a query. blocked: counts as blocked.
const STATUS = [
  null,
  { id: 1, key: 'forwarded', label: 'Looked up' },
  { id: 2, key: 'cache', label: 'From the cache' },
  { id: 3, key: 'stale', label: 'From the cache (expired)' },
  { id: 4, key: 'local', label: 'Local name' },
  { id: 5, key: 'list', label: 'Blocked by a list', blocked: true },
  { id: 6, key: 'rule', label: 'Blocked by a rule', blocked: true },
  { id: 7, key: 'regex', label: 'Blocked by a regex', blocked: true },
  { id: 8, key: 'service', label: 'Blocked service', blocked: true },
  { id: 9, key: 'schedule', label: 'Offline by schedule', blocked: true },
  { id: 10, key: 'special', label: 'Special name', blocked: true },
  { id: 11, key: 'cname', label: 'Blocked, hidden behind another name', blocked: true },
  { id: 12, key: 'upstream', label: 'Blocked by the DNS server asked', blocked: true },
  { id: 13, key: 'ratelimit', label: 'Too many queries' },
  { id: 14, key: 'failed', label: 'Failed' },
];
const STATUS_ID = Object.fromEntries(STATUS.filter(Boolean).map((s) => [s.key, s.id]));
const BLOCKED = STATUS.filter((s) => s && s.blocked).map((s) => s.id).join(',');
const CACHED = `${STATUS_ID.cache},${STATUS_ID.stale}`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS domains(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS clients(id INTEGER PRIMARY KEY, ip TEXT NOT NULL UNIQUE, name TEXT, mac TEXT, first INTEGER, last INTEGER, queries INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS strings(id INTEGER PRIMARY KEY, s TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS queries(id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, status INTEGER NOT NULL, type INTEGER NOT NULL, domain INTEGER NOT NULL, client INTEGER NOT NULL, via INTEGER, ref INTEGER, rcode INTEGER, ms REAL, dnssec INTEGER);
CREATE INDEX IF NOT EXISTS q_ts ON queries(ts);
CREATE TABLE IF NOT EXISTS devices(mac TEXT PRIMARY KEY, ip TEXT, name TEXT, first INTEGER, last INTEGER);
`;

class QueryDb {
  constructor(file, { readOnly = false } = {}) {
    this.file = file;
    this.db = new DatabaseSync(file, { readOnly });
    this.st = new Map();
    if (readOnly) { this.db.exec('PRAGMA busy_timeout=3000'); return; }
    if (file !== ':memory:') this.db.exec('PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=3000;');
    this.db.exec(SCHEMA);
    this.ids = { domains: new Map(), strings: new Map(), clients: new Map() };
  }

  q(sql) { let s = this.st.get(sql); if (!s) { s = this.db.prepare(sql); if (this.st.size > 200) this.st.clear(); this.st.set(sql, s); } return s; }

  idOf(table, col, value) {
    if (value === null || value === undefined) return null;
    const m = this.ids[table];
    let id = m.get(value);
    if (id !== undefined) return id;
    const r = this.q(`SELECT id FROM ${table} WHERE ${col}=?`).get(value);
    id = r ? r.id : Number(this.q(`INSERT INTO ${table}(${col}) VALUES(?)`).run(value).lastInsertRowid);
    if (m.size > 50000) m.clear();
    m.set(value, id);
    return id;
  }

  // rows: [{ ts, status, type, domain, client, via, ref, rcode, ms, dnssec }]
  insert(rows) {
    if (!rows.length) return;
    this.db.exec('BEGIN');
    try {
      const ins = this.q('INSERT INTO queries(ts,status,type,domain,client,via,ref,rcode,ms,dnssec) VALUES(?,?,?,?,?,?,?,?,?,?)');
      const seen = new Map();
      for (const r of rows) {
        const c = this.idOf('clients', 'ip', r.client);
        ins.run(r.ts, r.status, r.type, this.idOf('domains', 'name', r.domain), c, this.idOf('strings', 's', r.via), this.idOf('strings', 's', r.ref), r.rcode, r.ms, r.dnssec);
        const s = seen.get(c) || { n: 0, first: r.ts, last: r.ts };
        s.n++; s.last = Math.max(s.last, r.ts); seen.set(c, s);
      }
      const up = this.q('UPDATE clients SET queries=queries+?, first=COALESCE(first,?), last=MAX(COALESCE(last,0),?) WHERE id=?');
      for (const [id, s] of seen) up.run(s.n, s.first, s.last, id);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); for (const m of Object.values(this.ids)) m.clear(); throw e; }
  }

  setClient(ip, name, mac) { this.q('UPDATE clients SET name=?, mac=COALESCE(?,mac) WHERE ip=?').run(name, mac, ip); }
  setDevices(list, now = Date.now()) {
    const s = this.q('INSERT INTO devices(mac,ip,name,first,last) VALUES(?,?,?,?,?) ON CONFLICT(mac) DO UPDATE SET ip=excluded.ip, name=COALESCE(excluded.name,name), last=excluded.last');
    this.db.exec('BEGIN');
    try { for (const d of list) s.run(d.mac, d.ip, d.name || null, now, now); this.db.exec('COMMIT'); } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  devices() { return this.q('SELECT * FROM devices ORDER BY last DESC').all(); }
  clientList() { return this.q('SELECT * FROM clients ORDER BY last DESC LIMIT 2000').all(); }

  // Deletes at most `max` old rows, so a big clean-up is spread out. -> rows deleted
  prune(before, max = 5000) {
    const n = Number(this.q('DELETE FROM queries WHERE id IN (SELECT id FROM queries WHERE ts<? ORDER BY ts LIMIT ?)').run(before, max).changes);
    if (this.file !== ':memory:') this.db.exec('PRAGMA incremental_vacuum(2000)');
    return n;
  }
  // Names no query mentions any more. Walks the whole table, so only once a day.
  sweep() { const n = Number(this.db.prepare('DELETE FROM domains WHERE id NOT IN (SELECT DISTINCT domain FROM queries)').run().changes); this.ids.domains.clear(); return n; }
  clear() { this.db.exec('DELETE FROM queries; DELETE FROM domains; DELETE FROM strings; DELETE FROM clients; DELETE FROM devices;'); if (this.file !== ':memory:') try { this.db.exec('VACUUM'); } catch { /* the panel is reading; the space is reused */ } for (const m of Object.values(this.ids)) m.clear(); }

  // --- reading ------------------------------------------------------------------------------------------------

  where(f) {
    const w = []; const a = [];
    if (f.from) { w.push('q.ts>=?'); a.push(f.from); }
    if (f.to) { w.push('q.ts<?'); a.push(f.to); }
    if (f.before) { w.push('q.id<?'); a.push(f.before); }
    if (f.after) { w.push('q.id>?'); a.push(f.after); }
    if (f.client) { w.push('q.client IN (SELECT id FROM clients WHERE ip=? OR name LIKE ? ESCAPE \'\\\')'); a.push(f.client, like(f.client)); }
    if (f.domain) { w.push('q.domain IN (SELECT id FROM domains WHERE name LIKE ? ESCAPE \'\\\')'); a.push(like(f.domain)); }
    if (f.type) { w.push('q.type=?'); a.push(f.type); }
    if (f.status === 'blocked') w.push(`q.status IN (${BLOCKED})`);
    else if (f.status === 'allowed') w.push(`q.status NOT IN (${BLOCKED})`);
    else if (f.status === 'cached') w.push(`q.status IN (${CACHED})`);
    else if (STATUS_ID[f.status]) { w.push('q.status=?'); a.push(STATUS_ID[f.status]); }
    if (f.via) { w.push('q.via=(SELECT id FROM strings WHERE s=?)'); a.push(f.via); }
    return { sql: w.length ? `WHERE ${w.join(' AND ')}` : '', args: a };
  }

  search(f = {}) {
    const { sql, args } = this.where(f);
    return this.q(`SELECT q.id,q.ts,q.status,q.type,d.name AS domain,c.ip AS client,c.name AS clientName,v.s AS via,r.s AS ref,q.rcode,q.ms,q.dnssec
      FROM queries q JOIN domains d ON d.id=q.domain JOIN clients c ON c.id=q.client LEFT JOIN strings v ON v.id=q.via LEFT JOIN strings r ON r.id=q.ref
      ${sql} ORDER BY q.id DESC LIMIT ?`).all(...args, Math.min(1000, f.limit || 100));
  }

  summary(f = {}) {
    const { sql, args } = this.where(f);
    const by = this.q(`SELECT q.status AS s, COUNT(*) AS n FROM queries q ${sql} GROUP BY q.status`).all(...args);
    const m = this.q(`SELECT COUNT(DISTINCT q.client) AS clients, COUNT(DISTINCT q.domain) AS domains FROM queries q ${sql}`).get(...args);
    const ms = this.q(`SELECT AVG(q.ms) AS ms, SUM(q.dnssec=1) AS secure, SUM(q.dnssec=2) AS bogus FROM queries q ${sql ? `${sql} AND` : 'WHERE'} q.status=${STATUS_ID.forwarded}`).get(...args);
    const out = { total: 0, blocked: 0, cached: 0, byStatus: {}, clients: m.clients, domains: m.domains, avgMs: ms.ms, secure: ms.secure || 0, bogus: ms.bogus || 0 };
    for (const { s, n } of by) { out.total += n; if (STATUS[s].blocked) out.blocked += n; if (s === STATUS_ID.cache || s === STATUS_ID.stale) out.cached += n; out.byStatus[STATUS[s].key] = n; }
    return out;
  }

  overTime(f, bucket) {
    const { sql, args } = this.where(f);
    return this.q(`SELECT (q.ts/${bucket})*${bucket} AS t, COUNT(*) AS total, SUM(q.status IN (${BLOCKED})) AS blocked, SUM(q.status IN (${CACHED})) AS cached FROM queries q ${sql} GROUP BY 1 ORDER BY 1`).all(...args);
  }
  clientsOverTime(f, bucket, n = 8) {
    const top = this.top('clients', f, n).map((r) => r.key);
    const { sql, args } = this.where(f);
    const rows = this.q(`SELECT (q.ts/${bucket})*${bucket} AS t, c.ip AS client, COUNT(*) AS n FROM queries q JOIN clients c ON c.id=q.client ${sql} GROUP BY 1,2 ORDER BY 1`).all(...args);
    return { clients: top, rows };
  }

  // what: domains, blockedDomains, clients, blockedClients, types, via, blockedBy
  top(what, f = {}, n = 10, exclude = []) {
    const g = { ...f };
    if (what.startsWith('blocked')) g.status = 'blocked';
    if (what === 'domains') g.status = 'allowed';
    const { sql, args } = this.where(g);
    const col = { domains: 'd.name', blockedDomains: 'd.name', clients: 'c.ip', blockedClients: 'c.ip', types: 'q.type', via: 'v.s', blockedBy: 'v.s' }[what];
    const join = { d: 'JOIN domains d ON d.id=q.domain', c: 'JOIN clients c ON c.id=q.client', v: 'JOIN strings v ON v.id=q.via', q: '' }[col[0]];
    const extra = what === 'via' ? `${sql ? ' AND' : 'WHERE'} q.status=${STATUS_ID.forwarded}` : '';
    const rows = this.q(`SELECT ${col} AS key${col === 'c.ip' ? ', c.name AS name' : ''}, COUNT(*) AS n FROM queries q ${join} ${sql}${extra} GROUP BY 1 ORDER BY n DESC LIMIT ?`).all(...args, n + exclude.length);
    return rows.filter((r) => !exclude.includes(r.key)).slice(0, n);
  }

  range() { return this.q('SELECT MIN(ts) AS first, MAX(ts) AS last, COUNT(*) AS n FROM queries').get(); }
  close() { this.st.clear(); this.db.close(); }
}

// "ads" finds it anywhere, "*.example.com" and "ads*" work as written
function like(s) {
  const e = String(s).toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`);
  return e.includes('*') ? e.replace(/\*/g, '%') : `%${e}%`;
}

module.exports = { QueryDb, STATUS, STATUS_ID };
