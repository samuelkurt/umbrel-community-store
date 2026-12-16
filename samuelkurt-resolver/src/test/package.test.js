'use strict';
// The Umbrel packaging: compose file, manifest, base config and the code archive have to agree with each other.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const app = path.join(__dirname, '..', '..');
const root = path.join(app, '..');
const read = (p) => fs.readFileSync(path.join(app, p), 'utf8');
const compose = read('docker-compose.yml');
const manifest = read('umbrel-app.yml');
const base = read('hooks/unbound.conf');

// the block of one service (until the next service at the same indent)
const service = (name) => { const m = new RegExp(`^  ${name}:\\n((?:    .*\\n|\\s*\\n)*)`, 'm').exec(compose); assert.ok(m, `service ${name}`); return m[1]; };

test('compose: both containers in host networking, the panel bound to loopback and proxied there', () => {
  const dns = service('dns');
  const web = service('web');
  const proxy = service('app_proxy');
  assert.match(dns, /network_mode: host/);
  assert.match(web, /network_mode: host/);
  assert.match(dns, /image: klutchell\/unbound:[\d.]+@sha256:[a-f0-9]{64}/, 'Unbound image pinned by digest');
  assert.match(dns, /restart: unless-stopped/, 'the panel restarts Unbound with "stop"; Docker must start it again after that clean exit');
  assert.match(proxy, /APP_HOST: 127\.0\.0\.1/);
  const appPort = Number(/APP_PORT: (\d+)/.exec(proxy)[1]);
  assert.equal(Number(/PORT: (\d+)/.exec(web.replace(/APP_PORT.*/g, ''))[1]), appPort, 'panel listens where the gateway connects');
  assert.match(web, /HOST: 127\.0\.0\.1/);
  assert.match(web, /tar -xzf \/hooks\/resolver-src\.tar\.gz -C \/app && exec node \/app\/server\.js/);
  assert.ok(!/^\s+ports:/m.test(compose), 'host networking: no published ports');
});

test('compose, base config and panel agree on paths', () => {
  const dns = service('dns');
  const web = service('web');
  assert.match(dns, /\$\{APP_DATA_DIR\}\/data\/unbound:\/config:ro/);
  assert.match(base, /^include-toplevel: "\/config\/\*\.conf"$/m);
  assert.match(dns, /\$\{APP_DATA_DIR\}\/data\/run:\/run\/unbound/);
  assert.match(base, /control-interface: "\/run\/unbound\/control\.sock"/);
  assert.match(web, /CONTROL_SOCKET: \/data\/run\/control\.sock/);
  assert.match(dns, /\$\{APP_DATA_DIR\}\/data\/log:\/var\/log\/unbound/);
  assert.match(base, /logfile: "\/var\/log\/unbound\/unbound\.log"/);
  assert.match(web, /UNBOUND_LOG: \/data\/log\/unbound\.log/);
  assert.match(web, /\$\{APP_DATA_DIR\}\/data:\/data/);
  assert.match(dns, /command: \["-d", "-c", "\/hooks\/unbound\.conf"\]/);
  assert.match(base, /^\s+interface: 127\.0\.0\.1$/m);
  assert.ok(!/interface: 0\.0\.0\.0/.test(base));
  assert.match(base, /control-use-cert: no/);
});

test('manifest: id, port and icon fit the store', () => {
  assert.match(manifest, /^id: samuelkurt-resolver$/m);
  const port = Number(/^port: (\d+)$/m.exec(manifest)[1]);
  const appPort = Number(/APP_PORT: (\d+)/.exec(compose)[1]);
  assert.notEqual(port, appPort, 'umbreld listens on the manifest port itself; the panel needs another one');
  for (const dir of fs.readdirSync(root)) {
    const f = path.join(root, dir, 'umbrel-app.yml');
    if (dir === 'samuelkurt-resolver' || !fs.existsSync(f)) continue;
    const other = Number(/^port: (\d+)$/m.exec(fs.readFileSync(f, 'utf8'))[1]);
    assert.notEqual(other, port, `${dir} uses port ${port} too`);
    assert.notEqual(other, appPort, `${dir} uses port ${appPort}`);
  }
  assert.match(manifest, /icon: https:\/\/raw\.githubusercontent\.com\/samuelkurt\/umbrel-community-store\/main\/samuelkurt-resolver\/icon\.svg/);
  assert.equal(read('icon.svg'), read('src/public/icon.svg'));
  const version = /^version: "([\d.]+)"$/m.exec(manifest)[1];
  assert.match(read('src/server.js'), new RegExp(`const VERSION = '${version.replace(/\./g, '\\.')}'`), 'panel and manifest have the same version');
});

test('hooks/resolver-src.tar.gz is up to date (run node scripts/pack-resolver.js)', () => {
  const { tar } = require(path.join(root, 'scripts', 'pack-resolver.js'));
  const shipped = zlib.gunzipSync(fs.readFileSync(path.join(app, 'hooks', 'resolver-src.tar.gz')));
  assert.ok(shipped.equals(tar()), 'the archive differs from src/: run node scripts/pack-resolver.js');
});
