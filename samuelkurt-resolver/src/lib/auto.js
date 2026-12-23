'use strict';
// The automatic list: names looked up before anyone asks, kept in data/dns/auto.db. The panel fills it (AutoJob writes
// through AutoDb), the engine answers from it (AutoReader). It may hold a million names, so nothing here loads them all.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { DatabaseSync } = require('node:sqlite');
const { normDomain, isIp } = require('./validate');
const { ipBytes, ipv6Text } = require('./wire');

const MAX_OWN = 10000;
const FRONT = 5000; // so many popular websites, and all names of your own, are looked up in every round
const REST_DAYS = 30; // the others once in this time
const REST_RATE = 10; // names a second: a home router keeps track of every lookup, so a million names take their time
const BATCH = 60;
const DAY = 864e5;

// Text with names and web addresses in any order -> { names, skipped }. "https://de.wikipedia.org/wiki/DNS" counts as
// de.wikipedia.org. For a plain domain its www. name comes along, because that is where most sites lead.
function namesFrom(text) {
  const out = new Set(); let skipped = 0;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, '').trim();
    if (!line) continue;
    let used = false;
    for (const token of line.split(/[\s,;|"'<>]+/)) {
      if (!token || /^\d+$/.test(token)) continue; // "1,google.com": a table with ranks
      let host = token;
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(token) || /[/:?]/.test(token)) { try { host = new URL(/:\/\//.test(token) ? token : `https://${token}`).hostname; } catch { continue; } }
      const n = isIp(host.replace(/^\[|\]$/g, '')) ? null : normDomain(host.replace(/^\*\./, ''));
      if (!n) continue;
      used = true;
      out.add(n);
      if (n.split('.').length === 2) out.add(`www.${n}`);
    }
    if (!used) skipped++;
  }
  return { names: [...out].slice(0, MAX_OWN), skipped };
}

const file = (dataDir) => path.join(dataDir, 'dns', 'auto.db');
const pack = (ips) => (ips && ips.length ? Buffer.concat(ips.map(ipBytes)) : null);
const unpack = (blob, size) => { const out = []; if (blob) { const b = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength); for (let i = 0; i < b.length; i += size) out.push(size === 4 ? b.subarray(i, i + 4).join('.') : ipv6Text(b, i)); } return out; };
const entry = (r) => ({ a: unpack(r.a, 4), aaaa: unpack(r.aaaa, 16), cnames: r.cnames ? r.cnames.split(' ') : [], ttl: r.ttl, at: r.at });

// own, asked: place among the names you entered or your devices ask for; pop: place on a list of popular websites. A name
// can be all three, and goes when it is none. tried: last lookup; at: last answer, which stays when a lookup fails.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS names(name TEXT PRIMARY KEY, own INTEGER, asked INTEGER, pop INTEGER, gen INTEGER, front INTEGER NOT NULL DEFAULT 0, tried INTEGER NOT NULL DEFAULT 0, state INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL DEFAULT 0, ttl INTEGER, a BLOB, aaaa BLOB, cnames TEXT) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS n_due ON names(front, tried, pop);
CREATE INDEX IF NOT EXISTS n_own ON names(own) WHERE own IS NOT NULL;
CREATE INDEX IF NOT EXISTS n_asked ON names(asked) WHERE asked IS NOT NULL;
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
`;
const OK = 1; const MISSING = 2; const FAILED = 3;
const breathe = () => new Promise((r) => setImmediate(r)); // long work runs in slices, so the panel stays usable

class AutoDb {
  constructor(dataDir) {
    this.file = file(dataDir);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    try { this.open(); } catch { // damaged: everything in it can be looked up again
      try { this.db.close(); } catch { /* never opened */ }
      for (const x of ['', '-wal', '-shm']) fs.rmSync(this.file + x, { force: true });
      this.open();
    }
    this.takeOver(dataDir);
  }
  open() {
    this.db = new DatabaseSync(this.file); this.st = new Map(); this.kept = new Map();
    this.maybe = new Set(); this.all = false; // names that may have become superfluous; all: look through everything
    this.db.exec('PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA journal_size_limit=8000000; PRAGMA busy_timeout=3000;');
    this.db.exec(SCHEMA);
  }
  close() { this.db.close(); }
  q(sql) { let s = this.st.get(sql); if (!s) { s = this.db.prepare(sql); this.st.set(sql, s); } return s; }
  tx(fn) { this.db.exec('BEGIN'); try { const r = fn(); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; } }
  get(key) { const r = this.q('SELECT value FROM meta WHERE key=?').get(key); return r ? JSON.parse(r.value) : null; }
  set(key, value) { this.q('INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value)); }

  // Up to 0.5.1 the list was a JSON file
  takeOver(dataDir) {
    const old = path.join(dataDir, 'dns', 'auto.json');
    if (!fs.existsSync(old)) return;
    try {
      const names = Object.entries(JSON.parse(fs.readFileSync(old, 'utf8')).names);
      this.tx(() => { for (const [n, e] of names) this.q('INSERT OR IGNORE INTO names(name,front,state,at,ttl,a,aaaa,cnames) VALUES(?,1,1,?,?,?,?,?)').run(n, e.at, e.ttl || 300, pack(e.a), pack(e.aaaa), (e.cnames || []).join(' ') || null); });
      this.all = true;
    } catch { /* unreadable: looked up again */ }
    for (const f of ['auto.json', 'popular.json']) fs.rmSync(path.join(dataDir, 'dns', f), { force: true });
  }

  // The names you entered ("own") or your devices ask for ("asked") are now these
  setNames(kind, names) {
    const other = kind === 'own' ? 'asked' : 'own';
    this.tx(() => {
      for (const r of this.q(`SELECT name FROM names WHERE ${kind} IS NOT NULL`).all()) this.maybe.add(r.name);
      this.q(`UPDATE names SET ${kind}=NULL, front=(${other} IS NOT NULL OR ifnull(pop<?,0)) WHERE ${kind} IS NOT NULL`).run(this.top());
      names.forEach((n, i) => this.q(`INSERT INTO names(name,${kind},front) VALUES(?,?,1) ON CONFLICT(name) DO UPDATE SET ${kind}=excluded.${kind}, front=1`).run(n, i));
    });
  }
  top() { return this.get('top') || FRONT; } // so many of each list of popular websites are looked up in every round

  // fn(from, to) for 5,000 names at a time, in alphabetical order: millions of them must not stop the panel
  async slices(fn) {
    for (let from = ''; from !== '\uffff';) {
      const r = this.q('SELECT name FROM names WHERE name>? ORDER BY name LIMIT 1 OFFSET 4999').get(from);
      const to = r ? r.name : '\uffff';
      this.tx(() => fn(from, to));
      from = to;
      await breathe();
    }
  }
  // Popular websites from an (async) iterable of [name, place], best places first; `lists` is how many lists they come
  // from. Only when all of them have arrived do the old ones go. A name that comes again keeps its first, best place.
  async setPopular(entries, lists = 1) {
    const gen = (this.get('gen') || 0) + 1; this.set('gen', gen);
    const top = Math.floor(FRONT / lists);
    let part = []; let n = 0;
    const flush = async () => {
      this.tx(() => { for (const [name, place] of part) n += Number(this.q('INSERT INTO names(name,pop,gen,front) VALUES(?,?,?,?) ON CONFLICT(name) DO UPDATE SET pop=excluded.pop, gen=excluded.gen, front=max(excluded.front, own IS NOT NULL, asked IS NOT NULL) WHERE gen IS NOT excluded.gen').run(name, place, gen, place < top ? 1 : 0).changes); });
      part = []; await breathe();
    };
    for await (const e of entries) { part.push(e); if (part.length >= 1000) await flush(); }
    await flush();
    if (n) { this.set('top', top); await this.dropPopular('gen IS NOT ?', gen); }
    return n;
  }
  limitPopular(max) { return this.dropPopular('pop>=?', max); }
  async dropPopular(where, value) {
    await this.slices((from, to) => this.q(`UPDATE names SET pop=NULL, gen=NULL, front=(own IS NOT NULL OR asked IS NOT NULL) WHERE name>? AND name<=? AND pop IS NOT NULL AND ${where}`).run(from, to, value));
    this.all = true;
  }
  // Names that nobody wants any more go, and the disk space with them
  async sweep() {
    const none = 'own IS NULL AND asked IS NULL AND pop IS NULL';
    if (this.all) await this.slices((from, to) => this.q(`DELETE FROM names WHERE name>? AND name<=? AND ${none}`).run(from, to));
    else this.tx(() => { for (const n of this.maybe) this.q(`DELETE FROM names WHERE name=? AND ${none}`).run(n); });
    this.maybe.clear();
    if (!this.all) return;
    this.all = false;
    while (this.q('PRAGMA freelist_count').get().freelist_count) { this.db.exec('PRAGMA incremental_vacuum(2000)'); await breathe(); }
    this.q('PRAGMA wal_checkpoint(TRUNCATE)').get(); // or the journal keeps its size, as large as the list itself
  }
  // Counting millions of names takes a moment. What took long is used again for a while, 50 times as long as it took.
  slow(key, fn) {
    const k = this.kept.get(key);
    if (k && performance.now() < k.until) return k.value;
    const t = performance.now(); const value = fn(); const took = performance.now() - t;
    this.kept.set(key, { value, until: took < 20 ? 0 : t + took * 50 });
    return value;
  }

  // What to look up next: first your names, then the others of this round, then the rest
  due(round) {
    const pick = (sql, ...a) => this.q(`SELECT name FROM names WHERE ${sql} LIMIT ${BATCH}`).all(...a).map((r) => r.name);
    const own = pick('own IS NOT NULL AND tried<? ORDER BY own', round);
    return own.length ? own : pick('front=1 AND tried<? ORDER BY tried, pop', round);
  }
  dueRest(now) { return this.q(`SELECT name FROM names WHERE front=0 AND tried<? ORDER BY tried, pop LIMIT ${BATCH}`).all(now - REST_DAYS * DAY).map((r) => r.name); }

  // results: [{ name, status: 'ok'|'missing'|'failed', a, aaaa, cnames, ttl }] -> how many names have an answer for the first time
  save(results, now) {
    let added = 0;
    this.tx(() => {
      for (const r of results) {
        if (r.status === 'ok') {
          const before = this.q('SELECT at FROM names WHERE name=?').get(r.name);
          if (before && !before.at) added++;
          this.q(`UPDATE names SET tried=?, state=${OK}, at=?, ttl=?, a=?, aaaa=?, cnames=? WHERE name=?`).run(now, now, r.ttl ?? null, pack(r.a), pack(r.aaaa), (r.cnames || []).join(' ') || null, r.name);
        } else if (r.status === 'missing') this.q(`UPDATE names SET tried=?, state=${MISSING}, at=0, ttl=NULL, a=NULL, aaaa=NULL, cnames=NULL WHERE name=?`).run(now, r.name);
        else this.q(`UPDATE names SET tried=CASE front WHEN 1 THEN ? ELSE ? END, state=${FAILED} WHERE name=?`).run(now, now - (REST_DAYS - 1) * DAY, r.name); // one of the rest: again tomorrow
      }
    });
    return added;
  }

  progress(round) {
    const n = (sql, ...a) => this.q(`SELECT COUNT(*) AS n FROM names WHERE ${sql}`).get(...a).n;
    return { front: { done: n('front=1 AND tried>=?', round), total: n('front=1') }, rest: this.slow('rest', () => ({ done: n('front=0 AND tried>0'), total: n('front=0') })) };
  }
  counts() {
    return this.slow('counts', () => {
      const r = this.q(`SELECT COUNT(*) AS total, ifnull(SUM(at>0),0) AS stored, ifnull(SUM(at>0 AND own IS NOT NULL),0) AS own, ifnull(SUM(at>0 AND own IS NULL AND asked IS NOT NULL),0) AS asked, ifnull(SUM(at>0 AND own IS NULL AND asked IS NULL AND pop IS NOT NULL),0) AS popular, ifnull(SUM(state=${MISSING}),0) AS missing, ifnull(SUM(state=${FAILED}),0) AS failed FROM names`).get();
      let bytes = 0; for (const x of ['', '-wal']) try { bytes += fs.statSync(this.file + x).size; } catch { /* not there */ }
      return { ...r, bytes };
    });
  }
  search(q, limit = 300) {
    const ip = isIp(q) ? ipBytes(q) : null;
    const where = `at>0${ip ? ` AND instr(${net.isIPv4(q) ? 'a' : 'aaaa'}, ?)>0` : q ? ' AND instr(name, ?)>0' : ''}`; const args = q ? [ip || q] : [];
    return { found: q ? this.q(`SELECT COUNT(*) AS n FROM names WHERE ${where}`).get(...args).n : this.counts().stored, entries: this.q(`SELECT * FROM names WHERE ${where} ORDER BY name LIMIT ${limit}`).all(...args).map((r) => ({ name: r.name, ...entry(r) })) };
  }
  missing(limit = 40) { return this.q(`SELECT name FROM names WHERE state=${MISSING} LIMIT ${limit}`).all().map((r) => r.name); }
}

// The engine's view: reads the file while the panel writes to it. What it renews by itself stays in memory.
class AutoReader {
  constructor(dataDir) { this.file = file(dataDir); this.renewed = new Map(); this.db = null; this.next = 0; }
  row(name) {
    try {
      if (!this.db) {
        if (Date.now() < this.next || !fs.existsSync(this.file)) { if (Date.now() >= this.next) this.next = Date.now() + 5000; return null; }
        this.db = new DatabaseSync(this.file, { readOnly: true }); this.db.exec('PRAGMA busy_timeout=50');
        this.st = this.db.prepare('SELECT at,ttl,a,aaaa,cnames FROM names WHERE name=? AND at>0');
      }
      return this.st.get(name) || null;
    } catch { this.close(); this.next = Date.now() + 5000; return null; } // the real lookup is always there
  }
  get(name) {
    const r = this.row(name);
    if (!r) { this.renewed.delete(name); return undefined; }
    const n = this.renewed.get(name);
    if (n && n.at > r.at) return n.gone ? undefined : n;
    return entry(r);
  }
  has(name) { return this.get(name) !== undefined; }
  set(name, e) { if (this.renewed.size >= 20000) this.renewed.delete(this.renewed.keys().next().value); this.renewed.set(name, e); }
  delete(name) { this.set(name, { gone: true, at: Date.now() }); }
  close() { if (this.db) try { this.db.close(); } catch { /* closed */ } this.db = null; }
}

// Goes through the names, round by round. config() -> settings.auto; own(), asked() -> names; popular(countries, max) ->
// iterable of [name, place]; countries(chosen) -> the ones that apply; resolve(names) -> results, see AutoDb.save
class AutoJob {
  constructor({ db, config, own, asked, popular, countries, resolve, now = Date.now, rate = REST_RATE }) {
    Object.assign(this, { db, config, own, asked, popular, countries, resolve, now, rate });
    this.state = { running: false, phase: null, error: null, note: null, last: 0 };
    this.again = false; this.wake = () => {}; this.idle = Promise.resolve();
  }
  // now, because something changed or someone pressed the button; a round under way starts over with the new names
  start() { this.again = true; this.state.error = null; this.wake(); return this.tick(); }
  // every few seconds: is anything due?
  tick() {
    const s = this.state;
    if (s.running || !this.config().enabled || (s.error && this.now() - s.last < 5 * 60000)) return this.idle;
    s.running = true;
    this.idle = this.run().then(() => { s.error = null; }, (e) => { s.error = e.message; }).finally(() => { s.running = false; s.phase = null; s.last = this.now(); });
    return this.idle;
  }
  async run() {
    let worked = false;
    for (;;) {
      const c = this.config();
      if (!c.enabled) return;
      if (this.again || this.now() - (this.db.get('round') || 0) >= c.minutes * 60000 - 5000) { await this.begin(c); continue; }
      let names = this.db.due(this.db.get('round'));
      const rest = !names.length;
      if (rest) {
        if (this.db.get('finished') !== this.db.get('round')) { this.db.set('finished', this.db.get('round')); this.db.set('added', this.added || 0); this.added = 0; }
        names = this.db.dueRest(this.now());
        if (!names.length) return;
      }
      this.state.phase = rest ? 'rest' : 'front';
      const t = this.now();
      let res;
      try { res = await this.resolve(names); } catch { res = names.map((name) => ({ name, status: 'failed' })); }
      // nothing at all works: the internet or the engine is down, so keep what is there, with its age
      if (res.every((r) => r.status === 'failed') && (res.length >= 12 || !worked)) throw new Error('No name could be looked up. The last known answers stay in use.');
      worked = true;
      const added = this.db.save(res, this.now());
      if (!rest) this.added = (this.added || 0) + added;
      const wait = rest ? (names.length / this.rate) * 1000 - (this.now() - t) : 0;
      if (wait > 0 && !this.again) await new Promise((r) => { const timer = setTimeout(r, wait); this.wake = () => { clearTimeout(timer); r(); }; });
      if (rest && !this.again && names.length === BATCH) { const v = (BATCH * 1000) / Math.max(1, this.now() - t); this.speed = this.speed ? this.speed * 0.9 + v * 0.1 : v; }
    }
  }
  async begin(c) {
    this.again = false; this.state.phase = 'names';
    const round = this.now();
    this.db.setNames('own', this.own());
    this.db.setNames('asked', c.top ? await this.asked(c.top) : []);
    this.state.note = null;
    const have = this.db.get('popular') || {}; const countries = [...new Set(this.countries(c.lists))]; const key = [...countries].sort().join();
    const same = (have.lists || have.country) === key; // "country": before 0.7
    let complete = true;
    if (c.popular && !(same && have.max >= c.popular && round - have.at < 7 * DAY)) {
      try {
        const count = await this.db.setPopular(this.popular(countries, c.popular), countries.length);
        if (!count) throw new Error('the list is empty');
        this.db.set('popular', { lists: key, max: c.popular, at: round });
      } catch (e) { this.state.note = `The list of popular websites could not be downloaded: ${e.message}`; complete = same; }
    } else if ((have.max || 0) > c.popular) { await this.db.limitPopular(c.popular); this.db.set('popular', { ...have, max: c.popular }); }
    if (complete) await this.db.sweep();
    this.db.set('round', round);
  }
  status() {
    const round = this.db.get('round') || 0; const n = this.db.counts();
    return { state: { ...this.state }, at: this.db.get('finished'), progress: this.db.progress(round), stored: n.stored, from: { own: n.own, asked: n.asked, popular: n.popular, added: this.db.get('added') || 0 }, missingCount: n.missing, failedCount: n.failed, bytes: n.bytes, rate: this.rate, speed: Math.min(this.rate, this.speed || this.rate), front: FRONT };
  }
}

module.exports = { namesFrom, AutoDb, AutoReader, AutoJob, MAX_OWN, FRONT };
