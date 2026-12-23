'use strict';
// A query's whole way through the engine, with a stand-in for Unbound.
const test = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const { Core } = require('../lib/core');
const { Pool } = require('../lib/upstream');
const { STATUS } = require('../lib/db');
const { normalise, defaults } = require('../lib/settings');
const wire = require('../lib/wire');

// zone: { 'example.com A': ['1.2.3.4'], 'x.com A': { cname: 'y.com', a: [..] }, 'broken.com A': 'SERVFAIL' }
function world(zone, delay = {}) {
  const asked = [];
  const recursor = async (packet) => {
    const q = wire.parseQuery(packet); const key = `${q.name} ${wire.typeName(q.type)}`;
    asked.push(key);
    if (delay[key]) await new Promise((r) => { setTimeout(r, delay[key]); });
    const v = zone[key];
    if (v === undefined) return wire.buildAnswer(q, { rcode: 3, authority: [wire.negativeSoa(60)] });
    if (v === 'SERVFAIL') return wire.buildAnswer(q, { rcode: 2 });
    if (v === 'FORGED') return wire.buildAnswer(q, { rcode: 2, options: [wire.edeOption(6, 'DNSSEC Bogus')] });
    const type = wire.typeName(q.type); const list = Array.isArray(v) ? v : v.a || [];
    return wire.buildAnswer(q, { answers: [...(v.cname ? [{ name: null, type: 'CNAME', ttl: 60, data: wire.rdata('CNAME', v.cname) }] : []), ...list.map((ip) => ({ name: v.cname || null, type, ttl: v.ttl || 60, data: wire.ipBytes(ip) }))] });
  };
  return { asked, recursor };
}
async function make(patch, zone = {}, { delay, lists = [], dns = [], subnets = ['192.168.1.0/24', '2a02:810d:1:2::/64'], now } = {}) {
  const w = world(zone, delay); const rows = []; const notes = [];
  const core = new Core({ recursor: w.recursor, log: (r) => rows.push(r), notice: (code, text, key) => notes.push({ code, text, key }), ...(now ? { now } : {}) });
  core.setNetworks(subnets);
  const s = normalise({ ...defaults(), ...patch }, { strict: true });
  await core.configure(s, { lists, dns });
  const ask = async (name, type = 'A', from = '192.168.1.23', opt = {}) => {
    const reply = await core.handle(wire.buildQuery(name, type, { id: 5, ...opt }), { ip: from, proto: opt.proto || 'udp', local: '192.168.1.2' });
    if (!reply) return null;
    const d = wire.describe(reply); const row = rows[rows.length - 1];
    return { ...d, text: d.answer.map((a) => a.data).join(' '), status: row && STATUS[row.status].key, row };
  };
  return { core, ask, rows, notes, asked: w.asked, settings: s };
}
const Z = { 'example.com A': ['1.2.3.4'], 'example.com AAAA': ['2001:db8::1'] };

test('devices ask over IPv6 with public addresses: they get answers (0.2 refused them)', async () => {
  const { ask, notes } = await make({}, Z);
  assert.equal((await ask('example.com', 'A', '192.168.1.23')).text, '1.2.3.4');
  assert.equal((await ask('example.com', 'A', '2a02:810d:1:2:1c2b:aa:bb:cc')).text, '1.2.3.4', 'public IPv6 address from the home network');
  assert.equal((await ask('example.com', 'A', 'fe80::1c2b%eth0')).text, '1.2.3.4', 'link-local');
  assert.equal((await ask('example.com', 'A', '::ffff:192.168.1.23')).text, '1.2.3.4');
  assert.equal((await ask('example.com', 'A', '172.18.0.5')).text, '1.2.3.4', 'other apps on the Umbrel');
  for (const stranger of ['8.8.8.8', '2a02:810d:9:9::1']) assert.equal((await ask('example.com', 'A', stranger)).rcode, 'REFUSED', stranger);
  assert.equal(notes.filter((n) => n.code === 'REFUSED_CLIENT').length, 2, 'and the panel hears about it');
  const closed = await make({ access: { local: false, networks: ['192.168.1.0/24'] } }, Z);
  assert.equal((await closed.ask('example.com', 'A', '2a02:810d:1:2::9')).rcode, 'REFUSED');
});

