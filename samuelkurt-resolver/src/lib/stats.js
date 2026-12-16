'use strict';
// Query counts over the last 24 hours in 5-minute buckets, kept in data/stats.json. Unbound's counters start at 0
// whenever it starts or reloads; a counter that went down is read as such a reset.
const fs = require('node:fs');

const BUCKET_MS = 5 * 60 * 1000;
const KEEP = 288; // 24 h

class Stats {
  constructor(file) {
    this.file = file;
    this.buckets = []; // [{ t, queries, hits }]
    this.prev = null; // last raw counters
    this.latest = null; // last full stats_noreset result
    this.latestAt = 0;
    this.load();
  }

  load() {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (Array.isArray(d.buckets)) this.buckets = d.buckets.filter((b) => Number.isFinite(b.t) && Number.isFinite(b.queries) && Number.isFinite(b.hits));
    } catch { /* first start */ }
  }

  save() {
    try {
      fs.writeFileSync(`${this.file}.tmp`, JSON.stringify({ buckets: this.buckets }));
      fs.renameSync(`${this.file}.tmp`, this.file);
    } catch (e) { console.error(`stats: ${e.message}`); }
  }

  // raw: parsed stats_noreset output
  add(raw, now = Date.now()) {
    this.latest = raw;
    this.latestAt = now;
    const cur = { queries: raw['total.num.queries'] || 0, hits: raw['total.num.cachehits'] || 0 };
    let dq = cur.queries;
    let dh = cur.hits;
    if (this.prev && cur.queries >= this.prev.queries && cur.hits >= this.prev.hits) {
      dq = cur.queries - this.prev.queries;
      dh = cur.hits - this.prev.hits;
    } else if (!this.prev) {
      // first sample after the panel started: what Unbound counted before is unknown territory, do not book it
      dq = 0; dh = 0;
    }
    this.prev = cur;
    const t = Math.floor(now / BUCKET_MS) * BUCKET_MS;
    let b = this.buckets[this.buckets.length - 1];
    if (!b || b.t !== t) { b = { t, queries: 0, hits: 0 }; this.buckets.push(b); }
    b.queries += dq;
    b.hits += dh;
    const cutoff = t - (KEEP - 1) * BUCKET_MS;
    while (this.buckets.length && this.buckets[0].t < cutoff) this.buckets.shift();
  }

  // 288 buckets, the empty ones filled with zero, oldest first
  series(now = Date.now()) {
    const t0 = Math.floor(now / BUCKET_MS) * BUCKET_MS - (KEEP - 1) * BUCKET_MS;
    const map = new Map(this.buckets.map((b) => [b.t, b]));
    const out = [];
    for (let i = 0; i < KEEP; i++) {
      const t = t0 + i * BUCKET_MS;
      const b = map.get(t);
      out.push({ t, queries: b ? b.queries : 0, hits: b ? b.hits : 0 });
    }
    return out;
  }

  summary(now = Date.now()) {
    const s = this.series(now);
    const queries = s.reduce((a, b) => a + b.queries, 0);
    const hits = s.reduce((a, b) => a + b.hits, 0);
    const r = this.latest || {};
    const answered = (r['num.answer.secure'] || 0) + (r['num.answer.bogus'] || 0);
    return {
      day: { queries, hits, hitRate: queries ? hits / queries : null },
      sinceStart: {
        queries: r['total.num.queries'] || 0,
        hits: r['total.num.cachehits'] || 0,
        prefetch: r['total.num.prefetch'] || 0,
        expired: r['total.num.expired'] || 0,
        // no lookup has gone out yet: Unbound reports 0, which would read as "0 ms"
        recursionAvgMs: r['total.num.cachemiss'] && r['total.recursion.time.avg'] != null ? r['total.recursion.time.avg'] * 1000 : null,
        recursionMedianMs: r['total.num.cachemiss'] && r['total.recursion.time.median'] != null ? r['total.recursion.time.median'] * 1000 : null,
        secure: r['num.answer.secure'] || 0,
        bogus: r['num.answer.bogus'] || 0,
        nxdomain: r['num.answer.rcode.NXDOMAIN'] || 0,
        servfail: r['num.answer.rcode.SERVFAIL'] || 0,
        dnssecChecked: answered,
      },
      memory: { rrset: r['mem.cache.rrset'] || 0, message: r['mem.cache.message'] || 0 },
      cached: { rrsets: r['rrset.cache.count'] || 0, messages: r['msg.cache.count'] || 0 },
      sampledAt: this.latestAt ? new Date(this.latestAt).toISOString() : null,
    };
  }
}

module.exports = { Stats, BUCKET_MS, KEEP };
