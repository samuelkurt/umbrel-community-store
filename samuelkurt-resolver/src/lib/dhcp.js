'use strict';
// DHCP. The server itself is dnsmasq (what Pi-hole uses too) in a container of its own; this writes its config, reads
// the addresses it gave out, and can look for other DHCP servers on the network first.
const dgram = require('node:dgram');
const crypto = require('node:crypto');
const net = require('node:net');

// addresses: { ip4: [our IPv4 on the interface], ip6: [our lasting IPv6 addresses] }
function config(settings, { iface, ip4 = [], ip6 = [] }) {
  const d = settings.dhcp;
  const domain = settings.domain.name;
  const lease = d.lease;
  const o = [
    '# Written by Home Resolver. Do not edit: the app replaces this file.',
    'port=0', // no DNS here
    'bind-dynamic', `interface=${iface}`, 'except-interface=lo', 'no-dhcp-interface=umbrel-vm', // leave umbrelOS Machines alone
    'no-ping', 'dhcp-authoritative', 'dhcp-leasefile=/dhcp/leases', 'user=root', `domain=${domain}`,
    `dhcp-range=${d.start},${d.end}${d.netmask ? `,${d.netmask}` : ''},${lease}`,
    `dhcp-option=option:router,${d.router}`,
    `dhcp-option=option:domain-search,${domain}`,
  ];
  // some devices add a DNS server of their own when they get only one: name ours three times
  const dns = d.multiDns && ip4.length ? [ip4[0], ip4[0], ip4[0]] : ip4;
  if (dns.length) o.push(`dhcp-option=option:dns-server,${dns.join(',')}`);
  if (d.rapidCommit) o.push('dhcp-rapid-commit');
  if (d.ignoreUnknown) o.push('dhcp-ignore=tag:!known');
  if (d.logging) o.push('log-dhcp');
  if (d.ipv6) {
    o.push('enable-ra', `dhcp-range=::,constructor:${iface},ra-names,ra-stateless,64`);
    if (ip6.length) o.push(`dhcp-option=option6:dns-server,${ip6.map((a) => `[${a}]`).join(',')}`);
  }
  for (const h of d.hosts) o.push(`dhcp-host=${[h.mac, h.ip, h.name].filter(Boolean).join(',')}`);
  return `${o.join('\n')}\n`;
}

// dnsmasq's lease file: "<expiry> <mac> <ip> <name|*> <client id>"; IPv6 lines after "duid ..."
function parseLeases(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const [exp, id, ip, name] = line.trim().split(/\s+/);
    if (!/^\d+$/.test(exp || '') || !net.isIP(ip || '')) continue;
    out.push({ ip, mac: /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(id) ? id.toLowerCase() : null, name: name && name !== '*' ? name.toLowerCase() : null, expires: exp === '0' ? null : Number(exp) * 1000 });
  }
  return out;
}

// --- looking for DHCP servers: a "discover" as a new device would send it; nothing is accepted -------------------------

function discover(xid, mac) {
  const b = Buffer.alloc(240);
  b[0] = 1; b[1] = 1; b[2] = 6;
  xid.copy(b, 4);
  b.writeUInt16BE(0x8000, 10); // answer by broadcast
  mac.copy(b, 28);
  b.writeUInt32BE(0x63825363, 236);
  return Buffer.concat([b, Buffer.from([53, 1, 1, 55, 5, 1, 3, 6, 15, 51, 255]), Buffer.alloc(50)]);
}
function parseOffer(b, xid) {
  if (b.length < 244 || b[0] !== 2 || !b.subarray(4, 8).equals(xid) || b.readUInt32BE(236) !== 0x63825363) return null;
  const ips = (d) => { const r = []; for (let i = 0; i + 4 <= d.length; i += 4) r.push([...d.subarray(i, i + 4)].join('.')); return r; };
  const o = { offered: ips(b.subarray(16, 20))[0], server: null, router: [], dns: [], domain: null, lease: null, type: null };
  for (let i = 240; i < b.length && b[i] !== 255;) {
    if (b[i] === 0) { i++; continue; }
    const d = b.subarray(i + 2, i + 2 + b[i + 1]);
    if (b[i] === 53) o.type = d[0];
    if (b[i] === 54) o.server = ips(d)[0];
    if (b[i] === 3) o.router = ips(d);
    if (b[i] === 6) o.dns = ips(d);
    if (b[i] === 15) o.domain = d.toString('latin1').replace(/\0+$/, '');
    if (b[i] === 51 && d.length === 4) o.lease = d.readUInt32BE(0);
    i += 2 + b[i + 1];
  }
  return o.type === 2 ? o : null;
}
// -> offers of every DHCP server that answers within `wait` ms
function probe({ wait = 5000, clientPort = 68, serverPort = 67, target = '255.255.255.255' } = {}) {
  return new Promise((resolve, reject) => {
    const xid = crypto.randomBytes(4);
    const mac = Buffer.concat([Buffer.from([0x02]), crypto.randomBytes(5)]);
    const offers = new Map();
    const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    s.on('message', (m, from) => { const o = parseOffer(m, xid); if (o) offers.set(o.server || from.address, { ...o, server: o.server || from.address }); });
    s.on('error', (e) => { try { s.close(); } catch { /* closed */ } reject(e); });
    s.bind(clientPort, () => {
      s.setBroadcast(true);
      const send = () => s.send(discover(xid, mac), serverPort, target, () => {});
      send();
      const again = setTimeout(send, wait / 2);
      setTimeout(() => { clearTimeout(again); s.close(); resolve([...offers.values()]); }, wait);
    });
  });
}

module.exports = { config, parseLeases, probe, discover, parseOffer };