test('looked up once, then from the cache; several askers share one lookup', async () => {
  const { ask, asked } = await make({}, Z, { delay: { 'example.com A': 30 } });
  const all = await Promise.all([1, 2, 3, 4].map(() => ask('example.com')));
  assert.ok(all.every((r) => r.text === '1.2.3.4'));
  assert.equal(asked.length, 1);
  assert.equal((await ask('EXAMPLE.com')).status, 'cache');
  assert.equal(asked.length, 1);
});

test('blocking: answers, reasons, record types, pause', async () => {
  const lists = [{ id: 'aaaaaaaaaaaa', entries: ['ads.com'] }];
  const blocking = { ...defaults().blocking, lists: [{ id: 'aaaaaaaaaaaa', url: 'https://e.com/l', name: 'Test list' }] };
  const { ask, rows } = await make({ blocking }, { 'www.ads.com A': ['6.6.6.6'] }, { lists });
  const r = await ask('www.ads.com');
  assert.deepEqual([r.text, r.status, r.row.via, r.row.ref], ['0.0.0.0', 'list', 'Test list', 'ads.com']);
  assert.deepEqual(r.ede, [{ code: 15, text: 'Test list' }]);
  assert.equal((await ask('ads.com', 'AAAA')).text, '::');
  assert.deepEqual([(await ask('ads.com', 'HTTPS')).rcode, rows[rows.length - 1].status], ['NOERROR', 5], 'no HTTPS record that leads past the block');
  for (const [answer, rcode, text] of [['nxdomain', 'NXDOMAIN', ''], ['nodata', 'NOERROR', ''], ['refused', 'REFUSED', ''], ['ip', 'NOERROR', '192.168.1.2']]) {
    const x = await make({ blocking: { ...blocking, answer, ip4: '192.168.1.2' } }, {}, { lists });
    const y = await x.ask('ads.com');
    assert.deepEqual([y.rcode, y.text], [rcode, text], answer);
  }
  const paused = await make({ blocking: { ...blocking, pausedUntil: new Date(Date.now() + 60000).toISOString() } }, { 'www.ads.com A': ['6.6.6.6'] }, { lists });
  assert.equal((await paused.ask('www.ads.com')).text, '6.6.6.6');
});

test('a tracker hidden behind another name is found', async () => {
  const rules = [{ kind: 'deny', type: 'wildcard', value: 'tracker.net', groups: [0] }];
  const zone = { 'metrics.shop.com A': { cname: 'shop.tracker.net', a: ['6.6.6.6'] } };
  const { ask } = await make({ rules }, zone);
  const r = await ask('metrics.shop.com');
  assert.deepEqual([r.text, r.status, r.row.ref], ['0.0.0.0', 'cname', 'shop.tracker.net']);
  const ok = await make({ rules: [...rules, { kind: 'allow', type: 'exact', value: 'metrics.shop.com', groups: [0] }] }, zone);
  assert.equal((await ok.ask('metrics.shop.com')).answer.at(-1).data, '6.6.6.6', 'unless the first name is allowed');
  const off = await make({ rules, blocking: { ...defaults().blocking, cname: false } }, zone);
  assert.equal((await off.ask('metrics.shop.com')).status, 'forwarded');
});

