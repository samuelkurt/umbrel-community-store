'use strict';
// Keeps Unbound in line with the settings: writes data/unbound/*.conf, then reloads Unbound (cache kept) or, when the
// listening addresses changed, stops it so Docker starts it again (restart: unless-stopped). Unbound only opens its
// sockets at start and has already dropped root by then, so a reload cannot listen on a new address.
// If Unbound does not come back, the last config that worked is put back.
const fs = require('node:fs');
const dgram = require('node:dgram');
const net = require('node:net');
const path = require('node:path');
const { control, parseStatus } = require('./control');
const { serverConf, blocklistConf, blockingActive, bypassActive, TAG } = require('./confgen');
const blocklists = require('./blocklists');
const netinfo = require('./netinfo');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UNBOUND_UID = 101; // klutchell/unbound runs as unbound:unbound = 101:102
const UNBOUND_GID = 102;

class Resolver {
  constructor({ dataDir, socketPath, logFile, settings, detect = netinfo.detect, controlFn = control, timing = {}, dnsPort = 53 }) {
    this.dnsPort = dnsPort;
    this.dataDir = dataDir;
    this.confDir = path.join(dataDir, 'unbound');
    this.goodDir = path.join(dataDir, 'unbound-good');
    this.stateFile = path.join(dataDir, 'state.json');
    this.socketPath = socketPath;
    this.logFile = logFile;
    this.settings = settings;
    this.detect = detect;
    this.controlFn = controlFn;
    this.lists = new blocklists.ListStore(path.join(dataDir, 'blocklists'));
    this.timing = { poll: 500, upTimeout: 30000, restartTimeout: 60000, settle: 2500, ...timing };
    this.queue = Promise.resolve();
    this.blockCache = null; // { key, text, info }
    this.lastApply = null; // { at, ok, how, error }
  }

  control(cmd, opts) { return this.controlFn(this.socketPath, cmd, opts); }

  ensureDirs() {
    for (const d of [this.confDir, this.goodDir, path.dirname(this.logFile), path.dirname(this.socketPath), this.lists.dir]) fs.mkdirSync(d, { recursive: true });
    // Unbound writes its log after it has dropped root
    const logDir = path.dirname(this.logFile);
    try {
      if (!fs.existsSync(this.logFile)) fs.writeFileSync(this.logFile, '');
      fs.chownSync(logDir, UNBOUND_UID, UNBOUND_GID);
      fs.chownSync(this.logFile, UNBOUND_UID, UNBOUND_GID);
    } catch (e) {
      if (e.code !== 'EPERM') console.error(`log folder: ${e.message}`);
    }
  }

  readState() { try { return JSON.parse(fs.readFileSync(this.stateFile, 'utf8')); } catch { return {}; } }
  saveState(s) { fs.writeFileSync(this.stateFile, JSON.stringify(s, null, 2) + '\n'); }

  async status() {
    try {
      const st = parseStatus(await this.control('status', { timeout: 4000 }));
      return { ...st, running: true };
    } catch (e) {
      return { running: false, error: e.message, problem: await this.diagnose() };
    }
  }

  // Why is Unbound down? Unbound prints errors from before it opened its log file (bad config, ports it cannot open)
  // only to the container log, which the panel cannot read. So the ports are checked here directly, then the log file.
  async diagnose(listen = null) {
    const addrs = ['127.0.0.1', ...(listen || this.build().listen)];
    for (const ip of addrs) {
      const r = await this.probePort(ip);
      if (r === 'EADDRINUSE') {
        return { code: 'PORT_IN_USE', text: `Port ${this.dnsPort} on ${ip} is already used by another program on the Umbrel, for example Pi-hole or AdGuard Home. Only one DNS server can have it: uninstall or stop the other one.` };
      }
      if (r === 'EADDRNOTAVAIL' && ip !== '127.0.0.1' && !ip.includes(':')) {
        return { code: 'ADDRESS_GONE', text: `The Umbrel no longer has the address ${ip}. Choose the listening addresses again under Settings.` };
      }
    }
    const tail = this.logTail(16 * 1024).split('\n').slice(-40).join('\n');
    const fatal = [...tail.matchAll(/fatal error: (.*)/g)].pop();
    if (fatal) return { code: 'UNBOUND_ERROR', text: `Unbound stopped: ${fatal[1]}` };
    return null;
  }

  // Try to take port 53 on one address for a moment (UDP and TCP). Returns null when it is free, else the error code.
  probePort(ip) {
    const udp = new Promise((resolve) => {
      const s = dgram.createSocket(ip.includes(':') ? 'udp6' : 'udp4');
      s.once('error', (e) => { s.close(); resolve(e.code); });
      s.bind(this.dnsPort, ip, () => { s.close(); resolve(null); });
    });
    const tcp = () => new Promise((resolve) => {
      const s = net.createServer();
      s.once('error', (e) => resolve(e.code));
      s.listen(this.dnsPort, ip, () => s.close(() => resolve(null)));
    });
    return udp.then((r) => r || tcp()).catch((e) => e.code || 'ERROR');
  }

