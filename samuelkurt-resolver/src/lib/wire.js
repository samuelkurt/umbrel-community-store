'use strict';
// DNS packets: read questions, build and trim answers. Answers from upstream are passed on as they came (raw bytes);
// only the ID, a few flags, TTLs and the EDNS record are touched, so record types unknown here work too.
const net = require('node:net');

const TYPES = { A: 1, NS: 2, CNAME: 5, SOA: 6, PTR: 12, HINFO: 13, MX: 15, TXT: 16, AAAA: 28, SRV: 33, NAPTR: 35, DS: 43, SSHFP: 44, RRSIG: 46, NSEC: 47, DNSKEY: 48, NSEC3: 50, TLSA: 52, SVCB: 64, HTTPS: 65, ANY: 255, CAA: 257 };
const TYPE_NAMES = Object.fromEntries(Object.entries(TYPES).map(([k, v]) => [v, k]));
const RCODES = ['NOERROR', 'FORMERR', 'SERVFAIL', 'NXDOMAIN', 'NOTIMP', 'REFUSED'];
const RCODE = Object.fromEntries(RCODES.map((r, i) => [r, i]));
const OPT = 41;

const typeName = (t) => TYPE_NAMES[t] || `TYPE${t}`;
const rcodeName = (r) => RCODES[r] || `RCODE${r}`;

function encodeName(name) {
  const n = name.replace(/\.$/, '');
  if (!n) return Buffer.from([0]);
  const parts = n.split('.').map((p) => {
    const b = Buffer.from(p, 'latin1');
    if (b.length === 0 || b.length > 63) throw new Error('A part of the name is empty or longer than 63 characters');
    return Buffer.concat([Buffer.from([b.length]), b]);
  });
  const out = Buffer.concat([...parts, Buffer.from([0])]);
  if (out.length > 255) throw new Error('The name is too long');
  return out;
}

// { name (lower case, no trailing dot, '' for the root), next }
function readName(buf, offset) {
  let name = '';
  let next = -1;
  let hops = 0;
  for (;;) {
    if (offset >= buf.length) throw new Error('packet cut short');
    const len = buf[offset];
    if ((len & 0xc0) === 0xc0) {
      if (offset + 1 >= buf.length) throw new Error('packet cut short');
      if (next === -1) next = offset + 2;
      offset = ((len & 0x3f) << 8) | buf[offset + 1];
      if (++hops > 64) throw new Error('name compression loop');
      continue;
    }
    if (len & 0xc0) throw new Error('bad label');
    if (len === 0) return { name: name.toLowerCase(), next: next === -1 ? offset + 1 : next };
    if (offset + 1 + len > buf.length) throw new Error('packet cut short');
    name += (name ? '.' : '') + buf.latin1Slice(offset + 1, offset + 1 + len);
    if (name.length > 255) throw new Error('name too long');
    offset += len + 1;
  }
}

function skipName(buf, offset) {
  for (;;) {
    if (offset >= buf.length) throw new Error('packet cut short');
    const len = buf[offset];
    if ((len & 0xc0) === 0xc0) return offset + 2;
    if (len === 0) return offset + 1;
    offset += len + 1;
  }
}

function readFlags(buf) {
  const f = buf.readUInt16BE(2);
  return { qr: !!(f & 0x8000), opcode: (f >> 11) & 15, aa: !!(f & 0x0400), tc: !!(f & 0x0200), rd: !!(f & 0x0100), ra: !!(f & 0x0080), ad: !!(f & 0x0020), cd: !!(f & 0x0010), rcode: f & 15 };
}

// EDNS options of an OPT record: [{ code, data }]
function readOptions(buf, off, end) {
  const out = [];
  while (off + 4 <= end) {
    const code = buf.readUInt16BE(off);
    const len = buf.readUInt16BE(off + 2);
    if (off + 4 + len > end) break;
    out.push({ code, data: buf.subarray(off + 4, off + 4 + len) });
    off += 4 + len;
  }
  return out;
}

