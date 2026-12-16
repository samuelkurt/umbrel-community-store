'use strict';
// A small DNS client for the panel's "Test a name" page. Node's dns module hides the header flags (AD = DNSSEC checked)
// and the response code, so the query is built and read here. UDP first, TCP when the answer is truncated.
const dgram = require('node:dgram');
const net = require('node:net');
const crypto = require('node:crypto');

const TYPES = { A: 1, NS: 2, CNAME: 5, SOA: 6, PTR: 12, MX: 15, TXT: 16, AAAA: 28, SRV: 33, DS: 43, RRSIG: 46, DNSKEY: 48, HTTPS: 65, CAA: 257 };
const TYPE_NAMES = Object.fromEntries(Object.entries(TYPES).map(([k, v]) => [v, k]));
const RCODES = ['NOERROR', 'FORMERR', 'SERVFAIL', 'NXDOMAIN', 'NOTIMP', 'REFUSED'];

function encodeName(name) {
  const parts = name.replace(/\.$/, '').split('.').filter(Boolean);
  const bufs = parts.map((p) => {
    const b = Buffer.from(p, 'ascii');
    if (b.length > 63) throw new Error('A part of the name is longer than 63 characters');
    return Buffer.concat([Buffer.from([b.length]), b]);
  });
  return Buffer.concat([...bufs, Buffer.from([0])]);
}

function buildQuery(name, type, id = crypto.randomInt(65536)) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(0x0120, 2); // RD + AD (ask for the AD bit back, RFC 6840)
  header.writeUInt16BE(1, 4); // QDCOUNT
  header.writeUInt16BE(1, 10); // ARCOUNT (OPT)
  const q = Buffer.alloc(4);
  q.writeUInt16BE(TYPES[type] || Number(type), 0);
  q.writeUInt16BE(1, 2); // IN
  // EDNS0 OPT: name root, type 41, payload 1232, DO bit set
  const opt = Buffer.from([0, 0, 41, 0x04, 0xd0, 0, 0, 0x80, 0, 0, 0]);
  return { id, packet: Buffer.concat([header, encodeName(name), q, opt]) };
}

function readName(buf, offset) {
  const labels = [];
  let jumped = false;
  let next = offset;
  for (let guard = 0; guard < 128; guard++) {
    const len = buf[offset];
    if (len === undefined) throw new Error('Answer cut short');
    if ((len & 0xc0) === 0xc0) {
      if (!jumped) next = offset + 2;
      offset = ((len & 0x3f) << 8) | buf[offset + 1];
      jumped = true;
      continue;
    }
    if (len === 0) {
      if (!jumped) next = offset + 1;
      return { name: labels.length ? labels.join('.') + '.' : '.', next };
    }
    labels.push(buf.toString('ascii', offset + 1, offset + 1 + len));
    offset += len + 1;
  }
  throw new Error('Name compression loop');
}

// RFC 5952 short form: the longest run of two or more zero groups becomes "::"
function ipv6Text(groups) {
  let best = -1;
  let bestLen = 1;
  for (let i = 0; i < 8;) {
    if (groups[i] !== 0) { i++; continue; }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > bestLen) { best = i; bestLen = j - i; }
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (best === -1) return hex.join(':');
  return `${hex.slice(0, best).join(':')}::${hex.slice(best + bestLen).join(':')}`;
}

function rdataText(buf, type, start, len) {
  const end = start + len;
  switch (type) {
    case 1: return [...buf.subarray(start, end)].join('.');
    case 28: {
      const g = [];
      for (let i = 0; i < 16; i += 2) g.push(buf.readUInt16BE(start + i));
      return ipv6Text(g);
    }
    case 2: case 5: case 12: return readName(buf, start).name;
    case 15: return `${buf.readUInt16BE(start)} ${readName(buf, start + 2).name}`;
    case 16: {
      const parts = [];
      for (let i = start; i < end;) { const l = buf[i]; parts.push(JSON.stringify(buf.toString('utf8', i + 1, i + 1 + l))); i += l + 1; }
      return parts.join(' ');
    }
    case 6: {
      const m = readName(buf, start);
      const r = readName(buf, m.next);
      const n = r.next;
      return `${m.name} ${r.name} ${buf.readUInt32BE(n)} ${buf.readUInt32BE(n + 4)} ${buf.readUInt32BE(n + 8)} ${buf.readUInt32BE(n + 12)} ${buf.readUInt32BE(n + 16)}`;
    }
    case 33: return `${buf.readUInt16BE(start)} ${buf.readUInt16BE(start + 2)} ${buf.readUInt16BE(start + 4)} ${readName(buf, start + 6).name}`;
    default: return `(${len} bytes)`;
  }
}

