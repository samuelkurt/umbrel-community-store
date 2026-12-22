'use strict';
// The Umbrel packaging: compose file, manifest, base config and the code archive have to agree with each other.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { VERSION } = require('../lib/version');

const app = path.join(__dirname, '..', '..');
const root = path.join(app, '..');
const read = (p) => fs.readFileSync(path.join(app, p), 'utf8');
const compose = read('docker-compose.yml');
const manifest = read('umbrel-app.yml');
const base = read('hooks/unbound.conf');
// the block of one service (until the next key at the same indent)
const service = (name) => { const m = new RegExp(`^  ${name}:\\n((?:    .*\\n|\\s*\\n)*)`, 'm').exec(compose); assert.ok(m, `service ${name}`); return m[1]; };

test('the panel is set up like the other apps in the store: works on umbrelOS 1 and 2', () => {
  const proxy = service('app_proxy'); const web = service('web');
  assert.match(proxy, /APP_HOST: samuelkurt-resolver_web_1/);
  assert.equal(/APP_PORT: (\d+)/.exec(proxy)[1], /\n\s+PORT: (\d+)/.exec(web)[1]);
  assert.ok(!/network_mode/.test(web), 'an ordinary container: on umbrelOS 1 the login proxy cannot reach 127.0.0.1 of the host');
  assert.match(web, /HOST: 0\.0\.0\.0/);
  assert.match(proxy, /PROXY_AUTH_WHITELIST: "\/api\/v1\/\*"/);
  assert.ok(!/^\s+ports:/m.test(compose));
});

test('engine, Unbound and DHCP sit in the home network and agree on paths and ports', () => {
  const dns = service('dns'); const unbound = service('unbound'); const dhcp = service('dhcp');
  for (const s of [dns, unbound, dhcp]) { assert.match(s, /network_mode: host/); assert.match(s, /restart: unless-stopped/); }
  for (const [s, f] of [[service('web'), 'server.js'], [dns, 'engine.js']]) { assert.ok(s.includes(`tar -xzf /hooks/resolver-src.tar.gz -C /app && exec node /app/${f}`)); assert.ok(fs.existsSync(path.join(app, 'src', f))); assert.match(s, /\$\{APP_DATA_DIR\}\/data:\/data/); }
  const engine = read('src/engine.js');
  assert.ok(engine.includes(`UNBOUND_PORT || ${/^\s+port: (\d+)$/m.exec(base)[1]}`), 'Unbound listens where the engine asks');
  assert.match(base, /^\s+interface: 127\.0\.0\.1$/m);
  assert.equal((base.match(/^\s+interface:/gm) || []).length, 1, 'Unbound is reachable from this machine only');
  assert.match(base, /discard-timeout: 0/);
  assert.match(base, /^include-toplevel: "\/config\/\*\.conf"$/m);
  assert.match(unbound, /\/data\/unbound:\/config:ro/);
  assert.match(base, /control-interface: "\/run\/unbound\/control\.sock"/);
  assert.match(unbound, /\/data\/run:\/run\/unbound/);
  assert.match(dhcp, /entrypoint: \["\/bin\/sh", "\/hooks\/dhcp\.sh"\]/);
  assert.match(dhcp, /\/data\/dhcp:\/dhcp/);
  assert.match(read('hooks/dhcp.sh'), /CONF=\/dhcp\/dnsmasq\.conf/);
  for (const image of compose.match(/image: .*/g)) assert.match(image, /@sha256:[a-f0-9]{64}$/, image);
});

test('manifest: id, port, version and icon', () => {
  assert.match(manifest, /^id: samuelkurt-resolver$/m);
  const port = Number(/^port: (\d+)$/m.exec(manifest)[1]);
  for (const dir of fs.readdirSync(root)) {
    const f = path.join(root, dir, 'umbrel-app.yml');
    if (dir !== 'samuelkurt-resolver' && fs.existsSync(f)) assert.notEqual(Number(/^port: (\d+)$/m.exec(fs.readFileSync(f, 'utf8'))[1]), port, dir);
  }
  assert.equal(/^version: "([\d.]+)"$/m.exec(manifest)[1], VERSION);
  assert.match(manifest, new RegExp(`${VERSION.replace(/\./g, '\\.')}:`), 'release notes for this version');
  assert.equal(read('icon.svg'), read('src/public/icon.svg'));
});

test('every script the page loads exists, and none is forgotten', () => {
  const html = read('src/public/index.html');
  const used = [...html.matchAll(/src="([\w-]+\.js)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(used, fs.readdirSync(path.join(app, 'src/public')).filter((f) => f.endsWith('.js')).sort());
  for (const f of used) assert.ok(!/ style="/.test(read(`src/public/${f}`)), `${f}: the security policy forbids style attributes`);
});

test('hooks/resolver-src.tar.gz is up to date (run node scripts/pack-resolver.js)', () => {
  const { tar } = require(path.join(root, 'scripts', 'pack-resolver.js'));
  assert.ok(zlib.gunzipSync(fs.readFileSync(path.join(app, 'hooks', 'resolver-src.tar.gz'))).equals(tar()), 'the archive differs from src/');
});