// Walks the records after the question. cb(section 0..2, { start, name(), type, cls, ttlAt, ttl, dataAt, len, end })
function eachRecord(buf, qEnd, cb) {
  let off = qEnd;
  for (let s = 0; s < 3; s++) {
    const n = buf.readUInt16BE(6 + s * 2);
    for (let i = 0; i < n; i++) {
      const start = off;
      const at = skipName(buf, off);
      if (at + 10 > buf.length) throw new Error('packet cut short');
      const len = buf.readUInt16BE(at + 8);
      const end = at + 10 + len;
      if (end > buf.length) throw new Error('packet cut short');
      cb(s, { start, type: buf.readUInt16BE(at), cls: buf.readUInt16BE(at + 2), ttlAt: at + 4, ttl: buf.readUInt32BE(at + 4), dataAt: at + 10, len, end });
      off = end;
    }
  }
  return off;
}

// A client's query. Throws on garbage.
function parseQuery(buf) {
  if (buf.length < 17) throw new Error('packet too short');
  const flags = readFlags(buf);
  if (flags.qr) throw new Error('not a query');
  const qd = buf.readUInt16BE(4);
  const q = { id: buf.readUInt16BE(0), flags, qdcount: qd, edns: null };
  if (qd !== 1) return q;
  const n = readName(buf, 12);
  if (n.next + 4 > buf.length) throw new Error('packet cut short');
  q.name = n.name;
  q.type = buf.readUInt16BE(n.next);
  q.cls = buf.readUInt16BE(n.next + 2);
  q.qEnd = n.next + 4;
  q.question = buf.subarray(12, q.qEnd); // as the client wrote it (upper and lower case)
  eachRecord(buf, q.qEnd, (s, r) => {
    if (r.type !== OPT || q.edns) return;
    q.edns = { size: r.cls, version: (r.ttl >>> 16) & 255, dnssec: !!(r.ttl & 0x8000), options: readOptions(buf, r.dataAt, r.end) };
  });
  return q;
}

// The client address a router put into the query (EDNS client subnet, only full addresses count).
function ecsAddress(q) {
  const o = q.edns && q.edns.options.find((x) => x.code === 8);
  if (!o || o.data.length < 4) return null;
  const family = o.data.readUInt16BE(0);
  const bits = o.data[2];
  const addr = o.data.subarray(4);
  if (family === 1 && bits === 32 && addr.length === 4) return [...addr].join('.');
  if (family === 2 && bits === 128 && addr.length === 16) return ipv6Text(addr);
  return null;
}

function buildQuery(name, type, { id = 0, rd = true, cd = false, ad = true, dnssec = false, size = 1232 } = {}) {
  const h = Buffer.alloc(12);
  h.writeUInt16BE(id, 0);
  h.writeUInt16BE((rd ? 0x0100 : 0) | (ad ? 0x0020 : 0) | (cd ? 0x0010 : 0), 2);
  h.writeUInt16BE(1, 4);
  h.writeUInt16BE(1, 10);
  const q = Buffer.alloc(4);
  q.writeUInt16BE(typeof type === 'number' ? type : TYPES[type], 0);
  q.writeUInt16BE(1, 2);
  return Buffer.concat([h, encodeName(name), q, optRecord({ size, dnssec })]);
}

function optRecord({ size = 1232, dnssec = false, options = [], extRcode = 0 } = {}) {
  const opts = Buffer.concat(options.map((o) => { const b = Buffer.alloc(4); b.writeUInt16BE(o.code, 0); b.writeUInt16BE(o.data.length, 2); return Buffer.concat([b, o.data]); }));
  const b = Buffer.alloc(11);
  b.writeUInt16BE(OPT, 1);
  b.writeUInt16BE(size, 3);
  b.writeUInt32BE(((extRcode << 24) | (dnssec ? 0x8000 : 0)) >>> 0, 5);
  b.writeUInt16BE(opts.length, 9);
  return Buffer.concat([b, opts]);
}

// Extended DNS Error (RFC 8914)
function edeOption(code, text = '') {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(code, 0);
  return { code: 15, data: Buffer.concat([b, Buffer.from(text, 'utf8')]) };
}

// --- record data ------------------------------------------------------------------------------------------------