test('groups: by address, network, MAC address; IPv6 addresses of the same device; times; safe search', async () => {
  const groups = [defaults().groups[0], { id: 1, name: 'Kids', safeSearch: true, services: ['tiktok'], schedule: [{ days: [0, 1, 2, 3, 4, 5, 6], from: '21:00', to: '06:00', action: 'offline' }] }];
  const clients = [{ match: '192.168.1.40', name: 'Tablet', groups: [1] }, { match: 'aa:bb:cc:dd:ee:02', groups: [1] }, { match: '192.168.1.64/28', groups: [1] }];
  let hour = 12;
  const zone = { 'www.tiktok.com A': ['7.7.7.7'], 'forcesafesearch.google.com A': ['216.239.38.120'], 'www.google.com A': ['1.1.1.9'], ...Z };
  const { core, ask } = await make({ groups, clients, records: [{ type: 'A', name: 'nas.home.arpa', value: '192.168.1.20' }] }, zone, { now: () => new Date(2026, 11, 22, hour, 0) });
  core.setDevices([{ ip: '192.168.1.40', mac: 'aa:bb:cc:dd:ee:01' }, { ip: '2a02:810d:1:2::77', mac: 'aa:bb:cc:dd:ee:01' }, { ip: '192.168.1.99', mac: 'aa:bb:cc:dd:ee:02' }]);
  const kid = async (ip) => (await ask('www.tiktok.com', 'A', ip)).status === 'service';
  assert.deepEqual([await kid('192.168.1.40'), await kid('2a02:810d:1:2::77'), await kid('192.168.1.99'), await kid('192.168.1.70'), await kid('192.168.1.80'), await kid('192.168.1.23')], [true, true, true, true, false, false]);
  assert.equal(core.client('2a02:810d:1:2::77').name, 'Tablet', 'the name follows the device, too');
  assert.match((await ask('www.google.com', 'A', '192.168.1.40')).text, /forcesafesearch\.google\.com 216\.239\.38\.120/);
  assert.equal((await ask('www.google.com', 'A', '192.168.1.23')).text, '1.1.1.9');
  hour = 22;
  assert.deepEqual([(await ask('example.com', 'A', '192.168.1.40')).status, (await ask('nas.home.arpa', 'A', '192.168.1.40')).text, (await ask('example.com', 'A', '192.168.1.23')).text], ['schedule', '192.168.1.20', '1.2.3.4']);
  // services only at certain times
  const timed = await make({ groups: [{ ...defaults().groups[0], services: ['tiktok'], schedule: [{ days: [0, 1, 2, 3, 4, 5, 6], from: '08:00', to: '16:00', action: 'services' }] }] }, zone, { now: () => new Date(2026, 11, 22, hour, 0) });
  hour = 10; assert.equal((await timed.ask('www.tiktok.com')).status, 'service');
  hour = 18; assert.equal((await timed.ask('www.tiktok.com')).text, '7.7.7.7');
});

test('names that stay at home, and special names', async () => {
  const { ask, asked } = await make({}, Z);
  for (const [n, t] of [['printer', 'A'], ['unknown.home.arpa', 'A'], ['5.1.168.192.in-addr.arpa', 'PTR'], ['use-application-dns.net', 'A'], ['mask.icloud.com', 'A'], ['mask-h2.icloud.com', 'AAAA']]) assert.equal((await ask(n, t)).rcode, 'NXDOMAIN', n);
  assert.deepEqual([(await ask('_dns.resolver.arpa', 'SVCB')).rcode, (await ask('_dns.resolver.arpa', 'SVCB')).answer.length], ['NOERROR', 0]);
  assert.deepEqual(asked, [], 'none of these left the house');
  assert.equal((await ask('resolver.home.arpa')).text, '192.168.1.2', 'the address the device used');
});

