'use strict';
// Input checks, shared by the panel (what you type) and the engine (what it loads).
const net = require('node:net');
const vm = require('node:vm');
const { domainToASCII } = require('node:url');

const LABEL = /^(?!-)[a-z0-9_-]{1,63}(?<!-)$/;

// Lower case, no trailing dot, umlauts to punycode. null when it is not a usable domain name.
function normDomain(input, { allowSingleLabel = false } = {}) {
  if (typeof input !== 'string') return null;
  let d = input.trim().toLowerCase();
  if (d.endsWith('.')) d = d.slice(0, -1);
  if (/[^\x00-\x7f]/.test(d)) d = domainToASCII(d);
  if (!d || d.length > 253) return null;
  const labels = d.split('.');
  if (!allowSingleLabel && labels.length < 2) return null;
  for (const l of labels) if (!LABEL.test(l)) return null;
  return d;
}

const isIp = (s) => typeof s === 'string' && net.isIP(s.trim()) !== 0 && !s.includes('%');
const family = (ip) => (ip.includes(':') ? 'ipv6' : 'ipv4');

// "10.0.0.0/8", "fd00::/8" or a bare address (/32, /128). Normalised text or null.
function normCidr(input) {
  if (typeof input !== 'string') return null;
  const [ip, bits, extra] = input.trim().split('/');
  if (extra !== undefined || !isIp(ip)) return null;
  const max = net.isIPv4(ip) ? 32 : 128;
  if (bits === undefined) return `${ip}/${max}`;
  if (!/^\d{1,3}$/.test(bits) || Number(bits) > max) return null;
  return `${ip}/${Number(bits)}`;
}

const normMac = (s) => {
  const m = typeof s === 'string' ? s.trim().toLowerCase().replace(/-/g, ':') : '';
  return /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(m) ? m : null;
};

// "192.168.1.1", "192.168.1.1#5353", "fd00::1#53" -> { ip, port } or null
function parseServer(input) {
  if (typeof input !== 'string') return null;
  const [ip, port, extra] = input.trim().split('#');
  if (extra !== undefined || !isIp(ip)) return null;
  const p = port === undefined ? 53 : Number(port);
  return Number.isInteger(p) && p > 0 && p < 65536 ? { ip, port: p } : null;
}
const formatServer = (s) => (s.port === 53 ? s.ip : `${s.ip}#${s.port}`);

// Upstream servers as you write them:
//   9.9.9.9   9.9.9.9#9953                              plain DNS
//   tls://dns.quad9.net   tls://dns.quad9.net@9.9.9.9   DNS over TLS (@: the address, so no lookup is needed)
//   https://dns.quad9.net/dns-query   ...@9.9.9.9       DNS over HTTPS
function parseUpstream(input) {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  const plain = parseServer(s);
  if (plain) return { proto: 'dns', host: plain.ip, ip: plain.ip, port: plain.port, text: formatServer(plain) };
  const m = /^(tls|https):\/\/(.+?)(?:@([0-9a-fA-F:.]+))?$/.exec(s);
  if (!m) return null;
  const ip = m[3] || null;
  if (ip && !isIp(ip)) return null;
  let url;
  try { url = new URL(`https://${m[2]}`); } catch { return null; }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!isIp(host) && !normDomain(host)) return null;
  if (url.username || url.password) return null;
  if (m[1] === 'tls') {
    if (url.pathname !== '/' || url.search) return null;
    const port = url.port ? Number(url.port) : (/:443$/.test(m[2]) ? 443 : 853);
    return { proto: 'tls', host, ip: ip || (isIp(host) ? host : null), port, text: `tls://${url.hostname}${port === 853 ? '' : `:${port}`}${ip ? `@${ip}` : ''}` };
  }
  const path = url.pathname === '/' ? '/dns-query' : url.pathname;
  const port = url.port ? Number(url.port) : 443;
  return { proto: 'https', host, ip: ip || (isIp(host) ? host : null), port, path: path + url.search, text: `https://${url.host}${path}${url.search}${ip ? `@${ip}` : ''}` };
}

function lines(text) {
  if (Array.isArray(text)) return text.map(String);
  return typeof text === 'string' ? text.split(/\r?\n/) : [];
}

// --- regex rules --------------------------------------------------------------------------------------------------
// Pi-hole's syntax: the expression, then options after ";": querytype=A,AAAA  querytype=!HTTPS  invert  reply=NXDOMAIN
const POSIX = { alnum: 'a-z0-9', alpha: 'a-z', digit: '0-9', lower: 'a-z', upper: 'A-Z', punct: '!-\\/:-@\\[-`{-~', space: '\\s', xdigit: '0-9a-f', blank: ' \\t', cntrl: '\\x00-\\x1f', graph: '!-~', print: ' -~' };

function parseRegex(input) {
  const [source, ...opts] = String(input).split(';');
  const out = { source, types: null, notTypes: null, invert: false, reply: null };
  if (!source) throw new Error('The expression is empty');
  for (const o of opts) {
    const [k, v = ''] = o.split('=');
    const key = k.trim().toLowerCase();
    if (key === 'invert') out.invert = true;
    else if (key === 'querytype') {
      const not = v.startsWith('!');
      const types = v.replace(/^!/, '').split(',').map((t) => t.trim().toUpperCase()).filter(Boolean);
      if (!types.length || types.some((t) => !/^[A-Z0-9]+$/.test(t))) throw new Error(`Unknown query type in ";${o}"`);
      if (not) out.notTypes = types; else out.types = types;
    } else if (key === 'reply') {
      const r = v.trim();
      if (!/^(nodata|nxdomain|refused|null|ip)$/i.test(r) && !r.split(',').every((x) => isIp(x))) throw new Error(`Unknown reply in ";${o}"`);
      out.reply = r.toLowerCase();
    } else throw new Error(`Unknown option ";${o}"`);
  }
  const js = source.replace(/\[:(\w+):\]/g, (all, c) => { if (!POSIX[c]) throw new Error(`Unknown character class ${all}`); return POSIX[c]; });
  try { out.re = new RegExp(js, 'i'); } catch (e) { throw new Error(e.message.replace(/^Invalid regular expression: /, '')); }
  return out;
}

// Some expressions, like (a+)+$, take practically forever on the wrong name and would stop all lookups.
const PROBES = ['a'.repeat(240), `${'a'.repeat(240)}!`, `${'a.'.repeat(120)}!`, `${'ab-1.'.repeat(48)}!`, `${'0'.repeat(240)}!`, `${'www.'.repeat(60)}!`, `${'x-'.repeat(120)}_`];
function checkRegex(input) {
  const r = parseRegex(input);
  const own = (r.source.match(/[a-z0-9]/i) || ['a'])[0];
  for (const probe of [...PROBES, `${own.repeat(240)}!`]) {
    try { vm.runInNewContext('re.test(s)', { re: r.re, s: probe }, { timeout: 40 }); } catch (e) {
      if (e.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw new Error('This expression can take extremely long on some names and would block all lookups. Avoid nested repeats like (a+)+');
      throw e;
    }
  }
  return r;
}

// A set of networks: check(ip)
class NetSet {
  constructor(cidrs = []) {
    this.list = new net.BlockList();
    for (const c of cidrs) { const [ip, bits] = c.split('/'); this.list.addSubnet(ip, Number(bits), family(ip)); }
  }
  check(ip) { return this.list.check(ip, family(ip)); }
}

module.exports = { normDomain, isIp, normCidr, normMac, parseServer, formatServer, parseUpstream, lines, parseRegex, checkRegex, NetSet, family };