function ipv4Bytes(ip) { return Buffer.from(ip.split('.').map(Number)); }
function ipv6Bytes(ip) {
  let s = ip.split('%')[0];
  const v4 = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) { const p = ipv4Bytes(v4[2]); s = `${v4[1]}${p.readUInt16BE(0).toString(16)}:${p.readUInt16BE(2).toString(16)}`; }
  const [head, tail] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = s.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
  const b = Buffer.alloc(16);
  groups.forEach((g, i) => b.writeUInt16BE(parseInt(g || '0', 16), i * 2));
  return b;
}
const ipBytes = (ip) => (net.isIPv4(ip) ? ipv4Bytes(ip) : ipv6Bytes(ip));

// RFC 5952 short form
function ipv6Text(buf, at = 0) {
  const g = [];
  for (let i = 0; i < 16; i += 2) g.push(buf.readUInt16BE(at + i));
  let best = -1; let bestLen = 1;
  for (let i = 0; i < 8;) {
    if (g[i] !== 0) { i++; continue; }
    let j = i;
    while (j < 8 && g[j] === 0) j++;
    if (j - i > bestLen) { best = i; bestLen = j - i; }
    i = j;
  }
  const hex = g.map((x) => x.toString(16));
  return best === -1 ? hex.join(':') : `${hex.slice(0, best).join(':')}::${hex.slice(best + bestLen).join(':')}`;
}

// "nas.home.arpa" / PTR name for an address
function reverseName(ip) {
  if (net.isIPv4(ip)) return `${ip.split('.').reverse().join('.')}.in-addr.arpa`;
  return `${ipv6Bytes(ip).toString('hex').split('').reverse().join('.')}.ip6.arpa`;
}
// the address a reverse name stands for, or null
function reverseAddress(name) {
  let m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.in-addr\.arpa$/.exec(name);
  if (m) { const ip = `${m[4]}.${m[3]}.${m[2]}.${m[1]}`; return net.isIPv4(ip) ? ip : null; }
  m = /^((?:[0-9a-f]\.){32})ip6\.arpa$/.exec(name);
  if (m) return ipv6Text(Buffer.from(m[1].replace(/\./g, '').split('').reverse().join(''), 'hex'));
  return null;
}

// Data of a local record: { type, value } -> bytes. MX "10 mail.example", SRV "0 5 5060 sip.example"
function rdata(type, value) {
  switch (type) {
    case 'A': case 'AAAA': return ipBytes(value);
    case 'CNAME': case 'PTR': case 'NS': return encodeName(value);
    case 'TXT': {
      const b = Buffer.from(value, 'utf8');
      const parts = [];
      for (let i = 0; i < b.length || i === 0; i += 255) { const c = b.subarray(i, i + 255); parts.push(Buffer.from([c.length]), c); }
      return Buffer.concat(parts);
    }
    case 'MX': { const [p, host] = value.split(/\s+/); const b = Buffer.alloc(2); b.writeUInt16BE(Number(p)); return Buffer.concat([b, encodeName(host)]); }
    case 'SRV': { const [p, w, port, host] = value.split(/\s+/); const b = Buffer.alloc(6); b.writeUInt16BE(Number(p), 0); b.writeUInt16BE(Number(w), 2); b.writeUInt16BE(Number(port), 4); return Buffer.concat([b, encodeName(host)]); }
    default: throw new Error(`cannot build a ${type} record`);
  }
}

function record(name, type, ttl, data) {
  const h = Buffer.alloc(10);
  h.writeUInt16BE(typeof type === 'number' ? type : TYPES[type], 0);
  h.writeUInt16BE(1, 2);
  h.writeUInt32BE(ttl, 4);
  h.writeUInt16BE(data.length, 8);
  return Buffer.concat([name === null ? Buffer.from([0xc0, 12]) : encodeName(name), h, data]); // null: the asked name
}

