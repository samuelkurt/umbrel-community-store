'use strict';
// Turns the settings into Unbound config text. The fixed part (paths, control socket, trust anchor) is hooks/unbound.conf;
// it includes data/unbound/*.conf, which is what this file produces. All values were checked by settings.js.
const { hasGlobalIpv6, listenAddresses } = require('./netinfo');

const CACHE = {
  small: { msg: '16m', rrset: '32m' },
  medium: { msg: '64m', rrset: '128m' },
  large: { msg: '128m', rrset: '256m' },
};

// Answers that point into these networks are dropped when they come from the internet (DNS rebinding protection).
const REBIND_NETS = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10', 'fd00::/8', 'fe80::/10', '::ffff:0:0/96'];

const HEADER = '# Written by the Home Resolver panel. Do not edit: the panel replaces this file.\n';

const q = (s) => `"${s}"`;
const fqdn = (d) => `${d}.`;

function ipv6Enabled(settings, addrs) {
  if (settings.ipv6 === 'on') return true;
  if (settings.ipv6 === 'off') return false;
  return hasGlobalIpv6(addrs);
}

// Returns { text, restartKey, listen, ipv6 }. restartKey covers what Unbound only reads at start (listening sockets);
// a change there needs a restart, everything else a reload.
function serverConf(settings, addrs) {
  const ip6 = ipv6Enabled(settings, addrs);
  const listen = listenAddresses(settings, addrs, ip6);
  const cache = CACHE[settings.cache] || CACHE.medium;
  const o = [HEADER, 'server:'];
  const add = (line) => o.push(`    ${line}`);

  o.push('    # Listening addresses (127.0.0.1 is in the base config)');
  for (const ip of listen) add(`interface: ${ip}`);
  add(`do-ip6: ${ip6 ? 'yes' : 'no'}`);
  add('prefer-ip6: no');

  o.push('', '    # Who may ask. Everyone else is refused.');
  add('access-control: 0.0.0.0/0 refuse');
  add('access-control: ::/0 refuse');
  add('access-control: 127.0.0.0/8 allow');
  add('access-control: ::1/128 allow');
  for (const net of settings.allow) add(`access-control: ${net} allow`);

  o.push('', '    # Privacy and hardening');
  add('qname-minimisation: yes');
  add('hide-identity: yes');
  add('hide-version: yes');
  add('harden-glue: yes');
  add('harden-dnssec-stripped: yes');
  add('harden-below-nxdomain: yes');
  add('aggressive-nsec: yes');
  add('edns-buffer-size: 1232');
  add('use-caps-for-id: no');

  if (settings.rebindProtection) {
    o.push('', '    # DNS rebinding protection: internet names may not point into the home network');
    for (const n of REBIND_NETS) add(`private-address: ${n}`);
    for (const d of settings.rebindExceptions) add(`private-domain: ${q(fqdn(d))}`);
  }

  o.push('', '    # Cache');
  add(`msg-cache-size: ${cache.msg}`);
  add(`rrset-cache-size: ${cache.rrset}`);
  add(`prefetch: ${settings.prefetch ? 'yes' : 'no'}`);
  add(`prefetch-key: ${settings.prefetch ? 'yes' : 'no'}`);
  add(`serve-expired: ${settings.serveExpired ? 'yes' : 'no'}`);
  if (settings.serveExpired) {
    add('serve-expired-ttl: 86400');
    add('serve-expired-client-timeout: 1800');
  }

  o.push('', '    # Log');
  add(`log-queries: ${settings.queryLog ? 'yes' : 'no'}`);
  add('log-servfail: yes');

  if (settings.localNames.length) {
    o.push('', '    # Local names');
    const ptrDone = new Set();
    for (const { name, ip } of settings.localNames) {
      add(`local-data: ${q(`${fqdn(name)} 300 IN ${ip.includes(':') ? 'AAAA' : 'A'} ${ip}`)}`);
      if (!ptrDone.has(ip)) { add(`local-data-ptr: ${q(`${ip} 300 ${fqdn(name)}`)}`); ptrDone.add(ip); }
    }
  }

  if (settings.forwardZones.length) {
    o.push('', '    # Local domains answered by another server (usually the router)');
    for (const { domain } of settings.forwardZones) {
      add(`private-domain: ${q(fqdn(domain))}`);
      add(`domain-insecure: ${q(fqdn(domain))}`);
      // Unbound answers reverse zones of private networks itself (empty) unless told otherwise
      if (/\.(in-addr|ip6)\.arpa$/.test(domain)) add(`local-zone: ${q(fqdn(domain))} transparent`);
    }
    for (const { domain, server } of settings.forwardZones) {
      o.push('', 'forward-zone:', `    name: ${q(fqdn(domain))}`, `    forward-addr: ${server}`);
    }
  }
  o.push('');
  return { text: o.join('\n'), restartKey: JSON.stringify({ listen, ip6 }), listen, ipv6: ip6 };
}

// domains: sorted, deduplicated, already reduced (no name whose parent is also blocked)
function blocklistConf(domains, allow, answer) {
  const type = answer === 'nxdomain' ? 'always_nxdomain' : 'always_null';
  const parts = [HEADER, 'server:\n'];
  for (const d of domains) parts.push(`    local-zone: "${d}." ${type}\n`);
  // An allowed name gets its own zone, the closest zone wins, so it resolves normally (and so do its subdomains).
  for (const d of allow) parts.push(`    local-zone: "${d}." transparent\n`);
  return parts.join('');
}

module.exports = { serverConf, blocklistConf, CACHE, REBIND_NETS, ipv6Enabled };
