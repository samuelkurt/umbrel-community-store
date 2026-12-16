'use strict';
// Resolver.apply against a fake Unbound: a unix socket that speaks the remote-control protocol and behaves like the
// container (stop = exit, Docker starts it again and it reads the config files; a broken config keeps it down).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const dgram = require('node:dgram');
const { Settings } = require('../lib/settings');
const { Resolver } = require('../lib/resolver');
const { control } = require('../lib/control');
const { query, parseResponse, buildQuery } = require('../lib/dnsquery');

function fakeUnbound(dir, socketPath, { restartDelay = 150 } = {}) {
  const u = { server: null, startedAt: 0, starts: 0, reloads: 0, commands: [], loaded: null };
  const bad = () => Object.values(readConf()).some((t) => t.includes('crash.home.arpa'));
  const readConf = () => {
    const out = {};
    for (const n of fs.existsSync(dir) ? fs.readdirSync(dir) : []) if (n.endsWith('.conf')) out[n] = fs.readFileSync(path.join(dir, n), 'utf8');
    return out;
  };
  const exit = () => { if (u.server) { u.server.close(); u.server = null; } fs.rmSync(socketPath, { force: true }); };
  u.start = () => {
    if (bad()) { setTimeout(u.start, restartDelay); return; } // crash loop until the config is fixed
    u.loaded = readConf();
    u.startedAt = Date.now();
    u.starts++;
    fs.rmSync(socketPath, { force: true });
    u.server = net.createServer((c) => {
      let buf = '';
      c.on('data', (d) => {
        buf += d;
        if (!buf.includes('\n')) return;
        const cmd = buf.replace(/^UBCT1\s+/, '').trim();
        u.commands.push(cmd);
        if (cmd === 'status') c.end(`version: 1.26.3\nverbosity: 1\nthreads: 2\nuptime: ${Math.floor((Date.now() - u.startedAt) / 1000)} seconds\nunbound (pid 1) is running...\n`);
        else if (cmd === 'stop') { c.end('ok\n'); exit(); setTimeout(u.start, restartDelay); }
        else if (cmd === 'reload_keep_cache' || cmd === 'reload') {
          c.end('ok\n');
          u.reloads++;
          if (bad()) { exit(); setTimeout(u.start, restartDelay); } else u.loaded = readConf();
        } else if (cmd === 'stats_noreset') c.end('total.num.queries=3\ntotal.num.cachehits=1\n');
        else c.end('ok\n');
      });
    });
    u.server.listen(socketPath);
  };
  u.stop = exit;
  return u;
}

function setup(t, ifaces) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hr-'));
  t.after(() => { u.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const settings = new Settings(path.join(dir, 'settings.json'));
  settings.load();
  const socketPath = path.join(dir, 'c.sock');
  const u = fakeUnbound(path.join(dir, 'unbound'), socketPath);
  let current = ifaces;
  const r = new Resolver({
    dataDir: dir, socketPath, logFile: path.join(dir, 'log', 'unbound.log'), settings,
    detect: () => require('../lib/netinfo').detect(current),
    timing: { poll: 40, upTimeout: 2000, restartTimeout: 4000, settle: 250 },
  });
  r.ensureDirs();
  r.probePort = async () => null; // the fake addresses do not exist on the test machine; probing has its own test
  return { dir, settings, u, r, setIfaces: (i) => { current = i; } };
}

const LAN = { lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }], eth0: [{ address: '192.168.1.50', family: 'IPv4', internal: false }] };
const LAN2 = { lo: LAN.lo, eth0: [{ address: '192.168.1.77', family: 'IPv4', internal: false }] };

test('first start: files written, Unbound restarted to pick up the listening address', async (t) => {
  const { u, r } = setup(t, LAN);
  u.start();
  await new Promise((res) => setTimeout(res, 1100)); // Unbound has been up a while (base config only)
  const res = await r.apply();
  assert.equal(res.changed, true);
  assert.equal(res.how, 'restarted');
  assert.deepEqual(res.listen, ['192.168.1.50']);
  assert.match(u.loaded['10-server.conf'], /interface: 192\.168\.1\.50/);
  assert.equal(u.starts, 2);
  // nothing changed: nothing happens
  const again = await r.apply();
  assert.equal(again.changed, false);
});

