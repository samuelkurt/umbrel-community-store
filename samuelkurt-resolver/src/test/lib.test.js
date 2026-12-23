'use strict';
// The parts one by one: packets, rules, lists, settings, names, DHCP, time, importer.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { execFileSync } = require('node:child_process');
const wire = require('../lib/wire');
const { parseUpstream, parseRegex, checkRegex, normDomain, normCidr } = require('../lib/validate');
const lists = require('../lib/lists');
const { Matcher, windowActive } = require('../lib/matcher');
const { normalise, defaults, Settings, blockingActive } = require('../lib/settings');
const netinfo = require('../lib/netinfo');
const { LocalNames } = require('../lib/local');
const { Cache } = require('../lib/cache');
const dhcp = require('../lib/dhcp');
const ntp = require('../lib/ntp');
const unbound = require('../lib/unbound');
const { importPihole, toml } = require('../lib/importer');
const { parseRecords } = require('../lib/records');
const { safeSearchTarget, SERVICES, UPSTREAMS } = require('../lib/catalog');

const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hr-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

test('packets: build, read, adapt, truncate', () => {
  const q = wire.parseQuery(wire.buildQuery('ExAmple.com', 'AAAA', { id: 7, dnssec: true }));
  assert.equal(q.name, 'example.com');
  assert.equal(q.type, 28);
  assert.equal(q.edns.dnssec, true);
  const raw = wire.buildAnswer(q, { answers: [{ name: null, type: 'CNAME', ttl: 300, data: wire.rdata('CNAME', 'www.example.net') }, { name: 'www.example.net', type: 'AAAA', ttl: 60, data: wire.ipBytes('2001:db8::1') }] });
  const info = wire.inspect(raw);
  assert.deepEqual([info.cnames, info.addresses, info.minTtl, wire.cacheTtl(info)], [['www.example.net'], ['2001:db8::1'], 60, 60]);
  // for a client without EDNS that wrote the name in capitals, 20 seconds later
  const plain = Buffer.concat([wire.buildQuery('EXAMPLE.COM', 'AAAA', { id: 99 }).subarray(0, 12 + 13 + 4)]);
  plain.writeUInt16BE(0, 10);
  const c = wire.parseQuery(plain);
  const out = wire.adapt(raw, info, c, { age: 20 });
  const d = wire.describe(out);
  assert.equal(d.id, 99);
  assert.deepEqual(d.answer.map((a) => a.ttl), [280, 40]);
  assert.equal(out.readUInt16BE(10), 0, 'no EDNS for a client that does not speak it');
  assert.ok(out.includes(Buffer.from('EXAMPLE')), 'the question comes back as it was written');
  const big = wire.buildAnswer(q, { answers: Array.from({ length: 60 }, (_, i) => ({ name: null, type: 'AAAA', ttl: 60, data: wire.ipBytes(`2001:db8::${i}`) })) });
  const cut = wire.truncate(big, q);
  assert.ok(cut.length < 200 && wire.describe(cut).flags.tc);
  assert.equal(wire.reverseAddress(wire.reverseName('2001:db8::1:2')), '2001:db8::1:2');
  assert.equal(wire.reverseAddress('4.3.2.1.in-addr.arpa'), '1.2.3.4');
  for (const bad of [Buffer.alloc(5), Buffer.concat([wire.buildQuery('a.b', 'A').subarray(0, 14)]), Buffer.from('0000010000010000000000000cc00c0001', 'hex')]) assert.throws(() => wire.parseQuery(bad));
  // a name that points to itself must not hang
  const loop = Buffer.from('00000100000100000000000 0c00c00010001'.replace(/ /g, ''), 'hex');
  assert.throws(() => wire.parseQuery(loop), /loop|short/);
});

test('input checks', () => {
  assert.equal(normDomain('Bücher.Example.'), 'xn--bcher-kva.example');
  assert.equal(normCidr('fd00::/8'), 'fd00::/8');
  for (const bad of ['a b.com', '-a.com', 'x.com\nserver:', '']) assert.equal(normDomain(bad), null);
  for (const u of UPSTREAMS) assert.ok(parseUpstream(u.address), u.address);
  for (const bad of ['dns.quad9.net', 'tls://', 'https://user:pw@dns.example/x', '9.9.9.9#0', 'ftp://9.9.9.9']) assert.equal(parseUpstream(bad), null, bad);
  assert.equal(parseUpstream('https://dns.example').text, 'https://dns.example/dns-query');
  assert.throws(() => checkRegex('(a+)+$'), /extremely long/);
  assert.throws(() => checkRegex('('), /group/i);
  const r = parseRegex('^[[:alnum:]]+\\.track\\.;querytype=A,AAAA;reply=nxdomain');
  assert.ok(r.re.test('Ab1.track.example'));
  assert.deepEqual([r.types, r.reply], [['A', 'AAAA'], 'nxdomain']);
});

test('lists: formats, and which entries include subdomains', () => {
  const text = ['# note', '! note', '0.0.0.0 ads.example.com tracker.example.com # x', '127.0.0.1 localhost', 'plain.example.org', '*.wild.example.org', '||adb.example.com^', '||opt.example.com^$third-party', '@@||ok.example.com^', 'two words'].join('\r\n');
  const p = lists.parse(text);
  assert.deepEqual(p.entries, ['=ads.example.com', '=tracker.example.com', 'plain.example.org', 'wild.example.org', 'adb.example.com']);
  assert.equal(p.skipped, 3);
  assert.ok(lists.parse(text, { subdomains: 'yes' }).entries.includes('ads.example.com'));
  assert.ok(lists.parse(text, { subdomains: 'no' }).entries.includes('=plain.example.org'));
  assert.ok(lists.parse(text, { kind: 'allow' }).entries.includes('ok.example.com'));
});

