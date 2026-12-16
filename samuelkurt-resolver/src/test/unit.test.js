'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalise, defaults } = require('../lib/settings');
const { normDomain, normCidr } = require('../lib/validate');
const { serverConf, blocklistConf } = require('../lib/confgen');
const netinfo = require('../lib/netinfo');
const bl = require('../lib/blocklists');
const { parseStats, parseStatus } = require('../lib/control');
const { Stats, BUCKET_MS } = require('../lib/stats');
const activity = require('../lib/activity');

const IFACES = {
  lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true, cidr: '127.0.0.1/8' }, { address: '::1', family: 'IPv6', internal: true }],
  eth0: [{ address: '192.168.1.50', family: 'IPv4', internal: false, cidr: '192.168.1.50/24' },
    { address: 'fe80::1', family: 'IPv6', internal: false }, { address: '2a02:810d:1:2::50', family: 'IPv6', internal: false }],
  docker0: [{ address: '172.17.0.1', family: 'IPv4', internal: false }],
  'br-1a2b': [{ address: '10.21.0.1', family: 'IPv4', internal: false }],
  veth12: [{ address: 'fe80::2', family: 'IPv6', internal: false }],
  tailscale0: [{ address: '100.101.102.103', family: 'IPv4', internal: false }],
};
const NO_V6 = { lo: [IFACES.lo[0]], eth0: [IFACES.eth0[0]] };

test('domain and network checks', () => {
  assert.equal(normDomain('Example.COM.'), 'example.com');
  assert.equal(normDomain('a_b.example.com'), 'a_b.example.com');
  assert.equal(normDomain('localhost'), null);
  assert.equal(normDomain('fritz.box'), 'fritz.box');
  assert.equal(normDomain('lan', { allowSingleLabel: true }), 'lan');
  for (const bad of ['-a.com', 'a-.com', 'a..com', 'ex ample.com', 'a"b.com', 'x.com\nserver:', '', '.']) assert.equal(normDomain(bad), null, bad);
  assert.equal(normCidr('192.168.0.0/16'), '192.168.0.0/16');
  assert.equal(normCidr('10.1.2.3'), '10.1.2.3/32');
  assert.equal(normCidr('fd00::/8'), 'fd00::/8');
  for (const bad of ['10.0.0.0/33', '300.1.1.1/8', 'fd00::/129', '10.0.0.0/8 allow', 'x']) assert.equal(normCidr(bad), null, bad);
});

test('settings: strict mode rejects anything that could break the config, loose mode drops it', () => {
  assert.throws(() => normalise({ ...defaults(), localNames: [{ name: 'nas"; server:', ip: '1.2.3.4' }] }, { strict: true }), /Not a valid name/);
  assert.throws(() => normalise({ ...defaults(), allow: '10.0.0.0/8\n0.0.0.0/0 allow' }, { strict: true }), /Not a network/);
  assert.throws(() => normalise({ ...defaults(), forwardZones: [{ domain: 'fritz.box', server: 'router' }] }, { strict: true }), /Not an IP/);
  assert.throws(() => normalise({ ...defaults(), listen: { mode: 'manual', addresses: [] } }, { strict: true }), /at least one/);
  assert.throws(() => normalise({ ...defaults(), blocking: { ...defaults().blocking, lists: [{ url: 'file:///etc/passwd' }] } }, { strict: true }), /http and https/);
  const loose = normalise({ allow: ['10.0.0.0/8', 'junk'], localNames: [{ name: 'ok.home.arpa', ip: '192.168.1.2' }, { name: 'bad name', ip: '1.1.1.1' }], cache: 'huge' });
  assert.deepEqual(loose.allow, ['10.0.0.0/8']);
  assert.deepEqual(loose.localNames, [{ name: 'ok.home.arpa', ip: '192.168.1.2' }]);
  assert.equal(loose.cache, 'medium');
  const withList = normalise({ blocking: { lists: [{ url: 'https://example.com/list.txt' }] } });
  assert.match(withList.blocking.lists[0].id, /^[a-f0-9]{12}$/);
  assert.equal(withList.blocking.lists[0].name, 'example.com');
  const b = normalise({ allow: '192.168.0.0/16', blocking: { bypass: '192.168.1.40\n10.0.0.5\n# note', custom: [{ id: 'c0123456789a', name: ' Mine ', kind: 'allow' }, { id: 'bad', name: 'x' }], lists: [{ url: 'https://e.com/a', kind: 'allow' }, { url: 'https://e.com/b', kind: 'weird' }] } }).blocking;
  assert.deepEqual(b.bypass, ['192.168.1.40/32'], 'a bypass address outside the allowed networks is dropped');
  assert.deepEqual(b.custom.map((c) => [c.id, c.name, c.kind]), [['c0123456789a', 'Mine', 'allow']]);
  assert.deepEqual(b.lists.map((l) => l.kind), ['allow', 'block']);
  assert.throws(() => normalise({ blocking: { bypass: '8.8.8.8' } }, { strict: true }), /not in the allowed networks/);
  assert.throws(() => normalise({ blocking: { custom: [{ id: 'c0123456789a', name: '' }] } }, { strict: true }), /name/);
});