test('your own answers: wikipedia.org in A is 185.15.58.224', async () => {
  const records = [{ type: 'A', name: 'wikipedia.org', value: '185.15.58.224' }, { type: 'CNAME', name: 'my.example.org', value: 'ads.com' }];
  const { checkRecord } = require('../lib/records');
  const dns = [{ name: 'Mine', records: [['wikipedia.org', '9.9.9.9'], ['*.wikipedia.org', '185.15.58.225'], ['ads.com', '10.0.0.1']].map(([name, value]) => checkRecord({ type: 'A', name, value })) }, { name: 'Second', records: [checkRecord({ type: 'A', name: 'ads.com', value: '10.0.0.2' })] }];
  const lists = [{ id: 'aaaaaaaaaaaa', entries: ['wikipedia.org', 'ads.com'] }];
  const blocking = { ...defaults().blocking, lists: [{ id: 'aaaaaaaaaaaa', url: 'https://e.com/l', name: 'Block' }] };
  const { ask, asked } = await make({ records, blocking }, { 'wikipedia.org TXT': [], 'wikipedia.org A': ['1.1.1.1'], 'wikipedia.org AAAA': ['2001:db8::9'] }, { lists, dns });
  const a = await ask('wikipedia.org');
  assert.deepEqual([a.text, a.status, a.row.via, a.answer[0].ttl], ['185.15.58.224', 'local', 'Local DNS', 60]);
  assert.deepEqual([(await ask('wikipedia.org', 'AAAA')).answer.length, (await ask('wikipedia.org', 'HTTPS')).answer.length], [0, 0], 'no other address that leads past the answer');
  assert.deepEqual([(await ask('de.wikipedia.org')).text, (await ask('de.wikipedia.org')).row.via], ['185.15.58.225', 'Mine']);
  assert.equal((await ask('ads.com')).text, '10.0.0.1', 'the first list counts, and before every blocklist');
  assert.deepEqual((await ask('my.example.org')).answer.map((x) => x.data), ['ads.com', '10.0.0.1']);
  assert.deepEqual(asked, [], 'nobody else was asked');
  // 'wikipedia.org' is also on a blocklist here, so for the other records take one that is not
  const free = await make({ records }, { 'wikipedia.org TXT': [] }, {});
  await free.ask('wikipedia.org', 'TXT');
  assert.deepEqual(free.asked, ['wikipedia.org TXT'], 'mail and text records still come from the internet');
});

test('automatic list: quick answers, but never past blocking, safe search or a real check', async () => {
  const now = Date.now(); const e = (a, extra = {}) => ({ a, aaaa: [], cnames: [], at: now, ...extra });
  const names = { 'site.org': e(['10.0.0.1']), 'ads.com': e(['10.0.0.2']), 'cloaked.org': e(['10.0.0.3'], { cnames: ['x.ads.com'] }), 'www.google.com': e(['10.0.0.4']), 'old.org': e(['10.0.0.5'], { at: now - 1e9 }), 'forged.org': e(['10.0.0.6'], { at: now - 1e9 }) };
  const zone = { 'site.org A': ['1.1.1.1'], 'site.org AAAA': ['2001:db8::1'], 'old.org A': ['1.1.1.5'], 'forcesafesearch.google.com A': ['216.239.38.120'], 'forged.org A': 'FORGED' };
  const w = await make({ rules: [{ kind: 'deny', type: 'wildcard', value: 'ads.com', groups: [0] }], records: [{ type: 'CNAME', name: 'my.home.arpa', value: 'site.org' }], groups: [{ ...defaults().groups[0], safeSearch: true }] }, zone);
  w.core.setAuto(new Map(Object.entries(names)), 3600e3);
  const a = await w.ask('site.org');
  assert.deepEqual([a.text, a.status, a.row.via, w.asked.length], ['10.0.0.1', 'local', 'Automatic list', 0]);
  assert.equal((await w.ask('site.org', 'AAAA')).text, '2001:db8::1', 'what the list does not know is looked up');
  assert.equal((await w.ask('site.org', 'A', '192.168.1.9', { dnssec: true })).text, '1.1.1.1', 'programs that check signatures get the signed answer');
  assert.deepEqual([(await w.ask('ads.com')).status, (await w.ask('cloaked.org')).status], ['rule', 'cname']);
  assert.match((await w.ask('www.google.com')).text, /216\.239\.38\.120/);
  assert.match((await w.ask('my.home.arpa')).text, /site\.org 10\.0\.0\.1/, 'an alias of yours that leads there');
  assert.equal((await w.ask('old.org')).text, '1.1.1.5', 'an old entry only helps out');
  w.core.cache.clear(); zone['old.org A'] = 'SERVFAIL';
  const o = await w.ask('old.org');
  assert.deepEqual([o.text, o.status], ['10.0.0.5', 'stale'], 'when the lookup fails');
  assert.equal((await w.ask('forged.org')).rcode, 'SERVFAIL', 'but not in place of a forged answer');
  w.core.setAuto(null);
  assert.equal((await w.ask('site.org')).text, '1.1.1.1');
});

