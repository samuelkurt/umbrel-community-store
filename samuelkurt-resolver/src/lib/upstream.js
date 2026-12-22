'use strict';
// Asking other DNS servers: plain (UDP, TCP when the answer is large), DNS over TLS, DNS over HTTPS.
const dgram = require('node:dgram');
const net = require('node:net');
const tls = require('node:tls');
const http2 = require('node:http2');
const https = require('node:https');
const dns = require('node:dns/promises');
const crypto = require('node:crypto');
const { parseUpstream } = require('./validate');
const wire = require('./wire');

const BOOTSTRAP = ['1.1.1.1', '9.9.9.9', '8.8.8.8'];
const err = (m, code) => Object.assign(new Error(m), { code });
const withId = (buf, id) => { const b = Buffer.from(buf); b.writeUInt16BE(id, 0); return b; };
// the answer belongs to the question: same ID, same name and type
const matches = (ans, asked) => ans.length >= 12 && (ans[2] & 0x80) !== 0 && ans.readUInt16BE(0) === asked.readUInt16BE(0) && sameQuestion(ans, asked);
function sameQuestion(a, b) {
  if (a.readUInt16BE(4) === 0) return (a[3] & 15) !== 0; // an error without the question
  try { const x = wire.readName(a, 12); const y = wire.readName(b, 12); return x.name === y.name && a.readUInt16BE(x.next) === b.readUInt16BE(y.next); } catch { return false; }
}

// One question, one fresh socket: a random port and ID make forged answers hard.
function askUdp(ip, port, query, timeout) {
  return new Promise((resolve, reject) => {
    const q = withId(query, crypto.randomInt(65536));
    const sock = dgram.createSocket(net.isIPv6(ip) ? 'udp6' : 'udp4');
    let again;
    const done = (e, v) => { clearTimeout(timer); clearTimeout(again); try { sock.close(); } catch { /* closed */ } if (e) reject(e); else resolve(v); };
    const timer = setTimeout(() => done(err('no answer in time', 'ETIMEOUT')), timeout);
    sock.on('error', (e) => done(e));
    sock.on('message', (m) => { if (matches(m, q)) done(null, m); });
    sock.connect(port, ip, () => { sock.send(q); again = setTimeout(() => { try { sock.send(q); } catch { /* closed */ } }, Math.min(1000, timeout / 2)); });
  });
}

// Length-prefixed messages over a stream (TCP, TLS). Several questions share the connection.
class Stream {
  constructor(open) { this.open = open; this.sock = null; this.pending = new Map(); this.idle = null; }

  async connect() {
    if (this.sock && !this.sock.destroyed && this.sock.writable) return this.sock;
    if (!this.opening) {
      this.opening = this.open().then((sock) => {
        this.sock = sock;
        let buf = Buffer.alloc(0);
        sock.setNoDelay(true);
        sock.on('data', (c) => {
          buf = buf.length ? Buffer.concat([buf, c]) : c;
          while (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) {
            const len = buf.readUInt16BE(0);
            const m = buf.subarray(2, 2 + len);
            buf = buf.subarray(2 + len);
            const p = len >= 12 && this.pending.get(m.readUInt16BE(0));
            if (p && matches(m, p.query)) p.done(null, Buffer.from(m));
          }
        });
        const gone = (e) => { if (this.sock === sock) this.sock = null; for (const p of [...this.pending.values()]) if (p.sock === sock) p.done(e instanceof Error ? e : err('connection closed', 'ECLOSED')); };
        sock.on('error', gone);
        sock.on('close', gone);
        return sock;
      }).finally(() => { this.opening = null; });
    }
    return this.opening;
  }

  async ask(query, timeout, retry = true) {
    const reused = !!(this.sock && !this.sock.destroyed);
    try { return await this.once(query, timeout); } catch (e) {
      // servers close idle connections whenever they like; that is no failure
      if (reused && retry && e.code !== 'ETIMEOUT') return this.once(query, timeout);
      throw e;
    }
  }