test('matching: order of rules and lists, groups', async () => {
  const G = [{ id: 0, name: 'Default', enabled: true }, { id: 1, name: 'Kids', enabled: true, services: ['tiktok'] }, { id: 2, name: 'Off', enabled: false }];
  const m = await Matcher.load({
    groups: G,
    lists: [{ id: 'a', name: 'Block A', kind: 'block', groups: [0], entries: ['bad.com', '=only.net', 'multi.org'] }, { id: 'b', name: 'Block B', kind: 'block', groups: [1], entries: ['multi.org', 'kids.com'] }, { id: 'c', name: 'Allow', kind: 'allow', groups: [0, 1], entries: ['good.bad.com'] }, { id: 'd', name: 'In a group that is off', kind: 'block', groups: [2], entries: ['nobody.com'] }],
    rules: [{ id: 'r1', kind: 'deny', type: 'regex', value: '^ads[0-9]+\\.', enabled: true, groups: [0] }, { id: 'r2', kind: 'allow', type: 'exact', value: 'ads7.shop.com', enabled: true, groups: [0] }, { id: 'r3', kind: 'deny', type: 'wildcard', value: 'good.bad.com', enabled: true, groups: [1] }, { id: 'r4', kind: 'deny', type: 'regex', value: '^v6only\\.;querytype=AAAA', enabled: true, groups: [0] }, { id: 'r5', kind: 'deny', type: 'regex', value: '(', enabled: true, groups: [0] }],
  });
  const p0 = m.profile([0]); const p1 = m.profile([1]); const both = m.profile([1, 0]);
  const d = (n, p = p0, t = 1) => { const x = m.decide(n, t, p); return x ? `${x.action} ${x.label}` : null; };
  assert.equal(d('x.bad.com'), 'block Block A');
  assert.equal(d('bad.com', p1), null);
  assert.equal(d('only.net'), 'block Block A');
  assert.equal(d('www.only.net'), null, 'a hosts-file entry means exactly that name');
  assert.equal(d('good.bad.com'), 'allow Allow', 'an allow list wins over a block list');
  assert.equal(d('x.good.bad.com', p1), 'block good.bad.com', 'a rule wins over an allow list');
  assert.equal(d('multi.org', p1), 'block Block B');
  assert.equal(d('kids.com', both), 'block Block B', 'a device in two groups gets both');
  assert.equal(d('ads3.shop.com'), 'block ^ads[0-9]+\\.');
  assert.equal(d('ads7.shop.com'), 'allow ads7.shop.com', 'allow wins over deny');
  assert.equal(d('www.tiktok.com', p1), 'block TikTok');
  assert.equal(d('www.tiktok.com'), null);
  assert.equal(d('v6only.net', p0, 1), null);
  assert.equal(d('v6only.net', p0, 28), 'block ^v6only\\.;querytype=AAAA');
  assert.equal(m.decide('nobody.com', 1, m.profile([2])), null, 'a group that is off blocks nothing');
  assert.equal(m.problems.length, 1, 'a broken regex is reported, the rest works');
  assert.deepEqual(m.explain('good.bad.com', 'A', both).map((x) => `${x.kind} ${x.source} ${x.label}`), ['deny rule *.good.bad.com', 'allow list Allow', 'deny list Block A']);
});

test('schedules, also over midnight', () => {
  const w = { days: [1], from: '21:00', to: '06:30' }; // Monday evening
  const at = (d, h, m = 0) => new Date(2026, 11, d, h, m); // 21 December 2026 is a Monday
  assert.equal(windowActive(w, at(21, 20, 59)), false);
  assert.equal(windowActive(w, at(21, 21)), true);
  assert.equal(windowActive(w, at(22, 6, 29)), true);
  assert.equal(windowActive(w, at(22, 6, 30)), false);
  assert.equal(windowActive(w, at(22, 22)), false);
  assert.equal(windowActive({ days: [2], from: '08:00', to: '12:00' }, at(22, 9)), true);
});

test('settings from 0.2 are taken over, nothing gets lost', (t) => {
  const dir = tmp(t); const file = path.join(dir, 'settings.json');
  const old = { listen: { mode: 'auto', addresses: [] }, allow: ['192.168.0.0/16', '10.0.0.0/8'], ipv6: 'auto', cache: 'large', prefetch: true, serveExpired: false, rebindProtection: true, rebindExceptions: ['plex.direct'], queryLog: false, localNames: [{ name: 'nas.home.arpa', ip: '192.168.1.20' }, { name: 'nas.home.arpa', ip: 'fd00::20' }], forwardZones: [{ domain: 'fritz.box', server: '192.168.178.1' }], blocking: { enabled: true, answer: 'nxdomain', autoUpdate: false, bypass: ['192.168.1.40/32'], pausedUntil: null, lists: [{ id: 'aaaaaaaaaaaa', url: 'https://example.com/l.txt', name: 'L', kind: 'allow', enabled: false, count: 5 }], custom: [{ id: 'c0123456789a', name: 'Mine', kind: 'block', enabled: true, count: 2 }] } };
  fs.writeFileSync(file, JSON.stringify(old));
  const s = new Settings(file); const v = s.load();
  assert.deepEqual(v.access, { local: true, networks: ['192.168.0.0/16', '10.0.0.0/8'] });
  assert.deepEqual(v.records.map((r) => `${r.type} ${r.name} ${r.value}`), ['A nas.home.arpa 192.168.1.20', 'AAAA nas.home.arpa fd00::20']);
  assert.deepEqual([v.forwardZones[0].domain, v.forwardZones[0].server], ['fritz.box', '192.168.178.1']);
  assert.deepEqual([v.cache.size, v.cache.stale, v.blocking.answer, v.blocking.update, v.rebindExceptions[0]], ['large', false, 'nxdomain', 'off', 'plex.direct']);
  assert.deepEqual([v.blocking.lists[0].kind, v.blocking.lists[0].enabled, v.blocking.custom[0].name], ['allow', false, 'Mine']);
  assert.equal(v.groups[1].name, 'No blocking');
  assert.deepEqual(v.clients, [{ match: '192.168.1.40', name: '', comment: '', groups: [1] }]);
  assert.ok(fs.existsSync(`${file}.v0.2`), 'the old file is kept');
  s.save(v);
  assert.deepEqual(new Settings(file).load(), v, 'saving and loading changes nothing');
});

test('settings: bad input is refused with a reason, bad files are survived', (t) => {
  const bad = (patch, re) => assert.throws(() => normalise({ ...defaults(), ...patch }, { strict: true }), re);
  bad({ access: { networks: '0.0.0.0/0' } }, /whole internet/);
  bad({ upstream: { mode: 'forward', servers: [] } }, /at least one DNS server/);
  bad({ upstream: { servers: [{ address: 'quad9' }] } }, /Not a DNS server/);
  bad({ records: [{ type: 'A', name: 'x.home.arpa', value: 'fd00::1' }] }, /not an IPv4/);
  bad({ rules: [{ kind: 'deny', type: 'regex', value: '(a+)+$' }] }, /extremely long/);
  bad({ dhcp: { enabled: true, start: '192.168.1.200', end: '192.168.1.100', router: '192.168.1.1' } }, /lower/);
  bad({ groups: [{ id: 0, name: 'Default', schedule: [{ days: [], from: '1', to: '2' }] }] }, /Schedule/);
  bad({ clients: [{ match: 'not valid!' }] }, /not an IP address/);
  bad({ timezone: 'Mars/Base' }, /time zone/);
  assert.deepEqual(normalise({ schema: 3, rules: [{ value: '???' }], groups: 'x', blocking: { lists: [{ url: 'x' }] } }).rules, []);
  const dir = tmp(t); const f = path.join(dir, 's.json');
  fs.writeFileSync(f, '{ broken');
  const err = console.error; console.error = () => {};
  assert.deepEqual(new Settings(f).load(), defaults());
  console.error = err;
  assert.ok(fs.existsSync(`${f}.broken`), 'the unreadable file is kept');
  const s = defaults();
  assert.equal(blockingActive({ ...s, blocking: { ...s.blocking, pausedUntil: 'forever' } }), false);
  assert.equal(blockingActive({ ...s, blocking: { ...s.blocking, pausedUntil: new Date(Date.now() - 1000).toISOString() } }), true);
});