test('automatic list: what is in use renews itself in the background', async () => {
  const at = Date.now() - 120e3; const e = (a, ttl) => ({ a: [a], aaaa: [], cnames: [], ttl, at });
  const w = await make({}, {}); const renewed = []; let next = async () => ({ ...e('2.2.2.2', 30), at: Date.now() });
  w.core.renew = (n) => { renewed.push(n); return next(n); };
  const load = (age = 3600e3) => w.core.setAuto(new Map(Object.entries({ 'moves.org': e('1.1.1.1', 30), 'stays.org': e('1.1.1.3', 3600) })), age);
  const settle = () => new Promise((r) => setTimeout(r, 5));
  load();
  assert.equal((await w.ask('moves.org')).text, '1.1.1.1', 'answers at once'); await w.ask('stays.org'); await settle();
  assert.deepEqual([renewed, (await w.ask('moves.org')).text], [['moves.org'], '2.2.2.2']);
  load(); next = async () => { throw new Error('down'); };
  await w.ask('moves.org'); await settle();
  assert.equal((await w.ask('moves.org')).text, '1.1.1.1', 'the lookup fails: the stored answer stays'); await settle();
  next = async () => null; await w.ask('moves.org'); await settle();
  assert.ok(!w.core.auto.has('moves.org'), 'the name is gone');
  // looked up a month ago: the real lookup goes first, and from then on the list is current
  const z = await make({}, { 'stays.org A': ['3.3.3.3'] }); z.core.renew = async () => ({ a: ['3.3.3.3'], aaaa: [], cnames: [], ttl: 60, at: Date.now() });
  z.core.setAuto(new Map([['stays.org', e('1.1.1.3', 60)]]), 1000);
  assert.deepEqual([(await z.ask('stays.org')).text, z.asked.length], ['3.3.3.3', 1]); await settle();
  assert.deepEqual([(await z.ask('stays.org')).status, z.asked.length], ['local', 1]);
});

test('forged answers are refused, never replaced by a fallback; failures use the last known answer', async () => {
  const zone = { ...Z, 'forged.com A': 'FORGED', 'broken.com A': 'SERVFAIL' };
  const { ask, core } = await make({ upstream: { mode: 'recursive', fallback: true, servers: [{ address: '192.0.2.1' }] } }, zone);
  let backup = 0;
  core.mainPool = () => ({ ask: async (p) => { backup++; return { answer: wire.buildAnswer(wire.parseQuery(p), { answers: [{ name: null, type: 'A', ttl: 60, data: wire.ipBytes('5.5.5.5') }] }), server: { name: 'Backup' } }; } });
  const f = await ask('forged.com');
  assert.deepEqual([f.rcode, f.row.dnssec, backup], ['SERVFAIL', 2, 0]);
  const b = await ask('broken.com');
  assert.deepEqual([b.text, b.row.via, backup], ['5.5.5.5', 'Backup (fallback)', 1]);
  // an expired answer when the lookup fails
  const x = await make({}, zone);
  await x.ask('example.com');
  zone['example.com A'] = 'SERVFAIL';
  for (const e of x.core.cache.map.values()) e.at -= 100000;
  const s = await x.ask('example.com');
  assert.deepEqual([s.text, s.status, s.answer[0].ttl], ['1.2.3.4', 'stale', 30]);
  const none = await make({ cache: { ...defaults().cache, stale: false } }, { 'example.com A': 'SERVFAIL' });
  assert.deepEqual([(await none.ask('example.com')).rcode, none.rows[0].status], ['SERVFAIL', 14]);
});