  async once(query, timeout) {
    const sock = await this.connect();
    let id;
    do id = crypto.randomInt(65536); while (this.pending.has(id));
    const q = withId(query, id);
    const len = Buffer.alloc(2);
    len.writeUInt16BE(q.length);
    return new Promise((resolve, reject) => {
      const done = (e, v) => { clearTimeout(timer); this.pending.delete(id); this.rest(); if (e) reject(e); else resolve(v); };
      const timer = setTimeout(() => { done(err('no answer in time', 'ETIMEOUT')); sock.destroy(); }, timeout);
      this.pending.set(id, { query: q, done, sock });
      sock.write(Buffer.concat([len, q]));
    });
  }

  rest() {
    clearTimeout(this.idle);
    if (!this.pending.size) { this.idle = setTimeout(() => this.close(), 20000); this.idle.unref(); }
  }
  close() { clearTimeout(this.idle); if (this.sock) this.sock.destroy(); this.sock = null; }
}

function openTls(ip, port, host, alpn, timeout = 4000) {
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host: ip, port, ALPNProtocols: alpn, ...(net.isIP(host) ? {} : { servername: host }), checkServerIdentity: (h, cert) => tls.checkServerIdentity(host, cert) });
    const timer = setTimeout(() => { sock.destroy(); reject(err('connection timed out', 'ETIMEOUT')); }, timeout);
    sock.once('secureConnect', () => { clearTimeout(timer); sock.removeAllListeners('error'); sock.on('error', () => {}); resolve(sock); });
    sock.once('error', (e) => { clearTimeout(timer); reject(e); });
  });
}
function openTcp(ip, port, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: ip, port });
    const timer = setTimeout(() => { sock.destroy(); reject(err('connection timed out', 'ETIMEOUT')); }, timeout);
    sock.once('connect', () => { clearTimeout(timer); sock.removeAllListeners('error'); sock.on('error', () => {}); resolve(sock); });
    sock.once('error', (e) => { clearTimeout(timer); reject(e); });
  });
}
async function askTcp(ip, port, query, timeout) {
  const s = new Stream(() => openTcp(ip, port, timeout));
  try { return await s.ask(query, timeout, false); } finally { s.close(); }
}

// Address of an encrypted server given by name. Cannot go through our own resolver: that one may need this server first.
const addresses = new Map();
async function bootstrap(host) {
  const hit = addresses.get(host);
  if (hit && hit.until > Date.now()) return hit.ip;
  const q = wire.buildQuery(host, 'A');
  const one = async (ip) => { const a = wire.inspect(await askUdp(ip, 53, q, 2500)).addresses[0]; if (!a) throw err(`${host} has no address`); return a; };
  try {
    const ip = await Promise.any([...BOOTSTRAP.map(one), dns.lookup(host, { family: 4 }).then((r) => r.address)]);
    addresses.set(host, { ip, until: Date.now() + 3600e3 });
    return ip;
  } catch {
    if (hit) return hit.ip; // an old address is better than none
    throw err(`the address of ${host} could not be found`, 'EBOOTSTRAP');
  }
}

// Many questions over one socket; for Unbound on the same machine.
class Channel {
  constructor(ip, port) { this.ip = ip; this.port = port; this.pending = new Map(); this.id = crypto.randomInt(65536); this.sock = null; }
  open() {
    if (this.sock) return this.sock;
    const s = dgram.createSocket({ type: 'udp4', recvBufferSize: 1 << 20 });
    s.on('message', (m) => { const p = m.length >= 12 && this.pending.get(m.readUInt16BE(0)); if (p && matches(m, p.query)) p.done(null, m); });
    s.on('error', (e) => { if (this.sock === s) this.sock = null; try { s.close(); } catch { /* closed */ } for (const p of [...this.pending.values()]) p.done(e); });
    s.connect(this.port, this.ip);
    this.sock = s;
    return s;
  }
  ask(query, timeout = 8000) {
    return new Promise((resolve, reject) => {
      if (this.pending.size > 30000) { reject(err('too many open lookups')); return; }
      do this.id = (this.id + 1) & 0xffff; while (this.pending.has(this.id));
      const id = this.id;
      const q = withId(query, id);
      const send = () => { const s = this.open(); const go = () => { try { s.send(q); } catch { /* reported by "error" */ } }; let up = false; try { s.remoteAddress(); up = true; } catch { /* still connecting */ } if (up) go(); else s.once('connect', go); };
      const again = setTimeout(send, 2500);
      const timer = setTimeout(() => done(err('no answer in time', 'ETIMEOUT')), timeout);
      const done = (e, v) => { clearTimeout(timer); clearTimeout(again); this.pending.delete(id); if (e) reject(e); else if (v[2] & 0x02) askTcp(this.ip, this.port, query, timeout).then(resolve, reject); else resolve(Buffer.from(v)); };
      this.pending.set(id, { query: q, done });
      send();
    });
  }
  close() { if (this.sock) this.sock.close(); this.sock = null; }
}