function parseResponse(buf) {
  if (buf.length < 12) throw new Error('Answer too short');
  const flags = buf.readUInt16BE(2);
  const counts = [4, 6, 8, 10].map((o) => buf.readUInt16BE(o));
  let off = 12;
  for (let i = 0; i < counts[0]; i++) off = readName(buf, off).next + 4;
  const sections = { answer: [], authority: [], additional: [] };
  let ednsRcodeHigh = 0;
  for (const [sec, n] of [['answer', counts[1]], ['authority', counts[2]], ['additional', counts[3]]]) {
    for (let i = 0; i < n; i++) {
      const nm = readName(buf, off);
      off = nm.next;
      const type = buf.readUInt16BE(off);
      const ttl = buf.readUInt32BE(off + 4);
      const len = buf.readUInt16BE(off + 8);
      off += 10;
      if (type === 41) ednsRcodeHigh = (ttl >>> 24) & 0xff;
      else sections[sec].push({ name: nm.name, type: TYPE_NAMES[type] || `TYPE${type}`, ttl, data: rdataText(buf, type, off, len) });
      off += len;
    }
  }
  const rcodeNum = (ednsRcodeHigh << 4) | (flags & 0x0f);
  return {
    id: buf.readUInt16BE(0),
    rcode: RCODES[rcodeNum] || `RCODE${rcodeNum}`,
    flags: { qr: !!(flags & 0x8000), aa: !!(flags & 0x0400), tc: !!(flags & 0x0200), rd: !!(flags & 0x0100), ra: !!(flags & 0x0080), ad: !!(flags & 0x0020), cd: !!(flags & 0x0010) },
    ...sections,
  };
}

// Resends every 3 s (a lost UDP packet would otherwise cost the whole timeout).
function viaUdp(server, port, packet, timeout) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket(net.isIPv6(server) ? 'udp6' : 'udp4');
    const done = () => { clearTimeout(timer); clearInterval(again); sock.close(); };
    const timer = setTimeout(() => { done(); reject(new Error(`No answer from ${server} within ${timeout / 1000} s`)); }, timeout);
    const again = setInterval(() => sock.send(packet, port, server), 3000);
    sock.on('message', (msg) => { done(); resolve(msg); });
    sock.on('error', (e) => { done(); reject(e); });
    sock.send(packet, port, server);
  });
}

function viaTcp(server, port, packet, timeout) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: server, port });
    const chunks = [];
    const timer = setTimeout(() => { sock.destroy(); reject(new Error(`No answer from ${server} within ${timeout / 1000} s`)); }, timeout);
    sock.on('connect', () => { const l = Buffer.alloc(2); l.writeUInt16BE(packet.length); sock.write(Buffer.concat([l, packet])); });
    sock.on('data', (c) => {
      chunks.push(c);
      const all = Buffer.concat(chunks);
      if (all.length >= 2 && all.length >= 2 + all.readUInt16BE(0)) { clearTimeout(timer); sock.destroy(); resolve(all.subarray(2, 2 + all.readUInt16BE(0))); }
    });
    sock.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

async function query(name, type = 'A', { server = '127.0.0.1', port = 53, timeout = 20000 } = {}) {
  const { id, packet } = buildQuery(name, type);
  const started = process.hrtime.bigint();
  let raw = await viaUdp(server, port, packet, timeout);
  let res = parseResponse(raw);
  let transport = 'udp';
  if (res.flags.tc) { raw = await viaTcp(server, port, packet, timeout); res = parseResponse(raw); transport = 'tcp'; }
  if (res.id !== id) throw new Error('Answer does not match the question');
  return { ...res, ms: Number(process.hrtime.bigint() - started) / 1e6, transport };
}

module.exports = { query, buildQuery, parseResponse, encodeName, TYPES };
