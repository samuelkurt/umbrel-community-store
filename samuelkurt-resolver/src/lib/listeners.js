'use strict';
// The sockets devices talk to. One per address of the Umbrel, never 0.0.0.0: another program may hold port 53 on one of
// them (a virtual machine network, for example), and the answer has to leave from the address that was asked.
const dgram = require('node:dgram');
const net = require('node:net');
const tls = require('node:tls');
const http2 = require('node:http2');
const wire = require('./wire');

const failure = (e) => ({ EADDRINUSE: 'used by another program', EADDRNOTAVAIL: 'address not there (yet)', EACCES: 'not permitted' }[e.code] || e.message);

// Length-prefixed questions over TCP or TLS
function serveStream(sock, handle, meta) {
  let buf = Buffer.alloc(0);
  let open = 0;
  sock.setTimeout(20000, () => sock.destroy());
  sock.on('error', () => sock.destroy());
  sock.on('data', (c) => {
    buf = buf.length ? Buffer.concat([buf, c]) : c;
    while (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) {
      const len = buf.readUInt16BE(0);
      const q = Buffer.from(buf.subarray(2, 2 + len));
      buf = buf.subarray(2 + len);
      if (++open > 200) { sock.destroy(); return; }
      handle(q, meta).then((a) => {
        open--;
        if (!a) { sock.destroy(); return; }
        const l = Buffer.alloc(2);
        l.writeUInt16BE(a.length);
        if (sock.writable) sock.write(Buffer.concat([l, a]));
      }, () => sock.destroy());
    }
  });
}

class Listeners {
  constructor(handle, port) { this.handle = handle; this.port = port; this.socks = new Map(); this.secure = new Map(); this.secureKey = ''; }

  // addresses: [{ address, bind }]. Opens what is new, closes what is gone, tries again what failed.
  async sync(addresses) {
    const want = new Map(addresses.map((a) => [a.bind, a]));
    for (const [bind, l] of this.socks) if (!want.has(bind)) { this.close(l); this.socks.delete(bind); }
    await Promise.all([...want.values()].map(async (a) => {
      let l = this.socks.get(a.bind);
      if (!l) { l = { address: a.address, udp: null, tcp: null, error: { udp: null, tcp: null } }; this.socks.set(a.bind, l); }
      await Promise.all([l.udp ? null : this.udp(a.bind, l), l.tcp ? null : this.tcp(a.bind, l)]);
    }));
  }
  close(l) { for (const s of [l.udp, l.tcp]) if (s) try { s.close(); } catch { /* closed */ } }

  udp(bind, l) {
    return new Promise((resolve) => {
      const s = dgram.createSocket({ type: bind.includes(':') ? 'udp6' : 'udp4', ipv6Only: bind.includes(':') });
      s.on('error', (e) => { l.error.udp = failure(e); l.code = e.code; if (l.udp === s) l.udp = null; try { s.close(); } catch { /* closed */ } resolve(); });
      s.on('message', (m, r) => {
        this.handle(m, { ip: r.address, proto: 'udp', local: l.address }).then((a) => { if (a && l.udp === s) s.send(a, r.port, r.address, () => {}); }, () => {});
      });
      s.bind(this.port, bind, () => { l.udp = s; l.error.udp = null; try { s.setRecvBufferSize(1 << 20); } catch { /* limit of the system */ } resolve(); });
    });
  }
  tcp(bind, l) {
    return new Promise((resolve) => {
      const s = net.createServer((sock) => serveStream(sock, this.handle, { ip: sock.remoteAddress || '', proto: 'tcp', local: l.address }));
      s.maxConnections = 500;
      s.on('error', (e) => { l.error.tcp = failure(e); l.code = e.code; if (l.tcp === s) l.tcp = null; resolve(); });
      s.listen({ port: this.port, host: bind, ipv6Only: bind.includes(':') }, () => { l.tcp = s; l.error.tcp = null; resolve(); });
    });
  }