// A complete answer to q. answers: [{ name|null, type, ttl, data }]
function buildAnswer(q, { rcode = 0, aa = false, answers = [], authority = [], options = [] } = {}) {
  const h = Buffer.alloc(12);
  h.writeUInt16BE(q.id, 0);
  h.writeUInt16BE(0x8080 | (aa ? 0x0400 : 0) | (q.flags.rd ? 0x0100 : 0) | (q.flags.cd ? 0x0010 : 0) | ((q.flags.opcode & 15) << 11) | (rcode & 15), 2);
  const hasQ = !!q.question;
  h.writeUInt16BE(hasQ ? 1 : 0, 4);
  h.writeUInt16BE(answers.length, 6);
  h.writeUInt16BE(authority.length, 8);
  h.writeUInt16BE(q.edns ? 1 : 0, 10);
  const parts = [h];
  if (hasQ) parts.push(q.question);
  for (const a of [...answers, ...authority]) parts.push(record(a.name, a.type, a.ttl, a.data));
  if (q.edns) parts.push(optRecord({ size: 1232, dnssec: q.edns.dnssec, options, extRcode: rcode >> 4 }));
  return Buffer.concat(parts);
}

// SOA for negative local answers, so clients remember them for ttl seconds
function negativeSoa(ttl) {
  const nums = Buffer.alloc(20);
  [1, 3600, 600, 86400, ttl].forEach((n, i) => nums.writeUInt32BE(n, i * 4));
  return { name: null, type: 'SOA', ttl, data: Buffer.concat([encodeName('resolver.home.arpa'), encodeName('nobody.invalid'), nums]) };
}

// --- answers from upstream ----------------------------------------------------------------------------------------

// What the engine has to know about an answer: rcode, TTL positions, names it points to, addresses, EDE codes.
function inspect(buf) {
  if (buf.length < 12) throw new Error('packet too short');
  const flags = readFlags(buf);
  let off = 12;
  for (let i = buf.readUInt16BE(4); i > 0; i--) off = skipName(buf, off) + 4;
  const out = { flags, rcode: flags.rcode, qEnd: off, ttlAt: [], minTtl: Infinity, cnames: [], addresses: [], answers: 0, opt: null, ede: [], negTtl: null, types: new Set() };
  eachRecord(buf, off, (s, r) => {
    if (r.type === OPT) {
      out.opt = { start: r.start, end: r.end };
      out.rcode |= (r.ttl >>> 24) << 4;
      for (const o of readOptions(buf, r.dataAt, r.end)) if (o.code === 15 && o.data.length >= 2) out.ede.push({ code: o.data.readUInt16BE(0), text: o.data.toString('utf8', 2) });
      return;
    }
    out.ttlAt.push(r.ttlAt);
    if (s === 0) {
      out.answers++;
      out.types.add(r.type);
      out.minTtl = Math.min(out.minTtl, r.ttl);
      if (r.type === TYPES.CNAME) out.cnames.push(readName(buf, r.dataAt).name);
      else if (r.type === TYPES.A && r.len === 4) out.addresses.push([...buf.subarray(r.dataAt, r.end)].join('.'));
      else if (r.type === TYPES.AAAA && r.len === 16) out.addresses.push(ipv6Text(buf, r.dataAt));
    } else if (s === 1 && r.type === TYPES.SOA && r.len >= 22) {
      out.negTtl = Math.min(r.ttl, buf.readUInt32BE(r.end - 4));
    }
  });
  return out;
}

// Seconds an answer may be kept
function cacheTtl(info) {
  if (info.rcode === 0 && info.answers) return info.minTtl === Infinity ? 0 : info.minTtl;
  if (info.rcode === 0 || info.rcode === RCODE.NXDOMAIN) return info.negTtl === null ? 0 : info.negTtl;
  return 0;
}