test('network detection skips container plumbing and link-local addresses', () => {
  const list = netinfo.detect(IFACES);
  const lan = list.filter((a) => a.scope === 'lan').map((a) => a.address).sort();
  assert.deepEqual(lan, ['100.101.102.103', '192.168.1.50', '2a02:810d:1:2::50']);
  assert.ok(netinfo.hasGlobalIpv6(list));
  assert.ok(!netinfo.hasGlobalIpv6(netinfo.detect(NO_V6)));
});

test('server config: one interface line per address, never 0.0.0.0, refuse by default', () => {
  const s = normalise({ localNames: [{ name: 'nas.home.arpa', ip: '192.168.1.20' }, { name: 'nas6.home.arpa', ip: 'fd00::20' }], forwardZones: [{ domain: 'fritz.box', server: '192.168.178.1' }, { domain: '178.168.192.in-addr.arpa', server: '192.168.178.1' }] });
  const c = serverConf(s, netinfo.detect(IFACES));
  const ifaces = [...c.text.matchAll(/^\s*interface: (\S+)$/gm)].map((m) => m[1]);
  assert.deepEqual(ifaces.sort(), ['100.101.102.103', '192.168.1.50', '2a02:810d:1:2::50', '::1'].sort());
  assert.ok(!/interface: 0\.0\.0\.0|interface: ::0?$|interface: 127\.0\.0\.1/m.test(c.text));
  assert.match(c.text, /access-control: 0\.0\.0\.0\/0 refuse/);
  assert.match(c.text, /access-control: 192\.168\.0\.0\/16 allow/);
  assert.match(c.text, /do-ip6: yes/);
  assert.match(c.text, /local-data: "nas\.home\.arpa\. 300 IN A 192\.168\.1\.20"/);
  assert.match(c.text, /local-data: "nas6\.home\.arpa\. 300 IN AAAA fd00::20"/);
  assert.match(c.text, /local-data-ptr: "192\.168\.1\.20 300 nas\.home\.arpa\."/);
  assert.match(c.text, /forward-zone:\n {4}name: "fritz\.box\."\n {4}forward-addr: 192\.168\.178\.1/);
  assert.match(c.text, /local-zone: "178\.168\.192\.in-addr\.arpa\." transparent/);
  assert.ok(!/local-zone: "fritz\.box\." transparent/.test(c.text));
  // IPv6 off: no IPv6 listening addresses
  const c4 = serverConf(normalise({ ipv6: 'off' }), netinfo.detect(IFACES));
  assert.match(c4.text, /do-ip6: no/);
  assert.ok(!/interface: .*:/.test(c4.text));
  assert.notEqual(c4.restartKey, c.restartKey);
  // manual mode
  const cm = serverConf(normalise({ ipv6: 'off', listen: { mode: 'manual', addresses: ['192.168.1.50'] } }), netinfo.detect(IFACES));
  assert.deepEqual(cm.listen, ['192.168.1.50']);
  // settings that only need a reload do not change the restart key
  const cq = serverConf(normalise({ queryLog: true, cache: 'large' }), netinfo.detect(IFACES));
  assert.equal(cq.restartKey, serverConf(normalise({}), netinfo.detect(IFACES)).restartKey);
});