  // DNS over TLS and HTTPS for devices. cert: { key, cert } or null
  async syncSecure(e, cert, addresses) {
    const want = [];
    if (cert) for (const a of addresses) { if (e.dot) want.push({ kind: 'dot', bind: a.bind, address: a.address, port: e.dotPort }); if (e.doh) want.push({ kind: 'doh', bind: a.bind, address: a.address, port: e.dohPort }); }
    const id = (w) => `${w.kind} ${w.bind} ${w.port}`;
    const certKey = cert ? cert.cert : '';
    for (const [k, v] of this.secure) if (this.secureKey !== certKey || !v.server || !want.some((w) => id(w) === k)) { if (v.server) v.server.close(); this.secure.delete(k); }
    this.secureKey = certKey;
    await Promise.all(want.filter((w) => !this.secure.has(id(w))).map((w) => new Promise((resolve) => {
      const v = { ...w, server: null, error: null };
      this.secure.set(id(w), v);
      let s;
      try {
        s = w.kind === 'dot' ? tls.createServer({ ...cert, ALPNProtocols: ['dot'] }, (sock) => serveStream(sock, this.handle, { ip: sock.remoteAddress || '', proto: 'dot', local: w.address }))
          : http2.createSecureServer({ ...cert, allowHTTP1: true }, (req, res) => this.doh(req, res, w.address));
      } catch (x) { v.error = x.message; resolve(); return; }
      s.on('error', (x) => { v.error = failure(x); v.server = null; resolve(); });
      s.on('tlsClientError', () => {});
      s.listen({ port: w.port, host: w.bind, ipv6Only: w.bind.includes(':') }, () => { v.server = s; resolve(); });
    })));
  }

  doh(req, res, local) {
    const end = (code, body = '', type = 'text/plain') => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); };
    const url = new URL(req.url, 'https://x');
    if (url.pathname !== '/dns-query') { end(404, 'Not found'); return; }
    const answer = (q) => this.handle(q, { ip: req.socket.remoteAddress || '', proto: 'doh', local }).then((a) => (a ? end(200, a, 'application/dns-message') : end(400, 'Not a DNS query')), () => end(500));
    if (req.method === 'GET' && url.searchParams.get('dns')) { answer(Buffer.from(url.searchParams.get('dns'), 'base64url')); return; }
    if (req.method !== 'POST' || req.headers['content-type'] !== 'application/dns-message') { end(415, 'Send application/dns-message'); return; }
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 65535) { end(413); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { if (size <= 65535) answer(Buffer.concat(chunks)); });
    req.on('error', () => {});
  }

  state() {
    return {
      plain: [...this.socks.values()].map((l) => ({ address: l.address, ok: !!(l.udp && l.tcp), udp: l.udp ? null : l.error.udp || 'opening', tcp: l.tcp ? null : l.error.tcp || 'opening', code: l.udp && l.tcp ? null : l.code || null })),
      secure: [...this.secure.values()].map((v) => ({ kind: v.kind, address: v.address, port: v.port, ok: !!v.server, error: v.error })),
    };
  }
  stop() { for (const l of this.socks.values()) this.close(l); for (const v of this.secure.values()) if (v.server) v.server.close(); this.socks.clear(); this.secure.clear(); }
}

// Where Unbound sends its questions in forward mode. ask(packet, q) -> answer
function forwardPort(port, ask) {
  const open = new Map(); // Unbound asks again when it gets impatient: that must not start a second lookup
  const handle = async (m, meta) => {
    const q = wire.parseQuery(m);
    const key = `${q.name} ${q.type} ${q.flags.cd}`;
    let a;
    if (!open.has(key)) open.set(key, ask(m, q).finally(() => open.delete(key)));
    try { a = Buffer.from(await open.get(key)); a.writeUInt16BE(q.id, 0); } catch { a = wire.buildAnswer(q, { rcode: wire.RCODE.SERVFAIL }); }
    return meta.proto === 'udp' ? wire.truncate(a, q) : a;
  };
  const l = new Listeners(handle, port);
  return l.sync([{ address: '127.0.0.1', bind: '127.0.0.1' }]).then(() => l);
}

module.exports = { Listeners, forwardPort, serveStream };
