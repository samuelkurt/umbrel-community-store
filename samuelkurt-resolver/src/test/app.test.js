'use strict';
// Panel and engine as they run on the Umbrel: two processes, one data folder, a stand-in for Unbound, real sockets.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const { AutoDb } = require('../lib/auto');
const path = require('node:path');
const { spawn } = require('node:child_process');
const wire = require('../lib/wire');
const { askUdp, askTcp } = require('../lib/upstream');
const { Listeners } = require('../lib/listeners');

const src = path.join(__dirname, '..');
const freePort = () => new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const until = async (fn, what, ms = 8000) => { const end = Date.now() + ms; let last; while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch (e) { last = e; } await new Promise((r) => { setTimeout(r, 50); }); } throw new Error(`${what}: ${last ? last.message : 'never happened'}`); };

test('from an empty folder to a blocked ad, and everything around it', { timeout: 60000 }, async (t) => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'hr-'));
  const kids = [];
  t.after(() => { for (const k of kids) k.kill('SIGKILL'); fs.rmSync(data, { recursive: true, force: true }); });
  const [dnsPort, unboundPort, forwardPort, panelPort, webPort] = await Promise.all([1, 2, 3, 4, 5].map(freePort));
  // "Unbound": every name exists; its control socket knows "status"
  let internet = true;
  const unbound = new Listeners(async (m) => { const q = wire.parseQuery(m); if (!internet) return wire.buildAnswer(q, { rcode: 2 }); if (q.name.includes('missing')) return wire.buildAnswer(q, { rcode: 3, authority: [wire.negativeSoa(60)] }); return wire.buildAnswer(q, q.type === 1 ? { answers: [{ name: null, type: 'A', ttl: 300, data: wire.ipBytes('93.184.216.34') }] } : { authority: [wire.negativeSoa(60)] }); }, unboundPort);
  await unbound.sync([{ address: '127.0.0.1', bind: '127.0.0.1' }]);
  fs.mkdirSync(path.join(data, 'run'));
  const commands = [];
  const ctl = net.createServer((c) => { c.on('error', () => {}); c.on('data', (d) => { const cmd = String(d).replace(/^UBCT1\s+/, '').trim(); commands.push(cmd); c.end(cmd === 'status' ? 'version: 1.26.3\nuptime: 5 seconds\nunbound (pid 1) is running...\n' : 'ok\n'); }); }).listen(path.join(data, 'run', 'control.sock'));
  // a web server with a list
  let etags = 0; let listText = '# list\n0.0.0.0 ads.example\n||tracker.example^\n';
  const web = http.createServer((req, res) => { if (req.url === '/html') { res.end('<html>login</html>'); return; } if (req.headers['if-none-match'] === '"1"') { etags++; res.writeHead(304); res.end(); return; } res.setHeader('etag', '"1"'); res.end(listText); }).listen(webPort, '127.0.0.1');
  t.after(() => { unbound.stop(); ctl.close(); web.close(); });
  const env = { ...process.env, DATA_DIR: data, DNS_PORT: dnsPort, UNBOUND_PORT: unboundPort, FORWARD_PORT: forwardPort, HOST: '127.0.0.1', PORT: panelPort, AUTO_SPEED: 2000 };
  let out = '';
  const run = (f) => { const k = spawn(process.execPath, [path.join(src, f)], { env }); k.stdout.on('data', (d) => { out += d; }); k.stderr.on('data', (d) => { out += d; }); kids.push(k); return k; };
  const api = async (method, p, body, headers = { 'x-resolver': '1' }) => { const r = await fetch(`http://127.0.0.1:${panelPort}/${p.startsWith('/') ? p.slice(1) : `api/${p}`}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }); const text = await r.text(); let json; try { json = JSON.parse(text); } catch { json = { text }; } return { ...json, code: r.status, headers: r.headers }; };
  const dns = async (name, type = 'A', ask = askUdp) => { const d = wire.describe(await ask('127.0.0.1', dnsPort, wire.buildQuery(name, type), 4000)); return d.answer.map((a) => a.data).join(' ') || d.rcode; };

  // the panel comes up first: it says so instead of breaking
  run('server.js');
  await until(async () => (await api('GET', '/')).code === 200, 'panel');
  const early = await api('GET', 'state');
  assert.deepEqual([early.code, /engine is not running/.test(early.error)], [503, true]);
  let engine = run('engine.js');
  await until(async () => (await api('GET', 'state')).code === 200, 'engine');
  assert.equal(await dns('example.com'), '93.184.216.34');
  assert.equal(await dns('example.com', 'A', askTcp), '93.184.216.34');

  // a list from the internet
  const add = await api('POST', 'lists', { url: `http://127.0.0.1:${webPort}/l.txt`, name: 'Ads', kind: 'block' });
  assert.deepEqual([add.code, add.settings.blocking.lists[0].count, add.settings.blocking.lists[0].error], [200, 2, null], out);
  assert.deepEqual([await dns('ads.example'), await dns('www.ads.example'), await dns('x.tracker.example')], ['0.0.0.0', '93.184.216.34', '0.0.0.0']);
  assert.equal((await api('POST', 'lists-update', {})).changed, false);
  assert.equal(etags, 1, 'only asks whether something changed');
  const id = add.settings.blocking.lists[0].id;
  listText = '||new.example^\n';
  await api('PUT', `lists/${id}`, { subdomains: 'yes' });
  assert.equal(await dns('a.new.example'), '0.0.0.0');
  assert.match((await api('POST', 'lists', { url: `http://127.0.0.1:${webPort}/html` })).settings.blocking.lists[1].error, /web page/);
  assert.equal((await api('POST', 'lists', { url: `http://127.0.0.1:${webPort}/l.txt` })).code, 400, 'twice the same list');

  // rules, your own lists, pause, local names; all at once in effect
  await api('POST', 'rules', { kind: 'deny', type: 'exact', value: 'one.example, two.example' });
  assert.deepEqual([await dns('two.example'), await dns('x.two.example')], ['0.0.0.0', '93.184.216.34']);
  await api('POST', 'quick', { kind: 'allow', name: 'two.example' });
  assert.equal(await dns('two.example'), '93.184.216.34');
  await api('POST', 'quick', { kind: 'allow', name: 'wide.example', wildcard: true });
  assert.match((await api('POST', 'quick', { kind: 'deny', name: 'a.wide.example' })).warning, /still allowed by the rule "\*\.wide\.example"/);
  const own = await api('POST', 'custom', { name: 'Mine', kind: 'block', text: '# note\nmine.example\nnot usable !\n' });
  assert.equal(await dns('sub.mine.example'), '0.0.0.0');
  const got = await api('GET', `custom/${own.id}`);
  assert.deepEqual([got.text, got.count, got.samples], ['# note\nmine.example\nnot usable !\n', 1, ['not usable !']]);
  assert.equal((await api('GET', 'lists-search?q=new.ex')).lists[0].count, 1);
  await api('POST', 'pause', { minutes: 5 });
  assert.equal(await dns('sub.mine.example'), '93.184.216.34');
  await api('POST', 'pause', { minutes: 0 });
  assert.equal(await dns('sub.mine.example'), '0.0.0.0');
  await api('PUT', 'settings', { records: [{ type: 'A', name: 'nas.home.arpa', value: '192.168.1.20' }] });
  assert.equal(await dns('nas'), '192.168.1.20');
  const wrong = await api('PUT', 'settings', { records: [{ type: 'A', name: 'nas', value: 'x' }] });
  assert.deepEqual([wrong.code, /IPv4/.test(wrong.error), await dns('nas')], [400, true, '192.168.1.20'], 'a refused change changes nothing');
  // your own answers: one entry, a whole list, and taking over what the resolver remembers
  const wiki = await api('POST', 'records', { name: 'wikipedia.org', type: 'A', value: '185.15.58.224', below: true });
  assert.deepEqual([wiki.added.map((r) => r.name), await dns('wikipedia.org'), await dns('de.wikipedia.org')], [['wikipedia.org', '*.wikipedia.org'], '185.15.58.224', '185.15.58.224']);
  assert.match((await api('POST', 'records', { name: 'wikipedia.org', type: 'A', value: 'abc' })).error, /not an IPv4 address/);
  await api('POST', 'records', { name: 'wikipedia.org', type: 'A', value: '185.15.58.226', old: wiki.added[0] });
  assert.equal(await dns('wikipedia.org'), '185.15.58.226');
  await api('POST', 'records-remove', { items: [{ type: 'A', name: 'wikipedia.org', value: '185.15.58.226' }, wiki.added[1]] });
  assert.equal(await dns('wikipedia.org'), '93.184.216.34');
  const dl = await api('POST', 'dns-lists', { name: 'My answers', text: '# list\nwikipedia.org A 185.15.58.224\n10.0.0.9 a.new.example\nnonsense line\n' });
  assert.deepEqual([dl.settings.dnsLists[0].count, dl.settings.dnsLists[0].skipped, dl.samples.length, await dns('wikipedia.org'), await dns('a.new.example')], [2, 1, 1, '185.15.58.224', '10.0.0.9'], 'also wins over a blocklist');
  await api('PUT', `dns-lists/${dl.id}`, { enabled: false });
  assert.deepEqual([await dns('wikipedia.org'), await dns('a.new.example')], ['93.184.216.34', '0.0.0.0']);
  await api('PUT', `dns-lists/${dl.id}`, { enabled: true, text: 'wikipedia.org 185.15.58.227\n' });
  assert.equal(await dns('wikipedia.org'), '185.15.58.227');
  const mem = await api('GET', 'cache?q=example.com');
  assert.deepEqual([mem.entries[0].name, mem.entries[0].type, mem.entries[0].answers], ['example.com', 'A', [{ type: 'A', data: '93.184.216.34' }]]);
  // the automatic list: from web addresses and from what is asked most; survives an outage
  for (let i = 0; i < 4; i++) await dns('often.example');
  await dns('rarely.example');
  await until(async () => (await api('GET', 'queries?domain=often')).rows.length === 4, 'log');
  // popular websites as if downloaded an hour ago
  const seed = new AutoDb(data); await seed.setPopular(['never-asked.example', 'site.example', 'missing-too.example', ...Array.from({ length: 5120 }, (_, i) => `web${i}.example`)].map((n, i) => [n, i])); seed.set('popular', { lists: 'world', max: 1000000, at: Date.now() - 3600e3 }); seed.close();
  const au = await api('PUT', 'auto', { enabled: true, popular: 5123, top: 77, minutes: 60, speed: 'auto', text: 'https://site.example/page?x=1\nmissing.example\nmine.example' });
  assert.deepEqual([au.code, au.names.names.length, au.settings.auto.popular, au.settings.auto.top], [200, 6, 5123, 77], 'any amount');
  const list = await until(async () => { const r = await api('GET', 'auto'); return r.at && r.progress.rest.done === 123 && !r.state.running && r; }, 'first round', 20000);
  const has = async (n) => (await api('GET', `auto?q=${n}`)).entries.some((x) => x.name === n);
  assert.deepEqual([await has('www.site.example'), await has('often.example'), await has('never-asked.example'), await has('web4996.example'), await has('web5100.example'), await has('rarely.example')], [true, true, true, true, true, false]);
  assert.deepEqual([list.missing.sort(), list.progress.front.done, list.progress.rest.total, list.state.phase, list.state.note], [['missing-too.example', 'missing.example', 'www.missing.example'], list.progress.front.total, 123, null, null], 'the rest goes on in the background');
  // more names at any time: they are in the next round without waiting
  await api('PUT', 'auto', { popular: 100, text: 'https://site.example/\nmine.example\nfirst.example' }); await api('PUT', 'auto', { text: 'https://site.example/\nmine.example\nfirst.example\nsecond.example' });
  const more = await until(async () => { const r = await api('GET', 'auto?q=second'); return !r.state.running && r.found && r; }, 'round with more names');
  assert.deepEqual([more.found, more.from.own, more.from.popular, more.progress.rest.total], [2, 8, 98, 0]);
  assert.equal(await dns('mine.example'), '0.0.0.0', 'on the automatic list and on a blocklist: stays blocked');
  internet = false;
  await api('POST', 'flush', {});
  assert.deepEqual([await dns('site.example'), await dns('web90.example'), await dns('rarely.example')], ['93.184.216.34', '93.184.216.34', 'SERVFAIL'], 'the internet is gone, the list still answers');
  await api('PUT', 'auto', {});
  const bad = await until(async () => { const r = await api('GET', 'auto'); return r.state.error && !r.state.running && r; }, 'round without internet');
  assert.ok(/stay in use/.test(bad.state.error) && bad.stored === more.stored);
  internet = true;
  await api('PUT', 'auto', { enabled: false });
  assert.equal((await api('GET', 'auto')).state.running, false);
  const why = await api('POST', 'test', { name: 'https://sub.mine.example/path' });
  assert.deepEqual([why.name, why.status, why.explain.reasons[0].label], ['sub.mine.example', 'list', 'Mine']);

  // the log and the numbers
  const log = await until(async () => { const r = await api('GET', 'queries?status=blocked&domain=sub.mine'); return r.rows.length >= 2 && r; }, 'log');
  assert.deepEqual([log.rows[0].domain, log.rows[0].via, log.rows[0].client, log.rows[0].type], ['sub.mine.example', 'Mine', '127.0.0.1', 'A']);
  const d = await api('GET', 'dashboard');
  assert.ok(d.summary.total > 14 && d.summary.byStatus.local >= 8 && d.time.length > 0);
  assert.deepEqual([d.summary.blocked, d.top.by.map((x) => x.key).sort()], [8, ['Ads', 'Mine', 'two.example']]);
  const check = await api('POST', 'device-check');
  assert.equal((await api('GET', `device-check?token=${check.token}`)).ip, undefined);
  await dns(`${check.token}.${check.zone}`);
  assert.equal((await api('GET', `device-check?token=${check.token}`)).ip, '127.0.0.1');
  await api('PUT', 'settings', { privacy: { level: 2, database: true, days: 30 } });
  await dns('secret.example'); await api('POST', '/api/state').catch(() => {});
  const hidden = await until(async () => { const r = await api('GET', 'queries?domain=hidden'); return r.rows.length && r; }, 'hidden row');
  assert.deepEqual([hidden.rows[0].domain, hidden.rows[0].client, (await api('GET', 'queries?domain=secret')).rows.length], ['hidden', '0.0.0.0', 0]);
  await api('PUT', 'settings', { privacy: { level: 0, database: false } });
  await dns('inmemory.example');
  assert.equal((await api('GET', 'queries?domain=inmemory')).rows.length, 1, 'log in memory');
  await api('PUT', 'settings', { privacy: { level: 0, database: true } });

  // who may do what
  assert.equal((await api('POST', 'reset', {}, {})).code, 403, 'without the header a foreign page cannot send');
  assert.equal((await api('GET', 'v1/summary')).code, 401);
  const read = await api('POST', 'tokens', { name: 'Display', write: false }); const write = await api('POST', 'tokens', { name: 'HA', write: true });
  const bearer = (s) => ({ authorization: `Bearer ${s}` });
  assert.ok(!JSON.stringify(read.settings).includes('"hash"'));
  assert.ok((await api('GET', 'v1/summary', undefined, bearer(read.secret))).queries > 0);
  assert.equal((await api('POST', 'v1/blocking', { enabled: false }, bearer(read.secret))).code, 403);
  assert.equal((await api('POST', 'v1/blocking', { enabled: false, minutes: 10 }, bearer(write.secret))).blocking, false);
  assert.equal((await api('POST', 'v1/blocking', { enabled: true }, bearer(write.secret))).blocking, true);
  assert.match((await api('GET', 'v1/metrics', undefined, bearer(read.secret))).text, /home_resolver_queries_total \d+/);
  // umbrelOS would let these through without a login
  const raw = (p, method = 'GET') => new Promise((ok, no) => { http.request({ host: '127.0.0.1', port: panelPort, path: p, method, headers: { 'x-resolver': '1' } }, (r) => { let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => ok([r.statusCode, b])); }).on('error', no).end(); });
  for (const p of ['/api/v1/../settings', '/api/v1/./../backup', '/api/v1/%2e%2e/settings', '/api/v1/..%2fsettings', '/api/v1/..\\settings', '/api/v1//../settings', '/x/../api/v1/../backup']) { const [code, b] = await raw(p); assert.ok(code === 400 && !b.includes('schema'), `${p}: ${code}`); }
  for (const p of ['/../settings.js', '/%2e%2e/server.js', '/lib/settings.js']) assert.ok([400, 404].includes((await raw(p))[0]), p);
  assert.match((await api('GET', '/')).headers.get('content-security-policy'), /script-src 'self'/);

  // groups go, their devices and lists stay usable
  await api('POST', 'groups', { name: 'Kids' });
  await api('POST', 'clients', { match: '192.168.1.40', groups: [1] });
  const gone = await api('DELETE', 'groups/1');
  assert.deepEqual([gone.settings.groups.length, gone.settings.clients[0].groups], [1, [0]]);
  assert.equal((await api('DELETE', 'groups/0')).code, 400);

  // backup, reset, restore
  const backup = await api('GET', 'backup');
  const reset = await api('POST', 'reset', {});
  assert.deepEqual([reset.settings.rules.length, reset.settings.blocking.custom[0].enabled, await dns('sub.mine.example')], [0, false, '93.184.216.34']);
  assert.equal(await dns('wikipedia.org'), '93.184.216.34');
  const { code: _c, headers: _h, ...file } = backup;
  assert.equal((await api('POST', 'restore', file)).code, 200);
  await until(async () => (await dns('sub.mine.example')) === '0.0.0.0', 'restored');
  assert.equal(await dns('wikipedia.org'), '185.15.58.227', 'DNS lists are in the backup');
  assert.equal((await api('POST', 'restore', { app: 'x' })).code, 400);

  // forward mode reaches Unbound's config; the engine restarts and still knows everything
  await api('PUT', 'settings', { upstream: { mode: 'forward', servers: [{ address: '9.9.9.9' }] } });
  assert.match(fs.readFileSync(path.join(data, 'unbound', '10-server.conf'), 'utf8'), new RegExp(`forward-addr: 127\\.0\\.0\\.1@${forwardPort}`));
  assert.ok(commands.includes('reload_keep_cache'));
  engine.kill('SIGTERM');
  await until(async () => (await api('GET', 'state')).code === 503, 'engine gone');
  const offline = await api('POST', 'rules', { kind: 'deny', type: 'exact', value: 'later.example' });
  assert.match(offline.warning, /will use it when it starts/);
  engine = run('engine.js');
  await until(async () => (await dns('later.example')) === '0.0.0.0', 'engine back');
  assert.ok((await api('GET', 'dashboard?hours=48')).summary.total > 15, 'the log survived');
  assert.ok(!/unexpected|TypeError|ReferenceError/.test(out), out);
});