test('blocklists: hosts files, domain lists and AdBlock rules', () => {
  const text = [
    '# comment', '! adblock comment', '[Adblock Plus 2.0]',
    '127.0.0.1 localhost', '0.0.0.0 0.0.0.0', '::1 ip6-localhost', '255.255.255.255 broadcasthost',
    '0.0.0.0 ads.example.com tracker.example.com # inline', '127.0.0.1\tMetrics.Example.NET',
    'plain.example.org', '*.wild.example.org',
    '||adblock.example.com^', '||opt.example.com^$third-party', '@@||allowed.example.com^', '||path.example.com/ads^',
    'not a domain line here', 'single',
  ].join('\n');
  const { domains, skipped } = bl.parse(text);
  assert.deepEqual(domains.sort(), ['adblock.example.com', 'ads.example.com', 'metrics.example.net', 'plain.example.org', 'tracker.example.com', 'wild.example.org']);
  assert.ok(skipped >= 4);
});

test('blocklists: merging drops covered subdomains and allowed names', () => {
  const c = bl.compile([['ads.example.com', 'a.ads.example.com', 'x.y.ads.example.com', 'good.example.com'], ['tracker.net', 'ok.tracker.net', 'www.allowed.org']],
    [['good.example.com', 'tracker.net', 'allowed.org', 'fine.ads.example.com', 'unrelated.org', 'deep.fine.ads.example.com']]);
  // allowed names take their subdomains with them; covered subdomains go
  assert.deepEqual(c.domains, ['ads.example.com']);
  assert.equal(c.total, 7);
  // only allowed names below a blocked zone need a zone of their own, and not when an allowed parent covers them
  assert.deepEqual(c.allowZones, ['fine.ads.example.com']);
  const text = blocklistConf(c.domains, c.allowZones, 'null');
  assert.match(text, /^server:$/m);
  assert.match(text, /local-zone: "ads\.example\.com\." always_null/);
  assert.match(text, /local-zone: "fine\.ads\.example\.com\." transparent/);
  assert.ok(!/local-zone-tag/.test(text));
  assert.match(blocklistConf(['a.com'], [], 'nxdomain'), /always_nxdomain/);
  assert.match(blocklistConf(['a.com'], [], 'null', { tag: 'blocking' }), /local-zone-tag: "a\.com\." "blocking"/);
});

test('server config: devices that skip blocking get an untagged rule; pause and the device check', () => {
  const s = normalise({ blocking: { enabled: true, bypass: '192.168.1.40\n192.168.0.0/16' } });
  const c = serverConf(s, netinfo.detect(NO_V6));
  assert.equal(c.tagged, true);
  assert.match(c.text, /define-tag: "blocking"/);
  assert.match(c.text, /access-control-tag: 10\.0\.0\.0\/8 "blocking"/);
  assert.match(c.text, /access-control-tag: 127\.0\.0\.0\/8 "blocking"/);
  assert.ok(!/access-control-tag: 192\.168\.0\.0\/16/.test(c.text), 'a bypassed network that is also an allowed one is not tagged');
  assert.match(c.text, /access-control: 192\.168\.1\.40\/32 allow/);
  assert.equal((c.text.match(/access-control: 192\.168\.0\.0\/16 allow/g) || []).length, 1);
  assert.match(c.text, /local-zone: "hr-check\.home\.arpa\." inform_redirect/);
  // paused or off: no tags
  const p = serverConf(normalise({ blocking: { enabled: true, bypass: '192.168.1.40', pausedUntil: new Date(Date.now() + 60000).toISOString() } }), netinfo.detect(NO_V6));
  assert.equal(p.tagged, false);
  assert.ok(!/define-tag/.test(p.text));
  assert.match(serverConf(normalise({ queryLog: true }), netinfo.detect(NO_V6)).text, /log-local-actions: yes/);
});

