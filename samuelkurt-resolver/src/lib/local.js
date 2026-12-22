'use strict';
// Names only your home knows: your records, devices with a DHCP address, the resolver itself.
const net = require('node:net');
const { reverseName, reverseAddress, rdata, TYPES } = require('./wire');

const SELF = 'resolver';

class LocalNames {
  // leases: [{ ip, name }]   lists: [{ name, records }], your DNS lists that are switched on
  constructor(settings, leases = [], lists = []) {
    this.domain = settings.domain;
    this.names = new Map(); // name -> { from, list: [{ type, value, ttl }] }
    this.wild = new Map();
    this.ptr = new Map(); // ip -> name
    // the first source that knows a name decides about it: single entries, then the lists in their order, then DHCP
    const add = (map, name, r, from) => { const e = map.get(name); if (!e) map.set(name, { from, list: [r] }); else if (e.from === from) e.list.push(r); };
    const put = (r, from) => {
      if (r.name.startsWith('*.')) { add(this.wild, r.name.slice(2), r, from); return; }
      add(this.names, r.name, r, from);
      const short = this.domain.expand && !r.name.includes('.');
      if (short) add(this.names, `${r.name}.${this.domain.name}`, r, from); // "nas" also as nas.home.arpa
      if ((r.type === 'A' || r.type === 'AAAA') && !this.ptr.has(r.value)) this.ptr.set(r.value, short ? `${r.name}.${this.domain.name}` : r.name);
    };
    for (const r of settings.records) put(r, 'Local DNS');
    for (const l of lists) for (const r of l.records) put(r, l.name);
    for (const l of leases) {
      if (!l.name) continue;
      const full = `${l.name}.${this.domain.name}`;
      const r = { type: net.isIPv6(l.ip) ? 'AAAA' : 'A', value: l.ip, ttl: 60 };
      add(this.names, full, r, 'DHCP'); add(this.names, l.name, r, 'DHCP');
      if (!this.ptr.has(l.ip)) this.ptr.set(l.ip, full);
    }
    this.self = new Set([`${SELF}.home.arpa`, `${SELF}.${this.domain.name}`, SELF]);
  }

  // -> { from, list } or null
  records(name) {
    const own = this.names.get(name) || (this.domain.expand && !name.includes('.') && this.names.get(`${name}.${this.domain.name}`)); // "nas" is nas.home.arpa
    if (own) return own;
    for (let d = name; d.includes('.');) { d = d.slice(d.indexOf('.') + 1); const w = this.wild.get(d); if (w) return w; }
    return null;
  }

  // -> null (not ours) or { answers: [{ name, type, ttl, data }], cname: target still to be looked up | null, from }
  lookup(name, type, localAddress) {
    if (this.self.has(name)) {
      const ok = localAddress && ((type === TYPES.A && net.isIPv4(localAddress)) || (type === TYPES.AAAA && net.isIPv6(localAddress)));
      return { answers: ok ? [{ name: null, type, ttl: 60, data: rdata('A', localAddress) }] : [], cname: null };
    }
    if (type === TYPES.PTR) {
      const ip = reverseAddress(name);
      const host = ip && (this.ptr.get(ip) || (ip === localAddress ? `${SELF}.${this.domain.name}` : null));
      if (host) return { answers: [{ name: null, type, ttl: 300, data: rdata('PTR', host) }], cname: null };
    }
    const hit = this.records(name);
    if (!hit) return null;
    const { from } = hit;
    let { list } = hit;
    const answers = [];
    let owner = null; // null: the asked name
    for (let hop = 0; hop < 16; hop++) {
      const c = list.find((r) => r.type === 'CNAME');
      if (!c || type === TYPES.CNAME) break;
      answers.push({ name: owner, type: 'CNAME', ttl: c.ttl, data: rdata('CNAME', c.value) });
      owner = c.value;
      const next = this.records(c.value);
      if (!next) return { answers, cname: c.value, from };
      list = next.list;
    }
    for (const r of list) if (TYPES[r.type] === type) answers.push({ name: owner, type: r.type, ttl: r.ttl, data: rdata(r.type, r.value) });
    return { answers, cname: null, from };
  }

  // Names under the home domain are never sent out
  isHome(name) { return this.domain.local && (name === this.domain.name || name.endsWith(`.${this.domain.name}`)); }
  nameOf(ip) { return this.ptr.get(ip) || null; }
}

module.exports = { LocalNames, reverseName };
