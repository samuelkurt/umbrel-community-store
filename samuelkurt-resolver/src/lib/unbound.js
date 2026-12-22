'use strict';
// Unbound sits behind the engine on 127.0.0.1 and does the recursion, DNSSEC and a large cache. This writes the part of
// its config that depends on the settings and makes it load it.
const fs = require('node:fs');
const path = require('node:path');
const { control, parseStatus, parseStats } = require('./control');
const { writeFile } = require('./lists');

const CACHE = { small: ['16m', '32m'], medium: ['64m', '128m'], large: ['128m', '256m'] };
// Answers from the internet that point into these networks are dropped (DNS rebinding protection).
const REBIND_NETS = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10', 'fd00::/8', 'fe80::/10', '::ffff:0:0/96'];

function config(settings, { ipv6, forwardPort }) {
  const o = ['# Written by Home Resolver. Do not edit: the app replaces this file.', 'server:'];
  const add = (l) => o.push(`    ${l}`);
  const [msg, rrset] = CACHE[settings.cache.size];
  add(`do-ip6: ${ipv6 ? 'yes' : 'no'}`);
  add(`msg-cache-size: ${msg}`);
  add(`rrset-cache-size: ${rrset}`);
  add(`prefetch: ${settings.cache.prefetch ? 'yes' : 'no'}`);
  add(`prefetch-key: ${settings.cache.prefetch ? 'yes' : 'no'}`);
  // "permissive": answers that fail the check are passed on instead of refused
  add(`val-permissive-mode: ${settings.upstream.mode === 'forward' && !settings.upstream.dnssec ? 'yes' : 'no'}`);
  if (settings.rebindProtection) {
    for (const n of REBIND_NETS) add(`private-address: ${n}`);
    for (const d of settings.rebindExceptions) add(`private-domain: "${d}."`);
  }
  if (settings.upstream.mode === 'forward') {
    // Unbound would give up after 0.4 s and ask again; the engine needs a moment when a server is down or far away
    o.splice(2, 0, '    infra-cache-min-rtt: 3000');
    o.push('', '# Everything goes to your DNS servers, through the engine (it speaks HTTPS and TLS to them)', 'forward-zone:', '    name: "."', `    forward-addr: 127.0.0.1@${forwardPort}`);
  }
  return `${o.join('\n')}\n`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Unbound {
  constructor({ confDir, socket, controlFn = control }) { this.file = path.join(confDir, '10-server.conf'); this.confDir = confDir; this.socket = socket; this.controlFn = controlFn; this.queue = Promise.resolve(); }
  ask(cmd, opts) { return this.controlFn(this.socket, cmd, opts); }

  async status() {
    try { return { ...parseStatus(await this.ask('status', { timeout: 3000 })), running: true }; } catch (e) { return { running: false, error: e.message }; }
  }
  async stats() { try { return parseStats(await this.ask('stats_noreset', { timeout: 4000 })); } catch { return null; } }

  // -> 'unchanged' | 'loaded' | 'waiting' (Unbound is not up; it reads the file when it starts)
  apply(text) { this.queue = this.queue.catch(() => {}).then(() => this.write(text)); return this.queue; }
  async write(text) {
    let old = null;
    try { old = fs.readFileSync(this.file, 'utf8'); } catch { /* first start */ }
    // files of versions before 0.3 (their blocklists live in the engine now)
    let stale = false;
    try { for (const n of fs.readdirSync(this.confDir)) if (n.endsWith('.conf') && n !== '10-server.conf') { fs.rmSync(path.join(this.confDir, n)); stale = true; } } catch { /* no folder yet */ }
    if (old === text && !stale) return 'unchanged';
    writeFile(this.file, text);
    try {
      try { await this.ask('reload_keep_cache'); } catch (e) { if (e.code !== 'UNBOUND') throw e; await this.ask('reload'); }
    } catch { return 'waiting'; }
    for (let i = 0; i < 40; i++) { await sleep(100); if ((await this.status()).running) return 'loaded'; }
    return 'waiting';
  }
  async flush() { for (const c of ['flush_zone .', 'flush_bogus', 'flush_negative', 'flush_infra all']) await this.ask(c).catch(() => {}); }
}

module.exports = { Unbound, config, REBIND_NETS };