// Makes a stored or fresh upstream answer fit for one client: its ID and spelling of the question, TTLs reduced by age,
// AD only when asked for, EDNS only when the client speaks it.
function adapt(raw, info, q, { age = 0, minTtl = 0, ad = null, options = [] } = {}) {
  let body = raw;
  let ar = raw.readUInt16BE(10);
  if (info.opt) { body = Buffer.concat([raw.subarray(0, info.opt.start), raw.subarray(info.opt.end)]); ar--; } else body = Buffer.from(raw);
  body.writeUInt16BE(q.id, 0);
  let f = body.readUInt16BE(2) & ~0x0400 & ~0x0110;
  f |= 0x8080 | (q.flags.rd ? 0x0100 : 0) | (q.flags.cd ? 0x0010 : 0);
  const wantsAd = q.flags.ad || (q.edns && q.edns.dnssec);
  if (ad === false || !wantsAd) f &= ~0x0020;
  body.writeUInt16BE(f, 2);
  if (q.question && q.question.length === info.qEnd - 12) q.question.copy(body, 12);
  if (age || minTtl) {
    for (const at of info.ttlAt) {
      const pos = info.opt && at > info.opt.start ? at - (info.opt.end - info.opt.start) : at;
      body.writeUInt32BE(Math.max(minTtl, body.readUInt32BE(pos) - age), pos);
    }
  }
  if (q.edns) { body = Buffer.concat([body, optRecord({ size: 1232, dnssec: q.edns.dnssec, options, extRcode: info.rcode >> 4 })]); ar++; }
  body.writeUInt16BE(ar, 10);
  return body;
}

// An answer too large for UDP: question only, with the "ask again over TCP" flag
function truncate(answer, q) {
  const limit = Math.min(1232, Math.max(512, q.edns ? q.edns.size : 512));
  if (answer.length <= limit) return answer;
  const b = buildAnswer(q, { rcode: answer.readUInt16BE(2) & 15 });
  b.writeUInt16BE(b.readUInt16BE(2) | 0x0200, 2);
  return b;
}

// Everything in readable form, for the panel
function describe(buf) {
  const info = inspect(buf);
  const sections = [[], [], []];
  eachRecord(buf, info.qEnd, (s, r) => {
    if (r.type === OPT) return;
    sections[s].push({ name: readName(buf, r.start).name || '.', type: typeName(r.type), ttl: r.ttl, data: dataText(buf, r) });
  });
  return { id: buf.readUInt16BE(0), rcode: rcodeName(info.rcode), flags: info.flags, answer: sections[0], authority: sections[1], additional: sections[2], ede: info.ede };
}

function dataText(buf, r) {
  const at = r.dataAt;
  try {
    switch (r.type) {
      case TYPES.A: return [...buf.subarray(at, r.end)].join('.');
      case TYPES.AAAA: return ipv6Text(buf, at);
      case TYPES.NS: case TYPES.CNAME: case TYPES.PTR: return readName(buf, at).name;
      case TYPES.MX: return `${buf.readUInt16BE(at)} ${readName(buf, at + 2).name}`;
      case TYPES.SRV: return `${buf.readUInt16BE(at)} ${buf.readUInt16BE(at + 2)} ${buf.readUInt16BE(at + 4)} ${readName(buf, at + 6).name}`;
      case TYPES.TXT: { const p = []; for (let i = at; i < r.end; i += buf[i] + 1) p.push(JSON.stringify(buf.toString('utf8', i + 1, i + 1 + buf[i]))); return p.join(' '); }
      case TYPES.SOA: { const m = readName(buf, at); const n = readName(buf, m.next); return `${m.name} ${n.name} ${[0, 4, 8, 12, 16].map((o) => buf.readUInt32BE(n.next + o)).join(' ')}`; }
      case TYPES.CAA: { const l = buf[at + 1]; return `${buf[at]} ${buf.toString('latin1', at + 2, at + 2 + l)} ${JSON.stringify(buf.toString('latin1', at + 2 + l, r.end))}`; }
      case TYPES.SVCB: case TYPES.HTTPS: return `${buf.readUInt16BE(at)} ${readName(buf, at + 2).name || '.'} (${r.len} bytes)`;
      default: return `(${r.len} bytes)`;
    }
  } catch { return `(${r.len} bytes)`; }
}

module.exports = { TYPES, TYPE_NAMES, RCODE, typeName, rcodeName, encodeName, readName, parseQuery, ecsAddress, buildQuery, buildAnswer, edeOption, rdata, ipBytes, ipv6Text, ipv6Bytes, reverseName, reverseAddress, negativeSoa, inspect, cacheTtl, adapt, truncate, describe };