const IFACES = {
  lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true, cidr: '127.0.0.1/8' }],
  eth0: [{ address: '192.168.178.50', family: 'IPv4', internal: false, cidr: '192.168.178.50/24' }, { address: 'fe80::1', family: 'IPv6', internal: false, cidr: 'fe80::1/64' }, { address: 'fd00::50', family: 'IPv6', internal: false, cidr: 'fd00::50/64' }, { address: '2a02:810d:1:2::50', family: 'IPv6', internal: false, cidr: '2a02:810d:1:2::50/128' }],
  docker0: [{ address: '172.17.0.1', family: 'IPv4', internal: false, cidr: '172.17.0.1/16' }], 'br-0123456789ab': [{ address: '10.21.0.1', family: 'IPv4', internal: false, cidr: '10.21.0.1/16' }],
  'umbrel-vm': [{ address: '10.203.0.1', family: 'IPv4', internal: false, cidr: '10.203.0.1/24' }], tailscale0: [{ address: '100.101.102.103', family: 'IPv4', internal: false, cidr: '100.101.102.103/32' }, { address: 'fe80::cc94:bdb:f9d6:35f0', family: 'IPv6', internal: false, cidr: 'fe80::cc94:bdb:f9d6:35f0/64' }],
};
test('network: where to listen, who is at home', () => {
  const s = defaults();
  assert.deepEqual(netinfo.listenAddresses(s, netinfo.detect(IFACES)).map((a) => `${a.kind} ${a.bind}`), ['lan 192.168.178.50', 'ula fd00::50', 'link fe80::1%eth0', 'global 2a02:810d:1:2::50', 'tailscale 100.101.102.103'], "not on Tailscale's fe80 address: it cannot be bound (false alarm in 0.3.0)");
  assert.ok(netinfo.subnets(IFACES).includes('2a02:810d:1:2::50/64'), 'a single public address stands for the home network around it');
  // umbrelOS moves the address to this bridge when Machines joins the home network
  assert.equal(netinfo.listenAddresses(s, netinfo.detect({ 'umbrel-lan': IFACES.eth0 }))[0].address, '192.168.178.50');
  assert.equal(netinfo.listenAddresses(s, netinfo.detect({ 'br-lan': IFACES.eth0 }))[0].address, '192.168.178.50');
  assert.deepEqual(netinfo.gateway('Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\nbr-0123456789ab\t00000000\t0100150A\t0003\t0\t0\t0\t0\neth0\t00000000\t01B2A8C0\t0003\t0\t0\t100\t00000000\n'), { ip: '192.168.178.1', iface: 'eth0', metric: 100 });
  assert.deepEqual(netinfo.parseArp('IP address HW type Flags HW address Mask Device\n192.168.178.23 0x1 0x2 AA:bb:cc:dd:ee:01 * eth0\n192.168.178.9 0x1 0x0 00:00:00:00:00:00 * eth0\n'), [{ ip: '192.168.178.23', mac: 'aa:bb:cc:dd:ee:01', iface: 'eth0' }]);
  assert.deepEqual(netinfo.parseNeigh('2a02::1 dev eth0 lladdr aa:bb:cc:dd:ee:01 used 0/0/0 probes 1 STALE\nfe80::2 dev eth0  used 0 FAILED\n'), [{ ip: '2a02::1', mac: 'aa:bb:cc:dd:ee:01', iface: 'eth0' }]);
});

test('local names', () => {
  const s = normalise({ ...defaults(), records: [{ type: 'A', name: 'nas.home.arpa', value: '192.168.1.20' }, { type: 'CNAME', name: 'files.home.arpa', value: 'nas.home.arpa' }, { type: 'CNAME', name: 'blog.home.arpa', value: 'example.com' }, { type: 'A', name: '*.apps.home.arpa', value: '192.168.1.9' }, { type: 'MX', name: 'home.arpa', value: '10 nas.home.arpa' }] }, { strict: true });
  const l = new LocalNames(s, [{ ip: '192.168.1.77', name: 'tv', mac: null }]);
  const a = (n, t = 1) => { const r = l.lookup(n, t, '192.168.1.2'); return r && [r.answers.length, r.cname]; };
  assert.deepEqual(a('nas'), [1, null], 'short name');
  assert.deepEqual(a('files.home.arpa'), [2, null], 'alias inside the house');
  assert.deepEqual(a('blog.home.arpa'), [1, 'example.com'], 'alias to the internet');
  assert.deepEqual(a('x.y.apps.home.arpa'), [1, null]);
  assert.deepEqual(a('tv.home.arpa'), [1, null], 'device with an address from DHCP');
  assert.deepEqual(a('resolver.home.arpa'), [1, null]);
  assert.deepEqual(a('nas.home.arpa', 28), [0, null], 'known name, no IPv6 address');
  assert.equal(a('example.com'), null);
  assert.equal(l.nameOf('192.168.1.20'), 'nas.home.arpa');
  assert.equal(l.nameOf('192.168.1.77'), 'tv.home.arpa');
  assert.ok(l.isHome('unknown.home.arpa') && !l.isHome('home.arpa.example.com'));
});

test('DNS lists: every usual way to write a line', () => {
  const p = parseRecords(['\uFEFF# my list', 'wikipedia.org 185.15.58.224', 'wikipedia.org A 185.15.58.224', 'de.wikipedia.org. 3600 IN A 185.15.58.224 ; from dig', 'a.example.org = 10.0.0.1', 'b.example.org -> 10.0.0.2', 'c.example.org,A,10.0.0.3', '"d.example.org";"10.0.0.4"', '10.0.0.5 e.example.org e2.example.org # hosts file', '127.0.0.1 localhost', '*.apps.example.org 10.0.0.6', 'www.f.example.org CNAME f.example.org.', 'h.example.org AAAA 2001:db8::1', 'i.example.org MX 10 mail.example.org', 'j.example.org TXT "v=x # y"', 'k.example.org 10.0.0.7, 10.0.0.8', 'address=/l.example.org/10.0.0.9', 'nas 10.0.0.12', 'hello world', 'p.example.org A 999.1.1.1'].join('\r\n'));
  assert.deepEqual(p.records.map((r) => `${r.name} ${r.type} ${r.value}`), ['wikipedia.org A 185.15.58.224', 'de.wikipedia.org A 185.15.58.224', 'a.example.org A 10.0.0.1', 'b.example.org A 10.0.0.2', 'c.example.org A 10.0.0.3', 'd.example.org A 10.0.0.4', 'e.example.org A 10.0.0.5', 'e2.example.org A 10.0.0.5', '*.apps.example.org A 10.0.0.6', 'www.f.example.org CNAME f.example.org', 'h.example.org AAAA 2001:db8::1', 'i.example.org MX 10 mail.example.org', 'j.example.org TXT v=x # y', 'k.example.org A 10.0.0.7', 'k.example.org A 10.0.0.8', 'l.example.org A 10.0.0.9', '*.l.example.org A 10.0.0.9', 'nas A 10.0.0.12']);
  assert.equal(p.records[1].ttl, 3600);
  assert.equal(p.skipped, 2);
  assert.match(p.samples[1], /"999\.1\.1\.1" is not an IPv4 address/);
});

