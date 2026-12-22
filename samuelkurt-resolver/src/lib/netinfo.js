'use strict';
// The Umbrel's own addresses and networks, the router, and the devices the kernel has seen. Runs in the engine, which
// is in host networking.
const os = require('node:os');
const fs = require('node:fs');
const { execFile } = require('node:child_process');

// Container and VM plumbing: no device at home asks through these. "umbrel-lan" and "br0" are not in here on purpose:
// umbrelOS moves the home network address onto a bridge when Machines joins the home network.
const SKIP_IFACE = /^(docker\d|br-[0-9a-f]{12}$|veth|virbr|umbrel-vm|vnet|cni|flannel|kube|lxc|lxd|podman|cali|vxlan|vmnet|bridge1\d\d|anpi|awdl|llw)/;
const isTailscale = (ip, iface = '') => /^tailscale|^ts\d/.test(iface) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip) || /^fd7a:115c:a1e0:/i.test(ip);

function kindOf(address, family, internal, iface) {
  if (internal) return 'loopback';
  if (isTailscale(address, iface)) return 'tailscale';
  if (family === 4) return 'lan';
  if (/^fe[89ab]/i.test(address)) return 'link'; // never changes, only valid on this network
  return /^f[cd]/i.test(address) ? 'ula' : 'global'; // global: public, changes when the provider changes the prefix
}

// [{ iface, address, bind, family, cidr, kind }]   bind: with zone for link-local addresses ("fe80::1%eth0")
function detect(ifaces = os.networkInterfaces()) {
  const out = [];
  for (const [iface, addrs] of Object.entries(ifaces || {})) {
    if (SKIP_IFACE.test(iface)) continue;
    for (const a of addrs || []) {
      const family = a.family === 'IPv6' || a.family === 6 ? 6 : 4;
      const kind = kindOf(a.address, family, a.internal, iface);
      if (kind === 'link' && isTailscale('', iface)) continue;
      out.push({ iface, address: a.address, bind: kind === 'link' ? `${a.address}%${iface}` : a.address, family, cidr: a.cidr || null, kind });
    }
  }
  // a link-local address only matters where the home network is
  const lan = new Set(out.filter((a) => a.kind === 'lan').map((a) => a.iface));
  return out.filter((a) => a.kind !== 'link' || lan.has(a.iface));
}

// Networks the Umbrel is in, Docker's included (other apps on the Umbrel ask from there).
function subnets(ifaces = os.networkInterfaces()) {
  const out = new Set();
  for (const addrs of Object.values(ifaces || {})) {
    for (const a of addrs || []) {
      if (!a.cidr || a.internal) continue;
      let c = a.cidr.replace(/%[^/]*/, '');
      // a public address handed out by DHCPv6 is a single one (/128); the home network around it is the /64
      if (/^[23]/.test(c) && c.includes(':') && Number(c.split('/')[1]) > 64) c = `${c.split('/')[0]}/64`;
      out.add(c);
    }
  }
  return [...out];
}

const RANK = { lan: 0, ula: 1, link: 2, global: 3, tailscale: 4 };
function listenAddresses(settings, list) {
  const usable = list.filter((a) => a.kind !== 'loopback');
  const chosen = settings.listen.mode === 'manual' ? usable.filter((a) => settings.listen.addresses.includes(a.address) || settings.listen.addresses.includes(a.bind)) : usable;
  return chosen.sort((a, b) => RANK[a.kind] - RANK[b.kind]);
}

// The router: default route from /proc (Linux)
function gateway(text) {
  try {
    const t = text ?? fs.readFileSync('/proc/net/route', 'utf8');
    let best = null;
    for (const line of t.split('\n').slice(1)) {
      const f = line.split('\t');
      if (f[1] !== '00000000' || !f[2] || SKIP_IFACE.test(f[0]) || isTailscale('', f[0])) continue;
      const ip = f[2].match(/../g).reverse().map((h) => parseInt(h, 16)).join('.');
      if (ip !== '0.0.0.0' && (!best || Number(f[6]) < best.metric)) best = { ip, iface: f[0], metric: Number(f[6]) };
    }
    return best;
  } catch { return null; }
}

const macOk = (m) => /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(m) && m !== '00:00:00:00:00:00' && m !== 'ff:ff:ff:ff:ff:ff';
const fullMac = (m) => m.toLowerCase().split(':').map((x) => x.padStart(2, '0')).join(':');
function parseArp(text) { // /proc/net/arp
  const out = [];
  for (const l of text.split('\n').slice(1)) { const f = l.trim().split(/\s+/); if (f.length >= 6 && macOk(f[3].toLowerCase())) out.push({ ip: f[0], mac: f[3].toLowerCase(), iface: f[5] }); }
  return out;
}
function parseNeigh(text) { // ip neigh
  const out = [];
  for (const l of text.split('\n')) { const m = /^(\S+) dev (\S+).* lladdr ([0-9a-f:]{17})/i.exec(l); if (m && !/FAILED|INCOMPLETE/.test(l) && macOk(m[3].toLowerCase())) out.push({ ip: m[1].toLowerCase(), mac: m[3].toLowerCase(), iface: m[2] }); }
  return out;
}
function parseArpBsd(text) { // arp -an, for development on a Mac
  const out = [];
  for (const l of text.split('\n')) { const m = /\(([\d.]+)\) at ([0-9a-f:]+) on (\S+)/i.exec(l); if (m && macOk(fullMac(m[2]))) out.push({ ip: m[1], mac: fullMac(m[2]), iface: m[3] }); }
  return out;
}
const run = (cmd, args) => new Promise((resolve) => { execFile(cmd, args, { timeout: 4000, maxBuffer: 4e6 }, (e, stdout) => resolve(e ? '' : stdout)); });

// Devices on the network: [{ ip, mac, iface }]
async function neighbours() {
  let out = [];
  if (process.platform === 'linux') {
    try { out = parseArp(fs.readFileSync('/proc/net/arp', 'utf8')); } catch { /* not readable */ }
    out.push(...parseNeigh(await run('ip', ['-6', 'neigh', 'show'])));
  } else out = parseArpBsd(await run('arp', ['-an']));
  return out.filter((n) => !SKIP_IFACE.test(n.iface));
}

module.exports = { detect, subnets, listenAddresses, gateway, neighbours, parseArp, parseNeigh, parseArpBsd, isTailscale, SKIP_IFACE };
