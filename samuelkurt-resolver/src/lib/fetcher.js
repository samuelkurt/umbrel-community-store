'use strict';
// Downloads for the lists. When the Umbrel itself cannot look up names (it may ask the router, and the router us), the
// engine looks up the address instead, so an update never depends on a working DNS setting.
const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns');

function makeFetch(lookupByEngine) {
  const lookup = (host, opts, cb) => {
    dns.lookup(host, opts, (e, ...r) => {
      if (!e) { cb(null, ...r); return; }
      lookupByEngine(host).then((ips) => {
        if (!ips.length) { cb(e); return; }
        if (opts.all) cb(null, ips.map((address) => ({ address, family: 4 }))); else cb(null, ips[0], 4);
      }, () => cb(e));
    });
  };
  return function get(url, { headers = {}, signal } = {}, hops = 0) {
    return new Promise((resolve, reject) => {
      const u = new URL(url);
      if (!/^https?:$/.test(u.protocol)) { reject(new Error('only http and https work')); return; }
      const req = (u.protocol === 'https:' ? https : http).get(u, { headers, signal, lookup, timeout: 20000 }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          if (hops >= 5) { reject(new Error('too many redirects')); return; }
          resolve(get(new URL(res.headers.location, u).href, { headers, signal }, hops + 1));
          return;
        }
        resolve({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, headers: { get: (k) => res.headers[k.toLowerCase()] ?? null }, body: res });
      });
      req.on('timeout', () => req.destroy(new Error('the server does not answer')));
      req.on('error', reject);
    });
  };
}
module.exports = { makeFetch };
