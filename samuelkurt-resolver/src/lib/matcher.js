'use strict';
// Decides whether a name is blocked for a device. Order, the same as Pi-hole's:
//   1 allow rules (exact, wildcard, regex)   2 deny rules (exact, wildcard)   3 blocked services
//   4 allow lists   5 block lists   6 deny regex
// Every list and rule belongs to groups; a device sees what its groups contain.
const fsp = require('node:fs/promises');
const { parseRegex } = require('./validate');
const { typeName } = require('./wire');
const { SERVICES } = require('./catalog');

const breathe = () => new Promise((r) => setImmediate(r)); // long loads run in slices, so lookups continue meanwhile

class Matcher {
  constructor() {
    this.maps = { block: { wild: new Map(), exact: new Map() }, allow: { wild: new Map(), exact: new Map() } };
    this.combos = [[]]; // sets of lists that share names; a name stores only the number of its set
    this.step = new Map();
    this.lists = [];
    this.rules = [];
    this.groups = new Map();
    this.profiles = new Map();
    this.problems = [];
  }

  // lists: [{ id, name, kind, groups, file }], rules and groups as in the settings
  static async load({ lists = [], rules = [], groups = [] }) {
    const m = new Matcher();
    m.groups = new Map(groups.map((g) => [g.id, g]));
    for (const l of lists) {
      let text = '';
      try { text = l.entries ? `${l.entries.join('\n')}\n` : await fsp.readFile(l.file, 'latin1'); } catch (e) { if (e.code !== 'ENOENT') m.problems.push({ list: l.name, error: e.message }); continue; }
      m.lists.push(l);
      await m.addList(m.lists.length - 1, l.kind === 'allow' ? m.maps.allow : m.maps.block, text);
    }
    for (const r of rules) {
      if (!r.enabled) continue;
      if (r.type !== 'regex') { m.rules.push({ ...r }); continue; }
      try { m.rules.push({ ...r, regex: parseRegex(r.value) }); } catch (e) { m.problems.push({ rule: r.value, error: e.message }); }
    }
    return m;
  }

  async addList(index, maps, text) {
    let from = 0;
    let n = 0;
    for (;;) {
      const nl = text.indexOf('\n', from);
      if (nl === -1) break;
      if (nl > from) {
        const exact = text.charCodeAt(from) === 61; // "="
        const name = text.slice(exact ? from + 1 : from, nl);
        const map = exact ? maps.exact : maps.wild;
        map.set(name, this.combine(map.get(name) || 0, index));
      }
      from = nl + 1;
      if (++n % 20000 === 0) await breathe();
    }
    return n;
  }

  combine(combo, list) {
    const key = combo * 4096 + list;
    let next = this.step.get(key);
    if (next === undefined) {
      if (this.combos[combo].includes(list)) next = combo;
      else {
        const members = [...this.combos[combo], list];
        next = this.combos.push(members) - 1;
      }
      this.step.set(key, next);
    }
    return next;
  }

  // What applies to a device in these groups
  profile(groupIds) {
    const ids = groupIds.filter((id) => this.groups.has(id) && this.groups.get(id).enabled).sort((a, b) => a - b);
    const key = ids.join(',');
    let p = this.profiles.get(key);
    if (p) return p;
    const mine = (x) => x.groups.some((g) => ids.includes(g));
    const groups = ids.map((id) => this.groups.get(id));
    p = { key, ids, groups, listOn: this.lists.map(mine), hit: new Map(), rules: { allow: {}, deny: {} }, services: new Map(), safeSearch: groups.some((g) => g.safeSearch), schedules: groups.flatMap((g) => (g.schedule || []).map((s) => ({ ...s, group: g.name }))), upstream: (groups.find((g) => g.upstream && g.upstream.length) || {}).upstream || null };
    for (const kind of ['allow', 'deny']) {
      const own = this.rules.filter((r) => r.kind === kind && mine(r));
      p.rules[kind] = { exact: new Map(own.filter((r) => r.type === 'exact').map((r) => [r.value, r])), wild: new Map(own.filter((r) => r.type === 'wildcard').map((r) => [r.value, r])), regex: own.filter((r) => r.type === 'regex') };
    }
    for (const g of groups) for (const s of g.services || []) for (const d of (SERVICES[s] || { domains: [] }).domains) if (!p.services.has(d)) p.services.set(d, { id: s, group: g.name });
    p.types = [...p.rules.allow.regex, ...p.rules.deny.regex].some((r) => r.regex.types || r.regex.notTypes);
    p.cache = new Map();
    this.profiles.set(key, p);
    return p;
  }

  // first list of a combo that applies to the profile, or -1
  comboHit(p, combo) {
    let h = p.hit.get(combo);
    if (h === undefined) { const c = this.combos[combo].find((i) => p.listOn[i]); h = c === undefined ? -1 : c; p.hit.set(combo, h); }
    return h;
  }

  inLists(p, maps, name) {
    const e = maps.exact.get(name);
    if (e !== undefined) { const h = this.comboHit(p, e); if (h !== -1) return { list: this.lists[h], rule: name }; }
    for (let d = name; ;) {
      const w = maps.wild.get(d);
      if (w !== undefined) { const h = this.comboHit(p, w); if (h !== -1) return { list: this.lists[h], rule: d }; }
      const dot = d.indexOf('.');
      if (dot === -1) return null;
      d = d.slice(dot + 1);
    }
  }