class Upstream {
  constructor(address, name) {
    this.spec = typeof address === 'string' ? parseUpstream(address) : address;
    if (!this.spec) throw err(`not a DNS server: ${address}`);
    this.name = name || this.spec.text;
    this.asked = 0; this.failed = 0; this.avg = null; this.downUntil = 0; this.lastError = null; this.streak = 0;
    if (this.spec.proto === 'tls') this.stream = new Stream(async () => openTls(await this.ip(), this.spec.port, this.spec.host, ['dot']));
  }
  ip() { return this.spec.ip || bootstrap(this.spec.host); }

  async ask(query, timeout = 4000) {
    const t = performance.now();
    this.asked++;
    try {
      const a = this.spec.proto === 'dns' ? await this.plain(query, timeout) : this.spec.proto === 'tls' ? await this.stream.ask(query, timeout) : await this.doh(query, timeout);
      const ms = performance.now() - t;
      this.avg = this.avg === null ? ms : this.avg * 0.8 + ms * 0.2;
      this.streak = 0; this.downUntil = 0; this.lastError = null;
      return a;
    } catch (e) {
      this.failed++;
      this.lastError = e.message;
      if (++this.streak >= 2) this.downUntil = Date.now() + Math.min(300, 15 * 2 ** (this.streak - 2)) * 1000;
      throw e;
    }
  }

  async plain(query, timeout) {
    const { ip, port } = this.spec;
    const a = await askUdp(ip, port, query, timeout);
    return a[2] & 0x02 ? askTcp(ip, port, query, timeout) : a;
  }

  async doh(query, timeout) {
    const q = withId(query, 0); // always the same ID, as RFC 8484 suggests
    const reused = !!this.h2;
    let a;
    try { a = await this.dohOnce(q, timeout); } catch (e) {
      if (!reused || e.code === 'ETIMEOUT' || e.code === 'EHTTP') throw e;
      a = await this.dohOnce(q, timeout); // the old connection was gone
    }
    if (!matches(a, q)) throw err('the answer does not match the question');
    return Buffer.from(a);
  }

  async dohOnce(q, timeout) {
    const { host, port, path } = this.spec;
    const headers = { 'content-type': 'application/dns-message', accept: 'application/dns-message', 'content-length': q.length };
    if (!this.h1 && !(this.h2 && !this.h2.closed && !this.h2.destroyed)) {
      if (!this.opening) this.opening = (async () => {
        const sock = await openTls(await this.ip(), port, host, ['h2', 'http/1.1'], timeout);
        if (sock.alpnProtocol !== 'h2') { this.h1 = true; sock.destroy(); return; }
        const s = http2.connect(`https://${host}:${port}`, { createConnection: () => sock });
        const gone = () => { if (this.h2 === s) this.h2 = null; };
        s.on('error', gone); s.on('close', gone); s.on('goaway', gone);
        s.setTimeout(30000, () => s.close());
        this.h2 = s;
      })().finally(() => { this.opening = null; });
      await this.opening;
    }
    const collect = (stream, resolve, reject, status) => {
      const chunks = [];
      stream.on('data', (c) => chunks.push(c));
      stream.on('end', () => (status() === 200 ? resolve(Buffer.concat(chunks)) : reject(err(`the server answered HTTP ${status()}`, 'EHTTP'))));
      stream.on('error', reject);
    };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { if (this.h2) this.h2.destroy(); this.h2 = null; reject(err('no answer in time', 'ETIMEOUT')); }, timeout);
      const ok = (v) => { clearTimeout(timer); resolve(v); };
      const no = (e) => { clearTimeout(timer); reject(e); };
      if (this.h1) {
        this.ip().then((ip) => {
          this.agent ||= new https.Agent({ keepAlive: true, maxSockets: 4 });
          const req = https.request({ host: ip, port, path, method: 'POST', agent: this.agent, ...(net.isIP(host) ? {} : { servername: host }), headers: { ...headers, host } }, (res) => collect(res, ok, no, () => res.statusCode));
          req.on('error', no);
          req.end(q);
        }, no);
        return;
      }
      if (!this.h2) { no(err('connection closed', 'ECLOSED')); return; }
      let status = 0;
      const req = this.h2.request({ ':method': 'POST', ':path': path, ...headers });
      req.on('response', (h) => { status = h[':status']; });
      collect(req, ok, no, () => status);
      req.end(q);
    });
  }

  // another server was asked later and still answered first
  overtaken() { if (++this.streak >= 2) this.downUntil = Date.now() + Math.min(300, 15 * 2 ** (this.streak - 2)) * 1000; }

  close() { if (this.stream) this.stream.close(); if (this.h2) this.h2.close(); if (this.agent) this.agent.destroy(); }
  stats() { return { address: this.spec.text, name: this.name, asked: this.asked, failed: this.failed, avgMs: this.avg, down: this.downUntil > Date.now(), error: this.lastError }; }
}