test('automatic list: names from any text', () => {
  const { namesFrom } = require('../lib/auto');
  assert.deepEqual(namesFrom('https://de.wikipedia.org/wiki/DNS\n1,google.com\nheise.de/news https://www.golem.de:443/x # note\n192.168.1.1\nhttps://[2001:db8::1]/\nno names here\n*.umbrel.com').names, ['de.wikipedia.org', 'google.com', 'www.google.com', 'heise.de', 'www.heise.de', 'www.golem.de', 'umbrel.com', 'www.umbrel.com']);
});

// a list with a clock of its own; answers: name -> 'missing' | 'failed' | address
function autoWorld(t, { config = {}, popular = [], own = [], asked = [], dir = tmp(t) } = {}) {
  const { AutoDb, AutoReader, AutoJob } = require('../lib/auto');
  const w = { dir, time: 1.8e12, calls: [], loads: [], answers: {}, down: false, own, popular, config: { enabled: true, popular: 0, lists: ['world'], top: 0, minutes: 60, ...config } };
  w.db = new AutoDb(dir); t.after(() => w.db.close());
  w.job = new AutoJob({ db: w.db, highest: 1e9, start: 1e9, now: () => w.time, config: () => w.config, own: () => w.own, asked: async () => asked, countries: (chosen) => chosen.map((c) => (c === 'auto' ? 'world' : c)),
    popular: async function* list(countries, max) { w.loads.push([countries.join(), max]); if (w.down) throw new Error('offline'); const all = countries.map((c) => (Array.isArray(w.popular) ? w.popular : w.popular[c]).slice(0, max)); for (let i = 0; i < max; i++) for (const l of all) if (l[i]) yield [l[i], i]; },
    resolve: async (name) => { w.time += 1; w.calls.push(name); const x = w.down ? 'failed' : w.answers[name] || '9.9.9.9'; return /\d/.test(x) ? { name, status: 'ok', a: [x, '8.8.8.8'], aaaa: ['2001:db8::1'], cnames: ['x.net', 'y.net'], ttl: 60 } : { name, status: x }; } });
  w.job.pause = async (ms) => { w.time += ms; await new Promise((r) => setImmediate(r)); };
  w.reader = new AutoReader(dir); t.after(() => w.reader.close());
  return w;
}

test('automatic list: a round, what fails keeps its answer, what is gone goes', async (t) => {
  const w = autoWorld(t, { own: ['a.com', 'gone.com', 'bad.com'], asked: ['asked.com', 'a.com'] }); w.config.top = 5;
  w.answers['bad.com'] = 'failed';
  await w.job.start();
  assert.deepEqual(w.calls, ['a.com', 'gone.com', 'bad.com', 'asked.com'], 'yours first');
  assert.deepEqual(w.reader.get('a.com'), { a: ['9.9.9.9', '8.8.8.8'], aaaa: ['2001:db8::1'], cnames: ['x.net', 'y.net'], ttl: 60, at: 1.8e12 + 3 });
  assert.equal(w.reader.get('bad.com'), undefined);
  let s = w.job.status();
  assert.deepEqual([s.from, s.failedCount, s.at, s.state.error], [{ own: 2, asked: 1, popular: 0, added: 3 }, 1, 1.8e12, null]);
  await w.job.tick(); assert.equal(w.calls.length, 4, 'not due yet');
  w.time += 3600e3; Object.assign(w.answers, { 'a.com': 'failed', 'gone.com': 'missing', 'bad.com': '7.7.7.7' }); w.own = ['a.com', 'gone.com', 'bad.com', 'new.com']; w.config.top = 0;
  await w.job.tick(); s = w.job.status();
  assert.deepEqual(w.reader.get('a.com').at, 1.8e12 + 3, 'the last known answer, with its age');
  assert.deepEqual([w.reader.get('gone.com'), w.reader.get('asked.com'), w.db.missing(), s.from.added], [undefined, undefined, ['gone.com'], 2]);
  assert.deepEqual([w.db.search('new').found, w.db.search('7.7.7.7').entries.map((e) => e.name), w.db.search('2001:db8::1').found, w.db.search('').found], [1, ['bad.com'], 3, 3]);
  // what the engine renews by itself counts until the file is newer
  w.reader.set('new.com', { a: ['1.2.3.4'], aaaa: [], cnames: [], ttl: 60, at: w.time + 1 }); assert.deepEqual(w.reader.get('new.com').a, ['1.2.3.4']);
  w.time += 3600e3; await w.job.tick(); assert.deepEqual(w.reader.get('new.com').a, ['9.9.9.9', '8.8.8.8']);
  w.reader.delete('new.com'); assert.equal(w.reader.has('new.com'), true, 'deleted earlier than looked up');
  // few names and none works: only an outage when others do not work either
  w.down = true; w.time += 3600e3; await w.job.tick(); assert.match(w.job.status().state.error, /stay in use/); assert.deepEqual(w.reader.get('new.com').a, ['9.9.9.9', '8.8.8.8']);
  w.down = false; w.own = ['bad.com']; w.answers['bad.com'] = 'failed'; await w.job.start(); s = w.job.status(); assert.deepEqual([s.state.error, s.failedCount, s.stored], [null, 1, 1]);
});