test('too many queries, odd queries', async () => {
  const { ask, core, notes } = await make({ rateLimit: { count: 5, seconds: 60 } }, Z);
  for (let i = 0; i < 5; i++) assert.equal((await ask('example.com')).rcode, 'NOERROR');
  assert.equal((await ask('example.com')).status, 'ratelimit');
  assert.equal((await ask('example.com', 'A', '192.168.1.24')).rcode, 'NOERROR', 'only this device');
  assert.equal((await ask('example.com', 'A', '127.0.0.1')).rcode, 'NOERROR');
  assert.equal(notes.filter((n) => n.code === 'RATE_LIMIT').length, 1);
  const from = { ip: '192.168.1.25', proto: 'udp', local: '192.168.1.2' };
  assert.equal(await core.handle(Buffer.from('nonsense'), from), null);
  const update = wire.buildQuery('example.com', 'A'); update.writeUInt16BE(5 << 11, 2);
  assert.equal(wire.describe(await core.handle(update, from)).rcode, 'NOTIMP');
  const none = wire.buildQuery('example.com', 'A'); none.writeUInt16BE(0, 4);
  assert.equal((await core.handle(none, from))[3] & 15, 1, 'FORMERR');
});

test('the router says who asked (EDNS client subnet), only when allowed', async () => {
  const opt = Buffer.from([0, 8, 0, 8, 0, 1, 32, 0, 192, 168, 1, 77]);
  const packet = () => { const b = Buffer.concat([wire.buildQuery('example.com', 'A'), opt]); b.writeUInt16BE(opt.length, b.length - opt.length - 2); return b; };
  for (const [ecs, seen] of [[true, '192.168.1.77'], [false, '192.168.1.1']]) { const { core, rows } = await make({ ecs }, Z); await core.handle(packet(), { ip: '192.168.1.1', proto: 'udp' }); assert.equal(rows[0].client, seen); }
});

test('servers to forward to: the next one when one is silent or fails', async (t) => {
  const server = (fn) => new Promise((ok) => { const s = dgram.createSocket('udp4'); s.on('message', (m, r) => { const a = fn(wire.parseQuery(m)); if (a) s.send(a, r.port, r.address); }); s.bind(0, '127.0.0.1', () => { t.after(() => s.close()); ok(`127.0.0.1#${s.address().port}`); }); });
  const good = (ip) => (q) => wire.buildAnswer(q, { answers: [{ name: null, type: 'A', ttl: 60, data: wire.ipBytes(ip) }] });
  const silent = await server(() => null); const failing = await server((q) => wire.buildAnswer(q, { rcode: 2 })); const a = await server(good('1.1.1.1')); const b = await server(good('2.2.2.2'));
  const q = wire.buildQuery('example.com', 'A');
  const ip = async (p) => wire.inspect((await p.ask(q)).answer).addresses[0];
  for (const strategy of ['order', 'fastest', 'parallel', 'balance']) assert.equal(await ip(new Pool([silent, failing, a], strategy)), '1.1.1.1', strategy);
  const p = new Pool([silent, b], 'order');
  await ip(p); await ip(p);
  assert.ok(p.servers[0].downUntil > Date.now(), 'a silent server goes to the end of the queue');
  const t0 = Date.now(); await ip(p); assert.ok(Date.now() - t0 < 200, 'and no longer slows anything down');
  const turns = new Pool([a, b], 'balance');
  assert.deepEqual([await ip(turns), await ip(turns), await ip(turns)], ['1.1.1.1', '2.2.2.2', '1.1.1.1']);
  assert.equal(wire.describe((await new Pool([failing], 'order').ask(q)).answer).rcode, 'SERVFAIL', 'when all fail, the failure is passed on');
  // an answer to another question is ignored
  const liar = await server((x) => { const y = wire.buildAnswer({ ...x, question: wire.buildQuery('evil.com', 'A').subarray(12, 12 + 10 + 4) }, { answers: [{ name: null, type: 'A', ttl: 60, data: wire.ipBytes('6.6.6.6') }] }); return y; });
  assert.equal(await ip(new Pool([liar, a], 'order')), '1.1.1.1');
});
