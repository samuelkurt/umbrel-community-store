'use strict';
// Names only your home knows: your records, devices with a DHCP address, the resolver itself.
const net = require('node:net');
const { reverseName, reverseAddress, rdata, TYPES } = require('./wire');

const SELF = 'resolver';

class LocalNames {
  // leases: [{ ip, name }]
  constructor(settings, leases = []) {
    this.domain = settings.domain;
    this.names = new Map(); // name -> [{ type, value, ttl }]
    this.wild = new Map();
    this.ptr = new Map(); // ip -> name
    const add = (map, name, r) => { if (!map.has(name)) map.set(name, []); map.get(name).push(r); };
    const put = (name, r) => {
      if (name.startsWith('*.')) { add(this.wild, name.slice(2), r); return; }
      add(this.names, name, r);
      if (this.domain.expand && !name.includes('.')) add(this.names, `${name}.${this.domain.name}`, r); // "nas" also as nas.home.arpa
    };
    for (const r of settings.records) {
      put(r.name, r);
      if ((r.type === 'A' || r.type === 'AAAA') && !r.name.startsWith('*.') && !this.ptr.has(r.value)) this.ptr.set(r.value, r.name.includes('.') || !this.domain.expand ? r.name : `${r.name}.${this.domain.name}`);
    }
    for (const l of leases) {
      if (!l.name) continue;
      const full = `${l.name}.${this.domain.name}`;
      const r = { type: net.isIPv6(l.ip) ? 'AAAA' : 'A', value: l.ip, ttl: 60 };
      if (!settings.records.some((x) => x.name === full || x.name === l.name)) { add(this.names, full, r); add(this.names, l.name, r); }
      if (!this.ptr.has(l.ip)) this.ptr.set(l.ip, full);
    }
    this.self = new Set([`${SELF}.home.arpa`, `${SELF}.${this.domain.name}`, SELF]);
  }

  records(name) {
    const own = this.names.get(name) || (this.domain.expand && !name.includes('.') && this.names.get(`${name}.${this.domain.name}`)); // "nas" is nas.home.arpa
    if (own) return own;
    for (let d = name; d.includes('.');) { d = d.slice(d.indexOf('.') + 1); const w = this.wild.get(d); if (w) return w; }
    return null;
  }

  // -> null (not ours) or { answers: [{ name, type, ttl, data }], cname: target still to be looked up | null }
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
    let list = this.records(name);
    if (!list) return null;
    const answers = [];
    let owner = null; // null: the asked name
    for (let hop = 0; hop < 16; hop++) {
      const c = list.find((r) => r.type === 'CNAME');
      if (!c || type === TYPES.CNAME) break;
      answers.push({ name: owner, type: 'CNAME', ttl: c.ttl, data: rdata('CNAME', c.value) });
      owner = c.value;
      list = this.records(c.value);
      if (!list) return { answers, cname: c.value };
    }
    for (const r of list) if (TYPES[r.type] === type) answers.push({ name: owner, type: r.type, ttl: r.ttl, data: rdata(r.type, r.value) });
    return { answers, cname: null };
  }

  // Names under the home domain are never sent out
  isHome(name) { return this.domain.local && (name === this.domain.name || name.endsWith(`.${this.domain.name}`)); }
  nameOf(ip) { return this.ptr.get(ip) || null; }
}

module.exports = { LocalNames, reverseName };