test('automatic list: any amount of websites, the front in every round, the rest once a month', async (t) => {
  const sites = Array.from({ length: 5130 }, (_, i) => `s${i}.net`);
  const w = autoWorld(t, { popular: sites, own: ['s5100.net', 'mine.org'], config: { popular: 5123 } });
  w.answers['s5005.net'] = 'failed';
  await w.job.start();
  assert.deepEqual(w.loads, [['world', 5123]]);
  assert.equal(w.calls.length, 5124); assert.equal(new Set(w.calls).size, 5124);
  assert.deepEqual([w.calls.slice(0, 3), w.calls[5002]], [['s5100.net', 'mine.org', 's0.net'], 's5000.net'], 'the rest comes last');
  let s = w.job.status();
  assert.deepEqual([s.progress, s.stored, s.from.own, s.from.popular], [{ front: { done: 5002, total: 5002 }, rest: { done: 122, total: 122 } }, 5123, 2, 5121]);
  w.calls = []; w.time += 3600e3; await w.job.tick();
  assert.equal(w.calls.length, 5002, 'the next round: only the front');
  w.calls = []; w.time += 864e5; await w.job.tick(); assert.ok(w.calls.includes('s5005.net') && !w.calls.includes('s5006.net'), 'one that failed: again the next day');
  assert.equal(w.loads.length, 1);
  w.calls = []; w.time += 30 * 864e5; await w.job.tick(); assert.equal(w.calls.length, 5124); assert.equal(w.loads.length, 2, 'a new list every week');
  w.config.popular = 7; await w.job.start(); s = w.job.status();
  assert.deepEqual([w.loads.length, s.stored, s.progress.rest.total, w.reader.has('s7.net'), w.reader.has('s6.net'), w.reader.has('s5100.net')], [2, 9, 0, false, true, true], 'fewer: nothing to download');
  assert.ok(s.bytes < 200000, `the space is free again: ${s.bytes}`);
  w.popular = ['other.it']; w.config.lists = ['it']; w.down = true; await w.job.start();
  assert.match(w.job.status().state.note, /could not be downloaded: offline/); assert.ok(w.reader.has('s6.net'));
  w.down = false; await w.job.start(); assert.deepEqual([w.reader.has('s6.net'), w.reader.has('other.it'), w.job.status().state.note], [false, true, null]);
});

test('automatic list: several lists, each with the same share, every website once', async (t) => {
  const list = (c) => Array.from({ length: 3000 }, (_, i) => (i % 3 ? `${c}${i}.com` : `shared${i}.com`));
  const w = autoWorld(t, { popular: { world: list('w'), at: list('a'), ch: list('c') }, config: { popular: 3000, lists: ['auto', 'at', 'world'] } });
  await w.job.start(); let s = w.job.status();
  assert.deepEqual([w.loads, s.stored, s.progress.front.total], [[['world,at', 3000]], 5000, 4166], 'your country is one of them: once');
  assert.equal(w.db.q('SELECT MAX(pop) AS n FROM names WHERE front=1').get().n, 2499);
  w.config.lists = ['at', 'world']; await w.job.start(); assert.equal(w.loads.length, 1, 'the same lists in another order');
  w.config.popular = 30; await w.job.start(); assert.deepEqual([w.job.status().stored, w.loads.length], [50, 1], '30 of each, 10 of them on both');
  w.config.lists = ['ch', 'at', 'world']; await w.job.start(); s = w.job.status();
  assert.deepEqual([w.loads.at(-1), s.stored, s.progress.front.total], [['ch,at,world', 30], 70, 70]);
  w.config.lists = ['ch']; await w.job.start(); assert.deepEqual([w.job.status().stored, w.reader.has('a1.com'), w.reader.has('c1.com'), w.reader.has('shared3.com')], [30, false, true, true]);
  // 0.6 knew one country
  w.db.set('popular', { country: 'ch', max: 30, at: w.time }); const n = w.loads.length; await w.job.start(); assert.equal(w.loads.length, n);
  assert.deepEqual([{ country: 'at' }, { lists: ['at', 'auto', 'at', 'xx'] }, { lists: [] }, {}].map((x) => normalise({ ...defaults(), auto: x }).auto.lists), [['at'], ['at', 'auto'], ['auto'], ['auto']]);
  assert.deepEqual(['auto', 'x', undefined].map((speed) => normalise({ ...defaults(), auto: { speed } }).auto.speed), ['auto', 'gentle', 'gentle']);
});

// A job against a DNS server with a limit. The clock jumps to the next event, so hours take a moment.
// server(second, n) -> does it answer the nth name of this second?
async function limited(t, server, { names = 20000, dead = 0, silent = false, speed = 'auto' } = {}) {
  const { AutoDb, AutoJob } = require('../lib/auto'); const db = new AutoDb(tmp(t)); t.after(() => db.close());
  const start = 1.8e12; let time = start; const events = []; let second = 0; let used = 0; const by = [];
  const after = (ms) => new Promise((r) => { const at = time + Math.max(0, ms); let i = events.length; while (i && events[i - 1].at <= at) i--; events.splice(i, 0, { at, r }); });
  const job = new AutoJob({ db, now: () => time, config: () => ({ enabled: true, popular: 1e6, lists: ['x'], top: 0, minutes: 1e7, speed }), own: () => [], asked: async () => [], countries: (c) => c,
    popular: async function* list() { for (let i = 0; i < names; i++) yield [`s${i}.net`, i]; },
    resolve: async (name) => {
      const s = Math.floor((time - start) / 1000); if (s !== second) { second = s; used = 0; }
      const m = (by[Math.floor(s / 60)] ||= { n: 0, refused: 0 }); m.n++;
      const ok = server(s, ++used); if (!ok) m.refused++;
      const gone = Number(name.slice(1, -4)) * 7919 % 100 < dead;
      await after(!ok ? (silent ? 9000 : 30) : gone ? 5000 : 80);
      return ok && !gone ? { name, status: 'ok', a: ['1.1.1.1'], aaaa: [], cnames: [], ttl: 60 } : { name, status: 'failed' };
    } });
  job.pause = after;
  let over = false; const end = job.start().finally(() => { over = true; });
  while (!over) { await new Promise((r) => setImmediate(r)); const e = events.pop(); if (e) { time = Math.max(time, e.at); e.r(); } }
  await end;
  return { job, db, seconds: (time - start) / 1000, speed: (minute) => by[minute].n / 60, refused: (minute) => by[minute].refused / by[minute].n };
}

