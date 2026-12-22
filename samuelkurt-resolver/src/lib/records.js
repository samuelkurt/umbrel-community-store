'use strict';
// Your own DNS answers: one record, or a whole list of them as text. When a device asks for one of these names, the
// resolver returns what is written here and asks nobody.
const { normDomain, isIp } = require('./validate');
const { reverseName } = require('./wire');

const RECORD_TYPES = ['A', 'AAAA', 'CNAME', 'TXT', 'MX', 'SRV', 'PTR'];
const TTL = 60; // seconds devices keep an answer: short, so a change arrives quickly

// Checks one record and brings it into its stored form. Throws with a reason.
function checkRecord(r) {
  const type = String(r.type || '').trim().toUpperCase();
  const given = String(r.name ?? '').trim();
  if (!RECORD_TYPES.includes(type)) throw new Error(`Records of type ${r.type} are not supported`);
  const raw = type === 'PTR' && isIp(given) ? reverseName(given) : given;
  const wild = raw.startsWith('*.');
  const base = normDomain(wild ? raw.slice(2) : raw, { allowSingleLabel: true });
  if (!base) throw new Error(`Not a valid name: ${given || '(empty)'}`);
  let value = String(r.value ?? '').trim().slice(0, 2000);
  if (type === 'A' && !(isIp(value) && !value.includes(':'))) throw new Error(`${given}: "${value}" is not an IPv4 address`);
  if (type === 'AAAA' && !(isIp(value) && value.includes(':'))) throw new Error(`${given}: "${value}" is not an IPv6 address`);
  if (type === 'CNAME' || type === 'PTR') {
    const target = normDomain(value, { allowSingleLabel: true });
    if (!target) throw new Error(`${given}: "${value}" is not a valid target name`);
    if (target === base && !wild) throw new Error(`${given} cannot point to itself`);
    value = target;
  }
  if (type === 'MX' || type === 'SRV') {
    const p = value.split(/\s+/); const host = normDomain(p.pop() || '', { allowSingleLabel: true });
    if (p.length !== (type === 'MX' ? 1 : 3) || !host || p.some((n) => !/^\d{1,5}$/.test(n) || Number(n) > 65535)) throw new Error(type === 'MX' ? `${given}: write MX like "10 mail.example.org"` : `${given}: write SRV like "0 5 5060 sip.example.org" (priority, weight, port, host)`);
    value = [...p, host].join(' ');
  }
  if (type === 'TXT' && !value) throw new Error(`${given}: the text is empty`);
  const ttl = Number(r.ttl);
  return { type, name: wild ? `*.${base}` : base, value, ttl: Number.isInteger(ttl) && ttl >= 0 && ttl <= 604800 && r.ttl !== null && r.ttl !== '' ? ttl : TTL };
}

// Lines a hosts file has for the machine itself
const NEVER = /^(localhost|localhost\.localdomain|local|broadcasthost|ip6-.*)$/i;
const TYPED = new RegExp(`^(?:(\\d+)\\s+)?(?:IN\\s+)?(?:(\\d+)\\s+)?(${RECORD_TYPES.join('|')})[\\s,;|=]+(.+)$`, 'i');

// One line -> records. Understood:
//   wikipedia.org 185.15.58.224            wikipedia.org A 185.15.58.224       wikipedia.org = 185.15.58.224
//   wikipedia.org. 3600 IN A 185.15.58.224 (as dig shows it)                    wikipedia.org,A,185.15.58.224 (table)
//   185.15.58.224 wikipedia.org www.wikipedia.org (hosts file)                  *.example.org 192.168.1.9
//   www.example.org CNAME example.org                                           address=/example.org/192.168.1.9 (dnsmasq)
function parseLine(input) {
  let l = input;
  const unbound = /^local-data:\s*["'](.+)["']$/.exec(l);
  if (unbound) [, l] = unbound;
  const m = /^(address|host-record|cname)=(.+)$/.exec(l);
  if (m && m[1] === 'address') { // dnsmasq: the name and everything below it
    const p = m[2].split('/').filter(Boolean); const ip = p.pop();
    return p.flatMap((n) => [n, `*.${n}`]).map((name) => ({ name, type: ip.includes(':') ? 'AAAA' : 'A', value: ip }));
  }
  if (m) {
    const p = m[2].split(',').map((x) => x.trim()); const ttl = /^\d+$/.test(p[p.length - 1]) ? p.pop() : undefined;
    if (m[1] === 'cname') { const value = p.pop(); return p.map((name) => ({ name, type: 'CNAME', value, ttl })); }
    const ips = p.filter(isIp);
    return p.filter((x) => !isIp(x)).flatMap((name) => ips.map((ip) => ({ name, type: ip.includes(':') ? 'AAAA' : 'A', value: ip, ttl })));
  }
  const cells = l.replace(/^"([^"]*)"/, '$1');
  const first = /^([^\s,;|=]+?)(?:\s*(?:->|=>|→|[,;|=])\s*|\s+)(.+)$/.exec(cells);
  if (!first) return [];
  const name = first[1]; let rest = first[2].trim();
  if (isIp(name)) return rest.split(/[\s,;|]+/).filter((n) => n && !NEVER.test(n)).map((n) => ({ name: n, type: name.includes(':') ? 'AAAA' : 'A', value: name }));
  const t = TYPED.exec(rest);
  const type = t && t[3].toUpperCase(); const ttl = t ? t[1] || t[2] : undefined;
  if (t) rest = t[4].trim();
  if (type === 'TXT') return [{ name, type, ttl, value: rest.replace(/^"(.*)"$/s, '$1').replace(/"\s+"/g, '') }];
  rest = rest.replace(/"/g, '');
  if (!type || type === 'A' || type === 'AAAA') {
    const ips = rest.split(/[\s,;|]+/).filter(Boolean);
    if (ips.length && ips.every(isIp)) return ips.map((ip) => ({ name, type: type || (ip.includes(':') ? 'AAAA' : 'A'), ttl, value: ip }));
    // "www.example.org example.org": an alias, but only when both look like real names
    if (!type && ips.length === 1 && name.includes('.') && ips[0].includes('.') && !/^[\d.]+$/.test(ips[0])) return [{ name, type: 'CNAME', value: ips[0] }];
    return type ? [{ name, type, value: rest }] : []; // with a type given, the check says what is wrong
  }
  return [{ name, type, ttl, value: rest }];
}

// -> { records, skipped, samples: lines that could not be used, with the reason }
function parseRecords(text) {
  const out = new Map();
  let skipped = 0; const samples = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const l = raw.replace(/^\uFEFF/, '').trim();
    if (!l || /^(#|;|\/\/|\$TTL\b)/i.test(l)) continue;
    // a comment behind the entry, but not a # inside quotes
    const line = l.replace(/\s+[#;](?=(?:[^"]*"[^"]*")*[^"]*$).*$/, '');
    let list = []; let why = 'not understood';
    try { list = parseLine(line).map(checkRecord); } catch (e) { list = []; why = e.message; }
    if (!list.length) {
      if (/^(127\.0\.0\.1|::1|fe80::1%lo0|255\.255\.255\.255|ff0\d::\d)\s/.test(line) && line.split(/\s+/).slice(1).every((n) => NEVER.test(n))) continue;
      skipped++;
      if (samples.length < 5) samples.push(`${l.slice(0, 80)} (${why})`);
    }
    for (const r of list) out.set(`${r.type} ${r.name} ${r.value}`, r);
  }
  return { records: [...out.values()], skipped, samples };
}

module.exports = { checkRecord, parseRecords, RECORD_TYPES, TTL };
