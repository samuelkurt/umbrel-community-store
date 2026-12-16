'use strict';
// Input checks. Everything that ends up in an Unbound config file goes through here first: the panel cannot run
// unbound-checkconf (it lives in the other container), so a value that could break the config syntax must never pass.
const net = require('node:net');

const LABEL = /^(?!-)[a-z0-9_-]{1,63}(?<!-)$/;

// Lower-case, no trailing dot. Returns null when it is not a usable domain name.
function normDomain(input, { allowSingleLabel = false } = {}) {
  if (typeof input !== 'string') return null;
  let d = input.trim().toLowerCase();
  if (d.endsWith('.')) d = d.slice(0, -1);
  if (!d || d.length > 253) return null;
  const labels = d.split('.');
  if (!allowSingleLabel && labels.length < 2) return null;
  for (const l of labels) if (!LABEL.test(l)) return null;
  return d;
}

function isIp(s) { return typeof s === 'string' && net.isIP(s.trim()) !== 0; }

// "10.0.0.0/8", "fd00::/8" or a bare address (treated as /32 or /128). Returns the normalised text or null.
function normCidr(input) {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  const [ip, bits, extra] = s.split('/');
  if (extra !== undefined) return null;
  const fam = net.isIP(ip);
  if (!fam) return null;
  const max = fam === 4 ? 32 : 128;
  if (bits === undefined) return `${ip}/${max}`;
  if (!/^\d{1,3}$/.test(bits)) return null;
  const n = Number(bits);
  if (n < 0 || n > max) return null;
  return `${ip}/${n}`;
}

function lines(text) {
  if (Array.isArray(text)) return text.map(String);
  if (typeof text !== 'string') return [];
  return text.split(/\r?\n/);
}

module.exports = { normDomain, isIp, normCidr, lines };