  logTail(bytes = 64 * 1024) {
    try {
      const fd = fs.openSync(this.logFile, 'r');
      try {
        const size = fs.fstatSync(fd).size;
        const len = Math.min(bytes, size);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, size - len);
        let text = buf.toString('utf8');
        if (len < size) text = text.slice(text.indexOf('\n') + 1);
        return text;
      } finally { fs.closeSync(fd); }
    } catch { return ''; }
  }

  // Unbound appends (O_APPEND), so truncating in place is safe; the old part goes to unbound.log.1.
  rotateLog(maxBytes = 8 * 1024 * 1024) {
    try {
      if (fs.statSync(this.logFile).size < maxBytes) return false;
      fs.copyFileSync(this.logFile, `${this.logFile}.1`);
      fs.truncateSync(this.logFile, 0);
      return true;
    } catch { return false; }
  }

  // --- blocklists ---------------------------------------------------------------------------------------------

  // Your own lists keep the text as you wrote it (comments too) in data/custom/<id>.txt
  customFile(id) { return path.join(this.dataDir, 'custom', `${id}.txt`); }
  readCustom(id) { try { return fs.readFileSync(this.customFile(id), 'utf8'); } catch { return ''; } }
  writeCustom(id, text) {
    fs.mkdirSync(path.dirname(this.customFile(id)), { recursive: true });
    fs.writeFileSync(`${this.customFile(id)}.tmp`, text);
    fs.renameSync(`${this.customFile(id)}.tmp`, this.customFile(id));
  }
  removeCustom(id) { fs.rmSync(this.customFile(id), { force: true }); }
  customDomains(id) { return blocklists.parse(this.readCustom(id)).domains; }

  // Every enabled source with its domains: [{ id, name, kind, source: 'url'|'custom', domains }]
  sources(s, { kind = null } = {}) {
    const out = [];
    let missing = 0;
    for (const l of s.blocking.lists) {
      if (!l.enabled || (kind && l.kind !== kind)) continue;
      const d = this.lists.read(l.id);
      if (d) out.push({ id: l.id, name: l.name, kind: l.kind, source: 'url', domains: d }); else missing++;
    }
    for (const c of s.blocking.custom) {
      if (!c.enabled || (kind && c.kind !== kind)) continue;
      out.push({ id: c.id, name: c.name, kind: c.kind, source: 'custom', domains: this.customDomains(c.id) });
    }
    return { sources: out, missing };
  }

  blockKey(s) {
    const lists = s.blocking.lists.filter((l) => l.enabled).map((l) => `${l.id}:${l.kind}@${l.updatedAt}`);
    const custom = s.blocking.custom.filter((c) => c.enabled).map((c) => `${c.id}:${c.kind}@${c.updatedAt}`);
    const reverse = s.forwardZones.map((z) => z.domain);
    return JSON.stringify([lists, custom, s.blocking.answer, bypassActive(s), reverse]);
  }

  blockText(s) {
    const key = this.blockKey(s);
    if (this.blockCache && this.blockCache.key === key) return this.blockCache;
    const { sources, missing } = this.sources(s);
    const exclude = s.forwardZones.map((z) => z.domain);
    const c = blocklists.compile(sources.filter((x) => x.kind === 'block').map((x) => x.domains), sources.filter((x) => x.kind === 'allow').map((x) => x.domains), exclude);
    let domains = c.domains;
    let truncated = 0;
    if (domains.length > blocklists.MAX_DOMAINS) { truncated = domains.length - blocklists.MAX_DOMAINS; domains = domains.slice(0, blocklists.MAX_DOMAINS); }
    const text = blocklistConf(domains, c.allowZones, s.blocking.answer, { tag: bypassActive(s) ? TAG : null });
    this.blockCache = { key, text, info: { blocked: domains.length, total: c.total, allowed: c.allowed, dropped: c.dropped, truncated, missing } };
    return this.blockCache;
  }

  // Why is a name blocked (or not)? Looks at the name and each parent in every enabled list.
  explain(name) {
    const s = this.settings.value;
    const cands = [];
    for (let d = name; d.includes('.'); d = d.slice(d.indexOf('.') + 1)) cands.push(d);
    const hits = (domains) => {
      const set = domains instanceof Set ? domains : new Set(domains);
      return cands.find((c) => set.has(c)) || null;
    };
    const out = { blockedBy: [], allowedBy: [] };
    for (const src of this.sources(s).sources) {
      const rule = hits(src.domains);
      if (rule) (src.kind === 'allow' ? out.allowedBy : out.blockedBy).push({ id: src.id, name: src.name, source: src.source, rule });
    }
    out.active = blockingActive(s);
    out.bypass = s.blocking.bypass;
    return out;
  }

  // --- config files -------------------------------------------------------------------------------------------

  build() {
    const s = this.settings.value;
    const addrs = this.detect();
    const srv = serverConf(s, addrs);
    const files = { '10-server.conf': srv.text };
    let block = null;
    if (s.blocking.enabled) block = this.blockText(s);
    if (blockingActive(s)) files['20-blocklist.conf'] = block.text;
    return { files, restartKey: srv.restartKey, listen: srv.listen, ipv6: srv.ipv6, block: block && block.info, addrs };
  }

  readConfDir(dir) {
    const out = {};
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return out; }
    for (const n of names) if (n.endsWith('.conf')) out[n] = fs.readFileSync(path.join(dir, n), 'utf8');
    return out;
  }

  writeConfDir(dir, files) {
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, text] of Object.entries(files)) {
      const tmp = path.join(dir, `${name}.tmp`); // does not match the *.conf include
      fs.writeFileSync(tmp, text, { mode: 0o644 });
      fs.renameSync(tmp, path.join(dir, name));
    }
    for (const n of Object.keys(this.readConfDir(dir))) if (!(n in files)) fs.rmSync(path.join(dir, n), { force: true });
  }

  static same(a, b) {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k]);
  }

  // --- applying -----------------------------------------------------------------------------------------------

  // Serialised: one apply at a time.
  apply(opts = {}) {
    const run = this.queue.then(() => this._apply(opts));
    this.queue = run.catch(() => {});
    return run;
  }

  async _apply({ force = false } = {}) {
    const built = this.build();
    const current = this.readConfDir(this.confDir);
    const state = this.readState();
    const needRestart = state.restartKey !== built.restartKey;
    if (!force && !needRestart && Resolver.same(current, built.files)) return { changed: false, ...this.summary(built) };

    this.writeConfDir(this.confDir, built.files);
    const writtenAt = Date.now();
    const extraSettle = Math.ceil((built.block ? built.block.blocked : 0) / 100000) * 1000;
    const res = await this.activate({ needRestart, writtenAt, extraSettle });
    if (res.ok) {
      this.writeConfDir(this.goodDir, built.files);
      this.saveState({ restartKey: built.restartKey, appliedAt: new Date().toISOString() });
      this.lastApply = { at: new Date().toISOString(), ok: true, how: res.how };
      return { changed: true, how: res.how, ...this.summary(built) };
    }

    // Unbound did not come back. Put the last working files back, if there are any and they differ.
    const problem = await this.diagnose(built.listen);
    const good = this.readConfDir(this.goodDir);
    let restored = false;
    if (Object.keys(good).length && !Resolver.same(good, built.files)) {
      this.writeConfDir(this.confDir, good);
      restored = !!(await this.waitUp(this.timing.restartTimeout));
    }
    const why = problem ? problem.text : 'Unbound did not answer after the change.';
    const err = new Error(restored ? `${why} The previous settings are active again.` : why);
    err.status = 500;
    err.restored = restored;
    err.problem = problem;
    this.lastApply = { at: new Date().toISOString(), ok: false, error: err.message };
    throw err;
  }

  summary(built) { return { listen: built.listen, ipv6: built.ipv6, block: built.block }; }

  async activate({ needRestart, writtenAt, extraSettle = 0 }) {
    let st = await this.waitUp(this.timing.upTimeout);
    if (!st) return { ok: false };
    // Unbound reports whole seconds, so this is the latest moment it can have started. Only when even that is clearly
    // after the files were written is it certain that it read them; otherwise restart or reload to be sure.
    const startedAtLatest = Date.now() - st.uptime * 1000;
    if (startedAtLatest - 1000 > writtenAt) return { ok: true, how: 'started' };
    if (needRestart) return { ok: !!(await this.restartAndWait()), how: 'restarted' };
    try {
      await this.control('reload_keep_cache');
    } catch (e) {
      if (e.code !== 'UNBOUND') throw e;
      await this.control('reload'); // cache sizes changed: Unbound refuses to keep the cache
    }
    await sleep(this.timing.settle + extraSettle);
    st = await this.waitUp(this.timing.upTimeout);
    if (st) { await sleep(this.timing.poll * 2); st = await this.waitUp(this.timing.upTimeout); }
    return { ok: !!st, how: 'reloaded' };
  }

  // stop, see it gone, wait for Docker to start it again
  async restartAndWait() {
    await this.control('stop').catch(() => {});
    const goneBy = Date.now() + 15000;
    while (Date.now() < goneBy) {
      try { await this.control('status', { timeout: 1000 }); await sleep(50); } catch { break; }
    }
    return this.waitUp(this.timing.restartTimeout);
  }

  async waitUp(timeout) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      try {
        const st = parseStatus(await this.control('status', { timeout: 3000 }));
        if (st.running) return st;
      } catch { /* not up yet */ }
      await sleep(this.timing.poll);
    }
    return null;
  }

  async restart() {
    const st = await this.restartAndWait();
    if (!st) { const p = await this.diagnose(); const e = new Error(p ? p.text : 'Unbound did not come back after the restart.'); e.status = 500; throw e; }
    return st;
  }

  async flushCache() {
    // flush_zone . removes everything below the root; flush_infra and flush_requestlist clear the rest
    await this.control('flush_zone .');
    await this.control('flush_bogus').catch(() => {});
    await this.control('flush_negative').catch(() => {});
    await this.control('flush_infra all').catch(() => {});
  }
}

module.exports = { Resolver, UNBOUND_UID, UNBOUND_GID };
