'use strict';
// Answers by question. An expired answer is kept for a day: it bridges the gap when a fresh lookup fails or takes long.
const wire = require('./wire');

const STALE_FOR = 24 * 3600;

class Cache {
  constructor({ entries = 10000, minTtl = 0, maxTtl = 86400 } = {}) { this.map = new Map(); this.configure({ entries, minTtl, maxTtl }); this.evicted = 0; }
  configure({ entries, minTtl, maxTtl }) { this.max = entries; this.minTtl = minTtl; this.maxTtl = maxTtl; while (this.map.size > this.max) this.map.delete(this.map.keys().next().value); }

  put(key, raw, info, extra = {}) {
    if (!this.max) return null;
    let ttl = wire.cacheTtl(info);
    if (!ttl && !(info.rcode === 0 && info.answers && this.minTtl)) return null;
    ttl = Math.min(this.maxTtl, Math.max(this.minTtl, ttl));
    const e = { raw, info, ttl, at: Date.now(), hits: 0, ...extra };
    this.map.delete(key);
    this.map.set(key, e);
    if (this.map.size > this.max) { this.map.delete(this.map.keys().next().value); this.evicted++; }
    return e;
  }

  // -> { entry, age, state: 'fresh'|'stale' } or null
  get(key) {
    const e = this.map.get(key);
    if (!e) return null;
    const age = Math.floor((Date.now() - e.at) / 1000);
    if (age >= e.ttl + STALE_FOR) { this.map.delete(key); return null; }
    this.map.delete(key); // move to the young end
    this.map.set(key, e);
    e.hits++;
    return { entry: e, age, state: age < e.ttl ? 'fresh' : 'stale' };
  }
  clear() { const n = this.map.size; this.map.clear(); return n; }
  get size() { return this.map.size; }
}

module.exports = { Cache };