test('settings that need no restart are reloaded with the cache kept', async (t) => {
  const { u, r, settings } = setup(t, LAN);
  u.start();
  await new Promise((res) => setTimeout(res, 1100));
  await r.apply();
  settings.update({ localNames: [{ name: 'nas.home.arpa', ip: '192.168.1.20' }] });
  const res = await r.apply();
  assert.equal(res.how, 'reloaded');
  assert.ok(u.commands.includes('reload_keep_cache'));
  assert.match(u.loaded['10-server.conf'], /nas\.home\.arpa/);
});

test('a new network address restarts Unbound', async (t) => {
  const { u, r, setIfaces } = setup(t, LAN);
  u.start();
  await new Promise((res) => setTimeout(res, 1100));
  await r.apply();
  await new Promise((res) => setTimeout(res, 1100));
  setIfaces(LAN2);
  const res = await r.apply();
  assert.equal(res.how, 'restarted');
  assert.match(u.loaded['10-server.conf'], /interface: 192\.168\.1\.77/);
});

test('Unbound down when the panel writes: it comes up with the files (restarted once more when that is not certain)', async (t) => {
  const { u, r } = setup(t, LAN);
  setTimeout(u.start, 300);
  const res = await r.apply();
  assert.ok(['started', 'restarted'].includes(res.how));
  assert.match(u.loaded['10-server.conf'], /192\.168\.1\.50/);
});

test('a config Unbound dies on is rolled back to the last one that worked', async (t) => {
  const { u, r, settings, dir } = setup(t, LAN);
  u.start();
  await new Promise((res) => setTimeout(res, 1100));
  await r.apply();
  fs.appendFileSync(path.join(dir, 'log', 'unbound.log'), 'Dec 16 10:00:00 unbound[1:0] fatal error: Could not read config file: /hooks/unbound.conf.\n');
  settings.update({ localNames: [{ name: 'crash.home.arpa', ip: '192.168.1.66' }] });
  await assert.rejects(r.apply(), (e) => /Could not read config file/.test(e.message) && /previous settings are active again/.test(e.message) && e.restored === true);
  assert.ok(!/crash/.test(fs.readFileSync(path.join(dir, 'unbound', '10-server.conf'), 'utf8')));
  assert.ok(u.server, 'Unbound is up again');
  assert.equal(r.lastApply.ok, false);
});

test('diagnosis: a port held by another program is named as the reason', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hr-'));
  const holder = dgram.createSocket('udp4');
  await new Promise((res) => holder.bind(0, '127.0.0.1', res));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const settings = new Settings(path.join(dir, 'settings.json'));
  settings.load();
  const r = new Resolver({ dataDir: dir, socketPath: path.join(dir, 'none.sock'), logFile: path.join(dir, 'log', 'u.log'), settings,
    detect: () => [], dnsPort: holder.address().port });
  const st = await r.status();
  assert.equal(st.running, false);
  assert.equal(st.problem.code, 'PORT_IN_USE');
  assert.match(st.problem.text, /Pi-hole or AdGuard Home/);
  holder.close();
  await new Promise((res) => setTimeout(res, 50));
  const free = await r.diagnose([]);
  assert.equal(free, null);
});