// Several servers behind one ask(). strategy: fastest, parallel, order, balance.
class Pool {
  constructor(servers, strategy = 'fastest') { this.servers = servers.map((s) => (s instanceof Upstream ? s : new Upstream(s.address || s, s.name))); this.strategy = strategy; this.turn = 0; }

  order() {
    const now = Date.now();
    let list = [...this.servers];
    if (this.strategy === 'balance') { const i = this.turn++ % list.length; list = [...list.slice(i), ...list.slice(0, i)]; }
    if (this.strategy === 'fastest') {
      list.sort((a, b) => (a.avg ?? 0) - (b.avg ?? 0));
      if (list.length > 1 && Math.random() < 0.05) list.push(list.shift()); // look at the others now and then
    }
    return [...list.filter((s) => s.downUntil <= now), ...list.filter((s) => s.downUntil > now)];
  }

  // -> { answer, server }. Moves on to the next server when one fails, and also when one is unusually slow.
  ask(query, { timeout = 4000, deadline = 6000 } = {}) {
    return new Promise((resolve, reject) => {
      const list = this.order();
      if (!list.length) { reject(err('no DNS server is set up')); return; }
      let open = 0; let settled = false; let last = null; let hedge; let next = 0;
      const waiting = new Map(); // server -> asked at
      const end = setTimeout(() => finish(last && last.answer ? null : err('no DNS server answered in time', 'ETIMEOUT'), last && last.answer ? last : null), deadline);
      const finish = (e, v) => { if (settled) return; settled = true; clearTimeout(end); clearTimeout(hedge); if (e) reject(e); else resolve(v); };
      const start = () => {
        clearTimeout(hedge);
        if (settled || next >= list.length) return;
        const server = list[next++];
        open++;
        waiting.set(server, performance.now());
        if (next < list.length) hedge = setTimeout(start, server.avg === null ? 700 : Math.min(1500, Math.max(250, server.avg * 4)));
        server.ask(query, timeout).then((answer) => {
          const rcode = answer[3] & 15;
          if (rcode === wire.RCODE.SERVFAIL || rcode === wire.RCODE.REFUSED) { last = { answer, server }; return false; }
          if (!settled && this.strategy !== 'parallel') for (const [s, at] of waiting) if (s !== server && at < waiting.get(server) && performance.now() - at > 500) s.overtaken();
          finish(null, { answer, server });
          return true;
        }, (e) => { if (!last) last = { error: e }; return false; }).then((ok) => {
          open--;
          waiting.delete(server);
          if (ok || settled) return;
          if (next < list.length) start();
          else if (!open) finish(last.answer ? null : last.error, last.answer ? last : null);
        });
      };
      if (this.strategy === 'parallel') { const all = list.length; for (let i = 0; i < all; i++) start(); } else start();
    });
  }
  close() { for (const s of this.servers) s.close(); }
}

module.exports = { Upstream, Pool, Stream, Channel, askUdp, askTcp, openTcp, bootstrap };