test('automatic speed: as fast as possible, minus 10%', async (t) => {
  const calm = (w, from = 0) => Array.from({ length: Math.floor(w.seconds / 60) }, (_, m) => m).filter((m) => m >= from && w.refused(m) === 0).map(w.speed);
  let w = await limited(t, () => true, { names: 50000 });
  assert.ok(w.speed(1) < 30 && Math.abs(w.speed(10) - 100) < 2 && w.job.pace.limit === null, `no limit: slowly up to 100 (${w.speed(1)}, ${w.speed(10)})`);
  for (const silent of [false, true]) {
    w = await limited(t, (s, n) => n <= 40, { silent, dead: 10 });
    const x = calm(w, 4); assert.ok(x.length >= 4 && x.every((v) => v > 30 && v < 40) && Math.abs(x.at(-1) - 36) < 3, `40 a second, silent ${silent}: ${x}`);
    assert.ok(Math.abs(w.db.counts().failed / 20000 - 0.1) < 0.02, `what was only too fast got a second try: ${w.db.counts().failed}`);
  }
  w = await limited(t, (s, n) => n <= 4, { names: 4000 });
  assert.ok(w.speed(12) > 2.5 && w.speed(12) <= 4.2 && w.job.state.error === null, `4 a second is no outage: ${w.speed(12)}`);
  w = await limited(t, (s, n) => n <= (s < 480 ? 15 : 1e9), { names: 50000 });
  assert.ok(w.speed(6) > 10 && w.speed(6) < 15 && w.speed(18) > 40, `it notices when more is possible: ${w.speed(6)}, ${w.speed(18)}`);
  w = await limited(t, (s, n) => n <= (s < 420 ? 60 : 15), { names: 30000 });
  assert.ok(w.speed(6) > 40 && w.speed(9) > 8 && w.speed(9) < 15 && w.job.state.error === null, `and when less is: ${w.speed(6)}, ${w.speed(9)}`);
  // a router that remembers 13 connections a name for a minute, and has room for 40 names a second
  const table = new Array(1e5).fill(0); let full = 0; let gone = 0;
  w = await limited(t, (s) => { while (gone <= s - 60) full -= table[gone++]; if (full + 13 > 40 * 60 * 13) return false; full += 13; table[s] += 13; return true; }, { names: 40000, silent: true });
  const lost = Array.from({ length: Math.floor(w.seconds / 60) }, (_, m) => w.refused(m)); assert.ok(Math.max(...lost) < 0.2 && lost.filter((x) => x > 0).length <= 4 && w.job.state.error === null, `router: ${lost.map((x) => x.toFixed(2))}`);
  w = await limited(t, () => true, { dead: 30, names: 40000 });
  assert.ok(w.speed(13) > 90, `a third never works, slower does not help: ${w.speed(13)}`);
  w = await limited(t, () => true, { speed: 'gentle', names: 8000 });
  assert.ok(Math.abs(w.speed(2) - 20) < 1.5 && Math.abs(w.speed(7) - 10) < 1, `gentle: ${w.speed(2)}, ${w.speed(7)}`);
  w = await limited(t, (s) => s < 60, { silent: true });
  assert.ok(/stay in use/.test(w.job.state.error) && w.seconds < 160 && w.speed(1) * 60 < 200 && w.db.counts().failed === 0, `no internet: ${w.speed(1) * 60} more names, stops after ${w.seconds - 60} s`);
  const { Pace } = require('../lib/pace'); const p = new Pace(null, 20); p.limit = 20; assert.equal(new Pace(JSON.parse(JSON.stringify(p.state()))).limit, 20, 'kept over a restart');
});

test('automatic list: new names during a round, no internet, switched off, older version, damaged file', async (t) => {
  const { AutoDb } = require('../lib/auto');
  const dir = tmp(t); fs.mkdirSync(path.join(dir, 'dns'));
  fs.writeFileSync(path.join(dir, 'dns', 'auto.json'), JSON.stringify({ at: 1, names: { 's1.net': { a: ['5.5.5.5'], aaaa: ['::5'], cnames: ['c.net'], ttl: 60, at: 50 }, 'dropped.net': { a: ['5.5.5.6'], aaaa: [], cnames: [], at: 50 } } }));
  const w = autoWorld(t, { dir, popular: Array.from({ length: 600 }, (_, i) => `s${i}.net`), config: { popular: 600 } });
  assert.deepEqual([w.reader.get('s1.net'), fs.existsSync(path.join(dir, 'dns', 'auto.json'))], [{ a: ['5.5.5.5'], aaaa: ['::5'], cnames: ['c.net'], ttl: 60, at: 50 }, false], 'from 0.5.1');
  w.down = true; w.popular = w.popular.slice(); const { popular } = w.job; w.job.popular = async function* list(...a) { const d = w.down; w.down = false; yield* popular(...a); w.down = d; };
  await w.job.start();
  const tries = w.calls.length; assert.ok(tries <= 203, `no internet: not 600 times in vain (${tries})`);
  assert.match(w.job.status().state.error, /stay in use/); assert.deepEqual(w.reader.get('s1.net').a, ['5.5.5.5']); assert.equal(w.reader.get('dropped.net'), undefined);
  await w.job.tick(); assert.equal(w.calls.length, tries, 'again only after 5 minutes');
  w.down = false; w.time += 6 * 60000; w.calls = [];
  const { resolve } = w.job; let n = 0;
  w.job.pace.speed = 50; w.job.highest = 50; // ten ahead, then five at a time
  w.job.resolve = (name) => { if (++n === 3) { w.own = ['typed.org']; w.job.start(); } if (n === 18) w.config.enabled = false; return resolve(name); };
  await w.job.tick();
  assert.deepEqual([w.calls[10], w.calls.length, w.job.state.running], ['typed.org', 21, false], 'typed while it runs: next in line; switched off: stops');
  w.db.close(); w.reader.close(); fs.writeFileSync(path.join(dir, 'dns', 'auto.db'), 'this is not a database, but it is long enough to look at'.repeat(50)); for (const x of ['-wal', '-shm']) fs.rmSync(path.join(dir, 'dns', `auto.db${x}`), { force: true });
  assert.equal(w.reader.get('s1.net'), undefined, 'the engine goes on without it');
  w.db = new AutoDb(dir); assert.equal(w.db.counts().total, 0, 'starts over');
});

test('popular websites: newest month, no more than needed, without adult and gambling sites', async () => {
  const popular = require('../lib/popular'); const zlib = require('node:zlib'); const { Readable } = require('node:stream');
  const urls = []; const all = async (o) => { const out = []; for await (const [n] of popular.names({ open, now: new Date('2026-12-22'), ...o })) out.push(n); return out; };
  const rows = ['origin,rank', 'https://www.news.de,1000', 'https://pornsite.com,1000', 'https://a.bets.com,1000', 'http://shop.de:8080,1000', 'https://news.org,5000', ...Array.from({ length: 200000 }, (_, i) => `https://site${i}.net,10000`)];
  const reply = (status, body, enc) => { const s = Readable.from(body.length ? Array.from({ length: Math.ceil(body.length / 4096) }, (_, i) => body.subarray(i * 4096, i * 4096 + 4096)) : []); return { status, ok: status === 200, headers: { get: () => enc || null }, body: s }; };
  let big = null;
  const open = async (url) => {
    urls.push(url);
    if (/202612/.test(url)) return reply(404, Buffer.alloc(0));
    if (/csv\.gz$/.test(url)) return (big = reply(200, zlib.gzipSync(rows.join('\n'))));
    return /gambling/.test(url) ? reply(200, zlib.gzipSync('# list\nbets.com\n'), 'gzip') : reply(500, Buffer.alloc(0));
  };
  const got = await all({ countries: ['de'], max: 10 });
  assert.deepEqual([got.length, got.slice(0, 4)], [10, ['www.news.de', 'shop.de', 'news.org', 'site0.net']]);
  assert.match(urls.at(-1), /country\/de\/202611\.csv\.gz$/);
  await new Promise((r) => setImmediate(r)); // the download is closed right after
  assert.ok(big.body.destroyed && !big.body.readableEnded, 'the rest is not downloaded');
  assert.equal((await all({ countries: ['world'] })).length, 200003, 'all of them');
  assert.deepEqual(await all({ countries: ['de', 'at'], max: 2 }), ['www.news.de', 'www.news.de', 'shop.de', 'shop.de'], 'in turns');
  const some = async (u) => (/country\/ch/.test(u) ? reply(403, Buffer.alloc(0)) : open(u));
  await assert.rejects(all({ countries: ['de', 'ch'], open: some, max: 2 }), /ch: the server answers with error 403/);
  await new Promise((r) => setImmediate(r)); assert.ok(big.body.destroyed, 'the other download is closed');
  const set = new popular.NameSet(); for (let i = 0; i < 300000; i++) set.add(`n${i}.example`);
  let wrong = 0; for (let i = 0; i < 300000; i++) if (!set.has(`n${i}.example`) || set.has(`m${i}.example`)) wrong++;
  assert.deepEqual([set.size, wrong], [300000, 0]);
  assert.deepEqual(['Europe/Berlin', 'Europe/Kyiv', 'Asia/Kolkata', 'America/Argentina/Buenos_Aires', 'UTC', ''].map(popular.countryOf), ['de', 'ua', 'in', 'ar', 'world', 'world']);
});

