'use strict';
// The Umbrel's own network addresses. The panel runs in host networking, so os.networkInterfaces() shows the host's.
// Unbound is told to listen on each address separately instead of on 0.0.0.0: a wildcard bind on port 53 collides with
// anything that already holds port 53 on one address (systemd-resolved's 127.0.0.53, the dnsmasq of umbrelOS Machines).
const os = require('node:os');

// Container, VM and Kubernetes plumbing. Devices on the home network never reach these.
const SKIP_IFACE = /^(docker|br-|veth|virbr|umbrel-vm|vnet|cni|flannel|kube|lxc|lxd|podman|cali|vxlan)/;

function isLinkLocal6(a) { return /^fe[89ab]/i.test(a); }

// [{ iface, address, family: 4|6, cidr, scope: 'loopback'|'lan'|'linklocal' }]
function detect(ifaces = os.networkInterfaces()) {
  const out = [];
  for (const [iface, addrs] of Object.entries(ifaces || {})) {
    if (SKIP_IFACE.test(iface)) continue;
    for (const a of addrs || []) {
      const family = a.family === 'IPv6' || a.family === 6 ? 6 : 4;
      let scope = 'lan';
      if (a.internal) scope = 'loopback';
      else if (family === 6 && isLinkLocal6(a.address)) scope = 'linklocal';
      out.push({ iface, address: a.address, family, cidr: a.cidr || null, scope });
    }
  }
  return out;
}

// Global IPv6 (not link-local, not unique-local, not loopback): only then is it worth asking name servers over IPv6.
function hasGlobalIpv6(list) {
  return list.some((a) => a.family === 6 && a.scope === 'lan' && !/^f[cd]/i.test(a.address));
}

// The addresses Unbound should listen on, not counting 127.0.0.1 (the base config always has that one).
function listenAddresses(settings, list, ipv6Enabled) {
  const lan = list.filter((a) => a.scope === 'lan' && (ipv6Enabled || a.family === 4));
  let chosen;
  if (settings.listen.mode === 'manual') {
    chosen = settings.listen.addresses.filter((ip) => ipv6Enabled || !ip.includes(':'));
  } else {
    chosen = lan.map((a) => a.address);
  }
  if (ipv6Enabled && list.some((a) => a.address === '::1')) chosen.push('::1');
  return [...new Set(chosen.filter((ip) => ip !== '127.0.0.1'))].sort();
}

module.exports = { detect, hasGlobalIpv6, listenAddresses };