test('blocklists: download honours size limit, 304 and errors', async () => {
  const mk = (status, body, headers = {}) => async () => ({
    status, ok: status >= 200 && status < 300,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    body: (async function* () { yield Buffer.from(body); })(),
  });
  assert.deepEqual(await bl.download('https://x', { fetchImpl: mk(304, '') }), { notModified: true });
  const ok = await bl.download('https://x', { fetchImpl: mk(200, 'a.com\n', { etag: '"1"' }) });
  assert.equal(ok.text, 'a.com\n');
  assert.equal(ok.etag, '"1"');
  await assert.rejects(bl.download('https://x', { fetchImpl: mk(404, '') }), /answered 404/);
  await assert.rejects(bl.download('https://x', { fetchImpl: mk(200, '', { 'content-length': String(200 * 1024 * 1024) }) }), /larger than/);
});

test('control output parsing', () => {
  const st = parseStatus('version: 1.26.3\nverbosity: 1\nthreads: 2\nmodules: 2 [ validator iterator ]\nuptime: 4711 seconds\noptions: reuseport control(namedpipe)\nunbound (pid 1) is running...\n');
  assert.deepEqual(st, { running: true, version: '1.26.3', uptime: 4711, threads: 2 });
  const s = parseStats('total.num.queries=10\ntotal.recursion.time.avg=0.051000\nnum.answer.rcode.NXDOMAIN=2\ngarbage\n');
  assert.equal(s['total.num.queries'], 10);
  assert.equal(s['total.recursion.time.avg'], 0.051);
});

test('stats: buckets, counter resets, 24 h window', () => {
  const st = new Stats('/nonexistent/stats.json');
  const t0 = 1_800_000_000_000;
  st.add({ 'total.num.queries': 100, 'total.num.cachehits': 50 }, t0); // first sample is the baseline
  st.add({ 'total.num.queries': 130, 'total.num.cachehits': 60 }, t0 + 30_000);
  st.add({ 'total.num.queries': 5, 'total.num.cachehits': 1 }, t0 + 60_000); // Unbound restarted
  const sum = st.summary(t0 + 60_000);
  assert.equal(sum.day.queries, 35);
  assert.equal(sum.day.hits, 11);
  assert.equal(st.series(t0).length, 288);
  st.add({ 'total.num.queries': 6, 'total.num.cachehits': 1 }, t0 + 25 * 3600 * 1000);
  assert.ok(st.buckets.every((b) => b.t > t0 + 25 * 3600 * 1000 - 288 * BUCKET_MS));
});

test('activity: queries, blocked answers, device check', () => {
  const log = [
    'Dec 16 10:00:01 unbound[1:0] info: 192.168.1.23 ads.example.com. A IN',
    'Dec 16 10:00:01 unbound[1:0] info: ads.example.com. always_null 192.168.1.23@51234 ads.example.com. A IN',
    'Dec 16 10:00:02 unbound[1:0] info: 192.168.1.23 example.com. AAAA IN',
    'Dec 16 10:00:03 unbound[1:1] info: fd00::5 example.com. A IN',
    'Dec 16 10:00:04 unbound[1:0] info: hr-check.home.arpa. inform_redirect 192.168.1.50@40000 t0123456789abcdef.hr-check.home.arpa. A IN',
    'Dec 16 10:00:04 unbound[1:0] info: 192.168.1.50 t0123456789abcdef.hr-check.home.arpa. A IN',
    'Dec 16 10:00:05 unbound[1:0] notice: init module 0: validator',
  ].join('\n');
  const r = activity.recent(log);
  assert.deepEqual(r.map((q) => [q.client, q.name, q.type, q.blocked]), [['fd00::5', 'example.com', 'A', false], ['192.168.1.23', 'example.com', 'AAAA', false], ['192.168.1.23', 'ads.example.com', 'A', true]]);
  const s = activity.summary(log);
  assert.equal(s.total, 3);
  assert.equal(s.blocked, 1);
  assert.deepEqual(s.topDomains[0], { key: 'example.com', count: 2 });
  assert.deepEqual(s.topClients[0], { key: '192.168.1.23', count: 2 });
  assert.deepEqual(activity.findCheck(log, 't0123456789abcdef', 'hr-check.home.arpa'), { client: '192.168.1.50' });
  assert.equal(activity.findCheck(log, 'tffffffffffffffff', 'hr-check.home.arpa'), null);
});