test('cache: expiry, old answers, size', () => {
  const c = new Cache({ entries: 2 });
  const info = { rcode: 0, answers: 1, minTtl: 10, negTtl: null };
  const e = c.put('a', Buffer.alloc(1), info);
  assert.equal(c.get('a').state, 'fresh');
  e.at -= 11000;
  assert.equal(c.get('a').state, 'stale');
  e.at -= 25 * 3600e3;
  assert.equal(c.get('a'), null);
  for (const k of ['x', 'y', 'z']) c.put(k, Buffer.alloc(1), info);
  assert.deepEqual([c.size, c.get('x')], [2, null]);
  assert.equal(c.put('f', Buffer.alloc(1), { rcode: 2, answers: 0, minTtl: Infinity, negTtl: null }), null, 'failures are not kept');
});

test('DHCP: config, leases, and finding other servers', async () => {
  const s = normalise({ ...defaults(), dhcp: { enabled: true, start: '192.168.1.100', end: '192.168.1.200', router: '192.168.1.1', multiDns: true, ipv6: true, ignoreUnknown: true, hosts: [{ mac: 'AA-BB-CC-DD-EE-FF', ip: '192.168.1.20', name: 'nas' }] } }, { strict: true });
  const c = dhcp.config(s, { iface: 'eth0', ip4: ['192.168.1.2'], ip6: ['fd00::2'] });
  for (const l of ['port=0', 'interface=eth0', 'no-dhcp-interface=umbrel-vm', 'dhcp-range=192.168.1.100,192.168.1.200,24h', 'dhcp-option=option:router,192.168.1.1', 'dhcp-option=option:dns-server,192.168.1.2,192.168.1.2,192.168.1.2', 'dhcp-option=option6:dns-server,[fd00::2]', 'dhcp-host=aa:bb:cc:dd:ee:ff,192.168.1.20,nas', 'dhcp-ignore=tag:!known']) assert.ok(c.split('\n').includes(l), l);
  assert.deepEqual(dhcp.parseLeases('1797000000 aa:bb:cc:dd:ee:ff 192.168.1.101 TV *\nduid 00:01\n0 12:34 fd00::5 * x\n').map((l) => [l.ip, l.mac, l.name, l.expires]), [['192.168.1.101', 'aa:bb:cc:dd:ee:ff', 'tv', 1797000000000], ['fd00::5', null, null, null]]);
  // a pretend DHCP server on high ports
  const dgram = require('node:dgram');
  const srv = dgram.createSocket('udp4');
  await new Promise((r) => { srv.bind(0, '127.0.0.1', r); });
  srv.on('message', (m, from) => { const b = Buffer.alloc(240); b[0] = 2; m.copy(b, 4, 4, 8); Buffer.from([192, 168, 1, 55]).copy(b, 16); b.writeUInt32BE(0x63825363, 236); srv.send(Buffer.concat([b, Buffer.from([53, 1, 2, 54, 4, 192, 168, 1, 1, 6, 4, 192, 168, 1, 1, 255])]), from.port, from.address); });
  const found = await dhcp.probe({ wait: 300, clientPort: 0, serverPort: srv.address().port, target: '127.0.0.1' });
  srv.close();
  assert.deepEqual(found.map((f) => [f.server, f.offered, f.dns]), [['192.168.1.1', '192.168.1.55', ['192.168.1.1']]]);
});

test('time server', () => {
  const q = Buffer.alloc(48); q[0] = 0x23; q.writeUInt32BE(12345, 40);
  const r = ntp.reply(q, Date.now());
  assert.equal(r[0], 0x24);
  assert.equal(r.readUInt32BE(24), 12345, "the client's own time comes back");
  assert.ok(Math.abs((r.readUInt32BE(40) - ntp.EPOCH) * 1000 - Date.now()) < 1500);
  assert.equal(ntp.reply(Buffer.alloc(48), 0), null);
});

test("Unbound's config for both modes", () => {
  const rec = unbound.config(defaults(), { ipv6: false, forwardPort: 15336 });
  assert.ok(/do-ip6: no/.test(rec) && /private-address: 192\.168\.0\.0\/16/.test(rec) && !/forward-zone/.test(rec));
  const s = normalise({ ...defaults(), upstream: { mode: 'forward', servers: [{ address: '9.9.9.9' }], dnssec: false }, rebindExceptions: 'plex.direct' }, { strict: true });
  const fwd = unbound.config(s, { ipv6: true, forwardPort: 15336 });
  assert.match(fwd, /forward-zone:\n {4}name: "\."\n {4}forward-addr: 127\.0\.0\.1@15336/);
  assert.match(fwd, /val-permissive-mode: yes/);
  assert.match(fwd, /private-domain: "plex\.direct\."/);
  assert.ok(fwd.indexOf('infra-cache-min-rtt') < fwd.indexOf('forward-zone'), 'inside "server:"');
});

test('safe search and services', () => {
  assert.equal(safeSearchTarget('www.google.co.uk'), 'forcesafesearch.google.com');
  assert.equal(safeSearchTarget('mail.google.com'), null);
  assert.equal(safeSearchTarget('www.youtube.com'), 'restrict.youtube.com');
  for (const s of Object.values(SERVICES)) for (const d of s.domains) assert.equal(normDomain(d), d);
});