test('control client: talks the UBCT1 protocol, reports errors and a missing socket', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hr-'));
  const sock = path.join(dir, 's.sock');
  const seen = [];
  const srv = net.createServer((c) => c.on('data', (d) => { seen.push(String(d)); c.end(String(d).includes('bogus') ? 'error unknown command \'bogus\'\n' : 'ok\n'); })).listen(sock);
  t.after(() => { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await new Promise((res) => srv.on('listening', res));
  assert.equal(await control(sock, 'flush_zone .'), 'ok\n');
  assert.equal(seen[0], 'UBCT1  flush_zone .\n'); // what unbound-control sends
  await assert.rejects(control(sock, 'bogus'), (e) => e.code === 'UNBOUND');
  await assert.rejects(control(path.join(dir, 'none.sock'), 'status'), (e) => e.code === 'DOWN');
});

test('DNS client: builds a DO/AD query and reads flags, rcode and records', async (t) => {
  const q = buildQuery('example.com', 'AAAA', 0x1234).packet;
  assert.equal(q.readUInt16BE(2), 0x0120);
  // fake server: answer with AD set, one AAAA and one CNAME using name compression
  const srv = dgram.createSocket('udp4');
  srv.on('message', (msg, rinfo) => {
    const qEnd = 12 + msg.subarray(12).indexOf(0) + 1 + 4;
    const header = Buffer.from(msg.subarray(0, 12));
    header.writeUInt16BE(0x81a0, 2); // QR RD RA AD, NOERROR
    header.writeUInt16BE(2, 6); header.writeUInt16BE(0, 8); header.writeUInt16BE(0, 10);
    const cname = Buffer.concat([Buffer.from([0xc0, 12, 0, 5, 0, 1, 0, 0, 1, 44, 0, 6, 3]), Buffer.from('www'), Buffer.from([0xc0, 12])]);
    const aaaa = Buffer.concat([Buffer.from([0xc0, 12, 0, 28, 0, 1, 0, 0, 0, 60, 0, 16]), Buffer.from('20010db8000000000000000000000001', 'hex')]);
    srv.send(Buffer.concat([header, msg.subarray(12, qEnd), cname, aaaa]), rinfo.port, rinfo.address);
  });
  await new Promise((res) => srv.bind(0, '127.0.0.1', res));
  t.after(() => srv.close());
  const r = await query('example.com', 'AAAA', { server: '127.0.0.1', port: srv.address().port });
  assert.equal(r.rcode, 'NOERROR');
  assert.equal(r.flags.ad, true);
  assert.deepEqual(r.answer.map((a) => [a.type, a.data, a.ttl]), [['CNAME', 'www.example.com.', 300], ['AAAA', '2001:db8::1', 60]]);
  const nx = Buffer.from(buildQuery('x.invalid', 'A', 7).packet);
  nx.writeUInt16BE(0x8183, 2);
  assert.equal(parseResponse(nx).rcode, 'NXDOMAIN');
});

test('explain: names the lists that block or allow a name, parents included', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hr-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const settings = new Settings(path.join(dir, 'settings.json'));
  settings.load();
  const r = new Resolver({ dataDir: dir, socketPath: path.join(dir, 'x.sock'), logFile: path.join(dir, 'log', 'u.log'), settings, detect: () => [] });
  r.lists.write('aaaaaaaaaaaa', ['ads.example.com', 'tracker.net']);
  r.writeCustom('c0123456789a', '# mine\n*.tracker.net\n');
  r.writeCustom('c0123456789b', 'ok.tracker.net\n');
  settings.save({ ...settings.value, blocking: { ...settings.value.blocking, enabled: true,
    lists: [{ id: 'aaaaaaaaaaaa', url: 'https://e.com/l', name: 'Web list', kind: 'block', updatedAt: 'x' }],
    custom: [{ id: 'c0123456789a', name: 'Mine', kind: 'block' }, { id: 'c0123456789b', name: 'Fine', kind: 'allow' }] } });
  const e = r.explain('x.ok.tracker.net');
  assert.deepEqual(e.blockedBy.map((x) => [x.name, x.source, x.rule]), [['Web list', 'url', 'tracker.net'], ['Mine', 'custom', 'tracker.net']]);
  assert.deepEqual(e.allowedBy.map((x) => [x.name, x.rule]), [['Fine', 'ok.tracker.net']]);
  assert.deepEqual(r.explain('example.org').blockedBy, []);
  // the merged file: allowed name below a blocked zone gets a transparent zone of its own
  const built = r.build();
  assert.match(built.files['20-blocklist.conf'], /local-zone: "tracker\.net\." always_null/);
  assert.match(built.files['20-blocklist.conf'], /local-zone: "ok\.tracker\.net\." transparent/);
  assert.equal(built.block.blocked, 2);
  // paused: no blocklist file at all
  settings.save({ ...settings.value, blocking: { ...settings.value.blocking, pausedUntil: new Date(Date.now() + 600000).toISOString() } });
  assert.ok(!('20-blocklist.conf' in r.build().files));
});
