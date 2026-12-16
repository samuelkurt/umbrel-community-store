#!/usr/bin/env node
'use strict';
// Home Resolver ships its panel code the same way as Blockhaus Solo: umbrelOS copies only docker-compose.yml, hooks/ and
// umbrel-app.yml when an app is updated (never src/), so the code travels as hooks/resolver-src.tar.gz and the container
// unpacks it into a tmpfs /app at every start. Run this after every change in samuelkurt-resolver/src:
//   node scripts/pack-resolver.js
// src/test/pack.test.js fails when the archive is out of date. The tar is written here (plain ustar, sorted, fixed time
// and owner), so it is the same on macOS and Linux and needs no GNU tar.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const root = path.join(__dirname, '..');
const app = path.join(root, 'samuelkurt-resolver');
const from = path.join(app, 'src');
const EXCLUDE = new Set(['test', 'node_modules', 'data-dev', '.DS_Store']);
const NAME = 'resolver-src.tar.gz';
const MTIME = Date.UTC(2026, 0, 1) / 1000;

function walk(dir, rel = '') {
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (EXCLUDE.has(name)) continue;
    const full = path.join(dir, name);
    const r = rel ? `${rel}/${name}` : name;
    const st = fs.statSync(full);
    if (st.isDirectory()) out.push({ path: `${r}/`, dir: true }, ...walk(full, r));
    else if (st.isFile()) out.push({ path: r, data: fs.readFileSync(full) });
  }
  return out;
}

function header(name, size, dir) {
  const h = Buffer.alloc(512);
  let prefix = '';
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf('/', name.length - 2);
    prefix = name.slice(0, cut);
    name = name.slice(cut + 1);
    if (Buffer.byteLength(name) > 100 || Buffer.byteLength(prefix) > 155) throw new Error(`path too long for ustar: ${prefix}/${name}`);
  }
  const put = (str, off, len) => h.write(str, off, len, 'utf8');
  const oct = (n, len) => n.toString(8).padStart(len - 1, '0') + '\0';
  put(name, 0, 100);
  put(oct(dir ? 0o755 : 0o644, 8), 100, 8);
  put(oct(0, 8), 108, 8);
  put(oct(0, 8), 116, 8);
  put(oct(size, 12), 124, 12);
  put(oct(MTIME, 12), 136, 12);
  put('        ', 148, 8); // checksum placeholder
  put(dir ? '5' : '0', 156, 1);
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  put('root', 265, 32);
  put('root', 297, 32);
  put(prefix, 345, 155);
  let sum = 0;
  for (const b of h) sum += b;
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return h;
}

function tar() {
  const parts = [];
  for (const e of walk(from)) {
    const name = `./${e.path}`;
    if (e.dir) { parts.push(header(name, 0, true)); continue; }
    parts.push(header(name, e.data.length, false), e.data);
    const pad = (512 - (e.data.length % 512)) % 512;
    if (pad) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

function pack() { return zlib.gzipSync(tar(), { level: 9 }); }

if (require.main === module) {
  const gz = pack();
  fs.mkdirSync(path.join(app, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(app, 'hooks', NAME), gz);
  fs.copyFileSync(path.join(from, 'public', 'icon.svg'), path.join(app, 'icon.svg'));
  console.log(`packed ${path.relative(root, from)} -> ${path.relative(root, path.join(app, 'hooks', NAME))} (${(gz.length / 1024).toFixed(0)} KB)`);
}

module.exports = { pack, tar, NAME };