test('coming from Pi-hole 6: Teleporter zip', (t) => {
  const dir = tmp(t); fs.mkdirSync(path.join(dir, 'etc/pihole'), { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'etc/pihole/gravity.db'));
  db.exec(`CREATE TABLE "group"(id INTEGER PRIMARY KEY, enabled BOOLEAN, name TEXT, description TEXT); INSERT INTO "group" VALUES(0,1,'Default','x'),(3,1,'Kids','children');
    CREATE TABLE adlist(id INTEGER PRIMARY KEY, address TEXT, enabled BOOLEAN, comment TEXT, type INTEGER); INSERT INTO adlist VALUES(1,'https://raw.githubusercontent.com/StevenBlack/hosts/master/hosts',1,'Migrated',0),(2,'https://example.com/allow.txt',0,NULL,1),(3,'file:///etc/x',1,NULL,0);
    CREATE TABLE adlist_by_group(adlist_id INTEGER, group_id INTEGER); INSERT INTO adlist_by_group VALUES(1,0),(1,3),(2,3);
    CREATE TABLE domainlist(id INTEGER PRIMARY KEY, type INTEGER, domain TEXT, enabled BOOLEAN, comment TEXT); INSERT INTO domainlist VALUES(1,0,'good.com',1,'fine'),(2,1,'bad.com',1,NULL),(3,3,'(\\.|^)ads\\.',1,NULL),(4,3,'(a+)+$',1,NULL),(5,2,'^ok\\.',0,NULL);
    CREATE TABLE domainlist_by_group(domainlist_id INTEGER, group_id INTEGER); INSERT INTO domainlist_by_group VALUES(2,3);
    CREATE TABLE client(id INTEGER PRIMARY KEY, ip TEXT, comment TEXT); INSERT INTO client VALUES(1,'AA:BB:CC:DD:EE:01','Tablet'),(2,'192.168.1.0/28',NULL),(3,':eth1',NULL);
    CREATE TABLE client_by_group(client_id INTEGER, group_id INTEGER); INSERT INTO client_by_group VALUES(1,3),(1,0);`);
  db.close();
  fs.writeFileSync(path.join(dir, 'etc/pihole/pihole.toml'), '[dns]\n  upstreams = [\n    "9.9.9.9",\n    "127.0.0.1#5335"\n  ] ### CHANGED\n  hosts = [ "192.168.1.20 nas.lan nas", "fd00::20 nas.lan" ] # x\n  cnameRecords = [ "files.lan,nas.lan,300" ]\n  revServers = [ "true,192.168.1.0/24,192.168.1.1,lan" ]\n  [dns.domain]\n    name = "lan"\n[dhcp]\n  active = true\n  start = "192.168.1.50"\n  hosts = [ "aa:bb:cc:dd:ee:02,192.168.1.51,Printer" ]\n');
  execFileSync('zip', ['-qr', 'x.zip', 'etc'], { cwd: dir });
  const { settings: s, report } = importPihole(fs.readFileSync(path.join(dir, 'x.zip')), defaults());
  const v = normalise(s, { strict: true });
  const kids = v.groups.find((g) => g.name === 'Kids').id;
  assert.deepEqual(v.blocking.lists.map((l) => [l.name, l.kind, l.enabled, l.groups]), [['StevenBlack Unified hosts', 'block', true, [0, kids]], ['example.com', 'allow', false, [kids]]]);
  assert.deepEqual(v.rules.map((r) => [r.kind, r.type, r.value, r.enabled, r.groups]), [['allow', 'exact', 'good.com', true, [0]], ['deny', 'exact', 'bad.com', true, [kids]], ['deny', 'regex', '(\\.|^)ads\\.', true, [0]], ['allow', 'regex', '^ok\\.', false, [0]]]);
  assert.deepEqual(v.clients.map((c) => [c.match, c.groups.sort()]), [['aa:bb:cc:dd:ee:01', [0, kids]], ['192.168.1.0/28', [0]]]);
  assert.deepEqual(v.records.map((r) => `${r.type} ${r.name} ${r.value}`), ['A nas.lan 192.168.1.20', 'A nas 192.168.1.20', 'AAAA nas.lan fd00::20', 'CNAME files.lan nas.lan']);
  assert.deepEqual([v.forwardZones[0].network, v.forwardZones[0].server, v.domain.name], ['192.168.1.0/24', '192.168.1.1', 'lan']);
  assert.deepEqual([v.upstream.mode, v.upstream.servers.map((u) => [u.address, u.enabled])], ['recursive', [['9.9.9.9', false]]]);
  assert.deepEqual([v.dhcp.enabled, v.dhcp.start, v.dhcp.hosts[0].name], [false, '192.168.1.50', 'printer'], 'DHCP is filled in but never switched on by an import');
  assert.equal(report.skipped.length, 3);
  assert.equal(importPihole(fs.readFileSync(path.join(dir, 'x.zip')), v).report.rules, 0, 'a second import adds nothing twice');
});

test('coming from Pi-hole 5: tar.gz with JSON files', (t) => {
  const dir = tmp(t);
  const w = (n, v) => fs.writeFileSync(path.join(dir, n), typeof v === 'string' ? v : JSON.stringify(v));
  w('adlist.json', [{ id: 1, address: 'https://example.com/a.txt', enabled: 1, comment: 'A' }]); w('blacklist.exact.json', [{ id: 4, domain: 'bad.com', enabled: 1, comment: null }]); w('whitelist.exact.json', [{ id: 5, domain: 'good.com', enabled: 1 }]); w('blacklist.regex.json', [{ id: 6, domain: '^ads\\.', enabled: 1 }]);
  w('group.json', [{ id: 0, name: 'Default', enabled: 1 }, { id: 1, name: 'TV', enabled: 1 }]); w('client.json', [{ id: 1, ip: '192.168.1.9', comment: 'TV' }]); w('client_by_group.json', [{ client_id: 1, group_id: 1 }]); w('custom.list', '192.168.1.20 nas.lan\n'); w('05-pihole-custom-cname.conf', 'cname=files.lan,nas.lan\n');
  execFileSync('tar', ['-czf', 'x.tar.gz', ...fs.readdirSync(dir)], { cwd: dir, env: { ...process.env, COPYFILE_DISABLE: '1' } });
  const { settings: s, report } = importPihole(fs.readFileSync(path.join(dir, 'x.tar.gz')), defaults());
  const v = normalise(s, { strict: true });
  assert.deepEqual([report.lists, report.rules, report.groups, report.clients, report.records], [1, 3, 1, 1, 2]);
  assert.equal(v.clients[0].groups[0], v.groups.find((g) => g.name === 'TV').id);
  assert.throws(() => importPihole(Buffer.from('hello world'), defaults()), /Teleporter/);
  assert.deepEqual(toml('a = 1\n[x.y]\nb = "c # d" # e\nl = [\n "1",\n]\n'), { a: 1, x: { y: { b: 'c # d', l: ['1'] } } });
});
