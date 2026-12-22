'use strict';
// A configuration profile for iPhone, iPad and Mac: encrypted DNS to this resolver, on every network.
const crypto = require('node:crypto');
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const uuid = (seed) => { const h = crypto.createHash('sha256').update(seed).digest('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`.toUpperCase(); };

function mobileconfig({ hostname, proto, port, addresses = [] }) {
  const settings = proto === 'doh'
    ? `<key>DNSProtocol</key><string>HTTPS</string><key>ServerURL</key><string>https://${esc(hostname)}:${port}/dns-query</string>`
    : `<key>DNSProtocol</key><string>TLS</string><key>ServerName</key><string>${esc(hostname)}</string>`;
  const ips = addresses.length ? `<key>ServerAddresses</key><array>${addresses.map((a) => `<string>${esc(a)}</string>`).join('')}</array>` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>PayloadContent</key><array><dict>
<key>DNSSettings</key><dict>${settings}${ips}</dict>
<key>PayloadType</key><string>com.apple.dnsSettings.managed</string>
<key>PayloadDisplayName</key><string>Home Resolver (${proto === 'doh' ? 'HTTPS' : 'TLS'})</string>
<key>PayloadIdentifier</key><string>arpa.home.resolver.dns.${proto}</string>
<key>PayloadUUID</key><string>${uuid(`dns ${proto} ${hostname}`)}</string>
<key>PayloadVersion</key><integer>1</integer>
</dict></array>
<key>PayloadDisplayName</key><string>Home Resolver: encrypted DNS</string>
<key>PayloadDescription</key><string>Sends the DNS lookups of this device to ${esc(hostname)}.</string>
<key>PayloadIdentifier</key><string>arpa.home.resolver</string>
<key>PayloadType</key><string>Configuration</string>
<key>PayloadUUID</key><string>${uuid(`profile ${proto} ${hostname}`)}</string>
<key>PayloadVersion</key><integer>1</integer>
</dict></plist>
`;
}
module.exports = { mobileconfig };
