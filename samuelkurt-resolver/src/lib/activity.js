'use strict';
// Reads Unbound's log for the Activity page and the device check.
//   log-queries:       "<time> unbound[1:0] info: 192.168.1.5 example.com. A IN"
//   log-local-actions, inform zones:
//                      "<time> unbound[1:0] info: ads.example.com. always_null 192.168.1.5@53211 x.ads.example.com. A IN"
const QUERY = /^(.*?)\s+unbound\[[\d:]+\] info: ([0-9a-fA-F:.]+) (\S+?)\.? (\S+) IN\s*$/;
const LOCAL = /^(.*?)\s+unbound\[[\d:]+\] info: (\S+) ([a-z_]+) ([0-9a-fA-F:.]+)@\d+ (\S+?)\.? (\S+) IN\s*$/;
const BLOCKING = new Set(['always_null', 'always_nxdomain', 'always_refuse', 'deny', 'refuse']);

function parse(text) {
  const queries = [];
  const local = [];
  for (const line of text.split('\n')) {
    if (!line.includes(' info: ')) continue;
    let m = LOCAL.exec(line);
    if (m) { local.push({ time: m[1], zone: m[2].replace(/\.$/, ''), action: m[3], client: m[4], name: m[5], type: m[6] }); continue; }
    m = QUERY.exec(line);
    if (m) queries.push({ time: m[1], client: m[2], name: m[3], type: m[4] });
  }
  return { queries, local };
}

const key = (x) => `${x.time}|${x.client}|${x.name}|${x.type}`;

// Newest first, with blocked: true where a blocking zone answered the same query in the same second.
function recent(text, limit = 300) {
  const { queries, local } = parse(text);
  const blocked = new Map(local.filter((l) => BLOCKING.has(l.action)).map((l) => [key(l), l.zone]));
  const out = [];
  for (let i = queries.length - 1; i >= 0 && out.length < limit; i--) {
    const q = queries[i];
    if (q.name.endsWith('hr-check.home.arpa')) continue;
    const zone = blocked.get(key(q));
    out.push({ ...q, blocked: zone !== undefined, zone: zone || null });
  }
  return out;
}

function topOf(map, n) {
  return [...map].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, count]) => ({ key: k, count }));
}

// Counts over what the log still holds.
function summary(text, n = 10) {
  const { queries, local } = parse(text);
  const domains = new Map();
  const clients = new Map();
  const blockedNames = new Map();
  let total = 0;
  for (const q of queries) {
    if (q.name.endsWith('hr-check.home.arpa')) continue;
    total++;
    domains.set(q.name, (domains.get(q.name) || 0) + 1);
    clients.set(q.client, (clients.get(q.client) || 0) + 1);
  }
  let blocked = 0;
  for (const l of local) {
    if (!BLOCKING.has(l.action)) continue;
    blocked++;
    blockedNames.set(l.name, (blockedNames.get(l.name) || 0) + 1);
  }
  return {
    total,
    blocked,
    since: queries.length ? queries[0].time : null,
    topDomains: topOf(domains, n),
    topBlocked: topOf(blockedNames, n),
    topClients: topOf(clients, n),
  };
}

// The device check: which address asked for <token>.<zone>?
function findCheck(text, token, zone) {
  const want = `${token}.${zone}`;
  for (const l of parse(text).local) if (l.name === want) return { client: l.client };
  return null;
}

module.exports = { parse, recent, summary, findCheck, BLOCKING };