  static walk(map, name) {
    if (!map.size) return null;
    for (let d = name; ;) {
      const r = map.get(d);
      if (r) return { hit: r, rule: d };
      const dot = d.indexOf('.');
      if (dot === -1) return null;
      d = d.slice(dot + 1);
    }
  }

  static regexHit(rules, name, type) {
    for (const r of rules) {
      const x = r.regex;
      if (x.types && !x.types.includes(type)) continue;
      if (x.notTypes && x.notTypes.includes(type)) continue;
      if (x.re.test(name) !== x.invert) return r;
    }
    return null;
  }

  // -> null (nothing says anything) or { action: 'allow'|'block', source, id, label, rule, reply }
  decide(name, typeNum, p) {
    const type = typeName(typeNum);
    const key = p.types ? `${type} ${name}` : name;
    const known = p.cache.get(key);
    if (known !== undefined) return known;
    const d = this.look(name, type, p);
    if (p.cache.size >= 20000) p.cache.clear();
    p.cache.set(key, d);
    return d;
  }

  look(name, type, p) {
    const byRule = (action, r, rule) => ({ action, source: r.type === 'regex' ? 'regex' : 'rule', id: r.id, label: r.comment || r.value, rule: rule || r.value, reply: r.regex ? r.regex.reply : null });
    const { allow, deny } = p.rules;
    let r = allow.exact.get(name);
    if (r) return byRule('allow', r);
    let w = Matcher.walk(allow.wild, name);
    if (w) return byRule('allow', w.hit, `*.${w.rule}`);
    r = Matcher.regexHit(allow.regex, name, type);
    if (r) return byRule('allow', r);
    r = deny.exact.get(name);
    if (r) return byRule('block', r);
    w = Matcher.walk(deny.wild, name);
    if (w) return byRule('block', w.hit, `*.${w.rule}`);
    w = Matcher.walk(p.services, name);
    if (w) return { action: 'block', source: 'service', id: w.hit.id, label: SERVICES[w.hit.id].name, rule: w.rule, reply: null };
    let l = this.inLists(p, this.maps.allow, name);
    if (l) return { action: 'allow', source: 'list', id: l.list.id, label: l.list.name, rule: l.rule, reply: null };
    l = this.inLists(p, this.maps.block, name);
    if (l) return { action: 'block', source: 'list', id: l.list.id, label: l.list.name, rule: l.rule, reply: null };
    r = Matcher.regexHit(deny.regex, name, type);
    if (r) return byRule('block', r);
    return null;
  }

  // Every list and rule that mentions the name, for "why is this blocked?"
  explain(name, type, p) {
    const out = [];
    const names = [];
    for (let d = name; d; d = d.includes('.') ? d.slice(d.indexOf('.') + 1) : '') names.push(d);
    for (const kind of ['allow', 'deny']) {
      const R = p.rules[kind];
      if (R.exact.has(name)) out.push({ kind, source: 'rule', id: R.exact.get(name).id, label: R.exact.get(name).comment || name, rule: name });
      for (const d of names) if (R.wild.has(d)) out.push({ kind, source: 'rule', id: R.wild.get(d).id, label: R.wild.get(d).comment || `*.${d}`, rule: `*.${d}` });
      for (const r of R.regex) if (Matcher.regexHit([r], name, type)) out.push({ kind, source: 'regex', id: r.id, label: r.comment || r.value, rule: r.value });
    }
    for (const d of names) if (p.services.has(d)) out.push({ kind: 'deny', source: 'service', id: p.services.get(d).id, label: SERVICES[p.services.get(d).id].name, rule: d });
    for (const [kind, maps] of [['allow', this.maps.allow], ['deny', this.maps.block]]) {
      const seen = new Set();
      const add = (combo, rule) => { for (const i of this.combos[combo || 0]) if (p.listOn[i] && !seen.has(i)) { seen.add(i); out.push({ kind, source: 'list', id: this.lists[i].id, label: this.lists[i].name, rule }); } };
      add(maps.exact.get(name), name);
      for (const d of names) add(maps.wild.get(d), d);
    }
    return out;
  }

  get size() { const m = this.maps; return { block: m.block.wild.size + m.block.exact.size, allow: m.allow.wild.size + m.allow.exact.size }; }
}

// Is a time window like { days: [1,2], from: "21:00", to: "06:30" } on now? A window over midnight belongs to the day it starts.
const minutes = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
function windowActive(w, now = new Date()) {
  const cur = now.getHours() * 60 + now.getMinutes();
  const from = minutes(w.from); const to = minutes(w.to);
  const today = now.getDay(); const yesterday = (today + 6) % 7;
  if (from === to) return w.days.includes(today);
  if (from < to) return w.days.includes(today) && cur >= from && cur < to;
  return (w.days.includes(today) && cur >= from) || (w.days.includes(yesterday) && cur < to);
}

module.exports = { Matcher, windowActive };
