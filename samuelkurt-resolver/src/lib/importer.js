'use strict';
// Takes over what you have in Pi-hole: its Teleporter export (v6: .zip with gravity.db and pihole.toml, v5: .tar.gz with
// JSON files). Lists, allowed and denied domains, regexes, groups, clients, local names, DHCP reservations.
const zlib = require('node:zlib');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { normDomain, isIp, normCidr, normMac, parseServer, checkRegex, parseUpstream } = require('./validate');
const { newId } = require('./settings');

const MAX = 512 * 1024 * 1024;

function unzip(buf) {
  const out = {};
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  if (end === -1) throw new Error('This is not a complete zip file');
  let at = buf.readUInt32LE(end + 16);
  let total = 0;
  for (let n = buf.readUInt16LE(end + 10); n > 0; n--) {
    if (buf.readUInt32LE(at) !== 0x02014b50) throw new Error('The zip file is damaged');
    const method = buf.readUInt16LE(at + 10); const size = buf.readUInt32LE(at + 20); const full = buf.readUInt32LE(at + 24);
    const nameLen = buf.readUInt16LE(at + 28); const head = buf.readUInt32LE(at + 42);
    const name = buf.toString('utf8', at + 46, at + 46 + nameLen);
    at += 46 + nameLen + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
    if (name.endsWith('/')) continue;
    if ((total += full) > MAX) throw new Error('The export is unusually large');
    const from = head + 30 + buf.readUInt16LE(head + 26) + buf.readUInt16LE(head + 28);
    const data = buf.subarray(from, from + size);
    out[name.replace(/^\.?\//, '')] = method === 8 ? zlib.inflateRawSync(data, { maxOutputLength: MAX }) : data;
  }
  return out;
}

function untar(buf) {
  const out = {};
  for (let at = 0; at + 512 <= buf.length;) {
    const name = buf.toString('utf8', at, at + 100).replace(/\0.*$/s, '');
    if (!name) break;
    const size = parseInt(buf.toString('latin1', at + 124, at + 136).replace(/\0.*$/s, '').trim() || '0', 8);
    const type = buf[at + 156];
    if (type === 48 || type === 0) out[name.replace(/^\.?\//, '')] = buf.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

// As much TOML as pihole.toml needs: tables, strings, numbers, booleans, arrays of strings
function toml(text) {
  const root = {}; let cur = root;
  const strip = (l) => { let q = false; for (let i = 0; i < l.length; i++) { if (l[i] === '"' && l[i - 1] !== '\\') q = !q; if (l[i] === '#' && !q) return l.slice(0, i); } return l; };
  const lines = text.split(/\r?\n/).map((l) => strip(l).trim());
  const val = (s) => { try { return JSON.parse(s.replace(/,\s*]$/, ']')); } catch { return s; } };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l) continue;
    const t = /^\[([^\]]+)\]$/.exec(l);
    if (t) { cur = root; for (const p of t[1].split('.')) cur = cur[p.trim()] ||= {}; if (typeof cur !== 'object') cur = {}; continue; }
    const m = /^([\w-]+)\s*=\s*(.*)$/.exec(l);
    if (!m) continue;
    let v = m[2];
    if (v.startsWith('[')) while (!v.endsWith(']') && i + 1 < lines.length) v += ` ${lines[++i]}`;
    cur[m[1]] = val(v);
  }
  return root;
}

function readGravity(buf) {
  const file = path.join(os.tmpdir(), `gravity-${newId('x')}.db`);
  fs.writeFileSync(file, buf, { mode: 0o600 });
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    const all = (sql) => { try { return db.prepare(sql).all(); } catch { return []; } };
    const link = (t, k) => all(`SELECT ${k} AS item, group_id AS g FROM ${t}`);
    const r = {
      groups: all('SELECT id, enabled, name, description FROM "group"'), lists: all('SELECT * FROM adlist'), domains: all('SELECT id, type, domain, enabled, comment FROM domainlist'), clients: all('SELECT id, ip, comment FROM client'),
      listGroups: link('adlist_by_group', 'adlist_id'), domainGroups: link('domainlist_by_group', 'domainlist_id'), clientGroups: link('client_by_group', 'client_id'),
    };
    db.close();
    return r;
  } finally { for (const x of ['', '-wal', '-shm']) fs.rmSync(file + x, { force: true }); }
}

function readV5(files) {
  // the exact file name: client_by_group.json also ends in group.json
  const json = (n) => { const k = Object.keys(files).find((f) => path.basename(f) === n); if (!k) return []; try { return JSON.parse(files[k].toString('utf8')) || []; } catch { return []; } };
  const dom = (n, type) => json(n).map((d) => (typeof d === 'string' ? { domain: d, enabled: 1, type } : { ...d, type }));
  const link = (n, k) => json(n).map((x) => ({ item: x[k], g: x.group_id }));
  return {
    groups: json('group.json'), lists: json('adlist.json').map((l) => (typeof l === 'string' ? { address: l, enabled: 1 } : l)), clients: json('client.json'),
    domains: [...dom('whitelist.exact.json', 0), ...dom('blacklist.exact.json', 1), ...dom('whitelist.regex.json', 2), ...dom('blacklist.regex.json', 3)],
    listGroups: link('adlist_by_group.json', 'adlist_id'), domainGroups: link('domainlist_by_group.json', 'domainlist_id'), clientGroups: link('client_by_group.json', 'client_id'),
  };
}

// -> { settings, report: { groups, lists, rules, clients, records, zones, dhcp, skipped: [..] } }
function importPihole(buf, settings) {
  const files = buf[0] === 0x50 && buf[1] === 0x4b ? unzip(buf) : buf[0] === 0x1f && buf[1] === 0x8b ? untar(zlib.gunzipSync(buf, { maxOutputLength: MAX })) : null;
  if (!files) throw new Error('Choose the file Pi-hole gives you under Settings, Teleporter (.zip or .tar.gz)');
  const find = (n) => { const k = Object.keys(files).find((f) => f === n || f.endsWith(`/${n}`)); return k ? files[k] : null; };
  const g = find('gravity.db') ? readGravity(find('gravity.db')) : readV5(files);
  const conf = find('pihole.toml') ? toml(find('pihole.toml').toString('utf8')) : {};
  if (!g.groups.length && !g.lists.length && !g.domains.length && !find('pihole.toml') && !find('custom.list')) throw new Error('Nothing from Pi-hole was found in this file');
  const s = structuredClone(settings);
  const report = { groups: 0, lists: 0, rules: 0, clients: 0, records: 0, zones: 0, dhcp: 0, upstream: 0, skipped: [] };
  const skip = (what, why) => { report.skipped.push(`${what}: ${why}`); };

  const map = new Map([[0, 0]]);
  for (const x of g.groups) {
    if (x.id === 0) continue;
    const have = s.groups.find((y) => y.name.toLowerCase() === String(x.name).toLowerCase());
    if (have) { map.set(x.id, have.id); continue; }
    const id = Math.max(...s.groups.map((y) => y.id)) + 1;
    s.groups.push({ id, name: String(x.name), enabled: !!x.enabled, comment: x.description || '' });
    map.set(x.id, id); report.groups++;
  }
  // an entry in no group goes to "Default"
  const groupsOf = (links, id) => { const r = links.filter((l) => l.item === id).map((l) => map.get(l.g)).filter((n) => n !== undefined); return r.length ? r : [0]; };

  for (const l of g.lists) {
    let url; try { url = new URL(l.address).href; } catch { skip(l.address, 'not a web address'); continue; }
    if (!/^https?:/.test(url)) { skip(url, 'only web addresses can be used'); continue; }
    if (s.blocking.lists.some((x) => x.url === url)) continue;
    const known = require('./catalog').LISTS.find((x) => x.url === url);
    s.blocking.lists.push({ url, name: known ? known.name : (l.comment || new URL(url).hostname), comment: l.comment || '', kind: l.type === 1 ? 'allow' : 'block', enabled: !!l.enabled, groups: groupsOf(g.listGroups, l.id) });
    report.lists++;
  }
  for (const d of g.domains) {
    const kind = d.type === 0 || d.type === 2 ? 'allow' : 'deny';
    const type = d.type >= 2 ? 'regex' : 'exact';
    let value = String(d.domain);
    if (type === 'regex') { try { checkRegex(value); } catch (e) { skip(value, e.message); continue; } } else { value = normDomain(value, { allowSingleLabel: true }); if (!value) { skip(d.domain, 'not a domain name'); continue; } }
    if (s.rules.some((r) => r.kind === kind && r.type === type && r.value === value)) continue;
    s.rules.push({ id: newId('r'), kind, type, value, enabled: !!d.enabled, comment: d.comment || '', groups: groupsOf(g.domainGroups, d.id) });
    report.rules++;
  }
  for (const c of g.clients) {
    const t = String(c.ip);
    const match = normMac(t) || (normCidr(t) && t.replace(/\/(32|128)$/, '')) || (t.startsWith(':') ? null : normDomain(t, { allowSingleLabel: true }));
    if (!match) { skip(t, t.startsWith(':') ? 'devices by network interface are not supported' : 'not an address or name'); continue; }
    if (s.clients.some((x) => x.match === match.toLowerCase())) continue;
    s.clients.push({ match, name: '', comment: c.comment || '', groups: groupsOf(g.clientGroups, c.id) });
    report.clients++;
  }

  const record = (type, name, value, ttl) => {
    const n = normDomain(name, { allowSingleLabel: true });
    if (!n) { skip(name, 'not a valid name'); return; }
    if (s.records.some((r) => r.type === type && r.name === n && r.value === value)) return;
    s.records.push({ type, name: n, value, ...(ttl ? { ttl: Number(ttl) } : {}) }); report.records++;
  };
  const dns = conf.dns || {};
  const hostLines = [...(Array.isArray(dns.hosts) ? dns.hosts : []), ...(find('custom.list') ? find('custom.list').toString('utf8').split('\n') : [])];
  for (const h of hostLines) { const [ip, ...names] = String(h).replace(/#.*/, '').trim().split(/\s+/); if (!isIp(ip || '')) continue; for (const n of names) record(ip.includes(':') ? 'AAAA' : 'A', n, ip); }
  const cn = [...(Array.isArray(dns.cnameRecords) ? dns.cnameRecords : []), ...(find('05-pihole-custom-cname.conf') ? find('05-pihole-custom-cname.conf').toString('utf8').split('\n').filter((l) => l.startsWith('cname=')).map((l) => l.slice(6)) : [])];
  for (const c of cn) { const p = String(c).split(',').map((x) => x.trim()); const ttl = /^\d+$/.test(p[p.length - 1]) ? p.pop() : null; const target = normDomain(p.pop() || '', { allowSingleLabel: true }); if (target) for (const n of p) record('CNAME', n, target, ttl); }
  for (const r of Array.isArray(dns.revServers) ? dns.revServers : []) {
    const [on, network, server, domain] = String(r).split(',').map((x) => x.trim());
    const sv = parseServer(server || '');
    if (on !== 'true' || !sv) continue;
    s.forwardZones.push({ domain: domain || '', network: normCidr(network) || '', server }); report.zones++;
  }
  const domain = typeof dns.domain === 'string' ? dns.domain : dns.domain && dns.domain.name;
  if (domain && normDomain(domain, { allowSingleLabel: true })) s.domain = { ...s.domain, name: domain };
  // Pi-hole's own servers are only noted, not switched to: how names are looked up stays your decision here
  for (const u of Array.isArray(dns.upstreams) ? dns.upstreams : []) { const p = parseUpstream(String(u)); if (!p || /^(127\.|::1)/.test(p.host) || s.upstream.servers.some((x) => x.address === p.text)) continue; s.upstream.servers.push({ address: p.text, name: p.text, enabled: s.upstream.mode !== 'recursive' }); report.upstream++; }
  const dh = conf.dhcp || {};
  for (const h of Array.isArray(dh.hosts) ? dh.hosts : []) {
    const p = String(h).split(',').map((x) => x.trim()); const mac = p.map(normMac).find(Boolean); const ip = p.find((x) => isIp(x) && !x.includes(':')) || ''; const name = p.find((x) => !normMac(x) && !isIp(x) && /^[a-z0-9-]+$/i.test(x) && !/^\d+[smhdw]?$/.test(x)) || '';
    if (!mac || s.dhcp.hosts.some((x) => x.mac === mac)) continue;
    s.dhcp.hosts.push({ mac, ip, name: name.toLowerCase() }); report.dhcp++;
  }
  for (const [a, b] of [['start', 'start'], ['end', 'end'], ['router', 'router'], ['netmask', 'netmask']]) if (isIp(dh[a] || '') && !s.dhcp[b]) s.dhcp[b] = dh[a]; // filled in, not switched on
  return { settings: s, report };
}

module.exports = { importPihole, unzip, untar, toml };
